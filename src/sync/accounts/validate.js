/**
 * Cuentas (servidor): validación de lo que llega en las solicitudes, sin
 * almacén ni secreto. Cada validador recibe `unknown` (JSON tal como llegó) y
 * es un type guard o devuelve el valor validado: lo que sigue ya está tipado.
 * Mensajes y reglas son los de siempre (ver tests/accounts.test.js).
 */
import { accountRut, USER_ID_RE, isTotpCode, normalizeBackupCode } from '../../core/accounts.js';
import { ROLES } from '../../config/catalogs.js';
import { isObject } from '../crypto.js';

/** @typedef {{iv: string, ct: string}} Sellado  cifrado hecho en el PC (perfil o clave envuelta) */
/** @typedef {{sal: string, iter: number, acceso: string, envuelta: Sellado}} Credenciales  de una clave, calculadas en el PC */
/**
 * Alta de una cuenta, validada. `rut` es un RUT válido (accountRut lo normaliza).
 * @typedef {Credenciales & {id: string, rut: unknown, rol: string, perfil: Sellado, admin?: unknown, expiraEn?: number | null}} AltaCuenta
 */
/** @typedef {{rut: unknown, acceso: string}} Ingreso  cuerpo de `entrar`, validado */
/** @typedef {'activo' | 'desactivado'} EstadoCuenta */
/** @typedef {{rol?: string, admin?: boolean, estado?: EstadoCuenta, perfil?: Sellado, expiraEn?: number | null}} CambiosCuenta */
/**
 * Evento de lectura informado por la app, ya validado.
 * @typedef {{ev: string, obj: string | undefined, n: number | undefined, at: number | undefined, off: true | undefined}} EventoCliente
 */

/** Eventos que puede informar la app (los demás los registra el servidor). */
export const CLIENT_EVENTS = Object.freeze([
  'ficha.ver',
  'ficha.copia_paciente',
  'paciente.crear',
  'paciente.editar',
  'paciente.unir',
  'paciente.eliminar',
  'paciente.bloquear',
  'paciente.desbloquear',
  'atencion.ver',
  'atencion.pdf',
  'atencion.fhir',
  'atencion.nota',
  'atencion.cerrar',
  'atencion.adenda',
  'atencion.eloisa',
  'atencion.anular',
  'atencion.eliminar',
  'formulario.ges',
  'formulario.ipd',
  'formulario.receta',
  'adjunto.ver',
  'exportar.excel',
  'exportar.nominal',
  'exportar.seudonimizado',
  'exportar.pdfs',
  'exportar.correspondencia',
  'auditoria.exportar',
  'auditoria.paciente',
  'arsop.crear',
  'arsop.resolver',
  'operativo.purgar',
  'respaldo.descargar',
  'respaldo.importar',
  'sesion.bloqueo',
  'sesion.desbloqueo',
  'sesion.inicio_local',
  'sesion.fin_local',
]);
/** Días que abarca como máximo una consulta del registro de accesos. */
export const MAX_AUDIT_DAYS = 62;
/** Eventos por lote que acepta `eventos`. */
export const MAX_EVENTS = 100;
export const DAY_MS = 24 * 3600_000;
export const HEX64 = /^[0-9a-f]{64}$/;
const ID_RE = /^[A-Za-z0-9_:.-]{1,80}$/;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const ROLE_KEYS = ROLES.map((r) => r.key);
const LOGOUT_REASONS = Object.freeze(['salir', 'inactividad', 'cierre', 'bloqueo']);
const STATES = /** @type {readonly EstadoCuenta[]} */ (Object.freeze(['activo', 'desactivado']));

/**
 * @template {string} T
 * @param {readonly T[]} list
 * @param {unknown} v
 * @returns {v is T}
 */
const oneOf = (list, v) => list.includes(/** @type {T} */ (v));

/**
 * ¿Id de cuenta válido? Tiene que ser texto: hasta 2.31 una lista con un id
 * (`["u0123…"]`) pasaba, porque RegExp#test la convierte a texto.
 * @param {unknown} v
 * @returns {v is string}
 */
