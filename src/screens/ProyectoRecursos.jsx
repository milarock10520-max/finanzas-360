// Fase 2 de Proyectos: todo el proyecto en un solo lugar.
//  - Archivos (PDF, imágenes, documentos; en Cloudflare KV vía /api/archivos) y enlaces.
//  - Mapa mental: ideas en lista que se dibujan como mapa; cualquier idea se vuelve tarea.
//  - Contactos del proyecto (llamar, WhatsApp, correo).
// Nada de esto se manda a la hoja de Gemini ni al coach (los contactos son datos de terceros).
import { useState, useRef, useEffect, Fragment } from 'react';
import { Paperclip, Link2, FileText, Image as ImageIcon, File, Trash2, Plus, X, ExternalLink, Download, Phone, Mail, MessageCircle, UserPlus, Edit2, CornerDownRight, CheckCircle2, ListPlus, Network, List as ListIcon, Loader2 } from 'lucide-react';
import { BottomSheet } from '../ui/f360.jsx';
import { subirArchivo, obtenerArchivo, borrarArchivo, clase, tamanoLegible, normalizarUrl, CUOTA_TOTAL } from '../lib/archivos';
import { arbolMapa, layoutMapa, quitarRama, nuevoIdNodo } from '../lib/mapa';

const fila = { display: 'flex', alignItems: 'center', gap: 12, padding: '11px 0', borderTop: '1px solid var(--line)' };
const tituloSeccion = { margin: 0, fontSize: 15, fontWeight: 800, display: 'flex', alignItems: 'center', gap: 8 };
const fechaCorta = (iso) => (iso ? new Date(iso).toLocaleDateString('es-CO', { day: 'numeric', month: 'short', year: 'numeric' }).replace(/\./g, '') : '');

// ======================= ARCHIVOS Y ENLACES =======================
const IconoArchivo = ({ tipo }) => {
    const c = clase(tipo);
    const I = c === 'imagen' ? ImageIcon : c === 'pdf' ? FileText : File;
    return <span className="tile" style={{ width: 40, height: 40, borderRadius: 12, background: c === 'pdf' ? 'var(--expense-soft)' : c === 'imagen' ? 'var(--violet-soft)' : 'var(--surface-2)', color: c === 'pdf' ? 'var(--expense)' : c === 'imagen' ? 'var(--violet)' : 'var(--text-2)' }}><I size={18} aria-hidden="true" /></span>;
};

