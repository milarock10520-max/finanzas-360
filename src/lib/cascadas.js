// Cascadas de datos de la app, como lógica pura (sin React ni Firestore).
//
// Replican lo que hace la app al borrar un movimiento o al aportar / quitar aportes, para
// que el servidor MCP (functions/api/mcp-movimientos.js) escriba exactamente lo mismo en un
// solo commit atómico. Cada función dice de qué parte de la app sale.
//
// Las escrituras devueltas tienen la forma de functions/lib/firestore.js:commit:
//   { tipo: 'actualizar' | 'borrar', coleccion, id, datos?, version? }
// `version` es el updateTime de la lectura (doc._version), para no pisar cambios concurrentes.

import { esPosicionInversion, aportesDe } from './inversiones.js';
import { indiceAporte } from './reglas.js';

const num = (v) => Number(v) || 0;
export const sumaAportes = (aportes) => aportes.reduce((a, x) => a + num(x.monto), 0);

// Inversión con su nueva lista de aportes: el monto siempre es la suma
// (App.jsx: agregarAporteInversion / quitarAporteInversion / borrarMovimiento).
export const conAportes = (aportes) => ({ aportes, monto: sumaAportes(aportes) });

// Cambios de una meta al quitarle el aporte que corresponde al movimiento `mov`
// (App.jsx: borrarMovimiento). El ahorro no baja de 0 y deja de estar completada si ya no llega.
export function revertirAporteMeta(meta, mov) {
    const lista = [...(meta.aportes || [])];
    const i = indiceAporte({ aportes: lista }, mov);
    if (i >= 0) lista.splice(i, 1);
    const ahorroActual = Math.max(num(meta.ahorroActual) - num(mov.monto), 0);
    const objetivo = num(meta.montoObjetivo);
    return { aportes: lista, ahorroActual, ...(meta.completada && objetivo > 0 && ahorroActual < objetivo ? { completada: false } : {}) };
}

// Cambios de una meta al sumarle un aporte (Metas.jsx: actualizarAhorro). `tx` es el id del
// movimiento "Ahorro → meta" cuando se descuenta del saldo (la app no lo guarda; aquí sí, para
// que quitar el aporte encuentre su movimiento sin adivinar por monto y fecha).
export function sumarAporteMeta(meta, { monto, fecha, tx = null }) {
    const ahorroActual = num(meta.ahorroActual) + monto;
    const objetivo = num(meta.montoObjetivo);
    return {
        ahorroActual,
        aportes: [...(meta.aportes || []), { monto, fecha, ...(tx ? { tx } : {}) }],
        ...(objetivo > 0 && ahorroActual >= objetivo ? { completada: true } : {}),
    };
}

// Cambios de una meta al quitarle el aporte en la posición `indice` (no existe en la app: es la
// operación inversa de sumarAporteMeta, con las mismas reglas que revertirAporteMeta).
export function quitarAporteMetaPorIndice(meta, indice) {
    const lista = [...(meta.aportes || [])];
    const [quitado] = lista.splice(indice, 1);
    const ahorroActual = Math.max(num(meta.ahorroActual) - num(quitado?.monto), 0);
    const objetivo = num(meta.montoObjetivo);
    return { aportes: lista, ahorroActual, ...(meta.completada && objetivo > 0 && ahorroActual < objetivo ? { completada: false } : {}) };
}

// Deuda tras deshacer un abono (no existe en la app: la app deja la deuda como estaba al borrar
// el gasto "Abono Deuda"). Lo pagado no baja de 0.
export const revertirAbonoDeuda = (deuda, monto) => ({ montoPagado: Math.max(num(deuda.montoPagado) - num(monto), 0) });

