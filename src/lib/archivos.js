// Archivos de los proyectos: se suben al Worker (/api/archivos, guardados en Cloudflare KV)
// con la sesión de Firebase. En Firestore solo queda la ficha (nombre, tipo, tamaño, id).
import { API_BASE, auth } from './firebase';

export const MAX_BYTES = 15 * 1024 * 1024; // igual que el Worker
export const CUOTA_TOTAL = 1024 * 1024 * 1024; // KV gratis: 1 GB por cuenta de Cloudflare

const encabezados = async () => {
    const token = await auth.currentUser?.getIdToken();
    if (!token) throw new Error('Inicia sesión para usar archivos');
    return { Authorization: `Bearer ${token}` };
};

const error = async (res) => {
    let msg = `Error ${res.status}`;
    try { msg = (await res.json()).error || msg; } catch { /* sin cuerpo */ }
    return new Error(msg);
};

export async function subirArchivo(file) {
    if (!file?.size) throw new Error('El archivo está vacío');
    if (file.size > MAX_BYTES) throw new Error(`"${file.name}" pesa ${tamanoLegible(file.size)}; el máximo es 15 MB`);
    const res = await fetch(`${API_BASE}/api/archivos`, {
        method: 'POST',
        headers: { ...(await encabezados()), 'Content-Type': file.type || 'application/octet-stream', 'X-Nombre': encodeURIComponent(file.name || 'archivo') },
        body: file,
    });
    if (!res.ok) throw await error(res);
    return res.json(); // { id, nombre, tipo, tamano }
}

// Descarga el archivo y devuelve un objeto URL local. Solo imágenes y PDF conservan su tipo
// (para verlos dentro de la app); lo demás se baja como binario y nunca se ejecuta.
export async function obtenerArchivo(id, tipo) {
    const res = await fetch(`${API_BASE}/api/archivos/${encodeURIComponent(id)}`, { headers: await encabezados() });
    if (!res.ok) throw await error(res);
    const bytes = await res.arrayBuffer();
    const seguro = clase(tipo) === 'imagen' || clase(tipo) === 'pdf' ? tipo : 'application/octet-stream';
    return URL.createObjectURL(new Blob([bytes], { type: seguro }));
}

export async function borrarArchivo(id) {
    const res = await fetch(`${API_BASE}/api/archivos/${encodeURIComponent(id)}`, { method: 'DELETE', headers: await encabezados() });
    if (!res.ok && res.status !== 404) throw await error(res);
}

// 'imagen' | 'pdf' | 'otro'. SVG se trata como "otro": puede traer scripts.
export const clase = (tipo = '') => (/^image\/(png|jpe?g|gif|webp|heic|heif|avif)$/.test(tipo) ? 'imagen' : tipo === 'application/pdf' ? 'pdf' : 'otro');

const decimal = (n) => n.toFixed(1).replace(/\.0$/, '');
export const tamanoLegible = (b = 0) => (b < 1024 ? `${b} B`
    : b < 1024 * 1024 ? `${Math.round(b / 1024)} KB`
    : b < 1024 * 1024 * 1024 ? `${decimal(b / 1024 / 1024)} MB`
    : `${decimal(b / 1024 / 1024 / 1024)} GB`);

// Solo http(s): evita enlaces "javascript:" o "data:" guardados como enlace.
export function normalizarUrl(texto) {
    let s = String(texto || '').trim();
    if (!s) return null;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`;
    try {
        const u = new URL(s);
        return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
    } catch { return null; }
}
