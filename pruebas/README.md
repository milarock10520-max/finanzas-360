# Pruebas del conector MCP

Correr con `node pruebas/correr.mjs` (desde la raíz, tras `npm install`): empaqueta con el esbuild de node_modules y usa `node --test`.
Simulan en memoria KV y Firestore REST; no tocan datos reales ni necesitan secretos (la clave de la cuenta de servicio se genera en cada corrida).
La prueba de regresión de lectura compara contra el servidor MCP del commit 0ef08ed (necesita git).
