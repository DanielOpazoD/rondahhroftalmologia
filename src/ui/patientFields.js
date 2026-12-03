/**
 * Piezas compartidas de los datos del paciente (Ingreso y Atención usan la
 * misma plantilla HTML: src/partials/paciente.html).
 */
import { SEXOS } from '../config/catalogs.js';
import { NAME_PARTS, hasNameParts } from '../core/names.js';
import { html, setHtml } from './html.js';

/**
 * Nombre de una persona (perfil o cuenta): las partes explícitas o, en datos
 * antiguos, solo `nombre`.
 * @typedef {{nombre?: string, apellido_paterno?: string, apellido_materno?: string, nombres?: string}} NombrePersona
 */

/** Orden visual de los campos de nombre en formularios y diálogos (nombres primero). */
const NAME_FIELD_ORDER = /** @type {const} */ ([
  ['nombres', 'Nombres'],
  ['apellido_paterno', 'Apellido paterno'],
  ['apellido_materno', 'Apellido materno'],
]);

/**
 * Campos explícitos para perfiles y cuentas; el nombre anterior queda visible al organizarlo.
 * @param {NombrePersona} [person]
 */
export function profileNameFields(person = {}) {
  return [
    ...(!hasNameParts(person) && person.nombre
      ? [{ id: 'nombre', label: 'Nombre anterior (completa los campos separados para organizarlo)', value: person.nombre }]
      : []),
    ...NAME_FIELD_ORDER.map(([id, label]) => ({ id, label, value: person[id] || '' })),
  ];
}

/**
 * Campos de perfil para guardar; editar otro dato no reparte un nombre antiguo.
 * @param {Record<string, string | undefined>} values valores del formulario
 * @param {NombrePersona} [previous]
 * @returns {Record<string, string>}
 */
export function profileNameValues(values, previous = {}) {
  return hasNameParts(previous) || NAME_PARTS.some((k) => values[k]?.trim())
    ? Object.fromEntries(NAME_PARTS.map((k) => [k, values[k]?.trim() || '']))
    : { nombre: values.nombre || previous.nombre || '' };
}

/** Texto corto de cada opción de sexo (el nombre completo va en title/aria-label). @param {string} key */
const short = (key) => (key === 'O' ? 'Otro' : key);

/**
 * Dibuja el selector de sexo y avisa la opción elegida (o '' al volver a tocarla).
 * @param {HTMLElement} el
 * @param {() => string} current valor actual
 * @param {(v: string) => void} onPick
 */
export function initSexSelector(el, current, onPick) {
  setHtml(
    el,
    html`${SEXOS.map(
      (s) =>
        html`<button type="button" data-v="${s.key}" title="${s.label}" aria-label="${s.label}" aria-pressed="false">${short(s.key)}</button>`,
    )}`,
  );
  el.addEventListener('click', (e) => {
    const b = /** @type {HTMLElement} */ (e.target).closest('button');
    if (b) onPick(current() === b.dataset.v ? '' : b.dataset.v || '');
  });
}

/** Marca la opción elegida. @param {HTMLElement} el @param {string} value */
export function renderSexSelector(el, value) {
  for (const b of /** @type {HTMLElement[]} */ ([...el.querySelectorAll('button')])) {
    b.classList.toggle('on', b.dataset.v === value);
    b.setAttribute('aria-pressed', String(b.dataset.v === value));
  }
}