export const isUserId = (v) => typeof v === 'string' && USER_ID_RE.test(v);

/**
 * Cifrado válido (perfil o clave envuelta): iv de 12 bytes y texto cifrado acotado.
 * @param {unknown} p
 * @returns {p is Sellado}
 */
const isSealed = (p) =>
  isObject(p) &&
  typeof p.iv === 'string' &&
  p.iv.length === 16 &&
  B64_RE.test(p.iv) &&
  typeof p.ct === 'string' &&
  p.ct.length > 0 &&
  p.ct.length <= 4000 &&
  B64_RE.test(p.ct);

/** Iteraciones de PBKDF2 aceptables (entero de 100 000 a 5 000 000). @param {unknown} n @returns {n is number} */
const isIterations = (n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 100_000 && n <= 5_000_000;

/**
 * Credenciales válidas de una clave (calculadas en el PC).
 * @param {unknown} c
 * @returns {c is Credenciales}
 */
export const isCredentials = (c) =>
  isObject(c) &&
  typeof c.sal === 'string' &&
  c.sal.length === 24 &&
  B64_RE.test(c.sal) &&
  isIterations(c.iter) &&
  typeof c.acceso === 'string' &&
  HEX64.test(c.acceso) &&
  isSealed(c.envuelta);

/**
 * Cuerpo de `entrar`: RUT válido y `acceso` (64 hex, derivado de la clave en el PC).
 * @param {Record<string, unknown>} b
 * @returns {b is Record<string, unknown> & Ingreso}
 */
export const isLogin = (b) => Boolean(accountRut(b.rut)) && typeof b.acceso === 'string' && HEX64.test(b.acceso);

/** Fecha de vencimiento opcional de cuenta temporal (null o epoch ms positivo). @param {unknown} v @returns {v is number | null} */
const isExpiry = (v) => v === null || (typeof v === 'number' && Number.isSafeInteger(v) && v > 0);

/**
 * Validación común de un alta (crear una cuenta o el primer administrador).
 * @param {unknown} b
 * @returns {{alta: AltaCuenta} | {error: string}}
 */
export function newAccountData(b) {
  if (!isObject(b) || !isUserId(b.id)) return { error: 'Id de cuenta inválido' };
  if (!accountRut(b.rut)) return { error: 'RUT inválido' };
  if (!oneOf(ROLE_KEYS, b.rol)) return { error: 'Profesión inválida' };
  if (!isSealed(b.perfil)) return { error: 'Perfil inválido' };
  if (b.expiraEn !== undefined && !isExpiry(b.expiraEn)) return { error: 'Fecha de vencimiento inválida' };
  if (!isCredentials(b)) return { error: 'Credenciales inválidas' };
  return { alta: /** @type {AltaCuenta} */ (b) };
}

/**
 * Cambios pedidos a una cuenta (profesión, administrador, estado, perfil, vencimiento), validados.
 * @param {Record<string, unknown>} b
 * @returns {{changes: CambiosCuenta} | {error: string}}
 */
export function accountChanges(b) {
  /** @type {CambiosCuenta} */
  const changes = {};
  if (b.rol !== undefined) {
    if (!oneOf(ROLE_KEYS, b.rol)) return { error: 'Profesión inválida' };
    changes.rol = b.rol;
  }
  if (b.admin !== undefined) changes.admin = b.admin === true;
  if (b.estado !== undefined) {
    if (!oneOf(STATES, b.estado)) return { error: 'Estado inválido' };
    changes.estado = b.estado;
  }
  if (b.perfil !== undefined) {
    if (!isSealed(b.perfil)) return { error: 'Perfil inválido' };
    changes.perfil = b.perfil;
  }
  if (b.expiraEn !== undefined) {
    if (!isExpiry(b.expiraEn)) return { error: 'Fecha de vencimiento inválida' };
    changes.expiraEn = b.expiraEn;
  }
  return { changes };
}

/** Motivo de un cierre de sesión (`salir` si no es uno conocido). @param {unknown} m */
export const logoutReason = (m) => (oneOf(LOGOUT_REASONS, m) ? m : 'salir');

/**
 * Lote de `eventos`: un arreglo de hasta MAX_EVENTS (cada uno se valida con
 * `clientEvent`), o null si no lo es.
 * @param {unknown} list
 * @returns {unknown[] | null}
 */
export const eventBatch = (list) => (Array.isArray(list) && list.length <= MAX_EVENTS ? /** @type {unknown[]} */ (list) : null);

/** Objeto de un evento: ninguno o un id seguro. @param {unknown} v @returns {v is string | undefined} */
const isEventObject = (v) => v === undefined || (typeof v === 'string' && ID_RE.test(v));
/** Cantidad de un evento (entero de 0 a 999 999), o undefined. @param {unknown} n */
const eventCount = (n) => (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n < 1e6 ? n : undefined);
/** Hora de un evento según el PC (a menos de 90 días de la del servidor), o undefined. @param {unknown} at @param {number} t */
const eventTime = (at, t) => (typeof at === 'number' && Number.isSafeInteger(at) && Math.abs(at - t) < 90 * DAY_MS ? at : undefined);

/**
 * Evento de lectura informado por la app, ya validado: solo tipos conocidos,
 * un objeto con id seguro y números dentro de rango (lo demás se descarta).
 * null si no es un evento válido.
 * @param {unknown} e lo que llegó en el cuerpo de la petición
 * @param {number} t hora del servidor
 * @returns {EventoCliente | null}
 */
export function clientEvent(e, t) {
  if (!isObject(e) || !oneOf(CLIENT_EVENTS, e.ev) || !isEventObject(e.obj)) return null;
  return { ev: e.ev, obj: e.obj, n: eventCount(e.n), at: eventTime(e.at, t), off: e.off === true ? true : undefined };
}

/** Parsea una marca de fecha (ms o AAAA-MM-DD) para auditoría. @param {string | null} v @param {boolean} end */
const parseAuditBound = (v, end) => (/^\d{10,16}$/.test(v || '') ? Number(v) : Date.parse(v || '') + (end ? DAY_MS - 1 : 0));

/** Valida límites del rango de auditoría. @param {number} desde @param {number} hasta @param {boolean} unlimited */
const validAuditBounds = (desde, hasta, unlimited) =>
  Number.isFinite(desde) &&
  Number.isFinite(hasta) &&
  desde >= 0 &&
  hasta >= desde &&
  (unlimited || (hasta - desde) / DAY_MS <= MAX_AUDIT_DAYS);

/**
 * Rango pedido para la auditoría, en ms. Acepta ms (inicio y fin del día
 * LOCAL del PC: el servidor guarda por día UTC y en Rapa Nui, de tarde, ya es
 * el día siguiente en UTC) o AAAA-MM-DD (días UTC completos).
 * Con `unlimited: true` (consulta histórica filtrada por paciente, M-11) no
 * aplica el tope de 62 días y permite omitir fechas (todo el historial).
 * @param {URLSearchParams} q @param {number} t @param {boolean} [unlimited]
 * @returns {{desde: number, hasta: number} | null}
 */
export function auditRange(q, t, unlimited = false) {
  const rawDesde = q.get('desde');
  const rawHasta = q.get('hasta');
  if (unlimited && !rawDesde && !rawHasta) return { desde: 0, hasta: t };
  const desde = rawDesde ? parseAuditBound(rawDesde, false) : unlimited ? 0 : NaN;
  const hasta = rawHasta ? parseAuditBound(rawHasta, true) : t;
  return validAuditBounds(desde, hasta, unlimited) ? { desde, hasta } : null;
}

/**
 * Filtro opcional `?obj=<id1,id2,...>` para auditoría histórica por paciente (M-11).
 * Devuelve `null` si no viene, `'invalid'` si es inválido o la lista de IDs (1..40).
 * @param {URLSearchParams} q
 * @returns {string[] | null | 'invalid'}
 */
export function auditObjectIds(q) {
  const raw = q.get('obj');
  if (raw === null || raw === '') return null;
  const parts = [
    ...new Set(
      raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  if (!parts.length || parts.length > 40 || !parts.every((id) => ID_RE.test(id))) return 'invalid';
  return parts;
}

/** Versión del aviso de privacidad / deber de reserva (M-10). @param {Record<string, unknown>} b @returns {b is {version: string}} */
export const isConfidentialityBody = (b) => typeof b.version === 'string' && /^[A-Za-z0-9._-]{3,32}$/.test(b.version);

/** Migración transparente de iteraciones PBKDF2 (M-12). @param {Record<string, unknown>} b @returns {b is Credenciales & {accesoActual: string}} */
export const isMigrateIterBody = (b) => typeof b.accesoActual === 'string' && HEX64.test(b.accesoActual) && isCredentials(b);

/** Elemento de cuenta al rotar la llave del equipo `K` (M-12). @param {unknown} x @returns {x is Credenciales & {id: string, perfil: Sellado}} */
const isRotatedAccountItem = (x) => isObject(x) && isUserId(x.id) && isSealed(x.perfil) && isCredentials(x);

/** Cuerpo de `rotar_equipo` (M-12). @param {Record<string, unknown>} b @returns {b is {accesoActual: string, adminEnvuelta: Sellado, adminPerfil: Sellado, cuentas: (Credenciales & {id: string, perfil: Sellado})[]}} */
export const isRotateTeamBody = (b) =>
  typeof b.accesoActual === 'string' &&
  HEX64.test(b.accesoActual) &&
  isSealed(b.adminEnvuelta) &&
  isSealed(b.adminPerfil) &&
  Array.isArray(b.cuentas) &&
  b.cuentas.length <= 500 &&
  b.cuentas.every(isRotatedAccountItem);

/**
 * ¿Tiene la forma del contenido de un token de sesión? (la firma la verifica secrets.js)
 * @param {unknown} p JSON del token
 * @returns {p is {u: string, s: string, e: number, c?: boolean, m?: boolean}}
 */
export const isTokenPayload = (p) => isObject(p) && typeof p.u === 'string' && typeof p.s === 'string' && Number.isFinite(p.e);

/**
 * ¿Tiene la forma del contenido de un desafío 2FA?
 * @param {unknown} p
 * @returns {p is {u: string, t: string, v: string, e: number}}
 */
export const isChallengePayload = (p) =>
  isObject(p) && typeof p.u === 'string' && typeof p.t === 'string' && typeof p.v === 'string' && Number.isFinite(p.e);

/** ¿Es un código de 6 dígitos (Google Authenticator) o un código de respaldo (XXXX-XXXX)? @param {unknown} v @returns {v is string} */
const isSecondFactorCode = (v) => typeof v === 'string' && (isTotpCode(v) || Boolean(normalizeBackupCode(v)));

/**
 * Cuerpo de `verificar_2fa`: desafío firmado y código TOTP o de respaldo.
 * @param {Record<string, unknown>} b
 * @returns {b is Record<string, unknown> & {desafio: string, codigo: string}}
 */
export const isTotpVerifyBody = (b) =>
  typeof b.desafio === 'string' && b.desafio.length >= 20 && b.desafio.length <= 600 && isSecondFactorCode(b.codigo);

/**
 * Cuerpo de `totp_confirmar`: código TOTP de 6 dígitos.
 * @param {Record<string, unknown>} b
 * @returns {b is Record<string, unknown> & {codigo: string}}
 */
export const isTotpConfirmBody = (b) => typeof b.codigo === 'string' && isTotpCode(b.codigo);

/**
 * Cuerpo de re-autenticación (reconfigurar 2FA o regenerar respaldos): clave actual + código 2FA.
 * @param {Record<string, unknown>} b
 * @returns {b is Record<string, unknown> & {accesoActual: string, codigo: string}}
 */
export const isReauthBody = (b) => typeof b.accesoActual === 'string' && HEX64.test(b.accesoActual) && isSecondFactorCode(b.codigo);
