/**
 * Acciones sobre la atención en edición: guardar, abrir, nueva, combinar con
 * otra del mismo paciente, recibir cambios de otro equipo y eliminar.
 */
import { blankRecord, normalizeRecord, validateRecord, findDuplicate, isVoidedRecord, voidRecord } from '../../core/record.js';
import { fmtDate } from '../../core/format.js';
import { nameParts, NAME_PARTS } from '../../core/names.js';
import { mergeRecords } from '../../core/merge.js';
import { isAttended } from '../../core/patient.js';
import { prepareSave } from '../../app/attentions.js';
import { clock } from '../../core/clock.js';
import { makeAuditEntry, auditChanges, changesSummary } from '../../core/audit.js';
import { toast } from '../dom.js';
import {
  syncAttentionView,
  hasActiveAttention,
  showValidation,
  renderToolbar,
  renderHistory,
  flashFields,
  showRemoteNotice,
} from '../attentionView.js';
import { uiConfirm, uiChoose } from '../modal.js';
import { openDialog } from '../dialog.js';
import { TOPICS } from '../events.js';

/** @typedef {import('../../domain').Atencion} Atencion */
/** @typedef {import('../../domain').AtencionGuardada} AtencionGuardada */

/**
 * Pregunta antes de descartar cambios sin guardar.
 * @param {string} what qué se hará después («abrir otra atención»…)
 */
export const confirmDiscard = (what) =>
  uiConfirm({
    title: 'Cambios sin guardar',
    message: `La atención actual tiene cambios sin guardar. ¿Descartarlos y ${what}?`,
    tone: 'warn',
    okLabel: 'Descartar',
  });

/**
 * Atención NUEVA de un paciente que ya tiene otra ese día: pregunta si
 * combinarlas (continúa en la existente) o guardarla aparte.
 * @param {import("../context.js").AppContext} ctx contexto de la aplicación
 * @param {AtencionGuardada} dup la atención existente
 * @returns {Promise<boolean>} false si se canceló (no se guarda)
 */
async function resolveDuplicate(ctx, dup) {
  const name = dup.f.paciente_nombre || dup.f.paciente_rut;
  const choice = await uiChoose({
    title: 'Este paciente ya tiene una atención ese día',
    message: `${name} ya tiene una atención el ${fmtDate(dup.f.fecha_atencion)}, quizás registrada en otro equipo. Combinar junta los datos de ambas en una sola atención, sin perder lo que cada una tiene.`,
    tone: 'warn',
    okLabel: 'Combinar',
    altLabel: 'Guardar aparte',
  });
  if (!choice) return false;
  if (choice === 'ok') ctx.joinExisting(dup.id, { silent: true });
  return true;
}

/**
 * Avisa que se guardó (con la primera advertencia, si las hay).
 * @param {string[]} warnings
 */
function toastSaved(warnings) {
  if (warnings.length) toast(`Guardada con ${warnings.length} advertencia(s): ${warnings[0]}`, 3500);
  else toast('Atención guardada', 2200);
}

/**
 * Atención guardada del mismo paciente y día que la atención NUEVA en edición
 * (p. ej. creada en otro equipo); ninguna si la atención ya existe.
 * @param {import("../context.js").AppContext} ctx contexto de la aplicación
 * @returns {AtencionGuardada | false | undefined} false o undefined si no hay
 */
const duplicateOfNew = (ctx) => !ctx.rec.id && findDuplicate(ctx.rec, /** @type {AtencionGuardada[]} */ (ctx.records));

/**
 * Refresca la vista tras guardar y avisa. El guardado automático no re-dibuja
 * el formulario mientras se escribe (solo estado e historial) ni muestra mensajes.
 * @param {import("../context.js").AppContext} ctx contexto de la aplicación
 * @param {boolean} auto
 * @param {string[]} warnings
 */
