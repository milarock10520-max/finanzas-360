// Editores grandes de notas para las metas: uno por paso (avance) y otro con las notas de la meta.
// Se abren en una hoja casi a pantalla completa en el iPhone y en una ventana amplia en el escritorio.
import { useState, useEffect, useRef } from 'react';
import { Check, X, Trash2, Edit2, StickyNote } from 'lucide-react';
import { BottomSheet } from '../ui/f360.jsx';

const ANCHO = { maxWidth: 820 };
const areaTexto = { height: 'auto', padding: 14, lineHeight: 1.55, fontWeight: 500, resize: 'vertical', fontSize: 16 };
const fechaLarga = (iso) => new Date(iso).toLocaleDateString('es-CO', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

const Encabezado = ({ eyebrow, children, onClose }) => (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span className="eyebrow">{eyebrow}</span>
            {children}
        </div>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Cerrar"><X size={18} aria-hidden="true" /></button>
    </div>
);

// Notas de un paso: nombre, hecho y un texto libre que se guarda solo (con una pausa al escribir).
export const NotasPasoSheet = ({ meta, indice, onGuardar, onToggle, onClose }) => {
    const paso = (meta.checklist || [])[indice];
    const [texto, setTexto] = useState(paso?.texto || '');
    const [nota, setNota] = useState(paso?.nota || '');
    const [estado, setEstado] = useState('guardado'); // 'guardado' | 'pendiente' | 'guardando'
    const pendiente = useRef(null);
    const guardadoRef = useRef({ texto: paso?.texto || '', nota: paso?.nota || '' });

    const guardar = async (t = texto, n = nota) => {
        clearTimeout(pendiente.current);
        const limpio = t.trim() || guardadoRef.current.texto;
        if (limpio === guardadoRef.current.texto && n === guardadoRef.current.nota) { setEstado('guardado'); return; }
        setEstado('guardando');
        await onGuardar({ texto: limpio, nota: n });
        guardadoRef.current = { texto: limpio, nota: n };
        setEstado('guardado');
    };
    const programar = (t, n) => {
        setEstado('pendiente');
        clearTimeout(pendiente.current);
        pendiente.current = setTimeout(() => guardar(t, n), 800);
    };
    const cerrar = async () => { await guardar(); onClose(); };
    useEffect(() => () => clearTimeout(pendiente.current), []);

    if (!paso) return null;
    return (
        <BottomSheet open onClose={cerrar} label={`Notas de ${paso.texto}`} style={ANCHO}>
            <div style={{ padding: '14px 20px 8px', display: 'flex', flexDirection: 'column', gap: 14 }}>
                <Encabezado eyebrow={meta.nombre} onClose={cerrar}>
                    <input className="input display" value={texto} onChange={e => { setTexto(e.target.value); programar(e.target.value, nota); }} aria-label="Nombre del paso"
                        style={{ fontSize: 20, fontWeight: 700, height: 52 }} />
                </Encabezado>
                <button type="button" onClick={() => onToggle()} aria-pressed={!!paso.completado}
                    style={{ alignSelf: 'flex-start', display: 'inline-flex', alignItems: 'center', gap: 10, padding: '8px 12px', borderRadius: 12, border: '1px solid var(--line)', background: paso.completado ? 'var(--income-soft)' : 'var(--surface-2)', color: paso.completado ? 'var(--income)' : 'var(--text-2)', fontWeight: 800, fontSize: 14, cursor: 'pointer' }}>
                    <span style={{ width: 22, height: 22, borderRadius: 7, display: 'grid', placeItems: 'center', background: paso.completado ? 'var(--income)' : 'var(--surface)', border: paso.completado ? 0 : '1.5px solid var(--line)', color: 'var(--on-accent)' }}>
                        {paso.completado && <Check size={14} strokeWidth={2.6} aria-hidden="true" />}
                    </span>
                    {paso.completado ? 'Hecho' : 'Marcar como hecho'}
                </button>
                <label className="field" style={{ flex: 1 }}>
                    <span className="field-label">Notas</span>
                    <textarea className="input" value={nota} onChange={e => { setNota(e.target.value); programar(texto, e.target.value); }} onBlur={() => guardar()}
                        placeholder={'Escribe lo que necesites recordar.\nEj: medida de las llantas, marca, dónde cotizaste y precios…'}
                        style={{ ...areaTexto, minHeight: '42dvh' }} autoFocus={!nota} />
                </label>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                    <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-3)' }} aria-live="polite">
                        {estado === 'guardado' ? '✓ Guardado' : estado === 'guardando' ? 'Guardando…' : 'Cambios sin guardar'}
                    </span>
                    <button type="button" className="btn btn-primary btn-sm" onClick={cerrar} style={{ minWidth: 120 }}>Listo</button>
                </div>
            </div>
        </BottomSheet>
    );
};

