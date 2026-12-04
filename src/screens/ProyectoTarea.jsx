// Fase 1 de Proyectos: detalle de una tarea (descripción, pasos, fechas, repetición),
// la vista "Esta semana" de todos los proyectos, el calendario de un proyecto y la
// hoja para mandar una tarea rápida a un proyecto.
import { useState, useEffect, useRef } from 'react';
import { X, Check, Plus, Trash2, Repeat, CalendarDays, Flag, ChevronLeft, ChevronRight, AlertTriangle, FolderInput } from 'lucide-react';
import { BottomSheet } from '../ui/f360.jsx';
import { REPETIR, estadoFecha, textoFecha, agendaSemana, calendarioMes, ymdLocal, proyectoRecibeTareaRapida } from '../lib/proyectos';

const ESTADOS = [
    { id: 'pendiente', label: 'Pendiente' },
    { id: 'en_curso', label: 'En curso' },
    { id: 'hecha', label: 'Hecho' },
];
const PRIORIDADES = [
    { id: 'alta', label: 'Alta', color: 'var(--expense)' },
    { id: 'media', label: 'Media', color: 'var(--warn)' },
    { id: 'baja', label: 'Baja', color: 'var(--text-3)' },
];
export const COLOR_PRIORIDAD = { alta: 'var(--expense)', media: 'var(--warn)', baja: 'var(--text-3)' };

const mayuscula = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const etiqueta = { fontSize: 12, fontWeight: 800, color: 'var(--text-3)', textTransform: 'uppercase', letterSpacing: '.04em' };

// Chip de fecha para tarjetas y listas. tipo: 'vence' | 'planeada'.
export const ChipFecha = ({ fecha, tipo, hecha = false }) => {
    if (!fecha) return null;
    const e = estadoFecha(fecha);
    const tarde = !hecha && e === 'vencida';
    const urgente = !hecha && tipo === 'vence' && (e === 'hoy' || e === 'manana');
    const estilo = tarde ? { background: 'var(--expense-soft, rgba(244,63,94,.12))', color: 'var(--expense)' }
        : urgente ? { background: 'var(--warn-soft)', color: 'var(--warn)' }
        : { background: 'var(--surface-2)', color: 'var(--text-2)' };
    return (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '3px 8px', borderRadius: 8, fontSize: 11.5, fontWeight: 700, whiteSpace: 'nowrap', ...estilo }}>
            {tipo === 'vence' ? <Flag size={11} aria-hidden="true" /> : <CalendarDays size={11} aria-hidden="true" />}
            {tipo === 'vence' ? `${tarde ? 'Venció' : 'Vence'} ${textoFecha(fecha).replace(/^(Hoy|Mañana|Ayer)$/, (m) => m.toLowerCase())}` : mayuscula(textoFecha(fecha))}
        </span>
    );
};

