/**
 * Pestaña Ajustes: lista de procedimientos, opciones de PDF/nota, respaldo y zona de cuidado.
 */
import { DEFAULT_PROCS } from '../specialties/activa/config.js';
import { todayIso } from '../core/format.js';
import { buildBackup, parseBackup, mergeBackup, packBackup, unpackBackup, attachmentsToImport } from '../core/backup.js';
import {
  backupCryptoAvailable,
  backupPasswordProblem,
  isEncryptedBackupBytes,
  encryptBackupBytes,
  decryptBackupBytes,
} from '../core/backupCrypto.js';
import { can, PERMISSIONS } from '../core/permissions.js';
import { purgeCandidates, buildPurgeCertificate } from '../core/lifecycle.js';
import { clock } from '../core/clock.js';
import { blankRecord } from '../core/record.js';
import { fmtSize } from '../core/attachments.js';
import { createSecret } from '../core/pseudonym.js';
import { utf8 } from '../lib/sha256.js';
import { $, download, toast } from './dom.js';
import { uiAlert, uiConfirm } from './modal.js';
import { openDialog } from './dialog.js';
import { html, setHtml } from './html.js';
import { TOPICS } from './events.js';

/** @param {import('./context.js').AppContext} ctx */
export function initSettingsView(ctx) {
  $('#ajList').addEventListener('click', async (/** @type {MouseEvent} */ e) => {
    const b = /** @type {Element} */ (e.target).closest('button');
    if (!b) return;
    if (b.id === 'ajReset') {
      if (
        await uiConfirm({
          title: 'Restaurar lista',
          message: '¿Volver a la lista original de procedimientos? Las atenciones guardadas no cambian.',
          okLabel: 'Restaurar',
        })
      ) {
        ctx.setProcs(structuredClone(DEFAULT_PROCS));
      }
      return;
    }
    const i = Number(b.dataset.i);
    const procs = [...ctx.procs];
    if (b.dataset.a === 'rm') {
      if (
        !(await uiConfirm({
          title: 'Quitar procedimiento',
          message: `«${procs[i].n}» se quitará de la lista: deja de mostrarse y de contarse en las atenciones y la estadística de este equipo. Los datos no se borran: si lo restauras, vuelve.`,
          tone: 'danger',
          okLabel: 'Quitar',
        }))
      ) {
        return;
      }
      procs.splice(i, 1);
    } else if (b.dataset.a === 'up' && i > 0) {
      [procs[i - 1], procs[i]] = [procs[i], procs[i - 1]];
    } else if (b.dataset.a === 'pio') {
      procs[i] = { ...procs[i], pio: procs[i].pio ? 0 : 1 };
    } else if (b.dataset.a === 'desc') {
      procs[i] = { ...procs[i], desc: procs[i].desc ? 0 : 1 };
    }
    ctx.setProcs(procs);
  });
  $('#ajAdd').addEventListener('click', () => {
    const n = $('#ajNew').value.trim();
    if (!n) return;
    if (ctx.procs.some((p) => p.n.toLowerCase() === n.toLowerCase())) {
      toast('Ese procedimiento ya está en la lista');
      return;
    }
    ctx.setProcs([...ctx.procs, { id: 'c_' + Date.now().toString(36), n, pio: $('#ajPio').checked ? 1 : 0 }]);
    $('#ajNew').value = '';
    $('#ajPio').checked = false;
  });

  const saveSettings = () => {
    ctx.settings = {
      ...ctx.settings,
      pdfFlatten: $('#setFlatten').checked,
      pdfFooter: $('#setFooter').checked,
      notaPie: $('#setPie').value,
      deviceName: $('#setDevice').value.trim(),
    };
    ctx.store.saveSettings(ctx.settings);
  };
  ['#setFlatten', '#setFooter'].forEach((s) => $(s).addEventListener('change', saveSettings));
  ['#setPie', '#setDevice'].forEach((s) => $(s).addEventListener('change', saveSettings));

  $('#bkExp').addEventListener('click', () => void startBackupExport(ctx));
  $('#bkImpBtn').addEventListener('click', () => $('#bkImp').click());
  $('#bkImp').addEventListener('change', async (/** @type {Event} */ e) => {
    const input = /** @type {HTMLInputElement} */ (e.target);
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    await runBackupImport(ctx, file);
  });

  $('#purgeOp').addEventListener('change', () => updatePurgePreview(ctx));
  $('#purgeDays').addEventListener('change', () => updatePurgePreview(ctx));
  $('#purgeBtn').addEventListener('click', () => void runControlledPurge(ctx));
  ctx.on(TOPICS.DATOS, () => renderPurgeControls(ctx));

  $('#anRegen').addEventListener('click', async () => {
    const ok = await uiConfirm({
      title: 'Nueva clave de seudonimización',
      message:
        'Con una clave nueva, los mismos pacientes tendrán códigos distintos en las próximas exportaciones, y las anteriores ya no coincidirán.',
      tone: 'warn',
      okLabel: 'Generar clave nueva',
    });
    if (!ok) return;
    ctx.store.saveSecret(createSecret());
    ctx.reload();
    toast('Nueva clave generada');
  });
  $('#wipe').addEventListener('click', async () => {
    const n = ctx.records.length;
    if (!n) return toast('No hay atenciones que borrar');
    const syncNote = ctx.sync?.enabled
      ? '\n\nSolo se borran en ESTE equipo: con la sincronización activa, las atenciones de los demás equipos se volverán a descargar.'
      : '';
    const ok = await uiConfirm({
      title: 'Borrar atenciones de este equipo',
      message: `Se borrarán las ${n} atenciones guardadas en este equipo. Descarga un respaldo antes.${syncNote}`,
      tone: 'danger',
      okLabel: `Borrar ${n} atenciones`,
    });
    if (ok) {
      ctx.store.saveRecords([]);
      ctx.reload();
    }
  });
}

