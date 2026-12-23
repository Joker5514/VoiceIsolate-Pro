/**
 * AsrModelCache.js — vip-model-cache adapter for lazy ASR model files.
 *
 * Same IndexedDB database/store as MLWorker + HTD (ModelIdbSchema:
 * vip-model-cache v3, store `models`, raw ArrayBuffer values, out-of-line
 * keys), so ClearLocalData already wipes ASR bytes with the other model
 * caches and no second database is invented.
 *
 * This module only adapts storage. It never decides trust: callers
 * (AsrWorkerCore.loadAsrModelFileBytes) re-verify exact size + SHA-256 on
 * every cache hit and every fetched buffer before any session is created.
 * Importing this module opens nothing and downloads nothing.
 */
import {
  MODEL_IDB_NAME,
  MODEL_IDB_VERSION,
  MODEL_IDB_STORE,
  upgradeModelIdb,
} from './storage/ModelIdbSchema.js';

/** Cache key per pinned file, HTD pattern: `<id>:<sha256>`, namespaced. */
export function asrCacheKey(modelId, file) {
  if (!modelId || !/^[0-9a-f]{64}$/.test(file?.sha256 || '')) {
    throw new Error('ASR cache key requires a model id and a SHA-256 pin');
  }
  return `asr:${modelId}:${file.sha256}`;
}

function requestToPromise(req, what) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(new Error(`ASR cache ${what} failed: ${req.error?.message || 'unknown'}`));
  });
}

/**
 * Injectable {get,put,delete,keys} adapter over vip-model-cache.
 * `indexedDB` is injectable for tests; defaults to the global. When IDB is
 * unavailable every operation rejects and the loader treats that as a cache
 * miss / surfaced write failure — never as verified bytes.
 */
export function createVipModelCacheAdapter({ indexedDB: idb = globalThis.indexedDB } = {}) {
  let dbPromise = null;
  function open() {
    if (!idb?.open) return Promise.reject(new Error('IndexedDB unavailable'));
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = idb.open(MODEL_IDB_NAME, MODEL_IDB_VERSION);
        req.onupgradeneeded = (event) => upgradeModelIdb(event.target.result, event.oldVersion || 0);
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => { try { db.close(); } catch { /* ignore */ } dbPromise = null; };
          resolve(db);
        };
        req.onerror = () => { dbPromise = null; reject(new Error(`ASR cache open failed: ${req.error?.message || 'unknown'}`)); };
        req.onblocked = () => { dbPromise = null; reject(new Error('ASR cache open blocked — close other tabs')); };
      });
    }
    return dbPromise;
  }
  async function store(mode) {
    const db = await open();
    return db.transaction(MODEL_IDB_STORE, mode).objectStore(MODEL_IDB_STORE);
  }
  return {
    async get(key) {
      const value = await requestToPromise((await store('readonly')).get(key), 'get');
      if (!value) return null;
      if (value instanceof ArrayBuffer) return value;
      if (ArrayBuffer.isView(value)) {
        return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
      }
      if (value?.buffer instanceof ArrayBuffer) return value.buffer; // legacy record shape
      return null;
    },
    async put(key, bytes) {
      const buf = bytes instanceof ArrayBuffer
        ? bytes
        : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      await requestToPromise((await store('readwrite')).put(buf, key), 'put');
    },
    async delete(key) {
      await requestToPromise((await store('readwrite')).delete(key), 'delete');
    },
    async keys() {
      return requestToPromise((await store('readonly')).getAllKeys(), 'keys');
    },
  };
}

/**
 * Delete cached `asr:*` entries that no current manifest entry pins
 * (superseded exports). Returns the deleted keys. Non-ASR keys (HTD,
 * BSRNN, …) are never touched.
 */
export async function pruneStaleAsrCache(cache, manifest) {
  if (!cache?.keys || !cache?.delete) return [];
  const pinned = new Set();
  for (const entry of Object.values(manifest || {})) {
    for (const file of entry.files || []) pinned.add(asrCacheKey(entry.id, file));
  }
  const deleted = [];
  for (const key of await cache.keys()) {
    if (typeof key === 'string' && key.startsWith('asr:') && !pinned.has(key)) {
      await cache.delete(key);
      deleted.push(key);
    }
  }
  return deleted;
}