// --- Detalle de una tarea ---
export const TareaDetalleSheet = ({ tarea, proyecto, onActualizar, onCambiarEstado, onBorrar, onClose }) => {
    const [titulo, setTitulo] = useState(tarea.titulo || '');
    const [descripcion, setDescripcion] = useState(tarea.descripcion || '');
    const [nuevoPaso, setNuevoPaso] = useState('');
    const [guardado, setGuardado] = useState('guardado');
    const pendiente = useRef(null);
    const ultimo = useRef({ titulo: tarea.titulo || '', descripcion: tarea.descripcion || '' });
    const pasos = tarea.pasos || [];
    const hechos = pasos.filter(p => p.hecho).length;

    const guardarTextos = async (t = titulo, d = descripcion) => {
        clearTimeout(pendiente.current);
        const limpio = t.trim() || ultimo.current.titulo;
        if (limpio === ultimo.current.titulo && d === ultimo.current.descripcion) { setGuardado('guardado'); return; }
        setGuardado('guardando');
        await onActualizar({ titulo: limpio, descripcion: d });
        ultimo.current = { titulo: limpio, descripcion: d };
        setGuardado('guardado');
    };
    const programar = (t, d) => { setGuardado('pendiente'); clearTimeout(pendiente.current); pendiente.current = setTimeout(() => guardarTextos(t, d), 800); };
    const cerrar = async () => { await guardarTextos(); onClose(); };
    useEffect(() => () => clearTimeout(pendiente.current), []);

    const cambiarPasos = (lista) => onActualizar({ pasos: lista });
    const agregarPaso = (e) => {
        e?.preventDefault();
        if (!nuevoPaso.trim()) return;
        cambiarPasos([...pasos, { texto: nuevoPaso.trim(), hecho: false }]);
        setNuevoPaso('');
    };

    const campoFecha = (clave, label, ayuda) => (
        <label className="field" style={{ flex: '1 1 220px', minWidth: 0 }}>
            <span className="field-label">{label}</span>
            <div style={{ display: 'flex', gap: 6 }}>
                <input type="date" className="input" value={tarea[clave] || ''} onChange={e => onActualizar({ [clave]: e.target.value || null })} aria-label={label} style={{ flex: 1, minWidth: 0 }} />
                {tarea[clave] && <button type="button" className="icon-btn" onClick={() => onActualizar({ [clave]: null })} aria-label={`Quitar ${label.toLowerCase()}`}><X size={16} aria-hidden="true" /></button>}
            </div>
            <span style={{ fontSize: 11.5, color: 'var(--text-3)' }}>{ayuda}</span>
        </label>
    );

    return (
        <BottomSheet open onClose={cerrar} label={`Tarea: ${tarea.titulo}`} style={{ maxWidth: 760 }}>
            <div style={{ padding: '14px 20px 8px', display: 'flex', flexDirection: 'column', gap: 16 }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
                    <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <span className="eyebrow">{proyecto?.emoji} {proyecto?.nombre}</span>
                        <textarea className="input display" rows={1} value={titulo} onChange={e => { setTitulo(e.target.value); programar(e.target.value, descripcion); }} onBlur={() => guardarTextos()}
                            aria-label="Nombre de la tarea" style={{ fontSize: 19, fontWeight: 700, minHeight: 52, height: 'auto', padding: '12px 14px', lineHeight: 1.3, resize: 'none', fieldSizing: 'content' }} />
                    </div>
                    <button type="button" className="icon-btn" onClick={cerrar} aria-label="Cerrar"><X size={18} aria-hidden="true" /></button>
                </div>

                <div className="seg" role="radiogroup" aria-label="Estado" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
                    <span className="thumb" style={{ width: 'calc((100% - 8px) / 3)', transform: `translateX(${Math.max(0, ESTADOS.findIndex(s => s.id === (tarea.estado || 'pendiente'))) * 100}%)` }} />
                    {ESTADOS.map(s => (
                        <button key={s.id} type="button" role="radio" aria-checked={(tarea.estado || 'pendiente') === s.id} className={(tarea.estado || 'pendiente') === s.id ? 'on' : ''} onClick={() => onCambiarEstado(s.id)}>{s.label}</button>
                    ))}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span style={etiqueta}>Prioridad</span>
                    {PRIORIDADES.map(p => (
                        <button key={p.id} type="button" className={`chip ${(tarea.prioridad || 'media') === p.id ? 'on' : ''}`} aria-pressed={(tarea.prioridad || 'media') === p.id} onClick={() => onActualizar({ prioridad: p.id })}
                            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                            <span style={{ width: 8, height: 8, borderRadius: '50%', background: p.color }} />{p.label}
                        </button>
                    ))}
                </div>

                <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                    {campoFecha('planeada', 'La hago el', 'El día que piensas trabajarla')}
                    {campoFecha('vence', 'Vence el', 'La fecha límite real')}
                </div>

                <label className="field">
                    <span className="field-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Repeat size={14} aria-hidden="true" /> Repetir</span>
                    <select className="input" value={tarea.repetir || ''} onChange={e => onActualizar({ repetir: e.target.value || null })}>
                        <option value="">No se repite</option>
                        {Object.entries(REPETIR).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                    </select>
                    {tarea.repetir && <span style={{ fontSize: 11.5, color: 'var(--text-3)' }}>Al marcarla como hecha se crea la siguiente en Pendiente, con las fechas corridas.</span>}
                </label>

                <label className="field">
                    <span className="field-label">Descripción</span>
                    <textarea className="input" value={descripcion} onChange={e => { setDescripcion(e.target.value); programar(titulo, e.target.value); }} onBlur={() => guardarTextos()}
                        placeholder={'Detalles, enlaces, lo que necesites recordar…'}
                        style={{ height: 'auto', minHeight: 120, padding: 14, lineHeight: 1.55, fontSize: 16, resize: 'vertical' }} />
                </label>

                <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                        <span style={etiqueta}>Pasos</span>
                        {pasos.length > 0 && <span className="num" style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-3)', letterSpacing: 0 }}>{hechos}/{pasos.length}</span>}
                    </div>
                    {pasos.length > 0 && <div className="bar"><i style={{ width: `${(hechos / pasos.length) * 100}%`, background: 'var(--income)' }} /></div>}
                    {pasos.map((p, i) => (
                        <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                            <button type="button" onClick={() => cambiarPasos(pasos.map((x, j) => (j === i ? { ...x, hecho: !x.hecho } : x)))} aria-pressed={!!p.hecho} aria-label={p.hecho ? `Desmarcar ${p.texto}` : `Marcar ${p.texto}`}
                                style={{ width: 26, height: 26, borderRadius: 8, flexShrink: 0, display: 'grid', placeItems: 'center', cursor: 'pointer', border: p.hecho ? 0 : '1.5px solid var(--line)', background: p.hecho ? 'var(--income)' : 'var(--surface-2)', color: 'var(--on-accent)' }}>
                                {p.hecho && <Check size={15} strokeWidth={2.6} aria-hidden="true" />}
                            </button>
                            <input className="input" defaultValue={p.texto} aria-label={`Paso ${i + 1}`} onBlur={e => { const v = e.target.value.trim(); if (v && v !== p.texto) cambiarPasos(pasos.map((x, j) => (j === i ? { ...x, texto: v } : x))); }}
                                style={{ flex: 1, minWidth: 0, height: 40, fontSize: 15, textDecoration: p.hecho ? 'line-through' : 'none', color: p.hecho ? 'var(--text-3)' : 'var(--text)' }} />
                            <button type="button" className="icon-btn" onClick={() => cambiarPasos(pasos.filter((_, j) => j !== i))} aria-label={`Borrar paso ${p.texto}`}><Trash2 size={15} aria-hidden="true" /></button>
                        </div>
                    ))}
                    <form onSubmit={agregarPaso} style={{ display: 'flex', gap: 8 }}>
                        <input className="input" value={nuevoPaso} onChange={e => setNuevoPaso(e.target.value)} placeholder="Agregar un paso…" aria-label="Nuevo paso" style={{ flex: 1, minWidth: 0, height: 42 }} />
                        <button type="submit" className="btn btn-primary btn-sm" disabled={!nuevoPaso.trim()} aria-label="Agregar paso" style={{ height: 42 }}><Plus size={18} aria-hidden="true" /></button>
                    </form>
                </section>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, paddingTop: 4 }}>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => { if (window.confirm('¿Eliminar tarea?')) { onBorrar(); onClose(); } }} style={{ color: 'var(--expense)' }}>
                        <Trash2 size={15} aria-hidden="true" /> Eliminar
                    </button>
                    <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-3)' }} aria-live="polite">
                        {guardado === 'guardado' ? '✓ Guardado' : guardado === 'guardando' ? 'Guardando…' : 'Cambios sin guardar'}
                    </span>
                    <button type="button" className="btn btn-primary btn-sm" onClick={cerrar} style={{ minWidth: 110 }}>Listo</button>
                </div>
            </div>
        </BottomSheet>
    );
};

