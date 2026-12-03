import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { blankRecord, normalizeRecord, validateRecord, voidRecord } from '../src/core/record.js';
import { isClosedRecord, isInEloisa, isImmutableRecord } from '../src/core/fields.js';
import {
  closeRecord,
  addAddendum,
  recordAddenda,
  formatAddendaLines,
  markEloisa,
  purgeCandidates,
  buildPurgeCertificate,
} from '../src/core/lifecycle.js';
import { isAttended, patientFromRecord, patientDs41Parts } from '../src/core/patient.js';
import { makeMedico } from '../src/core/catalog.js';
import { auditLabel, shortValue, makeAuditEntry } from '../src/core/audit.js';
import { hospitalDateTime, isTimeHm } from '../src/core/format.js';
import { gesDefaults } from '../src/core/ges.js';
import { ipdDefaults } from '../src/core/ipd.js';
import { CONSENT_FIELDS, CONSENT_STATES, needsConsentWarning, consentStateLabel, consentLines } from '../src/core/consent.js';
import { packPatientDossier } from '../src/core/patientDossier.js';
import { findLeaks } from '../src/core/pseudonym.js';
import { buildNote as oftalmoNote } from '../src/specialties/oftalmologia/nota.js';
import { buildAttentionPdf as oftalmoPdf } from '../src/specialties/oftalmologia/pdf.js';
import { anonymizeRecords as oftalmoAnon } from '../src/specialties/oftalmologia/seudonimizacion.js';
import { DEFAULT_PROCS as OFT_PROCS } from '../src/specialties/oftalmologia/config.js';
import { buildNote as orlNote } from '../src/specialties/orl/nota.js';
import { buildAttentionPdf as orlPdf } from '../src/specialties/orl/pdf.js';
import { anonymizeRecords as orlAnon } from '../src/specialties/orl/seudonimizacion.js';
import { DEFAULT_PROCS as ORL_PROCS } from '../src/specialties/orl/config.js';
import { loginState } from '../src/core/accounts.js';
import { CLIENT_EVENTS, newAccountData, accountChanges } from '../src/sync/accounts/validate.js';
import { EVENT_INFO, sessionRows } from '../src/core/accessLog.js';
import { createAccounts } from '../src/sync/accounts.js';
import { createAccountsApi } from '../src/sync/accountsApi.js';
import { createAccountSession } from '../src/sync/accountSession.js';
import { createStore, memoryStorage } from '../src/storage/store.js';
import { memoryBlobStore } from '../src/sync/server.js';
import { deriveTeamKeys, tokenHash } from '../src/sync/crypto.js';
import { credentialsFor, encryptProfile } from '../src/sync/accountCrypto.js';
import { totpAt } from '../src/lib/totp.js';
import { readZip } from '../src/lib/zip.js';
import { sha256, toHex } from '../src/lib/sha256.js';

const TEMPLATE = new Uint8Array(readFileSync(new URL('../src/specialties/oftalmologia/plantilla.pdf', import.meta.url)));

function attendedRecord(overrides = {}) {
  const base = blankRecord({}, new Date('2026-11-15T12:00:00Z'));
  return normalizeRecord({
    ...base,
    id: 'a_f1_01',
    pacienteId: 'p_f1_01',
    created: 1000,
    updated: 1000,
    f: {
      ...base.f,
      fecha_atencion: '2026-11-15',
      operativo: 'Ronda Nov 2026',
      paciente_nombre: 'Ana Tepano Pakarati',
      paciente_rut: '12.345.678-5',
      paciente_fono: '+56987654321',
      paciente_edad: '42',
      paciente_sexo: 'F',
      motivo_consulta: 'Control visual',
      medico_nombre: 'Dra. Carla Soto',
      medico_rut: '11.111.111-1',
      ...(overrides.f || {}),
    },
    checks: { diagnostico_miopia: true, ...(overrides.checks || {}) },
    ...overrides,
  });
}

