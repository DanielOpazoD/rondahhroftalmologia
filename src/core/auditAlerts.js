/**
 * Detección de anomalías y posibles incidentes de seguridad sobre el registro
 * de accesos (M-13 — Ley N° 21.719 Art. 14 sexies: notificación de brechas).
 *
 * Puro: recibe los eventos ya cargados del servidor y devuelve alertas
 * priorizadas (alta / media) para revisión de jefatura o DPD.
 */

/** @typedef {import('./accessLog.js').EventoAcceso} EventoAcceso */
/** @typedef {{severity: 'alta' | 'media', code: string, title: string, detail: string, count: number, at: number, persona?: string}} AlertaAuditoria */

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
const BULK_READ_WINDOW_MS = 15 * 60_000;
const BULK_READ_THRESHOLD = 30;
const FAIL_LOGIN_THRESHOLD = 5;
const MASS_EXPORT_COUNT = 3;
const MASS_EXPORT_RECORDS = 50;

const SENSITIVE_EXPORTS = new Set([
  'exportar.nominal',
  'exportar.pdfs',
  'exportar.correspondencia',
  'respaldo.descargar',
  'ficha.copia_paciente',
]);

const READ_EVENTS = new Set(['ficha.ver', 'atencion.ver', 'adjunto.ver']);

/** Máximo número de eventos en una ventana deslizante `windowMs` (lista ordenada por `t`). @param {EventoAcceso[]} sorted @param {number} windowMs */
function maxInWindow(sorted, windowMs) {
  let best = 0;
  let bestAt = 0;
  let left = 0;
  for (let right = 0; right < sorted.length; right++) {
    while (sorted[right].t - sorted[left].t > windowMs) left++;
    const size = right - left + 1;
    if (size >= best) {
      best = size;
      bestAt = sorted[right].t;
    }
  }
  return { count: best, at: bestAt };
}

/** Agrupa eventos por usuario (`u || '__anon__'`). @param {EventoAcceso[]} list */
function groupByUser(list) {
  /** @type {Map<string, EventoAcceso[]>} */
  const map = new Map();
  for (const e of list) {
    const key = e.u || '__anon__';
    const arr = map.get(key) || [];
    arr.push(e);
    map.set(key, arr);
  }
  return map;
}

/** Alertas por uso de `recover-admin.mjs` o descarga de tabla de correspondencia. @param {EventoAcceso[]} sorted @param {(uid?: string) => string} userName @param {AlertaAuditoria[]} out */
function checkCriticalActions(sorted, userName, out) {
  const recovers = sorted.filter((e) => e.ev === 'usuario.recuperar');
  if (recovers.length) {
    out.push({
      severity: 'alta',
      code: 'recuperar_admin',
      title: 'Recuperación de administrador con contraseña del equipo',
      detail: `Se ejecutó recover-admin.mjs ${recovers.length} ${recovers.length === 1 ? 'vez' : 'veces'}. Verifica que haya sido autorizada por jefatura.`,
      count: recovers.length,
      at: recovers[recovers.length - 1].t,
    });
  }
  const keyTables = sorted.filter((e) => e.ev === 'exportar.correspondencia');
  if (keyTables.length) {
    const last = keyTables[keyTables.length - 1];
    out.push({
      severity: 'alta',
      code: 'tabla_correspondencia',
      title: 'Descarga de tabla de correspondencia (reidentificación)',
      detail: `${userName(last.u) || 'Un usuario'} descargó la tabla de reidentificación (${keyTables.length} descarga${keyTables.length === 1 ? '' : 's'} en el rango).`,
      count: keyTables.length,
      at: last.t,
      persona: userName(last.u),
    });
  }
}

