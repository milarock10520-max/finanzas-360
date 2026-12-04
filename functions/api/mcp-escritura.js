// Herramientas de ESCRITURA del conector MCP. Solo se ofrecen y solo se ejecutan con un
// token que tenga el scope `finanzas.escritura` (cliente de ChatGPT; nunca Gemini).
//
// Reglas:
//   - Solo las colecciones de la lista cerrada de lib/firestore.js (COLECCIONES_ESCRIBIBLES).
//     Nunca: passwords, vault_config, proyecto_credenciales, coach_mensajes, coach_perfil,
//     coach_memoria (COLECCIONES_PROHIBIDAS), ni ítems de proyecto de tipo contacto, archivo,
//     enlace o nota, ni el campo `mapa` de los proyectos, ni el KV de archivos.
//   - Todo se valida aquí (tipos, rangos, longitudes, enums, fechas reales) y los documentos
//     se crean con los mismos campos y valores por defecto que la app, más origen 'mcp' y createdAt.
//   - Lo que toca varios documentos va en un solo commit atómico (todo o nada) y replica la
//     cascada de la app (ver mcp-finanzas.js y src/lib/cascadas.js).
//   - Nunca se lee una colección entera: solo documentos sueltos y consultas con límite.
//     Máximo MAX_PETICIONES lecturas por llamada (presupuesto del Worker gratuito: 50 subpeticiones).
//   - Los errores de validación son resultados con isError (ErrorUsuario), no excepciones RPC.

import { crearDoc, actualizarDoc, borrarDoc, leerDoc, consultar, consultarRango, commit, idAutomatico } from '../lib/firestore.js';
import { calcStreak, HABIT_EMOJIS } from '../../src/lib/finanzas.js';
import { REPETIR, ESTADOS_PROYECTO_VALORES, estadoProyecto } from '../../src/lib/proyectos.js';
import { describirRegla } from '../../src/lib/reglas.js';
import { HERRAMIENTAS_FINANZAS } from './mcp-finanzas.js';
import {
    hoyKey, ahoraISO, sumarDias, pesos, DIAS, ErrorUsuario, falla, MAX, MONTO_MAX, dado, texto, textoOVacio, monto, fecha, fechaOVacia,
    fechaHora, hora, minutos, entero, decimal, booleano, enumerado, id, diaSemana, dias, leerExistente, resolverPorNombre,
    obj, P, ESCRIBIR, EDITAR, BORRAR, LEER, herramienta,
} from '../lib/mcp-comun.js';

export { ErrorUsuario, MONTO_MAX, monto, fecha, id };

// --- Acceso a datos del usuario (siempre el uid del token) ---
// Cuenta las subpeticiones de lectura: si una operación necesitara más, se detiene antes de escribir.
export const MAX_PETICIONES = 40;
const accesoDe = (env, uid) => {
    let n = 0;
    const contar = () => {
        n += 1;
        if (n > MAX_PETICIONES) falla('Esta operación toca demasiados registros para hacerla de forma segura aquí; no se cambió nada. Hazla desde la app.');
    };
    return {
        leer: (c, i) => { contar(); return leerDoc(env, uid, c, i); },
        consultar: (c, campo, valor, limite) => { contar(); return consultar(env, uid, c, campo, valor, limite); },
        rango: (c, campo, desde, hasta, limite) => { contar(); return consultarRango(env, uid, c, campo, desde, hasta, limite); },
        crear: (c, datos) => { contar(); return crearDoc(env, uid, c, datos); },
        actualizar: (c, i, datos) => { contar(); return actualizarDoc(env, uid, c, i, datos); },
        borrar: (c, i) => { contar(); return borrarDoc(env, uid, c, i); },
        // La escritura final siempre se permite: el límite se aplica a las lecturas previas.
        commit: (escrituras) => commit(env, uid, escrituras),
    };
};

// --- Recordatorios ---
const esSistema = (r) => !!r.sistema || String(r.id || '').startsWith('sistema-');

// --- Proyectos ---
// Colores de proyectos y bloques de rutina (Rutina.jsx: RUTINA_COLORS) y de hábitos (Habitos.jsx: HABIT_COLORS).
const COLORES_RUTINA = ['amarillo', 'verde', 'azul', 'morado', 'rosa', 'naranja', 'gris'];
const COLORES_HABITO = ['indigo', 'cyan', 'emerald', 'amber', 'violet', 'rose'];
// Ítems de proyecto que se pueden tocar desde aquí. Contactos, archivos, enlaces y notas: nunca.
const ITEMS_PERMITIDOS = ['tarea', 'avance', 'meta'];
const NOMBRE_ITEM = { tarea: 'una tarea', avance: 'un avance', meta: 'una meta de proyecto' };
async function leerItem(db, valorId, tipo) {
    const it = await leerExistente(db, 'proyecto_items', valorId, NOMBRE_ITEM[tipo]);
    if (it.tipo !== tipo) {
        if (!ITEMS_PERMITIDOS.includes(it.tipo)) falla('Ese elemento del proyecto no se puede ver ni cambiar desde aquí (solo tareas, avances y metas).');
        falla(`Ese elemento del proyecto no es ${NOMBRE_ITEM[tipo]}: es ${NOMBRE_ITEM[it.tipo]}.`);
    }
    return it;
}
async function proyectoActivo(db, valor) {
    const p = await resolverPorNombre(db, 'proyectos', valor, 'proyecto');
    if (p.estado === 'archivado') falla(`El proyecto "${p.nombre}" está archivado. Reactívalo con actualizar_proyecto (estado: activo).`);
    return p;
}