// Escrituras para borrar un movimiento y deshacer lo que arrastra (App.jsx: borrarMovimiento).
// `rel` trae lo que el servidor leyó (solo lo necesario):
//   hijosIngreso    transacciones con origenIngreso === mov.id (si mov es un ingreso)
//   hijosInversion  transacciones con inversionId === mov.id (si mov es una inversión)
//   metasInversion  metas con inversionId === mov.id (si mov es una inversión)
//   padres          Map id -> inversión padre de los gastos hijos implicados
//   posiciones      inversiones que podrían tener aportes en pesos de este ingreso (sin gasto hijo)
//   metaDe          (aporte) -> meta a la que se devuelve ese aporte de ahorro, o null
export function planBorrarMovimiento(mov, rel = {}) {
    const { hijosIngreso = [], hijosInversion = [], metasInversion = [], padres = new Map(), posiciones = [], metaDe = () => null } = rel;
    const id = mov.id;
    const escrituras = [];
    const borrados = new Set();
    const borrar = (t) => {
        if (borrados.has(t.id)) return;
        borrados.add(t.id);
        escrituras.push({ tipo: 'borrar', coleccion: 'transacciones', id: t.id, version: t._version });
    };
    const aportes = mov.tipo === 'ingreso' ? hijosIngreso.filter(t => t.esAhorro && t.origenIngreso === id) : mov.esAhorro ? [mov] : [];
    // Aportes que sus reglas hicieron a inversiones vinculadas.
    const aportesInv = mov.tipo === 'ingreso' ? hijosIngreso.filter(t => t.inversionId && t.origenIngreso === id) : [];
    // Inversión: se van con ella sus gastos en pesos hijos y se desvincula su meta.
    if (esPosicionInversion(mov)) {
        hijosInversion.filter(t => t.inversionId === id).forEach(borrar);
        metasInversion.filter(m => m.inversionId === id).forEach(m => escrituras.push({ tipo: 'actualizar', coleccion: 'metas', id: m.id, datos: { inversionId: null }, version: m._version }));
    }
    // Gasto en pesos de un aporte a una inversión: se quita también ese aporte de la inversión.
    const hijos = mov.inversionId ? [mov] : aportesInv;
    const nuevos = new Map();
    const version = new Map();
    hijos.forEach(h => {
        const original = padres.get(h.inversionId);
        const padre = nuevos.get(h.inversionId) || original;
        if (!padre) return; // como la app: sin padre no se toca el hijo
        if (original) version.set(original.id, original._version);
        nuevos.set(padre.id, { ...padre, aportes: aportesDe(padre).filter(a => a.id !== h.aporteId) });
        if (h.id !== id) borrar(h);
    });
    // Aportes en pesos que no crearon gasto hijo (la inversión ya descuenta el saldo).
    if (mov.tipo === 'ingreso') {
        posiciones.filter(t => esPosicionInversion(t) && (t.aportes || []).some(a => a.origenIngreso === id && !a.txId)).forEach(inv => {
            const base0 = nuevos.get(inv.id) || { ...inv, aportes: aportesDe(inv) };
            if (!version.has(inv.id)) version.set(inv.id, inv._version);
            nuevos.set(inv.id, { ...base0, aportes: base0.aportes.filter(a => !(a.origenIngreso === id && !a.txId)) });
        });
    }
    nuevos.forEach(pd => { if (pd.aportes.length) escrituras.push({ tipo: 'actualizar', coleccion: 'transacciones', id: pd.id, datos: conAportes(pd.aportes), version: version.get(pd.id) }); });
    // Aportes de ahorro: vuelven a su meta.
    const metas = new Map();
    aportes.forEach(a => {
        const original = metaDe(a);
        if (!original) return;
        const actual = metas.get(original.id)?.meta || original;
        metas.set(original.id, { meta: { ...actual, ...revertirAporteMeta(actual, a) }, version: original._version });
    });
    metas.forEach(({ meta: m, version: v }, mid) => escrituras.push({ tipo: 'actualizar', coleccion: 'metas', id: mid, datos: { aportes: m.aportes, ahorroActual: m.ahorroActual, ...(m.completada === false ? { completada: false } : {}) }, version: v }));
    aportes.filter(a => a.id !== id).forEach(borrar);
    borrar(mov);
    return escrituras;
}
