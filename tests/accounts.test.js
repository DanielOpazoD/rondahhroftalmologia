import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { deriveTeamKeys, tokenHash, importEncKey, encryptPayload } from '../src/sync/crypto.js';
import { createSyncHandler, memoryBlobStore } from '../src/sync/server.js';
import { createAccounts } from '../src/sync/accounts.js';
import { createAccountStore } from '../src/sync/accounts/store.js';
import {
  credentialsFor,
  deriveAccountSecrets,
  unwrapTeamKey,
  encryptProfile,
  decryptProfile,
  ACCOUNT_ITERATIONS,
} from '../src/sync/accountCrypto.js';
import {
  passwordProblem,
  generateTempPassword,
  INITIAL_PASSWORD_HOURS,
  accountRut,
  newUserId,
  loginState,
  USER_ID_RE,
  ACCOUNT_LOCK,
  CHALLENGE_MS,
  TOTP_PENDING_MS,
  isTotpCode,
  normalizeBackupCode,
  generateBackupCodes,
} from '../src/core/accounts.js';
import { can, PERMISSIONS } from '../src/core/permissions.js';
import { hmacSha256, toHex } from '../src/lib/sha256.js';
import { totpAt } from '../src/lib/totp.js';
import { rutCheckDigit } from '../src/core/format.js';

const PASS = 'K7QM3-XRT9P-ZAWD4-N8F2C';
const ITER = 100_000; // mínimo que acepta el servidor (rápido en las pruebas)
const ADMIN_RUT = '17.752.753-K';
const DAY = 24 * 3600_000;
/** El RUT n.º i de una serie sin cuentas (cada uno con su propio límite de 5 intentos). @param {number} i */
const unknownRut = (i) => {
  const body = String(30_000_000 + i);
  return `${body}-${rutCheckDigit(body)}`;
};

