/**
 * Generador minimalista de códigos QR (ISO/IEC 18004, versiones 1 a 10, modo
 * Byte, corrección de errores nivel M) en JS puro, sin dependencias.
 *
 * Pensado para renderizar el URI `otpauth://` de Google Authenticator como un
 * SVG (`data:image/svg+xml;base64,...`) compatible con CSP estricta
 * (`img-src 'self' data: blob:`, sin estilos en línea ni recursos externos).
 */
import { utf8 } from './sha256.js';

/**
 * Parámetros nivel M para versiones 1..10 (ISO/IEC 18004 Tabla 9):
 * [totalDataCW, ecCWPerBlock, g1Blocks, g1DataCW, g2Blocks, g2DataCW].
 * @type {readonly (readonly [number, number, number, number, number, number])[]}
 */
const VER_M = Object.freeze([
  [16, 10, 1, 16, 0, 0], // v1  (21×21, hasta 14 bytes)
  [28, 16, 1, 28, 0, 0], // v2  (25×25, hasta 26 bytes)
  [44, 26, 1, 44, 0, 0], // v3  (29×29, hasta 42 bytes)
  [64, 18, 2, 32, 0, 0], // v4  (33×33, hasta 62 bytes)
  [86, 24, 2, 43, 0, 0], // v5  (37×37, hasta 84 bytes)
  [108, 16, 4, 27, 0, 0], // v6  (41×41, hasta 106 bytes)
  [124, 18, 4, 31, 0, 0], // v7  (45×45, hasta 122 bytes)
  [154, 22, 2, 38, 2, 39], // v8  (49×49, hasta 152 bytes)
  [182, 22, 3, 36, 2, 37], // v9  (53×53, hasta 180 bytes)
  [216, 26, 4, 43, 1, 44], // v10 (57×57, hasta 213 bytes)
]);

/** Centros de patrones de alineación para versiones 1..10 (ISO/IEC 18004 Anexo E). */
const ALIGN = Object.freeze([[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]]);

/* ----------------------------------------------------- GF(256) / Reed-Solomon */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  GF_EXP[i] = x;
  GF_EXP[i + 255] = x;
  GF_LOG[x] = i;
  x = (x << 1) ^ (x & 0x80 ? 0x11d : 0);
}

/** @param {number} a @param {number} b */
const gfMul = (a, b) => (a && b ? GF_EXP[GF_LOG[a] + GF_LOG[b]] : 0);

/** Polinomio generador Reed-Solomon de grado `n`. @param {number} n */
function rsGenerator(n) {
  let g = [1];
  for (let i = 0; i < n; i++) {
    const next = new Array(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) {
      next[j] ^= g[j];
      next[j + 1] ^= gfMul(g[j], GF_EXP[i]);
    }
    g = next;
  }
  return g;
}

/** Codewords de corrección de errores Reed-Solomon para `data`. @param {Uint8Array} data @param {number} ecLen */
function rsEncode(data, ecLen) {
  const gen = rsGenerator(ecLen);
  const rem = new Uint8Array(ecLen);
  for (const b of data) {
    const factor = b ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (!factor) continue;
    for (let i = 0; i < ecLen; i++) rem[i] ^= gfMul(gen[i + 1], factor);
  }
  return rem;
}

/* ------------------------------------------------------------- codificación */

/** Versión mínima (1..10) que admite `byteLen` bytes en modo Byte nivel M. @param {number} byteLen */
function pickVersion(byteLen) {
  for (let v = 1; v <= VER_M.length; v++) {
    const headerBits = 4 + (v <= 9 ? 8 : 16);
    if (Math.ceil((headerBits + byteLen * 8) / 8) <= VER_M[v - 1][0]) return v;
  }
  throw new Error(`Texto demasiado largo para QR (${byteLen} bytes)`);
}

/** Construye los codewords de datos + relleno (`0xEC`, `0x11`). @param {Uint8Array} bytes @param {number} ver */
function encodeData(bytes, ver) {
  const total = VER_M[ver - 1][0];
  /** @type {number[]} */
  const bits = [];
  /** @param {number} val @param {number} len */
  const push = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  push(0b0100, 4); // modo Byte
  push(bytes.length, ver <= 9 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  const term = Math.min(4, total * 8 - bits.length);
  push(0, term);
  while (bits.length % 8) bits.push(0);
  const cw = new Uint8Array(total);
  for (let i = 0; i < bits.length / 8; i++) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i * 8 + j];
    cw[i] = v;
  }
  const pad = [0xec, 0x11];
  for (let i = bits.length / 8, p = 0; i < total; i++, p ^= 1) cw[i] = pad[p];
  return cw;
}