// Notas y avances de la meta: un campo grande para escribir y la lista completa (editar o borrar cada una).
export const NotasMetaSheet = ({ meta, onAgregar, onEditar, onBorrar, onClose }) => {
    const notas = meta.notas || [];
    const [nueva, setNueva] = useState('');
    const [editando, setEditando] = useState(null); // índice real en meta.notas
    const [textoEdit, setTextoEdit] = useState('');

    const agregar = async (e) => {
        e?.preventDefault();
        if (!nueva.trim()) return;
        await onAgregar(nueva.trim());
        setNueva('');
    };
    const guardarEdicion = async () => {
        if (editando === null) return;
        if (textoEdit.trim()) await onEditar(editando, textoEdit.trim());
        setEditando(null);
    };

    return (
        <BottomSheet open onClose={onClose} label={`Notas de ${meta.nombre}`} style={ANCHO}>
            <div style={{ padding: '14px 20px 8px', display: 'flex', flexDirection: 'column', gap: 14 }}>
                <Encabezado eyebrow="Notas y avances" onClose={onClose}>
                    <h2 className="display" style={{ margin: 0, fontSize: 21, fontWeight: 700 }}>{meta.nombre}</h2>
                </Encabezado>
                <form onSubmit={agregar} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <textarea className="input" value={nueva} onChange={e => setNueva(e.target.value)} placeholder="Escribe una nota o un avance…" aria-label="Nueva nota"
                        onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) agregar(e); }}
                        style={{ ...areaTexto, minHeight: 140 }} />
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                        <span style={{ fontSize: 12, color: 'var(--text-3)' }}>{notas.length} nota{notas.length === 1 ? '' : 's'}</span>
                        <button type="submit" className="btn btn-primary btn-sm" disabled={!nueva.trim()} style={{ minWidth: 140 }}>Agregar nota</button>
                    </div>
                </form>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {notas.length === 0 && (
                        <p style={{ margin: 0, padding: 16, borderRadius: 14, background: 'var(--surface-2)', fontSize: 14, color: 'var(--text-3)', textAlign: 'center', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
                            <StickyNote size={16} aria-hidden="true" /> Sin notas aún
                        </p>
                    )}
                    {notas.map((n, i) => ({ n, i })).reverse().map(({ n, i }) => (
                        <article key={`${i}-${n.fecha}`} style={{ padding: 14, borderRadius: 16, background: 'var(--surface-2)', display: 'flex', flexDirection: 'column', gap: 8 }}>
                            {editando === i ? (
                                <>
                                    <textarea className="input" value={textoEdit} onChange={e => setTextoEdit(e.target.value)} aria-label="Editar nota" autoFocus style={{ ...areaTexto, minHeight: 120, background: 'var(--surface)' }} />
                                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditando(null)}>Cancelar</button>
                                        <button type="button" className="btn btn-primary btn-sm" onClick={guardarEdicion}>Guardar</button>
                                    </div>
                                </>
                            ) : (
                                <>
                                    <p style={{ margin: 0, fontSize: 15, lineHeight: 1.55, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{n.texto}</p>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                                        <span style={{ flex: 1, fontSize: 12, color: 'var(--text-3)' }}>{fechaLarga(n.fecha)}{n.editada ? ' · editada' : ''}</span>
                                        <button type="button" className="icon-btn" onClick={() => { setEditando(i); setTextoEdit(n.texto); }} aria-label="Editar nota" style={{ width: 36, height: 36, border: 0, background: 'transparent', color: 'var(--text-3)' }}><Edit2 size={15} aria-hidden="true" /></button>
                                        <button type="button" className="icon-btn" onClick={() => { if (window.confirm('¿Eliminar esta nota?')) onBorrar(i); }} aria-label="Eliminar nota" style={{ width: 36, height: 36, border: 0, background: 'transparent', color: 'var(--text-3)' }}><Trash2 size={15} aria-hidden="true" /></button>
                                    </div>
                                </>
                            )}
                        </article>
                    ))}
                </div>
            </div>
        </BottomSheet>
    );
};