describe('reglas de cuentas', () => {
  test('clave temporal aleatoria (12 h); reglas de la clave nueva (prohíbe incluir el RUT)', () => {
    assert.equal(INITIAL_PASSWORD_HOURS, 12);
    const t1 = generateTempPassword();
    const t2 = generateTempPassword();
    assert.match(t1, /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
    assert.notEqual(t1, t2);
    assert.equal(accountRut('17752753k'), '17752753-K');
    assert.equal(accountRut('17.752.753-1'), '', 'RUT con dígito verificador inválido');
    assert.match(passwordProblem('Ab1#'), /8 caracteres/);
    assert.match(passwordProblem('Ojo2026'), /8 caracteres/, 'la regla anterior (6 sin símbolo) ya no basta');
    assert.match(passwordProblem('abcdefg1#'), /mayúscula/);
    assert.match(passwordProblem('Abcdefgh#'), /número/);
    assert.match(passwordProblem('Abcdefg12'), /símbolo/);
    assert.match(passwordProblem('Abcd efg 12'), /símbolo/, 'un espacio no cuenta como símbolo');
    assert.equal(passwordProblem('Ojo#2026'), null);
    for (const sym of ['!', '?', '.', '-', '_', '@', '$', '¿', '¡', '*']) assert.equal(passwordProblem(`Ojo2026${sym}`), null, sym);
    assert.match(passwordProblem('Ojo#2026', { current: 'Ojo#2026' }), /distinta de la actual/);
    assert.equal(passwordProblem('Ojo#2027', { current: 'Ojo#2026' }), null);
    assert.equal(passwordProblem('Ñandu-77'), null, 'la Ñ cuenta como mayúscula');
    assert.match(passwordProblem('17752753', { rut: ADMIN_RUT }), /mayúscula/);
    assert.match(passwordProblem('A#17752753', { rut: ADMIN_RUT }), /RUT/);
    assert.equal(passwordProblem('Clave#12', { rut: ADMIN_RUT }), null);
    assert.match(newUserId(), USER_ID_RE);
    assert.equal(loginState({ estado: 'activo', debeCambiar: true, tempExpira: 10 }, 20), 'clave_inicial_vencida');
    assert.equal(loginState({ estado: 'activo', bloqueadaHasta: 30 }, 20), 'bloqueada');
    assert.equal(loginState({ estado: 'desactivado' }, 20), 'desactivada');
    assert.equal(isTotpCode('123456'), true);
    assert.equal(isTotpCode('123 456'), true);
    assert.equal(isTotpCode('12345'), false);
    assert.equal(normalizeBackupCode('abcd-2345'), 'ABCD2345');
    assert.equal(normalizeBackupCode('1234'), '');
    const codes = generateBackupCodes();
    assert.equal(codes.length, 8);
    assert.equal(new Set(codes).size, 8);
    for (const c of codes) assert.match(c, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  });

  test('permisos: clínicos editan, administrativos ven e ingresan, administradores gestionan', () => {
    const medico = { rol: 'medico', admin: false };
    const adm = { rol: 'administrativo', admin: false };
    const admin = { rol: 'administrativo', admin: true };
    assert.ok(can(medico, PERMISSIONS.EDITAR_CLINICO) && !can(medico, PERMISSIONS.USUARIOS));
    assert.ok(can(adm, PERMISSIONS.VER) && can(adm, PERMISSIONS.INGRESO) && !can(adm, PERMISSIONS.EDITAR_CLINICO));
    assert.ok(can(admin, PERMISSIONS.USUARIOS) && can(admin, PERMISSIONS.AJUSTES) && !can(admin, PERMISSIONS.EDITAR_CLINICO));
    assert.ok(can(null, PERMISSIONS.EDITAR_CLINICO), 'sin cuentas activadas, todo permitido (como antes)');
    assert.equal(can(medico, 'inventado'), false);
  });
});

/** Servidor de pruebas: sincronización y cuentas sobre el mismo almacén, con reloj controlable. */
async function setup() {
  const keys = await deriveTeamKeys(PASS);
  const secret = tokenHash(keys.token);
  const store = memoryBlobStore();
  const clock = { t: Date.UTC(2026, 10, 15, 12) };
  const now = () => clock.t;
  const accounts = createAccounts({ store, secret, now });
  const sync = createSyncHandler({ store, tokenHash: secret, accounts, now, authLimit: false });
  const call = async (path, { method = 'POST', body, token } = {}) => {
    const handler = path.startsWith('sync/') ? sync : accounts.handler;
    const res = await handler(
      new Request(`https://x/api/${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: method === 'GET' ? undefined : JSON.stringify(body || {}),
      }),
    );
    return { status: res.status, body: await res.json() };
  };
  const teamKey = await importEncKey(keys.encKey);
  /** Secretos TOTP activos por RUT normalizado para los ayudantes de prueba. */
  const totpSecrets = new Map();
  /** Clave temporal aleatoria usada al crear cada cuenta en la prueba (por RUT canónico). */
  const tempPasswords = new Map();
  /** Datos de una cuenta nueva con clave temporal aleatoria, calculados como en el PC. */
  const newAccount = async ({ rut, nombre, rol, admin = false, complemento, uid, password = generateTempPassword() }) => {
    tempPasswords.set(accountRut(rut), password);
    return {
      id: uid,
      rut,
      rol,
      admin,
      perfil: await encryptProfile(teamKey, uid, { nombre, rut, rol }),
      ...(await credentialsFor({ password, teamKeyB64: keys.encKey, uid, complemento, iterations: ITER })),
    };
  };
  /** Configura Google Authenticator (TOTP) sobre una sesión sin 2FA y guarda el secreto para ingresos futuros. */
  const enroll2fa = async (token, rut) => {
    const init = await call('cuentas/totp_iniciar', { token, body: {} });
    assert.equal(init.status, 200, JSON.stringify(init.body));
    const secreto = init.body.secreto;
    const conf = await call('cuentas/totp_confirmar', { token, body: { codigo: totpAt(secreto, clock.t) } });
    assert.equal(conf.status, 200, JSON.stringify(conf.body));
    totpSecrets.set(accountRut(rut), secreto);
    return { secreto, token: conf.body.token, respaldos: conf.body.respaldos };
  };
  /** Entra como lo hace el PC: pide la sal, deriva, envía `acceso` y, si corresponde, verifica el 2FA. */
  const login = async (rut, password, opts = {}) => {
    const { body: s } = await call('cuentas/sal', { body: { rut } });
    const sec = await deriveAccountSecrets(password, s.sal, s.iter);
    const r = await call('cuentas/entrar', { body: { rut, acceso: sec.acceso } });
    if (r.status === 200 && r.body.requiere2fa && !opts.raw) {
      let codigo = opts.codigo;
      if (codigo === undefined) {
        if (!opts.sameStep) clock.t += 30_000;
        codigo = totpAt(totpSecrets.get(accountRut(rut)), clock.t);
      }
      const r2 = await call('cuentas/verificar_2fa', { body: { desafio: r.body.desafio, codigo } });
      return { ...r2, sec, desafio: r.body.desafio };
    }
    return { ...r, sec };
  };
  /** Cambia la clave con la sesión dada. */
  const changePassword = async (token, uid, complemento, password, accesoActual) => {
    const c = await credentialsFor({ password, teamKeyB64: keys.encKey, uid, complemento, iterations: ITER });
    return call('cuentas/clave', { token, body: { ...c, ...(accesoActual ? { accesoActual } : {}) } });
  };
  return { keys, secret, accounts, store, clock, call, newAccount, tempPasswords, enroll2fa, totpSecrets, login, changePassword, teamKey };
}

/** Activa las cuentas con un primer administrador, deja su clave cambiada y su 2FA configurado. */
async function activated() {
  const env = await setup();
  const uid = newUserId();
  const { body: prep } = await env.call('cuentas/preparar', { token: env.keys.token, body: { id: uid } });
  const usuario = await env.newAccount({ rut: ADMIN_RUT, nombre: 'Dra. Admin Prueba', rol: 'medico', complemento: prep.complemento, uid });
  const act = await env.call('cuentas/activar', { token: env.keys.token, body: { usuario } });
  assert.equal(act.status, 200, JSON.stringify(act.body));
  const first = await env.login(ADMIN_RUT, env.tempPasswords.get(accountRut(ADMIN_RUT)));
  assert.equal(first.status, 200);
  const changed = await env.changePassword(first.body.token, uid, first.body.usuario.complemento, 'Ojo2026');
  assert.equal(changed.status, 200);
  const mfa = await env.enroll2fa(changed.body.token, ADMIN_RUT);
  return { ...env, adminId: uid, adminToken: mfa.token, adminTotp: mfa.secreto, adminBackups: mfa.respaldos };
}

describe('servidor de cuentas', () => {
  test('activación: el primer administrador entra con su RUT, abre la clave del equipo y debe cambiar la clave', async () => {
    const env = await setup();
    assert.deepEqual((await env.call('cuentas/estado', { method: 'GET' })).body, { activas: false });
    // Antes de activar: la contraseña del equipo sincroniza como siempre.
    assert.equal((await env.call('sync/list', { method: 'GET', token: env.keys.token })).status, 200);
    // Preparar y activar exigen la contraseña del equipo.
    const uid = newUserId();
    assert.equal((await env.call('cuentas/preparar', { body: { id: uid } })).status, 401);
    const { body: prep } = await env.call('cuentas/preparar', { token: env.keys.token, body: { id: uid } });
    const usuario = await env.newAccount({
      rut: ADMIN_RUT,
      nombre: 'Dra. Admin Prueba',
      rol: 'medico',
      complemento: prep.complemento,
      uid,
    });
    assert.equal((await env.call('cuentas/activar', { token: 'otra', body: { usuario } })).status, 401);
    assert.equal((await env.call('cuentas/activar', { token: env.keys.token, body: { usuario } })).status, 200);
    assert.equal((await env.call('cuentas/activar', { token: env.keys.token, body: { usuario } })).status, 409, 'solo una vez');
    assert.deepEqual((await env.call('cuentas/estado', { method: 'GET' })).body, { activas: true });

    // Desde ahora la contraseña del equipo ya no sincroniza.
    const legacy = await env.call('sync/list', { method: 'GET', token: env.keys.token });
    assert.equal(legacy.status, 401);
    assert.equal(legacy.body.code, 'sesion_invalida');

    // Primer ingreso con la clave temporal aleatoria (el RUT sin dígito verificador NO sirve).
    const adminTemp = env.tempPasswords.get(accountRut(ADMIN_RUT));
    assert.equal((await env.login(ADMIN_RUT, '17752753')).status, 401);
    const r = await env.login('17752753-k', adminTemp);
    assert.equal(r.status, 200);
    const u = r.body.usuario;
    assert.equal(u.debeCambiar, true);
    assert.equal(u.admin, true);
    // El PC abre la clave del equipo y el perfil.
    const k = await unwrapTeamKey(u.envuelta, { envoltura: r.sec.envoltura, complemento: u.complemento, uid });
    assert.equal(k, env.keys.encKey);
    assert.deepEqual(await decryptProfile(env.teamKey, uid, u.perfil), { nombre: 'Dra. Admin Prueba', rut: ADMIN_RUT, rol: 'medico' });
    // Sin cambiar la clave: no sincroniza ni registra eventos.
    assert.equal((await env.call('sync/list', { method: 'GET', token: r.body.token })).body.code, 'debe_cambiar_clave');
    assert.equal((await env.call('cuentas/eventos', { token: r.body.token, body: { eventos: [] } })).status, 403);
    // Cambio de clave: ahora exige configurar Google Authenticator (2FA) antes de sincronizar.
    const c = await env.changePassword(r.body.token, uid, u.complemento, 'Ojo2026');
    assert.equal(c.status, 200);
    assert.equal(c.body.debeConfigurar2fa, true);
    assert.equal((await env.call('sync/list', { method: 'GET', token: c.body.token })).body.code, 'debe_configurar_2fa');
    assert.equal((await env.call('cuentas/eventos', { token: c.body.token, body: { eventos: [] } })).body.code, 'debe_configurar_2fa');
    // Tras activar 2FA: ahora sincroniza, y la clave inicial deja de servir.
    const mfa = await env.enroll2fa(c.body.token, ADMIN_RUT);
    assert.equal(mfa.respaldos.length, 8);
    assert.equal((await env.call('sync/list', { method: 'GET', token: mfa.token })).status, 200);
    assert.equal((await env.login(ADMIN_RUT, adminTemp)).status, 401);
    const again = await env.login(ADMIN_RUT, 'Ojo2026');
    assert.equal(again.body.usuario.debeCambiar, false);
    assert.equal(again.body.usuario.debeConfigurar2fa, false);
    assert.equal(again.body.usuario.totpSecreto, mfa.secreto);
    assert.equal(
      await unwrapTeamKey(again.body.usuario.envuelta, {
        envoltura: again.sec.envoltura,
        complemento: again.body.usuario.complemento,
        uid,
      }),
      env.keys.encKey,
    );
  });

  test('el servidor no guarda RUT, nombres, claves ni secretos 2FA en claro', async () => {
    const env = await activated();
    const all = JSON.stringify([...env.store._map.entries()]);
    for (const s of ['17752753', 'Admin Prueba', 'Ojo2026', env.keys.encKey, env.adminTotp, ...env.adminBackups]) {
      assert.equal(all.includes(s), false, s);
    }
  });

  test('cambio de clave fuera del primer ingreso: exige la actual', async () => {
    const env = await activated();
    const { body: me } = await env.login(ADMIN_RUT, 'Ojo2026');
    const comp = me.usuario.complemento;
    assert.equal((await env.changePassword(me.token, env.adminId, comp, 'Nueva22')).status, 401);
    const wrongCurrent = await deriveAccountSecrets(
      'Malo123',
      (await env.call('cuentas/sal', { body: { rut: ADMIN_RUT } })).body.sal,
      ITER,
    );
    assert.equal((await env.changePassword(me.token, env.adminId, comp, 'Nueva22', wrongCurrent.acceso)).status, 401);
    const cur = await env.login(ADMIN_RUT, 'Ojo2026');
    assert.equal((await env.changePassword(me.token, env.adminId, comp, 'Nueva22', cur.sec.acceso)).status, 200);
    assert.equal((await env.login(ADMIN_RUT, 'Nueva22')).status, 200);
  });

  test('bloqueo: 5 intentos fallidos bloquean la cuenta 15 min; la sal no revela si un RUT tiene cuenta', async () => {
    const env = await activated();
    for (let i = 0; i < 4; i++) assert.equal((await env.login(ADMIN_RUT, 'Malo' + i)).status, 401);
    const fifth = await env.login(ADMIN_RUT, 'Malo9');
    assert.equal(fifth.status, 401);
    const blocked = await env.login(ADMIN_RUT, 'Ojo2026');
    assert.equal(blocked.status, 423, 'ni con la clave correcta mientras dura el bloqueo');
    env.clock.t += 16 * 60_000;
    assert.equal((await env.login(ADMIN_RUT, 'Ojo2026')).status, 200);
    // Sal de un RUT sin cuenta: estable y con la misma forma.
    const a = await env.call('cuentas/sal', { body: { rut: '11.111.111-1' } });
    const b = await env.call('cuentas/sal', { body: { rut: '11.111.111-1' } });
    assert.equal(a.body.iter, ACCOUNT_ITERATIONS, 'las mismas iteraciones que una cuenta real: no delata que no existe');
    assert.equal(a.body.sal, b.body.sal);
    assert.equal(a.body.sal.length, 24);
    assert.equal((await env.login('11.111.111-1', '11111111')).status, 401);
  });

  test('administración: crear, RUT único, permisos, último administrador, desactivar corta la sesión', async () => {
    const env = await activated();
    const uid = newUserId();
    const { body: prep } = await env.call('cuentas/preparar', { token: env.adminToken, body: { id: uid } });
    const admTemp = generateTempPassword();
    const acc = await env.newAccount({
      rut: '11.111.111-1',
      nombre: 'Ana Admisión',
      rol: 'administrativo',
      complemento: prep.complemento,
      uid,
      password: admTemp,
    });
    const created = await env.call('cuentas/crear', { token: env.adminToken, body: acc });
    assert.equal(created.status, 200);
    assert.equal(created.body.usuario.debeCambiar, true);
    assert.equal(created.body.usuario.verificador, undefined, 'sin secretos en la respuesta');
    // RUT repetido.
    const uid2 = newUserId();
    const { body: prep2 } = await env.call('cuentas/preparar', { token: env.adminToken, body: { id: uid2 } });
    const dup = await env.newAccount({ rut: '11111111-1', nombre: 'Otra', rol: 'medico', complemento: prep2.complemento, uid: uid2 });
    assert.equal((await env.call('cuentas/crear', { token: env.adminToken, body: dup })).status, 409);

    // La administrativa entra con su clave temporal, cambia su clave, activa 2FA y sincroniza; no puede administrar.
    const first = await env.login('11.111.111-1', admTemp);
    const c = await env.changePassword(first.body.token, uid, first.body.usuario.complemento, 'Admis1');
    const tok = (await env.enroll2fa(c.body.token, '11.111.111-1')).token;
    assert.equal((await env.call('sync/list', { method: 'GET', token: tok })).status, 200);
    assert.equal((await env.call('cuentas/usuarios', { method: 'GET', token: tok })).status, 403);
    assert.equal((await env.call('cuentas/crear', { token: tok, body: dup })).status, 403);

    // Siempre queda un administrador activo.
    const solo = await env.call('cuentas/editar', { token: env.adminToken, body: { id: env.adminId, admin: false } });
    assert.equal(solo.status, 409);
    assert.equal(solo.body.code, 'ultimo_admin');
    assert.equal(
      (await env.call('cuentas/editar', { token: env.adminToken, body: { id: env.adminId, estado: 'desactivado' } })).status,
      409,
    );
    // Con un segundo administrador, sí.
    assert.equal((await env.call('cuentas/editar', { token: env.adminToken, body: { id: uid, admin: true } })).status, 200);
    assert.equal((await env.call('cuentas/editar', { token: env.adminToken, body: { id: uid, admin: false } })).status, 200);

    // Desactivar: su sesión deja de servir de inmediato y no puede volver a entrar.
    assert.equal((await env.call('cuentas/editar', { token: env.adminToken, body: { id: uid, estado: 'desactivado' } })).status, 200);
    const cut = await env.call('sync/list', { method: 'GET', token: tok });
    assert.equal(cut.status, 403);
    assert.equal(cut.body.code, 'cuenta_desactivada', 'la persona sabe por qué');
    assert.equal((await env.login('11.111.111-1', 'Admis1')).body.code, 'cuenta_desactivada');
    const list = (await env.call('cuentas/usuarios', { method: 'GET', token: env.adminToken })).body.usuarios;
    assert.deepEqual(list.map((u) => [u.id === env.adminId, u.estado]).sort(), [
      [false, 'desactivado'],
      [true, 'activo'],
    ]);
  });

  test('clave temporal: vence a las 12 horas; restablecer da otra y cierra las sesiones', async () => {
    const env = await activated();
    const uid = newUserId();
    const { body: prep } = await env.call('cuentas/preparar', { token: env.adminToken, body: { id: uid } });
    const temp1 = generateTempPassword();
    await env.call('cuentas/crear', {
      token: env.adminToken,
      body: await env.newAccount({
        rut: '11.111.111-1',
        nombre: 'Luis Tardío',
        rol: 'medico',
        complemento: prep.complemento,
        uid,
        password: temp1,
      }),
    });
    env.clock.t += 13 * 3600_000; // más de 12 h
    const late = await env.login('11.111.111-1', temp1);
    assert.equal(late.status, 403);
    assert.equal(late.body.code, 'clave_inicial_vencida');
    // El administrador la restablece (su sesión dura 12 h: entra de nuevo).
    const adminTok = (await env.login(ADMIN_RUT, 'Ojo2026')).body.token;
    // El complemento de una cuenta existente se pide con `existente` (y solo para cuentas que existen).
    assert.equal((await env.call('cuentas/preparar', { token: adminTok, body: { id: uid } })).status, 400);
    assert.equal((await env.call('cuentas/preparar', { token: adminTok, body: { id: newUserId(), existente: true } })).status, 400);
    const again = await env.call('cuentas/preparar', { token: adminTok, body: { id: uid, existente: true } });
    assert.equal(again.body.complemento, prep.complemento);
    const temp2 = generateTempPassword();
    const c = await credentialsFor({
      password: temp2,
      teamKeyB64: env.keys.encKey,
      uid,
      complemento: again.body.complemento,
      iterations: ITER,
    });
    assert.equal((await env.call('cuentas/restablecer', { token: adminTok, body: { id: uid, ...c } })).status, 200);
    assert.equal((await env.login('11.111.111-1', temp1)).status, 401);
    assert.equal((await env.login('11.111.111-1', temp2)).status, 200);
  });

  test('sesión: token alterado o vencido no sirve; salir la cierra', async () => {
    const env = await activated();
    const tok = env.adminToken;
    const tampered = tok.replace(/.$/, (c) => (c === '0' ? '1' : '0'));
    assert.equal((await env.call('sync/list', { method: 'GET', token: tampered })).status, 401);
    assert.equal((await env.call('cuentas/salir', { token: tok, body: { motivo: 'salir' } })).status, 200);
    assert.equal((await env.call('sync/list', { method: 'GET', token: tok })).status, 401, 'sesión cerrada');
    const fresh = (await env.login(ADMIN_RUT, 'Ojo2026')).body.token;
    env.clock.t += 13 * 3600_000;
    assert.equal((await env.call('sync/list', { method: 'GET', token: fresh })).status, 401, 'vencida a las 12 h');
  });

  test('registro de accesos: lo escribe el servidor con usuario y sesión; solo administradores lo leen', async () => {
    const env = await activated();
    const tok = env.adminToken;
    // Una escritura sincronizada queda atribuida a la sesión.
    const payload = await encryptPayload(env.teamKey, 'a1', 1000, { x: 1 });
    const put = await env.call('sync/put', { token: tok, body: { items: [{ id: 'a1', u: 1000, ...payload }] } });
    assert.deepEqual(put.body.saved, ['a1']);
    // Eventos que informa la app: solo los permitidos; usuario y hora los pone el servidor.
    const ev = await env.call('cuentas/eventos', {
      token: tok,
      body: {
        eventos: [
          { ev: 'atencion.ver', obj: 'a1' },
          { ev: 'ficha.ver', obj: 'p_abc', at: env.clock.t - 60_000, off: true },
          { ev: 'usuario.crear', obj: 'x' }, // solo lo registra el servidor
          { ev: 'atencion.ver', obj: '<script>' },
        ],
      },
    });
    assert.equal(ev.body.registrados, 2);
    await env.login(ADMIN_RUT, 'Malo1');
    const day = new Date(env.clock.t).toISOString().slice(0, 10);
    const r = await env.call(`cuentas/auditoria?desde=${day}&hasta=${day}`, { method: 'GET', token: tok });
    assert.equal(r.status, 200);
    const evs = r.body.eventos.map((e) => e.ev);
    for (const e of [
      'cuentas.activar',
      'usuario.crear',
      'sesion.inicio',
      'sesion.clave',
      'sync.escribir',
      'atencion.ver',
      'ficha.ver',
      'sesion.fallida',
    ]) {
      assert.ok(evs.includes(e), e);
    }
    assert.equal(evs.filter((e) => e === 'usuario.crear').length, 1, 'la app no puede registrar eventos de administración');
    const w = r.body.eventos.find((e) => e.ev === 'sync.escribir');
    assert.equal(w.u, env.adminId);
    assert.equal(w.n, 1);
    const off = r.body.eventos.find((e) => e.ev === 'ficha.ver');
    assert.equal(off.off, true);
    assert.equal(off.u, env.adminId);
    assert.ok(r.body.sesiones.some((s) => s.uid === env.adminId && s.inicio));
    // Rango demasiado grande.
    assert.equal((await env.call(`cuentas/auditoria?desde=2026-01-01&hasta=${day}`, { method: 'GET', token: tok })).status, 400);
  });
});

test('recuperar un administrador con la contraseña del equipo (script de operación)', async () => {
  const env = await activated();
  const accounts = createAccounts({ store: env.store, secret: tokenHash(env.keys.token), now: () => env.clock.t });
  const creds = (password) => (uid, complemento) =>
    credentialsFor({ password, teamKeyB64: env.keys.encKey, uid, complemento, iterations: ITER });
  // La cuenta existente vuelve a una clave temporal aleatoria, sin 2FA y como administradora activa.
  assert.equal((await env.login(ADMIN_RUT, 'Olvidada1')).status, 401);
  const tAdmin = generateTempPassword();
  const r = await accounts.recoverAdmin({ rut: ADMIN_RUT, credentials: creds(tAdmin) });
  assert.deepEqual(r, { uid: env.adminId, creada: false });
  const back = await env.login(ADMIN_RUT, tAdmin, { raw: true });
  assert.equal(back.status, 200);
  assert.equal(back.body.requiere2fa, undefined, 'recoverAdmin también reinicia el 2FA');
  assert.equal(back.body.usuario.debeCambiar, true);
  assert.equal(back.body.usuario.debeConfigurar2fa, true);
  assert.equal(back.body.usuario.admin, true);
  // Un RUT sin cuenta: se crea (con nombre) como administrador.
  const tNew = generateTempPassword();
  await assert.rejects(accounts.recoverAdmin({ rut: '11.111.111-1', credentials: creds(tNew) }), /nombre/);
  const n = await accounts.recoverAdmin({
    rut: '11.111.111-1',
    credentials: creds(tNew),
    perfil: (uid) => encryptProfile(env.teamKey, uid, { nombre: 'Nuevo Admin', rut: '11111111-1', rol: 'medico' }),
  });
  assert.equal(n.creada, true);
  assert.equal((await env.login('11.111.111-1', tNew)).body.usuario.admin, true);
});

test('registro de accesos: el rango es de hora local (de tarde en Rapa Nui ya es otro día UTC)', async () => {
  const env = await activated();
  // 19:30 en Rapa Nui (UTC-5) = 00:30 del día siguiente en UTC.
  env.clock.t = Date.UTC(2026, 10, 17, 0, 30);
  const token = (await env.login(ADMIN_RUT, 'Ojo2026')).body.token;
  await env.call('cuentas/eventos', { token, body: { eventos: [{ ev: 'ficha.ver', obj: 'p_tarde' }] } });
  // El PC pide su día local: 16-11 de 00:00 a 23:59:59 en UTC-5.
  const from = Date.UTC(2026, 10, 16, 5);
  const to = Date.UTC(2026, 10, 17, 4, 59, 59, 999);
  const r = await env.call(`cuentas/auditoria?desde=${from}&hasta=${to}`, { method: 'GET', token });
  assert.equal(r.status, 200);
  assert.ok(
    r.body.eventos.some((e) => e.obj === 'p_tarde'),
    'el evento de la tarde aparece en su día local',
  );
  // Y no aparece en el día local siguiente.
  const next = await env.call(`cuentas/auditoria?desde=${to + 1}&hasta=${to + 24 * 3600_000}`, { method: 'GET', token });
  assert.equal(
    next.body.eventos.some((e) => e.obj === 'p_tarde'),
    false,
  );
});

/* ------------------------------------------------------------------ */
/* Control de acceso, validación y errores del servidor de cuentas.   */
/* ------------------------------------------------------------------ */

/** Solicitud cruda al servidor de cuentas (método, cuerpo y cabeceras a elección). */
async function raw(env, path, { method = 'POST', body, headers = {} } = {}) {
  const res = await env.accounts.handler(new Request(`https://x/api/${path}`, { method, headers, body }));
  return { status: res.status, headers: res.headers, body: await res.json() };
}

/** Cuenta nueva creada por el administrador; con `password`, ya con su clave cambiada (y 2FA salvo `skip2fa`). */
async function addUser(env, { rut, rol = 'medico', admin = false, password, skip2fa = false }) {
  const uid = newUserId();
  const { body: prep } = await env.call('cuentas/preparar', { token: env.adminToken, body: { id: uid } });
  const temp = generateTempPassword();
  const acc = await env.newAccount({ rut, nombre: 'Persona Prueba', rol, admin, complemento: prep.complemento, uid, password: temp });
  const created = await env.call('cuentas/crear', { token: env.adminToken, body: acc });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const first = await env.login(rut, temp);
  assert.equal(first.status, 200);
  if (!password) return { uid, acc, token: first.body.token };
  const c = await env.changePassword(first.body.token, uid, first.body.usuario.complemento, password);
  assert.equal(c.status, 200);
  if (skip2fa) return { uid, acc, token: c.body.token };
  const mfa = await env.enroll2fa(c.body.token, rut);
  return { uid, acc, token: mfa.token, secreto: mfa.secreto, respaldos: mfa.respaldos };
}

/** Contenido (sin verificar) de un token de sesión. */
const tokenPayload = (tok) => JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString());
/** Token firmado con el secreto del servidor, con el contenido que se quiera. */
const signedToken = (secret, text) => {
  const body = Buffer.from(text).toString('base64url');
  return `s1.${body}.${toHex(hmacSha256(secret, `sesion:${body}`))}`;
};
const ADMIN_ROUTES = [
  ['preparar', 'POST'],
  ['usuarios', 'GET'],
  ['crear', 'POST'],
  ['editar', 'POST'],
  ['restablecer', 'POST'],
  ['restablecer_2fa', 'POST'],
  ['auditoria', 'GET'],
];
const HEX = 'ab'.repeat(32);

describe('servidor de cuentas: rutas, cuerpo y configuración', () => {
  test('ruta inexistente → 404 (sin heredar de Object.prototype); método equivocado → 405', async () => {
    const env = await setup();
    for (const action of ['nada', 'constructor', 'toString', '__proto__']) {
      const r = await raw(env, `cuentas/${action}`, { method: 'GET' });
      assert.equal(r.status, 404, action);
      assert.equal(r.body.code, 'ruta');
    }
    const root = await env.accounts.handler(new Request('https://x/'));
    assert.equal(root.status, 404, 'sin acción');
    const get = await raw(env, 'cuentas/entrar', { method: 'GET' });
    assert.equal(get.status, 405);
    assert.equal(get.body.code, 'metodo');
    assert.match(get.body.error, /POST/);
    assert.equal((await raw(env, 'cuentas/usuarios', { body: '{}' })).status, 405);
    // Toda respuesta, también los errores: sin caché y sin adivinar el tipo.
    assert.equal(get.headers.get('cache-control'), 'no-store');
    assert.equal(get.headers.get('x-content-type-options'), 'nosniff');
  });

  test('sin el secreto del servidor (o con uno mal formado) las cuentas no están disponibles: 503', async () => {
    for (const secret of [undefined, 'abc', 'AB'.repeat(32)]) {
      const accounts = createAccounts({ store: memoryBlobStore(), secret });
      const res = await accounts.handler(new Request('https://x/api/cuentas/estado'));
      assert.equal(res.status, 503, String(secret));
      assert.equal((await res.json()).code, 'no_configurado');
      // La sincronización usa authenticate directamente: también se niega.
      const a = await accounts.authenticate(new Request('https://x/api/sync/list', { headers: { authorization: 'Bearer s1.x.y' } }));
      assert.equal(a.ok, false);
      assert.equal(a.response.status, 503);
      await assert.rejects(accounts.recoverAdmin({ rut: ADMIN_RUT, credentials: async () => ({}) }), /secreto/);
    }
  });

  test('cuerpo JSON ilegible o que no es un objeto → 400 antes de llegar a la acción; vacío equivale a {}', async () => {
    const env = await activated();
    for (const body of ['no-json{', 'null', '5', '"texto"']) {
      const r = await raw(env, 'cuentas/sal', { body });
      assert.equal(r.status, 400, body);
      assert.equal(r.body.code, 'json_invalido');
    }
    const empty = await raw(env, 'cuentas/sal', { body: '' });
    assert.equal(empty.body.code, 'rut_invalido', 'el cuerpo vacío llega como {} y la acción lo valida');
  });

  test('cuerpo demasiado grande → 413 sin procesar la acción (no es un error interno)', async (t) => {
    const env = await activated();
    const errors = t.mock.method(console, 'error', () => {});
    const r = await raw(env, 'cuentas/sal', { body: JSON.stringify({ rut: ADMIN_RUT, relleno: 'x'.repeat(600_001) }) });
    assert.equal(r.status, 413);
    assert.equal(r.body.code, 'demasiado_grande');
    assert.equal(r.body.sal, undefined);
    assert.equal(errors.mock.callCount(), 0, 'una solicitud grande no se registra como falla del servidor');
  });

  test('un fallo del almacén responde 500 genérico, sin detalles internos', async (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const store = memoryBlobStore();
    store.get = async () => {
      throw new Error('detalle interno del almacén');
    };
    const logs = [];
    const accounts = createAccounts({ store, secret: 'ab'.repeat(32), log: (e) => logs.push(e) });
    const res = await accounts.handler(new Request('https://x/api/cuentas/estado'));
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.code, 'interno');
    assert.equal(JSON.stringify(body).includes('detalle interno'), false);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(errors.mock.callCount(), 1, 'el detalle queda en el registro del servidor');
    assert.deepEqual([logs[0].action, logs[0].status], ['estado', 500]);
  });
});

describe('servidor de cuentas: niveles de acceso', () => {
  test('rutas con sesión sin token (o con la contraseña del equipo tras activar) → 401', async () => {
    const env = await activated();
    for (const [action, method] of [
      ['salir', 'POST'],
      ['clave', 'POST'],
      ['totp_iniciar', 'POST'],
      ['totp_confirmar', 'POST'],
      ['totp_respaldos', 'POST'],
      ['eventos', 'POST'],
      ...ADMIN_ROUTES,
    ]) {
      const none = await env.call(`cuentas/${action}`, { method });
      assert.equal(none.status, 401, `${action} sin token`);
      assert.equal(none.body.code, 'sesion_invalida');
      const team = await env.call(`cuentas/${action}`, { method, token: env.keys.token, body: { id: newUserId() } });
      assert.equal(team.status, 401, `${action} con la contraseña del equipo`);
    }
  });

  test('con la clave inicial solo se puede cambiar la clave o salir (ni siquiera un administrador administra)', async () => {
    const env = await activated();
    const { token } = await addUser(env, { rut: '22.222.222-2', admin: true });
    assert.equal((await env.call('cuentas/eventos', { token, body: { eventos: [] } })).body.code, 'debe_cambiar_clave');
    for (const [action, method] of ADMIN_ROUTES) {
      const r = await env.call(`cuentas/${action}`, { method, token, body: { id: newUserId() } });
      assert.equal(r.status, 403, action);
      assert.equal(r.body.code, 'debe_cambiar_clave', action);
    }
    // `clave` es de nivel sesión: llega a la acción (aquí, datos inválidos).
    assert.equal((await env.call('cuentas/clave', { token, body: {} })).body.code, 'datos_invalidos');
    assert.equal((await env.call('cuentas/salir', { token, body: {} })).status, 200);
  });

  test('una cuenta sin administrador, con su clave ya cambiada, usa eventos pero no las rutas de administración', async () => {
    const env = await activated();
    const { token } = await addUser(env, { rut: '22.222.222-2', rol: 'tens', password: 'Tens2026' });
    assert.equal((await env.call('cuentas/eventos', { token, body: { eventos: [{ ev: 'ficha.ver' }] } })).status, 200);
    for (const [action, method] of ADMIN_ROUTES) {
      const r = await env.call(`cuentas/${action}`, { method, token, body: { id: newUserId() } });
      assert.equal(r.status, 403, action);
      assert.equal(r.body.code, 'sin_permiso', action);
    }
  });

  test('token con firma válida pero inconsistente con el almacén no sirve (sesión inexistente, de otra cuenta, contenido ilegible)', async () => {
    const env = await activated();
    const p = tokenPayload(env.adminToken);
    const ok = (text) => env.call('cuentas/usuarios', { method: 'GET', token: signedToken(env.secret, text) });
    assert.equal((await ok(JSON.stringify(p))).status, 200, 'el mismo contenido firmado igual es aceptado (control)');
    const cases = {
      'sesión de otra cuenta': JSON.stringify({ ...p, u: newUserId() }),
      'sesión inexistente': JSON.stringify({ ...p, s: p.s.slice(0, 8) + 'zzzzzzzzzzzzzzzz' }),
      'sin vencimiento': JSON.stringify({ u: p.u, s: p.s }),
      'no es JSON': 'esto-no-es-json-valido',
      'JSON nulo': 'null'.padEnd(12, ' '),
    };
    for (const [name, text] of Object.entries(cases)) {
      const r = await ok(text);
      assert.equal(r.status, 401, name);
      assert.equal(r.body.code, 'sesion_invalida', name);
    }
  });

  test('la sesión anota su última actividad, como mucho una escritura por minuto', async () => {
    const env = await activated();
    const { s } = tokenPayload(env.adminToken);
    const key = `_cuentas/s/${s.slice(0, 8)}/${s}`;
    const before = (await env.store.get(key)).ultimo;
    env.clock.t += 30_000;
    await env.call('cuentas/usuarios', { method: 'GET', token: env.adminToken });
    assert.equal((await env.store.get(key)).ultimo, before, 'dentro del minuto no reescribe');
    env.clock.t += 60_000;
    await env.call('cuentas/usuarios', { method: 'GET', token: env.adminToken });
    assert.equal((await env.store.get(key)).ultimo, env.clock.t);
  });
});

describe('servidor de cuentas: entrar y límites', () => {
  test('entrar antes de activar las cuentas → 409; con datos mal formados → 400 sin contar como intento fallido', async () => {
    const pre = await setup();
    assert.equal((await pre.call('cuentas/entrar', { body: { rut: ADMIN_RUT, acceso: HEX } })).body.code, 'cuentas_inactivas');
    const env = await activated();
    assert.equal((await env.call('cuentas/sal', { body: { rut: '17.752.753-1' } })).body.code, 'rut_invalido');
    for (const body of [{ rut: 'x', acceso: HEX }, { rut: ADMIN_RUT, acceso: 'XYZ' }, { rut: ADMIN_RUT }]) {
      for (let i = 0; i < ACCOUNT_LOCK.maxFails; i++) {
        assert.equal((await env.call('cuentas/entrar', { body })).body.code, 'datos_invalidos');
      }
    }
    assert.equal((await env.login(ADMIN_RUT, 'Ojo2026')).status, 200, 'la cuenta no quedó bloqueada');
  });

  test('límite por red: 30 intentos fallidos bloquean esa IP 15 min (retry-after), ni con la clave correcta; otra IP sigue', async () => {
    const env = await activated();
    const { body: s } = await env.call('cuentas/sal', { body: { rut: ADMIN_RUT } });
    const good = { rut: ADMIN_RUT, acceso: (await deriveAccountSecrets('Ojo2026', s.sal, s.iter)).acceso };
    const from = (ip, body) => raw(env, 'cuentas/entrar', { body: JSON.stringify(body), headers: { 'x-nf-client-connection-ip': ip } });
    // RUT distintos sin cuenta: cada uno tiene su límite, aquí actúa el de la red.
    const bad = (/** @type {number} */ i) => ({ rut: unknownRut(i), acceso: HEX });
    for (let i = 0; i < 30; i++) assert.equal((await from('10.0.0.1', bad(i))).status, 401);
    const blocked = await from('10.0.0.1', good);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.code, 'demasiados_intentos');
    assert.equal(blocked.headers.get('retry-after'), '900');
    // Detrás de un proxy cuenta la primera IP de x-forwarded-for.
    const proxied = await raw(env, 'cuentas/entrar', {
      body: JSON.stringify(good),
      headers: { 'x-forwarded-for': '10.0.0.1, 192.168.0.1' },
    });
    assert.equal(proxied.status, 429);
    assert.equal((await from('10.0.0.2', good)).status, 200, 'otra red no está bloqueada');
    // Al cumplirse el bloqueo (justo 15 min), los fallos se cuentan desde cero.
    env.clock.t += 15 * 60_000;
    assert.equal((await from('10.0.0.1', bad(99))).status, 401);
    assert.equal((await from('10.0.0.1', good)).status, 200);
  });

  test('intentos simultáneos con clave mala: no se saltan el bloqueo de la cuenta (antes 300 contaban como 1)', async () => {
    const env = await activated();
    await addUser(env, { rut: '22.222.222-2', password: 'Otra2026' });
    // Latencia como la de Netlify Blobs: las solicitudes simultáneas se intercalan.
    for (const m of ['get', 'setJSON', 'list', 'delete']) {
      const f = env.store[m].bind(env.store);
      env.store[m] = async (...args) => (await new Promise((r) => setTimeout(r, 2)), f(...args));
    }
    const bad = { rut: '22.222.222-2', acceso: HEX };
    const rs = await Promise.all(Array.from({ length: 100 }, () => env.call('cuentas/entrar', { body: bad })));
    const checked = rs.filter((r) => r.status === 401).length; // las que llegaron a revisar la clave
    assert.ok(checked <= ACCOUNT_LOCK.maxFails, `se revisó la clave ${checked} veces`);
    assert.equal((await env.login('22.222.222-2', 'Otra2026')).status, 423, 'la cuenta quedó bloqueada');
  });

  test('límite por red: los fallos espaciados más de 15 min no se acumulan', async () => {
    const env = await activated();
    const bad = (/** @type {number} */ i) => ({ rut: unknownRut(i), acceso: HEX });
    for (let i = 0; i < 29; i++) assert.equal((await env.call('cuentas/entrar', { body: bad(i) })).status, 401);
    env.clock.t += 16 * 60_000;
    for (let i = 0; i < 2; i++) assert.equal((await env.call('cuentas/entrar', { body: bad(100 + i) })).status, 401);
    assert.equal((await env.login(ADMIN_RUT, 'Ojo2026')).status, 200);
  });

  test('un RUT sin cuenta se bloquea igual que uno con cuenta: las respuestas no revelan cuál tiene cuenta', async () => {
    const env = await activated();
    await addUser(env, { rut: '22.222.222-2', password: 'Otra2026' });
    /** Estado y cuerpo de cada respuesta a 7 intentos con clave mala, 15 min de espera y 1 más. @param {string} rut */
    const trace = async (rut) => {
      const out = [];
      const t0 = env.clock.t;
      for (let i = 0; i < 7; i++) {
        const r = await env.call('cuentas/entrar', { body: { rut, acceso: HEX } });
        out.push([r.status, r.body]);
        env.clock.t += 60_000;
      }
      env.clock.t = t0 + 4 * 60_000 + ACCOUNT_LOCK.lockMs; // se cumple el bloqueo (desde el 5.º intento)
      const r = await env.call('cuentas/entrar', { body: { rut, acceso: HEX } });
      out.push([r.status, r.body]);
      env.clock.t = t0;
      return out;
    };
    const real = await trace('22.222.222-2');
    const none = await trace(unknownRut(1));
    assert.deepEqual(none, real);
    assert.deepEqual(
      real.map(([status]) => status),
      [401, 401, 401, 401, 401, 423, 423, 401],
    );
  });

  test('restablecer la clave desbloquea una cuenta bloqueada por intentos fallidos', async () => {
    const env = await activated();
    const { uid } = await addUser(env, { rut: '22.222.222-2', password: 'Otra2026' });
    for (let i = 0; i < ACCOUNT_LOCK.maxFails; i++) await env.login('22.222.222-2', 'Mala' + i);
    assert.equal((await env.login('22.222.222-2', 'Otra2026')).status, 423);
    const { body: prep } = await env.call('cuentas/preparar', { token: env.adminToken, body: { id: uid, existente: true } });
    const c = await credentialsFor({
      password: '22222222',
      teamKeyB64: env.keys.encKey,
      uid,
      complemento: prep.complemento,
      iterations: ITER,
    });
    assert.equal((await env.call('cuentas/restablecer', { token: env.adminToken, body: { id: uid, ...c } })).status, 200);
    const back = await env.login('22.222.222-2', '22222222');
    assert.equal(back.status, 200);
    assert.equal(back.body.usuario.debeCambiar, true);
  });
});

describe('servidor de cuentas: validación de las acciones', () => {
  test('activar: datos inválidos → 400 y las cuentas siguen inactivas; preparar el primero exige un id nuevo y válido', async () => {
    const env = await setup();
    const uid = newUserId();
    const { body: prep } = await env.call('cuentas/preparar', { token: env.keys.token, body: { id: uid } });
    const usuario = await env.newAccount({ rut: ADMIN_RUT, nombre: 'Admin', rol: 'medico', complemento: prep.complemento, uid });
    for (const body of [{}, { usuario: { ...usuario, rol: 'brujo' } }, { usuario: { ...usuario, iter: 10 } }]) {
      const r = await env.call('cuentas/activar', { token: env.keys.token, body });
      assert.equal(r.status, 400, JSON.stringify(body).slice(0, 40));
      assert.equal(r.body.code, 'datos_invalidos');
    }
    assert.deepEqual((await env.call('cuentas/estado', { method: 'GET' })).body, { activas: false });
    assert.equal((await env.call('cuentas/preparar', { token: env.keys.token, body: { id: '../u/x' } })).body.code, 'id_invalido');
  });

  test('activar: una activación que quedó a medias (cuenta guardada, configuración no) se puede reintentar', async () => {
    const env = await setup();
    const uid = newUserId();
    const { body: prep } = await env.call('cuentas/preparar', { token: env.keys.token, body: { id: uid } });
    const usuario = await env.newAccount({ rut: ADMIN_RUT, nombre: 'Admin', rol: 'medico', complemento: prep.complemento, uid });
    assert.equal((await env.call('cuentas/activar', { token: env.keys.token, body: { usuario } })).status, 200);
    env.store._map.delete('_cuentas/config'); // la última escritura no llegó
    const uid2 = newUserId();
    const { body: prep2 } = await env.call('cuentas/preparar', { token: env.keys.token, body: { id: uid2 } });
    const retry = await env.newAccount({ rut: ADMIN_RUT, nombre: 'Admin', rol: 'medico', complemento: prep2.complemento, uid: uid2 });
    assert.equal((await env.call('cuentas/activar', { token: env.keys.token, body: { usuario: retry } })).status, 200);
  });

  test('crear: cada dato del alta se valida (id, RUT, profesión, perfil, credenciales) y no se guarda nada', async () => {
    const env = await activated();
    const uid = newUserId();
    const { body: prep } = await env.call('cuentas/preparar', { token: env.adminToken, body: { id: uid } });
    const acc = await env.newAccount({ rut: '22.222.222-2', nombre: 'Nueva', rol: 'medico', complemento: prep.complemento, uid });
    const cases = [
      [{ id: 'malo' }, /Id de cuenta/],
      [{ rut: '22.222.222-3' }, /RUT/],
      [{ rol: 'cirujano' }, /Profesión/],
      [{ perfil: { iv: 'corto', ct: 'x' } }, /Perfil/],
      [{ perfil: { ...acc.perfil, ct: 'A'.repeat(4001) } }, /Perfil/],
      [{ sal: 'corta' }, /Credenciales/],
      [{ iter: 1000 }, /Credenciales/],
      [{ iter: 6_000_000 }, /Credenciales/],
      [{ acceso: 'no-hex' }, /Credenciales/],
      [{ envuelta: null }, /Credenciales/],
    ];
    for (const [patch, msg] of cases) {
      const r = await env.call('cuentas/crear', { token: env.adminToken, body: { ...acc, ...patch } });
      assert.equal(r.status, 400, JSON.stringify(patch).slice(0, 40));
      assert.match(r.body.error, msg);
    }
    const list = (await env.call('cuentas/usuarios', { method: 'GET', token: env.adminToken })).body.usuarios;
    assert.deepEqual(
      list.map((u) => u.id),
      [env.adminId],
    );
  });

  test('crear: un id ya usado no sobrescribe la cuenta existente, aunque el RUT sea otro', async () => {
    const env = await activated();
    const r = await env.call('cuentas/crear', {
      token: env.adminToken,
      body: await env.newAccount({ rut: '22.222.222-2', nombre: 'Intrusa', rol: 'tens', complemento: 'x', uid: env.adminId }),
    });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'rut_existe');
    assert.equal((await env.login(ADMIN_RUT, 'Ojo2026')).body.usuario.rol, 'medico', 'el administrador sigue igual');
    assert.equal((await env.login('22.222.222-2', '22222222')).status, 401, 'y no quedó índice para el RUT nuevo');
  });

  test('editar: cuenta inexistente → 404; profesión, estado o perfil inválidos → 400; registra solo los campos que cambian', async () => {
    const env = await activated();
    const { uid } = await addUser(env, { rut: '22.222.222-2', rol: 'medico', password: 'Otra2026' });
    const edit = (body) => env.call('cuentas/editar', { token: env.adminToken, body });
    assert.equal((await edit({ id: '../../config' })).status, 404);
    assert.equal((await edit({ id: newUserId(), rol: 'tens' })).status, 404);
    assert.match((await edit({ id: uid, rol: 'cirujano' })).body.error, /Profesión/);
    assert.match((await edit({ id: uid, estado: 'borrado' })).body.error, /Estado/);
    assert.match((await edit({ id: uid, perfil: { iv: 'x', ct: 'y' } })).body.error, /Perfil/);
    const perfil = await encryptProfile(env.teamKey, uid, { nombre: 'Nombre Corregido', rut: '22222222-2', rol: 'tens' });
    const ok = await edit({ id: uid, rol: 'tens', admin: false, perfil });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.usuario.rol, 'tens');
    assert.deepEqual(await decryptProfile(env.teamKey, uid, ok.body.usuario.perfil), {
      nombre: 'Nombre Corregido',
      rut: '22222222-2',
      rol: 'tens',
    });
    const day = new Date(env.clock.t).toISOString().slice(0, 10);
    const { body } = await env.call(`cuentas/auditoria?desde=${day}`, { method: 'GET', token: env.adminToken });
    const ev = body.eventos.findLast((e) => e.ev === 'usuario.editar');
    assert.deepEqual(ev.det, { campos: ['rol', 'perfil'] }, '«admin» no cambió: no se registra');
    assert.equal(ev.obj, uid);
  });

  test('restablecer: cuenta inexistente → 404; credenciales inválidas → 400 sin tocar la cuenta', async () => {
    const env = await activated();
    const { uid } = await addUser(env, { rut: '22.222.222-2', password: 'Otra2026' });
    const reset = (body) => env.call('cuentas/restablecer', { token: env.adminToken, body });
    assert.equal((await reset({ id: newUserId() })).body.code, 'no_existe');
    assert.equal((await reset({ id: uid, sal: 'x', iter: ITER, acceso: HEX })).body.code, 'datos_invalidos');
    assert.equal((await env.login('22.222.222-2', 'Otra2026')).status, 200, 'su clave sigue sirviendo');
  });

  test('salir: un motivo desconocido se registra como «salir» y la sesión queda cerrada', async () => {
    const env = await activated();
    const { token } = await addUser(env, { rut: '22.222.222-2', password: 'Otra2026' });
    assert.equal((await env.call('cuentas/salir', { token, body: { motivo: '<script>' } })).status, 200);
    assert.equal((await env.call('cuentas/salir', { token, body: {} })).status, 401, 'la sesión ya no sirve');
    const day = new Date(env.clock.t).toISOString().slice(0, 10);
    const { body } = await env.call(`cuentas/auditoria?desde=${day}`, { method: 'GET', token: env.adminToken });
    const fin = body.eventos.filter((e) => e.ev === 'sesion.fin');
    assert.deepEqual(
      fin.map((e) => e.det.motivo),
      ['salir'],
    );
    assert.equal(body.sesiones.find((x) => x.id === tokenPayload(token).s).motivo, 'salir');
  });

  test('clave: credenciales mal formadas → 400; con la misma sal, la clave actual no sirve como nueva', async () => {
    const env = await activated();
    const me = await env.login(ADMIN_RUT, 'Ojo2026');
    assert.equal((await env.call('cuentas/clave', { token: me.body.token, body: { sal: 'x' } })).body.code, 'datos_invalidos');
    const { body: s } = await env.call('cuentas/sal', { body: { rut: ADMIN_RUT } });
    const same = { sal: s.sal, iter: s.iter, acceso: me.sec.acceso, envuelta: me.body.usuario.envuelta, accesoActual: me.sec.acceso };
    const r = await env.call('cuentas/clave', { token: me.body.token, body: same });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'clave_igual');
  });

  test('eventos: lote que no es lista o de más de 100 → 400; n y at fuera de rango se descartan', async () => {
    const env = await activated();
    const send = (eventos) => env.call('cuentas/eventos', { token: env.adminToken, body: { eventos } });
    assert.equal((await send('ficha.ver')).body.code, 'lote_invalido');
    assert.equal((await send(Array.from({ length: 101 }, () => ({ ev: 'ficha.ver' })))).body.code, 'lote_invalido');
    const t = env.clock.t;
    const r = await send([
      null,
      { ev: 'exportar.excel', n: 5, obj: 'lote1' },
      { ev: 'exportar.pdfs', n: -1, obj: 'lote2' },
      { ev: 'exportar.pdfs', n: 1.5, obj: 'lote3' },
      { ev: 'exportar.pdfs', n: 1e6, obj: 'lote4' },
      { ev: 'ficha.ver', at: t - 100 * DAY, obj: 'p_vieja' },
      { ev: 'ficha.ver', at: t + 100 * DAY, obj: 'p_futura' },
      { ev: 'ficha.ver', obj: 42 },
    ]);
    assert.equal(r.body.registrados, 6, 'null y un obj que no es texto se descartan');
    const day = new Date(t).toISOString().slice(0, 10);
    const { body } = await env.call(`cuentas/auditoria?desde=${day}`, { method: 'GET', token: env.adminToken });
    const by = Object.fromEntries(body.eventos.filter((e) => e.obj).map((e) => [e.obj, e]));
    assert.equal(by.lote1.n, 5);
    for (const k of ['lote2', 'lote3', 'lote4']) assert.equal(by[k].n, undefined, k);
    for (const k of ['p_vieja', 'p_futura']) {
      assert.equal(by[k].at, undefined, `${k}: hora del cliente implausible`);
      assert.equal(by[k].t, t, 'queda la hora del servidor');
    }
  });

  test('auditoría: sin «hasta» llega hasta ahora; fechas ilegibles, faltantes o rango invertido → 400', async () => {
    const env = await activated();
    const get = (q) => env.call(`cuentas/auditoria?${q}`, { method: 'GET', token: env.adminToken });
    const day = new Date(env.clock.t).toISOString().slice(0, 10);
    const open = await get(`desde=${day}`);
    assert.equal(open.status, 200);
    assert.ok(open.body.eventos.some((e) => e.ev === 'cuentas.activar'));
    for (const q of ['', 'desde=ayer', `desde=${day}&hasta=2026-11-14`, `desde=${day}&hasta=nunca`]) {
      assert.equal((await get(q)).body.code, 'rango_invalido', q);
    }
  });
});

