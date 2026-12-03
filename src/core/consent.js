/**
 * Consentimiento y rechazo informado (M-08 — Ley N° 20.584 Arts. 14–16).
 *
 * Detecta procedimientos con riesgo clínico relevante (láser, inyecciones intravítreas,
 * biopsias, procedimientos invasivos o cirugía menor) y emite una advertencia no bloqueante
 * si no se ha registrado otorgamiento, rechazo informado o «no aplica».
 */
import { fmtDate } from './format.js';

/** Claves en `rec.f` correspondientes al módulo de consentimiento informado. */
export const CONSENT_FIELDS = Object.freeze([
  'consentimiento_estado',
  'consentimiento_procedimiento',
  'consentimiento_fecha',
  'consentimiento_representante',
  'consentimiento_obs',
]);

/** Estados posibles del consentimiento informado. */
export const CONSENT_STATES = Object.freeze([
  { key: '', label: 'Sin registro' },
  { key: 'otorgado', label: 'Otorgado' },
  { key: 'rechazado', label: 'Rechazado (rechazo informado)' },
  { key: 'no_aplica', label: 'No aplica' },
]);

/** Palabras clave de procedimientos que requieren consentimiento informado. */
const RISK_PROC_RE =
  /\b(l[aá]ser|fotocoagulaci[oó]n|iridotom[ií]a|capsulotom[ií]a|inyecci[oó]n\s+intrav[ií]tre[ao]|intrav[ií]tre[ao]|biopsia|extirpaci[oó]n|procedimiento\s+invasivo|cirug[ií]a\s+menor)\b/i;

/** Procedimientos con riesgo marcados en `rec.proc`. @param {Record<string, {eye?: string}> | undefined} proc @param {{id: string, n: string}[]} procs */
function procRiskLabels(proc, procs) {
  /** @type {string[]} */
  const out = [];
  for (const id of Object.keys(proc || {})) {
    const label = procs.find((p) => p.id === id)?.n || id;
    if (RISK_PROC_RE.test(id) || RISK_PROC_RE.test(label)) out.push(label);
  }
  return out;
}

/**
 * Identifica procedimientos con riesgo presentes en la atención (en `rec.proc`
 * o mencionados en `plan` / `procedimientos_otros`).
 * @param {{proc?: Record<string, {eye?: string}>, f?: Record<string, string | undefined>} | null | undefined} rec
 * @param {{id: string, n: string}[]} [procs]
 * @returns {string[]}
 */
function riskProceduresIn(rec, procs = []) {
  const f = rec?.f || {};
  const fromText = [f.plan, f.procedimientos_otros].map((text) => (text ? RISK_PROC_RE.exec(text)?.[0] : '')).filter(Boolean);
  return [...new Set([...procRiskLabels(rec?.proc, procs), .../** @type {string[]} */ (fromText)])];
}

/**
 * Advertencia clínica (no bloqueante) si hay procedimiento con riesgo sin registro
 * de consentimiento o rechazo informado; '' si no corresponde advertir.
 * @param {{proc?: Record<string, {eye?: string}>, f?: Record<string, string | undefined>} | null | undefined} rec
 * @param {{id: string, n: string}[]} [procs]
 * @returns {string}
 */
export function needsConsentWarning(rec, procs = []) {
  if ((rec?.f?.consentimiento_estado || '').trim()) return '';
  const risks = riskProceduresIn(rec, procs);
  if (!risks.length) return '';
  return `Procedimiento con riesgo (${risks.join(', ')}) sin registro de consentimiento o rechazo informado (Ley 20.584 Arts. 14–16).`;
}

/**
 * Etiqueta legible del estado de consentimiento ('' si vacío o desconocido).
 * @param {string | undefined} key
 */
export const consentStateLabel = (key) => CONSENT_STATES.find((s) => s.key === key && s.key)?.label || '';

/**
 * Líneas legibles de consentimiento informado para Nota para Eloísa y PDF.
 * Devuelve [] cuando no se ha registrado ningún campo (conserva salidas previas sin cambios).
 * @param {{f?: Record<string, string | undefined>} | null | undefined} rec
 * @returns {string[]}
 */
export function consentLines(rec) {
  const f = rec?.f || {};
  const t = (/** @type {string | undefined} */ v) => (v || '').trim();
  /** @type {[string, string][]} */
  const entries = [
    ['Estado', consentStateLabel(f.consentimiento_estado)],
    ['Procedimiento informado', t(f.consentimiento_procedimiento)],
    ['Fecha', fmtDate(f.consentimiento_fecha)],
    ['Representante / acompañante', t(f.consentimiento_representante)],
    ['Observaciones', t(f.consentimiento_obs)],
  ];
  return entries.filter(([, v]) => Boolean(v)).map(([k, v]) => `${k}: ${v}`);
}
