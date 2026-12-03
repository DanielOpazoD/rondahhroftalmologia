/**
 * Capa de abstracción portable de almacenamiento de objetos (`BlobStore`) — M-14.
 *
 * Desacopla la lógica del servidor (`server.js`, `accounts.js`, `backup.js`)
 * del proveedor subyacente (hoy `@netlify/blobs`; a futuro servidor on-premise
 * del SSMO, almacenamiento S3/MinIO o nube con región en Chile) mediante un
 * contrato mínimo de 5 operaciones con concurrencia optimista (`etag`,
 * `onlyIfMatch`, `onlyIfNew`).
 */

/** @typedef {import('./server.js').BlobStore} BlobStore */
/** @typedef {{onlyIfMatch: string} | {onlyIfNew: true}} WriteCondition */
/** @typedef {Pick<BlobStore, 'list' | 'get' | 'setJSON' | 'delete'> & Partial<Pick<BlobStore, 'getWithMetadata'>>} RawBlobStore */

/**
 * Envuelve cualquier implementación de almacén (`@netlify/blobs`, FS SSMO,
 * gateway HTTP/S3 o memoria) en el contrato canónico `BlobStore`.
 * Permite prefijo opcional (`namespace`) para alojar múltiples entornos en un
 * mismo bucket/carpeta sin mezclar claves.
 *
 * @param {RawBlobStore} backend
 * @param {{namespace?: string}} [opts]
 * @returns {BlobStore}
 */
export function createBlobStore(backend, { namespace = '' } = {}) {
  const cleanNs = namespace.replace(/^\/+|\/+$/g, '');
  const prefix = cleanNs ? `${cleanNs}/` : '';
  /** @param {string} key */
  const qualify = (key) => (prefix ? `${prefix}${key}` : key);
  /** @param {string} key */
  const strip = (key) => (prefix && key.startsWith(prefix) ? key.slice(prefix.length) : key);

  return {
    async list({ prefix: sub = '' } = {}) {
      const res = await backend.list({ prefix: qualify(sub) });
      const blobs = Array.isArray(res?.blobs) ? res.blobs : [];
      return { blobs: blobs.map((b) => ({ key: strip(b.key) })) };
    },

    async get(key, opts) {
      return backend.get(qualify(key), opts);
    },

    async getWithMetadata(key, opts) {
      if (typeof backend.getWithMetadata === 'function') {
        return backend.getWithMetadata(qualify(key), opts);
      }
      const data = await backend.get(qualify(key), opts);
      return data === null || data === undefined ? null : { data };
    },

    async setJSON(key, value, opts) {
      const res = await backend.setJSON(qualify(key), value, opts);
      return { modified: res?.modified !== false };
    },

    async delete(key) {
      return backend.delete(qualify(key));
    },
  };
}

/** Construye cabeceras HTTP para el adaptador REST portable. @param {string} token @param {Record<string, string>} [extra] */
function httpHeaders(token, extra = {}) {
  return { ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra };
}

/** Cabeceras condicionales HTTP (`If-Match` / `If-None-Match`) desde `WriteCondition`. @param {WriteCondition | undefined} opts @returns {Record<string, string>} */
function conditionHeaders(opts) {
  if (!opts) return {};
  if ('onlyIfNew' in opts && opts.onlyIfNew) return { 'if-none-match': '*' };
  if ('onlyIfMatch' in opts && opts.onlyIfMatch) return { 'if-match': opts.onlyIfMatch };
  return {};
}

/**
 * Adaptador HTTP/REST portable de `BlobStore` (para puerta de enlace S3/MinIO
 * o servicio interno en región Chile / SSMO sin dependencias externas).
 *
 * Convención de endpoints del gateway:
 *   GET    <baseUrl>?prefix=<p>         -> { blobs: [{ key }] }
 *   GET    <baseUrl>/<encodedKey>       -> JSON (404 → null), cabecera `ETag`
 *   PUT    <baseUrl>/<encodedKey>       -> JSON con `If-Match` / `If-None-Match: *` (412 → { modified: false })
 *   DELETE <baseUrl>/<encodedKey>       -> 200/204/404
 *
 * @param {{baseUrl: string, token?: string, fetchFn?: typeof fetch}} opts
 * @returns {BlobStore}
 */
