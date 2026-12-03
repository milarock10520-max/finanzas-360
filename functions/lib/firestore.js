// Lectura de Firestore desde el Worker con la cuenta de servicio (REST).
// Mismo mecanismo que coach-summary.js / coach-proactivo.js, en un módulo
// reutilizable para el servidor MCP.
//
// Variables de entorno: FIREBASE_PROJECT_ID / FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY

export const APP_ID = 'mi-finanzas-app-v1';
export const projectIdDe = (env) => env.FIREBASE_PROJECT_ID || 'appfinanzas-84626';

function base64url(input) {
    const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function importPrivateKey(pem) {
    let key = pem || '';
    if (key.includes('\\n')) key = key.replace(/\\n/g, '\n');
    if (key.startsWith('"') && key.endsWith('"')) key = key.slice(1, -1);
    const body = key.replace('-----BEGIN PRIVATE KEY-----', '').replace('-----END PRIVATE KEY-----', '').replace(/\s+/g, '');
    const der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
    return crypto.subtle.importKey('pkcs8', der.buffer, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
}

// Token de la cuenta de servicio (scope datastore). Se reutiliza mientras el isolate viva.
let cacheToken = { token: null, expira: 0 };
export async function tokenServicio(env) {
    if (cacheToken.token && Date.now() < cacheToken.expira) return cacheToken.token;
    const now = Math.floor(Date.now() / 1000);
    const claim = {
        iss: env.FIREBASE_CLIENT_EMAIL,
        scope: 'https://www.googleapis.com/auth/datastore',
        aud: 'https://oauth2.googleapis.com/token',
        iat: now,
        exp: now + 3600,
    };
    const unsigned = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64url(JSON.stringify(claim))}`;
    const firma = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', await importPrivateKey(env.FIREBASE_PRIVATE_KEY), new TextEncoder().encode(unsigned));
    const res = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${unsigned}.${base64url(firma)}`,
    });
    const data = await res.json();
    if (!data.access_token) throw new Error('No se pudo obtener el token de la cuenta de servicio');
    cacheToken = { token: data.access_token, expira: Date.now() + 50 * 60 * 1000 };
    return data.access_token;
}

function val(field) {
    if (!field) return undefined;
    if (field.stringValue !== undefined) return field.stringValue;
    if (field.doubleValue !== undefined) return Number(field.doubleValue);
    if (field.integerValue !== undefined) return Number(field.integerValue);
    if (field.booleanValue !== undefined) return field.booleanValue;
    if (field.timestampValue !== undefined) return field.timestampValue;
    if (field.arrayValue !== undefined) return (field.arrayValue.values || []).map(val);
    if (field.mapValue !== undefined) {
        const o = {};
        const f = field.mapValue.fields || {};
        for (const k in f) o[k] = val(f[k]);
        return o;
    }
    if (field.nullValue !== undefined) return null;
    return undefined;
}

// Todos los documentos de una colección del usuario, con su id.
export async function leerColeccion(env, uid, coleccion) {
    const token = await tokenServicio(env);
    const base = `https://firestore.googleapis.com/v1/projects/${projectIdDe(env)}/databases/(default)/documents/artifacts/${APP_ID}/users/${encodeURIComponent(uid)}/${coleccion}`;
    const out = [];
    let pageToken = '';
    do {
        const res = await fetch(`${base}?pageSize=300${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`, { headers: { Authorization: `Bearer ${token}` } });
        if (!res.ok) throw new Error(`Firestore ${coleccion}: ${res.status}`);
        const data = await res.json();
        (data.documents || []).forEach((d) => {
            const o = { id: (d.name || '').split('/').pop() };
            const f = d.fields || {};
            for (const k in f) o[k] = val(f[k]);
            out.push(o);
        });
        pageToken = data.nextPageToken || '';
    } while (pageToken);
    return out;
}

// --- Escritura y lecturas puntuales (conector MCP con permiso de escritura) ---
// Rutas construidas solo con valores validados: uid e id con regex, colección contra
// listas cerradas. Nunca se interpola entrada sin validar en una URL.