test('recuperar un administrador: valida RUT, activación y credenciales antes de tocar nada', async () => {
  const pre = await setup();
  const fresh = createAccounts({ store: pre.store, secret: pre.secret, now: () => pre.clock.t });
  await assert.rejects(fresh.recoverAdmin({ rut: ADMIN_RUT, credentials: async () => ({}) }), /no están activadas/);

  const env = await activated();
  const accounts = createAccounts({ store: env.store, secret: env.secret, now: () => env.clock.t });
  await assert.rejects(accounts.recoverAdmin({ rut: '17.752.753-1', credentials: async () => ({}) }), /RUT inválido/);
  await assert.rejects(accounts.recoverAdmin({ rut: ADMIN_RUT, credentials: async () => ({ sal: 'x' }) }), /Credenciales/);
  assert.equal((await env.login(ADMIN_RUT, 'Ojo2026')).status, 200, 'la cuenta no cambió');
  // Un índice de RUT que apunta a una cuenta que ya no está no se pisa.
  const { uid } = await addUser(env, { rut: '22.222.222-2' });
  env.store._map.delete(`_cuentas/u/${uid}`);
  const creds = (id, complemento) =>
    credentialsFor({ password: '22222222', teamKeyB64: env.keys.encKey, uid: id, complemento, iterations: ITER });
  const perfil = (id) => encryptProfile(env.teamKey, id, { nombre: 'Otra', rut: '22222222-2', rol: 'medico' });
  await assert.rejects(accounts.recoverAdmin({ rut: '22.222.222-2', credentials: creds, perfil }), /No se pudo crear/);
});

