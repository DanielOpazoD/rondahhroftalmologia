/**
 * Ciclo de vida clínico y retención controlada (M-06 — Ley 20.584 / DS 41 / Ley 21.719):
 *  - Cierre clínico inmutable (`cerrada_en`): tras cerrar, el registro queda en solo lectura.
 *  - Adendas fechadas y firmadas (`f.adenda_<id>`): solo se agregan; se sincronizan campo a campo sin sobrescribirse.
 *  - Conciliación con Eloísa (`eloisa_en`, `eloisa_folio`): trazabilidad del volcado a la ficha oficial.
 *  - Purga controlada (Opción A): solo atenciones ya volcadas a Eloísa y con antigüedad >= minAgeDays,
 *    con Acta de Purga verificable por SHA-256 (sin nombres ni RUT: minimización de datos).
 */
import { APP, ESPECIALIDAD } from '../config/catalogs.js';
import { sha256, toHex } from '../lib/sha256.js';
import { normalizeRecord } from './record.js';
import { isAttended } from './patient.js';
import { isVoidedRecord, isClosedRecord, isInEloisa, ADDENDUM_PREFIX } from './fields.js';
import { fmtDate, fmtDateTime, daysBetween, todayIso, isIsoDate, fileSafe } from './format.js';

/** @typedef {import('../domain').Atencion} Atencion */
/** @typedef {{id: string, at: number, autor: string, autorId: string, texto: string}} AdendaClinica */

/**
 * Cierra clínicamente una atención atendida (inmutable; solo admite adendas posteriores).
 * @param {Atencion} rec
 * @param {{autor?: string, autorId?: string, at?: number}} [o]
 * @returns {Atencion}
 */
export function closeRecord(rec, { autor = '', autorId = '', at = Date.now() } = {}) {
  if (isVoidedRecord(rec)) throw new Error('No se puede cerrar una atención anulada.');
  if (isClosedRecord(rec)) throw new Error('La atención ya está cerrada.');
  if (!isAttended(rec)) throw new Error('No se puede cerrar un preingreso sin datos clínicos.');
  const r = normalizeRecord(rec);
  const stamp = Math.max(at, (r.updated || 0) + 1);
  r.ft = { ...(r.ft || {}) };
  r.f.cerrada_en = new Date(at).toISOString();
  r.ft['f.cerrada_en'] = stamp;
  if (autor) {
    r.f.cerrada_por = String(autor).trim();
    r.ft['f.cerrada_por'] = stamp;
  }
  if (autorId) {
    r.f.cerrada_por_id = String(autorId).trim();
    r.ft['f.cerrada_por_id'] = stamp;
  }
  r.updated = stamp;
  return normalizeRecord(r);
}

/**
 * Agrega una adenda clínica fechada y firmada (solo anexión; cada adenda tiene clave propia).
 * @param {Atencion} rec
 * @param {{texto: string, autor?: string, autorId?: string, at?: number, rand?: () => number}} o
 * @returns {Atencion}
 */
export function addAddendum(rec, { texto, autor = '', autorId = '', at = Date.now(), rand = Math.random }) {
  if (isVoidedRecord(rec)) throw new Error('No se puede agregar adenda a una atención anulada.');
  const clean = String(texto || '').trim();
  if (clean.length < 4) throw new Error('Escribe el texto de la adenda (al menos 4 caracteres).');
  const r = normalizeRecord(rec);
  const stamp = Math.max(at, (r.updated || 0) + 1);
  const suffix = rand().toString(36).slice(2, 6).padEnd(4, '0');
  const key = `${ADDENDUM_PREFIX}${at.toString(36)}_${suffix}`;
  r.ft = { ...(r.ft || {}) };
  r.f[key] = JSON.stringify({
    at,
    autor: String(autor || '').trim(),
    autorId: String(autorId || '').trim(),
    texto: clean,
  });
  r.ft['f.' + key] = stamp;
  r.updated = stamp;
  return normalizeRecord(r);
}

/**
 * Parsea el contenido JSON de una adenda; null si está vacío o dañado.
 * @param {string} id
 * @param {string | undefined} raw
 * @returns {AdendaClinica | null}
 */
