/**
 * Cuentas (servidor): doble autentificación TOTP (Google Authenticator) y
 * códigos de respaldo de un solo uso (ADR 0017).
 *
 * - El secreto TOTP se guarda cifrado con AES-256-GCM usando una clave derivada
 *   de SYNC_TOKEN_SHA256 (fuera del almacén de Blobs).
 * - Los 8 códigos de respaldo se guardan solo como huellas HMAC; cada uno se
 *   consume una sola vez de forma atómica (`updateUser`).
 */
import { generateTotpSecret, verifyTotp } from '../../lib/totp.js';
import { generateBackupCodes, normalizeBackupCode, TOTP_PENDING_MS } from '../../core/accounts.js';
import { json, fail } from './http.js';
import { isTotpConfirmBody, isReauthBody } from './validate.js';
import { safeEqual } from './secrets.js';

/** @typedef {import('./store.js').Cuenta} Cuenta */
/** @typedef {import('./store.js').Sesion} Sesion */
/** @typedef {import('./http.js').PeticionConSesion} PeticionConSesion */
/** @typedef {{ok: true, kind: 'totp', step: number, secret: string} | {ok: true, kind: 'respaldo', hash: string, secret: string} | {ok: false}} Resultado2FA */

/**
 * Busca `hash` dentro de la lista de respaldos en tiempo constante.
 * @param {string[]} list @param {string} hash
 */
function hasBackupHash(list, hash) {
  let found = false;
  for (const h of list) if (safeEqual(h, hash)) found = true;
  return found;
}

/**
 * @param {{
 *   db: ReturnType<typeof import('./store.js').createAccountStore>,
 *   keys: ReturnType<typeof import('./secrets.js').createSecrets>,
 *   rand: (n: number) => Uint8Array,
 *   randId: (n?: number) => string,
 * }} deps
 */
