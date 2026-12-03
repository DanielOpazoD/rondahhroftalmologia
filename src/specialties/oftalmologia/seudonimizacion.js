/**
 * Exportación seudonimizada de atenciones, para análisis externo (por ejemplo, con IA).
 *
 * Qué hace:
 *  1. Reemplaza al paciente por un CÓDIGO estable `P-XXXXXXXX`, calculado con
 *     HMAC-SHA256(clave secreta del equipo, RUT o nombre). El mismo paciente
 *     recibe siempre el mismo código, pero el código no permite volver al RUT
 *     sin la clave ni la tabla de correspondencia.
 *  2. Elimina nombre, RUT, teléfono y datos del médico (que pasa a `M-XXXXXX`).
 *  3. Generaliza fecha (mes / día relativo / omitir) y edad (rango de 5 años).
 *  4. Limpia los textos libres: RUT, teléfonos, correos, fechas y los nombres
 *     del paciente y del médico se reemplazan por marcadores ([RUT], [NOMBRE]…).
 *  5. Revisa la salida buscando identificadores que se hayan escapado.
 *
 * Importante: esto es SEUDONIMIZACIÓN, no anonimización absoluta. Con la tabla
 * de correspondencia se puede reidentificar; guardarla separada de los datos.
 * Ver docs/ANONIMIZACION.md.
 */
import { SEXOS, APP } from '../../config/catalogs.js';
import { DIAGNOSTICOS, ANTECEDENTES, SOLICITADOS } from './config.js';
import { normalizeText, rutKey, fmtDateTime } from '../../core/format.js';
import { patientKey } from '../../core/record.js';
import {
  pseudonym,
  scrubText,
  generalizeAge,
  generalizeDate,
  countAttention,
  trimmed,
  ANON_DEFAULTS,
  ANON_OPTIONS,
} from '../../core/pseudonym.js';
import { proceduresDone, pioFor } from './clinica.js';
import { ageOf } from './estadistica.js';
import { STYLE } from '../../lib/xlsx.js';

/** @import { Atencion } from '../../domain' */
/** @import { FilaCorrespondencia } from '../../core/pseudonym.js' */
/** @import { Hoja } from '../../lib/xlsx.js' */
/** @import { ProcDef } from './config.js' */

/** Campo de fecha de la salida: depende de la opción `fechas` (ninguno si se omite). @typedef {'mes' | 'dia_relativo' | 'fecha'} CampoFecha */

/** @type {Record<string, CampoFecha | null>} */
const DATE_FIELD = { mes: 'mes', relativa: 'dia_relativo', exacta: 'fecha', omitir: null };

/** Examen de un ojo en la salida. @typedef {{av?: string, avcc?: string, pio?: string, hallazgos?: string}} OjoSeudonimizado */

/**
 * Procedimiento realizado en la salida.
 * @typedef {{procedimiento: string, ojo: 'OD' | 'OI' | 'AO', pio_od?: string, pio_oi?: string, descripcion_od?: string, descripcion_oi?: string}} ProcSeudonimizado
 */

/**
 * Atención seudonimizada: sin nombre, RUT ni teléfono. Los campos vacíos se
 * omiten (ver compact); las listas quedan aunque estén vacías.
 * @typedef {{
 *   codigo_paciente: string, codigo_atencion: string, base_codigo: 'rut' | 'nombre' | 'id',
 *   operativo?: string, mes?: string | number, dia_relativo?: string | number, fecha?: string | number,
 *   edad?: string | number, sexo?: string, antecedentes: string[],
 *   antecedente_cirugia_detalle?: string, antecedentes_otros?: string, motivo_consulta?: string,
 *   examen?: {od?: OjoSeudonimizado, oi?: OjoSeudonimizado, observaciones?: string},
 *   procedimientos_realizados: ProcSeudonimizado[], procedimientos_solicitados: string[],
 *   test_schirmer_detalle?: string, procedimientos_solicitados_otros?: string,
 *   diagnosticos: string[], catarata_ojo?: 'OD' | 'OI' | 'AO', diagnosticos_otros?: string,
 *   ges?: string, interconsulta?: string, receta?: string, otras_acciones?: string,
 *   plan?: string, seguimiento?: string, alta?: string, codigo_medico?: string,
 * }} AtencionSeudonimizada
 */

/** Opciones con que se generó la exportación (ver ANON_OPTIONS). @typedef {{fechas: string, edad: string, texto: string}} OpcionesSeudonimizacion */

/**
 * @typedef {{registros: AtencionSeudonimizada[], correspondencia: FilaCorrespondencia[], opciones: OpcionesSeudonimizacion, primeraFecha: string | null}} ResultadoSeudonimizacion
 */

/* ------------------------------------------------------- transformación */

