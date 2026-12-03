import { test, expect } from './fixtures.js';
import { openApp, tab, fillPatient, save, showPatientRecord, ajustes } from './helpers.js';
import { readZip } from '../src/lib/zip.js';

test.beforeEach(async ({ page }) => openApp(page));

test('M-06: cierre clínico inmutable, adenda firmada, conciliación Eloísa, filtro Sin Eloísa y purga controlada con Acta', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);

  // Atención 1: se cerrará, recibirá adenda, se marcará en Eloísa y luego será purgada.
  await fillPatient(page, { nombre: 'Paciente Volcada Eloisa', rut: '123456785' });
  await page.locator('#operativoSel').selectOption('__nuevo');
  await page.locator('#dlg_nombre').fill('Ronda Purga 2026');
  await page.locator('#dlgOk').click();
  await page.locator('#dxChips .chip[data-k="diagnostico_glaucoma"]').click();
  await save(page);

  // Cerrar atención -> campos clínicos en solo lectura y #addendaCard visible.
  await page.locator('#bClose').click();
  await expect(page.locator('#msgTitle')).toHaveText('Cerrar atención clínica');
  await page.locator('#msgDlg').getByRole('button', { name: 'Cerrar atención' }).click();
  await expect(page.locator('#closedBanner')).toBeVisible();
  await expect(page.locator('#motivo_consulta')).toBeDisabled();
  await expect(page.locator('#addendaCard')).toBeVisible();

  // Agregar adenda fechada y firmada.
  await page.locator('#bAddendum').click();
  await page.locator('#dlg_texto').fill('Se confirma presión controlada en revisión posterior.');
  await page.locator('#dlgOk').click();
  await expect(page.locator('#addendaList')).toContainText('presión controlada');

  // Copiar nota incluye la adenda clínica.
  await page.locator('#bCopy').click();
  const noteText = await page.evaluate(() => navigator.clipboard.readText());
  expect(noteText).toContain('ADENDAS CLÍNICAS:');
  expect(noteText).toContain('presión controlada');

  // Marcar como volcada a Eloísa con folio.
  await page.locator('#bEloisa').click();
  await page.locator('#dlg_folio').fill('EPI-2026-901');
  await page.locator('#dlgOk').click();
  await expect(page.locator('#closedBanner')).toContainText('EPI-2026-901');

  // Atención 2 en el mismo operativo: SIN volcar a Eloísa (debe quedar protegida ante purga).
  await fillPatient(page, { nombre: 'Paciente Pendiente Eloisa', rut: '111111111' });
  await page.locator('#operativoSel').selectOption('Ronda Purga 2026');
  await page.locator('#dxChips .chip[data-k="diagnostico_miopia"]').click();
  await save(page);

  // En Pacientes: chip «Sin Eloísa» filtra solo la pendiente.
  await tab(page, 'Pacientes');
  await expect(page.locator('#regEloisa')).toBeVisible();
  await page.locator('#regEloisa').click();
  await expect(page.locator('#regList')).toContainText('Paciente Pendiente Eloisa');
  await expect(page.locator('#regList')).not.toContainText('Paciente Volcada Eloisa');
  await page.locator('#regEloisa').click();

  // En Ajustes → Datos: purga controlada con 0 días descarga Acta de Purga y conserva la pendiente.
  await ajustes(page, 'Datos');
  await page.locator('#purgeOp').selectOption('Ronda Purga 2026');
  await page.locator('#purgeDays').selectOption('0');
  await expect(page.locator('#purgePreview')).toContainText('1 elegible(s)');
  await expect(page.locator('#purgePreview')).toContainText('1 pendiente(s) de Eloísa (protegidas)');

  await page.locator('#purgeBtn').click();
  const [actaDl] = await Promise.all([
    page.waitForEvent('download'),
    page
      .locator('#msgDlg')
      .getByRole('button', { name: /Purgar 1/ })
      .click(),
  ]);
  expect(actaDl.suggestedFilename()).toMatch(/^acta_purga_Ronda_Purga_2026_.*\.txt$/);
  const actaStream = await actaDl.createReadStream();
  /** @type {Buffer[]} */
  const actaChunks = [];
  for await (const c of actaStream) actaChunks.push(c);
  const actaText = Buffer.concat(actaChunks).toString('utf8');
  expect(actaText).toContain('EPI-2026-901');
  expect(actaText).toContain('SHA-256 (integridad del cuerpo):');
  expect(actaText).not.toContain('Paciente Volcada Eloisa');
  expect(actaText).not.toContain('12.345.678-5');

  await tab(page, 'Pacientes');
  await showPatientRecord(page, 'Paciente Pendiente Eloisa');
  await expect(page.locator('#patAttentions .prow')).toHaveCount(1);
  await showPatientRecord(page, 'Paciente Volcada Eloisa');
  await expect(page.locator('#patAttentions .prow')).toHaveCount(0);
});

