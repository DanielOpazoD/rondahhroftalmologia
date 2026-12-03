/**
 * Módulo ARSOP y bloqueo temporal de tratamiento (M-11 — Ley N° 21.719 Arts. 5–11):
 *  - Diálogo por paciente (desde la ficha en Pacientes) para registrar solicitudes
 *    ARSOP (plazo automático de 30 días corridos) o activar/levantar bloqueo temporal.
 *  - Tablero administrativo (`#arsopCard` en Ajustes → Administración) con contador
 *    de plazo, resolución auditable y descarga Excel.
 */
import {
  ARSOP_TYPES,
  ARSOP_STATES,
  arsopTypeLabel,
  arsopStateLabel,
  arsopDeadline,
  arsopSummary,
  allArsopRequests,
  addArsopRequest,
  updateArsopRequest,
  isPatientBlocked,
  patientBlockState,
  setPatientBlock,
} from '../core/arsop.js';
import { patientLabel, isDeletedPatient, isCanonicalPatient } from '../core/patient.js';
import { fmtDate, todayIso } from '../core/format.js';
import { clock } from '../core/clock.js';
import { buildXlsx, XLSX_MIME } from '../lib/xlsx.js';
import { $, download, toast } from './dom.js';
import { html, setHtml } from './html.js';
import { openDialog } from './dialog.js';
import { uiConfirm } from './modal.js';
import { TOPICS } from './events.js';

/** @typedef {import('./context.js').AppContext} AppContext */
/** @typedef {import('../domain').Paciente} Paciente */

/** Opciones de catálogo para `openDialog`. @param {readonly {key: string, label: string}[]} list */
const toOptions = (list) => list.map((x) => ({ value: x.key, label: x.label }));

/** Clase visual del badge de plazo ARSOP. @param {ReturnType<typeof arsopDeadline>} d */
const deadlineClass = (d) => (d.cerrada ? 'state done' : d.vencida ? 'state bad' : d.porVencer ? 'state pend' : 'tag soft');

/** Persiste una ficha de paciente actualizada, emite auditoría y dispara sincronización. @param {AppContext} ctx @param {Paciente} next @param {string} ev */
function savePatientCompliance(ctx, next, ev) {
  const ok = ctx.persist(() => ctx.store.upsertPatient(next));
  if (!ok) return false;
  ctx.accounts?.event(ev, next.id);
  ctx.sync?.schedule();
  ctx.emit(TOPICS.DATOS);
  return true;
}

/**
 * Abre el diálogo para registrar una nueva solicitud ARSOP sobre `patient`.
 * @param {AppContext} ctx
 * @param {Paciente} patient
 */
export function openNewArsopDialog(ctx, patient) {
  openDialog({
    title: `Solicitud ARSOP · ${patientLabel(patient)}`,
    okLabel: 'Registrar solicitud',
    fields: [
      { id: 'tipo', label: 'Derecho ejercido (Ley 21.719)', value: 'acceso', options: toOptions(ARSOP_TYPES) },
      { id: 'solicitante', label: 'Solicitante (titular o representante)', value: 'Titular', placeholder: 'Nombre o vínculo' },
      { id: 'fechaIngreso', label: 'Fecha de ingreso', type: 'date', value: todayIso() },
      {
        id: 'detalle',
        label: 'Detalle de la solicitud',
        type: 'textarea',
        placeholder: 'Describe lo solicitado (plazo legal automático: 30 días corridos).',
      },
      {
        id: 'bloquear',
        label: '¿Aplicar bloqueo temporal de tratamiento mientras se resuelve?',
        value: 'no',
        options: [
          { value: 'no', label: 'No' },
          { value: 'si', label: 'Sí, bloquear temporalmente (Art. 7 / 8 bis)' },
        ],
      },
    ],
    onSave: (v) => {
      try {
        const at = clock.tick();
        const autor = ctx.author().autor || '';
        const { patient: withReq } = addArsopRequest(patient, {
          tipo: /** @type {import('../core/arsop.js').TipoArsop} */ (v.tipo),
          solicitante: v.solicitante,
          fechaIngreso: v.fechaIngreso,
          detalle: v.detalle,
          autor,
          at,
        });
        const finalPat =
          v.bloquear === 'si'
            ? setPatientBlock(withReq, {
                activo: true,
                motivo: `Solicitud ARSOP (${arsopTypeLabel(v.tipo)}): ${v.detalle}`,
                autor,
                at: clock.tick(),
              })
            : withReq;
        if (!savePatientCompliance(ctx, finalPat, 'arsop.crear')) return 'No se pudo guardar en este equipo.';
        if (v.bloquear === 'si') ctx.accounts?.event('paciente.bloquear', finalPat.id);
        toast('Solicitud ARSOP registrada (plazo 30 días corridos)');
        return null;
      } catch (e) {
        return /** @type {Error} */ (e).message;
      }
    },
  });
}

