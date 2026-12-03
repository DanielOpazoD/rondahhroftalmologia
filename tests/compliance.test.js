import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PDFDocument } from 'pdf-lib';
import { blankRecord, normalizeRecord, voidRecord, isVoidedRecord, activeRecords, findDuplicate } from '../src/core/record.js';
import { isAttended, attentionsOf, patientFromRecord } from '../src/core/patient.js';
import { auditLabel, makeAuditEntry } from '../src/core/audit.js';
import { editPatientData } from '../src/app/attentions.js';
import { buildBackup, packBackup, unpackBackup, parseBackup } from '../src/core/backup.js';
import {
  backupCryptoAvailable,
  backupPasswordProblem,
  isEncryptedBackupBytes,
  encryptBackupBytes,
  decryptBackupBytes,
} from '../src/core/backupCrypto.js';
import {
  filterRecords as oftalmoFilter,
  operativosOf as oftalmoOps,
  computeStats as oftalmoStats,
} from '../src/specialties/oftalmologia/estadistica.js';
import { statsAggregateWorkbook as oftalmoAgg } from '../src/specialties/oftalmologia/reportes.js';
import { buildAttentionPdf as oftalmoPdf } from '../src/specialties/oftalmologia/pdf.js';
import { DEFAULT_PROCS as OFT_PROCS } from '../src/specialties/oftalmologia/config.js';
import { filterRecords as orlFilter, operativosOf as orlOps, computeStats as orlStats } from '../src/specialties/orl/estadistica.js';
import { statsAggregateWorkbook as orlAgg } from '../src/specialties/orl/reportes.js';
import { buildAttentionPdf as orlPdf } from '../src/specialties/orl/pdf.js';
import { DEFAULT_PROCS as ORL_PROCS } from '../src/specialties/orl/config.js';
import { CLIENT_EVENTS, logoutReason } from '../src/sync/accounts/validate.js';
import { EVENT_INFO, sessionRows } from '../src/core/accessLog.js';
import { errorEntry, formatLog } from '../src/core/errlog.js';
import { STORAGE_KEYS, SEALED_KEYS } from '../src/config/catalogs.js';
import { createStore, memoryStorage } from '../src/storage/store.js';
import { sealedStorage, pcKeys } from '../src/storage/sealed.js';
import { createAccountSession } from '../src/sync/accountSession.js';
import { createAccounts } from '../src/sync/accounts.js';
import { createAccountsApi } from '../src/sync/accountsApi.js';
import { memoryBlobStore } from '../src/sync/server.js';
import { deriveTeamKeys, tokenHash } from '../src/sync/crypto.js';
import { serverId } from '../src/sync/client.js';
import { totpAt } from '../src/lib/totp.js';
import { utf8 } from '../src/lib/sha256.js';

const TEMPLATE = new Uint8Array(readFileSync(new URL('../src/specialties/oftalmologia/plantilla.pdf', import.meta.url)));

function sampleAttention(overrides = {}) {
  const base = blankRecord({}, new Date('2026-11-15T12:00:00Z'));
  return normalizeRecord({
    ...base,
    id: 'a_clin1',
    pacienteId: 'p_pac1',
    created: 1000,
    updated: 1000,
    f: {
      ...base.f,
      fecha_atencion: '2026-11-15',
      operativo: 'Ronda Nov',
      paciente_nombre: 'Ana Tepano',
      paciente_rut: '12.345.678-5',
      paciente_fono: '+56987654321',
      paciente_edad: '42',
      paciente_sexo: 'F',
      motivo_consulta: 'Control visual',
      ...(overrides.f || {}),
    },
    checks: { diagnostico_miopia: true, ...(overrides.checks || {}) },
    ...overrides,
  });
}