// Colecciones que se pueden crear, editar o borrar desde el servidor (lista cerrada).
export const COLECCIONES_ESCRIBIBLES = new Set([
    'transacciones', 'tareas', 'proyecto_items', 'metas', 'presupuesto', 'limites', 'habitos', 'recordatorios',
    'deudas', 'cuentas', 'activos', 'rutina', 'diario', 'proyectos', 'reglas_ahorro',
]);
// Colecciones que se pueden leer documento a documento o consultar.
export const COLECCIONES_CONSULTABLES = new Set([...COLECCIONES_ESCRIBIBLES]);
// Nunca se leen ni se escriben desde el servidor MCP (la bóveda y el coach).
export const COLECCIONES_PROHIBIDAS = new Set(['passwords', 'vault_config', 'proyecto_credenciales', 'coach_mensajes', 'coach_perfil', 'coach_memoria']);
for (const c of COLECCIONES_PROHIBIDAS) if (COLECCIONES_ESCRIBIBLES.has(c)) throw new Error(`Colección prohibida en la lista de escritura: ${c}`);

export const RE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const RE_CAMPO = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export class ErrorFirestore extends Error {
    constructor(mensaje, status) { super(mensaje); this.status = status; }
}

function rutaColeccion(env, uid, coleccion, permitidas) {
    if (!RE_ID.test(String(uid || ''))) throw new ErrorFirestore('uid inválido', 400);
    if (!permitidas.has(coleccion)) throw new ErrorFirestore(`Colección no permitida: ${String(coleccion).slice(0, 40)}`, 403);
    return `https://firestore.googleapis.com/v1/projects/${projectIdDe(env)}/databases/(default)/documents/artifacts/${APP_ID}/users/${uid}/${coleccion}`;
}
const validarId = (id) => {
    if (!RE_ID.test(String(id || ''))) throw new ErrorFirestore('id inválido', 400);
    return id;
};

// JS -> valor de Firestore (REST). Enteros como integerValue y el resto como doubleValue,
// igual que el SDK web; las fechas se guardan como texto ISO (así las guarda la app).
export function aFirestore(v) {
    if (v === null || v === undefined) return { nullValue: null };
    if (typeof v === 'string') return { stringValue: v };
    if (typeof v === 'boolean') return { booleanValue: v };
    if (typeof v === 'number') {
        if (!Number.isFinite(v)) throw new ErrorFirestore('Número inválido', 400);
        return Number.isSafeInteger(v) && !Object.is(v, -0) ? { integerValue: String(v) } : { doubleValue: v };
    }
    if (v instanceof Date) return { stringValue: v.toISOString() };
    if (Array.isArray(v)) return { arrayValue: v.length ? { values: v.map(aFirestore) } : {} };
    if (typeof v === 'object') return { mapValue: { fields: camposFirestore(v) } };
    throw new ErrorFirestore(`Tipo no soportado: ${typeof v}`, 400);
}
export function camposFirestore(obj) {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
        if (v === undefined) continue;
        out[k] = aFirestore(v);
    }
    return out;
}
// `_version` (no enumerable: nunca sale en respuestas) es el updateTime del documento leído;
// commit lo usa como precondición para no pisar un cambio hecho entre la lectura y la escritura.
const deDocumento = (d) => {
    const o = { id: (d.name || '').split('/').pop() };
    const f = d.fields || {};
    for (const k in f) o[k] = val(f[k]);
    if (d.updateTime) Object.defineProperty(o, '_version', { value: d.updateTime, enumerable: false });
    return o;
};

// Id automático de 20 caracteres, como los que genera Firestore.
const ALFABETO = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
export function idAutomatico() {
    let id = '';
    while (id.length < 20) {
        const bytes = crypto.getRandomValues(new Uint8Array(40));
        for (const b of bytes) {
            if (b < 248 && id.length < 20) id += ALFABETO[b % 62]; // 248 = 62 * 4: sin sesgo
        }
    }
    return id;
}

async function pedir(env, url, opciones = {}) {
    const token = await tokenServicio(env);
    return fetch(url, { ...opciones, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(opciones.headers || {}) } });
}

