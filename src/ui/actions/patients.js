/**
 * Acciones sobre pacientes: preingreso, nueva atención para un paciente,
 * completar datos desde su ficha y mantener las fichas al día.
 */
import { blankRecord, applyBirthDate, isVoidedRecord } from '../../core/record.js';
import {
  patientFields,
  missingPatients,
  resolvePatientId,
  canonicalPatientId,
  mergePatients,
  patientLabel,
  deletePatient,
  restorePatient,
  isDeletedPatient,
} from '../../core/patient.js';
import { clock } from '../../core/clock.js';
import { stampChanges } from '../../core/merge.js';
import { makeAuditEntry } from '../../core/audit.js';
import { toast, errorToast } from '../dom.js';
import { syncAttentionView } from '../attentionView.js';
import { confirmDiscard } from './attention.js';
import {
  buildAdmission,
  buildPatient,
  nonEmpty,
  relinkRecord,
  patientUpdateFromRecord,
  editPatientData,
  rutOwner,
} from '../../app/attentions.js';
import { SEXOS, DOC_TIPOS, PREVISIONES, PUEBLOS_ORIGINARIOS } from '../../config/catalogs.js';
import { formatRut, isValidRut, todayIso, hospitalDateTime } from '../../core/format.js';
import { openDialog } from '../dialog.js';
import { uiConfirm } from '../modal.js';
import { hasNameParts, NAME_PARTS, refreshNames } from '../../core/names.js';
import { profileNameFields, profileNameValues } from '../patientFields.js';
import { TOPICS } from '../events.js';

/** @typedef {import('../../domain').Atencion} Atencion */
/** @typedef {import('../../domain').AtencionGuardada} AtencionGuardada */
/** @typedef {import('../../domain').Paciente} Paciente */

/**
 * @param {import("../context.js").AppContext} ctx contexto de la aplicación (ver ui/context.js)
 * @param {ReturnType<import('../../storage/store.js').createStore>} store
 * @returns {import('../contract').PatientActions}
 */
