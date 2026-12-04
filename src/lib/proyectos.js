// Lógica de las tareas de proyectos (sin React, para poder probarla):
// fechas (vence / la hago el), tareas que se repiten y la vista "Esta semana".
//
// Campos de una tarea (colección proyecto_items, tipo 'tarea'):
//   titulo, estado ('pendiente' | 'en_curso' | 'hecha'), prioridad ('alta' | 'media' | 'baja'),
//   descripcion, pasos [{ texto, hecho }], vence 'AAAA-MM-DD', planeada 'AAAA-MM-DD' (la hago el),
//   recordatorio 'AAAA-MM-DDTHH:MM', repetir ('diaria' | 'semanal' | 'quincenal' | 'mensual' | 'anual'),
//   siguienteId (copia ya creada al terminarla), serieDe (id de la primera tarea de la serie).

export const REPETIR = {
    diaria: 'Cada día',
    semanal: 'Cada semana',
    quincenal: 'Cada 2 semanas',
    mensual: 'Cada mes',
    anual: 'Cada año',
};

// --- Estado del proyecto (campo `estado` de la colección proyectos) ---
// 'activo' se muestra como "En curso" (el valor guardado no se renombra). 'archivado' queda aparte:
// no es un estado de trabajo, es guardar el proyecto fuera de la vista.
export const ESTADOS_PROYECTO = [
    { id: 'activo', etiqueta: 'En curso', plural: 'En curso', color: 'var(--primary)', fondo: 'var(--primary-soft)' },
    { id: 'pausado', etiqueta: 'Pausado', plural: 'Pausados', color: 'var(--warn)', fondo: 'var(--warn-soft)' },
    { id: 'aplazado', etiqueta: 'Aplazado', plural: 'Aplazados', color: 'var(--violet)', fondo: 'var(--violet-soft)' },
    { id: 'terminado', etiqueta: 'Terminado', plural: 'Terminados', color: 'var(--income)', fondo: 'var(--income-soft)' },
];
// Todos los valores que acepta el campo (hoja de Gemini y conector MCP).
export const ESTADOS_PROYECTO_VALORES = [...ESTADOS_PROYECTO.map(e => e.id), 'archivado'];

// Sin estado o con un valor desconocido cuenta como 'activo' (proyectos viejos).
export const estadoProyecto = (p) => {
    const e = p && p.estado;
    return e === 'archivado' || ESTADOS_PROYECTO.some(x => x.id === e) ? e : 'activo';
};
// Solo En curso: agenda, recordatorios y el contador de proyectos activos.
export const proyectoEnCurso = (p) => estadoProyecto(p) === 'activo';
// Todo menos archivados.
export const proyectoVisible = (p) => estadoProyecto(p) !== 'archivado';
// A cuáles se puede mandar una tarea rápida: En curso, Pausados y Aplazados.
export const proyectoRecibeTareaRapida = (p) => ['activo', 'pausado', 'aplazado'].includes(estadoProyecto(p));
// Datos de un estado (etiqueta y colores), o null si es archivado.
export const infoEstadoProyecto = (p) => ESTADOS_PROYECTO.find(e => e.id === estadoProyecto(p)) || null;
// Lista ordenada por estado (En curso, Pausados, Aplazados, Terminados); dentro de cada uno conserva el orden original.
export const ordenarProyectos = (lista = []) => {
    const rango = (p) => Math.max(0, ESTADOS_PROYECTO.findIndex(e => e.id === estadoProyecto(p)));
    return lista.map((p, i) => [p, i]).sort((a, b) => rango(a[0]) - rango(b[0]) || a[1] - b[1]).map(x => x[0]);
};
// Cuántos proyectos hay por estado de trabajo (sin contar archivados).
export const contarPorEstado = (proyectos = []) => Object.fromEntries(ESTADOS_PROYECTO.map(e => [e.id, proyectos.filter(p => estadoProyecto(p) === e.id).length]));

const pad = (n) => String(n).padStart(2, '0');
export const ymdLocal = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const deYmd = (s) => {
    const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
};

// Suma un periodo a una fecha 'AAAA-MM-DD'. Los meses se ajustan al último día
// (31 de enero + 1 mes = 28/29 de febrero).
export function sumarPeriodo(ymd, repetir, veces = 1) {
    const d = deYmd(ymd);
    if (!d || !REPETIR[repetir]) return ymd;
    if (repetir === 'diaria') d.setDate(d.getDate() + veces);
    else if (repetir === 'semanal') d.setDate(d.getDate() + 7 * veces);
    else if (repetir === 'quincenal') d.setDate(d.getDate() + 14 * veces);
    else {
        const meses = repetir === 'anual' ? 12 * veces : veces;
        const dia = d.getDate();
        d.setDate(1);
        d.setMonth(d.getMonth() + meses);
        const ultimo = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
        d.setDate(Math.min(dia, ultimo));
    }
    return ymdLocal(d);
}

const sumarARecordatorio = (rec, repetir, veces) => {
    const m = String(rec || '').match(/^(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2})$/);
    return m ? sumarPeriodo(m[1], repetir, veces) + m[2] : null;
};

