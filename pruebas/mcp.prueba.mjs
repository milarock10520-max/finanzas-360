// Pruebas del conector MCP (OAuth + lectura + escritura) con KV y Firestore REST simulados
// en memoria. Correr con: node pruebas/correr.mjs
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mcpPost } from '../functions/api/mcp.js';
import { metadatosRecurso, metadatosServidor, autorizarGet, loginGet, callbackGoogle, tokenPost } from '../functions/api/mcp-oauth.js';
import { aFirestore, crearDoc, actualizarDoc, borrarDoc, leerDoc, consultar, commit, COLECCIONES_ESCRIBIBLES, COLECCIONES_PROHIBIDAS } from '../functions/lib/firestore.js';
import { HERRAMIENTAS_ESCRITURA, MAX_PETICIONES } from '../functions/api/mcp-escritura.js';
import { aportesDe, esPosicionInversion } from '../src/lib/inversiones.js';
import { indiceAporte } from '../src/lib/reglas.js';
import { mcpPost as mcpPostBase } from 'base-mcp';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// Silencia los logs del Worker durante las pruebas.
if (!process.env.VER_LOGS) { console.log = () => {}; console.warn = () => {}; console.error = () => {}; }

const ORIGIN = 'https://f360.test';
const OTRO_ORIGIN = 'https://otro.test';
const PROYECTO = 'proyecto-prueba';
const RAIZ_FS = `https://firestore.googleapis.com/v1/projects/${PROYECTO}/databases/(default)/documents/`;
const PREFIJO = 'artifacts/mi-finanzas-app-v1/users/';
const REDIRECT_GPT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const REDIRECT_GPT2 = 'https://chatgpt.com/connector/oauth/abc_DEF-123';
const REDIRECT_GEMINI = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-xyz';

// --- Clave de prueba para la cuenta de servicio (se genera en cada corrida) ---
const par = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', par.privateKey));
const PEM = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...pkcs8))}\n-----END PRIVATE KEY-----`;

// --- KV en memoria ---
const kv = new Map();
const KV = { get: async (k) => (kv.has(k) ? kv.get(k) : null), put: async (k, v) => { kv.set(k, v); }, delete: async (k) => { kv.delete(k); } };

let env;
const envBase = () => ({
    MCP_CLIENT_ID: 'gemini-id', MCP_CLIENT_SECRET: 'gemini-secreto-prueba',
    MCP_CHATGPT_CLIENT_ID: 'chatgpt-id', MCP_CHATGPT_CLIENT_SECRET: 'chatgpt-secreto-prueba',
    MCP_ALLOWED_UIDS: 'uidA,uidB',
    GOOGLE_OAUTH_CLIENT_ID: 'google-id-prueba', GOOGLE_OAUTH_CLIENT_SECRET: 'google-secreto-prueba',
    FIREBASE_PROJECT_ID: PROYECTO, FIREBASE_CLIENT_EMAIL: 'svc@prueba.test', FIREBASE_PRIVATE_KEY: PEM,
    GOOGLE_TOKENS: KV,
});

// --- Firestore REST en memoria ---
const desdeFs = (f) => {
    if (f.nullValue !== undefined) return null;
    if (f.stringValue !== undefined) return f.stringValue;
    if (f.integerValue !== undefined) return Number(f.integerValue);
    if (f.doubleValue !== undefined) return f.doubleValue;
    if (f.booleanValue !== undefined) return f.booleanValue;
    if (f.arrayValue !== undefined) return (f.arrayValue.values || []).map(desdeFs);
    if (f.mapValue !== undefined) return Object.fromEntries(Object.entries(f.mapValue.fields || {}).map(([k, v]) => [k, desdeFs(v)]));
    throw new Error('valor desconocido');
};
const aFields = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, aFirestore(v)]));

let docs; // ruta relativa -> fields (formato REST)
let tiempos; // ruta relativa -> updateTime (cambia en cada escritura)
let reloj = 0;
const tic = () => new Date(Date.UTC(2026, 0, 1) + ++reloj).toISOString().replace('Z', '123Z');
let fallarPatchEn = null; // ruta relativa cuyo PATCH debe fallar (500) en la prueba que lo pida
let fallarCommitEn = null; // ruta relativa: un commit que la toque falla (500) sin aplicar nada
let antesDeCommit = null; // función que corre justo antes de aplicar un commit (simula un cambio concurrente)
let registro; // { metodo, ruta, tipo }
let commits; // cada commit: lista de { tipo, ruta }
const ruta = (uid, col, id) => `${PREFIJO}${uid}/${col}${id ? `/${id}` : ''}`;
const guardar = (rel, fields) => { docs.set(rel, fields); tiempos.set(rel, tic()); };
const sembrar = (uid, col, id, datos) => guardar(ruta(uid, col, id), aFields(datos));
const doc = (uid, col, id) => { const f = docs.get(ruta(uid, col, id)); return f ? Object.fromEntries(Object.entries(f).map(([k, v]) => [k, desdeFs(v)])) : null; };
const campos = (uid, col, id) => docs.get(ruta(uid, col, id));
const docREST = (rel) => ({ name: `projects/${PROYECTO}/databases/(default)/documents/${rel}`, fields: docs.get(rel), updateTime: tiempos.get(rel) });
// Todos los documentos de una colección del usuario (para comparar estados en las pruebas).
const coleccion = (uid, col) => {
    const prefijo = `${ruta(uid, col)}/`;
    return Object.fromEntries([...docs.keys()].filter(k => k.startsWith(prefijo) && !k.slice(prefijo.length).includes('/')).map(k => [k.slice(prefijo.length), doc(uid, col, k.slice(prefijo.length))]));
};
const fotoDocs = () => JSON.stringify([...docs.entries()].sort());
const valorFs = (f) => (f === undefined ? undefined : JSON.stringify(f));
const comparar = (a, b) => { const x = a.stringValue ?? Number(a.integerValue ?? a.doubleValue); const y = b.stringValue ?? Number(b.integerValue ?? b.doubleValue); return x < y ? -1 : x > y ? 1 : 0; };

// documents:commit atómico: primero se comprueban todas las precondiciones; si una falla no se aplica nada.
function commitFalso(cuerpo, r) {
    const raiz = `projects/${PROYECTO}/databases/(default)/documents/`;
    const writes = cuerpo.writes || [];
    const rel = (n) => { assert.ok(n.startsWith(raiz), n); return n.slice(raiz.length); };
    const planes = writes.map(w => ({ w, rel: rel(w.update ? w.update.name : w.delete), tipo: w.delete ? 'borrar' : w.currentDocument?.exists === false ? 'crear' : 'actualizar' }));
    planes.forEach(p => registro.push({ metodo: 'COMMIT', ruta: p.rel, tipo: p.tipo }));
    commits.push(planes.map(p => ({ tipo: p.tipo, ruta: p.rel })));
    if (new Set(planes.map(p => p.rel)).size !== planes.length) return r({ error: { status: 'INVALID_ARGUMENT' } }, 400);
    if (planes.some(p => p.rel === fallarCommitEn)) return r({ error: { status: 'INTERNAL' } }, 500);
    if (antesDeCommit) { const f = antesDeCommit; antesDeCommit = null; f(); }
    for (const { w, rel: k } of planes) {
        const pre = w.currentDocument;
        assert.ok(pre, 'toda escritura del commit lleva precondición');
        if (pre.exists === true && !docs.has(k)) return r({ error: { status: 'NOT_FOUND' } }, 404);
        if (pre.exists === false && docs.has(k)) return r({ error: { status: 'ALREADY_EXISTS' } }, 409);
        if (pre.updateTime !== undefined && (!docs.has(k) || tiempos.get(k) !== pre.updateTime)) return r({ error: { status: 'FAILED_PRECONDITION' } }, 400);
    }
    for (const { w, rel: k, tipo } of planes) {
        if (tipo === 'borrar') { docs.delete(k); tiempos.delete(k); continue; }
        if (tipo === 'crear') { guardar(k, w.update.fields); continue; }
        const actual = { ...docs.get(k) };
        w.updateMask.fieldPaths.forEach(c => { if (w.update.fields[c]) actual[c] = w.update.fields[c]; else delete actual[c]; });
        guardar(k, actual);
    }
    return r({ writeResults: planes.map(() => ({})) });
}

async function firestoreFalso(url, init) {
    const metodo = (init.method || 'GET').toUpperCase();
    assert.equal(init.headers?.Authorization, 'Bearer token-servicio', 'Firestore sin token de servicio');
    const u = new URL(url);
    const r = (cuerpo, status = 200) => new Response(JSON.stringify(cuerpo), { status, headers: { 'Content-Type': 'application/json' } });
    if (u.pathname === `${new URL(RAIZ_FS).pathname.slice(0, -1)}:commit`) {
        assert.equal(metodo, 'POST');
        return commitFalso(JSON.parse(init.body), r);
    }
    let rel = decodeURIComponent(u.pathname.slice(new URL(RAIZ_FS).pathname.length));
    if (rel.endsWith(':runQuery')) {
        const padre = rel.slice(0, -':runQuery'.length);
        const q = JSON.parse(init.body).structuredQuery;
        registro.push({ metodo, ruta: `${padre}/${q.from[0].collectionId}`, tipo: 'consulta' });
        const prefijo = `${padre}/${q.from[0].collectionId}/`;
        let filas = [...docs.keys()].filter(k => k.startsWith(prefijo) && !k.slice(prefijo.length).includes('/'));
        if (q.where.fieldFilter) {
            const { fieldPath } = q.where.fieldFilter.field;
            assert.equal(q.where.fieldFilter.op, 'EQUAL');
            const buscado = JSON.stringify(q.where.fieldFilter.value);
            filas = filas.filter(k => valorFs(docs.get(k)[fieldPath]) === buscado);
        } else {
            // Rango sobre un campo (consultarRango), del más reciente al más antiguo.
            const [ge, le] = q.where.compositeFilter.filters.map(f => f.fieldFilter);
            assert.deepEqual([ge.op, le.op], ['GREATER_THAN_OR_EQUAL', 'LESS_THAN_OR_EQUAL']);
            const c = ge.field.fieldPath;
            filas = filas.filter(k => docs.get(k)[c] && comparar(docs.get(k)[c], ge.value) >= 0 && comparar(docs.get(k)[c], le.value) <= 0)
                .sort((a, b) => comparar(docs.get(b)[c], docs.get(a)[c]));
        }
        filas = filas.slice(0, q.limit).map(k => ({ document: docREST(k) }));
        return r(filas.length ? filas : [{ readTime: 'x' }]);
    }
    const partes = rel.split('/');
    if (partes.length === 5) { // colección
        if (metodo === 'GET') {
            registro.push({ metodo, ruta: rel, tipo: 'lista' });
            const prefijo = `${rel}/`;
            return r({ documents: [...docs.keys()].filter(k => k.startsWith(prefijo) && !k.slice(prefijo.length).includes('/')).map(docREST) });
        }
        if (metodo === 'POST') {
            const id = u.searchParams.get('documentId');
            const destino = `${rel}/${id}`;
            registro.push({ metodo, ruta: destino, tipo: 'crear' });
            if (docs.has(destino)) return r({ error: 'existe' }, 409);
            guardar(destino, JSON.parse(init.body).fields);
            return r(docREST(destino));
        }
    }
    if (partes.length === 6) { // documento
        const existe = docs.has(rel);
        if (metodo === 'GET') { registro.push({ metodo, ruta: rel, tipo: 'leer' }); return existe ? r(docREST(rel)) : r({ error: 'no' }, 404); }
        if (metodo === 'PATCH') {
            registro.push({ metodo, ruta: rel, tipo: 'actualizar' });
            if (fallarPatchEn === rel) return r({ error: 'fallo simulado' }, 500);
            assert.equal(u.searchParams.get('currentDocument.exists'), 'true');
            if (!existe) return r({ error: 'no' }, 404);
            const mascara = u.searchParams.getAll('updateMask.fieldPaths');
            const nuevos = JSON.parse(init.body).fields;
            const actual = { ...docs.get(rel) };
            mascara.forEach(k => { if (nuevos[k]) actual[k] = nuevos[k]; else delete actual[k]; });
            guardar(rel, actual);
            return r(docREST(rel));
        }
        if (metodo === 'DELETE') {
            registro.push({ metodo, ruta: rel, tipo: 'borrar' });
            assert.equal(u.searchParams.get('currentDocument.exists'), 'true');
            if (!existe) return r({ error: 'no' }, 404);
            docs.delete(rel); tiempos.delete(rel);
            return r({});
        }
    }
    return r({ error: `ruta no simulada ${metodo} ${rel}` }, 400);
}

globalThis.fetch = async (entrada, init = {}) => {
    const url = String(entrada);
    if (url === 'https://oauth2.googleapis.com/token') {
        const cuerpo = String(init.body);
        if (cuerpo.includes('jwt-bearer')) return Response.json({ access_token: 'token-servicio', expires_in: 3600 });
        const code = new URLSearchParams(cuerpo).get('code');
        return Response.json({ id_token: `idt.${code}` });
    }
    if (url.startsWith('https://identitytoolkit.googleapis.com/')) {
        const postBody = JSON.parse(init.body).postBody;
        const m = postBody.match(/id_token=idt\.gcode-([A-Za-z0-9]+)/);
        return Response.json(m ? { localId: m[1] } : { error: { message: 'INVALID' } });
    }
    if (url.startsWith(RAIZ_FS) || url === `${RAIZ_FS.slice(0, -1)}:commit`) return firestoreFalso(url, init);
    throw new Error(`fetch no simulado: ${url}`);
};

// --- Datos de prueba ---
function sembrarTodo() {
    docs = new Map();
    tiempos = new Map();
    registro = [];
    commits = [];
    const A = 'uidA';
    sembrar(A, 'cuentas', 'c1', { nombre: 'Bancolombia', tipo: 'debito', saldoInicial: 100000 });
    sembrar(A, 'cuentas', 'c2', { nombre: 'Nequi', tipo: 'ahorros', saldoInicial: 0 });
    sembrar(A, 'presupuesto', 'p1', { concepto: 'Arriendo', monto: 1200000, categoria: 'Vivienda (Arriendo/Hipoteca)', lastPaid: '', recurrente: true, porAbonos: false, diaPago: 5 });
    sembrar(A, 'presupuesto', 'p2', { concepto: 'Mercado', monto: 600000, categoria: 'Mercado', lastPaid: '', recurrente: true, porAbonos: true, diaPago: null });
    sembrar(A, 'transacciones', 'g1', { tipo: 'gasto', monto: 20000, categoria: 'Mercado', concepto: 'Pan', fecha: '2026-11-02', cuentaId: 'c1' });
    sembrar(A, 'transacciones', 'i1', { tipo: 'ingreso', monto: 3000000, categoria: 'Salario', concepto: 'Salario', fecha: '2026-11-01' });
    sembrar(A, 'transacciones', 'i2', { tipo: 'ingreso', monto: 500000, categoria: 'Freelance', concepto: 'Diseño', fecha: '2026-11-03' });
    sembrar(A, 'transacciones', 'a1', { tipo: 'gasto', monto: 50000, categoria: 'Otros', concepto: 'Ahorro → Viaje', fecha: '2026-11-03', esAhorro: true, metaId: 'm1', origenIngreso: 'i2' });
    sembrar(A, 'transacciones', 'i3', { tipo: 'ingreso', monto: 200000, categoria: 'Venta', concepto: 'Venta', fecha: '2026-11-04', reglasProcesadas: ['r1'] });
    sembrar(A, 'transacciones', 'inv1', { tipo: 'gasto', monto: 1000000, categoria: 'Aporte Inversión', concepto: 'CDT', subTipo: 'CDT / Renta Fija', esInversion: true, fecha: '2026-10-01', aportes: [{ id: 'ap1', monto: 1000000, fecha: '2026-10-01' }], utilidad: 5000 });
    sembrar(A, 'transacciones', 'invh', { tipo: 'gasto', monto: 400000, categoria: 'Otros', concepto: 'Aporte USD', fecha: '2026-10-02', inversionId: 'inv1', aporteId: 'ap2' });
    sembrar(A, 'transacciones', 'deu1', { tipo: 'gasto', monto: 300000, categoria: 'Otros', concepto: 'Abono Deuda: Carro', fecha: '2026-11-05' });
    sembrar(A, 'transacciones', 'deu2', { tipo: 'gasto', monto: 300000, categoria: 'Pago de Deudas', concepto: 'Cuota', fecha: '2026-11-05' });
    sembrar(A, 'transacciones', 'tr1', { tipo: 'transferencia', monto: 100000, origenId: 'c1', destinoId: 'c2', fecha: '2026-11-06' });
    sembrar(A, 'transacciones', 'rg1', { tipo: 'gasto', monto: 10000, categoria: 'Otros', concepto: 'Regla', fecha: '2026-11-06', reglaId: 'r1' });
    sembrar(A, 'tareas', 't1', { texto: 'Comprar pañales', hecha: false, creada: '2026-11-20T10:00:00.000Z', hechaEn: null });
    sembrar(A, 'tareas', 't2', { texto: 'Llamar al banco', hecha: true, creada: '2026-11-18T10:00:00.000Z', hechaEn: '2026-11-19T10:00:00.000Z' });
    sembrar(A, 'proyectos', 'pr1', { nombre: 'Casa', emoji: '🏠', estado: 'activo', mapa: { nodos: ['secreto-del-mapa'] } });
    sembrar(A, 'proyectos', 'pr2', { nombre: 'Viejo', estado: 'archivado' });
    sembrar(A, 'proyecto_items', 'it1', { proyectoId: 'pr1', tipo: 'tarea', titulo: 'Pintar', estado: 'pendiente', prioridad: 'alta', vence: '2026-12-20' });
    sembrar(A, 'proyecto_items', 'it2', { proyectoId: 'pr1', tipo: 'contacto', nombre: 'Juan Contacto', telefono: '3000000000' });
    sembrar(A, 'proyecto_items', 'it3', { proyectoId: 'pr1', tipo: 'nota', texto: 'nota-privada' });
    sembrar(A, 'proyecto_items', 'it4', { proyectoId: 'pr1', tipo: 'avance', texto: 'Compré pintura', fecha: '2026-11-20' });
    sembrar(A, 'proyecto_items', 'it5', { proyectoId: 'pr1', tipo: 'meta', titulo: 'Terminar sala', fechaLimite: '2027-01-01', completada: false });
    sembrar(A, 'proyecto_items', 'it6', { proyectoId: 'pr1', tipo: 'tarea', titulo: 'Lijar', estado: 'hecha', prioridad: 'media' });
    sembrar(A, 'proyecto_items', 'it7', { proyectoId: 'pr1', tipo: 'archivo', nombre: 'plano.pdf', archivoId: 'x' });
    sembrar(A, 'metas', 'm1', { nombre: 'Viaje', tipo: 'financiera', montoObjetivo: 5000000, ahorroActual: 50000, fechaObjetivo: '2027-06-01', frecuencia: 'mensual', aportes: [], completada: false, checklist: [] });
    sembrar(A, 'metas', 'm2', { nombre: 'Leer más', tipo: 'personal', plazo: 'corto', montoObjetivo: 0, ahorroActual: 0, completada: false, checklist: [{ texto: 'Libro 1', completado: true }, { texto: 'Libro 2', completado: false }] });
    sembrar(A, 'limites', 'l1', { categoria: 'Mercado', limite: 800000 });
    sembrar(A, 'habitos', 'h1', { nombre: 'Agua', emoji: '💧', color: 'indigo', historial: ['2026-11-01'] });
    sembrar(A, 'recordatorios', 'sistema-tareas', { sistema: 'tareas', titulo: 'Tareas rápidas', emoji: '✅', hora: '07:00', activo: true });
    sembrar(A, 'recordatorios', 'r1', { titulo: 'Pastilla', emoji: '💊', tipo: 'hora', hora: '08:00', dias: [1, 3], activo: true, mensaje: '' });
    sembrar(A, 'recordatorios', 'r2', { titulo: 'Agua', tipo: 'intervalo', desde: '08:00', hasta: '18:00', cadaMin: 60, dias: [], activo: true });
    sembrar(A, 'deudas', 'd1', { nombre: 'Carro', montoTotal: 10000000, montoPagado: 3000000, tasaInteres: 18, cuotaMensual: 500000, cuotas: 24, diaPago: 10 });
    sembrar(A, 'activos', 'ac1', { nombre: 'Moto', tipo: 'Vehículo', valorCompra: 8000000, valorActual: 6000000 });
    sembrar(A, 'rutina', 'ru1', { dia: 1, horaInicio: '06:00', horaFin: '07:00', titulo: 'Correr', emoji: '🏃' });
    sembrar(A, 'passwords', 'pw1', { sitio: 'banco', clave: 'no-debe-salir' });
    sembrar(A, 'vault_config', 'config', { sal: 'no-debe-salir' });
    sembrar(A, 'proyecto_credenciales', 'cr1', { proyectoId: 'pr1', usuario: 'no-debe-salir' });
    sembrar(A, 'coach_memoria', 'cm1', { texto: 'no-debe-salir' });
    sembrar(A, 'diario', 'di1', { fecha: '2026-11-20', animo: 4, texto: 'Buen día' });
    sembrar(A, 'diario', 'di2', { fecha: '2026-11-25', animo: 2, texto: 'Día pesado' });
    sembrar(A, 'reglas_ahorro', 'rgA', { metaId: 'm1', tipo: 'porcentaje', valor: 10, categoria: '', auto: true, activa: true, createdAt: '2026-10-01T00:00:00.000Z' });
    // Otro usuario
    sembrar('uidB', 'transacciones', 'gB', { tipo: 'gasto', monto: 999, categoria: 'Otros', concepto: 'De B', fecha: '2026-11-02' });
    sembrar('uidB', 'tareas', 'tB', { texto: 'Tarea de B', hecha: false });
    sembrar('uidB', 'recordatorios', 'rB', { titulo: 'De B', tipo: 'hora', hora: '09:00', dias: [], activo: true });
}

// --- Utilidades de OAuth ---
const sha256url = async (t) => btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t))))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const VERIFIER = 'v'.repeat(20) + '-verificador-de-prueba-pkce-123456';
const ctx = (url, init) => ({ request: new Request(url, init), env });

async function iniciar(params, origin = ORIGIN) {
    const q = new URLSearchParams({ response_type: 'code', state: 'estado-1', ...params });
    return loginGet(ctx(`${origin}/oauth/login?${q}`));
}

// Flujo completo hasta el código. Devuelve { url } de vuelta al asistente o { status, cuerpo } si falla.
async function autorizar(params, uid = 'uidA', origin = ORIGIN) {
    const r1 = await iniciar(params, origin);
    if (r1.status !== 302) return { status: r1.status, cuerpo: await r1.text() };
    const state = new URL(r1.headers.get('Location')).searchParams.get('state');
    const r2 = await callbackGoogle(ctx(`${origin}/api/google/callback?state=${encodeURIComponent(state)}&code=gcode-${uid}`));
    const html = await r2.text();
    const m = html.match(/url=([^"]+)"/);
    if (!m) return { status: r2.status, cuerpo: html };
    return { url: new URL(m[1].replace(/&amp;/g, '&')) };
}

async function canjear(campos, origin = ORIGIN) {
    const r = await tokenPost(ctx(`${origin}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(campos).toString() }));
    return { status: r.status, json: await r.json() };
}

