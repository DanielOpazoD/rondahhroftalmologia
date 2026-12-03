import { test, expect } from './fixtures.js';
import { openApp, tab, fillPatient, save, openPatient, showPatientRecord, startNewAttention, ajustes } from './helpers.js';

test.beforeEach(async ({ page }) => openApp(page));

test('guardar una atención completa y verla en Pacientes', async ({ page }) => {
  await fillPatient(page, { nombre: 'Ana Tuki Prueba', rut: '123456785' });
  await expect(page.locator('#paciente_rut')).toHaveValue('12.345.678-5');
  await page.locator('#sexSeg button[data-v="F"]').click();
  await page.locator('#dxChips .chip[data-k="diagnostico_glaucoma"]').click();
  await page.locator('#procList .proc[data-id="t_aplan"] button[data-v="AO"]').click();
  await page.locator('#procList .proc[data-id="t_aplan"] input[data-e="od"]').fill('21');
  // Con guardado automático, el estado pasa solo a «Guardando…» y luego a «Guardada».
  await expect(page.locator('#tbState')).toHaveText(/Guardando…|Guardada/);
  await save(page);
  await expect(page.locator('#toast')).toHaveText('Atención guardada');
  await expect(page.locator('#tbState')).toHaveText('Guardada');

  await tab(page, 'Pacientes');
  const row = page.locator('#regList .prow', { hasText: 'Ana Tuki Prueba' });
  await expect(row).toBeVisible();
  await expect(row.locator('.tag', { hasText: 'Glaucoma' })).toBeVisible();
  await expect(row.locator('.plast', { hasText: '1 atención' })).toBeVisible(); // junto a la última fecha
});

test('no guarda sin nombre ni RUT y lo indica junto al campo', async ({ page }) => {
  await fillPatient(page, { nombre: 'Temporal' });
  await page.locator('#paciente_nombres').fill('');
  await save(page);
  await expect(page.locator('[data-msg="paciente_nombres"]')).toHaveText('Requerido (nombre o RUT)');
  await expect(page.locator('#paciente_nombres')).toHaveClass(/invalid/);
});

test('validar la atención no borra los mensajes de error de otras pantallas', async ({ page }) => {
  await fillPatient(page, { nombre: 'Temporal' });
  await page.locator('#paciente_nombres').fill('');
  // #usersErr (Ajustes → Usuarios) también es un .msg, pero no de un campo de la atención.
  await page.evaluate(() => {
    const err = /** @type {HTMLElement} */ (document.querySelector('#usersErr'));
    err.textContent = 'No se pudo cargar';
  });
  await save(page);
  await expect(page.locator('[data-msg="paciente_nombres"]')).toHaveText('Requerido (nombre o RUT)');
  await expect(page.locator('#usersErr')).toHaveText('No se pudo cargar');
  await expect(page.locator('#usersErr')).toHaveClass('msg err');
});

test('la fecha de nacimiento calcula la edad (solo lectura)', async ({ page }) => {
  await fillPatient(page, { nombre: 'Edad Calculada' });
  await page.locator('#paciente_fnac').fill('1959-11-15');
  await expect(page.locator('#paciente_edad')).toHaveValue('66');
  await expect(page.locator('#paciente_edad')).toHaveJSProperty('readOnly', true);
  await page.locator('#fecha_atencion').fill('2026-11-15');
  await expect(page.locator('#paciente_edad')).toHaveValue('67');
});

test('descarga el PDF con nombre normalizado', async ({ page }) => {
  await fillPatient(page, { nombre: 'Pdf Paciente', rut: '11.111.111-1' });
  await page.locator('#bPdf').click();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('menuitem', { name: /^PDF Hoja/ }).click()]);
  expect(download.suggestedFilename()).toBe('Oftalmo_2026-11-14_11111111-1_Pdf_Paciente.pdf');
});

test('copiar la nota para Eloísa', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await fillPatient(page, { nombre: 'Nota Copiada' });
  await page.locator('#bCopy').click();
  await expect(page.locator('#toast')).toHaveText('Nota para Eloísa copiada');
  const text = await page.evaluate(() => navigator.clipboard.readText());
  expect(text).toContain('ATENCIÓN OFTALMOLÓGICA');
  expect(text).toContain('Nota Copiada');
});

