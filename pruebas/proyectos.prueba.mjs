// Estados de proyecto: helpers, "Esta semana" y recordatorios (corre con `node pruebas/correr.mjs`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    ESTADOS_PROYECTO, ESTADOS_PROYECTO_VALORES, estadoProyecto, proyectoEnCurso, proyectoVisible,
    proyectoRecibeTareaRapida, ordenarProyectos, contarPorEstado, agendaSemana,
} from '../src/lib/proyectos.js';
import { calcularOcurrencias } from '../src/native/programador.js';

test('estadoProyecto normaliza valores viejos, ausentes y desconocidos a activo', () => {
    assert.equal(estadoProyecto({}), 'activo');
    assert.equal(estadoProyecto({ estado: undefined }), 'activo');
    assert.equal(estadoProyecto({ estado: null }), 'activo');
    assert.equal(estadoProyecto({ estado: '' }), 'activo');
    assert.equal(estadoProyecto({ estado: 'cualquiera' }), 'activo');
    assert.equal(estadoProyecto(null), 'activo');
    for (const e of ['activo', 'pausado', 'aplazado', 'terminado', 'archivado']) assert.equal(estadoProyecto({ estado: e }), e);
});

test('ESTADOS_PROYECTO: orden, etiquetas y valores aceptados', () => {
    assert.deepEqual(ESTADOS_PROYECTO.map(e => e.id), ['activo', 'pausado', 'aplazado', 'terminado']);
    assert.equal(ESTADOS_PROYECTO[0].etiqueta, 'En curso');
    assert.deepEqual(ESTADOS_PROYECTO_VALORES, ['activo', 'pausado', 'aplazado', 'terminado', 'archivado']);
    assert.ok(ESTADOS_PROYECTO.every(e => e.color.startsWith('var(--') && e.fondo.startsWith('var(--')));
});

test('proyectoEnCurso, proyectoVisible y proyectoRecibeTareaRapida', () => {
    const casos = {
        activo: [true, true, true], pausado: [false, true, true], aplazado: [false, true, true],
        terminado: [false, true, false], archivado: [false, false, false],
    };
    for (const [estado, [curso, visible, recibe]] of Object.entries(casos)) {
        assert.equal(proyectoEnCurso({ estado }), curso, `enCurso ${estado}`);
        assert.equal(proyectoVisible({ estado }), visible, `visible ${estado}`);
        assert.equal(proyectoRecibeTareaRapida({ estado }), recibe, `recibe ${estado}`);
    }
    assert.equal(proyectoEnCurso({}), true);
    assert.equal(proyectoVisible({}), true);
});

test('ordenarProyectos agrupa por estado y conserva el orden dentro de cada uno', () => {
    const l = [{ id: 'a', estado: 'terminado' }, { id: 'b', estado: 'pausado' }, { id: 'c' }, { id: 'd', estado: 'aplazado' }, { id: 'e', estado: 'activo' }, { id: 'f', estado: 'pausado' }];
    assert.deepEqual(ordenarProyectos(l).map(p => p.id), ['c', 'e', 'b', 'f', 'd', 'a']);
    assert.deepEqual(l.map(p => p.id), ['a', 'b', 'c', 'd', 'e', 'f'], 'no muta la lista');
});

test('contarPorEstado no cuenta archivados', () => {
    const c = contarPorEstado([{ estado: 'activo' }, {}, { estado: 'pausado' }, { estado: 'archivado' }, { estado: 'terminado' }]);
    assert.deepEqual(c, { activo: 2, pausado: 1, aplazado: 0, terminado: 1 });
});

const hoy = new Date(2026, 11, 4, 9, 0, 0); // 2026-12-04 09:00 local
const PROYECTOS = ['activo', 'pausado', 'aplazado', 'terminado', 'archivado'].map(e => ({ id: `p-${e}`, nombre: e, estado: e }))
    .concat([{ id: 'p-viejo', nombre: 'viejo' }]); // sin estado = En curso

test('agendaSemana solo incluye proyectos En curso (con y sin estado)', () => {
    const items = PROYECTOS.flatMap(p => [
        { id: `h-${p.id}`, tipo: 'tarea', proyectoId: p.id, titulo: 'hoy', estado: 'pendiente', planeada: '2026-12-04' },
        { id: `a-${p.id}`, tipo: 'tarea', proyectoId: p.id, titulo: 'atrasada', estado: 'pendiente', vence: '2026-12-01' },
    ]);
    const r = agendaSemana(items, PROYECTOS, hoy);
    assert.deepEqual(r.atrasadas.map(x => x.proyecto.id).sort(), ['p-activo', 'p-viejo']);
    assert.deepEqual(r.dias[0].filas.map(x => x.proyecto.id).sort(), ['p-activo', 'p-viejo']);
});

test('calcularOcurrencias: solo los proyectos En curso programan recordatorios de tareas', () => {
    const proyectoItems = PROYECTOS.map(p => ({ id: `t-${p.id}`, tipo: 'tarea', proyectoId: p.id, titulo: 'x', estado: 'pendiente', recordatorio: '2026-12-05T10:00' }));
    const r = calcularOcurrencias({ proyectos: PROYECTOS, proyectoItems, rutinaOn: false, ahora: hoy });
    const claves = r.filter(n => n.clave.startsWith('proy-')).map(n => n.clave).sort();
    assert.deepEqual(claves, ['proy-t-p-activo', 'proy-t-p-viejo']);
});