test('desactivar cierra la sesión abierta aunque haya empezado ayer, sin leer todo el historial de sesiones', async () => {
  const env = await activated();
  env.clock.t = Date.UTC(2026, 10, 15, 23); // 23:00 UTC: la sesión queda en el día 15
  const { uid } = await addUser(env, { rut: '22.222.222-2', password: 'Otra#2026' });
  env.clock.t = Date.UTC(2026, 10, 16, 5); // 05:00 del día 16: sigue abierta (dura 12 h)
  const admin = (await env.login(ADMIN_RUT, 'Ojo2026')).body.token;
  const prefixes = [];
  const list = env.store.list.bind(env.store);
  env.store.list = (o) => (prefixes.push(o?.prefix), list(o));
  const r = await env.call('cuentas/editar', { token: admin, body: { id: uid, estado: 'desactivado' } });
  assert.equal(r.status, 200);
  const sessionLists = prefixes.filter((p) => p?.startsWith('_cuentas/s/'));
  assert.deepEqual(sessionLists.sort(), ['_cuentas/s/20261115/', '_cuentas/s/20261116/'], 'solo hoy y ayer');
  const keys = (await list({ prefix: '_cuentas/s/20261115/' })).blobs.map((b) => b.key);
  const mine = (await Promise.all(keys.map((k) => env.store.get(k, { type: 'json' })))).filter((s) => s.uid === uid);
  assert.ok(mine.length && mine.every((s) => s.fin && s.motivo), 'la sesión de ayer quedó cerrada');
});

