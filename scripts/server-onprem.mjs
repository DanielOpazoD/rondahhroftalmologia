#!/usr/bin/env node
/**
 * Servidor autónomo portable (M-14 — SSMO on-premise / nube Región Chile).
 *
 * Ejecuta la misma aplicación estática (`dist/`), la misma API cifrada de
 * sincronización (`/api/sync/:action`) y las mismas cuentas (`/api/cuentas/:action`)
 * SIN depender de Netlify Functions ni de `@netlify/blobs`.
 *
 * Selección de almacén por variables de entorno:
 *   BLOB_STORE_URL   (opcional) gateway HTTP/REST compatible S3/MinIO (usa createHttpBlobStore)
 *   BLOB_STORE_TOKEN (opcional) token Bearer para BLOB_STORE_URL
 *   DATA_DIR         directorio local persistente (por defecto `./data-ssmo`, usa createFsBlobStore)
 *
 * Secretos de servidor (idénticos a producción en Netlify):
 *   SYNC_TOKEN_SHA256       huella SHA-256 de la contraseña del equipo
 *   ACCOUNTS_SERVER_SECRET  (recomendado) secreto dedicado de cuentas/sesiones
 *   TOTP_ENC_KEY            (recomendado) secreto dedicado para cifrado TOTP
 *   PORT                    puerto TCP (por defecto 8080)
 *   HOST                    interfaz de escucha (por defecto 127.0.0.1)
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSyncHandler } from '../src/sync/server.js';
import { createAccounts } from '../src/sync/accounts.js';
import { createBlobStore, createHttpBlobStore, verifyBlobStoreConformance } from '../src/sync/blobStore.js';
import { createFsBlobStore } from './fs-blob-store.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DIST = join(ROOT, 'dist');
/** @type {Record<string, string>} */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

/** @param {string | undefined} v */
const hex = (v) => (v || '').trim().toLowerCase();

/**
 * Construye el almacén configurado (`BLOB_STORE_URL` o `DATA_DIR`).
 * @param {NodeJS.ProcessEnv} [env]
 */
export function openOnPremStore(env = process.env) {
  if (env.BLOB_STORE_URL) {
    return createBlobStore(createHttpBlobStore({ baseUrl: env.BLOB_STORE_URL, token: env.BLOB_STORE_TOKEN || '' }), {
      namespace: env.BLOB_STORE_NAMESPACE || '',
    });
  }
  return createFsBlobStore(resolve(env.DATA_DIR || join(ROOT, 'data-ssmo')), {
    namespace: env.BLOB_STORE_NAMESPACE || '',
  });
}

/**
 * Crea los manejadores HTTP (sync + cuentas) sobre un `BlobStore` portable.
 * @param {{store: import('../src/sync/server.js').BlobStore, env?: NodeJS.ProcessEnv}} o
 */
export function createOnPremHandlers({ store, env = process.env }) {
  const hashFor = (/** @type {string} */ esp) =>
    hex(env[`SYNC_TOKEN_SHA256_${esp.toUpperCase().replace(/-/g, '_')}`] || env.SYNC_TOKEN_SHA256);
  const accounts = createAccounts({
    store,
    secret: hex(env.ACCOUNTS_SERVER_SECRET) || hex(env.SYNC_TOKEN_SHA256),
    teamSecret: hex(env.SYNC_TOKEN_SHA256),
    totpSecret: hex(env.TOTP_ENC_KEY),
    log: (entry) => console.log(JSON.stringify({ fn: 'cuentas', ...entry })),
  });
  const sync = createSyncHandler({
    store,
    tokenHash: hashFor,
    accounts,
    log: (entry) => console.log(JSON.stringify({ fn: 'sync', ...entry })),
  });
  return { sync, accounts: accounts.handler };
}

/** Lee el cuerpo de una solicitud HTTP Node. @param {import('node:http').IncomingMessage} req */
async function readBody(req) {
  /** @type {Buffer[]} */
  const chunks = [];
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks);
}

/** Sirve un archivo estático de `dist/`. @param {string} urlPath @param {import('node:http').ServerResponse} res */
async function serveStatic(urlPath, res) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  if (rel.includes('..')) {
    res.writeHead(403).end();
    return;
  }
  try {
    const data = await readFile(join(DIST, rel));
    res.writeHead(200, { 'content-type': MIME[extname(rel)] || 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404).end('No encontrado');
  }
}

/** Arranca el servidor solo cuando se invoca directamente desde la CLI. */
async function main() {
  const store = openOnPremStore();
  if (process.argv.includes('--check-store')) {
    const r = await verifyBlobStoreConformance(store);
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  }
  const { sync, accounts } = createOnPremHandlers({ store });
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || '127.0.0.1';
  const srv = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/sync/') || url.pathname.startsWith('/api/cuentas/')) {
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
      const webReq = new Request(url, {
        method: req.method,
        headers: /** @type {Record<string, string>} */ (req.headers),
        body: hasBody ? await readBody(req) : undefined,
      });
      const webRes = url.pathname.startsWith('/api/sync/') ? await sync(webReq) : await accounts(webReq);
      res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
      res.end(Buffer.from(await webRes.arrayBuffer()));
      return;
    }
    await serveStatic(url.pathname, res);
  });
  srv.listen(port, host, () => console.log(`Servidor portable SSMO escuchando en http://${host}:${port}`));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}
