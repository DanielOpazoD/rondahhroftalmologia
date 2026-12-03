/**
 * Registro de accesos (ADR 0014): convierte los eventos y sesiones que
 * entrega el servidor en filas legibles. Puro: los nombres de personas y de
 * pacientes los resuelve quien llama (el servidor solo guarda ids).
 */

/** Qué significa cada evento y a qué grupo pertenece. */
export const EVENT_INFO = Object.freeze({
  'sesion.inicio': { label: 'Inició sesión', group: 'sesiones' },
  'sesion.inicio_local': { label: 'Inició sesión sin conexión', group: 'sesiones' },
  'sesion.fin': { label: 'Cerró sesión', group: 'sesiones' },
  'sesion.fin_local': { label: 'Cerró sesión (sin conexión)', group: 'sesiones' },
  'sesion.fallida': { label: 'Intento de ingreso fallido', group: 'sesiones' },
  'sesion.fallida_2fa': { label: 'Código 2FA incorrecto', group: 'sesiones' },
  'sesion.respaldo_2fa': { label: 'Entró con código de respaldo 2FA', group: 'sesiones' },
  'sesion.totp_activar': { label: 'Activó Google Authenticator (2FA)', group: 'sesiones' },
  'sesion.totp_reconfigurar': { label: 'Reconfiguró Google Authenticator (2FA)', group: 'sesiones' },
  'sesion.totp_respaldos': { label: 'Regeneró códigos de respaldo 2FA', group: 'sesiones' },
  'sesion.bloqueada': { label: 'Cuenta bloqueada por intentos', group: 'sesiones' },
  'sesion.clave': { label: 'Cambió su clave', group: 'sesiones' },
  'sesion.migrar_iter': { label: 'Actualizó protección de clave (PBKDF2 600k)', group: 'sesiones' },
  'sesion.confidencialidad': { label: 'Confirmó compromiso de confidencialidad (Art. 14 ter)', group: 'sesiones' },
  'sesion.bloqueo': { label: 'Bloqueó la pantalla', group: 'sesiones' },
  'sesion.desbloqueo': { label: 'Desbloqueó la pantalla', group: 'sesiones' },
  'ficha.ver': { label: 'Abrió la ficha', group: 'lecturas' },
  'ficha.copia_paciente': { label: 'Emitió expediente íntegro del paciente', group: 'lecturas' },
  'paciente.crear': { label: 'Ingresó un paciente', group: 'escrituras' },
  'paciente.editar': { label: 'Editó datos del paciente', group: 'escrituras' },
  'paciente.unir': { label: 'Unió fichas duplicadas', group: 'escrituras' },
  'paciente.eliminar': { label: 'Eliminó una ficha sin atenciones', group: 'escrituras' },
  'paciente.bloquear': { label: 'Bloqueó temporalmente el tratamiento (ARSOP)', group: 'escrituras' },
  'paciente.desbloquear': { label: 'Levantó el bloqueo de tratamiento (ARSOP)', group: 'escrituras' },
  'atencion.ver': { label: 'Abrió la atención', group: 'lecturas' },
  'atencion.pdf': { label: 'Descargó el PDF', group: 'lecturas' },
  'atencion.fhir': { label: 'Descargó HL7 FHIR Core-CL (JSON)', group: 'lecturas' },
  'atencion.nota': { label: 'Copió la nota', group: 'lecturas' },
  'atencion.cerrar': { label: 'Cerró la atención clínica', group: 'escrituras' },
  'atencion.adenda': { label: 'Agregó una adenda clínica', group: 'escrituras' },
  'atencion.eloisa': { label: 'Marcó atención volcada a Eloísa', group: 'escrituras' },
  'atencion.anular': { label: 'Anuló la atención', group: 'escrituras' },
  'atencion.eliminar': { label: 'Eliminó un preingreso', group: 'escrituras' },
  'formulario.ges': { label: 'Emitió constancia GES', group: 'lecturas' },
  'formulario.ipd': { label: 'Emitió informe IPD', group: 'lecturas' },
  'formulario.receta': { label: 'Emitió receta de lentes', group: 'lecturas' },
  'adjunto.ver': { label: 'Abrió un adjunto', group: 'lecturas' },
  'exportar.excel': { label: 'Exportó estadística agregada (Excel)', group: 'lecturas' },
  'exportar.nominal': { label: 'Exportó nómina nominal (confidencial)', group: 'lecturas' },
  'exportar.pdfs': { label: 'Descargó los PDF del operativo', group: 'lecturas' },
  'exportar.seudonimizado': { label: 'Exportó datos seudonimizados', group: 'lecturas' },
  'exportar.correspondencia': { label: 'Descargó la tabla de correspondencia (identifica pacientes)', group: 'lecturas' },
  'respaldo.descargar': { label: 'Descargó un respaldo', group: 'lecturas' },
  'respaldo.importar': { label: 'Importó un respaldo', group: 'escrituras' },
  'sync.escribir': { label: 'Guardó cambios', group: 'escrituras' },
  'usuario.crear': { label: 'Creó una cuenta', group: 'administracion' },
  'usuario.editar': { label: 'Editó una cuenta', group: 'administracion' },
  'usuario.restablecer': { label: 'Restableció una clave', group: 'administracion' },
  'usuario.restablecer_2fa': { label: 'Restableció el 2FA', group: 'administracion' },
  'cuentas.activar': { label: 'Activó las cuentas de usuario', group: 'administracion' },
  'usuario.recuperar': { label: 'Recuperó una cuenta de administrador (con la contraseña del equipo)', group: 'administracion' },
  'auditoria.ver': { label: 'Consultó el registro de accesos', group: 'administracion' },
  'auditoria.paciente': { label: 'Consultó historial completo de accesos por paciente', group: 'administracion' },
  'auditoria.exportar': { label: 'Descargó el registro de accesos (Excel)', group: 'administracion' },
  'arsop.crear': { label: 'Registró solicitud ARSOP (Ley 21.719)', group: 'administracion' },
  'arsop.resolver': { label: 'Actualizó o resolvió solicitud ARSOP', group: 'administracion' },
  'operativo.purgar': { label: 'Ejecutó purga controlada (registros en Eloísa)', group: 'administracion' },
  'clave_equipo.rotar': { label: 'Rotó la llave de cifrado del equipo (K)', group: 'administracion' },
});