/** Respaldo leído y validado (ver parseBackup). @typedef {ReturnType<typeof parseBackup>} RespaldoEntrante */

/**
 * Reúne los datos y adjuntos locales para armar un respaldo.
 * @param {import('./context.js').AppContext} ctx
 */
async function collectBackupPayload(ctx) {
  const { store } = ctx;
  const attachments = store.supportsAttachments() ? store.loadAttachments() : [];
  const data = buildBackup({
    records: ctx.records,
    futureRecords: store.loadFutureRecords(),
    procs: ctx.procs,
    anonSecret: store.loadSecret(),
    practica: ctx.practice,
    auditDocs: store.loadAuditDocs(),
    patients: store.loadPatients(),
    attachments,
  });
  /** @type {Map<string, Uint8Array>} */
  const contents = new Map();
  if (attachments.length) {
    const have = new Set(await store.attachmentDataIds());
    for (const a of attachments) {
      const d = have.has(a.id) ? await store.loadAttachmentData(a.id) : undefined;
      if (d) contents.set(a.id, d.bytes);
    }
  }
  return { data, contents };
}

/**
 * Inicia la descarga de respaldo: en datos reales pide clave para cifrarlo con AES-256-GCM;
 * en modo práctica (datos ficticios) descarga sin cifrar.
 * @param {import('./context.js').AppContext} ctx
 */