test('iteraciones de PBKDF2: las de todas las cuentas (subirlas sin migrar delataría qué RUT tiene cuenta)', async () => {
  // La sal falsa de un RUT sin cuenta responde ACCOUNT_ITERATIONS. Si cambia,
  // las cuentas existentes (310 000) se distinguirían de las inexistentes.
  assert.equal(ACCOUNT_ITERATIONS, 310_000, 'antes de subirlas, migra todas las cuentas al entrar (ADR 0014)');
  const keys = await deriveTeamKeys('K7QM3-XRT9P-ZAWD4-N8F2C', 1000);
  const c = await credentialsFor({ password: 'Ojo#2026', teamKeyB64: keys.encKey, uid: 'u0123456789abcdef', complemento: 'ab'.repeat(32) });
  assert.equal(c.iter, ACCOUNT_ITERATIONS);
});

/**
 * Detiene la próxima llamada a `store[method]` con una clave que cumple `match`
 * justo después de que lee (antes de que su operación siga y escriba): así otra
 * operación se intercala en medio, como dos solicitudes simultáneas en Netlify.
 * `reached` se cumple al detenerse; `release()` la deja seguir.
 * @param {(key: string) => boolean} match
 */
function pauseOnce(store, method, match) {
  const original = store[method].bind(store);
  let release;
  let reached;
  const gate = new Promise((r) => (release = r));
  const stopped = new Promise((r) => (reached = r));
  let armed = true;
  store[method] = async (k, ...rest) => {
    const out = await original(k, ...rest);
    if (armed && match(k)) {
      armed = false;
      reached();
      await gate;
    }
    return out;
  };
  return { reached: stopped, release };
}

