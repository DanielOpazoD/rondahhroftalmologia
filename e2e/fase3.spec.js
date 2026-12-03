import { test, expect } from './fixtures.js';
import { openApp, tab, fillPatient, save, showPatientRecord } from './helpers.js';
import { readFileSync } from 'node:fs';
import { readZip } from '../src/lib/zip.js';

test('M-16: diagnóstico CIE-10, descarga HL7 FHIR Core-CL desde Atención e inclusión en expediente ZIP', async ({ page }) => {
  await openApp(page);
  await fillPatient(page, { nombre: 'Paciente FHIR CoreCL', rut: '123456785' });

  // Chip de diagnóstico muestra código CIE-10 en tooltip y se marca.
  const glaucomaChip = page.locator('#dxChips .chip', { hasText: 'Glaucoma' });
  await expect(glaucomaChip).toHaveAttribute('title', /CIE-10: H40\.9/);
  await glaucomaChip.click();
  await page.locator('#motivo_consulta').fill('Control presión ocular');
  await save(page);

  // Descargar Bundle HL7 FHIR Core-CL desde el menú de #bPdf.
  await page.locator('#bPdf').click();
  const [fhirDl] = await Promise.all([page.waitForEvent('download'), page.getByRole('menuitem', { name: /HL7 FHIR Core-CL/ }).click()]);
  expect(fhirDl.suggestedFilename()).toMatch(/^fhir_corecl_\d{4}-\d{2}-\d{2}_12345678-5\.json$/);
  const fhirPath = await fhirDl.path();
  const bundle = JSON.parse(readFileSync(fhirPath, 'utf8'));
  expect(bundle.resourceType).toBe('Bundle');
  expect(bundle.type).toBe('document');
  expect(bundle.meta.profile[0]).toContain('DocumentoCl');
  const cond = bundle.entry.map((e) => e.resource).find((r) => r.resourceType === 'Condition');
  expect(cond.code.coding[0].system).toBe('http://hl7.org/fhir/sid/icd-10');
  expect(cond.code.coding[0].code).toBe('H40.9');

  // El expediente íntegro del paciente (ZIP) también incluye 02_fhir_core_cl.json.
  await tab(page, 'Pacientes');
  await showPatientRecord(page, 'Paciente FHIR CoreCL');
  const [zipDl] = await Promise.all([page.waitForEvent('download'), page.locator('#patDossier').click()]);
  const zipPath = await zipDl.path();
  const entries = readZip(new Uint8Array(readFileSync(zipPath)));
  expect(entries.has('02_fhir_core_cl.json')).toBe(true);
  const col = JSON.parse(new TextDecoder().decode(entries.get('02_fhir_core_cl.json')));
  expect(col.resourceType).toBe('Bundle');
  expect(col.type).toBe('collection');
  expect(col.total).toBe(1);
});