/** Divide en bloques, calcula RS e intercala datos + EC. @param {Uint8Array} data @param {number} ver */
function buildCodewords(data, ver) {
  const [, ecLen, g1, g1Len, g2, g2Len] = VER_M[ver - 1];
  /** @type {Uint8Array[]} */
  const dataBlocks = [];
  /** @type {Uint8Array[]} */
  const ecBlocks = [];
  let off = 0;
  for (const [count, len] of [
    [g1, g1Len],
    [g2, g2Len],
  ]) {
    for (let i = 0; i < count; i++) {
      const slice = data.subarray(off, off + len);
      off += len;
      dataBlocks.push(slice);
      ecBlocks.push(rsEncode(slice, ecLen));
    }
  }
  const out = [];
  const maxData = Math.max(g1Len, g2Len);
  for (let i = 0; i < maxData; i++) for (const b of dataBlocks) if (i < b.length) out.push(b[i]);
  for (let i = 0; i < ecLen; i++) for (const b of ecBlocks) out.push(b[i]);
  return new Uint8Array(out);
}

/* ----------------------------------------------------------- matriz y máscaras */

/**
 * Bits de formato (15 bits, nivel M = 0b00, máscara 0..7).
 * @param {number} mask
 */
export function formatBits(mask) {
  let d = mask << 10;
  for (let i = 4; i >= 0; i--) if ((d >>> (i + 10)) & 1) d ^= 0x537 << i;
  return ((mask << 10) | d) ^ 0x5412;
}

/**
 * Bits de versión (18 bits, para versiones >= 7).
 * @param {number} ver
 */
export function versionBits(ver) {
  let d = ver << 12;
  for (let i = 5; i >= 0; i--) if ((d >>> (i + 12)) & 1) d ^= 0x1f25 << i;
  return (ver << 12) | d;
}

/** @typedef {{size: number, mod: Uint8Array, fn: Uint8Array}} Grid */

/** Marca un módulo de función (no se enmascara ni recibe datos). @param {Grid} g @param {number} r @param {number} c @param {boolean} dark */
function setFn(g, r, c, dark) {
  if (r < 0 || c < 0 || r >= g.size || c >= g.size) return;
  const i = r * g.size + c;
  g.mod[i] = dark ? 1 : 0;
  g.fn[i] = 1;
}

/** Patrón buscador 7×7 más separador blanco. @param {Grid} g @param {number} r0 @param {number} c0 */
function drawFinder(g, r0, c0) {
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
      setFn(g, r0 + dr, c0 + dc, dist !== 2 && dist !== 4);
    }
  }
}

/** Patrón de alineación 5×5 centrado en (r0, c0). @param {Grid} g @param {number} r0 @param {number} c0 */
function drawAlign(g, r0, c0) {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) setFn(g, r0 + dr, c0 + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
  }
}

/** Dibuja los patrones fijos, reservando formato y versión. @param {number} ver @returns {Grid} */
function initGrid(ver) {
  const size = 17 + 4 * ver;
  const g = { size, mod: new Uint8Array(size * size), fn: new Uint8Array(size * size) };
  drawFinder(g, 0, 0);
  drawFinder(g, 0, size - 7);
  drawFinder(g, size - 7, 0);
  const centers = ALIGN[ver - 1];
  for (const r of centers) {
    for (const c of centers) {
      if (g.fn[r * size + c]) continue; // coincide con un buscador
      drawAlign(g, r, c);
    }
  }
  for (let i = 8; i < size - 8; i++) {
    setFn(g, 6, i, i % 2 === 0);
    setFn(g, i, 6, i % 2 === 0);
  }
  drawFormat(g, 0); // reserva celdas de formato (se sobreescribe al elegir máscara)
  if (ver >= 7) drawVersion(g, ver);
  return g;
}

/** Escribe los 15 bits de formato (en ambas copias) y el módulo oscuro fijo. @param {Grid} g @param {number} mask */
function drawFormat(g, mask) {
  const bits = formatBits(mask);
  const n = g.size;
  /** @param {number} k */
  const bit = (k) => Boolean((bits >>> k) & 1);
  const topLeft = [
    [8, 0],
    [8, 1],
    [8, 2],
    [8, 3],
    [8, 4],
    [8, 5],
    [8, 7],
    [8, 8],
    [7, 8],
    [5, 8],
    [4, 8],
    [3, 8],
    [2, 8],
    [1, 8],
    [0, 8],
  ];
  for (let i = 0; i < 15; i++) {
    const dark = bit(14 - i);
    setFn(g, topLeft[i][0], topLeft[i][1], dark);
    if (i < 7) setFn(g, n - 1 - i, 8, dark);
    else setFn(g, 8, n - 15 + i, dark);
  }
  setFn(g, n - 8, 8, true);
}