/**
 * `first` lee la cuenta `uid` para cambiarla y, antes de que escriba, `second`
 * se hace completa. Devuelve las respuestas de ambas.
 */
async function race(env, uid, first, second) {
  const pause = pauseOnce(env.store, 'getWithMetadata', (k) => k === `_cuentas/u/${uid}`);
  const a = first();
  await pause.reached;
  const b = await second();
  pause.release();
  return [await a, b];
}

/** Credenciales nuevas (clave inicial) para restablecer la cuenta `uid`. */
async function resetBody(env, uid, password) {
  const { body: prep } = await env.call('cuentas/preparar', { token: env.adminToken, body: { id: uid, existente: true } });
  const c = await credentialsFor({ password, teamKeyB64: env.keys.encKey, uid, complemento: prep.complemento, iterations: ITER });
  return { id: uid, ...c };
}

describe('servidor de cuentas: escrituras simultáneas en una cuenta', () => {
  const RUT = '22.222.222-2';
  /** La cuenta tal como está guardada. */
  const stored = (env, uid) => env.store.get(`_cuentas/u/${uid}`, { type: 'json' });

  test('desactivar y entrar a la vez: la cuenta queda desactivada y el ingreso no abre sesión', async () => {
    const env = await activated();
    const { uid } = await addUser(env, { rut: RUT, password: 'Otra2026' });
    const [entrada, edicion] = await race(
      env,
      uid,
      () => env.login(RUT, 'Otra2026'),
      () => env.call('cuentas/editar', { token: env.adminToken, body: { id: uid, estado: 'desactivado' } }),
    );
    assert.equal(edicion.status, 200);
    assert.equal((await stored(env, uid)).estado, 'desactivado', 'el ingreso no deshizo la desactivación');
    assert.equal(entrada.status, 403);
    assert.equal(entrada.body.code, 'cuenta_desactivada');
    assert.equal(entrada.body.token, undefined);
    const { blobs } = await env.store.list({ prefix: '_cuentas/s/' });
    const sessions = await Promise.all(blobs.map((b) => env.store.get(b.key, { type: 'json' })));
    assert.ok(
      sessions.filter((x) => x.uid === uid).every((x) => x.fin),
      'no queda ninguna sesión abierta de la cuenta',
    );
  });

  test('restablecer la clave y bloquear por intentos a la vez: la clave restablecida no se pierde', async () => {
    const env = await activated();
    const { uid } = await addUser(env, { rut: RUT, password: 'Otra2026' });
    for (let i = 1; i < ACCOUNT_LOCK.maxFails; i++) assert.equal((await env.login(RUT, 'Mala' + i)).status, 401);
    const body = await resetBody(env, uid, '22222222');
    // El 5.º intento fallido bloquea: se detiene entre leer la cuenta y escribir el bloqueo.
    const [fallo, reset] = await race(
      env,
      uid,
      () => env.login(RUT, 'Mala5'),
      () => env.call('cuentas/restablecer', { token: env.adminToken, body }),
    );
    assert.equal(reset.status, 200);
    assert.equal(fallo.status, 401);
    const back = await env.login(RUT, '22222222');
    assert.equal(back.status, 200, 'la clave restablecida sirve y la cuenta no quedó bloqueada');
    assert.equal(back.body.usuario.debeCambiar, true);
    assert.equal((await env.login(RUT, 'Otra2026')).status, 401, 'la clave anterior ya no sirve');
  });

  test('cambiar la propia clave mientras un administrador la restablece: gana la restablecida', async () => {
    const env = await activated();
    const { uid } = await addUser(env, { rut: RUT, password: 'Otra2026' });
    const s = await env.login(RUT, 'Otra2026');
    const body = await resetBody(env, uid, '22222222');
    const [cambio, reset] = await race(
      env,
      uid,
      () => env.changePassword(s.body.token, uid, s.body.usuario.complemento, 'Nueva#2026', s.sec.acceso),
      () => env.call('cuentas/restablecer', { token: env.adminToken, body }),
    );
    assert.equal(reset.status, 200);
    assert.equal(cambio.status, 401);
    assert.equal(cambio.body.code, 'sesion_invalida');
    assert.equal((await env.login(RUT, '22222222')).status, 200, 'la clave restablecida sirve');
    assert.equal((await env.login(RUT, 'Nueva#2026')).status, 401);
  });

  test('entrar con la clave correcta mientras otros intentos bloquean la cuenta: el bloqueo se respeta', async () => {
    const env = await activated();
    await addUser(env, { rut: RUT, password: 'Otra2026' });
    const uid = (await env.login(RUT, 'Otra2026')).body.usuario.id;
    const [entrada] = await race(
      env,
      uid,
      () => env.login(RUT, 'Otra2026'),
      async () => {
        for (let i = 1; i <= ACCOUNT_LOCK.maxFails; i++) await env.login(RUT, 'Mala' + i);
      },
    );
    assert.equal(entrada.status, 423);
    assert.equal(entrada.body.code, 'cuenta_bloqueada');
    assert.equal((await env.login(RUT, 'Otra2026')).status, 423, 'el ingreso no deshizo el bloqueo');
  });

  test('entrar mientras un administrador restablece la clave: no abre sesión con la clave anterior', async () => {
    const env = await activated();
    const { uid } = await addUser(env, { rut: RUT, password: 'Otra2026' });
    const body = await resetBody(env, uid, '22222222');
    const [entrada, reset] = await race(
      env,
      uid,
      () => env.login(RUT, 'Otra2026'),
      () => env.call('cuentas/restablecer', { token: env.adminToken, body }),
    );
    assert.equal(reset.status, 200);
    assert.equal(entrada.status, 401);
    assert.equal(entrada.body.token, undefined);
    assert.equal((await env.login(RUT, '22222222')).status, 200, 'la clave restablecida sirve');
  });

  test('dos ediciones de administrador a la vez: ninguna se pierde', async () => {
    const env = await activated();
    const { uid } = await addUser(env, { rut: RUT });
    const edit = (body) => env.call('cuentas/editar', { token: env.adminToken, body: { id: uid, ...body } });
    const [rol, admin] = await race(
      env,
      uid,
      () => edit({ rol: 'enfermeria' }),
      () => edit({ admin: true }),
    );
    assert.equal(rol.status, 200);
    assert.equal(admin.status, 200);
    const u = await stored(env, uid);
    assert.deepEqual([u.rol, u.admin], ['enfermeria', true]);
    assert.deepEqual([rol.body.usuario.rol, rol.body.usuario.admin], ['enfermeria', true], 'responde la cuenta como quedó');
  });

  test('dos altas simultáneas con el mismo RUT: solo una crea la cuenta', async () => {
    const env = await activated();
    const accounts = [];
    const temps = [];
    for (let i = 0; i < 2; i++) {
      const uid = newUserId();
      const { body: prep } = await env.call('cuentas/preparar', { token: env.adminToken, body: { id: uid } });
      const temp = generateTempPassword();
      temps.push(temp);
      accounts.push(
        await env.newAccount({ rut: RUT, nombre: 'Persona ' + i, rol: 'medico', complemento: prep.complemento, uid, password: temp }),
      );
    }
    const before = (await env.store.list({ prefix: '_cuentas/u/' })).blobs.length;
    // La primera ve que el RUT está libre y se detiene; la segunda se completa entretanto.
    const pause = pauseOnce(env.store, 'get', (k) => k.startsWith('_cuentas/rut/'));
    const first = env.call('cuentas/crear', { token: env.adminToken, body: accounts[0] });
    await pause.reached;
    const second = await env.call('cuentas/crear', { token: env.adminToken, body: accounts[1] });
    pause.release();
    const r = await first;
    assert.deepEqual([r.status, r.body.code, second.status], [409, 'rut_existe', 200]);
    assert.equal((await env.store.list({ prefix: '_cuentas/u/' })).blobs.length, before + 1, 'una sola cuenta nueva');
    const back = await env.login(RUT, temps[1]);
    assert.equal(back.body.usuario.id, accounts[1].id);
  });
});

