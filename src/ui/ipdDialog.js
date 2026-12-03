/** IPD autocompletado y editable, con catálogo GES completo por área. */
import templateB64 from '../specialties/activa/ipdPlantilla.js';
import { GES_AREAS, GES_SUBGRUPOS } from '../config/gesCatalog.js';
import { IPD_HOSPITAL, ipdDefaults, validateIpd, buildIpdPdf, ipdFileName } from '../core/ipd.js';
import { NAME_PARTS, personName, hasNameParts } from '../core/names.js';
import { ageAt, isIsoDate } from '../core/format.js';
import { SEXOS } from '../config/catalogs.js';
import { html, setHtml } from './html.js';
import { base64ToBytes, required } from './dom.js';
import { openClinicalForm, clinicalInput } from './clinicalForm.js';
import { clinicalFormValues } from '../core/clinicalForms.js';

/**
 * @param {import('./context.js').AppContext} ctx
 * @param {import('../domain').Atencion} rec
 * @param {HTMLElement} anchor botón que recupera el foco al cerrar
 * @returns {Promise<void>}
 */
export function downloadIpd(ctx, rec, anchor) {
  const initial = clinicalFormValues(rec, 'ipd', ipdDefaults(rec));
  /** @param {string} key @param {string} label @param {string} [type] */
  const input = (key, label, type = 'text') => clinicalInput(initial, key, label, type);
  /** Apellidos y nombres de una persona. @param {string} prefix 'paciente_' o 'profesional_' */
  const names = (prefix) =>
    html`<div class="clinical-names">${NAME_PARTS.map((k, i) => input(prefix + k, ['Apellido paterno', 'Apellido materno', 'Nombres'][i]))}</div>`;
  /** Nombre antiguo, aún sin separar. @param {string} prefix 'paciente_' o 'medico_' */
  const legacy = (prefix) =>
    !hasNameParts(rec.f, prefix) && personName(rec.f, prefix)
      ? html`<p class="hint">Nombre anterior: ${personName(rec.f, prefix)}. Completa sus campos separados.</p>`
      : '';
  const areaOptions = GES_AREAS.map(
    (g) => html`<optgroup label="${g.area}">${g.problemas.map((p) => html`<option value="${p.id}">${p.titulo}</option>`)}</optgroup>`,
  );
  return openClinicalForm(ctx, {
    title: 'IPD · Informe del proceso diagnóstico',
    className: 'ipddlg',
    initial,
    anchor,
    id: rec.id,
    auditEvent: 'formulario.ipd',
    remember: (values, previous) => ctx.rememberForm(rec, 'ipd', previous, values),
    validate: validateIpd,
    build: (values) => buildIpdPdf(base64ToBytes(templateB64), values),
    filename: ipdFileName,
    downloadLabel: 'Descargar IPD',
    body: html`<p class="muted">Servicio de Salud ${IPD_HOSPITAL.servicio} · ${IPD_HOSPITAL.establecimiento}</p>
      <div class="ipd-columns"><div>
        <h4>Paciente</h4>${legacy('paciente_')}<fieldset class="clinical-fieldset"><legend class="sr">Paciente</legend>${names('paciente_')}
        <div class="clinical-names">${input('paciente_rut', 'RUT del paciente')}${input('paciente_fnac', 'Fecha de nacimiento', 'date')}${input('paciente_edad', 'Edad en años', 'number')}
        <label><span class="l">Sexo</span><select name="paciente_sexo"><option value="">Sin informar</option>${SEXOS.map((s) => html`<option value="${s.key}"${initial.paciente_sexo === s.key ? html` selected` : ''}>${s.label}</option>`)}</select></label></div></fieldset>
        <h4>Profesional</h4>${legacy('medico_')}<fieldset class="clinical-fieldset"><legend class="sr">Profesional</legend>${names('profesional_')}${input('profesional_rut', 'RUT del profesional')}</fieldset>
        <h4>Informe · hora de Rapa Nui</h4><div class="clinical-names">${input('fecha', 'Fecha del informe', 'date')}${input('hora', 'Hora del informe', 'time')}${input('folio', 'Folio (opcional)')}</div>
        <details><summary>Datos administrativos opcionales</summary><div class="clinical-names">${input('especialidad', 'Especialidad')}${input('unidad', 'Unidad')}${input('historia', 'Historia clínica')}</div></details>
      </div><div>
        <label><span class="l">Problema de salud AUGE / GES</span><select name="problema"><option value="">Selecciona un problema</option>${areaOptions}</select></label>
        <label><span class="l">Subgrupo o subproblema AUGE (opcional)</span><input name="subgrupo" list="ipdSubgrupos" autocomplete="off"><datalist id="ipdSubgrupos"></datalist></label>
        <p class="hint" data-subgroup-hint>Selecciona un problema para ver sus subgrupos disponibles.</p>
        ${[
          ['diagnostico', 'Diagnóstico'],
          ['fundamentos', 'Fundamentos del diagnóstico'],
          ['tratamiento', 'Tratamiento e indicaciones'],
        ].map(([key, label]) => html`<label><span class="l">${label}</span><textarea name="${key}" rows="3"></textarea></label>`)}
        ${input('inicio_tratamiento', 'Iniciar tratamiento a más tardar el (opcional)', 'date')}
        <p class="hint">Confirmación GES: Sí (X) · Firma en el formulario impreso.</p>
      </div></div>`,
    setup: (form) => {
      const birth = form.elements.namedItem('paciente_fnac');
      const report = form.elements.namedItem('fecha');
      const age = form.elements.namedItem('paciente_edad');
      if (birth instanceof HTMLInputElement && report instanceof HTMLInputElement && age instanceof HTMLInputElement) {
        const updateAge = () => {
          age.readOnly = isIsoDate(birth.value);
          if (age.readOnly) age.value = String(ageAt(birth.value, report.value) ?? '');
        };
        birth.addEventListener('input', updateAge);
        report.addEventListener('input', updateAge);
        updateAge();
      }

      const problemSelect = form.elements.namedItem('problema');
      const sub = form.elements.namedItem('subgrupo');
      if (!(problemSelect instanceof HTMLSelectElement) || !(sub instanceof HTMLInputElement)) return;
      const updateSubgroups = (/** @type {boolean} */ reset) => {
        const selected = problemSelect.value;
        const subgroups = GES_SUBGRUPOS.find((s) => s.problemaId === selected);
        if (reset) sub.value = '';
        // Elementos del cuerpo de este formulario (arriba): siempre están.
        setHtml(
          required(form.querySelector('datalist'), 'la lista de subgrupos'),
          html`${(subgroups?.opciones || []).map((s) => html`<option value="${s}"></option>`)}`,
        );
        required(form.querySelector('[data-subgroup-hint]'), 'la ayuda de subgrupos').textContent = subgroups
          ? 'Opciones del manual SIGGES MINSAL. Selecciona o escribe el subgrupo.'
          : 'Sin subdivisiones verificadas en el catálogo local. Puedes escribir el subgrupo si corresponde.';
      };
      problemSelect.addEventListener('change', () => updateSubgroups(true));
      updateSubgroups(false);
    },
  });
}