describe('M-01: anulación lógica auditable de atenciones clínicas', () => {
  test('voidRecord exige motivo >= 4 caracteres, sella metadatos y mantiene trazabilidad', () => {
    const rec = sampleAttention();
    assert.throws(() => voidRecord(rec, { motivo: 'abc' }), /al menos 4 caracteres/);
    const at = Date.UTC(2026, 10, 15, 18, 30);
    const v = voidRecord(rec, { motivo: 'Paciente equivocado', autor: 'Dra. Ana', autorId: 'u1', at });
    assert.equal(isVoidedRecord(v), true);
    assert.equal(isVoidedRecord(rec), false);
    assert.equal(v.f.anulada_motivo, 'Paciente equivocado');
    assert.equal(v.f.anulada_por, 'Dra. Ana');
    assert.equal(v.f.anulada_por_id, 'u1');
    assert.equal(v.f.anulada_en, new Date(at).toISOString());
    assert.ok(v.updated > rec.updated);
    assert.equal(v.ft['f.anulada_motivo'], v.updated);

    // Bitácora: etiquetas legibles y entrada tipo 'anulada'.
    assert.equal(auditLabel('f.anulada_motivo'), 'Motivo de anulación');
    assert.equal(auditLabel('f.anulada_en'), 'Anulada el');
    const entry = makeAuditEntry({ tipo: 'anulada', before: rec, after: v, at, equipo: 'Box 1', equipoId: 'pc1', autor: 'Dra. Ana' });
    assert.equal(entry.tipo, 'anulada');
    assert.ok(entry.cambios.some((c) => c.c === 'f.anulada_motivo' && c.d === 'Paciente equivocado'));
  });

  test('atenciones anuladas se excluyen de duplicados, listas activas, estadística, edición masiva y marcan PDF', async () => {
    const active = sampleAttention({ id: 'a_ok', f: { fecha_atencion: '2026-11-16', operativo: 'Op Activo' } });
    const voided = voidRecord(sampleAttention({ id: 'a_void', f: { fecha_atencion: '2026-11-15', operativo: 'Op Anulado' } }), {
      motivo: 'Registro duplicado',
      at: 2000,
    });
    const all = [active, voided];
    assert.deepEqual(
      activeRecords(all).map((r) => r.id),
      ['a_ok'],
    );
    assert.equal(findDuplicate(sampleAttention({ id: null, f: { fecha_atencion: '2026-11-15' } }), all), undefined);
    assert.deepEqual(
      attentionsOf(all, 'p_pac1').map((r) => r.id),
      ['a_ok'],
    );
    assert.equal(attentionsOf(all, 'p_pac1', { includeVoided: true }).length, 2);

    // Estadística de oftalmología y ORL excluyen anuladas.
    assert.equal(oftalmoFilter(all).length, 1);
    assert.deepEqual(oftalmoOps(all), ['Op Activo']);
    assert.equal(oftalmoStats(all, OFT_PROCS).n, 1);
    assert.equal(orlFilter(all).length, 1);
    assert.deepEqual(orlOps(all), ['Op Activo']);
    assert.equal(orlStats(all, ORL_PROCS).n, 1);

    // Metadatos de anulación no convierten un preingreso vacío en atención clínica.
    const pre = normalizeRecord({
      ...blankRecord(),
      id: 'a_pre',
      f: { fecha_atencion: '2026-11-15', paciente_nombre: 'Pre Solo', anulada_en: '2026-11-15T12:00:00.000Z', anulada_motivo: 'Error' },
    });
    assert.equal(isAttended(pre), false);

    // Editar datos del paciente no altera atenciones anuladas (inmutabilidad).
    const pat = patientFromRecord(active, 1000);
    const edited = editPatientData({ patient: pat, fields: { paciente_fono: '+56911112222' }, records: all, now: 3000 });
    assert.deepEqual(
      edited.records.map((x) => x.after.id),
      ['a_ok'],
    );

    // PDFs (oftalmología y ORL) llevan título [ANULADA].
    const pOft = await oftalmoPdf(TEMPLATE, voided, OFT_PROCS);
    const docOft = await PDFDocument.load(pOft.bytes);
    assert.match(docOft.getTitle() || '', /^\[ANULADA\]/);
    const pOrl = await orlPdf(new Uint8Array(), voided, ORL_PROCS);
    const docOrl = await PDFDocument.load(pOrl.bytes);
    assert.match(docOrl.getTitle() || '', /^\[ANULADA\]/);
  });
});

