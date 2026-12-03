// Herramientas de ESCRITURA del conector MCP. Solo se ofrecen y solo se ejecutan con un
// token que tenga el scope `finanzas.escritura` (cliente de ChatGPT; nunca Gemini).
//
// Reglas:
//   - Solo estas colecciones: transacciones, tareas, proyecto_items, metas, presupuesto,
//     limites, habitos, recordatorios (lista cerrada también en lib/firestore.js).
//   - Todo se valida aquí (tipos, rangos, longitudes, enums, fechas reales) y los documentos
//     se crean con los mismos campos y valores por defecto que la app (ver src/lib/hoja.js).
//   - Antes de editar o borrar se lee el documento: debe existir, ser del tipo esperado y no
//     estar protegido. Lo protegido (aportes, reglas, abonos a deudas, transferencias,
//     inversiones, recordatorios del sistema…) se hace desde la app.
//   - Nunca se lee una colección entera: solo documentos sueltos y consultas por igualdad.
//   - Los errores de validación son resultados con isError (ErrorUsuario), no excepciones RPC.

import { crearDoc, actualizarDoc, borrarDoc, leerDoc, consultar, RE_ID } from '../lib/firestore.js';
import { calcStreak } from '../../src/lib/finanzas.js';
import { REPETIR } from '../../src/lib/proyectos.js';

const ZONA = 'America/Bogota';
const hoyKey = () => new Date().toLocaleDateString('en-CA', { timeZone: ZONA });
const ahoraISO = () => new Date().toISOString();
const sumarDias = (ymd, n) => { const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const sinTilde = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const pesos = (v) => `$${Math.round(v).toLocaleString('es-CO')}`;
const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

export class ErrorUsuario extends Error {}
const falla = (mensaje) => { throw new ErrorUsuario(mensaje); };

// --- Validación ---
export const MONTO_MAX = 1e12;
const MAX = { categoria: 60, concepto: 200, texto: 200, titulo: 200, nombre: 120, descripcion: 2000, mensaje: 500, emoji: 16, cuenta: 120 };

const dado = (v) => v !== undefined && v !== null;

function texto(v, campo, max, { requerido = true, multilinea = false } = {}) {
    if (!dado(v)) { if (requerido) falla(`Falta ${campo}.`); return undefined; }
    if (typeof v !== 'string') falla(`${campo} debe ser texto.`);
    const limpio = multilinea ? v.replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, ' ') : v.replace(/[\u0000-\u001F\u007F]/g, ' ');
    const s = limpio.trim();
    if (!s) falla(`${campo} no puede quedar vacío.`);
    if (s.length > max) falla(`${campo} es demasiado largo (máximo ${max} caracteres).`);
    return s;
}

export function monto(v, campo = 'monto') {
    const n = typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : v;
    if (typeof n !== 'number' || !Number.isFinite(n)) falla(`${campo} debe ser un número.`);
    if (!(n > 0)) falla(`${campo} debe ser mayor que 0.`);
    if (n > MONTO_MAX) falla(`${campo} es demasiado grande.`);
    return Math.round(n * 100) / 100;
}

export function fecha(v, campo = 'fecha') {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) falla(`${campo} debe tener el formato AAAA-MM-DD.`);
    const [y, m, d] = v.split('-').map(Number);
    const f = new Date(Date.UTC(y, m - 1, d));
    if (y < 2000 || y > 2100 || f.getUTCFullYear() !== y || f.getUTCMonth() !== m - 1 || f.getUTCDate() !== d) falla(`${campo} no es una fecha real.`);
    return v;
}
// Fecha opcional que se puede quitar con "" (o null).
const fechaOVacia = (v, campo) => (v === '' || v === null ? null : fecha(v, campo));

function fechaHora(v, campo) {
    const m = typeof v === 'string' && v.trim().match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})$/);
    if (!m) falla(`${campo} debe tener el formato AAAA-MM-DD HH:MM.`);
    fecha(m[1], campo);
    if (Number(m[2]) > 23 || Number(m[3]) > 59) falla(`${campo} tiene una hora inválida.`);
    return `${m[1]}T${m[2]}:${m[3]}`;
}

function hora(v, campo = 'hora') {
    const m = typeof v === 'string' && v.trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) falla(`${campo} debe tener el formato HH:MM (24 horas).`);
    return `${m[1].padStart(2, '0')}:${m[2]}`;
}

function entero(v, campo, min, max) {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) falla(`${campo} debe ser un número entero entre ${min} y ${max}.`);
    return v;
}

function booleano(v, campo) {
    if (typeof v !== 'boolean') falla(`${campo} debe ser true o false.`);
    return v;
}

function enumerado(v, campo, opciones) {
    if (typeof v !== 'string' || !opciones.includes(v)) falla(`${campo} debe ser uno de: ${opciones.join(', ')}.`);
    return v;
}

export function id(v, campo = 'id') {
    if (typeof v !== 'string' || !RE_ID.test(v)) falla(`${campo} inválido: usa el id que devuelven las herramientas de lectura.`);
    return v;
}

function dias(v) {
    if (!Array.isArray(v) || v.length > 7) falla('dias debe ser una lista de días (lunes … domingo).');
    const out = v.map(x => {
        const i = DIAS.findIndex(d => sinTilde(d) === sinTilde(x));
        if (typeof x !== 'string' || i < 0) falla(`Día inválido: ${String(x).slice(0, 20)} (usa lunes … domingo).`);
        return i;
    });
    return [...new Set(out)].sort((a, b) => a - b);
}

