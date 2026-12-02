import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { sha1, hmacSha1, base32Encode, base32Decode, generateTotpSecret, totpAt, verifyTotp, otpauthUri } from '../src/lib/totp.js';
import { toHex } from '../src/lib/sha256.js';
import { encodeQr, qrSvgDataUri, formatBits, versionBits } from '../src/lib/qr.js';

describe('TOTP (RFC 4226 / RFC 6238)', () => {
  test('sha1 y hmacSha1 coinciden con node:crypto (incluyendo claves > 64 bytes)', () => {
    for (const msg of ['', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'a'.repeat(200), 'ñandú 🏥']) {
      assert.equal(toHex(sha1(msg)), createHash('sha1').update(msg).digest('hex'), msg.slice(0, 12));
    }
    for (const key of ['clave', 'k'.repeat(64), 'k'.repeat(100)]) {
      assert.equal(toHex(hmacSha1(key, 'mensaje')), createHmac('sha1', key).update('mensaje').digest('hex'));
    }
  });

  test('base32Encode y base32Decode cumplen RFC 4648 (y rechazan basura)', () => {
    const vectors = [
      ['', ''],
      ['f', 'MY'],
      ['fo', 'MZXQ'],
      ['foo', 'MZXW6'],
      ['foob', 'MZXW6YQ'],
      ['fooba', 'MZXW6YTB'],
      ['foobar', 'MZXW6YTBOI'],
    ];
    for (const [plain, b32] of vectors) {
      assert.equal(base32Encode(new TextEncoder().encode(plain)), b32);
      if (b32) assert.equal(new TextDecoder().decode(base32Decode(b32)), plain);
    }
    // Acepta minúsculas, espacios, guiones y relleno '='.
    assert.equal(new TextDecoder().decode(base32Decode('mzxw-6ytb oi==')), 'foobar');
    assert.equal(base32Decode(''), null);
    assert.equal(base32Decode('INVALID1890'), null);
  });

  test('vectores oficiales RFC 6238 Apéndice B (SHA-1, 8 dígitos y 6 dígitos)', () => {
    // Secreto oficial RFC 6238: ASCII "12345678901234567890"
    const secret = base32Encode(new TextEncoder().encode('12345678901234567890'));
    assert.equal(secret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    const vectors = [
      [59, '94287082'],
      [1111111109, '07081804'],
      [1111111111, '14050471'],
      [1234567890, '89005924'],
      [2000000000, '69279037'],
      [20000000000, '65353130'],
    ];
    for (const [sec, expected8] of vectors) {
      assert.equal(totpAt(secret, sec * 1000, { digits: 8 }), expected8, `t=${sec}`);
      assert.equal(totpAt(secret, sec * 1000), expected8.slice(-6), `6 dígitos t=${sec}`);
    }
    assert.throws(() => totpAt('!!!'), /inválido/);
  });

  test('generateTotpSecret, verifyTotp (ventana ±1 paso y anti-reuso) y otpauthUri', () => {
    const s = generateTotpSecret();
    assert.match(s, /^[A-Z2-7]{32}$/);
    const t0 = 1_700_000_010_000; // paso 56666667
    const step0 = Math.floor(t0 / 30_000);
    const codeCur = totpAt(s, t0);
    const codePrev = totpAt(s, t0 - 30_000);
    const codeNext = totpAt(s, t0 + 30_000);
    const codeOld = totpAt(s, t0 - 60_000);

    assert.deepEqual(verifyTotp(s, codeCur, t0), { ok: true, step: step0 });
    assert.deepEqual(verifyTotp(s, `${codeCur.slice(0, 3)} ${codeCur.slice(3)}`, t0), { ok: true, step: step0 });
    assert.deepEqual(verifyTotp(s, codePrev, t0), { ok: true, step: step0 - 1 });
    assert.deepEqual(verifyTotp(s, codeNext, t0), { ok: true, step: step0 + 1 });
    assert.deepEqual(verifyTotp(s, codeOld, t0), { ok: false });
    assert.deepEqual(verifyTotp(s, '12345', t0), { ok: false });
    assert.deepEqual(verifyTotp(s, 'abcdef', t0), { ok: false });
    assert.deepEqual(verifyTotp('!!!', codeCur, t0), { ok: false });

    // Anti-reuso: tras aceptar step0, no vuelve a aceptar step0 ni anteriores, pero sí step0 + 1.
    assert.deepEqual(verifyTotp(s, codeCur, t0, { minStep: step0 }), { ok: false });
    assert.deepEqual(verifyTotp(s, codePrev, t0, { minStep: step0 }), { ok: false });
    assert.deepEqual(verifyTotp(s, codeNext, t0, { minStep: step0 }), { ok: true, step: step0 + 1 });

    const uri = otpauthUri({ issuer: 'Rondas HHR', account: '17752753-K', secret: s });
    assert.equal(uri, `otpauth://totp/Rondas%20HHR:17752753-K?secret=${s}&issuer=Rondas%20HHR&algorithm=SHA1&digits=6&period=30`);
  });
});

/* ---------------- Verificador independiente de QR (decodifica la matriz y revisa síndromes RS) */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  GF_EXP[i] = x;
  GF_EXP[i + 255] = x;
  GF_LOG[x] = i;
  x = (x << 1) ^ (x & 0x80 ? 0x11d : 0);
}
const gfMul = (a, b) => (a && b ? GF_EXP[GF_LOG[a] + GF_LOG[b]] : 0);

