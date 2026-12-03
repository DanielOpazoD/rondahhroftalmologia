/**
 * Interoperabilidad estructurada HL7 FHIR R4 / Guía Core-CL (MINSAL Chile —
 * Ley N° 21.668 de Interoperabilidad de Fichas Clínicas) y codificación CIE-10
 * para volcado estructurado hacia Eloísa (M-16).
 *
 * Puro y autocontenido (sin dependencias externas): genera Bundles FHIR
 * `document` (`Composition`, `Patient`, `Practitioner`, `Encounter`,
 * `Condition` con codificación `http://hl7.org/fhir/sid/icd-10`, `Procedure` y
 * `Consent` Ley 20.584).
 */
import { APP, ESPECIALIDAD } from '../config/catalogs.js';
import { DIAGNOSTICOS } from '../specialties/activa/config.js';
import { proceduresDone, buildNote } from '../specialties/activa/index.js';
import { isVoidedRecord, isClosedRecord, isInEloisa } from './fields.js';
import { isAttended } from './patient.js';
import { recordAddenda } from './lifecycle.js';
import { consentLines, consentStateLabel } from './consent.js';
import { fileSafe, rutKey, isIsoDate, isTimeHm, todayIso } from './format.js';

/** @typedef {import('../domain').Atencion} Atencion */
/** @typedef {import('../domain').Paciente} Paciente */
/** @typedef {import('../specialties/activa/config.js').ProcDef} Procedimiento */
/** @typedef {{key: string, label: string, cie10: string, cie10Desc: string}} DiagnosticoCodificado */

const CL_CORE = 'https://hl7chile.cl/fhir/ig/clcore/StructureDefinition';
const ICD10_SYSTEM = 'http://hl7.org/fhir/sid/icd-10';
const RUN_SYSTEM = 'https://hl7chile.cl/fhir/ig/clcore/CodeSystem/CSIdentificadores';
const HHR_SYSTEM = 'urn:hhr:rondas';
const CIE10_TOKEN_RE = /\b([A-TV-Z]\d{2}(?:\.\d{1,2})?)\b/g;

/**
 * Extrae diagnósticos codificados en CIE-10 de una atención:
 * - casillas marcadas del catálogo de la especialidad activa (`DIAGNOSTICOS`);
 * - texto libre `diagnosticos_otros`, detectando opcionalmente códigos CIE-10 explícitos (p. ej. `H40.1`).
 *
 * @param {Pick<Atencion, 'f' | 'checks'>} rec
 * @param {readonly {key: string, label: string, cie10?: string, cie10Desc?: string}[]} [catalog]
 * @returns {DiagnosticoCodificado[]}
 */
export function codedDiagnoses(rec, catalog = DIAGNOSTICOS) {
  /** @type {DiagnosticoCodificado[]} */
  const out = [];
  const checks = rec.checks || {};
  for (const d of catalog) {
    if (!checks[d.key]) continue;
    out.push({
      key: d.key,
      label: d.label,
      cie10: d.cie10 || '',
      cie10Desc: d.cie10Desc || d.label,
    });
  }
  const extra = (rec.f?.diagnosticos_otros || '').trim();
  if (extra) {
    const matches = [...extra.matchAll(CIE10_TOKEN_RE)].map((m) => m[1]);
    if (matches.length) {
      for (const code of new Set(matches)) {
        out.push({ key: `otro_${code}`, label: extra, cie10: code, cie10Desc: extra });
      }
    } else {
      out.push({ key: 'diagnosticos_otros', label: extra, cie10: '', cie10Desc: extra });
    }
  }
  return out;
}

/** Mapeo de sexo registral interno (`F`/`M`/`O`) a FHIR `administrative-gender`. @param {string | undefined} s */
function fhirGender(s) {
  if (s === 'F') return 'female';
  if (s === 'M') return 'male';
  if (s === 'O') return 'other';
  return 'unknown';
}