// Un documento del usuario (o null si no existe).
export async function leerDoc(env, uid, coleccion, id) {
    const url = `${rutaColeccion(env, uid, coleccion, COLECCIONES_CONSULTABLES)}/${validarId(id)}`;
    const res = await pedir(env, url);
    if (res.status === 404) return null;
    if (!res.ok) throw new ErrorFirestore(`Firestore ${coleccion}: ${res.status}`, res.status);
    return deDocumento(await res.json());
}

// Crea un documento con id automático y devuelve el id.
export async function crearDoc(env, uid, coleccion, datos) {
    const base = rutaColeccion(env, uid, coleccion, COLECCIONES_ESCRIBIBLES);
    const id = idAutomatico();
    const res = await pedir(env, `${base}?documentId=${id}`, { method: 'POST', body: JSON.stringify({ fields: camposFirestore(datos) }) });
    if (!res.ok) throw new ErrorFirestore(`Firestore crear ${coleccion}: ${res.status}`, res.status);
    return id;
}

// Actualiza solo los campos dados. Falla (404) si el documento no existe.
export async function actualizarDoc(env, uid, coleccion, id, datos) {
    const base = rutaColeccion(env, uid, coleccion, COLECCIONES_ESCRIBIBLES);
    const campos = Object.keys(datos).filter(k => datos[k] !== undefined);
    if (!campos.length) throw new ErrorFirestore('Nada que actualizar', 400);
    if (!campos.every(k => RE_CAMPO.test(k))) throw new ErrorFirestore('Nombre de campo inválido', 400);
    const mascara = campos.map(k => `updateMask.fieldPaths=${k}`).join('&');
    const res = await pedir(env, `${base}/${validarId(id)}?${mascara}&currentDocument.exists=true`, { method: 'PATCH', body: JSON.stringify({ fields: camposFirestore(datos) }) });
    if (res.status === 404) throw new ErrorFirestore('No existe', 404);
    if (!res.ok) throw new ErrorFirestore(`Firestore actualizar ${coleccion}: ${res.status}`, res.status);
    return deDocumento(await res.json());
}

// Borra un documento. Falla (404) si no existe.
export async function borrarDoc(env, uid, coleccion, id) {
    const base = rutaColeccion(env, uid, coleccion, COLECCIONES_ESCRIBIBLES);
    const res = await pedir(env, `${base}/${validarId(id)}?currentDocument.exists=true`, { method: 'DELETE' });
    if (res.status === 404) throw new ErrorFirestore('No existe', 404);
    if (!res.ok) throw new ErrorFirestore(`Firestore borrar ${coleccion}: ${res.status}`, res.status);
    return true;
}

// Documentos de una colección del usuario cuyo `campo` es igual a `valor` (runQuery).
export async function consultar(env, uid, coleccion, campo, valor, limite = 10) {
    const base = rutaColeccion(env, uid, coleccion, COLECCIONES_CONSULTABLES);
    if (!RE_CAMPO.test(String(campo || ''))) throw new ErrorFirestore('Nombre de campo inválido', 400);
    const padre = base.slice(0, base.lastIndexOf('/'));
    const res = await pedir(env, `${padre}:runQuery`, {
        method: 'POST',
        body: JSON.stringify({ structuredQuery: {
            from: [{ collectionId: coleccion }],
            where: { fieldFilter: { field: { fieldPath: campo }, op: 'EQUAL', value: aFirestore(valor) } },
            limit: Math.min(Math.max(Math.floor(Number(limite)) || 1, 1), 50),
        } }),
    });
    if (!res.ok) throw new ErrorFirestore(`Firestore consultar ${coleccion}: ${res.status}`, res.status);
    const filas = await res.json();
    return (Array.isArray(filas) ? filas : []).filter(r => r.document).map(r => deDocumento(r.document));
}