const gpt = (extra = {}) => ({ client_id: 'chatgpt-id', redirect_uri: REDIRECT_GPT, code_challenge_method: 'S256', ...extra });

async function tokenChatGPT({ scope, resource = `${ORIGIN}/mcp`, uid = 'uidA' } = {}) {
    const challenge = await sha256url(VERIFIER);
    const a = await autorizar(gpt({ code_challenge: challenge, ...(scope !== undefined ? { scope } : {}), ...(resource ? { resource } : {}) }), uid);
    assert.ok(a.url, `autorización falló: ${a.cuerpo}`);
    const t = await canjear({ grant_type: 'authorization_code', code: a.url.searchParams.get('code'), redirect_uri: REDIRECT_GPT, client_id: 'chatgpt-id', client_secret: 'chatgpt-secreto-prueba', code_verifier: VERIFIER, ...(resource ? { resource } : {}) });
    assert.equal(t.status, 200, JSON.stringify(t.json));
    return t.json;
}

async function tokenGemini({ scope, uid = 'uidA' } = {}) {
    const a = await autorizar({ client_id: 'gemini-id', redirect_uri: REDIRECT_GEMINI, ...(scope ? { scope } : {}) }, uid);
    assert.ok(a.url, `autorización falló: ${a.cuerpo}`);
    const t = await canjear({ grant_type: 'authorization_code', code: a.url.searchParams.get('code'), redirect_uri: REDIRECT_GEMINI, client_id: 'gemini-id', client_secret: 'gemini-secreto-prueba' });
    assert.equal(t.status, 200, JSON.stringify(t.json));
    return t.json;
}

// --- Utilidades de /mcp ---
let idRpc = 1;
async function rpc(token, method, params = {}, { origin = ORIGIN, handler = mcpPost } = {}) {
    const r = await handler(ctx(`${origin}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: idRpc++, method, params }) }));
    return { status: r.status, headers: r.headers, json: r.status === 200 ? await r.json() : null };
}
const llamar = async (token, name, args) => (await rpc(token, 'tools/call', { name, arguments: args })).json.result;
const nombresHerramientas = async (token) => (await rpc(token, 'tools/list')).json.result.tools.map(t => t.name);
const escrituras = () => registro.filter(x => ['crear', 'actualizar', 'borrar'].includes(x.tipo));
const consultas = () => registro.filter(x => x.tipo === 'consulta');
const listas = () => registro.filter(x => x.tipo === 'lista');

const LECTURAS = ['resumen_financiero', 'movimientos', 'presupuesto', 'metas', 'inversiones', 'deudas', 'cuentas', 'habitos_rutina_recordatorios', 'tareas_rapidas', 'proyectos', 'reglas_ahorro'];
// Lista cerrada: una herramienta por operación (si se agrega una, debe agregarse aquí a propósito).
const ESCRITURAS = [
    'registrar_movimiento', 'editar_movimiento', 'borrar_movimiento', 'registrar_transferencia',
    'crear_inversion', 'actualizar_inversion', 'agregar_aporte_inversion', 'quitar_aporte_inversion', 'borrar_inversion',
    'crear_activo', 'actualizar_activo', 'borrar_activo',
    'crear_deuda', 'actualizar_deuda', 'abonar_deuda', 'borrar_deuda',
    'crear_cuenta', 'actualizar_cuenta', 'borrar_cuenta',
    'aportar_meta', 'quitar_aporte_meta', 'borrar_meta',
    'crear_tarea_rapida', 'actualizar_tarea_rapida', 'borrar_tarea_rapida',
    'crear_proyecto', 'actualizar_proyecto',
    'crear_tarea_proyecto', 'actualizar_tarea_proyecto', 'borrar_tarea_proyecto',
    'crear_avance_proyecto', 'actualizar_avance_proyecto', 'borrar_avance_proyecto',
    'crear_meta_proyecto', 'actualizar_meta_proyecto', 'borrar_meta_proyecto',
    'crear_meta', 'actualizar_meta',
    'crear_item_presupuesto', 'actualizar_item_presupuesto', 'borrar_item_presupuesto', 'fijar_tope', 'borrar_tope',
    'marcar_habito', 'crear_habito', 'actualizar_habito', 'borrar_habito',
    'crear_bloque_rutina', 'actualizar_bloque_rutina', 'borrar_bloque_rutina',
    'diario', 'escribir_diario',
    'crear_regla_ahorro', 'actualizar_regla_ahorro', 'borrar_regla_ahorro',
    'crear_recordatorio', 'actualizar_recordatorio', 'borrar_recordatorio',
];
const SOLO_LECTURA_CON_ESCRITURA = ['diario']; // lectura que solo ve un token con escritura
const DESTRUCTIVAS = (n) => n.startsWith('borrar_') || n.startsWith('quitar_');
const hoy = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

let TOKEN_W; // ChatGPT con escritura, uidA
let TOKEN_R; // Gemini, uidA

beforeEach(async () => {
    env = envBase();
    kv.clear();
    sembrarTodo();
    TOKEN_W = (await tokenChatGPT()).access_token;
    TOKEN_R = (await tokenGemini()).access_token;
    registro = [];
});

// ============================ OAuth ============================

test('metadatos: ambos scopes y RFC 9207 declarado', async () => {
    const s = await metadatosServidor(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`)).json();
    assert.deepEqual(s.scopes_supported, ['finanzas.lectura', 'finanzas.escritura']);
    assert.equal(s.authorization_response_iss_parameter_supported, true);
    assert.equal(s.issuer, ORIGIN);
    const r = await metadatosRecurso(new Request(`${ORIGIN}/.well-known/oauth-protected-resource`)).json();
    assert.deepEqual(r.scopes_supported, ['finanzas.lectura', 'finanzas.escritura']);
    assert.equal(r.resource, `${ORIGIN}/mcp`);
});

test('Gemini nunca obtiene escritura aunque la pida', async () => {
    const t = await tokenGemini({ scope: 'finanzas.lectura finanzas.escritura' });
    assert.equal(t.scope, 'finanzas.lectura');
    const nombres = await nombresHerramientas(t.access_token);
    assert.deepEqual(nombres, LECTURAS);
    const r = await llamar(t.access_token, 'crear_tarea_rapida', { texto: 'x' });
    assert.equal(r.isError, true);
    assert.equal(escrituras().length, 0);
});

test('Gemini: refrescar conserva solo lectura y sigue sin resource', async () => {
    const t = await tokenGemini({ scope: 'finanzas.escritura' });
    const r = await canjear({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: 'gemini-id', client_secret: 'gemini-secreto-prueba' });
    assert.equal(r.status, 200);
    assert.equal(r.json.scope, 'finanzas.lectura');
    assert.deepEqual(await nombresHerramientas(r.json.access_token), LECTURAS);
});

test('ChatGPT sin PKCE (o con plain) es rechazado', async () => {
    const sin = await iniciar({ client_id: 'chatgpt-id', redirect_uri: REDIRECT_GPT });
    assert.equal(sin.status, 400);
    assert.match(await sin.text(), /PKCE/);
    const plain = await iniciar({ client_id: 'chatgpt-id', redirect_uri: REDIRECT_GPT, code_challenge: 'a'.repeat(43), code_challenge_method: 'plain' });
    assert.equal(plain.status, 400);
    const pagina = await autorizarGet(ctx(`${ORIGIN}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: 'chatgpt-id', redirect_uri: REDIRECT_GPT })}`));
    assert.equal(pagina.status, 400);
});

test('redirect de chatgpt.com: solo para el cliente ChatGPT y solo las exactas', async () => {
    const challenge = await sha256url(VERIFIER);
    const ok = async (client_id, redirect_uri) => (await iniciar({ client_id, redirect_uri, code_challenge: challenge, code_challenge_method: 'S256' })).status === 302;
    assert.equal(await ok('chatgpt-id', REDIRECT_GPT), true);
    assert.equal(await ok('chatgpt-id', REDIRECT_GPT2), true);
    assert.equal(await ok('gemini-id', REDIRECT_GPT), false);
    assert.equal(await ok('gemini-id', REDIRECT_GPT2), false);
    assert.equal(await ok('chatgpt-id', REDIRECT_GEMINI), false);
    assert.equal(await ok('chatgpt-id', 'https://gemini.google.com/app'), false);
    for (const mala of [
        'https://chatgpt.com.evil.com/connector/oauth/abc',
        'https://chatgpt.com.evil.com/connector_platform_oauth_redirect',
        'https://evilchatgpt.com/connector/oauth/abc',
        'https://evilchatgpt.com/connector_platform_oauth_redirect',
        'http://chatgpt.com/connector_platform_oauth_redirect',
        'https://chatgpt.com/connector/oauth/abc?x=1',
        'https://chatgpt.com/connector/oauth/abc#x',
        'https://chatgpt.com/connector/oauth/../../evil',
        'https://chatgpt.com/connector/oauth/',
        'https://chatgpt.com:8443/connector/oauth/abc',
        'https://user@chatgpt.com/connector/oauth/abc',
        'https://chatgpt.com/connector_platform_oauth_redirect/extra',
    ]) assert.equal(await ok('chatgpt-id', mala), false, mala);
    // Lista exacta opcional
    env.MCP_CHATGPT_REDIRECT_URIS = 'https://chatgpt.com/otra/ruta';
    assert.equal(await ok('chatgpt-id', 'https://chatgpt.com/otra/ruta'), true);
    assert.equal(await ok('gemini-id', 'https://chatgpt.com/otra/ruta'), false);
});

test('ChatGPT: flujo completo con iss, scope de escritura y resource ligado', async () => {
    const challenge = await sha256url(VERIFIER);
    const a = await autorizar(gpt({ code_challenge: challenge, scope: 'finanzas.lectura finanzas.escritura', resource: `${ORIGIN}/mcp/` }));
    assert.equal(a.url.searchParams.get('iss'), ORIGIN);
    assert.equal(a.url.searchParams.get('state'), 'estado-1');
    const code = a.url.searchParams.get('code');
    const base = { grant_type: 'authorization_code', code, redirect_uri: REDIRECT_GPT, client_id: 'chatgpt-id', client_secret: 'chatgpt-secreto-prueba', resource: `${ORIGIN}/mcp` };
    const malo = await canjear({ ...base, code_verifier: 'otro-verificador-que-no-coincide-con-el-reto-1234' });
    assert.equal(malo.status, 400);
    assert.equal(malo.json.error, 'invalid_grant');
    // El código ya se consumió: un nuevo flujo para el canje bueno.
    const a2 = await autorizar(gpt({ code_challenge: challenge, scope: 'finanzas.lectura finanzas.escritura', resource: `${ORIGIN}/mcp` }));
    const t = await canjear({ ...base, code: a2.url.searchParams.get('code'), code_verifier: VERIFIER });
    assert.equal(t.status, 200);
    assert.equal(t.json.scope, 'finanzas.lectura finanzas.escritura');
    // Refrescar conserva scope y resource
    const r = await canjear({ grant_type: 'refresh_token', refresh_token: t.json.refresh_token, client_id: 'chatgpt-id', client_secret: 'chatgpt-secreto-prueba', resource: `${ORIGIN}/mcp` });
    assert.equal(r.status, 200);
    assert.equal(r.json.scope, 'finanzas.lectura finanzas.escritura');
    const guardado = JSON.parse([...kv.entries()].find(([k]) => k.startsWith('mcp:rt:') && kv.get(k).includes('chatgpt-id') && k !== null)[1]);
    assert.equal(guardado.resource, `${ORIGIN}/mcp`);
    assert.equal(guardado.client_id, 'chatgpt-id');
    const nombres = await nombresHerramientas(r.json.access_token);
    for (const n of ESCRITURAS) assert.ok(nombres.includes(n), n);
    // Refrescar otra vez sin resource también conserva todo
    const r2 = await canjear({ grant_type: 'refresh_token', refresh_token: r.json.refresh_token, client_id: 'chatgpt-id', client_secret: 'chatgpt-secreto-prueba' });
    assert.equal(r2.json.scope, 'finanzas.lectura finanzas.escritura');
    // El token ligado a este recurso no sirve en otro origen
    assert.equal((await rpc(r2.json.access_token, 'tools/list', {}, { origin: OTRO_ORIGIN })).status, 401);
});

test('ChatGPT: solo lectura si pide solo lectura; escritura por defecto sin scope', async () => {
    const t = await tokenChatGPT({ scope: 'finanzas.lectura' });
    assert.equal(t.scope, 'finanzas.lectura');
    assert.deepEqual(await nombresHerramientas(t.access_token), LECTURAS);
    const t2 = await tokenChatGPT({ scope: undefined });
    assert.equal(t2.scope, 'finanzas.lectura finanzas.escritura');
});

test('resource distinto es rechazado (autorización, canje y refresco)', async () => {
    const challenge = await sha256url(VERIFIER);
    const a = await iniciar(gpt({ code_challenge: challenge, resource: 'https://evil.test/mcp' }));
    assert.equal(a.status, 400);
    const a2 = await iniciar(gpt({ code_challenge: challenge, resource: `${ORIGIN}/otra` }));
    assert.equal(a2.status, 400);
    const ok = await autorizar(gpt({ code_challenge: challenge, resource: `${ORIGIN}/mcp` }));
    const t = await canjear({ grant_type: 'authorization_code', code: ok.url.searchParams.get('code'), redirect_uri: REDIRECT_GPT, client_id: 'chatgpt-id', client_secret: 'chatgpt-secreto-prueba', code_verifier: VERIFIER, resource: 'https://evil.test/mcp' });
    assert.equal(t.status, 400);
    assert.equal(t.json.error, 'invalid_target');
    const bueno = await tokenChatGPT();
    const r = await canjear({ grant_type: 'refresh_token', refresh_token: bueno.refresh_token, client_id: 'chatgpt-id', client_secret: 'chatgpt-secreto-prueba', resource: 'https://evil.test/mcp' });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'invalid_target');
    // El refresh token no se consumió con la petición rechazada
    const r2 = await canjear({ grant_type: 'refresh_token', refresh_token: bueno.refresh_token, client_id: 'chatgpt-id', client_secret: 'chatgpt-secreto-prueba' });
    assert.equal(r2.status, 200);
});