/** Componentes explícitos de nombre (nunca adivina apellidos desde texto legado). @param {Record<string, string | undefined>} f @param {'paciente' | 'medico'} prefix */
function explicitNameParts(f, prefix) {
  return {
    full: (f[`${prefix}_nombre`] || '').trim(),
    paterno: (f[`${prefix}_apellido_paterno`] || '').trim(),
    materno: (f[`${prefix}_apellido_materno`] || '').trim(),
    nombres: (f[`${prefix}_nombres`] || '').trim(),
  };
}

/** HumanName según perfil Core-CL (con extensión `SegundoApellido` cuando existe). @param {Record<string, string | undefined>} f @param {'paciente' | 'medico'} prefix */
function buildHumanName(f, prefix) {
  const { full, paterno, materno, nombres } = explicitNameParts(f, prefix);
  const given = nombres ? nombres.split(/\s+/).filter(Boolean) : [];
  /** @type {Record<string, unknown>} */
  const name = { use: 'official', text: full || [nombres, paterno, materno].filter(Boolean).join(' ') };
  if (paterno) name.family = paterno;
  if (materno) {
    name._family = { extension: [{ url: `${CL_CORE}/SegundoApellido`, valueString: materno }] };
  }
  if (given.length) name.given = given;
  return name;
}

/** Identificador RUN según Core-CL (si existe). @param {string | undefined} rut */
function runIdentifier(rut) {
  const clean = rutKey(rut);
  if (!clean) return [];
  return [
    {
      use: 'official',
      type: { coding: [{ system: RUN_SYSTEM, code: '01', display: 'RUN' }] },
      system: 'urn:oid:2.16.152.1.2.1.1',
      value: clean,
    },
  ];
}

/** Recurso `Patient` (CorePacienteCl). @param {Atencion} rec @param {Paciente | null | undefined} patient @param {string} id */
function buildPatientResource(rec, patient, id) {
  const f = { ...(patient?.f || {}), ...(rec.f || {}) };
  /** @type {Record<string, unknown>} */
  const res = {
    resourceType: 'Patient',
    id,
    meta: { profile: [`${CL_CORE}/CorePacienteCl`] },
    identifier: runIdentifier(f.paciente_rut),
    name: [buildHumanName(f, 'paciente')],
    gender: fhirGender(f.paciente_sexo),
  };
  if (isIsoDate(f.paciente_fnac)) res.birthDate = f.paciente_fnac;
  if ((f.paciente_fono || '').trim()) res.telecom = [{ system: 'phone', value: f.paciente_fono.trim(), use: 'mobile' }];
  return res;
}

/** Recurso `Practitioner` (CorePrestadorCl). @param {Atencion} rec @param {string} id */
function buildPractitionerResource(rec, id) {
  const f = rec.f || {};
  const esp = (f.medico_especialidad || ESPECIALIDAD.nombre).trim();
  return {
    resourceType: 'Practitioner',
    id,
    meta: { profile: [`${CL_CORE}/CorePrestadorCl`] },
    identifier: runIdentifier(f.medico_rut),
    name: [buildHumanName(f, 'medico')],
    qualification: [{ code: { text: esp } }],
  };
}

/** Recurso `Organization` (establecimiento emisor: Hospital Hanga Roa / SSMO). @param {string} id */
function buildOrganizationResource(id) {
  return {
    resourceType: 'Organization',
    id,
    meta: { profile: [`${CL_CORE}/CoreOrganizacionCl`] },
    name: `${APP.establecimiento} — Servicio de Salud Metropolitano Oriente (SSMO)`,
  };
}

/** Fecha/hora ISO de inicio de la atención (`fecha_atencion` + `hora_atencion`). @param {Record<string, string | undefined>} f */
function encounterStart(f) {
  const date = isIsoDate(f.fecha_atencion) ? f.fecha_atencion : '';
  if (!date) return '';
  return isTimeHm(f.hora_atencion) ? `${date}T${f.hora_atencion}:00` : date;
}