/** Escribe los 18 bits de versión (versiones >= 7). @param {Grid} g @param {number} ver */
function drawVersion(g, ver) {
  const bits = versionBits(ver);
  for (let i = 0; i < 18; i++) {
    const dark = Boolean((bits >>> i) & 1);
    const a = Math.floor(i / 3);
    const b = g.size - 11 + (i % 3);
    setFn(g, a, b, dark);
    setFn(g, b, a, dark);
  }
}

/** Coloca los bits de datos/EC en el recorrido zigzag estándar. @param {Grid} g @param {Uint8Array} cw */
function placeData(g, cw) {
  const n = g.size;
  let bitIdx = 0;
  const totalBits = cw.length * 8;
  for (let right = n - 1, up = true; right >= 1; right -= 2, up = !up) {
    if (right === 6) right = 5;
    for (let step = 0; step < n; step++) {
      const r = up ? n - 1 - step : step;
      for (const c of [right, right - 1]) {
        if (g.fn[r * n + c]) continue;
        const dark = bitIdx < totalBits ? (cw[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1 : 0;
        g.mod[r * n + c] = dark;
        bitIdx++;
      }
    }
  }
}

/** Condiciones de las 8 máscaras estándar (ISO/IEC 18004 Tabla 10). @type {((r: number, c: number) => boolean)[]} */
const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

/** Aplica o revierte (XOR) la máscara `mask` sobre los módulos de datos. @param {Grid} g @param {number} mask */
function toggleMask(g, mask) {
  const fn = MASKS[mask];
  const n = g.size;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const i = r * n + c;
      if (!g.fn[i] && fn(r, c)) g.mod[i] ^= 1;
    }
  }
}

/** Penalización de rachas (regla 1) en una fila o columna. @param {Grid} g @param {boolean} row */
function runPenalty(g, row) {
  const n = g.size;
  let score = 0;
  for (let a = 0; a < n; a++) {
    let run = 1;
    let prev = g.mod[row ? a * n : a];
    for (let b = 1; b < n; b++) {
      const cur = g.mod[row ? a * n + b : b * n + a];
      if (cur === prev) run++;
      else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
        prev = cur;
      }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  return score;
}

/** Penalización de bloques 2×2 (regla 2) y balance de oscuros (regla 4). @param {Grid} g */
function boxAndBalancePenalty(g) {
  const n = g.size;
  let score = 0;
  let dark = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const v = g.mod[r * n + c];
      dark += v;
      if (r < n - 1 && c < n - 1 && v === g.mod[r * n + c + 1] && v === g.mod[(r + 1) * n + c] && v === g.mod[(r + 1) * n + c + 1]) {
        score += 3;
      }
    }
  }
  const pct = (dark * 100) / (n * n);
  return score + Math.floor(Math.abs(pct - 50) / 5) * 10;
}

/** Penalización de una matriz enmascarada (menor es mejor). @param {Grid} g */
const penalty = (g) => runPenalty(g, true) + runPenalty(g, false) + boxAndBalancePenalty(g);

/**
 * Genera la matriz QR (módulos 0/1) para un texto UTF-8 (nivel M).
 * @param {string} text
 * @returns {{size: number, version: number, mask: number, modules: Uint8Array}}
 */
export function encodeQr(text) {
  const bytes = utf8(text);
  const version = pickVersion(bytes.length);
  const g = initGrid(version);
  placeData(g, buildCodewords(encodeData(bytes, version), version));
  let bestMask = 0;
  let bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    toggleMask(g, m);
    drawFormat(g, m);
    const s = penalty(g);
    if (s < bestScore) {
      bestScore = s;
      bestMask = m;
    }
    toggleMask(g, m);
  }
  toggleMask(g, bestMask);
  drawFormat(g, bestMask);
  return { size: g.size, version, mask: bestMask, modules: g.mod };
}

/**
 * Convierte el QR de `text` en un data URI SVG (fondo blanco con margen de 4
 * módulos, módulos negros; siempre legible incluso en tema oscuro).
 * @param {string} text
 */
export function qrSvgDataUri(text) {
  const { size, modules } = encodeQr(text);
  const quiet = 4;
  const dim = size + quiet * 2;
  /** @type {string[]} */
  const cmds = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r * size + c]) cmds.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges"><rect width="${dim}" height="${dim}" fill="#fff"/><path d="${cmds.join('')}" fill="#000"/></svg>`;
  return `data:image/svg+xml;base64,${btoa(svg)}`;
}