test('eliminar pide confirmación con el diálogo de la app', async ({ page }) => {
  await fillPatient(page, { nombre: 'Para Borrar' });
  await save(page);
  await showPatientRecord(page, 'Para Borrar');
  const attention = page.locator('#patAttentions .prow');
  await attention.first().locator('[data-a="del"]').click();
  const dlg = page.locator('#msgDlg');
  await expect(dlg).toBeVisible();
  await expect(dlg.locator('#msgTitle')).toHaveText('Eliminar atención');
  await dlg.getByRole('button', { name: 'Cancelar' }).click();
  await expect(attention).toHaveCount(1);
  await attention.first().locator('[data-a="del"]').click();
  await dlg.getByRole('button', { name: 'Eliminar' }).click();
  await expect(attention).toHaveCount(0);
});

test('crear un médico desde el menú rellena la atención', async ({ page }) => {
  await fillPatient(page, { nombre: 'Con Medico' });
  await page.locator('#medicoSel').selectOption('__nuevo');
  const dlg = page.locator('#dlg');
  await expect(dlg).toBeVisible();
  await dlg.locator('#dlg_nombres').fill('Dra. Prueba E2E');
  await dlg.locator('#dlg_rut').fill('12.345.678-4');
  await dlg.getByRole('button', { name: 'Guardar' }).click();
  await expect(dlg.locator('#dlgErr')).toHaveText('RUT con dígito verificador inválido');
  await dlg.locator('#dlg_rut').fill('12.345.678-5');
  await dlg.getByRole('button', { name: 'Guardar' }).click();
  await expect(dlg).toBeHidden();
  await expect(page.locator('#medicoSel option:checked')).toHaveText('Dra. Prueba E2E · 12.345.678-5');
  await save(page);
  // Hay perfiles: la primera vez se pregunta quién registra.
  await expect(dlg.locator('#dlgTitle')).toHaveText('¿Quién registra?');
  await dlg.getByRole('button', { name: 'Continuar' }).click();
  await expect(page.locator('#toast')).toContainText('Atención guardada');
  await openPatient(page, 'Con Medico');
  await expect(page.locator('#medicoSel option:checked')).toHaveText('Dra. Prueba E2E · 12.345.678-5');
});

test('estadística y exportar Excel (agregado por defecto y nómina confidencial)', async ({ page }) => {
  await fillPatient(page, { nombre: 'Estad Uno' });
  await page.locator('#dxChips .chip[data-k="diagnostico_miopia"]').click();
  await save(page);
  await tab(page, 'Reportes');
  await expect(page.locator('#stOut .kpi').first()).toContainText('1');
  // Reportes: un solo menú «Descargar» con salidas agregadas, nómina confidencial, PDFs y seudonimizados.
  await page.locator('#repDownload').click();
  const menu = page.getByRole('menu', { name: 'Descargar' });
  await expect(menu.getByRole('menuitem')).toHaveCount(5);
  await expect(menu.getByRole('menuitem', { name: /PDF de cada atención/ })).toContainText('1 hoja');
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    menu.getByRole('menuitem', { name: /Estadística agregada \(Excel\)/ }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^estadistica_oftalmo_.*\.xlsx$/);
  // Nómina nominal exige confirmación explícita.
  await page.locator('#repDownload').click();
  await page.getByRole('menuitem', { name: /Nómina nominal/ }).click();
  await expect(page.locator('#msgTitle')).toHaveText('Nómina nominal (confidencial)');
  const [nominal] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#msgDlg').getByRole('button', { name: 'Descargar nómina' }).click(),
  ]);
  expect(nominal.suggestedFilename()).toMatch(/^CONFIDENCIAL_nomina_oftalmo_.*\.xlsx$/);
  // Seudonimizados desde la misma pestaña (Excel).
  await page.locator('#repDownload').click();
  const [anon] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('menuitem', { name: /seudonimizados \(Excel\)/ }).click(),
  ]);
  expect(anon.suggestedFilename()).toMatch(/seudonimizado.*\.xlsx$/);
});