test('iss también en las respuestas de error (cancelar y login fallido)', async () => {
    const challenge = await sha256url(VERIFIER);
    const q = new URLSearchParams({ response_type: 'code', state: 'e2', ...gpt({ code_challenge: challenge }) });
    const html = await (await autorizarGet(ctx(`${ORIGIN}/oauth/authorize?${q}`))).text();
    const cancelar = new URL(html.match(/class="btn cancelar" href="([^"]+)"/)[1].replace(/&amp;/g, '&'));
    assert.equal(cancelar.searchParams.get('error'), 'access_denied');
    assert.equal(cancelar.searchParams.get('iss'), ORIGIN);
    assert.match(html, /leer y modificar/);
    const r1 = await iniciar(gpt({ code_challenge: challenge }));
    const state = new URL(r1.headers.get('Location')).searchParams.get('state');
    const r2 = await callbackGoogle(ctx(`${ORIGIN}/api/google/callback?state=${encodeURIComponent(state)}&error=access_denied`));
    const destino = new URL((await r2.text()).match(/url=([^"]+)"/)[1].replace(/&amp;/g, '&'));
    assert.equal(destino.searchParams.get('error'), 'access_denied');
    assert.equal(destino.searchParams.get('iss'), ORIGIN);
    // La página de Gemini sigue diciendo solo lectura
    const qg = new URLSearchParams({ response_type: 'code', client_id: 'gemini-id', redirect_uri: REDIRECT_GEMINI, scope: 'finanzas.escritura' });
    assert.match(await (await autorizarGet(ctx(`${ORIGIN}/oauth/authorize?${qg}`))).text(), /No podrá crear, editar ni borrar nada/);
});

test('credenciales de cliente cruzadas o falsas son rechazadas', async () => {
    const t = await tokenChatGPT();
    const cruzado = await canjear({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: 'gemini-id', client_secret: 'gemini-secreto-prueba' });
    assert.equal(cruzado.json.error, 'invalid_grant');
    const falso = await canjear({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: 'chatgpt-id', client_secret: 'gemini-secreto-prueba' });
    assert.equal(falso.status, 401);
    const desconocido = await canjear({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: 'otro', client_secret: 'x' });
    assert.equal(desconocido.status, 401);
});

test('sin secretos de ChatGPT el cliente no existe; Gemini sigue', async () => {
    delete env.MCP_CHATGPT_CLIENT_ID; delete env.MCP_CHATGPT_CLIENT_SECRET;
    const challenge = await sha256url(VERIFIER);
    assert.equal((await iniciar(gpt({ code_challenge: challenge }))).status, 400);
    // Un token de ChatGPT emitido antes deja de servir
    assert.equal((await rpc(TOKEN_W, 'tools/list')).status, 401);
    assert.equal((await rpc(TOKEN_R, 'tools/list')).status, 200);
});

test('revocar el uid corta el acceso al instante', async () => {
    env.MCP_ALLOWED_UIDS = 'uidB';
    assert.equal((await rpc(TOKEN_W, 'tools/list')).status, 401);
    assert.equal((await rpc(TOKEN_R, 'tools/list')).status, 401);
});

test('token antiguo (solo uid) funciona como Gemini de solo lectura', async () => {
    kv.set(`mcp:at:${await sha256url('token-viejo')}`, JSON.stringify({ uid: 'uidA' }));
    assert.deepEqual(await nombresHerramientas('token-viejo'), LECTURAS);
    kv.set(`mcp:rt:${await sha256url('rt-viejo')}`, JSON.stringify({ uid: 'uidA' }));
    const r = await canjear({ grant_type: 'refresh_token', refresh_token: 'rt-viejo', client_id: 'gemini-id', client_secret: 'gemini-secreto-prueba' });
    assert.equal(r.json.scope, 'finanzas.lectura');
});

// ============================ /mcp ============================

test('/mcp sin token: 401 con metadatos', async () => {
    const r = await rpc(null, 'tools/list');
    assert.equal(r.status, 401);
    assert.match(r.headers.get('WWW-Authenticate'), /resource_metadata=/);
    assert.equal((await rpc('inventado', 'tools/list')).status, 401);
});

test('token de lectura: no ve ni puede llamar herramientas de escritura', async () => {
    const init = (await rpc(TOKEN_R, 'initialize', { protocolVersion: '2025-06-18' })).json.result;
    assert.match(init.instructions.slice(0, 512), /solo lectura/);
    const tools = (await rpc(TOKEN_R, 'tools/list')).json.result.tools;
    assert.deepEqual(tools.map(t => t.name), LECTURAS);
    for (const t of tools) assert.equal(t.annotations.readOnlyHint, true);
    for (const n of ESCRITURAS) {
        const r = await llamar(TOKEN_R, n, { id: 't1', texto: 'x' });
        assert.equal(r.isError, true, n);
        assert.match(r.content[0].text, SOLO_LECTURA_CON_ESCRITURA.includes(n) ? /no está disponible/ : /solo lectura/, n);
    }
    assert.equal(escrituras().length, 0);
    assert.equal(registro.length, 0);
});

test('token de escritura: ve todas con anotaciones correctas', async () => {
    const init = (await rpc(TOKEN_W, 'initialize', { protocolVersion: '2025-06-18' })).json.result;
    assert.ok(init.instructions.length <= 512, 'las instrucciones caben en 512 caracteres');
    const ins = init.instructions.slice(0, 512);
    assert.match(ins, /crear, editar o borrar/);
    assert.match(ins, /COP/);
    assert.match(ins, /tambien/);
    assert.match(ins, /bóveda/);
    const tools = (await rpc(TOKEN_W, 'tools/list')).json.result.tools;
    assert.deepEqual(tools.map(t => t.name), [...LECTURAS, ...ESCRITURAS]);
    assert.deepEqual(HERRAMIENTAS_ESCRITURA.map(h => h.name), ESCRITURAS);
    for (const t of tools) {
        const a = t.annotations;
        assert.equal(typeof a.readOnlyHint, 'boolean'); assert.equal(typeof a.destructiveHint, 'boolean'); assert.equal(a.openWorldHint, false);
        assert.ok(t.description.length <= 600, `${t.name}: descripción demasiado larga`);
        if (ESCRITURAS.includes(t.name)) {
            const lectura = SOLO_LECTURA_CON_ESCRITURA.includes(t.name);
            assert.equal(a.readOnlyHint, lectura, t.name);
            assert.equal(a.destructiveHint, DESTRUCTIVAS(t.name), t.name);
            assert.equal(t.inputSchema.additionalProperties, false);
            assert.equal(t.inputSchema.type, 'object');
        }
    }
});

// ============================ Escritura: casos felices ============================

const sc = (r) => { assert.equal(r.isError, false, r.content?.[0]?.text); return r.structuredContent; };
const err = (r, patron) => { assert.equal(r.isError, true, JSON.stringify(r.structuredContent)); if (patron) assert.match(r.content[0].text, patron); };

test('registrar_movimiento: gasto con cuenta por nombre', async () => {
    const s = sc(await llamar(TOKEN_W, 'registrar_movimiento', { tipo: 'gasto', monto: 45000.5, categoria: 'Transporte', concepto: 'Taxi', fecha: '2026-12-01', cuenta: 'Nequi' }));
    const d = doc('uidA', 'transacciones', s.movimiento.id);
    assert.match(s.movimiento.id, /^[A-Za-z0-9]{20}$/);
    assert.deepEqual(Object.keys(d).sort(), ['categoria', 'concepto', 'createdAt', 'cuentaId', 'fecha', 'monto', 'origen', 'tipo']);
    assert.equal(d.tipo, 'gasto'); assert.equal(d.monto, 45000.5); assert.equal(d.categoria, 'Transporte'); assert.equal(d.concepto, 'Taxi');
    assert.equal(d.fecha, '2026-12-01'); assert.equal(d.cuentaId, 'c2'); assert.equal(d.origen, 'mcp'); assert.match(d.createdAt, ISO);
    assert.deepEqual(campos('uidA', 'transacciones', s.movimiento.id).monto, { doubleValue: 45000.5 });
    assert.equal(listas().length, 0, 'no debe leer colecciones enteras');
});

test('registrar_movimiento: ingreso por defecto hoy, concepto = categoría, monto entero', async () => {
    const s = sc(await llamar(TOKEN_W, 'registrar_movimiento', { tipo: 'ingreso', monto: 150000, categoria: 'Venta' }));
    const d = doc('uidA', 'transacciones', s.movimiento.id);
    assert.equal(d.fecha, hoy()); assert.equal(d.concepto, 'Venta'); assert.equal(d.cuentaId, null);
    assert.deepEqual(campos('uidA', 'transacciones', s.movimiento.id).monto, { integerValue: '150000' });
});

test('registrar_movimiento: pago de presupuesto normal marca pagado; por abonos enlaza', async () => {
    const s = sc(await llamar(TOKEN_W, 'registrar_movimiento', { tipo: 'gasto', monto: 1200000, categoria: 'Vivienda (Arriendo/Hipoteca)', concepto: 'Arriendo', presupuesto_id: 'p1', cuenta: 'c1' }));
    assert.equal(doc('uidA', 'presupuesto', 'p1').lastPaid, hoy().slice(0, 7));
    assert.equal(doc('uidA', 'transacciones', s.movimiento.id).presupuestoId, undefined);
    assert.equal(doc('uidA', 'transacciones', s.movimiento.id).cuentaId, 'c1');
    const s2 = sc(await llamar(TOKEN_W, 'registrar_movimiento', { tipo: 'gasto', monto: 80000, categoria: 'Mercado', presupuesto_id: 'p2' }));
    assert.equal(doc('uidA', 'transacciones', s2.movimiento.id).presupuestoId, 'p2');
    assert.equal(doc('uidA', 'presupuesto', 'p2').lastPaid, '');
    err(await llamar(TOKEN_W, 'registrar_movimiento', { tipo: 'ingreso', monto: 1, categoria: 'Venta', presupuesto_id: 'p2' }), /solo aplica a gastos/);
    err(await llamar(TOKEN_W, 'registrar_movimiento', { tipo: 'gasto', monto: 1, categoria: 'Otros', presupuesto_id: 'noexiste' }), /No existe/);
});

test('registrar_movimiento con presupuesto: un solo commit atómico (si falla, no queda nada)', async () => {
    const antes = fotoDocs();
    fallarCommitEn = ruta('uidA', 'presupuesto', 'p1');
    try {
        const r = await llamar(TOKEN_W, 'registrar_movimiento', { tipo: 'gasto', monto: 1200000, categoria: 'Vivienda (Arriendo/Hipoteca)', concepto: 'Arriendo', presupuesto_id: 'p1' });
        err(r, /No se pudo guardar/);
    } finally { fallarCommitEn = null; }
    assert.equal(fotoDocs(), antes, 'ni el gasto ni el presupuesto cambiaron');
    // Sin fallo: gasto y "pagado este mes" en el mismo commit
    const s = sc(await llamar(TOKEN_W, 'registrar_movimiento', { tipo: 'gasto', monto: 1200000, categoria: 'Vivienda (Arriendo/Hipoteca)', concepto: 'Arriendo', presupuesto_id: 'p1' }));
    assert.equal(commits.at(-1).length, 2);
    assert.deepEqual(commits.at(-1).map(c => c.tipo).sort(), ['actualizar', 'crear']);
    assert.equal(s.aviso, undefined);
    assert.deepEqual(s.tambien, [{ coleccion: 'presupuesto', id: 'p1', accion: 'actualizado' }]);
    assert.equal(doc('uidA', 'presupuesto', 'p1').lastPaid, hoy().slice(0, 7));
    assert.equal(doc('uidA', 'transacciones', s.movimiento.id).origen, 'mcp');
});

test('registrar_movimiento: validaciones', async () => {
    const base = { tipo: 'gasto', monto: 1000, categoria: 'Otros' };
    err(await llamar(TOKEN_W, 'registrar_movimiento', { ...base, monto: -5 }), /mayor que 0/);
    err(await llamar(TOKEN_W, 'registrar_movimiento', { ...base, monto: 0 }), /mayor que 0/);
    err(await llamar(TOKEN_W, 'registrar_movimiento', { ...base, monto: 2e12 }), /demasiado grande/);
    err(await llamar(TOKEN_W, 'registrar_movimiento', { ...base, monto: 'mil' }), /número/);
    err(await llamar(TOKEN_W, 'registrar_movimiento', { ...base, fecha: '2026-02-30' }), /fecha real/);
    err(await llamar(TOKEN_W, 'registrar_movimiento', { ...base, fecha: '30/01/2026' }), /AAAA-MM-DD/);
    err(await llamar(TOKEN_W, 'registrar_movimiento', { ...base, tipo: 'transferencia' }), /tipo/);
    err(await llamar(TOKEN_W, 'registrar_movimiento', { ...base, categoria: 'Pago de Deudas' }), /abonar_deuda/);
    err(await llamar(TOKEN_W, 'registrar_movimiento', { ...base, categoria: 'aporte inversion' }), /agregar_aporte_inversion/);
    err(await llamar(TOKEN_W, 'registrar_movimiento', { ...base, concepto: 'x'.repeat(201) }), /demasiado largo/);
    err(await llamar(TOKEN_W, 'registrar_movimiento', { ...base, cuenta: 'No existe' }), /No existe la cuenta/);
    err(await llamar(TOKEN_W, 'registrar_movimiento', { ...base, presupuesto_id: '../passwords/pw1' }), /inválido/);
    err(await llamar(TOKEN_W, 'registrar_movimiento', { ...base, esAhorro: true }), /Parámetro desconocido/);
    err(await llamar(TOKEN_W, 'registrar_movimiento', { monto: 1000, categoria: 'Otros' }), /tipo/);
    assert.equal(escrituras().length, 0);
});

test('editar_movimiento y borrar_movimiento: caso feliz', async () => {
    const s = sc(await llamar(TOKEN_W, 'editar_movimiento', { id: 'g1', monto: 25000, concepto: 'Pan y leche', fecha: '2026-11-03' }));
    assert.equal(s.movimiento.monto, 25000);
    const d = doc('uidA', 'transacciones', 'g1');
    assert.equal(d.monto, 25000); assert.equal(d.concepto, 'Pan y leche'); assert.equal(d.fecha, '2026-11-03'); assert.equal(d.cuentaId, 'c1'); assert.equal(d.categoria, 'Mercado');
    sc(await llamar(TOKEN_W, 'editar_movimiento', { id: 'i1', monto: 3100000 }));
    assert.equal(doc('uidA', 'transacciones', 'i1').monto, 3100000);
    sc(await llamar(TOKEN_W, 'borrar_movimiento', { id: 'g1' }));
    assert.equal(doc('uidA', 'transacciones', 'g1'), null);
    assert.equal(listas().length, 0);
});

test('editar/borrar movimiento: validaciones e ids raros', async () => {
    err(await llamar(TOKEN_W, 'editar_movimiento', { id: 'g1' }), /ningún cambio/);
    err(await llamar(TOKEN_W, 'editar_movimiento', { id: 'g1', monto: -1 }), /mayor que 0/);
    err(await llamar(TOKEN_W, 'editar_movimiento', { id: 'g1', fecha: '2026-13-01' }), /fecha real/);
    err(await llamar(TOKEN_W, 'editar_movimiento', { id: 'g1', categoria: 'Ahorro Metas' }), /aportar_meta/);
    err(await llamar(TOKEN_W, 'editar_movimiento', { id: 'g1', concepto: 'y'.repeat(500) }), /demasiado largo/);
    for (const malo of ['../g1', 'g1/../../passwords/pw1', 'a b', '', 'x'.repeat(129), 'g1?x=1', 'g1%2F..']) {
        err(await llamar(TOKEN_W, 'borrar_movimiento', { id: malo }), /inválido/);
    }
    err(await llamar(TOKEN_W, 'borrar_movimiento', { id: 123 }), /inválido/);
    err(await llamar(TOKEN_W, 'borrar_movimiento', { id: 'noexiste' }), /No existe/);
    assert.equal(escrituras().length, 0);
    assert.ok(doc('uidA', 'passwords', 'pw1'));
});

test('editar_movimiento: campos seguros en cualquier movimiento; monto solo con ajuste coherente', async () => {
    // Campos seguros en movimientos ligados
    for (const idm of ['a1', 'inv1', 'invh', 'deu1', 'deu2', 'tr1', 'rg1', 'i2', 'i3']) {
        sc(await llamar(TOKEN_W, 'editar_movimiento', { id: idm, concepto: `Nuevo ${idm}`, fecha: '2026-11-07' }));
        assert.equal(doc('uidA', 'transacciones', idm).concepto, `Nuevo ${idm}`);
    }
    // La categoría solo en movimientos normales
    for (const idm of ['a1', 'inv1', 'invh', 'deu1', 'deu2', 'tr1']) err(await llamar(TOKEN_W, 'editar_movimiento', { id: idm, categoria: 'Mercado' }), /la maneja la app/);
    // Monto de inversión y de su pago en pesos: se rechaza SOLO ese cambio, con el camino correcto
    err(await llamar(TOKEN_W, 'editar_movimiento', { id: 'inv1', monto: 5 }), /agregar_aporte_inversion/);
    err(await llamar(TOKEN_W, 'editar_movimiento', { id: 'invh', monto: 5 }), /quitar_aporte_inversion/);
    // Transferencia: monto sí, cuenta no
    sc(await llamar(TOKEN_W, 'editar_movimiento', { id: 'tr1', monto: 120000 }));
    assert.equal(doc('uidA', 'transacciones', 'tr1').monto, 120000);
    err(await llamar(TOKEN_W, 'editar_movimiento', { id: 'tr1', cuenta: 'c1' }), /registrar_transferencia/);
    // Ingreso con reglas: como en la app, se puede cambiar el monto (los aportes ya apartados se conservan)
    sc(await llamar(TOKEN_W, 'editar_movimiento', { id: 'i3', monto: 250000 }));
    assert.equal(doc('uidA', 'transacciones', 'i3').monto, 250000);
    // Abono a deuda identificado por nombre: ajusta la deuda en el mismo commit
    const s = sc(await llamar(TOKEN_W, 'editar_movimiento', { id: 'deu1', monto: 350000 }));
    assert.equal(doc('uidA', 'deudas', 'd1').montoPagado, 3050000);
    assert.deepEqual(s.tambien, [{ coleccion: 'deudas', id: 'd1', accion: 'actualizado' }]);
    // Abono sin deuda identificable: no se adivina
    err(await llamar(TOKEN_W, 'editar_movimiento', { id: 'deu2', monto: 1 }), /no sé qué deuda/);
    assert.equal(doc('uidA', 'transacciones', 'deu2').monto, 300000);
    // Cuenta: se asigna y se quita
    sc(await llamar(TOKEN_W, 'editar_movimiento', { id: 'i1', cuenta: 'Nequi' }));
    assert.equal(doc('uidA', 'transacciones', 'i1').cuentaId, 'c2');
    sc(await llamar(TOKEN_W, 'editar_movimiento', { id: 'i1', cuenta: '' }));
    assert.equal(doc('uidA', 'transacciones', 'i1').cuentaId, null);
    assert.equal(listas().length, 0);
});

test('editar_movimiento: monto de un aporte a meta ajusta la meta (aporte, ahorro y completada)', async () => {
    sembrar('uidA', 'metas', 'mE', { nombre: 'Moto', tipo: 'financiera', montoObjetivo: 1000000, ahorroActual: 900000, aportes: [{ monto: 400000, fecha: '2026-10-01' }, { monto: 500000, fecha: '2026-11-01', tx: 'aE' }], completada: false });
    sembrar('uidA', 'transacciones', 'aE', { tipo: 'gasto', monto: 500000, concepto: 'Ahorro → Moto', categoria: 'Ahorro Metas', fecha: '2026-11-01', esAhorro: true, metaId: 'mE' });
    const s = sc(await llamar(TOKEN_W, 'editar_movimiento', { id: 'aE', monto: 600000 }));
    const m = doc('uidA', 'metas', 'mE');
    assert.equal(m.ahorroActual, 1000000); assert.equal(m.completada, true);
    assert.deepEqual(m.aportes, [{ monto: 400000, fecha: '2026-10-01' }, { monto: 600000, fecha: '2026-11-01', tx: 'aE' }]);
    assert.deepEqual(s.tambien, [{ coleccion: 'metas', id: 'mE', accion: 'actualizado' }]);
    sc(await llamar(TOKEN_W, 'editar_movimiento', { id: 'aE', monto: 100000 }));
    const m2 = doc('uidA', 'metas', 'mE');
    assert.equal(m2.ahorroActual, 500000); assert.equal(m2.completada, false);
    assert.equal(m2.aportes[1].monto, 100000);
});

test('tareas rápidas: crear, actualizar, borrar y validaciones', async () => {
    const s = sc(await llamar(TOKEN_W, 'crear_tarea_rapida', { texto: '  Comprar leche  ' }));
    const d = doc('uidA', 'tareas', s.tarea.id);
    assert.deepEqual(Object.keys(d).sort(), ['creada', 'createdAt', 'hecha', 'hechaEn', 'origen', 'texto']);
    assert.equal(d.texto, 'Comprar leche'); assert.equal(d.hecha, false); assert.equal(d.hechaEn, null); assert.match(d.creada, ISO); assert.equal(d.origen, 'mcp');
    sc(await llamar(TOKEN_W, 'actualizar_tarea_rapida', { id: s.tarea.id, hecha: true }));
    assert.equal(doc('uidA', 'tareas', s.tarea.id).hecha, true);
    assert.match(doc('uidA', 'tareas', s.tarea.id).hechaEn, ISO);
    sc(await llamar(TOKEN_W, 'actualizar_tarea_rapida', { id: s.tarea.id, hecha: false, texto: 'Comprar leche deslactosada' }));
    assert.equal(doc('uidA', 'tareas', s.tarea.id).hechaEn, null);
    assert.equal(doc('uidA', 'tareas', s.tarea.id).texto, 'Comprar leche deslactosada');
    sc(await llamar(TOKEN_W, 'borrar_tarea_rapida', { id: s.tarea.id }));
    assert.equal(doc('uidA', 'tareas', s.tarea.id), null);
    err(await llamar(TOKEN_W, 'crear_tarea_rapida', { texto: 'x'.repeat(201) }), /demasiado largo/);
    err(await llamar(TOKEN_W, 'crear_tarea_rapida', { texto: '   ' }), /vacío/);
    err(await llamar(TOKEN_W, 'crear_tarea_rapida', {}), /Falta texto/);
    err(await llamar(TOKEN_W, 'actualizar_tarea_rapida', { id: 't1', hecha: 'sí' }), /true o false/);
    err(await llamar(TOKEN_W, 'actualizar_tarea_rapida', { id: '../t1', hecha: true }), /inválido/);
    err(await llamar(TOKEN_W, 'borrar_tarea_rapida', { id: 'noexiste' }), /No existe/);
});

test('tareas de proyecto: crear (por nombre e id), actualizar, borrar', async () => {
    const s = sc(await llamar(TOKEN_W, 'crear_tarea_proyecto', { proyecto: 'Casa', titulo: 'Comprar brochas', prioridad: 'baja', vence: '2026-12-24', la_hago_el: '2026-12-20', repetir: 'semanal', recordatorio: '2026-12-20 09:30' }));
    const d = doc('uidA', 'proyecto_items', s.tarea.id);
    assert.deepEqual(Object.keys(d).sort(), ['createdAt', 'estado', 'movedAt', 'origen', 'planeada', 'prioridad', 'proyectoId', 'recordatorio', 'repetir', 'tipo', 'titulo', 'vence']);
    assert.equal(d.proyectoId, 'pr1'); assert.equal(d.tipo, 'tarea'); assert.equal(d.estado, 'pendiente'); assert.equal(d.prioridad, 'baja');
    assert.equal(d.vence, '2026-12-24'); assert.equal(d.planeada, '2026-12-20'); assert.equal(d.repetir, 'semanal'); assert.equal(d.recordatorio, '2026-12-20T09:30');
    const s2 = sc(await llamar(TOKEN_W, 'crear_tarea_proyecto', { proyecto: 'pr1', titulo: 'Otra' }));
    const d2 = doc('uidA', 'proyecto_items', s2.tarea.id);
    assert.equal(d2.prioridad, 'media'); assert.equal(d2.vence, null); assert.equal(d2.planeada, null); assert.equal(d2.repetir, null); assert.equal(d2.recordatorio, null);
    sc(await llamar(TOKEN_W, 'actualizar_tarea_proyecto', { id: 'it1', estado: 'hecha', vence: '', descripcion: 'Dos manos\ncolor blanco' }));
    const it1 = doc('uidA', 'proyecto_items', 'it1');
    assert.equal(it1.estado, 'hecha'); assert.equal(it1.vence, null); assert.match(it1.movedAt, ISO); assert.equal(it1.descripcion, 'Dos manos\ncolor blanco'); assert.equal(it1.titulo, 'Pintar');
    sc(await llamar(TOKEN_W, 'borrar_tarea_proyecto', { id: s2.tarea.id }));
    assert.equal(doc('uidA', 'proyecto_items', s2.tarea.id), null);
    assert.equal(listas().length, 0);
});

test('tareas de proyecto: validaciones y protecciones', async () => {
    err(await llamar(TOKEN_W, 'crear_tarea_proyecto', { proyecto: 'No existe', titulo: 'x' }), /No existe el proyecto/);
    err(await llamar(TOKEN_W, 'crear_tarea_proyecto', { proyecto: 'Viejo', titulo: 'x' }), /archivado/);
    err(await llamar(TOKEN_W, 'crear_tarea_proyecto', { proyecto: 'Casa', titulo: 'x', vence: '2026-02-29' }), /fecha real/);
    err(await llamar(TOKEN_W, 'crear_tarea_proyecto', { proyecto: 'Casa', titulo: 'x', recordatorio: '2026-12-20 25:00' }), /hora inválida/);
    err(await llamar(TOKEN_W, 'crear_tarea_proyecto', { proyecto: 'Casa', titulo: 'x', repetir: 'cada rato' }), /repetir/);
    err(await llamar(TOKEN_W, 'crear_tarea_proyecto', { proyecto: 'Casa', titulo: 't'.repeat(201) }), /demasiado largo/);
    for (const id of ['it2', 'it3', 'it4', 'it5', 'it7']) {
        err(await llamar(TOKEN_W, 'actualizar_tarea_proyecto', { id, titulo: 'hack' }), /no es una tarea/);
        err(await llamar(TOKEN_W, 'borrar_tarea_proyecto', { id }), /no es una tarea/);
    }
    err(await llamar(TOKEN_W, 'actualizar_tarea_proyecto', { id: 'it1', estado: 'archivada' }), /estado/);
    err(await llamar(TOKEN_W, 'actualizar_tarea_proyecto', { id: 'it1', descripcion: 'd'.repeat(2001) }), /demasiado largo/);
    err(await llamar(TOKEN_W, 'actualizar_tarea_proyecto', { id: 'it1', proyectoId: 'otro' }), /Parámetro desconocido/);
    assert.equal(escrituras().length, 0);
});

test('metas: crear financiera y personal, actualizar pasos', async () => {
    const s = sc(await llamar(TOKEN_W, 'crear_meta', { nombre: 'Carro', tipo: 'financiera', monto_objetivo: 40000000, fecha_objetivo: '2030-01-01' }));
    const d = doc('uidA', 'metas', s.meta.id);
    assert.deepEqual(Object.keys(d).sort(), ['ahorroActual', 'aportes', 'checklist', 'completada', 'createdAt', 'fechaObjetivo', 'frecuencia', 'metaFinancieraId', 'montoObjetivo', 'nombre', 'origen', 'plazo', 'tipo']);
    assert.equal(d.tipo, 'financiera'); assert.equal(d.montoObjetivo, 40000000); assert.equal(d.ahorroActual, 0); assert.equal(d.plazo, 'mediano'); assert.equal(d.frecuencia, 'mensual'); assert.deepEqual(d.aportes, []);
    const p = sc(await llamar(TOKEN_W, 'crear_meta', { nombre: 'Meditar', tipo: 'personal', plazo: 'corto' }));
    const dp = doc('uidA', 'metas', p.meta.id);
    assert.deepEqual(Object.keys(dp).sort(), ['ahorroActual', 'checklist', 'completada', 'createdAt', 'metaFinancieraId', 'montoObjetivo', 'nombre', 'origen', 'plazo', 'tipo']);
    assert.equal(dp.plazo, 'corto'); assert.equal(dp.montoObjetivo, 0);
    const u = sc(await llamar(TOKEN_W, 'actualizar_meta', { id: 'm2', marcar_paso: { indice: 1, hecho: true }, agregar_paso: 'Libro 3' }));
    assert.deepEqual(u.meta.pasos, [{ indice: 0, texto: 'Libro 1', hecho: true }, { indice: 1, texto: 'Libro 2', hecho: true }, { indice: 2, texto: 'Libro 3', hecho: false }]);
    assert.deepEqual(doc('uidA', 'metas', 'm2').checklist, [{ texto: 'Libro 1', completado: true }, { texto: 'Libro 2', completado: true }, { texto: 'Libro 3', completado: false }]);
    sc(await llamar(TOKEN_W, 'actualizar_meta', { id: 'm1', nombre: 'Viaje a Japón', completada: true }));
    const m1 = doc('uidA', 'metas', 'm1');
    assert.equal(m1.nombre, 'Viaje a Japón'); assert.equal(m1.completada, true); assert.equal(m1.ahorroActual, 50000);
});

test('metas: validaciones (no toca ahorro ni aportes)', async () => {
    err(await llamar(TOKEN_W, 'crear_meta', { nombre: 'X', tipo: 'financiera' }), /monto_objetivo/);
    err(await llamar(TOKEN_W, 'crear_meta', { nombre: 'X', tipo: 'financiera', monto_objetivo: -10 }), /mayor que 0/);
    err(await llamar(TOKEN_W, 'crear_meta', { nombre: 'X', tipo: 'financiera', monto_objetivo: 10, fecha_objetivo: '2020-01-01' }), /pasado/);
    err(await llamar(TOKEN_W, 'crear_meta', { nombre: 'X', tipo: 'personal', monto_objetivo: 10 }), /no llevan monto/);
    err(await llamar(TOKEN_W, 'crear_meta', { nombre: 'n'.repeat(121), tipo: 'personal' }), /demasiado largo/);
    err(await llamar(TOKEN_W, 'actualizar_meta', { id: 'm1', ahorroActual: 9e9 }), /Parámetro desconocido/);
    err(await llamar(TOKEN_W, 'actualizar_meta', { id: 'm1', aportes: [] }), /Parámetro desconocido/);
    err(await llamar(TOKEN_W, 'actualizar_meta', { id: 'm2', marcar_paso: { indice: 5, hecho: true } }), /entre 0 y 1/);
    err(await llamar(TOKEN_W, 'actualizar_meta', { id: 'm1', marcar_paso: { indice: 0, hecho: true } }), /no tiene pasos/);
    err(await llamar(TOKEN_W, 'actualizar_meta', { id: 'm2', agregar_paso: 'p'.repeat(201) }), /demasiado largo/);
    assert.equal(escrituras().length, 0);
});

test('presupuesto y topes', async () => {
    const s = sc(await llamar(TOKEN_W, 'crear_item_presupuesto', { concepto: 'Internet', monto: 90000, categoria: 'Servicios Públicos', dia_pago: 15 }));
    const d = doc('uidA', 'presupuesto', s.item.id);
    assert.deepEqual(Object.keys(d).sort(), ['categoria', 'concepto', 'createdAt', 'diaPago', 'lastPaid', 'monto', 'origen', 'porAbonos', 'recurrente']);
    assert.equal(d.lastPaid, ''); assert.equal(d.recurrente, true); assert.equal(d.porAbonos, false); assert.equal(d.diaPago, 15);
    const s2 = sc(await llamar(TOKEN_W, 'crear_item_presupuesto', { concepto: 'Gasolina', monto: 200000, por_abonos: true }));
    assert.equal(doc('uidA', 'presupuesto', s2.item.id).categoria, 'Otros');
    assert.equal(doc('uidA', 'presupuesto', s2.item.id).diaPago, null);
    sc(await llamar(TOKEN_W, 'actualizar_item_presupuesto', { id: 'p1', monto: 1300000, pagado_este_mes: true, dia_pago: 0 }));
    const p1 = doc('uidA', 'presupuesto', 'p1');
    assert.equal(p1.monto, 1300000); assert.equal(p1.lastPaid, hoy().slice(0, 7)); assert.equal(p1.diaPago, null);
    sc(await llamar(TOKEN_W, 'borrar_item_presupuesto', { id: s2.item.id }));
    assert.equal(doc('uidA', 'presupuesto', s2.item.id), null);
    err(await llamar(TOKEN_W, 'crear_item_presupuesto', { concepto: 'X', monto: -1 }), /mayor que 0/);
    err(await llamar(TOKEN_W, 'crear_item_presupuesto', { concepto: 'X', monto: 1, dia_pago: 32 }), /entre 1 y 31/);
    err(await llamar(TOKEN_W, 'actualizar_item_presupuesto', { id: 'p1', lastPaid: '2026-01' }), /Parámetro desconocido/);
    // Topes: actualiza el existente y crea uno nuevo
    sc(await llamar(TOKEN_W, 'fijar_tope', { categoria: 'Mercado', limite: 900000 }));
    assert.equal(doc('uidA', 'limites', 'l1').limite, 900000);
    const t = sc(await llamar(TOKEN_W, 'fijar_tope', { categoria: 'Transporte', limite: 300000 }));
    assert.equal(t.tope.creado, true);
    const nl = doc('uidA', 'limites', t.tope.id);
    assert.equal(nl.categoria, 'Transporte'); assert.equal(nl.limite, 300000);
    err(await llamar(TOKEN_W, 'fijar_tope', { categoria: 'Ropa', limite: 0 }), /mayor que 0/);
    assert.equal(listas().length, 0);
});

test('marcar_habito', async () => {
    const s = sc(await llamar(TOKEN_W, 'marcar_habito', { id: 'h1', hecho: true }));
    assert.equal(s.habito.fecha, hoy());
    assert.deepEqual(doc('uidA', 'habitos', 'h1').historial, ['2026-11-01', hoy()]);
    sc(await llamar(TOKEN_W, 'marcar_habito', { id: 'h1', hecho: false, fecha: '2026-11-01' }));
    assert.deepEqual(doc('uidA', 'habitos', 'h1').historial, [hoy()]);
    err(await llamar(TOKEN_W, 'marcar_habito', { id: 'h1', hecho: true, fecha: '2099-01-01' }), /futura/);
    err(await llamar(TOKEN_W, 'marcar_habito', { id: 'h1', hecho: true, fecha: '2001-01-01' }), /último año/);
    err(await llamar(TOKEN_W, 'marcar_habito', { id: 'h1', hecho: true, fecha: 'ayer' }), /AAAA-MM-DD/);
    err(await llamar(TOKEN_W, 'marcar_habito', { id: 'h1' }), /true o false/);
});

test('recordatorios: crear, actualizar, borrar y protección del sistema', async () => {
    const s = sc(await llamar(TOKEN_W, 'crear_recordatorio', { titulo: 'Gimnasio', hora: '6:30', dias: ['lunes', 'Miercoles', 'viernes'] }));
    const d = doc('uidA', 'recordatorios', s.recordatorio.id);
    assert.deepEqual(Object.keys(d).sort(), ['activo', 'createdAt', 'dias', 'emoji', 'habitoId', 'hora', 'mensaje', 'origen', 'tipo', 'titulo']);
    assert.equal(d.tipo, 'hora'); assert.equal(d.hora, '06:30'); assert.deepEqual(d.dias, [1, 3, 5]); assert.equal(d.emoji, '🔔'); assert.equal(d.activo, true); assert.equal(d.habitoId, null);
    const u = sc(await llamar(TOKEN_W, 'crear_recordatorio', { titulo: 'Cita médica', hora: '14:00', fecha: '2099-03-01' }));
    const du = doc('uidA', 'recordatorios', u.recordatorio.id);
    assert.equal(du.tipo, 'unico'); assert.equal(du.fecha, '2099-03-01'); assert.deepEqual(du.dias, []);
    sc(await llamar(TOKEN_W, 'actualizar_recordatorio', { id: 'sistema-tareas', hora: '08:15', activo: false }));
    const st = doc('uidA', 'recordatorios', 'sistema-tareas');
    assert.equal(st.hora, '08:15'); assert.equal(st.activo, false); assert.equal(st.titulo, 'Tareas rápidas');
    err(await llamar(TOKEN_W, 'actualizar_recordatorio', { id: 'sistema-tareas', titulo: 'hack' }), /solo permiten cambiar hora y activo/);
    err(await llamar(TOKEN_W, 'borrar_recordatorio', { id: 'sistema-tareas' }), /no se borran/);
    assert.ok(doc('uidA', 'recordatorios', 'sistema-tareas'));
    err(await llamar(TOKEN_W, 'actualizar_recordatorio', { id: 'r2', hora: '09:00' }), /intervalo/);
    err(await llamar(TOKEN_W, 'actualizar_recordatorio', { id: 'r1', fecha: '2099-01-01' }), /únicos/);
    sc(await llamar(TOKEN_W, 'actualizar_recordatorio', { id: 'r1', titulo: 'Pastilla de la noche', hora: '21:00', dias: [] }));
    assert.equal(doc('uidA', 'recordatorios', 'r1').hora, '21:00');
    sc(await llamar(TOKEN_W, 'borrar_recordatorio', { id: 'r1' }));
    assert.equal(doc('uidA', 'recordatorios', 'r1'), null);
    err(await llamar(TOKEN_W, 'crear_recordatorio', { titulo: 'X', hora: '24:00' }), /HH:MM/);
    err(await llamar(TOKEN_W, 'crear_recordatorio', { titulo: 'X', hora: '08:00', fecha: '2020-01-01' }), /ya pasó/);
    err(await llamar(TOKEN_W, 'crear_recordatorio', { titulo: 'X', hora: '08:00', dias: ['juernes'] }), /Día inválido/);
    err(await llamar(TOKEN_W, 'crear_recordatorio', { titulo: 'X'.repeat(121), hora: '08:00' }), /demasiado largo/);
    err(await llamar(TOKEN_W, 'crear_recordatorio', { titulo: 'X', hora: '08:00', mensaje: 'm'.repeat(501) }), /demasiado largo/);
});

// ============================ Aislamiento y listas cerradas ============================

test('un uid no puede leer ni escribir documentos de otro', async () => {
    err(await llamar(TOKEN_W, 'editar_movimiento', { id: 'gB', monto: 1 }), /No existe/);
    err(await llamar(TOKEN_W, 'borrar_movimiento', { id: 'gB' }), /No existe/);
    err(await llamar(TOKEN_W, 'borrar_tarea_rapida', { id: 'tB' }), /No existe/);
    err(await llamar(TOKEN_W, 'borrar_recordatorio', { id: 'rB' }), /No existe/);
    assert.ok(doc('uidB', 'transacciones', 'gB')); assert.ok(doc('uidB', 'tareas', 'tB')); assert.ok(doc('uidB', 'recordatorios', 'rB'));
    const mov = (await llamar(TOKEN_W, 'movimientos', { desde: '2026-01-01', hasta: '2026-12-31' })).structuredContent;
    assert.ok(!mov.movimientos.some(m => m.id === 'gB'));
    // Todo lo que se tocó fue bajo users/uidA
    assert.ok(registro.length > 0);
    for (const x of registro) assert.ok(x.ruta.startsWith(`${PREFIJO}uidA/`), x.ruta);
    // Token de B ve lo suyo
    const tB = (await tokenChatGPT({ uid: 'uidB' })).access_token;
    const s = sc(await llamar(tB, 'crear_tarea_rapida', { texto: 'Solo de B' }));
    assert.ok(doc('uidB', 'tareas', s.tarea.id));
    assert.equal(doc('uidA', 'tareas', s.tarea.id), null);
});

test('colecciones fuera de la lista nunca se escriben (aunque se fuerce)', async () => {
    // Lista cerrada de prohibidas: la bóveda y el coach.
    assert.deepEqual([...COLECCIONES_PROHIBIDAS].sort(), ['coach_memoria', 'coach_mensajes', 'coach_perfil', 'passwords', 'proyecto_credenciales', 'vault_config']);
    for (const c of COLECCIONES_PROHIBIDAS) assert.ok(!COLECCIONES_ESCRIBIBLES.has(c), c);
    for (const col of [...COLECCIONES_PROHIBIDAS, 'patrimonio', 'hoja', 'archivos', '../passwords', 'transacciones/x/passwords', 'transacciones/../passwords']) {
        await assert.rejects(crearDoc(env, 'uidA', col, { x: 1 }), /no permitida/, col);
        await assert.rejects(actualizarDoc(env, 'uidA', col, 'pw1', { x: 1 }), /no permitida/, col);
        await assert.rejects(borrarDoc(env, 'uidA', col, 'pw1'), /no permitida/, col);
        await assert.rejects(leerDoc(env, 'uidA', col, 'pw1'), /no permitida/, col);
        await assert.rejects(consultar(env, 'uidA', col, 'sitio', 'banco'), /no permitida/, col);
        await assert.rejects(commit(env, 'uidA', [{ tipo: 'borrar', coleccion: col, id: 'pw1' }]), /no permitida/, col);
        await assert.rejects(commit(env, 'uidA', [{ tipo: 'borrar', coleccion: 'tareas', id: 't1' }, { tipo: 'crear', coleccion: col, id: 'x1', datos: { x: 1 } }]), /no permitida/, col);
    }
    assert.ok(doc('uidA', 'tareas', 't1'), 'un commit con una colección prohibida no aplica nada');
    await assert.rejects(commit(env, 'uidA', [{ tipo: 'borrar', coleccion: 'tareas', id: '../t1' }]), /id inválido/);
    await assert.rejects(commit(env, '../uidB', [{ tipo: 'borrar', coleccion: 'tareas', id: 't1' }]), /uid inválido/);
    await assert.rejects(commit(env, 'uidA', [{ tipo: 'actualizar', coleccion: 'tareas', id: 't1', datos: { 'a.b': 1 } }]), /campo inválido/);
    await assert.rejects(commit(env, 'uidA', [{ tipo: 'borrar', coleccion: 'tareas', id: 't1' }, { tipo: 'borrar', coleccion: 'tareas', id: 't1' }]), /repetido/);
    await assert.rejects(crearDoc(env, '../uidB', 'tareas', { x: 1 }), /uid inválido/);
    await assert.rejects(borrarDoc(env, 'uidA', 'tareas', '../t1'), /id inválido/);
    await assert.rejects(actualizarDoc(env, 'uidA', 'tareas', 't1', { 'a.b': 1 }), /campo inválido/);
    await assert.rejects(consultar(env, 'uidA', 'tareas', 'a`b', 1), /campo inválido/);
    // Por MCP: parámetros extra para forzar otra colección se rechazan
    err(await llamar(TOKEN_W, 'crear_tarea_rapida', { texto: 'x', coleccion: 'passwords' }), /Parámetro desconocido/);
    err(await llamar(TOKEN_W, 'borrar_tarea_rapida', { id: 'pw1' }), /No existe/);
    assert.equal(escrituras().length, 0);
    assert.equal(commits.length, 0);
    for (const [c, i] of [['passwords', 'pw1'], ['vault_config', 'config'], ['proyecto_credenciales', 'cr1'], ['coach_memoria', 'cm1']]) assert.ok(doc('uidA', c, i), c);
});

// ============================ Lectura ============================

// Quita los campos agregados después (ids, pasos, aportes, datos de inversiones) para comparar con la versión anterior.
const NUEVOS = ['id', 'pasos', 'lista_aportes', 'tasa_interes', 'ticker', 'valor_manual', 'inversion_id'];
const sinIds = (v) => {
    if (Array.isArray(v)) return v.map(sinIds);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k]) => !NUEVOS.includes(k)).map(([k, x]) => [k, sinIds(x)]));
    return v;
};