/** Identificadores externos de la atención (id local, operativo y folio Eloísa). @param {Atencion} rec */
function encounterIdentifiers(rec) {
  const f = rec.f || {};
  const ids = [];
  if (rec.id) ids.push({ system: `${HHR_SYSTEM}:atencion`, value: rec.id });
  const op = (f.operativo || '').trim();
  if (op) ids.push({ system: `${HHR_SYSTEM}:operativo`, value: op });
  const folio = isInEloisa(rec) ? (f.eloisa_folio || '').trim() : '';
  if (folio) ids.push({ system: `${HHR_SYSTEM}:eloisa-folio`, value: folio });
  return ids;
}

/** Estado FHIR del encuentro según ciclo de vida clínico. @param {Atencion} rec */
function encounterStatus(rec) {
  if (isVoidedRecord(rec)) return 'entered-in-error';
  return isClosedRecord(rec) || isAttended(rec) ? 'finished' : 'planned';
}

/** Recurso `Encounter` (CoreEncuentroCl). @param {Atencion} rec @param {string} id @param {string} patRef @param {string} pracRef @param {string} orgRef */
function buildEncounterResource(rec, id, patRef, pracRef, orgRef) {
  const f = rec.f || {};
  const start = encounterStart(f);
  const motivo = (f.motivo_consulta || '').trim();
  /** @type {Record<string, unknown>} */
  const enc = {
    resourceType: 'Encounter',
    id,
    meta: { profile: [`${CL_CORE}/CoreEncuentroCl`] },
    identifier: encounterIdentifiers(rec),
    status: encounterStatus(rec),
    class: { system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'AMB', display: 'ambulatory' },
    serviceType: { text: (f.medico_especialidad || ESPECIALIDAD.nombre).trim() },
    subject: { reference: patRef },
    participant: [{ individual: { reference: pracRef } }],
    serviceProvider: { reference: orgRef },
  };
  if (start) enc.period = { start };
  if (motivo) enc.reasonCode = [{ text: motivo }];
  return enc;
}

/** Recursos `Condition` (CoreDiagnosticoCl) con codificación CIE-10. @param {Atencion} rec @param {string} patRef @param {string} encRef @param {readonly {key: string, label: string, cie10?: string, cie10Desc?: string}[]} catalog */
function buildConditionResources(rec, patRef, encRef, catalog) {
  const voided = isVoidedRecord(rec);
  return codedDiagnoses(rec, catalog).map((d, i) => ({
    resourceType: 'Condition',
    id: `cond-${i + 1}`,
    meta: { profile: [`${CL_CORE}/CoreDiagnosticoCl`] },
    clinicalStatus: {
      coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active' }],
    },
    verificationStatus: {
      coding: [
        {
          system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status',
          code: voided ? 'entered-in-error' : 'confirmed',
        },
      ],
    },
    code: {
      ...(d.cie10 ? { coding: [{ system: ICD10_SYSTEM, code: d.cie10, display: d.cie10Desc }] } : {}),
      text: d.cie10 ? `${d.label} (CIE-10: ${d.cie10})` : d.label,
    },
    subject: { reference: patRef },
    encounter: { reference: encRef },
  }));
}

/** Recursos `Procedure` para procedimientos realizados durante la atención. @param {Atencion} rec @param {Procedimiento[]} procs @param {string} patRef @param {string} encRef */
function buildProcedureResources(rec, procs, patRef, encRef) {
  const status = isVoidedRecord(rec) ? 'entered-in-error' : 'completed';
  const start = encounterStart(rec.f || {});
  return proceduresDone(rec, procs).map((p, i) => ({
    resourceType: 'Procedure',
    id: `proc-${i + 1}`,
    status,
    code: { text: p.nombre },
    subject: { reference: patRef },
    encounter: { reference: encRef },
    ...(p.ojo ? { bodySite: [{ text: p.ojo }] } : {}),
    ...(start ? { performedDateTime: start } : {}),
  }));
}

