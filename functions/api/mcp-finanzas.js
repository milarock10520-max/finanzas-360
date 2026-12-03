// Herramientas de ESCRITURA de finanzas del conector MCP: movimientos (con sus cascadas),
// transferencias, inversiones, activos, deudas, cuentas y aportes a metas.
//
// La app es la fuente de verdad: cada herramienta escribe los mismos campos que la pantalla
// correspondiente y, cuando toca varios documentos, lo hace en un solo commit atómico
// (functions/lib/firestore.js:commit) con la lógica pura de src/lib/cascadas.js.
// Nunca se lee una colección entera: solo documentos sueltos y consultas por igualdad
// con límite; si una cascada llega al límite se rechaza antes de escribir nada.

import { idAutomatico } from '../lib/firestore.js';
import { esPosicionInversion, aportesDe, nuevoIdAporte } from '../../src/lib/inversiones.js';
import { indiceAporte } from '../../src/lib/reglas.js';
import { saldoDeuda } from '../../src/lib/deudas.js';
import { TIPOS_INVERSION } from '../../src/lib/finanzas.js';
import { planBorrarMovimiento, conAportes, revertirAbonoDeuda, sumarAporteMeta, quitarAporteMetaPorIndice } from '../../src/lib/cascadas.js';
import {
    hoyKey, ahoraISO, sinTilde, pesos, falla, MAX, dado, texto, textoOVacio, monto, cantidad, fecha, fechaOVacia,
    entero, decimal, booleano, enumerado, id, idValido, leerExistente, resolverPorNombre,
    obj, P, ESCRIBIR, EDITAR, BORRAR, REVERTIR, herramienta, tambienDe,
} from '../lib/mcp-comun.js';

const num = (v) => Number(v) || 0;
const LIMITE = 50; // documentos ligados que se aceptan por consulta

// Todos los documentos ligados por `campo` (máximo LIMITE - 1: si llega al límite podría haber más).
async function ligados(db, coleccion, campo, valor, que) {
    const lista = await db.consultar(coleccion, campo, valor, LIMITE);
    if (lista.length >= LIMITE) falla(`Hay demasiados ${que} ligados para hacer esto de forma segura aquí; no se cambió nada. Hazlo desde la app.`);
    return lista;
}

// --- Clasificación de movimientos ---
const CATEGORIAS_SISTEMA = ['pago de deudas', 'ahorro metas', 'aporte inversion'];
const esCategoriaSistema = (c) => CATEGORIAS_SISTEMA.includes(sinTilde(c));
const RE_ABONO = /^abono deuda\s*:?\s*(.*)$/i;
const esAbonoDeuda = (t) => !!t.deudaId || RE_ABONO.test(String(t.concepto || '').trim()) || sinTilde(t.categoria) === 'pago de deudas';

export function claseMovimiento(t) {
    if (t.tipo === 'transferencia') return 'transferencia';
    if (esPosicionInversion(t)) return 'inversion';
    if (t.inversionId) return 'aporte_inversion';
    if (t.esAhorro) return 'aporte_meta';
    if (t.tipo === 'gasto' && esAbonoDeuda(t)) return 'abono_deuda';
    if (['gasto', 'ingreso'].includes(t.tipo)) return 'simple';
    return 'desconocido';
}

const categoriaMovimiento = (v) => {
    const c = texto(v, 'categoria', MAX.categoria);
    if (esCategoriaSistema(c)) falla(`La categoría "${c}" la maneja la app: para abonos usa abonar_deuda, para ahorro aportar_meta y para inversiones agregar_aporte_inversion.`);
    return c;
};

const resumenMovimiento = (t) => ({
    id: t.id, tipo: t.tipo, monto: t.monto, categoria: t.categoria ?? null, concepto: t.concepto ?? null, fecha: t.fecha ?? null,
    ...(t.tipo === 'transferencia' ? { origenId: t.origenId ?? null, destinoId: t.destinoId ?? null } : { cuentaId: t.cuentaId ?? null }),
    ...(t.presupuestoId ? { presupuestoId: t.presupuestoId } : {}),
});

const PLURAL = { transacciones: ['movimiento', 'movimientos'], metas: ['meta', 'metas'], deudas: ['deuda', 'deudas'], presupuesto: ['ítem del presupuesto', 'ítems del presupuesto'] };
function contarTambien(tambien) {
    const grupos = {};
    tambien.forEach(t => { const k = `${t.coleccion}|${t.accion}`; grupos[k] = (grupos[k] || 0) + 1; });
    return Object.entries(grupos).map(([k, n]) => {
        const [col, accion] = k.split('|');
        const [uno, varios] = PLURAL[col] || [col, col];
        return `${n} ${n === 1 ? uno : varios} ${accion}${n === 1 ? '' : 's'}`;
    }).join(', ');
}

// --- Deuda de un abono ---
// Por deudaId (abonos hechos aquí); si no, por el nombre en "Abono Deuda: X" (como los crea la app).
// Devuelve { deuda } (null si la deuda ya no existe) o { error } si no se puede saber cuál es.
async function deudaDeAbono(db, t) {
    if (t.deudaId) {
        if (!idValido(t.deudaId)) return { error: 'el enlace a su deuda no es válido' };
        return { deuda: await db.leer('deudas', t.deudaId) };
    }
    const m = String(t.concepto || '').trim().match(RE_ABONO);
    const nombre = m ? m[1].trim() : '';
    if (!nombre) return { error: 'el movimiento no dice a qué deuda corresponde' };
    const lista = await db.consultar('deudas', 'nombre', nombre, 2);
    if (lista.length === 1) return { deuda: lista[0] };
    return { error: lista.length ? `hay varias deudas llamadas "${nombre}"` : `no existe una deuda llamada "${nombre}" (quizá la borraron o le cambiaron el nombre)` };
}

// --- Meta de un aporte de ahorro (App.jsx: borrarMovimiento) ---
// Por metaId; si no existe, por el nombre en "Ahorro → X". Si hay varias con ese nombre no se adivina.
async function metaDeAporte(db, a, cache = new Map()) {
    if (idValido(a.metaId)) {
        if (!cache.has(a.metaId)) cache.set(a.metaId, await db.leer('metas', a.metaId));
        if (cache.get(a.metaId)) return cache.get(a.metaId);
    }
    const prefijo = 'Ahorro → ';
    const concepto = String(a.concepto || '');
    if (!concepto.startsWith(prefijo)) return null;
    const nombre = concepto.slice(prefijo.length);
    const clave = `nombre:${nombre}`;
    if (!cache.has(clave)) {
        const lista = await db.consultar('metas', 'nombre', nombre, 2);
        if (lista.length > 1) falla(`No sé a cuál de las metas llamadas "${nombre}" devolver el aporte; no se cambió nada. Hazlo desde la app.`);
        cache.set(clave, lista[0] || null);
    }
    return cache.get(clave);
}