function refreshAfterSave(ctx, auto, warnings) {
  if (auto) {
    renderToolbar(ctx);
    renderHistory(ctx);
  } else syncAttentionView(ctx);
  ctx.emit(TOPICS.DATOS);
  ctx.sync?.schedule();
  if (!auto) toastSaved(warnings);
}

/** ¿Hay una atención activa y editable (no anulada) lista para guardar? @param {import("../context.js").AppContext} ctx */
const canSaveCurrent = (ctx) => hasActiveAttention(ctx.rec) && !isVoidedRecord(ctx.rec);

/**
 * @param {import("../context.js").AppContext} ctx contexto de la aplicación (ver ui/context.js)
 * @param {ReturnType<import('../../storage/store.js').createStore>} store
 * @returns {import('../contract').AttentionActions}
 */
export function attentionActions(ctx, store) {
  /** Guardado en curso (o el último): cada guardado espera al anterior. */
  let saving = Promise.resolve(true);

  /**
   * Guarda la atención en edición.
   * `auto`: guardado automático tras una pausa al escribir. Es silencioso:
   * no muestra errores ni mensajes, y si la atención aún no se puede guardar
   * (falta nombre/RUT o fecha) o duplicaría otra del mismo día, espera (la
   * barra de estado dice por qué).
   * @param {{auto?: boolean}} [o]
   */
  async function saveNow({ auto = false } = {}) {
    if (!canSaveCurrent(ctx)) return false;
    const v = validateRecord(ctx.rec);
    if (v.errors.length) {
      if (auto) return false;
      showValidation(ctx, { showErrors: true });
      toast(v.errors[0]);
      return false;
    }
    // Atención NUEVA de un paciente que ya tiene una ese día (p. ej. creada en otro equipo).
    const dup = duplicateOfNew(ctx);
    if (dup && auto) return false; // la barra ofrece continuar en la existente
    await ctx.ensureUser();
    if (dup && !(await resolveDuplicate(ctx, dup))) return false;
    const stored = ctx.records.find((/** @type {Atencion} */ r) => r.id === ctx.rec.id) || null;
    const at = clock.tick();
    const rec = prepareSave({ rec: ctx.rec, stored, patients: store.loadPatients(), procs: ctx.procs, now: at });
    const ok = ctx.persist(() => {
      ctx.records = store.upsertRecord(rec);
      ctx.syncPatientFromRecord(rec);
      // Bitácora: qué cambió, cuándo y desde qué equipo.
      const entry = makeAuditEntry({
        tipo: stored ? 'editada' : 'creada',
        before: stored ?? undefined,
        after: rec,
        at,
        ...ctx.author(),
      });
      if (entry) store.addAuditEntry(rec.id, entry);
      store.saveMedico({ n: rec.f.medico_nombre, r: rec.f.medico_rut, op: rec.f.operativo, ...nameParts(rec.f, 'medico_') });
      store.saveDraft(rec);
    });
    if (!ok) return false;
    ctx.rec = rec;
    ctx.snap = structuredClone(rec);
    ctx.dirty = false;
    refreshAfterSave(ctx, auto, v.warnings);
    return true;
  }

  /**
   * Elimina físicamente un preingreso sin datos clínicos (aún no es acto clínico).
   * @param {AtencionGuardada} r
   */
  async function deleteUnattended(r) {
    const ok = await uiConfirm({
      title: 'Eliminar atención',
      message: `Se eliminará la atención de ${r.f.paciente_nombre || r.f.paciente_rut} (${fmtDate(r.f.fecha_atencion)})${ctx.sync?.enabled ? ' en todos los equipos' : ''}. No se puede deshacer.`,
      tone: 'danger',
      okLabel: 'Eliminar',
    });
    if (!ok) return;
    await ctx.ensureUser();
    const done = ctx.persist(() => {
      ctx.records = store.deleteRecord(r.id);
      const at = clock.tick();
      const entry = makeAuditEntry({ tipo: 'eliminada', at, ...ctx.author() });
      if (entry) store.addAuditEntry(r.id, entry);
      store.addTombstone(r.id, Math.max(clock.tick(), (r.updated || 0) + 1));
    });
    if (!done) return;
    ctx.accounts?.event('atencion.eliminar', r.id);
    ctx.removeAttachmentsOf(store.loadAttachments(r.id));
    ctx.sync?.schedule();
    if (ctx.rec.id === r.id) {
      ctx.rec = blankRecord(store.loadMedico());
      ctx.snap = structuredClone(ctx.rec);
      ctx.dirty = false;
      ctx.persist(() => store.saveDraft(ctx.rec));
      syncAttentionView(ctx);
    }
    ctx.emit(TOPICS.DATOS);
    toast('Atención eliminada');
  }

  /**
   * Persiste la anulación lógica de una atención clínica (se conserva para auditoría).
   * @param {AtencionGuardada} r
   * @param {string} motivo
   */
  async function commitVoid(r, motivo) {
    await ctx.ensureUser();
    const at = clock.tick();
    const author = ctx.author();
    const voided = /** @type {AtencionGuardada} */ (
      voidRecord(r, { motivo, autor: author.autor || author.equipo, autorId: author.autorId || author.equipoId, at })
    );
    const done = ctx.persist(() => {
      ctx.records = store.upsertRecord(voided);
      const entry = makeAuditEntry({ tipo: 'anulada', before: r, after: voided, at, ...author });
      if (entry) store.addAuditEntry(r.id, entry);
    });
    if (!done) return;
    ctx.accounts?.event('atencion.anular', r.id);
    ctx.sync?.schedule();
    if (ctx.rec.id === r.id) {
      ctx.persist(() => store.saveDraft(voided));
      ctx.loadIntoForm(voided);
    }
    ctx.emit(TOPICS.DATOS);
    toast('Atención anulada');
  }

  /**
   * Pide motivo obligatorio para anular lógicamente una atención con datos clínicos.
   * @param {AtencionGuardada} r
   */
  function voidAttended(r) {
    openDialog({
      title: 'Anular atención',
      okLabel: 'Anular atención',
      fields: [
        {
          id: 'motivo',
          label: `Motivo de anulación de ${r.f.paciente_nombre || r.f.paciente_rut} (${fmtDate(r.f.fecha_atencion)})`,
          placeholder: 'Ej. paciente equivocado, duplicada, error de registro',
        },
      ],
      onSave: (v) => {
        if ((v.motivo || '').trim().length < 4) return 'Indica el motivo de la anulación (al menos 4 caracteres).';
        setTimeout(() => {
          void commitVoid(r, v.motivo);
        }, 0);
        return null;
      },
    });
  }

  return {
    /**
     * Guarda la atención en edición (ver saveNow). Los guardados van de a uno:
     * si llega otro mientras uno espera (p. ej. el automático mientras se
     * pregunta quién registra), espera su turno, y el automático ya no hace
     * nada si no quedó nada pendiente. Antes, dos guardados a la vez abrían dos
     * veces la pregunta y el segundo diálogo reemplazaba al primero.
     * @param {{auto?: boolean}} [o]
     * @returns {Promise<boolean>}
     */
    save(o = {}) {
      const run = saving.then(() => (o.auto && ctx.rec.id && !ctx.dirty ? true : saveNow(o)));
      saving = run.catch(() => false);
      return run;
    },

    /** @param {string} id */
    async openRecord(id) {
      /** @type {Atencion | undefined} */
      const r = ctx.records.find((/** @type {Atencion} */ x) => x.id === id);
      if (!r) return;
      if (ctx.dirty && ctx.rec.id !== id && !(await confirmDiscard('abrir otra atención'))) return;
      ctx.loadIntoForm(r);
      ctx.accounts?.event('atencion.ver', id);
      // Paciente preingresado sin médico: se propone el médico habitual de este equipo.
      const remembered = store.loadMedico();
      if (!isVoidedRecord(ctx.rec) && !isAttended(ctx.rec) && !ctx.rec.f.medico_nombre && remembered.n) {
        ctx.rec.f.medico_nombre = remembered.n;
        ctx.rec.f.medico_rut = remembered.r || '';
        for (const k of NAME_PARTS) delete ctx.rec.f['medico_' + k];
        Object.assign(ctx.rec.f, Object.fromEntries(Object.entries(nameParts(remembered)).map(([k, v]) => ['medico_' + k, v])));
        ctx.changed();
      }
      ctx.showTab('t-at');
      scrollTo(0, 0);
    },

    /**
     * Continúa en la atención existente `id` del mismo paciente, llevándose lo
     * escrito en la atención actual (fusión campo a campo; queda sin guardar).
     * @param {string} id
     * @param {{silent?: boolean}} [o] `silent`: sin re-dibujar ni avisar (lo hace quien llama)
     */
    joinExisting(id, { silent = false } = {}) {
      /** @type {Atencion | undefined} */
      const existing = ctx.records.find((/** @type {Atencion} */ r) => r.id === id);
      if (!existing || isVoidedRecord(existing)) return;
      ctx.rec = normalizeRecord(mergeRecords(existing, { ...ctx.rec, id: existing.id, created: existing.created }));
      ctx.snap = structuredClone(ctx.rec);
      ctx.dirty = true;
      ctx.persist(() => store.saveDraft(ctx.rec));
      if (!silent) {
        syncAttentionView(ctx);
        toast('Datos combinados con la atención existente. Revisa y guarda.', 3500);
      }
    },

    /**
     * Llegaron cambios de otro equipo para la atención abierta: se incorporan
     * sin perder lo que se está escribiendo (lo local editado después gana).
     * Se avisa QUÉ cambió (y quién) y se resaltan esos campos un momento.
     * @param {Atencion} fresh la versión recién llegada
     */
    absorbRemote(fresh) {
      const before = ctx.rec;
      if (!ctx.dirty || isVoidedRecord(fresh)) {
        if (isVoidedRecord(fresh)) ctx.persist(() => store.saveDraft(fresh));
        ctx.loadIntoForm(fresh);
      } else {
        ctx.rec = normalizeRecord(mergeRecords(fresh, ctx.rec));
        ctx.snap = structuredClone(ctx.rec);
        ctx.persist(() => store.saveDraft(ctx.rec));
        syncAttentionView(ctx);
      }
      const cambios = auditChanges(before, ctx.rec);
      if (!cambios.length) return;
      // Quién: la última entrada de la bitácora hecha en otro equipo.
      const id = ctx.rec.id;
      if (!id) return; // una atención que llega de otro equipo siempre está guardada
      const me = store.loadDeviceId();
      const last = store.auditFor(id).find((e) => e.equipoId !== me);
      const who = last ? last.autor || last.equipo : 'otro equipo';
      showRemoteNotice(id, `Cambios de ${who}: ${changesSummary(cambios, ctx.procs)}`);
      flashFields(cambios.map((c) => c.c));
    },

    /**
     * Carga una atención guardada en el formulario (sin cambios pendientes).
     * @param {Atencion} r
     */
    loadIntoForm(r) {
      ctx.rec = normalizeRecord(r);
      ctx.snap = structuredClone(ctx.rec);
      ctx.dirty = false;
      ctx.emit(TOPICS.ATENCION);
      syncAttentionView(ctx);
    },

    /** @param {string} id */
    async deleteRecord(id) {
      /** @type {AtencionGuardada | undefined} */
      const r = /** @type {AtencionGuardada | undefined} */ (ctx.records.find((/** @type {Atencion} */ x) => x.id === id));
      if (!r || isVoidedRecord(r)) return;
      if (isAttended(r)) {
        voidAttended(r);
        return;
      }
      await deleteUnattended(r);
    },
  };
}