describe('almacén de cuentas: updateUser', () => {
  /** Almacén de cuentas en memoria con una cuenta mínima `{id, n}`. */
  async function withAccount() {
    const store = memoryBlobStore();
    const db = createAccountStore({ store, now: () => 0, randId: () => 'x', rutHashOf: () => 'h' });
    const uid = newUserId();
    await store.setJSON(`_cuentas/u/${uid}`, { id: uid, n: 0 });
    return { store, db, uid };
  }
  /** Otra escritura se cuela tras cada una de las primeras `times` lecturas (suma 1 a `n`). */
  function interfere(store, times) {
    const read = store.getWithMetadata.bind(store);
    let left = times;
    store.getWithMetadata = async (k, o) => {
      const r = await read(k, o);
      if (r && left-- > 0) await store.setJSON(k, { ...r.data, n: r.data.n + 1 });
      return r;
    };
  }

  test('ante un conflicto vuelve a leer y aplica el cambio sobre la versión nueva', async () => {
    const { store, db, uid } = await withAccount();
    interfere(store, 2);
    const r = await db.updateUser(uid, (u) => ({ ...u, x: 1 }));
    assert.deepEqual(r.despues, { id: uid, n: 2, x: 1 });
    assert.deepEqual(r.antes, { id: uid, n: 2 });
    assert.deepEqual(await store.get(`_cuentas/u/${uid}`), { id: uid, n: 2, x: 1 });
  });

  test('si la cuenta cambia en cada intento, falla con un error claro sin escribir', async () => {
    const { store, db, uid } = await withAccount();
    interfere(store, Infinity);
    await assert.rejects(
      db.updateUser(uid, (u) => ({ ...u, x: 1 })),
      /cambió 5 veces mientras se guardaba/,
    );
    assert.equal((await store.get(`_cuentas/u/${uid}`)).x, undefined);
  });

  test('cuenta inexistente o id inválido → null; `change` null no escribe; sin etag escribe sin condición (no deja a nadie fuera)', async () => {
    const { store, db, uid } = await withAccount();
    assert.equal(await db.updateUser(newUserId(), (u) => u), null);
    assert.equal(await db.updateUser('../config', (u) => u), null);
    assert.deepEqual(await db.updateUser(uid, () => null), { antes: { id: uid, n: 0 }, despues: null });
    const real = store.getWithMetadata.bind(store);
    store.getWithMetadata = async (/** @type {string} */ k, /** @type {any} */ o) => ({ data: (await real(k, o))?.data });
    const warn = console.warn;
    console.warn = () => {};
    try {
      assert.deepEqual(await db.updateUser(uid, (u) => ({ ...u, x: 1 })), { antes: { id: uid, n: 0 }, despues: { id: uid, n: 0, x: 1 } });
    } finally {
      console.warn = warn;
    }
    assert.equal((await db.getUser(uid))?.x, 1);
  });

  test('memoryBlobStore: etag nuevo en cada escritura; onlyIfMatch y onlyIfNew no pisan', async () => {
    const store = memoryBlobStore();
    assert.equal(await store.getWithMetadata('k', { type: 'json' }), null);
    assert.equal((await store.setJSON('k', 1, { onlyIfNew: true })).modified, true);
    assert.equal((await store.setJSON('k', 2, { onlyIfNew: true })).modified, false);
    const { etag } = await store.getWithMetadata('k', { type: 'json' });
    await store.setJSON('k', 3);
    assert.notEqual((await store.getWithMetadata('k', { type: 'json' })).etag, etag);
    assert.equal((await store.setJSON('k', 4, { onlyIfMatch: etag })).modified, false);
    assert.equal(await store.get('k'), 3);
    const fresh = (await store.getWithMetadata('k', { type: 'json' })).etag;
    assert.equal((await store.setJSON('k', 5, { onlyIfMatch: fresh })).modified, true);
    assert.equal(await store.get('k'), 5);
    await store.delete('k');
    assert.equal((await store.setJSON('k', 6, { onlyIfMatch: fresh })).modified, false, 'borrada, su etag ya no sirve');
  });
});