describe('M-06: cierre clínico, adendas fechadas, conciliación Eloísa y purga controlada', () => {
  test('closeRecord, addAddendum y markEloisa cumplen invariantes y reflejan cambios en nota, PDF y bitácora', async () => {
    const pre = normalizeRecord({ ...blankRecord(), id: 'a_pre', f: { fecha_atencion: '2026-11-15', paciente_nombre: 'Solo Pre' } });
    assert.throws(() => closeRecord(pre, { at: 2000 }), /preingreso/);
    assert.throws(() => markEloisa(pre, { at: 2000 }), /datos clínicos/);

    const rec = attendedRecord();
    const closed = closeRecord(rec, { autor: 'Dra. Carla Soto', autorId: 'u_doc', at: Date.UTC(2026, 10, 15, 19, 0) });
    assert.equal(isClosedRecord(closed), true);
    assert.equal(isImmutableRecord(closed), true);
    assert.equal(isInEloisa(closed), false);
    assert.throws(() => closeRecord(closed, { at: 3000 }), /ya está cerrada/);

    assert.throws(() => addAddendum(closed, { texto: 'abc', at: 3000 }), /al menos 4 caracteres/);
    const withAdd1 = addAddendum(closed, {
      texto: 'Se adjunta informe complementario de campo visual.',
      autor: 'Dra. Carla Soto',
      autorId: 'u_doc',
      at: Date.UTC(2026, 10, 15, 19, 15),
      rand: () => 0.1234,
    });
    const withAdd2 = addAddendum(withAdd1, {
      texto: 'Paciente retira orden de lentes conforme.',
      autor: 'Enf. Kava',
      at: Date.UTC(2026, 10, 15, 19, 30),
      rand: () => 0.5678,
    });
    const list = recordAddenda(withAdd2);
    assert.equal(list.length, 2);
    assert.equal(list[0].texto, 'Se adjunta informe complementario de campo visual.');
    assert.equal(list[1].autor, 'Enf. Kava');
    // Adendas corruptas se ignoran sin fallar.
    assert.equal(recordAddenda({ f: { adenda_bad: 'no-json', adenda_empty: '{"texto":""}' } }).length, 0);

    const reconciled = markEloisa(withAdd2, {
      folio: 'EPI-2026-441',
      autor: 'Adm. Moana',
      autorId: 'u_adm',
      at: Date.UTC(2026, 10, 16, 14, 0),
    });
    assert.equal(isInEloisa(reconciled), true);
    assert.equal(reconciled.f.eloisa_folio, 'EPI-2026-441');
    const firstEloisaAt = reconciled.f.eloisa_en;
    const updatedFolio = markEloisa(reconciled, { folio: 'EPI-2026-442', at: Date.UTC(2026, 10, 16, 15, 0) });
    assert.equal(updatedFolio.f.eloisa_en, firstEloisaAt, 'conserva timestamp inicial de volcado');
    assert.equal(updatedFolio.f.eloisa_folio, 'EPI-2026-442');

    // No se pueden cerrar/adendar/conciliar atenciones anuladas.
    const voided = voidRecord(rec, { motivo: 'Error de paciente', at: 5000 });
    assert.throws(() => closeRecord(voided), /anulada/);
    assert.throws(() => addAddendum(voided, { texto: 'Adenda inválida' }), /anulada/);
    assert.throws(() => markEloisa(voided), /anulada/);

    // Bitácora: etiquetas y shortValue legible para adendas JSON.
    const addKey = Object.keys(withAdd1.f).find((k) => k.startsWith('adenda_'));
    assert.equal(auditLabel('f.' + addKey), 'Adenda clínica');
    assert.equal(auditLabel('f.cerrada_en'), 'Cerrada el');
    assert.equal(auditLabel('f.eloisa_folio'), 'Folio / episodio Eloísa');
    assert.match(shortValue(withAdd1.f[addKey], 60), /campo visual/);
    assert.equal(shortValue('{"at":malformed', 40), '{"at":malformed');
    const entry = makeAuditEntry({ tipo: 'adenda', before: closed, after: withAdd1, at: 4000, equipo: 'Box 1', equipoId: 'pc1' });
    assert.equal(entry.tipo, 'adenda');

    // Nota y PDF en ambas especialidades incluyen las adendas.
    assert.ok(formatAddendaLines(reconciled).length === 2);
    assert.match(oftalmoNote(reconciled, OFT_PROCS), /ADENDAS CLÍNICAS:[\s\S]*campo visual/);
    assert.match(orlNote(reconciled, ORL_PROCS), /ADENDAS CLÍNICAS:[\s\S]*campo visual/);
    const pdfOft = await oftalmoPdf(TEMPLATE, reconciled, OFT_PROCS);
    assert.ok(pdfOft.overflow.includes('Adendas clínicas'));
    assert.ok(pdfOft.pages >= 2);
    const pdfOrl = await orlPdf(new Uint8Array(), reconciled, ORL_PROCS);
    assert.ok(pdfOrl.bytes.length > 500);
  });

  test('purgeCandidates nunca incluye pendientes ni anuladas, y buildPurgeCertificate genera SHA-256 verificable y minimizado', () => {
    const oldEloisa = markEloisa(attendedRecord({ id: 'a_old', f: { operativo: 'Ronda A', fecha_atencion: '2026-08-01' } }), {
      folio: 'EPI-100',
      at: Date.UTC(2026, 7, 10, 12, 0),
    });
    const recentEloisa = markEloisa(attendedRecord({ id: 'a_new', f: { operativo: 'Ronda A', fecha_atencion: '2026-11-10' } }), {
      folio: 'EPI-200',
      at: Date.UTC(2026, 10, 12, 12, 0),
    });
    const pending = attendedRecord({ id: 'a_pend', f: { operativo: 'Ronda A', fecha_atencion: '2026-07-01' } });
    const voided = voidRecord(attendedRecord({ id: 'a_void', f: { operativo: 'Ronda A' } }), { motivo: 'Duplicada', at: 2000 });
    const otherOp = markEloisa(attendedRecord({ id: 'a_other', f: { operativo: 'Ronda B', fecha_atencion: '2026-08-01' } }), {
      at: Date.UTC(2026, 7, 10, 12, 0),
    });

    const now = new Date('2026-11-20T12:00:00Z');
    const res = purgeCandidates([oldEloisa, recentEloisa, pending, voided, otherOp], { operativo: 'Ronda A', minAgeDays: 60, now });
    assert.deepEqual(
      res.eligible.map((r) => r.id),
      ['a_old'],
    );
    assert.deepEqual(
      res.skippedRecent.map((r) => r.id),
      ['a_new'],
    );
    assert.deepEqual(
      res.skippedPending.map((r) => r.id),
      ['a_pend'],
    );
    assert.deepEqual(
      res.skippedVoided.map((r) => r.id),
      ['a_void'],
    );

    const cert = buildPurgeCertificate({
      records: res.eligible,
      operativo: 'Ronda A',
      minAgeDays: 60,
      autor: 'Dr. Admin',
      autorId: 'u_admin',
      equipo: 'Box 1',
      now,
    });
    assert.match(cert.fileName, /^acta_purga_Ronda_A_2026-11-20\.txt$/);
    assert.match(cert.text, /a_old/);
    assert.match(cert.text, /EPI-100/);
    assert.doesNotMatch(cert.text, /Ana Tepano/, 'minimización: sin nombres de pacientes');
    assert.doesNotMatch(cert.text, /12\.345\.678-5/, 'minimización: sin RUT de pacientes');
    const [body] = cert.text.split('\nSHA-256 (integridad del cuerpo): ');
    assert.equal(toHex(sha256(body)), cert.sha256);

    assert.ok(CLIENT_EVENTS.includes('atencion.cerrar'));
    assert.ok(CLIENT_EVENTS.includes('atencion.adenda'));
    assert.ok(CLIENT_EVENTS.includes('atencion.eloisa'));
    assert.ok(CLIENT_EVENTS.includes('operativo.purgar'));
    assert.ok(EVENT_INFO['operativo.purgar']);
  });
});