/** Alertas por bloqueos de cuenta o ráfagas de ingresos fallidos. @param {EventoAcceso[]} sorted @param {(uid?: string) => string} userName @param {AlertaAuditoria[]} out */
function checkAuthAnomalies(sorted, userName, out) {
  const locks = sorted.filter((e) => e.ev === 'sesion.bloqueada');
  if (locks.length) {
    const last = locks[locks.length - 1];
    out.push({
      severity: 'alta',
      code: 'bloqueos_cuenta',
      title: 'Bloqueo de cuenta por intentos fallidos',
      detail: `${locks.length} bloqueo${locks.length === 1 ? '' : 's'} de cuenta en el rango (último: ${userName(last.u) || 'cuenta'}).`,
      count: locks.length,
      at: last.t,
      persona: userName(last.u),
    });
  }
  const fails = sorted.filter((e) => e.ev === 'sesion.fallida' || e.ev === 'sesion.fallida_2fa');
  const peak = maxInWindow(fails, HOUR_MS);
  if (peak.count >= FAIL_LOGIN_THRESHOLD) {
    out.push({
      severity: 'alta',
      code: 'intentos_fallidos',
      title: 'Ráfaga de intentos fallidos de acceso o 2FA',
      detail: `${peak.count} intentos fallidos en menos de 60 minutos.`,
      count: peak.count,
      at: peak.at,
    });
  }
}

/** Alertas por exportaciones masivas sensibles o lectura masiva acelerada. @param {EventoAcceso[]} sorted @param {(uid?: string) => string} userName @param {AlertaAuditoria[]} out */
function checkExfiltrationPatterns(sorted, userName, out) {
  for (const [uid, list] of groupByUser(sorted.filter((e) => SENSITIVE_EXPORTS.has(e.ev)))) {
    const persona = uid === '__anon__' ? 'Usuario' : userName(uid);
    const peak = maxInWindow(list, DAY_MS);
    const big = list.find((e) => (e.n || 0) >= MASS_EXPORT_RECORDS);
    if (peak.count >= MASS_EXPORT_COUNT || big) {
      out.push({
        severity: 'alta',
        code: 'descarga_masiva',
        title: 'Descarga masiva de datos sensibles',
        detail: big
          ? `${persona} descargó ${big.n} registros en una sola exportación sensible.`
          : `${persona} realizó ${peak.count} exportaciones sensibles en menos de 24 horas.`,
        count: big ? big.n || peak.count : peak.count,
        at: big ? big.t : peak.at,
        persona,
      });
    }
  }
  for (const [uid, list] of groupByUser(sorted.filter((e) => READ_EVENTS.has(e.ev)))) {
    const peak = maxInWindow(list, BULK_READ_WINDOW_MS);
    if (peak.count >= BULK_READ_THRESHOLD) {
      const persona = uid === '__anon__' ? 'Usuario' : userName(uid);
      out.push({
        severity: 'media',
        code: 'lectura_masiva',
        title: 'Lectura acelerada de fichas/atenciones',
        detail: `${persona} abrió ${peak.count} fichas o atenciones en menos de 15 minutos.`,
        count: peak.count,
        at: peak.at,
        persona,
      });
    }
  }
}

/** Alertas informativas de operaciones administrativas de alto impacto (purga / rotación de K). @param {EventoAcceso[]} sorted @param {(uid?: string) => string} userName @param {AlertaAuditoria[]} out */
function checkAdminHighImpact(sorted, userName, out) {
  const high = sorted.filter((e) => e.ev === 'operativo.purgar' || e.ev === 'clave_equipo.rotar');
  if (!high.length) return;
  const last = high[high.length - 1];
  out.push({
    severity: 'media',
    code: 'operacion_critica',
    title: 'Operaciones administrativas de alto impacto',
    detail: `${high.length} evento${high.length === 1 ? '' : 's'} de purga o rotación de llave del equipo (último por ${userName(last.u) || 'admin'}).`,
    count: high.length,
    at: last.t,
    persona: userName(last.u),
  });
}

/**
 * Analiza eventos del registro de accesos y devuelve anomalías ordenadas por severidad y fecha.
 * @param {EventoAcceso[]} eventos
 * @param {{userName?: (uid: string | undefined) => string}} [o]
 * @returns {AlertaAuditoria[]}
 */
export function detectAuditAnomalies(eventos, { userName = (u) => u || '' } = {}) {
  const sorted = eventos.slice().sort((a, b) => a.t - b.t);
  /** @type {AlertaAuditoria[]} */
  const out = [];
  checkCriticalActions(sorted, userName, out);
  checkAuthAnomalies(sorted, userName, out);
  checkExfiltrationPatterns(sorted, userName, out);
  checkAdminHighImpact(sorted, userName, out);
  return out.sort((a, b) => (a.severity === b.severity ? b.at - a.at : a.severity === 'alta' ? -1 : 1));
}