describe('servidor de cuentas: doble autentificación TOTP (ADR 0017)', () => {
  const RUT = '22.222.222-2';

  test('sin 2FA configurado: bloquea sincronización, eventos y administración hasta confirmar el código', async () => {
    const env = await activated();
    const { uid, token: initialTok } = await addUser(env, { rut: RUT, admin: true });
    // Con clave inicial tampoco puede iniciar 2FA todavía.
    assert.equal((await env.call('cuentas/totp_iniciar', { token: initialTok, body: {} })).body.code, 'debe_cambiar_clave');
    // Tras cambiar la clave pero sin 2FA: sesión restringida.
    const u = await env.store.get(`_cuentas/u/${uid}`, { type: 'json' });
    assert.equal(u.totp, undefined);
    const { token: no2fa } = await addUser(env, { rut: '33.333.333-3', admin: true, password: 'Admin#2026', skip2fa: true });
    assert.equal((await env.call('sync/list', { method: 'GET', token: no2fa })).body.code, 'debe_configurar_2fa');
    assert.equal((await env.call('cuentas/eventos', { token: no2fa, body: { eventos: [] } })).body.code, 'debe_configurar_2fa');
    for (const [action, method] of ADMIN_ROUTES) {
      const r = await env.call(`cuentas/${action}`, { method, token: no2fa, body: { id: newUserId() } });
      assert.equal(r.status, 403, action);
      assert.equal(r.body.code, 'debe_configurar_2fa', action);
    }
    // Confirmar antes de iniciar → 400.
    assert.equal((await env.call('cuentas/totp_confirmar', { token: no2fa, body: { codigo: '123456' } })).body.code, 'totp_expirado');
    // Iniciar y probar código mal formado, incorrecto y vencido (>15 min).
    const init1 = await env.call('cuentas/totp_iniciar', { token: no2fa, body: {} });
    assert.equal(init1.status, 200);
    assert.equal((await env.call('cuentas/totp_confirmar', { token: no2fa, body: { codigo: 'abc' } })).status, 400);
    const bad = totpAt(init1.body.secreto, env.clock.t) === '000000' ? '111111' : '000000';
    assert.equal((await env.call('cuentas/totp_confirmar', { token: no2fa, body: { codigo: bad } })).status, 400);
    env.clock.t += TOTP_PENDING_MS + 1000;
    assert.equal(
      (await env.call('cuentas/totp_confirmar', { token: no2fa, body: { codigo: totpAt(init1.body.secreto, env.clock.t) } })).body.code,
      'totp_expirado',
    );
    // Nuevo inicio y confirmación correcta: desbloquea todo.
    const mfa = await env.enroll2fa(no2fa, '33.333.333-3');
    assert.equal(mfa.respaldos.length, 8);
    assert.equal((await env.call('sync/list', { method: 'GET', token: mfa.token })).status, 200);
    assert.equal((await env.call('cuentas/usuarios', { method: 'GET', token: mfa.token })).status, 200);
  });

  test('paso 1 no entrega secretos; paso 2 valida desafío, vencimiento, bloqueo por 5 fallos y anti-reuso', async () => {
    const env = await activated();
    const { secreto } = await addUser(env, { rut: RUT, password: 'Otra#2026' });
    const step1 = await env.login(RUT, 'Otra#2026', { raw: true });
    assert.equal(step1.status, 200);
    assert.equal(step1.body.requiere2fa, true);
    assert.ok(typeof step1.body.desafio === 'string' && step1.body.desafio.startsWith('m1.'));
    assert.equal(step1.body.token, undefined, 'no entrega token antes del 2FA');
    assert.equal(step1.body.usuario, undefined, 'no entrega envuelta ni perfil antes del 2FA');

    // Desafío mal formado o manipulado.
    assert.equal((await env.call('cuentas/verificar_2fa', { body: { desafio: step1.body.desafio, codigo: 'x' } })).status, 400);
    const badChall = step1.body.desafio.replace(/.$/, (c) => (c === '0' ? '1' : '0'));
    assert.equal(
      (await env.call('cuentas/verificar_2fa', { body: { desafio: badChall, codigo: '123456' } })).body.code,
      'desafio_expirado',
    );

    // 5 códigos 2FA incorrectos bloquean la cuenta igual que 5 claves malas.
    env.clock.t += 60_000;
    const valid = totpAt(secreto, env.clock.t);
    const wrong = valid === '000000' ? '111111' : '000000';
    for (let i = 0; i < ACCOUNT_LOCK.maxFails; i++) {
      const r = await env.call('cuentas/verificar_2fa', { body: { desafio: step1.body.desafio, codigo: wrong } });
      assert.equal(r.status, 401);
      assert.equal(r.body.code, 'codigo_2fa');
    }
    assert.equal(
      (await env.call('cuentas/verificar_2fa', { body: { desafio: step1.body.desafio, codigo: valid } })).status,
      423,
      'bloqueada incluso con el código válido',
    );
    // Tras el bloqueo (15 min), el desafío anterior venció (5 min).
    env.clock.t += 16 * 60_000;
    assert.equal(
      (await env.call('cuentas/verificar_2fa', { body: { desafio: step1.body.desafio, codigo: totpAt(secreto, env.clock.t) } })).body.code,
      'desafio_expirado',
    );
    // Nuevo desafío + vencimiento exacto (>5 min).
    const fresh = await env.login(RUT, 'Otra#2026', { raw: true });
    env.clock.t += CHALLENGE_MS + 1000;
    assert.equal(
      (await env.call('cuentas/verificar_2fa', { body: { desafio: fresh.body.desafio, codigo: totpAt(secreto, env.clock.t) } })).body.code,
      'desafio_expirado',
    );

    // Anti-reuso: el mismo código de 6 dígitos solo sirve una vez.
    const s1 = await env.login(RUT, 'Otra#2026', { raw: true });
    const code = totpAt(secreto, env.clock.t);
    const ok = await env.call('cuentas/verificar_2fa', { body: { desafio: s1.body.desafio, codigo: code } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.usuario.totpSecreto, secreto);
    assert.equal(ok.body.usuario.respaldosRestantes, 8);
    const s2 = await env.login(RUT, 'Otra#2026', { raw: true });
    const replay = await env.call('cuentas/verificar_2fa', { body: { desafio: s2.body.desafio, codigo: code } });
    assert.equal(replay.status, 401);
    assert.equal(replay.body.code, 'codigo_2fa');
    env.clock.t += 30_000;
    assert.equal(
      (await env.call('cuentas/verificar_2fa', { body: { desafio: s2.body.desafio, codigo: totpAt(secreto, env.clock.t) } })).status,
      200,
    );

    // Auditoría registró los fallos de 2FA.
    const day = new Date(env.clock.t).toISOString().slice(0, 10);
    const adminTok = (await env.login(ADMIN_RUT, 'Ojo2026')).body.token;
    const aud = await env.call(`cuentas/auditoria?desde=${day}&hasta=${day}`, { method: 'GET', token: adminTok });
    assert.ok(aud.body.eventos.some((e) => e.ev === 'sesion.fallida_2fa'));
  });

  test('códigos de respaldo: un solo uso, regeneración exige clave + TOTP (no respaldo), y reconfigurar rota todo', async () => {
    const env = await activated();
    const { secreto, respaldos } = await addUser(env, { rut: RUT, password: 'Otra#2026' });
    // Uso de código de respaldo en minúsculas y sin guión.
    const useCode = respaldos[0].toLowerCase().replace('-', '');
    const withBackup = await env.login(RUT, 'Otra#2026', { codigo: useCode });
    assert.equal(withBackup.status, 200);
    assert.equal(withBackup.body.usuario.respaldosRestantes, 7);
    assert.equal(withBackup.body.usuario.totpSecreto, secreto);
    // El mismo código de respaldo ya no vuelve a servir.
    const again = await env.login(RUT, 'Otra#2026', { codigo: respaldos[0] });
    assert.equal(again.status, 401);
    assert.equal(again.body.code, 'codigo_2fa');

    // Regenerar códigos de respaldo exige clave actual + código TOTP (rechaza código de respaldo).
    const tok = withBackup.body.token;
    const accesoActual = withBackup.sec.acceso;
    assert.equal((await env.call('cuentas/totp_respaldos', { token: tok, body: {} })).status, 400);
    assert.equal(
      (await env.call('cuentas/totp_respaldos', { token: tok, body: { accesoActual: HEX, codigo: totpAt(secreto, env.clock.t) } })).status,
      401,
    );
    assert.equal(
      (await env.call('cuentas/totp_respaldos', { token: tok, body: { accesoActual, codigo: respaldos[1] } })).body.code,
      'codigo_2fa',
      'no acepta un código de respaldo para generar otros nuevos',
    );
    env.clock.t += 30_000;
    const regen = await env.call('cuentas/totp_respaldos', {
      token: tok,
      body: { accesoActual, codigo: totpAt(secreto, env.clock.t) },
    });
    assert.equal(regen.status, 200);
    assert.equal(regen.body.respaldos.length, 8);
    // Los respaldos viejos dejaron de servir; los nuevos sí.
    assert.equal((await env.login(RUT, 'Otra#2026', { codigo: respaldos[1] })).status, 401);
    assert.equal((await env.login(RUT, 'Otra#2026', { codigo: regen.body.respaldos[0] })).status, 200);

    // Reconfigurar Google Authenticator (cambio de teléfono): exige clave actual + 2FA actual.
    assert.equal((await env.call('cuentas/totp_iniciar', { token: tok, body: {} })).status, 400);
    assert.equal(
      (await env.call('cuentas/totp_iniciar', { token: tok, body: { accesoActual: HEX, codigo: regen.body.respaldos[1] } })).status,
      401,
    );
    env.clock.t += 30_000;
    const reinit = await env.call('cuentas/totp_iniciar', {
      token: tok,
      body: { accesoActual, codigo: totpAt(secreto, env.clock.t) },
    });
    assert.equal(reinit.status, 200);
    assert.notEqual(reinit.body.secreto, secreto);
    const reconf = await env.call('cuentas/totp_confirmar', {
      token: tok,
      body: { codigo: totpAt(reinit.body.secreto, env.clock.t) },
    });
    assert.equal(reconf.status, 200);
    // El secreto anterior ya no sirve; el nuevo sí.
    env.clock.t += 30_000;
    assert.equal((await env.login(RUT, 'Otra#2026', { codigo: totpAt(secreto, env.clock.t) })).status, 401);
    assert.equal((await env.login(RUT, 'Otra#2026', { codigo: totpAt(reinit.body.secreto, env.clock.t) })).status, 200);

    const day = new Date(env.clock.t).toISOString().slice(0, 10);
    const aud = await env.call(`cuentas/auditoria?desde=${day}&hasta=${day}`, { method: 'GET', token: env.adminToken });
    const evs = aud.body.eventos.map((e) => e.ev);
    for (const ev of ['sesion.totp_activar', 'sesion.respaldo_2fa', 'sesion.totp_respaldos', 'sesion.totp_reconfigurar']) {
      assert.ok(evs.includes(ev), ev);
    }
  });

  test('administración: restablecer_2fa cierra sesiones, borra 2FA y obliga a reconfigurar', async () => {
    const env = await activated();
    const { uid, token } = await addUser(env, { rut: RUT, password: 'Otra#2026' });
    assert.equal((await env.call('cuentas/restablecer_2fa', { token: env.adminToken, body: { id: newUserId() } })).status, 404);
    const listBefore = (await env.call('cuentas/usuarios', { method: 'GET', token: env.adminToken })).body.usuarios;
    const uBefore = listBefore.find((x) => x.id === uid);
    assert.equal(uBefore.totpActivo, true);
    assert.equal(uBefore.respaldosRestantes, 8);

    const r = await env.call('cuentas/restablecer_2fa', { token: env.adminToken, body: { id: uid } });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    const listAfter = (await env.call('cuentas/usuarios', { method: 'GET', token: env.adminToken })).body.usuarios;
    const uAfter = listAfter.find((x) => x.id === uid);
    assert.equal(uAfter.totpActivo, false);
    assert.equal(uAfter.respaldosRestantes, 0);
    // La sesión previa dejó de servir.
    assert.equal((await env.call('sync/list', { method: 'GET', token })).status, 401);
    // Vuelve a entrar directo (sin paso 2) pero con debeConfigurar2fa: true.
    const back = await env.login(RUT, 'Otra#2026', { raw: true });
    assert.equal(back.status, 200);
    assert.equal(back.body.requiere2fa, undefined);
    assert.equal(back.body.usuario.debeConfigurar2fa, true);
    assert.equal((await env.call('sync/list', { method: 'GET', token: back.body.token })).body.code, 'debe_configurar_2fa');
    // Auditoría registra usuario.restablecer_2fa y motivo totp_restablecido.
    const day = new Date(env.clock.t).toISOString().slice(0, 10);
    const aud = await env.call(`cuentas/auditoria?desde=${day}&hasta=${day}`, { method: 'GET', token: env.adminToken });
    assert.ok(aud.body.eventos.some((e) => e.ev === 'usuario.restablecer_2fa' && e.obj === uid));
    assert.ok(aud.body.sesiones.some((s) => s.uid === uid && s.motivo === 'totp_restablecido'));
  });

  test('concurrencia 2FA: mismo código TOTP, mismo respaldo y carrera con restablecer_2fa', async () => {
    const env = await activated();
    const { uid, secreto, respaldos } = await addUser(env, { rut: RUT, password: 'Otra#2026' });

    // 1. Dos ingresos simultáneos con el mismo código TOTP → solo uno entra.
    env.clock.t += 30_000;
    const c1 = (await env.login(RUT, 'Otra#2026', { raw: true })).body.desafio;
    const c2 = (await env.login(RUT, 'Otra#2026', { raw: true })).body.desafio;
    const code = totpAt(secreto, env.clock.t);
    const [a, b] = await race(
      env,
      uid,
      () => env.call('cuentas/verificar_2fa', { body: { desafio: c1, codigo: code } }),
      () => env.call('cuentas/verificar_2fa', { body: { desafio: c2, codigo: code } }),
    );
    assert.deepEqual([a.status, b.status].sort(), [200, 401]);
    assert.equal((a.status === 401 ? a : b).body.code, 'codigo_2fa');

    // 2. Dos ingresos simultáneos con el mismo código de respaldo → solo uno lo consume.
    const d1 = (await env.login(RUT, 'Otra#2026', { raw: true })).body.desafio;
    const d2 = (await env.login(RUT, 'Otra#2026', { raw: true })).body.desafio;
    const [ba, bb] = await race(
      env,
      uid,
      () => env.call('cuentas/verificar_2fa', { body: { desafio: d1, codigo: respaldos[0] } }),
      () => env.call('cuentas/verificar_2fa', { body: { desafio: d2, codigo: respaldos[0] } }),
    );
    assert.deepEqual([ba.status, bb.status].sort(), [200, 401]);
    assert.equal((await env.store.get(`_cuentas/u/${uid}`, { type: 'json' })).totp.respaldos.length, 7);

    // 3. verificar_2fa a la vez que admin restablecer_2fa → gana restablecer_2fa.
    env.clock.t += 30_000;
    const d3 = (await env.login(RUT, 'Otra#2026', { raw: true })).body.desafio;
    const [ver, reset] = await race(
      env,
      uid,
      () => env.call('cuentas/verificar_2fa', { body: { desafio: d3, codigo: totpAt(secreto, env.clock.t) } }),
      () => env.call('cuentas/restablecer_2fa', { token: env.adminToken, body: { id: uid } }),
    );
    assert.equal(reset.status, 200);
    assert.equal(ver.status, 401);
    assert.equal(ver.body.code, 'desafio_expirado');
    assert.equal((await env.store.get(`_cuentas/u/${uid}`, { type: 'json' })).totp, null);
  });
});
