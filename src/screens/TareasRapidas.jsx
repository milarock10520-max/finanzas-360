// Tareas rápidas: cosas pequeñas que no se pueden olvidar (comprar pañales, algo de la casa…).
// Viven en la app (colección `tareas`), sin depender de Google: nunca se desconectan.
import { useState } from 'react';
import { Plus, Check, Trash2, ChevronDown, Bell, FolderInput } from 'lucide-react';
import { ScreenHeader } from '../ui/f360.jsx';
import { Switch } from '../components/comunes';
import { MoverAProyectoSheet } from './ProyectoTarea';
import { proyectoRecibeTareaRapida } from '../lib/proyectos';

const hace = (iso) => {
    if (!iso) return '';
    const dias = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
    return dias <= 0 ? 'hoy' : dias === 1 ? 'ayer' : `hace ${dias} días`;
};

const Casilla = ({ hecha, onClick, label }) => (
    <button type="button" onClick={onClick} aria-pressed={hecha} aria-label={label}
        style={{ width: 28, height: 28, borderRadius: '50%', flexShrink: 0, display: 'grid', placeItems: 'center', cursor: 'pointer', border: `2px solid ${hecha ? 'transparent' : 'var(--line)'}`, background: hecha ? 'var(--income)' : 'transparent', color: 'var(--on-accent)', transition: 'all .3s var(--spring)' }}>
        {hecha && <Check size={16} strokeWidth={2.8} aria-hidden="true" />}
    </button>
);

