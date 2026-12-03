/**
 * Cuentas de usuario: reglas puras (sin red ni almacenamiento). Ver ADR 0014.
 *
 * - Una cuenta se identifica por el RUT de la persona.
 * - La clave inicial es una clave temporal ALEATORIA de un solo uso (formato
 *   `XXXXX-XXXXX`, 50 bits Crockford Base32) que vence a las INITIAL_PASSWORD_HOURS (12 h):
 *   se muestra una sola vez al crear/restablecer la cuenta y exige cambiarla al entrar.
 * - Clave nueva: al menos 8 caracteres, con 1 mayúscula, 1 número y 1 símbolo,
 *   y distinta del RUT y de la clave actual/temporal.
 */
import { cleanRut, isValidRut, rutKey } from './format.js';

/** Horas que dura la clave temporal inicial sin usarse. */
export const INITIAL_PASSWORD_HOURS = 12;
/** Minutos que dura un desafío de segundo factor (2FA) al iniciar sesión. */
export const CHALLENGE_MS = 5 * 60_000;
/** Minutos que dura una configuración pendiente de Google Authenticator. */
export const TOTP_PENDING_MS = 15 * 60_000;
const BACKUP_CODE_COUNT = 8;
const BACKUP_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const PASSWORD_MIN = 8;
/** Las reglas de la clave, como se muestran al crearla. */
export const PASSWORD_RULES = 'Al menos 8 caracteres, con una mayúscula, un número y un símbolo (por ejemplo ! ? # . -).';
const PASSWORD_MAX = 128;
/** Intentos fallidos seguidos que bloquean la cuenta, y por cuánto tiempo. */
export const ACCOUNT_LOCK = Object.freeze({ maxFails: 5, lockMs: 15 * 60_000 });
/** Duración de una sesión. */
export const SESSION_MS = 12 * 3600_000;

/** Id de cuenta: `u` + 16 caracteres base36 aleatorios. */
export const USER_ID_RE = /^u[0-9a-z]{16}$/;

/**
 * Id nuevo de cuenta.
 * @param {(n: number) => Uint8Array} [rng]
 */
export function newUserId(rng = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n))) {
  return 'u' + Array.from(rng(16), (b) => (b % 36).toString(36)).join('');
}

/**
 * Parte numérica del RUT, sin dígito verificador ni ceros a la izquierda:
 * «17.752.753-K» → «17752753». Se prohíbe usarla como clave.
 * @param {unknown} rut
 */
function rutBody(rut) {
  const c = cleanRut(rut);
  return c.length < 2 ? '' : c.slice(0, -1).replace(/^0+/, '');
}

/**
 * Genera una clave temporal aleatoria de un solo uso (10 caracteres Crockford Base32,
 * formato `XXXXX-XXXXX`, 50 bits de entropía; sin caracteres ambiguos I/L/O/U).
 * @param {(n: number) => Uint8Array} [rng]
 */
export function generateTempPassword(rng = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n))) {
  const chars = Array.from(rng(10), (b) => BACKUP_ALPHABET[b & 31]).join('');
  return `${chars.slice(0, 5)}-${chars.slice(5)}`;
}

/**
 * RUT canónico para identificar la cuenta («17752753-K»), o '' si no es válido.
 * @param {unknown} rut
 */
export function accountRut(rut) {
  return isValidRut(rut) ? rutKey(rut) : '';
}

/** @type {[RegExp, string][]} */
const PASSWORD_CHAR_RULES = [
  [/[A-ZÁÉÍÓÚÜÑ]/, 'La clave debe tener al menos una mayúscula.'],
  [/[0-9]/, 'La clave debe tener al menos un número.'],
  [/[^\p{L}\p{N}\s]/u, 'La clave debe tener al menos un símbolo (por ejemplo ! ? # . -).'],
];

/**
 * ¿Sirve como clave nueva? Devuelve el motivo si no.
 * @param {unknown} password
 * @param {{rut?: unknown, current?: string}} [o] RUT de la cuenta (no puede incluir su cuerpo)
 *   y clave actual o temporal (la nueva debe ser distinta). La regla de la clave actual
 *   solo se puede revisar aquí: el servidor recibe la clave nueva ya derivada
 *   con otra sal y no puede compararlas.
 * @returns {string | null}
 */
export function passwordProblem(password, { rut, current } = {}) {
  const p = typeof password === 'string' ? password : '';
  if (p.length < PASSWORD_MIN) return `La clave debe tener al menos ${PASSWORD_MIN} caracteres.`;
  if (p.length > PASSWORD_MAX) return `La clave puede tener como máximo ${PASSWORD_MAX} caracteres.`;
  const missing = PASSWORD_CHAR_RULES.find(([re]) => !re.test(p));
  if (missing) return missing[1];
  const body = rut ? rutBody(rut) : '';
  if (body && p.includes(body)) return 'La clave nueva no puede contener tu RUT.';
  if (current && p === current) return 'La clave nueva debe ser distinta de la actual.';
  return null;
}

/**
 * Estado de una cuenta para entrar.
 * @param {{estado?: string, expiraEn?: number | null, debeCambiar?: boolean, tempExpira?: number | null, bloqueadaHasta?: number}} u
 * @param {number} now
 * @returns {'ok' | 'desactivada' | 'expirada' | 'bloqueada' | 'clave_inicial_vencida'}
 */
export function loginState(u, now) {
  if (u.estado !== 'activo') return 'desactivada';
  if (u.expiraEn && u.expiraEn <= now) return 'expirada';
  if (u.bloqueadaHasta && u.bloqueadaHasta > now) return 'bloqueada';
  if (u.debeCambiar && u.tempExpira && u.tempExpira < now) return 'clave_inicial_vencida';
  return 'ok';
}

/**
 * ¿Tiene formato de código TOTP de 6 dígitos (admite espacios o guiones)?
 * @param {unknown} v
 */
export function isTotpCode(v) {
  return typeof v === 'string' && /^\d{6}$/.test(v.replace(/[\s-]/g, ''));
}

/**
 * Normaliza un código de respaldo (8 caracteres Crockford Base32 sin I/L/O/U),
 * o devuelve '' si no tiene esa forma.
 * @param {unknown} v
 */
export function normalizeBackupCode(v) {
  if (typeof v !== 'string') return '';
  const s = v.toUpperCase().replace(/[\s-]/g, '');
  return /^[0-9A-HJKMNP-TV-Z]{8}$/.test(s) ? s : '';
}

/**
 * Genera 8 códigos de respaldo de un solo uso (formato `XXXX-XXXX`, 40 bits cada uno).
 * @param {(n: number) => Uint8Array} [rng]
 */
export function generateBackupCodes(rng = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n))) {
  /** @type {string[]} */
  const codes = [];
  for (let i = 0; i < BACKUP_CODE_COUNT; i++) {
    const chars = Array.from(rng(8), (b) => BACKUP_ALPHABET[b & 31]).join('');
    codes.push(`${chars.slice(0, 4)}-${chars.slice(4)}`);
  }
  return codes;
}
