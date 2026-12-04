// Servidor MCP (Streamable HTTP, sin estado) para Gemini, ChatGPT u otro asistente.
//
// POST /mcp con JSON-RPC 2.0 y `Authorization: Bearer <access token>` emitido por
// mcp-oauth.js. Sin token válido responde 401 con el enlace a los metadatos OAuth.
//
// Seguridad:
//   - Herramientas de lectura para todo token (scope finanzas.lectura).
//   - Herramientas de escritura (mcp-escritura.js) solo con el scope finanzas.escritura:
//     sin él no aparecen en tools/list y tools/call las rechaza.
//   - Cada herramienta lee colecciones de una lista cerrada y devuelve solo campos
//     elegidos. Nunca se leen: passwords, vault_config, proyecto_credenciales,
//     coach_mensajes, coach_perfil ni coach_memoria (ni contactos, archivos, enlaces, notas
//     o el mapa de proyectos). El diario solo lo lee la herramienta `diario`, que únicamente
//     ve un token con escritura (mcp-escritura.js).
//   - Cada llamada queda en los logs del Worker (herramienta + resultado, sin datos).

import { leerColeccion, ErrorFirestore } from '../lib/firestore.js';
import { sesionDeToken, SCOPE, SCOPE_ESCRITURA } from './mcp-oauth.js';
import { HERRAMIENTAS_ESCRITURA, ejecutarEscritura, ErrorUsuario } from './mcp-escritura.js';
import { esPosicionInversion, aportesDe, depositado } from '../../src/lib/inversiones.js';
import { esGastoConsumo, aporteSugeridoMeta, estadoMeta, calcStreak, abonadoDelMes } from '../../src/lib/finanzas.js';
import { saldoDeuda } from '../../src/lib/deudas.js';
import { describirRegla } from '../../src/lib/reglas.js';
import { ESTADOS_PROYECTO_VALORES, estadoProyecto, proyectoVisible } from '../../src/lib/proyectos.js';

const VERSIONES = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const ZONA = 'America/Bogota';

