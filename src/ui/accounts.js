/**
 * Cuentas de usuario: la INTERFAZ (ADR 0014 y ADR 0017). La lógica de la
 * sesión (entrar con RUT + clave + Google Authenticator, enrolamiento QR,
 * códigos de respaldo, sin conexión, salir, activar, registro de accesos) está
 * en sync/accountSession.js; aquí solo las pantallas y la tarjeta de Ajustes.
 */
import { nameParts, personName } from '../core/names.js';
import { profileNameFields, profileNameValues } from './patientFields.js';
import { ESPECIALIDAD, ROLES } from '../config/catalogs.js';
import { accountRut, passwordProblem, PASSWORD_RULES, INITIAL_PASSWORD_HOURS } from '../core/accounts.js';
import { rolLabel, makeMedico } from '../core/catalog.js';
import { formatRut, rutKey } from '../core/format.js';
import { blankRecord } from '../core/record.js';
import { clock } from '../core/clock.js';
import { qrSvgDataUri } from '../lib/qr.js';
import { cryptoAvailable } from '../sync/crypto.js';
import { createAccountsApi } from '../sync/accountsApi.js';
import { createAccountSession, errorMessage } from '../sync/accountSession.js';
import { $, toast, nextFrame } from './dom.js';
import { html, setHtml } from './html.js';
import { addGuard, showGuarded } from './guard.js';
import { openDialog } from './dialog.js';
import { uiAlert, uiConfirm, uiCopy } from './modal.js';
import { practiceUrl } from './practice.js';
import { TOPICS } from './events.js';

const SESSION_KEY = `${ESPECIALIDAD.prefijo}sesion_cuenta_v1`;
const LOCK_MINUTES = [5, 10, 15, 30, 60];

/** @typedef {'login' | 'change' | 'totp' | 'totpSetup' | 'totpCodes'} LoginStep */

const STEP_TITLES = Object.freeze({
  login: 'Ingresar',
  change: 'Crea tu clave',
  totp: 'Verificación en 2 pasos',
  totpSetup: 'Activar Google Authenticator',
  totpCodes: 'Códigos de respaldo',
});

/** Formatea 8 códigos de respaldo en 2 columnas fáciles de copiar o anotar. @param {string[]} codes */
function formatBackupCodes(codes) {
  const rows = [];
  for (let i = 0; i < codes.length; i += 2) rows.push([codes[i], codes[i + 1]].filter(Boolean).join('   '));
  return rows.join('\n');
}

/** Agrupa una clave Base32 de a 4 caracteres para escribirla a mano en Google Authenticator. @param {string} s */
const formatSecret = (s) => (s.match(/.{1,4}/g) || [s]).join(' ');

/** Sesión de la pestaña: sessionStorage (puede no estar disponible: entonces cada recarga pide ingresar). */
const tabSession = {
  get() {
    try {
      return JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
    } catch {
      return null;
    }
  },
  /** @param {unknown} v */
  set(v) {
    try {
      if (v) sessionStorage.setItem(SESSION_KEY, JSON.stringify(v));
      else sessionStorage.removeItem(SESSION_KEY);
    } catch {
      /* sin sesión guardada */
    }
  },
};

/**
 * @param {import('./context.js').AppContext} ctx contexto de la aplicación (ver ui/context.js)
 * @param {{vault?: import('../sync/accountSession.js').LlavePc}} [o] llave que cifra los datos de este PC (ADR 0016)
 * @returns {import('./contract').AccountsService}
 */
