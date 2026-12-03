/**
 * Cuentas (servidor): todo lo que se deriva del secreto del servidor
 * (SYNC_TOKEN_SHA256, fuera del almacén). Con él, el servidor guarda huellas
 * y no datos en claro:
 *   - del RUT, una huella HMAC (para encontrar la cuenta);
 *   - de la clave, HMAC(secreto, acceso), donde `acceso` lo deriva el PC;
 *   - de la IP, una huella (límite de intentos por red).
 * Además firma y verifica los tokens de sesión y reconoce la contraseña del equipo.
 */
import { sha256, hmacSha256, toHex } from '../../lib/sha256.js';
import { bytesToB64, encryptPayload, decryptPayload, isObject } from '../crypto.js';
import { accountRut } from '../../core/accounts.js';
import { HEX64, isTokenPayload, isChallengePayload } from './validate.js';

/** @typedef {{u: string, s: string, e: number, c: boolean, m?: boolean}} ContenidoToken  cuenta, sesión, vencimiento, cambio de clave y 2FA pendiente */
/** @typedef {{u: string, t: string, v: string, e: number}} ContenidoDesafio  desafío temporal de 2FA */

/**
 * Comparación de textos en tiempo constante (para huellas y verificadores).
 * @param {unknown} a @param {unknown} b
 */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** @param {string} s */
const b64url = (s) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
/** @param {string} s */
const unb64url = (s) => atob(s.replace(/-/g, '+').replace(/_/g, '/'));

/** @param {string} s @returns {unknown} JSON del contenido de un token, o null si no se puede leer */
function decodePayload(s) {
  try {
    return JSON.parse(unb64url(s));
  } catch {
    return null;
  }
}

/**
 * Importa una llave AES-GCM de 256 bits derivada por HMAC-SHA256 de `source` con `label`.
 * @param {string} source @param {string} label
 */