async function startBackupExport(ctx) {
  if (!can(ctx.accounts?.user, PERMISSIONS.AJUSTES)) {
    toast('Solo los administradores pueden descargar respaldos.');
    return;
  }
  if (ctx.practice) return finishBackupExport(ctx, null);
  if (!backupCryptoAvailable()) {
    const ok = await uiConfirm({
      title: 'Respaldo sin cifrar',
      message: 'Este navegador no permite cifrar archivos al abrir la app localmente (file://). ¿Descargar sin cifrar igual?',
      tone: 'warn',
      okLabel: 'Descargar sin cifrar',
    });
    if (ok) await finishBackupExport(ctx, null);
    return;
  }
  openDialog({
    title: 'Cifrar respaldo',
    okLabel: 'Descargar cifrado',
    fields: [
      { id: 'pass', label: 'Clave del respaldo (mínimo 8 caracteres)', type: 'password', placeholder: 'Guárdala en un lugar seguro' },
      { id: 'pass2', label: 'Repite la clave', type: 'password', placeholder: 'Repite la misma clave' },
    ],
    onSave: (v) => {
      const err = backupPasswordProblem(v.pass);
      if (err) return err;
      if (v.pass !== v.pass2) return 'Las claves no coinciden.';
      setTimeout(() => {
        void finishBackupExport(ctx, v.pass);
      }, 0);
      return null;
    },
  });
}

/**
 * Genera y descarga el archivo de respaldo (cifrado si hay clave).
 * @param {import('./context.js').AppContext} ctx
 * @param {string | null} password
 */
async function finishBackupExport(ctx, password) {
  const { data, contents } = await collectBackupPayload(ctx);
  if (password) {
    const raw = contents.size ? packBackup(data, contents) : utf8(JSON.stringify(data));
    const envelope = await encryptBackupBytes(raw, { contentKind: contents.size ? 'zip' : 'json', password });
    download(envelope, `respaldo_oftalmo_${todayIso()}.hhrbk.json`, 'application/json');
    toast(
      contents.size
        ? `Respaldo cifrado descargado (con ${contents.size} adjunto(s), ${fmtSize(envelope.length)})`
        : 'Respaldo cifrado descargado',
    );
  } else if (contents.size) {
    const zip = packBackup(data, contents);
    download(
      new Blob([/** @type {BlobPart} */ (zip)], { type: 'application/zip' }),
      `respaldo_oftalmo_${todayIso()}.zip`,
      'application/zip',
    );
    toast(`Respaldo descargado (con ${contents.size} adjunto(s), ${fmtSize(zip.length)})`);
  } else {
    download(JSON.stringify(data), `respaldo_oftalmo_${todayIso()}.json`, 'application/json');
    toast('Respaldo descargado');
  }
  ctx.persist(() => ctx.store.saveLastBackup(Date.now()));
  ctx.accounts?.event('respaldo.descargar', undefined, { n: ctx.records.length });
}

/** Pide la clave para abrir un respaldo cifrado; null si el usuario cancela. @returns {Promise<string | null>} */
function askBackupPassword() {
  return new Promise((resolve) => {
    /** @type {string | null} */
    let pass = null;
    openDialog({
      title: 'Respaldo cifrado',
      okLabel: 'Descifrar e importar',
      fields: [{ id: 'pass', label: 'Clave del respaldo', type: 'password', placeholder: 'Ingresa la clave con que se cifró' }],
      onSave: (v) => {
        if (!v.pass) return 'Escribe la clave del respaldo.';
        pass = v.pass;
        return null;
      },
      onClose: (saved) => resolve(saved ? pass : null),
    });
  });
}

/**
 * Importa un archivo de respaldo (cifrado v4 o heredado v1–v3 / ZIP).
 * @param {import('./context.js').AppContext} ctx
 * @param {File} file
 */