export function patientActions(ctx, store) {
  /**
   * @param {import('../../domain').Paciente} p
   * @param {Record<string, string>} fields
   * @returns {Promise<void>}
   */
  async function applyPatientEdit(p, fields) {
    const other = fields.paciente_rut ? rutOwner(store.loadPatients(), fields.paciente_rut, p.id) : null;
    if (other) {
      const ok = await uiConfirm({
        title: 'Ese RUT ya tiene ficha',
        message: `El RUT ${fields.paciente_rut} ya pertenece a la ficha de ${patientLabel(other)}. Si es la misma persona, se unen las dos fichas (sus atenciones quedan juntas; nada se borra).`,
        okLabel: 'Unir las fichas',
      });
      if (ok) await ctx.mergePatients(other.id, p.id);
      return;
    }
    await ctx.ensureUser();
    const at = clock.tick();
    const r = editPatientData({ patient: p, fields, records: ctx.records, now: at });
    if (!r.changed.length) return toast('Sin cambios');
    const done = ctx.persist(() => {
      store.savePatients([r.patient]);
      for (const { before, after } of r.records) {
        ctx.records = store.upsertRecord(after);
        const entry = makeAuditEntry({ tipo: 'editada', before, after, at, ...ctx.author() });
        if (entry) store.addAuditEntry(after.id, entry);
      }
    });
    if (!done) return;
    ctx.accounts?.event('paciente.editar', p.id);
    // La atención abierta de este paciente muestra los datos corregidos.
    const open = r.records.find((x) => x.after.id === ctx.rec.id);
    if (open && !ctx.dirty) ctx.loadIntoForm(open.after);
    ctx.emit(TOPICS.DATOS);
    ctx.sync?.schedule();
    toast(
      r.records.length
        ? `Datos corregidos en la ficha y en ${r.records.length} ${r.records.length === 1 ? 'atención' : 'atenciones'}`
        : 'Datos de la ficha corregidos',
    );
  }

  /** Limpia los campos del formulario de alta/preingreso y resuelve el id de ficha. @param {Record<string, string>} data @param {string | undefined} currentId */
  function prepareIntake(data, currentId) {
    const f = {
      ...nonEmpty(data),
      ...(hasNameParts(data, 'paciente_') ? Object.fromEntries(NAME_PARTS.map((k) => ['paciente_' + k, data['paciente_' + k] || ''])) : {}),
    };
    if (!f.paciente_nombre && !f.paciente_rut) {
      toast('Escribe al menos el nombre o el RUT');
      return null;
    }
    // Por RUT entre las fichas existentes (aunque la ficha naciera solo con nombre).
    const pacienteId = resolvePatientId(f, store.loadPatients(), currentId);
    // Sin nombre y con un RUT incompleto (p. ej. «1») no hay con qué identificar la ficha.
    if (!pacienteId) {
      toast('Escribe el nombre o un RUT completo');
      return null;
    }
    return { f, pacienteId };
  }

  /** Guarda o actualiza solo la ficha maestra del paciente (sin crear atención).
   * @param {Record<string, string>} data
   * @param {string | undefined} currentId
   */
  async function saveStandalonePatient(data, currentId) {
    const intake = prepareIntake(data, currentId);
    if (!intake) return { ok: false };
    const existing = store.getPatient(intake.pacienteId);
    const existed = Boolean(existing && !isDeletedPatient(existing));
    const next = buildPatient({ fields: intake.f, current: existing, pacienteId: intake.pacienteId, now: clock.tick() });
    if (!ctx.persist(() => store.upsertPatient(next))) return { ok: false };
    ctx.accounts?.event(existed ? 'paciente.editar' : 'paciente.crear', intake.pacienteId);
    ctx.emit(TOPICS.DATOS);
    ctx.sync?.schedule();
    const label = next.f?.paciente_nombre || next.f?.paciente_rut || 'Paciente';
    toast(existed ? `${label} ya tiene ficha (datos actualizados)` : `${label} ingresado`);
    return { ok: true, pacienteId: intake.pacienteId, existed };
  }

  return {
    /**
     * Alta de paciente desde Pacientes: crea (o actualiza) solo la ficha si no se
     * pide dejarlo en lista «Por atender», o preingresa con operativo y fecha.
     * @param {Record<string, string>} data campos paciente_*
     * @param {{createAttention?: boolean, fecha?: string, operativo?: string, pacienteId?: string}} [o]
     * @returns {Promise<{ok: boolean, id?: string, pacienteId?: string, existed?: boolean}>}
     */
    async registerPatient(data, o = {}) {
      if (o.createAttention || o.operativo) {
        return ctx.admitPatient(data, { fecha: o.fecha || todayIso(), operativo: o.operativo || '', pacienteId: o.pacienteId });
      }
      return saveStandalonePatient(data, o.pacienteId);
    },

    /**
     * Preingreso: registra (o actualiza) al paciente y lo agrega a la lista de
     * atención de una fecha, sin datos clínicos. Si ya está en la lista de esa
     * fecha, no se duplica.
     * @param {Record<string, string>} data campos paciente_*
     * @param {{fecha: string, operativo?: string, pacienteId?: string}} where
     * @returns {Promise<{ok: boolean, id?: string, pacienteId?: string, existed?: boolean}>}
     */
    async admitPatient(data, { fecha, operativo = '', pacienteId: currentId }) {
      const intake = prepareIntake(data, currentId);
      if (!intake) return { ok: false };
      const { f, pacienteId } = intake;
      /** @type {AtencionGuardada | undefined} */
      const existing = ctx.records.find(
        (/** @type {AtencionGuardada} */ r) => !isVoidedRecord(r) && r.pacienteId === pacienteId && r.f.fecha_atencion === fecha,
      );
      if (existing) {
        toast(`${existing.f.paciente_nombre || existing.f.paciente_rut} ya está en la lista de ese día`, 3500);
        return { ok: true, id: existing.id, pacienteId, existed: true };
      }
      await ctx.ensureUser();
      const now = clock.tick();
      const master = store.getPatient(pacienteId);
      const existed = Boolean(master && !isDeletedPatient(master));
      const saved = buildAdmission({ fields: f, fecha, operativo, master, pacienteId, now });
      const ok = ctx.persist(() => {
        ctx.records = store.upsertRecord(saved);
        ctx.syncPatientFromRecord(saved);
        const entry = makeAuditEntry({
          tipo: 'ingresada',
          after: saved,
          at: now,
          ...ctx.author(),
        });
        if (entry) store.addAuditEntry(saved.id, entry);
      });
      if (!ok) return { ok: false };
      ctx.accounts?.event(existed ? 'paciente.editar' : 'paciente.crear', pacienteId);
      ctx.emit(TOPICS.DATOS);
      ctx.sync?.schedule();
      toast(`${saved.f.paciente_nombre || saved.f.paciente_rut} agregado a la lista`);
      return { ok: true, id: saved.id, pacienteId };
    },

    /**
     * Nueva atención (otro día u otra consulta) para un paciente ya registrado.
     * @param {string} pacienteId
     * @param {{operativo?: string, fecha?: string}} [o]
     */
    async newAttentionFor(pacienteId, { operativo, fecha } = {}) {
      const p = store.getPatient(pacienteId);
      if (!p) return;
      if (ctx.dirty && !(await confirmDiscard('empezar una atención nueva'))) return;
      const remembered = store.loadMedico();
      ctx.rec = blankRecord(remembered);
      Object.assign(ctx.rec.f, patientFields(p.f));
      if (operativo !== undefined) ctx.rec.f.operativo = operativo;
      if (fecha) ctx.rec.f.fecha_atencion = fecha;
      ctx.rec.f.hora_atencion = hospitalDateTime().hora;
      ctx.rec.pacienteId = pacienteId;
      applyBirthDate(ctx.rec);
      stampChanges(ctx.rec, { f: {} }, clock.tick());
      ctx.snap = structuredClone(ctx.rec);
      ctx.dirty = false;
      ctx.persist(() => {
        if (operativo !== undefined) store.saveMedico({ ...remembered, op: operativo });
        store.saveDraft(ctx.rec);
      });
      ctx.emit(TOPICS.ATENCION);
      syncAttentionView(ctx);
      ctx.showTab('t-at');
      scrollTo(0, 0);
    },

    /**
     * Si la atención nueva corresponde a un paciente ya registrado, completa
     * sus datos vacíos desde la ficha (sin sobrescribir lo escrito).
     */
    fillFromPatient() {
      if (ctx.rec.id) return false;
      const id = ctx.rec.pacienteId || resolvePatientId(ctx.rec.f, store.loadPatients());
      const p = id && store.getPatient(id);
      if (!p) return false;
      let changed = false;
      for (const [k, v] of Object.entries(patientFields(p.f))) {
        if (!ctx.rec.f[k]) {
          ctx.rec.f[k] = v;
          changed = true;
        }
      }
      ctx.rec.pacienteId = id;
      if (changed) {
        applyBirthDate(ctx.rec);
        ctx.changed();
      }
      return changed;
    },

    /**
     * Actualiza la ficha del paciente con los datos de la atención. Se fusiona
     * campo a campo con la ficha existente (gana lo editado más recientemente),
     * así un cambio de teléfono hecho en el ingreso y otro dato corregido por
     * el médico se conservan ambos.
     * @param {Atencion} rec
     */
    syncPatientFromRecord(rec) {
      const next = patientUpdateFromRecord(rec, rec.pacienteId ? store.getPatient(rec.pacienteId) : null, clock.tick());
      if (next) store.upsertPatient(next);
    },

    /**
     * Crea las fichas que falten (atenciones de versiones anteriores o
     * recibidas antes que su ficha) y re-vincula las atenciones de fichas que
     * se unieron a otra (p. ej. creadas en un equipo que aún no sabía de la unión).
     */
    ensurePatients() {
      const existing = new Map(store.loadPatients().map((p) => [p.id, p]));
      const missing = missingPatients(ctx.records, existing);
      if (missing.length) store.savePatients(missing);
      for (const p of missing) existing.set(p.id, p);
      /** @type {Atencion[]} */
      const records = ctx.records;
      const relinked = records.flatMap((r) => {
        const target = r.pacienteId && canonicalPatientId(existing, r.pacienteId);
        return target && target !== r.pacienteId ? [relinkRecord(r, target, clock.tick())] : [];
      });
      if (relinked.length) {
        for (const r of relinked) ctx.records = store.upsertRecord(r);
        ctx.sync?.schedule();
      }
      // Fichas eliminadas que tienen atenciones (p. ej. llegó una de otro equipo): se restauran.
      const used = new Set(ctx.records.map((/** @type {Atencion} */ r) => r.pacienteId).filter(Boolean));
      const restored = [...existing.values()]
        .filter((p) => isDeletedPatient(p) && used.has(p.id))
        .map((p) => restorePatient(p, clock.tick()));
      if (restored.length) {
        store.savePatients(restored);
        ctx.sync?.schedule();
      }
      return missing.length + relinked.length + restored.length;
    },

    /**
     * Une dos fichas de la misma persona: `keepId` se conserva (completa sus
     * datos vacíos con los de la otra) y las atenciones de `dropId` pasan a
     * ella. Se sincroniza: los demás equipos ven el resultado.
     * @param {string} keepId
     * @param {string} dropId
     */
    async mergePatients(keepId, dropId) {
      const keep = store.getPatient(keepId);
      const drop = store.getPatient(dropId);
      if (!keep || !drop) return false;
      /** @type {Atencion[]} */
      const recs = ctx.records.filter((/** @type {Atencion} */ r) => r.pacienteId === dropId);
      const ok = await uiConfirm({
        title: 'Unir fichas',
        message: `Se conservará la ficha de ${patientLabel(keep)}${keep.f.paciente_rut ? ` (${keep.f.paciente_rut})` : ''} y se le pasarán ${recs.length} ${recs.length === 1 ? 'atención' : 'atenciones'} de la otra. Los datos que falten se completan; nada se borra.`,
        okLabel: 'Unir',
      });
      if (!ok) return false;
      await ctx.ensureUser();
      const at = clock.tick();
      let merged;
      try {
        merged = mergePatients(keep, drop, at);
      } catch (e) {
        errorToast(e instanceof Error ? e.message : String(e));
        return false;
      }
      const done = ctx.persist(() => {
        store.savePatients([merged.keep, merged.drop]);
        for (const r of recs) {
          const next = relinkRecord(r, keepId, at);
          ctx.records = store.upsertRecord(next);
          const entry = makeAuditEntry({ tipo: 'editada', before: r, after: next, at, ...ctx.author() });
          if (entry) store.addAuditEntry(next.id, entry);
          ctx.syncPatientFromRecord(next);
        }
      });
      if (!done) return false;
      ctx.accounts?.event('paciente.unir', keepId);
      ctx.emit(TOPICS.DATOS);
      ctx.sync?.schedule();
      toast('Fichas unidas');
      return true;
    },

    /**
     * Elimina una ficha creada por error. Solo si no tiene atenciones en este
     * equipo; se sincroniza (deja de aparecer en todos los equipos).
     * @param {string} id
     */
    async deletePatient(id) {
      const p = store.getPatient(id);
      if (!p || isDeletedPatient(p)) return false;
      if (ctx.records.some((/** @type {Atencion} */ r) => r.pacienteId === id)) {
        toast('Esta ficha tiene atenciones: no se puede eliminar.', 4000);
        return false;
      }
      const ok = await uiConfirm({
        title: 'Eliminar ficha',
        message: `Se eliminará la ficha de ${patientLabel(p)}${p.f.paciente_rut ? ` (${p.f.paciente_rut})` : ''}, que no tiene atenciones. Dejará de aparecer en este y en los demás equipos. Si más adelante una atención la usa (mismo RUT), vuelve a aparecer.`,
        tone: 'danger',
        okLabel: 'Eliminar ficha',
      });
      if (!ok) return false;
      await ctx.ensureUser();
      if (!ctx.persist(() => store.savePatients([deletePatient(p, clock.tick())]))) return false;
      await store.flush();
      ctx.accounts?.event('paciente.eliminar', id);
      if (ctx.openPatientId === id) ctx.openPatientId = null;
      ctx.emit(TOPICS.DATOS);
      ctx.sync?.schedule();
      toast('Ficha eliminada');
      return true;
    },

    /**
     * Corrige los datos personales del paciente (ficha y todas sus atenciones)
     * sin perder la continuidad: la ficha conserva su id. Si el RUT nuevo ya es
     * de otra ficha, ofrece unirlas.
     * @param {string} id
     */
    editPatient(id) {
      const p = store.getPatient(id);
      if (!p) return;
      const f = p.f || {};
      const person = {
        nombre: f.paciente_nombre || '',
        ...Object.fromEntries(NAME_PARTS.filter((k) => Object.hasOwn(f, 'paciente_' + k)).map((k) => [k, f['paciente_' + k]])),
      };
      openDialog({
        title: 'Editar datos del paciente',
        fields: patientEditFields(f, person),
        onSave: (v) => {
          const parsed = parsePatientEdit(v, person);
          if ('error' in parsed) return parsed.error;
          setTimeout(() => {
            void applyPatientEdit(p, parsed.out);
          }, 0);
          return null;
        },
      });
    },

    /**
     * Marca dos fichas como personas distintas (deja de sugerir unirlas en este equipo).
     * @param {string} aId
     * @param {string} bId
     */
    notDuplicates(aId, bId) {
      const set = store.loadNotDuplicates();
      set.add([aId, bId].sort().join('|'));
      ctx.persist(() => store.saveNotDuplicates(set));
      ctx.emit(TOPICS.DATOS);
    },
  };
}

