# Registro de Actividades de Tratamiento — RAT (`M-15`)

**Responsable del tratamiento:** Hospital Hanga Roa — Servicio de Salud Metropolitano Oriente (SSMO)  
**Unidad usuaria:** Jefatura Servicio de Hospitalizados / Rondas y Operativos de Especialidad  
**Rol normativo del sistema:** **Plataforma satélite transitoria (Opción A)** subordinada a la ficha clínica oficial **Eloísa** (Ley N° 20.584 y DS N° 41/2012 MINSAL).

---

## 1. Ficha de actividad de tratamiento

| Campo | Declaración institucional |
|---|---|
| **Nombre de la actividad** | Registro clínico y gestión de rondas y operativos de especialidad (Oftalmología y Otorrinolaringología) — Hospital Hanga Roa |
| **Finalidad** | Continuidad asistencial offline-first durante rondas médicas, emisión de documentos clínicos (PDF, constancia GES, IPD, receta), conciliación y exportación estructurada hacia **Eloísa** (incluye HL7 FHIR Core-CL con CIE-10, Ley N° 21.668) y estadística sanitaria agregada. |
| **Base de licitud** | Cumplimiento de obligación legal y prestación de acciones de salud pública: Ley N° 20.584 (Arts. 12–16), DS N° 41/2012 MINSAL, Ley N° 21.668 y Ley N° 21.719 (Art. 16 ter — datos sensibles de salud para fines asistenciales y sanitarios). |
| **Categorías de titulares** | 1) Pacientes atendidos en rondas y operativos del Hospital Hanga Roa; 2) Profesionales y personal administrativo autorizado que registra o gestiona la ronda. |
| **Categorías de datos tratados** | **Pacientes:** identificación básica (nombre completo desglosado, RUN/RUT, fecha de nacimiento, edad, sexo registral, teléfono) y datos clínicos sensibles (antecedentes, motivo de consulta, examen de especialidad, diagnósticos CIE-10, procedimientos, plan, consentimiento/rechazo informado, adendas, adjuntos diagnósticos, solicitudes ARSOP y bloqueo temporal).<br>**Funcionarios:** RUN/RUT (solo huella HMAC en servidor), nombre, rol, especialidad profesional, credenciales derivadas PBKDF2-SHA256 (600k), secreto 2FA cifrado, aceptación del deber de reserva y registro de accesos. |
| **Destinatarios y cesiones** | Integración/volcado hacia la ficha clínica electrónica oficial **Eloísa** del Hospital Hanga Roa / SSMO. No se ceden datos a terceros comerciales ni se integran analíticas externas. Exportaciones de investigación solo mediante módulo seudonimizado (`src/core/pseudonym.js`) previa evaluación de *k*-anonimato. |
| **Encargado de tratamiento actual** | Netlify Inc. (alojamiento de aplicación estática y almacén de objetos cifrados E2EE, sin acceso a la llave `K` ni a datos clínicos en claro). Plan de portabilidad y checklist DPA Art. 27 en `docs/cumplimiento/MIGRACION_INFRAESTRUCTURA_2027.md`. |
| **Transferencia internacional** | Almacenamiento de bloques cifrados en infraestructura de Netlify (EE. UU.) bajo cifrado de extremo a extremo; sujeta a DPA Art. 27 Ley N° 21.719 y puente técnico de migración 2027 a SSMO/Región Chile (`src/sync/blobStore.js`, `scripts/server-onprem.mjs`). |
| **Plazos de conservación** | **En Eloísa (ficha oficial):** mínimo 15 años conforme a Ley N° 20.584 Art. 12 y DS N° 41.<br>**En satélite Rondas HHR (Opción A):** retención operativa acotada hasta verificar el volcado y conciliación en Eloísa (`eloisa_en` / `eloisa_folio`), habilitando purga controlada tras la ventana definida por jefatura (p. ej. 60 días post-volcado) con Acta SHA-256 minimizada (`src/core/lifecycle.js`).<br>**Respaldos automáticos en servidor:** rotación a 30 días (`src/sync/backup.js`).<br>**Registro de accesos:** conservación histórica incremental consultable por paciente sin tope de 62 días (`src/sync/accounts/admin.js`). |
| **Derechos de los titulares (ARSOP)** | Acceso (copia íntegra ZIP con PDFs, JSON portable y HL7 FHIR Core-CL en `src/core/patientDossier.js`), Rectificación (adendas clínicas o corrección de ficha), Supresión/Oposición (sujeta a conservación legal de ficha clínica Art. 12 Ley 20.584), Portabilidad y Bloqueo temporal de tratamiento (`src/core/arsop.js`), con control de plazo legal de 30 días corridos. |
| **Medidas de seguridad técnicas** | E2EE AES-256-GCM (`src/sync/crypto.js`), bóveda cifrada local por PC (`src/storage/pcVault.js`), 2FA TOTP obligatorio (`src/lib/totp.js`), PBKDF2-SHA256 600.000 iteraciones (`src/sync/accountCrypto.js`), segregación de roles servidor/cliente (`src/sync/server.js`, `src/core/permissions.js`), alertas de anomalías (`src/core/auditAlerts.js`), CSP estricta sin recursos externos y rotación asistida de llave `K`. |

---

## 2. Control de versiones del RAT

| Versión | Fecha | Cambio principal | Responsable |
|---|---|---|---|
| 1.0 | 2026-12-03 | Emisión inicial tras cierre de Fases 0–3 (`M-01` a `M-16`), Opción A satélite hacia Eloísa | Jefatura / Equipo Técnico HHR |