export function createAccountsController(ctx, { vault } = {}) {
  const { store } = ctx;
  const api = createAccountsApi();
  const ui = {
    showing: false,
    step: /** @type {LoginStep} */ ('login'),
    /** Modo reconfiguración desde Ajustes o reconexión (no recarga ni reemplaza el estado de la app). */
    overlay: false,
    /** Secreto Base32 mostrado durante el enrolamiento (para el botón «Copiar clave»). */
    setupSecret: '',
    /** Códigos de respaldo mostrados al activar 2FA (para el botón «Copiar códigos»). */
    backupText: '',
    /** @type {(() => void)[]} */
    waiters: [],
    flushTimer: /** @type {ReturnType<typeof setTimeout> | undefined} */ (undefined),
    /** Estado de las cuentas en el servidor (para mostrar «Activar»). @type {boolean | null} */
    serverOn: /** @type {boolean | null} */ (null),
  };
  const session = createAccountSession({
    api,
    store,
    vault,
    session: tabSession,
    persist: (fn) => ctx.persist(fn),
    online: () => navigator.onLine,
    hooks: {
      needLogin: (message) => show(message),
      need2fa: (message) => show2faOverlay(message),
      changed: () => render(),
      renewed: () => ctx.sync?.schedule(),
    },
  });
  const dlg = $('#loginDlg');
  const root = document.documentElement;
  /** ¿Pueden usarse cuentas aquí? (no en el modo práctica ni con el archivo abierto con doble clic) */
  const usable = () => !ctx.practice && /^https?:$/.test(location.protocol) && cryptoAvailable();

  /* ---------------------------------------------------- pantalla de ingreso */

  addGuard(
    dlg,
    () => ui.showing,
    () => focusStep(),
  );

  function focusStep() {
    if (ui.step === 'change') $('#pwNew').focus();
    else if (ui.step === 'totp') $('#totpCode').focus();
    else if (ui.step === 'totpSetup') $('#totpSetupCode').focus();
    else if (ui.step === 'totpCodes') $('#totpCodesDone').focus();
    else if ($('#loginRut').value) $('#loginPass').focus();
    else $('#loginRut').focus();
  }

  /** @param {string} [message] */
  function show(message = '') {
    if (!usable()) return;
    ui.showing = true;
    ui.overlay = false;
    root.classList.add('locked');
    setStep(ui.step === 'change' && session.pendingChange ? 'change' : 'login');
    $('#loginErr').textContent = message;
    if (!dlg.open) showGuarded(dlg);
    focusStep();
  }

  /** Abre solo el paso 2FA (p. ej. al volver internet tras entrar sin conexión). @param {string} message */
  function show2faOverlay(message) {
    if (!usable() || ui.showing) return;
    ui.showing = true;
    ui.overlay = true;
    setStep('totp');
    $('#totpHint').textContent = message;
    $('#totpCode').value = '';
    if (!dlg.open) showGuarded(dlg);
    focusStep();
  }

  function hide() {
    ui.showing = false;
    ui.overlay = false;
    ui.setupSecret = '';
    ui.backupText = '';
    root.classList.remove('locked');
    if (dlg.open) dlg.close();
  }

  /** @param {LoginStep} step */
  function setStep(step) {
    ui.step = step;
    $('#loginForm').hidden = step !== 'login';
    $('#pwForm').hidden = step !== 'change';
    $('#totpForm').hidden = step !== 'totp';
    $('#totpSetupForm').hidden = step !== 'totpSetup';
    $('#totpCodesForm').hidden = step !== 'totpCodes';
    $('#loginFirst').hidden = step !== 'login';
    $('#loginPractice').hidden = step !== 'login';
    $('#loginTitle').textContent = STEP_TITLES[step];
    $('#loginErr').textContent = '';
  }

  /** @param {boolean} on @param {string} [label] */
  async function busy(on, label) {
    for (const id of /** @type {const} */ (['#loginGo', '#pwGo', '#totpGo', '#totpSetupGo'])) {
      const b = $(id);
      b.disabled = on;
      if (on && label) b.dataset.label ||= b.textContent || '';
      b.textContent = on && label ? label : b.dataset.label || b.textContent || '';
      if (!on) delete b.dataset.label;
    }
    if (on) await nextFrame();
  }

  /**
   * Inicia el enrolamiento QR de Google Authenticator dentro del diálogo de ingreso.
   * @param {{actual: string, codigo: string}} [reauth]
   * @param {string} [hint]
   */
  async function beginTotpSetup(reauth, hint) {
    const { secreto, uri } = await session.start2faSetup(reauth);
    ui.setupSecret = secreto;
    $('#totpSetupHint').textContent =
      hint || 'Escanea este código QR con Google Authenticator (o ingresa la clave manual) y escribe el código de 6 dígitos.';
    $('#totpQr').src = qrSvgDataUri(uri);
    $('#totpManual').textContent = formatSecret(secreto);
    $('#totpSetupCode').value = '';
    $('#totpSetupCancel').hidden = !ui.overlay;
    setStep('totpSetup');
    focusStep();
  }

  /** Avisos tras completar el ingreso (modo sin conexión o pocos códigos de respaldo). @param {import('../sync/accountSession.js').ResultadoIngreso} r @param {boolean} wasOverlay */
  function notifyAfterLogin(r, wasOverlay) {
    if (!wasOverlay && r.status === 'offline') {
      toast('Sin conexión: entraste con los datos de este PC. Se sincronizará al volver la conexión.', 5000);
    } else if (r.status === 'ok' && r.respaldosRestantes !== undefined && r.respaldosRestantes <= 2) {
      toast(`Quedan solo ${r.respaldosRestantes} códigos de respaldo 2FA. Regenera nuevos en Ajustes → Google Authenticator.`, 7000);
    }
  }

  /** Maneja el resultado de `login` o `verify2fa`. @param {import('../sync/accountSession.js').ResultadoIngreso} r */
  async function handleLoginResult(r) {
    if (r.status === 'totp') {
      $('#totpHint').textContent = r.offline
        ? 'Sin conexión: ingresa el código de 6 dígitos de Google Authenticator para abrir este PC.'
        : 'Ingresa el código de 6 dígitos de Google Authenticator (o un código de respaldo).';
      $('#totpCode').value = '';
      setStep('totp');
      focusStep();
      return;
    }
    if (r.status === 'change') {
      $('#pwHint').textContent = r.weak
        ? `Hola, ${r.nombre}. Tu clave no cumple las nuevas reglas de seguridad: crea una nueva.`
        : `Hola, ${r.nombre}. Es tu primer ingreso: crea tu clave personal.`;
      setStep('change');
      focusStep();
      return;
    }
    if (r.status === 'setup_2fa') {
      await beginTotpSetup(
        undefined,
        `Hola, ${r.nombre}. Escanea este código QR con Google Authenticator (o ingresa la clave manual) y escribe el código de 6 dígitos.`,
      );
      return;
    }
    const wasOverlay = ui.overlay;
    finish();
    notifyAfterLogin(r, wasOverlay);
  }

  /** @param {SubmitEvent} e */
  async function submitLogin(e) {
    e.preventDefault();
    $('#loginErr').textContent = '';
    await busy(true, 'Verificando…');
    try {
      const r = await session.login($('#loginRut').value, $('#loginPass').value);
      $('#loginPass').value = '';
      await handleLoginResult(r);
    } catch (x) {
      $('#loginErr').textContent = errorMessage(x);
      $('#loginPass').select();
    } finally {
      await busy(false);
    }
  }

  /** @param {SubmitEvent} e */
  async function submitTotp(e) {
    e.preventDefault();
    $('#loginErr').textContent = '';
    await busy(true, 'Verificando…');
    try {
      const r = await session.verify2fa($('#totpCode').value);
      await handleLoginResult(r);
    } catch (x) {
      if (!session.pending2fa) setStep('login');
      $('#loginErr').textContent = errorMessage(x);
      if (ui.step === 'totp') $('#totpCode').select();
    } finally {
      await busy(false);
    }
  }

  /** @param {SubmitEvent} e @returns {Promise<void>} */
  async function submitChange(e) {
    e.preventDefault();
    const p1 = $('#pwNew').value;
    const problem = passwordProblem(p1, { rut: session.user?.rut });
    if (problem) return void ($('#loginErr').textContent = problem);
    if (p1 !== $('#pwNew2').value) return void ($('#loginErr').textContent = 'Las claves no coinciden.');
    $('#loginErr').textContent = '';
    await busy(true, 'Guardando…');
    try {
      const r = await session.changePassword(p1);
      $('#pwNew').value = '';
      $('#pwNew2').value = '';
      if (r.status === 'setup_2fa') {
        toast('Clave guardada. Ahora activa Google Authenticator.', 4000);
        await beginTotpSetup();
        return;
      }
      finish();
      toast('Clave guardada. Desde ahora entras con tu clave nueva.', 4000);
    } catch (x) {
      $('#loginErr').textContent = errorMessage(x);
    } finally {
      await busy(false);
    }
  }

  /** @param {SubmitEvent} e */
  async function submitTotpSetup(e) {
    e.preventDefault();
    $('#loginErr').textContent = '';
    await busy(true, 'Activando…');
    try {
      const { respaldos } = await session.confirm2faSetup($('#totpSetupCode').value);
      ui.backupText = formatBackupCodes(respaldos);
      $('#totpCodesList').textContent = ui.backupText;
      $('#totpCodesDone').textContent = ui.overlay ? 'Ya los guardé, cerrar' : 'Ya los guardé, entrar';
      setStep('totpCodes');
      focusStep();
    } catch (x) {
      $('#loginErr').textContent = errorMessage(x);
      $('#totpSetupCode').select();
    } finally {
      await busy(false);
    }
  }

  /** @param {SubmitEvent} e */
  function submitTotpCodes(e) {
    e.preventDefault();
    const wasOverlay = ui.overlay;
    if (wasOverlay) {
      hide();
      toast('Google Authenticator actualizado', 4000);
      return;
    }
    finish();
    toast('Google Authenticator activado.', 4000);
  }

  /** Sesión lista: se cierra la pantalla y la app sigue con esta cuenta. */
  function finish() {
    hide();
    applyUser();
    const w = ui.waiters.splice(0);
    for (const fn of w) fn();
    ctx.sync?.start();
    scheduleFlush();
  }

  /** La persona que entró pasa a ser la que registra (bitácora y médico de las atenciones nuevas). */
  function applyUser() {
    const u = session.user;
    if (!u) return;
    ctx.userAsked = true;
    if (u.rol === 'medico') {
      store.saveMedico({ op: store.loadMedico().op, n: u.nombre, r: u.rut, ...nameParts(u) });
      if (!ctx.rec.id && !ctx.dirty) {
        ctx.rec = blankRecord(store.loadMedico());
        ctx.snap = structuredClone(ctx.rec);
      }
    }
    ctx.emit(TOPICS.CUENTA);
    render();
    ctx.lock?.render();
    setTimeout(() => syncProfile(u), 0);
  }

  /** @param {import('../sync/accountSession.js').CuentaActiva} u */
  function syncProfile(u) {
    const existing = ctx.medicos.find((m) => rutKey(m.rut) === rutKey(u.rut));
    if (
      existing &&
      existing.nombre === u.nombre &&
      JSON.stringify(nameParts(existing)) === JSON.stringify(nameParts(u)) &&
      (existing.rol || 'medico') === u.rol
    ) {
      return;
    }
    const m = makeMedico({ ...(existing || {}), nombre: u.nombre, ...nameParts(u), rut: u.rut, rol: u.rol, updated: clock.tick() });
    if (m) ctx.saveCatalog?.('medico', m);
  }

  /**
   * Cierra la sesión y vuelve a la pantalla de ingreso (recarga la página
   * para no dejar datos de la sesión ni la llave del PC en memoria).
   * @param {'salir' | 'inactividad' | 'cierre' | 'bloqueo'} [motivo]
   */
  async function logout(motivo = 'salir') {
    await ctx.flushAutosave?.();
    ctx.dirty = false;
    await session.logout(motivo);
    await store.flush();
    location.reload();
  }

  /* ------------------------------------------------ registro de accesos */

  /** @param {string} ev @param {string} [obj] @param {{n?: number}} [extra] */
  function event(ev, obj, extra) {
    session.event(ev, obj, extra);
    scheduleFlush();
  }

  function scheduleFlush() {
    clearTimeout(ui.flushTimer);
    ui.flushTimer = setTimeout(/** @returns {undefined} */ () => void session.flushEvents().then((n) => n && scheduleFlush()), 3000);
  }

  /* --------------------------------------------- activar (primer administrador) */

  function activate() {
    const cfg = store.loadSyncConfig();
    if (!cfg?.token || cfg.mode === 'cuenta') return toast('Primero activa la sincronización con la contraseña del equipo.', 4000);
    openDialog({
      title: 'Activar cuentas de usuario',
      okLabel: 'Continuar',
      fields: [
        { id: 'rut', label: 'Tu RUT (serás el primer administrador)', placeholder: '12.345.678-9' },
        ...profileNameFields(),
        { id: 'rol', label: 'Tu profesión', value: 'medico', options: ROLES.map((r) => ({ value: r.key, label: r.label })) },
      ],
      onSave: (values) => {
        const { rut, rol } = values;
        const parts = profileNameValues(values);
        const nombre = personName(parts);
        if (!accountRut(rut)) return 'RUT inválido (revisa el dígito verificador).';
        if (nombre.length < 3) return 'Escribe tu nombre completo.';
        setTimeout(/** @returns {undefined} */ () => void confirmActivate({ rut: accountRut(rut), nombre, ...parts, rol }), 0);
        return null;
      },
    });
  }

  /** @param {import('../sync/accountCrypto.js').PerfilCuenta & {rol: string}} p */
  async function confirmActivate(p) {
    const ok = await uiConfirm({
      title: 'Activar cuentas de usuario',
      message: `Desde ahora, en todos los PC se entrará con RUT, clave y Google Authenticator, y la contraseña del equipo dejará de servir para sincronizar.\n\nTu cuenta de administrador: ${formatRut(p.rut)}. Se generará una clave temporal aleatoria de un solo uso (vence en ${INITIAL_PASSWORD_HOURS} horas); al entrar te pedirá crear tu clave personal y escanear el código QR.\n\nGuarda la contraseña del equipo: sigue siendo la llave de respaldo de los datos.`,
      tone: 'warn',
      okLabel: 'Activar',
    });
    if (!ok) return;
    try {
      const { tempPassword } = await session.activate(p);
      await uiCopy({
        title: 'Cuentas activadas',
        message: `Copia o anota esta clave temporal de un solo uso para entrar con tu RUT (${formatRut(p.rut)}). Vence en ${INITIAL_PASSWORD_HOURS} horas y no se volverá a mostrar:`,
        copyText: tempPassword,
        tone: 'ok',
        okLabel: 'Ya la guardé, continuar',
      });
      location.reload();
    } catch (e) {
      uiAlert({ title: 'No se pudieron activar las cuentas', message: errorMessage(e), tone: 'danger' });
    }
  }

  /* ---------------------------------------- cambiar clave y gestionar 2FA */

  function changeMyPassword() {
    if (!session.token()) return toast('Necesitas conexión para cambiar la clave.', 4000);
    openDialog({
      title: 'Cambiar mi clave',
      okLabel: 'Cambiar',
      fields: [
        { id: 'actual', label: 'Clave actual', type: 'password' },
        { id: 'nueva', label: 'Clave nueva (8 o más, con una mayúscula, un número y un símbolo)', type: 'password' },
        { id: 'nueva2', label: 'Repite la clave nueva', type: 'password' },
      ],
      onSave: ({ actual, nueva, nueva2 }) => {
        const problem = passwordProblem(nueva, { rut: session.user?.rut, current: actual });
        if (problem) return problem;
        if (nueva !== nueva2) return 'Las claves nuevas no coinciden.';
        setTimeout(async () => {
          try {
            await session.changeMyPassword(actual, nueva);
            toast('Clave cambiada');
          } catch (e) {
            uiAlert({ title: 'No se cambió la clave', message: errorMessage(e), tone: 'danger' });
          }
        }, 0);
        return null;
      },
    });
  }

  /** Desde Ajustes: regenerar códigos de respaldo o cambiar celular (nuevo QR). */
  function manage2fa() {
    if (!session.token()) return toast('Necesitas conexión para administrar Google Authenticator.', 4000);
    openDialog({
      title: 'Google Authenticator (2FA)',
      okLabel: 'Continuar',
      fields: [
        {
          id: 'accion',
          label: '¿Qué quieres hacer?',
          value: 'respaldos',
          options: [
            { value: 'respaldos', label: 'Generar 8 códigos de respaldo nuevos (invalida los anteriores)' },
            { value: 'qr', label: 'Cambiar celular (generar un nuevo código QR)' },
          ],
        },
        { id: 'actual', label: 'Tu clave actual', type: 'password' },
        { id: 'codigo', label: 'Código actual de Google Authenticator', placeholder: '123 456' },
      ],
      onSave: ({ accion, actual, codigo }) => {
        if (!actual) return 'Escribe tu clave actual.';
        if (!codigo.trim()) return 'Escribe el código actual de Google Authenticator.';
        setTimeout(/** @returns {undefined} */ () => void runManage2fa(accion, actual, codigo), 0);
        return null;
      },
    });
  }

  /** @param {string} accion @param {string} actual @param {string} codigo */
  async function runManage2fa(accion, actual, codigo) {
    try {
      if (accion === 'respaldos') {
        const { respaldos } = await session.regenerateBackupCodes(actual, codigo);
        await uiCopy({
          title: 'Nuevos códigos de respaldo',
          message: 'Guárdalos en un lugar seguro. Los códigos anteriores dejaron de servir. No se volverán a mostrar.',
          copyText: formatBackupCodes(respaldos),
        });
        return;
      }
      ui.showing = true;
      ui.overlay = true;
      await beginTotpSetup({ actual, codigo });
      if (!dlg.open) showGuarded(dlg);
      focusStep();
    } catch (e) {
      ui.showing = false;
      ui.overlay = false;
      uiAlert({ title: 'No se pudo continuar', message: errorMessage(e), tone: 'danger' });
    }
  }

  /* ------------------------------------------------------------ Ajustes */

  function canActivate() {
    const cfg = store.loadSyncConfig();
    return usable() && !session.on && ui.serverOn === false && Boolean(cfg?.token) && cfg?.mode !== 'cuenta';
  }

  /** Quién está en la sesión: nombre, RUT, profesión y estado 2FA. @param {NonNullable<typeof session.user>} u */
  function renderWho(u) {
    const low = u.respaldosRestantes !== undefined && u.respaldosRestantes <= 2;
    setHtml(
      $('#acctWho'),
      html`Sesión de <b>${u.nombre}</b> (${formatRut(u.rut)}) · ${rolLabel(u.rol)}${u.admin ? ' · Administrador/a' : ''} · 2FA activo${low ? html` · <span class="state pend">${u.respaldosRestantes} respaldos</span>` : ''}${u.offline ? html` · <span class="state pend">sin conexión</span>` : ''}`,
    );
  }

  function render() {
    const u = session.user;
    const canActivateHere = canActivate();
    $('#acctCard').hidden = !(u || canActivateHere);
    $('#acctActivate').hidden = !canActivateHere;
    $('#acctSession').hidden = !u;
    $('#acctState').textContent = session.on ? 'Activas' : 'Sin activar';
    $('#medHint').textContent = u
      ? 'Profesionales que aparecen en el campo Médico. Con cuentas de usuario, cada persona se agrega sola al entrar; aquí puedes sumar a quien no tiene cuenta.'
      : 'Médicos y otros profesionales. Cada uno elige su perfil al registrar: el historial de cambios guarda quién hizo cada cambio.';
    if (u) {
      renderWho(u);
      $('#acctLockMin').value = String(store.loadSessionLockMinutes());
    }
  }

  /** @param {string} text @param {string} okMsg */
  async function copyText(text, okMsg) {
    try {
      await navigator.clipboard.writeText(text);
      toast(okMsg);
    } catch {
      toast('Selecciona el texto para copiarlo.');
    }
  }

  function init() {
    $('#pwRules').textContent = PASSWORD_RULES;
    setHtml($('#acctLockMin'), html`${LOCK_MINUTES.map((m) => html`<option value="${m}">${m} min sin uso</option>`)}`);
    $('#acctLockMin').addEventListener('change', (/** @type {Event} */ e) =>
      ctx.persist(() => store.saveSessionLockMinutes(Number(/** @type {HTMLSelectElement} */ (e.target).value))),
    );
    $('#acctActivateBtn').addEventListener('click', activate);
    $('#acctPass').addEventListener('click', changeMyPassword);
    $('#acct2fa').addEventListener('click', manage2fa);
    $('#acctLogout').addEventListener('click', /** @returns {undefined} */ () => void logout('salir'));
    $('#loginForm').addEventListener('submit', submitLogin);
    $('#pwForm').addEventListener('submit', submitChange);
    $('#totpForm').addEventListener('submit', submitTotp);
    $('#totpBack').addEventListener('click', () => {
      session.cancelPending2fa();
      if (ui.overlay) hide();
      else {
        setStep('login');
        focusStep();
      }
    });
    $('#totpSetupForm').addEventListener('submit', submitTotpSetup);
    $('#totpSetupCancel').addEventListener('click', () => {
      if (ui.overlay) hide();
    });
    $('#totpCodesForm').addEventListener('submit', submitTotpCodes);
    $('#totpCopyKey').addEventListener('click', /** @returns {undefined} */ () => void copyText(ui.setupSecret, 'Clave copiada'));
    $('#totpCopyCodes').addEventListener('click', /** @returns {undefined} */ () => void copyText(ui.backupText, 'Códigos copiados'));
    $('#loginPractice').addEventListener('click', () => location.assign(practiceUrl(true)));
    window.addEventListener('online', /** @returns {undefined} */ () => void session.ensureToken().then(() => ctx.sync?.schedule()));
    setInterval(/** @returns {undefined} */ () => void session.flushEvents(), 60_000);
  }

  /** Al abrir la app: recupera la sesión de la pestaña o muestra el ingreso. */
  function start() {
    init();
    if (!usable()) return render();
    if (session.restore()) applyUser();
    else if (session.on) show();
    render();
    void api
      .estado()
      .then(({ activas }) => {
        ui.serverOn = activas;
        if (activas) session.markOn();
        if (activas && !session.user && !ui.showing) show();
        ctx.emit(TOPICS.CUENTA);
        render();
      })
      .catch(() => {});
  }

  return {
    start,
    show,
    logout,
    render,
    event,
    changeMyPassword,
    acceptConfidentiality: async (version) => {
      const res = await session.acceptConfidentiality(version);
      ctx.emit(TOPICS.CUENTA);
      render();
      return res;
    },
    rotateTeamKey: (o) => session.rotateTeamKey(o),
    token: session.token,
    ensureToken: session.ensureToken,
    requireToken: session.requireToken,
    verifyPassword: session.verifyPassword,
    flushEvents: session.flushEvents,
    onAuthError: (code) => usable() && session.handleAuthError(code),
    get active() {
      return usable() && session.on;
    },
    get user() {
      return session.user;
    },
    whenReady(fn) {
      if (!usable() || !session.on || session.user) fn();
      else ui.waiters.push(fn);
    },
  };
}
