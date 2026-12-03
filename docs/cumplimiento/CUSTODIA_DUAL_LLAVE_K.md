# Procedimiento de Custodia Dual y Rotación de Llave Maestra (`K`) (`M-15`)

**Establecimiento:** Hospital Hanga Roa — Servicio de Salud Metropolitano Oriente (SSMO)  
**Objetivo:** Asegurar disponibilidad continua de la plataforma ante ausencia o recambio de administradores, impidiendo que una sola persona o el proveedor de infraestructura pueda descifrar datos clínicos o tomar control no auditado del sistema.

---

## 1. Inventario de secretos criptográficos y separación de responsabilidades

| Secreto | Dónde vive | Qué protege | Quién lo conoce / gestiona |
|---|---|---|---|
| **Contraseña del equipo (deriva `K` y token de equipo)** | Nunca en el servidor; solo derivada en el navegador (`src/sync/crypto.js`) y envuelta por cuenta (`src/sync/accountCrypto.js`) | Cifrado E2EE de todas las fichas, atenciones, adjuntos y perfiles | **Custodia dual física** (ver §2). No se comparte por correo ni mensajería instantánea. |
| **`SYNC_TOKEN_SHA256`** | Variable de entorno del servidor (`netlify/functions/sync.mjs`, `scripts/server-onprem.mjs`) | Huella SHA-256 del token del equipo (solo permite activar la primera cuenta o validar sincronización heredada; **no permite descifrar datos**) | Administración TI / plataforma |
| **`ACCOUNTS_SERVER_SECRET`** | Variable de entorno dedicada (`src/sync/accounts/secrets.js`, `M-12`) | Firma de tokens de sesión, verificadores HMAC de claves y huellas de RUT/IP | Administración TI / plataforma (independiente de la frase del equipo) |
| **`TOTP_ENC_KEY`** | Variable de entorno dedicada (`src/sync/accounts/secrets.js`, `M-12`) | Cifrado AES-256-GCM en reposo de los secretos TOTP (Google Authenticator) en el almacén | Administración TI / plataforma (rotación compatible sin expulsar usuarios existentes) |
| **Llave local del PC (`D`)** | Envuelta en `localStorage` (`src/storage/pcVault.js`), nunca en claro | Cifrado local de IndexedDB y `localStorage` en cada box | Automática por PC; se abre solo tras validar clave personal + 2FA |

---

## 2. Custodia dual física de la frase maestra del equipo (`K`)

1. Al inicializar o rotar la llave del equipo (`K`), la frase generada (`XXXXX-XXXXX-XXXXX-XXXXX`) se divide en **dos mitades complementarias** (o se resguarda en sobre físico sellado con firma cruzada):
   - **Custodio A:** Jefatura de Servicio / Coordinación Clínica de Rondas (Hospital Hanga Roa).
   - **Custodio B:** Dirección del Establecimiento / Referente TI SSMO.
2. Ningún custodio por sí solo puede reconstruir la frase completa ni ejecutar `scripts/recover-admin.mjs` sin registro formal.
3. Cada apertura de sobre físico exige acta firmada por ambos custodios indicando fecha, motivo y cuenta beneficiaria.

---

## 3. Recuperación de emergencia de administrador (`scripts/recover-admin.mjs`)

Solo procede si **todos** los administradores activos perdieron acceso (clave o 2FA):
1. Ambos custodios autorizan la apertura del resguardo físico y ejecutan `scripts/recover-admin.mjs` con la contraseña del equipo.
2. El script registra obligatoriamente el evento auditable `usuario.recuperar`, el cual dispara automáticamente una alerta de severidad **alta** en **Registro de accesos y alertas** (`src/core/auditAlerts.js`).
3. El administrador recuperado debe establecer una nueva clave personal y enrolar un nuevo segundo factor TOTP de inmediato.

---

## 4. Rotación asistida de la llave de cifrado del equipo (`K`) (`M-12`)

Debe ejecutarse **anualmente**, ante sospecha de exposición de `K`, o tras desvinculación de un custodio:

1. **Preparación:** asegurar que todos los boxes hayan sincronizado sus cambios pendientes y descargar un respaldo cifrado de seguridad.
2. **Ejecución desde un PC de administración:** ir a **Ajustes → Administración → Seguridad criptográfica y rotación de llave (`K`)** y pulsar **Rotar llave de cifrado del equipo (`K`)**.
3. **Qué realiza automáticamente la aplicación (`src/sync/accountSession.js`, `src/sync/accounts/admin.js`, `src/storage/pcVault.js`):**
   - Genera una nueva frase maestra aleatoria (`K_nueva`) y deriva su llave AES-256-GCM y huella `SYNC_TOKEN_SHA256`.
   - Re-cifra los perfiles de todas las cuentas activas con `K_nueva` y actualiza la envoltura del administrador actual.
   - Emite claves temporales de un solo uso para el resto de cuentas activas y **cierra inmediatamente todas sus sesiones abiertas** (`motivo: 'rotacion_clave'`).
   - Re-envuelve la bóveda local del PC (`rewrapTeamKey`) y limpia/resube los espacios cifrados en el servidor (`clear_space` + sincronización completa con `K_nueva`).
4. **Cierre en servidor y custodia:**
   - Actualizar `SYNC_TOKEN_SHA256` en el servidor (Netlify o `scripts/server-onprem.mjs`) con la huella entregada al finalizar la rotación.
   - Entregar a cada usuario activo su clave temporal por canal seguro (deberá definir clave nueva al reingresar).
   - Sellar la nueva frase maestra bajo el esquema de **custodia dual física** (§2) y destruir el sobre anterior.
