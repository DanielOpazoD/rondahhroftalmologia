/**
 * Diálogos de la pestaña Pacientes:
 *  - Ingresar paciente (`#patDlg`): crea solo la ficha o la deja «Por atender» en un operativo/fecha.
 *  - Nueva atención (`#newAttDlg`): elige operativo (o crea uno nuevo) y fecha, y abre Atención.
 */
import { formatRut, isIsoDate, todayIso, ageAt, fmtDate } from '../core/format.js';
import { resolvePatientId, attentionsOf, patientLabel, DS41_PATIENT_FIELDS } from '../core/patient.js';
import { DOC_TIPOS, PREVISIONES, PUEBLOS_ORIGINARIOS } from '../config/catalogs.js';
import { makeOperativo } from '../core/catalog.js';
import { clock } from '../core/clock.js';
import { NAME_PARTS, refreshNames } from '../core/names.js';
import { initSexSelector, renderSexSelector } from './patientFields.js';
import { $ } from './dom.js';
import { updateRutMark } from './rut.js';
import { html, setHtml } from './html.js';

const NEW_OP = '__nuevo';

const FIELDS = {
  ing_rut: 'paciente_rut',
  ing_nombre: 'paciente_nombre',
  ...Object.fromEntries(NAME_PARTS.map((k) => ['ing_' + k, 'paciente_' + k])),
  ing_fnac: 'paciente_fnac',
  ing_fono: 'paciente_fono',
  ...Object.fromEntries(DS41_PATIENT_FIELDS.map((k) => [k.replace(/^paciente_/, 'ing_'), k])),
};

/** @typedef {import('./context.js').AppContext} AppContext */

/** @param {string} id */
const fieldOf = (id) => /** @type {HTMLInputElement} */ ($('#' + id));

/** @type {((pacienteId: string) => void) | null} */
let onPatientSaved = null;
/** @type {string | null} */
let pendingNewAttPatient = null;

/**
 * Rellena un selector de operativo con «Sin operativo», el catálogo actual y «+ Nuevo operativo…».
 * @param {HTMLSelectElement} sel
 * @param {import('../domain').Operativo[]} operativos
 * @param {string} selected
 */
function populateOpSelect(sel, operativos, selected) {
  const names = operativos.map((o) => o.nombre);
  setHtml(
    sel,
    html`<option value="">Sin operativo</option>${names.map((n) => html`<option value="${n}">${n}</option>`)}<option value="${NEW_OP}">＋ Nuevo operativo…</option>`,
  );
  sel.value = names.includes(selected) ? selected : '';
}

/**
 * Resuelve la elección de operativo de un diálogo; si eligió «+ Nuevo operativo…»,
 * valida el nombre y lo guarda en el catálogo compartido.
 * @param {AppContext} ctx
 * @param {HTMLSelectElement} sel
 * @param {HTMLInputElement} newInput
 * @returns {{ok: true, operativo: string} | {ok: false, error: string}}
 */
function resolveOperativoChoice(ctx, sel, newInput) {
  if (sel.value !== NEW_OP) return { ok: true, operativo: sel.value };
  const nombre = newInput.value.trim();
  if (!nombre) return { ok: false, error: 'Escribe el nombre del nuevo operativo.' };
  const dup = ctx.operativos.find((x) => x.nombre.toLowerCase() === nombre.toLowerCase());
  if (dup) return { ok: false, error: 'Ya existe un operativo con ese nombre.' };
  const item = makeOperativo({ nombre, updated: clock.tick() });
  if (!item) return { ok: false, error: 'Escribe el nombre del nuevo operativo.' };
  const saved = ctx.saveCatalog('operativo', item);
  if (!saved) return { ok: false, error: 'No se pudo guardar el nuevo operativo.' };
  return { ok: true, operativo: saved.nombre };
}

/** @param {AppContext} ctx */
function renderSexo(ctx) {
  renderSexSelector($('#ingSexo'), ctx.intakeSexo);
}

function updateAge() {
  const fnac = $('#ing_fnac').value;
  const ref = $('#ingQueue').checked && isIsoDate($('#ingFecha').value) ? $('#ingFecha').value : todayIso();
  const age = isIsoDate(fnac) ? ageAt(fnac, ref) : null;
  $('#ing_edad').readOnly = isIsoDate(fnac);
  if (isIsoDate(fnac)) $('#ing_edad').value = age === null ? '' : String(age);
}