/**
 * Seudonimiza un conjunto de atenciones.
 * @param {Atencion[]} records
 * @param {ProcDef[]} procs
 * @param {{secret: string, fechas?: string, edad?: string, texto?: string}} options
 * @returns {ResultadoSeudonimizacion}
 */
export function anonymizeRecords(records, procs, options) {
  const opt = { ...ANON_DEFAULTS, ...options };
  const { secret } = opt;
  const dates = records
    .map((r) => r.f?.fecha_atencion)
    .filter(Boolean)
    .sort();
  const firstDate = dates[0] || null;
  /** @type {Map<string, FilaCorrespondencia>} */
  const correspondencia = new Map();

  const registros = records.map((r) => {
    const f = r.f || {};
    const pk = patientKey(r);
    const codigo = pseudonym(secret, pk.key, 'P');
    const medicoKey = rutKey(f.medico_rut) || normalizeText(f.medico_nombre);
    const names = [f.paciente_nombre, f.paciente_nombre_social, f.consentimiento_representante, f.medico_nombre].filter(Boolean);
    /** @param {string | undefined} v */
    const txt = (v) => (opt.texto === 'excluir' ? undefined : scrubText((v || '').trim(), { names }) || undefined);

    countAttention(correspondencia, codigo, f, pk.basis);

    /** @param {'od' | 'oi'} e */
    const eye = (e) =>
      compact({
        av: trimmed(f[`${e}_av`]),
        avcc: trimmed(f[`${e}_avcc`]),
        pio: pioFor(r, e, procs) || undefined,
        hallazgos: txt(f[`${e}_hallazgos`]),
      });

    /** @type {AtencionSeudonimizada} */
    const out = {
      codigo_paciente: codigo,
      codigo_atencion: pseudonym(secret, 'atencion:' + r.id, 'A'),
      base_codigo: pk.basis,
      operativo: trimmed(f.operativo),
      edad: generalizeAge(ageOf(r), opt.edad),
      sexo: SEXOS.find((s) => s.key === f.paciente_sexo)?.label || '',
      antecedentes: ANTECEDENTES.filter((d) => r.checks?.[d.key]).map((d) => d.label),
      antecedente_cirugia_detalle: txt(f.antecedente_cirugia_detalle),
      antecedentes_otros: txt(f.antecedentes_otros),
      motivo_consulta: txt(f.motivo_consulta),
      examen: compact({ od: eye('od'), oi: eye('oi'), observaciones: txt(f.examen_obs) }),
      procedimientos_realizados: proceduresDone(r, procs).map((p) =>
        compact({
          procedimiento: p.nombre,
          ojo: p.ojo,
          pio_od: p.pioOd || undefined,
          pio_oi: p.pioOi || undefined,
          descripcion_od: txt(p.descOd),
          descripcion_oi: txt(p.descOi),
        }),
      ),
      procedimientos_solicitados: SOLICITADOS.filter((d) => r.checks?.[d.key]).map((d) => d.label),
      test_schirmer_detalle: trimmed(f.test_schirmer_detalle),
      procedimientos_solicitados_otros: txt(f.procedimientos_otros),
      diagnosticos: DIAGNOSTICOS.filter((d) => r.checks?.[d.key]).map((d) => d.label),
      catarata_ojo: r.checks?.diagnostico_catarata ? r.cat || undefined : undefined,
      diagnosticos_otros: txt(f.diagnosticos_otros),
      ges: txt(f.ges),
      interconsulta: txt(f.interconsulta),
      receta: txt(f.receta),
      otras_acciones: txt(f.diagnosticos_acciones_otros),
      plan: txt(f.plan),
      seguimiento: txt(f.seguimiento),
      alta: txt(f.alta),
      codigo_medico: medicoKey ? pseudonym(secret, 'medico:' + medicoKey, 'M', 6) : undefined,
    };
    const dateField = DATE_FIELD[opt.fechas];
    if (dateField) out[dateField] = generalizeDate(f.fecha_atencion, opt.fechas, firstDate);
    return compact(out);
  });

  return {
    registros,
    correspondencia: [...correspondencia.values()],
    opciones: { fechas: opt.fechas, edad: opt.edad, texto: opt.texto },
    primeraFecha: firstDate,
  };
}

/**
 * Quita claves con undefined / '' / objetos vacíos (deja arrays vacíos: informan "ninguno").
 * @template {Record<string, unknown>} T
 * @param {T} obj
 * @returns {T}
 */
function compact(obj) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === '' || (v && typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length)) delete obj[k];
  }
  return obj;
}

/* --------------------------------------------------- verificación de fugas */