test('las 8 herramientas de lectura devuelven lo mismo que antes más id', async () => {
    const llamadas = [
        ['resumen_financiero', {}], ['resumen_financiero', { mes: '2026-11' }],
        ['movimientos', { desde: '2026-01-01', hasta: '2026-12-31' }], ['movimientos', { tipo: 'gasto', desde: '2026-10-01', hasta: '2026-12-31', limite: 3 }],
        ['presupuesto', { mes: '2026-11' }], ['metas', {}], ['metas', { tipo: 'personales' }], ['inversiones', {}], ['deudas', {}],
        ['cuentas', {}], ['habitos_rutina_recordatorios', {}],
    ];
    for (const [name, args] of llamadas) {
        const nuevo = await llamar(TOKEN_R, name, args);
        const viejo = (await rpc(TOKEN_R, 'tools/call', { name, arguments: args }, { handler: mcpPostBase })).json.result;
        assert.equal(nuevo.isError, false, name);
        assert.deepEqual(sinIds(nuevo.structuredContent), viejo.structuredContent, name);
    }
    // Los ids agregados
    const mov = (await llamar(TOKEN_R, 'movimientos', { desde: '2026-01-01', hasta: '2026-12-31' })).structuredContent.movimientos;
    assert.ok(mov.every(m => typeof m.id === 'string'));
    const pres = (await llamar(TOKEN_R, 'presupuesto', {})).structuredContent;
    assert.deepEqual(pres.pagos_planeados.map(p => p.id).sort(), ['p1', 'p2']);
    assert.deepEqual(pres.topes_de_gasto.map(t => t.id), ['l1']);
    const metas = (await llamar(TOKEN_R, 'metas', {})).structuredContent;
    assert.equal(metas.financieras[0].id, 'm1');
    assert.deepEqual(metas.personales[0].pasos, [{ indice: 0, texto: 'Libro 1', hecho: true }, { indice: 1, texto: 'Libro 2', hecho: false }]);
    assert.equal((await llamar(TOKEN_R, 'deudas', {})).structuredContent.deudas[0].id, 'd1');
    assert.deepEqual((await llamar(TOKEN_R, 'cuentas', {})).structuredContent.cuentas.map(c => c.id), ['c1', 'c2']);
    const hrr = (await llamar(TOKEN_R, 'habitos_rutina_recordatorios', {})).structuredContent;
    assert.equal(hrr.habitos[0].id, 'h1'); assert.equal(hrr.rutina_semanal.lunes[0].id, 'ru1');
    assert.ok(hrr.recordatorios.some(r => r.id === 'sistema-tareas'));
});