// --- Acceso a datos del usuario (siempre el uid del token) ---
const accesoDe = (env, uid) => ({
    leer: (c, i) => leerDoc(env, uid, c, i),
    crear: (c, datos) => crearDoc(env, uid, c, datos),
    actualizar: (c, i, datos) => actualizarDoc(env, uid, c, i, datos),
    borrar: (c, i) => borrarDoc(env, uid, c, i),
    consultar: (c, campo, valor, limite) => consultar(env, uid, c, campo, valor, limite),
});

async function leerExistente(db, coleccion, valorId, que) {
    const doc = await db.leer(coleccion, id(valorId));
    if (!doc) falla(`No existe ${que} con ese id.`);
    return doc;
}

// --- Movimientos ---
const CATEGORIAS_SISTEMA = ['pago de deudas', 'ahorro metas', 'aporte inversion'];
const esCategoriaSistema = (c) => CATEGORIAS_SISTEMA.includes(sinTilde(c));

// Motivo por el que un movimiento no se puede editar ni borrar aquí (o null si es simple).
export function motivoMovimientoProtegido(t) {
    const tipo = String(t.tipo || '');
    if (tipo === 'transferencia') return 'es una transferencia entre cuentas';
    if (tipo.startsWith('inversion')) return 'es un movimiento de inversión';
    if (!['gasto', 'ingreso'].includes(tipo)) return 'su tipo no se puede cambiar aquí';
    if (t.esAhorro || t.metaId) return 'es un aporte a una meta';
    if (t.esInversion || t.inversionId || t.aporteId || Array.isArray(t.aportes)) return 'es una inversión o un aporte a una inversión';
    if (t.reglaId) return 'lo creó una regla de ahorro';
    if (t.origenIngreso) return 'lo apartó una regla de ahorro de un ingreso';
    if (t.txId) return 'está enlazado a otro movimiento';
    if (esCategoriaSistema(t.categoria)) return `su categoría (${t.categoria}) la maneja la app`;
    if (/^abono deuda/i.test(String(t.concepto || '').trim())) return 'es un abono a una deuda';
    if (tipo === 'ingreso' && Array.isArray(t.reglasProcesadas) && t.reglasProcesadas.length) return 'este ingreso ya activó reglas de ahorro';
    return null;
}

async function movimientoSimple(db, valorId, accion) {
    const t = await leerExistente(db, 'transacciones', valorId, 'un movimiento');
    let motivo = motivoMovimientoProtegido(t);
    // Un ingreso con aportes que salieron de él (reglas de ahorro): basta con encontrar uno.
    if (!motivo && t.tipo === 'ingreso' && (await db.consultar('transacciones', 'origenIngreso', t.id, 1)).length) motivo = 'tiene aportes de ahorro que dependen de él';
    if (motivo) falla(`No se puede ${accion} este movimiento: ${motivo}. Hazlo desde la app.`);
    return t;
}

const categoriaMovimiento = (v) => {
    const c = texto(v, 'categoria', MAX.categoria);
    if (esCategoriaSistema(c)) falla(`La categoría "${c}" la maneja la app (abonos a deudas, aportes a metas o inversiones). Hazlo desde la app.`);
    return c;
};

async function resolverPorNombre(db, coleccion, valor, que) {
    const s = texto(valor, que, MAX.cuenta);
    if (RE_ID.test(s)) { const doc = await db.leer(coleccion, s); if (doc) return doc; }
    const [doc] = await db.consultar(coleccion, 'nombre', s, 1);
    if (!doc) falla(`No existe ${que === 'cuenta' ? 'la cuenta' : 'el proyecto'} "${s}". Usa una herramienta de lectura para ver los nombres exactos.`);
    return doc;
}

const resumenMovimiento = (t) => ({ id: t.id, tipo: t.tipo, monto: t.monto, categoria: t.categoria, concepto: t.concepto, fecha: t.fecha, cuentaId: t.cuentaId ?? null, ...(t.presupuestoId ? { presupuestoId: t.presupuestoId } : {}) });

// --- Recordatorios ---
const esSistema = (r) => !!r.sistema || String(r.id || '').startsWith('sistema-');

// --- Esquemas (solo los ve ChatGPT: aquí sí se usan required y additionalProperties) ---
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const P = {
    id: (que) => ({ type: 'string', description: `Id ${que} (lo devuelven las herramientas de lectura).` }),
    fecha: (d) => ({ type: 'string', description: `${d} AAAA-MM-DD.` }),
};
const ESCRIBIR = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const BORRAR = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

const herramienta = (name, title, description, inputSchema, annotations, run) => ({ name, title, description, inputSchema, annotations, run });

