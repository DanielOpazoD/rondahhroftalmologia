import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveTeamKeys, tokenHash, DecryptError } from '../src/sync/crypto.js';
import { memoryBlobStore, createSyncHandler } from '../src/sync/server.js';
import { createAccounts } from '../src/sync/accounts.js';
import { createAccountsApi } from '../src/sync/accountsApi.js';
import { createAccountSession, errorMessage } from '../src/sync/accountSession.js';
import { serverId } from '../src/sync/client.js';
import { createStore, memoryStorage } from '../src/storage/store.js';
import { credentialsFor } from '../src/sync/accountCrypto.js';
import { totpAt } from '../src/lib/totp.js';

const PASS = 'K7QM3-XRT9P-ZAWD4-N8F2C';
const RUT = '17.752.753-K';
const ITER = 100_000;

/**
 * Un servidor real en memoria y PCs que hablan con él (sin red): cada PC tiene
 * su almacenamiento, su sesión de pestaña y un interruptor de conexión.
 */
async function world() {
  const keys = await deriveTeamKeys(PASS);
  const clock = { t: Date.UTC(2026, 10, 15, 12) };
  const blobs = memoryBlobStore();
  const accounts = createAccounts({ store: blobs, secret: tokenHash(keys.token), now: () => clock.t });
  const sync = createSyncHandler({ store: blobs, tokenHash: tokenHash(keys.token), accounts, now: () => clock.t, authLimit: false });
  const pc = () => {
    const net = { online: true, down: 0, calls: [] };
    const fetchFn = async (url, init) => {
      net.calls.push(url);
      if (!net.online) throw new TypeError('Failed to fetch');
      if (net.down) return new Response(JSON.stringify({ error: 'Servidor caído', code: 'interno' }), { status: net.down });
      return accounts.handler(new Request(`https://x${url}`, init));
    };
    const rawStorage = memoryStorage();
    const store = createStore(rawStorage, {});
    let tab = null;
    const needLogin = [];
    const need2fa = [];
    const seen = { changed: 0, renewed: 0 };
    const session = createAccountSession({
      api: createAccountsApi({ fetchFn }),
      store,
      session: { get: () => tab, set: (v) => (tab = v) },
      now: () => clock.t,
      online: () => net.online,
      iterations: ITER,
      hooks: {
        needLogin: (m) => needLogin.push(m),
        need2fa: (m) => need2fa.push(m),
        changed: () => seen.changed++,
        renewed: () => seen.renewed++,
      },
    });
    return { store, rawStorage, session, net, needLogin, need2fa, seen, reloadTab: () => tab, setTab: (v) => (tab = v) };
  };
  return { keys, clock, blobs, sync, pc, accounts };
}

/** Completa el enrolamiento 2FA en un PC y devuelve el secreto TOTP y los 8 códigos de respaldo. */
async function enrollTotp(pc, clock) {
  const { secreto, uri } = await pc.session.start2faSetup();
  assert.match(uri, /^otpauth:\/\/totp\/Rondas%20HHR:/);
  const { respaldos } = await pc.session.confirm2faSetup(totpAt(secreto, clock.t));
  assert.equal(respaldos.length, 8);
  return { secreto, respaldos };
}

/** Inicia sesión completa en 2 pasos (RUT + clave + TOTP) avanzando 30 s para no chocar con anti-reuso. */
async function login2fa(pc, rut, pass, secreto, clock) {
  clock.t += 30_000;
  const r1 = await pc.session.login(rut, pass);
  assert.equal(r1.status, 'totp');
  return pc.session.verify2fa(totpAt(secreto, clock.t));
}

/** PC con las cuentas activadas y la persona ya dentro con su clave personal y Google Authenticator activo. */
async function signedIn() {
  const w = await world();
  const A = w.pc();
  A.store.saveSyncConfig({ encKey: w.keys.encKey, token: w.keys.token });
  const { tempPassword } = await A.session.activate({ rut: RUT, nombre: 'Dra. Admin', rol: 'medico' });
  await A.session.login(RUT, tempPassword);
  const ch = await A.session.changePassword('Ojo#2026');
  assert.equal(ch.status, 'setup_2fa');
  const { secreto, respaldos } = await enrollTotp(A, w.clock);
  A.net.calls.length = 0;
  return { w, A, secreto, respaldos, tempPassword };
}

