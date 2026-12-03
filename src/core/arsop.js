/**
 * Módulo ARSOP (Acceso, Rectificación, Supresión, Oposición, Portabilidad y
 * Bloqueo temporal — Ley N° 21.719 Arts. 5–11).
 *
 * Las solicitudes ARSOP y la marca de bloqueo temporal se almacenan dentro de
 * `paciente.f` (como JSON compacto bajo `arsop_<id>` y `tratamiento_bloqueo`),
 * por lo que heredan automáticamente:
 *   - sincronización E2EE en el espacio `pacientes` con fusión campo a campo (`ft`);
 *   - cifrado local en bóveda por PC (`pcVault`);
 *   - respaldo cifrado y portabilidad en `01_expediente_portable.json`;
 *   - cero contaminación de `PATIENT_FIELDS`, notas clínicas o PDFs.
 */
import { daysBetween, todayIso, isIsoDate } from './format.js';
import { renormalizePatient } from './patient.js';

/** Prefijo de claves de solicitudes ARSOP dentro de `paciente.f`. */
const ARSOP_PREFIX = 'arsop_';
/** Campo en `paciente.f` con el estado del bloqueo temporal de tratamiento. */
const BLOCK_FIELD = 'tratamiento_bloqueo';
/** Plazo legal de respuesta en días corridos (Art. 11 Ley N° 21.719). */
export const ARSOP_DEADLINE_DAYS = 30;
/** Umbral de alerta previa al vencimiento (días corridos). */
const DUE_SOON_DAYS = 5;

/** Tipos de derechos ARSOP reconocidos. */
export const ARSOP_TYPES = Object.freeze([
  { key: 'acceso', label: 'Acceso (copia / historial)' },
  { key: 'rectificacion', label: 'Rectificación de datos' },
  { key: 'supresion', label: 'Supresión / cancelación' },
  { key: 'oposicion', label: 'Oposición al tratamiento' },
  { key: 'portabilidad', label: 'Portabilidad (expediente)' },
  { key: 'bloqueo', label: 'Bloqueo temporal' },
]);

/** Estados de tramitación de una solicitud ARSOP. */
export const ARSOP_STATES = Object.freeze([
  { key: 'pendiente', label: 'Pendiente' },
  { key: 'en_tramite', label: 'En trámite' },
  { key: 'resuelta', label: 'Resuelta' },
  { key: 'rechazada', label: 'Rechazada (fundada)' },
]);

/**
 * @typedef {'acceso' | 'rectificacion' | 'supresion' | 'oposicion' | 'portabilidad' | 'bloqueo'} TipoArsop
 * @typedef {'pendiente' | 'en_tramite' | 'resuelta' | 'rechazada'} EstadoArsop
 * @typedef {{
 *   id: string, tipo: TipoArsop, estado: EstadoArsop, solicitante: string, detalle: string,
 *   fechaIngreso: string, fechaLimite: string, resolucion?: string, fechaResolucion?: string,
 *   autor?: string, at: number, updated: number,
 * }} SolicitudArsop
 * @typedef {{activo: boolean, motivo: string, por?: string, at: number}} BloqueoTratamiento
 * @typedef {import('../domain').Paciente} Paciente
 */

/** Suma `days` días corridos a una fecha ISO AAAA-MM-DD. @param {string} iso @param {number} days */
export function addCalendarDays(iso, days) {
  const base = Date.parse(`${iso}T12:00:00Z`);
  if (!Number.isFinite(base)) return '';
  return new Date(base + days * 86_400_000).toISOString().slice(0, 10);
}

/** Etiqueta legible de un tipo ARSOP. @param {string} key */
export const arsopTypeLabel = (key) => ARSOP_TYPES.find((x) => x.key === key)?.label || key;

/** Etiqueta legible de un estado ARSOP. @param {string} key */
export const arsopStateLabel = (key) => ARSOP_STATES.find((x) => x.key === key)?.label || key;

/**
 * Estado del bloqueo temporal de tratamiento de una ficha de paciente (o null si nunca se bloqueó).
 * @param {Pick<Paciente, 'f'> | null | undefined} patient
 * @returns {BloqueoTratamiento | null}
 */
export function patientBlockState(patient) {
  const raw = patient?.f?.[BLOCK_FIELD];
  if (!raw) return null;
  try {
    const o = JSON.parse(raw);
    if (!o || typeof o !== 'object' || typeof o.activo !== 'boolean') return null;
    return {
      activo: o.activo,
      motivo: typeof o.motivo === 'string' ? o.motivo : '',
      ...(typeof o.por === 'string' && o.por ? { por: o.por } : {}),
      at: Number.isFinite(o.at) ? o.at : 0,
    };
  } catch {
    return null;
  }
}

/** ¿El paciente tiene actualmente bloqueado temporalmente el tratamiento? @param {Pick<Paciente, 'f'> | null | undefined} patient */
export const isPatientBlocked = (patient) => patientBlockState(patient)?.activo === true;

/**
 * Activa o levanta el bloqueo temporal de tratamiento de una ficha de paciente.
 * @param {Paciente} patient
 * @param {{activo: boolean, motivo?: string, autor?: string, at?: number}} o
 * @returns {Paciente}
 */