export const GROUPS = Object.freeze([
  { key: '', label: 'Todo' },
  { key: 'sesiones', label: 'Sesiones' },
  { key: 'lecturas', label: 'Lecturas y descargas' },
  { key: 'escrituras', label: 'Cambios guardados' },
  { key: 'administracion', label: 'Administración' },
]);

/**
 * @typedef {{t: number, ev: string, u?: string, s?: string, obj?: string, n?: number, esp?: string, at?: number, off?: boolean, det?: Record<string, unknown>}} EventoAcceso
 * @typedef {{id: string, uid: string, inicio: number, ultimo: number, exp: number, fin?: number, motivo?: string}} SesionAcceso
 */

/** @param {string} ev */
const info = (ev) => /** @type {Record<string, {label: string, group: string}>} */ (EVENT_INFO)[ev] || { label: ev, group: '' };

/**
 * Filas de eventos, de la más reciente a la más antigua.
 * @param {EventoAcceso[]} eventos
 * @param {{userName: (uid: string | undefined) => string, objectLabel: (e: EventoAcceso) => string,
 *   group?: string, uid?: string, query?: (text: string) => boolean}} o
 */
export function eventRows(eventos, { userName, objectLabel, group = '', uid = '', query }) {
  return eventos
    .filter((e) => (!group || info(e.ev).group === group) && (!uid || e.u === uid))
    .map((e) => {
      const detail = [objectLabel(e), e.n !== undefined && e.ev === 'sync.escribir' ? `${e.n} ${e.n === 1 ? 'elemento' : 'elementos'}` : '']
        .filter(Boolean)
        .join(' · ');
      return {
        t: e.t,
        persona: e.u ? userName(e.u) : e.ev === 'cuentas.activar' ? 'Contraseña del equipo' : 'Desconocido',
        accion: info(e.ev).label,
        grupo: info(e.ev).group,
        detalle: detail,
        // Lo ocurrido sin conexión llega después: se indica con la hora del PC.
        origen: e.off ? `sin conexión${e.at ? ` (hora del PC: ${new Date(e.at).toLocaleString('es-CL')})` : ''}` : '',
      };
    })
    .filter((r) => !query || query(`${r.persona} ${r.accion} ${r.detalle}`))
    .sort((a, b) => b.t - a.t);
}

/**
 * Filas de sesiones con su duración.
 * @param {SesionAcceso[]} sesiones
 * @param {{userName: (uid: string) => string, uid?: string, now?: number}} o
 */
export function sessionRows(sesiones, { userName, uid = '', now = Date.now() }) {
  const MOTIVOS = /** @type {Record<string, string>} */ ({
    salir: 'cerró sesión',
    inactividad: 'por inactividad',
    bloqueo: 'bloqueó la pantalla',
    cierre: 'cerró la app',
    cuenta_desactivada: 'cuenta desactivada',
    cuenta_expirada: 'cuenta de ronda vencida',
    clave_restablecida: 'clave restablecida',
    totp_restablecido: '2FA restablecido',
    rotacion_clave: 'rotación de llave del equipo',
  });
  return sesiones
    .filter((s) => !uid || s.uid === uid)
    .map((s) => {
      const end = s.fin || Math.min(s.ultimo || s.inicio, s.exp || Infinity);
      const estado = s.fin ? MOTIVOS[s.motivo || ''] || 'cerrada' : (s.exp || 0) < now ? 'venció (último uso)' : 'abierta (último uso)';
      return {
        inicio: s.inicio,
        fin: end,
        duracionMin: Math.max(0, Math.round((end - s.inicio) / 60_000)),
        persona: userName(s.uid),
        estado,
      };
    })
    .sort((a, b) => b.inicio - a.inicio);
}

/** «1 h 25 min» / «8 min». @param {number} min */
export function fmtDuration(min) {
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`;
}
