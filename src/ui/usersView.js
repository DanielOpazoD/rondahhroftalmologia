/**
 * Usuarios (solo administradores; ADR 0014): lista de cuentas, alta por RUT
 * (también desde los perfiles existentes), editar nombre, profesión y rol de
 * administrador, restablecer la clave y desactivar o reactivar.
 *
 * Todo lo sensible se calcula en este PC: el perfil se cifra con la clave del
 * equipo y la clave temporal aleatoria nunca viaja al servidor en texto plano.
 */
import { nameParts, personName } from '../core/names.js';
import { profileNameFields, profileNameValues } from './patientFields.js';
import { ROLES } from '../config/catalogs.js';
import { accountRut, generateTempPassword, newUserId, INITIAL_PASSWORD_HOURS } from '../core/accounts.js';
import { rolLabel } from '../core/catalog.js';
import { formatRut, fmtDate, isIsoDate, normalizeText } from '../core/format.js';
import { importEncKey, generatePassphrase, deriveTeamKeys } from '../sync/crypto.js';
import { createAccountsApi } from '../sync/accountsApi.js';
import { decryptProfile, encryptProfile, credentialsFor, ACCOUNT_ITERATIONS } from '../sync/accountCrypto.js';
import { $, toast, required } from './dom.js';
import { html, setHtml } from './html.js';
import { openDialog } from './dialog.js';
import { uiAlert, uiConfirm, uiCopy } from './modal.js';
import { icon } from './icons.js';
import { TOPICS, tabTopic } from './events.js';

const ROLE_OPTIONS = ROLES.map((r) => ({ value: r.key, label: r.label }));
const ADMIN_OPTIONS = [
  { value: 'no', label: 'No' },
  { value: 'si', label: 'Sí: gestiona usuarios y ve el registro de accesos' },
];

/**
 * @typedef {{id: string, rol: string, admin: boolean, estado: string, expiraEn?: number | null, iter?: number, debeCambiar: boolean, totpActivo?: boolean,
 *   respaldosRestantes?: number, confidencialidadVersion?: string | null, tempExpira: number | null, creado: number, ultimoIngreso: number | null,
 *   bloqueadaHasta: number, nombre: string, rut: string, apellido_paterno?: string, apellido_materno?: string, nombres?: string}} UsuarioVista
 */

/** Convierte un epoch ms de vencimiento a fecha ISO `YYYY-MM-DD` ('' si no vence). @param {number | null | undefined} ms */
const isoFromExpiry = (ms) => (ms ? new Date(ms).toISOString().slice(0, 10) : '');

/** Convierte una fecha ISO de vencimiento a fin del día UTC en ms (null si está vacía). @param {string | undefined} iso */
const expiryFromIso = (iso) => (iso && isIsoDate(iso) ? Date.parse(`${iso}T23:59:59Z`) : null);

/**
 * Etiqueta de vencimiento de una cuenta temporal de ronda visitante ('' si es permanente).
 * @param {number | null | undefined} expiraEn
 * @param {number} now
 */
function expiryTag(expiraEn, now) {
  if (!expiraEn) return '';
  if (expiraEn <= now) return html`<span class="state bad">Cuenta vencida</span>`;
  return html`<span class="tag soft">Vence ${fmtDate(isoFromExpiry(expiraEn))}</span>`;
}

/**
 * Cuenta tal como la entrega el servidor: el perfil (nombre, RUT) viene cifrado.
 * @typedef {Omit<UsuarioVista, 'nombre' | 'rut' | 'apellido_paterno' | 'apellido_materno' | 'nombres'> & {perfil: {iv: string, ct: string}}} UsuarioServidor
 */

/**
 * Etiquetas de estado de una cuenta (administrador, desactivada, vencimiento, clave inicial, bloqueada).
 * @param {UsuarioVista} u
 * @param {number} now
 */