// Plazo de una meta según su fecha objetivo (Metas.jsx: plazoDesdeFecha).
const plazoDesdeFecha = (fo) => { const meses = Math.max((Date.parse(`${fo}T12:00:00Z`) - Date.parse(`${hoyKey()}T12:00:00Z`)) / 86400000, 0) / 30; return meses < 12 ? 'corto' : meses < 60 ? 'mediano' : 'largo'; };

const HERRAMIENTAS_GENERALES = [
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
        obj({ id: P.id('de la tarea'), texto: { type: 'string' }, hecha: { type: 'boolean' } }, ['id']), EDITAR,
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

    // --- Proyectos (Proyectos.jsx). Nunca el mapa, credenciales, contactos, archivos, enlaces ni notas. ---
    herramienta('crear_proyecto', 'Crear proyecto',
        `Crea un proyecto activo. Colores: ${COLORES_RUTINA.join(', ')}.`,
        obj({ nombre: { type: 'string' }, emoji: { type: 'string', description: 'Por defecto 💼.' }, color: { type: 'string', enum: COLORES_RUTINA, description: 'Por defecto azul.' }, descripcion: { type: 'string' } }, ['nombre']), ESCRIBIR,
        async (db, a) => {
            const nombre = texto(a.nombre, 'nombre', MAX.nombre);
            if ((await db.consultar('proyectos', 'nombre', nombre, 1)).length) falla(`Ya existe un proyecto llamado "${nombre}". Usa otro nombre (los nombres sirven para identificarlo).`);
            const datos = {
                nombre, emoji: dado(a.emoji) && a.emoji !== '' ? texto(a.emoji, 'emoji', MAX.emoji) : '💼',
                color: dado(a.color) ? enumerado(a.color, 'color', COLORES_RUTINA) : 'azul',
                descripcion: dado(a.descripcion) ? textoOVacio(a.descripcion, 'descripcion', MAX.descripcion, { multilinea: true }) : '',
                estado: 'activo', origen: 'mcp', createdAt: ahoraISO(),
            };
            const nuevo = await db.crear('proyectos', datos);
            return { mensaje: `Proyecto creado: ${nombre}`, datos: { proyecto: { id: nuevo, ...datos } } };
        }),
    herramienta('actualizar_proyecto', 'Actualizar proyecto',
        'Cambia nombre, emoji, color o descripción de un proyecto, o su estado: activo (En curso), pausado, aplazado, terminado o archivado.',
        obj({ id: P.id('del proyecto'), nombre: { type: 'string' }, emoji: { type: 'string' }, color: { type: 'string', enum: COLORES_RUTINA }, descripcion: { type: 'string', description: '"" la deja vacía.' }, estado: { type: 'string', enum: ESTADOS_PROYECTO_VALORES } }, ['id']), EDITAR,
        async (db, a) => {
            const p = await leerExistente(db, 'proyectos', a.id, 'un proyecto');
            const cambios = {};
            if (dado(a.nombre)) {
                cambios.nombre = texto(a.nombre, 'nombre', MAX.nombre);
                if (cambios.nombre !== p.nombre && (await db.consultar('proyectos', 'nombre', cambios.nombre, 2)).some(x => x.id !== p.id)) falla(`Ya existe un proyecto llamado "${cambios.nombre}".`);
            }
            if (dado(a.emoji)) cambios.emoji = texto(a.emoji, 'emoji', MAX.emoji);
            if (dado(a.color)) cambios.color = enumerado(a.color, 'color', COLORES_RUTINA);
            if (a.descripcion !== undefined) cambios.descripcion = textoOVacio(a.descripcion, 'descripcion', MAX.descripcion, { multilinea: true });
            if (dado(a.estado)) cambios.estado = enumerado(a.estado, 'estado', ESTADOS_PROYECTO_VALORES);
            if (!Object.keys(cambios).length) falla('No indicaste ningún cambio.');
            const doc = await db.actualizar('proyectos', p.id, cambios);
            return { mensaje: cambios.estado === 'archivado' ? 'Proyecto archivado.' : 'Proyecto actualizado.', datos: { proyecto: { id: doc.id, nombre: doc.nombre ?? null, emoji: doc.emoji ?? null, color: doc.color ?? null, descripcion: doc.descripcion ?? '', estado: estadoProyecto(doc) } } };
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
            const p = await proyectoActivo(db, a.proyecto);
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
        }, ['id']), EDITAR,
        async (db, a) => {
            const t = await leerExistente(db, 'proyecto_items', a.id, 'una tarea de proyecto');
            if (t.tipo !== 'tarea') falla('Ese elemento del proyecto no es una tarea: solo se pueden cambiar tareas con esta herramienta.');
            const cambios = {};
            if (dado(a.titulo)) cambios.titulo = texto(a.titulo, 'titulo', MAX.titulo);
            if (dado(a.estado)) { cambios.estado = enumerado(a.estado, 'estado', ['pendiente', 'en_curso', 'hecha']); cambios.movedAt = ahoraISO(); }
            if (dado(a.prioridad)) cambios.prioridad = enumerado(a.prioridad, 'prioridad', ['alta', 'media', 'baja']);
            if (a.vence !== undefined) cambios.vence = fechaOVacia(a.vence, 'vence');
            if (a.la_hago_el !== undefined) cambios.planeada = fechaOVacia(a.la_hago_el, 'la_hago_el');
            if (a.repetir !== undefined) cambios.repetir = a.repetir === '' || a.repetir === null ? null : enumerado(a.repetir, 'repetir', Object.keys(REPETIR));
            if (a.recordatorio !== undefined) cambios.recordatorio = a.recordatorio === '' || a.recordatorio === null ? null : fechaHora(a.recordatorio, 'recordatorio');
            if (a.descripcion !== undefined) cambios.descripcion = textoOVacio(a.descripcion, 'descripcion', MAX.descripcion, { multilinea: true });
            if (!Object.keys(cambios).length) falla('No indicaste ningún cambio.');
            const doc = await db.actualizar('proyecto_items', t.id, cambios);
            return { mensaje: cambios.estado === 'hecha' ? 'Tarea marcada como hecha.' : 'Tarea actualizada.', datos: { tarea: { id: doc.id, proyectoId: doc.proyectoId, titulo: doc.titulo, estado: doc.estado, prioridad: doc.prioridad, vence: doc.vence ?? null, la_hago_el: doc.planeada ?? null, repetir: doc.repetir ?? null, recordatorio: doc.recordatorio ?? null } } };
        }),
    herramienta('borrar_tarea_proyecto', 'Borrar tarea de proyecto', 'Borra una tarea de un proyecto (solo tareas; avances y metas tienen sus herramientas).',
        obj({ id: P.id('de la tarea') }, ['id']), BORRAR,
        async (db, a) => {
            const t = await leerExistente(db, 'proyecto_items', a.id, 'una tarea de proyecto');
            if (t.tipo !== 'tarea') falla('Ese elemento del proyecto no es una tarea: solo se pueden borrar tareas con esta herramienta.');
            await db.borrar('proyecto_items', t.id);
            return { mensaje: `Tarea borrada: ${t.titulo || ''}`, datos: { borrado: { id: t.id, titulo: t.titulo || '' } } };
        }),

    // --- Avances y metas de proyectos (Proyectos.jsx: addItem) ---
    herramienta('crear_avance_proyecto', 'Anotar avance de proyecto', 'Anota un avance (lo que se logró) en un proyecto activo.',
        obj({ proyecto: { type: 'string', description: 'Id o nombre exacto del proyecto.' }, texto: { type: 'string', description: 'Máximo 2000 caracteres.' }, fecha: P.fecha('Por defecto hoy:') }, ['proyecto', 'texto']), ESCRIBIR,
        async (db, a) => {
            const t = texto(a.texto, 'texto', MAX.descripcion, { multilinea: true });
            const f = dado(a.fecha) ? fecha(a.fecha) : hoyKey();
            const p = await proyectoActivo(db, a.proyecto);
            const datos = { proyectoId: p.id, tipo: 'avance', texto: t, fecha: f, origen: 'mcp', createdAt: ahoraISO() };
            const nuevo = await db.crear('proyecto_items', datos);
            return { mensaje: `Avance anotado en ${p.nombre}.`, datos: { avance: { id: nuevo, proyecto: p.nombre, ...datos } } };
        }),
    herramienta('actualizar_avance_proyecto', 'Actualizar avance de proyecto', 'Cambia el texto o la fecha de un avance de proyecto.',
        obj({ id: P.id('del avance'), texto: { type: 'string' }, fecha: P.fecha('Nueva fecha') }, ['id']), EDITAR,
        async (db, a) => {
            const it = await leerItem(db, a.id, 'avance');
            const cambios = {};
            if (dado(a.texto)) cambios.texto = texto(a.texto, 'texto', MAX.descripcion, { multilinea: true });
            if (dado(a.fecha)) cambios.fecha = fecha(a.fecha);
            if (!Object.keys(cambios).length) falla('No indicaste ningún cambio.');
            const doc = await db.actualizar('proyecto_items', it.id, cambios);
            return { mensaje: 'Avance actualizado.', datos: { avance: { id: doc.id, proyectoId: doc.proyectoId, texto: doc.texto, fecha: doc.fecha ?? null } } };
        }),
    herramienta('borrar_avance_proyecto', 'Borrar avance de proyecto', 'Borra un avance de un proyecto.',
        obj({ id: P.id('del avance') }, ['id']), BORRAR,
        async (db, a) => {
            const it = await leerItem(db, a.id, 'avance');
            await db.borrar('proyecto_items', it.id);
            return { mensaje: 'Avance borrado.', datos: { borrado: { id: it.id, texto: it.texto ?? '' } } };
        }),
    herramienta('crear_meta_proyecto', 'Crear meta de proyecto', 'Crea una meta (hito) en un proyecto activo, con fecha límite opcional.',
        obj({ proyecto: { type: 'string', description: 'Id o nombre exacto del proyecto.' }, titulo: { type: 'string' }, fecha_limite: P.fecha('Fecha límite') }, ['proyecto', 'titulo']), ESCRIBIR,
        async (db, a) => {
            const titulo = texto(a.titulo, 'titulo', MAX.titulo);
            const fl = dado(a.fecha_limite) ? fechaOVacia(a.fecha_limite, 'fecha_limite') : null;
            const p = await proyectoActivo(db, a.proyecto);
            const datos = { proyectoId: p.id, tipo: 'meta', titulo, fechaLimite: fl, completada: false, origen: 'mcp', createdAt: ahoraISO() };
            const nuevo = await db.crear('proyecto_items', datos);
            return { mensaje: `Meta creada en ${p.nombre}: ${titulo}`, datos: { meta: { id: nuevo, proyecto: p.nombre, ...datos } } };
        }),
    herramienta('actualizar_meta_proyecto', 'Actualizar meta de proyecto', 'Cambia el título o la fecha límite ("" la quita) de una meta de proyecto, o la marca completada.',
        obj({ id: P.id('de la meta del proyecto'), titulo: { type: 'string' }, fecha_limite: { type: 'string', description: 'AAAA-MM-DD o "".' }, completada: { type: 'boolean' } }, ['id']), EDITAR,
        async (db, a) => {
            const it = await leerItem(db, a.id, 'meta');
            const cambios = {};
            if (dado(a.titulo)) cambios.titulo = texto(a.titulo, 'titulo', MAX.titulo);
            if (a.fecha_limite !== undefined) cambios.fechaLimite = fechaOVacia(a.fecha_limite, 'fecha_limite');
            if (dado(a.completada)) cambios.completada = booleano(a.completada, 'completada');
            if (!Object.keys(cambios).length) falla('No indicaste ningún cambio.');
            const doc = await db.actualizar('proyecto_items', it.id, cambios);
            return { mensaje: 'Meta del proyecto actualizada.', datos: { meta: { id: doc.id, proyectoId: doc.proyectoId, titulo: doc.titulo, fecha_limite: doc.fechaLimite ?? null, completada: !!doc.completada } } };
        }),
    herramienta('borrar_meta_proyecto', 'Borrar meta de proyecto', 'Borra una meta (hito) de un proyecto.',
        obj({ id: P.id('de la meta del proyecto') }, ['id']), BORRAR,
        async (db, a) => {
            const it = await leerItem(db, a.id, 'meta');
            await db.borrar('proyecto_items', it.id);
            return { mensaje: `Meta del proyecto borrada: ${it.titulo || ''}`, datos: { borrado: { id: it.id, titulo: it.titulo ?? '' } } };
        }),

    // --- Metas ---
    herramienta('crear_meta', 'Crear meta',
        'Crea una meta. Financiera: necesita monto_objetivo (COP) y opcionalmente fecha_objetivo. Personal: sin monto; plazo corto, mediano o largo. Para ahorrar en ella usa aportar_meta.',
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
                datos = { nombre, plazo: fo ? plazoDesdeFecha(fo) : plazoDado || 'mediano', tipo: 'financiera', montoObjetivo: objetivo, ahorroActual: 0, fechaObjetivo: fo, frecuencia: 'mensual', aportes: [], completada: false, checklist: [], metaFinancieraId: null, origen: 'mcp', createdAt: ahoraISO() };
            }
            const nuevo = await db.crear('metas', datos);
            return { mensaje: `Meta creada: ${nombre}`, datos: { meta: { id: nuevo, ...datos } } };
        }),
    herramienta('actualizar_meta', 'Actualizar meta',
        'Cambia nombre, objetivo, fecha objetivo y frecuencia de una meta financiera, la marca completada o no, agrega un paso o marca un paso como hecho (indice desde 0, como lo muestra la herramienta metas). El ahorro se cambia con aportar_meta y quitar_aporte_meta.',
        obj({
            id: P.id('de la meta'),
            nombre: { type: 'string' },
            completada: { type: 'boolean' },
            monto_objetivo: { type: 'number', description: 'Solo financieras, COP.' },
            fecha_objetivo: { type: 'string', description: 'Solo financieras: AAAA-MM-DD, o "" para quitarla.' },
            frecuencia: { type: 'string', enum: ['mensual', 'quincenal'], description: 'Solo financieras.' },
            agregar_paso: { type: 'string', description: 'Texto del paso nuevo (máximo 200 caracteres).' },
            marcar_paso: { type: 'object', properties: { indice: { type: 'integer' }, hecho: { type: 'boolean' } }, required: ['indice', 'hecho'], additionalProperties: false },
        }, ['id']), ESCRIBIR,
        async (db, a) => {
            const m = await leerExistente(db, 'metas', a.id, 'una meta');
            const cambios = {};
            if (dado(a.nombre)) cambios.nombre = texto(a.nombre, 'nombre', MAX.nombre);
            if (dado(a.completada)) cambios.completada = booleano(a.completada, 'completada');
            const plan = ['monto_objetivo', 'fecha_objetivo', 'frecuencia'].filter(k => a[k] !== undefined);
            if (plan.length && m.tipo === 'personal') falla('Las metas personales no llevan objetivo, fecha objetivo ni frecuencia.');
            if (dado(a.monto_objetivo)) cambios.montoObjetivo = monto(a.monto_objetivo, 'monto_objetivo');
            if (a.fecha_objetivo !== undefined) {
                const fo = fechaOVacia(a.fecha_objetivo, 'fecha_objetivo');
                if (fo && fo < hoyKey()) falla('fecha_objetivo no puede estar en el pasado.');
                cambios.fechaObjetivo = fo;
                // Metas.jsx: editarPlanMeta (plazo derivado; ancla createdAt y aportes si faltan).
                if (fo) Object.assign(cambios, { plazo: plazoDesdeFecha(fo), ...(m.createdAt ? {} : { createdAt: ahoraISO() }), ...(m.aportes ? {} : { aportes: [] }) });
            }
            if (dado(a.frecuencia)) cambios.frecuencia = enumerado(a.frecuencia, 'frecuencia', ['mensual', 'quincenal']);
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
            return { mensaje: 'Meta actualizada.', datos: { meta: { id: doc.id, nombre: doc.nombre, tipo: doc.tipo === 'personal' ? 'personal' : 'financiera', completada: !!doc.completada, ...(doc.tipo === 'personal' ? {} : { objetivo: Number(doc.montoObjetivo) || 0, fecha_objetivo: doc.fechaObjetivo ?? null, frecuencia: doc.frecuencia ?? null }), pasos: lista.map((p, i) => ({ indice: i, texto: p.texto, hecho: !!p.completado })) } } };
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
        }, ['id']), EDITAR,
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
        obj({ categoria: { type: 'string' }, limite: { type: 'number', description: 'Tope mensual en COP, mayor que 0.' } }, ['categoria', 'limite']), EDITAR,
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
    herramienta('borrar_tope', 'Borrar tope de gasto', 'Quita el tope de gasto mensual de una categoría (id de topes_de_gasto).',
        obj({ id: P.id('del tope') }, ['id']), BORRAR,
        async (db, a) => {
            const l = await leerExistente(db, 'limites', a.id, 'un tope de gasto');
            await db.borrar('limites', l.id);
            return { mensaje: `Tope de ${l.categoria || ''} quitado.`, datos: { borrado: { id: l.id, categoria: l.categoria ?? null, limite: l.limite ?? null } } };
        }),

    // --- Hábitos (Habitos.jsx) ---
    herramienta('marcar_habito', 'Marcar hábito',
        'Marca (o desmarca) un hábito como hecho en una fecha. Por defecto hoy (hora de Colombia); se admiten fechas del último año.',
        obj({ id: P.id('del hábito'), hecho: { type: 'boolean' }, fecha: P.fecha('Día (por defecto hoy):') }, ['id', 'hecho']), EDITAR,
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
    herramienta('crear_habito', 'Crear hábito', `Crea un hábito para marcar cada día. Colores: ${COLORES_HABITO.join(', ')}.`,
        obj({ nombre: { type: 'string' }, emoji: { type: 'string', description: `Por defecto ${HABIT_EMOJIS[0]}.` }, color: { type: 'string', enum: COLORES_HABITO, description: 'Por defecto indigo.' } }, ['nombre']), ESCRIBIR,
        async (db, a) => {
            const datos = {
                nombre: texto(a.nombre, 'nombre', MAX.nombre), emoji: dado(a.emoji) && a.emoji !== '' ? texto(a.emoji, 'emoji', MAX.emoji) : HABIT_EMOJIS[0],
                color: dado(a.color) ? enumerado(a.color, 'color', COLORES_HABITO) : 'indigo', historial: [], origen: 'mcp', createdAt: ahoraISO(),
            };
            const nuevo = await db.crear('habitos', datos);
            return { mensaje: `Hábito creado: ${datos.nombre}`, datos: { habito: { id: nuevo, ...datos } } };
        }),
    herramienta('actualizar_habito', 'Actualizar hábito', 'Cambia nombre, emoji o color de un hábito (para marcarlo usa marcar_habito).',
        obj({ id: P.id('del hábito'), nombre: { type: 'string' }, emoji: { type: 'string' }, color: { type: 'string', enum: COLORES_HABITO } }, ['id']), EDITAR,
        async (db, a) => {
            const h = await leerExistente(db, 'habitos', a.id, 'un hábito');
            const cambios = {};
            if (dado(a.nombre)) cambios.nombre = texto(a.nombre, 'nombre', MAX.nombre);
            if (dado(a.emoji)) cambios.emoji = texto(a.emoji, 'emoji', MAX.emoji);
            if (dado(a.color)) cambios.color = enumerado(a.color, 'color', COLORES_HABITO);
            if (!Object.keys(cambios).length) falla('No indicaste ningún cambio.');
            const doc = await db.actualizar('habitos', h.id, cambios);
            return { mensaje: 'Hábito actualizado.', datos: { habito: { id: doc.id, nombre: doc.nombre, emoji: doc.emoji ?? null, color: doc.color ?? null } } };
        }),
    herramienta('borrar_habito', 'Borrar hábito', 'Borra un hábito y su historial. Como en la app, los recordatorios ligados a él se conservan.',
        obj({ id: P.id('del hábito') }, ['id']), BORRAR,
        async (db, a) => {
            const h = await leerExistente(db, 'habitos', a.id, 'un hábito');
            await db.borrar('habitos', h.id);
            return { mensaje: `Hábito borrado: ${h.nombre || ''}`, datos: { borrado: { id: h.id, nombre: h.nombre ?? null } } };
        }),

    // --- Rutina semanal (Rutina.jsx) ---
    herramienta('crear_bloque_rutina', 'Crear bloque de rutina',
        `Agrega una actividad a la rutina semanal: un bloque por cada día indicado (todos o ninguno). Colores: ${COLORES_RUTINA.join(', ')}.`,
        obj({
            titulo: { type: 'string' }, dias: { type: 'array', items: { type: 'string', enum: DIAS }, description: 'Días en que se repite (al menos uno).' },
            desde: { type: 'string', description: 'HH:MM.' }, hasta: { type: 'string', description: 'HH:MM, después de desde.' },
            emoji: { type: 'string', description: 'Por defecto 📌.' }, color: { type: 'string', enum: COLORES_RUTINA, description: 'Por defecto azul.' }, notas: { type: 'string' },
        }, ['titulo', 'dias', 'desde', 'hasta']), ESCRIBIR,
        async (db, a) => {
            const titulo = texto(a.titulo, 'titulo', MAX.titulo);
            const lista = dias(a.dias);
            if (!lista.length) falla('Indica al menos un día.');
            const horaInicio = hora(a.desde, 'desde');
            const horaFin = hora(a.hasta, 'hasta');
            if (minutos(horaFin) <= minutos(horaInicio)) falla('La hora de fin debe ser mayor que la de inicio.');
            const base = {
                titulo, emoji: dado(a.emoji) && a.emoji !== '' ? texto(a.emoji, 'emoji', MAX.emoji) : '📌', color: dado(a.color) ? enumerado(a.color, 'color', COLORES_RUTINA) : 'azul',
                horaInicio, horaFin, notas: dado(a.notas) ? textoOVacio(a.notas, 'notas', MAX.notas, { multilinea: true }) : '',
            };
            const ahora = ahoraISO();
            const docs = lista.map(dia => ({ id: idAutomatico(), datos: { ...base, dia, origen: 'mcp', createdAt: ahora } }));
            await db.commit(docs.map(d => ({ tipo: 'crear', coleccion: 'rutina', id: d.id, datos: d.datos })));
            return { mensaje: `Rutina: ${titulo} de ${horaInicio} a ${horaFin} los ${lista.map(d => DIAS[d]).join(', ')}.`, datos: { bloques: docs.map(d => ({ id: d.id, ...d.datos, dia: DIAS[d.datos.dia] })) } };
        }),
    herramienta('actualizar_bloque_rutina', 'Actualizar bloque de rutina', 'Cambia un bloque de la rutina: actividad, día, horas, emoji, color o notas.',
        obj({
            id: P.id('del bloque'), titulo: { type: 'string' }, dia: { type: 'string', enum: DIAS },
            desde: { type: 'string' }, hasta: { type: 'string' }, emoji: { type: 'string' }, color: { type: 'string', enum: COLORES_RUTINA }, notas: { type: 'string' },
        }, ['id']), EDITAR,
        async (db, a) => {
            const b = await leerExistente(db, 'rutina', a.id, 'un bloque de rutina');
            const cambios = {};
            if (dado(a.titulo)) cambios.titulo = texto(a.titulo, 'titulo', MAX.titulo);
            if (dado(a.dia)) cambios.dia = diaSemana(a.dia);
            if (dado(a.desde)) cambios.horaInicio = hora(a.desde, 'desde');
            if (dado(a.hasta)) cambios.horaFin = hora(a.hasta, 'hasta');
            if ((cambios.horaInicio || cambios.horaFin) && minutos(cambios.horaFin || b.horaFin) <= minutos(cambios.horaInicio || b.horaInicio)) falla('La hora de fin debe ser mayor que la de inicio.');
            if (dado(a.emoji)) cambios.emoji = texto(a.emoji, 'emoji', MAX.emoji);
            if (dado(a.color)) cambios.color = enumerado(a.color, 'color', COLORES_RUTINA);
            if (a.notas !== undefined) cambios.notas = textoOVacio(a.notas, 'notas', MAX.notas, { multilinea: true });
            if (!Object.keys(cambios).length) falla('No indicaste ningún cambio.');
            const doc = await db.actualizar('rutina', b.id, cambios);
            return { mensaje: 'Bloque de rutina actualizado.', datos: { bloque: { id: doc.id, titulo: doc.titulo, dia: DIAS[doc.dia] ?? null, desde: doc.horaInicio, hasta: doc.horaFin } } };
        }),
    herramienta('borrar_bloque_rutina', 'Borrar bloque de rutina', 'Borra un bloque de la rutina semanal (solo ese día).',
        obj({ id: P.id('del bloque') }, ['id']), BORRAR,
        async (db, a) => {
            const b = await leerExistente(db, 'rutina', a.id, 'un bloque de rutina');
            await db.borrar('rutina', b.id);
            return { mensaje: `Bloque borrado: ${b.titulo || ''} (${DIAS[b.dia] || ''}).`, datos: { borrado: { id: b.id, titulo: b.titulo ?? null, dia: DIAS[b.dia] ?? null } } };
        }),

    // --- Diario (Inicio.jsx: una entrada por día) ---
    herramienta('diario', 'Leer diario',
        'Entradas del diario del usuario (ánimo de 1 a 5 y texto) entre dos fechas; por defecto los últimos 30 días. Solo lectura.',
        obj({ desde: P.fecha('Desde'), hasta: P.fecha('Hasta (por defecto hoy):') }), LEER,
        async (db, a) => {
            const hasta = dado(a.hasta) ? fecha(a.hasta, 'hasta') : hoyKey();
            const desde = dado(a.desde) ? fecha(a.desde, 'desde') : sumarDias(hasta, -30);
            if (desde > hasta) falla('desde no puede ser posterior a hasta.');
            const filas = await db.rango('diario', 'fecha', desde, hasta, 100);
            return { mensaje: `${filas.length} entradas del diario entre ${desde} y ${hasta}.`, datos: { desde, hasta, entradas: filas.map(e => ({ id: e.id, fecha: e.fecha ?? null, animo: e.animo ?? null, texto: e.texto ?? '' })) } };
        }),
    herramienta('escribir_diario', 'Escribir en el diario',
        'Escribe la entrada del diario de un día (por defecto hoy): si ya existe, reemplaza su texto (y el ánimo si lo das); si no, la crea con ánimo 3 por defecto.',
        obj({ texto: { type: 'string', description: 'Máximo 5000 caracteres.' }, animo: { type: 'integer', description: '1 (muy mal) a 5 (muy bien).' }, fecha: P.fecha('Día (por defecto hoy):') }, ['texto']), EDITAR,
        async (db, a) => {
            const t = texto(a.texto, 'texto', MAX.diario, { multilinea: true });
            const animo = dado(a.animo) ? entero(a.animo, 'animo', 1, 5) : undefined;
            const f = dado(a.fecha) ? fecha(a.fecha) : hoyKey();
            if (f > hoyKey()) falla('No se puede escribir el diario de un día futuro.');
            const existentes = await db.consultar('diario', 'fecha', f, 2);
            if (existentes.length > 1) falla(`Hay más de una entrada del diario el ${f}; edítala desde la app.`);
            if (existentes.length) {
                const doc = await db.actualizar('diario', existentes[0].id, { texto: t, ...(animo !== undefined ? { animo } : {}) });
                return { mensaje: `Diario del ${f} actualizado.`, datos: { entrada: { id: doc.id, fecha: f, animo: doc.animo ?? null, texto: doc.texto, creada: false } } };
            }
            const datos = { fecha: f, animo: animo ?? 3, texto: t, origen: 'mcp', createdAt: ahoraISO() };
            const nuevo = await db.crear('diario', datos);
            return { mensaje: `Diario del ${f} escrito.`, datos: { entrada: { id: nuevo, ...datos, creada: true } } };
        }),

    // --- Reglas de ahorro (src/lib/reglas.js, Metas.jsx: ReglasAhorro) ---
    herramienta('crear_regla_ahorro', 'Crear regla de ahorro',
        'Crea una regla que aparta ahorro para una meta financiera de cada ingreso nuevo (desde hoy): un porcentaje o un monto fijo (solo si el ingreso es mayor), de cualquier ingreso o de una categoría. auto true aparta sin preguntar; false la app pide confirmación. La aplica la app.',
        obj({
            meta: P.id('de la meta financiera'), tipo: { type: 'string', enum: ['porcentaje', 'fijo'] },
            valor: { type: 'number', description: 'Porcentaje (0 a 100) o monto fijo en COP.' },
            categoria: { type: 'string', description: 'Categoría de ingreso; vacío = cualquier ingreso.' }, auto: { type: 'boolean', description: 'Por defecto false.' },
        }, ['meta', 'tipo', 'valor']), ESCRIBIR,
        async (db, a) => {
            const tipo = enumerado(a.tipo, 'tipo', ['porcentaje', 'fijo']);
            const valor = tipo === 'porcentaje' ? decimal(a.valor, 'valor', 0.01, 100) : monto(a.valor, 'valor');
            const categoria = dado(a.categoria) ? textoOVacio(a.categoria, 'categoria', MAX.categoria) : '';
            const auto = dado(a.auto) ? booleano(a.auto, 'auto') : false;
            const meta = await leerExistente(db, 'metas', a.meta, 'una meta');
            if (meta.tipo === 'personal') falla('Las reglas de ahorro son para metas financieras.');
            if (meta.completada) falla('Esa meta ya está completada.');
            const datos = { metaId: meta.id, tipo, valor, categoria, auto, activa: true, origen: 'mcp', createdAt: ahoraISO() };
            const nuevo = await db.crear('reglas_ahorro', datos);
            return { mensaje: `Regla creada: ${describirRegla(datos, meta)}.`, datos: { regla: { id: nuevo, ...datos } } };
        }),
    herramienta('actualizar_regla_ahorro', 'Actualizar regla de ahorro', 'Pausa o activa una regla de ahorro, o cambia su meta, tipo, valor, categoría o si es automática. Aplica a los ingresos que lleguen después.',
        obj({
            id: P.id('de la regla'), activa: { type: 'boolean' }, meta: P.id('de la meta financiera'), tipo: { type: 'string', enum: ['porcentaje', 'fijo'] },
            valor: { type: 'number' }, categoria: { type: 'string', description: '"" = cualquier ingreso.' }, auto: { type: 'boolean' },
        }, ['id']), EDITAR,
        async (db, a) => {
            const r = await leerExistente(db, 'reglas_ahorro', a.id, 'una regla de ahorro');
            const cambios = {};
            if (dado(a.activa)) cambios.activa = booleano(a.activa, 'activa');
            if (dado(a.auto)) cambios.auto = booleano(a.auto, 'auto');
            if (a.categoria !== undefined) cambios.categoria = textoOVacio(a.categoria, 'categoria', MAX.categoria);
            const tipo = dado(a.tipo) ? enumerado(a.tipo, 'tipo', ['porcentaje', 'fijo']) : r.tipo;
            if (dado(a.tipo)) cambios.tipo = tipo;
            if (dado(a.valor)) cambios.valor = tipo === 'porcentaje' ? decimal(a.valor, 'valor', 0.01, 100) : monto(a.valor, 'valor');
            else if (dado(a.tipo) && a.tipo !== r.tipo) falla('Si cambias el tipo, indica también el valor.');
            let meta = null;
            if (dado(a.meta)) {
                meta = await leerExistente(db, 'metas', a.meta, 'una meta');
                if (meta.tipo === 'personal') falla('Las reglas de ahorro son para metas financieras.');
                cambios.metaId = meta.id;
            }
            if (!Object.keys(cambios).length) falla('No indicaste ningún cambio.');
            const doc = await db.actualizar('reglas_ahorro', r.id, cambios);
            return { mensaje: 'Regla de ahorro actualizada.', datos: { regla: { id: doc.id, meta_id: doc.metaId ?? null, tipo: doc.tipo, valor: doc.valor, categoria: doc.categoria || '', auto: !!doc.auto, activa: doc.activa !== false } } };
        }),
    herramienta('borrar_regla_ahorro', 'Borrar regla de ahorro', 'Borra una regla de ahorro. Lo que ya apartó se conserva.',
        obj({ id: P.id('de la regla') }, ['id']), BORRAR,
        async (db, a) => {
            const r = await leerExistente(db, 'reglas_ahorro', a.id, 'una regla de ahorro');
            await db.borrar('reglas_ahorro', r.id);
            return { mensaje: 'Regla de ahorro borrada.', datos: { borrado: { id: r.id, meta_id: r.metaId ?? null } } };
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
        }, ['id']), EDITAR,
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

// Una herramienta por operación: las de finanzas (con cascadas) primero.
export const HERRAMIENTAS_ESCRITURA = [...HERRAMIENTAS_FINANZAS, ...HERRAMIENTAS_GENERALES];
{
    const nombres = HERRAMIENTAS_ESCRITURA.map(h => h.name);
    if (new Set(nombres).size !== nombres.length) throw new Error('Herramienta de escritura duplicada');
}

// Ejecuta una herramienta de escritura con los argumentos del asistente.
export async function ejecutarEscritura(env, uid, h, args) {
    const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    const permitidos = Object.keys(h.inputSchema.properties);
    const extra = Object.keys(a).find(k => !permitidos.includes(k));
    if (extra) falla(`Parámetro desconocido: ${extra.slice(0, 40)}.`);
    return h.run(accesoDe(env, uid), a);
}


