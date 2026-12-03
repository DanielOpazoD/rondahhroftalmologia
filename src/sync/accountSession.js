/**
 * Sesión de una cuenta de usuario en el PC (ADR 0014 y ADR 0017), SIN interfaz:
 * entrar en dos pasos (RUT + clave y Google Authenticator, con y sin conexión),
 * enrolamiento obligatorio de 2FA, primer ingreso con cambio de clave, códigos
 * de respaldo, salir, verificar la clave (desbloqueo), activar las cuentas y
 * la cola del registro de accesos (con ID opaco para `ficha.ver`).
 */
import { nameParts } from '../core/names.js';
import { accountRut, generateTempPassword, newUserId, passwordProblem } from '../core/accounts.js';
import { sha256, toHex } from '../lib/sha256.js';
import { verifyTotp, otpauthUri } from '../lib/totp.js';
import { importEncKey, DecryptError, isObject } from './crypto.js';
import { SyncHttpError, serverId } from './client.js';
import {
  deriveAccountSecrets,
  wrapTeamKey,
  unwrapTeamKey,
  decryptProfile,
  encryptProfile,
  credentialsFor,
  localRutHash,
  encryptLocalAccountData,
  decryptLocalAccountData,
  ACCOUNT_ITERATIONS,
} from './accountCrypto.js';
import { PRIVACY_NOTICE_VERSION } from '../core/privacy.js';

/**
 * @typedef {import('./accountCrypto.js').PerfilCuenta & {id: string, rol: string, admin: boolean, offline: boolean, respaldosRestantes?: number, confidencialidadVersion?: string | null}} CuentaActiva
 * @typedef {{v: 2, uid: string, rutHash: string, sal: string, iter: number, datos: {iv: string, ct: string}}} CuentaLocalV2
 * @typedef {import('./accountCrypto.js').PerfilCuenta & {v?: 1, uid: string, sal: string, iter: number, localHash: string, rol: string, admin: boolean}} CuentaLocalV1
 * @typedef {CuentaLocalV2 | CuentaLocalV1} CuentaLocal
 * @typedef {{get: () => unknown, set: (v: unknown) => void}} SesionGuardada  sesión de la pestaña (sessionStorage; lo leído se valida)
 * @typedef {Pick<ReturnType<typeof import('../storage/store.js').createStore>,
 *   'loadAccountsOn' | 'saveAccountsOn' | 'loadLocalAccounts' | 'saveLocalAccounts' |
 *   'loadSyncConfig' | 'saveSyncConfig' | 'loadAccountEvents' | 'saveAccountEvents'>} AlmacenCuentas
 * @typedef {{
 *   state: 'clear' | 'locked' | 'open',
 *   unlockOnline: (o: {teamKeyB64: string, uid: string, local: string}) => Promise<void>,
 *   unlockOffline: (o: {uid: string, local: string}) => Promise<'ok' | 'wrong' | 'missing'>,
 *   rewrap: (o: {uid: string, local: string}) => Promise<void>,
 *   rewrapTeamKey?: (o: {teamKeyB64: string, keepUid?: string}) => Promise<void>,
 *   forget: (o: {uid?: string, keep?: string[]}) => void,
 * }} LlavePc
 * @typedef {Awaited<ReturnType<typeof deriveAccountSecrets>>} SecretosDerivados
 * @typedef {{status: 'ok', nombre: string, respaldosRestantes?: number} | {status: 'change', nombre: string, weak?: boolean} | {status: 'setup_2fa', nombre: string} | {status: 'totp', offline: boolean} | {status: 'offline', nombre: string}} ResultadoIngreso
 */

const TOTP_ISSUER = 'Rondas HHR';

/** Huella del valor `local` (solo compatibilidad con cuentas locales v1 sin migrar). @param {string} local */
const localHashOf = (local) => toHex(sha256(local));

/** @param {unknown} e */
const rejectionCode = (e) => (e instanceof SyncHttpError && e.status !== 0 ? e.code : null);

/** Mensaje para un error de cuentas. @param {unknown} e @returns {string} */
export function errorMessage(e) {
  if (e instanceof DecryptError) {
    return 'No se pudo abrir la clave del equipo con esta cuenta. Pide a un administrador que restablezca tu clave.';
  }
  const message = typeof e === 'object' && e !== null && 'message' in e ? e.message : undefined;
  return message ? String(message) : String(e);
}

/** @param {CuentaLocal} a @returns {a is CuentaLocalV2} */
const isLocalV2 = (a) => a.v === 2 && 'datos' in a && isObject(a.datos);

/**
 * @param {{
 *   api: ReturnType<typeof import('./accountsApi.js').createAccountsApi>,
 *   store: AlmacenCuentas,
 *   session: SesionGuardada,
 *   persist?: (fn: () => void) => boolean,
 *   now?: () => number,
 *   online?: () => boolean,
 *   iterations?: number,
 *   hooks?: {needLogin?: (message: string) => void, need2fa?: (message: string) => void, changed?: () => void, renewed?: () => void},
 *   vault?: LlavePc,
 * }} deps
 */
