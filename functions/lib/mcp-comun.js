// Utilidades compartidas por las herramientas de escritura del conector MCP
// (functions/api/mcp-escritura.js y functions/api/mcp-movimientos.js): validación,
// fechas en hora de Colombia, esquemas y anotaciones.

import { RE_ID } from './firestore.js';

export const ZONA = 'America/Bogota';
export const hoyKey = () => new Date().toLocaleDateString('en-CA', { timeZone: ZONA });
export const ahoraISO = () => new Date().toISOString();
export const sumarDias = (ymd, n) => { const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
export const sinTilde = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
export const pesos = (v) => `$${Math.round(Number(v) || 0).toLocaleString('es-CO')}`;
export const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

export class ErrorUsuario extends Error {}
export const falla = (mensaje) => { throw new ErrorUsuario(mensaje); };

// --- Validación ---
export const MONTO_MAX = 1e12;
export const MAX = { categoria: 60, concepto: 200, texto: 200, titulo: 200, nombre: 120, descripcion: 2000, mensaje: 500, emoji: 16, cuenta: 120, notas: 1000, diario: 5000, ticker: 20 };

export const dado = (v) => v !== undefined && v !== null;

export function texto(v, campo, max, { requerido = true, multilinea = false } = {}) {
    if (!dado(v)) { if (requerido) falla(`Falta ${campo}.`); return undefined; }
    if (typeof v !== 'string') falla(`${campo} debe ser texto.`);
    const limpio = multilinea ? v.replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, ' ') : v.replace(/[\u0000-\u001F\u007F]/g, ' ');
    const s = limpio.trim();
    if (!s) falla(`${campo} no puede quedar vacío.`);
    if (s.length > max) falla(`${campo} es demasiado largo (máximo ${max} caracteres).`);
    return s;
}
// Texto opcional que se puede dejar vacío con "" (o null).
export const textoOVacio = (v, campo, max, opciones) => (v === '' || v === null ? '' : texto(v, campo, max, opciones));

export function monto(v, campo = 'monto') {
    const n = typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : v;
    if (typeof n !== 'number' || !Number.isFinite(n)) falla(`${campo} debe ser un número.`);
    if (!(n > 0)) falla(`${campo} debe ser mayor que 0.`);
    if (n > MONTO_MAX) falla(`${campo} es demasiado grande.`);
    return Math.round(n * 100) / 100;
}
// Cantidad que puede ser 0 (o negativa si `negativo`), p. ej. lo ya pagado o un saldo inicial.
export function cantidad(v, campo, { negativo = false } = {}) {
    if (typeof v !== 'number' || !Number.isFinite(v)) falla(`${campo} debe ser un número.`);
    if (!negativo && v < 0) falla(`${campo} no puede ser negativo.`);
    if (Math.abs(v) > MONTO_MAX) falla(`${campo} es demasiado grande.`);
    return Math.round(v * 100) / 100;
}

export function fecha(v, campo = 'fecha') {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) falla(`${campo} debe tener el formato AAAA-MM-DD.`);
    const [y, m, d] = v.split('-').map(Number);
    const f = new Date(Date.UTC(y, m - 1, d));
    if (y < 2000 || y > 2100 || f.getUTCFullYear() !== y || f.getUTCMonth() !== m - 1 || f.getUTCDate() !== d) falla(`${campo} no es una fecha real.`);
    return v;
}
// Fecha opcional que se puede quitar con "" (o null).
export const fechaOVacia = (v, campo) => (v === '' || v === null ? null : fecha(v, campo));

export function fechaHora(v, campo) {
    const m = typeof v === 'string' && v.trim().match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})$/);
    if (!m) falla(`${campo} debe tener el formato AAAA-MM-DD HH:MM.`);
    fecha(m[1], campo);
    if (Number(m[2]) > 23 || Number(m[3]) > 59) falla(`${campo} tiene una hora inválida.`);
    return `${m[1]}T${m[2]}:${m[3]}`;
}