/** Recurso `Consent` (Ley N° 20.584 Arts. 14–16), o null si no se registró consentimiento. @param {Atencion} rec @param {string} patRef */
function buildConsentResource(rec, patRef) {
  const f = rec.f || {};
  const state = (f.consentimiento_estado || '').trim();
  const lines = consentLines(rec);
  if (!state && !lines.length) return null;
  const status = state === 'rechazado' ? 'rejected' : state === 'pendiente' ? 'draft' : 'active';
  return {
    resourceType: 'Consent',
    id: 'consent-1',
    status,
    scope: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/consentscope', code: 'treatment', display: 'Treatment' }] },
    category: [{ text: 'Consentimiento / rechazo informado (Ley N° 20.584 Arts. 14–16)' }],
    patient: { reference: patRef },
    ...(isIsoDate(f.consentimiento_fecha) ? { dateTime: f.consentimiento_fecha } : {}),
    policyRule: { text: 'Ley N° 20.584 Arts. 14–16 · Chile' },
    provision: {
      type: state === 'rechazado' ? 'deny' : 'permit',
      ...(f.consentimiento_procedimiento ? { purpose: [{ display: f.consentimiento_procedimiento }] } : {}),
    },
    note: [{ text: [consentStateLabel(state), ...lines].filter(Boolean).join(' · ') }],
  };
}

/** Escapa texto para incluirlo en un bloque `div` XHTML de `Composition.section.text`. @param {string} s */
const xhtmlEscape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Recurso `Composition` (encabezado del documento clínico FHIR).
 * @param {{
 *   rec: Atencion,
 *   dateIso: string,
 *   patRef: string,
 *   pracRef: string,
 *   encRef: string,
 *   orgRef: string,
 *   conditions: {id: string}[],
 *   procedures: {id: string}[],
 *   consent: {id: string} | null,
 *   noteText: string,
 * }} o
 */
function buildCompositionResource({ rec, dateIso, patRef, pracRef, encRef, orgRef, conditions, procedures, consent, noteText }) {
  const status = isVoidedRecord(rec) ? 'entered-in-error' : isClosedRecord(rec) ? 'final' : 'preliminary';
  const addenda = recordAddenda(rec);
  const sections = [];
  if (conditions.length) {
    sections.push({
      title: 'Diagnósticos (CIE-10)',
      entry: conditions.map((c) => ({ reference: `urn:uuid:${c.id}` })),
    });
  }
  if (procedures.length) {
    sections.push({
      title: 'Procedimientos realizados',
      entry: procedures.map((p) => ({ reference: `urn:uuid:${p.id}` })),
    });
  }
  if (consent) {
    sections.push({ title: 'Consentimiento informado (Ley 20.584)', entry: [{ reference: `urn:uuid:${consent.id}` }] });
  }
  if (addenda.length) {
    sections.push({
      title: 'Adendas clínicas',
      text: {
        status: 'generated',
        div: `<div xmlns="http://www.w3.org/1999/xhtml"><pre>${xhtmlEscape(
          addenda.map((a) => `${a.autor ? `${a.autor}: ` : ''}${a.texto}`).join('\n'),
        )}</pre></div>`,
      },
    });
  }
  if (noteText) {
    sections.push({
      title: 'Resumen clínico estructurado (Eloísa)',
      text: { status: 'generated', div: `<div xmlns="http://www.w3.org/1999/xhtml"><pre>${xhtmlEscape(noteText)}</pre></div>` },
    });
  }
  return {
    resourceType: 'Composition',
    id: 'comp-1',
    status,
    type: { coding: [{ system: 'http://loinc.org', code: '11488-4', display: 'Consult note' }], text: `Atención ${ESPECIALIDAD.nombre}` },
    subject: { reference: patRef },
    encounter: { reference: encRef },
    date: dateIso,
    author: [{ reference: pracRef }],
    title: `Hoja de atención ${ESPECIALIDAD.nombre} — ${APP.establecimiento}`,
    custodian: { reference: orgRef },
    section: sections,
  };
}

/** Identificadores y referencias `urn:uuid:` base para un Bundle FHIR de atención. @param {Atencion} rec */
function bundleRefs(rec) {
  const patId = `pat-${fileSafe(rec.pacienteId || rec.id || '1', 32)}`;
  const pracId = 'prac-1';
  const orgId = 'org-hhr';
  const encId = `enc-${fileSafe(rec.id || '1', 32)}`;
  return {
    patId,
    pracId,
    orgId,
    encId,
    patRef: `urn:uuid:${patId}`,
    pracRef: `urn:uuid:${pracId}`,
    orgRef: `urn:uuid:${orgId}`,
    encRef: `urn:uuid:${encId}`,
  };
}