// --- Fila de tarea en listas (semana y calendario) ---
const FilaAgenda = ({ fila, onAbrir, mostrarProyecto = true }) => {
    const { tarea: t, proyecto: p } = fila;
    return (
        <button type="button" onClick={() => onAbrir(t)} style={{ width: '100%', display: 'flex', alignItems: 'flex-start', gap: 10, padding: '10px 0', background: 'none', border: 0, borderTop: '1px solid var(--line)', textAlign: 'left', cursor: 'pointer', fontFamily: 'inherit', color: 'inherit' }}>
            <span style={{ width: 8, height: 8, borderRadius: '50%', marginTop: 6, flexShrink: 0, background: COLOR_PRIORIDAD[t.prioridad] || COLOR_PRIORIDAD.media }} />
            <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 5 }}>
                <span style={{ fontSize: 14.5, fontWeight: 700, lineHeight: 1.35 }}>{t.titulo}</span>
                <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    {mostrarProyecto && p && <span style={{ fontSize: 12, color: 'var(--text-3)', fontWeight: 700 }}>{p.emoji} {p.nombre}</span>}
                    {t.estado === 'en_curso' && <span style={{ fontSize: 11.5, fontWeight: 800, color: 'var(--primary)' }}>En curso</span>}
                    {t.vence && <ChipFecha fecha={t.vence} tipo="vence" />}
                    {t.repetir && <Repeat size={12} aria-label={REPETIR[t.repetir]} style={{ color: 'var(--text-3)' }} />}
                </span>
            </span>
        </button>
    );
};