async function runBackupImport(ctx, file) {
  if (!can(ctx.accounts?.user, PERMISSIONS.AJUSTES)) {
    toast('Solo los administradores pueden importar respaldos.');
    return;
  }
  try {
    /** @type {Uint8Array} */
    let bytes = new Uint8Array(await file.arrayBuffer());
    if (isEncryptedBackupBytes(bytes)) {
      if (!backupCryptoAvailable()) {
        throw new Error('Este navegador no permite descifrar respaldos cifrados. Abre la app desde su dirección https.');
      }
      const pass = await askBackupPassword();
      if (!pass) return;
      bytes = (await decryptBackupBytes(bytes, pass)).bytes;
    }
    const { text, contents } = unpackBackup(bytes);
    const incoming = parseBackup(text);
    assertSameMode(incoming, Boolean(ctx.practice));
    const localData = {
      records: ctx.records,
      futureRecords: ctx.store.loadFutureRecords(),
      procs: ctx.procs,
      auditDocs: ctx.store.loadAuditDocs(),
      patients: ctx.store.loadPatients(),
    };
    const merged = await mergeWithConfirm(localData, incoming);
    ctx.store.saveRecords([...merged.records, ...merged.futureRecords]);
    ctx.store.saveAuditDocs(merged.auditDocs);
    ctx.store.savePatients(merged.patients);
    ctx.store.saveProcs(merged.procs);
    const attMsg = await importAttachments(ctx, incoming, contents);
    const keyMsg = adoptSecret(ctx, incoming);
    ctx.reload();
    ctx.sync?.schedule();
    ctx.accounts?.event('respaldo.importar', undefined, { n: merged.added + merged.updated });
    uiAlert({
      title: 'Respaldo importado',
      message: `${merged.added} nuevas, ${merged.updated} actualizadas y ${merged.unchanged} sin cambios.${attMsg}${keyMsg}`,
      tone: 'ok',
    });
  } catch (err) {
    uiAlert({ title: 'No se pudo importar', message: /** @type {Error} */ (err).message, tone: 'danger' });
  }
}

/**
 * Los datos de ejemplo nunca entran a los datos reales (ni al revés).
 * @param {RespaldoEntrante} incoming
 * @param {boolean} practice si la app está en modo práctica
 */
function assertSameMode(incoming, practice) {
  if (incoming.practica !== practice) {
    throw new Error(
      incoming.practica
        ? 'Es un respaldo del modo práctica (datos de ejemplo): no se importa a los datos reales.'
        : 'En el modo práctica solo se importan respaldos del modo práctica.',
    );
  }
}

/**
 * Combina el respaldo con los datos locales. Si trae atenciones de una versión
 * más nueva que reemplazarían las existentes, pregunta antes de reemplazarlas.
 * @param {Parameters<typeof mergeBackup>[0]} localData
 * @param {RespaldoEntrante} incoming
 */
async function mergeWithConfirm(localData, incoming) {
  const merged = mergeBackup(localData, incoming);
  if (!merged.futureConflicts.length) return merged;
  const replace = await uiConfirm({
    title: 'Atenciones de una versión más nueva',
    message: `El respaldo trae ${merged.futureConflicts.length} atención(es) de una versión más nueva de la app que reemplazarían atenciones existentes en este equipo. Si no reconoces este archivo, no las reemplaces.`,
    tone: 'warn',
    okLabel: 'Reemplazar',
    cancelLabel: 'Mantener las actuales',
  });
  return replace ? mergeBackup(localData, incoming, { allowFutureOverride: true }) : merged;
}

/**
 * Importa los adjuntos del respaldo: primero el contenido (verificado), luego sus metadatos.
 * @param {import('./context.js').AppContext} ctx
 * @param {RespaldoEntrante} incoming
 * @param {Map<string, Uint8Array>} contents contenido de los adjuntos (del ZIP)
 * @returns {Promise<string>} el texto que se agrega al aviso final ('' si no hay nada que decir)
 */
async function importAttachments(ctx, incoming, contents) {
  if (!incoming.attachments?.length || !ctx.store.supportsAttachments()) return '';
  const att = await attachmentsToImport(incoming.attachments, contents, (id) => Boolean(ctx.store.getAttachment(id)));
  for (const [id, bytes] of att.contents) await ctx.store.saveAttachmentData(id, bytes);
  ctx.store.saveAttachments(att.metas);
  let msg = '';
  if (att.metas.length) msg = `\n\n${att.metas.length} adjunto(s) nuevo(s).`;
  if (att.rechazados.length) msg += ` No se importó el contenido dañado de: ${att.rechazados.join(', ')}.`;
  return msg;
}

/**
 * Clave de seudonimización del respaldo: se adopta si este equipo no tiene una;
 * si tiene otra, se mantiene la local.
 * @param {import('./context.js').AppContext} ctx
 * @param {RespaldoEntrante} incoming
 * @returns {string} el texto que se agrega al aviso final ('' si no hay nada que decir)
 */