const VisorArchivo = ({ archivo, onClose }) => {
    const [url, setUrl] = useState(null);
    const [error, setError] = useState('');
    useEffect(() => {
        let vivo = true; let creada = null;
        obtenerArchivo(archivo.archivoId, archivo.tipoMime).then(u => { creada = u; if (vivo) setUrl(u); else URL.revokeObjectURL(u); }).catch(e => vivo && setError(e.message));
        return () => { vivo = false; if (creada) URL.revokeObjectURL(creada); };
    }, [archivo.archivoId, archivo.tipoMime]);
    const c = clase(archivo.tipoMime);
    return (
        <BottomSheet open onClose={onClose} label={archivo.nombre} style={{ maxWidth: 900 }}>
            <div style={{ padding: '14px 20px 8px', display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <IconoArchivo tipo={archivo.tipoMime} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                        <h2 style={{ margin: 0, fontSize: 16, fontWeight: 800, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{archivo.nombre}</h2>
                        <span style={{ fontSize: 12, color: 'var(--text-3)' }}>{tamanoLegible(archivo.tamano)} · {fechaCorta(archivo.createdAt)}</span>
                    </div>
                    <button type="button" className="icon-btn" onClick={onClose} aria-label="Cerrar"><X size={18} aria-hidden="true" /></button>
                </div>
                {error && <p style={{ margin: 0, color: 'var(--expense)', fontWeight: 700, fontSize: 14 }}>No se pudo abrir: {error}</p>}
                {!url && !error && <p style={{ margin: 0, color: 'var(--text-3)', fontSize: 14, display: 'flex', alignItems: 'center', gap: 8 }}><Loader2 size={16} className="animate-spin" aria-hidden="true" /> Cargando…</p>}
                {url && c === 'imagen' && <img src={url} alt={archivo.nombre} style={{ maxWidth: '100%', maxHeight: '65dvh', objectFit: 'contain', borderRadius: 14, alignSelf: 'center', background: 'var(--surface-2)' }} />}
                {url && c === 'pdf' && <iframe src={url} title={archivo.nombre} style={{ width: '100%', height: '65dvh', border: '1px solid var(--line)', borderRadius: 14, background: '#fff' }} />}
                {url && c === 'otro' && <p style={{ margin: 0, fontSize: 14, color: 'var(--text-2)' }}>Este tipo de archivo no se puede ver dentro de la app. Descárgalo para abrirlo.</p>}
                {url && (
                    <a className="btn btn-primary" href={url} download={archivo.nombre} style={{ alignSelf: 'flex-end', display: 'inline-flex', alignItems: 'center', gap: 8, textDecoration: 'none' }}>
                        <Download size={16} aria-hidden="true" /> Descargar
                    </a>
                )}
            </div>
        </BottomSheet>
    );
};

export const ArchivosProyecto = ({ proyecto, items, todosLosItems = [], genericAdd, genericDelete }) => {
    const archivos = items.filter(i => i.tipo === 'archivo').sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    const enlaces = items.filter(i => i.tipo === 'enlace').sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    const usado = todosLosItems.filter(i => i.tipo === 'archivo').reduce((s, a) => s + (Number(a.tamano) || 0), 0);
    const [subiendo, setSubiendo] = useState([]); // nombres en curso
    const [error, setError] = useState('');
    const [abierto, setAbierto] = useState(null);
    const [url, setUrl] = useState('');
    const [tituloEnlace, setTituloEnlace] = useState('');
    const input = useRef(null);

    const subir = async (files) => {
        setError('');
        for (const f of Array.from(files || [])) {
            setSubiendo(s => [...s, f.name]);
            try {
                const r = await subirArchivo(f);
                await genericAdd('proyecto_items', { proyectoId: proyecto.id, tipo: 'archivo', archivoId: r.id, nombre: r.nombre, tipoMime: r.tipo, tamano: r.tamano, createdAt: new Date().toISOString() });
            } catch (e) { setError(e.message || 'No se pudo subir'); }
            setSubiendo(s => s.filter(n => n !== f.name));
        }
        if (input.current) input.current.value = '';
    };
    const borrar = async (a) => {
        if (!window.confirm(`¿Eliminar "${a.nombre}"? No se puede recuperar.`)) return;
        try { await borrarArchivo(a.archivoId); await genericDelete('proyecto_items', a.id); } catch (e) { setError(e.message); }
    };
    const agregarEnlace = async (e) => {
        e.preventDefault();
        const limpio = normalizarUrl(url);
        if (!limpio) { setError('Ese enlace no es válido (usa una dirección web, ej: drive.google.com/…)'); return; }
        setError('');
        await genericAdd('proyecto_items', { proyectoId: proyecto.id, tipo: 'enlace', url: limpio, titulo: tituloEnlace.trim() || new URL(limpio).hostname.replace(/^www\./, ''), createdAt: new Date().toISOString() });
        setUrl(''); setTituloEnlace('');
    };

    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <section className="card rise d2" style={{ padding: '14px 16px 6px' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: 10 }}>
                    <h3 style={tituloSeccion}><Paperclip size={16} aria-hidden="true" /> Archivos {archivos.length > 0 && <span className="num" style={{ color: 'var(--text-3)', letterSpacing: 0 }}>({archivos.length})</span>}</h3>
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => input.current?.click()} disabled={subiendo.length > 0} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        {subiendo.length ? <Loader2 size={15} className="animate-spin" aria-hidden="true" /> : <Plus size={15} aria-hidden="true" />} Subir
                    </button>
                    <input ref={input} type="file" multiple hidden onChange={e => subir(e.target.files)} aria-label="Elegir archivos" />
                </div>
                {subiendo.map(n => <div key={n} style={{ ...fila, color: 'var(--text-3)', fontSize: 14 }}><Loader2 size={16} className="animate-spin" aria-hidden="true" /> Subiendo {n}…</div>)}
                {archivos.length === 0 && !subiendo.length && <p style={{ ...fila, margin: 0, fontSize: 13.5, color: 'var(--text-3)' }}>Sube PDF, imágenes o documentos del proyecto (hasta 15 MB cada uno).</p>}
                {archivos.map(a => (
                    <div key={a.id} style={fila}>
                        <button type="button" onClick={() => setAbierto(a)} style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 12, background: 'none', border: 0, padding: 0, textAlign: 'left', cursor: 'pointer', fontFamily: 'inherit', color: 'inherit' }}>
                            <IconoArchivo tipo={a.tipoMime} />
                            <span style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                                <span style={{ fontSize: 14.5, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.nombre}</span>
                                <span style={{ fontSize: 12, color: 'var(--text-3)' }}>{tamanoLegible(a.tamano)} · {fechaCorta(a.createdAt)}</span>
                            </span>
                        </button>
                        <button type="button" className="icon-btn" onClick={() => borrar(a)} aria-label={`Eliminar ${a.nombre}`}><Trash2 size={15} aria-hidden="true" /></button>
                    </div>
                ))}
                <p style={{ margin: '8px 0 6px', fontSize: 11.5, color: 'var(--text-3)' }}>Usas {tamanoLegible(usado)} de {tamanoLegible(CUOTA_TOTAL)} gratis entre todos tus proyectos.</p>
            </section>

            <section className="card rise d3" style={{ padding: '14px 16px 6px' }}>
                <h3 style={{ ...tituloSeccion, marginBottom: 10 }}><Link2 size={16} aria-hidden="true" /> Enlaces {enlaces.length > 0 && <span className="num" style={{ color: 'var(--text-3)', letterSpacing: 0 }}>({enlaces.length})</span>}</h3>
                <form onSubmit={agregarEnlace} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', paddingBottom: 10 }}>
                    <input className="input" value={url} onChange={e => setUrl(e.target.value)} placeholder="Pega un enlace (Drive, Play Console…)" aria-label="Enlace" inputMode="url" style={{ flex: '2 1 220px', minWidth: 0, height: 44 }} />
                    <input className="input" value={tituloEnlace} onChange={e => setTituloEnlace(e.target.value)} placeholder="Nombre (opcional)" aria-label="Nombre del enlace" style={{ flex: '1 1 140px', minWidth: 0, height: 44 }} />
                    <button type="submit" className="btn btn-primary btn-sm" disabled={!url.trim()} aria-label="Agregar enlace" style={{ height: 44 }}><Plus size={18} aria-hidden="true" /></button>
                </form>
                {enlaces.map(l => (
                    <div key={l.id} style={fila}>
                        <a href={l.url} target="_blank" rel="noopener noreferrer" style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 12, textDecoration: 'none', color: 'inherit' }}>
                            <span className="tile" style={{ width: 40, height: 40, borderRadius: 12, background: 'var(--primary-soft)', color: 'var(--primary)' }}><ExternalLink size={17} aria-hidden="true" /></span>
                            <span style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                                <span style={{ fontSize: 14.5, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{l.titulo}</span>
                                <span style={{ fontSize: 12, color: 'var(--text-3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{l.url.replace(/^https?:\/\//, '')}</span>
                            </span>
                        </a>
                        <button type="button" className="icon-btn" onClick={() => { if (window.confirm('¿Eliminar enlace?')) genericDelete('proyecto_items', l.id); }} aria-label={`Eliminar ${l.titulo}`}><Trash2 size={15} aria-hidden="true" /></button>
                    </div>
                ))}
            </section>

            {error && <p role="alert" style={{ margin: 0, fontSize: 13.5, fontWeight: 700, color: 'var(--expense)' }}>{error}</p>}
            {abierto && <VisorArchivo archivo={abierto} onClose={() => setAbierto(null)} />}
        </div>
    );
};

// ======================= MAPA MENTAL =======================
const COLORES_RAMA = ['var(--primary)', 'var(--violet)', 'var(--income)', 'var(--warn)', 'var(--cyan, #22D3EE)', 'var(--expense)'];

const DibujoMapa = ({ proyecto, nodos, tareas, onElegir }) => {
    const { cajas, lineas, ancho, alto } = layoutMapa(proyecto.nombre, nodos);
    const hecha = (id) => tareas.find(t => t.id === id)?.estado === 'hecha';
    return (
        <div style={{ overflow: 'auto', maxHeight: '70dvh', borderRadius: 16, background: 'var(--surface-2)', padding: 8 }}>
            <svg width={ancho} height={alto} viewBox={`0 0 ${ancho} ${alto}`} role="img" aria-label={`Mapa mental de ${proyecto.nombre}`} style={{ display: 'block' }}>
                {lineas.map(l => <path key={l.id} d={l.d} fill="none" stroke={COLORES_RAMA[l.rama % COLORES_RAMA.length]} strokeWidth="2" strokeOpacity=".55" />)}
                {cajas.map(c => {
                    const color = c.raiz ? 'var(--primary)' : COLORES_RAMA[c.rama % COLORES_RAMA.length];
                    const ok = c.tareaId && hecha(c.tareaId);
                    return (
                        <g key={c.id} transform={`translate(${c.x},${c.y})`} onClick={() => !c.raiz && onElegir(c.id)} style={{ cursor: c.raiz ? 'default' : 'pointer' }}>
                            <rect width={c.w} height={c.h} rx="11" fill={c.raiz ? color : 'var(--surface)'} stroke={color} strokeWidth={c.raiz ? 0 : 1.5} />
                            <text x={c.w / 2} y={c.h / 2 + 4.5} textAnchor="middle" fontSize={c.raiz ? 13.5 : 12.5} fontWeight={c.raiz ? 800 : 700} fill={c.raiz ? '#fff' : 'var(--text)'} style={{ textDecoration: ok ? 'line-through' : 'none' }}>
                                {c.tareaId ? (ok ? '✓ ' : '☐ ') : ''}{c.etiqueta}
                            </text>
                            <title>{c.texto}</title>
                        </g>
                    );
                })}
            </svg>
        </div>
    );
};

export const MapaMental = ({ proyecto, tareas, genericAdd, genericUpdate }) => {
    const nodos = proyecto.mapa || [];
    const [vista, setVista] = useState('lista'); // 'lista' | 'mapa'
    const [nueva, setNueva] = useState('');
    const [enfocar, setEnfocar] = useState(null);
    const guardar = (lista) => genericUpdate('proyectos', proyecto.id, { mapa: lista });
    const agregar = (padre, texto = '') => { const id = nuevoIdNodo(); guardar([...nodos, { id, texto, padre: padre || null }]); setEnfocar(id); return id; };
    const renombrar = (id, texto) => { const n = nodos.find(x => x.id === id); if (n && texto.trim() && texto.trim() !== n.texto) guardar(nodos.map(x => (x.id === id ? { ...x, texto: texto.trim() } : x))); };
    const borrar = (id) => {
        const quitar = quitarRama(nodos, id);
        const hijos = quitar.length - 1;
        if (hijos > 0 && !window.confirm(`Se borrará esta idea y ${hijos} ${hijos === 1 ? 'idea dentro' : 'ideas dentro'}. ¿Seguir?`)) return;
        guardar(nodos.filter(n => !quitar.includes(n.id)));
    };
    const aTarea = async (n) => {
        const ahora = new Date().toISOString();
        const ref = await genericAdd('proyecto_items', { proyectoId: proyecto.id, tipo: 'tarea', titulo: n.texto, estado: 'pendiente', prioridad: 'media', createdAt: ahora, movedAt: ahora, deMapa: n.id });
        if (ref?.id) guardar(nodos.map(x => (x.id === n.id ? { ...x, tareaId: ref.id } : x)));
    };

    const arbol = arbolMapa(nodos);
    // Función (no componente) para que una actualización no desmonte el campo que estás escribiendo.
    const filaNodo = (n, nivel) => {
        const tarea = n.tareaId ? tareas.find(t => t.id === n.tareaId) : null;
        return (
            <Fragment key={n.id}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: nivel * 18, paddingTop: 4, paddingBottom: 4 }}>
                    {nivel > 0 ? <CornerDownRight size={14} aria-hidden="true" style={{ color: 'var(--text-3)', flexShrink: 0 }} /> : <span style={{ width: 8, height: 8, borderRadius: '50%', flexShrink: 0, background: COLORES_RAMA[n.rama % COLORES_RAMA.length] }} />}
                    <input className="input" defaultValue={n.texto} key={n.id + n.texto} autoFocus={enfocar === n.id} placeholder="Escribe la idea…" aria-label="Idea"
                        onBlur={e => { if (!e.target.value.trim() && !n.texto) guardar(nodos.filter(x => x.id !== n.id)); else renombrar(n.id, e.target.value); }}
                        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); renombrar(n.id, e.target.value); if (e.target.value.trim()) agregar(n.padre); } }}
                        style={{ flex: 1, minWidth: 0, height: 40, fontSize: 14.5, fontWeight: nivel === 0 ? 800 : 600 }} />
                    {tarea
                        ? <span title={`Tarea: ${tarea.estado}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11.5, fontWeight: 800, color: tarea.estado === 'hecha' ? 'var(--income)' : 'var(--primary)', whiteSpace: 'nowrap' }}><CheckCircle2 size={14} aria-hidden="true" />{tarea.estado === 'hecha' ? 'Hecha' : 'Tarea'}</span>
                        : n.texto && <button type="button" className="icon-btn" onClick={() => aTarea(n)} aria-label={`Convertir "${n.texto}" en tarea`} title="Convertir en tarea"><ListPlus size={16} aria-hidden="true" /></button>}
                    <button type="button" className="icon-btn" onClick={() => agregar(n.id)} aria-label={`Agregar idea dentro de "${n.texto}"`} title="Agregar idea dentro"><Plus size={16} aria-hidden="true" /></button>
                    <button type="button" className="icon-btn" onClick={() => borrar(n.id)} aria-label={`Borrar "${n.texto}"`} title="Borrar"><Trash2 size={15} aria-hidden="true" /></button>
                </div>
                {n.hijos.map(h => filaNodo(h, nivel + 1))}
            </Fragment>
        );
    };

    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="seg rise d2" role="tablist" aria-label="Vista del mapa">
                <span className="thumb" style={{ transform: vista === 'mapa' ? 'translateX(100%)' : 'translateX(0)' }} />
                <button type="button" role="tab" aria-selected={vista === 'lista'} className={vista === 'lista' ? 'on' : ''} onClick={() => setVista('lista')}><ListIcon size={16} aria-hidden="true" /> Lista</button>
                <button type="button" role="tab" aria-selected={vista === 'mapa'} className={vista === 'mapa' ? 'on' : ''} onClick={() => setVista('mapa')}><Network size={16} aria-hidden="true" /> Mapa</button>
            </div>
            {vista === 'mapa' ? (
                nodos.length ? <DibujoMapa proyecto={proyecto} nodos={nodos} tareas={tareas} onElegir={(id) => { setEnfocar(id); setVista('lista'); }} />
                    : <p style={{ margin: 0, textAlign: 'center', color: 'var(--text-3)', fontSize: 14 }}>Agrega ideas en la lista para ver el mapa.</p>
            ) : (
                <section className="card rise d3" style={{ padding: '12px 14px' }}>
                    {arbol.map(n => filaNodo(n, 0))}
                    <form onSubmit={(e) => { e.preventDefault(); if (!nueva.trim()) return; const id = nuevoIdNodo(); guardar([...nodos, { id, texto: nueva.trim(), padre: null }]); setNueva(''); }}
                        style={{ display: 'flex', gap: 8, marginTop: nodos.length ? 10 : 0 }}>
                        <input className="input" value={nueva} onChange={e => setNueva(e.target.value)} placeholder={nodos.length ? 'Nueva idea principal…' : 'Primera idea (ej: Funciones, Diseño, Publicación)…'} aria-label="Nueva idea principal" style={{ flex: 1, minWidth: 0, height: 44 }} />
                        <button type="submit" className="btn btn-primary btn-sm" disabled={!nueva.trim()} aria-label="Agregar idea" style={{ height: 44 }}><Plus size={18} aria-hidden="true" /></button>
                    </form>
                    <p style={{ margin: '10px 0 0', fontSize: 12, color: 'var(--text-3)', lineHeight: 1.45 }}>
                        <Plus size={11} aria-hidden="true" /> agrega una idea dentro · <ListPlus size={11} aria-hidden="true" /> la convierte en tarea del tablero · Enter crea otra al mismo nivel.
                    </p>
                </section>
            )}
        </div>
    );
};

// ======================= CONTACTOS =======================
const soloDigitos = (t) => String(t || '').replace(/[^\d+]/g, '');
const waLink = (t) => { const d = soloDigitos(t).replace(/^\+/, ''); return d.length >= 7 ? `https://wa.me/${d.length === 10 && d.startsWith('3') ? `57${d}` : d}` : null; };
const correoValido = (c) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(c || '').trim());

const EditorContacto = ({ contacto, onGuardar, onBorrar, onClose }) => {
    const [d, setD] = useState({ nombre: contacto?.nombre || '', rol: contacto?.rol || '', telefono: contacto?.telefono || '', correo: contacto?.correo || '', notas: contacto?.notas || '' });
    const [error, setError] = useState('');
    const campo = (k, label, props = {}) => (
        <label className="field"><span className="field-label">{label}</span>
            <input className="input" value={d[k]} onChange={e => setD({ ...d, [k]: e.target.value })} {...props} /></label>
    );
    const guardar = async (e) => {
        e.preventDefault();
        if (!d.nombre.trim()) { setError('Escribe el nombre'); return; }
        if (d.correo.trim() && !correoValido(d.correo)) { setError('Ese correo no es válido'); return; }
        await onGuardar({ nombre: d.nombre.trim().slice(0, 80), rol: d.rol.trim().slice(0, 80), telefono: d.telefono.trim().slice(0, 30), correo: d.correo.trim().slice(0, 120), notas: d.notas.trim().slice(0, 500) });
        onClose();
    };
    return (
        <BottomSheet open onClose={onClose} label={contacto ? 'Editar contacto' : 'Nuevo contacto'} style={{ maxWidth: 560 }}>
            <form onSubmit={guardar} style={{ padding: '14px 20px 8px', display: 'flex', flexDirection: 'column', gap: 12 }}>
                <h2 style={{ margin: 0, fontSize: 17, fontWeight: 800 }}>{contacto ? 'Editar contacto' : 'Nuevo contacto'}</h2>
                {campo('nombre', 'Nombre', { required: true, autoFocus: !contacto, placeholder: 'Ej: Contador, Diseñadora…' })}
                {campo('rol', 'Rol (opcional)', { placeholder: 'Ej: Contador, soporte de Google Play' })}
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                    <div style={{ flex: '1 1 200px' }}>{campo('telefono', 'Teléfono', { inputMode: 'tel', type: 'tel' })}</div>
                    <div style={{ flex: '1 1 200px' }}>{campo('correo', 'Correo', { inputMode: 'email', type: 'email' })}</div>
                </div>
                <label className="field"><span className="field-label">Notas</span>
                    <textarea className="input" value={d.notas} onChange={e => setD({ ...d, notas: e.target.value })} rows={3} style={{ height: 'auto', padding: 12, resize: 'vertical' }} /></label>
                {error && <span role="alert" style={{ color: 'var(--expense)', fontWeight: 700, fontSize: 13 }}>{error}</span>}
                <div style={{ display: 'flex', gap: 8 }}>
                    {contacto && <button type="button" className="btn btn-ghost" onClick={() => { if (window.confirm(`¿Eliminar a ${contacto.nombre}?`)) { onBorrar(); onClose(); } }} style={{ color: 'var(--expense)' }}><Trash2 size={15} aria-hidden="true" /> Eliminar</button>}
                    <button type="submit" className="btn btn-primary" style={{ flex: 1 }}>Guardar</button>
                </div>
            </form>
        </BottomSheet>
    );
};

export const ContactosProyecto = ({ proyecto, items, genericAdd, genericUpdate, genericDelete }) => {
    const contactos = items.filter(i => i.tipo === 'contacto').sort((a, b) => (a.nombre || '').localeCompare(b.nombre || '', 'es'));
    const [editando, setEditando] = useState(null); // null | 'nuevo' | contacto
    const accion = { width: 40, height: 40, borderRadius: 12, display: 'grid', placeItems: 'center', background: 'var(--surface-2)', color: 'var(--text-2)' };
    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <button type="button" className="btn btn-primary rise d2" onClick={() => setEditando('nuevo')} style={{ alignSelf: 'flex-start', display: 'inline-flex', alignItems: 'center', gap: 8 }}><UserPlus size={16} aria-hidden="true" /> Agregar contacto</button>
            {contactos.length === 0 && <p style={{ margin: 0, fontSize: 14, color: 'var(--text-3)', lineHeight: 1.5 }}>Guarda aquí a las personas del proyecto: el contador, quien diseña, el soporte de una plataforma…</p>}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 12 }}>
                {contactos.map((c, i) => {
                    const wa = waLink(c.telefono);
                    return (
                        <article key={c.id} className="card rise" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10, animationDelay: `${0.1 + i * 0.04}s` }}>
                            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
                                <span className="tile" style={{ width: 42, height: 42, borderRadius: 21, background: 'var(--primary-soft)', color: 'var(--primary)', fontWeight: 800, fontSize: 16 }}>{(c.nombre || '?').trim()[0]?.toUpperCase()}</span>
                                <div style={{ flex: 1, minWidth: 0 }}>
                                    <h3 style={{ margin: 0, fontSize: 15, fontWeight: 800 }}>{c.nombre}</h3>
                                    {c.rol && <span style={{ fontSize: 12.5, color: 'var(--text-3)' }}>{c.rol}</span>}
                                </div>
                                <button type="button" className="icon-btn" onClick={() => setEditando(c)} aria-label={`Editar ${c.nombre}`}><Edit2 size={15} aria-hidden="true" /></button>
                            </div>
                            {c.notas && <p style={{ margin: 0, fontSize: 13, color: 'var(--text-2)', lineHeight: 1.45, whiteSpace: 'pre-wrap' }}>{c.notas}</p>}
                            {(c.telefono || c.correo) && (
                                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                                    {c.telefono && <a href={`tel:${soloDigitos(c.telefono)}`} aria-label={`Llamar a ${c.nombre}`} style={accion}><Phone size={17} aria-hidden="true" /></a>}
                                    {wa && <a href={wa} target="_blank" rel="noopener noreferrer" aria-label={`WhatsApp a ${c.nombre}`} style={{ ...accion, color: 'var(--income)' }}><MessageCircle size={17} aria-hidden="true" /></a>}
                                    {c.correo && <a href={`mailto:${c.correo}`} aria-label={`Escribir a ${c.nombre}`} style={accion}><Mail size={17} aria-hidden="true" /></a>}
                                    <span style={{ fontSize: 12.5, color: 'var(--text-3)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{[c.telefono, c.correo].filter(Boolean).join(' · ')}</span>
                                </div>
                            )}
                        </article>
                    );
                })}
            </div>
            {editando && (
                <EditorContacto contacto={editando === 'nuevo' ? null : editando} onClose={() => setEditando(null)}
                    onGuardar={(datos) => (editando === 'nuevo'
                        ? genericAdd('proyecto_items', { proyectoId: proyecto.id, tipo: 'contacto', ...datos, createdAt: new Date().toISOString() })
                        : genericUpdate('proyecto_items', editando.id, datos))}
                    onBorrar={() => genericDelete('proyecto_items', editando.id)} />
            )}
        </div>
    );
};
