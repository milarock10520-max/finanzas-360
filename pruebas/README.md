# Pruebas del conector MCP

Correr con `node pruebas/correr.mjs` (desde la raíz, tras `npm install`): empaqueta con el esbuild de node_modules y usa `node --test`.
Simulan en memoria KV y Firestore REST; no tocan datos reales ni necesitan secretos (la clave de la cuenta de servicio se genera en cada corrida).
La prueba de regresión de lectura compara contra el servidor MCP del commit 0ef08ed (necesita git).
Las pruebas de cascadas extraen `borrarMovimiento` de `src/App.jsx` y comparan el estado que deja la app con el que deja `borrar_movimiento` (correr.mjs pasa la raíz en `F360_RAIZ`).
El Firestore simulado implementa `documents:commit` atómico (precondiciones `exists` y `updateTime`; si una falla no se aplica nada) y consultas por igualdad y por rango.