/** Opciones de catálogo con valor vacío inicial «—». @param {readonly {key: string, label: string}[]} list */
const catalogOptions = (list) => [{ value: '', label: '—' }, ...list.map((x) => ({ value: x.key, label: x.label }))];

/** Campos del diálogo de edición de ficha del paciente (incluye DS 41 y pertinencia Rapa Nui). @param {Record<string, string>} f @param {Record<string, string>} person */
function patientEditFields(f, person) {
  const val = (/** @type {string} */ k) => f[k] || '';
  return [
    {
      id: 'paciente_doc_tipo',
      label: 'Tipo de documento',
      value: val('paciente_doc_tipo') || 'rut',
      options: DOC_TIPOS.map((x) => ({ value: x.key, label: x.label })),
    },
    { id: 'paciente_rut', label: 'RUT o N° documento', value: val('paciente_rut'), placeholder: '12.345.678-9' },
    ...profileNameFields(person),
    { id: 'paciente_nombre_social', label: 'Nombre social (Ley 21.120, opcional)', value: val('paciente_nombre_social') },
    { id: 'paciente_fnac', label: 'Fecha de nacimiento', type: 'date', value: val('paciente_fnac') },
    { id: 'paciente_sexo', label: 'Sexo registral', value: val('paciente_sexo'), options: catalogOptions(SEXOS) },
    { id: 'paciente_fono', label: 'Fono', value: val('paciente_fono') },
    { id: 'paciente_prevision', label: 'Previsión', value: val('paciente_prevision'), options: catalogOptions(PREVISIONES) },
    { id: 'paciente_direccion', label: 'Dirección', value: val('paciente_direccion') },
    { id: 'paciente_correo', label: 'Correo electrónico', value: val('paciente_correo') },
    { id: 'paciente_ocupacion', label: 'Ocupación', value: val('paciente_ocupacion') },
    { id: 'paciente_contacto_emergencia', label: 'Contacto de emergencia', value: val('paciente_contacto_emergencia') },
    {
      id: 'paciente_pueblo_originario',
      label: 'Pueblo originario (pertinencia cultural)',
      value: val('paciente_pueblo_originario'),
      options: catalogOptions(PUEBLOS_ORIGINARIOS),
    },
    {
      id: 'paciente_interprete',
      label: '¿Requiere intérprete intercultural?',
      value: val('paciente_interprete'),
      options: [
        { value: '', label: 'No' },
        { value: 'si', label: 'Sí' },
      ],
    },
  ];
}

