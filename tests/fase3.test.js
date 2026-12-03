import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBlobStore, createHttpBlobStore, verifyBlobStoreConformance } from '../src/sync/blobStore.js';
import { memoryBlobStore } from '../src/sync/server.js';
import { createFsBlobStore } from '../scripts/fs-blob-store.mjs';
import { createOnPremHandlers, openOnPremStore } from '../scripts/server-onprem.mjs';
import { DIAGNOSTICOS as OFT_DX, DEFAULT_PROCS as OFT_PROCS } from '../src/specialties/oftalmologia/config.js';
import { DIAGNOSTICOS as ORL_DX } from '../src/specialties/orl/config.js';
import { codedDiagnoses, buildFhirBundle, buildPatientFhirCollection, fhirFileName } from '../src/core/fhir.js';
import { blankRecord, normalizeRecord, voidRecord } from '../src/core/record.js';
import { closeRecord, addAddendum, markEloisa } from '../src/core/lifecycle.js';
import { patientFromRecord } from '../src/core/patient.js';
import { packPatientDossier } from '../src/core/patientDossier.js';
import { EVENT_INFO } from '../src/core/accessLog.js';
import { CLIENT_EVENTS } from '../src/sync/accounts/validate.js';
import { readZip } from '../src/lib/zip.js';

const ROOT = new URL('..', import.meta.url).pathname;