// Lee lo que arrastra borrar `mov` y devuelve las escrituras del commit (App.jsx: borrarMovimiento
// + deshacer el abono a la deuda, que la app no hace).
async function planificarBorrado(db, mov, { sinAjustarDeuda = false } = {}) {
    const rel = { padres: new Map() };
    const avisos = [];
    if (mov.tipo === 'ingreso') {
        rel.hijosIngreso = await ligados(db, 'transacciones', 'origenIngreso', mov.id, 'aportes de ahorro');
        // Aportes en pesos que una regla hizo a una inversión sin gasto hijo: solo si el ingreso activó reglas.
        if (Array.isArray(mov.reglasProcesadas) && mov.reglasProcesadas.length) {
            const porId = new Map();
            (await ligados(db, 'transacciones', 'esInversion', true, 'movimientos de inversión')).forEach(t => porId.set(t.id, t));
            (await ligados(db, 'transacciones', 'categoria', 'Aporte Inversión', 'movimientos de inversión')).forEach(t => porId.set(t.id, t));
            rel.posiciones = [...porId.values()];
        }
    }
    if (esPosicionInversion(mov)) {
        rel.hijosInversion = await ligados(db, 'transacciones', 'inversionId', mov.id, 'aportes de esta inversión');
        rel.metasInversion = await ligados(db, 'metas', 'inversionId', mov.id, 'metas vinculadas');
    }
    const hijos = mov.inversionId ? [mov] : (rel.hijosIngreso || []).filter(t => t.inversionId && t.origenIngreso === mov.id);
    for (const h of hijos) {
        if (rel.padres.has(h.inversionId) || !idValido(h.inversionId)) continue;
        const padre = (rel.posiciones || []).find(p => p.id === h.inversionId) || await db.leer('transacciones', h.inversionId);
        if (padre) rel.padres.set(padre.id, padre);
    }
    const aportes = mov.tipo === 'ingreso' ? (rel.hijosIngreso || []).filter(t => t.esAhorro && t.origenIngreso === mov.id) : mov.esAhorro ? [mov] : [];
    const metas = new Map();
    const cache = new Map();
    for (const a of aportes) metas.set(a.id, await metaDeAporte(db, a, cache));
    rel.metaDe = (a) => metas.get(a.id) || null;
    const escrituras = planBorrarMovimiento(mov, rel);
    if (claseMovimiento(mov) === 'abono_deuda' && !sinAjustarDeuda) {
        const r = await deudaDeAbono(db, mov);
        if (r.error) falla(`No puedo saber a qué deuda devolver este abono: ${r.error}. No se cambió nada. Si quieres borrar solo el movimiento sin tocar ninguna deuda, repite con sin_ajustar_deuda: true.`);
        if (r.deuda) escrituras.push({ tipo: 'actualizar', coleccion: 'deudas', id: r.deuda.id, datos: revertirAbonoDeuda(r.deuda, mov.monto), version: r.deuda._version });
        else avisos.push('La deuda de este abono ya no existe: solo se borró el movimiento.');
    }
    return { escrituras, avisos };
}

// Lo que pasa con lo ligado al borrar, para la descripción de la herramienta.
const CASCADA = 'Arrastra lo mismo que la app: un ingreso se lleva los aportes de ahorro e inversión que le apartaron sus reglas; un aporte a meta devuelve el monto a la meta; una inversión se lleva sus pagos en pesos y se desvincula de sus metas; el pago en pesos de un aporte quita ese aporte de su inversión; un abono a deuda resta ese monto de lo pagado.';

const cuentaOpcional = async (db, v) => (v === '' || v === null ? null : (await resolverPorNombre(db, 'cuentas', v, 'cuenta')).id);

// --- Inversiones ---
const BOLSA = ['Acciones / Bolsa', 'Criptomonedas'];
const RENTA = ['Fondo de Emergencia', 'CDT / Renta Fija'];
const RE_TICKER = /^[A-Z0-9.^=-]{1,20}$/;
const ticker = (v) => {
    const s = texto(v, 'ticker', MAX.ticker).toUpperCase();
    if (!RE_TICKER.test(s)) falla('ticker inválido (p. ej. SPY, BTC-USD).');
    return s;
};
const tasaInteres = (v) => decimal(v, 'tasa_interes', 0.01, 100);
async function leerInversion(db, valorId) {
    const inv = await leerExistente(db, 'transacciones', valorId, 'una inversión');
    if (!esPosicionInversion(inv)) falla('Ese movimiento no es una inversión. Usa el id que devuelve la herramienta inversiones.');
    return inv;
}
const resumenInversion = (inv) => ({
    id: inv.id, nombre: inv.concepto ?? null, tipo: inv.subTipo ?? null, moneda: inv.moneda || 'COP', depositado: num(inv.monto),
    utilidad: num(inv.utilidad), valor_actual: Math.round((num(inv.monto) + num(inv.utilidad)) * 100) / 100, descuenta_saldo: inv.afectaBalance !== false,
    aportes: aportesDe(inv).map(a => ({ id: a.id, monto: num(a.monto), fecha: a.fecha ?? null, ...(a.txId ? { pago_en_pesos: a.cop ?? null } : {}) })),
});

// --- Cuentas ---
const TIPOS_CUENTA = ['efectivo', 'debito', 'ahorros', 'credito'];
async function nombreCuentaLibre(db, nombre, propioId = null) {
    const otras = (await db.consultar('cuentas', 'nombre', nombre, 2)).filter(c => c.id !== propioId);
    if (otras.length) falla(`Ya existe una cuenta llamada "${nombre}". Usa otro nombre (los nombres sirven para identificar la cuenta).`);
}

// --- Metas ---
async function leerMetaFinanciera(db, valorId) {
    const meta = await leerExistente(db, 'metas', valorId, 'una meta');
    if (meta.tipo === 'personal') falla('Esa es una meta personal: no lleva ahorro ni aportes.');
    if (meta.inversionId) falla(`Esta meta está vinculada a una inversión: su ahorro es el valor de esa inversión. Aporta o quita aportes en la inversión (id ${meta.inversionId}) con agregar_aporte_inversion o quitar_aporte_inversion.`);
    return meta;
}