test('sesión: activar, primer ingreso con clave temporal aleatoria + 2FA obligatorio, y cifrado local sin PII en claro', async () => {
  const w = await world();
  const A = w.pc();
  A.store.saveSyncConfig({ encKey: w.keys.encKey, token: w.keys.token });
  const { tempPassword } = await A.session.activate({ rut: RUT, nombre: 'Dra. Admin', rol: 'medico' });
  assert.match(tempPassword, /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
  assert.equal(A.session.on, true);

  // Un PC nuevo NO entra con el RUT; entra con la clave temporal aleatoria, crea su clave personal y activa 2FA.
  const B = w.pc();
  await assert.rejects(B.session.login(RUT, '17752753'), /incorrectos/);
  const r = await B.session.login('17752753-k', tempPassword);
  assert.deepEqual(r, { status: 'change', nombre: 'Dra. Admin' });
  assert.equal(B.reloadTab(), null, 'sin clave nueva ni 2FA, la sesión de la pestaña no se guarda');
  await assert.rejects(B.session.changePassword(tempPassword), /distinta/, 'no se puede reutilizar la clave temporal');
  const ch = await B.session.changePassword('Ojo#2026');
  assert.deepEqual(ch, { status: 'setup_2fa', nombre: 'Dra. Admin' });
  assert.equal(B.reloadTab(), null, 'sin confirmar 2FA, la sesión aún no se completa');
  const { secreto, respaldos } = await enrollTotp(B, w.clock);
  assert.ok(B.reloadTab()?.token);
  assert.equal(B.store.loadSyncConfig().encKey, w.keys.encKey, 'la clave del equipo llegó al PC');
  assert.equal(B.store.loadSyncConfig().mode, 'cuenta');
  assert.equal(B.session.user.admin, true);

  // Cifrado local (ADR 0017): oft_cuentas_locales_v1 NO guarda RUT, nombre, rol ni secreto TOTP en texto plano.
  const rawLocal = JSON.stringify(B.store.loadLocalAccounts());
  for (const s of ['17752753', 'Dra. Admin', 'medico', secreto, respaldos[0], tempPassword]) {
    assert.equal(rawLocal.includes(s), false, `no debe quedar en claro en localStorage: ${s}`);
  }

  // En otro PC: la clave temporal ya no sirve; con la clave nueva exige código 2FA (y acepta respaldo).
  const C = w.pc();
  await assert.rejects(C.session.login(RUT, tempPassword), /incorrectos/);
  const step1 = await C.session.login(RUT, 'Ojo#2026');
  assert.deepEqual(step1, { status: 'totp', offline: false });
  assert.equal(C.session.user, null, 'antes del código 2FA no se entrega perfil ni sesión');
  await assert.rejects(C.session.verify2fa('000000'), /incorrecto/);
  const step2 = await C.session.verify2fa(respaldos[0]);
  assert.equal(step2.status, 'ok');
  assert.equal(step2.respaldosRestantes, 7);
});

test('sesión: sin conexión exige clave + Google Authenticator; al volver internet pide 2FA para reconectar', async () => {
  const { w, A, secreto } = await signedIn();
  await A.session.logout();
  assert.equal(A.session.user, null);

  // PC sin conexión: clave mala falla; clave buena pide código TOTP; código malo falla; código bueno entra.
  A.net.online = false;
  await assert.rejects(A.session.login(RUT, 'Mala123'), /incorrectos/);
  assert.deepEqual(await A.session.login(RUT, 'Ojo#2026'), { status: 'totp', offline: true });
  await assert.rejects(A.session.verify2fa('000000'), /incorrecto/);
  assert.equal(A.session.user, null);
  w.clock.t += 30_000;
  assert.deepEqual(await A.session.verify2fa(totpAt(secreto, w.clock.t)), { status: 'offline', nombre: 'Dra. Admin' });
  assert.equal(A.session.token(), null);

  // Auditoría `ficha.ver`: convierte `p_...` a ID opaco `h_...` (ADR 0017), nunca envía `p_` al servidor.
  A.session.event('ficha.ver', 'p_abc1234567');
  const queued = A.store.loadAccountEvents();
  assert.equal(queued[1].off, true);
  assert.equal(queued[1].obj, serverId(w.keys.encKey, 'p_abc1234567'));
  assert.ok(queued[1].obj.startsWith('h_'));

  // Un PC donde nunca entró no puede sin conexión.
  const N = w.pc();
  N.net.online = false;
  await assert.rejects(N.session.login(RUT, 'Ojo#2026'), /primera vez/);

  // Vuelve la conexión: no se salta el 2FA en el servidor; pide código 2FA una sola vez y al verificarlo sincroniza eventos.
  A.net.online = true;
  assert.equal(await A.session.ensureToken(), null);
  assert.equal(A.need2fa.length, 1);
  assert.equal(await A.session.ensureToken(), null, 'no vuelve a molestar mientras espera');
  assert.equal(A.need2fa.length, 1);
  w.clock.t += 30_000;
  const re = await A.session.verify2fa(totpAt(secreto, w.clock.t));
  assert.equal(re.status, 'ok');
  assert.ok(A.session.token());
  assert.equal(await A.session.flushEvents(), 2);
  assert.deepEqual(A.store.loadAccountEvents(), []);
});

test('sesión: desbloquear con la clave, recuperar la pestaña y cuenta desactivada', async () => {
  const { w, A } = await signedIn();
  assert.equal(await A.session.verifyPassword('Mala123'), false);
  assert.equal(await A.session.verifyPassword('Ojo#2026'), true);
  // Recargar la pestaña (sin vault cifrado): la sesión se recupera.
  const tab = A.reloadTab();
  const A2 = createAccountSession({
    api: createAccountsApi({ fetchFn: async () => new Response('{}') }),
    store: A.store,
    session: { get: () => tab, set: () => {} },
    now: () => w.clock.t,
  });
  assert.equal(A2.restore(), true);
  assert.equal(A2.user.nombre, 'Dra. Admin');
  // Cuenta desactivada: se borra lo guardado para entrar sin conexión y se pide entrar.
  A.session.handleAuthError('cuenta_desactivada');
  assert.equal(A.session.user, null);
  assert.deepEqual(A.store.loadLocalAccounts(), {});
  assert.match(A.needLogin.at(-1), /desactivada/);
});

test('sesión: componentes del nombre sobreviven al cifrado local, recarga y entrada sin conexión', async () => {
  const w = await world();
  const A = w.pc();
  const names = { apellido_paterno: 'Prueba', apellido_materno: 'Ficticio', nombres: 'Profesional' };
  A.store.saveSyncConfig({ encKey: w.keys.encKey, token: w.keys.token });
  const { tempPassword } = await A.session.activate({ rut: RUT, nombre: 'Nombre anterior', rol: 'medico', ...names });
  const B = w.pc();
  await B.session.login(RUT, tempPassword);
  await B.session.changePassword('Ojo#2026');
  const { secreto } = await enrollTotp(B, w.clock);
  assert.equal(B.session.user.nombre, 'Prueba Ficticio Profesional');
  for (const [k, v] of Object.entries(names)) assert.equal(B.session.user[k], v);
  // En localStorage no queda ninguno de los apellidos ni nombres en texto plano.
  const raw = JSON.stringify(B.store.loadLocalAccounts());
  for (const v of Object.values(names)) assert.equal(raw.includes(v), false, v);

  const copy = createAccountSession({
    store: B.store,
    api: createAccountsApi(),
    session: { get: () => B.reloadTab(), set: () => {} },
    now: () => w.clock.t,
  });
  assert.equal(copy.restore(), true);
  assert.equal(copy.user.apellido_materno, 'Ficticio');
  await B.session.logout();
  B.net.online = false;
  await login2fa(B, RUT, 'Ojo#2026', secreto, w.clock);
  assert.equal(B.session.user.nombres, 'Profesional');
});

test('sesión: RUT inválido o clave vacía se rechazan sin consultar al servidor', async () => {
  const w = await world();
  const A = w.pc();
  await assert.rejects(A.session.login('17.752.753-1', 'Ojo#2026'), /dígito verificador/);
  await assert.rejects(A.session.login(RUT, ''), /Escribe tu clave/);
  await assert.rejects(A.session.verify2fa(''), /Google Authenticator/);
  await assert.rejects(A.session.verify2fa('123456'), /Vuelve a ingresar/);
  assert.deepEqual(A.net.calls, []);
});

test('sesión: si el servidor responde con error (no es falta de conexión), no se entra con lo guardado en el PC', async () => {
  const { A } = await signedIn();
  await A.session.logout();
  A.net.down = 503;
  await assert.rejects(A.session.login(RUT, 'Ojo#2026'), /Servidor caído/);
  assert.equal(A.session.user, null);
  assert.equal(A.reloadTab(), null);
});

test('sesión: cambiar «mi clave» conserva el 2FA local; regenerar respaldos y reconfigurar QR funcionan', async () => {
  const w = await world();
  const N = w.pc();
  await assert.rejects(N.session.changePassword('Nueva#22'), /conexión/);
  await assert.rejects(N.session.changeMyPassword('Ojo#2026', 'Nueva#22'), /No hay sesión/);
  await assert.rejects(N.session.regenerateBackupCodes('Ojo#2026', '123456'), /No hay sesión/);

  const { A, w: w2, secreto } = await signedIn();
  const calls = A.net.calls.length;
  await assert.rejects(A.session.changeMyPassword('Ojo#2026', 'Ojo#2026'), /distinta de la actual/);
  assert.equal(A.net.calls.length, calls);
  await assert.rejects(A.session.changeMyPassword('Mala123', 'Nueva#22'), /clave actual/);
  await A.session.changeMyPassword('Ojo#2026', 'Nueva#22');

  // En otro PC entra con la clave nueva + mismo Google Authenticator.
  const B = w2.pc();
  await assert.rejects(B.session.login(RUT, 'Ojo#2026'), /incorrectos/);
  assert.equal((await login2fa(B, RUT, 'Nueva#22', secreto, w2.clock)).status, 'ok');

  // Regenerar códigos de respaldo exige clave + TOTP.
  w2.clock.t += 30_000;
  const regen = await A.session.regenerateBackupCodes('Nueva#22', totpAt(secreto, w2.clock.t));
  assert.equal(regen.respaldos.length, 8);

  // Reconfigurar Google Authenticator (cambio de celular) actualiza el secreto local cifrado.
  w2.clock.t += 30_000;
  const { secreto: nuevoSecreto } = await A.session.start2faSetup({ actual: 'Nueva#22', codigo: totpAt(secreto, w2.clock.t) });
  assert.notEqual(nuevoSecreto, secreto);
  w2.clock.t += 30_000;
  await A.session.confirm2faSetup(totpAt(nuevoSecreto, w2.clock.t));

  // Sin conexión usa la clave nueva y el nuevo secreto TOTP.
  await A.session.logout();
  A.net.online = false;
  await assert.rejects(A.session.login(RUT, 'Ojo#2026'), /incorrectos/);
  w2.clock.t += 30_000;
  assert.equal((await A.session.login(RUT, 'Nueva#22')).status, 'totp');
  await assert.rejects(A.session.verify2fa(totpAt(secreto, w2.clock.t)), /incorrecto/, 'el secreto anterior ya no sirve offline');
  assert.equal((await A.session.verify2fa(totpAt(nuevoSecreto, w2.clock.t))).status, 'offline');
});

test('sesión: la pestaña no se recupera si falta, venció, no tiene token o es de una cuenta que no está en el PC', async () => {
  const { A, w } = await signedIn();
  const tab = A.reloadTab();
  const restoreWith = (saved) => {
    const s = createAccountSession({
      api: createAccountsApi({ fetchFn: async () => new Response('{}') }),
      store: A.store,
      session: { get: () => saved, set: () => {} },
      now: () => w.clock.t,
    });
    return [s.restore(), s.user];
  };
  assert.deepEqual(restoreWith(null), [false, null]);
  assert.deepEqual(restoreWith({ ...tab, uid: 'u0000000000000000' }), [false, null]);
  assert.deepEqual(restoreWith({ ...tab, exp: w.clock.t }), [false, null]);
  assert.deepEqual(restoreWith({ ...tab, token: 42 }), [false, null]);
  assert.equal(restoreWith(tab)[0], true);
});

test('sesión: salir sin poder avisar al servidor igual cierra la sesión en el PC', async () => {
  const { A, w, secreto } = await signedIn();
  A.net.online = false;
  await A.session.logout('inactividad');
  assert.equal(A.session.user, null);
  assert.equal(A.session.token(), null);
  assert.equal(A.reloadTab(), null);
  await login2fa(A, RUT, 'Ojo#2026', secreto, w.clock);
  await A.session.logout();
  assert.deepEqual(
    A.store.loadAccountEvents().map((e) => [e.ev, e.off]),
    [
      ['sesion.inicio_local', true],
      ['sesion.fin_local', true],
    ],
  );
});

test('sesión: ensureToken usa el token vigente sin red; tras vencer las 12 h pide 2FA', async () => {
  const { A, w, secreto } = await signedIn();
  const tok = A.session.token();
  assert.ok(tok);
  assert.equal(await A.session.ensureToken(), tok);
  assert.equal(await A.session.requireToken(), tok);
  assert.deepEqual(A.net.calls, []);
  const N = (await world()).pc();
  assert.equal(await N.session.ensureToken(), null);
  await assert.rejects(N.session.requireToken(), /conexión a internet/);
  N.session.markOn();
  await N.session.logout();
  assert.deepEqual(N.store.loadAccountEvents(), []);

  // Vencen las 12 h: sin conexión no molesta; con conexión pide 2FA (no renueva sin segundo factor).
  w.clock.t += 13 * 3600_000;
  assert.equal(A.session.token(), null);
  A.net.online = false;
  assert.equal(await A.session.ensureToken(), null);
  assert.deepEqual(A.need2fa, []);
  A.net.online = true;
  assert.equal(await A.session.ensureToken(), null);
  assert.equal(A.need2fa.length, 1);
  await assert.rejects(A.session.requireToken(), /Google Authenticator/);
  w.clock.t += 30_000;
  assert.equal((await A.session.verify2fa(totpAt(secreto, w.clock.t))).status, 'ok');
  assert.ok(A.session.token() && A.session.token() !== tok);
});

test('sesión: si un administrador restableció la clave, ensureToken no entra y pide volver a entrar', async () => {
  const { A, w } = await signedIn();
  const uid = A.session.user.id;
  const admin = await w.accounts.handler(
    new Request('https://x/api/cuentas/preparar', {
      method: 'POST',
      headers: { authorization: `Bearer ${A.session.token()}` },
      body: JSON.stringify({ id: uid, existente: true }),
    }),
  );
  const { complemento } = await admin.json();
  const c = await credentialsFor({ password: '17752753', teamKeyB64: w.keys.encKey, uid, complemento, iterations: ITER });
  const res = await w.accounts.handler(
    new Request('https://x/api/cuentas/restablecer', {
      method: 'POST',
      headers: { authorization: `Bearer ${A.session.token()}` },
      body: JSON.stringify({ id: uid, ...c }),
    }),
  );
  assert.equal(res.status, 200);
  w.clock.t += 13 * 3600_000;
  assert.equal(await A.session.ensureToken(), null);
  assert.match(A.needLogin.at(-1), /terminó/);
  assert.equal(A.session.user, null);
});

test('sesión: avisos del servidor — cambiar clave, activar 2FA, sesión vencida, credenciales, desconocidos', async () => {
  const { A } = await signedIn();
  A.session.handleAuthError('debe_cambiar_clave');
  assert.match(A.needLogin.at(-1), /crea tu clave/);
  A.session.handleAuthError('debe_configurar_2fa');
  assert.match(A.needLogin.at(-1), /Google Authenticator/);
  A.session.handleAuthError('otro_codigo');
  assert.equal(A.needLogin.length, 2);
  A.session.handleAuthError('sesion_invalida');
  assert.match(A.needLogin.at(-1), /terminó/);
  assert.equal(A.session.user, null);

  // Un PC con la contraseña del equipo (sin cuentas conocidas) recibe el aviso.
  const w = await world();
  const P = w.pc();
  P.session.handleAuthError('cuentas_inactivas');
  assert.equal(P.session.on, true);
  assert.match(P.needLogin.at(-1), /entra con tu RUT/);
});

test('sesión: verificar la clave sin sesión o con clave vacía es falso', async () => {
  const w = await world();
  assert.equal(await w.pc().session.verifyPassword('Ojo#2026'), false);
  const { A } = await signedIn();
  assert.equal(await A.session.verifyPassword(''), false);
});

test('registro de accesos: sin cuentas activadas o sin persona no se anota nada; ficha.ver envía ID opaco', async () => {
  const w = await world();
  const P = w.pc();
  P.session.event('ficha.ver', 'p_x');
  assert.deepEqual(P.store.loadAccountEvents(), []);
  P.session.markOn();
  P.session.event('ficha.ver', 'p_x');
  assert.deepEqual(P.store.loadAccountEvents(), []);
  const { A } = await signedIn();
  A.session.event('exportar.excel', undefined, { n: 3 });
  const [e] = A.store.loadAccountEvents();
  assert.deepEqual(e, { ev: 'exportar.excel', n: 3, at: e.at });
  assert.equal(await A.session.flushEvents(), 1);
  assert.equal(await A.session.flushEvents(), 0);
  A.session.event('ficha.ver', 'p_1234567890');
  A.net.down = 500;
  assert.equal(await A.session.flushEvents(), 0);
  assert.equal(A.store.loadAccountEvents().length, 1);
  assert.ok(A.store.loadAccountEvents()[0].obj.startsWith('h_'));
  A.net.down = 0;
  assert.equal(await A.session.flushEvents(), 1);
});

test('activar las cuentas exige un PC con la contraseña del equipo', async () => {
  const w = await world();
  const P = w.pc();
  await assert.rejects(P.session.activate({ rut: RUT, nombre: 'X', rol: 'medico' }), /contraseña del equipo/);
  P.store.saveSyncConfig({ encKey: w.keys.encKey, token: w.keys.token, mode: 'cuenta' });
  await assert.rejects(P.session.activate({ rut: RUT, nombre: 'X', rol: 'medico' }), /contraseña del equipo/);
  assert.equal(P.session.on, false);
});

test('sesión: una clave anterior a las reglas actuales (6 caracteres, sin símbolo) se cambia al entrar tras 2FA', async () => {
  const { w, A, secreto } = await signedIn();
  // Simula una cuenta que quedó con clave antigua (sin símbolo, creada antes de 2.28.0) en el servidor.
  const tok = A.session.token();
  const uid = A.session.user.id;
  const prep = await w.accounts.handler(
    new Request('https://x/api/cuentas/preparar', {
      method: 'POST',
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ id: uid, existente: true }),
    }),
  );
  const { complemento } = await prep.json();
  const weakCreds = await credentialsFor({ password: 'Ojo2026', teamKeyB64: w.keys.encKey, uid, complemento, iterations: ITER });
  await w.accounts.handler(
    new Request('https://x/api/cuentas/clave', {
      method: 'POST',
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        sal: weakCreds.sal,
        iter: weakCreds.iter,
        acceso: weakCreds.acceso,
        envuelta: weakCreds.envuelta,
        accesoActual: (await import('../src/sync/accountCrypto.js')).deriveAccountSecrets
          ? (
              await (
                await import('../src/sync/accountCrypto.js')
              ).deriveAccountSecrets('Ojo#2026', A.store.loadLocalAccounts()[uid].sal, ITER)
            ).acceso
          : '',
      }),
    }),
  );

  const B = w.pc();
  assert.deepEqual(await login2fa(B, RUT, 'Ojo2026', secreto, w.clock), { status: 'change', nombre: 'Dra. Admin', weak: true });
  assert.equal(B.reloadTab(), null, 'sin clave nueva no hay sesión');
  assert.equal(B.session.pendingChange, true);
  assert.deepEqual(await B.session.changePassword('Ojo#2027'), { status: 'ok', nombre: 'Dra. Admin' });
  assert.ok(B.reloadTab()?.token);
  const C = w.pc();
  await assert.rejects(C.session.login(RUT, 'Ojo2026'), /incorrectos/);
  assert.equal((await login2fa(C, RUT, 'Ojo#2027', secreto, w.clock)).status, 'ok');
});

