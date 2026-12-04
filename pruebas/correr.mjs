// Empaqueta las pruebas con el esbuild de node_modules y las corre con `node --test`.
// Para comparar las herramientas de lectura con la versión anterior, extrae el servidor MCP
// del commit BASE (antes del conector de escritura) a una carpeta temporal.
import { build } from 'esbuild';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = '0ef08ed'; // main antes del conector de escritura
const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(path.join(tmpdir(), 'f360-pruebas-'));
const dirBase = path.join(tmp, 'base');

for (const f of ['functions/api/mcp.js', 'functions/api/mcp-oauth.js', 'functions/lib/firestore.js']) {
    const destino = path.join(dirBase, f);
    mkdirSync(path.dirname(destino), { recursive: true });
    writeFileSync(destino, execFileSync('git', ['show', `${BASE}:${f}`], { cwd: raiz }));
}

const salida = path.join(tmp, 'mcp.prueba.bundle.mjs');
const salidaLib = path.join(tmp, 'proyectos.prueba.bundle.mjs');
// Pruebas de lógica pura (src/lib y programador): no necesitan los plugins de abajo.
await build({
    entryPoints: [path.join(raiz, 'pruebas', 'proyectos.prueba.mjs')],
    bundle: true, format: 'esm', platform: 'node', target: 'node20', outfile: salidaLib, logLevel: 'error',
});
await build({
    entryPoints: [path.join(raiz, 'pruebas', 'mcp.prueba.mjs')],
    bundle: true, format: 'esm', platform: 'node', target: 'node20', outfile: salida, logLevel: 'error',
    plugins: [{
        name: 'base',
        setup(b) {
            b.onResolve({ filter: /^base-mcp$/ }, () => ({ path: path.join(dirBase, 'functions/api/mcp.js') }));
            // La versión base usa la misma lógica de src/lib que la actual.
            b.onResolve({ filter: /src\/lib\// }, (a) => (a.importer.startsWith(dirBase) ? { path: path.join(raiz, 'src/lib', path.basename(a.path)) } : undefined));
        },
    }],
});

// F360_RAIZ: las pruebas leen src/App.jsx para comparar con la cascada real de la app.
const r = spawnSync(process.execPath, ['--test', salida, salidaLib], { stdio: 'inherit', env: { ...process.env, F360_RAIZ: raiz } });
process.exit(r.status ?? 1);