test('proyectos (lectura): incluye estado y filtra por estado sin quitar lo que ya devolvía', async () => {
    sembrar('uidA', 'proyectos', 'pr3', { nombre: 'Pausa', estado: 'pausado' });
    sembrar('uidA', 'proyectos', 'pr4', { nombre: 'Sin estado' });
    const todos = (await llamar(TOKEN_R, 'proyectos', {})).structuredContent.proyectos;
    assert.deepEqual(todos.map(p => [p.id, p.estado]).sort(), [['pr1', 'activo'], ['pr3', 'pausado'], ['pr4', 'activo']]);
    const pausados = (await llamar(TOKEN_R, 'proyectos', { estado: 'pausado' })).structuredContent.proyectos;
    assert.deepEqual(pausados.map(p => p.id), ['pr3']);
    assert.deepEqual((await llamar(TOKEN_R, 'proyectos', { estado: 'archivado' })).structuredContent.proyectos, [], 'los archivados siguen sin salir');
});

test('tareas_rapidas y proyectos (sin contactos, archivos, notas ni mapa)', async () => {
    const t = (await llamar(TOKEN_R, 'tareas_rapidas', {})).structuredContent;
    assert.deepEqual(t.tareas.map(x => x.id), ['t1']);
    const todas = (await llamar(TOKEN_R, 'tareas_rapidas', { estado: 'todas' })).structuredContent;
    assert.deepEqual(todas.tareas.map(x => x.id), ['t1', 't2']);
    const r = await llamar(TOKEN_R, 'proyectos', {});
    const p = r.structuredContent;
    assert.deepEqual(p.proyectos.map(x => x.id), ['pr1']);
    const casa = p.proyectos[0];
    assert.deepEqual(casa.tareas.map(x => x.id), ['it1']);
    assert.deepEqual(casa.avances.map(x => x.id), ['it4']);
    assert.deepEqual(casa.metas.map(x => x.id), ['it5']);
    assert.equal(casa.tareas_hechas, 1);
    const texto = JSON.stringify(r);
    for (const prohibido of ['secreto-del-mapa', 'Juan Contacto', '3000000000', 'nota-privada', 'plano.pdf', 'mapa', 'no-debe-salir']) assert.ok(!texto.includes(prohibido), prohibido);
    const conHechas = (await llamar(TOKEN_R, 'proyectos', { proyecto: 'casa', incluir_hechas: true })).structuredContent;
    assert.deepEqual(conHechas.proyectos[0].tareas.map(x => x.id).sort(), ['it1', 'it6']);
    // Ninguna lectura toca colecciones privadas
    for (const x of registro) assert.ok(!/\/(passwords|vault_config|proyecto_credenciales|diario|coach_)/.test(x.ruta), x.ruta);
});

// ============================ Escritura completa: cascadas ============================

// La cascada real de la app: se extrae `borrarMovimiento` de src/App.jsx y se ejecuta con un
// writeBatch en memoria sobre los mismos datos. Así la prueba compara contra el código de la
// app (si la app cambia, esta prueba lo nota).
const fuenteApp = readFileSync(path.join(process.env.F360_RAIZ || process.cwd(), 'src/App.jsx'), 'utf8').replace(/\r\n/g, '\n');
const iniApp = fuenteApp.indexOf('    const borrarMovimiento = async (id) => {');
const finApp = fuenteApp.indexOf('\n    };\n', iniApp);
assert.ok(iniApp > 0 && finApp > iniApp, 'no encontré borrarMovimiento en src/App.jsx');
const fabricaBorrarApp = new Function('writeBatch', 'doc', 'db', 'user', 'appId', 'esPosicionInversion', 'aportesDe', 'indiceAporte', 'sinEsperarServidor', 'transacciones', 'metas',
    `${fuenteApp.slice(iniApp, finApp + 7)}\nreturn borrarMovimiento;`);

// Estado (transacciones y metas de uidA) que dejaría la app al borrar `id`.
async function estadoSegunApp(id) {
    const lista = (col) => Object.entries(coleccion('uidA', col)).map(([i, d]) => ({ id: i, ...d }));
    const ops = [];
    const writeBatch = () => ({ delete: (r) => ops.push(['borrar', r]), update: (r, d) => ops.push(['actualizar', r, d]), commit: async () => {} });
    const refDoc = (_db, rutaCol, i) => ({ col: rutaCol.split('/').pop(), id: i });
    const borrar = fabricaBorrarApp(writeBatch, refDoc, {}, { uid: 'uidA' }, 'app', esPosicionInversion, aportesDe, indiceAporte, (p) => p, lista('transacciones'), lista('metas'));
    await borrar(id);
    const estado = { transacciones: coleccion('uidA', 'transacciones'), metas: coleccion('uidA', 'metas') };
    for (const [op, r, d] of ops) {
        if (op === 'borrar') delete estado[r.col][r.id];
        else estado[r.col][r.id] = { ...estado[r.col][r.id], ...d };
    }
    return estado;
}
const estadoActual = () => ({ transacciones: coleccion('uidA', 'transacciones'), metas: coleccion('uidA', 'metas') });

// Datos como los deja la app: un ingreso con reglas que apartó a una meta, a una inversión en USD
// (con gasto en pesos hijo) y a una en COP (sin gasto hijo); una meta vinculada a la inversión USD;
// un aporte manual antiguo sin enlace en la meta.
function sembrarCascada() {
    const A = 'uidA';
    sembrar(A, 'metas', 'mV', { nombre: 'Vacaciones', tipo: 'financiera', montoObjetivo: 1000000, ahorroActual: 1000000, completada: true, fechaObjetivo: '2027-06-01', frecuencia: 'mensual', checklist: [],
        aportes: [{ monto: 300000, fecha: '2026-10-05' }, { monto: 200000, fecha: '2026-11-10', regla: 'rgV', tx: 'aR' }, { monto: 500000, fecha: '2026-11-12' }] });
    sembrar(A, 'transacciones', 'iR', { tipo: 'ingreso', monto: 2000000, categoria: 'Salario', concepto: 'Quincena', fecha: '2026-11-10', reglasProcesadas: ['rgV', 'rgU', 'rgC'] });
    sembrar(A, 'transacciones', 'aR', { tipo: 'gasto', monto: 200000, concepto: 'Ahorro → Vacaciones', categoria: 'Ahorro Metas', fecha: '2026-11-10', esAhorro: true, metaId: 'mV', origenIngreso: 'iR', reglaId: 'rgV', createdAt: '2026-11-10T15:00:00.000Z' });
    sembrar(A, 'transacciones', 'invU', { tipo: 'inversion_patrimonio', esInversion: true, afectaBalance: false, moneda: 'USD', monto: 150, concepto: 'ETF', categoria: 'Aporte Inversión', subTipo: 'Acciones / Bolsa', ticker: 'SPY', fecha: '2026-09-01', utilidad: 10,
        aportes: [{ id: 'u0', monto: 100, fecha: '2026-09-01' }, { id: 'uR', monto: 50, fecha: '2026-11-10', regla: 'rgU', origenIngreso: 'iR', tasa: 4000, cop: 200000, txId: 'hU' }] });
    sembrar(A, 'transacciones', 'hU', { tipo: 'gasto', esInversion: true, afectaBalance: true, moneda: 'COP', monto: 200000, concepto: 'Aporte → ETF (US$50)', categoria: 'Aporte Inversión', inversionId: 'invU', aporteId: 'uR', origenIngreso: 'iR', reglaId: 'rgU', fecha: '2026-11-10' });
    sembrar(A, 'transacciones', 'invC', { tipo: 'gasto', esInversion: true, afectaBalance: true, moneda: 'COP', monto: 600000, concepto: 'CDT Banco', categoria: 'Aporte Inversión', subTipo: 'CDT / Renta Fija', tasaInteres: 11, fecha: '2026-08-01', utilidad: 0,
        aportes: [{ id: 'c0', monto: 500000, fecha: '2026-08-01' }, { id: 'cR', monto: 100000, fecha: '2026-11-10', regla: 'rgC', origenIngreso: 'iR' }] });
    sembrar(A, 'metas', 'mU', { nombre: 'Retiro', tipo: 'financiera', montoObjetivo: 10000, ahorroActual: 0, aportes: [], inversionId: 'invU', completada: false });
    sembrar(A, 'transacciones', 'aM', { tipo: 'gasto', monto: 500000, concepto: 'Ahorro → Vacaciones', categoria: 'Ahorro Metas', fecha: '2026-11-12', esAhorro: true, metaId: 'mV' });
}

// Borra con el conector y compara con lo que habría dejado la app.
async function borrarYComparar(id, extra = {}) {
    const esperado = await estadoSegunApp(id);
    const s = sc(await llamar(TOKEN_W, 'borrar_movimiento', { id, ...extra }));
    assert.deepEqual(estadoActual(), esperado, `borrar ${id}: distinto de la app`);
    assert.equal(listas().length, 0, 'no debe leer colecciones enteras');
    return s;
}
const tambienOrdenado = (s) => [...s.tambien].sort((a, b) => `${a.coleccion}${a.id}`.localeCompare(`${b.coleccion}${b.id}`));

test('cascada: borrar un ingreso con reglas = la app (aportes a meta, a inversión USD con hijo y a inversión COP)', async () => {
    sembrarCascada();
    const s = await borrarYComparar('iR');
    assert.equal(doc('uidA', 'transacciones', 'aR'), null);
    assert.equal(doc('uidA', 'transacciones', 'hU'), null);
    assert.deepEqual(doc('uidA', 'transacciones', 'invU').aportes.map(a => a.id), ['u0']);
    assert.equal(doc('uidA', 'transacciones', 'invU').monto, 100);
    assert.deepEqual(doc('uidA', 'transacciones', 'invC').aportes.map(a => a.id), ['c0']);
    assert.equal(doc('uidA', 'transacciones', 'invC').monto, 500000);
    const mV = doc('uidA', 'metas', 'mV');
    assert.equal(mV.ahorroActual, 800000); assert.equal(mV.completada, false);
    assert.deepEqual(mV.aportes, [{ monto: 300000, fecha: '2026-10-05' }, { monto: 500000, fecha: '2026-11-12' }]);
    assert.deepEqual(tambienOrdenado(s), [
        { coleccion: 'metas', id: 'mV', accion: 'actualizado' },
        { coleccion: 'transacciones', id: 'aR', accion: 'borrado' },
        { coleccion: 'transacciones', id: 'hU', accion: 'borrado' },
        { coleccion: 'transacciones', id: 'invC', accion: 'actualizado' },
        { coleccion: 'transacciones', id: 'invU', accion: 'actualizado' },
    ]);
    assert.match(s.mensaje, /También:/);
    assert.equal(commits.length, 1, 'todo en un solo commit');
});