/** Completa los campos vacíos con la ficha existente del paciente (si la hay). @param {AppContext} ctx */
function fillFromRegistry(ctx) {
  const id = resolvePatientId({ paciente_rut: $('#ing_rut').value, paciente_nombre: $('#ing_nombre').value }, ctx.store.loadPatients());
  const p = id && ctx.store.getPatient(id);
  if (!p) {
    $('#ingHint').textContent = id && $('#ing_rut').value.trim() ? 'Paciente nuevo.' : '';
    return;
  }
  ctx.intakePatientId = p.id;
  for (const [el, key] of Object.entries(FIELDS)) {
    const input = fieldOf(el);
    if (!input.value.trim() && p.f[key]) input.value = p.f[key];
  }
  if (!ctx.intakeSexo && p.f.paciente_sexo) {
    ctx.intakeSexo = p.f.paciente_sexo;
    renderSexo(ctx);
  }
  updateAge();
  updateRutMark($('#ing_rut'));
  const prev = attentionsOf(ctx.records, id);
  $('#ingHint').textContent =
    `Paciente ya registrado · ${prev.length} ${prev.length === 1 ? 'atención' : 'atenciones'} en ${ctx.especialidadNombre}${prev[0] ? ` (última: ${fmtDate(prev[0].f.fecha_atencion)})` : ''}.`;
}

/** Limpia los campos del paciente dentro de `#patDlg` (conserva operativo/fecha si se pide). @param {AppContext} ctx */
function clearPatientFields(ctx) {
  ctx.intakePatientId = null;
  for (const id of [...Object.keys(FIELDS), 'ing_edad']) fieldOf(id).value = '';
  $('#ing_edad').readOnly = false;
  ctx.intakeSexo = '';
  renderSexo(ctx);
  updateRutMark($('#ing_rut'));
  $('#ingHint').textContent = '';
  $('#patDlgErr').textContent = '';
}

function collectPatientForm(/** @type {AppContext} */ ctx) {
  const docTipo = $('#ing_doc_tipo').value;
  return {
    paciente_rut: $('#ing_rut').value.trim()
      ? !docTipo || docTipo === 'rut'
        ? formatRut($('#ing_rut').value)
        : $('#ing_rut').value.trim()
      : '',
    paciente_nombre: $('#ing_nombre').value.trim(),
    ...($('#ing_nombres').value || $('#ing_apellido_paterno').value || $('#ing_apellido_materno').value
      ? Object.fromEntries(NAME_PARTS.map((k) => ['paciente_' + k, $(`#ing_${k}`).value.trim()]))
      : {}),
    paciente_fnac: $('#ing_fnac').value,
    paciente_edad: $('#ing_edad').value.trim(),
    paciente_sexo: ctx.intakeSexo,
    paciente_fono: $('#ing_fono').value.trim(),
    ...Object.fromEntries(
      DS41_PATIENT_FIELDS.map((k) => {
        const val = fieldOf(k.replace(/^paciente_/, 'ing_')).value.trim();
        return [k, k === 'paciente_doc_tipo' && val === 'rut' ? '' : val];
      }),
    ),
  };
}

/** Sincroniza visibilidad de fecha y campo de nuevo operativo dentro de `#patDlg`. */
function syncIntakeOpUi() {
  const isNew = $('#ingOp').value === NEW_OP;
  $('#ingOpNewWrap').hidden = !isNew;
  $('#ingFechaWrap').hidden = !$('#ingQueue').checked;
  updateAge();
}

/**
 * Completa el flujo tras guardar un paciente en `#patDlg`: prepara el siguiente o cierra y muestra la ficha.
 * @param {AppContext} ctx
 * @param {{pacienteId?: string}} result
 * @param {string} operativo
 * @param {boolean} keepOpen
 */
function finishPatientSave(ctx, result, operativo, keepOpen) {
  if (keepOpen) {
    clearPatientFields(ctx);
    populateOpSelect($('#ingOp'), ctx.operativos, operativo);
    $('#ingOpNew').value = '';
    syncIntakeOpUi();
    $('#ing_rut').focus();
    return;
  }
  const dlg = $('#patDlg');
  if (dlg.open) dlg.close();
  if (result.pacienteId) onPatientSaved?.(result.pacienteId);
}