test('anulación lógica de atención clínica: pide motivo, bloquea edición y excluye de estadística', async ({ page }) => {
  await fillPatient(page, { nombre: 'Paciente Anulacion' });
  await page.locator('#dxChips .chip[data-k="diagnostico_miopia"]').click();
  await page.locator('#plan').fill('Control en 3 meses');
  await save(page);
  await showPatientRecord(page, 'Paciente Anulacion');
  await page.locator('#patAttentions .prow').first().locator('[data-a="del"]').click();
  const dlg = page.locator('#dlg');
  await expect(dlg).toBeVisible();
  await expect(dlg.locator('#dlgTitle')).toHaveText('Anular atención');
  await dlg.locator('#dlg_motivo').fill('no');
  await dlg.locator('#dlgOk').click();
  await expect(dlg.locator('#dlgErr')).toContainText('al menos 4 caracteres');
  await dlg.locator('#dlg_motivo').fill('Registro duplicado de prueba');
  await dlg.locator('#dlgOk').click();
  await expect(page.locator('#toast')).toHaveText('Atención anulada');
  await expect(page.locator('#patAttentions .prow')).toHaveCount(0);
  await expect(page.locator('#patDel')).toHaveCount(0);
  await expect(page.locator('.voided-list summary')).toContainText('1 atención anulada');
  // Excluida de estadística.
  await tab(page, 'Reportes');
  await expect(page.locator('#stOut')).toContainText('No hay atenciones en este filtro.');
  // Se puede consultar en solo lectura con aviso visible.
  await showPatientRecord(page, 'Paciente Anulacion');
  await page.locator('.voided-list summary').click();
  await page.locator('#patVoided [data-a="open"]').first().click();
  await expect(page.locator('#voidBanner')).toBeVisible();
  await expect(page.locator('#voidBanner')).toContainText('Registro duplicado de prueba');
  await expect(page.locator('#tbState')).toHaveText('Anulada');
  await expect(page.locator('#plan')).toBeDisabled();
  await expect(page.locator('#bSave')).toBeHidden();
});

test('la política de seguridad bloquea scripts inyectados', async ({ page }) => {
  const violations = [];
  page.on('console', (m) => m.type() === 'error' && /Content Security Policy/i.test(m.text()) && violations.push(m.text()));
  await page.evaluate(() => {
    const s = document.createElement('script');
    s.textContent = 'window.__inyectado = true';
    document.body.append(s);
  });
  expect(await page.evaluate(() => window.__inyectado)).toBeUndefined();
  expect(violations.length).toBeGreaterThan(0);
});

test('ficha sin atenciones: se muestra con «Eliminar ficha» y volver a ingresarla la restaura', async ({ page }) => {
  await fillPatient(page, { nombre: 'Ficha Por Error' });
  await save(page);
  await showPatientRecord(page, 'Ficha Por Error');
  await page.locator('#patAttentions .prow').first().locator('[data-a="del"]').click();
  await page.locator('#msgDlg').getByRole('button', { name: 'Eliminar' }).click();
  // Sin atenciones, sigue visible en la lista con opción de eliminar la ficha.
  await expect(page.locator('#regList button[data-p]', { hasText: 'Ficha Por Error' })).toContainText('Sin atenciones');
  await page.locator('#patDel').click();
  await expect(page.locator('#msgTitle')).toHaveText('Eliminar ficha');
  await page.locator('#msgDlg').getByRole('button', { name: 'Eliminar ficha' }).click();
  await expect(page.locator('#toast')).toHaveText('Ficha eliminada');
  await expect(page.locator('#regList button[data-p]', { hasText: 'Ficha Por Error' })).toHaveCount(0);
  // Persiste al recargar.
  await page.reload();
  await tab(page, 'Pacientes');
  await expect(page.locator('#regList button[data-p]', { hasText: 'Ficha Por Error' })).toHaveCount(0);
  // Volver a ingresarla y atenderla la restaura.
  await fillPatient(page, { nombre: 'Ficha Por Error' });
  await save(page);
  await showPatientRecord(page, 'Ficha Por Error');
  await expect(page.locator('#patAttentions .prow')).toHaveCount(1);
});