test('cascada: aporte a meta enlazado, aporte antiguo sin enlace y piso 0 = la app', async () => {
    sembrarCascada();
    await borrarYComparar('aR');
    assert.deepEqual(doc('uidA', 'metas', 'mV').aportes.map(a => a.monto), [300000, 500000]);
    await borrarYComparar('aM'); // se empareja por monto y fecha (indiceAporte)
    assert.deepEqual(doc('uidA', 'metas', 'mV').aportes, [{ monto: 300000, fecha: '2026-10-05' }]);
    // Piso 0: la meta tenía menos ahorro del que se devuelve
    sembrar('uidA', 'metas', 'mP', { nombre: 'Poco', tipo: 'financiera', montoObjetivo: 100000, ahorroActual: 10000, aportes: [], completada: false });
    sembrar('uidA', 'transacciones', 'aP', { tipo: 'gasto', monto: 50000, concepto: 'Ahorro → Poco', categoria: 'Ahorro Metas', fecha: '2026-11-01', esAhorro: true, metaId: 'mP' });
    await borrarYComparar('aP');
    assert.equal(doc('uidA', 'metas', 'mP').ahorroActual, 0);
    // Sin metaId: la meta se busca por el nombre del concepto (como la app)
    sembrar('uidA', 'transacciones', 'aN', { tipo: 'gasto', monto: 300000, concepto: 'Ahorro → Vacaciones', categoria: 'Ahorro Metas', fecha: '2026-10-05', esAhorro: true });
    await borrarYComparar('aN');
    assert.equal(doc('uidA', 'metas', 'mV').ahorroActual, 0);
    // metaId de una meta borrada: tampoco hay a dónde devolver (como la app)
    sembrar('uidA', 'transacciones', 'aX', { tipo: 'gasto', monto: 1000, concepto: 'Ahorro → No existe', categoria: 'Ahorro Metas', fecha: '2026-10-05', esAhorro: true, metaId: 'borrada' });
    await borrarYComparar('aX');
});

test('cascada: inversión (hijos y metas vinculadas), su pago en pesos y transferencia = la app', async () => {
    sembrarCascada();
    await borrarYComparar('hU');
    assert.deepEqual(doc('uidA', 'transacciones', 'invU').aportes.map(a => a.id), ['u0']);
    sembrarCascada();
    const s = await borrarYComparar('invU');
    assert.equal(doc('uidA', 'transacciones', 'hU'), null);
    assert.equal(doc('uidA', 'metas', 'mU').inversionId, null);
    assert.deepEqual(tambienOrdenado(s), [{ coleccion: 'metas', id: 'mU', accion: 'actualizado' }, { coleccion: 'transacciones', id: 'hU', accion: 'borrado' }]);
    await borrarYComparar('inv1'); // inversión antigua con un gasto hijo cuyo aporte no está en su lista
    await borrarYComparar('tr1');
    await borrarYComparar('i2'); // ingreso sin reglasProcesadas con un aporte de ahorro hijo (a1)
    assert.equal(doc('uidA', 'transacciones', 'a1'), null);
    await borrarYComparar('rg1');
    await borrarYComparar('g1');
    // Pago en pesos cuya inversión ya no existe: como la app, se borra solo el movimiento pedido
    sembrar('uidA', 'transacciones', 'iO', { tipo: 'ingreso', monto: 10, categoria: 'Venta', concepto: 'Venta', fecha: '2026-11-01', reglasProcesadas: ['r'] });
    sembrar('uidA', 'transacciones', 'hO', { tipo: 'gasto', esInversion: true, monto: 5, categoria: 'Aporte Inversión', concepto: 'Aporte → Nada', inversionId: 'noExiste', aporteId: 'x', origenIngreso: 'iO', fecha: '2026-11-01' });
    await borrarYComparar('iO');
    assert.ok(doc('uidA', 'transacciones', 'hO'));
    await borrarYComparar('hO');
});

test('cascada: borrar_inversion solo acepta inversiones y hace lo mismo que la app', async () => {
    sembrarCascada();
    err(await llamar(TOKEN_W, 'borrar_inversion', { id: 'g1' }), /no es una inversión/);
    err(await llamar(TOKEN_W, 'borrar_inversion', { id: 'hU' }), /no es una inversión/);
    const esperado = await estadoSegunApp('invU');
    const s = sc(await llamar(TOKEN_W, 'borrar_inversion', { id: 'invU' }));
    assert.deepEqual(estadoActual(), esperado);
    assert.equal(s.tambien.length, 2);
});

test('cascada: dos metas con el mismo nombre y aporte sin metaId: no adivina', async () => {
    sembrarCascada();
    sembrar('uidA', 'metas', 'mV2', { nombre: 'Vacaciones', tipo: 'financiera', montoObjetivo: 5, ahorroActual: 5, aportes: [] });
    sembrar('uidA', 'transacciones', 'aN', { tipo: 'gasto', monto: 300000, concepto: 'Ahorro → Vacaciones', categoria: 'Ahorro Metas', fecha: '2026-10-05', esAhorro: true });
    const antes = fotoDocs();
    err(await llamar(TOKEN_W, 'borrar_movimiento', { id: 'aN' }), /varias metas|cuál de las metas/);
    assert.equal(fotoDocs(), antes);
});

test('abonar a una deuda y borrar el abono deja la deuda como estaba', async () => {
    const antes = doc('uidA', 'deudas', 'd1');
    const s = sc(await llamar(TOKEN_W, 'abonar_deuda', { id: 'd1', monto: 500000, fecha: '2026-12-01', cuenta: 'Bancolombia' }));
    const t = doc('uidA', 'transacciones', s.movimiento.id);
    assert.deepEqual(Object.keys(t).sort(), ['categoria', 'concepto', 'createdAt', 'cuentaId', 'deudaId', 'fecha', 'monto', 'origen', 'tipo']);
    assert.equal(t.tipo, 'gasto'); assert.equal(t.monto, 500000); assert.equal(t.concepto, 'Abono Deuda: Carro'); assert.equal(t.categoria, 'Pago de Deudas');
    assert.equal(t.fecha, '2026-12-01'); assert.equal(t.cuentaId, 'c1'); assert.equal(t.deudaId, 'd1'); assert.equal(t.origen, 'mcp'); assert.match(t.createdAt, ISO);
    assert.equal(doc('uidA', 'deudas', 'd1').montoPagado, 3500000);
    assert.equal(s.deuda.saldo, 6500000);
    assert.equal(commits.at(-1).length, 2);
    const b = sc(await llamar(TOKEN_W, 'borrar_movimiento', { id: s.movimiento.id }));
    assert.deepEqual(doc('uidA', 'deudas', 'd1'), antes);
    assert.equal(doc('uidA', 'transacciones', s.movimiento.id), null);
    assert.deepEqual(b.tambien, [{ coleccion: 'deudas', id: 'd1', accion: 'actualizado' }]);
    // Sin cuenta: como la app, el abono no lleva cuentaId
    const s2 = sc(await llamar(TOKEN_W, 'abonar_deuda', { id: 'd1', monto: 1000 }));
    assert.equal('cuentaId' in doc('uidA', 'transacciones', s2.movimiento.id), false);
    assert.equal(doc('uidA', 'transacciones', s2.movimiento.id).fecha, hoy());
});

test('borrar abonos antiguos: por nombre, ambiguo, deuda borrada y piso 0', async () => {
    // "Abono Deuda: Carro" sin deudaId → la deuda Carro
    sc(await llamar(TOKEN_W, 'borrar_movimiento', { id: 'deu1' }));
    assert.equal(doc('uidA', 'deudas', 'd1').montoPagado, 2700000);
    // Pago de Deudas sin nombre de deuda: no se adivina; con sin_ajustar_deuda se borra solo el movimiento
    const antes = fotoDocs();
    err(await llamar(TOKEN_W, 'borrar_movimiento', { id: 'deu2' }), /sin_ajustar_deuda: true/);
    assert.equal(fotoDocs(), antes);
    sc(await llamar(TOKEN_W, 'borrar_movimiento', { id: 'deu2', sin_ajustar_deuda: true }));
    assert.equal(doc('uidA', 'transacciones', 'deu2'), null);
    assert.equal(doc('uidA', 'deudas', 'd1').montoPagado, 2700000);
    err(await llamar(TOKEN_W, 'borrar_movimiento', { id: 'g1', sin_ajustar_deuda: true }), /solo aplica a abonos/);
    // Dos deudas con el mismo nombre
    sembrar('uidA', 'deudas', 'd2', { nombre: 'Carro', montoTotal: 1, montoPagado: 0 });
    sembrar('uidA', 'transacciones', 'deu3', { tipo: 'gasto', monto: 100, categoria: 'Pago de Deudas', concepto: 'Abono Deuda: Carro', fecha: '2026-11-05' });
    err(await llamar(TOKEN_W, 'borrar_movimiento', { id: 'deu3' }), /varias deudas/);
    // deudaId de una deuda ya borrada: se borra el movimiento y se avisa
    sembrar('uidA', 'transacciones', 'deu4', { tipo: 'gasto', monto: 100, categoria: 'Pago de Deudas', concepto: 'Abono Deuda: Vieja', fecha: '2026-11-05', deudaId: 'dBorrada' });
    const s = sc(await llamar(TOKEN_W, 'borrar_movimiento', { id: 'deu4' }));
    assert.match(s.avisos[0], /ya no existe/);
    // Piso 0
    sembrar('uidA', 'deudas', 'd3', { nombre: 'Tarjeta', montoTotal: 1000000, montoPagado: 100000 });
    sembrar('uidA', 'transacciones', 'deu5', { tipo: 'gasto', monto: 300000, categoria: 'Pago de Deudas', concepto: 'Abono Deuda: Tarjeta', fecha: '2026-11-05' });
    sc(await llamar(TOKEN_W, 'borrar_movimiento', { id: 'deu5' }));
    assert.equal(doc('uidA', 'deudas', 'd3').montoPagado, 0);
});

test('atomicidad: si falla una escritura del commit no cambia nada', async () => {
    sembrarCascada();
    const antes = fotoDocs();
    fallarCommitEn = ruta('uidA', 'metas', 'mV');
    try { err(await llamar(TOKEN_W, 'borrar_movimiento', { id: 'iR' }), /No se pudo guardar/); } finally { fallarCommitEn = null; }
    assert.equal(fotoDocs(), antes);
    fallarCommitEn = ruta('uidA', 'deudas', 'd1');
    try { err(await llamar(TOKEN_W, 'abonar_deuda', { id: 'd1', monto: 1000 })); } finally { fallarCommitEn = null; }
    assert.equal(fotoDocs(), antes);
    fallarCommitEn = ruta('uidA', 'transacciones', 'invU');
    try { err(await llamar(TOKEN_W, 'quitar_aporte_inversion', { id: 'invU', aporte_id: 'uR' })); } finally { fallarCommitEn = null; }
    assert.equal(fotoDocs(), antes);
});

test('atomicidad: si un documento cambia entre la lectura y el commit, no se aplica nada', async () => {
    sembrarCascada();
    antesDeCommit = () => sembrar('uidA', 'metas', 'mV', { nombre: 'Vacaciones', tipo: 'financiera', montoObjetivo: 1000000, ahorroActual: 1234, aportes: [], completada: false });
    const despues = () => doc('uidA', 'metas', 'mV');
    err(await llamar(TOKEN_W, 'borrar_movimiento', { id: 'aR' }), /cambiaron mientras se guardaba/);
    assert.ok(doc('uidA', 'transacciones', 'aR'), 'el aporte sigue ahí');
    assert.equal(despues().ahorroActual, 1234, 'se conserva el cambio concurrente');
    antesDeCommit = () => sembrar('uidA', 'deudas', 'd1', { nombre: 'Carro', montoTotal: 10000000, montoPagado: 1, tasaInteres: 18 });
    err(await llamar(TOKEN_W, 'abonar_deuda', { id: 'd1', monto: 1000 }), /cambiaron/);
    assert.equal(doc('uidA', 'deudas', 'd1').montoPagado, 1);
    assert.equal(Object.values(coleccion('uidA', 'transacciones')).filter(t => t.deudaId === 'd1').length, 0);
});

test('presupuesto del Worker: una cascada demasiado grande se rechaza antes de escribir', async () => {
    // 45 aportes de ahorro a 45 metas distintas: más lecturas que MAX_PETICIONES
    sembrar('uidA', 'transacciones', 'iG', { tipo: 'ingreso', monto: 1e7, categoria: 'Salario', concepto: 'Grande', fecha: '2026-11-01', reglasProcesadas: ['r'] });
    for (let i = 0; i < 45; i++) {
        sembrar('uidA', 'metas', `mg${i}`, { nombre: `Meta ${i}`, tipo: 'financiera', montoObjetivo: 10, ahorroActual: 10, aportes: [] });
        sembrar('uidA', 'transacciones', `ag${i}`, { tipo: 'gasto', monto: 1, concepto: `Ahorro → Meta ${i}`, categoria: 'Ahorro Metas', fecha: '2026-11-01', esAhorro: true, metaId: `mg${i}`, origenIngreso: 'iG' });
    }
    const antes = fotoDocs();
    err(await llamar(TOKEN_W, 'borrar_movimiento', { id: 'iG' }), /demasiados registros/);
    assert.equal(fotoDocs(), antes);
    assert.equal(commits.length, 0);
    assert.ok(registro.length <= MAX_PETICIONES + 2, `subpeticiones: ${registro.length}`);
    // 50 hijos: la consulta llega al límite y no se sigue
    for (let i = 45; i < 50; i++) sembrar('uidA', 'transacciones', `ag${i}`, { tipo: 'gasto', monto: 1, concepto: 'Ahorro → Meta 0', categoria: 'Ahorro Metas', fecha: '2026-11-01', esAhorro: true, metaId: 'mg0', origenIngreso: 'iG' });
    const antes50 = fotoDocs();
    err(await llamar(TOKEN_W, 'borrar_movimiento', { id: 'iG' }), /demasiados aportes de ahorro/);
    assert.equal(fotoDocs(), antes50);
    assert.equal(commits.length, 0);
    assert.equal(listas().length, 0);
});

// ============================ Inversiones ============================

test('inversiones: crear (COP renta fija y USD bolsa) con los campos de la app', async () => {
    const s = sc(await llamar(TOKEN_W, 'crear_inversion', { nombre: 'CDT Bancolombia', tipo: 'CDT / Renta Fija', monto: 2000000, fecha: '2026-11-15' }));
    const d = doc('uidA', 'transacciones', s.inversion.id);
    assert.deepEqual(Object.keys(d).sort(), ['afectaBalance', 'categoria', 'concepto', 'createdAt', 'esInversion', 'fecha', 'moneda', 'monto', 'origen', 'subTipo', 'tasaInteres', 'tipo', 'utilidad']);
    assert.equal(d.tipo, 'gasto'); assert.equal(d.esInversion, true); assert.equal(d.afectaBalance, true); assert.equal(d.moneda, 'COP'); assert.equal(d.categoria, 'Aporte Inversión');
    assert.equal(d.subTipo, 'CDT / Renta Fija'); assert.equal(d.tasaInteres, 9); assert.equal(d.utilidad, 0); assert.equal(d.fecha, '2026-11-15'); assert.equal(d.origen, 'mcp');
    const u = sc(await llamar(TOKEN_W, 'crear_inversion', { nombre: 'Bitcoin', tipo: 'Criptomonedas', monto: 250.5, moneda: 'USD', ticker: 'btc-usd' }));
    const du = doc('uidA', 'transacciones', u.inversion.id);
    assert.equal(du.tipo, 'inversion_patrimonio'); assert.equal(du.afectaBalance, false); assert.equal(du.moneda, 'USD'); assert.equal(du.ticker, 'BTC-USD'); assert.equal(du.tasaInteres, undefined);
    const p = sc(await llamar(TOKEN_W, 'crear_inversion', { nombre: 'Lote', tipo: 'Finca Raíz', monto: 5e7, afecta_saldo: false }));
    assert.equal(doc('uidA', 'transacciones', p.inversion.id).tipo, 'inversion_patrimonio');
    err(await llamar(TOKEN_W, 'crear_inversion', { nombre: 'X', tipo: 'Finca Raíz', monto: 1, moneda: 'USD' }), /pueden ser en USD/);
    err(await llamar(TOKEN_W, 'crear_inversion', { nombre: 'X', tipo: 'Acciones / Bolsa', monto: 1, moneda: 'USD', ticker: 'SPY', afecta_saldo: true }), /no descuentan/);
    err(await llamar(TOKEN_W, 'crear_inversion', { nombre: 'X', tipo: 'Acciones / Bolsa', monto: 1 }), /ticker/);
    err(await llamar(TOKEN_W, 'crear_inversion', { nombre: 'X', tipo: 'Acciones / Bolsa', monto: 1, ticker: 'SPY', tasa_interes: 5 }), /tasa_interes solo/);
    err(await llamar(TOKEN_W, 'crear_inversion', { nombre: 'X', tipo: 'Bonos raros', monto: 1 }), /tipo debe ser/);
    err(await llamar(TOKEN_W, 'crear_inversion', { nombre: 'X', tipo: 'CDT / Renta Fija', monto: 1, tasa_interes: 500 }), /entre/);
});

