/**
 * Salidas de una atención: PDF y nota, y clave de seudonimización.
 */
import { buildAttentionPdf, pdfFileName } from '../../specialties/activa/index.js';
import { createSecret } from '../../core/pseudonym.js';
import { attentionsOf } from '../../core/patient.js';
import { packPatientDossier } from '../../core/patientDossier.js';
import { buildFhirBundle, fhirFileName } from '../../core/fhir.js';
import { can, PERMISSIONS } from '../../core/permissions.js';
import { toast, download, copyText } from '../dom.js';
import { withBusy } from '../busy.js';
import { uiCopy } from '../modal.js';
import { openMenu } from '../menu.js';
import { appendAnnexes } from '../../core/pdfAnexos.js';
import { kindOf } from '../../core/attachments.js';
import { toPng } from '../images.js';

/**
 * Cómo entra un adjunto al PDF: JPEG/PNG como página, otras imágenes
 * convertidas a PNG (si el navegador puede leerlas), PDF con sus páginas, y el
 * resto incrustado.
 * @param {{nombre: string, tipo: string}} m
 * @param {Uint8Array | null} bytes
 * @returns {Promise<import('../../core/pdfAnexos.js').Anexo>}
 */
async function annexFrom(m, bytes) {
  const base = { nombre: m.nombre, tipo: m.tipo, bytes };
  if (!bytes) return { ...base, como: 'incrustar' };
  const kind = kindOf(m.tipo, m.nombre);
  if (kind === 'imagen') return { ...base, como: /png/i.test(m.tipo) || /\.png$/i.test(m.nombre) ? 'imagen-png' : 'imagen-jpg' };
  if (kind === 'imagen-otra') {
    const png = await toPng(bytes, m.tipo);
    return png ? { ...base, bytes: png, como: 'imagen-png' } : { ...base, como: 'incrustar' };
  }
  if (kind === 'pdf') return { ...base, como: 'pdf' };
  return { ...base, como: 'incrustar' };
}

/**
 * Atención guardada o la que está en edición (`ctx.rec`, que el contexto declara
 * con la forma de una atención en blanco; ver core/record.js).
 * @typedef {import('../../domain').Atencion | import('../../core/record.js').AtencionEnBlanco} AtencionDeSalida
 */

/**
 * Carga metadatos y bytes locales de los adjuntos de una atención para el expediente del paciente.
 * @param {ReturnType<import('../../storage/store.js').createStore>} store
 * @param {string} recId
 * @param {import('../../domain').Adjunto[]} attachments
 * @param {Map<string, Uint8Array>} attachmentBytes
 */
async function collectRecordAttachments(store, recId, attachments, attachmentBytes) {
  if (!store.supportsAttachments()) return;
  for (const m of store.loadAttachments(recId)) {
    attachments.push(m);
    const d = await store.loadAttachmentData(m.id);
    if (d?.bytes) attachmentBytes.set(m.id, d.bytes);
  }
}

/**
 * @param {import("../context.js").AppContext} ctx contexto de la aplicación (ver ui/context.js)
 * @param {ReturnType<import('../../storage/store.js').createStore>} store
 * @returns {import('../contract').OutputActions}
 */
