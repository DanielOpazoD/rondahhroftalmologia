/**
 * Copia íntegra del expediente del paciente (M-09 — Ley N° 20.584 Art. 13,
 * DS N° 41/2012 y Ley N° 21.719 Arts. 5 y 9: derechos de acceso y portabilidad).
 *
 * Empaqueta en un ZIP:
 *  - `00_indice_expediente.txt`: carátula cronológica legible (incluye atenciones vigentes y anuladas).
 *  - `01_expediente_portable.json`: datos estructurados portables (ficha, atenciones, bitácora y metadatos de adjuntos).
 *  - `atenciones/<archivo>.pdf`: PDF completo de cada atención (incluidas anuladas con sello [ANULADA]).
 *  - `adjuntos/<id>_<nombre>`: archivos adjuntos disponibles localmente en el equipo.
 */
import { APP, ESPECIALIDAD, SEXOS } from '../config/catalogs.js';
import { createZip } from '../lib/zip.js';
import { utf8 } from '../lib/sha256.js';
import { patientLabel } from './patient.js';
import { isVoidedRecord, isClosedRecord, isInEloisa } from './fields.js';
import { recordAddenda } from './lifecycle.js';
import { consentLines } from './consent.js';
import { buildPatientFhirCollection } from './fhir.js';
import { fmtDate, fmtDateTime, todayIso, fileSafe, rutKey } from './format.js';

/** @typedef {import('../domain').Paciente} Paciente */
/** @typedef {import('../domain').Atencion} Atencion */
/** @typedef {import('../domain').Adjunto} Adjunto */
/** @typedef {import('../domain').AuditDoc} AuditDoc */

/**
 * Nombre de archivo ZIP para la copia íntegra del expediente del paciente.
 * @param {Paciente} patient
 * @param {Date} [now]
 */
function dossierFileName(patient, now = new Date()) {
  const idPart = rutKey(patient.f?.paciente_rut) || fileSafe(patientLabel(patient), 24);
  return `expediente_${idPart}_${todayIso(now)}.zip`;
}

/**
 * Etiquetas de estado de una atención en la carátula del expediente.
 * @param {Atencion} r
 */
function attentionFlags(r) {
  return [
    isVoidedRecord(r) && `ANULADA${r.f?.anulada_motivo ? `: ${r.f.anulada_motivo}` : ''}`,
    isClosedRecord(r) && 'CERRADA',
    isInEloisa(r) && `EN ELOÍSA${r.f?.eloisa_folio ? ` (folio ${r.f.eloisa_folio})` : ''}`,
  ].filter(Boolean);
}

/** Líneas de identificación del titular para la carátula. @param {Paciente} patient */
function dossierPatientLines(patient) {
  const f = patient.f || {};
  const sexo = SEXOS.find((s) => s.key === f.paciente_sexo)?.label || '';
  /** @type {[string, string][]} */
  const base = [
    ['Nombre', patientLabel(patient)],
    ['RUT / Documento', f.paciente_rut || ''],
    ['Fecha de nacimiento', f.paciente_fnac ? fmtDate(f.paciente_fnac) : ''],
    ['Sexo registral', sexo],
    ['Teléfono', f.paciente_fono || ''],
  ];
  return base.filter(([, v]) => Boolean(v)).map(([k, v]) => `- ${k}: ${v}`);
}

/** Línea resumen de una atención en la carátula del expediente. @param {Atencion} r @param {string[]} files */
function dossierRecordLine(r, files) {
  const rf = r.f || {};
  const flags = attentionFlags(r);
  const addendaCount = recordAddenda(r).length;
  const when = [fmtDate(rf.fecha_atencion) || 'Sin fecha', rf.hora_atencion].filter(Boolean).join(' ');
  const parts = [
    when,
    rf.operativo || 'Sin operativo',
    rf.medico_nombre || 'Sin médico',
    flags.length ? `[${flags.join(' · ')}]` : '',
    addendaCount ? `${addendaCount} adenda(s)` : '',
    consentLines(r).length ? 'Con consentimiento informado' : '',
    files.length ? `Adjuntos: ${files.join(', ')}` : '',
  ].filter(Boolean);
  return `- ${r.id || 'sin_id'} | ${parts.join(' | ')}`;
}

/** Agrupa nombres de adjuntos por `atencionId`. @param {Adjunto[]} attachments */
function attachmentNamesByRecord(attachments) {
  /** @type {Map<string, string[]>} */
  const map = new Map();
  for (const a of attachments) {
    const list = map.get(a.atencionId) || [];
    list.push(a.nombre);
    map.set(a.atencionId, list);
  }
  return map;
}

/**
 * Carátula legible del expediente del paciente (`00_indice_expediente.txt`).
 * @param {{patient: Paciente, records: Atencion[], attachments?: Adjunto[], now?: Date}} o
 */