test('inversiones: actualizar (valor manual, utilidad, afecta saldo, tipo)', async () => {
    sembrarCascada();
    sc(await llamar(TOKEN_W, 'actualizar_inversion', { id: 'invC', valor_actual: 650000, nombre: 'CDT Banco 2' }));
    let d = doc('uidA', 'transacciones', 'invC');
    assert.equal(d.utilidad, 50000); assert.equal(d.valorManual, true); assert.equal(d.concepto, 'CDT Banco 2');
    sc(await llamar(TOKEN_W, 'actualizar_inversion', { id: 'invC', sumar_utilidad: -20000 }));
    assert.equal(doc('uidA', 'transacciones', 'invC').utilidad, 30000);
    sc(await llamar(TOKEN_W, 'actualizar_inversion', { id: 'invC', valor_automatico: true, afecta_saldo: false, tasa_interes: 12.5 }));
    d = doc('uidA', 'transacciones', 'invC');
    assert.equal(d.valorManual, false); assert.equal(d.afectaBalance, false); assert.equal(d.tipo, 'inversion_patrimonio'); assert.equal(d.tasaInteres, 12.5);
    sc(await llamar(TOKEN_W, 'actualizar_inversion', { id: 'invC', tipo: 'Fondo de Emergencia' }));
    assert.equal(doc('uidA', 'transacciones', 'invC').subTipo, 'Fondo de Emergencia');
    err(await llamar(TOKEN_W, 'actualizar_inversion', { id: 'invU', afecta_saldo: true }), /USD/);
    err(await llamar(TOKEN_W, 'actualizar_inversion', { id: 'invU', tipo: 'Finca Raíz' }), /USD/);
    err(await llamar(TOKEN_W, 'actualizar_inversion', { id: 'invC', tipo: 'Acciones / Bolsa' }), /ticker/);
    err(await llamar(TOKEN_W, 'actualizar_inversion', { id: 'invC', valor_actual: 1, sumar_utilidad: 1 }), /no los dos/);
    err(await llamar(TOKEN_W, 'actualizar_inversion', { id: 'invC', valor_automatico: false }), /solo admite true/);
    err(await llamar(TOKEN_W, 'actualizar_inversion', { id: 'g1', nombre: 'x' }), /no es una inversión/);
    err(await llamar(TOKEN_W, 'actualizar_inversion', { id: 'invC', monto: 1 }), /Parámetro desconocido/);
    err(await llamar(TOKEN_W, 'actualizar_inversion', { id: 'invC', aportes: [] }), /Parámetro desconocido/);
});

test('inversiones: agregar y quitar un aporte deja la inversión como estaba (COP y USD con pago en pesos)', async () => {
    sembrarCascada();
    const antesC = doc('uidA', 'transacciones', 'invC');
    const s = sc(await llamar(TOKEN_W, 'agregar_aporte_inversion', { id: 'invC', monto: 250000, fecha: '2026-12-01' }));
    let d = doc('uidA', 'transacciones', 'invC');
    assert.equal(d.monto, 850000);
    assert.deepEqual(d.aportes.at(-1), { id: s.aporte.id, monto: 250000, fecha: '2026-12-01' });
    assert.match(s.aporte.id, /^a[a-z0-9]+$/);
    assert.deepEqual(s.tambien, []);
    sc(await llamar(TOKEN_W, 'quitar_aporte_inversion', { id: 'invC', aporte_id: s.aporte.id }));
    assert.deepEqual(doc('uidA', 'transacciones', 'invC'), antesC);
    // USD descontando del saldo: crea el gasto en pesos hijo, como la app
    const antesU = doc('uidA', 'transacciones', 'invU');
    const totalTx = Object.keys(coleccion('uidA', 'transacciones')).length;
    const u = sc(await llamar(TOKEN_W, 'agregar_aporte_inversion', { id: 'invU', monto: 20, moneda: 'USD', descontar_del_saldo: true, tasa: 4123.5, fecha: '2026-12-02' }));
    d = doc('uidA', 'transacciones', 'invU');
    assert.equal(d.monto, 170);
    const ap = d.aportes.at(-1);
    assert.deepEqual(Object.keys(ap).sort(), ['cop', 'fecha', 'id', 'monto', 'tasa', 'txId']);
    assert.equal(ap.cop, 82470); assert.equal(ap.tasa, 4123.5);
    const hijo = doc('uidA', 'transacciones', ap.txId);
    assert.deepEqual(Object.keys(hijo).sort(), ['afectaBalance', 'aporteId', 'categoria', 'concepto', 'createdAt', 'esInversion', 'fecha', 'inversionId', 'moneda', 'monto', 'origen', 'tipo']);
    assert.equal(hijo.tipo, 'gasto'); assert.equal(hijo.monto, 82470); assert.equal(hijo.concepto, 'Aporte → ETF (US$20)'); assert.equal(hijo.categoria, 'Aporte Inversión');
    assert.equal(hijo.inversionId, 'invU'); assert.equal(hijo.aporteId, ap.id); assert.equal(hijo.moneda, 'COP'); assert.equal(hijo.esInversion, true); assert.equal(hijo.afectaBalance, true);
    assert.deepEqual(u.tambien, [{ coleccion: 'transacciones', id: ap.txId, accion: 'creado' }]);
    const q = sc(await llamar(TOKEN_W, 'quitar_aporte_inversion', { id: 'invU', aporte_id: ap.id }));
    assert.deepEqual(doc('uidA', 'transacciones', 'invU'), antesU);
    assert.equal(doc('uidA', 'transacciones', ap.txId), null);
    assert.equal(Object.keys(coleccion('uidA', 'transacciones')).length, totalTx);
    assert.deepEqual(q.tambien, [{ coleccion: 'transacciones', id: ap.txId, accion: 'borrado' }]);
    // Inversión antigua sin lista de aportes: el primero es "inicial"
    sembrar('uidA', 'transacciones', 'invV', { tipo: 'gasto', esInversion: true, moneda: 'COP', monto: 1000, concepto: 'Vieja', categoria: 'Aporte Inversión', fecha: '2026-01-01' });
    const v = sc(await llamar(TOKEN_W, 'agregar_aporte_inversion', { id: 'invV', monto: 500 }));
    assert.deepEqual(doc('uidA', 'transacciones', 'invV').aportes.map(a => a.id), ['inicial', v.aporte.id]);
    sc(await llamar(TOKEN_W, 'quitar_aporte_inversion', { id: 'invV', aporte_id: v.aporte.id }));
    const vv = doc('uidA', 'transacciones', 'invV');
    assert.equal(vv.monto, 1000); assert.deepEqual(aportesDe(vv).map(a => [a.id, a.monto]), [['inicial', 1000]]);
});

test('inversiones: validaciones de aportes', async () => {
    sembrarCascada();
    err(await llamar(TOKEN_W, 'agregar_aporte_inversion', { id: 'invU', monto: 10, descontar_del_saldo: true }), /tasa del dólar/);
    err(await llamar(TOKEN_W, 'agregar_aporte_inversion', { id: 'invU', monto: 10, moneda: 'COP' }), /en USD/);
    err(await llamar(TOKEN_W, 'agregar_aporte_inversion', { id: 'invC', monto: 10, tasa: 4000 }), /tasa solo aplica/);
    err(await llamar(TOKEN_W, 'agregar_aporte_inversion', { id: 'invC', monto: 10, descontar_del_saldo: false }), /ya se descuenta/);
    err(await llamar(TOKEN_W, 'agregar_aporte_inversion', { id: 'g1', monto: 10 }), /no es una inversión/);
    err(await llamar(TOKEN_W, 'agregar_aporte_inversion', { id: 'invC', monto: -10 }), /mayor que 0/);
    err(await llamar(TOKEN_W, 'quitar_aporte_inversion', { id: 'invC', aporte_id: 'noexiste' }), /no tiene un aporte/);
    err(await llamar(TOKEN_W, 'quitar_aporte_inversion', { id: 'inv1', aporte_id: 'ap1' }), /único aporte/);
    err(await llamar(TOKEN_W, 'quitar_aporte_inversion', { id: 'invC', aporte_id: '../x' }), /inválido/);
    assert.equal(commits.length, 0);
});

test('lectura de inversiones: ids, aportes y activos con id', async () => {
    sembrarCascada();
    const r = (await llamar(TOKEN_W, 'inversiones', {})).structuredContent;
    const u = r.posiciones.find(p => p.id === 'invU');
    assert.deepEqual(u.lista_aportes, [{ id: 'u0', monto: 100, fecha: '2026-09-01' }, { id: 'uR', monto: 50, fecha: '2026-11-10', pago_en_pesos: 200000 }]);
    assert.equal(u.ticker, 'SPY');
    assert.equal(r.activos[0].id, 'ac1');
    const m = (await llamar(TOKEN_W, 'metas', {})).structuredContent.financieras;
    assert.deepEqual(m.find(x => x.id === 'mV').lista_aportes.map(a => [a.indice, a.con_movimiento]), [[0, false], [1, true], [2, false]]);
    assert.equal(m.find(x => x.id === 'mU').inversion_id, 'invU');
});

// ============================ Metas: aportes ============================

test('aportar y quitar un aporte deja la meta como estaba (con y sin gasto de ahorro)', async () => {
    sembrarCascada();
    const antes = doc('uidA', 'metas', 'mV');
    sc(await llamar(TOKEN_W, 'quitar_aporte_meta', { id: 'mV', indice: 1 })); // tiene tx: borra también aR
    assert.equal(doc('uidA', 'transacciones', 'aR'), null);
    const despuesQuitar = doc('uidA', 'metas', 'mV');
    assert.equal(despuesQuitar.ahorroActual, 800000); assert.equal(despuesQuitar.completada, false);
    const s = sc(await llamar(TOKEN_W, 'aportar_meta', { id: 'mV', monto: 200000, fecha: '2026-11-10' }));
    const m = doc('uidA', 'metas', 'mV');
    assert.equal(m.ahorroActual, 1000000); assert.equal(m.completada, true);
    const nuevo = m.aportes.at(-1);
    const tx = doc('uidA', 'transacciones', nuevo.tx);
    assert.deepEqual(Object.keys(tx).sort(), ['categoria', 'concepto', 'createdAt', 'esAhorro', 'fecha', 'metaId', 'monto', 'origen', 'tipo']);
    assert.equal(tx.concepto, 'Ahorro → Vacaciones'); assert.equal(tx.categoria, 'Ahorro Metas'); assert.equal(tx.esAhorro, true); assert.equal(tx.metaId, 'mV'); assert.equal(tx.monto, 200000);
    assert.deepEqual(s.tambien, [{ coleccion: 'transacciones', id: nuevo.tx, accion: 'creado' }]);
    // Quitar el que se acaba de aportar: meta igual que tras quitar el primero
    sc(await llamar(TOKEN_W, 'quitar_aporte_meta', { id: 'mV', indice: s.meta.indice_aporte }));
    assert.deepEqual(doc('uidA', 'metas', 'mV'), despuesQuitar);
    assert.equal(doc('uidA', 'transacciones', nuevo.tx), null);
    // Sin descontar del saldo: no crea gasto; aportar y quitar deja todo igual
    const antes2 = fotoDocs();
    const s2 = sc(await llamar(TOKEN_W, 'aportar_meta', { id: 'mV', monto: 1000, descontar_del_saldo: false }));
    assert.deepEqual(s2.tambien, []);
    assert.deepEqual(doc('uidA', 'metas', 'mV').aportes.at(-1), { monto: 1000, fecha: hoy() });
    sc(await llamar(TOKEN_W, 'quitar_aporte_meta', { id: 'mV', indice: s2.meta.indice_aporte }));
    assert.equal(fotoDocs().replace(/"updateTime"/g, ''), antes2.replace(/"updateTime"/g, ''));
    assert.notDeepEqual(antes, despuesQuitar);
});

test('metas: validaciones de aportes y borrar meta', async () => {
    sembrarCascada();
    err(await llamar(TOKEN_W, 'aportar_meta', { id: 'mU', monto: 10 }), /agregar_aporte_inversion/);
    err(await llamar(TOKEN_W, 'quitar_aporte_meta', { id: 'mU', indice: 0 }), /vinculada a una inversión/);
    err(await llamar(TOKEN_W, 'aportar_meta', { id: 'm2', monto: 10 }), /meta personal/);
    err(await llamar(TOKEN_W, 'quitar_aporte_meta', { id: 'mV', indice: 9 }), /entre 0 y 2/);
    // Aporte antiguo sin enlace pero con su gasto de ahorro: no adivina, indica borrar_movimiento
    err(await llamar(TOKEN_W, 'quitar_aporte_meta', { id: 'mV', indice: 2 }), /borrar_movimiento.*aM|aM.*borrar_movimiento/);
    // Aporte antiguo sin gasto: se quita
    sc(await llamar(TOKEN_W, 'quitar_aporte_meta', { id: 'mV', indice: 0 }));
    assert.equal(doc('uidA', 'metas', 'mV').ahorroActual, 700000);
    assert.equal(commits.length, 1);
    // borrar_meta: como la app, se conservan sus gastos de ahorro y sus reglas
    sc(await llamar(TOKEN_W, 'borrar_meta', { id: 'mV' }));
    assert.equal(doc('uidA', 'metas', 'mV'), null);
    assert.ok(doc('uidA', 'transacciones', 'aM'));
    sc(await llamar(TOKEN_W, 'borrar_meta', { id: 'm1' }));
    assert.ok(doc('uidA', 'reglas_ahorro', 'rgA'));
});

test('actualizar_meta: objetivo, fecha objetivo (plazo derivado) y frecuencia', async () => {
    sc(await llamar(TOKEN_W, 'actualizar_meta', { id: 'm1', monto_objetivo: 6000000, fecha_objetivo: '2099-01-01', frecuencia: 'quincenal' }));
    const m = doc('uidA', 'metas', 'm1');
    assert.equal(m.montoObjetivo, 6000000); assert.equal(m.fechaObjetivo, '2099-01-01'); assert.equal(m.frecuencia, 'quincenal'); assert.equal(m.plazo, 'largo');
    assert.equal(m.ahorroActual, 50000);
    sc(await llamar(TOKEN_W, 'actualizar_meta', { id: 'm1', fecha_objetivo: '' }));
    assert.equal(doc('uidA', 'metas', 'm1').fechaObjetivo, null);
    err(await llamar(TOKEN_W, 'actualizar_meta', { id: 'm2', monto_objetivo: 5 }), /personales/);
    err(await llamar(TOKEN_W, 'actualizar_meta', { id: 'm1', fecha_objetivo: '2001-01-01' }), /pasado/);
});

// ============================ Transferencias, activos, deudas, cuentas ============================

test('registrar_transferencia', async () => {
    const s = sc(await llamar(TOKEN_W, 'registrar_transferencia', { origen: 'Bancolombia', destino: 'Nequi', monto: 50000, fecha: '2026-12-01' }));
    const d = doc('uidA', 'transacciones', s.transferencia.id);
    assert.deepEqual(Object.keys(d).sort(), ['concepto', 'createdAt', 'destinoId', 'fecha', 'monto', 'origen', 'origenId', 'tipo']);
    assert.equal(d.tipo, 'transferencia'); assert.equal(d.origenId, 'c1'); assert.equal(d.destinoId, 'c2'); assert.equal(d.concepto, 'Transferencia'); assert.equal(d.origen, 'mcp');
    sembrar('uidA', 'cuentas', 'tc', { nombre: 'Visa', tipo: 'credito', saldoInicial: 0, cupo: 5000000 });
    const p = sc(await llamar(TOKEN_W, 'registrar_transferencia', { origen: 'c1', destino: 'Visa', monto: 10000 }));
    assert.equal(doc('uidA', 'transacciones', p.transferencia.id).concepto, 'Pago Visa');
    assert.equal(doc('uidA', 'transacciones', p.transferencia.id).fecha, hoy());
    err(await llamar(TOKEN_W, 'registrar_transferencia', { origen: 'Visa', destino: 'c1', monto: 1 }), /tarjeta de crédito no puede/);
    err(await llamar(TOKEN_W, 'registrar_transferencia', { origen: 'c1', destino: 'c1', monto: 1 }), /distintas/);
    err(await llamar(TOKEN_W, 'registrar_transferencia', { origen: 'c1', destino: 'No existe', monto: 1 }), /No existe la cuenta/);
    const saldos = (await llamar(TOKEN_W, 'cuentas', {})).structuredContent.cuentas;
    assert.equal(saldos.find(c => c.id === 'c2').saldo, 150000);
});

test('activos: crear, actualizar, borrar', async () => {
    const s = sc(await llamar(TOKEN_W, 'crear_activo', { nombre: 'Portátil', tipo: 'Tecnología', valor_compra: 4000000, fecha_compra: '2025-05-01' }));
    const d = doc('uidA', 'activos', s.activo.id);
    assert.deepEqual(Object.keys(d).sort(), ['createdAt', 'fechaCompra', 'nombre', 'notas', 'origen', 'tipo', 'valorActual', 'valorActualizado', 'valorCompra']);
    assert.equal(d.valorActual, 4000000); assert.equal(d.valorActualizado, hoy()); assert.equal(d.notas, '');
    sc(await llamar(TOKEN_W, 'actualizar_activo', { id: s.activo.id, valor_actual: 3000000, notas: 'Rayado', fecha_compra: '' }));
    const d2 = doc('uidA', 'activos', s.activo.id);
    assert.equal(d2.valorActual, 3000000); assert.equal(d2.notas, 'Rayado'); assert.equal(d2.fechaCompra, null);
    sc(await llamar(TOKEN_W, 'borrar_activo', { id: s.activo.id }));
    assert.equal(doc('uidA', 'activos', s.activo.id), null);
    err(await llamar(TOKEN_W, 'crear_activo', { nombre: 'Nada' }), /valor de compra o el valor actual/);
    err(await llamar(TOKEN_W, 'crear_activo', { nombre: 'X', tipo: 'Barco', valor_actual: 1 }), /tipo debe ser/);
});

test('deudas: crear, actualizar, abonar validaciones y borrar (conserva abonos)', async () => {
    const s = sc(await llamar(TOKEN_W, 'crear_deuda', { nombre: 'Préstamo', monto_total: 2000000, cuotas: 12, tasa_interes: 24.5, cuota_mensual: 190000, dia_pago: 15 }));
    const d = doc('uidA', 'deudas', s.deuda.id);
    assert.deepEqual(Object.keys(d).sort(), ['createdAt', 'cuotaMensual', 'cuotas', 'diaPago', 'montoPagado', 'montoTotal', 'nombre', 'origen', 'tasaInteres']);
    assert.equal(d.montoPagado, 0); assert.equal(d.cuotas, 12); assert.equal(d.tasaInteres, 24.5);
    const minima = sc(await llamar(TOKEN_W, 'crear_deuda', { nombre: 'Mamá', monto_total: 100000 }));
    const dm = doc('uidA', 'deudas', minima.deuda.id);
    assert.equal(dm.cuotas, ''); assert.equal(dm.tasaInteres, 0); assert.equal(dm.cuotaMensual, 0); assert.equal(dm.diaPago, null);
    sc(await llamar(TOKEN_W, 'actualizar_deuda', { id: minima.deuda.id, monto_pagado: 100000, dia_pago: 0 }));
    err(await llamar(TOKEN_W, 'abonar_deuda', { id: minima.deuda.id, monto: 1 }), /ya está pagada/);
    const ab = sc(await llamar(TOKEN_W, 'abonar_deuda', { id: s.deuda.id, monto: 190000 }));
    sc(await llamar(TOKEN_W, 'borrar_deuda', { id: s.deuda.id }));
    assert.equal(doc('uidA', 'deudas', s.deuda.id), null);
    assert.ok(doc('uidA', 'transacciones', ab.movimiento.id), 'el abono se conserva, como en la app');
    // Borrar ese abono después: la deuda ya no existe, se borra solo el movimiento con aviso
    const b = sc(await llamar(TOKEN_W, 'borrar_movimiento', { id: ab.movimiento.id }));
    assert.match(b.avisos[0], /ya no existe/);
    err(await llamar(TOKEN_W, 'crear_deuda', { nombre: 'X', monto_total: 0 }), /mayor que 0/);
    err(await llamar(TOKEN_W, 'actualizar_deuda', { id: 'd1', monto_pagado: -1 }), /negativo/);
    err(await llamar(TOKEN_W, 'abonar_deuda', { id: 'd1', monto: 1, cuenta: 'No existe' }), /No existe la cuenta/);
    err(await llamar(TOKEN_W, 'actualizar_deuda', { id: 'd1', montoPagado: 1 }), /Parámetro desconocido/);
});

