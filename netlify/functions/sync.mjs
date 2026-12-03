/**
 * Netlify Function: servidor de sincronización cifrada.
 * La lógica está en src/sync/server.js (probada en tests/sync.test.js).
 *
 * Configuración en Netlify (Site configuration → Environment variables):
 *   SYNC_TOKEN_SHA256              huella de la contraseña del equipo (todas las especialidades)
 *   SYNC_TOKEN_SHA256_<ESPECIALIDAD>  opcional: contraseña propia de una especialidad,
 *                                    p. ej. SYNC_TOKEN_SHA256_OFTALMOLOGIA
 */
import { getStore } from '@netlify/blobs';
import { createBlobStore } from '../../src/sync/blobStore.js';
import { createSyncHandler } from '../../src/sync/server.js';
import { createAccounts } from '../../src/sync/accounts.js';

/** Huella de la contraseña de una especialidad (o la del equipo). @param {string} esp */
const hashFor = (esp) =>
  (process.env[`SYNC_TOKEN_SHA256_${esp.toUpperCase().replace(/-/g, '_')}`] || process.env.SYNC_TOKEN_SHA256 || '').trim().toLowerCase();

/** @param {string | undefined} v */
const hex = (v) => (v || '').trim().toLowerCase();

/** @param {Request} req */
export default async (req) => {
  const store = createBlobStore(getStore({ name: 'hhr-rondas', consistency: 'strong' }));
  const handler = createSyncHandler({
    store,
    tokenHash: hashFor,
    // Cuentas de usuario (ADR 0014 / M-12): secretos separados si existen, con fallback a SYNC_TOKEN_SHA256.
    accounts: createAccounts({
      store,
      secret: hex(process.env.ACCOUNTS_SERVER_SECRET) || hex(process.env.SYNC_TOKEN_SHA256),
      teamSecret: hex(process.env.SYNC_TOKEN_SHA256),
      totpSecret: hex(process.env.TOTP_ENC_KEY),
    }),
    // Una línea JSON por solicitud (sin token ni datos): acción, especialidad, estado, duración, código.
    log: (entry) => console.log(JSON.stringify({ fn: 'sync', ...entry })),
  });
  return handler(req);
};

export const config = { path: '/api/sync/:action' };