export function createHttpBlobStore({ baseUrl, token = '', fetchFn = globalThis.fetch }) {
  const root = baseUrl.replace(/\/+$/, '');
  /** @param {string} key */
  const itemUrl = (key) => `${root}/${encodeURIComponent(key)}`;

  return {
    async list({ prefix = '' } = {}) {
      const url = prefix ? `${root}?prefix=${encodeURIComponent(prefix)}` : root;
      const res = await fetchFn(url, { method: 'GET', headers: httpHeaders(token) });
      if (!res.ok) throw new Error(`BlobStore HTTP list falló (${res.status})`);
      const body = await res.json();
      const blobs = Array.isArray(body?.blobs) ? body.blobs : [];
      return { blobs };
    },

    async get(key) {
      const res = await fetchFn(itemUrl(key), { method: 'GET', headers: httpHeaders(token) });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`BlobStore HTTP get falló (${res.status})`);
      return res.json();
    },

    async getWithMetadata(key) {
      const res = await fetchFn(itemUrl(key), { method: 'GET', headers: httpHeaders(token) });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`BlobStore HTTP getWithMetadata falló (${res.status})`);
      const etag = res.headers.get('etag') || undefined;
      return { data: await res.json(), ...(etag ? { etag } : {}) };
    },

    async setJSON(key, value, opts) {
      const headers = httpHeaders(token, { 'content-type': 'application/json', ...conditionHeaders(opts) });
      const res = await fetchFn(itemUrl(key), { method: 'PUT', headers, body: JSON.stringify(value) });
      if (res.status === 412) return { modified: false };
      if (!res.ok) throw new Error(`BlobStore HTTP setJSON falló (${res.status})`);
      return { modified: true };
    },

    async delete(key) {
      const res = await fetchFn(itemUrl(key), { method: 'DELETE', headers: httpHeaders(token) });
      if (!res.ok && res.status !== 404) throw new Error(`BlobStore HTTP delete falló (${res.status})`);
    },
  };
}

/**
 * Verifica que un adaptador cumple el contrato completo de `BlobStore`
 * (lectura, listado por prefijo, concurrencia optimista `onlyIfNew` /
 * `onlyIfMatch` y borrado) antes de migrar producción fuera de Netlify.
 *
 * @param {BlobStore} store
 * @param {{probePrefix?: string}} [opts]
 * @returns {Promise<{ok: boolean, checks: string[], errors: string[]}>}
 */
export async function verifyBlobStoreConformance(store, { probePrefix = '__conformance__/' } = {}) {
  const key = `${probePrefix}probe_${Date.now().toString(36)}`;
  /** @type {string[]} */
  const checks = [];
  /** @type {string[]} */
  const errors = [];
  /** @param {boolean} cond @param {string} okMsg @param {string} errMsg */
  const assertCheck = (cond, okMsg, errMsg) => (cond ? checks.push(okMsg) : errors.push(errMsg));
  try {
    const w1 = await store.setJSON(key, { step: 1 }, { onlyIfNew: true });
    assertCheck(w1.modified === true, 'onlyIfNew crea clave inexistente', 'onlyIfNew falló al crear clave nueva');

    const wDup = await store.setJSON(key, { step: 99 }, { onlyIfNew: true });
    assertCheck(wDup.modified === false, 'onlyIfNew rechaza sobrescritura', 'onlyIfNew permitió pisar clave existente');

    const listed = await store.list({ prefix: probePrefix });
    assertCheck(
      listed.blobs.some((b) => b.key === key),
      'list({ prefix }) devuelve la clave',
      'list({ prefix }) no devolvió la clave escrita',
    );

    const m1 = await store.getWithMetadata(key, { type: 'json' });
    const etag1 = m1?.etag || '';
    assertCheck(Boolean(m1 && etag1), 'getWithMetadata entrega dato y etag', 'getWithMetadata no entregó dato/etag');

    const w2 = await store.setJSON(key, { step: 2 }, { onlyIfMatch: etag1 });
    assertCheck(w2.modified === true, 'onlyIfMatch acepta etag vigente', 'onlyIfMatch rechazó etag vigente');

    const wStale = await store.setJSON(key, { step: 3 }, { onlyIfMatch: etag1 });
    assertCheck(wStale.modified === false, 'onlyIfMatch rechaza etag obsoleto', 'onlyIfMatch permitió escribir con etag obsoleto');

    const val = /** @type {{step?: number} | null} */ (await store.get(key, { type: 'json' }));
    assertCheck(val?.step === 2, 'get() lee la última versión válida', 'get() no devolvió el valor esperado');
  } finally {
    await store.delete(key);
  }
  const afterDel = await store.get(key, { type: 'json' });
  assertCheck(afterDel === null, 'delete() elimina la clave', 'delete() dejó la clave accesible');
  return { ok: errors.length === 0, checks, errors };
}