test('sesión: con los datos del PC cifrados (ADR 0016), la llave se abre solo TRAS verificar 2FA (en línea y sin conexión)', async () => {
  const { w, secreto } = await signedIn();
  const calls = [];
  const vault = {
    state: 'locked',
    unlockOnline: async (o) => {
      calls.push(['online', o.uid, o.teamKeyB64 === w.keys.encKey]);
      vault.state = 'open';
    },
    unlockOffline: async (o) => (calls.push(['offline', o.uid]), vault.answer),
    rewrap: async (o) => calls.push(['rewrap', o.uid]),
    forget: (o) => calls.push(['forget', o.uid ?? o.keep]),
  };
  const B = w.pc();
  let tab = null;
  const net = { online: true, deactivated: false };
  const fetchFn = async (url, init) => {
    if (!net.online) throw new TypeError('Failed to fetch');
    if (net.deactivated && url.includes('entrar')) {
      return new Response(JSON.stringify({ error: 'Cuenta desactivada', code: 'cuenta_desactivada' }), { status: 403 });
    }
    return w.accounts.handler(new Request(`https://x${url}`, init));
  };
  const session = createAccountSession({
    api: createAccountsApi({ fetchFn }),
    store: B.store,
    session: { get: () => tab, set: (v) => (tab = v) },
    now: () => w.clock.t,
    iterations: ITER,
    vault,
  });

  // Paso 1 en línea: la llave del PC NO se abre todavía.
  w.clock.t += 30_000;
  assert.deepEqual(await session.login(RUT, 'Ojo#2026'), { status: 'totp', offline: false });
  assert.deepEqual(calls, [], 'antes del 2FA la llave del PC sigue cerrada');
  assert.equal((await session.verify2fa(totpAt(secreto, w.clock.t))).status, 'ok');
  assert.deepEqual(calls.shift(), ['online', session.user.id, true]);
  assert.deepEqual(calls.shift(), ['forget', [session.user.id]]);
  assert.equal(tab.user, undefined, 'con vault no se guarda perfil en sessionStorage');

  // Recargar: con la llave cerrada, la sesión de la pestaña no basta.
  vault.state = 'locked';
  assert.equal(session.restore(), false);

  // Sin conexión: la llave del PC se abre SOLO tras verificar clave + código TOTP.
  await session.logout();
  net.online = false;
  calls.length = 0;
  assert.deepEqual(await session.login(RUT, 'Ojo#2026'), { status: 'totp', offline: true });
  assert.deepEqual(calls, [], 'sin conexión tampoco se abre el PC antes del código 2FA');
  await assert.rejects(session.verify2fa('000000'), /incorrecto/);
  assert.deepEqual(calls, []);
  w.clock.t += 30_000;
  vault.answer = 'wrong';
  await assert.rejects(session.verify2fa(totpAt(secreto, w.clock.t)), /incorrectos/);
  vault.answer = 'missing';
  await session.login(RUT, 'Ojo#2026');
  await assert.rejects(session.verify2fa(totpAt(secreto, w.clock.t)), /entra una vez con conexión/);
  vault.answer = 'ok';
  await session.login(RUT, 'Ojo#2026');
  assert.equal((await session.verify2fa(totpAt(secreto, w.clock.t))).status, 'offline');

  // Cambiar la clave rehace el estuche de la cuenta.
  net.online = true;
  vault.state = 'open';
  await session.logout();
  w.clock.t += 30_000;
  await session.login(RUT, 'Ojo#2026');
  await session.verify2fa(totpAt(secreto, w.clock.t));
  calls.length = 0;
  await session.changeMyPassword('Ojo#2026', 'Nueva#22');
  assert.deepEqual(calls.at(-1), ['rewrap', session.user.id]);

  // Cuenta desactivada: olvida su estuche.
  const uid = session.user.id;
  calls.length = 0;
  session.handleAuthError('cuenta_desactivada');
  assert.deepEqual(calls, [['forget', uid]]);
  w.clock.t += 30_000;
  await session.login(RUT, 'Nueva#22');
  await session.verify2fa(totpAt(secreto, w.clock.t));
  await session.logout();
  calls.length = 0;
  net.deactivated = true;
  await assert.rejects(session.login(RUT, 'Nueva#22'));
  assert.deepEqual(calls, [['forget', uid]]);
});