describe('M-07: DS N° 41/2012, nombre social Ley 21.120, pertinencia Rapa Nui, RNPI y hora clínica', () => {
  test('campos DS 41 y pertinencia cultural no marcan preingreso como atendido, prellenan GES/IPD y se muestran en nota/PDF', async () => {
    const pre = normalizeRecord({
      ...blankRecord({ n: 'Dra. Carla Soto', r: '11.111.111-1', rnpi: '98765', esp: 'Oftalmología' }),
      f: {
        fecha_atencion: '2026-11-15',
        hora_atencion: '10:35',
        paciente_nombre: 'Juan Pérez',
        paciente_nombre_social: 'Mahu',
        paciente_doc_tipo: 'pasaporte',
        paciente_rut: 'P-994411',
        paciente_prevision: 'fonasa',
        paciente_direccion: 'Atamu Tekena 120',
        paciente_correo: 'mahu@example.cl',
        paciente_ocupacion: 'Artesano',
        paciente_contacto_emergencia: 'Tía María +56922223333',
        paciente_pueblo_originario: 'rapa_nui',
        paciente_interprete: 'si',
        medico_rnpi: '98765',
        medico_especialidad: 'Oftalmología',
      },
    });
    assert.equal(isAttended(pre), false, 'DS 41, hora y RNPI no cuentan como acto clínico');
    // Pasaporte no dispara advertencia de dígito verificador de RUT.
    const val = validateRecord(pre, new Date('2026-11-15T15:00:00Z'));
    assert.equal(val.fields.paciente_rut, undefined);
    // Hora inválida sí advierte.
    const badTime = validateRecord({ ...pre, f: { ...pre.f, hora_atencion: '99:99' } }, new Date('2026-11-15T15:00:00Z'));
    assert.ok(badTime.fields.hora_atencion);
    assert.equal(isTimeHm('09:45'), true);
    assert.equal(isTimeHm('25:00'), false);
    assert.match(hospitalDateTime(new Date('2026-11-15T15:00:00Z')).hora, /^\d{2}:\d{2}$/);

    // Perfil profesional guarda RNPI y especialidad.
    const med = makeMedico({ nombre: 'Dra. Carla Soto', rut: '11.111.111-1', rnpi: '98765', especialidad: 'Oftalmología' }, 1000);
    assert.equal(med.rnpi, '98765');
    assert.equal(med.especialidad, 'Oftalmología');

    // GES e IPD prellenan campos DS 41.
    const ges = gesDefaults(pre);
    assert.equal(ges.paciente_social, 'Mahu');
    assert.equal(ges.paciente_direccion, 'Atamu Tekena 120');
    assert.equal(ges.paciente_correo, 'mahu@example.cl');
    assert.equal(ges.prevision, 'fonasa');
    const ipd = ipdDefaults(pre);
    assert.equal(ipd.especialidad, 'Oftalmología');

    // patientDs41Parts, Nota y PDF (oftalmología y ORL).
    const parts = patientDs41Parts(pre.f);
    assert.ok(parts.includes('Nombre social: Mahu'));
    assert.ok(parts.includes('Pueblo originario: Rapa Nui'));
    assert.ok(parts.includes('Requiere intérprete intercultural'));

    const full = attendedRecord({
      f: { ...pre.f, medico_nombre: 'Dra. Carla Soto', medico_rut: '11.111.111-1', paciente_doc_tipo: '', paciente_rut: '12.345.678-5' },
    });
    const nOft = oftalmoNote(full, OFT_PROCS);
    assert.match(nOft, /10:35 \(hora Rapa Nui\)/);
    assert.match(nOft, /Nombre social: Mahu/);
    assert.match(nOft, /Pueblo originario: Rapa Nui/);
    assert.match(nOft, /RNPI 98765 – Oftalmología/);
    const nOrl = orlNote(full, ORL_PROCS);
    assert.match(nOrl, /10:35 \(hora Rapa Nui\)/);
    assert.match(nOrl, /RNPI 98765 – Oftalmología/);

    const pOft = await oftalmoPdf(TEMPLATE, full, OFT_PROCS);
    assert.ok(pOft.overflow.some((s) => s.includes('DS 41')));
    const pOrl = await orlPdf(new Uint8Array(), full, ORL_PROCS);
    assert.ok(pOrl.bytes.length > 500);
  });

  test('seudonimización y findLeaks protegen nombre social, correo, teléfono de emergencia y representante', () => {
    const rec = attendedRecord({
      f: {
        paciente_nombre_social: 'Aroha',
        paciente_correo: 'aroha@isla.cl',
        paciente_contacto_emergencia: 'Hermano 988776655',
        consentimiento_representante: 'Matías Huki',
        motivo_consulta: 'Acude Aroha acompañada por Matías Huki, escribir a aroha@isla.cl o llamar al 988776655.',
      },
    });
    const resOft = oftalmoAnon([rec], OFT_PROCS, { secret: 'a'.repeat(64) });
    const outOft = JSON.stringify(resOft.registros);
    assert.equal(outOft.includes('Aroha'), false);
    assert.equal(outOft.includes('Huki'), false);
    assert.equal(outOft.includes('aroha@isla.cl'), false);
    assert.equal(findLeaks(outOft, [rec]).length, 0);

    const resOrl = orlAnon([rec], ORL_PROCS, { secret: 'a'.repeat(64) });
    assert.equal(findLeaks(JSON.stringify(resOrl.registros), [rec]).length, 0);

    // Si alguien filtrara manualmente alguno de estos PII, findLeaks lo detecta.
    const leaks = findLeaks('texto con Aroha, Matías Huki, aroha@isla.cl y 988776655', [rec]);
    assert.ok(leaks.some((l) => l.tipo === 'Nombre'));
    assert.ok(leaks.some((l) => l.tipo === 'Correo'));
    assert.ok(leaks.some((l) => l.tipo === 'Teléfono'));
  });
});