function adoptSecret(ctx, incoming) {
  const local = ctx.store.loadSecret();
  if (incoming.anonSecret && !local) {
    ctx.store.saveSecret(incoming.anonSecret);
    return '\n\nSe adoptó la clave de seudonimización del respaldo.';
  }
  if (incoming.anonSecret && local && incoming.anonSecret !== local) {
    return '\n\nOjo: el respaldo trae otra clave de seudonimización; se mantiene la de este equipo.';
  }
  return '';
}

/** Dibuja la lista de procedimientos y los ajustes guardados. @param {import('./context.js').AppContext} ctx */
export function renderSettings(ctx) {
  const procRows = ctx.procs.map(
    (p, i) => html`<div class="it"><div class="t"><b>${p.n}</b></div>
        <button type="button" data-perm="ajustes" class="chip mini piotg${p.pio ? ' on' : ''}" data-a="pio" data-i="${i}" aria-pressed="${String(!!p.pio)}"
          aria-label="Pide PIO por ojo en ${p.n}" title="${p.pio ? 'Pide PIO por ojo (clic para quitar)' : 'Pedir PIO por ojo'}">${p.pio ? 'PIO' : '+ PIO'}</button>
        <button type="button" data-perm="ajustes" class="chip mini piotg${p.desc ? ' on' : ''}" data-a="desc" data-i="${i}" aria-pressed="${String(!!p.desc)}"
          aria-label="Texto: admite descripción en ${p.n}" title="${p.desc ? 'Admite una descripción en texto (clic para quitar)' : 'Permitir una descripción en texto'}">${p.desc ? 'Texto' : '+ Texto'}</button>
        <button type="button" class="ib sm" data-perm="ajustes" data-a="up" data-i="${i}" title="Subir" aria-label="Subir"${i ? '' : html` disabled`}><svg aria-hidden="true"><use href="#i-up"/></svg></button>
        <button type="button" class="ib sm danger" data-perm="ajustes" data-a="rm" data-i="${i}" title="Quitar" aria-label="Quitar"><svg aria-hidden="true"><use href="#i-trash"/></svg></button></div>`,
  );
  setHtml(
    $('#ajList'),
    html`${procRows}<div class="it"><div class="t"></div><button type="button" class="btn sm" id="ajReset" data-perm="ajustes">Restaurar lista original</button></div>`,
  );
  $('#setFlatten').checked = !!ctx.settings.pdfFlatten;
  $('#setFooter').checked = !!ctx.settings.pdfFooter;
  $('#setPie').value = ctx.settings.notaPie || '';
  $('#setDevice').value = ctx.settings.deviceName || '';
  renderPurgeControls(ctx);
}

/** Rellena el selector de operativos para purga controlada y actualiza el resumen previo. @param {import('./context.js').AppContext} ctx */
function renderPurgeControls(ctx) {
  const sel = $('#purgeOp');
  const cur = sel.value;
  const ops = [...new Set([...ctx.operativos.map((o) => o.nombre), ...ctx.records.map((r) => r.f?.operativo).filter(Boolean)])].sort(
    (a, b) => a.localeCompare(b, 'es'),
  );
  setHtml(sel, html`<option value="">Todos los operativos</option>${ops.map((o) => html`<option value="${o}">${o}</option>`)}`);
  sel.value = ops.includes(cur) ? cur : '';
  updatePurgePreview(ctx);
}

/** Calcula y muestra cuántas atenciones cumplen criterio de purga (y cuántas quedan protegidas). @param {import('./context.js').AppContext} ctx */
function updatePurgePreview(ctx) {
  const operativo = $('#purgeOp').value;
  const minAgeDays = Number($('#purgeDays').value) || 0;
  const { eligible, skippedPending, skippedRecent } = purgeCandidates(ctx.records, { operativo, minAgeDays });
  const parts = [
    `${eligible.length} elegible(s) para purga`,
    skippedPending.length && `${skippedPending.length} pendiente(s) de Eloísa (protegidas)`,
    skippedRecent.length && `${skippedRecent.length} volcada(s) hace menos de ${minAgeDays} días (conservadas)`,
  ].filter(Boolean);
  $('#purgePreview').textContent = parts.join(' · ') + '.';
  $('#purgeBtn').disabled = !eligible.length;
}

