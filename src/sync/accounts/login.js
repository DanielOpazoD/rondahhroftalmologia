/**
 * Cuentas (servidor): entrar con RUT y clave, en dos pasos (`sal` y `entrar`)
 * más verificación obligatoria de segundo factor (`verificar_2fa`, ADR 0017),
 * con los límites de intentos por cuenta y por red de origen, el bloqueo de
 * la cuenta y la apertura de la sesión.
 *
 * Los intentos se anotan uno por uno (attempts.js): muchos a la vez no se
 * pierden ni se saltan el límite.
 */
import { json, fail, clientIp } from './http.js';
import { isLogin, isTotpVerifyBody } from './validate.js';
import { safeEqual } from './secrets.js';
import { dayOf } from './store.js';
import { waitMs } from '../attempts.js';
import { ACCOUNT_ITERATIONS } from '../accountCrypto.js';
import { accountRut, loginState, ACCOUNT_LOCK, SESSION_MS, CHALLENGE_MS } from '../../core/accounts.js';

/** @typedef {import('./store.js').Cuenta} Cuenta */
/** @typedef {import('./http.js').Peticion} Peticion */
/** @typedef {Extract<import('./totp.js').Resultado2FA, {ok: true}>} FactorValido */

/** Límite por red de origen (varios PC del hospital comparten la IP pública). */
const ACCOUNT_IP_LIMIT = Object.freeze({ maxFails: 30, windowMs: 15 * 60_000, blockMs: 15 * 60_000 });
/** Iteraciones de la sal ficticia: las de una cuenta nueva, para no delatar qué RUT tiene cuenta. */
const FAKE_ITERATIONS = ACCOUNT_ITERATIONS;

/**
 * Aplica un factor 2FA ya verificado sobre la versión vigente de la cuenta;
 * devuelve el nuevo estado `totp`, o null si cambió entretanto (reuso concurrente o reset).
 * @param {Cuenta} cur @param {string} totpId @param {FactorValido} factor
 */
function applyVerifiedFactor(cur, totpId, factor) {
  if (!cur.totp || cur.totp.id !== totpId) return null;
  if (factor.kind === 'totp') {
    if (factor.step <= cur.totp.ultimoPaso) return null;
    return { ...cur.totp, ultimoPaso: factor.step };
  }
  const rest = cur.totp.respaldos.filter((h) => !safeEqual(h, factor.hash));
  if (rest.length === cur.totp.respaldos.length) return null;
  return { ...cur.totp, respaldos: rest };
}

/**
 * @param {{
 *   db: ReturnType<typeof import('./store.js').createAccountStore>,
 *   keys: ReturnType<typeof import('./secrets.js').createSecrets>,
 *   attempts: ReturnType<typeof import('../attempts.js').createAttempts>,
 *   verifyFactor: ReturnType<typeof import('./totp.js').createTotpActions>['verifyFactor'],
 *   now: () => number,
 *   randId: (n?: number) => string,
 * }} deps
 */