/** Diccionario de variables, incluido en el JSON y en el Excel. @type {[string, string][]} */
export const DICCIONARIO = [
  ['codigo_paciente', 'Código seudónimo estable del paciente (HMAC-SHA256 de RUT o nombre con clave del equipo).'],
  ['codigo_atencion', 'Código seudónimo de la atención.'],
  ['base_codigo', "Con qué se generó el código: 'rut' (más confiable) o 'nombre'."],
  ['operativo', 'Nombre del operativo o ronda.'],
  ['mes / dia_relativo / fecha', 'Fecha de atención generalizada según la opción elegida.'],
  ['edad', 'Edad en años o rango de 5 años; 90+ agrupado.'],
  ['sexo', 'Femenino / Masculino / Otro o no informa.'],
  ['antecedentes', `Lista marcada de: ${ANTECEDENTES.map((d) => d.label).join(', ')}.`],
  ['motivo_consulta', 'Texto libre limpio de identificadores.'],
  [
    'examen.od / examen.oi',
    'Por ojo: av (agudeza visual), avcc (agudeza visual con corrección), pio (mmHg; "Apl"/"Neu" = tonómetro), hallazgos.',
  ],
  ['procedimientos_realizados', 'Lista de {procedimiento, ojo (OD/OI/AO), pio_od, pio_oi}.'],
  ['procedimientos_solicitados', `Lista marcada de: ${SOLICITADOS.map((d) => d.label).join(', ')}.`],
  ['diagnosticos', `Lista marcada de: ${DIAGNOSTICOS.map((d) => d.label).join(', ')}.`],
  ['catarata_ojo', 'Lateralidad de la catarata (OD/OI/AO).'],
  ['ges, interconsulta, receta, otras_acciones', 'Gestiones registradas (texto limpio).'],
  ['plan, seguimiento, alta', 'Plan e indicaciones (texto limpio).'],
  ['codigo_medico', 'Código seudónimo del médico tratante.'],
  ['[NOMBRE] [RUT] [NÚMERO] [FECHA] [EMAIL]', 'Marcadores que reemplazan identificadores encontrados en textos libres.'],
];

/**
 * Documento JSON listo para compartir con una herramienta de análisis.
 * @param {ResultadoSeudonimizacion} result
 */
export function anonymizedJson(result, now = new Date()) {
  return {
    descripcion:
      'Atenciones oftalmológicas seudonimizadas (rondas y operativos). Sin nombres, RUT ni teléfonos. ' +
      'Cada paciente se identifica por codigo_paciente; varias atenciones del mismo paciente comparten el código.',
    origen: `${APP.nombre} — ${APP.establecimiento}`,
    version_app: APP.version,
    generado: now.toISOString(),
    opciones: result.opciones,
    n_atenciones: result.registros.length,
    n_pacientes: result.correspondencia.length,
    diccionario: Object.fromEntries(DICCIONARIO),
    atenciones: result.registros,
  };
}

/**
 * Una columna de la hoja ancha: encabezado y valor, definidos juntos (no se pueden desalinear).
 * @typedef {{h: string, v: (r: AtencionSeudonimizada) => unknown}} Columna
 */

const EYES = /** @type {const} */ (['od', 'oi']);

/**
 * Columnas de la hoja «Atenciones» (una fila por atención). Las de fecha y de
 * texto libre dependen de las opciones de seudonimización.
 * @param {{procNames: string[], dateHeader: string | null, dateKey: CampoFecha | null, withText: boolean}} o
 * @returns {Columna[]}
 */
function wideColumns({ procNames, dateHeader, dateKey, withText }) {
  /** @param {string} h @param {(r: AtencionSeudonimizada) => unknown} v @returns {Columna} */
  const col = (h, v) => ({ h, v });
  /** @param {string} h @param {(r: AtencionSeudonimizada) => string | undefined | null} v */
  const text = (h, v) => col(h, (r) => v(r) || '');
  /** @param {string[]} list @param {string} label */
  const flag = (list, label) => (list.includes(label) ? 1 : 0);
  /** @param {'od' | 'oi'} side @param {'av' | 'avcc' | 'pio' | 'hallazgos'} k @param {string} label */
  const exam = (side, k, label) => text(`${label} ${side.toUpperCase()}`, (r) => r.examen?.[side]?.[k]);
  return [
    col('Código paciente', (r) => r.codigo_paciente),
    col('Código atención', (r) => r.codigo_atencion),
    text('Operativo', (r) => r.operativo),
    ...(dateHeader && dateKey ? [col(dateHeader, (r) => r[dateKey] ?? '')] : []),
    col('Edad', (r) => r.edad ?? ''),
    text('Sexo', (r) => r.sexo),
    ...ANTECEDENTES.map((d) => col('Ant ' + d.label, (r) => flag(r.antecedentes, d.label))),
    ...(withText ? [text('Motivo de consulta', (r) => r.motivo_consulta)] : []),
    ...EYES.flatMap((side) => [exam(side, 'av', 'AV'), exam(side, 'avcc', 'AVcc'), exam(side, 'pio', 'PIO')]),
    ...(withText ? [exam('od', 'hallazgos', 'Hallazgos'), exam('oi', 'hallazgos', 'Hallazgos')] : []),
    ...procNames.map((n) => text(n, (r) => r.procedimientos_realizados.find((p) => p.procedimiento === n)?.ojo)),
    col('N° procedimientos', (r) => r.procedimientos_realizados.length),
    ...SOLICITADOS.map((d) => col('Sol ' + d.label, (r) => flag(r.procedimientos_solicitados, d.label))),
    ...DIAGNOSTICOS.map((d) => col('Dx ' + d.label, (r) => flag(r.diagnosticos, d.label))),
    text('Catarata ojo', (r) => r.catarata_ojo),
    ...(withText
      ? [
          text('Otros diagnósticos', (r) => r.diagnosticos_otros),
          text('GES', (r) => r.ges),
          text('IC', (r) => r.interconsulta),
          text('Receta', (r) => r.receta),
          text('Plan', (r) => r.plan),
          text('Seguimiento', (r) => r.seguimiento),
          text('Alta', (r) => r.alta),
        ]
      : []),
    text('Código médico', (r) => r.codigo_medico),
  ];
}