const VER_M = [
  [16, 10, 1, 16, 0, 0],
  [28, 16, 1, 28, 0, 0],
  [44, 26, 1, 44, 0, 0],
  [64, 18, 2, 32, 0, 0],
  [86, 24, 2, 43, 0, 0],
  [108, 16, 4, 27, 0, 0],
  [124, 18, 4, 31, 0, 0],
  [154, 22, 2, 38, 2, 39],
  [182, 22, 3, 36, 2, 37],
  [216, 26, 4, 43, 1, 44],
];
const ALIGN = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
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

const FORMAT_TL = [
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

function checkFormatBits(size, mask, modules) {
  const expFmt = formatBits(mask);
  assert.equal(modules[(size - 8) * size + 8], 1, 'módulo oscuro fijo');
  let fmt1 = 0;
  let fmt2 = 0;
  for (let i = 0; i < 15; i++) {
    fmt1 = (fmt1 << 1) | modules[FORMAT_TL[i][0] * size + FORMAT_TL[i][1]];
    const b2 = i < 7 ? modules[(size - 1 - i) * size + 8] : modules[8 * size + (size - 15 + i)];
    fmt2 = (fmt2 << 1) | b2;
  }
  assert.equal(fmt1, expFmt, 'formato copia 1');
  assert.equal(fmt2, expFmt, 'formato copia 2');
}

function checkVersionBits(size, version, modules) {
  if (version < 7) return;
  const expVer = versionBits(version);
  let v1 = 0;
  let v2 = 0;
  for (let i = 17; i >= 0; i--) {
    const a = Math.floor(i / 3);
    const b = size - 11 + (i % 3);
    v1 = (v1 << 1) | modules[a * size + b];
    v2 = (v2 << 1) | modules[b * size + a];
  }
  assert.equal(v1, expVer, 'versión copia 1');
  assert.equal(v2, expVer, 'versión copia 2');
}

function isFinderOverlap(ar, ac, size) {
  return (ar === 6 && ac === 6) || (ar === 6 && ac === size - 7) || (ar === size - 7 && ac === 6);
}

function isAlignCell(r, c, version, size) {
  for (const ar of ALIGN[version - 1]) {
    for (const ac of ALIGN[version - 1]) {
      if (isFinderOverlap(ar, ac, size)) continue;
      if (Math.abs(r - ar) <= 2 && Math.abs(c - ac) <= 2) return true;
    }
  }
  return false;
}

function isFinderOrFormat(r, c, size) {
  return (r <= 8 && c <= 8) || (r <= 8 && c >= size - 8) || (r >= size - 8 && c <= 8);
}

function isVersionCell(r, c, version, size) {
  return version >= 7 && ((r < 6 && c >= size - 11) || (c < 6 && r >= size - 11));
}

function isFunctionCell(r, c, version, size) {
  if (r === 6 || c === 6) return true;
  if (isFinderOrFormat(r, c, size) || isVersionCell(r, c, version, size)) return true;
  return isAlignCell(r, c, version, size);
}

function extractCodewords(size, version, mask, modules, totalCw) {
  const bits = [];
  for (let right = size - 1, up = true; right >= 1; right -= 2, up = !up) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = up ? size - 1 - step : step;
      for (const c of [right, right - 1]) {
        if (isFunctionCell(r, c, version, size)) continue;
        bits.push(modules[r * size + c] ^ (MASKS[mask](r, c) ? 1 : 0));
      }
    }
  }
  const cw = new Uint8Array(totalCw);
  for (let i = 0; i < totalCw; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j];
    cw[i] = b;
  }
  return cw;
}