export function setPatientBlock(patient, { activo, motivo = '', autor = '', at = Date.now() }) {
  const reason = String(motivo || '')
    .trim()
    .slice(0, 300);
  if (activo && reason.length < 4) throw new Error('Indica el motivo del bloqueo temporal (al menos 4 caracteres).');
  const stamp = Math.max(at, (patient.updated || 0) + 1);
  const payload = JSON.stringify({
    activo: Boolean(activo),
    motivo: reason,
    ...(autor ? { por: String(autor).slice(0, 120) } : {}),
    at,
  });
  return renormalizePatient({
    ...patient,
    f: { ...patient.f, [BLOCK_FIELD]: payload },
    ft: { ...(patient.ft || {}), [`f.${BLOCK_FIELD}`]: stamp },
    updated: stamp,
  });
}

/** Texto de una propiedad desconocida ('' si no es string). @param {Record<string, unknown>} o @param {string} k */
const strProp = (o, k) => (typeof o[k] === 'string' ? o[k] : '');
/** Número finito de una propiedad desconocida (0 si no lo es). @param {Record<string, unknown>} o @param {string} k */
const numProp = (o, k) => (Number.isFinite(o[k]) ? /** @type {number} */ (o[k]) : 0);
/** Fecha ISO si es válida, si no `fallback`. @param {string | undefined} iso @param {string} fallback */
const validIsoOr = (iso, fallback) => (iso && isIsoDate(iso) ? iso : fallback);

/** Parsea una solicitud ARSOP desde JSON guardado en `paciente.f`. @param {string} id @param {string} raw @returns {SolicitudArsop | null} */
function parseArsop(id, raw) {
  try {
    const o = JSON.parse(raw);
    if (!o || typeof o !== 'object' || typeof o.tipo !== 'string' || typeof o.fechaIngreso !== 'string') return null;
    const resolucion = strProp(o, 'resolucion');
    const fechaResolucion = strProp(o, 'fechaResolucion');
    const autor = strProp(o, 'autor');
    return {
      id: strProp(o, 'id') || id,
      tipo: /** @type {TipoArsop} */ (o.tipo),
      estado: /** @type {EstadoArsop} */ (strProp(o, 'estado') || 'pendiente'),
      solicitante: strProp(o, 'solicitante'),
      detalle: strProp(o, 'detalle'),
      fechaIngreso: o.fechaIngreso,
      fechaLimite: strProp(o, 'fechaLimite') || addCalendarDays(o.fechaIngreso, ARSOP_DEADLINE_DAYS),
      ...(resolucion ? { resolucion } : {}),
      ...(fechaResolucion ? { fechaResolucion } : {}),
      ...(autor ? { autor } : {}),
      at: numProp(o, 'at'),
      updated: numProp(o, 'updated'),
    };
  } catch {
    return null;
  }
}

/** Guarda una solicitud ARSOP serializada dentro de `patient.f` con sello CRDT. @param {Paciente} patient @param {SolicitudArsop} request @param {number} stamp */
function putArsopOnPatient(patient, request, stamp) {
  const key = `${ARSOP_PREFIX}${request.id}`;
  return renormalizePatient({
    ...patient,
    f: { ...patient.f, [key]: JSON.stringify(request) },
    ft: { ...(patient.ft || {}), [`f.${key}`]: stamp },
    updated: stamp,
  });
}

/**
 * Solicitudes ARSOP registradas en una ficha, ordenadas de la más reciente a la más antigua.
 * @param {Pick<Paciente, 'f'> | null | undefined} patient
 * @returns {SolicitudArsop[]}
 */
export function arsopRequestsOf(patient) {
  const f = patient?.f || {};
  /** @type {SolicitudArsop[]} */
  const out = [];
  for (const [k, v] of Object.entries(f)) {
    if (!k.startsWith(ARSOP_PREFIX) || !v) continue;
    const req = parseArsop(k.slice(ARSOP_PREFIX.length), v);
    if (req) out.push(req);
  }
  return out.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
}

/**
 * Todas las solicitudes ARSOP a través de todas las fichas de pacientes.
 * @param {Paciente[]} patients
 * @returns {(SolicitudArsop & {pacienteId: string})[]}
 */
export function allArsopRequests(patients) {
  /** @type {(SolicitudArsop & {pacienteId: string})[]} */
  const out = [];
  for (const p of patients) {
    for (const r of arsopRequestsOf(p)) out.push({ ...r, pacienteId: p.id });
  }
  return out.sort((a, b) => a.fechaLimite.localeCompare(b.fechaLimite) || b.at - a.at);
}

/**
 * Agrega una nueva solicitud ARSOP a la ficha de un paciente (plazo automático de 30 días corridos).
 * @param {Paciente} patient
 * @param {{tipo: TipoArsop, solicitante?: string, detalle: string, fechaIngreso?: string, autor?: string, at?: number}} o
 * @returns {{patient: Paciente, request: SolicitudArsop}}
 */