export function hora(v, campo = 'hora') {
    const m = typeof v === 'string' && v.trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) falla(`${campo} debe tener el formato HH:MM (24 horas).`);
    return `${m[1].padStart(2, '0')}:${m[2]}`;
}
export const minutos = (hhmm) => { const [h, m] = String(hhmm || '0:0').split(':').map(Number); return (h || 0) * 60 + (m || 0); };

export function entero(v, campo, min, max) {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) falla(`${campo} debe ser un número entero entre ${min} y ${max}.`);
    return v;
}

export function decimal(v, campo, min, max) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) falla(`${campo} debe ser un número entre ${min} y ${max}.`);
    return Math.round(v * 10000) / 10000;
}

export function booleano(v, campo) {
    if (typeof v !== 'boolean') falla(`${campo} debe ser true o false.`);
    return v;
}

export function enumerado(v, campo, opciones) {
    if (typeof v !== 'string' || !opciones.includes(v)) falla(`${campo} debe ser uno de: ${opciones.join(', ')}.`);
    return v;
}

export function id(v, campo = 'id') {
    if (typeof v !== 'string' || !RE_ID.test(v)) falla(`${campo} inválido: usa el id que devuelven las herramientas de lectura.`);
    return v;
}
// Id leído de un documento (no del asistente): si no es válido, el enlace no se puede seguir.
export const idValido = (v) => typeof v === 'string' && RE_ID.test(v);

export function diaSemana(x) {
    const i = typeof x === 'string' ? DIAS.findIndex(d => sinTilde(d) === sinTilde(x)) : -1;
    if (i < 0) falla(`Día inválido: ${String(x).slice(0, 20)} (usa lunes … domingo).`);
    return i;
}

export function dias(v) {
    if (!Array.isArray(v) || v.length > 7) falla('dias debe ser una lista de días (lunes … domingo).');
    return [...new Set(v.map(diaSemana))].sort((a, b) => a - b);
}

// --- Lecturas de apoyo ---
export async function leerExistente(db, coleccion, valorId, que) {
    const doc = await db.leer(coleccion, id(valorId));
    if (!doc) falla(`No existe ${que} con ese id.`);
    return doc;
}

const NOMBRE_DE = { cuentas: 'la cuenta', proyectos: 'el proyecto' };
export async function resolverPorNombre(db, coleccion, valor, que) {
    const s = texto(valor, que, MAX.cuenta);
    if (RE_ID.test(s)) { const doc = await db.leer(coleccion, s); if (doc) return doc; }
    const [doc] = await db.consultar(coleccion, 'nombre', s, 1);
    if (!doc) falla(`No existe ${NOMBRE_DE[coleccion] || que} "${s}". Usa una herramienta de lectura para ver los nombres exactos.`);
    return doc;
}

// --- Esquemas (solo los ve ChatGPT: aquí sí se usan required y additionalProperties) ---
export const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
export const P = {
    id: (que) => ({ type: 'string', description: `Id ${que} (lo devuelven las herramientas de lectura).` }),
    fecha: (d) => ({ type: 'string', description: `${d} AAAA-MM-DD.` }),
};
export const ESCRIBIR = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
export const EDITAR = { ...ESCRIBIR, idempotentHint: true };
export const BORRAR = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
export const REVERTIR = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
export const LEER = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export const herramienta = (name, title, description, inputSchema, annotations, run) => ({ name, title, description, inputSchema, annotations, run });

// "Qué más cambió", para que el asistente se lo cuente al usuario: [{ coleccion, id, accion }].
const ACCION = { crear: 'creado', actualizar: 'actualizado', borrar: 'borrado' };
export const tambienDe = (escrituras, principal) => escrituras
    .filter(e => !(e.coleccion === principal.coleccion && e.id === principal.id))
    .map(e => ({ coleccion: e.coleccion, id: e.id, accion: ACCION[e.tipo] }));