function checkRsSyndromes(blocks, ecLen, version) {
  for (const bl of blocks) {
    const poly = new Uint8Array([...bl.data, ...bl.ec]);
    for (let root = 0; root < ecLen; root++) {
      let syn = 0;
      for (const coef of poly) syn = gfMul(syn, GF_EXP[root]) ^ coef;
      assert.equal(syn, 0, `síndrome RS ≠ 0 en versión ${version}, raíz ${root}`);
    }
  }
}

function decodeByteStream(dataBytes, version) {
  const dbits = [];
  for (const b of dataBytes) for (let i = 7; i >= 0; i--) dbits.push((b >>> i) & 1);
  let p = 0;
  const readBits = (n) => {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | dbits[p++];
    return v;
  };
  assert.equal(readBits(4), 0b0100, 'modo Byte');
  const len = readBits(version <= 9 ? 8 : 16);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = readBits(8);
  return new TextDecoder().decode(out);
}

/** Decodifica la matriz QR: verifica formato, versión, síndromes Reed-Solomon y devuelve el texto UTF-8. */
function decodeQrAndVerify({ size, version, mask, modules }) {
  assert.equal(size, 17 + 4 * version);
  checkFormatBits(size, mask, modules);
  checkVersionBits(size, version, modules);
  const [, ecLen, g1, g1Len, g2, g2Len] = VER_M[version - 1];
  const cw = extractCodewords(size, version, mask, modules, g1 * (g1Len + ecLen) + g2 * (g2Len + ecLen));
  const blocks = [...Array(g1).fill(g1Len), ...Array(g2).fill(g2Len)].map((len) => ({
    data: new Uint8Array(len),
    ec: new Uint8Array(ecLen),
  }));
  let pos = 0;
  for (let i = 0; i < Math.max(g1Len, g2Len); i++) {
    for (const bl of blocks) if (i < bl.data.length) bl.data[i] = cw[pos++];
  }
  for (let i = 0; i < ecLen; i++) for (const bl of blocks) bl.ec[i] = cw[pos++];
  checkRsSyndromes(blocks, ecLen, version);
  return decodeByteStream(new Uint8Array(blocks.flatMap((bl) => [...bl.data])), version);
}

describe('QR ISO/IEC 18004 (nivel M, versiones 1..10)', () => {
  test('bits de formato y versión coinciden con los valores del estándar', () => {
    assert.equal(formatBits(0), 0x5412);
    assert.equal(formatBits(1), 0x5125);
    assert.equal(versionBits(7), 0x07c94);
    assert.equal(versionBits(8), 0x085bc);
    assert.equal(versionBits(10), 0x0a4d3);
  });

  test('codifica y decodifica con síndromes RS = 0 desde versión 1 hasta versión 10 (incluyendo otpauth:// real)', () => {
    const uri = otpauthUri({ issuer: 'Rondas HHR', account: '17752753-K', secret: generateTotpSecret() });
    const samples = [
      'hola', // v1
      'A'.repeat(24), // v2
      'B'.repeat(40), // v3
      'C'.repeat(60), // v4
      'D'.repeat(80), // v5
      'E'.repeat(100), // v6
      'F'.repeat(120), // v7
      uri, // v8 (~134 bytes)
      'G'.repeat(175), // v9
      'H'.repeat(210), // v10
    ];
    for (const text of samples) {
      const qr = encodeQr(text);
      assert.equal(decodeQrAndVerify(qr), text);
    }
    assert.throws(() => encodeQr('X'.repeat(220)), /demasiado largo/);
  });

  test('qrSvgDataUri genera un data URI SVG válido sin estilos en línea', () => {
    const uri = otpauthUri({ issuer: 'Rondas HHR', account: '17752753-K', secret: generateTotpSecret() });
    const img = qrSvgDataUri(uri);
    assert.match(img, /^data:image\/svg\+xml;base64,/);
    const svg = atob(img.slice('data:image/svg+xml;base64,'.length));
    assert.ok(svg.startsWith('<svg ') && svg.endsWith('</svg>'));
    assert.ok(!svg.includes('style='));
    assert.ok(svg.includes('fill="#fff"') && svg.includes('fill="#000"'));
  });
});