function userTags(u, now) {
  return [
    u.admin && html`<span class="tag">Administrador/a</span>`,
    u.estado !== 'activo' && html`<span class="state bad">Desactivada</span>`,
    u.estado === 'activo' && expiryTag(u.expiraEn, now),
    u.estado === 'activo' && (u.totpActivo ? html`<span class="tag">2FA activo</span>` : html`<span class="state pend">Sin 2FA</span>`),
    u.estado === 'activo' && u.debeCambiar && initialPasswordTag(u.tempExpira, now),
    u.bloqueadaHasta > now && html`<span class="state bad">Bloqueada por intentos</span>`,
  ].filter(Boolean);
}

/**
 * Etiqueta de la clave inicial sin cambiar: vencida o hasta cuándo vale.
 * @param {number | null} tempExpira
 * @param {number} now
 */
function initialPasswordTag(tempExpira, now) {
  if (tempExpira && tempExpira < now) return html`<span class="state bad">Clave inicial vencida</span>`;
  return html`<span class="state pend">Clave inicial · vence ${fmtDate(new Date(tempExpira || now).toISOString().slice(0, 10))}</span>`;
}

/** «RUT · profesión · último ingreso». @param {UsuarioVista} u */
function userMeta(u) {
  return [
    formatRut(u.rut),
    rolLabel(u.rol),
    u.ultimoIngreso ? `último ingreso ${fmtDate(new Date(u.ultimoIngreso).toISOString().slice(0, 10))}` : 'nunca ha entrado',
  ]
    .filter(Boolean)
    .join(' · ');
}

