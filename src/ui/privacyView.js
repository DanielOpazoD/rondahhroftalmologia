/**
 * Aviso de Transparencia Art. 14 ter (Ley N° 21.719) y compromiso de
 * confidencialidad / deber de reserva (Ley N° 20.584 Arts. 12–13).
 */
import {
  PRIVACY_NOTICE_VERSION,
  PRIVACY_NOTICE_SECTIONS,
  CONFIDENTIALITY_PLEDGE,
  needsConfidentialityAcceptance,
} from '../core/privacy.js';
import { $, toast } from './dom.js';
import { html, setHtml } from './html.js';
import { TOPICS } from './events.js';
import { showGuarded } from './guard.js';

/** @param {import('./context.js').AppContext} ctx */
export function initPrivacyView(ctx) {
  const dlg = $('#privacyDlg');

  function renderDialogContent() {
    setHtml(
      $('#privacySections'),
      html`${PRIVACY_NOTICE_SECTIONS.map(
        (s) => html`<section class="priv-sec"><h4>${s.title}</h4><p class="muted">${s.body}</p></section>`,
      )}
      <section class="priv-sec priv-pledge"><h4>Compromiso de confidencialidad y deber de reserva</h4><p>${CONFIDENTIALITY_PLEDGE}</p></section>`,
    );
    const u = ctx.accounts?.user;
    const accepted = Boolean(u && !needsConfidentialityAcceptance(u));
    const showConfirm = Boolean(u && !accepted);
    $('#privacyAgreeWrap').hidden = !showConfirm;
    $('#privacyAcceptBtn').hidden = !showConfirm;
    $('#privacyAgree').checked = false;
    $('#privacyAcceptBtn').disabled = true;
    $('#privacyErr').textContent = '';
    $('#privacyStatus').textContent = !u
      ? `Aviso vigente: versión ${PRIVACY_NOTICE_VERSION} · Hospital Hanga Roa / SSMO.`
      : accepted
        ? `Compromiso confirmado por ${u.nombre} (versión ${PRIVACY_NOTICE_VERSION}).`
        : `Pendiente de confirmación por ${u.nombre} (versión ${PRIVACY_NOTICE_VERSION}).`;
  }

  function openPrivacy() {
    renderDialogContent();
    if (!dlg.open) {
      if (ctx.accounts?.user) dlg.showModal();
      else showGuarded(dlg);
    }
  }

  function renderBanner() {
    const u = ctx.accounts?.user;
    const need = Boolean(ctx.accounts?.active && needsConfidentialityAcceptance(u));
    $('#confBanner').hidden = !need;
    $('#privacyCardState').textContent = !u ? 'Informativo' : need ? 'Pendiente' : 'Confirmado';
  }

  async function submitAccept() {
    if (!$('#privacyAgree').checked) return;
    const btn = $('#privacyAcceptBtn');
    btn.disabled = true;
    $('#privacyErr').textContent = '';
    try {
      await ctx.accounts?.acceptConfidentiality(PRIVACY_NOTICE_VERSION);
      toast('Compromiso de confidencialidad registrado');
      if (dlg.open) dlg.close();
      renderBanner();
    } catch (e) {
      $('#privacyErr').textContent = /** @type {Error} */ (e).message;
      btn.disabled = false;
    }
  }

  $('#privacyAgree').addEventListener('change', () => {
    $('#privacyAcceptBtn').disabled = !$('#privacyAgree').checked;
  });
  $('#privacyAcceptBtn').addEventListener('click', () => void submitAccept());
  $('#privacyCloseBtn').addEventListener('click', () => dlg.close());
  $('#privacyOpenBtn').addEventListener('click', openPrivacy);
  $('#confOpenBtn').addEventListener('click', openPrivacy);
  $('#loginPrivacy').addEventListener('click', openPrivacy);
  ctx.on(TOPICS.CUENTA, renderBanner);
  renderBanner();
}
