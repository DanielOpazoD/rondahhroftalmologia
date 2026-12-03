/**
 * Registro local de errores (lógica pura). La app no envía errores a ningún
 * servidor (hay datos clínicos): quedan en este equipo, acotados, cifrados con
 * la llave del PC y sanitizados para evitar RUT, correos, teléfonos o tokens.
 */
import { isRecord } from './guards.js';
export const MAX_ENTRIES = 50;

/**
 * Redacta identificadores y credenciales accidentales de un mensaje o pila de error.
 * @param {string} s
 */
function scrubErrorText(s) {
  return String(s)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [token]')
    .replace(/\b[sm]1\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[token]')
    .replace(/\benc1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+\b/g, '[cifrado]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[correo]')
    .replace(/\b\d{1,2}(?:\.\d{3}){2}-[\dkK]\b/g, '[RUT]')
    .replace(/\b\d{7,8}-[\dkK]\b/g, '[RUT]')
    .replace(/\+?56[\s-]?\d[\s-]?\d{4}[\s-]?\d{4}\b/g, '[fono]')
    .replace(/\b\d{9,12}\b/g, '[num]');
}

/**
 * Entrada del registro, con el mensaje y las primeras líneas de la pila, acotados y sanitizados.
 * @param {string} where dónde ocurrió (acción, sincronización, almacenamiento…)
 * @param {unknown} err
 * @returns {ErrorEntry}
 */
export function errorEntry(where, err, now = Date.now(), version = '') {
  const e = isRecord(err) ? err : null;
  const msg = scrubErrorText(String(e?.message ?? err ?? 'Error desconocido')).slice(0, 300);
  const stack = typeof e?.stack === 'string' ? scrubErrorText(e.stack.split('\n').slice(0, 6).join('\n')).slice(0, 800) : '';
  return { at: now, where: String(where).slice(0, 40), msg, ...(stack ? { stack } : {}), ...(version ? { v: version } : {}) };
}

/**
 * @typedef {{at: number, where: string, msg: string, stack?: string, v?: string}} ErrorEntry
 */

/**
 * Agrega una entrada y conserva solo las últimas `max`.
 * @param {unknown} list lo guardado (puede no ser una lista)
 * @param {ErrorEntry} entry
 * @returns {ErrorEntry[]}
 */
export function pushEntry(list, entry, max = MAX_ENTRIES) {
  return [...(Array.isArray(list) ? list : []), entry].slice(-max);
}

/**
 * Texto para copiar y enviar a soporte (más reciente primero), sanitizado.
 * @param {ErrorEntry[]} list
 */
export function formatLog(list, header = '') {
  const lines = [...list]
    .reverse()
    .map(
      (e) =>
        `[${new Date(e.at).toISOString()}] ${e.where}${e.v ? ' · v' + e.v : ''}: ${scrubErrorText(e.msg)}${e.stack ? '\n  ' + scrubErrorText(e.stack).replace(/\n/g, '\n  ') : ''}`,
    );
  return [header, ...lines].filter(Boolean).join('\n');
}