/**
 * Hoja «Prestaciones»: una fila por procedimiento realizado.
 * @param {AtencionSeudonimizada[]} regs
 * @param {string | null} dateHeader título de la columna de fecha (null: sin fecha)
 * @param {CampoFecha | null} dateKey campo de fecha de la salida
 * @returns {unknown[][]}
 */
function prestacionesRows(regs, dateHeader, dateKey) {
  /** @type {unknown[][]} */
  const prest = [
    ['Código paciente', 'Código atención', ...(dateHeader ? [dateHeader] : []), 'Edad', 'Sexo', 'Procedimiento', 'Ojo', 'PIO OD', 'PIO OI'],
  ];
  for (const r of regs) {
    for (const p of r.procedimientos_realizados) {
      prest.push([
        r.codigo_paciente,
        r.codigo_atencion,
        ...(dateKey ? [r[dateKey] ?? ''] : []),
        r.edad ?? '',
        r.sexo || '',
        p.procedimiento,
        p.ojo,
        p.pio_od || '',
        p.pio_oi || '',
      ]);
    }
  }
  return prest;
}

/**
 * Descripción de la opción elegida ('' si no se reconoce).
 * @param {keyof typeof ANON_OPTIONS} kind
 * @param {string} value
 */
const optionLabel = (kind, value) => ANON_OPTIONS[kind].find((o) => o[0] === value)?.[1] || '';

/**
 * Hojas Excel con los datos seudonimizados (formato ancho + prestaciones + diccionario).
 * @param {ResultadoSeudonimizacion} result
 * @param {ProcDef[]} procs
 * @returns {Hoja[]}
 */
export function anonymizedSheets(result, procs, now = new Date()) {
  const regs = result.registros;
  const dateHeader = /** @type {Record<string, string | null>} */ ({ mes: 'Mes', relativa: 'Día relativo', exacta: 'Fecha', omitir: null })[
    result.opciones.fechas
  ];
  const dateKey = DATE_FIELD[result.opciones.fechas];
  const procNames = [
    ...new Set([...procs.map((p) => p.n), ...regs.flatMap((r) => r.procedimientos_realizados.map((p) => p.procedimiento))]),
  ];
  const withText = result.opciones.texto !== 'excluir';
  const cols = wideColumns({ procNames, dateHeader, dateKey, withText });
  const header = cols.map((c) => c.h);
  const rows = regs.map((r) => cols.map((c) => c.v(r)));

  const prest = prestacionesRows(regs, dateHeader, dateKey);

  const info = [
    [{ v: 'Datos seudonimizados — ' + APP.establecimiento, s: STYLE.bold }],
    ['Generado', fmtDateTime(now)],
    ['Atenciones', regs.length],
    ['Pacientes (códigos distintos)', result.correspondencia.length],
    ['Fechas', optionLabel('fechas', result.opciones.fechas)],
    ['Edad', optionLabel('edad', result.opciones.edad)],
    ['Textos libres', optionLabel('texto', result.opciones.texto)],
    [],
    [{ v: 'Advertencia', s: STYLE.bold }],
    ['Los textos libres se limpian automáticamente, pero conviene revisarlos antes de compartir.'],
    ['Sin la tabla de correspondencia (archivo aparte, confidencial) los códigos no permiten identificar pacientes.'],
    [],
    [
      { v: 'Variable', s: STYLE.bold },
      { v: 'Descripción', s: STYLE.bold },
    ],
    ...DICCIONARIO,
  ];

  return [
    { name: 'Datos', header: true, rows: [header, ...rows] },
    { name: 'Prestaciones', header: true, rows: prest },
    { name: 'Info y diccionario', rows: info, widths: [40, 100] },
  ];
}