describe('M-08: consentimiento y rechazo informado (Ley 20.584 Arts. 14–16)', () => {
  test('alerta ante procedimientos con riesgo sin registro, y refleja otorgamiento/rechazo en nota y PDF', async () => {
    assert.equal(CONSENT_FIELDS.length, 5);
    assert.equal(CONSENT_STATES.length, 4);

    const laserRec = attendedRecord({
      proc: { laser: { eye: 'OD' } },
      f: { plan: 'Fotocoagulación láser OD' },
    });
    const warnMsg = needsConsentWarning(laserRec, OFT_PROCS);
    assert.match(warnMsg, /Procedimiento con riesgo/);
    assert.match(warnMsg, /Ley 20\.584/);
    const v1 = validateRecord(laserRec, new Date('2026-11-15T15:00:00Z'));
    assert.ok(v1.fields.consentimiento_estado);

    // También detecta mención de riesgo en plan aunque no haya proc marcado.
    const planRisk = attendedRecord({ f: { plan: 'Indica inyección intravítrea anti-VEGF OI' } });
    assert.match(needsConsentWarning(planRisk, OFT_PROCS), /intravítrea/i);

    // Sin riesgo ni consentimiento: consentLines vacío y sin alerta.
    const normal = attendedRecord();
    assert.equal(needsConsentWarning(normal, OFT_PROCS), '');
    assert.deepEqual(consentLines(normal), []);

    // Al registrar rechazo informado desaparece la advertencia y aparece en nota y PDF.
    const refused = attendedRecord({
      proc: { laser: { eye: 'OD' } },
      f: {
        consentimiento_estado: 'rechazado',
        consentimiento_procedimiento: 'Fotocoagulación láser OD',
        consentimiento_fecha: '2026-11-15',
        consentimiento_representante: 'Hija Ana',
        consentimiento_obs: 'Paciente prefiere diferir tras explicación de riesgos.',
      },
    });
    assert.equal(needsConsentWarning(refused, OFT_PROCS), '');
    assert.equal(consentStateLabel('rechazado'), 'Rechazado (rechazo informado)');
    assert.equal(validateRecord(refused, new Date('2026-11-15T15:00:00Z')).fields.consentimiento_estado, undefined);
    // Fecha de consentimiento inválida advierte.
    assert.ok(
      validateRecord({ ...refused, f: { ...refused.f, consentimiento_fecha: 'no-fecha' } }, new Date('2026-11-15T15:00:00Z')).fields
        .consentimiento_fecha,
    );

    assert.match(oftalmoNote(refused, OFT_PROCS), /CONSENTIMIENTO INFORMADO:[\s\S]*Rechazado/);
    assert.match(orlNote(refused, ORL_PROCS), /CONSENTIMIENTO INFORMADO:[\s\S]*Rechazado/);
    const pOft = await oftalmoPdf(TEMPLATE, refused, OFT_PROCS);
    assert.ok(pOft.overflow.some((s) => s.includes('Consentimiento informado')));
    const pOrl = await orlPdf(new Uint8Array(), refused, ORL_PROCS);
    assert.ok(pOrl.bytes.length > 500);
  });
});

