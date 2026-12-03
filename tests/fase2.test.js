import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  PRIVACY_NOTICE_VERSION,
  PRIVACY_NOTICE_SECTIONS,
  CONFIDENTIALITY_PLEDGE,
  needsConfidentialityAcceptance,
} from '../src/core/privacy.js';
import {
  ARSOP_TYPES,
  ARSOP_STATES,
  ARSOP_DEADLINE_DAYS,
  addCalendarDays,
  arsopTypeLabel,
  arsopStateLabel,
  patientBlockState,
  isPatientBlocked,
  setPatientBlock,
  arsopRequestsOf,
  allArsopRequests,
  addArsopRequest,
  updateArsopRequest,
  arsopDeadline,
  arsopSummary,
} from '../src/core/arsop.js';
import { detectAuditAnomalies } from '../src/core/auditAlerts.js';
import { scrubText, checkKAnonymity } from '../src/core/pseudonym.js';
import { can, PERMISSIONS } from '../src/core/permissions.js';
import { EVENT_INFO, sessionRows } from '../src/core/accessLog.js';
import { normalizePatient } from '../src/core/patient.js';
import { mergeRecords } from '../src/core/merge.js';
import { createAccounts } from '../src/sync/accounts.js';
import { createSyncHandler, memoryBlobStore } from '../src/sync/server.js';
import { createSecrets } from '../src/sync/accounts/secrets.js';
import {
  CLIENT_EVENTS,
  auditRange,
  auditObjectIds,
  isConfidentialityBody,
  isMigrateIterBody,
  isRotateTeamBody,
} from '../src/sync/accounts/validate.js';
import { deriveTeamKeys, tokenHash, importEncKey, generatePassphrase } from '../src/sync/crypto.js';
import {
  ACCOUNT_ITERATIONS,
  credentialsFor,
  deriveAccountSecrets,
  encryptProfile,
  decryptProfile,
  wrapTeamKey,
  unwrapTeamKey,
} from '../src/sync/accountCrypto.js';
import { createAccountSession } from '../src/sync/accountSession.js';
import { createAccountsApi } from '../src/sync/accountsApi.js';
import { createStore, memoryStorage } from '../src/storage/store.js';
import { createPcVault } from '../src/storage/pcVault.js';
import { totpAt } from '../src/lib/totp.js';
import { newUserId } from '../src/core/accounts.js';

const TEAM_PASS = 'K7QM3-XRT9P-ZAWD4-N8F2C';