const json = (obj, status = 200, extra = {}) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra } });
const rpcOk = (id, result) => json({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => json({ jsonrpc: '2.0', id, error: { code, message } });

// --- Fechas en la zona del usuario (el Worker corre en UTC) ---
const hoyKey = () => new Date().toLocaleDateString('en-CA', { timeZone: ZONA });
const sumarDias = (ymd, n) => { const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const mesAnterior = (ym) => { const [y, m] = ym.split('-').map(Number); const d = new Date(Date.UTC(y, m - 2, 1)); return d.toISOString().slice(0, 7); };
const esFecha = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
const esMes = (s) => /^\d{4}-\d{2}$/.test(s || '');
const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const sinTilde = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

const n = (v) => Number(v) || 0;
const suma = (lista) => lista.reduce((a, t) => a + n(t.monto), 0);
const redondo = (v) => Math.round(n(v));

// --- Herramientas ---
// Esquemas compatibles con Gemini: cada herramienta tiene al menos un parámetro opcional
// (Gemini descarta herramientas con `properties: {}`) y no se usa additionalProperties ni
// minimum/maximum, que su subconjunto de esquema no admite. Las descripciones van en
// inglés y español: las apps conectadas personalizadas de Gemini son solo en inglés.
const esquema = (properties) => ({ type: 'object', properties });
const LECTURA = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const HERRAMIENTAS = [
    {
        name: 'resumen_financiero',
        description: "Monthly summary of the user's personal finances in the Finanzas 360 app, in Colombian pesos (COP): available balance, income, total spending and spending by category, today's spending, comparison with the previous month, spending limits and net worth. Use it for questions like 'how much did I spend this month'. / Resumen financiero del mes: saldo, ingresos, gasto por categoría, gasto de hoy, topes y patrimonio.",
        inputSchema: esquema({ mes: { type: 'string', description: 'Month as YYYY-MM (mes). Defaults to the current month.' } }),
        colecciones: ['transacciones', 'limites', 'deudas', 'activos'],
        run: ({ transacciones, limites, deudas, activos }, args) => {
            const hoy = hoyKey();
            const mes = esMes(args.mes) ? args.mes : hoy.slice(0, 7);
            const delMes = (ym) => transacciones.filter(t => (t.fecha || '').startsWith(ym));
            const consumoPorCat = (lista) => lista.filter(esGastoConsumo).reduce((acc, t) => { const c = t.categoria || 'Sin categoría'; acc[c] = (acc[c] || 0) + n(t.monto); return acc; }, {});
            const actual = delMes(mes), previo = delMes(mesAnterior(mes));
            const porCat = consumoPorCat(actual);
            const ingresosTot = suma(transacciones.filter(t => t.tipo === 'ingreso'));
            const gastosTot = suma(transacciones.filter(t => t.tipo === 'gasto'));
            const ahorros = suma(transacciones.filter(t => t.tipo === 'gasto' && t.esAhorro));
            const invCOP = transacciones.filter(t => esPosicionInversion(t) && t.moneda !== 'USD').reduce((a, t) => a + n(t.monto) + n(t.utilidad), 0);
            const invUSD = transacciones.filter(t => esPosicionInversion(t) && t.moneda === 'USD').reduce((a, t) => a + n(t.monto) + n(t.utilidad), 0);
            const deudaTot = deudas.reduce((a, d) => a + saldoDeuda(d), 0);
            const bienes = activos.reduce((a, x) => a + n(x.valorActual ?? x.valorCompra), 0);
            return {
                mes, hoy, moneda: 'COP',
                saldo_disponible: redondo(ingresosTot - gastosTot),
                ingresos_mes: redondo(suma(actual.filter(t => t.tipo === 'ingreso'))),
                gasto_consumo_mes: redondo(suma(actual.filter(esGastoConsumo))),
                ahorro_apartado_mes: redondo(suma(actual.filter(t => t.tipo === 'gasto' && t.esAhorro))),
                gasto_hoy: mes === hoy.slice(0, 7) ? redondo(suma(actual.filter(t => esGastoConsumo(t) && t.fecha === hoy))) : null,
                gasto_por_categoria: Object.entries(porCat).sort((a, b) => b[1] - a[1]).map(([categoria, total]) => ({ categoria, total: redondo(total) })),
                mes_anterior: { ingresos: redondo(suma(previo.filter(t => t.tipo === 'ingreso'))), gasto_consumo: redondo(suma(previo.filter(esGastoConsumo))) },
                topes_de_gasto: limites.map(l => {
                    const gastado = porCat[l.categoria] || 0, tope = n(l.limite);
                    return { id: l.id, categoria: l.categoria, tope: redondo(tope), gastado: redondo(gastado), porcentaje: tope > 0 ? Math.round(gastado / tope * 100) : null, excedido: tope > 0 && gastado > tope };
                }),
                patrimonio: { disponible: redondo(ingresosTot - gastosTot), ahorros_apartados: redondo(ahorros), inversiones_cop: redondo(invCOP), inversiones_usd: Math.round(invUSD * 100) / 100, activos: redondo(bienes), deudas: redondo(deudaTot), neto_sin_usd: redondo(ingresosTot - gastosTot + ahorros + invCOP + bienes - deudaTot) },
            };
        },
    },
    {
        name: 'movimientos',
        description: "List of the user's transactions in Finanzas 360 (income, expenses, transfers, contributions), filtered by dates, type, category or text. Defaults to the last 30 days. Amounts in COP unless the currency is USD. / Movimientos filtrados por fechas, tipo, categoría o texto.",
        inputSchema: esquema({
            desde: { type: 'string', description: 'Start date YYYY-MM-DD, inclusive (desde).' },
            hasta: { type: 'string', description: 'End date YYYY-MM-DD, inclusive (hasta).' },
            tipo: { type: 'string', enum: ['ingreso', 'gasto', 'transferencia'], description: 'ingreso = income, gasto = expense, transferencia = transfer.' },
            categoria: { type: 'string', description: 'Exact category name in Spanish, e.g. "Comida".' },
            texto: { type: 'string', description: 'Text to search in the description (concepto), case-insensitive.' },
            limite: { type: 'integer', description: 'Maximum results, 1 to 500 (default 100).' },
        }),
        colecciones: ['transacciones', 'cuentas'],
        run: ({ transacciones, cuentas }, args) => {
            const hasta = esFecha(args.hasta) ? args.hasta : hoyKey();
            const desde = esFecha(args.desde) ? args.desde : sumarDias(hasta, -30);
            const texto = String(args.texto || '').toLowerCase();
            const limite = Math.min(Math.max(Number(args.limite) || 100, 1), 500);
            const nombreCuenta = Object.fromEntries(cuentas.map(c => [c.id, c.nombre]));
            const filtrados = transacciones
                .filter(t => (t.fecha || '') >= desde && (t.fecha || '') <= hasta)
                .filter(t => !args.tipo || t.tipo === args.tipo)
                .filter(t => !args.categoria || t.categoria === args.categoria)
                .filter(t => !texto || String(t.concepto || '').toLowerCase().includes(texto))
                .sort((a, b) => (b.fecha || '').localeCompare(a.fecha || ''));
            return {
                desde, hasta, total_encontrados: filtrados.length,
                movimientos: filtrados.slice(0, limite).map(t => ({
                    id: t.id, fecha: t.fecha, tipo: t.tipo, categoria: t.categoria || null, concepto: t.concepto || null,
                    monto: n(t.monto), moneda: t.moneda || 'COP',
                    ...(t.esAhorro ? { ahorro: true } : {}), ...(t.esInversion ? { inversion: true } : {}),
                    ...(t.cuentaId && nombreCuenta[t.cuentaId] ? { cuenta: nombreCuenta[t.cuentaId] } : {}),
                    ...(t.tipo === 'transferencia' ? { desde_cuenta: nombreCuenta[t.origenId] || null, hacia_cuenta: nombreCuenta[t.destinoId] || null } : {}),
                })),
            };
        },
    },
    {
        name: 'presupuesto',
        description: "The user's monthly budget in Finanzas 360: planned payments with their payment day and whether they were already paid that month, spending limits per category with what was spent, and debt installments. / Presupuesto: pagos planeados, topes de gasto y cuotas de deudas.",
        inputSchema: esquema({ mes: { type: 'string', description: 'Month as YYYY-MM (mes). Defaults to the current month.' } }),
        colecciones: ['presupuesto', 'limites', 'deudas', 'transacciones'],
        run: ({ presupuesto, limites, deudas, transacciones }, args) => {
            const mes = esMes(args.mes) ? args.mes : hoyKey().slice(0, 7);
            const porCat = transacciones.filter(t => esGastoConsumo(t) && (t.fecha || '').startsWith(mes))
                .reduce((acc, t) => { acc[t.categoria] = (acc[t.categoria] || 0) + n(t.monto); return acc; }, {});
            const items = presupuesto.map(p => {
                // Por abonos (mercado, gasolina…): lo abonado en el mes son los gastos enlazados al ítem.
                const abonado = p.porAbonos ? abonadoDelMes(p, transacciones, mes) : null;
                return {
                    id: p.id, concepto: p.concepto, monto: redondo(p.monto), categoria: p.categoria || null, recurrente: p.recurrente !== false,
                    dia_pago: p.diaPago || null,
                    pagado_este_mes: (p.lastPaid || '').startsWith(mes) || (abonado !== null && abonado >= n(p.monto)),
                    ...(p.porAbonos ? { por_abonos: true, abonado_este_mes: redondo(abonado), restante: redondo(n(p.monto) - abonado) } : {}),
                };
            });
            return {
                mes, total_planeado: redondo(items.reduce((a, i) => a + i.monto, 0)),
                total_pendiente: redondo(items.filter(i => !i.pagado_este_mes).reduce((a, i) => a + i.monto, 0)),
                pagos_planeados: items.sort((a, b) => (a.dia_pago || 99) - (b.dia_pago || 99)),
                topes_de_gasto: limites.map(l => ({ id: l.id, categoria: l.categoria, tope: redondo(l.limite), gastado_este_mes: redondo(porCat[l.categoria] || 0) })),
                cuotas_de_deudas: deudas.filter(d => saldoDeuda(d) > 0).map(d => ({ id: d.id, deuda: d.nombre, cuota_mensual: redondo(d.cuotaMensual) || null, dia_pago: d.diaPago || null })),
            };
        },
    },
    {
        name: 'metas',
        description: "The user's goals in Finanzas 360: savings goals (target, saved, percentage, target date, suggested contribution, on track or behind) and personal goals (progress of their steps). / Metas financieras y personales.",
        inputSchema: esquema({ tipo: { type: 'string', enum: ['financieras', 'personales', 'todas'], description: 'financieras = savings goals, personales = personal goals, todas = both (default).' } }),
        colecciones: ['metas', 'transacciones'],
        run: ({ metas, transacciones }, args) => {
            const valorInversion = (id) => { const inv = transacciones.find(t => t.id === id && esPosicionInversion(t)); return inv && inv.moneda !== 'USD' ? n(inv.monto) + n(inv.utilidad) : null; };
            const ver = (t) => !['financieras', 'personales'].includes(args.tipo) || args.tipo === t;
            return {
                financieras: !ver('financieras') ? undefined : metas.filter(m => m.tipo !== 'personal').map(m => {
                    const vinculada = m.inversionId ? valorInversion(m.inversionId) : null;
                    const meta = vinculada !== null ? { ...m, ahorroActual: vinculada } : m;
                    const objetivo = n(meta.montoObjetivo), ahorrado = n(meta.ahorroActual);
                    return {
                        id: m.id, nombre: m.nombre, objetivo: redondo(objetivo), ahorrado: redondo(ahorrado),
                        porcentaje: objetivo > 0 ? Math.round(ahorrado / objetivo * 100) : null,
                        fecha_objetivo: m.fechaObjetivo || null, frecuencia: m.frecuencia || null,
                        aporte_sugerido: m.fechaObjetivo ? redondo(aporteSugeridoMeta(meta)) : null,
                        estado: estadoMeta(meta).id, completada: !!m.completada || (objetivo > 0 && ahorrado >= objetivo),
                        ...(m.inversionId ? { vinculada_a_inversion: true, inversion_id: m.inversionId } : {}),
                        // Aportes con su índice (para quitar_aporte_meta); las vinculadas aportan en la inversión.
                        lista_aportes: m.inversionId ? [] : (Array.isArray(m.aportes) ? m.aportes : []).map((a, i) => ({ indice: i, monto: n(a.monto), fecha: a.fecha || null, con_movimiento: !!a.tx })),
                    };
                }),
                personales: !ver('personales') ? undefined : metas.filter(m => m.tipo === 'personal').map(m => {
                    const pasos = Array.isArray(m.checklist) ? m.checklist : [];
                    return { id: m.id, nombre: m.nombre, plazo: m.plazo || null, completada: !!m.completada, pasos_hechos: pasos.filter(p => p.completado).length, pasos_total: pasos.length, pasos: pasos.map((p, i) => ({ indice: i, texto: p.texto || '', hecho: !!p.completado })) };
                }),
            };
        },
    },
    {
        name: 'inversiones',
        description: "The user's investment portfolio in Finanzas 360: each position with type, currency (COP or USD), amount deposited, profit, current value, number of contributions and last contribution date, plus totals per currency. Also lists the user's assets that are net worth but give no return (car, computer, own home…) with purchase and current value. / Portafolio de inversiones y activos.",
        inputSchema: esquema({ moneda: { type: 'string', enum: ['COP', 'USD', 'todas'], description: 'Filter by currency; todas = all (default).' } }),
        colecciones: ['transacciones', 'activos'],
        run: ({ transacciones, activos }, args) => {
            const posiciones = transacciones.filter(esPosicionInversion).filter(inv => !['COP', 'USD'].includes(args.moneda) || (inv.moneda || 'COP') === args.moneda).map(inv => {
                const aportes = aportesDe(inv);
                return {
                    id: inv.id, nombre: inv.concepto, tipo: inv.subTipo || null, moneda: inv.moneda || 'COP',
                    depositado: Math.round(depositado(inv) * 100) / 100, utilidad: Math.round(n(inv.utilidad) * 100) / 100,
                    valor_actual: Math.round((n(inv.monto) + n(inv.utilidad)) * 100) / 100,
                    aportes: aportes.length, ultimo_aporte: aportes.map(a => a.fecha).filter(Boolean).sort().pop() || inv.fecha || null,
                    descuenta_saldo: inv.afectaBalance !== false,
                    tasa_interes: inv.tasaInteres ?? null, ticker: inv.ticker || null, valor_manual: !!inv.valorManual,
                    // Ids de aportes (para quitar_aporte_inversion); pago_en_pesos si el aporte creó un gasto en COP.
                    lista_aportes: aportes.map(a => ({ id: a.id, monto: n(a.monto), fecha: a.fecha || null, ...(a.txId ? { pago_en_pesos: n(a.cop) } : {}) })),
                };
            });
            const totales = {};
            posiciones.forEach(p => {
                const t = totales[p.moneda] || (totales[p.moneda] = { depositado: 0, utilidad: 0, valor_actual: 0 });
                t.depositado += p.depositado; t.utilidad += p.utilidad; t.valor_actual += p.valor_actual;
            });
            // Activos: bienes que no dan utilidad (carro, computador…); patrimonio en COP, no tocan el saldo.
            const bienes = activos.map(a => ({ id: a.id, nombre: a.nombre, tipo: a.tipo || 'Otro', valor_compra: redondo(a.valorCompra) || null, fecha_compra: a.fechaCompra || null, valor_actual: redondo(a.valorActual ?? a.valorCompra) }));
            return { posiciones, totales_por_moneda: totales, activos: bienes, total_activos_cop: bienes.reduce((a, b) => a + b.valor_actual, 0) };
        },
    },
    {
        name: 'deudas',
        description: "The user's debts in Finanzas 360: total amount, paid, outstanding balance, interest rate (effective annual %), monthly installment, number of installments and payment day. / Deudas con saldo, tasa, cuota y día de pago.",
        inputSchema: esquema({ incluir_pagadas: { type: 'boolean', description: 'Include debts already paid off (default true).' } }),
        colecciones: ['deudas'],
        run: ({ deudas }, args) => ({
            total_pendiente: redondo(deudas.reduce((a, d) => a + saldoDeuda(d), 0)),
            deudas: deudas.filter(d => args.incluir_pagadas !== false || saldoDeuda(d) > 0).map(d => ({
                id: d.id, nombre: d.nombre, monto_total: redondo(d.montoTotal), pagado: redondo(d.montoPagado), saldo: redondo(saldoDeuda(d)),
                tasa_interes_ea: n(d.tasaInteres) || null, cuota_mensual: redondo(d.cuotaMensual) || null, cuotas: d.cuotas || null, dia_pago: d.diaPago || null,
            })),
        }),
    },
    {
        name: 'cuentas',
        description: "The user's accounts in Finanzas 360: cash, debit, savings and credit cards with their calculated balance (for credit cards: amount owed), credit limit, and statement and payment days. / Cuentas y tarjetas con su saldo.",
        inputSchema: esquema({ tipo: { type: 'string', enum: ['efectivo', 'debito', 'ahorros', 'credito', 'todas'], description: 'efectivo = cash, debito = debit, ahorros = savings, credito = credit card, todas = all (default).' } }),
        colecciones: ['cuentas', 'transacciones'],
        run: ({ cuentas, transacciones }, args) => ({
            cuentas: cuentas.filter(c => !['efectivo', 'debito', 'ahorros', 'credito'].includes(args.tipo) || (c.tipo || 'debito') === args.tipo).map(c => {
                const efecto = transacciones.reduce((a, t) => {
                    if (t.tipo === 'ingreso' && t.cuentaId === c.id) return a + n(t.monto);
                    if (t.tipo === 'gasto' && t.cuentaId === c.id) return a - n(t.monto);
                    if (t.tipo === 'transferencia' && t.destinoId === c.id) return a + n(t.monto);
                    if (t.tipo === 'transferencia' && t.origenId === c.id) return a - n(t.monto);
                    return a;
                }, 0);
                const saldo = n(c.saldoInicial) + efecto;
                const credito = c.tipo === 'credito';
                return {
                    id: c.id, nombre: c.nombre, tipo: c.tipo || 'debito',
                    ...(credito
                        ? { deuda_actual: redondo(Math.max(-saldo, 0)), cupo: redondo(c.cupo) || null, disponible: c.cupo ? redondo(n(c.cupo) + saldo) : null, dia_corte: c.diaCorte || null, dia_pago: c.diaPago || null }
                        : { saldo: redondo(saldo) }),
                };
            }),
        }),
    },
    {
        name: 'habitos_rutina_recordatorios',
        description: "The user's habits in Finanzas 360 with their streak and whether they were done today, the weekly routine by day (time blocks) and the active reminders. / Hábitos, rutina semanal y recordatorios.",
        inputSchema: esquema({ seccion: { type: 'string', enum: ['habitos', 'rutina', 'recordatorios', 'todo'], description: 'habitos = habits, rutina = weekly routine, recordatorios = reminders, todo = everything (default).' } }),
        colecciones: ['habitos', 'rutina', 'recordatorios'],
        run: ({ habitos, rutina, recordatorios }, args) => {
            const hoy = hoyKey();
            const ver = (s) => !['habitos', 'rutina', 'recordatorios'].includes(args.seccion) || args.seccion === s;
            const rutinaPorDia = {};
            rutina.filter(b => b.horaInicio).sort((a, b) => a.horaInicio.localeCompare(b.horaInicio)).forEach(b => {
                (rutinaPorDia[DIAS[b.dia] || 'sin día'] ||= []).push({ id: b.id, desde: b.horaInicio, hasta: b.horaFin || null, actividad: `${b.emoji ? `${b.emoji} ` : ''}${b.titulo}` });
            });
            return {
                hoy, dia_semana: DIAS[new Date(`${hoy}T12:00:00Z`).getUTCDay()],
                habitos: !ver('habitos') ? undefined : habitos.map(h => ({ id: h.id, nombre: `${h.emoji ? `${h.emoji} ` : ''}${h.nombre}`, racha_dias: calcStreak(h.historial || []), hecho_hoy: (h.historial || []).includes(hoy) })),
                rutina_semanal: !ver('rutina') ? undefined : rutinaPorDia,
                recordatorios: !ver('recordatorios') ? undefined : recordatorios.filter(r => r.activo !== false).map(r => ({
                    id: r.id, titulo: `${r.emoji ? `${r.emoji} ` : ''}${r.titulo || 'Recordatorio'}`, tipo: r.sistema ? `sistema:${r.sistema}` : (r.tipo || 'hora'),
                    hora: r.hora || null, fecha: r.fecha || null, dias: Array.isArray(r.dias) && r.dias.length ? r.dias.map(d => DIAS[d]) : null,
                    ...(r.tipo === 'intervalo' ? { cada_min: r.cadaMin || null, desde: r.desde || null, hasta: r.hasta || null } : {}),
                })),
            };
        },
    },
    {
        name: 'tareas_rapidas',
        description: "The user's quick to-dos in Finanzas 360 (small things not to forget: buy diapers, call the bank…). Pending ones by default. / Tareas rápidas: pendientes por defecto.",
        inputSchema: esquema({ estado: { type: 'string', enum: ['pendientes', 'hechas', 'todas'], description: 'pendientes = pending (default), hechas = done, todas = all.' } }),
        colecciones: ['tareas'],
        run: ({ tareas }, args) => {
            const estado = ['hechas', 'todas'].includes(args.estado) ? args.estado : 'pendientes';
            const lista = tareas
                .filter(t => estado === 'todas' || (estado === 'hechas' ? !!t.hecha : !t.hecha))
                .sort((a, b) => (!!a.hecha - !!b.hecha) || String(b.creada || '').localeCompare(String(a.creada || '')));
            return {
                estado, total: lista.length,
                tareas: lista.slice(0, 200).map(t => ({ id: t.id, texto: t.texto || '', hecha: !!t.hecha, anotada: String(t.creada || '').slice(0, 10) || null, ...(t.hecha ? { hecha_el: String(t.hechaEn || '').slice(0, 10) || null } : {}) })),
            };
        },
    },
    {
        name: 'proyectos',
        description: "The user's active projects in Finanzas 360 with their tasks (status, priority, due date, planned day, repeat, reminder), recent progress notes and milestones. / Proyectos activos con sus tareas, avances y metas.",
        inputSchema: esquema({
            proyecto: { type: 'string', description: 'Project id or exact name (proyecto). Defaults to all active projects.' },
            incluir_hechas: { type: 'boolean', description: 'Include tasks already done (default false).' },
            estado: { type: 'string', enum: ESTADOS_PROYECTO_VALORES.filter(e => e !== 'archivado'), description: 'Only projects in this state: activo (En curso), pausado, aplazado or terminado. Defaults to all except archived.' },
        }),
        colecciones: ['proyectos', 'proyecto_items'],
        run: ({ proyectos, proyecto_items }, args) => {
            const filtro = typeof args.proyecto === 'string' ? args.proyecto.trim() : '';
            const orden = { alta: 0, media: 1, baja: 2 };
            const activos = proyectos.filter(proyectoVisible).filter(p => !args.estado || estadoProyecto(p) === args.estado).filter(p => !filtro || p.id === filtro || sinTilde(p.nombre) === sinTilde(filtro));
            return {
                proyectos: activos.map(p => {
                    // Solo tareas, avances y metas, con campos elegidos (nunca contactos, archivos, enlaces, notas ni el mapa).
                    const items = proyecto_items.filter(i => i.proyectoId === p.id);
                    const tareas = items.filter(i => i.tipo === 'tarea');
                    return {
                        id: p.id, nombre: p.nombre || '', emoji: p.emoji || null, estado: estadoProyecto(p),
                        tareas_pendientes: tareas.filter(t => t.estado !== 'hecha').length,
                        tareas_hechas: tareas.filter(t => t.estado === 'hecha').length,
                        tareas: tareas.filter(t => args.incluir_hechas === true || t.estado !== 'hecha')
                            .sort((a, b) => (orden[a.prioridad] ?? 1) - (orden[b.prioridad] ?? 1) || String(a.planeada || a.vence || '9').localeCompare(String(b.planeada || b.vence || '9')))
                            .map(t => ({
                                id: t.id, titulo: t.titulo || '', estado: t.estado || 'pendiente', prioridad: t.prioridad || 'media',
                                vence: t.vence || null, la_hago_el: t.planeada || null, repetir: t.repetir || null, recordatorio: t.recordatorio || null,
                                ...(t.descripcion ? { descripcion: String(t.descripcion).slice(0, 500) } : {}),
                            })),
                        avances: items.filter(i => i.tipo === 'avance').sort((a, b) => String(b.fecha || '').localeCompare(String(a.fecha || ''))).slice(0, 10)
                            .map(a => ({ id: a.id, texto: a.texto || '', fecha: a.fecha || null })),
                        metas: items.filter(i => i.tipo === 'meta').map(m => ({ id: m.id, titulo: m.titulo || '', fecha_limite: m.fechaLimite || null, completada: !!m.completada })),
                    };
                }),
            };
        },
    },
    {
        name: 'reglas_ahorro',
        description: "The user's automatic savings rules in Finanzas 360: for each new income, a percentage or a fixed amount is set aside for a savings goal (automatically or after confirmation). / Reglas automáticas de ahorro.",
        inputSchema: esquema({ incluir_pausadas: { type: 'boolean', description: 'Include paused rules (default true).' } }),
        colecciones: ['reglas_ahorro', 'metas'],
        run: ({ reglas_ahorro, metas }, args) => ({
            reglas: reglas_ahorro.filter(r => args.incluir_pausadas !== false || r.activa !== false).map(r => {
                const meta = metas.find(m => m.id === r.metaId);
                return {
                    id: r.id, meta_id: r.metaId || null, meta: meta ? meta.nombre : null, tipo: r.tipo === 'fijo' ? 'fijo' : 'porcentaje', valor: n(r.valor),
                    categoria: r.categoria || null, automatica: !!r.auto, activa: r.activa !== false, descripcion: describirRegla(r, meta),
                };
            }),
        }),
    },
];

// Colecciones que alguna herramienta puede leer: lista cerrada (defensa en profundidad).
const PERMITIDAS = new Set(['transacciones', 'limites', 'deudas', 'cuentas', 'activos', 'presupuesto', 'metas', 'habitos', 'rutina', 'recordatorios', 'tareas', 'proyectos', 'proyecto_items', 'reglas_ahorro']);
const ESCRITURA = new Set(HERRAMIENTAS_ESCRITURA.map(h => h.name));

async function ejecutar(env, uid, herramienta, args) {
    const nombres = herramienta.colecciones.filter(c => PERMITIDAS.has(c));
    const datos = Object.fromEntries(await Promise.all(nombres.map(async c => [c, await leerColeccion(env, uid, c)])));
    return herramienta.run(datos, args && typeof args === 'object' && !Array.isArray(args) ? args : {});
}

// Instrucciones del servidor (los primeros 512 caracteres deben bastar).
const instrucciones = (escritura) => escritura
    ? 'Finanzas 360: datos personales del usuario. Montos en COP salvo inversiones en USD; fechas en hora de Colombia. Puedes leer y crear, editar o borrar casi todo: movimientos, transferencias, inversiones, activos, deudas, cuentas, metas y sus aportes, presupuesto, reglas de ahorro, proyectos, hábitos, rutina, diario y recordatorios. Usa los ids de las lecturas. Borrar o quitar deshace lo ligado y lo lista en "tambien": cuéntaselo al usuario. Sin acceso a bóveda ni coach. Reuniones: Google Calendar.'
    : 'Finanzas 360: datos personales del usuario (finanzas, presupuesto, metas, hábitos, recordatorios, tareas y proyectos), solo lectura: este acceso no puede crear, editar ni borrar. Montos en pesos colombianos (COP) salvo que se indique USD. Las fechas están en hora de Colombia. Los cambios se hacen desde la app. Las reuniones están en Google Calendar, no aquí.';

const resultado = (texto, estructurado, isError = false) => ({ content: [{ type: 'text', text: texto }], ...(estructurado ? { structuredContent: estructurado } : {}), isError });

function noAutorizado(request) {
    const origin = new URL(request.url).origin;
    return json({ error: 'invalid_token', error_description: 'Falta un token válido.' }, 401, {
        'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="${SCOPE}"`,
    });
}

// POST /mcp
export async function mcpPost(context) {
    const { request, env } = context;
    const auth = request.headers.get('Authorization') || '';
    const sesion = await sesionDeToken(env, auth.startsWith('Bearer ') ? auth.slice(7) : '', new URL(request.url).origin);
    if (!sesion) return noAutorizado(request);
    const { uid } = sesion;
    const puedeEscribir = sesion.scopes.includes(SCOPE_ESCRITURA);

    let msg;
    try { msg = await request.json(); } catch { return rpcError(null, -32700, 'JSON inválido'); }
    if (Array.isArray(msg)) return rpcError(null, -32600, 'No se admiten lotes');
    const { id = null, method, params = {} } = msg || {};

    // Diagnóstico: qué pide el asistente (solo el método, nunca datos).
    console.log(`mcp: ${method}${method === 'initialize' ? ` (${params.protocolVersion || '?'}, ${params.clientInfo?.name || '?'})` : ''}`);

    // Notificaciones (sin id): se aceptan sin respuesta.
    if (id === null || id === undefined) return new Response(null, { status: 202 });

    switch (method) {
        case 'initialize': {
            const pedida = params.protocolVersion;
            return rpcOk(id, {
                protocolVersion: VERSIONES.includes(pedida) ? pedida : VERSIONES[1],
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: 'finanzas-360', title: 'Finanzas 360', version: '1.2.0' },
                instructions: instrucciones(puedeEscribir),
            });
        }
        case 'ping':
            return rpcOk(id, {});
        case 'tools/list':
            return rpcOk(id, {
                tools: [
                    ...HERRAMIENTAS.map(h => ({ name: h.name, title: h.name.replace(/_/g, ' '), description: h.description, inputSchema: h.inputSchema, annotations: LECTURA })),
                    ...(puedeEscribir ? HERRAMIENTAS_ESCRITURA.map(h => ({ name: h.name, title: h.title, description: h.description, inputSchema: h.inputSchema, annotations: h.annotations })) : []),
                ],
            });
        case 'tools/call': {
            if (ESCRITURA.has(params.name)) {
                const h = HERRAMIENTAS_ESCRITURA.find(x => x.name === params.name);
                if (!puedeEscribir) {
                    console.warn(`mcp: ${h.name} rechazada (sin permiso de escritura)`);
                    return rpcOk(id, resultado(h.annotations.readOnlyHint ? 'Esta herramienta no está disponible con este acceso.' : 'Este acceso es de solo lectura: no tiene permiso para crear, editar ni borrar. Haz el cambio desde la app.', null, true));
                }
                try {
                    const r = await ejecutarEscritura(env, uid, h, params.arguments);
                    console.log(`mcp: ${h.name} ok`);
                    return rpcOk(id, resultado(`${r.mensaje}\n${JSON.stringify(r.datos)}`, { mensaje: r.mensaje, ...r.datos }));
                } catch (e) {
                    if (e instanceof ErrorUsuario) {
                        console.log(`mcp: ${h.name} rechazada (validación)`);
                        return rpcOk(id, resultado(e.message, null, true));
                    }
                    console.error(`mcp: ${h.name} error`, e?.message);
                    const texto = e instanceof ErrorFirestore && e.status === 404 ? 'Ese registro ya no existe; no se cambió nada.'
                        : e instanceof ErrorFirestore && e.status === 409 ? 'Los datos cambiaron mientras se guardaba (quizá desde la app); no se cambió nada. Vuelve a consultar y repite.'
                        : e instanceof ErrorFirestore && (e.status === 400 || e.status === 403) ? 'Solicitud no permitida.'
                            : 'No se pudo guardar el cambio en este momento. Intenta de nuevo.';
                    return rpcOk(id, resultado(texto, null, true));
                }
            }
            const h = HERRAMIENTAS.find(x => x.name === params.name);
            if (!h) return rpcError(id, -32602, `Herramienta desconocida: ${params.name}`);
            try {
                const r = await ejecutar(env, uid, h, params.arguments);
                console.log(`mcp: ${h.name} ok`);
                return rpcOk(id, resultado(JSON.stringify(r), r));
            } catch (e) {
                console.error(`mcp: ${h.name} error`, e?.message);
                return rpcOk(id, resultado('No se pudieron leer los datos en este momento.', null, true));
            }
        }
        default:
            return rpcError(id, -32601, `Método no soportado: ${method}`);
    }
}

// GET /mcp: sin flujo SSE iniciado por el servidor.
export function mcpGet() {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
}