test('errorMessage: el texto del error, o uno claro si la clave del equipo no abre', () => {
  assert.equal(errorMessage(new Error('Sin conexión con el servidor')), 'Sin conexión con el servidor');
  assert.equal(errorMessage({ message: 'del servidor' }), 'del servidor');
  assert.equal(errorMessage('texto'), 'texto');
  assert.equal(errorMessage(new Error('')), 'Error');
  assert.match(errorMessage(new DecryptError('x')), /No se pudo abrir la clave del equipo/);
});

test('sesión: tras restablecer 2FA pide setup_2fa directo; cancelPending2fa limpia y desactivar durante verify2fa olvida cuenta', async () => {
  const { A, w, secreto } = await signedIn();
  const uid = A.session.user.id;
  // Cancelar un paso 2FA en curso.
  const B = w.pc();
  assert.equal(B.session.pending2fa, false);
  assert.deepEqual(await B.session.login(RUT, 'Ojo#2026'), { status: 'totp', offline: false });
  assert.equal(B.session.pending2fa, true);
  B.session.cancelPending2fa();
  assert.equal(B.session.pending2fa, false);
  await assert.rejects(B.session.verify2fa('123456'), /Vuelve a ingresar/);

  // Si la cuenta se desactiva entre paso 1 y paso 2, verify2fa la borra del PC.
  assert.deepEqual(await B.session.login(RUT, 'Ojo#2026'), { status: 'totp', offline: false });
  const ok2fa = await B.session.verify2fa(totpAt(secreto, w.clock.t + 30_000));
  assert.equal(ok2fa.status, 'ok');
  await B.session.logout();
  w.clock.t += 60_000;
  await B.session.login(RUT, 'Ojo#2026');
  // Simula cuenta desactivada antes de enviar verify2fa (editando en almacén).
  const stored = await w.blobs.get(`_cuentas/u/${uid}`, { type: 'json' });
  await w.blobs.setJSON(`_cuentas/u/${uid}`, { ...stored, estado: 'desactivado' });
  await assert.rejects(B.session.verify2fa(totpAt(secreto, w.clock.t + 30_000)), /desactivada/);
  assert.deepEqual(B.store.loadLocalAccounts(), {}, 'borró la cuenta local al ver cuenta_desactivada en verify2fa');

  // Reactivar y restablecer 2FA: al entrar con la clave ya cambiada devuelve setup_2fa directo.
  await w.blobs.setJSON(`_cuentas/u/${uid}`, { ...stored, estado: 'activo', totp: null, totpPendiente: null });
  const r = await B.session.login(RUT, 'Ojo#2026');
  assert.deepEqual(r, { status: 'setup_2fa', nombre: 'Dra. Admin' });
  const enrolled = await enrollTotp(B, w.clock);
  assert.equal(enrolled.respaldos.length, 8);
});