describe('M-09: expediente íntegro del paciente y vencimiento de cuentas de ronda', () => {
  test('packPatientDossier genera ZIP con carátula, JSON portable, PDFs (incluidas anuladas) y adjuntos', async () => {
    const rec1 = markEloisa(closeRecord(attendedRecord({ id: 'a_1' }), { autor: 'Dra. Carla', at: 2000 }), {
      folio: 'EPI-10',
      at: 3000,
    });
    const rec2 = voidRecord(attendedRecord({ id: 'a_2', f: { fecha_atencion: '2026-11-10' } }), { motivo: 'Error', at: 4000 });
    const patient = patientFromRecord(rec1, 1000);
    const pdf1 = await oftalmoPdf(TEMPLATE, rec1, OFT_PROCS);
    const pdf2 = await oftalmoPdf(TEMPLATE, rec2, OFT_PROCS);
    const attMeta = [
      {
        id: 'att1',
        atencionId: 'a_1',
        nombre: 'oct_od.png',
        tipo: 'image/png',
        tamano: 4,
        sha256: '0'.repeat(64),
        partes: 1,
        created: 1,
        updated: 1,
      },
      {
        id: 'att2',
        atencionId: 'a_1',
        nombre: 'faltante.pdf',
        tipo: 'application/pdf',
        tamano: 10,
        sha256: '1'.repeat(64),
        partes: 1,
        created: 1,
        updated: 1,
      },
    ];
    const pack = packPatientDossier({
      patient,
      records: [rec1, rec2],
      pdfs: [
        { name: 'atencion.pdf', bytes: pdf1.bytes },
        { name: 'atencion.pdf', bytes: pdf2.bytes }, // prueba deduplicación de nombre
      ],
      auditDocs: [{ id: 'b_a_1', atencionId: 'a_1', updated: 3000, entries: [] }],
      attachments: attMeta,
      attachmentBytes: new Map([['att1', new Uint8Array([1, 2, 3, 4])]]),
      now: new Date('2026-11-20T12:00:00Z'),
    });
    assert.equal(pack.fileName, 'expediente_12345678-5_2026-11-20.zip');
    assert.equal(pack.includedAttachments, 1);
    assert.equal(pack.missingAttachments, 1);
    const entries = readZip(pack.bytes);
    assert.ok(entries.has('00_indice_expediente.txt'));
    assert.ok(entries.has('01_expediente_portable.json'));
    assert.ok(entries.has('atenciones/atencion.pdf'));
    assert.ok(entries.has('atenciones/atencion_2.pdf'));
    assert.ok(entries.has('adjuntos/a_1_oct_od.png'));
    const indexTxt = new TextDecoder().decode(entries.get('00_indice_expediente.txt'));
    assert.match(indexTxt, /Ley N° 20\.584 Art\. 13/);
    assert.match(indexTxt, /ANULADA: Error/);
    assert.match(indexTxt, /EN ELOÍSA \(folio EPI-10\)/);
    const portable = JSON.parse(new TextDecoder().decode(entries.get('01_expediente_portable.json')));
    assert.equal(portable.esquema, 'hhr-expediente-paciente-v1');
    assert.equal(portable.atenciones.length, 2);
    assert.equal(portable.adjuntos.length, 2);

    // Paciente sin atenciones también genera carátula limpia.
    const emptyPack = packPatientDossier({ patient, records: [], now: new Date('2026-11-20T12:00:00Z') });
    const emptyIndex = new TextDecoder().decode(readZip(emptyPack.bytes).get('00_indice_expediente.txt'));
    assert.match(emptyIndex, /Sin atenciones registradas/);

    assert.ok(CLIENT_EVENTS.includes('ficha.copia_paciente'));
    assert.ok(EVENT_INFO['ficha.copia_paciente']);
  });

  test('expiraEn en cuentas: bloquea login y sesiones activas al vencer, impide expirar al último admin y renueva limpio', async () => {
    const T0 = Date.UTC(2026, 10, 15, 12, 0);
    let now = T0;
    assert.equal(loginState({ estado: 'activo', expiraEn: T0 - 1 }, T0), 'expirada');
    assert.equal(loginState({ estado: 'activo', expiraEn: T0 + 1000 }, T0), 'ok');

    // Validación de expiraEn en alta y edición.
    assert.match(accountChanges({ expiraEn: 'bad' }).error, /vencimiento/);
    assert.equal(accountChanges({ expiraEn: null }).changes.expiraEn, null);
    assert.equal(accountChanges({ expiraEn: T0 + 86_400_000 }).changes.expiraEn, T0 + 86_400_000);
    assert.match(
      newAccountData({
        id: 'u1234567890abcdef',
        rut: '17.752.753-K',
        rol: 'medico',
        perfil: { iv: 'AAAAAAAAAAAAAAAA', ct: 'AAAA' },
        expiraEn: -5,
        sal: 'AAAAAAAAAAAAAAAAAAAAAAAA',
        iter: 100_000,
        acceso: 'a'.repeat(64),
        envuelta: { iv: 'AAAAAAAAAAAAAAAA', ct: 'AAAA' },
      }).error,
      /vencimiento/,
    );

    const blobStore = memoryBlobStore();
    const team = await deriveTeamKeys('ClaveEquipo#RapaNui2026');
    const srv = createAccounts({
      store: blobStore,
      secret: tokenHash(team.token),
      now: () => now,
    });
    const fetchFn = (url, init) => srv.handler(new Request('https://hhr.test' + url, init));
    const api = createAccountsApi({ baseUrl: '/api/cuentas', fetchFn });

    // Activar admin permanente.
    const adminStore = createStore(memoryStorage());
    adminStore.saveSyncConfig({ encKey: team.encKey, token: team.token, activatedAt: now, lastSync: null });
    let adminTab = null;
    const adminSess = createAccountSession({
      api,
      store: adminStore,
      session: { get: () => adminTab, set: (v) => (adminTab = v) },
      now: () => now,
      iterations: 100_000,
    });
    const { tempPassword } = await adminSess.activate({ rut: '17.752.753-K', nombre: 'Dra. Admin', rol: 'medico' });
    await adminSess.login('17.752.753-K', tempPassword);
    await adminSess.changePassword('Admin#2026');
    const setup = await adminSess.start2faSetup();
    await adminSess.confirm2faSetup(totpAt(setup.secreto, now));
    const adminTok = await adminSess.requireToken();

    // No se puede expirar al último administrador activo.
    await assert.rejects(() => api.editar(adminTok, { id: adminSess.user.id, expiraEn: now - 1000 }), /último|administrador/i);

    // Crear cuenta visitante con vencimiento en 2 horas (dentro de la vigencia de sesión de 12 h).
    const visitUid = 'uvisitante1234567';
    const { complemento } = await api.preparar(adminTok, visitUid);
    const cred = await credentialsFor({ password: 'Visit#2026', teamKeyB64: team.encKey, uid: visitUid, complemento, iterations: 100_000 });
    const key = await (await import('../src/sync/crypto.js')).importEncKey(team.encKey);
    const perfil = await encryptProfile(key, visitUid, { nombre: 'Dr. Visitante', rut: '11111111-1', rol: 'medico' });
    const expiry = now + 2 * 3600_000;
    const created = await api.crear(adminTok, {
      id: visitUid,
      rut: '11.111.111-1',
      rol: 'medico',
      admin: false,
      expiraEn: expiry,
      perfil,
      sal: cred.sal,
      iter: cred.iter,
      acceso: cred.acceso,
      envuelta: cred.envuelta,
    });
    assert.equal(created.usuario.expiraEn, expiry);

    // Visitante entra antes de vencer, cambia clave y enrola 2FA.
    const vStore = createStore(memoryStorage());
    let vTab = null;
    const notices = [];
    const vSess = createAccountSession({
      api,
      store: vStore,
      session: { get: () => vTab, set: (v) => (vTab = v) },
      now: () => now,
      iterations: 100_000,
      hooks: { needLogin: (m) => notices.push(m) },
    });
    await vSess.login('11.111.111-1', 'Visit#2026');
    await vSess.changePassword('VisitNuevo#26');
    const vSetup = await vSess.start2faSetup();
    await vSess.confirm2faSetup(totpAt(vSetup.secreto, now));
    const vTok = await vSess.requireToken();

    // Avanza el reloj 2 h 1 min: token aún dentro de 12 h, pero la cuenta ya venció -> 403 cuenta_expirada.
    now = expiry + 60_000;
    const authRes = await srv.authenticate(new Request('https://hhr.test/api/sync', { headers: { authorization: `Bearer ${vTok}` } }));
    assert.equal(authRes.ok, false);
    const body = await authRes.response.json();
    assert.equal(body.code, 'cuenta_expirada');

    // Al manejar cuenta_expirada en cliente, limpia sesión y cache local.
    vSess.handleAuthError('cuenta_expirada');
    assert.equal(vSess.user, null);
    assert.match(notices[0], /venció/);

    // Nuevo intento de login falla con cuenta_expirada.
    await assert.rejects(() => vSess.login('11.111.111-1', 'VisitNuevo#26'), /venció/);

    // Renovación por admin (expiraEn futuro) permite volver a entrar; fijar vencimiento pasado cierra sesiones.
    const adminRes = await api.editar(adminTok, { id: visitUid, expiraEn: now + 86_400_000 });
    assert.equal(adminRes.usuario.expiraEn, now + 86_400_000);
    await api.editar(adminTok, { id: visitUid, expiraEn: now - 1000 });
    const rows = sessionRows(
      [{ id: 's1', uid: visitUid, inicio: T0, ultimo: T0, exp: T0 + 1000, fin: T0 + 500, motivo: 'cuenta_expirada' }],
      {
        userName: () => 'Dr. Visitante',
        now,
      },
    );
    assert.equal(rows[0].estado, 'cuenta de ronda vencida');
  });
});
