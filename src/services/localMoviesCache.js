const DB_NAME = 'filmyhub_cache_v1';
const STORE_NAME = 'snapshots';
const SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;

const memoryCache = new Map();

function openCacheDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function readMoviesSnapshot(cacheKey) {
  if (!cacheKey) return null;
  const mem = memoryCache.get(cacheKey);
  if (mem && Date.now() - mem.savedAt < SNAPSHOT_TTL_MS && Array.isArray(mem.list) && mem.list.length > 0) {
    return mem.list;
  }

  const db = await openCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(cacheKey);
      req.onsuccess = () => {
        const entry = req.result;
        if (
          entry &&
          Array.isArray(entry.list) &&
          entry.list.length > 0 &&
          Date.now() - Number(entry.savedAt || 0) < SNAPSHOT_TTL_MS
        ) {
          memoryCache.set(cacheKey, entry);
          resolve(entry.list);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function writeMoviesSnapshot(cacheKey, list) {
  if (!cacheKey || !Array.isArray(list) || list.length === 0) return;
  const entry = { list, savedAt: Date.now() };
  memoryCache.set(cacheKey, entry);

  const db = await openCacheDb();
  if (!db) return;
  try {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(entry, cacheKey);
  } catch {
    // Non-fatal
  }
}

export async function clearMoviesSnapshot(cacheKey) {
  if (!cacheKey) return;
  memoryCache.delete(cacheKey);
  const db = await openCacheDb();
  if (!db) return;
  try {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(cacheKey);
  } catch {
    // Non-fatal
  }
}