/**
 * Valida los campos de `#patDlg` y resuelve el operativo elegido.
 * @param {AppContext} ctx
 * @param {Record<string, string>} data
 * @returns {{ok: true, createAttention: boolean, fecha: string, operativo: string} | {ok: false, error: string}}
 */
function validatePatientDialog(ctx, data) {
  if (!data.paciente_nombre && !data.paciente_rut) return { ok: false, error: 'Escribe al menos el nombre o el RUT.' };
  if (!resolvePatientId(data, ctx.store.loadPatients(), ctx.intakePatientId ?? undefined)) {
    return { ok: false, error: 'Escribe el nombre o un RUT completo.' };
  }
  const opChoice = resolveOperativoChoice(ctx, $('#ingOp'), $('#ingOpNew'));
  if (!opChoice.ok) return opChoice;
  const createAttention = $('#ingQueue').checked || Boolean(opChoice.operativo);
  const fecha = $('#ingFecha').value || todayIso();
  if (createAttention && !isIsoDate(fecha)) return { ok: false, error: 'Indica una fecha de atención válida.' };
  return { ok: true, createAttention, fecha, operativo: opChoice.operativo };
}

/**
 * Guarda desde `#patDlg`. `keepOpen`: limpia los datos del paciente para ingresar otro seguido.
 * @param {AppContext} ctx
 * @param {boolean} keepOpen
 */
async function submitPatientDialog(ctx, keepOpen) {
  $('#patDlgErr').textContent = '';
  const data = collectPatientForm(ctx);
  const v = validatePatientDialog(ctx, data);
  if (!v.ok) {
    $('#patDlgErr').textContent = v.error;
    return;
  }
  if (!keepOpen && $('#patDlg').open) $('#patDlg').close();
  const result = await ctx.registerPatient(data, {
    createAttention: v.createAttention,
    fecha: v.fecha,
    operativo: v.operativo,
    pacienteId: ctx.intakePatientId ?? undefined,
  });
  if (result.ok) finishPatientSave(ctx, result, v.operativo, keepOpen);
}

/** Envía `#newAttDlg`: crea operativo si corresponde y abre la nueva atención en Atención. @param {AppContext} ctx */
async function submitNewAttention(ctx) {
  if (!pendingNewAttPatient) return;
  $('#naErr').textContent = '';
  const opChoice = resolveOperativoChoice(ctx, $('#naOp'), $('#naOpNew'));
  if (!opChoice.ok) {
    $('#naErr').textContent = opChoice.error;
    return;
  }
  const fecha = $('#naFecha').value || todayIso();
  if (!isIsoDate(fecha)) {
    $('#naErr').textContent = 'Indica una fecha de atención válida.';
    return;
  }
  const pacienteId = pendingNewAttPatient;
  pendingNewAttPatient = null;
  const dlg = $('#newAttDlg');
  if (dlg.open) dlg.close();
  await ctx.newAttentionFor(pacienteId, { operativo: opChoice.operativo, fecha });
}

/** Rellena los selectores DS 41 / pertinencia cultural dentro de `#patDlg`. */
function populateIntakeCatalogs() {
  const fill = (/** @type {HTMLSelectElement} */ sel, /** @type {readonly {key: string, label: string}[]} */ items, emptyLabel = '—') =>
    setHtml(sel, html`<option value="">${emptyLabel}</option>${items.map((x) => html`<option value="${x.key}">${x.label}</option>`)}`);
  fill($('#ing_doc_tipo'), DOC_TIPOS, 'RUT (predeterminado)');
  fill($('#ing_prevision'), PREVISIONES);
  fill($('#ing_pueblo_originario'), PUEBLOS_ORIGINARIOS);
}