/** @param {import('./context.js').AppContext} ctx */
export function initUsersView(ctx) {
  const api = createAccountsApi();
  /** @type {UsuarioVista[]} */
  let users = [];
  /** Diagnóstico de secretos separados del servidor (solo admin, M-12). @type {{secretosSeparados: boolean, totpSeparado: boolean} | null} */
  let serverSecurity = null;
  let loading = false;

  const isAdmin = () => Boolean(ctx.accounts?.user?.admin);
  const teamKeyB64 = () => ctx.store.loadSyncConfig()?.encKey || '';
  // main.js crea las cuentas antes de iniciar las vistas.
  const token = () => required(ctx.accounts, 'ctx.accounts').requireToken();

  async function load() {
    if (!isAdmin() || loading) return;
    loading = true;
    $('#usersList').setAttribute('aria-busy', 'true');
    try {
      const { usuarios, seguridad } = await api.usuarios(await token());
      serverSecurity = seguridad || null;
      const key = await importEncKey(teamKeyB64());
      users = await Promise.all(
        usuarios.map(async (/** @type {UsuarioServidor} */ u) => {
          const p = await decryptProfile(key, u.id, u.perfil).catch(() => ({ nombre: '(no se pudo leer)', rut: '' }));
          return { ...u, ...p };
        }),
      );
      users.sort((a, b) => (a.estado === b.estado ? a.nombre.localeCompare(b.nombre, 'es') : a.estado === 'activo' ? -1 : 1));
      $('#usersErr').textContent = '';
    } catch (e) {
      $('#usersErr').textContent = /** @type {Error} */ (e).message;
    } finally {
      loading = false;
      $('#usersList').removeAttribute('aria-busy');
      render();
    }
  }

  function renderSecurityCard() {
    const secCard = $('#securityCard');
    secCard.hidden = !isAdmin();
    if (!isAdmin()) return;
    const active = users.filter((u) => u.estado === 'activo');
    const upgraded = active.filter((u) => (u.iter || 0) >= ACCOUNT_ITERATIONS).length;
    const srv = serverSecurity;
    const secretsText = !srv
      ? 'Estado de secretos del servidor no disponible.'
      : srv.secretosSeparados && srv.totpSeparado
        ? 'Secretos del servidor separados (ACCOUNTS_SERVER_SECRET y TOTP_ENC_KEY activos).'
        : 'Secretos del servidor usando SYNC_TOKEN_SHA256 (recomendado configurar ACCOUNTS_SERVER_SECRET y TOTP_ENC_KEY en Netlify).';
    $('#secStatus').textContent =
      `PBKDF2-SHA256 ${ACCOUNT_ITERATIONS.toLocaleString('es-CL')} iter.: ${upgraded}/${active.length} cuenta(s) activa(s) actualizadas (las previas migran solas al entrar). ${secretsText}`;
  }

  /** Flujo asistido para rotar la llave de cifrado del equipo `K` (M-12). */
  function openRotateKeyDialog() {
    if (!isAdmin()) return;
    openDialog({
      title: 'Rotar llave de cifrado del equipo (K)',
      okLabel: 'Rotar llave ahora',
      fields: [
        {
          id: 'actual',
          label: 'Tu clave personal actual (confirma identidad)',
          type: 'password',
          placeholder: 'Escribe tu clave para autorizar',
        },
      ],
      onSave: ({ actual }) => {
        if (!actual) return 'Escribe tu clave personal actual.';
        setTimeout(() => void runKeyRotation(actual), 0);
        return null;
      },
    });
  }

  /** @param {string} currentPassword */
  async function runKeyRotation(currentPassword) {
    const ok = await uiConfirm({
      title: 'Confirmar rotación de llave (K)',
      message:
        'Se generará una nueva llave de cifrado del equipo (100 bits), se re-cifrarán todos los datos en la nube, se cerrarán las sesiones de los demás usuarios y se emitirán claves temporales nuevas solo para las cuentas activas (las cuentas desactivadas o vencidas quedarán excluidas). ¿Continuar?',
      tone: 'danger',
      okLabel: 'Sí, rotar llave',
    });
    if (!ok) return;
    try {
      await load();
      await ctx.sync?.syncNow();
      const now = Date.now();
      const activeUsers = users.filter((u) => u.estado === 'activo' && (!u.expiraEn || u.expiraEn > now));
      const newPassphrase = generatePassphrase();
      const derived = await deriveTeamKeys(newPassphrase);
      const res = await required(ctx.accounts, 'ctx.accounts').rotateTeamKey({
        currentPassword,
        newTeamKeyB64: derived.encKey,
        activeUsers,
      });
      await ctx.sync?.reencryptCloud();
      await load();
      const lines = [
        `Nueva contraseña de respaldo del equipo: ${newPassphrase}`,
        '',
        ...(res.issued.length
          ? [
              `Claves temporales de un solo uso para cuentas activas (vencen en ${INITIAL_PASSWORD_HOURS} h):`,
              ...res.issued.map((x) => `- ${x.nombre} (${formatRut(x.rut)}): ${x.tempPassword}`),
            ]
          : ['No hubo otras cuentas activas que actualizar.']),
      ];
      await uiCopy({
        title: 'Llave de cifrado rotada',
        message:
          'Todos los datos en la nube fueron re-cifrados con la nueva llave K. Guarda esta contraseña de respaldo y entrega las claves temporales por un canal seguro:',
        copyText: lines.join('\n'),
        tone: 'ok',
      });
    } catch (e) {
      uiAlert({ title: 'No se pudo rotar la llave', message: /** @type {Error} */ (e).message, tone: 'danger' });
    }
  }

  function render() {
    const card = $('#usersCard');
    card.hidden = !isAdmin();
    renderSecurityCard();
    if (!isAdmin()) return;
    $('#usersCount').textContent = String(users.filter((u) => u.estado === 'activo').length);
    const fromProfiles = profilesWithoutAccount();
    $('#usersFromProfiles').hidden = !fromProfiles.length;
    $('#usersFromProfiles').textContent = `Crear desde perfiles (${fromProfiles.length})`;
    const now = Date.now();
    setHtml(
      $('#usersList'),
      users.length
        ? html`${users.map((u) => {
            const tags = userTags(u, now);
            const meta = userMeta(u);
            const me = u.id === ctx.accounts?.user?.id;
            return html`<div class="prow${u.estado !== 'activo' ? ' off' : ''}">
              <div class="pmain static">
                <span class="pname">${u.nombre}${me ? html` <span class="muted">(tú)</span>` : ''}</span>
                <span class="pmeta">${meta}</span>
                <span class="ptags">${tags}</span>
              </div>
              <div class="pact">
                <button type="button" class="ib sm" data-a="edit" data-id="${u.id}" title="Editar" aria-label="Editar a ${u.nombre}">${icon('edit')}</button>
                <button type="button" class="ib sm" data-a="reset" data-id="${u.id}" title="Restablecer clave" aria-label="Restablecer la clave de ${u.nombre}">${icon('lock')}</button>
                ${u.totpActivo ? html`<button type="button" class="btn sm" data-a="reset2fa" data-id="${u.id}">Restablecer 2FA</button>` : ''}
                <button type="button" class="btn sm" data-a="toggle" data-id="${u.id}">${u.estado === 'activo' ? 'Desactivar' : 'Reactivar'}</button>
              </div>
            </div>`;
          })}`
        : html`<div class="empty">${loading ? 'Cargando…' : 'Sin cuentas cargadas.'}</div>`,
    );
  }

  /** Perfiles (catálogo) con RUT válido que aún no tienen cuenta. */
  function profilesWithoutAccount() {
    const ruts = new Set(users.map((u) => accountRut(u.rut)));
    return ctx.medicos.filter((m) => accountRut(m.rut) && !ruts.has(accountRut(m.rut)));
  }

  /* ---------------------------------------------------------- alta */

  /** @param {{rut?: string, nombre?: string, rol?: string, apellido_paterno?: string, apellido_materno?: string, nombres?: string}} [preset] */
  function create(preset = {}) {
    openDialog({
      title: 'Nuevo usuario',
      okLabel: 'Crear',
      fields: [
        { id: 'rut', label: 'RUT', value: preset.rut ? formatRut(preset.rut) : '', placeholder: '12.345.678-9' },
        ...profileNameFields(preset),
        { id: 'rol', label: 'Profesión', value: preset.rol || 'medico', options: ROLE_OPTIONS },
        { id: 'admin', label: 'Administrador/a', value: 'no', options: ADMIN_OPTIONS },
        { id: 'expira', label: 'Vence el (opcional, ej. fin de ronda visitante)', type: 'date', value: '' },
      ],
      onSave: (values) => {
        const { rut, rol, admin, expira } = values;
        const parts = profileNameValues(values, preset);
        const nombre = personName(parts);
        if (!accountRut(rut)) return 'RUT inválido (revisa el dígito verificador).';
        if (nombre.length < 3) return 'Escribe el nombre completo.';
        if (expira && !isIsoDate(expira)) return 'Fecha de vencimiento no válida.';
        if (users.some((u) => accountRut(u.rut) === accountRut(rut))) return 'Ya existe una cuenta con ese RUT.';
        const expiraEn = expiryFromIso(expira);
        setTimeout(
          /** @returns {undefined} */ () => void doCreate({ rut: accountRut(rut), nombre, ...parts, rol, admin: admin === 'si', expiraEn }),
          0,
        );
        return null;
      },
    });
  }

  /** @param {import('../sync/accountCrypto.js').PerfilCuenta & {rol: string, admin: boolean, expiraEn: number | null}} p */
  async function doCreate(p) {
    try {
      const t = await token();
      const uid = newUserId();
      const { complemento } = await api.preparar(t, uid);
      const tempPassword = generateTempPassword();
      const c = await credentialsFor({ password: tempPassword, teamKeyB64: teamKeyB64(), uid, complemento });
      const perfil = await encryptProfile(await importEncKey(teamKeyB64()), uid, {
        nombre: p.nombre,
        ...nameParts(p),
        rut: p.rut,
        rol: p.rol,
      });
      await api.crear(t, {
        id: uid,
        rut: p.rut,
        rol: p.rol,
        admin: p.admin,
        expiraEn: p.expiraEn,
        perfil,
        sal: c.sal,
        iter: c.iter,
        acceso: c.acceso,
        envuelta: c.envuelta,
      });
      await load();
      await uiCopy({
        title: 'Cuenta creada',
        message: `${p.nombre} entra con su RUT (${formatRut(p.rut)}) y esta clave temporal de un solo uso (vence en ${INITIAL_PASSWORD_HOURS} horas). Entrégasela por un canal seguro; no se volverá a mostrar:`,
        copyText: tempPassword,
        tone: 'ok',
      });
    } catch (e) {
      uiAlert({ title: 'No se creó la cuenta', message: /** @type {Error} */ (e).message, tone: 'danger' });
    }
  }

  function createFromProfiles() {
    const list = profilesWithoutAccount();
    if (!list.length) return;
    openDialog({
      title: 'Crear desde un perfil',
      okLabel: 'Continuar',
      fields: [
        {
          id: 'perfil',
          label: 'Perfil',
          value: list[0].id,
          options: list.map((m) => ({ value: m.id, label: `${m.nombre} · ${formatRut(m.rut)}` })),
        },
      ],
      onSave: ({ perfil }) => {
        const m = list.find((x) => x.id === perfil);
        if (m) {
          setTimeout(
            () => create({ rut: m.rut, nombre: m.nombre, ...nameParts(m), rol: m.rol === 'admision' ? 'administrativo' : m.rol }),
            0,
          );
        }
        return null;
      },
    });
  }

  /* -------------------------------------------------------- editar */

  /** @param {UsuarioVista} u */
  function edit(u) {
    openDialog({
      title: `Editar a ${u.nombre}`,
      fields: [
        ...profileNameFields(u),
        { id: 'rol', label: 'Profesión', value: u.rol, options: ROLE_OPTIONS },
        { id: 'admin', label: 'Administrador/a', value: u.admin ? 'si' : 'no', options: ADMIN_OPTIONS },
        { id: 'expira', label: 'Vence el (opcional; vacío = sin vencimiento)', type: 'date', value: isoFromExpiry(u.expiraEn) },
      ],
      onSave: (values) => {
        const { rol, admin, expira } = values;
        const parts = profileNameValues(values, u);
        const nombre = personName(parts);
        if (nombre.length < 3) return 'Escribe el nombre completo.';
        if (expira && !isIsoDate(expira)) return 'Fecha de vencimiento no válida.';
        const expiraEn = expiryFromIso(expira);
        setTimeout(async () => {
          try {
            const perfil = await encryptProfile(await importEncKey(teamKeyB64()), u.id, { nombre, ...parts, rut: u.rut, rol });
            await api.editar(await token(), { id: u.id, rol, admin: admin === 'si', expiraEn, perfil });
            await load();
            toast('Usuario actualizado');
          } catch (e) {
            uiAlert({ title: 'No se guardaron los cambios', message: /** @type {Error} */ (e).message, tone: 'danger' });
          }
        }, 0);
        return null;
      },
    });
  }

  /** @param {UsuarioVista} u */
  async function reset(u) {
    const ok = await uiConfirm({
      title: 'Restablecer clave',
      message: `Se generará una clave temporal aleatoria de un solo uso para ${u.nombre}, válida por ${INITIAL_PASSWORD_HOURS} horas. Sus sesiones abiertas se cierran y al entrar deberá crear una clave nueva.`,
      tone: 'warn',
      okLabel: 'Restablecer',
    });
    if (!ok) return;
    try {
      const t = await token();
      const { complemento } = await api.preparar(t, u.id, true);
      const tempPassword = generateTempPassword();
      const c = await credentialsFor({ password: tempPassword, teamKeyB64: teamKeyB64(), uid: u.id, complemento });
      await api.restablecer(t, { id: u.id, sal: c.sal, iter: c.iter, acceso: c.acceso, envuelta: c.envuelta });
      await load();
      await uiCopy({
        title: 'Clave restablecida',
        message: `Entrega esta clave temporal de un solo uso a ${u.nombre} por un canal seguro (vence en ${INITIAL_PASSWORD_HOURS} horas; no se volverá a mostrar):`,
        copyText: tempPassword,
        tone: 'ok',
      });
    } catch (e) {
      uiAlert({ title: 'No se restableció la clave', message: /** @type {Error} */ (e).message, tone: 'danger' });
    }
  }

  /** @param {UsuarioVista} u */
  async function reset2fa(u) {
    const ok = await uiConfirm({
      title: 'Restablecer Google Authenticator (2FA)',
      message: `Se desactivará el segundo factor de ${u.nombre} y se cerrarán sus sesiones abiertas. Al volver a entrar deberá escanear un nuevo código QR.`,
      tone: 'warn',
      okLabel: 'Restablecer 2FA',
    });
    if (!ok) return;
    try {
      await api.restablecer2fa(await token(), u.id);
      await load();
      toast(`2FA de ${u.nombre} restablecido`);
    } catch (e) {
      uiAlert({ title: 'No se restableció el 2FA', message: /** @type {Error} */ (e).message, tone: 'danger' });
    }
  }

  /** @param {UsuarioVista} u */
  async function toggle(u) {
    const off = u.estado === 'activo';
    if (off) {
      const ok = await uiConfirm({
        title: 'Desactivar cuenta',
        message: `${u.nombre} no podrá entrar ni sincronizar, y sus sesiones abiertas se cierran. Lo que registró se conserva. Puedes reactivarla después.`,
        tone: 'danger',
        okLabel: 'Desactivar',
      });
      if (!ok) return;
    }
    try {
      await api.editar(await token(), { id: u.id, estado: off ? 'desactivado' : 'activo' });
      await load();
      toast(off ? 'Cuenta desactivada' : 'Cuenta reactivada');
    } catch (e) {
      uiAlert({ title: 'No se pudo cambiar', message: /** @type {Error} */ (e).message, tone: 'danger' });
    }
  }

  /** Cuentas con nombre (también para el registro de accesos). */
  ctx.loadAccountUsers = async () => {
    await load();
    return users;
  };

  $('#usersAdd').addEventListener('click', () => create());
  $('#usersFromProfiles').addEventListener('click', createFromProfiles);
  $('#usersReload').addEventListener('click', /** @returns {undefined} */ () => void load());
  $('#rotateKeyBtn').addEventListener('click', openRotateKeyDialog);
  $('#usersSearch').addEventListener('input', () => {
    const q = normalizeText($('#usersSearch').value);
    for (const row of /** @type {HTMLElement[]} */ ([...$('#usersList').querySelectorAll('.prow')])) {
      row.hidden = Boolean(q) && !normalizeText(row.textContent).includes(q);
    }
  });
  $('#usersList').addEventListener('click', (/** @type {MouseEvent} */ e) => {
    const b = /** @type {HTMLElement} */ (e.target).closest('button[data-a]');
    const u = b && users.find((x) => x.id === /** @type {HTMLElement} */ (b).dataset.id);
    if (!u) return;
    const a = /** @type {HTMLElement} */ (b).dataset.a;
    if (a === 'edit') edit(u);
    if (a === 'reset') void reset(u);
    if (a === 'reset2fa') void reset2fa(u);
    if (a === 'toggle') void toggle(u);
  });
  ctx.on(TOPICS.CUENTA, () => {
    render();
    void load();
  });
  // Al abrir Ajustes, la lista se actualiza.
  ctx.on(tabTopic('t-aj'), /** @returns {undefined} */ () => void load());
  render();
}
