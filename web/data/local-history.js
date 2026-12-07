import { log } from './log.js';

// Recent local folders and per-file video/audio playback positions, stored in a dedicated
// IndexedDB database (fms-web-local-history v1) so no existing database schema needs a version
// bump. Falls back to an in-memory map when IndexedDB is unavailable or refused.

const databaseName = 'fms-web-local-history';
const recentStore = 'recentFolders';
const positionStore = 'positions';
const maxRecentFolders = 10;
const maxPositions = 200;

const memoryRecent = new Map();
const memoryPositions = new Map();
let opening = null;

function request(operation) {
  return new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });
}

function database() {
  if (!globalThis.indexedDB) return Promise.resolve(null);
  opening ??= new Promise((resolve) => {
    let open;
    try {
      open = globalThis.indexedDB.open(databaseName, 1);
    } catch (error) {
      log.warn(`local history store is unavailable (${error && error.name})`);
      resolve(null);
      return;
    }
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains(recentStore)) db.createObjectStore(recentStore, { keyPath: 'key' });
      if (!db.objectStoreNames.contains(positionStore)) db.createObjectStore(positionStore, { keyPath: 'key' });
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => {
      log.warn(`local history store is unavailable (${open.error && open.error.name})`);
      resolve(null);
    };
    open.onblocked = () => log.warn('local history store is blocked by another tab');
  });
  return opening;
}

async function inStore(storeName, mode, run) {
  const db = await database();
  if (!db) return null;
  try {
    return await request(run(db.transaction(storeName, mode).objectStore(storeName)));
  } catch (error) {
    log.warn(`local history ${storeName} ${mode} failed (${error && error.name})`);
    return null;
  }
}

export function positionKey(folderLabel, path, entry) {
  const folder = String(folderLabel || '');
  const sub = Array.isArray(path) && path.length > 0 ? path.join('/') : '';
  const name = String(entry?.name ?? '');
  const size = Number(entry?.size ?? 0);
  const modified = Number(entry?.lastModified ?? 0);
  return `${folder}/${sub}/${name}|${size}|${modified}`;
}

export function recentFolderKey(label, handle) {
  const cleanLabel = String(label || 'folder');
  return handle ? `handle:${cleanLabel}` : `snapshot:${cleanLabel}`;
}

function sortRecent(records) {
  return [...records].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, maxRecentFolders);
}

export async function loadRecentFolders() {
  const fromDb = await inStore(recentStore, 'readonly', (store) => store.getAll());
  if (Array.isArray(fromDb)) {
    for (const item of fromDb) {
      if (item && typeof item.key === 'string') memoryRecent.set(item.key, item);
    }
  }
  return sortRecent(memoryRecent.values());
}

export async function saveRecentFolder({ key, label, handle = null, lastPath = [], lastFile = null, pinProtected = null }) {
  const cleanKey = String(key || recentFolderKey(label, handle));
  const prev = memoryRecent.get(cleanKey) ?? (await inStore(recentStore, 'readonly', (store) => store.get(cleanKey)));
  const effectivePin = typeof pinProtected === 'boolean' ? pinProtected : Boolean(prev?.pinProtected);
  const record = {
    key: cleanKey,
    label: String(label || ''),
    handle: handle ?? null,
    lastPath: Array.isArray(lastPath) ? [...lastPath] : [],
    lastFile: lastFile ? String(lastFile) : null,
    pinProtected: effectivePin,
    updatedAt: Date.now(),
  };
  memoryRecent.set(cleanKey, record);
  const sorted = sortRecent(memoryRecent.values());
  const keep = new Set(sorted.map((item) => item.key));
  for (const existingKey of [...memoryRecent.keys()]) {
    if (!keep.has(existingKey)) memoryRecent.delete(existingKey);
  }
  await inStore(recentStore, 'readwrite', (store) => store.put(record));
  const all = await inStore(recentStore, 'readonly', (store) => store.getAll());
  if (Array.isArray(all) && all.length > maxRecentFolders) {
    const stale = [...all]
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(maxRecentFolders);
    for (const item of stale) {
      if (item?.key) await inStore(recentStore, 'readwrite', (store) => store.delete(item.key));
    }
  }
  return sorted;
}

export async function setRecentFolderPinProtected(key, protectedBool) {
  const cleanKey = String(key || '');
  if (!cleanKey) return false;
  const existing = memoryRecent.get(cleanKey) ?? (await inStore(recentStore, 'readonly', (store) => store.get(cleanKey)));
  if (!existing) return false;
  const updated = { ...existing, pinProtected: Boolean(protectedBool) };
  memoryRecent.set(cleanKey, updated);
  await inStore(recentStore, 'readwrite', (store) => store.put(updated));
  return true;
}

export async function getRecentFolderByKey(key) {
  const cleanKey = String(key || '');
  if (!cleanKey) return null;
  const mem = memoryRecent.get(cleanKey);
  if (mem) return mem;
  const dbRow = await inStore(recentStore, 'readonly', (store) => store.get(cleanKey));
  if (dbRow && typeof dbRow.key === 'string') {
    memoryRecent.set(cleanKey, dbRow);
    return dbRow;
  }
  return null;
}

export async function clearRecentFolders() {
  memoryRecent.clear();
  await inStore(recentStore, 'readwrite', (store) => store.clear());
}

export async function loadPosition(key) {
  const cleanKey = String(key || '');
  if (!cleanKey) return null;
  const fromDb = await inStore(positionStore, 'readonly', (store) => store.get(cleanKey));
  const record = fromDb ?? memoryPositions.get(cleanKey) ?? null;
  if (!record || !Number.isFinite(record.position)) return null;
  memoryPositions.set(cleanKey, record);
  return {
    position: record.position,
    duration: Number.isFinite(record.duration) ? record.duration : null,
    updatedAt: Number.isFinite(record.updatedAt) ? record.updatedAt : 0,
  };
}

export async function savePosition(key, position, duration = null) {
  const cleanKey = String(key || '');
  if (!cleanKey || !Number.isFinite(position) || position < 0) return false;
  const record = {
    key: cleanKey,
    position,
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
    updatedAt: Date.now(),
  };
  memoryPositions.set(cleanKey, record);
  if (memoryPositions.size > maxPositions) {
    const oldest = [...memoryPositions.values()].sort((a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0));
    for (const item of oldest.slice(0, memoryPositions.size - maxPositions)) {
      memoryPositions.delete(item.key);
    }
  }
  await inStore(positionStore, 'readwrite', (store) => store.put(record));
  const all = await inStore(positionStore, 'readonly', (store) => store.getAll());
  if (Array.isArray(all) && all.length > maxPositions) {
    const stale = [...all]
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(maxPositions);
    for (const item of stale) {
      if (item?.key) await inStore(positionStore, 'readwrite', (store) => store.delete(item.key));
    }
  }
  return true;
}

export async function clearPosition(key) {
  const cleanKey = String(key || '');
  if (!cleanKey) return;
  memoryPositions.delete(cleanKey);
  await inStore(positionStore, 'readwrite', (store) => store.delete(cleanKey));
}

export async function ensureReadable(handle) {
  if (!handle) return false;
  const options = { mode: 'read' };
  try {
    if (typeof handle.queryPermission !== 'function') return true;
    if (await handle.queryPermission(options) === 'granted') return true;
    if (typeof handle.requestPermission !== 'function') return false;
    return await handle.requestPermission(options) === 'granted';
  } catch (error) {
    log.warn(`folder read permission check failed (${error && error.name})`);
    return false;
  }
}
