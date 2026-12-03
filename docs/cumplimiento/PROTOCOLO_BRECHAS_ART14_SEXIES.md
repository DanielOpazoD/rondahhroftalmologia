# Protocolo de Gestión y Notificación de Brechas de Seguridad — Art. 14 sexies Ley N° 21.719 (`M-15`)

**Establecimiento:** Hospital Hanga Roa — Servicio de Salud Metropolitano Oriente (SSMO)  
**Ámbito:** Plataforma satélite `Rondas HHR` y equipos clínicos autorizados.

---

## 1. Definición y señales de alerta temprana

Constituye una **vulneración de medidas de seguridad (brecha)** cualquier incidente que ocasione la destrucción, pérdida, alteración accidental o ilícita, comunicación o acceso no autorizado a datos personales o clínicos (incluyendo extravío/robo de un equipo, compromiso de credenciales, descarga masiva no autorizada o uso no aprobado de recuperación de administrador).

La aplicación incorpora detección automatizada en **Ajustes → Administración → Registro de accesos y alertas** (`src/core/auditAlerts.js`), que prioriza en severidad **alta** o **media**:
- Ejecución de recuperación de administrador (`usuario.recuperar` vía `scripts/recover-admin.mjs`).
- Descarga de la tabla de correspondencia de reidentificación (`exportar.correspondencia`).
- Bloqueos de cuenta (`sesion.bloqueada`) o ráfagas de ≥ 5 intentos fallidos de acceso/2FA en 60 minutos.
- Descargas masivas sensibles (≥ 3 exportaciones sensibles en 24 h o ≥ 50 registros en una sola descarga).
- Lectura acelerada de fichas/atenciones (≥ 30 aperturas por un usuario en 15 minutos).
- Operaciones administrativas de alto impacto (`operativo.purgar` o `clave_equipo.rotar`).

---

## 2. Respuesta inmediata y contención (primeras 2 horas)

1. **Identificar alcance y aislar la cuenta o equipo:**
   - Si una cuenta está comprometida: **Desactivar cuenta** en **Ajustes → Administración → Cuentas** (cierra sesiones activas en servidor y bloquea sincronización inmediata).
   - Si se comprometió el segundo factor: ejecutar **Restablecer 2FA** y **Restablecer clave**.
   - Si un equipo del box fue robado o extraviado: desactivar las cuentas que operaron en él y registrar el incidente (los datos locales en disco están cifrados bajo llave `D` protegida por 2FA/clave en `src/storage/pcVault.js`).
2. **Evaluar compromiso de la llave del equipo (`K`) o de respaldos:**
   - Si existe sospecha de exposición de la contraseña del equipo (`K`) o de un respaldo, ejecutar de inmediato **Rotar llave de cifrado del equipo (`K`)** en **Ajustes → Administración → Seguridad criptográfica** (`M-12`), actualizando `SYNC_TOKEN_SHA256` en el servidor y re-cifrando los perfiles activos (ver `docs/cumplimiento/CUSTODIA_DUAL_LLAVE_K.md`).
   - Si existe sospecha de compromiso de secretos del servidor, rotar también `ACCOUNTS_SERVER_SECRET` y `TOTP_ENC_KEY`.
3. **Preservar evidencia forense:**
   - Exportar el registro de accesos en Excel (`auditoria.exportar`) y el historial completo de los pacientes potencialmente afectados (`?obj=…`, sin tope de 62 días).
   - Conservar los logs JSON de servidor (`netlify/functions/sync.mjs`, `netlify/functions/cuentas.mjs` o `scripts/server-onprem.mjs`).

---

## 3. Evaluación de impacto y notificación legal (Art. 14 sexies Ley N° 21.719)

| Paso | Responsable | Plazo orientativo | Contenido mínimo |
|---|---|---|---|
| **1. Reporte interno inicial** | Jefatura clínica / Administrador de sistema | Inmediato (≤ 4 horas desde detección) | Fecha/hora de detección, sistema afectado, cuenta/equipo involucrado, medidas de contención aplicadas. |
| **2. Evaluación conjunta de riesgo** | Delegado de Protección de Datos (DPD) SSMO + TI SSMO + Dirección HHR | ≤ 24 horas | Determinar si hubo acceso efectivo a datos en claro (evaluando protección E2EE/cifrado local), categorías de datos sensibles involucrados y número aproximado de titulares. |
| **3. Notificación a la Agencia de Protección de Datos Personales** | DPD SSMO / Dirección (con respaldo técnico HHR) | **Por los medios más expeditos posibles y sin dilación indebida** (objetivo institucional ≤ 72 h cuando exista riesgo razonable para derechos/libertades, especialmente datos sensibles de salud) | Naturaleza de la brecha, datos y volumen afectado, punto de contacto DPD, consecuencias probables y medidas correctivas adoptadas o propuestas. |
| **4. Comunicación a los titulares afectados** | Dirección HHR / OIRS / DPD SSMO | Sin dilación indebida cuando implique datos sensibles de salud con riesgo alto y los datos no estuvieran efectivamente ininteligibles por cifrado | Lenguaje claro y sencillo: naturaleza del incidente, datos comprometidos, medidas adoptadas y canales OIRS/ARSOP de apoyo. |

---

## 4. Registro interno y cierre post-incidente

Toda brecha —requiera o no notificación externa— queda documentada en la bitácora interna de incidentes de seguridad del establecimiento (fecha, causa raíz, evidencia preservada, evaluación de cifrado, notificaciones cursadas y acciones preventivas), revisada por Jefatura y DPD SSMO antes del cierre.
