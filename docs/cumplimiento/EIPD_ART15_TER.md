# Evaluación de Impacto en Protección de Datos — EIPD (Art. 15 ter Ley N° 21.719) (`M-15`)

**Responsable del tratamiento:** Hospital Hanga Roa — Servicio de Salud Metropolitano Oriente (SSMO)  
**Sistema evaluado:** Plataforma satélite de rondas y operativos de especialidad (`Rondas HHR`)  
**Modelo operativo aprobado:** **Opción A** — Satélite clínico transitorio con volcado y conciliación hacia la ficha clínica electrónica oficial (**Eloísa**), seguido de purga controlada con Acta verificable por SHA-256.  
**Fecha de elaboración:** Diciembre 2026 · **Periodicidad de revisión:** Anual o ante cambio arquitectónico mayor.

---

## 1. Descripción sistemática del tratamiento y finalidad

- **Finalidad:** Registrar atenciones ambulatorias, procedimientos, formularios GES/IPD/recetas y adjuntos durante rondas médicas de especialidad (Oftalmología y Otorrinolaringología piloto) en el Hospital Hanga Roa, asegurando operación **offline-first** ante cortes de conectividad en Rapa Nui y facilitando el volcado estructurado (texto, PDF y HL7 FHIR Core-CL con CIE-10) a la ficha oficial **Eloísa**.
- **Naturaleza de los datos:** Datos personales identificatorios básicos (nombre, RUN/RUT, fecha de nacimiento, sexo registral, teléfono) y datos sensibles de salud (anamnesis, examen, diagnósticos CIE-10, procedimientos, consentimiento informado, adjuntos diagnósticos). Por principio de minimización, se omiten datos complementarios no exigidos por el flujo de ronda.
- **Volumen y flujo:** Equipos clínicos y de admisión en boxes del Hospital Hanga Roa sincronizan cambios cifrados mediante CRDT campo a campo (`src/core/merge.js`). El servidor no posee la llave de descifrado clínico (`K`).

---

## 2. Evaluación de necesidad y proporcionalidad

| Principio (Art. 3 Ley 21.719) | Control implementado en la plataforma |
|---|---|
| **Licitud y finalidad** | Atención en salud y continuidad asistencial (Ley N° 20.584 y Art. 16 ter Ley N° 21.719). Aviso de Transparencia Art. 14 ter visible antes del ingreso (`src/core/privacy.js`, `src/ui/privacyView.js`). |
| **Proporcionalidad y minimización** | Solo campos clínicos esenciales; estadísticas por defecto agregadas sin nombres ni RUT (`M-02`); actas de purga sin PII (`src/core/lifecycle.js`); limpieza de topónimos de Rapa Nui y alerta de *k*-anonimato (`k < 5`) en seudonimización (`src/core/pseudonym.js`). |
| **Exactitud e integridad clínica** | Anulación lógica auditable con motivo obligatorio (`M-01`), cierre clínico inmutable con adendas fechadas y firmadas (`M-06`), hora clínica en zona horaria `Pacific/Easter` (`M-07`) y bitácora por atención (`src/core/audit.js`). |
| **Limitación del plazo de conservación** | Conciliación explícita con folio Eloísa y purga controlada exclusiva de registros volcados (`src/core/lifecycle.js`). |
| **Seguridad y confidencialidad** | Cifrado E2EE AES-256-GCM en tránsito y reposo, bóveda cifrada por PC (`src/storage/pcVault.js`), 2FA TOTP obligatorio (`src/lib/totp.js`), PBKDF2-SHA256 600.000 iteraciones (`src/sync/accountCrypto.js`), segregación de roles en servidor (`src/sync/server.js`) y compromiso de deber de reserva (`M-10`). |

---

## 3. Matriz de riesgos y controles mitigantes

| ID | Riesgo identificado | Nivel inherente | Controles técnicos y organizativos implementados | Nivel residual |
|---|---|---|---|---|
| R-01 | Acceso no autorizado al servidor o filtración de la base en la nube | Alto | Cifrado E2EE cliente-servidor (`src/sync/crypto.js`), huellas HMAC de RUT/IP, secretos separados (`ACCOUNTS_SERVER_SECRET`, `TOTP_ENC_KEY` en `src/sync/accounts/secrets.js`), bóveda local cifrada solo tras 2FA. | **Bajo** |
| R-02 | Robo, extravío o acceso físico a un PC del box clínico | Alto | Cifrado local de IndexedDB y `localStorage` con llave `D` (`src/storage/sealed.js`, `src/storage/pcVault.js`), cuentas locales v2 cifradas, bloqueo por inactividad con vaciado de memoria y envío previo de auditoría (`M-05`). | **Bajo** |
| R-03 | Acceso excesivo de personal administrativo o visitante vencido | Medio-Alto | RBAC cliente y servidor (`src/core/permissions.js`, `src/sync/server.js`: bloquea `*-adjuntos`, `purge` y `clear_space`), cuentas de ronda con fecha de vencimiento automática (`expiraEn`, `M-09`). | **Bajo** |
| R-04 | Alteración o borrado indebido de antecedentes clínicos | Alto | Anulación lógica auditable sin borrado destructivo (`M-01`), cierre clínico inmutable + adendas (`M-06`), purga bloqueada para registros no volcados a Eloísa. | **Bajo** |
| R-05 | Reidentificación en informes o exportaciones para investigación/gestión | Medio-Alto | Exportación agregada por defecto (`M-02`), seudonimización con `scrubText` (incluye topónimos locales de Rapa Nui) y alerta de *k*-anonimato `k < 5` (`M-13`). | **Bajo-Medio** |
| R-06 | Incumplimiento de plazos ARSOP o falta de trazabilidad por paciente | Medio | Módulo ARSOP con cálculo de plazo legal de 30 días corridos, bloqueo temporal de tratamiento (`src/core/arsop.js`) y auditoría histórica por paciente sin tope de 62 días (`M-11`). | **Bajo** |
| R-07 | Transferencia internacional de datos (servidor Netlify EE. UU.) | Medio | E2EE sin llave en el proveedor, guía y adaptadores portables SSMO/Chile (`src/sync/blobStore.js`, `scripts/server-onprem.mjs`) y checklist DPA Art. 27 (`docs/cumplimiento/MIGRACION_INFRAESTRUCTURA_2027.md`). | **Bajo-Medio** |

---

## 4. Dictamen y seguimiento

Con las medidas `M-01` a `M-16` implementadas y verificadas en pruebas automatizadas, el riesgo residual global se clasifica como **Bajo / Controlado** bajo el modelo satélite Opción A.  
**Acciones pendientes de gobernanza institucional (SSMO):**
1. Suscripción/validación del DPA Art. 27 mientras se utilice Netlify, o ejecución de la migración a infraestructura SSMO/Chile conforme a `docs/cumplimiento/MIGRACION_INFRAESTRUCTURA_2027.md`.
2. Custodia física dual de la llave `K` conforme a `docs/cumplimiento/CUSTODIA_DUAL_LLAVE_K.md`.
3. Designación y registro del canal DPD SSMO / OIRS para tramitación de solicitudes ARSOP y brechas.