// Datos de la siguiente tarea de una serie que se repite, o null si no aplica.
// Todas las fechas avanzan el mismo número de periodos: los necesarios para que la
// fecha de referencia (vence, o la hago el) quede de hoy en adelante.
export function siguienteRepeticion(t, hoy = new Date()) {
    if (!t || t.tipo !== 'tarea' || !REPETIR[t.repetir]) return null;
    const hoyYmd = ymdLocal(hoy);
    const ref = t.vence || t.planeada || (t.recordatorio ? String(t.recordatorio).slice(0, 10) : null);
    let veces = 1;
    if (ref) { while (sumarPeriodo(ref, t.repetir, veces) < hoyYmd && veces < 1000) veces++; }
    const ahora = hoy.toISOString();
    return {
        proyectoId: t.proyectoId,
        tipo: 'tarea',
        titulo: t.titulo || 'Tarea',
        estado: 'pendiente',
        prioridad: t.prioridad || 'media',
        descripcion: t.descripcion || '',
        pasos: (t.pasos || []).map(p => ({ texto: p.texto, hecho: false })),
        repetir: t.repetir,
        serieDe: t.serieDe || t.id,
        // Sin ninguna fecha, la copia vence un periodo después de hoy.
        vence: t.vence ? sumarPeriodo(t.vence, t.repetir, veces) : (ref ? null : sumarPeriodo(hoyYmd, t.repetir, 1)),
        planeada: t.planeada ? sumarPeriodo(t.planeada, t.repetir, veces) : null,
        recordatorio: t.recordatorio ? sumarARecordatorio(t.recordatorio, t.repetir, veces) : null,
        createdAt: ahora,
        movedAt: ahora,
    };
}

// Id fijo de la copia: si dos dispositivos la crean a la vez, es el mismo documento.
export const idSiguiente = (t) => `${t.id}-sig`;

// Tareas terminadas que se repiten y aún no tienen su siguiente copia.
export const repeticionesPendientes = (items = []) =>
    items.filter(t => t.tipo === 'tarea' && t.estado === 'hecha' && REPETIR[t.repetir] && !t.siguienteId);

// Estado de una fecha 'AAAA-MM-DD' respecto a hoy.
export function estadoFecha(ymd, hoy = new Date()) {
    if (!ymd) return null;
    const h = ymdLocal(hoy);
    if (ymd < h) return 'vencida';
    if (ymd === h) return 'hoy';
    const manana = new Date(hoy); manana.setDate(manana.getDate() + 1);
    if (ymd === ymdLocal(manana)) return 'manana';
    return 'futura';
}

export function textoFecha(ymd, hoy = new Date()) {
    const d = deYmd(ymd);
    if (!d) return '';
    const e = estadoFecha(ymd, hoy);
    if (e === 'hoy') return 'Hoy';
    if (e === 'manana') return 'Mañana';
    const ayer = new Date(hoy); ayer.setDate(ayer.getDate() - 1);
    if (ymd === ymdLocal(ayer)) return 'Ayer';
    const mismoAno = d.getFullYear() === hoy.getFullYear();
    return d.toLocaleDateString('es-CO', { weekday: 'short', day: 'numeric', month: 'short', ...(mismoAno ? {} : { year: 'numeric' }) }).replace(/\.|,/g, '');
}

// Fecha con la que una tarea entra a la agenda: el día que la vas a hacer, o si no, cuando vence.
export const fechaAgenda = (t) => t.planeada || t.vence || null;

// "Esta semana": tareas sin terminar de proyectos En curso, de hoy a 6 días adelante.
// Lo atrasado (día planeado o vencimiento ya pasados) va aparte, arriba.
export function agendaSemana(items = [], proyectos = [], hoy = new Date(), dias = 7) {
    const activos = new Map(proyectos.filter(proyectoEnCurso).map(p => [p.id, p]));
    const h = ymdLocal(hoy);
    const fin = new Date(hoy); fin.setDate(fin.getDate() + dias - 1);
    const finYmd = ymdLocal(fin);
    const atrasadas = [];
    const porDia = new Map();
    for (let i = 0; i < dias; i++) { const d = new Date(hoy); d.setDate(d.getDate() + i); porDia.set(ymdLocal(d), []); }
    const orden = { alta: 0, media: 1, baja: 2 };
    items.forEach(t => {
        if (t.tipo !== 'tarea' || t.estado === 'hecha' || !activos.has(t.proyectoId)) return;
        const f = fechaAgenda(t);
        if (!f) return;
        const fila = { tarea: t, proyecto: activos.get(t.proyectoId) };
        if (f < h || (t.vence && t.vence < h)) atrasadas.push(fila);
        else if (f <= finYmd) porDia.get(f)?.push(fila);
    });
    const ordenar = (a, b) => (fechaAgenda(a.tarea) || '').localeCompare(fechaAgenda(b.tarea) || '') || (orden[a.tarea.prioridad] ?? 1) - (orden[b.tarea.prioridad] ?? 1);
    atrasadas.sort(ordenar);
    return { atrasadas, dias: [...porDia.entries()].map(([fecha, filas]) => ({ fecha, filas: filas.sort(ordenar) })) };
}

// Calendario de un mes: semanas (lunes a domingo) con las tareas de cada día.
export function calendarioMes(anio, mes, tareas = []) {
    const primero = new Date(anio, mes, 1);
    const inicio = new Date(primero); inicio.setDate(1 - ((primero.getDay() + 6) % 7));
    const porFecha = new Map();
    tareas.forEach(t => {
        const fechas = new Set([t.planeada, t.vence].filter(Boolean));
        fechas.forEach(f => { if (!porFecha.has(f)) porFecha.set(f, []); porFecha.get(f).push({ tarea: t, tipo: f === t.vence ? 'vence' : 'planeada' }); });
    });
    const semanas = [];
    const d = new Date(inicio);
    do {
        const semana = [];
        for (let i = 0; i < 7; i++) {
            const f = ymdLocal(d);
            semana.push({ fecha: f, dia: d.getDate(), delMes: d.getMonth() === mes, tareas: porFecha.get(f) || [] });
            d.setDate(d.getDate() + 1);
        }
        semanas.push(semana);
    } while (d.getMonth() === mes);
    return semanas;
}
