/**
 * Netlify Function: cuentas de usuario, sesiones y registro de accesos (ADR 0014).
 * La lógica está en src/sync/accounts.js (probada en tests/accounts.test.js).
 * Soporta secretos separados (M-12): ACCOUNTS_SERVER_SECRET y TOTP_ENC_KEY,
 * con compatibilidad hacia atrás con SYNC_TOKEN_SHA256.
 */
import { getStore } from '@netlify/blobs';
import { createBlobStore } from '../../src/sync/blobStore.js';
import { createAccounts } from '../../src/sync/accounts.js';

/** @param {string | undefined} v */
const hex = (v) => (v || '').trim().toLowerCase();

/** @param {Request} req */
export default async (req) =>
  createAccounts({
    store: createBlobStore(getStore({ name: 'hhr-rondas', consistency: 'strong' })),
    secret: hex(process.env.ACCOUNTS_SERVER_SECRET) || hex(process.env.SYNC_TOKEN_SHA256),
    teamSecret: hex(process.env.SYNC_TOKEN_SHA256),
    totpSecret: hex(process.env.TOTP_ENC_KEY),
    // Una línea JSON por solicitud (sin RUT, claves ni datos).
    log: (entry) => console.log(JSON.stringify({ fn: 'cuentas', ...entry })),
  }).handler(req);

export const config = { path: '/api/cuentas/:action' };