export function createAccountSession({
  api,
  store,
  session,
  persist = (fn) => (fn(), true),
  now = Date.now,
  online = () => true,
  iterations = ACCOUNT_ITERATIONS,
  hooks = {},
  vault,
}) {
  const st = {
    on: store.loadAccountsOn(),
    /** @type {CuentaActiva | null} */
    user: null,
    /** @type {string | null} */
    token: null,
    exp: 0,
    /** Solo en memoria: para cambiar una clave anterior o reconfigurar. @type {string | null} */
    acceso: null,
    /** Solo en memoria: para cambiar la clave. @type {string | null} */
    complemento: null,
    /** La clave con que entró no cumple las reglas actuales: debe cambiarla ahora. */
    weakPassword: false,
    /** Paso 2 en línea pendiente (desafío 2FA). @type {{rut: string, sal: string, iter: number, sec: SecretosDerivados, password: string, desafio: string, reconnect?: boolean} | null} */
    pending2fa: null,
    /** Paso 2 sin conexión pendiente. @type {{uid: string, local: string, acceso: string, data: import('./accountCrypto.js').DatosCuentaLocal} | null} */
    pendingOffline: null,
    /** Sesión abierta pero aún falta cambiar clave y/o activar 2FA antes de desbloquear el PC. @type {{rut: string, sal: string, iter: number, local: string, teamKey: string, totpSecreto?: string, debeConfigurar2fa: boolean, currentPassword?: string} | null} */
    pendingSetup: null,
    /** Clave `local` transitoria mientras se reconfigura 2FA desde Ajustes. @type {string | null} */
    reconfigLocal: null,
    /** Ya se pidió el código 2FA para reconectar (evita molestar cada 2 min). */
    promptedReconnect: false,
  };

  /* ------------------------------------------------------ cuentas locales */

  /** @returns {Record<string, CuentaLocal>} */
  const locals = () => store.loadLocalAccounts();

  /** Ubica una cuenta guardada en este PC por RUT (v2 cifrada con `rutHash` o v1 legada). @param {string} rut */
  function localByRut(rut) {
    const can = accountRut(rut);
    if (!can) return null;
    for (const a of Object.values(locals())) {
      if (isLocalV2(a) ? a.rutHash === localRutHash(a.sal, can) : a.rut === can) return a;
    }
    return null;
  }

  /**
   * Guarda la cuenta en `oft_cuentas_locales_v1` en formato v2 cifrado (sin
   * RUT, nombre ni rol en texto plano).
   * @param {string} uid @param {{sal: string, iter: number, local: string, data: import('./accountCrypto.js').DatosCuentaLocal}} o
   */
  async function saveLocalEncrypted(uid, { sal, iter, local, data }) {
    const all = locals();
    const datos = await encryptLocalAccountData(uid, local, data);
    all[uid] = { v: 2, uid, rutHash: localRutHash(sal, data.rut), sal, iter, datos };
    persist(() => store.saveLocalAccounts(all));
  }

  /** @param {string} uid */
  function removeLocal(uid) {
    const all = locals();
    delete all[uid];
    persist(() => store.saveLocalAccounts(all));
    vault?.forget({ uid });
  }

  /**
   * Guarda la sesión de la pestaña. Cuando el PC tiene llave (`vault`), los
   * datos se cierran al recargar y no hace falta guardar el perfil en sessionStorage.
   */
  function saveSession() {
    if (!st.token || !st.user) return;
    const base = { uid: st.user.id, token: st.token, exp: st.exp };
    session.set(
      vault
        ? base
        : {
            ...base,
            user: {
              rut: st.user.rut,
              nombre: st.user.nombre,
              ...nameParts(st.user),
              rol: st.user.rol,
              admin: st.user.admin,
              ...(st.user.respaldosRestantes !== undefined ? { respaldosRestantes: st.user.respaldosRestantes } : {}),
              ...(st.user.confidencialidadVersion ? { confidencialidadVersion: st.user.confidencialidadVersion } : {}),
            },
          },
    );
  }

  function clear() {
    session.set(null);
    st.user = null;
    st.token = null;
    st.acceso = null;
    st.complemento = null;
    st.weakPassword = false;
    st.pending2fa = null;
    st.pendingOffline = null;
    st.pendingSetup = null;
    st.reconfigLocal = null;
    st.promptedReconnect = false;
  }

  function markOn() {
    if (st.on) return;
    st.on = true;
    persist(() => store.saveAccountsOn(true));
  }

  /* ---------------------------------------------------------- entrar */

  /** @param {string} teamKey */
  function keepTeamKey(teamKey) {
    const cfg = store.loadSyncConfig();
    if (!cfg || cfg.encKey !== teamKey || cfg.mode !== 'cuenta') {
      persist(() =>
        store.saveSyncConfig({
          encKey: teamKey,
          token: '',
          mode: 'cuenta',
          activatedAt: cfg?.activatedAt || now(),
          lastSync: cfg?.encKey === teamKey ? cfg.lastSync : null,
        }),
      );
    }
  }

  /**
   * Completa un ingreso en línea una vez lista la clave personal y el 2FA:
   * abre la llave del PC y persiste la cuenta cifrada.
   * @param {{teamKey: string, sal: string, iter: number, local: string, totpSecreto?: string}} o
   */
  async function finalizeOnline({ teamKey, sal, iter, local, totpSecreto }) {
    const u = /** @type {CuentaActiva} */ (st.user);
    await vault?.unlockOnline({ teamKeyB64: teamKey, uid: u.id, local });
    keepTeamKey(teamKey);
    await saveLocalEncrypted(u.id, {
      sal,
      iter,
      local,
      data: {
        rut: u.rut,
        nombre: u.nombre,
        ...nameParts(u),
        rol: u.rol,
        admin: u.admin,
        ...(totpSecreto ? { totpSecreto } : {}),
        ...(u.confidencialidadVersion ? { confidencialidadVersion: u.confidencialidadVersion } : {}),
      },
    });
    vault?.forget({ keep: Object.keys(locals()) });
    st.pendingSetup = null;
    st.promptedReconnect = false;
    complete();
  }

  /**
   * Migra transparentemente una cuenta antigua (`iter < iterations`, p. ej. 310k -> 600k OWASP, M-12)
   * durante un ingreso en línea exitoso sin pedir nueva clave. Si falla la red, continúa sin bloquear.
   * @param {{token: string, uid: string, complemento: string, teamKey: string, password: string, accesoActual: string}} o
   */
  async function tryUpgradeIterations({ token: tok, uid, complemento, teamKey, password, accesoActual }) {
    try {
      const c = await credentialsFor({ password, teamKeyB64: teamKey, uid, complemento, iterations });
      await api.migrarClave(tok, {
        sal: c.sal,
        iter: c.iter,
        acceso: c.acceso,
        envuelta: c.envuelta,
        accesoActual,
      });
      return c;
    } catch {
      return null;
    }
  }

  /**
   * Procesa una respuesta de sesión del servidor (`entrar` sin 2FA aún, o
   * `verificar_2fa`). Mantiene el PC bloqueado mientras falte cambiar clave o activar 2FA.
   * @param {import('./accountsApi.js').RespuestaSesion} r
   * @param {{rut: string, sal: string, iter: number, sec: SecretosDerivados, password: string}} ctx
   * @returns {Promise<ResultadoIngreso>}
   */
  async function acceptOnlineSession(r, { rut, sal, iter, sec, password }) {
    const u = r.usuario;
    const teamKey = await unwrapTeamKey(u.envuelta, { envoltura: sec.envoltura, complemento: u.complemento, uid: u.id });
    const perfil = await decryptProfile(await importEncKey(teamKey), u.id, u.perfil);
    st.token = r.token;
    st.exp = r.exp;
    st.acceso = sec.acceso;
    st.complemento = u.complemento;
    st.user = {
      id: u.id,
      rut,
      nombre: perfil.nombre,
      ...nameParts(perfil),
      rol: u.rol,
      admin: u.admin === true,
      offline: false,
      confidencialidadVersion: u.confidencialidadVersion || null,
      ...(u.respaldosRestantes !== undefined ? { respaldosRestantes: u.respaldosRestantes } : {}),
    };
    const need2fa = u.debeConfigurar2fa === true;
    const weak = !u.debeCambiar && Boolean(passwordProblem(password));
    if (u.debeCambiar || weak || need2fa) {
      st.weakPassword = weak;
      st.pendingSetup = {
        rut,
        sal,
        iter,
        local: sec.local,
        teamKey,
        totpSecreto: u.totpSecreto,
        debeConfigurar2fa: need2fa,
        currentPassword: password,
      };
      if (u.debeCambiar) return { status: 'change', nombre: perfil.nombre };
      if (weak) return { status: 'change', nombre: perfil.nombre, weak: true };
      return { status: 'setup_2fa', nombre: perfil.nombre };
    }
    let finalSal = sal;
    let finalIter = iter;
    let finalLocal = sec.local;
    if (iter < iterations && password) {
      const upgraded = await tryUpgradeIterations({
        token: r.token,
        uid: u.id,
        complemento: u.complemento,
        teamKey,
        password,
        accesoActual: sec.acceso,
      });
      if (upgraded) {
        st.acceso = upgraded.acceso;
        finalSal = upgraded.sal;
        finalIter = upgraded.iter;
        finalLocal = upgraded.local;
      }
    }
    await finalizeOnline({ teamKey, sal: finalSal, iter: finalIter, local: finalLocal, totpSecreto: u.totpSecreto });
    return { status: 'ok', nombre: perfil.nombre, respaldosRestantes: u.respaldosRestantes };
  }

  /**
   * Paso 1 del ingreso: RUT y clave. Con conexión pide la sal y valida en el
   * servidor (que devuelve un desafío 2FA si ya está activo, o abre sesión
   * restringida para enrolarlo); sin conexión valida contra los datos cifrados del PC.
   * @param {string} rut
   * @param {string} password
   * @returns {Promise<ResultadoIngreso>}
   */
  async function login(rut, password) {
    const canRut = accountRut(rut);
    if (!canRut) throw new Error('Revisa el RUT (con su dígito verificador).');
    if (!password) throw new Error('Escribe tu clave.');
    st.pending2fa = null;
    st.pendingOffline = null;
    let s;
    try {
      s = await api.sal(canRut);
    } catch (e) {
      if (e instanceof SyncHttpError && e.status === 0) return offlineLogin(canRut, password);
      throw e;
    }
    const sec = await deriveAccountSecrets(password, s.sal, s.iter);
    const r = await api.entrar(canRut, sec.acceso).catch((e) => {
      const revoked = e instanceof SyncHttpError && (e.code === 'cuenta_desactivada' || e.code === 'cuenta_expirada');
      const known = revoked && localByRut(canRut);
      if (known) removeLocal(known.uid);
      throw e;
    });
    if ('requiere2fa' in r) {
      st.pending2fa = { rut: canRut, sal: s.sal, iter: s.iter, sec, password, desafio: r.desafio };
      return { status: 'totp', offline: false };
    }
    return acceptOnlineSession(r, { rut: canRut, sal: s.sal, iter: s.iter, sec, password });
  }

  /**
   * Paso 2 del ingreso: verifica el código de Google Authenticator (o un código
   * de respaldo en línea). También completa la reconexión tras entrar sin internet.
   * @param {string} codigo
   * @returns {Promise<ResultadoIngreso>}
   */
  async function verify2fa(codigo) {
    if (!codigo || !String(codigo).trim()) throw new Error('Escribe el código de Google Authenticator.');
    if (st.pendingOffline) return verifyOffline2fa(codigo);
    const p = st.pending2fa;
    if (!p) throw new Error('Vuelve a ingresar tu RUT y clave.');
    const r = await api.verificar2fa(p.desafio, codigo).catch((e) => {
      const code = rejectionCode(e);
      if (code === 'cuenta_desactivada' || code === 'cuenta_expirada') {
        const known = localByRut(p.rut);
        if (known) removeLocal(known.uid);
      }
      if (code && code !== 'codigo_2fa') st.pending2fa = null;
      throw e;
    });
    st.pending2fa = null;
    if (p.reconnect) return finishReconnect(r);
    return acceptOnlineSession(r, p);
  }

  /** @param {import('./accountsApi.js').RespuestaSesion} r @returns {ResultadoIngreso} */
  function finishReconnect(r) {
    const u = r.usuario;
    st.token = r.token;
    st.exp = r.exp;
    st.complemento = u.complemento;
    if (st.user) {
      st.user = {
        ...st.user,
        offline: false,
        admin: u.admin === true,
        rol: u.rol,
        ...(u.respaldosRestantes !== undefined ? { respaldosRestantes: u.respaldosRestantes } : {}),
      };
    }
    st.promptedReconnect = false;
    saveSession();
    hooks.changed?.();
    hooks.renewed?.();
    return { status: 'ok', nombre: st.user?.nombre || '', respaldosRestantes: u.respaldosRestantes };
  }

  /** Compatibilidad con cuentas locales v1 previas a ADR 0017 (se migran a v2 en el siguiente ingreso en línea). @param {CuentaLocalV1} local @param {SecretosDerivados} sec @returns {Promise<ResultadoIngreso>} */
  async function offlineLoginV1(local, sec) {
    if (vault?.state === 'locked') {
      const r = await vault.unlockOffline({ uid: local.uid, local: sec.local });
      if (r === 'missing') throw new Error('Sin conexión. Este PC aún no tiene tu llave: entra una vez con conexión.');
      if (r === 'wrong') throw new Error('RUT o clave incorrectos.');
    } else if (localHashOf(sec.local) !== local.localHash) throw new Error('RUT o clave incorrectos.');
    st.user = {
      id: local.uid,
      rut: local.rut,
      nombre: local.nombre,
      ...nameParts(local),
      rol: local.rol,
      admin: local.admin === true,
      offline: true,
    };
    st.acceso = sec.acceso;
    st.token = null;
    complete();
    event('sesion.inicio_local');
    return { status: 'offline', nombre: local.nombre };
  }

  /** @param {string} rut @param {string} password @returns {Promise<ResultadoIngreso>} */
  async function offlineLogin(rut, password) {
    const local = localByRut(rut);
    if (!local) throw new Error('Sin conexión. Para entrar por primera vez en este PC se necesita internet.');
    const sec = await deriveAccountSecrets(password, local.sal, local.iter);
    if (!isLocalV2(local)) return offlineLoginV1(local, sec);
    let data;
    try {
      data = await decryptLocalAccountData(local.uid, sec.local, local.datos);
    } catch {
      throw new Error('RUT o clave incorrectos.');
    }
    if (!data.totpSecreto) {
      throw new Error('Sin conexión. Activa Google Authenticator con conexión para poder entrar sin internet.');
    }
    st.pendingOffline = { uid: local.uid, local: sec.local, acceso: sec.acceso, data };
    return { status: 'totp', offline: true };
  }

  /** Completa el ingreso sin conexión tras verificar el código de Google Authenticator. @param {string} codigo */
  async function verifyOffline2fa(codigo) {
    const p = /** @type {NonNullable<typeof st.pendingOffline>} */ (st.pendingOffline);
    const v = verifyTotp(p.data.totpSecreto || '', codigo, now(), { skew: 1 });
    if (!v.ok) throw new Error('Código incorrecto. Revisa Google Authenticator y la hora de este equipo.');
    if (vault?.state === 'locked') {
      const r = await vault.unlockOffline({ uid: p.uid, local: p.local });
      if (r === 'missing') {
        st.pendingOffline = null;
        throw new Error('Sin conexión. Este PC aún no tiene tu llave: entra una vez con conexión.');
      }
      if (r === 'wrong') {
        st.pendingOffline = null;
        throw new Error('RUT o clave incorrectos.');
      }
    }
    st.pendingOffline = null;
    st.user = {
      id: p.uid,
      rut: p.data.rut,
      nombre: p.data.nombre,
      ...nameParts(p.data),
      rol: p.data.rol,
      admin: p.data.admin === true,
      offline: true,
      confidencialidadVersion: p.data.confidencialidadVersion || null,
    };
    st.acceso = p.acceso;
    st.token = null;
    complete();
    event('sesion.inicio_local');
    return /** @type {const} */ ({ status: 'offline', nombre: p.data.nombre });
  }

  /** La sesión quedó lista (tras entrar y verificar 2FA). */
  function complete() {
    markOn();
    saveSession();
  }

  /* -------------------------------------------- configuración de 2FA */

  /**
   * Inicia el enrolamiento (o la reconfiguración desde Ajustes) de Google Authenticator.
   * @param {{actual: string, codigo: string}} [reauth] obligatorio si la cuenta ya tiene 2FA activo
   */
  async function start2faSetup(reauth) {
    const tok = st.token || (await requireToken());
    if (!st.user || !tok) throw new Error('Necesitas conexión para configurar Google Authenticator.');
    /** @type {Record<string, unknown>} */
    let body = {};
    st.reconfigLocal = null;
    if (reauth) {
      const s = await api.sal(st.user.rut);
      const cur = await deriveAccountSecrets(reauth.actual, s.sal, s.iter);
      body = { accesoActual: cur.acceso, codigo: reauth.codigo };
      st.reconfigLocal = cur.local;
    }
    const { secreto } = await api.totpIniciar(tok, body);
    return { secreto, uri: otpauthUri({ issuer: TOTP_ISSUER, account: st.user.rut, secret: secreto }) };
  }

  /**
   * Confirma el código de 6 dígitos del QR recién escaneado: activa el 2FA,
   * abre la llave del PC si estaba pendiente y devuelve los 8 códigos de respaldo.
   * @param {string} codigo
   */
  async function confirm2faSetup(codigo) {
    const tok = st.token || (await requireToken());
    if (!st.user || !tok) throw new Error('Necesitas conexión para activar Google Authenticator.');
    const r = await api.totpConfirmar(tok, codigo);
    st.token = r.token;
    st.exp = r.exp;
    st.user = { ...st.user, respaldosRestantes: r.respaldos.length };
    if (st.pendingSetup) {
      await finalizeOnline({
        teamKey: st.pendingSetup.teamKey,
        sal: st.pendingSetup.sal,
        iter: st.pendingSetup.iter,
        local: st.pendingSetup.local,
        totpSecreto: r.totpSecreto,
      });
    } else if (st.reconfigLocal) {
      const localRec = locals()[st.user.id];
      if (localRec) {
        await saveLocalEncrypted(st.user.id, {
          sal: localRec.sal,
          iter: localRec.iter,
          local: st.reconfigLocal,
          data: {
            rut: st.user.rut,
            nombre: st.user.nombre,
            ...nameParts(st.user),
            rol: st.user.rol,
            admin: st.user.admin,
            totpSecreto: r.totpSecreto,
          },
        });
      }
      st.reconfigLocal = null;
      saveSession();
    }
    hooks.changed?.();
    return { respaldos: r.respaldos };
  }

  /**
   * Regenera los 8 códigos de respaldo (invalida los anteriores), exigiendo
   * clave actual + código vigente de Google Authenticator.
   * @param {string} actual @param {string} codigo
   */
  async function regenerateBackupCodes(actual, codigo) {
    if (!st.user) throw new Error('No hay sesión.');
    const t = await requireToken();
    const s = await api.sal(st.user.rut);
    const cur = await deriveAccountSecrets(actual, s.sal, s.iter);
    const r = await api.totpRespaldos(t, { accesoActual: cur.acceso, codigo });
    st.user = { ...st.user, respaldosRestantes: r.respaldos.length };
    saveSession();
    hooks.changed?.();
    return r;
  }

  /* --------------------------------------------------- cambio de clave */

  /** Persiste el cambio de clave local y re-envuelve la llave del PC. @param {CuentaActiva} u @param {{sal: string, iter: number, local: string}} c @param {string | undefined} secret */
  async function saveChangedLocal(u, c, secret) {
    await saveLocalEncrypted(u.id, {
      sal: c.sal,
      iter: c.iter,
      local: c.local,
      data: { rut: u.rut, nombre: u.nombre, ...nameParts(u), rol: u.rol, admin: u.admin, ...(secret ? { totpSecreto: secret } : {}) },
    });
    if (vault) await vault.rewrap({ uid: u.id, local: c.local });
    complete();
  }

  /** Verifica los datos en memoria necesarios para cambiar la clave. @param {string | undefined} accesoActual */
  function changeContext(accesoActual) {
    const teamKey = st.pendingSetup?.teamKey || store.loadSyncConfig()?.encKey;
    if (!st.user || !st.token || !st.complemento || !teamKey) throw new Error('Necesitas conexión para cambiar la clave.');
    const currentAccess = accesoActual || (st.weakPassword ? st.acceso || undefined : undefined);
    return { user: st.user, token: st.token, complemento: st.complemento, teamKey, currentAccess };
  }

  /**
   * Cambia la clave (primer ingreso, clave anterior débil o voluntario) en el
   * servidor y en lo guardado para entrar sin conexión.
   * @param {string} password nueva
   * @param {string} [accesoActual] fuera del primer ingreso
   * @param {string} [totpSecreto] secreto TOTP a conservar al re-cifrar los datos locales
   * @returns {Promise<{status: 'ok' | 'setup_2fa', nombre: string}>}
   */
  async function changePassword(password, accesoActual, totpSecreto) {
    const { user, token: tok, complemento, teamKey, currentAccess } = changeContext(accesoActual);
    const problem = passwordProblem(password, { rut: user.rut, current: st.pendingSetup?.currentPassword });
    if (problem) throw new Error(problem);
    const c = await credentialsFor({ password, teamKeyB64: teamKey, uid: user.id, complemento, iterations });
    const body = {
      sal: c.sal,
      iter: c.iter,
      acceso: c.acceso,
      envuelta: c.envuelta,
      ...(currentAccess ? { accesoActual: currentAccess } : {}),
    };
    const r = await api.clave(tok, body);
    st.token = r.token;
    st.exp = r.exp;
    st.acceso = c.acceso;
    st.weakPassword = false;
    const secret = totpSecreto ?? st.pendingSetup?.totpSecreto;
    if (r.debeConfigurar2fa) {
      st.pendingSetup = { rut: user.rut, sal: c.sal, iter: c.iter, local: c.local, teamKey, totpSecreto: secret, debeConfigurar2fa: true };
      return { status: 'setup_2fa', nombre: user.nombre };
    }
    if (st.pendingSetup) await finalizeOnline({ teamKey, sal: c.sal, iter: c.iter, local: c.local, totpSecreto: secret });
    else await saveChangedLocal(user, c, secret);
    return { status: 'ok', nombre: user.nombre };
  }

  /** Cambio de clave voluntario: verifica la actual y conserva el secreto TOTP local cifrado. @param {string} actual @param {string} nueva */
  async function changeMyPassword(actual, nueva) {
    if (!st.user) throw new Error('No hay sesión.');
    const problem = passwordProblem(nueva, { rut: st.user.rut, current: actual });
    if (problem) throw new Error(problem);
    const s = await api.sal(st.user.rut);
    const cur = await deriveAccountSecrets(actual, s.sal, s.iter);
    let totpSecreto;
    const localRec = locals()[st.user.id];
    if (localRec && isLocalV2(localRec)) {
      const prev = await decryptLocalAccountData(st.user.id, cur.local, localRec.datos).catch(() => null);
      totpSecreto = prev?.totpSecreto;
    }
    await changePassword(nueva, cur.acceso, totpSecreto);
  }

  /** Reconstruye la cuenta activa a partir de lo guardado en la pestaña (o v1 legada). @param {Record<string, unknown>} s @param {CuentaLocal} local @returns {CuentaActiva | null} */
  function restoredUser(s, local) {
    const u = isObject(s.user) ? s.user : isLocalV2(local) ? null : local;
    if (!u || typeof u.rut !== 'string' || typeof u.nombre !== 'string') return null;
    const backups =
      'respaldosRestantes' in u && typeof u.respaldosRestantes === 'number' ? { respaldosRestantes: u.respaldosRestantes } : {};
    return {
      id: local.uid,
      rut: u.rut,
      nombre: u.nombre,
      ...nameParts(u),
      rol: String(u.rol || ''),
      admin: u.admin === true,
      offline: false,
      confidencialidadVersion:
        'confidencialidadVersion' in u && typeof u.confidencialidadVersion === 'string' ? u.confidencialidadVersion : null,
      ...backups,
    };
  }

  /** Recupera la sesión de esta pestaña (al recargar la página). Con datos cifrados, no: hay que entrar de nuevo. */
  function restore() {
    if (vault?.state === 'locked') return false;
    const s = session.get();
    if (!isObject(s) || typeof s.uid !== 'string' || typeof s.token !== 'string') return false;
    const local = s.uid ? locals()[s.uid] : null;
    if (!local || !(typeof s.exp === 'number' && s.exp > now())) return false;
    const u = restoredUser(s, local);
    if (!u) return false;
    st.token = s.token;
    st.exp = s.exp;
    st.user = u;
    return true;
  }

  /** Sale: envía eventos pendientes y cierra la sesión en el servidor (o la registra si fue sin conexión). @param {'salir' | 'inactividad' | 'cierre' | 'bloqueo'} [motivo] */
  async function logout(motivo = 'salir') {
    if (st.token) {
      await flushEvents().catch(() => {});
      await api.salir(st.token, motivo).catch(() => {});
    } else if (st.user) event('sesion.fin_local');
    clear();
  }

  /* ------------------------------------------------- token y errores */

  /** Token vigente (null sin conexión o vencido). */
  const token = () => (st.token && st.exp - 30_000 > now() ? st.token : null);

  /** Guarda el desafío 2FA de reconexión y avisa a la interfaz una sola vez. @param {CuentaActiva} u @param {string} acceso @param {string} desafio */
  function requestReconnect2fa(u, acceso, desafio) {
    if (st.promptedReconnect) return;
    st.promptedReconnect = true;
    const localRec = locals()[u.id];
    st.pending2fa = {
      rut: u.rut,
      sal: localRec ? localRec.sal : '',
      iter: localRec ? localRec.iter : iterations,
      sec: { acceso, envoltura: new Uint8Array(0), local: '' },
      password: '',
      desafio,
      reconnect: true,
    };
    hooks.need2fa?.('Ingresa el código de Google Authenticator para reconectar con el servidor.');
  }

  /** Procesa una respuesta sin 2FA durante reconexión (solo cuentas sin 2FA aún o con clave restablecida). @param {import('./accountsApi.js').RespuestaSesion} r */
  function acceptReconnectResponse(r) {
    if (r.usuario.debeCambiar || r.usuario.debeConfigurar2fa) {
      hooks.needLogin?.(
        r.usuario.debeCambiar ? 'Tu clave fue restablecida: vuelve a entrar.' : 'Activa Google Authenticator para continuar.',
      );
      return null;
    }
    finishReconnect(r);
    return st.token;
  }

  /**
   * Obtiene un token vigente. Con 2FA obligatorio, el servidor no renueva sin
   * un código de Google Authenticator: si la sesión venció o volvió la conexión
   * tras entrar sin internet, prepara el desafío 2FA y avisa una sola vez.
   * @returns {Promise<string | null>}
   */
  async function ensureToken() {
    if (token()) return token();
    if (!st.user || !st.acceso || !online()) return null;
    try {
      const r = await api.entrar(st.user.rut, st.acceso);
      if ('requiere2fa' in r) {
        requestReconnect2fa(st.user, st.acceso, r.desafio);
        return null;
      }
      return acceptReconnectResponse(r);
    } catch (e) {
      const code = rejectionCode(e);
      if (code !== null) handleAuthError(code);
      return null;
    }
  }

  /** Token o error con un mensaje claro (para acciones que necesitan el servidor). */
  async function requireToken() {
    const t = token() || (await ensureToken());
    if (!t) {
      throw new Error(
        st.pending2fa?.reconnect ? 'Ingresa el código de Google Authenticator para continuar.' : 'Necesitas conexión a internet para esto.',
      );
    }
    return t;
  }

  /** @type {Record<string, string>} */
  const DIRECT_AUTH_MSG = {
    debe_cambiar_clave: 'Primero crea tu clave personal.',
    debe_configurar_2fa: 'Primero activa Google Authenticator (doble autentificación).',
  };

  /**
   * El servidor rechazó la sesión (o, en un PC con la contraseña del equipo,
   * avisa que las cuentas ya están activadas). Pide entrar cuando hace falta.
   * @param {string} code
   */
  function handleAuthError(code) {
    if (code === 'cuenta_desactivada' || code === 'cuenta_expirada') {
      if (st.user) removeLocal(st.user.id);
      clear();
      hooks.needLogin?.(
        code === 'cuenta_expirada'
          ? 'Tu cuenta de ronda venció. Pide a un administrador que la renueve.'
          : 'Tu cuenta está desactivada. Habla con un administrador.',
      );
      return;
    }
    if (Object.hasOwn(DIRECT_AUTH_MSG, code)) return hooks.needLogin?.(DIRECT_AUTH_MSG[code]);
    if (!['sesion_invalida', 'credenciales', 'cuentas_inactivas'].includes(code)) return;
    markOn();
    st.token = null;
    session.set(null);
    const hadUser = Boolean(st.user);
    st.acceso = null;
    st.user = null;
    hooks.needLogin?.(
      hadUser ? 'Tu sesión terminó. Vuelve a entrar.' : 'Las cuentas de usuario están activadas: entra con tu RUT y clave.',
    );
  }

  /** ¿Es la clave de la persona en la sesión? (desbloquear pantalla) @param {string} password */
  async function verifyPassword(password) {
    const local = st.user ? locals()[st.user.id] : null;
    if (!local || !password) return false;
    const sec = await deriveAccountSecrets(password, local.sal, local.iter);
    if (isLocalV2(local)) {
      const ok = await decryptLocalAccountData(local.uid, sec.local, local.datos).then(
        () => true,
        () => false,
      );
      if (!ok) return false;
    } else if (localHashOf(sec.local) !== local.localHash) return false;
    st.acceso = sec.acceso;
    return true;
  }

  /* ------------------------------------------------ registro de accesos */

  /**
   * Agrega un evento al registro de accesos (se envía con `flushEvents`).
   * Para cualquier evento cuyo objeto sea una ficha (`p_...`, SHA-256 sin clave
   * del RUT), lo convierte al id opaco `h_...` (HMAC con la clave del equipo),
   * evitando fugas de RUT en `_auditoria`.
   * @param {string} ev
   * @param {string} [obj]
   * @param {{n?: number}} [extra]
   */
  function event(ev, obj, extra = {}) {
    if (!st.on || !st.user) return;
    let target = obj;
    if (target && target.startsWith('p_')) {
      const encKey = store.loadSyncConfig()?.encKey;
      if (encKey) target = serverId(encKey, target);
    }
    const list = store.loadAccountEvents();
    list.push({ ev, ...(target ? { obj: target } : {}), ...extra, at: now(), ...(token() ? {} : { off: true }) });
    persist(() => store.saveAccountEvents(list));
  }

  /** Envía los eventos pendientes (de a 100). @returns {Promise<number>} cuántos se enviaron */
  async function flushEvents() {
    const t = token() || (online() ? await ensureToken() : null);
    const list = store.loadAccountEvents();
    if (!t || !list.length) return 0;
    const batch = list.slice(0, 100);
    try {
      await api.eventos(t, batch);
      persist(() => store.saveAccountEvents(store.loadAccountEvents().slice(batch.length)));
      return batch.length;
    } catch {
      return 0;
    }
  }

  /* --------------------------------------------- activar las cuentas */

  /** @param {import('./accountCrypto.js').PerfilCuenta & {rol: string}} p */
  async function activate(p) {
    const cfg = store.loadSyncConfig();
    if (!cfg?.token || cfg.mode === 'cuenta') throw new Error('Primero activa la sincronización con la contraseña del equipo.');
    const uid = newUserId();
    const { complemento } = await api.preparar(cfg.token, uid);
    const tempPassword = generateTempPassword();
    const c = await credentialsFor({ password: tempPassword, teamKeyB64: cfg.encKey, uid, complemento, iterations });
    const perfil = await encryptProfile(await importEncKey(cfg.encKey), uid, {
      nombre: p.nombre,
      ...nameParts(p),
      rut: accountRut(p.rut),
      rol: p.rol,
    });
    await api.activar(cfg.token, {
      id: uid,
      rut: p.rut,
      rol: p.rol,
      perfil,
      sal: c.sal,
      iter: c.iter,
      acceso: c.acceso,
      envuelta: c.envuelta,
    });
    markOn();
    return { tempPassword };
  }

  /** Cancela un desafío 2FA en curso (botón «Volver»). */
  function cancelPending2fa() {
    st.pending2fa = null;
    st.pendingOffline = null;
  }

  /**
   * Registra aceptación del compromiso de confidencialidad y deber de reserva (M-10).
   * @param {string} [version]
   */
  async function acceptConfidentiality(version = PRIVACY_NOTICE_VERSION) {
    if (!st.user) throw new Error('No hay sesión activa.');
    const t = await requireToken();
    const res = await api.confidencialidad(t, version);
    st.user = { ...st.user, confidencialidadVersion: res.version };
    saveSession();
    hooks.changed?.();
    return res;
  }

  /**
   * Rotación asistida de la llave de cifrado del equipo `K` (M-12):
   *  - Re-envuelve `K_new` para el administrador actual (con su misma clave).
   *  - Re-cifra los perfiles de las cuentas activas bajo `K_new` y genera nuevas
   *    claves temporales de un solo uso para el resto de cuentas activas.
   *  - Cierra las sesiones de las demás cuentas y actualiza la bóveda local del PC.
   * @param {{currentPassword: string, newTeamKeyB64: string, activeUsers: {id: string, nombre: string, rut: string, rol: string, apellido_paterno?: string, apellido_materno?: string, nombres?: string}[]}} o
   */
  async function rotateTeamKey({ currentPassword, newTeamKeyB64, activeUsers }) {
    const me = st.user;
    if (!me?.admin) throw new Error('Solo un administrador puede rotar la llave del equipo.');
    if (!currentPassword) throw new Error('Escribe tu clave actual para autorizar la rotación.');
    const tok = await requireToken();
    const s = await api.sal(me.rut);
    const cur = await deriveAccountSecrets(currentPassword, s.sal, s.iter);
    const { complemento: myComp } = await api.preparar(tok, me.id, true);
    const newKey = await importEncKey(newTeamKeyB64);
    const adminEnvuelta = await wrapTeamKey(newTeamKeyB64, { envoltura: cur.envoltura, complemento: myComp, uid: me.id });
    const adminPerfil = await encryptProfile(newKey, me.id, {
      nombre: me.nombre,
      ...nameParts(me),
      rut: me.rut,
      rol: me.rol,
    });
    const cuentas = [];
    /** @type {{id: string, nombre: string, rut: string, tempPassword: string}[]} */
    const issued = [];
    for (const u of activeUsers) {
      if (u.id === me.id) continue;
      const { complemento } = await api.preparar(tok, u.id, true);
      const tempPassword = generateTempPassword();
      const c = await credentialsFor({ password: tempPassword, teamKeyB64: newTeamKeyB64, uid: u.id, complemento, iterations });
      const perfil = await encryptProfile(newKey, u.id, {
        nombre: u.nombre,
        ...nameParts(u),
        rut: u.rut,
        rol: u.rol,
      });
      cuentas.push({ id: u.id, perfil, sal: c.sal, iter: c.iter, acceso: c.acceso, envuelta: c.envuelta });
      issued.push({ id: u.id, nombre: u.nombre, rut: u.rut, tempPassword });
    }
    const res = await api.rotarEquipo(tok, { accesoActual: cur.acceso, adminEnvuelta, adminPerfil, cuentas });
    keepTeamKey(newTeamKeyB64);
    await vault?.rewrapTeamKey?.({ teamKeyB64: newTeamKeyB64, keepUid: me.id });
    const myLocal = locals()[me.id];
    if (myLocal) persist(() => store.saveLocalAccounts({ [me.id]: myLocal }));
    return { actualizadas: res.actualizadas, issued };
  }

  return {
    login,
    verify2fa,
    cancelPending2fa,
    start2faSetup,
    confirm2faSetup,
    regenerateBackupCodes,
    changePassword,
    changeMyPassword,
    acceptConfidentiality,
    rotateTeamKey,
    restore,
    logout,
    token,
    ensureToken,
    requireToken,
    handleAuthError,
    verifyPassword,
    event,
    flushEvents,
    activate,
    get on() {
      return st.on;
    },
    markOn,
    /** @returns {CuentaActiva | null} */
    get user() {
      return st.user;
    },
    /** ¿Hay una sesión esperando crear la clave o configurar 2FA? */
    get pendingChange() {
      return Boolean(st.token && st.user && st.pendingSetup);
    },
    /** ¿Hay un paso 2FA en curso (en línea o sin conexión)? */
    get pending2fa() {
      return Boolean(st.pending2fa || st.pendingOffline);
    },
  };
}