/**
 * Construye un Bundle HL7 FHIR R4 / Core-CL (`type: 'document'`) para una atención clínica.
 *
 * @param {Atencion} rec
 * @param {{
 *   patient?: Paciente | null,
 *   procs?: Procedimiento[],
 *   noteText?: string,
 *   catalog?: readonly {key: string, label: string, cie10?: string, cie10Desc?: string}[],
 *   now?: Date,
 * }} [opts]
 */
export function buildFhirBundle(rec, { patient = null, procs = [], noteText, catalog = DIAGNOSTICOS, now = new Date() } = {}) {
  const dateIso = now.toISOString();
  const refs = bundleRefs(rec);
  const patRes = buildPatientResource(rec, patient, refs.patId);
  const pracRes = buildPractitionerResource(rec, refs.pracId);
  const orgRes = buildOrganizationResource(refs.orgId);
  const encRes = buildEncounterResource(rec, refs.encId, refs.patRef, refs.pracRef, refs.orgRef);
  const conditions = buildConditionResources(rec, refs.patRef, refs.encRef, catalog);
  const procedures = buildProcedureResources(rec, procs, refs.patRef, refs.encRef);
  const consent = buildConsentResource(rec, refs.patRef);
  const compRes = buildCompositionResource({
    rec,
    dateIso,
    patRef: refs.patRef,
    pracRef: refs.pracRef,
    encRef: refs.encRef,
    orgRef: refs.orgRef,
    conditions,
    procedures,
    consent,
    noteText: noteText ?? buildNote(rec, procs),
  });
  const resources = [compRes, patRes, pracRes, orgRes, encRes, ...conditions, ...procedures, ...(consent ? [consent] : [])];
  return {
    resourceType: 'Bundle',
    id: `bundle-${fileSafe(rec.id || 'atencion', 32)}`,
    meta: {
      profile: [`${CL_CORE}/DocumentoCl`],
      lastUpdated: dateIso,
      tag: [{ system: `${HHR_SYSTEM}:version`, code: APP.version, display: `${ESPECIALIDAD.nombre} v${APP.version}` }],
    },
    identifier: { system: `${HHR_SYSTEM}:bundle`, value: rec.id || `tmp-${now.getTime()}` },
    type: 'document',
    timestamp: dateIso,
    entry: resources.map((resource) => ({ fullUrl: `urn:uuid:${resource.id}`, resource })),
  };
}

/**
 * Empaqueta todas las atenciones de un paciente como un Bundle FHIR `collection`
 * (para portabilidad en el expediente íntegro `02_fhir_core_cl.json`).
 *
 * @param {{patient: Paciente, records: Atencion[], procs?: Procedimiento[], now?: Date}} o
 */
export function buildPatientFhirCollection({ patient, records, procs = [], now = new Date() }) {
  const dateIso = now.toISOString();
  const docs = records.map((rec) => buildFhirBundle(rec, { patient, procs, now }));
  return {
    resourceType: 'Bundle',
    id: `exp-fhir-${fileSafe(patient.id || 'paciente', 32)}`,
    meta: { lastUpdated: dateIso },
    type: 'collection',
    timestamp: dateIso,
    total: docs.length,
    entry: docs.map((doc) => ({ fullUrl: `urn:uuid:${doc.id}`, resource: doc })),
  };
}

/** Nombre de archivo JSON normalizado para la descarga FHIR Core-CL de una atención. @param {Atencion} rec */
export function fhirFileName(rec) {
  const f = rec.f || {};
  const fecha = isIsoDate(f.fecha_atencion) ? f.fecha_atencion : todayIso();
  const who = rutKey(f.paciente_rut) || fileSafe(f.paciente_nombre || 'paciente', 24);
  return `fhir_corecl_${fecha}_${who}.json`;
}