export function addArsopRequest(patient, { tipo, solicitante = '', detalle, fechaIngreso, autor = '', at = Date.now() }) {
  if (!ARSOP_TYPES.some((t) => t.key === tipo)) throw new Error('Tipo de solicitud ARSOP inválido.');
  const desc = String(detalle || '')
    .trim()
    .slice(0, 600);
  if (desc.length < 4) throw new Error('Describe la solicitud ARSOP (al menos 4 caracteres).');
  const ingreso = validIsoOr(fechaIngreso, todayIso(new Date(at)));
  const id = `r${at.toString(36)}${Math.floor(Math.random() * 1296)
    .toString(36)
    .padStart(2, '0')}`;
  const stamp = Math.max(at, (patient.updated || 0) + 1);
  const who = String(solicitante || '')
    .trim()
    .slice(0, 120);
  /** @type {SolicitudArsop} */
  const request = {
    id,
    tipo,
    estado: 'pendiente',
    solicitante: who || 'Titular',
    detalle: desc,
    fechaIngreso: ingreso,
    fechaLimite: addCalendarDays(ingreso, ARSOP_DEADLINE_DAYS),
    ...(autor ? { autor: String(autor).slice(0, 120) } : {}),
    at,
    updated: stamp,
  };
  return { patient: putArsopOnPatient(patient, request, stamp), request };
}

/** Campos opcionales de cierre/resolución de una solicitud ARSOP. @param {SolicitudArsop} existing @param {EstadoArsop} estado @param {string} resolucion @param {string | undefined} fechaResolucion @param {number} at */
function resolutionPatch(existing, estado, resolucion, fechaResolucion, at) {
  const closed = estado === 'resuelta' || estado === 'rechazada';
  const resText = String(resolucion || existing.resolucion || '')
    .trim()
    .slice(0, 600);
  if (closed && resText.length < 4) throw new Error('Indica el detalle o fundamento de la resolución (al menos 4 caracteres).');
  const resDate = closed ? validIsoOr(fechaResolucion, existing.fechaResolucion || todayIso(new Date(at))) : '';
  return { ...(resText ? { resolucion: resText } : {}), ...(resDate ? { fechaResolucion: resDate } : {}) };
}

/**
 * Actualiza el estado y/o resolución de una solicitud ARSOP existente.
 * @param {Paciente} patient
 * @param {string} reqId
 * @param {{estado: EstadoArsop, resolucion?: string, fechaResolucion?: string, at?: number}} o
 * @returns {{patient: Paciente, request: SolicitudArsop}}
 */
export function updateArsopRequest(patient, reqId, { estado, resolucion = '', fechaResolucion, at = Date.now() }) {
  if (!ARSOP_STATES.some((s) => s.key === estado)) throw new Error('Estado de solicitud ARSOP inválido.');
  const raw = patient.f[`${ARSOP_PREFIX}${reqId}`];
  const existing = raw ? parseArsop(reqId, raw) : null;
  if (!existing) throw new Error('No se encontró la solicitud ARSOP.');
  const stamp = Math.max(at, (patient.updated || 0) + 1);
  /** @type {SolicitudArsop} */
  const request = {
    ...existing,
    estado,
    ...resolutionPatch(existing, estado, resolucion, fechaResolucion, at),
    updated: stamp,
  };
  return { patient: putArsopOnPatient(patient, request, stamp), request };
}

/**
 * Evalúa el estado del plazo legal de 30 días corridos para una solicitud ARSOP.
 * @param {Pick<SolicitudArsop, 'estado' | 'fechaLimite'>} req
 * @param {string} [today]
 */
export function arsopDeadline(req, today = todayIso()) {
  const cerrada = req.estado === 'resuelta' || req.estado === 'rechazada';
  const diff = daysBetween(today, req.fechaLimite);
  const diasRestantes = Number.isFinite(diff) ? diff : 0;
  if (cerrada) return { diasRestantes, vencida: false, porVencer: false, cerrada: true, etiqueta: arsopStateLabel(req.estado) };
  if (diasRestantes < 0) {
    const d = Math.abs(diasRestantes);
    return { diasRestantes, vencida: true, porVencer: false, cerrada: false, etiqueta: `Vencida hace ${d} d` };
  }
  if (diasRestantes === 0) return { diasRestantes: 0, vencida: false, porVencer: true, cerrada: false, etiqueta: 'Vence hoy' };
  const porVencer = diasRestantes <= DUE_SOON_DAYS;
  return { diasRestantes, vencida: false, porVencer, cerrada: false, etiqueta: `Quedan ${diasRestantes} d` };
}

/**
 * Resumen agregado de solicitudes ARSOP para tablero administrativo.
 * @param {Pick<SolicitudArsop, 'estado' | 'fechaLimite'>[]} list
 * @param {string} [today]
 */
export function arsopSummary(list, today = todayIso()) {
  let pendientes = 0;
  let vencidas = 0;
  let porVencer = 0;
  for (const r of list) {
    const d = arsopDeadline(r, today);
    if (d.cerrada) continue;
    pendientes++;
    if (d.vencida) vencidas++;
    else if (d.porVencer) porVencer++;
  }
  return { total: list.length, pendientes, vencidas, porVencer };
}