test('cuentas: crear, actualizar, borrar (los movimientos quedan sin cuenta)', async () => {
    const s = sc(await llamar(TOKEN_W, 'crear_cuenta', { nombre: 'Visa Oro', tipo: 'credito', cupo: 3000000, dia_corte: 25, dia_pago: 10 }));
    const d = doc('uidA', 'cuentas', s.cuenta.id);
    assert.deepEqual(Object.keys(d).sort(), ['createdAt', 'cupo', 'diaCorte', 'diaPago', 'nombre', 'origen', 'saldoInicial', 'tipo']);
    assert.equal(d.saldoInicial, 0); assert.equal(d.cupo, 3000000); assert.equal(d.diaCorte, 25);
    const e = sc(await llamar(TOKEN_W, 'crear_cuenta', { nombre: 'Billetera', tipo: 'efectivo', saldo_inicial: 20000 }));
    assert.equal(doc('uidA', 'cuentas', e.cuenta.id).cupo, null);
    err(await llamar(TOKEN_W, 'crear_cuenta', { nombre: 'Nequi' }), /Ya existe una cuenta/);
    err(await llamar(TOKEN_W, 'crear_cuenta', { nombre: 'Z', tipo: 'ahorros', cupo: 5 }), /solo aplican a tarjetas/);
    sc(await llamar(TOKEN_W, 'actualizar_cuenta', { id: s.cuenta.id, tipo: 'debito' }));
    const d2 = doc('uidA', 'cuentas', s.cuenta.id);
    assert.equal(d2.tipo, 'debito'); assert.equal(d2.cupo, null); assert.equal(d2.diaCorte, null); assert.equal(d2.diaPago, null);
    err(await llamar(TOKEN_W, 'actualizar_cuenta', { id: s.cuenta.id, nombre: 'Nequi' }), /Ya existe/);
    sc(await llamar(TOKEN_W, 'borrar_cuenta', { id: 'c1' }));
    assert.equal(doc('uidA', 'cuentas', 'c1'), null);
    assert.equal(doc('uidA', 'transacciones', 'g1').cuentaId, 'c1', 'como la app: el movimiento no se toca y queda sin cuenta');
    const mov = (await llamar(TOKEN_W, 'movimientos', { desde: '2026-11-01', hasta: '2026-11-30' })).structuredContent.movimientos;
    assert.equal(mov.find(m => m.id === 'g1').cuenta, undefined);
});

// ============================ Proyectos, hábitos, rutina, diario, reglas, topes ============================

test('proyectos: crear, actualizar (nunca el mapa), archivar', async () => {
    const s = sc(await llamar(TOKEN_W, 'crear_proyecto', { nombre: 'Huerta', descripcion: 'Tomates' }));
    const d = doc('uidA', 'proyectos', s.proyecto.id);
    assert.deepEqual(Object.keys(d).sort(), ['color', 'createdAt', 'descripcion', 'emoji', 'estado', 'nombre', 'origen']);
    assert.equal(d.emoji, '💼'); assert.equal(d.color, 'azul'); assert.equal(d.estado, 'activo');
    err(await llamar(TOKEN_W, 'crear_proyecto', { nombre: 'Casa' }), /Ya existe/);
    err(await llamar(TOKEN_W, 'actualizar_proyecto', { id: 'pr1', mapa: [] }), /Parámetro desconocido/);
    sc(await llamar(TOKEN_W, 'actualizar_proyecto', { id: 'pr1', nombre: 'Casa nueva', emoji: '🏡', estado: 'archivado' }));
    const p = doc('uidA', 'proyectos', 'pr1');
    assert.equal(p.nombre, 'Casa nueva'); assert.equal(p.estado, 'archivado');
    assert.deepEqual(p.mapa, { nodos: ['secreto-del-mapa'] }, 'el mapa no se toca');
    err(await llamar(TOKEN_W, 'crear_avance_proyecto', { proyecto: 'pr1', texto: 'x' }), /archivado/);
    sc(await llamar(TOKEN_W, 'actualizar_proyecto', { id: 'pr1', estado: 'activo' }));
    // Estados de trabajo: los 5 valores se aceptan, otro se rechaza
    for (const estado of ['pausado', 'aplazado', 'terminado', 'archivado', 'activo']) {
        const s2 = sc(await llamar(TOKEN_W, 'actualizar_proyecto', { id: 'pr1', estado }));
        assert.equal(s2.proyecto.estado, estado); assert.equal(doc('uidA', 'proyectos', 'pr1').estado, estado);
    }
    err(await llamar(TOKEN_W, 'actualizar_proyecto', { id: 'pr1', estado: 'cancelado' }), /estado/);
    const enumTool = (await rpc(TOKEN_W, 'tools/list', {})).json.result.tools.find(t => t.name === 'actualizar_proyecto').inputSchema.properties.estado.enum;
    assert.deepEqual(enumTool, ['activo', 'pausado', 'aplazado', 'terminado', 'archivado']);
    // Un proyecto pausado sigue aceptando tareas (solo el archivado las rechaza)
    sc(await llamar(TOKEN_W, 'actualizar_proyecto', { id: 'pr1', estado: 'terminado' }));
    sc(await llamar(TOKEN_W, 'crear_tarea_proyecto', { proyecto: 'pr1', titulo: 'sigue editable' }));
    sc(await llamar(TOKEN_W, 'actualizar_proyecto', { id: 'pr1', estado: 'activo' }));
    const r = JSON.stringify(await llamar(TOKEN_W, 'actualizar_proyecto', { id: 'pr1', descripcion: '' }));
    assert.ok(!r.includes('secreto-del-mapa'));
});

test('avances y metas de proyecto: crear, actualizar, borrar; nunca contactos, archivos, enlaces ni notas', async () => {
    sembrar('uidA', 'proyecto_items', 'it8', { proyectoId: 'pr1', tipo: 'enlace', url: 'https://x.test', titulo: 'Enlace' });
    const a = sc(await llamar(TOKEN_W, 'crear_avance_proyecto', { proyecto: 'Casa', texto: 'Pinté la sala\ncon dos manos', fecha: '2026-11-30' }));
    const da = doc('uidA', 'proyecto_items', a.avance.id);
    assert.deepEqual(Object.keys(da).sort(), ['createdAt', 'fecha', 'origen', 'proyectoId', 'texto', 'tipo']);
    assert.equal(da.tipo, 'avance'); assert.equal(da.texto, 'Pinté la sala\ncon dos manos');
    sc(await llamar(TOKEN_W, 'actualizar_avance_proyecto', { id: 'it4', texto: 'Compré pintura blanca' }));
    assert.equal(doc('uidA', 'proyecto_items', 'it4').texto, 'Compré pintura blanca');
    sc(await llamar(TOKEN_W, 'borrar_avance_proyecto', { id: a.avance.id }));
    const m = sc(await llamar(TOKEN_W, 'crear_meta_proyecto', { proyecto: 'pr1', titulo: 'Terminar cocina', fecha_limite: '2027-03-01' }));
    const dm = doc('uidA', 'proyecto_items', m.meta.id);
    assert.deepEqual(Object.keys(dm).sort(), ['completada', 'createdAt', 'fechaLimite', 'origen', 'proyectoId', 'tipo', 'titulo']);
    sc(await llamar(TOKEN_W, 'actualizar_meta_proyecto', { id: 'it5', completada: true, fecha_limite: '' }));
    assert.equal(doc('uidA', 'proyecto_items', 'it5').completada, true); assert.equal(doc('uidA', 'proyecto_items', 'it5').fechaLimite, null);
    sc(await llamar(TOKEN_W, 'borrar_meta_proyecto', { id: m.meta.id }));
    // Tipos cruzados y tipos prohibidos
    err(await llamar(TOKEN_W, 'actualizar_avance_proyecto', { id: 'it5', texto: 'x' }), /no es un avance/);
    err(await llamar(TOKEN_W, 'borrar_meta_proyecto', { id: 'it1' }), /no es una meta/);
    registro = []; commits = [];
    for (const prohibido of ['it2', 'it3', 'it7', 'it8']) {
        for (const [h, extra] of [['actualizar_avance_proyecto', { texto: 'x' }], ['borrar_avance_proyecto', {}], ['actualizar_meta_proyecto', { titulo: 'x' }], ['borrar_meta_proyecto', {}], ['actualizar_tarea_proyecto', { titulo: 'x' }], ['borrar_tarea_proyecto', {}]]) {
            err(await llamar(TOKEN_W, h, { id: prohibido, ...extra }), /no se puede ver ni cambiar|no es una tarea/);
        }
        assert.ok(doc('uidA', 'proyecto_items', prohibido), prohibido);
    }
    err(await llamar(TOKEN_W, 'crear_avance_proyecto', { proyecto: 'pr1', texto: 'x', tipo: 'contacto' }), /Parámetro desconocido/);
    assert.equal(escrituras().length, 0);
    assert.equal(doc('uidA', 'proyecto_items', 'it2').telefono, '3000000000');
});

test('hábitos: crear, actualizar, borrar', async () => {
    const s = sc(await llamar(TOKEN_W, 'crear_habito', { nombre: 'Leer', color: 'emerald' }));
    const d = doc('uidA', 'habitos', s.habito.id);
    assert.deepEqual(Object.keys(d).sort(), ['color', 'createdAt', 'emoji', 'historial', 'nombre', 'origen']);
    assert.equal(d.emoji, '💧'); assert.deepEqual(d.historial, []);
    sc(await llamar(TOKEN_W, 'actualizar_habito', { id: s.habito.id, emoji: '📚', nombre: 'Leer 20 min' }));
    assert.equal(doc('uidA', 'habitos', s.habito.id).emoji, '📚');
    sc(await llamar(TOKEN_W, 'borrar_habito', { id: s.habito.id }));
    assert.equal(doc('uidA', 'habitos', s.habito.id), null);
    err(await llamar(TOKEN_W, 'crear_habito', { nombre: 'X', color: 'fucsia' }), /color debe ser/);
    err(await llamar(TOKEN_W, 'actualizar_habito', { id: 'h1', historial: [] }), /Parámetro desconocido/);
});

test('rutina: crear en varios días (un commit), actualizar y borrar', async () => {
    const s = sc(await llamar(TOKEN_W, 'crear_bloque_rutina', { titulo: 'Yoga', dias: ['lunes', 'miercoles', 'Viernes'], desde: '6:00', hasta: '07:00' }));
    assert.equal(s.bloques.length, 3);
    assert.equal(commits.length, 1); assert.equal(commits[0].length, 3);
    const d = doc('uidA', 'rutina', s.bloques[0].id);
    assert.deepEqual(Object.keys(d).sort(), ['color', 'createdAt', 'dia', 'emoji', 'horaFin', 'horaInicio', 'notas', 'origen', 'titulo']);
    assert.equal(d.dia, 1); assert.equal(d.horaInicio, '06:00'); assert.equal(d.emoji, '📌'); assert.equal(d.color, 'azul');
    sc(await llamar(TOKEN_W, 'actualizar_bloque_rutina', { id: 'ru1', dia: 'sábado', hasta: '07:30' }));
    assert.equal(doc('uidA', 'rutina', 'ru1').dia, 6); assert.equal(doc('uidA', 'rutina', 'ru1').horaFin, '07:30');
    err(await llamar(TOKEN_W, 'actualizar_bloque_rutina', { id: 'ru1', desde: '08:00' }), /fin debe ser mayor/);
    err(await llamar(TOKEN_W, 'crear_bloque_rutina', { titulo: 'X', dias: [], desde: '06:00', hasta: '07:00' }), /al menos un día/);
    err(await llamar(TOKEN_W, 'crear_bloque_rutina', { titulo: 'X', dias: ['lunes'], desde: '09:00', hasta: '08:00' }), /fin debe ser mayor/);
    sc(await llamar(TOKEN_W, 'borrar_bloque_rutina', { id: 'ru1' }));
    assert.equal(doc('uidA', 'rutina', 'ru1'), null);
});

test('diario: leer por rango (sin bajar la colección) y escribir una entrada por día', async () => {
    const r = sc(await llamar(TOKEN_W, 'diario', { desde: '2026-11-01', hasta: '2026-11-30' }));
    assert.deepEqual(r.entradas.map(e => e.id), ['di2', 'di1']);
    assert.equal(listas().length, 0);
    assert.deepEqual(sc(await llamar(TOKEN_W, 'diario', { desde: '2026-11-21', hasta: '2026-11-30' })).entradas.map(e => e.id), ['di2']);
    err(await llamar(TOKEN_W, 'diario', { desde: '2026-12-01', hasta: '2026-11-01' }), /posterior/);
    const u = sc(await llamar(TOKEN_W, 'escribir_diario', { fecha: '2026-11-25', texto: 'Mejoró en la tarde', animo: 3 }));
    assert.equal(u.entrada.creada, false);
    assert.deepEqual([doc('uidA', 'diario', 'di2').texto, doc('uidA', 'diario', 'di2').animo], ['Mejoró en la tarde', 3]);
    const n = sc(await llamar(TOKEN_W, 'escribir_diario', { texto: 'Hoy bien' }));
    const d = doc('uidA', 'diario', n.entrada.id);
    assert.deepEqual(Object.keys(d).sort(), ['animo', 'createdAt', 'fecha', 'origen', 'texto']);
    assert.equal(d.fecha, hoy()); assert.equal(d.animo, 3);
    err(await llamar(TOKEN_W, 'escribir_diario', { texto: 'x', animo: 6 }), /entre 1 y 5/);
    err(await llamar(TOKEN_W, 'escribir_diario', { texto: 'x', fecha: '2099-01-01' }), /futuro/);
    // Gemini (solo lectura) no ve ni puede leer el diario
    assert.ok(!(await nombresHerramientas(TOKEN_R)).includes('diario'));
    err(await llamar(TOKEN_R, 'diario', {}), /no está disponible/);
});

test('reglas de ahorro: leer, crear, actualizar, borrar', async () => {
    const l = (await llamar(TOKEN_R, 'reglas_ahorro', {})).structuredContent;
    assert.deepEqual(l.reglas, [{ id: 'rgA', meta_id: 'm1', meta: 'Viaje', tipo: 'porcentaje', valor: 10, categoria: null, automatica: true, activa: true, descripcion: '10% de cada ingreso → Viaje' }]);
    const s = sc(await llamar(TOKEN_W, 'crear_regla_ahorro', { meta: 'm1', tipo: 'fijo', valor: 100000, categoria: 'Salario' }));
    const d = doc('uidA', 'reglas_ahorro', s.regla.id);
    assert.deepEqual(Object.keys(d).sort(), ['activa', 'auto', 'categoria', 'createdAt', 'metaId', 'origen', 'tipo', 'valor']);
    assert.equal(d.auto, false); assert.equal(d.activa, true); assert.equal(d.categoria, 'Salario');
    sc(await llamar(TOKEN_W, 'actualizar_regla_ahorro', { id: 'rgA', activa: false }));
    assert.equal(doc('uidA', 'reglas_ahorro', 'rgA').activa, false);
    err(await llamar(TOKEN_W, 'actualizar_regla_ahorro', { id: 'rgA', tipo: 'fijo' }), /indica también el valor/);
    err(await llamar(TOKEN_W, 'crear_regla_ahorro', { meta: 'm2', tipo: 'porcentaje', valor: 5 }), /metas financieras/);
    err(await llamar(TOKEN_W, 'crear_regla_ahorro', { meta: 'm1', tipo: 'porcentaje', valor: 150 }), /entre 0.01 y 100/);
    sc(await llamar(TOKEN_W, 'borrar_regla_ahorro', { id: s.regla.id }));
    assert.equal(doc('uidA', 'reglas_ahorro', s.regla.id), null);
});

test('borrar_tope', async () => {
    sc(await llamar(TOKEN_W, 'borrar_tope', { id: 'l1' }));
    assert.equal(doc('uidA', 'limites', 'l1'), null);
    err(await llamar(TOKEN_W, 'borrar_tope', { id: 'p1' }), /No existe/);
});

test('todo documento creado por el conector lleva origen mcp y createdAt', async () => {
    sembrarCascada();
    sc(await llamar(TOKEN_W, 'crear_inversion', { nombre: 'A', tipo: 'Negocio Propio', monto: 1 }));
    sc(await llamar(TOKEN_W, 'agregar_aporte_inversion', { id: 'invU', monto: 1, descontar_del_saldo: true, tasa: 4000 }));
    sc(await llamar(TOKEN_W, 'aportar_meta', { id: 'm1', monto: 1 }));
    sc(await llamar(TOKEN_W, 'abonar_deuda', { id: 'd1', monto: 1 }));
    sc(await llamar(TOKEN_W, 'registrar_transferencia', { origen: 'c1', destino: 'c2', monto: 1 }));
    sc(await llamar(TOKEN_W, 'crear_bloque_rutina', { titulo: 'B', dias: ['lunes', 'martes'], desde: '01:00', hasta: '02:00' }));
    sc(await llamar(TOKEN_W, 'crear_cuenta', { nombre: 'Nueva' }));
    sc(await llamar(TOKEN_W, 'crear_deuda', { nombre: 'D', monto_total: 1 }));
    sc(await llamar(TOKEN_W, 'crear_activo', { nombre: 'A', valor_actual: 1 }));
    sc(await llamar(TOKEN_W, 'crear_proyecto', { nombre: 'P' }));
    sc(await llamar(TOKEN_W, 'crear_habito', { nombre: 'H' }));
    sc(await llamar(TOKEN_W, 'escribir_diario', { texto: 'T', fecha: '2026-01-01' }));
    sc(await llamar(TOKEN_W, 'crear_regla_ahorro', { meta: 'm1', tipo: 'porcentaje', valor: 1 }));
    const creados = registro.filter(x => x.tipo === 'crear');
    assert.equal(creados.length, 14);
    for (const c of creados) {
        const f = docs.get(c.ruta);
        assert.equal(f.origen?.stringValue, 'mcp', c.ruta);
        assert.match(f.createdAt?.stringValue || '', ISO, c.ruta);
    }
});