/** Elimina del almacenamiento local las atenciones purgadas, registra tombstones y limpia borrador/adjuntos. @param {import('./context.js').AppContext} ctx @param {import('../domain').AtencionGuardada[]} eligible */
function executePurgeDeletion(ctx, eligible) {
  const purgedIds = new Set(eligible.map((r) => r.id));
  const done = ctx.persist(() => {
    for (const r of eligible) {
      ctx.records = ctx.store.deleteRecord(r.id);
      ctx.store.addTombstone(r.id, Math.max(clock.tick(), (r.updated || 0) + 1));
    }
  });
  if (!done) return false;
  for (const r of eligible) ctx.removeAttachmentsOf(ctx.store.loadAttachments(r.id));
  if (ctx.rec.id && purgedIds.has(ctx.rec.id)) {
    ctx.rec = blankRecord(ctx.store.loadMedico());
    ctx.snap = structuredClone(ctx.rec);
    ctx.dirty = false;
    ctx.persist(() => ctx.store.saveDraft(ctx.rec));
  }
  return true;
}

/** Pide confirmación al administrador mostrando elegibles y protegidas. @param {{eligibleCount: number, pendingCount: number, operativo: string}} o */
function confirmControlledPurge({ eligibleCount, pendingCount, operativo }) {
  const scope = operativo ? `del operativo «${operativo}»` : 'de todos los operativos';
  const protectedNote = pendingCount
    ? `\n\nQuedan protegidas (NO se borran) ${pendingCount} atención(es) pendientes de volcar a Eloísa.`
    : '';
  return uiConfirm({
    title: 'Purga controlada de registros en Eloísa',
    message: `Se descargará el Acta de Purga (con huella SHA-256) y luego se eliminarán ${eligibleCount} atención(es) ${scope} ya volcadas a Eloísa.${protectedNote}`,
    tone: 'danger',
    okLabel: `Purgar ${eligibleCount} atención(es)`,
  });
}

/**
 * Ejecuta la purga controlada (Opción A): descarga Acta de Purga con SHA-256,
 * elimina únicamente registros ya marcados en Eloísa y registra auditoría.
 * @param {import('./context.js').AppContext} ctx
 */
async function runControlledPurge(ctx) {
  if (!can(ctx.accounts?.user, PERMISSIONS.AJUSTES)) return toast('Solo los administradores pueden ejecutar la purga controlada.');
  const operativo = $('#purgeOp').value;
  const minAgeDays = Number($('#purgeDays').value) || 0;
  const { eligible, skippedPending } = purgeCandidates(ctx.records, { operativo, minAgeDays });
  if (!eligible.length) return toast('No hay atenciones volcadas a Eloísa que cumplan el criterio.');
  if (!(await confirmControlledPurge({ eligibleCount: eligible.length, pendingCount: skippedPending.length, operativo }))) return;
  await ctx.ensureUser();
  const author = ctx.author();
  const cert = buildPurgeCertificate({
    records: eligible,
    operativo,
    minAgeDays,
    autor: author.autor || author.equipo,
    autorId: author.autorId || author.equipoId,
    equipo: author.equipo,
  });
  download(cert.text, cert.fileName, 'text/plain;charset=utf-8');
  if (!executePurgeDeletion(ctx, eligible)) return;
  ctx.accounts?.event('operativo.purgar', undefined, { n: eligible.length });
  ctx.sync?.schedule();
  ctx.reload();
  toast(`Purga completada: ${eligible.length} atención(es) eliminada(s) y Acta descargada.`, 4500);
}