function buildDossierIndex({ patient, records, attachments = [], now = new Date() }) {
  const attByRec = attachmentNamesByRecord(attachments);
  const recordLines = records.length
    ? records.map((r) => dossierRecordLine(r, attByRec.get(r.id || '') || []))
    : ['- Sin atenciones registradas en esta especialidad.'];
  const lines = [
    'COPIA ÍNTEGRA DE EXPEDIENTE CLÍNICO — DERECHO DE ACCESO Y PORTABILIDAD',
    '======================================================================',
    'Marco normativo: Ley N° 20.584 Art. 13 · DS N° 41/2012 MINSAL · Ley N° 21.719 Arts. 5 y 9',
    `Establecimiento: ${APP.establecimiento}`,
    `Especialidad: ${ESPECIALIDAD.nombre} (v${APP.version})`,
    `Fecha de emisión: ${fmtDateTime(now)} (${now.toISOString()})`,
    '',
    'IDENTIFICACIÓN DEL TITULAR:',
    ...dossierPatientLines(patient),
    '',
    `ATENCIONES REGISTRADAS (${records.length}):`,
    ...recordLines,
    '',
    'CONTENIDO DEL PAQUETE:',
    '- 00_indice_expediente.txt: esta carátula cronológica.',
    '- 01_expediente_portable.json: datos estructurados portables (ficha, atenciones, bitácora y metadatos de adjuntos).',
    '- 02_fhir_core_cl.json: colección estructurada HL7 FHIR R4 / Core-CL con codificación CIE-10 (Ley N° 21.668).',
    '- atenciones/*.pdf: hojas clínicas en PDF de cada atención.',
    '- adjuntos/*: archivos adjuntos disponibles localmente en este equipo.',
  ];
  return lines.join('\n') + '\n';
}

/**
 * Documento JSON portable con los datos estructurados del titular (`01_expediente_portable.json`).
 * @param {{patient: Paciente, records: Atencion[], auditDocs?: Partial<AuditDoc>[], attachments?: Adjunto[], now?: Date}} o
 */
function buildDossierJson({ patient, records, auditDocs = [], attachments = [], now = new Date() }) {
  return {
    esquema: 'hhr-expediente-paciente-v1',
    marco_legal: 'Ley 20.584 Art. 13 / DS 41 / Ley 21.719 Arts. 5 y 9',
    establecimiento: APP.establecimiento,
    especialidad: ESPECIALIDAD.id,
    especialidad_nombre: ESPECIALIDAD.nombre,
    version_app: APP.version,
    generado: now.toISOString(),
    paciente: patient,
    atenciones: records,
    bitacora: auditDocs,
    adjuntos: attachments.map(({ id, atencionId, nombre, tipo, tamano, sha256, created }) => ({
      id,
      atencionId,
      nombre,
      tipo,
      tamano,
      sha256,
      created,
    })),
  };
}

/**
 * Nombre único dentro de una carpeta del ZIP (evita colisiones si hay dos archivos iguales).
 * @param {Set<string>} used
 * @param {string} name
 */
function uniquePath(used, name) {
  if (!used.has(name)) {
    used.add(name);
    return name;
  }
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let n = 2;
  while (used.has(`${base}_${n}${ext}`)) n++;
  const final = `${base}_${n}${ext}`;
  used.add(final);
  return final;
}

/** Agrega adjuntos disponibles al ZIP y cuenta incluidos vs faltantes. @param {Adjunto[]} attachments @param {Map<string, Uint8Array>} attachmentBytes @param {Set<string>} used @param {{name: string, data: Uint8Array}[]} files */
function appendAttachmentsToDossier(attachments, attachmentBytes, used, files) {
  let includedAttachments = 0;
  let missingAttachments = 0;
  for (const a of attachments) {
    const data = attachmentBytes.get(a.id);
    if (!data) {
      missingAttachments++;
      continue;
    }
    const dot = a.nombre.lastIndexOf('.');
    const ext = dot > 0 && a.nombre.length - dot <= 8 ? a.nombre.slice(dot) : '';
    const stem = fileSafe(dot > 0 ? a.nombre.slice(0, dot) : a.nombre, 40);
    files.push({ name: uniquePath(used, `adjuntos/${a.atencionId}_${stem}${ext}`), data });
    includedAttachments++;
  }
  return { includedAttachments, missingAttachments };
}

/**
 * Empaqueta la copia íntegra del expediente del paciente en un archivo ZIP.
 * @param {{
 *   patient: Paciente,
 *   records: Atencion[],
 *   procs?: import('../specialties/activa/config.js').ProcDef[],
 *   pdfs?: {name: string, bytes: Uint8Array}[],
 *   auditDocs?: Partial<AuditDoc>[],
 *   attachments?: Adjunto[],
 *   attachmentBytes?: Map<string, Uint8Array>,
 *   now?: Date,
 * }} o
 * @returns {{bytes: Uint8Array, fileName: string, includedAttachments: number, missingAttachments: number}}
 */
export function packPatientDossier({
  patient,
  records,
  procs = [],
  pdfs = [],
  auditDocs = [],
  attachments = [],
  attachmentBytes = new Map(),
  now = new Date(),
}) {
  /** @type {Set<string>} */
  const used = new Set();
  /** @type {{name: string, data: Uint8Array}[]} */
  const files = [
    { name: uniquePath(used, '00_indice_expediente.txt'), data: utf8(buildDossierIndex({ patient, records, attachments, now })) },
    {
      name: uniquePath(used, '01_expediente_portable.json'),
      data: utf8(JSON.stringify(buildDossierJson({ patient, records, auditDocs, attachments, now }), null, 2)),
    },
    {
      name: uniquePath(used, '02_fhir_core_cl.json'),
      data: utf8(JSON.stringify(buildPatientFhirCollection({ patient, records, procs, now }), null, 2)),
    },
  ];
  for (const pdf of pdfs) {
    files.push({ name: uniquePath(used, `atenciones/${pdf.name}`), data: pdf.bytes });
  }
  const { includedAttachments, missingAttachments } = appendAttachmentsToDossier(attachments, attachmentBytes, used, files);
  return {
    bytes: createZip(files, now),
    fileName: dossierFileName(patient, now),
    includedAttachments,
    missingAttachments,
  };
}
