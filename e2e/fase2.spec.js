import { test, expect } from './fixtures.js';
import { openApp, tab, activateSync, syncNow, fillPatient, save, showPatientRecord, ajustes } from './helpers.js';
import { totpAt } from '../src/lib/totp.js';

const RUT = '17.752.753-K';
const NOMBRE = 'Dra. Admin Fase2';

async function setupAdminAccount(page) {
  await openApp(page);
  await activateSync(page);
  await ajustes(page, 'Este equipo');
  await page.locator('#acctActivateBtn').click();
  await page.locator('#dlg_rut').fill(RUT);
  await page.locator('#dlg_nombres').fill(NOMBRE);
  await page.locator('#dlgOk').click();
  await page.locator('#msgDlg').getByRole('button', { name: 'Activar' }).click();
  await expect(page.locator('#msgTitle')).toHaveText('Cuentas activadas', { timeout: 25_000 });
  const temp = await page.locator('#msgCopy').inputValue();
  await page.locator('#msgOk').click();

  // M-10: Aviso de privacidad Art. 14 ter visible ANTES de entrar.
  await expect(page.locator('#loginDlg')).toBeVisible({ timeout: 20_000 });
  await page.locator('#loginPrivacy').click();
  await expect(page.locator('#privacyDlg')).toBeVisible();
  await expect(page.locator('#privacySections')).toContainText('Hospital Hanga Roa');
  await expect(page.locator('#privacySections')).toContainText('Eloísa');
  await page.locator('#privacyCloseBtn').click();

  await page.locator('#loginRut').fill(RUT);
  await page.locator('#loginPass').fill(temp);
  await page.locator('#loginGo').click();
  await expect(page.locator('#pwForm')).toBeVisible({ timeout: 25_000 });
  await page.locator('#pwNew').fill('Fase2#2026');
  await page.locator('#pwNew2').fill('Fase2#2026');
  await page.locator('#pwGo').click();
  await expect(page.locator('#totpSetupForm')).toBeVisible({ timeout: 25_000 });
  const rawKey = (await page.locator('#totpManual').textContent()) || '';
  const secret = rawKey.replace(/\s+/g, '');
  await page.locator('#totpSetupCode').fill(totpAt(secret, Date.now()));
  await page.locator('#totpSetupGo').click();
  await expect(page.locator('#totpCodesForm')).toBeVisible({ timeout: 25_000 });
  await page.locator('#totpCodesDone').click();
  await expect(page.locator('#loginDlg')).toBeHidden();
  return { secret };
}

test('M-10, M-11, M-12 y M-13: privacidad Art. 14 ter, ARSOP/bloqueo, auditoría por paciente, alertas, k-anonimato y rotación K', async ({
  page,
}) => {
  await setupAdminAccount(page);

  // M-10: banner de deber de reserva visible hasta confirmar compromiso.
  await expect(page.locator('#confBanner')).toBeVisible();
  await page.locator('#confOpenBtn').click();
  await expect(page.locator('#privacyDlg')).toBeVisible();
  await page.locator('#privacyAgree').check();
  await page.locator('#privacyAcceptBtn').click();
  await expect(page.locator('#confBanner')).toBeHidden({ timeout: 15_000 });

  // Crear atención con topónimo local de Rapa Nui para probar M-13 (scrubbing + k-anonimato) y M-11 (ARSOP/bloqueo).
  await fillPatient(page, { nombre: 'Paciente Rapa Fase2', rut: '123456785' });
  await page.locator('#paciente_edad').fill('62');
  await page.locator('#motivo_consulta').fill('Control visual, vive en Hanga Roa Otai cerca de Anakena.');
  await save(page);
  await syncNow(page);

  // M-13: Vista previa seudonimizada oculta topónimos Rapa Nui y advierte k < 5.
  await tab(page, 'Reportes');
  await page.locator('#anCard summary').click();
  await page.locator('#anPreview').click();
  await expect(page.locator('#anPre')).toContainText('[LUGAR]');
  await expect(page.locator('#anPre')).not.toContainText('Anakena');
  await expect(page.locator('#anKAnon')).toBeVisible();
  await expect(page.locator('#anKAnon')).toContainText('k-anonimato');

  // M-11: Desde Pacientes, registrar solicitud ARSOP + bloqueo temporal, luego verificar exclusión y tablero 30 días.
  await tab(page, 'Pacientes');
  await showPatientRecord(page, 'Paciente Rapa Fase2');
  await page.locator('#patArsop').click();
  await page.locator('#dlg_tipo').selectOption('oposicion');
  await page.locator('#dlg_detalle').fill('Solicita bloqueo temporal mientras revisa antecedentes en OIRS.');
  await page.locator('#dlg_bloquear').selectOption('si');
  await page.locator('#dlgOk').click();
  await expect(page.locator('#patCardInfo')).toContainText('Tratamiento bloqueado (ARSOP)');

  // Al abrir su atención aparece el aviso de bloqueo temporal ARSOP.
  await page.locator('#patAttentions .pmain').first().click();
  await expect(page.locator('#blockedBanner')).toBeVisible();
  await expect(page.locator('#blockedBanner')).toContainText('Tratamiento bloqueado temporalmente');

  // En Reportes, la atención del paciente bloqueado queda excluida de exportación seudonimizada.
  await tab(page, 'Reportes');
  await page.locator('#anPreview').click();
  await expect(page.locator('#anKAnon')).toContainText('excluyeron 1 atención');

  // En Pacientes: consultar historial completo de accesos del paciente (sin tope de 62 días).
  await syncNow(page);
  await tab(page, 'Pacientes');
  await showPatientRecord(page, 'Paciente Rapa Fase2');
  await page.locator('#patAudit').click();
  await expect(page.locator('#audResult')).toContainText('Historial completo de accesos', { timeout: 20_000 });
  await expect(page.locator('#audAlerts')).toBeVisible();

  // M-11: Tablero ARSOP en Ajustes → Administración muestra solicitud con plazo 30 días y permite resolverla.
  await expect(page.locator('#arsopCard')).toBeVisible();
  await expect(page.locator('#arsopList')).toContainText('Paciente Rapa Fase2');
  await expect(page.locator('#arsopList')).toContainText('Quedan 30 d');
  await page.locator('#arsopList button', { hasText: 'Gestionar' }).first().click();
  await page.locator('#dlg_estado').selectOption('resuelta');
  await page.locator('#dlg_resolucion').fill('Solicitud respondida dentro de plazo legal.');
  await page.locator('#dlgOk').click();
  await expect(page.locator('#arsopList')).toContainText('Resuelta');

  // M-12: Tarjeta de seguridad muestra PBKDF2 600.000 y permite rotar la llave K del equipo.
  await expect(page.locator('#securityCard')).toBeVisible();
  await expect(page.locator('#secStatus')).toContainText('600.000');
  await page.locator('#rotateKeyBtn').click();
  await page.locator('#dlg_actual').fill('Fase2#2026');
  await page.locator('#dlgOk').click();
  await expect(page.locator('#msgTitle')).toHaveText('Confirmar rotación de llave (K)');
  await page.locator('#msgDlg').getByRole('button', { name: 'Sí, rotar llave' }).click();
  await expect(page.locator('#msgTitle')).toHaveText('Llave de cifrado rotada', { timeout: 30_000 });
  const copyOut = await page.locator('#msgCopy').inputValue();
  expect(copyOut).toContain('Nueva contraseña de respaldo del equipo:');
  await page.locator('#msgOk').click();
});