/** Crea un servidor de cuentas + sync con secretos separados o heredados y un administrador autenticado con 2FA. */
async function setupServer({ separateSecrets = false, initialIter = 100_000, nowRef = { t: Date.parse('2026-12-01T12:00:00Z') } } = {}) {
  const store = memoryBlobStore();
  const team = await deriveTeamKeys(TEAM_PASS, 1000);
  const teamSecret = tokenHash(team.token);
  const secret = separateSecrets ? '11'.repeat(32) : teamSecret;
  const totpSecret = separateSecrets ? '22'.repeat(32) : '';
  const accounts = createAccounts({
    store,
    secret,
    teamSecret,
    totpSecret,
    now: () => nowRef.t,
  });
  const sync = createSyncHandler({ store, tokenHash: teamSecret, accounts, now: () => nowRef.t });
  /** @param {string} path @param {{method?: string, body?: unknown, token?: string, query?: string}} [o] */
  const call = async (path, { method, body, token, query = '' } = {}) => {
    const req = new Request(`https://example.test/api/cuentas/${path}${query ? '?' + query : ''}`, {
      method: method || (body === undefined ? 'GET' : 'POST'),
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = await accounts.handler(req);
    return { status: res.status, body: await res.json() };
  };
  /** @param {string} action @param {{method?: string, esp?: string, body?: unknown, token?: string}} [o] */
  const callSync = async (action, { method, esp = 'oftalmologia', body, token } = {}) => {
    const req = new Request(`https://example.test/api/sync/${action}?esp=${esp}`, {
      method: method || (body === undefined ? 'GET' : 'POST'),
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = await sync(req);
    return { status: res.status, body: await res.json() };
  };

  // Activar primer admin y completar clave + 2FA.
  const adminUid = newUserId();
  const prep = await call('preparar', { token: team.token, body: { id: adminUid } });
  const c0 = await credentialsFor({
    password: 'TEMP1-23456',
    teamKeyB64: team.encKey,
    uid: adminUid,
    complemento: prep.body.complemento,
    iterations: initialIter,
  });
  const teamKey = await importEncKey(team.encKey);
  const perfil = await encryptProfile(teamKey, adminUid, { nombre: 'Dra. Admin', rut: '17752753-K', rol: 'medico' });
  await call('activar', {
    token: team.token,
    body: { usuario: { id: adminUid, rut: '17.752.753-K', rol: 'medico', perfil, ...c0 } },
  });
  const s1 = await call('sal', { body: { rut: '17.752.753-K' } });
  const d1 = await deriveAccountSecrets('TEMP1-23456', s1.body.sal, s1.body.iter);
  const e1 = await call('entrar', { body: { rut: '17.752.753-K', acceso: d1.acceso } });
  const c1 = await credentialsFor({
    password: 'Admin#2026',
    teamKeyB64: team.encKey,
    uid: adminUid,
    complemento: e1.body.usuario.complemento,
    iterations: initialIter,
  });
  const ch = await call('clave', { token: e1.body.token, body: { sal: c1.sal, iter: c1.iter, acceso: c1.acceso, envuelta: c1.envuelta } });
  const ti = await call('totp_iniciar', { token: ch.body.token, body: {} });
  const tc = await call('totp_confirmar', { token: ch.body.token, body: { codigo: totpAt(ti.body.secreto, nowRef.t) } });
  return {
    store,
    accounts,
    sync,
    team,
    call,
    callSync,
    nowRef,
    admin: {
      uid: adminUid,
      token: tc.body.token,
      secret: ti.body.secreto,
      acceso: c1.acceso,
      complemento: e1.body.usuario.complemento,
      password: 'Admin#2026',
    },
  };
}

describe('M-10: Aviso de Transparencia Art. 14 ter y Deber de Reserva', () => {
  test('contenido institucional y evaluación de aceptación', () => {
    assert.equal(PRIVACY_NOTICE_SECTIONS.length, 5);
    assert.ok(PRIVACY_NOTICE_SECTIONS.some((s) => s.body.includes('Eloísa')));
    assert.ok(PRIVACY_NOTICE_SECTIONS.some((s) => s.body.includes('30 días corridos')));
    assert.ok(CONFIDENTIALITY_PLEDGE.includes('20.584'));
    assert.equal(needsConfidentialityAcceptance(null), false);
    assert.equal(needsConfidentialityAcceptance({ confidencialidadVersion: null }), true);
    assert.equal(needsConfidentialityAcceptance({ confidencialidadVersion: 'old-v0' }), true);
    assert.equal(needsConfidentialityAcceptance({ confidencialidadVersion: PRIVACY_NOTICE_VERSION }), false);
  });

  test('endpoint /confidencialidad persiste aceptación, la audita y la expone en login y usuarios', async () => {
    const env = await setupServer();
    const bad = await env.call('confidencialidad', { token: env.admin.token, body: { version: '' } });
    assert.equal(bad.status, 400);
    assert.equal(isConfidentialityBody({ version: PRIVACY_NOTICE_VERSION }), true);
    assert.equal(isConfidentialityBody({ version: 'bad space!' }), false);

    const ok = await env.call('confidencialidad', { token: env.admin.token, body: { version: PRIVACY_NOTICE_VERSION } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.version, PRIVACY_NOTICE_VERSION);

    const list = await env.call('usuarios', { token: env.admin.token });
    assert.equal(list.body.usuarios[0].confidencialidadVersion, PRIVACY_NOTICE_VERSION);

    const aud = await env.call('auditoria', { token: env.admin.token, query: `desde=${env.nowRef.t - 1000}&hasta=${env.nowRef.t + 1000}` });
    assert.ok(aud.body.eventos.some((/** @type {{ev: string}} */ e) => e.ev === 'sesion.confidencialidad'));
    assert.ok(EVENT_INFO['sesion.confidencialidad']);
  });
});

describe('M-11: Módulo ARSOP (30 días), bloqueo temporal y auditoría histórica por paciente sin tope de 62 días', () => {
  const samplePatient = () =>
    /** @type {import('../src/domain').Paciente} */ (
      normalizePatient({
        id: 'p_abc1234567',
        created: 1000,
        updated: 1000,
        f: { paciente_nombre: 'Juan Pérez', paciente_rut: '12.345.678-5' },
        ft: { 'f.paciente_nombre': 1000, 'f.paciente_rut': 1000 },
      })
    );

  test('bloqueo temporal de tratamiento sobrevive normalización y fusión CRDT', () => {
    const p0 = samplePatient();
    assert.equal(isPatientBlocked(p0), false);
    assert.equal(patientBlockState(p0), null);
    assert.throws(() => setPatientBlock(p0, { activo: true, motivo: 'no' }));

    const blocked = setPatientBlock(p0, { activo: true, motivo: 'Oposición OIRS #42', autor: 'Dra. Admin', at: 2000 });
    assert.equal(isPatientBlocked(blocked), true);
    assert.equal(patientBlockState(blocked)?.motivo, 'Oposición OIRS #42');

    const unblocked = setPatientBlock(blocked, { activo: false, motivo: 'Resuelta', autor: 'Dra. Admin', at: 3000 });
    assert.equal(isPatientBlocked(unblocked), false);

    // Fusión CRDT entre PC con bloqueo viejo y PC con desbloqueo más reciente gana el desbloqueo.
    const merged = mergeRecords(blocked, unblocked);
    assert.equal(isPatientBlocked(/** @type {import('../src/domain').Paciente} */ (merged)), false);

    // Entradas dañadas o sin autor/motivo se toleran limpiamente.
    assert.equal(patientBlockState(null), null);
    assert.equal(patientBlockState({ f: { tratamiento_bloqueo: '{malformed' } }), null);
    assert.equal(patientBlockState({ f: { tratamiento_bloqueo: '{"activo":"no-bool"}' } }), null);
    assert.deepEqual(patientBlockState({ f: { tratamiento_bloqueo: '{"activo":true,"motivo":42,"at":"x"}' } }), {
      activo: true,
      motivo: '',
      at: 0,
    });
    const noAuthorUnblock = setPatientBlock(p0, { activo: false });
    assert.equal(patientBlockState(noAuthorUnblock)?.activo, false);
    assert.equal(patientBlockState(noAuthorUnblock)?.por, undefined);
  });

  test('solicitudes ARSOP calculan plazo de 30 días, estados y resumen', () => {
    assert.equal(ARSOP_DEADLINE_DAYS, 30);
    assert.equal(addCalendarDays('2026-12-01', 30), '2026-12-31');
    assert.equal(addCalendarDays('invalida', 30), '');
    assert.equal(arsopTypeLabel('acceso'), ARSOP_TYPES[0].label);
    assert.equal(arsopTypeLabel('desconocido'), 'desconocido');
    assert.equal(arsopStateLabel('resuelta'), ARSOP_STATES[2].label);
    assert.equal(arsopStateLabel('desconocido'), 'desconocido');

    const p0 = samplePatient();
    assert.deepEqual(arsopRequestsOf(null), []);
    assert.equal(
      arsopRequestsOf({
        f: {
          arsop_bad: '{malformed',
          arsop_incomplete: '{"tipo":123}',
          arsop_empty: '',
          arsop_min: '{"tipo":"acceso","fechaIngreso":"2026-12-01"}',
        },
      }).length,
      1,
    );
    assert.throws(() => addArsopRequest(p0, { tipo: /** @type {any} */ ('otra'), detalle: 'Solicitud válida' }));
    assert.throws(() => addArsopRequest(p0, { tipo: 'acceso', detalle: 'no' }));

    const { patient: p1, request: r1 } = addArsopRequest(p0, {
      tipo: 'portabilidad',
      solicitante: 'Titular',
      detalle: 'Solicita copia íntegra y registro de accesos.',
      fechaIngreso: '2026-11-01',
      autor: 'Dra. Admin',
      at: 2000,
    });
    assert.equal(r1.fechaLimite, '2026-12-01');
    assert.equal(arsopRequestsOf(p1).length, 1);
    assert.equal(arsopDeadline(r1, '2026-11-10').etiqueta, 'Quedan 21 d');
    assert.equal(arsopDeadline(r1, '2026-11-10').porVencer, false);
    assert.equal(arsopDeadline(r1, '2026-11-28').porVencer, true);
    assert.equal(arsopDeadline(r1, '2026-12-01').etiqueta, 'Vence hoy');
    assert.equal(arsopDeadline(r1, '2026-12-05').vencida, true);
    assert.equal(arsopDeadline({ estado: 'pendiente', fechaLimite: 'invalida' }, '2026-12-05').etiqueta, 'Vence hoy');

    assert.throws(() => updateArsopRequest(p1, r1.id, { estado: /** @type {any} */ ('invalido') }));
    assert.throws(() => updateArsopRequest(p1, r1.id, { estado: 'resuelta', resolucion: 'ok' }));
    assert.throws(() => updateArsopRequest(p1, 'inexistente', { estado: 'en_tramite' }));

    const { patient: p1b, request: r1b } = updateArsopRequest(p1, r1.id, { estado: 'en_tramite', at: 2500 });
    assert.equal(r1b.estado, 'en_tramite');
    const { patient: p2, request: r2 } = updateArsopRequest(p1b, r1.id, {
      estado: 'resuelta',
      resolucion: 'Expediente entregado por OIRS.',
      fechaResolucion: '2026-11-20',
      at: 3000,
    });
    assert.equal(r2.estado, 'resuelta');
    assert.equal(arsopDeadline(r2, '2026-12-20').cerrada, true);
    // Rechazada sin fechaResolucion usa la existente o la del día.
    const { request: r2rej } = updateArsopRequest(p2, r1.id, { estado: 'rechazada', at: 3500 });
    assert.equal(r2rej.fechaResolucion, '2026-11-20');

    const { patient: p3 } = addArsopRequest(p2, {
      tipo: 'oposicion',
      detalle: 'Oposición al tratamiento en estadísticas.',
      fechaIngreso: '2026-11-01',
      at: 4000,
    });
    // Una solicitud por vencer (3 días) y una con fechaIngreso inválida (usa todayIso).
    const { patient: p4 } = addArsopRequest(p3, {
      tipo: 'acceso',
      detalle: 'Copia de exámenes de la última ronda.',
      fechaIngreso: '2026-11-08',
      at: 4000,
    });
    const { request: rDef } = addArsopRequest(p4, {
      tipo: 'bloqueo',
      detalle: 'Bloqueo preventivo mientras se verifica.',
      fechaIngreso: 'no-fecha',
      at: Date.parse('2026-12-05T12:00:00Z'),
    });
    assert.equal(rDef.fechaIngreso, '2026-12-05');

    const all = allArsopRequests([p4]);
    const sum = arsopSummary(all, '2026-12-05');
    assert.equal(sum.total, 3);
    assert.equal(sum.pendientes, 2);
    assert.equal(sum.vencidas, 1);
    assert.equal(sum.porVencer, 1);
  });

  test('auditoría histórica filtrada por paciente (?obj=...) funciona sin tope de 62 días', async () => {
    const nowRef = { t: Date.parse('2026-01-10T12:00:00Z') };
    const env = await setupServer({ nowRef });
    // Evento hace casi 1 año (enero 2026) sobre el paciente h_pac123 y su atención a_rec1.
    await env.call('eventos', {
      token: env.admin.token,
      body: {
        eventos: [
          { ev: 'ficha.ver', obj: 'h_pac123', at: nowRef.t },
          { ev: 'atencion.ver', obj: 'a_rec1', at: nowRef.t },
          { ev: 'ficha.ver', obj: 'h_otro999', at: nowRef.t },
        ],
      },
    });
    // Avanzar reloj 200 días (> 62 días) — para evitar expiración de sesión, registramos otro evento directo en audit
    // y probamos consulta con una sesión vigente en agosto 2026.
    nowRef.t = Date.parse('2026-08-05T12:00:00Z');
    const s2 = await env.call('sal', { body: { rut: '17.752.753-K' } });
    const d2 = await deriveAccountSecrets(env.admin.password, s2.body.sal, s2.body.iter);
    const e2 = await env.call('entrar', { body: { rut: '17.752.753-K', acceso: d2.acceso } });
    const v2 = await env.call('verificar_2fa', {
      body: { desafio: e2.body.desafio, codigo: totpAt(env.admin.secret, nowRef.t) },
    });
    const tokAug = v2.body.token;
    await env.call('eventos', { token: tokAug, body: { eventos: [{ ev: 'arsop.crear', obj: 'h_pac123', at: nowRef.t }] } });

    // Consulta general de >62 días sigue rechazada.
    const general = await env.call('auditoria', {
      token: tokAug,
      query: `desde=${Date.parse('2026-01-01T00:00:00Z')}&hasta=${nowRef.t}`,
    });
    assert.equal(general.status, 400);

    // Consulta por paciente (?obj=h_pac123,a_rec1) SIN fechas recupera enero + agosto (200+ días) y excluye h_otro999.
    const byPat = await env.call('auditoria', { token: tokAug, query: 'obj=h_pac123,a_rec1' });
    assert.equal(byPat.status, 200);
    assert.equal(byPat.body.filtroObjeto, true);
    assert.equal(byPat.body.eventos.length, 3);
    assert.ok(byPat.body.eventos.every((/** @type {{obj: string}} */ e) => e.obj === 'h_pac123' || e.obj === 'a_rec1'));

    // Validadores de query y errores en auditoría por paciente.
    assert.equal((await env.call('auditoria', { token: tokAug, query: 'obj=bad id!' })).status, 400);
    assert.equal(auditObjectIds(new URLSearchParams('')), null);
    assert.equal(auditObjectIds(new URLSearchParams('obj=bad id!')), 'invalid');
    assert.deepEqual(auditObjectIds(new URLSearchParams('obj=h_1,a_2')), ['h_1', 'a_2']);
    assert.ok(auditRange(new URLSearchParams(''), nowRef.t, true));
    assert.ok(CLIENT_EVENTS.includes('arsop.crear'));
    assert.ok(CLIENT_EVENTS.includes('paciente.bloquear'));
  });
});

describe('M-12: Segregación de roles en servidor, secretos separados, PBKDF2 600k y rotación de K', () => {
  test('secretos separados (ACCOUNTS_SERVER_SECRET y TOTP_ENC_KEY) con compatibilidad de descifrado TOTP', async () => {
    const env = await setupServer({ separateSecrets: true });
    const est = await env.call('usuarios', { token: env.admin.token });
    assert.equal(est.status, 200);
    assert.equal(est.body.seguridad.secretosSeparados, true);
    assert.equal(est.body.seguridad.totpSeparado, true);

    // TOTP cifrado con clave anterior sigue descifrándose al activar TOTP_ENC_KEY dedicado.
    const oldSecrets = createSecrets('11'.repeat(32));
    const sealedOld = await oldSecrets.encryptTotpSecret('u123', 'JBSWY3DPEHPK3PXP');
    const newSecrets = createSecrets({ secret: '11'.repeat(32), teamSecret: '33'.repeat(32), totpSecret: '22'.repeat(32) });
    assert.equal(newSecrets.separated, true);
    assert.equal(newSecrets.totpSeparated, true);
    assert.equal(await newSecrets.decryptTotpSecret('u123', sealedOld), 'JBSWY3DPEHPK3PXP');
    // Sin fallback o con dato corrupto falla limpiamente; config vacía queda not ready.
    await assert.rejects(() => oldSecrets.decryptTotpSecret('u999', sealedOld));
    await assert.rejects(() => newSecrets.decryptTotpSecret('u999', sealedOld));
    assert.equal(createSecrets({}).ready, false);
  });

  test('segregación de roles en servidor: administrativo no lee/escribe adjuntos clínicos ni ejecuta purge/clear_space', async () => {
    const env = await setupServer();
    assert.equal(can({ rol: 'administrativo', admin: false }, PERMISSIONS.VER_CLINICO), false);
    assert.equal(can({ rol: 'medico', admin: false }, PERMISSIONS.VER_CLINICO), true);
    assert.equal(can({ rol: 'administrativo', admin: true }, PERMISSIONS.VER_CLINICO), true);

    // Crear administrativa y autenticarla con 2FA.
    const admUid = newUserId();
    const prep = await env.call('preparar', { token: env.admin.token, body: { id: admUid } });
    const c = await credentialsFor({
      password: 'TEMP2-23456',
      teamKeyB64: env.team.encKey,
      uid: admUid,
      complemento: prep.body.complemento,
      iterations: 100_000,
    });
    const perfil = await encryptProfile(await importEncKey(env.team.encKey), admUid, {
      nombre: 'Ana Admisión',
      rut: '11111111-1',
      rol: 'administrativo',
    });
    await env.call('crear', {
      token: env.admin.token,
      body: { id: admUid, rut: '11.111.111-1', rol: 'administrativo', admin: false, perfil, ...c },
    });
    const s = await env.call('sal', { body: { rut: '11.111.111-1' } });
    const d = await deriveAccountSecrets('TEMP2-23456', s.body.sal, s.body.iter);
    const e = await env.call('entrar', { body: { rut: '11.111.111-1', acceso: d.acceso } });
    const c2 = await credentialsFor({
      password: 'Admis#2026',
      teamKeyB64: env.team.encKey,
      uid: admUid,
      complemento: e.body.usuario.complemento,
      iterations: 100_000,
    });
    const ch = await env.call('clave', {
      token: e.body.token,
      body: { sal: c2.sal, iter: c2.iter, acceso: c2.acceso, envuelta: c2.envuelta },
    });
    const ti = await env.call('totp_iniciar', { token: ch.body.token, body: {} });
    const tc = await env.call('totp_confirmar', { token: ch.body.token, body: { codigo: totpAt(ti.body.secreto, env.nowRef.t) } });
    const admTok = tc.body.token;

    // Administrativo SÍ puede listar pacientes y atenciones (para preingreso).
    assert.equal((await env.callSync('list', { esp: 'pacientes', token: admTok })).status, 200);
    // Administrativo NO puede listar/leer/escribir adjuntos clínicos ni purgar ni clear_space.
    assert.equal((await env.callSync('list', { esp: 'oftalmologia-adjuntos', token: admTok })).status, 403);
    assert.equal((await env.callSync('put', { esp: 'oftalmologia-adjuntos', token: admTok, body: { items: [] } })).status, 403);
    assert.equal((await env.callSync('purge', { esp: 'oftalmologia', token: admTok, body: { ids: [] } })).status, 403);
    assert.equal((await env.callSync('clear_space', { esp: 'oftalmologia', token: admTok, body: {} })).status, 403);

    // Médico administrador SÍ puede acceder a adjuntos y ejecutar clear_space.
    assert.equal((await env.callSync('list', { esp: 'oftalmologia-adjuntos', token: env.admin.token })).status, 200);
    assert.equal((await env.callSync('clear_space', { esp: 'oftalmologia', token: env.admin.token, body: {} })).status, 200);
  });

  test('migración transparente PBKDF2 de iteraciones previas a 600.000 al entrar + rotación asistida de llave K', async () => {
    assert.equal(ACCOUNT_ITERATIONS, 600_000);
    const nowRef = { t: Date.parse('2026-12-01T12:00:00Z') };
    // Cuenta creada inicialmente con 100k iteraciones (simula legado 310k).
    const env = await setupServer({ initialIter: 100_000, nowRef });
    assert.equal((await env.call('sal', { body: { rut: '17.752.753-K' } })).body.iter, 100_000);

    // Cliente entra con `iterations: 150_000` (superior a 100k -> dispara migración automática transparente).
    const storage = memoryStorage();
    const localStore = createStore(storage);
    const vault = createPcVault({ storage, name: 'llave_test', targets: [] });
    const api = createAccountsApi({
      baseUrl: 'https://example.test/api/cuentas',
      fetchFn: (url, init) => env.accounts.handler(new Request(String(url), init)),
    });
    let tabSess = null;
    const sess = createAccountSession({
      api,
      store: localStore,
      vault,
      session: { get: () => tabSess, set: (v) => (tabSess = v) },
      now: () => nowRef.t,
      iterations: 150_000,
    });
    nowRef.t += 60_000;
    const step1 = await sess.login('17.752.753-K', env.admin.password);
    assert.equal(step1.status, 'totp');
    const step2 = await sess.verify2fa(totpAt(env.admin.secret, nowRef.t));
    assert.equal(step2.status, 'ok');
    // El servidor actualizó la cuenta a 150.000 iteraciones transparentemente.
    assert.equal((await env.call('sal', { body: { rut: '17.752.753-K' } })).body.iter, 150_000);

    // Validadores y casos de rechazo en migrar_clave y rotar_equipo.
    assert.equal(isMigrateIterBody({ accesoActual: 'a'.repeat(64) }), false);
    assert.equal(isRotateTeamBody({ accesoActual: 'bad' }), false);
    assert.equal((await env.call('migrar_clave', { token: sess.token() || '', body: {} })).status, 400);
    const badCred = await credentialsFor({
      password: env.admin.password,
      teamKeyB64: env.team.encKey,
      uid: env.admin.uid,
      complemento: env.admin.complemento,
      iterations: 150_000,
    });
    assert.equal(
      (await env.call('migrar_clave', { token: sess.token() || '', body: { accesoActual: '0'.repeat(64), ...badCred } })).status,
      401,
    );
    const curSal = (await env.call('sal', { body: { rut: '17.752.753-K' } })).body;
    const curDer = await deriveAccountSecrets(env.admin.password, curSal.sal, curSal.iter);
    assert.equal(
      (await env.call('migrar_clave', { token: sess.token() || '', body: { accesoActual: curDer.acceso, ...badCred } })).status,
      400,
    );
    assert.equal((await env.call('rotar_equipo', { token: sess.token() || '', body: {} })).status, 400);
    assert.equal(
      (
        await env.call('rotar_equipo', {
          token: sess.token() || '',
          body: { accesoActual: '0'.repeat(64), adminEnvuelta: badCred.envuelta, adminPerfil: badCred.envuelta, cuentas: [] },
        })
      ).status,
      401,
    );
    // acceptConfidentiality actualiza usuario en sesión y copia local.
    await sess.acceptConfidentiality(PRIVACY_NOTICE_VERSION);
    assert.equal(sess.user?.confidencialidadVersion, PRIVACY_NOTICE_VERSION);
    // rewrapTeamKey sobre bóveda cerrada no falla; abierta sin keepUid limpia cuentas.
    const closedVault = createPcVault({ storage: memoryStorage(), name: 'v_closed', targets: [] });
    await closedVault.rewrapTeamKey({ teamKeyB64: env.team.encKey });
    await vault.rewrapTeamKey({ teamKeyB64: env.team.encKey });

    // Crear un segundo usuario activo y rotar K: se re-envuelve admin, se re-cifran perfiles y se cierra sesión del otro.
    const u2 = newUserId();
    const p2 = await env.call('preparar', { token: sess.token() || '', body: { id: u2 } });
    const c2 = await credentialsFor({
      password: 'TEMP3-23456',
      teamKeyB64: env.team.encKey,
      uid: u2,
      complemento: p2.body.complemento,
      iterations: 100_000,
    });
    const prof2 = await encryptProfile(await importEncKey(env.team.encKey), u2, {
      nombre: 'Dr. Visitante',
      rut: '12345678-5',
      rol: 'medico',
    });
    await env.call('crear', {
      token: sess.token() || '',
      body: { id: u2, rut: '12.345.678-5', rol: 'medico', admin: false, perfil: prof2, ...c2 },
    });

    const newTeam = await deriveTeamKeys(generatePassphrase(), 1000);
    const rotated = await sess.rotateTeamKey({
      currentPassword: env.admin.password,
      newTeamKeyB64: newTeam.encKey,
      activeUsers: [
        { id: env.admin.uid, nombre: 'Dra. Admin', rut: '17752753-K', rol: 'medico' },
        { id: u2, nombre: 'Dr. Visitante', rut: '12345678-5', rol: 'medico' },
      ],
    });
    assert.equal(rotated.actualizadas, 1);
    assert.equal(rotated.issued.length, 1);
    assert.equal(localStore.loadSyncConfig()?.encKey, newTeam.encKey);

    // El perfil de u2 en el servidor ahora se descifra SOLO con newTeam.encKey (NO con la llave vieja).
    const usersAfter = await env.call('usuarios', { token: sess.token() || '' });
    const u2Server = usersAfter.body.usuarios.find((/** @type {{id: string}} */ x) => x.id === u2);
    const decNew = await decryptProfile(await importEncKey(newTeam.encKey), u2, u2Server.perfil);
    assert.equal(decNew.nombre, 'Dr. Visitante');
    await assert.rejects(async () => decryptProfile(await importEncKey(env.team.encKey), u2, u2Server.perfil));

    // wrapTeamKey / unwrapTeamKey ida y vuelta.
    const dCheck = await deriveAccountSecrets(env.admin.password, 'A'.repeat(22) + '==', 100_000);
    const w = await wrapTeamKey(newTeam.encKey, { envoltura: dCheck.envoltura, complemento: 'cc'.repeat(32), uid: env.admin.uid });
    assert.equal(await unwrapTeamKey(w, { envoltura: dCheck.envoltura, complemento: 'cc'.repeat(32), uid: env.admin.uid }), newTeam.encKey);

    const rows = sessionRows([{ id: 's1', uid: u2, inicio: 1000, ultimo: 2000, exp: 9000, fin: 3000, motivo: 'rotacion_clave' }], {
      userName: () => 'Dr. Visitante',
    });
    assert.equal(rows[0].estado, 'rotación de llave del equipo');
  });
});

describe('M-13: Alertas de anomalías (Art. 14 sexies), topónimos Rapa Nui y k-anonimato', () => {
  test('detectAuditAnomalies detecta recuperación admin, bloqueos, ráfagas de fallos, descargas masivas y lectura acelerada', () => {
    const t0 = Date.parse('2026-12-01T10:00:00Z');
    const eventos = [
      { t: t0, ev: 'usuario.recuperar', obj: 'u_admin' },
      { t: t0 + 1000, ev: 'sesion.bloqueada', u: 'u_1' },
      ...Array.from({ length: 5 }, (_, i) => ({ t: t0 + 2000 + i * 1000, ev: 'sesion.fallida', u: 'u_1' })),
      { t: t0 + 10_000, ev: 'exportar.correspondencia', u: 'u_2', n: 10 },
      { t: t0 + 12_000, ev: 'exportar.nominal', u: 'u_2', n: 80 },
      { t: t0 + 15_000, ev: 'operativo.purgar', u: 'u_admin', n: 12 },
      ...Array.from({ length: 30 }, (_, i) => ({ t: t0 + 20_000 + i * 1000, ev: 'ficha.ver', u: 'u_3', obj: `h_${i}` })),
    ];
    const alerts = detectAuditAnomalies(eventos, { userName: (u) => (u ? `Nombre(${u})` : '') });
    const codes = new Set(alerts.map((a) => a.code));
    for (const c of [
      'recuperar_admin',
      'bloqueos_cuenta',
      'intentos_fallidos',
      'tabla_correspondencia',
      'descarga_masiva',
      'lectura_masiva',
      'operacion_critica',
    ]) {
      assert.ok(codes.has(c), `falta alerta ${c}`);
    }
    assert.equal(alerts[0].severity, 'alta');
    assert.equal(detectAuditAnomalies([]).length, 0);

    // Plurales, usuarios anónimos, ráfaga de 3 exportaciones pequeñas y operaciones de rotación.
    const extra = [
      { t: t0 - 7_200_000, ev: 'sesion.fallida_2fa', u: 'u_x' }, // fuera de la ventana de 1h (ejercita avance de left)
      ...Array.from({ length: 5 }, (_, i) => ({ t: t0 + i * 1000, ev: 'sesion.fallida_2fa', u: 'u_x' })),
      { t: t0 + 100, ev: 'usuario.recuperar' },
      { t: t0 + 200, ev: 'usuario.recuperar' },
      { t: t0 + 300, ev: 'exportar.correspondencia' },
      { t: t0 + 400, ev: 'exportar.correspondencia' },
      { t: t0 + 500, ev: 'sesion.bloqueada' },
      { t: t0 + 600, ev: 'sesion.bloqueada' },
      { t: t0 + 700, ev: 'respaldo.descargar' },
      { t: t0 + 800, ev: 'respaldo.descargar' },
      { t: t0 + 900, ev: 'respaldo.descargar' },
      ...Array.from({ length: 30 }, (_, i) => ({ t: t0 + 1000 + i * 100, ev: 'atencion.ver' })),
      { t: t0 + 5000, ev: 'clave_equipo.rotar' },
      { t: t0 + 6000, ev: 'clave_equipo.rotar' },
    ];
    const alerts2 = detectAuditAnomalies(extra);
    assert.ok(alerts2.some((a) => a.code === 'descarga_masiva' && a.detail.includes('5 exportaciones')));
    assert.ok(alerts2.some((a) => a.code === 'operacion_critica' && a.detail.includes('2 eventos')));
    assert.ok(alerts2.some((a) => a.code === 'recuperar_admin' && a.detail.includes('2 veces')));
    assert.ok(alerts2.some((a) => a.code === 'lectura_masiva' && a.persona === 'Usuario'));
  });

  test('scrubText oculta topónimos locales de Rapa Nui sin alterar hallazgos clínicos', () => {
    const cleaned = scrubText(
      'Paciente residente en Hanga Roa Otai, cerca de Atamu Tekena y Anakena; atendido en Hospital Hanga Roa (Rapa Nui). PIO 15 mmHg OD.',
    );
    assert.equal(cleaned.includes('Hanga Roa'), false);
    assert.equal(cleaned.includes('Atamu Tekena'), false);
    assert.equal(cleaned.includes('Anakena'), false);
    assert.equal(cleaned.includes('Rapa Nui'), false);
    assert.ok(cleaned.includes('[LUGAR]'));
    assert.ok(cleaned.includes('PIO 15 mmHg OD'));
  });

  test('checkKAnonymity advierte grupos pequeños (k < 5) y aprueba grupos >= 5', () => {
    const small = checkKAnonymity([
      { codigo_paciente: 'P-1', edad: '60-64', sexo: 'Femenino' },
      { codigo_paciente: 'P-2', edad: '60-64', sexo: 'Femenino' },
      { codigo_paciente: 'P-3', edad: '70-74', sexo: 'Masculino' },
    ]);
    assert.equal(small.riesgo, true);
    assert.equal(small.kMinimo, 1);
    assert.equal(small.clasesRiesgo, 2);
    assert.equal(small.pacientesEnRiesgo, 3);

    const safe = checkKAnonymity([
      ...Array.from({ length: 5 }, (_, i) => ({ codigo_paciente: `P-A${i}`, edad: '60-64', sexo: 'Femenino' })),
      // Mismo paciente con varias atenciones cuenta como 1 paciente único.
      { codigo_paciente: 'P-A0', edad: '60-64', sexo: 'Femenino' },
    ]);
    assert.equal(safe.riesgo, false);
    assert.equal(safe.kMinimo, 5);
    assert.equal(safe.totalPacientes, 5);
    assert.equal(checkKAnonymity([]).riesgo, false);
  });
});