describe('M-02: respaldos cifrados AES-256-GCM y Excel agregado sin datos nominales', () => {
  test('cifra y descifra respaldos JSON y ZIP, y rechaza clave errónea o manipulación', async () => {
    assert.equal(backupCryptoAvailable(), true);
    assert.match(backupPasswordProblem('corta'), /8 caracteres/);
    assert.equal(backupPasswordProblem('ClaveRespaldo#2026'), null);

    const rec = sampleAttention();
    const bk = buildBackup({ records: [rec], procs: OFT_PROCS });
    const rawJson = utf8(JSON.stringify(bk));
    assert.equal(isEncryptedBackupBytes(rawJson), false);

    const encJson = await encryptBackupBytes(rawJson, { contentKind: 'json', password: 'ClaveRespaldo#2026', iterations: 10_000 });
    assert.equal(encJson.includes('Ana Tepano'), false, 'sin nombres en claro');
    assert.equal(encJson.includes('12.345.678-5'), false, 'sin RUT en claro');
    const encBytes = utf8(encJson);
    assert.equal(isEncryptedBackupBytes(encBytes), true);

    const dec = await decryptBackupBytes(encBytes, 'ClaveRespaldo#2026');
    assert.equal(dec.contentKind, 'json');
    assert.equal(parseBackup(unpackBackup(dec.bytes).text).records[0].f.paciente_nombre, 'Ana Tepano');

    // Con adjuntos (ZIP).
    const zipBytes = packBackup(bk, new Map([['adj1', utf8('contenido binario')]]));
    assert.equal(isEncryptedBackupBytes(zipBytes), false);
    const encZip = utf8(await encryptBackupBytes(zipBytes, { contentKind: 'zip', password: 'ClaveRespaldo#2026', iterations: 10_000 }));
    const decZip = await decryptBackupBytes(encZip, 'ClaveRespaldo#2026');
    assert.equal(decZip.contentKind, 'zip');
    assert.equal(new TextDecoder().decode(unpackBackup(decZip.bytes).contents.get('adj1')), 'contenido binario');

    // Clave errónea, contenido alterado y AAD alterado fallan.
    await assert.rejects(decryptBackupBytes(encBytes, 'OtraClave#9999'), /clave incorrecta/);
    const env = JSON.parse(encJson);
    env.contenido = 'zip'; // rompe AAD
    await assert.rejects(decryptBackupBytes(utf8(JSON.stringify(env)), 'ClaveRespaldo#2026'), /clave incorrecta|alterado/);
    env.kdf.iter = 5;
    await assert.rejects(decryptBackupBytes(utf8(JSON.stringify(env)), 'ClaveRespaldo#2026'), /dañado|compatible/);
    env.app = 'otra-app';
    await assert.rejects(decryptBackupBytes(utf8(JSON.stringify(env)), 'ClaveRespaldo#2026'), /otra aplicación/);
  });

  test('statsAggregateWorkbook (oftalmología y ORL) no contiene hojas nominales ni identificadores de pacientes', () => {
    const rec = sampleAttention();
    const oftSheets = oftalmoAgg([rec], OFT_PROCS);
    assert.deepEqual(
      oftSheets.map((s) => s.name),
      ['Resumen', 'Por día', 'Edad y sexo'],
    );
    const oftDump = JSON.stringify(oftSheets);
    for (const pii of ['Ana Tepano', '12.345.678-5', '987654321']) assert.equal(oftDump.includes(pii), false, pii);

    const orlSheets = orlAgg([rec], ORL_PROCS);
    assert.deepEqual(
      orlSheets.map((s) => s.name),
      ['Resumen'],
    );
    const orlDump = JSON.stringify(orlSheets);
    for (const pii of ['Ana Tepano', '12.345.678-5', '987654321']) assert.equal(orlDump.includes(pii), false, pii);
  });
});