/**
 * Activa o levanta el bloqueo temporal de tratamiento de una ficha de paciente (Ley 21.719).
 * @param {AppContext} ctx
 * @param {Paciente} patient
 */
export async function togglePatientBlockDialog(ctx, patient) {
  const blocked = isPatientBlocked(patient);
  const current = patientBlockState(patient);
  if (blocked) {
    const ok = await uiConfirm({
      title: 'Levantar bloqueo temporal (ARSOP)',
      message: `Esta ficha tiene bloqueo temporal activo${current?.motivo ? ` (${current.motivo})` : ''}. ¿Confirmas levantar el bloqueo?`,
      tone: 'warn',
      okLabel: 'Levantar bloqueo',
    });
    if (!ok) return;
    const next = setPatientBlock(patient, {
      activo: false,
      motivo: 'Bloqueo levantado',
      autor: ctx.author().autor || '',
      at: clock.tick(),
    });
    if (savePatientCompliance(ctx, next, 'paciente.desbloquear')) toast('Bloqueo temporal levantado');
    return;
  }
  openDialog({
    title: `Bloquear tratamiento · ${patientLabel(patient)}`,
    okLabel: 'Aplicar bloqueo',
    fields: [
      {
        id: 'motivo',
        label: 'Motivo / referencia ARSOP (obligatorio)',
        type: 'textarea',
        placeholder: 'Ej. Solicitud de oposición / rectificación en revisión OIRS',
      },
    ],
    onSave: ({ motivo }) => {
      try {
        const next = setPatientBlock(patient, { activo: true, motivo, autor: ctx.author().autor || '', at: clock.tick() });
        if (!savePatientCompliance(ctx, next, 'paciente.bloquear')) return 'No se pudo guardar en este equipo.';
        toast('Bloqueo temporal de tratamiento activado');
        return null;
      } catch (e) {
        return /** @type {Error} */ (e).message;
      }
    },
  });
}

/** Abre el diálogo para actualizar o resolver una solicitud ARSOP existente. @param {AppContext} ctx @param {Paciente} patient @param {import('../core/arsop.js').SolicitudArsop} req */
function openManageArsopDialog(ctx, patient, req) {
  openDialog({
    title: `Gestionar ARSOP · ${patientLabel(patient)}`,
    okLabel: 'Guardar estado',
    fields: [
      { id: 'estado', label: 'Estado', value: req.estado, options: toOptions(ARSOP_STATES) },
      { id: 'fechaResolucion', label: 'Fecha de resolución (si aplica)', type: 'date', value: req.fechaResolucion || todayIso() },
      {
        id: 'resolucion',
        label: 'Detalle / fundamento de respuesta',
        type: 'textarea',
        value: req.resolucion || '',
        placeholder: 'Obligatorio para marcar como resuelta o rechazada.',
      },
    ],
    onSave: (v) => {
      try {
        const { patient: next } = updateArsopRequest(patient, req.id, {
          estado: /** @type {import('../core/arsop.js').EstadoArsop} */ (v.estado),
          resolucion: v.resolucion,
          fechaResolucion: v.fechaResolucion,
          at: clock.tick(),
        });
        if (!savePatientCompliance(ctx, next, 'arsop.resolver')) return 'No se pudo guardar en este equipo.';
        toast('Solicitud ARSOP actualizada');
        return null;
      } catch (e) {
        return /** @type {Error} */ (e).message;
      }
    },
  });
}