const deriveAesKey = (source, label) =>
  globalThis.crypto.subtle.importKey('raw', /** @type {BufferSource} */ (hmacSha256(source, label)), { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);

/** Secreto hex de 64 caracteres, o '' si no es válido. @param {unknown} v */
const cleanHexSecret = (v) => (typeof v === 'string' && HEX64.test(v) ? v : '');

/**
 * Normaliza secretos de servidor: acepta un string (legado: `SYNC_TOKEN_SHA256`) o
 * secretos separados (M-12): `secret` (`ACCOUNTS_SERVER_SECRET`), `teamSecret`
 * (`SYNC_TOKEN_SHA256`, solo para activar cuentas) y `totpSecret` (`TOTP_ENC_KEY`).
 * @param {string | undefined | {secret?: string, teamSecret?: string, totpSecret?: string}} input
 */
function resolveSecretConfig(input) {
  if (typeof input === 'string' || input === undefined) {
    const s = cleanHexSecret(input);
    return { key: s, team: s, totp: s, fallbackTotp: '', separated: false, totpSeparated: false };
  }
  const team = cleanHexSecret(input.teamSecret);
  const dedicated = cleanHexSecret(input.secret);
  const key = dedicated || team;
  const dedicatedTotp = cleanHexSecret(input.totpSecret);
  const totp = dedicatedTotp || key;
  const fallbackTotp = dedicatedTotp && key && dedicatedTotp !== key ? key : '';
  return {
    key,
    team: team || key,
    totp,
    fallbackTotp,
    separated: Boolean(dedicated && dedicated !== team),
    totpSeparated: Boolean(dedicatedTotp && dedicatedTotp !== key),
  };
}

/**
 * @param {string | undefined | {secret?: string, teamSecret?: string, totpSecret?: string}} input
 *   Secreto principal (`ACCOUNTS_SERVER_SECRET` o `SYNC_TOKEN_SHA256`). Sin un valor hex válido,
 *   `ready` es false y las cuentas no están disponibles (el router responde 503).
 */
export function createSecrets(input) {
  const cfg = resolveSecretConfig(input);
  const ready = Boolean(cfg.key);
  const key = cfg.key;
  /** @type {(label: string, value: string) => string} */
  const mac = (label, value) => toHex(hmacSha256(key, `${label}:${value}`));
  /** Huella del RUT (índice de cuentas). @param {unknown} rut */
  const rutHashOf = (rut) => mac('rut', accountRut(rut)).slice(0, 40);
  /** Llave AES-GCM principal para secretos TOTP (usa TOTP_ENC_KEY si está configurada). @type {Promise<CryptoKey> | null} */
  let totpKeyPromise = null;
  const totpKey = () => (totpKeyPromise ||= deriveAesKey(cfg.totp, 'totp-cifrado-v1'));
  /** Llave anterior (para descifrar secretos TOTP creados antes de separar TOTP_ENC_KEY). @type {Promise<CryptoKey> | null} */
  let fallbackTotpKeyPromise = null;
  const fallbackTotpKey = () => (cfg.fallbackTotp ? (fallbackTotpKeyPromise ||= deriveAesKey(cfg.fallbackTotp, 'totp-cifrado-v1')) : null);

  return {
    ready,
    separated: cfg.separated,
    totpSeparated: cfg.totpSeparated,
    rutHashOf,
    /** Verificador de la clave que se guarda en la cuenta. @param {string} acceso */
    verifierOf: (acceso) => mac('acceso', acceso),
    /** Complemento de la clave de envoltura de una cuenta (ver accountCrypto.js). @param {string} uid */
    complementOf: (uid) => mac('complemento', uid),
    /** Huella de un código de respaldo de un solo uso (nunca se guarda en claro). @param {string} uid @param {string} code */
    backupCodeHash: (uid, code) => mac('respaldo', `${uid}:${code}`),
    /** Red de origen como HMAC (la IP no se guarda). @param {string} ip */
    netId: (ip) => mac('ip', ip).slice(0, 32),
    /** Sal ficticia estable para un RUT sin cuenta (`sal` no revela si existe). @param {unknown} rut */
    fakeSalt: (rut) => bytesToB64(hmacSha256(key, 'sal-ficticia:' + rutHashOf(rut)).slice(0, 16)),

    /** Cifra el secreto TOTP de una cuenta para guardarlo en el almacén del servidor. @param {string} uid @param {string} secretB32 */
    async encryptTotpSecret(uid, secretB32) {
      return encryptPayload(await totpKey(), `totp-srv:${uid}`, 1, { s: secretB32 });
    },

    /** Descifra el secreto TOTP guardado en el almacén (compatible con TOTP previos a separar TOTP_ENC_KEY). @param {string} uid @param {{iv: string, ct: string}} sealed */
    async decryptTotpSecret(uid, sealed) {
      /** @type {unknown} */
      let out;
      try {
        out = await decryptPayload(await totpKey(), `totp-srv:${uid}`, 1, sealed);
      } catch (e) {
        const fb = fallbackTotpKey();
        if (!fb) throw e;
        out = await decryptPayload(await fb, `totp-srv:${uid}`, 1, sealed);
      }
      if (!isObject(out) || typeof out.s !== 'string' || !out.s) throw new Error('Secreto TOTP dañado');
      return out.s;
    },

    /** @param {ContenidoToken} payload */
    signToken(payload) {
      const bodyPart = b64url(JSON.stringify(payload));
      return `s1.${bodyPart}.${mac('sesion', bodyPart)}`;
    },

    /** Contenido de un token con firma válida, o null. @param {string} token */
    readToken(token) {
      const m = /^s1\.([A-Za-z0-9_-]{10,400})\.([0-9a-f]{64})$/.exec(token);
      if (!m || !safeEqual(mac('sesion', m[1]), m[2])) return null;
      const p = decodePayload(m[1]);
      return isTokenPayload(p) ? p : null;
    },

    /** Firma un desafío temporal de 2FA (5 min). @param {ContenidoDesafio} payload */
    signChallenge(payload) {
      const bodyPart = b64url(JSON.stringify(payload));
      return `m1.${bodyPart}.${mac('desafio2fa', bodyPart)}`;
    },

    /** Contenido de un desafío 2FA con firma válida, o null. @param {string} token */
    readChallenge(token) {
      const m = /^m1\.([A-Za-z0-9_-]{10,400})\.([0-9a-f]{64})$/.exec(token);
      if (!m || !safeEqual(mac('desafio2fa', m[1]), m[2])) return null;
      const p = decodePayload(m[1]);
      return isChallengePayload(p) ? p : null;
    },

    /** ¿Es la contraseña del equipo? (activar y preparar el primer administrador) @param {string} tk token `Bearer` */
    isTeamToken: (tk) => Boolean(tk) && Boolean(cfg.team) && !tk.startsWith('s1.') && safeEqual(toHex(sha256(tk)), cfg.team),
  };
}