describe('M-04 y M-05: auditoría ampliada, log de errores cifrado/sanitizado y cierre de sesión con bloqueo', () => {
  test('nuevos eventos de auditoría están validados y tienen texto en accessLog; motivo bloqueo reconocido', () => {
    for (const ev of [
      'atencion.anular',
      'atencion.eliminar',
      'paciente.crear',
      'paciente.editar',
      'paciente.unir',
      'paciente.eliminar',
      'formulario.ges',
      'formulario.ipd',
      'formulario.receta',
      'exportar.nominal',
      'auditoria.exportar',
    ]) {
      assert.ok(CLIENT_EVENTS.includes(ev), `falta en CLIENT_EVENTS: ${ev}`);
      assert.ok(EVENT_INFO[ev]?.label, `falta en EVENT_INFO: ${ev}`);
    }
    assert.equal(logoutReason('bloqueo'), 'bloqueo');
    const [row] = sessionRows([{ id: 's1', uid: 'u1', inicio: 1000, ultimo: 2000, exp: 9000, fin: 2000, motivo: 'bloqueo' }], {
      userName: () => 'Dra. Ana',
    });
    assert.equal(row.estado, 'bloqueó la pantalla');
  });

  test('errlog sanitiza RUT, correos, teléfonos y tokens; oft_errores_v1 está en SEALED_KEYS y cola offline guarda hasta 5000', async () => {
    assert.ok(SEALED_KEYS.includes(STORAGE_KEYS.errors));
    const e = errorEntry(
      'sync',
      new Error('Fallo RUT 17.752.753-K (12345678-5) correo ana@hhr.cl fono +56 9 8765 4321 Bearer abc.def.ghi s1.aaaaaaaaa.bbbbbbbbb'),
      1000,
      '2.42.0',
    );
    for (const sensitive of ['17.752.753-K', '12345678-5', 'ana@hhr.cl', '8765 4321', 'abc.def.ghi', 'aaaaaaaaa']) {
      assert.equal(e.msg.includes(sensitive), false, `no debe quedar: ${sensitive}`);
    }
    const formatted = formatLog([{ at: 1000, where: 'test', msg: 'RUT heredado 17.752.753-K' }]);
    assert.equal(formatted.includes('17.752.753-K'), false);

    // sealedStorage cifra oft_errores_v1 en localStorage.
    const raw = memoryStorage();
    const sealed = sealedStorage(raw, SEALED_KEYS);
    await sealed.open(await pcKeys(crypto.getRandomValues(new Uint8Array(32))));
    let flushedStorage = false;
    const store = createStore(
      sealed.storage,
      { flush: async () => {} },
      { flushStorage: async () => ((flushedStorage = true), await sealed.flush()) },
    );
    store.saveErrors([e]);
    await store.flush();
    assert.equal(flushedStorage, true);
    assert.ok(raw.getItem(STORAGE_KEYS.errors).startsWith('enc1:'));

    // Cola offline de auditoría acepta hasta 5000 eventos (antes 500).
    const many = Array.from({ length: 1200 }, (_, i) => ({ ev: 'ficha.ver', obj: 'h_' + i, at: 1000 + i }));
    store.saveAccountEvents(many);
    assert.equal(store.loadAccountEvents().length, 1200);
  });

  test('eventos paciente.* usan ID opaco h_... y logout("bloqueo") envía eventos pendientes antes de revocar el token', async () => {
    const keys = await deriveTeamKeys('K7QM3-XRT9P-ZAWD4-N8F2C');
    const clock = { t: Date.UTC(2026, 10, 15, 12) };
    const blobs = memoryBlobStore();
    const accounts = createAccounts({ store: blobs, secret: tokenHash(keys.token), now: () => clock.t });
    const raw = memoryStorage();
    const store = createStore(raw, { flush: async () => {} });
    let tab = null;
    const api = createAccountsApi({ fetchFn: (url, init) => accounts.handler(new Request(`https://x${url}`, init)) });
    const session = createAccountSession({
      api,
      store,
      session: { get: () => tab, set: (v) => (tab = v) },
      now: () => clock.t,
      iterations: 100_000,
    });
    store.saveSyncConfig({ encKey: keys.encKey, token: keys.token });
    const { tempPassword } = await session.activate({ rut: '17.752.753-K', nombre: 'Dra. Admin', rol: 'medico' });
    await session.login('17.752.753-K', tempPassword);
    await session.changePassword('Ojo#2026');
    const { secreto } = await session.start2faSetup();
    await session.confirm2faSetup(totpAt(secreto, clock.t));

    // Evento paciente.crear debe anonimizar p_... a h_...
    session.event('paciente.crear', 'p_sensible123');
    session.event('sesion.bloqueo');
    const queued = store.loadAccountEvents();
    assert.equal(queued[0].obj, serverId(keys.encKey, 'p_sensible123'));
    assert.ok(queued[0].obj.startsWith('h_'));

    // Al hacer logout('bloqueo'), los eventos pendientes se envían ANTES de invalidar la sesión.
    await session.logout('bloqueo');
    assert.equal(store.loadAccountEvents().length, 0, 'la cola se vació al servidor antes de salir');
    assert.equal(tab, null);

    // Reingresa y verifica que el servidor registró paciente.crear, sesion.bloqueo y sesion.fin con motivo bloqueo.
    clock.t += 30_000;
    await session.login('17.752.753-K', 'Ojo#2026');
    await session.verify2fa(totpAt(secreto, clock.t));
    const aud = await api.auditoria(session.token(), clock.t - 3600_000, clock.t + 3600_000);
    assert.ok(aud.eventos.some((e) => e.ev === 'paciente.crear' && e.obj === serverId(keys.encKey, 'p_sensible123')));
    assert.ok(aud.eventos.some((e) => e.ev === 'sesion.bloqueo'));
    assert.ok(aud.sesiones.some((s) => s.motivo === 'bloqueo'));
  });
});