test('sesión: compatibilidad sin conexión con cuenta local v1 legada y migración automática a v2 cifrada', async () => {
  const { w, secreto } = await signedIn();
  const B = w.pc();
  const s = await (
    await w.accounts.handler(new Request('https://x/api/cuentas/sal', { method: 'POST', body: JSON.stringify({ rut: RUT }) }))
  ).json();
  const { deriveAccountSecrets, encryptLocalAccountData, localRutHash } = await import('../src/sync/accountCrypto.js');
  const { sha256, toHex } = await import('../src/lib/sha256.js');
  const sec = await deriveAccountSecrets('Ojo#2026', s.sal, s.iter);

  // Cuenta v1 legada (previa a ADR 0017): entra sin conexión con la clave y al conectar se migra a v2.
  B.store.saveLocalAccounts({
    u_legacy: {
      uid: 'u_legacy',
      rut: '17752753-K',
      nombre: 'Dra. Legada',
      rol: 'medico',
      admin: true,
      sal: s.sal,
      iter: s.iter,
      localHash: toHex(sha256(sec.local)),
    },
  });
  B.net.online = false;
  await assert.rejects(B.session.login(RUT, 'Mala#99'), /incorrectos/);
  assert.deepEqual(await B.session.login(RUT, 'Ojo#2026'), { status: 'offline', nombre: 'Dra. Legada' });
  assert.equal(await B.session.verifyPassword('Ojo#2026'), true);
  assert.equal(await B.session.verifyPassword('Mala#99'), false);
  await B.session.logout();

  // Cuenta v2 sin secreto TOTP guardado: no deja entrar sin conexión.
  B.store.saveLocalAccounts({
    u_nototp: {
      v: 2,
      uid: 'u_nototp',
      rutHash: localRutHash(s.sal, RUT),
      sal: s.sal,
      iter: s.iter,
      datos: await encryptLocalAccountData('u_nototp', sec.local, { rut: '17752753-K', nombre: 'Sin 2FA', rol: 'medico', admin: false }),
    },
  });
  await assert.rejects(B.session.login(RUT, 'Ojo#2026'), /Activa Google Authenticator/);

  // Al volver internet e iniciar sesión con 2FA, queda guardada en v2 con TOTP.
  B.net.online = true;
  assert.equal((await login2fa(B, RUT, 'Ojo#2026', secreto, w.clock)).status, 'ok');
  const migrated = Object.values(B.store.loadLocalAccounts()).find((x) => x.v === 2 && x.uid !== 'u_nototp');
  assert.ok(migrated && migrated.v === 2);
});