export function createTotpActions({ db, keys, rand, randId }) {
  /**
   * Verifica un código TOTP (anti-reuso con `ultimoPaso`) o un código de respaldo.
   * @param {Cuenta} u @param {string} codigo @param {number} t
   * @returns {Promise<Resultado2FA>}
   */
  async function verifyFactor(u, codigo, t) {
    if (!u.totp) return { ok: false };
    const secret = await keys.decryptTotpSecret(u.id, u.totp.secreto);
    const v = verifyTotp(secret, codigo, t, { skew: 1, minStep: u.totp.ultimoPaso });
    if (v.ok) return { ok: true, kind: 'totp', step: v.step, secret };
    const norm = normalizeBackupCode(codigo);
    if (norm) {
      const hash = keys.backupCodeHash(u.id, norm);
      if (hasBackupHash(u.totp.respaldos, hash)) return { ok: true, kind: 'respaldo', hash, secret };
    }
    return { ok: false };
  }

  /**
   * Re-autentica con clave actual + código 2FA (para reconfigurar 2FA cuando ya
   * estaba activo, o regenerar respaldos). Devuelve null si pasa o una respuesta de error.
   * @param {Cuenta} me @param {Record<string, unknown>} b @param {number} t @param {boolean} totpOnly
   */
  async function checkReauth(me, b, t, totpOnly) {
    if (!isReauthBody(b)) return fail(400, 'datos_invalidos', 'Ingresa tu clave actual y el código de Google Authenticator.');
    if (!safeEqual(keys.verifierOf(b.accesoActual), me.verificador)) return fail(401, 'credenciales', 'La clave actual no es correcta.');
    const v = await verifyFactor(me, b.codigo, t);
    if (!v.ok || (totpOnly && v.kind !== 'totp')) {
      return fail(401, 'codigo_2fa', 'El código de Google Authenticator no es correcto.');
    }
    return null;
  }

  /**
   * Genera un secreto TOTP pendiente (válido 15 min) y lo devuelve para mostrar el QR.
   * @param {PeticionConSesion} p
   */
  async function iniciar({ b, t, a, me }) {
    if (a.mustChange) return fail(403, 'debe_cambiar_clave', 'Primero cambia tu clave inicial.');
    if (me.totp) {
      const denied = await checkReauth(me, b, t, false);
      if (denied) return denied;
    }
    const secret = generateTotpSecret(rand);
    const secreto = await keys.encryptTotpSecret(me.id, secret);
    const pend = { id: randId(12), secreto, creado: t };
    const r = await db.updateUser(me.id, (cur) => (cur.verificador === me.verificador ? { ...cur, totpPendiente: pend } : null));
    if (!r || !r.despues) return fail(401, 'sesion_invalida', 'La sesión terminó. Vuelve a entrar.');
    return json(200, { secreto: secret });
  }

  /**
   * Confirma el enrolamiento con un código de 6 dígitos, activa el 2FA y genera
   * 8 códigos de respaldo de un solo uso (mostrados una sola vez).
   * @param {PeticionConSesion} p
   */
  async function confirmar({ b, t, a, me }) {
    if (a.mustChange) return fail(403, 'debe_cambiar_clave', 'Primero cambia tu clave inicial.');
    if (!isTotpConfirmBody(b)) return fail(400, 'codigo_2fa', 'Escribe el código de 6 dígitos de Google Authenticator.');
    const pend = me.totpPendiente;
    if (!pend || t - pend.creado > TOTP_PENDING_MS) {
      return fail(400, 'totp_expirado', 'El código QR venció. Genera uno nuevo e intenta otra vez.');
    }
    const secret = await keys.decryptTotpSecret(me.id, pend.secreto);
    const v = verifyTotp(secret, b.codigo, t, { skew: 1 });
    if (!v.ok) return fail(400, 'codigo_2fa', 'El código no coincide. Revisa la hora del celular e intenta con el código actual.');
    const plain = generateBackupCodes(rand);
    const hashes = plain.map((c) => keys.backupCodeHash(me.id, normalizeBackupCode(c)));
    const wasActive = Boolean(me.totp);
    const nextTotp = { id: pend.id, secreto: pend.secreto, respaldos: hashes, activado: t, ultimoPaso: v.step };
    const r = await db.updateUser(me.id, (cur) =>
      cur.verificador === me.verificador && cur.totpPendiente?.id === pend.id
        ? { ...cur, totp: nextTotp, totpPendiente: null, actualizado: t }
        : null,
    );
    if (!r || !r.despues) return fail(409, 'totp_expirado', 'La configuración cambió. Vuelve a generar el código QR.');
    await db.audit({ ev: wasActive ? 'sesion.totp_reconfigurar' : 'sesion.totp_activar', u: me.id, s: a.sid });
    const ses = /** @type {Sesion} */ (await db.getSession(a.sid));
    return json(200, {
      token: keys.signToken({ u: me.id, s: a.sid, e: ses.exp, c: false, m: false }),
      exp: ses.exp,
      respaldos: plain,
      totpSecreto: secret,
    });
  }

  /**
   * Genera 8 nuevos códigos de respaldo (invalida los anteriores), exigiendo
   * clave actual + código TOTP vigente de Google Authenticator.
   * @param {PeticionConSesion} p
   */
  async function respaldos({ b, t, a, me }) {
    if (!me.totp) return fail(409, 'debe_configurar_2fa', 'Primero activa la doble autentificación.');
    const denied = await checkReauth(me, b, t, true);
    if (denied) return denied;
    const plain = generateBackupCodes(rand);
    const hashes = plain.map((c) => keys.backupCodeHash(me.id, normalizeBackupCode(c)));
    const totpId = me.totp.id;
    const r = await db.updateUser(me.id, (cur) =>
      cur.verificador === me.verificador && cur.totp && cur.totp.id === totpId
        ? { ...cur, totp: { ...cur.totp, respaldos: hashes }, actualizado: t }
        : null,
    );
    if (!r || !r.despues) return fail(409, 'sesion_invalida', 'La cuenta cambió. Intenta de nuevo.');
    await db.audit({ ev: 'sesion.totp_respaldos', u: me.id, s: a.sid });
    return json(200, { respaldos: plain });
  }

  return { verifyFactor, iniciar, confirmar, respaldos };
}
