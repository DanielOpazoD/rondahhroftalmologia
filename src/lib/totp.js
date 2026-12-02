/**
 * TOTP (RFC 6238) / HOTP (RFC 4226) con HMAC-SHA1 y Base32 (RFC 4648), en JS
 * puro y sin dependencias. Compatible con Google Authenticator y cualquier app
 * de autentificación estándar (6 dígitos, 30 segundos, SHA-1).
 */
import { utf8 } from './sha256.js';

/** Período estándar de TOTP en segundos. */
const TOTP_PERIOD = 30;
/** Dígitos estándar de un código TOTP. */
const TOTP_DIGITS = 6;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** @param {number} x @param {number} n */
const rotl = (x, n) => ((x << n) | (x >>> (32 - n))) >>> 0;

/**
 * Paso de compresión SHA-1 (una ronda de 80 pasos sobre el bloque en W).
 * @param {Uint32Array} H @param {Uint32Array} W
 */
function sha1Block(H, W) {
  let [a, b, c, d, e] = H;
  for (let i = 0; i < 80; i++) {
    let f;
    let k;
    if (i < 20) {
      f = (b & c) | (~b & d);
      k = 0x5a827999;
    } else if (i < 40) {
      f = b ^ c ^ d;
      k = 0x6ed9eba1;
    } else if (i < 60) {
      f = (b & c) | (b & d) | (c & d);
      k = 0x8f1bbcdc;
    } else {
      f = b ^ c ^ d;
      k = 0xca62c1d6;
    }
    const t = (rotl(a, 5) + f + e + k + W[i]) >>> 0;
    e = d;
    d = c;
    c = rotl(b, 30);
    b = a;
    a = t;
  }
  H[0] = (H[0] + a) >>> 0;
  H[1] = (H[1] + b) >>> 0;
  H[2] = (H[2] + c) >>> 0;
  H[3] = (H[3] + d) >>> 0;
  H[4] = (H[4] + e) >>> 0;
}

/**
 * SHA-1 (FIPS 180-4), usado únicamente dentro de HMAC-SHA1 para TOTP (RFC 6238).
 * @param {Uint8Array | string} input
 * @returns {Uint8Array} 20 bytes
 */
export function sha1(input) {
  const msg = typeof input === 'string' ? utf8(input) : input;
  const bitLen = msg.length * 8;
  const padded = new Uint8Array(Math.ceil((msg.length + 9) / 64) * 64);
  padded.set(msg);
  padded[msg.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLen / 2 ** 32));
  view.setUint32(padded.length - 4, bitLen >>> 0);
  const H = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]);
  const W = new Uint32Array(80);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 80; i++) W[i] = rotl(W[i - 3] ^ W[i - 8] ^ W[i - 14] ^ W[i - 16], 1);
    sha1Block(H, W);
  }
  const out = new Uint8Array(20);
  const outView = new DataView(out.buffer);
  H.forEach((v, i) => outView.setUint32(i * 4, v));
  return out;
}

/**
 * HMAC-SHA1 (RFC 2104).
 * @param {Uint8Array | string} key
 * @param {Uint8Array | string} message
 * @returns {Uint8Array} 20 bytes
 */
export function hmacSha1(key, message) {
  let k = typeof key === 'string' ? utf8(key) : key;
  const msg = typeof message === 'string' ? utf8(message) : message;
  if (k.length > 64) k = sha1(k);
  const block = new Uint8Array(64);
  block.set(k);
  const inner = new Uint8Array(64 + msg.length);
  for (let i = 0; i < 64; i++) inner[i] = block[i] ^ 0x36;
  inner.set(msg, 64);
  const outer = new Uint8Array(64 + 20);
  for (let i = 0; i < 64; i++) outer[i] = block[i] ^ 0x5c;
  outer.set(sha1(inner), 64);
  return sha1(outer);
}

/**
 * Codifica bytes en Base32 (RFC 4648, sin relleno `=`).
 * @param {Uint8Array} bytes
 */