/** Maneja GET sobre el gateway HTTP mock. */
async function mockHttpGet(backing, url, key) {
  if (!key) {
    const listed = await backing.list({ prefix: url.searchParams.get('prefix') || '' });
    return new Response(JSON.stringify(listed), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  const m = await backing.getWithMetadata(decodeURIComponent(key), { type: 'json' });
  if (!m) return new Response('not found', { status: 404 });
  return new Response(JSON.stringify(m.data), {
    status: 200,
    headers: { 'content-type': 'application/json', ...(m.etag ? { etag: m.etag } : {}) },
  });
}

/** Maneja PUT condicional sobre el gateway HTTP mock. */
async function mockHttpPut(backing, key, headers, body) {
  const val = JSON.parse(String(body || 'null'));
  const ifNone = headers.get('if-none-match');
  const ifMatch = headers.get('if-match');
  const opts = ifNone === '*' ? { onlyIfNew: true } : ifMatch ? { onlyIfMatch: ifMatch } : undefined;
  const r = await backing.setJSON(decodeURIComponent(key), val, /** @type {any} */ (opts));
  return r.modified ? new Response(JSON.stringify({ ok: true }), { status: 200 }) : new Response('precondition failed', { status: 412 });
}

/** Gateway HTTP en memoria compatible con `createHttpBlobStore`. */
function mockHttpBlobFetch({ expectedToken = 'tok-123' } = {}) {
  const backing = memoryBlobStore();
  /** @type {typeof fetch} */
  return async (input, init = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    if (expectedToken && headers.get('authorization') !== `Bearer ${expectedToken}`) {
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    }
    const method = (init.method || 'GET').toUpperCase();
    const key = url.pathname.replace(/^\/store\/?/, '');
    if (method === 'GET') return mockHttpGet(backing, url, key);
    if (method === 'PUT') return mockHttpPut(backing, key, headers, init.body);
    if (method === 'DELETE') {
      await backing.delete(decodeURIComponent(key));
      return new Response(null, { status: 204 });
    }
    return new Response('method not allowed', { status: 405 });
  };
}

describe('M-14: Puente de infraestructura 2027 (BlobStore portable, HTTP/REST y SSMO on-premise)', () => {
  test('createBlobStore soporta namespace, fallback sin getWithMetadata y verifica conformidad', async () => {
    const base = memoryBlobStore();
    const nsA = createBlobStore(base, { namespace: '/ssmo-a/' });
    const nsB = createBlobStore(base, { namespace: 'ssmo-b' });

    const conf = await verifyBlobStoreConformance(nsA);
    assert.equal(conf.ok, true, conf.errors.join('; '));
    assert.equal(conf.errors.length, 0);
    assert.ok(conf.checks.length >= 8);

    await nsA.setJSON('esp/k1', { v: 'A' });
    await nsB.setJSON('esp/k1', { v: 'B' });
    assert.deepEqual(await nsA.get('esp/k1', { type: 'json' }), { v: 'A' });
    assert.deepEqual(await nsB.get('esp/k1', { type: 'json' }), { v: 'B' });
    assert.deepEqual((await nsA.list({ prefix: 'esp/' })).blobs, [{ key: 'esp/k1' }]);

    // Backend mínimo sin getWithMetadata sigue funcionando en modo fallback.
    const minimal = createBlobStore({
      list: () => Promise.resolve({ blobs: [] }),
      get: (k) => Promise.resolve(k === 'x' ? { ok: 1 } : null),
      setJSON: () => Promise.resolve({ modified: true }),
      delete: () => Promise.resolve(),
    });
    assert.deepEqual(await minimal.getWithMetadata('x', { type: 'json' }), { data: { ok: 1 } });
    assert.equal(await minimal.getWithMetadata('missing', { type: 'json' }), null);

    // verifyBlobStoreConformance detecta un adaptador defectuoso que no respeta onlyIfNew/onlyIfMatch.
    const broken = createBlobStore({
      list: () => Promise.resolve({ blobs: [] }),
      get: () => Promise.resolve({ step: 99 }),
      getWithMetadata: () => Promise.resolve(null),
      setJSON: () => Promise.resolve({ modified: true }),
      delete: () => Promise.resolve(),
    });
    const badRes = await verifyBlobStoreConformance(broken);
    assert.equal(badRes.ok, false);
    assert.ok(badRes.errors.length >= 3);
  });

  test('createHttpBlobStore cumple el contrato completo y reporta errores HTTP', async () => {
    const httpStore = createHttpBlobStore({
      baseUrl: 'https://ssmo.local/store/',
      token: 'tok-123',
      fetchFn: mockHttpBlobFetch({ expectedToken: 'tok-123' }),
    });
    const conf = await verifyBlobStoreConformance(httpStore);
    assert.equal(conf.ok, true, conf.errors.join('; '));
    assert.equal(await httpStore.get('no-existe'), null);
    assert.equal(await httpStore.getWithMetadata('no-existe', { type: 'json' }), null);
    assert.equal((await httpStore.list()).blobs.length, 0);

    // Errores HTTP (401) lanzan excepciones claras.
    const unauth = createHttpBlobStore({
      baseUrl: 'https://ssmo.local/store',
      token: 'bad',
      fetchFn: mockHttpBlobFetch({ expectedToken: 'tok-123' }),
    });
    await assert.rejects(() => unauth.list(), /401/);
    await assert.rejects(() => unauth.get('k'), /401/);
    await assert.rejects(() => unauth.getWithMetadata('k', { type: 'json' }), /401/);
    await assert.rejects(() => unauth.setJSON('k', { a: 1 }), /401/);
    await assert.rejects(() => unauth.delete('k'), /401/);
  });

  test('createFsBlobStore y server-onprem operan en disco sin Netlify y cumplen conformidad', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hhr-ssmo-'));
    try {
      const fsStore = createFsBlobStore(dir, { namespace: 'hhr' });
      const conf = await verifyBlobStoreConformance(fsStore);
      assert.equal(conf.ok, true, conf.errors.join('; '));
      // Borrar una clave inexistente es idempotente.
      await fsStore.delete('no-existe/clave');

      const opened = openOnPremStore({ DATA_DIR: dir });
      assert.ok(opened);
      const openedHttp = openOnPremStore({ BLOB_STORE_URL: 'https://ssmo.local/store' });
      assert.ok(openedHttp);

      const { accounts, sync } = createOnPremHandlers({
        store: fsStore,
        env: { SYNC_TOKEN_SHA256: 'a'.repeat(64) },
      });
      const rEst = await accounts(new Request('http://127.0.0.1:8080/api/cuentas/estado'));
      assert.equal(rEst.status, 200);
      assert.deepEqual(await rEst.json(), { activas: false });
      const rSync = await sync(new Request('http://127.0.0.1:8080/api/sync/list?esp=oftalmologia'));
      assert.equal(rSync.status, 401);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('M-15: Paquete documental institucional SSMO en docs/cumplimiento/', () => {
  test('los 5 documentos institucionales existen y cubren el marco normativo comprometido', () => {
    const expected = [
      ['docs/cumplimiento/MIGRACION_INFRAESTRUCTURA_2027.md', ['DPA', 'Art. 27', 'BlobStore', 'SSMO']],
      ['docs/cumplimiento/EIPD_ART15_TER.md', ['Art. 15 ter', 'Opción A', 'Eloísa', 'riesgo residual']],
      ['docs/cumplimiento/RAT_REGISTRO_ACTIVIDADES.md', ['Opción A', 'Eloísa', 'Ley N° 21.719', 'Ley N° 21.668']],
      ['docs/cumplimiento/PROTOCOLO_BRECHAS_ART14_SEXIES.md', ['Art. 14 sexies', 'auditAlerts.js', '72 h', 'DPD']],
      ['docs/cumplimiento/CUSTODIA_DUAL_LLAVE_K.md', ['Custodio A', 'Custodio B', 'ACCOUNTS_SERVER_SECRET', 'TOTP_ENC_KEY']],
    ];
    for (const [rel, terms] of expected) {
      const full = join(ROOT, rel);
      assert.equal(existsSync(full), true, `falta documento ${rel}`);
      const content = readFileSync(full, 'utf8');
      for (const t of terms) assert.ok(content.includes(t), `${rel} no menciona "${t}"`);
    }
  });
});

describe('M-16: Codificación CIE-10 y exportación HL7 FHIR Core-CL hacia Eloísa (Ley 21.668)', () => {
  const CIE10_RE = /^[A-TV-Z]\d{2}(?:\.\d{1,2})?$/;

  test('todos los diagnósticos de oftalmología y ORL tienen código CIE-10 válido', () => {
    for (const d of [...OFT_DX, ...ORL_DX]) {
      assert.match(d.cie10 || '', CIE10_RE, `CIE-10 inválido en ${d.key}`);
      assert.ok(d.cie10Desc && d.cie10Desc.length >= 4, `falta descripción CIE-10 en ${d.key}`);
    }
  });

  test('codedDiagnoses extrae catálogo CIE-10 y códigos explícitos o texto libre en diagnosticos_otros', () => {
    const r1 = normalizeRecord({
      ...blankRecord(),
      checks: { diagnostico_glaucoma: true, diagnostico_catarata: true },
      f: { diagnosticos_otros: 'Sospecha H40.1 ángulo abierto y H52.1' },
    });
    const dx1 = codedDiagnoses(r1);
    assert.equal(dx1.length, 4);
    assert.equal(dx1[0].cie10, 'H40.9');
    assert.equal(dx1[1].cie10, 'H26.9');
    assert.ok(dx1.some((d) => d.cie10 === 'H40.1'));
    assert.ok(dx1.some((d) => d.cie10 === 'H52.1'));

    const r2 = normalizeRecord({ ...blankRecord(), f: { diagnosticos_otros: 'Pterigión nasal grado II' } });
    const dx2 = codedDiagnoses(r2);
    assert.equal(dx2.length, 1);
    assert.equal(dx2[0].cie10, '');
    assert.equal(dx2[0].label, 'Pterigión nasal grado II');

    // Catálogo ORL también codifica correctamente.
    const rOrl = normalizeRecord({ ...blankRecord(), checks: { diagnostico_hipoacusia: true } });
    const dxOrl = codedDiagnoses(rOrl, ORL_DX);
    assert.equal(dxOrl[0].cie10, 'H91.9');
  });

  test('buildFhirBundle genera Bundle Core-CL válido (Composition, Patient, Practitioner, Encounter, Condition CIE-10, Procedure y Consent)', () => {
    let rec = normalizeRecord({
      ...blankRecord(),
      id: 'a_fhir_1',
      pacienteId: 'p_fhir_1',
      f: {
        operativo: 'Ronda Dic 2026',
        fecha_atencion: '2026-12-03',
        hora_atencion: '11:20',
        paciente_nombres: 'Ana María',
        paciente_apellido_paterno: 'Tepano',
        paciente_apellido_materno: 'Pakarati',
        paciente_nombre: 'Ana María Tepano Pakarati',
        paciente_rut: '12.345.678-5',
        paciente_fnac: '1980-04-12',
        paciente_sexo: 'F',
        paciente_fono: '+56987654321',
        motivo_consulta: 'Control glaucoma <urgente> & revisión',
        medico_nombre: 'Dra. Carla Soto Vega',
        medico_rut: '11.111.111-1',
        medico_especialidad: 'Oftalmología',
        consentimiento_estado: 'otorgado',
        consentimiento_procedimiento: 'Fotocoagulación láser OD',
        consentimiento_fecha: '2026-12-03',
      },
      checks: { diagnostico_glaucoma: true },
      proc: { laser: { eye: 'OD' } },
    });
    rec = closeRecord(rec, { autor: 'Dra. Carla Soto', at: Date.UTC(2026, 11, 3, 18, 0) });
    rec = addAddendum(rec, { texto: 'Control en 3 meses con campo visual.', autor: 'Dra. Carla Soto', at: Date.UTC(2026, 11, 3, 18, 10) });
    rec = markEloisa(rec, { folio: 'EPI-900', at: Date.UTC(2026, 11, 3, 19, 0) });

    const patient = patientFromRecord(rec, 1000);
    const bundle = buildFhirBundle(rec, { patient, procs: OFT_PROCS, now: new Date('2026-12-03T20:00:00Z') });
    assert.equal(bundle.resourceType, 'Bundle');
    assert.equal(bundle.type, 'document');
    assert.ok(bundle.meta.profile[0].includes('DocumentoCl'));

    const byType = (t) => bundle.entry.map((e) => e.resource).filter((r) => r.resourceType === t);
    const comp = /** @type {any} */ (byType('Composition')[0]);
    const pat = /** @type {any} */ (byType('Patient')[0]);
    const prac = /** @type {any} */ (byType('Practitioner')[0]);
    const enc = /** @type {any} */ (byType('Encounter')[0]);
    const conds = /** @type {any[]} */ (byType('Condition'));
    const procs = /** @type {any[]} */ (byType('Procedure'));
    const consents = /** @type {any[]} */ (byType('Consent'));

    assert.equal(comp.status, 'final');
    assert.ok(comp.section.some((s) => s.title.includes('Diagnósticos')));
    assert.ok(comp.section.some((s) => s.title.includes('Adendas')));
    assert.ok(comp.section.some((s) => s.title.includes('Eloísa')));

    assert.equal(pat.gender, 'female');
    assert.equal(pat.birthDate, '1980-04-12');
    assert.equal(pat.identifier[0].value, '12345678-5');
    assert.equal(pat.name[0].family, 'Tepano');
    assert.equal(pat.name[0]._family.extension[0].valueString, 'Pakarati');
    assert.deepEqual(pat.name[0].given, ['Ana', 'María']);

    assert.equal(prac.qualification[0].code.text, 'Oftalmología');
    assert.equal(enc.status, 'finished');
    assert.equal(enc.period.start, '2026-12-03T11:20:00');
    assert.ok(enc.identifier.some((i) => i.value === 'EPI-900'));

    assert.equal(conds.length, 1);
    assert.equal(conds[0].code.coding[0].system, 'http://hl7.org/fhir/sid/icd-10');
    assert.equal(conds[0].code.coding[0].code, 'H40.9');

    assert.equal(procs.length, 1);
    assert.equal(procs[0].bodySite[0].text, 'OD');

    assert.equal(consents.length, 1);
    assert.equal(consents[0].status, 'active');
    assert.equal(consents[0].provision.type, 'permit');

    // Estados alternativos: anulada, preingreso, sexo M/O/desconocido, consentimiento rechazado y pendiente.
    const voided = voidRecord(rec, { motivo: 'Error de ficha', at: Date.UTC(2026, 11, 3, 21, 0) });
    const bVoid = buildFhirBundle(voided, { procs: OFT_PROCS });
    const compV = /** @type {any} */ (bVoid.entry[0].resource);
    assert.equal(compV.status, 'entered-in-error');

    const findRes = (b, type) => /** @type {any} */ (b.entry.find((e) => e.resource.resourceType === type)?.resource);
    const pre = normalizeRecord({
      ...blankRecord(),
      f: { paciente_nombre: 'Solo Nombre', paciente_sexo: 'M', fecha_atencion: '2026-12-03' },
    });
    const bPre = buildFhirBundle(pre);
    assert.equal(findRes(bPre, 'Encounter')?.status, 'planned');
    assert.equal(findRes(bPre, 'Patient')?.gender, 'male');

    const refused = normalizeRecord({
      ...blankRecord(),
      f: { paciente_sexo: 'O', consentimiento_estado: 'rechazado' },
    });
    const bRefused = buildFhirBundle(refused);
    assert.equal(findRes(bRefused, 'Patient')?.gender, 'other');
    assert.equal(findRes(bRefused, 'Consent')?.status, 'rejected');

    const pendingConsent = normalizeRecord({
      ...blankRecord(),
      f: { consentimiento_estado: 'pendiente' },
    });
    const bPend = buildFhirBundle(pendingConsent);
    assert.equal(findRes(bPend, 'Patient')?.gender, 'unknown');
    assert.equal(findRes(bPend, 'Consent')?.status, 'draft');

    // Nombres de archivo normalizados.
    assert.equal(fhirFileName(rec), 'fhir_corecl_2026-12-03_12345678-5.json');
    assert.match(fhirFileName(pre), /^fhir_corecl_2026-12-03_Solo_Nombre\.json$/);

    // Colección por paciente y empaquetado en expediente íntegro ZIP (`02_fhir_core_cl.json`).
    const col = buildPatientFhirCollection({ patient, records: [rec], procs: OFT_PROCS, now: new Date('2026-12-03T20:00:00Z') });
    assert.equal(col.type, 'collection');
    assert.equal(col.total, 1);

    const zip = packPatientDossier({ patient, records: [rec], procs: OFT_PROCS, now: new Date('2026-12-03T20:00:00Z') });
    const entries = readZip(zip.bytes);
    assert.ok(entries.has('02_fhir_core_cl.json'));
    const embeddedFhir = JSON.parse(new TextDecoder().decode(entries.get('02_fhir_core_cl.json')));
    assert.equal(embeddedFhir.resourceType, 'Bundle');
    assert.equal(embeddedFhir.total, 1);

    // Auditoría de evento FHIR registrada.
    assert.ok(CLIENT_EVENTS.includes('atencion.fhir'));
    assert.ok(EVENT_INFO['atencion.fhir']);
  });
});