/** Inicializa el tablero administrativo de solicitudes ARSOP en Ajustes → Administración. @param {AppContext} ctx */
export function initArsopView(ctx) {
  const isAdmin = () => !ctx.accounts?.active || Boolean(ctx.accounts?.user?.admin);

  function loadAll() {
    const raw = ctx.store.loadPatients();
    const patients = raw.filter((p) => isCanonicalPatient(raw, p) && !isDeletedPatient(p));
    const byId = new Map(patients.map((p) => [p.id, p]));
    return { patients, byId, requests: allArsopRequests(patients) };
  }

  function render() {
    const card = $('#arsopCard');
    card.hidden = !isAdmin();
    if (!isAdmin()) return;
    const { byId, requests } = loadAll();
    const today = todayIso();
    const sum = arsopSummary(requests, today);
    $('#arsopCount').textContent = String(sum.pendientes);
    $('#arsopSummary').textContent = sum.total
      ? `${sum.pendientes} abierta(s) · ${sum.vencidas} vencida(s) · ${sum.porVencer} por vencer (≤ 5 d) · ${sum.total} total`
      : 'Sin solicitudes ARSOP registradas.';
    const filter = $('#arsopFilter').value;
    const visible = filter ? requests.filter((r) => r.estado === filter) : requests;
    setHtml(
      $('#arsopList'),
      visible.length
        ? html`${visible.map((r) => {
            const p = byId.get(r.pacienteId);
            const dl = arsopDeadline(r, today);
            return html`<div class="prow">
              <div class="pmain">
                <span class="pname">${p ? patientLabel(p) : r.pacienteId} · ${arsopTypeLabel(r.tipo)}</span>
                <span class="pmeta">Ingreso ${fmtDate(r.fechaIngreso)} · Límite ${fmtDate(r.fechaLimite)} · ${r.solicitante} · ${r.detalle}${r.resolucion ? ` · Respuesta: ${r.resolucion}` : ''}</span>
                <span class="ptags"><span class="${deadlineClass(dl)}">${dl.etiqueta}</span><span class="tag">${arsopStateLabel(r.estado)}</span></span>
              </div>
              <div class="pact"><button type="button" class="btn sm" data-arsop-pid="${r.pacienteId}" data-arsop-id="${r.id}">Gestionar</button></div>
            </div>`;
          })}`
        : html`<p class="hint">Sin solicitudes en este filtro.</p>`,
    );
  }

  function newFromBoard() {
    const { patients } = loadAll();
    if (!patients.length) return toast('No hay fichas de pacientes registradas todavía.');
    openDialog({
      title: 'Nueva solicitud ARSOP',
      okLabel: 'Continuar',
      fields: [
        {
          id: 'pacienteId',
          label: 'Paciente titular',
          value: patients[0].id,
          options: patients.map((p) => ({
            value: p.id,
            label: [patientLabel(p), p.f.paciente_rut].filter(Boolean).join(' · '),
          })),
        },
      ],
      onSave: ({ pacienteId }) => {
        const p = ctx.store.getPatient(pacienteId);
        if (!p) return 'Selecciona un paciente válido.';
        setTimeout(() => openNewArsopDialog(ctx, p), 0);
        return null;
      },
    });
  }

  function exportXlsx() {
    const { byId, requests } = loadAll();
    if (!requests.length) return toast('No hay solicitudes ARSOP para descargar.');
    const today = todayIso();
    const bytes = buildXlsx(
      [
        {
          name: 'Solicitudes ARSOP',
          header: true,
          rows: [
            [
              'ID',
              'Paciente',
              'RUT',
              'Tipo',
              'Solicitante',
              'Ingreso',
              'Límite (30 d)',
              'Plazo',
              'Estado',
              'Detalle',
              'Resolución',
              'Fecha resolución',
            ],
            ...requests.map((r) => {
              const p = byId.get(r.pacienteId);
              return [
                r.id,
                p ? patientLabel(p) : r.pacienteId,
                p?.f.paciente_rut || '',
                arsopTypeLabel(r.tipo),
                r.solicitante,
                fmtDate(r.fechaIngreso),
                fmtDate(r.fechaLimite),
                arsopDeadline(r, today).etiqueta,
                arsopStateLabel(r.estado),
                r.detalle,
                r.resolucion || '',
                r.fechaResolucion ? fmtDate(r.fechaResolucion) : '',
              ];
            }),
          ],
        },
      ],
      { title: 'Registro de solicitudes ARSOP (Ley 21.719)', creator: 'Hospital Hanga Roa' },
    );
    download(bytes, `registro_arsop_${today}.xlsx`, XLSX_MIME);
    toast('Registro ARSOP descargado');
  }

  setHtml(
    $('#arsopFilter'),
    html`<option value="">Todos los estados</option>${ARSOP_STATES.map((s) => html`<option value="${s.key}">${s.label}</option>`)}`,
  );
  $('#arsopFilter').addEventListener('change', render);
  $('#arsopNewBtn').addEventListener('click', newFromBoard);
  $('#arsopXlsx').addEventListener('click', exportXlsx);
  $('#arsopList').addEventListener('click', (/** @type {MouseEvent} */ e) => {
    const b = /** @type {HTMLElement} */ (e.target).closest('button[data-arsop-id]');
    if (!b) return;
    const pid = /** @type {HTMLElement} */ (b).dataset.arsopPid || '';
    const rid = /** @type {HTMLElement} */ (b).dataset.arsopId || '';
    const p = ctx.store.getPatient(pid);
    const req = p && allArsopRequests([p]).find((r) => r.id === rid);
    if (p && req) openManageArsopDialog(ctx, p, req);
  });
  ctx.on(TOPICS.DATOS, render);
  ctx.on(TOPICS.CUENTA, render);
  render();
}