function parseAddendum(id, raw) {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw);
    const texto = typeof p?.texto === 'string' ? p.texto.trim() : '';
    if (!texto) return null;
    return {
      id,
      at: Number.isFinite(p.at) ? Number(p.at) : 0,
      autor: typeof p.autor === 'string' ? p.autor.trim() : '',
      autorId: typeof p.autorId === 'string' ? p.autorId.trim() : '',
      texto,
    };
  } catch {
    return null;
  }
}

/**
 * Lista cronológica de las adendas clínicas de una atención.
 * @param {{f?: Record<string, string | undefined>} | null | undefined} rec
 * @returns {AdendaClinica[]}
 */
export function recordAddenda(rec) {
  /** @type {AdendaClinica[]} */
  const list = [];
  for (const [k, v] of Object.entries(rec?.f || {})) {
    if (!k.startsWith(ADDENDUM_PREFIX)) continue;
    const item = parseAddendum(k, v);
    if (item) list.push(item);
  }
  return list.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
}

/**
 * Líneas legibles de adendas para Nota para Eloísa y PDF.
 * @param {{f?: Record<string, string | undefined>} | null | undefined} rec
 * @returns {string[]}
 */
export function formatAddendaLines(rec) {
  return recordAddenda(rec).map((a) => {
    const when = a.at ? fmtDateTime(new Date(a.at)) : 'Sin fecha';
    const who = a.autor ? ` · ${a.autor}` : '';
    return `[${when}${who}] ${a.texto}`;
  });
}

/** Asigna un campo de texto y su timestamp en `r.ft` si `value` no está vacío. @param {Atencion} r @param {string} key @param {string} value @param {number} stamp */
function setStamped(r, key, value, stamp) {
  const clean = String(value || '').trim();
  if (!clean) return;
  r.f[key] = clean;
  r.ft = { ...(r.ft || {}), ['f.' + key]: stamp };
}

/**
 * Marca una atención clínica como volcada y conciliada en la ficha oficial Eloísa.
 * Si ya estaba marcada, conserva o actualiza el folio sin sobrescribir datos clínicos.
 * @param {Atencion} rec
 * @param {{folio?: string, autor?: string, autorId?: string, at?: number}} [o]
 * @returns {Atencion}
 */
export function markEloisa(rec, { folio = '', autor = '', autorId = '', at = Date.now() } = {}) {
  if (isVoidedRecord(rec)) throw new Error('No se puede conciliar una atención anulada.');
  if (!isAttended(rec)) throw new Error('Solo se concilian atenciones con datos clínicos.');
  const r = normalizeRecord(rec);
  const stamp = Math.max(at, (r.updated || 0) + 1);
  if (!r.f.eloisa_en) setStamped(r, 'eloisa_en', new Date(at).toISOString(), stamp);
  setStamped(r, 'eloisa_por', autor, stamp);
  setStamped(r, 'eloisa_por_id', autorId, stamp);
  setStamped(r, 'eloisa_folio', folio, stamp);
  r.updated = stamp;
  return normalizeRecord(r);
}

/**
 * Antigüedad en días desde el volcado a Eloísa (o desde la fecha de atención si el sello ISO falta).
 * @param {{f?: Record<string, string | undefined>}} r
 * @param {string} today
 */
function eloisaAgeDays(r, today) {
  const iso = (r.f?.eloisa_en || '').slice(0, 10);
  const ref = isIsoDate(iso) ? iso : isIsoDate(r.f?.fecha_atencion) ? r.f.fecha_atencion : today;
  return Math.max(0, daysBetween(ref, today));
}

/** Clasifica una atención para la purga controlada. @param {Atencion} r @param {number} minDays @param {string} today */
function purgeBucket(r, minDays, today) {
  if (isVoidedRecord(r)) return 'skippedVoided';
  if (!isInEloisa(r)) return 'skippedPending';
  return eloisaAgeDays(r, today) >= minDays ? 'eligible' : 'skippedRecent';
}