// aviso: el recordatorio del sistema "sistema-tareas" (una notificación al día con lo pendiente).
export const TareasRapidas = ({ tareas = [], proyectos = [], aviso = null, genericAdd, genericUpdate, genericDelete, onBack }) => {
    const [texto, setTexto] = useState('');
    const [verHechas, setVerHechas] = useState(false);
    const [editando, setEditando] = useState(null);
    const [textoEdit, setTextoEdit] = useState('');
    const [moviendo, setMoviendo] = useState(null); // tarea que se manda a un proyecto
    const hayProyectos = proyectos.some(proyectoRecibeTareaRapida);

    const pendientes = tareas.filter(t => !t.hecha).sort((a, b) => (b.creada || '').localeCompare(a.creada || ''));
    const hechas = tareas.filter(t => t.hecha).sort((a, b) => (b.hechaEn || '').localeCompare(a.hechaEn || ''));

    const agregar = async (e) => {
        e.preventDefault();
        const t = texto.trim();
        if (!t) return;
        setTexto('');
        await genericAdd('tareas', { texto: t.slice(0, 200), hecha: false, creada: new Date().toISOString(), hechaEn: null });
    };
    const marcar = (t) => genericUpdate('tareas', t.id, { hecha: !t.hecha, hechaEn: t.hecha ? null : new Date().toISOString() });
    const guardarEdicion = async (t) => {
        const nuevo = textoEdit.trim();
        setEditando(null);
        if (nuevo && nuevo !== t.texto) await genericUpdate('tareas', t.id, { texto: nuevo.slice(0, 200) });
    };
    // Bandeja: la tarea pasa a Pendiente en el proyecto y sale de aquí.
    const moverAProyecto = async (t, p) => {
        const ahora = new Date().toISOString();
        await genericAdd('proyecto_items', { proyectoId: p.id, tipo: 'tarea', titulo: t.texto, estado: 'pendiente', prioridad: 'media', createdAt: ahora, movedAt: ahora });
        await genericDelete('tareas', t.id);
    };
    const borrarHechas = async () => {
        if (!window.confirm(`¿Borrar ${hechas.length} tarea${hechas.length === 1 ? '' : 's'} hecha${hechas.length === 1 ? '' : 's'}?`)) return;
        await Promise.all(hechas.map(t => genericDelete('tareas', t.id)));
    };

    const filaTarea = (t) => (
        <li key={t.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 0', borderTop: '1px solid var(--line)' }}>
            <Casilla hecha={!!t.hecha} onClick={() => marcar(t)} label={t.hecha ? `Desmarcar ${t.texto}` : `Marcar ${t.texto} como hecha`} />
            {editando === t.id ? (
                <form onSubmit={(e) => { e.preventDefault(); guardarEdicion(t); }} style={{ flex: 1, minWidth: 0 }}>
                    <input className="input" value={textoEdit} onChange={e => setTextoEdit(e.target.value)} onBlur={() => guardarEdicion(t)} aria-label="Editar tarea" autoFocus style={{ height: 44 }} />
                </form>
            ) : (
                <button type="button" onClick={() => { setEditando(t.id); setTextoEdit(t.texto); }} aria-label={`Editar ${t.texto}`}
                    style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2, padding: '4px 0', background: 'none', border: 0, textAlign: 'left', cursor: 'text', color: 'inherit', fontFamily: 'inherit' }}>
                    <span style={{ fontSize: 15, fontWeight: 600, lineHeight: 1.4, overflowWrap: 'anywhere', color: t.hecha ? 'var(--text-3)' : 'var(--text)', textDecoration: t.hecha ? 'line-through' : 'none' }}>{t.texto}</span>
                    <span style={{ fontSize: 11, color: 'var(--text-3)' }}>{t.hecha ? `Hecha ${hace(t.hechaEn)}` : `Anotada ${hace(t.creada)}`}</span>
                </button>
            )}
            {!t.hecha && hayProyectos && (
                <button type="button" className="icon-btn" onClick={() => setMoviendo(t)} aria-label={`Mover ${t.texto} a un proyecto`} title="Mover a un proyecto" style={{ width: 36, height: 36, border: 0, background: 'transparent', color: 'var(--text-3)' }}>
                    <FolderInput size={15} aria-hidden="true" />
                </button>
            )}
            <button type="button" className="icon-btn" onClick={() => genericDelete('tareas', t.id)} aria-label={`Borrar ${t.texto}`} style={{ width: 36, height: 36, border: 0, background: 'transparent', color: 'var(--text-3)' }}>
                <Trash2 size={15} aria-hidden="true" />
            </button>
        </li>
    );

    return (
        <div>
            <ScreenHeader title="Tareas rápidas" onBack={onBack} />

            <form onSubmit={agregar} className="card rise d2" style={{ marginTop: 18, padding: 12, display: 'flex', gap: 8 }}>
                <input className="input" value={texto} onChange={e => setTexto(e.target.value)} placeholder="¿Qué no se te puede olvidar? Ej: comprar pañales"
                    aria-label="Nueva tarea" maxLength={200} style={{ flex: 1, minWidth: 0, height: 52 }} />
                <button type="submit" className="btn btn-primary" disabled={!texto.trim()} aria-label="Agregar tarea" style={{ height: 52, padding: '0 16px' }}>
                    <Plus size={20} strokeWidth={2.4} aria-hidden="true" />
                </button>
            </form>

            <section className="card rise d3" style={{ marginTop: 14, padding: '6px 16px 6px' }}>
                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', padding: '10px 0' }}>
                    <h2 style={{ margin: 0, fontSize: 16, fontWeight: 800 }}>Por hacer</h2>
                    <span className="num" style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-3)', letterSpacing: 0 }}>{pendientes.length}</span>
                </div>
                {pendientes.length === 0
                    ? <p style={{ margin: 0, padding: '14px 0 18px', borderTop: '1px solid var(--line)', fontSize: 14, color: 'var(--text-3)', textAlign: 'center' }}>Nada pendiente. Anota aquí lo que no quieras olvidar.</p>
                    : <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>{pendientes.map(filaTarea)}</ul>}
            </section>

            {hechas.length > 0 && (
                <section className="card rise d4" style={{ marginTop: 14, padding: '6px 16px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '4px 0' }}>
                        <button type="button" onClick={() => setVerHechas(v => !v)} aria-expanded={verHechas}
                            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '8px 0', background: 'none', border: 0, color: 'var(--text-2)', fontSize: 14, fontWeight: 800, cursor: 'pointer', fontFamily: 'inherit' }}>
                            Hechas ({hechas.length}) <ChevronDown size={16} aria-hidden="true" style={{ transform: verHechas ? 'rotate(180deg)' : 'none', transition: 'transform .3s var(--ease)' }} />
                        </button>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={borrarHechas} style={{ color: 'var(--text-3)' }}>Borrar hechas</button>
                    </div>
                    {verHechas && <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>{hechas.map(filaTarea)}</ul>}
                </section>
            )}

            {moviendo && <MoverAProyectoSheet tarea={moviendo} proyectos={proyectos} onMover={(p) => moverAProyecto(moviendo, p)} onClose={() => setMoviendo(null)} />}

            {aviso && (
                <section className="card rise d4" style={{ marginTop: 14, padding: '12px 16px', display: 'flex', alignItems: 'center', gap: 12, opacity: aviso.activo === false ? .6 : 1 }}>
                    <span className="tile" style={{ background: 'var(--primary-soft)', color: 'var(--primary)' }}><Bell size={18} aria-hidden="true" /></span>
                    <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <span style={{ fontSize: 14, fontWeight: 800 }}>Aviso diario</span>
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--text-2)', flexWrap: 'wrap' }}>
                            Si hay pendientes, te aviso a las
                            <input type="time" className="input" value={aviso.hora || '07:00'} onChange={e => e.target.value && genericUpdate('recordatorios', aviso.id, { hora: e.target.value })}
                                aria-label="Hora del aviso de tareas" style={{ width: 'auto', minWidth: 120, height: 34, padding: '0 8px', fontSize: 14 }} />
                        </label>
                    </div>
                    <button type="button" onClick={() => genericUpdate('recordatorios', aviso.id, { activo: aviso.activo === false })} aria-pressed={aviso.activo !== false}
                        aria-label={aviso.activo === false ? 'Activar el aviso diario' : 'Pausar el aviso diario'} style={{ background: 'none', border: 0, padding: 4, cursor: 'pointer' }}><Switch on={aviso.activo !== false} /></button>
                </section>
            )}
        </div>
    );
};