// --- "Esta semana": todos los proyectos ---
export const AgendaSemana = ({ proyectos, items, onAbrirTarea }) => {
    const { atrasadas, dias } = agendaSemana(items, proyectos);
    const total = atrasadas.length + dias.reduce((s, d) => s + d.filas.length, 0);
    if (!total) {
        return (
            <section className="card rise d2" style={{ padding: '28px 20px', textAlign: 'center', display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'center' }}>
                <CalendarDays size={28} aria-hidden="true" style={{ color: 'var(--primary)' }} />
                <h2 style={{ margin: 0, fontSize: 17, fontWeight: 800 }}>Nada programado esta semana</h2>
                <p style={{ margin: 0, fontSize: 14, color: 'var(--text-2)', lineHeight: 1.5 }}>Abre una tarea y ponle "La hago el" o "Vence el" para verla aquí.</p>
            </section>
        );
    }
    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {atrasadas.length > 0 && (
                <section className="card rise d2" style={{ padding: '12px 16px 4px', borderColor: 'var(--expense)' }}>
                    <h3 style={{ margin: '0 0 6px', fontSize: 14, fontWeight: 800, color: 'var(--expense)', display: 'flex', alignItems: 'center', gap: 6 }}>
                        <AlertTriangle size={15} aria-hidden="true" /> Atrasadas ({atrasadas.length})
                    </h3>
                    {atrasadas.map(f => <FilaAgenda key={f.tarea.id} fila={f} onAbrir={onAbrirTarea} />)}
                </section>
            )}
            {dias.filter(d => d.filas.length).map((d, i) => (
                <section key={d.fecha} className="card rise" style={{ padding: '12px 16px 4px', animationDelay: `${0.1 + i * 0.05}s` }}>
                    <h3 style={{ margin: '0 0 6px', fontSize: 14, fontWeight: 800 }}>
                        {mayuscula(textoFecha(d.fecha))} <span className="num" style={{ color: 'var(--text-3)', fontWeight: 700, letterSpacing: 0 }}>· {d.filas.length}</span>
                    </h3>
                    {d.filas.map(f => <FilaAgenda key={f.tarea.id} fila={f} onAbrir={onAbrirTarea} />)}
                </section>
            ))}
        </div>
    );
};