// Documentos cuyo `campo` está entre `desde` y `hasta` (inclusive), del más reciente al más antiguo.
// Un rango sobre un solo campo no necesita índice compuesto.
export async function consultarRango(env, uid, coleccion, campo, desde, hasta, limite = 50) {
    const base = rutaColeccion(env, uid, coleccion, COLECCIONES_CONSULTABLES);
    if (!RE_CAMPO.test(String(campo || ''))) throw new ErrorFirestore('Nombre de campo inválido', 400);
    const padre = base.slice(0, base.lastIndexOf('/'));
    const filtro = (op, v) => ({ fieldFilter: { field: { fieldPath: campo }, op, value: aFirestore(v) } });
    const res = await pedir(env, `${padre}:runQuery`, {
        method: 'POST',
        body: JSON.stringify({ structuredQuery: {
            from: [{ collectionId: coleccion }],
            where: { compositeFilter: { op: 'AND', filters: [filtro('GREATER_THAN_OR_EQUAL', desde), filtro('LESS_THAN_OR_EQUAL', hasta)] } },
            orderBy: [{ field: { fieldPath: campo }, direction: 'DESCENDING' }],
            limit: Math.min(Math.max(Math.floor(Number(limite)) || 1, 1), 200),
        } }),
    });
    if (!res.ok) throw new ErrorFirestore(`Firestore consultar ${coleccion}: ${res.status}`, res.status);
    const filas = await res.json();
    return (Array.isArray(filas) ? filas : []).filter(r => r.document).map(r => deDocumento(r.document));
}

// --- Escritura atómica (documents:commit): todo o nada ---
// escrituras: [{ tipo: 'crear', coleccion, id, datos }            → falla si el id ya existe
//              { tipo: 'actualizar', coleccion, id, datos, version? } → solo los campos dados (updateMask)
//              { tipo: 'borrar', coleccion, id, version? }]
// `version` es el updateTime de la lectura (doc._version): si el documento cambió desde entonces,
// no se aplica nada (409). Sin version, la precondición es que el documento exista.
export const MAX_ESCRITURAS = 100;
export async function commit(env, uid, escrituras) {
    if (!Array.isArray(escrituras) || !escrituras.length) throw new ErrorFirestore('Nada que guardar', 400);
    if (escrituras.length > MAX_ESCRITURAS) throw new ErrorFirestore('Demasiadas escrituras', 400);
    const raiz = `projects/${projectIdDe(env)}/databases/(default)/documents`;
    const vistos = new Set();
    const nombre = (coleccion, id) => {
        rutaColeccion(env, uid, coleccion, COLECCIONES_ESCRIBIBLES);
        const n = `${raiz}/artifacts/${APP_ID}/users/${uid}/${coleccion}/${validarId(id)}`;
        if (vistos.has(n)) throw new ErrorFirestore('Documento repetido en la misma escritura', 400);
        vistos.add(n);
        return n;
    };
    const precondicion = (e) => (e.version ? { updateTime: String(e.version) } : { exists: true });
    const writes = escrituras.map((e) => {
        if (e.tipo === 'crear') return { update: { name: nombre(e.coleccion, e.id), fields: camposFirestore(e.datos) }, currentDocument: { exists: false } };
        if (e.tipo === 'actualizar') {
            const campos = Object.keys(e.datos || {}).filter(k => e.datos[k] !== undefined);
            if (!campos.length) throw new ErrorFirestore('Nada que actualizar', 400);
            if (!campos.every(k => RE_CAMPO.test(k))) throw new ErrorFirestore('Nombre de campo inválido', 400);
            return { update: { name: nombre(e.coleccion, e.id), fields: camposFirestore(e.datos) }, updateMask: { fieldPaths: campos }, currentDocument: precondicion(e) };
        }
        if (e.tipo === 'borrar') return { delete: nombre(e.coleccion, e.id), currentDocument: precondicion(e) };
        throw new ErrorFirestore('Escritura desconocida', 400);
    });
    const res = await pedir(env, `https://firestore.googleapis.com/v1/${raiz}:commit`, { method: 'POST', body: JSON.stringify({ writes }) });
    if (!res.ok) {
        let estado = '';
        try { estado = (await res.json())?.error?.status || ''; } catch { /* sin cuerpo */ }
        if (res.status === 404 || estado === 'NOT_FOUND') throw new ErrorFirestore('No existe', 404);
        if (res.status === 409 || ['FAILED_PRECONDITION', 'ALREADY_EXISTS', 'ABORTED'].includes(estado)) throw new ErrorFirestore('El documento cambió', 409);
        throw new ErrorFirestore(`Firestore commit: ${res.status}`, res.status);
    }
    return true;
}
