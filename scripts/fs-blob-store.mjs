/**
 * Adaptador de `BlobStore` sobre sistema de archivos local (M-14 — SSMO on-premise).
 *
 * Implementa las 5 operaciones del contrato (`list`, `get`, `getWithMetadata`,
 * `setJSON`, `delete`) con escrituras atómicas (`writeFile` temporal + `rename`),
 * `etag` SHA-256 del contenido y concurrencia optimista (`onlyIfMatch` / `onlyIfNew`),
 * serializada por clave en proceso para evitar carreras en cuentas/sesiones.
 *
 * Cero dependencias externas: solo `node:fs/promises`, `node:path` y `node:crypto`.
 */
import { mkdir, readFile, writeFile, rename, unlink, readdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createBlobStore } from '../src/sync/blobStore.js';

/** Codifica una clave lógica a nombre de archivo seguro y reversible (base64url). @param {string} key */
const encodeKey = (key) => Buffer.from(key, 'utf8').toString('base64url');

/** Decodifica el nombre de archivo de vuelta a la clave lógica. @param {string} name */
const decodeKey = (name) => Buffer.from(name, 'base64url').toString('utf8');

/** Huella SHA-256 en hex para `etag`. @param {string} text */
const etagOf = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * Crea un `BlobStore` persistente en disco bajo `rootDir`.
 * @param {string} rootDir directorio donde se guardan los objetos cifrados (JSON)
 * @param {{namespace?: string}} [opts]
 * @returns {import('../src/sync/server.js').BlobStore}
 */
export function createFsBlobStore(rootDir, opts = {}) {
  const dataDir = join(rootDir, 'blobs');
  /** Cola por clave para garantizar atomicidad de `onlyIfNew`/`onlyIfMatch`. @type {Map<string, Promise<unknown>>} */
  const locks = new Map();
  let dirReady = false;

  async function ensureDir() {
    if (dirReady) return;
    await mkdir(dataDir, { recursive: true });
    dirReady = true;
  }

  /** @param {string} key */
  const filePath = (key) => join(dataDir, `${encodeKey(key)}.json`);

  /**
   * Serializa operaciones de escritura sobre una misma clave.
   * @template T
   * @param {string} key
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  function withKeyLock(key, fn) {
    const prev = locks.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tail = next.finally(() => {
      if (locks.get(key) === tail) locks.delete(key);
    });
    locks.set(key, tail);
    return next;
  }

  /** Lee texto del archivo o null si no existe. @param {string} path */
  async function readText(path) {
    try {
      return await readFile(path, 'utf8');
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return null;
      throw e;
    }
  }

  /** @type {import('../src/sync/server.js').BlobStore} */
  const raw = {
    async list({ prefix = '' } = {}) {
      await ensureDir();
      const names = await readdir(dataDir);
      /** @type {{key: string}[]} */
      const blobs = [];
      for (const n of names) {
        if (!n.endsWith('.json')) continue;
        const key = decodeKey(n.slice(0, -5));
        if (!prefix || key.startsWith(prefix)) blobs.push({ key });
      }
      blobs.sort((a, b) => a.key.localeCompare(b.key));
      return { blobs };
    },

    async get(key) {
      await ensureDir();
      const text = await readText(filePath(key));
      return text === null ? null : JSON.parse(text);
    },

    async getWithMetadata(key) {
      await ensureDir();
      const text = await readText(filePath(key));
      if (text === null) return null;
      return { data: JSON.parse(text), etag: etagOf(text) };
    },

    async setJSON(key, value, writeOpts) {
      await ensureDir();
      return withKeyLock(key, async () => {
        const path = filePath(key);
        const current = await readText(path);
        if (writeOpts && 'onlyIfNew' in writeOpts && writeOpts.onlyIfNew && current !== null) {
          return { modified: false };
        }
        if (writeOpts && 'onlyIfMatch' in writeOpts) {
          if (current === null || etagOf(current) !== writeOpts.onlyIfMatch) return { modified: false };
        }
        const text = JSON.stringify(value);
        const tmp = join(dirname(path), `.tmp-${randomBytes(8).toString('hex')}`);
        await writeFile(tmp, text, 'utf8');
        await rename(tmp, path);
        return { modified: true };
      });
    },

    async delete(key) {
      await ensureDir();
      return withKeyLock(key, async () => {
        try {
          await unlink(filePath(key));
        } catch (e) {
          if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT') throw e;
        }
      });
    },
  };

  return createBlobStore(raw, opts);
}