export function createLogin({ db, keys, attempts, verifyFactor, now, randId }) {
  /** @param {Request} req */
  const netId = (req) => keys.netId(clientIp(req));

  /** ms que falta esperar si la red de origen está bloqueada (0 si no). @param {Request} req */
  async function ipBlocked(req) {
    const t = now();
    const times = await attempts.recent('red', netId(req), t, ACCOUNT_IP_LIMIT.windowMs);
    return waitMs(times, ACCOUNT_IP_LIMIT.maxFails, t, ACCOUNT_IP_LIMIT.windowMs);
  }
  /** @param {Request} req */
  const ipFailure = (req) => attempts.add('red', netId(req), now());

  /** @param {Peticion} p */
  async function sal({ b }) {
    if (!accountRut(b.rut)) return fail(400, 'rut_invalido', 'RUT inválido');
    const u = await db.userByRut(b.rut);
    // Para un RUT sin cuenta, una sal ficticia estable: no revela si existe.
    const s = u ? u.sal : keys.fakeSalt(b.rut);
    return json(200, { sal: s, iter: u ? u.iter : FAKE_ITERATIONS });
  }

  /**
   * Un RUT sin cuenta se bloquea igual que una cuenta real: mismos intentos,
   * misma duración y misma respuesta. Si no, «cuenta bloqueada» (o su ausencia
   * tras 5 intentos) revelaría qué RUT tiene cuenta. Su registro de intentos va
   * con un id ficticio derivado del RUT (`x…`, nunca choca con uno real).
   * @param {unknown} rut
   */
  const fakeId = (rut) => 'x' + keys.rutHashOf(rut).slice(0, 32);

  /** Hasta cuándo está bloqueado un id ficticio (0 si no lo está). @param {string} id @param {number} t */
  async function fakeLockedUntil(id, t) {
    const marks = await attempts.recent('bloqueo', id, t, ACCOUNT_LOCK.lockMs);
    return marks.length ? marks[marks.length - 1] + ACCOUNT_LOCK.lockMs : 0;
  }

  /**
   * Bloquea por intentos fallidos (si no lo estaba ya): la cuenta, o el id ficticio.
   * Sobre la cuenta vigente (no la leída al empezar): no pisa lo que cambió
   * entretanto. Si la clave cambió (un administrador la restableció), los
   * intentos eran contra la anterior y no se bloquea.
   * @param {Cuenta | null} u @param {string} id @param {number} t
   */
  async function lock(u, id, t) {
    if (!u) {
      if ((await fakeLockedUntil(id, t)) <= t) await attempts.add('bloqueo', id, t);
      return;
    }
    const r = await db.updateUser(u.id, (cur) =>
      cur.verificador !== u.verificador || (cur.bloqueadaHasta || 0) > t
        ? null
        : { ...cur, fallos: 0, bloqueadaHasta: t + ACCOUNT_LOCK.lockMs },
    );
    if (r?.despues) await db.audit({ ev: 'sesion.bloqueada', u: u.id });
  }

  /**
   * Respuesta a un intento fallido de clave.
   * @param {Request} req @param {Cuenta | null} u @param {string} id @param {number} t @param {number} tries
   */
  async function loginFailed(req, u, id, t, tries) {
    await ipFailure(req);
    if (tries >= ACCOUNT_LOCK.maxFails) await lock(u, id, t);
    if (!u || tries < ACCOUNT_LOCK.maxFails) await db.audit(u ? { ev: 'sesion.fallida', u: u.id } : { ev: 'sesion.fallida' });
    return fail(401, 'credenciales', 'RUT o clave incorrectos.');
  }

  /**
   * Respuesta a un código 2FA incorrecto (cuenta hacia el mismo bloqueo de 5 intentos).
   * @param {Request} req @param {Cuenta} u @param {number} t @param {number} tries
   */
  async function loginFailed2fa(req, u, t, tries) {
    await ipFailure(req);
    if (tries >= ACCOUNT_LOCK.maxFails) await lock(u, u.id, t);
    else await db.audit({ ev: 'sesion.fallida_2fa', u: u.id });
    return fail(401, 'codigo_2fa', 'Código incorrecto. Revisa Google Authenticator o usa un código de respaldo.');
  }

  /** @param {number} until hasta cuándo dura el bloqueo @param {number} t */
  function lockedResponse(until, t) {
    const min = Math.ceil((until - t) / 60_000);
    return fail(
      423,
      'cuenta_bloqueada',
      `Cuenta bloqueada por intentos fallidos. Espera ${min} min o pide a un administrador que restablezca tu clave.`,
    );
  }

  /**
   * Anota el intento ANTES de revisar la clave o el código 2FA, y cuenta los
   * recientes. Si ya había el máximo, rechaza sin verificar.
   * @param {Cuenta | null} u @param {string} id @param {number} t
   */
  async function admitAttempt(u, id, t) {
    const key = await attempts.add('cuenta', id, t);
    const tries = (await attempts.recent('cuenta', id, t, ACCOUNT_LOCK.lockMs)).length;
    if (tries <= ACCOUNT_LOCK.maxFails) return { tries, key };
    await attempts.remove(key); // un rechazo no alarga el bloqueo
    await lock(u, id, t);
    return null;
  }

  /**
   * Lo que impide intentar entrar antes de mirar la cuenta: red bloqueada o
   * cuentas sin activar. null si se puede seguir.
   * @param {Request} req
   */
  async function refusedLogin(req) {
    const blocked = await ipBlocked(req);
    if (blocked) {
      const r = fail(429, 'demasiados_intentos', 'Demasiados intentos desde esta red. Espera unos minutos.');
      r.headers.set('retry-after', String(Math.ceil(blocked / 1000)));
      return r;
    }
    if (!(await db.isActive())) return fail(409, 'cuentas_inactivas', 'Las cuentas de usuario aún no están activadas.');
    return null;
  }

  /**
   * Por qué la cuenta, tal como está ahora, no puede abrir una sesión con la
   * clave `verificador` (null si puede).
   * @param {Cuenta} cur @param {string} verificador @param {number} t
   */
  function refusal(cur, verificador, t) {
    if (cur.verificador !== verificador) return fail(401, 'credenciales', 'RUT o clave incorrectos.');
    const state = loginState(cur, t);
    if (state === 'desactivada') return fail(403, 'cuenta_desactivada', 'Tu cuenta está desactivada. Habla con un administrador.');
    if (state === 'expirada') return fail(403, 'cuenta_expirada', 'Tu cuenta de ronda venció. Pide a un administrador que la renueve.');
    if (state === 'bloqueada') return lockedResponse(cur.bloqueadaHasta, t);
    if (state === 'clave_inicial_vencida') {
      return fail(403, 'clave_inicial_vencida', 'Tu clave inicial venció. Pide a un administrador que la restablezca.');
    }
    return null;
  }

  /**
   * Construye la respuesta JSON al abrir sesión (sin o con 2FA verificado).
   * @param {Cuenta} cuenta @param {string} sid @param {number} exp @param {FactorValido | null} factor
   */
  function sessionResponse(cuenta, sid, exp, factor) {
    const debeConfigurar2fa = !cuenta.totp;
    const { id, rol, admin, debeCambiar, tempExpira, perfil, envuelta } = cuenta;
    const respaldosRestantes = cuenta.totp ? cuenta.totp.respaldos.length : 0;
    return json(200, {
      token: keys.signToken({ u: id, s: sid, e: exp, c: debeCambiar, m: debeConfigurar2fa }),
      exp,
      sesion: sid,
      usuario: {
        id,
        rol,
        admin,
        debeCambiar,
        debeConfigurar2fa,
        tempExpira,
        perfil,
        envuelta,
        complemento: keys.complementOf(id),
        confidencialidadVersion: cuenta.confidencialidad?.version || null,
        ...(factor ? { totpSecreto: factor.secret, respaldosRestantes } : {}),
      },
    });
  }

  /** Hasta cuándo está bloqueada la cuenta (o el id ficticio), o 0 si no lo está. @param {Cuenta | null} u @param {string} id @param {number} t */
  async function lockedUntil(u, id, t) {
    if (!u) return fakeLockedUntil(id, t);
    return loginState(u, t) === 'bloqueada' ? u.bloqueadaHasta || 0 : 0;
  }

  /** ¿El desafío firmado sigue correspondiendo a la cuenta, clave y configuración 2FA vigentes? @param {Cuenta | null} u @param {{t: string, v: string}} p */
  function challengeMatches(u, p) {
    return Boolean(u && u.totp && u.totp.id === p.t && u.verificador.startsWith(p.v));
  }

  /** Motivo por el que `openSession` no pudo actualizar la cuenta. @param {Cuenta} antes @param {string} verificador @param {number} t @param {{totpId: string} | null} mfa */
  function openRejection(antes, verificador, t, mfa) {
    const ref = refusal(antes, verificador, t);
    if (ref) return ref;
    if (mfa && antes.totp && antes.totp.id === mfa.totpId) {
      return fail(401, 'codigo_2fa', 'Ese código ya se usó o venció. Espera el siguiente código de Google Authenticator.');
    }
    return fail(401, 'desafio_expirado', 'La verificación venció o cambió la configuración de 2FA. Vuelve a ingresar.');
  }

  /**
   * Abre la sesión sobre la versión vigente de la cuenta (si no hubo cambios
   * incompatibles entretanto). Si trae `factor`, registra atómicamente el paso
   * TOTP o consume el código de respaldo; si no, exige que la cuenta aún no tenga 2FA.
   * @param {Cuenta} u @param {number} t @param {{totpId: string, factor: FactorValido} | null} [mfa]
   */
  async function openSession(u, t, mfa = null) {
    const r = await db.updateUser(u.id, (cur) => {
      if (refusal(cur, u.verificador, t)) return null;
      if (!mfa) return cur.totp ? null : { ...cur, fallos: 0, bloqueadaHasta: 0, ultimoIngreso: t };
      const totp = applyVerifiedFactor(cur, mfa.totpId, mfa.factor);
      return totp ? { ...cur, totp, fallos: 0, bloqueadaHasta: 0, ultimoIngreso: t } : null;
    });
    if (!r) return fail(401, 'credenciales', 'RUT o clave incorrectos.');
    if (!r.despues) return openRejection(r.antes, u.verificador, t, mfa);
    const cuenta = r.despues;
    const sid = dayOf(t) + randId(16);
    const exp = t + SESSION_MS;
    await db.putSession(sid, { uid: cuenta.id, inicio: t, ultimo: t, exp });
    await db.audit({ ev: 'sesion.inicio', u: cuenta.id, s: sid });
    if (mfa && mfa.factor.kind === 'respaldo') {
      const restantes = cuenta.totp ? cuenta.totp.respaldos.length : 0;
      await db.audit({ ev: 'sesion.respaldo_2fa', u: cuenta.id, s: sid, det: { restantes } });
    }
    return sessionResponse(cuenta, sid, exp, mfa ? mfa.factor : null);
  }

  /** Paso 1: verifica RUT y clave. Si la cuenta tiene 2FA activo, emite un desafío temporal sin entregar claves ni sesión. @param {Peticion} p */
  async function entrar({ req, b, t }) {
    const refused = await refusedLogin(req);
    if (refused) return refused;
    if (!isLogin(b)) return fail(400, 'datos_invalidos', 'Datos inválidos');
    const u = await db.userByRut(b.rut);
    const id = u ? u.id : fakeId(b.rut);
    const until = await lockedUntil(u, id, t);
    if (until > t) return lockedResponse(until, t);
    const admitted = await admitAttempt(u, id, t);
    if (!admitted) return lockedResponse(t + ACCOUNT_LOCK.lockMs, t);
    if (!u || !safeEqual(keys.verifierOf(b.acceso), u.verificador)) return loginFailed(req, u, id, t, admitted.tries);
    if (u.totp) {
      await attempts.remove(admitted.key);
      const denied = refusal(u, u.verificador, t);
      if (denied) return denied;
      const desafio = keys.signChallenge({ u: u.id, t: u.totp.id, v: u.verificador.slice(0, 16), e: t + CHALLENGE_MS });
      return json(200, { requiere2fa: true, desafio });
    }
    await attempts.clear('cuenta', u.id);
    return openSession(u, t, null);
  }

  /** Paso 2: verifica el código de Google Authenticator (o un código de respaldo) y abre la sesión. @param {Peticion} p */
  async function verificar2fa({ req, b, t }) {
    const refused = await refusedLogin(req);
    if (refused) return refused;
    if (!isTotpVerifyBody(b)) return fail(400, 'codigo_2fa', 'Escribe el código de 6 dígitos o un código de respaldo.');
    const p = keys.readChallenge(b.desafio);
    const u = p && p.e >= t ? await db.getUser(p.u) : null;
    if (!p || !challengeMatches(u, p)) return fail(401, 'desafio_expirado', 'La verificación venció. Vuelve a ingresar tu RUT y clave.');
    const user = /** @type {Cuenta} */ (u);
    if (loginState(user, t) === 'bloqueada') return lockedResponse(user.bloqueadaHasta, t);
    const admitted = await admitAttempt(user, user.id, t);
    if (!admitted) return lockedResponse(t + ACCOUNT_LOCK.lockMs, t);
    const factor = await verifyFactor(user, b.codigo, t);
    if (!factor.ok) return loginFailed2fa(req, user, t, admitted.tries);
    await attempts.clear('cuenta', user.id);
    return openSession(user, t, { totpId: p.t, factor });
  }

  return { sal, entrar, verificar2fa };
}