test('procedimientos: «PIO» solo en los que la piden; uno quitado de la lista no se muestra ni se cuenta', async ({ page }) => {
  await fillPatient(page, { nombre: 'Paciente Procedimiento' });
  // Marca un procedimiento nuevo (agregado en Ajustes) y guarda.
  await ajustes(page, 'Listas');
  await page.locator('#ajNew').fill('vvv');
  await page.locator('#ajAdd').click();
  const pio = page.locator('#ajList .piotg[data-a="pio"]');
  // Solo T. Aplanática, T. Neumática y Curva de tensión piden PIO (y siguen así tras usar la atención).
  await expect(page.locator('#ajList .piotg[data-a="pio"].on')).toHaveCount(3);
  await expect(pio.filter({ hasText: /^PIO$/ })).toHaveCount(3);
  await tab(page, 'Atención');
  await page.locator('#procList .proc', { hasText: 'vvv' }).getByRole('button', { name: 'OI' }).click();
  await save(page);
  await expect(page.locator('#procBadge')).toHaveText('1');
  await ajustes(page, 'Listas');
  await expect(page.locator('#ajList .piotg[data-a="pio"].on')).toHaveCount(3);
  // Se quita «vvv» de la lista: deja de contarse en la atención y en la estadística.
  await page.locator('#ajList .it', { hasText: 'vvv' }).getByRole('button', { name: 'Quitar' }).click();
  await page.locator('#msgDlg').getByRole('button', { name: 'Quitar' }).click();
  await tab(page, 'Atención');
  await expect(page.locator('#procBadge')).toHaveText('0');
  await tab(page, 'Estadística');
  await expect(page.locator('#t-est')).not.toContainText('vvv');
});

test('examen: AVcc por ojo y descripción del fondo de ojo y la BMC; el PDF los muestra («FO: …», «BMC: …»)', async ({ page }) => {
  const { PDFDocument } = await import('pdf-lib');
  const { readFile } = await import('node:fs/promises');
  await fillPatient(page, { nombre: 'Paciente Examen Nuevo' });
  // Ya no están «Otro» ni «Result.»; AVcc va después de AV.
  await expect(page.locator('#od_otro_examen, #od_otro_resultado')).toHaveCount(0);
  await page.locator('#od_av').fill('20/60');
  await page.locator('#od_avcc').fill('20/30');
  await page.locator('#oi_avcc').fill('20/25');
  await page.locator('#od_hallazgos').fill('Catarata');
  // FO en ambos ojos, BMC solo OD, cada uno con su descripción.
  const fo = page.locator('#procList .proc[data-id="fo"]');
  await expect(fo.locator('.pdesc')).toBeHidden(); // aparece al marcarlo
  await fo.getByRole('button', { name: 'AO' }).click();
  // Con AO hay una descripción por ojo (no una común).
  await expect(fo.locator('.pdesc input:visible')).toHaveCount(2);
  await fo.getByLabel('Descripción OD de Fondo de ojo (FO)').fill('Papila normal');
  await fo.getByLabel('Descripción OI de Fondo de ojo (FO)').fill('Excavación 0,5');
  const bmc = page.locator('#procList .proc[data-id="bmc"]');
  await bmc.getByRole('button', { name: 'OD' }).click();
  // Solo OD: solo la descripción del OD.
  await expect(bmc.locator('.pdesc input:visible')).toHaveCount(1);
  await bmc.getByLabel('Descripción OD de BMC').fill('Cámara formada');
  await save(page);
  // PDF editable (sin aplanar) para poder leer sus campos.
  await ajustes(page, 'Este equipo');
  await page.locator('#setFlatten').uncheck();
  await tab(page, 'Atención');
  await page.locator('#bPdf').click();
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('menuitem', { name: /^PDF Hoja/ }).click()]);
  const pdf = await PDFDocument.load(await readFile(await dl.path()));
  const form = pdf.getForm();
  const text = (n) => form.getTextField(n).getText() || '';
  expect(text('od_av')).toBe('20/60');
  expect(text('od_avcc')).toBe('20/30');
  expect(text('oi_avcc')).toBe('20/25');
  expect(text('od_hallazgos')).toBe('Catarata\nFO: Papila normal\nBMC: Cámara formada');
  expect(text('oi_hallazgos')).toBe('FO: Excavación 0,5');
  expect(form.getFields().some((f) => /_otro_(examen|resultado)$/.test(f.getName()))).toBe(false);
});

