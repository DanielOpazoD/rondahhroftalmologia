/**
 * Cifrado opcional/por defecto de archivos de respaldo descargados (AES-256-GCM + PBKDF2-SHA256).
 *
 * Formato v4 (envoltorio JSON):
 *   { app, formato: 'cifrado', v: 4, version_app, exportado, contenido: 'json'|'zip',
 *     alg: 'AES-256-GCM', kdf: { alg: 'PBKDF2-SHA256', iter, salt }, iv, ct }
 *
 * AAD: `hhr-respaldo-v4|<contenido>` (evita cambiar el tipo de contenido sin detectarlo).
 * Usa WebCrypto (`crypto.subtle`): disponible en https, localhost y Node >= 20.
 */
import { APP } from '../config/catalogs.js';
import { utf8 } from '../lib/sha256.js';
import { isRecord } from './guards.js';

const BACKUP_CRYPTO_VERSION = 4;
const PBKDF2_ITERATIONS = 310_000;
const MIN_ITER = 10_000;
const MAX_ITER = 5_000_000;
const MIN_PASSWORD = 8;

/** @param {Uint8Array} bytes */
function bytesToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** @param {string} b64 */
function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** ¿Hay WebCrypto disponible para cifrar y descifrar respaldos? */
export function backupCryptoAvailable() {
  return Boolean(globalThis.crypto?.subtle);
}

/**
 * Valida la clave elegida para cifrar un respaldo descargable.
 * @param {unknown} password
 * @returns {string | null}
 */
export function backupPasswordProblem(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
    return `La clave del respaldo debe tener al menos ${MIN_PASSWORD} caracteres.`;
  }
  return null;
}

/**
 * Intenta leer un envoltorio cifrado v4 desde bytes; null si es respaldo sin cifrar (JSON v1–v3 o ZIP).
 * @param {Uint8Array} bytes
 * @returns {Record<string, unknown> | null}
 */
function parseEnvelope(bytes) {
  if (!bytes.length || bytes[0] === 0x50) return null; // 'P' de PK (ZIP)
  try {
    const o = JSON.parse(new TextDecoder().decode(bytes));
    if (isRecord(o) && o.formato === 'cifrado' && o.v === BACKUP_CRYPTO_VERSION && o.alg === 'AES-256-GCM') return o;
  } catch {
    /* no es JSON cifrado */
  }
  return null;
}

/**
 * ¿Los bytes corresponden a un archivo de respaldo cifrado (v4)?
 * @param {Uint8Array} bytes
 */
export function isEncryptedBackupBytes(bytes) {
  return Boolean(parseEnvelope(bytes));
}

/**
 * @param {string} password
 * @param {Uint8Array} salt
 * @param {number} iterations
 */
async function deriveBackupKey(password, salt, iterations) {
  const subtle = globalThis.crypto.subtle;
  const base = await subtle.importKey('raw', utf8(password), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: /** @type {BufferSource} */ (salt), iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * Cifra los bytes de un respaldo (JSON o ZIP) con AES-256-GCM y clave derivada por PBKDF2-SHA256.
 * @param {Uint8Array} bytes
 * @param {{contentKind: 'json' | 'zip', password: string, iterations?: number, now?: Date}} opts
 * @returns {Promise<string>} JSON del envoltorio cifrado
 */
export async function encryptBackupBytes(bytes, { contentKind, password, iterations = PBKDF2_ITERATIONS, now = new Date() }) {
  const problem = backupPasswordProblem(password);
  if (problem) throw new Error(problem);
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveBackupKey(password, salt, iterations);
  const ct = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8(`hhr-respaldo-v4|${contentKind}`) },
    key,
    /** @type {BufferSource} */ (bytes),
  );
  return JSON.stringify({
    app: APP.id,
    formato: 'cifrado',
    v: BACKUP_CRYPTO_VERSION,
    version_app: APP.version,
    exportado: now.toISOString(),
    contenido: contentKind,
    alg: 'AES-256-GCM',
    kdf: { alg: 'PBKDF2-SHA256', iter: iterations, salt: bytesToB64(salt) },
    iv: bytesToB64(iv),
    ct: bytesToB64(new Uint8Array(ct)),
  });
}

/** @param {unknown} raw */
function parseKdf(raw) {
  if (!isRecord(raw) || raw.alg !== 'PBKDF2-SHA256') return null;
  const iter = Number(raw.iter);
  if (!Number.isInteger(iter) || iter < MIN_ITER || iter > MAX_ITER || typeof raw.salt !== 'string') return null;
  return { iter, salt: raw.salt };
}

/**
 * Valida la estructura del envoltorio cifrado y extrae sus parámetros criptográficos.
 * @param {Record<string, unknown>} env
 */
function envelopeParams(env) {
  if (env.app && env.app !== APP.id) throw new Error(`El respaldo es de otra aplicación (${env.app})`);
  const kdf = parseKdf(env.kdf);
  const contentKind = env.contenido === 'zip' || env.contenido === 'json' ? env.contenido : null;
  if (!kdf || !contentKind || typeof env.iv !== 'string' || typeof env.ct !== 'string') {
    throw new Error('El respaldo cifrado está dañado o tiene un formato no compatible.');
  }
  return { contentKind: /** @type {'json' | 'zip'} */ (contentKind), ...kdf, iv: env.iv, ct: env.ct };
}

/**
 * Descifra un respaldo v4 con la clave ingresada.
 * @param {Uint8Array} bytes
 * @param {string} password
 * @returns {Promise<{bytes: Uint8Array, contentKind: 'json' | 'zip'}>}
 */
export async function decryptBackupBytes(bytes, password) {
  const env = parseEnvelope(bytes);
  if (!env) throw new Error('El archivo no es un respaldo cifrado válido.');
  const { contentKind, iter, salt, iv, ct } = envelopeParams(env);
  try {
    const key = await deriveBackupKey(password, b64ToBytes(salt), iter);
    const pt = await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: b64ToBytes(iv), additionalData: utf8(`hhr-respaldo-v4|${contentKind}`) },
      key,
      b64ToBytes(ct),
    );
    return { bytes: new Uint8Array(pt), contentKind };
  } catch {
    throw new Error('No se pudo descifrar el respaldo: clave incorrecta o archivo alterado.');
  }
}