export function outputActions(ctx, store) {
  /**
   * Descarga la hoja sola y avisa (con las secciones que pasaron a la hoja complementaria).
   * @param {import('../../domain').Atencion} rec
   * @param {{bytes: Uint8Array, overflow: string[]}} r PDF de la hoja
   */
  function downloadSheet(rec, r) {
    download(r.bytes, pdfFileName(rec), 'application/pdf');
    if (rec.id) ctx.accounts?.event('atencion.pdf', rec.id);
    toast(
      r.overflow.length ? `PDF descargado (con hoja complementaria: ${r.overflow.join(', ')})` : 'PDF descargado',
      r.overflow.length ? 4000 : 2200,
    );
  }

  /**
   * Descarga la hoja seguida de los adjuntos en un solo PDF y avisa qué quedó
   * incrustado o aún no llega a este equipo.
   * @param {import('../../domain').Atencion} rec
   * @param {Uint8Array} sheet PDF de la hoja
   * @param {ReturnType<typeof store.loadAttachments>} metas adjuntos de la atención
   */
  async function downloadWithAnnexes(rec, sheet, metas) {
    const anexos = [];
    for (const m of metas) {
      const data = await store.loadAttachmentData(m.id);
      anexos.push(await annexFrom(m, data?.bytes || null));
    }
    const out = await appendAnnexes(sheet, anexos);
    download(out.bytes, pdfFileName(rec).replace(/\.pdf$/i, '_con_anexos.pdf'), 'application/pdf');
    if (rec.id) ctx.accounts?.event('atencion.pdf', rec.id, { n: metas.length });
    const notes = [
      out.incrustados.length && `${out.incrustados.length} dentro del PDF (panel de adjuntos)`,
      out.faltantes.length && `${out.faltantes.length} aún no llegan a este equipo`,
    ].filter(Boolean);
    toast(`PDF con anexos descargado${notes.length ? ` · ${notes.join(' · ')}` : ''}`, notes.length ? 5000 : 2500);
  }

  return {
    /**
     * Descarga el PDF de la atención: un menú junto al botón ofrece «PDF»
     * (la hoja) o «PDF + adjuntos» (en el mismo documento, ver core/pdfAnexos.js).
     * @param {AtencionDeSalida} atencion
     * @param {HTMLButtonElement} button
     * @returns {Promise<void>}
     */
    async downloadPdf(atencion, button) {
      // La atención en edición tiene la misma forma; solo se declara distinto (ver AtencionDeSalida).
      const rec = /** @type {import('../../domain').Atencion} */ (atencion);
      const metas = rec.id ? store.loadAttachments(rec.id) : [];
      const n = metas.length;
      const clinical = can(ctx.accounts?.user, PERMISSIONS.VER_CLINICO);
      const choice = await openMenu(
        button,
        [
          { value: 'pdf', label: 'PDF', hint: 'Hoja de la atención' },
          {
            value: 'anexos',
            label: 'PDF + adjuntos',
            hint: n ? `La hoja y ${n} ${n === 1 ? 'adjunto' : 'adjuntos'} en un solo PDF` : 'Esta atención no tiene adjuntos',
            disabled: !n,
          },
          {
            value: 'fhir',
            label: 'HL7 FHIR Core-CL (JSON)',
            hint: clinical
              ? 'Interoperabilidad estructurada con CIE-10 hacia Eloísa (Ley 21.668)'
              : 'Solo disponible para usuarios clínicos',
            disabled: !clinical,
          },
        ],
        { label: 'Descargar PDF' },
      );
      if (!choice) return undefined;
      if (choice === 'fhir') {
        const patient = rec.pacienteId ? store.getPatient(rec.pacienteId) : null;
        const bundle = buildFhirBundle(rec, { patient, procs: ctx.procs, noteText: ctx.note(rec) });
        download(JSON.stringify(bundle, null, 2), fhirFileName(rec), 'application/fhir+json');
        if (rec.id) ctx.accounts?.event('atencion.fhir', rec.id);
        toast('Bundle HL7 FHIR Core-CL descargado');
        return undefined;
      }
      const withAnnexes = choice === 'anexos';
      return withBusy(button, async () => {
        const r = await buildAttentionPdf(ctx.templateBytes(), rec, ctx.procs, ctx.pdfOptions());
        if (withAnnexes) await downloadWithAnnexes(rec, r.bytes, metas);
        else downloadSheet(rec, r);
      });
    },

    /** @param {AtencionDeSalida} rec */
    async copyNote(rec) {
      const text = ctx.note(rec);
      if (rec.id) ctx.accounts?.event('atencion.nota', rec.id);
      if (await copyText(text)) toast('Nota para Eloísa copiada');
      else {
        uiCopy({
          title: 'Copiar nota',
          message: 'El navegador no permitió copiar automáticamente. El texto ya está seleccionado: cópialo con Ctrl/⌘ + C.',
          copyText: text,
        });
      }
    },

    /**
     * Descarga la copia íntegra del expediente del paciente (carátula, JSON portable,
     * PDFs de todas sus atenciones y adjuntos locales) y audita `ficha.copia_paciente`.
     * @param {string} pacienteId
     * @param {HTMLButtonElement} button
     */
    async exportPatientDossier(pacienteId, button) {
      const patient = store.getPatient(pacienteId);
      if (!patient) return;
      await withBusy(button, async () => {
        const recs = attentionsOf(ctx.records, pacienteId, { includeVoided: true });
        const pdfs = [];
        const auditDocs = [];
        /** @type {import('../../domain').Adjunto[]} */
        const attachments = [];
        /** @type {Map<string, Uint8Array>} */
        const attachmentBytes = new Map();
        const opts = ctx.pdfOptions();
        const tpl = ctx.templateBytes();
        for (const r of recs) {
          const built = await buildAttentionPdf(tpl, r, ctx.procs, opts);
          pdfs.push({ name: pdfFileName(r), bytes: built.bytes });
          if (r.id) {
            const entries = store.auditFor(r.id);
            if (entries.length) auditDocs.push({ id: 'b_' + r.id, atencionId: r.id, entries });
            await collectRecordAttachments(store, r.id, attachments, attachmentBytes);
          }
        }
        const pack = packPatientDossier({ patient, records: recs, procs: ctx.procs, pdfs, auditDocs, attachments, attachmentBytes });
        download(new Blob([/** @type {BlobPart} */ (pack.bytes)], { type: 'application/zip' }), pack.fileName, 'application/zip');
        ctx.accounts?.event('ficha.copia_paciente', pacienteId, { n: recs.length });
        const missing = pack.missingAttachments ? ` (${pack.missingAttachments} adjunto(s) aún no están en este equipo)` : '';
        toast(`Expediente íntegro descargado (${recs.length} atención(es))${missing}`, missing ? 5000 : 3000);
      });
    },

    /** Clave de seudonimización del equipo (se crea si no existe). */
    ensureSecret() {
      const saved = store.loadSecret();
      if (saved) return saved;
      const s = createSecret();
      ctx.persist(() => store.saveSecret(s));
      return s;
    },
  };
}