/** Enlaza una vez los eventos de `#patDlg` y `#newAttDlg`. @param {AppContext} ctx */
export function initPatientDialogs(ctx) {
  ctx.intakeSexo = '';
  ctx.intakePatientId = null;
  populateIntakeCatalogs();

  const updateName = () => {
    ctx.intakePatientId = null;
    const f = Object.fromEntries(NAME_PARTS.map((k) => ['paciente_' + k, $(`#ing_${k}`).value]));
    refreshNames(f);
    $('#ing_nombre').value = f.paciente_nombre;
  };
  for (const k of NAME_PARTS) {
    $(`#ing_${k}`).addEventListener('input', updateName);
    $(`#ing_${k}`).addEventListener('blur', () => !$('#ing_rut').value.trim() && fillFromRegistry(ctx));
  }
  $('#ing_rut').addEventListener('input', () => {
    ctx.intakePatientId = null;
  });
  $('#ing_rut').addEventListener('blur', () => {
    const el = $('#ing_rut');
    const docTipo = $('#ing_doc_tipo').value;
    if (el.value.trim() && (!docTipo || docTipo === 'rut')) el.value = formatRut(el.value);
    updateRutMark(el);
    fillFromRegistry(ctx);
  });
  $('#ing_fnac').addEventListener('input', updateAge);
  $('#ingFecha').addEventListener('change', updateAge);

  initSexSelector(
    $('#ingSexo'),
    () => ctx.intakeSexo,
    (v) => {
      ctx.intakeSexo = v;
      renderSexo(ctx);
    },
  );

  $('#ingOp').addEventListener('change', () => {
    const v = $('#ingOp').value;
    $('#ingQueue').checked = Boolean(v);
    syncIntakeOpUi();
    if (v === NEW_OP) $('#ingOpNew').focus();
  });
  $('#ingQueue').addEventListener('change', () => {
    if (!$('#ingQueue').checked && $('#ingOp').value) {
      $('#ingOp').value = '';
      $('#ingOpNew').value = '';
    }
    syncIntakeOpUi();
  });

  $('#ingAdd').addEventListener('click', () => void submitPatientDialog(ctx, false));
  $('#ingAddMore').addEventListener('click', () => void submitPatientDialog(ctx, true));
  $('#patDlgCancel').addEventListener('click', () => $('#patDlg').close());
  $('#patDlg').addEventListener('keydown', (/** @type {KeyboardEvent} */ e) => {
    const tag = /** @type {HTMLElement} */ (e.target).tagName;
    if (e.key === 'Enter' && (tag === 'INPUT' || tag === 'SELECT')) {
      e.preventDefault();
      void submitPatientDialog(ctx, false);
    }
  });

  $('#naOp').addEventListener('change', () => {
    const isNew = $('#naOp').value === NEW_OP;
    $('#naOpNewWrap').hidden = !isNew;
    if (isNew) $('#naOpNew').focus();
  });
  $('#naOk').addEventListener('click', () => void submitNewAttention(ctx));
  $('#naCancel').addEventListener('click', () => $('#newAttDlg').close());
  $('#newAttDlg').addEventListener('keydown', (/** @type {KeyboardEvent} */ e) => {
    const tag = /** @type {HTMLElement} */ (e.target).tagName;
    if (e.key === 'Enter' && (tag === 'INPUT' || tag === 'SELECT')) {
      e.preventDefault();
      void submitNewAttention(ctx);
    }
  });
}

/**
 * Abre el diálogo «Ingresar paciente». Si Pacientes está filtrado por un operativo,
 * lo preselecciona y marca «Por atender»; si no, parte como solo crear ficha.
 * @param {AppContext} ctx
 * @param {{onSaved?: (pacienteId: string) => void}} [o]
 */
export function openPatientDialog(ctx, { onSaved } = {}) {
  onPatientSaved = onSaved || null;
  clearPatientFields(ctx);
  const activeOp = $('#regOp').value;
  populateOpSelect($('#ingOp'), ctx.operativos, activeOp);
  $('#ingOpNew').value = '';
  $('#ingFecha').value = todayIso();
  $('#ingQueue').checked = Boolean(activeOp);
  syncIntakeOpUi();
  $('#patDlg').showModal();
  $('#ing_rut').focus();
}

/**
 * Abre el diálogo «Nueva atención» para el paciente indicado: permite elegir el
 * operativo (o crear uno nuevo) y la fecha antes de pasar a la pestaña Atención.
 * @param {AppContext} ctx
 * @param {string} pacienteId
 */
export function openNewAttentionDialog(ctx, pacienteId) {
  const p = ctx.store.getPatient(pacienteId);
  if (!p) return;
  pendingNewAttPatient = pacienteId;
  $('#naPatient').textContent = [patientLabel(p), p.f.paciente_rut].filter(Boolean).join(' · ');
  const activeOp = $('#regOp').value || ctx.store.loadMedico().op || '';
  populateOpSelect($('#naOp'), ctx.operativos, activeOp);
  $('#naOpNew').value = '';
  $('#naOpNewWrap').hidden = true;
  $('#naFecha').value = todayIso();
  $('#naErr').textContent = '';
  $('#newAttDlg').showModal();
  $('#naOp').focus();
}