/**
 * Clasifica las atenciones de un operativo (o de todos) para purga controlada.
 * Invariante de seguridad: las atenciones sin conciliar en Eloísa y las anuladas NUNCA entran en `eligible`.
 * @template {Atencion} T
 * @param {T[]} records
 * @param {{operativo?: string, minAgeDays?: number, now?: Date}} [o]
 * @returns {{eligible: T[], skippedPending: T[], skippedRecent: T[], skippedVoided: T[]}}
 */
export function purgeCandidates(records, { operativo = '', minAgeDays = 60, now = new Date() } = {}) {
  const today = todayIso(now);
  const minDays = Math.max(0, Number(minAgeDays) || 0);
  /** @type {{eligible: T[], skippedPending: T[], skippedRecent: T[], skippedVoided: T[]}} */
  const buckets = { eligible: [], skippedPending: [], skippedRecent: [], skippedVoided: [] };
  for (const r of records) {
    if (operativo && (r.f?.operativo || '') !== operativo) continue;
    buckets[purgeBucket(r, minDays, today)].push(r);
  }
  return buckets;
}

/** Línea minimizada de una atención purgada (sin nombre ni RUT). @param {Atencion} r */
function purgeRowLine(r) {
  const f = r.f || {};
  const volcada = f.eloisa_en ? fmtDateTime(new Date(f.eloisa_en)) : 'sin sello';
  return `- ${r.id || 'sin_id'} | ${fmtDate(f.fecha_atencion) || 'sin fecha'} | ${f.operativo || 'Sin operativo'} | ${volcada} | ${f.eloisa_folio || '—'}`;
}

/** Formatea responsable y ámbito para el encabezado del Acta de Purga. @param {{autor?: string, autorId?: string, equipo?: string, operativo?: string, minAgeDays?: number}} o */
function purgeMetaLines({ autor = '', autorId = '', equipo = '', operativo = '', minAgeDays = 0 }) {
  return [
    `Responsable: ${autor || 'No especificado'}${autorId ? ` (${autorId})` : ''}`,
    `Equipo: ${equipo || 'No especificado'}`,
    `Ámbito: ${operativo || 'Todos los operativos'}`,
    `Antigüedad mínima en Eloísa: ${Math.max(0, Number(minAgeDays) || 0)} días`,
  ];
}

/**
 * Construye el Acta de Purga Controlada verificable por SHA-256 (minimizada: sin nombres ni RUT).
 * @param {{records: Atencion[], operativo?: string, minAgeDays?: number, autor?: string, autorId?: string, equipo?: string, now?: Date}} o
 * @returns {{text: string, sha256: string, fileName: string}}
 */
export function buildPurgeCertificate({
  records,
  operativo = '',
  minAgeDays = 0,
  autor = '',
  autorId = '',
  equipo = '',
  now = new Date(),
}) {
  const lines = [
    'ACTA DE PURGA CONTROLADA — SATÉLITE DE RONDAS Y OPERATIVOS',
    '============================================================',
    `Establecimiento: ${APP.establecimiento}`,
    `Especialidad: ${ESPECIALIDAD.nombre} (v${APP.version})`,
    `Fecha y hora de purga: ${fmtDateTime(now)} (${now.toISOString()})`,
    ...purgeMetaLines({ autor, autorId, equipo, operativo, minAgeDays }),
    `Total de atenciones purgadas: ${records.length}`,
    '',
    'Nota de cumplimiento (Ley 21.719 / Ley 20.584 / DS 41):',
    'Solo se purgan atenciones previamente marcadas como volcadas a la ficha oficial Eloísa.',
    'Este certificado omite nombres y RUT (minimización) y registra únicamente IDs de atención y folios.',
    '',
    'DETALLE DE REGISTROS PURGADOS (ID | Fecha atención | Operativo | Volcada a Eloísa | Folio Eloísa):',
    ...records.map(purgeRowLine),
  ];
  const body = lines.join('\n') + '\n';
  const digest = toHex(sha256(body));
  const text = `${body}\nSHA-256 (integridad del cuerpo): ${digest}\n`;
  const scope = operativo ? fileSafe(operativo, 30) : 'todos';
  return { text, sha256: digest, fileName: `acta_purga_${scope}_${todayIso(now)}.txt` };
}
