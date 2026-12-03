# Finanzas 360 — contexto para agentes (Claude, Codex)

App personal de finanzas, hábitos, metas y proyectos. Un solo usuario. Interfaz en español (Colombia), tuteo.

## Cómo está armada
- **Interfaz:** React 18 + Vite. Pantallas en `src/screens/`, lógica pura en `src/lib/` (sin React, para poder probarla), sistema de diseño en `src/ui/f360.jsx` y `src/styles/f360.css`.
- **Datos:** Firestore en `artifacts/mi-finanzas-app-v1/users/{uid}/<colección>`. Se leen con `onSnapshot` en `src/App.jsx` y se escriben con `genericAdd`, `genericUpdate` y `genericDelete`.
- **Servidor:** Cloudflare Worker (`src/worker.js` enruta, endpoints en `functions/api/`). Plan gratuito: 10 ms de CPU por petición. KV para tokens de Google y archivos de proyectos.
- **Plataformas:** web (Cloudflare), iPhone (Capacitor: carga la interfaz desde Cloudflare) y Windows (Electron, `npm run dist:win`).
- **Notificaciones:** locales, un solo programador en `src/native/programador.js`.
- **Hoja para Gemini:** `src/lib/hoja.js` sincroniza los datos con una hoja de Google editable.
- **Conector MCP:** `functions/api/mcp.js` (lectura) y `mcp-escritura.js` + `mcp-finanzas.js` (escritura de toda la app menos la bóveda y el coach, solo con el scope `finanzas.escritura` del cliente de ChatGPT; Gemini es solo lectura). Lo que toca varios documentos va en un commit atómico y replica las cascadas de la app (`src/lib/cascadas.js`): si cambias `borrarMovimiento` o los aportes en la app, actualiza también esa lógica. OAuth en `mcp-oauth.js`. Pruebas: `node pruebas/correr.mjs`.

## Reglas
- **No se paga nada:** solo planes gratuitos (Cloudflare Free, Firebase Spark).
- **Secretos:** nunca escribir ni mostrar claves, tokens o contraseñas. Van como secretos del Worker.
- **Privado:** la bóveda (`passwords`, `vault_config`, `proyecto_credenciales`), el chat del coach y los contactos de proyectos no se exportan a la hoja, al MCP ni a la IA. Los ingresos son de solo lectura en la hoja.
- **Endpoints nuevos:** exigir sesión con `usuarioDeRequest` (`functions/lib/auth.js`).
- **Lógica nueva:** en `src/lib/`, sin React, con pruebas.
- **Archivos con CRLF:** conservar los finales de línea existentes.
- **Diseño:** usar los tokens (`var(--primary)`, `var(--line)`…) y componentes de `f360`; revisar siempre a 375 px de ancho.

## Flujo de trabajo
- Rama nueva desde `main` → PR → el usuario aprueba antes de fusionar. Fusionar a `main` publica solo (Cloudflare Workers Builds).
- No fusionar, publicar ni reinstalar el .exe sin que el usuario lo pida.
- Antes de un PR: `npm run build` sin errores y pruebas de la lógica tocada.

## Comandos
- `npm run dev` — interfaz en local.
- `npm run build` — compila interfaz y Worker.
- `npx wrangler deploy --dry-run` — comprueba el Worker y sus bindings sin publicar.
- `npm run dist:win` — instalador de Windows en `release/`.

## Consultarse entre agentes
- **Claude → Codex:** `codex exec -s read-only -o <archivo> "<pregunta>" < /dev/null` — solo lectura, para segunda opinión o revisión.
- **Codex → Claude:** `claude -p "<pregunta>"`. Necesita red, así que Codex debe lanzarse con `-s workspace-write -c sandbox_workspace_write.network_access=true`.
- Cada consulta abre una sesión nueva de Claude que no recuerda conversaciones anteriores, pero lee el repo y este archivo.
- Uno dirige la tarea y consulta al otro solo cuando aporta (segunda opinión, revisar un cambio delicado).
- Máximo una ida y vuelta por tema, sin cadenas de consultas.
- Quien es consultado no modifica archivos salvo que el usuario lo pida.
- Cada consulta gasta uso de los dos planes.
