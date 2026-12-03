import { expect } from '@playwright/test';

export const TEST_PASS = 'K7QM3-XRT9P-ZAWD4-N8F2C';

/** Abre la app con almacenamiento limpio (parte en Pacientes). */
export async function openApp(page) {
  await page.goto('/');
  await expect(page.locator('#regAdd')).toBeVisible();
}

/** Va a una pestaña por su nombre visible. */
export async function tab(page, name) {
  // Ajustes se abre con el logo; Estadística y Exportar son ahora «Reportes».
  if (name === 'Ajustes') return page.locator('#brandBtn').click();
  const target = name === 'Estadística' || name === 'Exportar' ? 'Reportes' : name;
  await page.getByRole('tab', { name: target }).click();
}

/** Va a una sección de Ajustes: «Este equipo», «Listas», «Datos» o «Administración». */
export async function ajustes(page, seccion) {
  await tab(page, 'Ajustes');
  await page.locator('.ajnav').getByRole('tab', { name: seccion }).click();
}

/** Selecciona un operativo existente o crea uno nuevo en un diálogo de Pacientes. */
async function pickDialogOperativo(page, selectId, inputId, { operativo, newOperativo }) {
  if (newOperativo) {
    await page.locator(selectId).selectOption('__nuevo');
    await page.locator(inputId).fill(newOperativo);
  } else if (operativo !== undefined) {
    await page.locator(selectId).selectOption(operativo);
  }
}

/**
 * Ingresa un paciente desde el diálogo de Pacientes (`+ Ingresar paciente`).
 * Si se indica `operativo`, `newOperativo` o `queue: true`, queda «Por atender»
 * en esa fecha; si no, crea solo la ficha del paciente y la deja desplegada.
 */
export async function registerPatient(page, opts = {}) {
  await tab(page, 'Pacientes');
  await page.locator('#regAdd').click();
  await expect(page.locator('#patDlg')).toBeVisible();
  if (opts.rut) {
    await page.locator('#ing_rut').fill(opts.rut);
    await page.locator('#ing_rut').blur();
  }
  const fields = [
    ['#ing_nombres', opts.nombre],
    ['#ing_apellido_paterno', opts.apellidoPaterno],
    ['#ing_apellido_materno', opts.apellidoMaterno],
    ['#ing_fnac', opts.fnac],
    ['#ing_fono', opts.fono],
  ];
  for (const [sel, val] of fields) if (val) await page.locator(sel).fill(val);
  if (opts.sexo) await page.locator(`#ingSexo button[data-v="${opts.sexo}"]`).click();
  await pickDialogOperativo(page, '#ingOp', '#ingOpNew', opts);
  if (opts.queue) await page.locator('#ingQueue').check();
  if (opts.fecha) await page.locator('#ingFecha').fill(opts.fecha);
  await page.locator('#ingAdd').click();
  await expect(page.locator('#patDlg')).toBeHidden();
}

/**
 * Inicia una nueva atención desde la ficha desplegada en Pacientes, eligiendo
 * operativo (o creando uno nuevo) y fecha, y aterriza en Atención.
 */
export async function startNewAttention(page, { operativo, newOperativo, fecha = '2026-11-14' } = {}) {
  await page.locator('#patNew').click();
  await expect(page.locator('#newAttDlg')).toBeVisible();
  await pickDialogOperativo(page, '#naOp', '#naOpNew', { operativo, newOperativo });
  if (fecha) await page.locator('#naFecha').fill(fecha);
  await page.locator('#naOk').click();
  await expect(page.locator('#newAttDlg')).toBeHidden();
  await expect(page.locator('#atWork')).toBeVisible();
}

/** Ingresa un paciente desde Pacientes y abre una nueva atención lista en Atención. */
export async function fillPatient(page, opts = {}) {
  await registerPatient(page, {
    nombre: opts.nombre,
    apellidoPaterno: opts.apellidoPaterno,
    apellidoMaterno: opts.apellidoMaterno,
    rut: opts.rut,
    fnac: opts.fnac,
    sexo: opts.sexo,
    fono: opts.fono,
  });
  await startNewAttention(page, {
    operativo: opts.operativo,
    newOperativo: opts.newOperativo,
    fecha: opts.fecha === undefined ? '2026-11-14' : opts.fecha,
  });
}

export async function save(page) {
  await page.locator('#bSave').click();
}

/** Activa la sincronización con la contraseña de prueba. */
export async function activateSync(page) {
  await ajustes(page, 'Este equipo');
  await page.locator('#syncPass').fill(TEST_PASS);
  await page.locator('#syncOn').click();
  await expect(page.locator('#syncState')).toHaveText(/Activa|Sincronizando/, { timeout: 20_000 });
  await expect(page.locator('#syncBadge')).toHaveText('Sincronizado', { timeout: 20_000 });
}

export async function syncNow(page) {
  await ajustes(page, 'Este equipo');
  await page.locator('#syncNowBtn').click();
  await expect(page.locator('#syncBadge')).toHaveText('Sincronizado', { timeout: 20_000 });
}

/** Despliega la ficha de un paciente en la lista de Pacientes (si no lo estaba). */
export async function showPatientRecord(page, nombre) {
  await tab(page, 'Pacientes');
  const row = page.locator('#regList button[data-p]', { hasText: nombre });
  if ((await row.getAttribute('aria-expanded')) !== 'true') await row.click();
  await expect(row).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#patCard h2')).toHaveText(nombre);
}

/** Abre la atención más reciente de un paciente (Pacientes → paciente → atención). */
export async function openPatient(page, nombre) {
  await showPatientRecord(page, nombre);
  await page.locator('#patAttentions .pmain').first().click();
  await expect(page.locator('#tbName')).toHaveText(nombre);
}

/** Espera a que el navegador dibuje dos cuadros (los ajustes de diseño que corren en el siguiente cuadro ya se aplicaron). */
export async function nextFrames(page) {
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(undefined)))));
}