export const HERRAMIENTAS_FINANZAS = [
    // --- Movimientos ---
    herramienta('registrar_movimiento', 'Registrar gasto o ingreso',
        'Registra un gasto o un ingreso en pesos colombianos (COP). Si es el pago de un ítem del presupuesto, pasa presupuesto_id (lo marca pagado este mes o lo enlaza si es por abonos). Para abonos a deudas usa abonar_deuda; para ahorro, aportar_meta; para inversiones, agregar_aporte_inversion; para pasar plata entre cuentas, registrar_transferencia.',
        obj({
            tipo: { type: 'string', enum: ['gasto', 'ingreso'] },
            monto: { type: 'number', description: 'Monto en COP, mayor que 0.' },
            categoria: { type: 'string', description: 'Categoría, p. ej. Mercado, Transporte, Salario.' },
            concepto: { type: 'string', description: 'Descripción corta. Por defecto, la categoría.' },
            fecha: P.fecha('Fecha del movimiento; por defecto hoy (hora de Colombia).'),
            cuenta: { type: 'string', description: 'Id o nombre exacto de la cuenta (opcional).' },
            presupuesto_id: { type: 'string', description: 'Id del ítem del presupuesto que se paga (solo gastos).' },
        }, ['tipo', 'monto', 'categoria']), ESCRIBIR,
        async (db, a) => {
            const tipo = enumerado(a.tipo, 'tipo', ['gasto', 'ingreso']);
            const valor = monto(a.monto);
            const categoria = categoriaMovimiento(a.categoria);
            const concepto = dado(a.concepto) && a.concepto !== '' ? texto(a.concepto, 'concepto', MAX.concepto) : categoria;
            const f = dado(a.fecha) ? fecha(a.fecha) : hoyKey();
            const cuenta = dado(a.cuenta) && a.cuenta !== '' ? await resolverPorNombre(db, 'cuentas', a.cuenta, 'cuenta') : null;
            let item = null;
            if (dado(a.presupuesto_id)) {
                if (tipo !== 'gasto') falla('presupuesto_id solo aplica a gastos.');
                item = await leerExistente(db, 'presupuesto', a.presupuesto_id, 'un ítem del presupuesto');
            }
            // Como la app: un ítem por abonos enlaza el gasto (presupuestoId); uno normal se marca pagado este mes.
            const datos = { tipo, monto: valor, concepto, categoria, fecha: f, cuentaId: cuenta ? cuenta.id : null, ...(item?.porAbonos ? { presupuestoId: item.id } : {}), origen: 'mcp', createdAt: ahoraISO() };
            const extra = {};
            let nuevo;
            if (item && !item.porAbonos) {
                // Gasto y "pagado este mes" en el mismo commit: o quedan los dos o ninguno.
                nuevo = idAutomatico();
                const escrituras = [
                    { tipo: 'crear', coleccion: 'transacciones', id: nuevo, datos },
                    { tipo: 'actualizar', coleccion: 'presupuesto', id: item.id, datos: { lastPaid: hoyKey().slice(0, 7) } },
                ];
                await db.commit(escrituras);
                extra.presupuesto = { id: item.id, concepto: item.concepto, pagado_este_mes: true };
                extra.tambien = tambienDe(escrituras, { coleccion: 'transacciones', id: nuevo });
            } else {
                nuevo = await db.crear('transacciones', datos);
            }
            return { mensaje: `${tipo === 'gasto' ? 'Gasto' : 'Ingreso'} registrado: ${pesos(valor)} en ${categoria} (${f}).${extra.presupuesto ? ` Marcado como pagado este mes: ${item.concepto}.` : ''}`, datos: { movimiento: { id: nuevo, ...datos }, ...extra } };
        }),
    herramienta('editar_movimiento', 'Editar movimiento',
        'Cambia concepto, fecha o cuenta de cualquier movimiento (cuenta "" lo deja sin cuenta). La categoría solo en gastos e ingresos normales. El monto también; si el movimiento es un abono a deuda o un aporte a meta, ajusta la deuda o la meta en el mismo paso. El monto de una inversión o de su pago en pesos se cambia con sus aportes.',
        obj({
            id: P.id('del movimiento'),
            monto: { type: 'number', description: 'Nuevo monto en COP.' },
            categoria: { type: 'string' },
            concepto: { type: 'string' },
            fecha: P.fecha('Nueva fecha'),
            cuenta: { type: 'string', description: 'Id o nombre exacto de la cuenta, o "" para dejarlo sin cuenta.' },
        }, ['id']), EDITAR,
        async (db, a) => {
            const t = await leerExistente(db, 'transacciones', a.id, 'un movimiento');
            const clase = claseMovimiento(t);
            if (clase === 'desconocido') falla('Este movimiento tiene un tipo que no se puede editar aquí. Hazlo desde la app.');
            const cambios = {};
            if (dado(a.categoria)) {
                if (clase !== 'simple') falla(`La categoría de este movimiento (${t.categoria || 'sin categoría'}) la maneja la app y no se cambia. Los demás campos sí.`);
                cambios.categoria = categoriaMovimiento(a.categoria);
            }
            if (dado(a.concepto)) {
                cambios.concepto = texto(a.concepto, 'concepto', MAX.concepto);
                // Un abono antiguo se reconoce por "Abono Deuda: <nombre>": antes de cambiar ese texto se guarda
                // el enlace a su deuda (deudaId) para no perderlo. Si no se puede identificar, queda como en la app.
                if (clase === 'abono_deuda' && !t.deudaId) { const r = await deudaDeAbono(db, t); if (r.deuda) cambios.deudaId = r.deuda.id; }
            }
            if (dado(a.fecha)) cambios.fecha = fecha(a.fecha);
            if (a.cuenta !== undefined) {
                if (clase === 'transferencia') falla('En una transferencia las cuentas no se cambian: bórrala y regístrala de nuevo con registrar_transferencia.');
                cambios.cuentaId = await cuentaOpcional(db, a.cuenta);
            }
            const ligadas = [];
            if (dado(a.monto)) {
                const nuevo = monto(a.monto);
                if (clase === 'inversion') falla('El monto de una inversión es la suma de sus aportes: usa agregar_aporte_inversion o quitar_aporte_inversion. Los demás campos sí se pueden cambiar.');
                if (clase === 'aporte_inversion') falla('Este es el pago en pesos de un aporte a una inversión: para cambiar el monto, quita el aporte con quitar_aporte_inversion y agrégalo de nuevo. Los demás campos sí se pueden cambiar.');
                cambios.monto = nuevo;
                const delta = nuevo - num(t.monto);
                if (clase === 'abono_deuda' && delta !== 0) {
                    const r = await deudaDeAbono(db, t);
                    if (r.error) falla(`No se puede cambiar el monto: ${r.error}, así que no sé qué deuda ajustar. Los demás campos sí se pueden cambiar.`);
                    if (r.deuda) ligadas.push({ tipo: 'actualizar', coleccion: 'deudas', id: r.deuda.id, datos: { montoPagado: Math.max(num(r.deuda.montoPagado) + delta, 0) }, version: r.deuda._version });
                }
            }
            // Aporte a meta: el aporte de la meta sigue al movimiento (monto y, si no está enlazado por id, fecha).
            const delta = cambios.monto !== undefined ? cambios.monto - num(t.monto) : 0;
            const nuevaFecha = cambios.fecha && cambios.fecha !== t.fecha ? cambios.fecha : null;
            if (clase === 'aporte_meta' && (delta !== 0 || nuevaFecha)) {
                const meta = await metaDeAporte(db, t);
                if (meta) {
                    const lista = [...(meta.aportes || [])];
                    const i = indiceAporte({ aportes: lista }, t);
                    if (i >= 0) lista[i] = { ...lista[i], ...(delta !== 0 ? { monto: cambios.monto } : {}), ...(nuevaFecha && !lista[i].tx ? { fecha: nuevaFecha } : {}) };
                    const ahorroActual = Math.max(num(meta.ahorroActual) + delta, 0);
                    const objetivo = num(meta.montoObjetivo);
                    const completada = delta > 0 && objetivo > 0 && ahorroActual >= objetivo ? true : delta < 0 && meta.completada && objetivo > 0 && ahorroActual < objetivo ? false : undefined;
                    ligadas.push({ tipo: 'actualizar', coleccion: 'metas', id: meta.id, datos: { aportes: lista, ahorroActual, ...(completada !== undefined ? { completada } : {}) }, version: meta._version });
                }
            }
            if (!Object.keys(cambios).length) falla('No indicaste ningún cambio (monto, categoria, concepto, fecha o cuenta).');
            if (!ligadas.length) {
                const doc = await db.actualizar('transacciones', t.id, cambios);
                return { mensaje: 'Movimiento actualizado.', datos: { movimiento: resumenMovimiento(doc), tambien: [] } };
            }
            const escrituras = [{ tipo: 'actualizar', coleccion: 'transacciones', id: t.id, datos: cambios, version: t._version }, ...ligadas];
            await db.commit(escrituras);
            const tambien = tambienDe(escrituras, { coleccion: 'transacciones', id: t.id });
            return { mensaje: `Movimiento actualizado. También: ${contarTambien(tambien)}.`, datos: { movimiento: resumenMovimiento({ ...t, ...cambios }), tambien } };
        }),
    herramienta('borrar_movimiento', 'Borrar movimiento',
        `Borra un movimiento y deshace lo que arrastró, todo o nada. ${CASCADA}`,
        obj({
            id: P.id('del movimiento'),
            sin_ajustar_deuda: { type: 'boolean', description: 'Solo abonos a deudas: true borra el movimiento sin tocar ninguna deuda (úsalo solo si la deuda ya no existe o el usuario lo pide).' },
        }, ['id']), BORRAR,
        async (db, a) => {
            const t = await leerExistente(db, 'transacciones', a.id, 'un movimiento');
            if (claseMovimiento(t) === 'desconocido') falla('Este movimiento tiene un tipo que no se puede borrar aquí. Hazlo desde la app.');
            const sinAjustarDeuda = dado(a.sin_ajustar_deuda) ? booleano(a.sin_ajustar_deuda, 'sin_ajustar_deuda') : false;
            if (sinAjustarDeuda && claseMovimiento(t) !== 'abono_deuda') falla('sin_ajustar_deuda solo aplica a abonos a deudas.');
            const { escrituras, avisos } = await planificarBorrado(db, t, { sinAjustarDeuda });
            await db.commit(escrituras);
            const tambien = tambienDe(escrituras, { coleccion: 'transacciones', id: t.id });
            const base = t.tipo === 'transferencia' ? `Transferencia borrada: ${pesos(t.monto)} (${t.fecha || 'sin fecha'})` : `Movimiento borrado: ${pesos(t.monto)} en ${t.categoria || 'sin categoría'} (${t.fecha || 'sin fecha'})`;
            return { mensaje: `${base}.${tambien.length ? ` También: ${contarTambien(tambien)}.` : ''}${avisos.length ? ` ${avisos.join(' ')}` : ''}`, datos: { borrado: resumenMovimiento(t), tambien, ...(avisos.length ? { avisos } : {}) } };
        }),
    herramienta('registrar_transferencia', 'Registrar transferencia',
        'Pasa plata de una cuenta a otra (o paga una tarjeta de crédito): no es gasto ni ingreso, solo mueve saldo entre cuentas. El origen no puede ser una tarjeta de crédito.',
        obj({
            origen: { type: 'string', description: 'Id o nombre exacto de la cuenta de donde sale.' },
            destino: { type: 'string', description: 'Id o nombre exacto de la cuenta a donde llega.' },
            monto: { type: 'number', description: 'Monto en COP.' },
            fecha: P.fecha('Por defecto hoy:'),
            concepto: { type: 'string', description: 'Por defecto "Transferencia" o "Pago <tarjeta>".' },
        }, ['origen', 'destino', 'monto']), ESCRIBIR,
        async (db, a) => {
            const valor = monto(a.monto);
            const f = dado(a.fecha) ? fecha(a.fecha) : hoyKey();
            const conceptoDado = dado(a.concepto) && a.concepto !== '' ? texto(a.concepto, 'concepto', MAX.concepto) : null;
            const origen = await resolverPorNombre(db, 'cuentas', a.origen, 'cuenta');
            const destino = await resolverPorNombre(db, 'cuentas', a.destino, 'cuenta');
            if (origen.id === destino.id) falla('La cuenta de origen y la de destino deben ser distintas.');
            if (origen.tipo === 'credito') falla('Una tarjeta de crédito no puede ser la cuenta de origen (como en la app).');
            // Cuentas.jsx: SheetTransferencia
            const datos = { origenId: origen.id, destinoId: destino.id, monto: valor, fecha: f, concepto: conceptoDado || (destino.tipo === 'credito' ? `Pago ${destino.nombre}` : 'Transferencia'), tipo: 'transferencia', origen: 'mcp', createdAt: ahoraISO() };
            const nuevo = await db.crear('transacciones', datos);
            return { mensaje: `Transferencia registrada: ${pesos(valor)} de ${origen.nombre} a ${destino.nombre} (${f}).`, datos: { transferencia: { id: nuevo, ...datos } } };
        }),

    // --- Inversiones ---
    herramienta('crear_inversion', 'Crear inversión',
        `Crea una inversión con su primer aporte (monto). Tipos: ${TIPOS_INVERSION.join(', ')}. En COP descuenta del saldo salvo afecta_saldo false (solo patrimonio); en USD (solo bolsa o cripto) nunca descuenta. Renta fija y fondo de emergencia llevan tasa_interes (E.A., por defecto 9); bolsa y cripto, ticker.`,
        obj({
            nombre: { type: 'string', description: 'Máximo 120 caracteres.' },
            tipo: { type: 'string', enum: TIPOS_INVERSION },
            monto: { type: 'number', description: 'Primer aporte, en la moneda de la inversión.' },
            moneda: { type: 'string', enum: ['COP', 'USD'], description: 'Por defecto COP.' },
            afecta_saldo: { type: 'boolean', description: 'Solo COP: true (por defecto) descuenta del saldo; false = solo patrimonio.' },
            tasa_interes: { type: 'number', description: '% efectivo anual (renta fija / fondo de emergencia).' },
            ticker: { type: 'string', description: 'Símbolo, p. ej. SPY o BTC-USD (bolsa / cripto).' },
            fecha: P.fecha('Fecha del primer aporte; por defecto hoy:'),
        }, ['nombre', 'tipo', 'monto']), ESCRIBIR,
        async (db, a) => {
            const nombre = texto(a.nombre, 'nombre', MAX.nombre);
            const tipo = enumerado(a.tipo, 'tipo', TIPOS_INVERSION);
            const valor = monto(a.monto);
            const moneda = dado(a.moneda) ? enumerado(a.moneda, 'moneda', ['COP', 'USD']) : 'COP';
            if (moneda === 'USD' && !BOLSA.includes(tipo)) falla('Solo las inversiones de Acciones / Bolsa o Criptomonedas pueden ser en USD.');
            let afecta = dado(a.afecta_saldo) ? booleano(a.afecta_saldo, 'afecta_saldo') : true;
            if (moneda === 'USD') {
                if (a.afecta_saldo === true) falla('Las inversiones en USD no descuentan del saldo en pesos (son solo patrimonio).');
                afecta = false;
            }
            if (dado(a.tasa_interes) && !RENTA.includes(tipo)) falla('tasa_interes solo aplica a CDT / Renta Fija y Fondo de Emergencia.');
            if (dado(a.ticker) && !BOLSA.includes(tipo)) falla('ticker solo aplica a Acciones / Bolsa y Criptomonedas.');
            if (BOLSA.includes(tipo) && !dado(a.ticker)) falla('Para Acciones / Bolsa o Criptomonedas indica el ticker (p. ej. SPY, BTC-USD).');
            // Inversiones.jsx: registrarInversion
            const datos = {
                tipo: afecta ? 'gasto' : 'inversion_patrimonio', esInversion: true, afectaBalance: afecta, moneda, monto: valor,
                concepto: nombre, categoria: 'Aporte Inversión', subTipo: tipo, fecha: dado(a.fecha) ? fecha(a.fecha) : hoyKey(),
                createdAt: ahoraISO(), utilidad: 0,
                ...(RENTA.includes(tipo) ? { tasaInteres: dado(a.tasa_interes) ? tasaInteres(a.tasa_interes) : 9 } : {}),
                ...(BOLSA.includes(tipo) ? { ticker: ticker(a.ticker) } : {}),
                origen: 'mcp',
            };
            const nuevo = await db.crear('transacciones', datos);
            return { mensaje: `Inversión creada: ${nombre} (${tipo}) con ${moneda === 'USD' ? `US$${valor}` : pesos(valor)}${afecta ? ', descontada del saldo' : ', solo patrimonio'}.`, datos: { inversion: { id: nuevo, ...datos } } };
        }),
    herramienta('actualizar_inversion', 'Actualizar inversión',
        'Cambia nombre, tipo, tasa, ticker o si descuenta del saldo; fija el valor actual (queda manual) o suma/resta utilidad; valor_automatico true vuelve al cálculo automático. Los aportes se cambian con agregar_aporte_inversion y quitar_aporte_inversion.',
        obj({
            id: P.id('de la inversión'),
            nombre: { type: 'string' },
            tipo: { type: 'string', enum: TIPOS_INVERSION },
            tasa_interes: { type: 'number', description: '% efectivo anual (renta fija / fondo de emergencia).' },
            ticker: { type: 'string' },
            afecta_saldo: { type: 'boolean', description: 'Solo COP.' },
            valor_actual: { type: 'number', description: 'Valor actual total en la moneda de la inversión; la utilidad se recalcula.' },
            sumar_utilidad: { type: 'number', description: 'Utilidad a sumar (negativa para restar).' },
            valor_automatico: { type: 'boolean', description: 'true: deja de usar el valor manual.' },
        }, ['id']), EDITAR,
        async (db, a) => {
            const inv = await leerInversion(db, a.id);
            const cambios = {};
            const tipoFinal = dado(a.tipo) ? enumerado(a.tipo, 'tipo', TIPOS_INVERSION) : inv.subTipo;
            const usd = inv.moneda === 'USD';
            if (dado(a.nombre)) cambios.concepto = texto(a.nombre, 'nombre', MAX.nombre);
            if (dado(a.tipo)) {
                if (usd && !BOLSA.includes(tipoFinal)) falla('Una inversión en USD solo puede ser de Acciones / Bolsa o Criptomonedas.');
                cambios.subTipo = tipoFinal;
                if (RENTA.includes(tipoFinal) && !dado(a.tasa_interes) && !inv.tasaInteres) cambios.tasaInteres = 9;
                if (BOLSA.includes(tipoFinal) && !dado(a.ticker) && !inv.ticker) falla('Para Acciones / Bolsa o Criptomonedas indica también el ticker.');
            }
            if (dado(a.tasa_interes)) { if (!RENTA.includes(tipoFinal)) falla('tasa_interes solo aplica a CDT / Renta Fija y Fondo de Emergencia.'); cambios.tasaInteres = tasaInteres(a.tasa_interes); }
            if (dado(a.ticker)) { if (!BOLSA.includes(tipoFinal)) falla('ticker solo aplica a Acciones / Bolsa y Criptomonedas.'); cambios.ticker = ticker(a.ticker); }
            if (dado(a.afecta_saldo)) {
                const afecta = booleano(a.afecta_saldo, 'afecta_saldo');
                if (usd && afecta) falla('Las inversiones en USD no descuentan del saldo en pesos.');
                // Inversiones.jsx: toggleBalance
                cambios.afectaBalance = afecta; cambios.tipo = afecta ? 'gasto' : 'inversion_patrimonio';
            }
            if (dado(a.valor_actual) && dado(a.sumar_utilidad)) falla('Usa valor_actual o sumar_utilidad, no los dos.');
            if (dado(a.valor_actual)) {
                if (dado(a.valor_automatico)) falla('valor_actual deja el valor manual: no lo combines con valor_automatico.');
                // Inversiones.jsx: handleEditValor
                cambios.utilidad = Math.round((cantidad(a.valor_actual, 'valor_actual') - num(inv.monto)) * 100) / 100; cambios.valorManual = true;
            }
            if (dado(a.sumar_utilidad)) {
                const x = cantidad(a.sumar_utilidad, 'sumar_utilidad', { negativo: true });
                if (x === 0) falla('sumar_utilidad no puede ser 0.');
                cambios.utilidad = Math.round((num(inv.utilidad) + x) * 100) / 100; // Inversiones.jsx: registrarUtilidad
            }
            if (dado(a.valor_automatico)) {
                if (!booleano(a.valor_automatico, 'valor_automatico')) falla('valor_automatico solo admite true; para fijar un valor usa valor_actual.');
                cambios.valorManual = false; // Inversiones.jsx: handleReactivarAuto
            }
            if (!Object.keys(cambios).length) falla('No indicaste ningún cambio.');
            const doc = await db.actualizar('transacciones', inv.id, cambios);
            return { mensaje: 'Inversión actualizada.', datos: { inversion: resumenInversion(doc) } };
        }),
    herramienta('agregar_aporte_inversion', 'Aportar a inversión',
        'Agrega un aporte a una inversión (en su moneda) y actualiza su monto. En COP el saldo lo descuenta la propia inversión si afecta saldo. En USD, descontar_del_saldo true crea además el gasto en pesos con la tasa que indiques (tasa obligatoria en ese caso).',
        obj({
            id: P.id('de la inversión'),
            monto: { type: 'number', description: 'Monto del aporte en la moneda de la inversión.' },
            fecha: P.fecha('Por defecto hoy:'),
            moneda: { type: 'string', enum: ['COP', 'USD'], description: 'Opcional: debe coincidir con la moneda de la inversión.' },
            descontar_del_saldo: { type: 'boolean', description: 'Solo USD: descontar el aporte de tu saldo en pesos (por defecto false).' },
            tasa: { type: 'number', description: 'Solo USD con descontar_del_saldo: pesos por US$1.' },
        }, ['id', 'monto']), ESCRIBIR,
        async (db, a) => {
            const valor = monto(a.monto);
            const f = dado(a.fecha) ? fecha(a.fecha) : hoyKey();
            const inv = await leerInversion(db, a.id);
            const usd = inv.moneda === 'USD';
            if (dado(a.moneda) && enumerado(a.moneda, 'moneda', ['COP', 'USD']) !== (inv.moneda || 'COP')) falla(`Esta inversión es en ${inv.moneda || 'COP'}: el aporte debe ir en esa moneda.`);
            const descontar = dado(a.descontar_del_saldo) ? booleano(a.descontar_del_saldo, 'descontar_del_saldo') : false;
            if (!usd && dado(a.descontar_del_saldo) && descontar !== (inv.afectaBalance !== false)) {
                falla(inv.afectaBalance === false
                    ? 'Esta inversión no descuenta del saldo (solo patrimonio). Si quieres que descuente, cámbiala con actualizar_inversion (afecta_saldo: true).'
                    : 'En pesos el aporte ya se descuenta del saldo porque la inversión afecta saldo. Si no quieres eso, cámbiala con actualizar_inversion (afecta_saldo: false).');
            }
            if (dado(a.tasa) && !(usd && descontar)) falla('tasa solo aplica a aportes en USD que se descuentan del saldo.');
            // App.jsx: agregarAporteInversion
            const aporte = { id: nuevoIdAporte(), monto: valor, fecha: f };
            const escrituras = [];
            if (usd && descontar) {
                if (!dado(a.tasa)) falla('Para descontar un aporte en USD de tu saldo necesito la tasa del dólar (pesos por US$1) en el parámetro tasa.');
                const tasa = decimal(a.tasa, 'tasa', 1, 100000);
                const cop = Math.round(valor * tasa);
                const hijo = idAutomatico();
                Object.assign(aporte, { tasa, cop, txId: hijo });
                escrituras.push({ tipo: 'crear', coleccion: 'transacciones', id: hijo, datos: {
                    tipo: 'gasto', esInversion: true, afectaBalance: true, moneda: 'COP', monto: cop,
                    concepto: `Aporte → ${inv.concepto} (US$${valor})`, categoria: 'Aporte Inversión',
                    inversionId: inv.id, aporteId: aporte.id, fecha: f, createdAt: ahoraISO(), origen: 'mcp',
                } });
            }
            const aportes = [...aportesDe(inv), aporte];
            escrituras.unshift({ tipo: 'actualizar', coleccion: 'transacciones', id: inv.id, datos: conAportes(aportes), version: inv._version });
            await db.commit(escrituras);
            const tambien = tambienDe(escrituras, { coleccion: 'transacciones', id: inv.id });
            const actualizada = { ...inv, ...conAportes(aportes) };
            return { mensaje: `Aporte de ${usd ? `US$${valor}` : pesos(valor)} agregado a ${inv.concepto}.${aporte.txId ? ` Se descontaron ${pesos(aporte.cop)} de tu saldo.` : ''}`, datos: { aporte, inversion: resumenInversion(actualizada), tambien } };
        }),
    herramienta('quitar_aporte_inversion', 'Quitar aporte de inversión',
        'Quita un aporte de una inversión (aporte_id de la herramienta inversiones) y recalcula su monto; si ese aporte creó un pago en pesos, también lo borra (vuelve al saldo). No se puede quitar el único aporte: para eso borra la inversión.',
        obj({ id: P.id('de la inversión'), aporte_id: { type: 'string', description: 'Id del aporte (lista_aportes en la herramienta inversiones).' } }, ['id', 'aporte_id']), REVERTIR,
        async (db, a) => {
            const aporteId = id(a.aporte_id, 'aporte_id');
            const inv = await leerInversion(db, a.id);
            // App.jsx: quitarAporteInversion
            const lista = aportesDe(inv);
            const quitado = lista.find(x => x.id === aporteId);
            if (!quitado) falla('Esa inversión no tiene un aporte con ese id. Mira lista_aportes en la herramienta inversiones.');
            if (lista.length < 2) falla('No se puede quitar el único aporte de una inversión. Si quieres quitarla, usa borrar_inversion.');
            const aportes = lista.filter(x => x.id !== aporteId);
            const escrituras = [{ tipo: 'actualizar', coleccion: 'transacciones', id: inv.id, datos: conAportes(aportes), version: inv._version }];
            const avisos = [];
            if (quitado.txId) {
                const hijo = idValido(quitado.txId) ? await db.leer('transacciones', quitado.txId) : null;
                if (hijo && hijo.inversionId === inv.id) escrituras.push({ tipo: 'borrar', coleccion: 'transacciones', id: hijo.id, version: hijo._version });
                else if (hijo) falla('El pago en pesos de este aporte no apunta a esta inversión; no se cambió nada. Revísalo desde la app.');
                else avisos.push('Su pago en pesos ya no existía.');
            }
            await db.commit(escrituras);
            const tambien = tambienDe(escrituras, { coleccion: 'transacciones', id: inv.id });
            return { mensaje: `Aporte quitado de ${inv.concepto}.${tambien.length ? ' También se borró su pago en pesos (vuelve a tu saldo).' : ''}${avisos.length ? ` ${avisos.join(' ')}` : ''}`, datos: { quitado, inversion: resumenInversion({ ...inv, ...conAportes(aportes) }), tambien } };
        }),
    herramienta('borrar_inversion', 'Borrar inversión',
        'Borra una inversión y deshace lo que arrastró, todo o nada: se borran sus pagos en pesos (aportes en USD) y sus metas vinculadas quedan desvinculadas.',
        obj({ id: P.id('de la inversión') }, ['id']), BORRAR,
        async (db, a) => {
            const inv = await leerInversion(db, a.id);
            const { escrituras } = await planificarBorrado(db, inv);
            await db.commit(escrituras);
            const tambien = tambienDe(escrituras, { coleccion: 'transacciones', id: inv.id });
            return { mensaje: `Inversión borrada: ${inv.concepto || ''}.${tambien.length ? ` También: ${contarTambien(tambien)}.` : ''}`, datos: { borrado: { id: inv.id, nombre: inv.concepto ?? null }, tambien } };
        }),

    // --- Activos (Activos.jsx) ---
    herramienta('crear_activo', 'Crear activo',
        'Registra un bien que es patrimonio pero no da utilidad (carro, computador, casa…). No toca el saldo. Si no das valor_actual se usa el de compra.',
        obj({
            nombre: { type: 'string' },
            tipo: { type: 'string', enum: ['Vehículo', 'Tecnología', 'Inmueble', 'Hogar y muebles', 'Joyas y arte', 'Otro'], description: 'Por defecto Otro.' },
            valor_compra: { type: 'number', description: 'COP.' },
            valor_actual: { type: 'number', description: 'COP; por defecto el de compra.' },
            fecha_compra: P.fecha('Fecha de compra'),
            notas: { type: 'string' },
        }, ['nombre']), ESCRIBIR,
        async (db, a) => {
            const nombre = texto(a.nombre, 'nombre', MAX.nombre);
            const tipo = dado(a.tipo) ? enumerado(a.tipo, 'tipo', ['Vehículo', 'Tecnología', 'Inmueble', 'Hogar y muebles', 'Joyas y arte', 'Otro']) : 'Otro';
            const compra = dado(a.valor_compra) ? monto(a.valor_compra, 'valor_compra') : null;
            const actual = dado(a.valor_actual) ? monto(a.valor_actual, 'valor_actual') : compra;
            if (!(actual > 0)) falla('Indica el valor de compra o el valor actual.');
            const datos = { nombre, tipo, valorCompra: compra, valorActual: actual, valorActualizado: hoyKey(), fechaCompra: dado(a.fecha_compra) ? fechaOVacia(a.fecha_compra, 'fecha_compra') : null, notas: dado(a.notas) ? textoOVacio(a.notas, 'notas', MAX.notas, { multilinea: true }) : '', origen: 'mcp', createdAt: ahoraISO() };
            const nuevo = await db.crear('activos', datos);
            return { mensaje: `Activo registrado: ${nombre} por ${pesos(actual)}.`, datos: { activo: { id: nuevo, ...datos } } };
        }),
    herramienta('actualizar_activo', 'Actualizar activo',
        'Cambia nombre, tipo, valor de compra, fecha de compra, valor actual o notas de un activo. valor_compra 0 o fecha_compra "" los quita.',
        obj({
            id: P.id('del activo'), nombre: { type: 'string' },
            tipo: { type: 'string', enum: ['Vehículo', 'Tecnología', 'Inmueble', 'Hogar y muebles', 'Joyas y arte', 'Otro'] },
            valor_compra: { type: 'number' }, valor_actual: { type: 'number' }, fecha_compra: { type: 'string', description: 'AAAA-MM-DD o "".' }, notas: { type: 'string' },
        }, ['id']), EDITAR,
        async (db, a) => {
            const x = await leerExistente(db, 'activos', a.id, 'un activo');
            const cambios = {};
            if (dado(a.nombre)) cambios.nombre = texto(a.nombre, 'nombre', MAX.nombre);
            if (dado(a.tipo)) cambios.tipo = enumerado(a.tipo, 'tipo', ['Vehículo', 'Tecnología', 'Inmueble', 'Hogar y muebles', 'Joyas y arte', 'Otro']);
            if (dado(a.valor_compra)) { const v = cantidad(a.valor_compra, 'valor_compra'); cambios.valorCompra = v > 0 ? v : null; }
            if (a.fecha_compra !== undefined) cambios.fechaCompra = fechaOVacia(a.fecha_compra, 'fecha_compra');
            if (dado(a.valor_actual)) { cambios.valorActual = cantidad(a.valor_actual, 'valor_actual'); cambios.valorActualizado = hoyKey(); }
            if (a.notas !== undefined) cambios.notas = textoOVacio(a.notas, 'notas', MAX.notas, { multilinea: true });
            if (!Object.keys(cambios).length) falla('No indicaste ningún cambio.');
            const doc = await db.actualizar('activos', x.id, cambios);
            return { mensaje: 'Activo actualizado.', datos: { activo: { id: doc.id, nombre: doc.nombre, tipo: doc.tipo, valor_compra: doc.valorCompra ?? null, valor_actual: doc.valorActual ?? null, fecha_compra: doc.fechaCompra ?? null } } };
        }),
    herramienta('borrar_activo', 'Borrar activo', 'Borra un activo (no toca movimientos ni el saldo).',
        obj({ id: P.id('del activo') }, ['id']), BORRAR,
        async (db, a) => {
            const x = await leerExistente(db, 'activos', a.id, 'un activo');
            await db.borrar('activos', x.id);
            return { mensaje: `Activo borrado: ${x.nombre || ''}`, datos: { borrado: { id: x.id, nombre: x.nombre ?? null } } };
        }),

    // --- Deudas (Deudas.jsx) ---
    herramienta('crear_deuda', 'Crear deuda',
        'Registra una deuda (préstamo, tarjeta, carro…) con su monto total; lo pagado empieza en 0. Tasa en % efectivo anual.',
        obj({
            nombre: { type: 'string' }, monto_total: { type: 'number', description: 'COP.' },
            cuotas: { type: 'integer', description: 'Número de cuotas (opcional).' }, tasa_interes: { type: 'number', description: '% E.A.' },
            cuota_mensual: { type: 'number', description: 'COP.' }, dia_pago: { type: 'integer', description: '1 a 31.' },
        }, ['nombre', 'monto_total']), ESCRIBIR,
        async (db, a) => {
            const datos = {
                nombre: texto(a.nombre, 'nombre', MAX.nombre), montoTotal: monto(a.monto_total, 'monto_total'), montoPagado: 0,
                cuotas: dado(a.cuotas) ? entero(a.cuotas, 'cuotas', 1, 1200) : '',
                tasaInteres: dado(a.tasa_interes) ? decimal(a.tasa_interes, 'tasa_interes', 0, 1000) : 0,
                cuotaMensual: dado(a.cuota_mensual) ? cantidad(a.cuota_mensual, 'cuota_mensual') : 0,
                diaPago: dado(a.dia_pago) ? entero(a.dia_pago, 'dia_pago', 1, 31) : null,
                origen: 'mcp', createdAt: ahoraISO(),
            };
            const nuevo = await db.crear('deudas', datos);
            return { mensaje: `Deuda registrada: ${datos.nombre} por ${pesos(datos.montoTotal)}.`, datos: { deuda: { id: nuevo, ...datos } } };
        }),
    herramienta('actualizar_deuda', 'Actualizar deuda',
        'Cambia datos de una deuda. monto_pagado corrige lo pagado sin crear ni borrar movimientos (como "Ya pagado" en la app); para registrar un pago usa abonar_deuda. cuotas 0 o dia_pago 0 los quitan.',
        obj({
            id: P.id('de la deuda'), nombre: { type: 'string' }, monto_total: { type: 'number' }, monto_pagado: { type: 'number' },
            cuotas: { type: 'integer' }, tasa_interes: { type: 'number' }, cuota_mensual: { type: 'number' }, dia_pago: { type: 'integer' },
        }, ['id']), EDITAR,
        async (db, a) => {
            const d = await leerExistente(db, 'deudas', a.id, 'una deuda');
            const cambios = {};
            if (dado(a.nombre)) cambios.nombre = texto(a.nombre, 'nombre', MAX.nombre);
            if (dado(a.monto_total)) cambios.montoTotal = monto(a.monto_total, 'monto_total');
            if (dado(a.monto_pagado)) cambios.montoPagado = cantidad(a.monto_pagado, 'monto_pagado');
            if (dado(a.cuotas)) { const c = entero(a.cuotas, 'cuotas', 0, 1200); cambios.cuotas = c === 0 ? '' : c; }
            if (dado(a.tasa_interes)) cambios.tasaInteres = decimal(a.tasa_interes, 'tasa_interes', 0, 1000);
            if (dado(a.cuota_mensual)) cambios.cuotaMensual = cantidad(a.cuota_mensual, 'cuota_mensual');
            if (dado(a.dia_pago)) { const x = entero(a.dia_pago, 'dia_pago', 0, 31); cambios.diaPago = x === 0 ? null : x; }
            if (!Object.keys(cambios).length) falla('No indicaste ningún cambio.');
            const doc = await db.actualizar('deudas', d.id, cambios);
            const aviso = cambios.nombre && cambios.nombre !== d.nombre ? ' Los abonos antiguos registrados con el nombre anterior siguen diciendo ese nombre.' : '';
            return { mensaje: `Deuda actualizada.${aviso}`, datos: { deuda: { id: doc.id, nombre: doc.nombre, monto_total: num(doc.montoTotal), pagado: num(doc.montoPagado), saldo: saldoDeuda(doc) } } };
        }),
    herramienta('abonar_deuda', 'Abonar a deuda',
        'Registra un pago a una deuda: suma a lo pagado y crea el gasto "Abono Deuda: <nombre>" (categoría Pago de Deudas), los dos o ninguno. Borrar ese gasto después devuelve el monto a la deuda.',
        obj({
            id: P.id('de la deuda'), monto: { type: 'number', description: 'COP.' },
            fecha: P.fecha('Por defecto hoy:'), cuenta: { type: 'string', description: 'Id o nombre exacto de la cuenta de donde sale (opcional).' },
        }, ['id', 'monto']), ESCRIBIR,
        async (db, a) => {
            const valor = monto(a.monto);
            const f = dado(a.fecha) ? fecha(a.fecha) : hoyKey();
            const cuenta = dado(a.cuenta) && a.cuenta !== '' ? await resolverPorNombre(db, 'cuentas', a.cuenta, 'cuenta') : null;
            const d = await leerExistente(db, 'deudas', a.id, 'una deuda');
            if (saldoDeuda(d) <= 0) falla(`La deuda "${d.nombre}" ya está pagada.`);
            // Deudas.jsx: registrarPagoDeuda (+ deudaId para poder deshacerlo).
            const nuevo = idAutomatico();
            const datos = { tipo: 'gasto', monto: valor, concepto: `Abono Deuda: ${d.nombre}`, categoria: 'Pago de Deudas', fecha: f, ...(cuenta ? { cuentaId: cuenta.id } : {}), deudaId: d.id, origen: 'mcp', createdAt: ahoraISO() };
            const montoPagado = num(d.montoPagado) + valor;
            const escrituras = [
                { tipo: 'crear', coleccion: 'transacciones', id: nuevo, datos },
                { tipo: 'actualizar', coleccion: 'deudas', id: d.id, datos: { montoPagado }, version: d._version },
            ];
            await db.commit(escrituras);
            const saldo = saldoDeuda({ ...d, montoPagado });
            return { mensaje: `Abono de ${pesos(valor)} a ${d.nombre}. Saldo: ${pesos(saldo)}.`, datos: { movimiento: { id: nuevo, ...datos }, deuda: { id: d.id, nombre: d.nombre, pagado: montoPagado, saldo }, tambien: tambienDe(escrituras, { coleccion: 'transacciones', id: nuevo }) } };
        }),
    herramienta('borrar_deuda', 'Borrar deuda', 'Borra una deuda. Como en la app, sus abonos ya registrados en gastos se conservan.',
        obj({ id: P.id('de la deuda') }, ['id']), BORRAR,
        async (db, a) => {
            const d = await leerExistente(db, 'deudas', a.id, 'una deuda');
            await db.borrar('deudas', d.id);
            return { mensaje: `Deuda borrada: ${d.nombre || ''}. Sus abonos en gastos se conservan.`, datos: { borrado: { id: d.id, nombre: d.nombre ?? null } } };
        }),

    // --- Cuentas (Cuentas.jsx) ---
    herramienta('crear_cuenta', 'Crear cuenta',
        'Crea una cuenta: efectivo, debito, ahorros o credito (tarjeta). Las tarjetas llevan cupo, día de corte y día de pago.',
        obj({
            nombre: { type: 'string' }, tipo: { type: 'string', enum: TIPOS_CUENTA, description: 'Por defecto debito.' },
            saldo_inicial: { type: 'number', description: 'COP (por defecto 0).' },
            cupo: { type: 'number', description: 'Solo credito.' }, dia_corte: { type: 'integer', description: 'Solo credito, 1 a 31.' }, dia_pago: { type: 'integer', description: 'Solo credito, 1 a 31.' },
        }, ['nombre']), ESCRIBIR,
        async (db, a) => {
            const nombre = texto(a.nombre, 'nombre', MAX.cuenta);
            const tipo = dado(a.tipo) ? enumerado(a.tipo, 'tipo', TIPOS_CUENTA) : 'debito';
            const credito = tipo === 'credito';
            if (!credito && ['cupo', 'dia_corte', 'dia_pago'].some(k => dado(a[k]))) falla('cupo, dia_corte y dia_pago solo aplican a tarjetas de crédito.');
            await nombreCuentaLibre(db, nombre);
            const datos = {
                nombre, tipo, saldoInicial: dado(a.saldo_inicial) ? cantidad(a.saldo_inicial, 'saldo_inicial', { negativo: true }) : 0,
                cupo: credito ? (dado(a.cupo) ? cantidad(a.cupo, 'cupo') : 0) : null,
                diaCorte: credito && dado(a.dia_corte) ? entero(a.dia_corte, 'dia_corte', 1, 31) : null,
                diaPago: credito && dado(a.dia_pago) ? entero(a.dia_pago, 'dia_pago', 1, 31) : null,
                origen: 'mcp', createdAt: ahoraISO(),
            };
            const nuevo = await db.crear('cuentas', datos);
            return { mensaje: `Cuenta creada: ${nombre} (${tipo}).`, datos: { cuenta: { id: nuevo, ...datos } } };
        }),
    herramienta('actualizar_cuenta', 'Actualizar cuenta',
        'Cambia nombre, tipo, saldo inicial o, en tarjetas, cupo y días de corte y pago (0 quita el día). Si deja de ser tarjeta, se quitan cupo y días.',
        obj({
            id: P.id('de la cuenta'), nombre: { type: 'string' }, tipo: { type: 'string', enum: TIPOS_CUENTA }, saldo_inicial: { type: 'number' },
            cupo: { type: 'number' }, dia_corte: { type: 'integer' }, dia_pago: { type: 'integer' },
        }, ['id']), EDITAR,
        async (db, a) => {
            const c = await leerExistente(db, 'cuentas', a.id, 'una cuenta');
            const cambios = {};
            const tipo = dado(a.tipo) ? enumerado(a.tipo, 'tipo', TIPOS_CUENTA) : c.tipo || 'debito';
            const credito = tipo === 'credito';
            if (!credito && ['cupo', 'dia_corte', 'dia_pago'].some(k => dado(a[k]))) falla('cupo, dia_corte y dia_pago solo aplican a tarjetas de crédito.');
            if (dado(a.nombre)) { cambios.nombre = texto(a.nombre, 'nombre', MAX.cuenta); if (cambios.nombre !== c.nombre) await nombreCuentaLibre(db, cambios.nombre, c.id); }
            if (dado(a.tipo)) {
                cambios.tipo = tipo;
                if (!credito) Object.assign(cambios, { cupo: null, diaCorte: null, diaPago: null });
                else if (c.tipo !== 'credito') Object.assign(cambios, { cupo: 0, diaCorte: null, diaPago: null });
            }
            if (dado(a.saldo_inicial)) cambios.saldoInicial = cantidad(a.saldo_inicial, 'saldo_inicial', { negativo: true });
            if (dado(a.cupo)) cambios.cupo = cantidad(a.cupo, 'cupo');
            if (dado(a.dia_corte)) { const x = entero(a.dia_corte, 'dia_corte', 0, 31); cambios.diaCorte = x || null; }
            if (dado(a.dia_pago)) { const x = entero(a.dia_pago, 'dia_pago', 0, 31); cambios.diaPago = x || null; }
            if (!Object.keys(cambios).length) falla('No indicaste ningún cambio.');
            const doc = await db.actualizar('cuentas', c.id, cambios);
            return { mensaje: 'Cuenta actualizada.', datos: { cuenta: { id: doc.id, nombre: doc.nombre, tipo: doc.tipo, saldo_inicial: num(doc.saldoInicial), cupo: doc.cupo ?? null, dia_corte: doc.diaCorte ?? null, dia_pago: doc.diaPago ?? null } } };
        }),
    herramienta('borrar_cuenta', 'Borrar cuenta', 'Borra una cuenta. Como en la app, sus movimientos se conservan y quedan "sin cuenta".',
        obj({ id: P.id('de la cuenta') }, ['id']), BORRAR,
        async (db, a) => {
            const c = await leerExistente(db, 'cuentas', a.id, 'una cuenta');
            await db.borrar('cuentas', c.id);
            return { mensaje: `Cuenta borrada: ${c.nombre || ''}. Sus movimientos se conservan sin cuenta.`, datos: { borrado: { id: c.id, nombre: c.nombre ?? null } } };
        }),

    // --- Aportes a metas (Metas.jsx) ---
    herramienta('aportar_meta', 'Aportar a meta',
        'Suma un aporte al ahorro de una meta financiera (la marca completada si llega al objetivo). descontar_del_saldo true (por defecto, como en la app) crea además el gasto "Ahorro → meta"; los dos o ninguno. Las metas vinculadas a una inversión se aportan en la inversión.',
        obj({
            id: P.id('de la meta'), monto: { type: 'number', description: 'COP.' }, fecha: P.fecha('Por defecto hoy:'),
            descontar_del_saldo: { type: 'boolean', description: 'Por defecto true.' },
        }, ['id', 'monto']), ESCRIBIR,
        async (db, a) => {
            const valor = monto(a.monto);
            const f = dado(a.fecha) ? fecha(a.fecha) : hoyKey();
            const descontar = dado(a.descontar_del_saldo) ? booleano(a.descontar_del_saldo, 'descontar_del_saldo') : true;
            const meta = await leerMetaFinanciera(db, a.id);
            const tx = descontar ? idAutomatico() : null;
            const cambios = sumarAporteMeta(meta, { monto: valor, fecha: f, tx });
            const escrituras = [{ tipo: 'actualizar', coleccion: 'metas', id: meta.id, datos: cambios, version: meta._version }];
            if (tx) escrituras.push({ tipo: 'crear', coleccion: 'transacciones', id: tx, datos: { tipo: 'gasto', monto: valor, concepto: `Ahorro → ${meta.nombre}`, categoria: 'Ahorro Metas', fecha: f, esAhorro: true, metaId: meta.id, origen: 'mcp', createdAt: ahoraISO() } });
            await db.commit(escrituras);
            return { mensaje: `Aporte de ${pesos(valor)} a ${meta.nombre}. Ahorrado: ${pesos(cambios.ahorroActual)}${cambios.completada ? ' (¡meta completada!)' : ''}.${tx ? ' Descontado de tu saldo.' : ''}`, datos: { meta: { id: meta.id, nombre: meta.nombre, ahorrado: cambios.ahorroActual, objetivo: num(meta.montoObjetivo), completada: cambios.completada ?? !!meta.completada, indice_aporte: cambios.aportes.length - 1 }, tambien: tambienDe(escrituras, { coleccion: 'metas', id: meta.id }) } };
        }),
    herramienta('quitar_aporte_meta', 'Quitar aporte de meta',
        'Quita un aporte de una meta (indice desde 0, como lo muestra lista_aportes en la herramienta metas): resta ese monto del ahorro y borra su gasto "Ahorro → meta" si lo tiene, todo o nada.',
        obj({ id: P.id('de la meta'), indice: { type: 'integer', description: 'Posición del aporte, desde 0.' } }, ['id', 'indice']), REVERTIR,
        async (db, a) => {
            const meta = await leerMetaFinanciera(db, a.id);
            const lista = Array.isArray(meta.aportes) ? meta.aportes : [];
            if (!lista.length) falla('Esta meta no tiene aportes registrados.');
            const i = entero(a.indice, 'indice', 0, lista.length - 1);
            const aporte = lista[i];
            const escrituras = [{ tipo: 'actualizar', coleccion: 'metas', id: meta.id, datos: quitarAporteMetaPorIndice(meta, i), version: meta._version }];
            if (aporte.tx) {
                const hijo = idValido(aporte.tx) ? await db.leer('transacciones', aporte.tx) : null;
                if (hijo && !(hijo.esAhorro && hijo.metaId === meta.id)) falla('El movimiento enlazado a este aporte no es un ahorro de esta meta; no se cambió nada. Revísalo desde la app.');
                if (hijo) escrituras.push({ tipo: 'borrar', coleccion: 'transacciones', id: hijo.id, version: hijo._version });
            } else {
                // Aporte sin enlace (como los guarda la app): si hay un gasto de ahorro que le corresponde no se adivina cuál es.
                const enlazados = new Set(lista.map(x => x.tx).filter(Boolean));
                const candidato = (await ligados(db, 'transacciones', 'metaId', meta.id, 'aportes de esta meta'))
                    .find(t => t.esAhorro && !enlazados.has(t.id) && num(t.monto) === num(aporte.monto) && t.fecha === aporte.fecha);
                if (candidato) falla(`Este aporte tiene su gasto de ahorro en tus movimientos (id ${candidato.id}). Bórralo con borrar_movimiento: eso también quita el aporte de la meta.`);
            }
            await db.commit(escrituras);
            const cambios = escrituras[0].datos;
            const tambien = tambienDe(escrituras, { coleccion: 'metas', id: meta.id });
            return { mensaje: `Aporte de ${pesos(aporte.monto)} quitado de ${meta.nombre}. Ahorrado: ${pesos(cambios.ahorroActual)}.${tambien.length ? ' También se borró su gasto de ahorro (vuelve a tu saldo).' : ''}`, datos: { quitado: { indice: i, monto: num(aporte.monto), fecha: aporte.fecha ?? null }, meta: { id: meta.id, nombre: meta.nombre, ahorrado: cambios.ahorroActual, completada: cambios.completada ?? !!meta.completada }, tambien } };
        }),
    herramienta('borrar_meta', 'Borrar meta',
        'Borra una meta. Como en la app, sus aportes ya registrados como gastos de ahorro y sus reglas de ahorro se conservan (las reglas quedan sin meta).',
        obj({ id: P.id('de la meta') }, ['id']), BORRAR,
        async (db, a) => {
            const m = await leerExistente(db, 'metas', a.id, 'una meta');
            await db.borrar('metas', m.id);
            return { mensaje: `Meta borrada: ${m.nombre || ''}.`, datos: { borrado: { id: m.id, nombre: m.nombre ?? null } } };
        }),
];