test('editar datos del paciente: corrige RUT y nombre en la ficha y sus atenciones, sin perder la continuidad', async ({ page }) => {
  await fillPatient(page, { nombre: 'Jaun', rut: '11.111.111-1' });
  await page.locator('#paciente_apellido_paterno').fill('Peres');
  await save(page);
  await showPatientRecord(page, 'Peres Jaun');
  await page.locator('#patEdit').click();
  await expect(page.locator('#dlgTitle')).toHaveText('Editar datos del paciente');
  // Un RUT inválido no se acepta.
  await page.locator('#dlg_paciente_rut').fill('12.345.678-9');
  await page.locator('#dlgOk').click();
  await expect(page.locator('#dlgErr')).toContainText('RUT inválido');
  await page.locator('#dlg_paciente_rut').fill('12.345.678-5');
  await page.locator('#dlg_apellido_paterno').fill('Pérez');
  await page.locator('#dlg_nombres').fill('Juan');
  await page.locator('#dlg_paciente_fono').fill('+56 9 1111 2222');
  await page.locator('#dlgOk').click();
  await expect(page.locator('#toast')).toContainText('en 1 atención');
  await expect(page.locator('#patCard h2')).toHaveText('Pérez Juan');
  await expect(page.locator('#regList button[data-p]', { hasText: 'Pérez Juan' })).toContainText('12.345.678-5');
  await expect(page.locator('#patAttentions .prow')).toHaveCount(1);
  // La atención muestra los datos corregidos y su historial lo registra.
  await page.locator('#patAttentions .pmain').first().click();
  await expect(page.locator('#paciente_rut')).toHaveValue('12.345.678-5');
  await expect(page.locator('#paciente_apellido_paterno')).toHaveValue('Pérez');
  await page.locator('#histCard summary').click();
  await expect(page.locator('#histList')).toContainText('12.345.678-5');
  // Continuidad: una atención nueva desde Pacientes con el RUT corregido llega a la MISMA ficha.
  await showPatientRecord(page, 'Pérez Juan');
  await startNewAttention(page, { fecha: '2026-12-01' });
  await expect(page.locator('#paciente_rut')).toHaveValue('12.345.678-5');
  await expect(page.locator('#paciente_apellido_paterno')).toHaveValue('Pérez');
  await expect(page.locator('#paciente_nombres')).toHaveValue('Juan');
  await save(page);
  await showPatientRecord(page, 'Pérez Juan');
  await expect(page.locator('#patAttentions .prow')).toHaveCount(2);
});

test('pacientes: cada ficha se despliega en la misma lista, una a la vez, sin otra pantalla', async ({ page }) => {
  for (const nombre of ['Ana Primera', 'Berta Segunda']) {
    await fillPatient(page, { nombre });
    await save(page);
  }
  await showPatientRecord(page, 'Ana Primera');
  const ana = page.locator('#regList button[data-p]', { hasText: 'Ana Primera' });
  const berta = page.locator('#regList button[data-p]', { hasText: 'Berta Segunda' });
  await expect(page.locator('#patAttentions .prow')).toHaveCount(1);
  await expect(berta).toBeVisible(); // la lista sigue a la vista
  // Abrir otra pliega la anterior; volver a tocarla la pliega.
  await berta.click();
  await expect(ana).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#patCard h2')).toHaveText('Berta Segunda');
  await berta.click();
  await expect(berta).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#patCard')).toHaveCount(0);
  // Desde la ficha desplegada se abre la atención.
  await ana.click();
  await page.locator('#patAttentions .pmain').first().click();
  await expect(page.locator('#t-at')).toBeVisible();
});
