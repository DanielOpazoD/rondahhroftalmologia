/**
 * Permisos por rol en la interfaz (ADR 0014; reglas en core/permissions.js).
 *
 * - Sin permiso de edición clínica (administrativos): la atención se VE pero
 *   no se edita (formulario de solo lectura), no se crean ni eliminan
 *   atenciones con datos clínicos ni adjuntos. El ingreso y los datos del
 *   paciente sí.
 * - Sin permiso de ajustes (quien no es administrador): no se cambian
 *   procedimientos, perfiles, operativos, ni se importan respaldos o se borran datos.
 *
 * Se ocultan los controles (atributo `data-perm`) y, además, se protegen las
 * acciones: aunque un botón quedara visible, la acción no se ejecuta.
 * Sin cuentas (o en el modo práctica) todo está permitido, como antes.
 */
import { can, PERMISSIONS } from '../core/permissions.js';
import { isAttended } from '../core/patient.js';
import { isVoidedRecord } from '../core/record.js';
import { isClosedRecord } from '../core/fields.js';
import { $, toast } from './dom.js';

/** Zonas de la atención que siguen activas en solo lectura (adjuntos, historial, adendas, ciclo de vida, barra superior). */
const READ_ONLY_KEEP = ['#attCard', '#histCard', '#patPrev', '.toolbar', '#atEmpty', '#atLifecycle', '#addendaCard'];

/** @param {import('./context.js').AppContext} ctx */
const user = (ctx) => ctx.accounts?.user || null;

/** Habilita o bloquea controles del formulario de atención según `editable`. @param {boolean} editable */
function setFormEditable(editable) {
  const form = document.getElementById('t-at');
  const controls = form ? [...form.querySelectorAll('input, textarea, select, button')] : [];
  for (const el of /** @type {(HTMLInputElement | HTMLButtonElement)[]} */ (controls)) {
    if (READ_ONLY_KEEP.some((s) => el.closest(s))) continue;
    if (!editable) {
      if (!el.disabled) el.dataset.roDisabled = '1';
      el.disabled = true;
    } else if (el.dataset.roDisabled) {
      el.disabled = false;
      delete el.dataset.roDisabled;
    }
  }
}

/** Aplica los permisos de la persona en la sesión a la interfaz. @param {import('./context.js').AppContext} ctx */
export function applyPermissions(ctx) {
  const u = user(ctx);
  const roleEdit = can(u, PERMISSIONS.EDITAR_CLINICO);
  const canSeeClinical = can(u, PERMISSIONS.VER_CLINICO);
  const voided = isVoidedRecord(ctx.rec);
  const closed = isClosedRecord(ctx.rec);
  const edit = roleEdit && !voided && !closed;
  const settings = can(u, PERMISSIONS.AJUSTES);
  document.body.classList.toggle('perm-solo-lectura', !roleEdit);
  document.body.classList.toggle('perm-sin-ajustes', !settings);
  document.getElementById('atWork')?.classList.toggle('voided-ro', voided);
  document.getElementById('atWork')?.classList.toggle('closed-ro', closed);
  setFormEditable(edit);
  $('#attCard').hidden = !canSeeClinical;
  $('#roBanner').hidden = roleEdit || voided;
  $('#bForms').hidden = !ctx.hasClinicalForms;
  $('#bForms').disabled = !edit;
  $('#bClose').disabled = !edit || !ctx.rec.id;
  $('#bAddendum').disabled = !roleEdit || voided || !ctx.rec.id;
  $('#bEloisa').disabled = voided || !ctx.rec.id;
  document.body.classList.toggle('has-forms', ctx.hasClinicalForms);
}

/**
 * Protege las acciones del contexto según los permisos (además de ocultar los controles).
 * Reemplaza métodos del contexto por versiones que revisan el permiso; por eso
 * los recorre por nombre (`Record`), con la firma de cada uno.
 * @param {import('./context.js').AppContext} ctx
 */
export function guardActions(ctx) {
  /** @returns {undefined} */
  const deny = () => {
    toast('Tu perfil puede ver las atenciones, no editarlas.', 4000);
    return undefined;
  };
  const allowed = (/** @type {string} */ perm) => can(user(ctx), perm);
  /** El contexto como mapa de métodos, para reemplazarlos por nombre. */
  const methods = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (ctx));
  /** @param {string} name @param {string} perm @param {(...a: unknown[]) => boolean} [when] permitido también si… */
  const wrap = (name, perm, when) => {
    const fn = methods[name];
    if (typeof fn !== 'function') return;
    methods[name] = (/** @type {unknown[]} */ ...args) => (allowed(perm) || when?.(...args) ? fn(...args) : deny());
  };
  // Guardar sin permiso: no hace nada (el formulario está en solo lectura; el autoguardado no debe avisar).
  const save = ctx.save;
  ctx.save = (...args) => (allowed(PERMISSIONS.EDITAR_CLINICO) ? save(...args) : Promise.resolve(false));
  wrap('newAttentionFor', PERMISSIONS.EDITAR_CLINICO);
  wrap('openForms', PERMISSIONS.EDITAR_CLINICO);
  wrap('rememberForm', PERMISSIONS.EDITAR_CLINICO);
  wrap('addAttachments', PERMISSIONS.EDITAR_CLINICO);
  wrap('deleteAttachment', PERMISSIONS.EDITAR_CLINICO);
  wrap('closeCurrentRecord', PERMISSIONS.EDITAR_CLINICO);
  wrap('addAddendumToCurrent', PERMISSIONS.EDITAR_CLINICO);
  // Quitar de la lista a alguien aún no atendido (un ingreso por error) es parte del ingreso.
  wrap('deleteRecord', PERMISSIONS.EDITAR_CLINICO, (id) => {
    const r = ctx.records.find((x) => x.id === id);
    return r !== undefined && !isAttended(r);
  });
  wrap('setProcs', PERMISSIONS.AJUSTES);
}
