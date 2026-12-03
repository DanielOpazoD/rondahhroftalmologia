import { test, expect } from './fixtures.js';
import { openApp, tab, fillPatient, showPatientRecord, startNewAttention } from './helpers.js';

test('guardado automático: lo escrito se guarda solo tras una pausa, sin pulsar Guardar', async ({ page }) => {
  await openApp(page);
  await fillPatient(page, { nombre: 'Paciente Automático' });
  // Sin nombre ni RUT aún no se puede guardar: la barra dice por qué.
  await page.locator('#paciente_nombres').fill('');
  await page.locator('#od_pio').fill('17');
  await expect(page.locator('#tbState')).toContainText('Sin guardar');
  await page.locator('#paciente_nombres').fill('Paciente Automático');
  await expect(page.locator('#tbState')).toHaveText('Guardada', { timeout: 5000 });
  // Más cambios: se guardan solos y el historial los junta en una entrada.
  await page.locator('#od_pio').fill('21');
  await page.locator('#plan').fill('Control en 1 mes');
  await expect(page.locator('#tbState')).toHaveText('Guardada', { timeout: 5000 });
  await page.locator('#oi_pio').fill('19');
  await expect(page.locator('#tbState')).toHaveText('Guardada', { timeout: 5000 });
  await page.locator('#histCard summary').click();
  await expect(page.locator('#histList > li')).toHaveCount(2); // creada + una edición que junta todo
  await expect(page.locator('#histList')).toContainText('PIO');
  // Recargar: todo quedó guardado, sin haber pulsado «Guardar».
  await page.reload();
  await showPatientRecord(page, 'Paciente Automático');
  await page.locator('#patAttentions .pmain').first().click();
  await expect(page.locator('#od_pio')).toHaveValue('21');
  await expect(page.locator('#oi_pio')).toHaveValue('19');
  await expect(page.locator('#plan')).toHaveValue('Control en 1 mes');
});

test('guardado automático: no duplica una atención del mismo paciente ese día', async ({ page }) => {
  await page.clock.install(); // el reloj avanza a mano: comprobar que algo NO pasa sin esperar de verdad
  await openApp(page);
  await fillPatient(page, { nombre: 'Paciente Único', fecha: '2026-11-14' });
  await page.locator('#plan').fill('Primera consulta');
  await page.clock.runFor(2000);
  await expect(page.locator('#tbState')).toHaveText('Guardada', { timeout: 5000 });
  await showPatientRecord(page, 'Paciente Único');
  await startNewAttention(page, { fecha: '2026-11-14' });
  await page.locator('#plan').fill('Intento duplicado');
  await expect(page.locator('#tbState')).toContainText('continúa en la atención existente', { timeout: 5000 });
  await page.clock.runFor(2000); // más que la pausa del guardado automático (1,2 s)
  await tab(page, 'Pacientes');
  await showPatientRecord(page, 'Paciente Único');
  await expect(page.locator('#patAttentions .prow')).toHaveCount(1);
});
