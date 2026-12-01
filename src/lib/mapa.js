// Mapa mental de un proyecto (sin React, para poder probarlo).
// Se guarda en el documento del proyecto como `mapa: [{ id, texto, padre, tareaId? }]`;
// padre null = idea principal (cuelga del nombre del proyecto).

export const nuevoIdNodo = () => `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

// Lista plana → árbol con hijos y número de rama (para el color). Un nodo cuyo padre
// ya no existe sube a idea principal; los ciclos se cortan.
export function arbolMapa(nodos = []) {
    const ids = new Set(nodos.map(n => n.id));
    const hijosDe = new Map();
    nodos.forEach(n => {
        const p = n.padre && ids.has(n.padre) && n.padre !== n.id ? n.padre : null;
        if (!hijosDe.has(p)) hijosDe.set(p, []);
        hijosDe.get(p).push(n);
    });
    const vistos = new Set();
    const armar = (n, rama) => {
        vistos.add(n.id);
        return { ...n, rama, hijos: (hijosDe.get(n.id) || []).filter(h => !vistos.has(h.id)).map(h => armar(h, rama)) };
    };
    const raices = (hijosDe.get(null) || []).map((n, i) => armar(n, i));
    // Nodos atrapados en un ciclo (a → b → a): se muestran como ideas principales.
    nodos.forEach(n => { if (!vistos.has(n.id)) raices.push(armar({ ...n, padre: null }, raices.length)); });
    return raices;
}

// Ids de un nodo y todo lo que cuelga de él.
export function quitarRama(nodos = [], id) {
    const fuera = new Set([id]);
    let cambio = true;
    while (cambio) {
        cambio = false;
        nodos.forEach(n => { if (n.padre && fuera.has(n.padre) && !fuera.has(n.id)) { fuera.add(n.id); cambio = true; } });
    }
    return [...fuera];
}

const recortar = (t, max) => { const s = String(t || '').trim() || '…'; return s.length > max ? `${s.slice(0, max - 1)}…` : s; };

// Posiciones para dibujar el mapa de izquierda a derecha.
export function layoutMapa(nombreProyecto, nodos = [], opt = {}) {
    const { anchoNodo = 172, altoNodo = 36, separacionX = 44, separacionY = 12, margen = 12, anchoRaiz = 190 } = opt;
    const raices = arbolMapa(nodos);
    const cajas = [];
    const lineas = [];
    let filaY = margen;
    const colocar = (n, nivel) => {
        const x = margen + anchoRaiz + separacionX + (nivel - 1) * (anchoNodo + separacionX);
        let y;
        if (!n.hijos.length) { y = filaY; filaY += altoNodo + separacionY; }
        const hijos = n.hijos.map(h => colocar(h, nivel + 1));
        if (hijos.length) y = (hijos[0].y + hijos[hijos.length - 1].y) / 2;
        const caja = { id: n.id, texto: n.texto, etiqueta: recortar(n.texto, 22), tareaId: n.tareaId || null, rama: n.rama, x, y, w: anchoNodo, h: altoNodo };
        cajas.push(caja);
        hijos.forEach(h => lineas.push({ id: `${n.id}-${h.id}`, rama: n.rama, d: curva(caja.x + caja.w, caja.y + altoNodo / 2, h.x, h.y + altoNodo / 2) }));
        return caja;
    };
    const principales = raices.map(r => colocar(r, 1));
    const alto = Math.max(filaY - separacionY + margen, altoNodo + 2 * margen);
    const raiz = { id: '__raiz', raiz: true, texto: nombreProyecto, etiqueta: recortar(nombreProyecto, 24), rama: 0, x: margen, y: (alto - altoNodo - 8) / 2, w: anchoRaiz, h: altoNodo + 8 };
    principales.forEach(p => lineas.push({ id: `raiz-${p.id}`, rama: p.rama, d: curva(raiz.x + raiz.w, raiz.y + raiz.h / 2, p.x, p.y + altoNodo / 2) }));
    const maxX = cajas.reduce((m, c) => Math.max(m, c.x + c.w), raiz.x + raiz.w);
    return { cajas: [raiz, ...cajas], lineas, ancho: maxX + margen, alto };
}

const curva = (x1, y1, x2, y2) => {
    const mx = (x1 + x2) / 2;
    return `M${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
};