// --- Calendario de un proyecto ---
const DIAS = ['L', 'M', 'X', 'J', 'V', 'S', 'D'];
export const CalendarioProyecto = ({ tareas, onAbrirTarea }) => {
    const hoy = new Date();
    const [mes, setMes] = useState({ a: hoy.getFullYear(), m: hoy.getMonth() });
    const [diaSel, setDiaSel] = useState(ymdLocal(hoy));
    const semanas = calendarioMes(mes.a, mes.m, tareas);
    const hoyYmd = ymdLocal(hoy);
    const mover = (n) => setMes(({ a, m }) => { const d = new Date(a, m + n, 1); return { a: d.getFullYear(), m: d.getMonth() }; });
    const delDia = semanas.flat().find(c => c.fecha === diaSel)?.tareas || [];
    const sinFecha = tareas.filter(t => t.estado !== 'hecha' && !t.vence && !t.planeada).length;
    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <section className="card rise d2" style={{ padding: 14 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
                    <button type="button" className="icon-btn" onClick={() => mover(-1)} aria-label="Mes anterior"><ChevronLeft size={18} aria-hidden="true" /></button>
                    <h3 style={{ margin: 0, fontSize: 16, fontWeight: 800 }}>{mayuscula(new Date(mes.a, mes.m, 1).toLocaleDateString('es-CO', { month: 'long', year: 'numeric' }))}</h3>
                    <button type="button" className="icon-btn" onClick={() => mover(1)} aria-label="Mes siguiente"><ChevronRight size={18} aria-hidden="true" /></button>
                </div>
                <div role="grid" aria-label="Calendario" style={{ display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', gap: 4 }}>
                    {DIAS.map(d => <span key={d} style={{ textAlign: 'center', fontSize: 11, fontWeight: 800, color: 'var(--text-3)', padding: '2px 0 4px' }}>{d}</span>)}
                    {semanas.flat().map(c => {
                        const sel = c.fecha === diaSel;
                        const pendientes = c.tareas.filter(x => x.tarea.estado !== 'hecha');
                        const vence = pendientes.some(x => x.tipo === 'vence');
                        return (
                            <button key={c.fecha} type="button" role="gridcell" aria-selected={sel} onClick={() => setDiaSel(c.fecha)}
                                aria-label={`${c.fecha}${c.tareas.length ? `, ${c.tareas.length} tareas` : ''}`}
                                style={{ aspectRatio: '1 / 1', minHeight: 40, borderRadius: 12, border: c.fecha === hoyYmd ? '1.5px solid var(--primary)' : '1px solid transparent', cursor: 'pointer', fontFamily: 'inherit',
                                    background: sel ? 'var(--primary)' : c.tareas.length ? 'var(--surface-2)' : 'transparent', color: sel ? 'var(--on-primary)' : c.delMes ? 'var(--text)' : 'var(--text-3)',
                                    opacity: c.delMes ? 1 : 0.5, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 3, fontSize: 14, fontWeight: 700 }}>
                                {c.dia}
                                {c.tareas.length > 0 && (
                                    <span style={{ display: 'flex', gap: 2 }}>
                                        {pendientes.length > 0 && <i style={{ width: 5, height: 5, borderRadius: '50%', background: sel ? 'var(--on-primary)' : vence ? 'var(--expense)' : 'var(--primary)' }} />}
                                        {c.tareas.length > pendientes.length && <i style={{ width: 5, height: 5, borderRadius: '50%', background: sel ? 'var(--on-primary)' : 'var(--income)' }} />}
                                    </span>
                                )}
                            </button>
                        );
                    })}
                </div>
            </section>
            <section className="card rise d3" style={{ padding: '12px 16px 4px' }}>
                <h3 style={{ margin: '0 0 6px', fontSize: 14, fontWeight: 800 }}>{mayuscula(textoFecha(diaSel))}</h3>
                {delDia.length === 0
                    ? <p style={{ margin: 0, padding: '8px 0 12px', fontSize: 13.5, color: 'var(--text-3)' }}>Sin tareas este día.</p>
                    : delDia.map(x => (
                        <button key={x.tarea.id + x.tipo} type="button" onClick={() => onAbrirTarea(x.tarea)} style={{ width: '100%', display: 'flex', alignItems: 'center', gap: 10, padding: '10px 0', background: 'none', border: 0, borderTop: '1px solid var(--line)', textAlign: 'left', cursor: 'pointer', fontFamily: 'inherit', color: 'inherit' }}>
                            <span style={{ width: 8, height: 8, borderRadius: '50%', flexShrink: 0, background: COLOR_PRIORIDAD[x.tarea.prioridad] || COLOR_PRIORIDAD.media }} />
                            <span style={{ flex: 1, minWidth: 0, fontSize: 14.5, fontWeight: 700, textDecoration: x.tarea.estado === 'hecha' ? 'line-through' : 'none', color: x.tarea.estado === 'hecha' ? 'var(--text-3)' : 'var(--text)' }}>{x.tarea.titulo}</span>
                            <span style={{ fontSize: 11.5, fontWeight: 800, color: x.tipo === 'vence' ? 'var(--expense)' : 'var(--primary)' }}>{x.tipo === 'vence' ? 'Vence' : 'La haces'}</span>
                        </button>
                    ))}
            </section>
            {sinFecha > 0 && <p style={{ margin: 0, fontSize: 12.5, color: 'var(--text-3)', textAlign: 'center' }}>{sinFecha} {sinFecha === 1 ? 'tarea pendiente no tiene' : 'tareas pendientes no tienen'} fecha.</p>}
        </div>
    );
};

// --- Bandeja: mandar una tarea rápida a un proyecto ---
export const MoverAProyectoSheet = ({ tarea, proyectos, onMover, onClose }) => {
    const activos = proyectos.filter(proyectoRecibeTareaRapida);
    return (
        <BottomSheet open onClose={onClose} label="Mover a un proyecto" style={{ maxWidth: 520 }}>
            <div style={{ padding: '14px 20px 8px', display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <span className="tile" style={{ background: 'var(--primary-soft)', color: 'var(--primary)' }}><FolderInput size={18} aria-hidden="true" /></span>
                    <div style={{ minWidth: 0 }}>
                        <h2 style={{ margin: 0, fontSize: 17, fontWeight: 800 }}>Mover a un proyecto</h2>
                        <p style={{ margin: 0, fontSize: 13, color: 'var(--text-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{tarea.texto}</p>
                    </div>
                </div>
                {activos.length === 0
                    ? <p style={{ margin: 0, fontSize: 14, color: 'var(--text-3)' }}>No tienes proyectos activos. Crea uno en Proyectos.</p>
                    : (
                        <div style={{ display: 'flex', flexDirection: 'column' }}>
                            {activos.map(p => (
                                <button key={p.id} type="button" onClick={async () => { await onMover(p); onClose(); }}
                                    style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 4px', background: 'none', border: 0, borderTop: '1px solid var(--line)', cursor: 'pointer', fontFamily: 'inherit', color: 'inherit', textAlign: 'left' }}>
                                    <span style={{ fontSize: 22 }}>{p.emoji}</span>
                                    <span style={{ flex: 1, minWidth: 0, fontSize: 15, fontWeight: 700 }}>{p.nombre}</span>
                                    <ChevronRight size={17} aria-hidden="true" style={{ color: 'var(--text-3)' }} />
                                </button>
                            ))}
                        </div>
                    )}
                <span style={{ fontSize: 12, color: 'var(--text-3)' }}>Queda en Pendiente dentro del proyecto y sale de tus tareas rápidas.</span>
            </div>
        </BottomSheet>
    );
};
