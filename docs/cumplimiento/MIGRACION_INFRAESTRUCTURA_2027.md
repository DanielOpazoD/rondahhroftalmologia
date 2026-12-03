# Guía Técnica de Migración 2027 y Checklist DPA Art. 27 (`M-14`)

**Establecimiento:** Hospital Hanga Roa — Servicio de Salud Metropolitano Oriente (SSMO)  
**Ámbito:** Plataforma satélite de rondas y operativos clínicos (`Rondas HHR`)  
**Marco normativo:** Ley N° 21.719 (Arts. 14 quater, 15 bis, 27 y 28 — vigencia 1 de diciembre de 2026 / evaluación 2027), Ley N° 20.584 y DS N° 41/2012 MINSAL.

---

## 1. Situación actual y arquitectura desacoplada

La lógica de servidor (`src/sync/server.js`, `src/sync/accounts.js` y `src/sync/backup.js`) opera sobre una interfaz mínima de almacenamiento de 5 métodos (`BlobStore`: `list`, `get`, `getWithMetadata`, `setJSON`, `delete`) con concurrencia optimista (`etag`, `onlyIfMatch`, `onlyIfNew`), encapsulada en `src/sync/blobStore.js`.

Actualmente, las cuatro funciones de producción (`netlify/functions/sync.mjs`, `netlify/functions/cuentas.mjs`, `netlify/functions/backup.mjs` y `netlify/functions/backup-adjuntos.mjs`) envuelven `@netlify/blobs` mediante `createBlobStore(...)`. El servidor almacena **únicamente bloques cifrados de extremo a extremo** (AES-256-GCM con llave `K` derivada fuera del servidor), huellas HMAC de RUT/IP y metadatos de sesión sin datos clínicos en claro.

---

## 2. Opciones de migración de infraestructura (cero bloqueo de proveedor)

### Opción 1 — Servidor institucional on-premise (SSMO / Hospital Hanga Roa)
Ejecuta el mismo paquete estático `dist/` y los mismos endpoints `/api/sync/:action` y `/api/cuentas/:action` en un servidor Linux/Node.js ≥ 20 del SSMO, sin Netlify:

1. **Adaptador de disco atómico:** `scripts/fs-blob-store.mjs` (`createFsBlobStore`) persiste los objetos cifrados bajo `DATA_DIR` con escritura atómica (`writeFile` temporal + `rename`), `etag` SHA-256 y bloqueos por clave.
2. **Servidor autónomo:** `scripts/server-onprem.mjs` levanta la aplicación y las APIs detrás de un proxy inverso institucional TLS 1.3 (Nginx/Caddy/HAProxy con certificado SSMO).
3. **Verificación previa obligatoria:**
   ```bash
   DATA_DIR=/var/lib/hhr-rondas node scripts/server-onprem.mjs --check-store
   ```
   Ejecuta `verifyBlobStoreConformance` (`src/sync/blobStore.js`) y valida todas las garantías de concurrencia optimista antes de abrir acceso clínico.
4. **Respaldos programados:** invocar periódicamente `dailyBackup`, `backupAttachments` y `backupAuditLog` (`src/sync/backup.js`) mediante `cron` / `systemd timer` hacia un volumen separado o almacenamiento institucional.

### Opción 2 — Nube con región en Chile o Sudamérica (S3 / MinIO / Cloud Object Storage)
Conecta `scripts/server-onprem.mjs` a un gateway HTTP/REST sobre almacenamiento de objetos en región Chile usando `createHttpBlobStore` (`src/sync/blobStore.js`):
- Configurar `BLOB_STORE_URL` y `BLOB_STORE_TOKEN` (más `BLOB_STORE_NAMESPACE` opcional).
- Verificar conformidad con `node scripts/server-onprem.mjs --check-store`.
- Configurar las mismas variables de secretos separados: `SYNC_TOKEN_SHA256`, `ACCOUNTS_SERVER_SECRET` y `TOTP_ENC_KEY`.

---

## 3. Procedimiento de migración sin pérdida de datos

1. **Congelar escrituras brevemente** (ventana fuera de ronda activa, 10–15 minutos).
2. **Descargar respaldo cifrado íntegro** desde un PC de administración (y verificar último respaldo diario del servidor en `scripts/restore-backup.mjs`).
3. **Aprovisionar destino** (SSMO on-premise o nube Región Chile) con los secretos separados (`SYNC_TOKEN_SHA256`, `ACCOUNTS_SERVER_SECRET`, `TOTP_ENC_KEY`) y correr `--check-store`.
4. **Restaurar blobs cifrados** (atenciones, fichas, cuentas y auditoría) en el almacén destino y validar un ingreso de prueba con 2FA.
5. **Conmutar DNS / URL institucional**, confirmar sincronización desde los boxes del hospital y retirar el sitio anterior tras 30 días de custodia verificada.

---

## 4. Checklist DPA y Transferencia Internacional (Art. 27 Ley N° 21.719) — Mientras opere en Netlify

| N° | Requisito normativo / contractual | Estado técnico en la app | Acción administrativa SSMO |
|---|---|---|---|
| 1 | Cifrado de extremo a extremo (sin acceso del proveedor a datos clínicos en claro) | Implementado (`src/sync/crypto.js`, `src/sync/accountCrypto.js`) | Adjuntar arquitectura E2EE como anexo técnico |
| 2 | Contrato de Encargado de Tratamiento (DPA Art. 15 bis) vigente con Netlify Inc. | Disponible en portal legal Netlify | Formalizar firma institucional SSMO / Jurídica |
| 3 | Base legal de transferencia internacional (Art. 27: cláusulas contractuales tipo / garantías adecuadas) | Mitigación técnica por cifrado E2EE + minimización | Incorporar Cláusulas Contractuales Tipo aprobadas por la Agencia |
| 4 | Subencargados y ubicación de datos documentados | Documentado en `docs/cumplimiento/RAT_REGISTRO_ACTIVIDADES.md` | Revisión anual por DPD SSMO |
| 5 | Secretos de servidor segregados (`ACCOUNTS_SERVER_SECRET`, `TOTP_ENC_KEY`) | Soportado en `netlify/functions/cuentas.mjs` y `netlify/functions/sync.mjs` | Configurar variables dedicadas en panel Netlify |
| 6 | Control de despliegues (sin publicación automática no revisada) | `published_deploy.locked` + `stop_builds` activos | Mantener despliegue manual controlado por jefatura/TI |
| 7 | Plan de salida y portabilidad verificada | Implementado (`src/sync/blobStore.js`, `scripts/server-onprem.mjs`) | Evaluar migración a SSMO / Región Chile en revisión 2027 |