export const HERRAMIENTAS_ESCRITURA = [
    // --- Movimientos ---
    herramienta('registrar_movimiento', 'Registrar gasto o ingreso',
        'Registra un gasto o un ingreso simple en pesos colombianos (COP). Si es el pago de un ítem del presupuesto, pasa presupuesto_id. No sirve para abonos a deudas, aportes a metas o inversiones, ni transferencias (eso se hace desde la app).',
        obj({
            tipo: { type: 'string', enum: ['gasto', 'ingreso'] },
            monto: { type: 'number', description: 'Monto en COP, mayor que 0.' },
            categoria: { type: 'string', description: 'Categoría, p. ej. Mercado, Transporte, Salario.' },
            concepto: { type: 'string', description: 'Descripción corta. Por defecto, la categoría.' },
            fecha: P.fecha('Fecha del movimiento; por defecto hoy (hora de Colombia).'),
            cuenta: { type: 'string', description: 'Id o nombre exacto de la cuenta (opcional).' },
            presupuesto_id: { type: 'string', description: 'Id del ítem del presupuesto que se paga (solo gastos).' },
        }, ['tipo', 'monto', 'categoria']), ESCRIBIR,
        async (db, a) => {
            const tipo = enumerado(a.tipo, 'tipo', ['gasto', 'ingreso']);
            const valor = monto(a.monto);
            const categoria = categoriaMovimiento(a.categoria);
            const concepto = dado(a.concepto) && a.concepto !== '' ? texto(a.concepto, 'concepto', MAX.concepto) : categoria;
            const f = dado(a.fecha) ? fecha(a.fecha) : hoyKey();
            const cuenta = dado(a.cuenta) && a.cuenta !== '' ? await resolverPorNombre(db, 'cuentas', a.cuenta, 'cuenta') : null;
            let item = null;
            if (dado(a.presupuesto_id)) {
                if (tipo !== 'gasto') falla('presupuesto_id solo aplica a gastos.');
                item = await leerExistente(db, 'presupuesto', a.presupuesto_id, 'un ítem del presupuesto');
            }
            // Como la app: un ítem por abonos enlaza el gasto (presupuestoId); uno normal se marca pagado este mes.
            const datos = { tipo, monto: valor, concepto, categoria, fecha: f, cuentaId: cuenta ? cuenta.id : null, ...(item?.porAbonos ? { presupuestoId: item.id } : {}), origen: 'mcp', createdAt: ahoraISO() };
            const nuevo = await db.crear('transacciones', datos);
            const extra = {};
            let aviso = '';
            if (item && !item.porAbonos) {
                // El movimiento ya quedó guardado: si esta segunda escritura falla no se devuelve error (el asistente reintentaría y duplicaría el gasto).
                try {
                    await db.actualizar('presupuesto', item.id, { lastPaid: hoyKey().slice(0, 7) });
                    extra.presupuesto = { id: item.id, concepto: item.concepto, pagado_este_mes: true };
                } catch {
                    aviso = 'El gasto quedó registrado, pero no se pudo marcar el ítem del presupuesto como pagado este mes; no lo registres de nuevo. Márcalo con actualizar_item_presupuesto.';
                    extra.presupuesto = { id: item.id, concepto: item.concepto, pagado_este_mes: false };
                    extra.aviso = aviso;
                }
            }
            return { mensaje: `${tipo === 'gasto' ? 'Gasto' : 'Ingreso'} registrado: ${pesos(valor)} en ${categoria} (${f}).${aviso ? ` AVISO: ${aviso}` : ''}`, datos: { movimiento: { id: nuevo, ...datos }, ...extra } };
        }),
    herramienta('editar_movimiento', 'Editar gasto o ingreso',
        'Cambia monto, categoría, concepto o fecha de un gasto o ingreso simple. Los movimientos automáticos o enlazados (aportes, reglas de ahorro, abonos a deudas, transferencias, inversiones) solo se cambian en la app.',
        obj({
            id: P.id('del movimiento'),
            monto: { type: 'number', description: 'Nuevo monto en COP.' },
            categoria: { type: 'string' },
            concepto: { type: 'string' },
            fecha: P.fecha('Nueva fecha'),
        }, ['id']), { ...ESCRIBIR, idempotentHint: true },
        async (db, a) => {
            const t = await movimientoSimple(db, a.id, 'editar');
            const cambios = {};
            if (dado(a.monto)) cambios.monto = monto(a.monto);
            if (dado(a.categoria)) cambios.categoria = categoriaMovimiento(a.categoria);
            if (dado(a.concepto)) cambios.concepto = texto(a.concepto, 'concepto', MAX.concepto);
            if (dado(a.fecha)) cambios.fecha = fecha(a.fecha);
            if (!Object.keys(cambios).length) falla('No indicaste ningún cambio (monto, categoria, concepto o fecha).');
            const doc = await db.actualizar('transacciones', t.id, cambios);
            return { mensaje: 'Movimiento actualizado.', datos: { movimiento: resumenMovimiento(doc) } };
        }),
    herramienta('borrar_movimiento', 'Borrar gasto o ingreso',
        'Borra un gasto o ingreso simple. Los movimientos automáticos o enlazados solo se borran desde la app.',
        obj({ id: P.id('del movimiento') }, ['id']), BORRAR,
        async (db, a) => {
            const t = await movimientoSimple(db, a.id, 'borrar');
            await db.borrar('transacciones', t.id);
            return { mensaje: `Movimiento borrado: ${pesos(Number(t.monto) || 0)} en ${t.categoria || 'sin categoría'} (${t.fecha || 'sin fecha'}).`, datos: { borrado: resumenMovimiento(t) } };
        }),

    // --- Tareas rápidas ---
    herramienta('crear_tarea_rapida', 'Anotar tarea rápida',
        'Anota una tarea rápida (algo pequeño que no se puede olvidar: comprar pañales, llamar al banco…).',
        obj({ texto: { type: 'string', description: 'La tarea, máximo 200 caracteres.' } }, ['texto']), ESCRIBIR,
        async (db, a) => {
            const ahora = ahoraISO();
            const datos = { texto: texto(a.texto, 'texto', MAX.texto), hecha: false, creada: ahora, hechaEn: null, origen: 'mcp', createdAt: ahora };
            const nuevo = await db.crear('tareas', datos);
            return { mensaje: `Tarea anotada: ${datos.texto}`, datos: { tarea: { id: nuevo, ...datos } } };
        }),
    herramienta('actualizar_tarea_rapida', 'Actualizar tarea rápida',
        'Cambia el texto de una tarea rápida o la marca como hecha / pendiente.',
        obj({ id: P.id('de la tarea'), texto: { type: 'string' }, hecha: { type: 'boolean' } }, ['id']), { ...ESCRIBIR, idempotentHint: true },
        async (db, a) => {
            const t = await leerExistente(db, 'tareas', a.id, 'una tarea rápida');
            const cambios = {};
            if (dado(a.texto)) cambios.texto = texto(a.texto, 'texto', MAX.texto);
            if (dado(a.hecha)) { cambios.hecha = booleano(a.hecha, 'hecha'); cambios.hechaEn = cambios.hecha ? ahoraISO() : null; }
            if (!Object.keys(cambios).length) falla('No indicaste ningún cambio (texto o hecha).');
            const doc = await db.actualizar('tareas', t.id, cambios);
            return { mensaje: cambios.hecha === true ? 'Tarea marcada como hecha.' : 'Tarea actualizada.', datos: { tarea: { id: doc.id, texto: doc.texto, hecha: !!doc.hecha } } };
        }),
    herramienta('borrar_tarea_rapida', 'Borrar tarea rápida', 'Borra una tarea rápida.',
        obj({ id: P.id('de la tarea') }, ['id']), BORRAR,
        async (db, a) => {
            const t = await leerExistente(db, 'tareas', a.id, 'una tarea rápida');
            await db.borrar('tareas', t.id);
            return { mensaje: `Tarea borrada: ${t.texto || ''}`, datos: { borrado: { id: t.id, texto: t.texto || '' } } };
        }),

    // --- Tareas de proyectos ---
    herramienta('crear_tarea_proyecto', 'Crear tarea de proyecto',
        'Crea una tarea en un proyecto activo. "vence" es la fecha límite y "la_hago_el" el día planeado para hacerla. "repetir" crea la siguiente al marcarla hecha. "recordatorio" envía una notificación al celular.',
        obj({
            proyecto: { type: 'string', description: 'Id o nombre exacto del proyecto.' },
            titulo: { type: 'string', description: 'Máximo 200 caracteres.' },
            prioridad: { type: 'string', enum: ['alta', 'media', 'baja'] },
            vence: P.fecha('Fecha límite'),
            la_hago_el: P.fecha('Día planeado'),
            repetir: { type: 'string', enum: Object.keys(REPETIR) },
            recordatorio: { type: 'string', description: 'Fecha y hora AAAA-MM-DD HH:MM (hora de Colombia).' },
        }, ['proyecto', 'titulo']), ESCRIBIR,
        async (db, a) => {
            const titulo = texto(a.titulo, 'titulo', MAX.titulo);
            const datosBase = {
                tipo: 'tarea', titulo, estado: 'pendiente',
                prioridad: dado(a.prioridad) ? enumerado(a.prioridad, 'prioridad', ['alta', 'media', 'baja']) : 'media',
                vence: dado(a.vence) ? fechaOVacia(a.vence, 'vence') : null,
                planeada: dado(a.la_hago_el) ? fechaOVacia(a.la_hago_el, 'la_hago_el') : null,
                repetir: dado(a.repetir) && a.repetir !== '' ? enumerado(a.repetir, 'repetir', Object.keys(REPETIR)) : null,
                recordatorio: dado(a.recordatorio) && a.recordatorio !== '' ? fechaHora(a.recordatorio, 'recordatorio') : null,
            };
            const p = await resolverPorNombre(db, 'proyectos', a.proyecto, 'proyecto');
            if (p.estado === 'archivado') falla(`El proyecto "${p.nombre}" está archivado. Reactívalo desde la app.`);
            const ahora = ahoraISO();
            const datos = { proyectoId: p.id, ...datosBase, movedAt: ahora, origen: 'mcp', createdAt: ahora };
            const nuevo = await db.crear('proyecto_items', datos);
            return { mensaje: `Tarea creada en ${p.nombre}: ${titulo}`, datos: { tarea: { id: nuevo, proyecto: p.nombre, ...datos } } };
        }),
    herramienta('actualizar_tarea_proyecto', 'Actualizar tarea de proyecto',
        'Cambia una tarea de proyecto: título, estado (pendiente, en_curso, hecha), prioridad, fechas, repetición, recordatorio o descripción. Para quitar una fecha, repetir o el recordatorio, envía "".',
        obj({
            id: P.id('de la tarea'),
            titulo: { type: 'string' },
            estado: { type: 'string', enum: ['pendiente', 'en_curso', 'hecha'] },
            prioridad: { type: 'string', enum: ['alta', 'media', 'baja'] },
            vence: { type: 'string', description: 'AAAA-MM-DD, o "" para quitarla.' },
            la_hago_el: { type: 'string', description: 'AAAA-MM-DD, o "" para quitarla.' },
            repetir: { type: 'string', enum: [...Object.keys(REPETIR), ''] },
            recordatorio: { type: 'string', description: 'AAAA-MM-DD HH:MM, o "" para quitarlo.' },
            descripcion: { type: 'string', description: 'Máximo 2000 caracteres; "" la deja vacía.' },
        }, ['id']), { ...ESCRIBIR, idempotentHint: true },
        async (db, a) => {
            const t = await leerExistente(db, 'proyecto_items', a.id, 'una tarea de proyecto');
            if (t.tipo !== 'tarea') falla('Ese elemento del proyecto no es una tarea: solo se pueden cambiar tareas desde aquí.');
            const cambios = {};
            if (dado(a.titulo)) cambios.titulo = texto(a.titulo, 'titulo', MAX.titulo);
            if (dado(a.estado)) { cambios.estado = enumerado(a.estado, 'estado', ['pendiente', 'en_curso', 'hecha']); cambios.movedAt = ahoraISO(); }
            if (dado(a.prioridad)) cambios.prioridad = enumerado(a.prioridad, 'prioridad', ['alta', 'media', 'baja']);
            if (a.vence !== undefined) cambios.vence = fechaOVacia(a.vence, 'vence');
            if (a.la_hago_el !== undefined) cambios.planeada = fechaOVacia(a.la_hago_el, 'la_hago_el');
            if (a.repetir !== undefined) cambios.repetir = a.repetir === '' || a.repetir === null ? null : enumerado(a.repetir, 'repetir', Object.keys(REPETIR));
            if (a.recordatorio !== undefined) cambios.recordatorio = a.recordatorio === '' || a.recordatorio === null ? null : fechaHora(a.recordatorio, 'recordatorio');
            if (a.descripcion !== undefined) cambios.descripcion = a.descripcion === '' || a.descripcion === null ? '' : texto(a.descripcion, 'descripcion', MAX.descripcion, { multilinea: true });
            if (!Object.keys(cambios).length) falla('No indicaste ningún cambio.');
            const doc = await db.actualizar('proyecto_items', t.id, cambios);
            return { mensaje: cambios.estado === 'hecha' ? 'Tarea marcada como hecha.' : 'Tarea actualizada.', datos: { tarea: { id: doc.id, proyectoId: doc.proyectoId, titulo: doc.titulo, estado: doc.estado, prioridad: doc.prioridad, vence: doc.vence ?? null, la_hago_el: doc.planeada ?? null, repetir: doc.repetir ?? null, recordatorio: doc.recordatorio ?? null } } };
        }),
    herramienta('borrar_tarea_proyecto', 'Borrar tarea de proyecto', 'Borra una tarea de un proyecto (solo tareas; avances, notas, metas, contactos, archivos y enlaces se manejan en la app).',
        obj({ id: P.id('de la tarea') }, ['id']), BORRAR,
        async (db, a) => {
            const t = await leerExistente(db, 'proyecto_items', a.id, 'una tarea de proyecto');
            if (t.tipo !== 'tarea') falla('Ese elemento del proyecto no es una tarea: solo se pueden borrar tareas desde aquí.');
            await db.borrar('proyecto_items', t.id);
            return { mensaje: `Tarea borrada: ${t.titulo || ''}`, datos: { borrado: { id: t.id, titulo: t.titulo || '' } } };
        }),

    // --- Metas ---
    herramienta('crear_meta', 'Crear meta',
        'Crea una meta. Financiera: necesita monto_objetivo (COP) y opcionalmente fecha_objetivo. Personal: sin monto; plazo corto, mediano o largo. Los aportes a metas se hacen desde la app.',
        obj({
            nombre: { type: 'string', description: 'Máximo 120 caracteres.' },
            tipo: { type: 'string', enum: ['financiera', 'personal'] },
            monto_objetivo: { type: 'number', description: 'Solo metas financieras, en COP.' },
            fecha_objetivo: P.fecha('Solo metas financieras: fecha objetivo'),
            plazo: { type: 'string', enum: ['corto', 'mediano', 'largo'], description: 'Solo metas personales (por defecto mediano).' },
        }, ['nombre', 'tipo']), ESCRIBIR,
        async (db, a) => {
            const nombre = texto(a.nombre, 'nombre', MAX.nombre);
            const tipo = enumerado(a.tipo, 'tipo', ['financiera', 'personal']);
            const plazoDado = dado(a.plazo) ? enumerado(a.plazo, 'plazo', ['corto', 'mediano', 'largo']) : null;
            let datos;
            if (tipo === 'personal') {
                if (dado(a.monto_objetivo) || dado(a.fecha_objetivo)) falla('Las metas personales no llevan monto ni fecha objetivo.');
                datos = { nombre, plazo: plazoDado || 'mediano', tipo: 'personal', montoObjetivo: 0, ahorroActual: 0, completada: false, checklist: [], metaFinancieraId: null, origen: 'mcp', createdAt: ahoraISO() };
            } else {
                const objetivo = monto(a.monto_objetivo, 'monto_objetivo');
                const fo = dado(a.fecha_objetivo) && a.fecha_objetivo !== '' ? fecha(a.fecha_objetivo, 'fecha_objetivo') : null;
                if (fo && fo < hoyKey()) falla('fecha_objetivo no puede estar en el pasado.');
                // Plazo derivado de la fecha, como en la app (< 1 año corto, < 5 años mediano).
                let plazo = plazoDado || 'mediano';
                if (fo) { const meses = Math.max((Date.parse(`${fo}T12:00:00Z`) - Date.parse(`${hoyKey()}T12:00:00Z`)) / 86400000, 0) / 30; plazo = meses < 12 ? 'corto' : meses < 60 ? 'mediano' : 'largo'; }
                datos = { nombre, plazo, tipo: 'financiera', montoObjetivo: objetivo, ahorroActual: 0, fechaObjetivo: fo, frecuencia: 'mensual', aportes: [], completada: false, checklist: [], metaFinancieraId: null, origen: 'mcp', createdAt: ahoraISO() };
            }
            const nuevo = await db.crear('metas', datos);
            return { mensaje: `Meta creada: ${nombre}`, datos: { meta: { id: nuevo, ...datos } } };
        }),
    herramienta('actualizar_meta', 'Actualizar meta',
        'Cambia el nombre de una meta, la marca completada o no, agrega un paso o marca un paso como hecho (indice desde 0, como lo muestra la herramienta metas). El ahorro y los aportes solo se cambian desde la app.',
        obj({
            id: P.id('de la meta'),
            nombre: { type: 'string' },
            completada: { type: 'boolean' },
            agregar_paso: { type: 'string', description: 'Texto del paso nuevo (máximo 200 caracteres).' },
            marcar_paso: { type: 'object', properties: { indice: { type: 'integer' }, hecho: { type: 'boolean' } }, required: ['indice', 'hecho'], additionalProperties: false },
        }, ['id']), ESCRIBIR,
        async (db, a) => {
            const m = await leerExistente(db, 'metas', a.id, 'una meta');
            const cambios = {};
            if (dado(a.nombre)) cambios.nombre = texto(a.nombre, 'nombre', MAX.nombre);
            if (dado(a.completada)) cambios.completada = booleano(a.completada, 'completada');
            const pasos = Array.isArray(m.checklist) ? m.checklist.map(p => ({ ...p })) : [];
            let tocaPasos = false;
            if (dado(a.marcar_paso)) {
                const mp = a.marcar_paso;
                if (typeof mp !== 'object' || Array.isArray(mp) || Object.keys(mp).some(k => !['indice', 'hecho'].includes(k))) falla('marcar_paso debe ser { indice, hecho }.');
                if (!pasos.length) falla('Esta meta no tiene pasos.');
                const i = entero(mp.indice, 'marcar_paso.indice', 0, pasos.length - 1);
                pasos[i].completado = booleano(mp.hecho, 'marcar_paso.hecho');
                tocaPasos = true;
            }
            if (dado(a.agregar_paso)) {
                if (pasos.length >= 100) falla('La meta ya tiene demasiados pasos (máximo 100).');
                pasos.push({ texto: texto(a.agregar_paso, 'agregar_paso', MAX.texto), completado: false });
                tocaPasos = true;
            }
            if (tocaPasos) cambios.checklist = pasos;
            if (!Object.keys(cambios).length) falla('No indicaste ningún cambio.');
            const doc = await db.actualizar('metas', m.id, cambios);
            const lista = Array.isArray(doc.checklist) ? doc.checklist : [];
            return { mensaje: 'Meta actualizada.', datos: { meta: { id: doc.id, nombre: doc.nombre, tipo: doc.tipo === 'personal' ? 'personal' : 'financiera', completada: !!doc.completada, pasos: lista.map((p, i) => ({ indice: i, texto: p.texto, hecho: !!p.completado })) } } };
        }),

    // --- Presupuesto y topes ---
    herramienta('crear_item_presupuesto', 'Crear pago del presupuesto',
        'Agrega un pago planeado al presupuesto mensual (arriendo, servicios, mercado…). "por_abonos" es para gastos que se pagan en varias compras (mercado, gasolina).',
        obj({
            concepto: { type: 'string', description: 'Máximo 200 caracteres.' },
            monto: { type: 'number', description: 'Monto mensual en COP.' },
            categoria: { type: 'string', description: 'Por defecto Otros.' },
            recurrente: { type: 'boolean', description: 'Se repite cada mes (por defecto true).' },
            por_abonos: { type: 'boolean', description: 'Por defecto false.' },
            dia_pago: { type: 'integer', description: 'Día del mes (1 a 31).' },
        }, ['concepto', 'monto']), ESCRIBIR,
        async (db, a) => {
            const datos = {
                concepto: texto(a.concepto, 'concepto', MAX.concepto), monto: monto(a.monto),
                categoria: dado(a.categoria) && a.categoria !== '' ? texto(a.categoria, 'categoria', MAX.categoria) : 'Otros',
                lastPaid: '', recurrente: dado(a.recurrente) ? booleano(a.recurrente, 'recurrente') : true,
                porAbonos: dado(a.por_abonos) ? booleano(a.por_abonos, 'por_abonos') : false,
                diaPago: dado(a.dia_pago) ? entero(a.dia_pago, 'dia_pago', 1, 31) : null,
                origen: 'mcp', createdAt: ahoraISO(),
            };
            const nuevo = await db.crear('presupuesto', datos);
            return { mensaje: `Agregado al presupuesto: ${datos.concepto} por ${pesos(datos.monto)}.`, datos: { item: { id: nuevo, ...datos } } };
        }),
    herramienta('actualizar_item_presupuesto', 'Actualizar pago del presupuesto',
        'Cambia un pago planeado del presupuesto, o lo marca pagado / no pagado este mes sin registrar gasto (para registrar el gasto usa registrar_movimiento con presupuesto_id). dia_pago 0 quita el día.',
        obj({
            id: P.id('del ítem'),
            concepto: { type: 'string' },
            monto: { type: 'number' },
            categoria: { type: 'string' },
            recurrente: { type: 'boolean' },
            por_abonos: { type: 'boolean' },
            dia_pago: { type: 'integer', description: '1 a 31, o 0 para quitarlo.' },
            pagado_este_mes: { type: 'boolean' },
        }, ['id']), { ...ESCRIBIR, idempotentHint: true },
        async (db, a) => {
            const p = await leerExistente(db, 'presupuesto', a.id, 'un ítem del presupuesto');
            const cambios = {};
            if (dado(a.concepto)) cambios.concepto = texto(a.concepto, 'concepto', MAX.concepto);
            if (dado(a.monto)) cambios.monto = monto(a.monto);
            if (dado(a.categoria)) cambios.categoria = texto(a.categoria, 'categoria', MAX.categoria);
            if (dado(a.recurrente)) cambios.recurrente = booleano(a.recurrente, 'recurrente');
            if (dado(a.por_abonos)) cambios.porAbonos = booleano(a.por_abonos, 'por_abonos');
            if (dado(a.dia_pago)) { const d = entero(a.dia_pago, 'dia_pago', 0, 31); cambios.diaPago = d === 0 ? null : d; }
            if (dado(a.pagado_este_mes)) cambios.lastPaid = booleano(a.pagado_este_mes, 'pagado_este_mes') ? hoyKey().slice(0, 7) : '';
            if (!Object.keys(cambios).length) falla('No indicaste ningún cambio.');
            const doc = await db.actualizar('presupuesto', p.id, cambios);
            return { mensaje: 'Presupuesto actualizado.', datos: { item: { id: doc.id, concepto: doc.concepto, monto: doc.monto, categoria: doc.categoria ?? null, recurrente: doc.recurrente !== false, por_abonos: !!doc.porAbonos, dia_pago: doc.diaPago ?? null, pagado_este_mes: (doc.lastPaid || '').startsWith(hoyKey().slice(0, 7)) } } };
        }),
    herramienta('borrar_item_presupuesto', 'Borrar pago del presupuesto', 'Quita un pago planeado del presupuesto (no borra los gastos ya registrados).',
        obj({ id: P.id('del ítem') }, ['id']), BORRAR,
        async (db, a) => {
            const p = await leerExistente(db, 'presupuesto', a.id, 'un ítem del presupuesto');
            await db.borrar('presupuesto', p.id);
            return { mensaje: `Quitado del presupuesto: ${p.concepto || ''}`, datos: { borrado: { id: p.id, concepto: p.concepto || '', monto: p.monto ?? null } } };
        }),
    herramienta('fijar_tope', 'Fijar tope de gasto',
        'Fija el tope de gasto mensual de una categoría (lo crea o lo actualiza).',
        obj({ categoria: { type: 'string' }, limite: { type: 'number', description: 'Tope mensual en COP, mayor que 0.' } }, ['categoria', 'limite']), { ...ESCRIBIR, idempotentHint: true },
        async (db, a) => {
            const categoria = texto(a.categoria, 'categoria', MAX.categoria);
            const limite = monto(a.limite, 'limite');
            const [existente] = await db.consultar('limites', 'categoria', categoria, 1);
            if (existente) {
                await db.actualizar('limites', existente.id, { limite });
                return { mensaje: `Tope de ${categoria} actualizado a ${pesos(limite)}.`, datos: { tope: { id: existente.id, categoria, limite, creado: false } } };
            }
            const datos = { categoria, limite, origen: 'mcp', createdAt: ahoraISO() };
            const nuevo = await db.crear('limites', datos);
            return { mensaje: `Tope de ${categoria} fijado en ${pesos(limite)}.`, datos: { tope: { id: nuevo, categoria, limite, creado: true } } };
        }),

    // --- Hábitos ---
    herramienta('marcar_habito', 'Marcar hábito',
        'Marca (o desmarca) un hábito como hecho en una fecha. Por defecto hoy (hora de Colombia); se admiten fechas del último año.',
        obj({ id: P.id('del hábito'), hecho: { type: 'boolean' }, fecha: P.fecha('Día (por defecto hoy):') }, ['id', 'hecho']), { ...ESCRIBIR, idempotentHint: true },
        async (db, a) => {
            const hecho = booleano(a.hecho, 'hecho');
            const hoy = hoyKey();
            const f = dado(a.fecha) ? fecha(a.fecha) : hoy;
            if (f > hoy) falla('No se puede marcar un hábito en una fecha futura.');
            if (f < sumarDias(hoy, -366)) falla('Solo se pueden marcar fechas del último año.');
            const h = await leerExistente(db, 'habitos', a.id, 'un hábito');
            const set = new Set(Array.isArray(h.historial) ? h.historial.filter(x => typeof x === 'string') : []);
            if (hecho) set.add(f); else set.delete(f);
            const historial = Array.from(set);
            await db.actualizar('habitos', h.id, { historial });
            return { mensaje: `${h.nombre || 'Hábito'}: ${hecho ? 'hecho' : 'no hecho'} el ${f}.`, datos: { habito: { id: h.id, nombre: h.nombre || '', fecha: f, hecho, racha_dias: calcStreak(historial) } } };
        }),

    // --- Recordatorios ---
    herramienta('crear_recordatorio', 'Crear recordatorio',
        'Crea un recordatorio (notificación en el celular). tipo "hora": todos los días o los días indicados a esa hora. tipo "unico": una sola vez en la fecha indicada.',
        obj({
            titulo: { type: 'string', description: 'Máximo 120 caracteres.' },
            tipo: { type: 'string', enum: ['hora', 'unico'], description: 'Por defecto "unico" si hay fecha, si no "hora".' },
            hora: { type: 'string', description: 'HH:MM (24 horas, hora de Colombia).' },
            fecha: P.fecha('Solo tipo unico:'),
            dias: { type: 'array', items: { type: 'string', enum: DIAS }, description: 'Solo tipo hora; vacío = todos los días.' },
            emoji: { type: 'string' },
            mensaje: { type: 'string', description: 'Texto opcional de la notificación (máximo 500).' },
        }, ['titulo', 'hora']), ESCRIBIR,
        async (db, a) => {
            const titulo = texto(a.titulo, 'titulo', MAX.nombre);
            const tipo = dado(a.tipo) ? enumerado(a.tipo, 'tipo', ['hora', 'unico']) : (dado(a.fecha) ? 'unico' : 'hora');
            const h = hora(a.hora);
            let extra;
            if (tipo === 'unico') {
                if (dado(a.dias)) falla('Un recordatorio único no lleva días.');
                const f = fecha(a.fecha);
                if (f < hoyKey()) falla('La fecha del recordatorio ya pasó.');
                extra = { fecha: f, dias: [] };
            } else {
                if (dado(a.fecha)) falla('Un recordatorio de tipo hora no lleva fecha (usa tipo unico).');
                extra = { dias: dado(a.dias) ? dias(a.dias) : [] };
            }
            const datos = {
                titulo, emoji: dado(a.emoji) && a.emoji !== '' ? texto(a.emoji, 'emoji', MAX.emoji) : '🔔', tipo, hora: h, ...extra,
                habitoId: null, mensaje: dado(a.mensaje) && a.mensaje !== '' ? texto(a.mensaje, 'mensaje', MAX.mensaje) : '',
                activo: true, origen: 'mcp', createdAt: ahoraISO(),
            };
            const nuevo = await db.crear('recordatorios', datos);
            return { mensaje: `Recordatorio creado: ${titulo} a las ${h}${tipo === 'unico' ? ` el ${extra.fecha}` : ''}.`, datos: { recordatorio: { id: nuevo, ...datos } } };
        }),
    herramienta('actualizar_recordatorio', 'Actualizar recordatorio',
        'Cambia un recordatorio. Los del sistema (resumen de la mañana, tareas rápidas, lectura) solo permiten cambiar hora y activo. Los de intervalo se editan en la app.',
        obj({
            id: P.id('del recordatorio'),
            titulo: { type: 'string' },
            hora: { type: 'string', description: 'HH:MM' },
            activo: { type: 'boolean' },
            fecha: P.fecha('Solo recordatorios únicos:'),
            dias: { type: 'array', items: { type: 'string', enum: DIAS } },
            emoji: { type: 'string' },
            mensaje: { type: 'string' },
        }, ['id']), { ...ESCRIBIR, idempotentHint: true },
        async (db, a) => {
            const r = await leerExistente(db, 'recordatorios', a.id, 'un recordatorio');
            const sistema = esSistema(r);
            const otros = ['titulo', 'fecha', 'dias', 'emoji', 'mensaje'].filter(k => a[k] !== undefined);
            if (sistema && otros.length) falla('Los recordatorios del sistema solo permiten cambiar hora y activo.');
            const cambios = {};
            if (dado(a.hora)) { if (r.tipo === 'intervalo') falla('Los recordatorios por intervalo se editan en la app.'); cambios.hora = hora(a.hora); }
            if (dado(a.activo)) cambios.activo = booleano(a.activo, 'activo');
            if (dado(a.titulo)) cambios.titulo = texto(a.titulo, 'titulo', MAX.nombre);
            if (dado(a.fecha)) { if (r.tipo !== 'unico') falla('Solo los recordatorios únicos tienen fecha.'); cambios.fecha = fecha(a.fecha); }
            if (dado(a.dias)) { if (r.tipo === 'unico' || r.tipo === 'intervalo') falla('Este recordatorio no usa días (o se edita en la app).'); cambios.dias = dias(a.dias); }
            if (dado(a.emoji)) cambios.emoji = texto(a.emoji, 'emoji', MAX.emoji);
            if (a.mensaje !== undefined) cambios.mensaje = a.mensaje === '' || a.mensaje === null ? '' : texto(a.mensaje, 'mensaje', MAX.mensaje);
            if (!Object.keys(cambios).length) falla('No indicaste ningún cambio.');
            const doc = await db.actualizar('recordatorios', r.id, cambios);
            return { mensaje: 'Recordatorio actualizado.', datos: { recordatorio: { id: doc.id, titulo: doc.titulo, tipo: doc.sistema ? `sistema:${doc.sistema}` : doc.tipo || 'hora', hora: doc.hora ?? null, fecha: doc.fecha ?? null, dias: Array.isArray(doc.dias) ? doc.dias.map(d => DIAS[d]) : [], activo: doc.activo !== false } } };
        }),
    herramienta('borrar_recordatorio', 'Borrar recordatorio', 'Borra un recordatorio. Los del sistema no se borran: desactívalos con actualizar_recordatorio.',
        obj({ id: P.id('del recordatorio') }, ['id']), BORRAR,
        async (db, a) => {
            const r = await leerExistente(db, 'recordatorios', a.id, 'un recordatorio');
            if (esSistema(r)) falla('Los recordatorios del sistema no se borran: desactívalos (activo: false).');
            await db.borrar('recordatorios', r.id);
            return { mensaje: `Recordatorio borrado: ${r.titulo || ''}`, datos: { borrado: { id: r.id, titulo: r.titulo || '' } } };
        }),
];

// Ejecuta una herramienta de escritura con los argumentos del asistente.
export async function ejecutarEscritura(env, uid, h, args) {
    const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    const permitidos = Object.keys(h.inputSchema.properties);
    const extra = Object.keys(a).find(k => !permitidos.includes(k));
    if (extra) falla(`Parámetro desconocido: ${extra.slice(0, 40)}.`);
    return h.run(accesoDe(env, uid), a);
}