export function base32Encode(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/**
 * Decodifica Base32 (RFC 4648); null si contiene caracteres inválidos o está vacío.
 * @param {string} str
 * @returns {Uint8Array | null}
 */
export function base32Decode(str) {
  const clean = String(str || '')
    .toUpperCase()
    .replace(/[\s=-]/g, '');
  if (!clean) return null;
  const out = [];
  let bits = 0;
  let value = 0;
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

/**
 * Genera un secreto TOTP aleatorio de 160 bits (32 caracteres Base32).
 * @param {(n: number) => Uint8Array} [rng]
 */
export function generateTotpSecret(rng = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n))) {
  return base32Encode(rng(20));
}

/**
 * Código HOTP para un contador entero (RFC 4226).
 * @param {Uint8Array} keyBytes
 * @param {number} counter
 * @param {number} [digits]
 */
function hotp(keyBytes, counter, digits = TOTP_DIGITS) {
  const buf = new Uint8Array(8);
  const view = new DataView(buf.buffer);
  view.setUint32(0, Math.floor(counter / 2 ** 32));
  view.setUint32(4, counter >>> 0);
  const mac = hmacSha1(keyBytes, buf);
  const off = mac[19] & 0x0f;
  const bin = ((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

/**
 * Comparación en tiempo constante de dos textos del mismo largo.
 * @param {string} a @param {string} b
 */
function constEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Código TOTP vigente para un secreto Base32 y un instante (ms).
 * @param {string} secretB32
 * @param {number} [timeMs]
 * @param {{period?: number, digits?: number}} [opts]
 */
export function totpAt(secretB32, timeMs = Date.now(), { period = TOTP_PERIOD, digits = TOTP_DIGITS } = {}) {
  const key = base32Decode(secretB32);
  if (!key || !key.length) throw new Error('Secreto TOTP inválido');
  return hotp(key, Math.floor(timeMs / 1000 / period), digits);
}

/**
 * Busca coincidencia de `clean` alrededor de `cur` dentro de ±`skew` pasos,
 * rechazando pasos <= `minStep` (anti-reuso).
 * @param {Uint8Array} key @param {string} clean @param {number} cur
 * @param {{digits: number, skew?: number, minStep?: number}} cfg
 * @returns {{ok: true, step: number} | {ok: false}}
 */
function matchTotpStep(key, clean, cur, cfg) {
  const skew = cfg.skew ?? 1;
  const minStep = cfg.minStep ?? -1;
  for (let d = -skew; d <= skew; d++) {
    const step = cur + d;
    if (step < 0 || step <= minStep) continue;
    if (constEqual(hotp(key, step, cfg.digits), clean)) return { ok: true, step };
  }
  return { ok: false };
}

/**
 * Verifica un código TOTP de 6 dígitos con tolerancia de ±`skew` pasos de
 * 30 s. Si se indica `minStep`, rechaza pasos <= `minStep` (impide reusar el
 * mismo código dentro de la misma ventana).
 * @param {string} secretB32
 * @param {unknown} code
 * @param {number} [timeMs]
 * @param {{period?: number, digits?: number, skew?: number, minStep?: number}} [opts]
 * @returns {{ok: true, step: number} | {ok: false}}
 */
export function verifyTotp(secretB32, code, timeMs = Date.now(), opts = {}) {
  const period = opts.period ?? TOTP_PERIOD;
  const digits = opts.digits ?? TOTP_DIGITS;
  const clean = String(code ?? '').replace(/[\s-]/g, '');
  if (clean.length !== digits || !/^\d+$/.test(clean)) return { ok: false };
  const key = base32Decode(secretB32);
  if (!key || !key.length) return { ok: false };
  const cur = Math.floor(timeMs / 1000 / period);
  return matchTotpStep(key, clean, cur, { digits, skew: opts.skew, minStep: opts.minStep });
}

/**
 * URI estándar `otpauth://totp/...` para escanear con Google Authenticator.
 * @param {{issuer: string, account: string, secret: string}} o
 */
export function otpauthUri({ issuer, account, secret }) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const clean = secret.toUpperCase().replace(/[\s=-]/g, '');
  return `otpauth://totp/${label}?secret=${clean}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_PERIOD}`;
}
