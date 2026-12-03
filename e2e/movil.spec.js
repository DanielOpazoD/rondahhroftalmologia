import { test, expect } from './fixtures.js';
import { openApp, fillPatient } from './helpers.js';

test('en el celular las pestañas van abajo y la barra usa iconos', async ({ page }) => {
  await openApp(page);
  const nav = page.locator('nav');
  const box = await nav.boundingBox();
  const vh = page.viewportSize().height;
  expect(box.y + box.height).toBeGreaterThan(vh - 5);
  // Sin desborde horizontal en Pacientes.
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  // En Atención con un paciente activo, la barra usa solo iconos y no desborda.
  await fillPatient(page, { nombre: 'Paciente Móvil' });
  await expect(page.locator('#bSave span')).toBeHidden();
  await expect(page.locator('#bSave')).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});