test('M-07, M-08 y M-09: DS 41 / Rapa Nui, alerta y rechazo de consentimiento informado, y expediente íntegro ZIP', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await fillPatient(page, { nombre: 'Mahu Rapa Prueba', rut: '123456785' });

  // Hora clínica + Datos DS 41 / pertinencia cultural Rapa Nui.
  await page.locator('#hora_atencion').fill('11:20');
  await page.locator('#patExtraBox summary').click();
  await page.locator('#paciente_nombre_social').fill('Kava');
  await page.locator('#paciente_prevision').selectOption('fonasa');
  await page.locator('#paciente_pueblo_originario').selectOption('rapa_nui');
  await page.locator('#paciente_interprete').selectOption('si');
  await expect(page.locator('#patExtraBadge')).toHaveText('4');

  // Procedimiento de riesgo (láser) dispara alerta de consentimiento informado.
  await page.locator('#procList .proc[data-id="laser"] button[data-v="OD"]').click();
  await expect(page.locator('#consentAlert')).toBeVisible();
  await expect(page.locator('#consentAlert')).toContainText('Ley 20.584');

  // Registrar rechazo informado limpia la alerta.
  await page.locator('#consentimiento_estado').selectOption('rechazado');
  await page.locator('#consentimiento_procedimiento').fill('Láser argón OD');
  await page.locator('#consentimiento_obs').fill('Prefiere control diferido.');
  await expect(page.locator('#consentAlert')).toBeHidden();
  await expect(page.locator('#consentBadge')).toHaveText('Rechazado (rechazo informado)');
  await save(page);

  // Nota para Eloísa refleja todos los datos DS 41, pertinencia cultural y rechazo informado.
  await page.locator('#bCopy').click();
  const note = await page.evaluate(() => navigator.clipboard.readText());
  expect(note).toContain('11:20 (hora Rapa Nui)');
  expect(note).toContain('Nombre social: Kava');
  expect(note).toContain('Pueblo originario: Rapa Nui');
  expect(note).toContain('Requiere intérprete intercultural');
  expect(note).toContain('CONSENTIMIENTO INFORMADO:');
  expect(note).toContain('Rechazado (rechazo informado)');

  // M-09: buscar por nombre social y descargar expediente íntegro ZIP.
  await tab(page, 'Pacientes');
  await page.locator('#regSearch').fill('Kava');
  await expect(page.locator('#regList')).toContainText('Mahu Rapa Prueba');
  await showPatientRecord(page, 'Mahu Rapa Prueba');
  await expect(page.locator('#patCardInfo')).toContainText('Nombre social: Kava');
  await expect(page.locator('#patCardInfo')).toContainText('Pueblo originario: Rapa Nui');

  const [zipDl] = await Promise.all([page.waitForEvent('download'), page.locator('#patDossier').click()]);
  expect(zipDl.suggestedFilename()).toMatch(/^expediente_12345678-5_.*\.zip$/);
  const stream = await zipDl.createReadStream();
  /** @type {Buffer[]} */
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  const files = [...readZip(new Uint8Array(Buffer.concat(chunks))).keys()];
  expect(files).toContain('00_indice_expediente.txt');
  expect(files).toContain('01_expediente_portable.json');
  expect(files.some((n) => n.startsWith('atenciones/') && n.endsWith('.pdf'))).toBe(true);
});