/** Valida y arma el objeto de campos editados de una ficha de paciente. @param {Record<string, string>} v @param {Record<string, string>} person */
function parsePatientEdit(v, person) {
  const docTipo = v.paciente_doc_tipo || 'rut';
  if (docTipo === 'rut' && v.paciente_rut && !isValidRut(v.paciente_rut)) {
    return { error: 'RUT inválido (revisa el dígito verificador).' };
  }
  const names = profileNameValues(v, person);
  /** @type {Record<string, string>} */
  const out = {
    paciente_doc_tipo: docTipo === 'rut' ? '' : docTipo,
    paciente_rut: v.paciente_rut ? (docTipo === 'rut' ? formatRut(v.paciente_rut) : v.paciente_rut) : '',
    paciente_nombre_social: v.paciente_nombre_social,
    paciente_fnac: v.paciente_fnac,
    paciente_sexo: v.paciente_sexo,
    paciente_fono: v.paciente_fono,
    paciente_prevision: v.paciente_prevision,
    paciente_direccion: v.paciente_direccion,
    paciente_correo: v.paciente_correo,
    paciente_ocupacion: v.paciente_ocupacion,
    paciente_contacto_emergencia: v.paciente_contacto_emergencia,
    paciente_pueblo_originario: v.paciente_pueblo_originario,
    paciente_interprete: v.paciente_interprete,
    ...Object.fromEntries(Object.entries(names).map(([k, x]) => ['paciente_' + k, x])),
  };
  refreshNames(out);
  if (!out.paciente_rut && !out.paciente_nombre?.trim()) return { error: 'Indica al menos el nombre o el RUT.' };
  return { out };
}
