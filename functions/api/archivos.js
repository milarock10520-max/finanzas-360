// Archivos de los proyectos (PDF, imágenes, documentos) guardados en Cloudflare KV.
//
//   POST   /api/archivos            cuerpo = bytes del archivo; encabezados X-Nombre (URI-encoded) y Content-Type
//                                   → { id, nombre, tipo, tamano }
//   GET    /api/archivos/<id>       → el archivo (solo su dueño)
//   DELETE /api/archivos/<id>       → { ok: true }
//
// Seguridad: todas las rutas exigen el token de sesión de Firebase (Authorization: Bearer).
// La clave en KV lleva el uid del dueño (archivo/<uid>/<id>), así que nadie puede leer
// ni borrar archivos de otra cuenta aunque conozca el id. El id es aleatorio (UUID).
//
// Límites del plan gratuito de KV: 25 MiB por valor, 1 GB en total y 1.000 escrituras al día.
// Aquí se acepta hasta 15 MB por archivo para dejar margen.

import { usuarioDeRequest } from '../lib/auth.js';

export const MAX_BYTES = 15 * 1024 * 1024;
const ID_VALIDO = /^[0-9a-f-]{36}$/;

const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Nombre',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Expose-Headers': 'Content-Disposition, X-Nombre',
};
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const clave = (uid, id) => `archivo/${uid}/${id}`;

// Nombre seguro: sin rutas ni caracteres de control, máximo 120 caracteres.
export const limpiarNombre = (n) => String(n || '').replace(/[\\/\u0000-\u001f\u007f]/g, '_').trim().slice(0, 120) || 'archivo';
// Tipo MIME simple (tipo/subtipo); cualquier otra cosa se guarda como binario genérico.
export const limpiarTipo = (t) => (/^[\w.+-]+\/[\w.+-]+$/.test(String(t || '').split(';')[0].trim()) ? String(t).split(';')[0].trim().toLowerCase() : 'application/octet-stream');

export const archivosOptions = () => new Response(null, { status: 204, headers: cors });

export async function archivosHandler({ request, env }) {
    if (request.method === 'OPTIONS') return archivosOptions();
    if (!env.ARCHIVOS) return json({ error: 'Almacenamiento no configurado' }, 500);

    let uid;
    try { uid = await usuarioDeRequest(request, env); }
    catch { return json({ error: 'Sesión inválida' }, 401); }

    const url = new URL(request.url);
    const id = url.pathname.replace(/^\/api\/archivos\/?/, '');

    if (request.method === 'POST' && !id) {
        const largo = Number(request.headers.get('Content-Length') || 0);
        if (!largo) return json({ error: 'Archivo vacío' }, 400);
        if (largo > MAX_BYTES) return json({ error: 'El archivo supera 15 MB' }, 413);
        let nombre = 'archivo';
        try { nombre = limpiarNombre(decodeURIComponent(request.headers.get('X-Nombre') || '')); } catch { /* nombre por defecto */ }
        const tipo = limpiarTipo(request.headers.get('Content-Type'));
        const nuevoId = crypto.randomUUID();
        const metadata = { nombre, tipo, tamano: largo, subido: new Date().toISOString() };
        // El cuerpo va directo a KV sin copiarlo en memoria (poco CPU en el plan gratuito).
        await env.ARCHIVOS.put(clave(uid, nuevoId), request.body, { metadata });
        return json({ id: nuevoId, nombre, tipo, tamano: largo });
    }

    if (!ID_VALIDO.test(id)) return json({ error: 'Archivo no encontrado' }, 404);

    if (request.method === 'GET') {
        const { value, metadata } = await env.ARCHIVOS.getWithMetadata(clave(uid, id), { type: 'stream' });
        if (!value) return json({ error: 'Archivo no encontrado' }, 404);
        const nombre = metadata?.nombre || 'archivo';
        return new Response(value, {
            headers: {
                ...cors,
                'Content-Type': metadata?.tipo || 'application/octet-stream',
                'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(nombre)}`,
                'X-Nombre': encodeURIComponent(nombre),
                'Cache-Control': 'private, no-store',
                'X-Content-Type-Options': 'nosniff',
                // Si alguien abriera la respuesta como página, no ejecuta scripts (HTML o SVG subidos).
                'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self' data: blob:; style-src 'unsafe-inline'",
            },
        });
    }

    if (request.method === 'DELETE') {
        await env.ARCHIVOS.delete(clave(uid, id));
        return json({ ok: true });
    }

    return json({ error: 'Método no permitido' }, 405);
}
