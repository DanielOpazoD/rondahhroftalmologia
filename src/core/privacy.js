/**
 * Aviso de Transparencia (Art. 14 ter Ley N° 21.719) y Compromiso de
 * Confidencialidad / Deber de Reserva (Ley N° 20.584 Arts. 12–13 y DS N° 41/2012).
 *
 * Contenido estructurado de referencia institucional para el Hospital Hanga Roa
 * (Servicio de Salud Metropolitano Oriente — Opción A: satélite hacia Eloísa).
 */

/** Versión vigente del aviso y compromiso de confidencialidad (cambiar exige nueva aceptación). */
export const PRIVACY_NOTICE_VERSION = '2026-12-v1';

/**
 * Secciones del Aviso de Transparencia Art. 14 ter Ley N° 21.719.
 * @type {readonly {id: string, title: string, body: string}[]}
 */
export const PRIVACY_NOTICE_SECTIONS = Object.freeze([
  {
    id: 'responsable',
    title: '1. Responsable del tratamiento',
    body: 'Hospital Hanga Roa — Servicio de Salud Metropolitano Oriente (SSMO), Simón Paoa S/N, Rapa Nui, Chile. Consultas de privacidad y ejercicio de derechos: OIRS / Dirección Hospital Hanga Roa y Delegado de Protección de Datos (DPD) del SSMO.',
  },
  {
    id: 'finalidad',
    title: '2. Finalidad y ciclo de vida (Opción A · Satélite hacia Eloísa)',
    body: 'Esta aplicación opera como plataforma de apoyo para rondas de especialidad y contingencia clínica. La Ficha Clínica Electrónica oficial y responsable de la custodia legal de 15 años (Ley N° 20.584 Art. 13) es Eloísa. Las atenciones registradas aquí se cierran, se vuelcan a Eloísa y luego se purgan de forma controlada con Acta de Purga verificable.',
  },
  {
    id: 'licitud',
    title: '3. Base de licitud y categorías de datos',
    body: 'Tratamiento realizado por un órgano público de salud en cumplimiento de funciones legales asistenciales (Ley N° 20.584, DS N° 41/2012 MINSAL y Ley N° 21.719 / Ley N° 19.628). Incluye identificación del paciente (RUT, nombre, fecha de nacimiento, sexo, teléfono) y antecedentes clínicos de la ronda.',
  },
  {
    id: 'seguridad',
    title: '4. Seguridad, cifrado y alojamiento',
    body: 'Los datos clínicos se cifran de extremo a extremo en el equipo con AES-256-GCM (llave K nunca enviada al servidor), con bóveda local cifrada por PC, cuentas nominativas, segundo factor obligatorio (Google Authenticator TOTP), PBKDF2-SHA256 de 600.000 iteraciones y registro inmutable de accesos. El alojamiento transitorio en nube cifrada (Netlify Blobs) almacena únicamente bloques cifrados y se encuentra sujeto a gobernanza SSMO y purga post-Eloísa.',
  },
  {
    id: 'arsop',
    title: '5. Derechos ARSOP gratuitos del titular (Ley N° 21.719)',
    body: 'Toda persona tiene derecho gratuito de Acceso (copia íntegra del expediente y registro de accesos), Rectificación, Supresión/Bloqueo temporal cuando proceda conforme a la Ley N° 20.584, Oposición y Portabilidad. El establecimiento debe responder dentro de 30 días corridos.',
  },
]);

/** Texto del compromiso de confidencialidad y deber de reserva para funcionarios y especialistas visitantes. */
export const CONFIDENTIALITY_PLEDGE =
  'Declaro conocer el Aviso de Transparencia (Ley N° 21.719 Art. 14 ter) y mi deber legal de reserva sobre la ficha clínica y los datos sensibles de los pacientes del Hospital Hanga Roa (Ley N° 20.584 Arts. 12–13 y Estatuto Administrativo). Me comprometo a utilizar este sistema solo con fines asistenciales u operativos autorizados, no extraer ni divulgar datos por canales no institucionales, bloquear la sesión al ausentarme y reportar de inmediato cualquier incidente de seguridad.';

/**
 * ¿Esta cuenta aún debe confirmar la versión vigente del compromiso de confidencialidad?
 * Sin cuenta (modo local o práctica) devuelve false.
 * @param {{confidencialidadVersion?: string | null} | null | undefined} user
 */
export function needsConfidentialityAcceptance(user) {
  if (!user) return false;
  return user.confidencialidadVersion !== PRIVACY_NOTICE_VERSION;
}
