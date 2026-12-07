import { log } from './log.js';

// Origin storage estimates, persistence checks, and owned disposable cache measurement/cleanup
// (F145). Targets only owned disposable caches; never touches user originals, device keys,
// credentials, or preferences.

export const DISPOSABLE_CATEGORIES = Object.freeze([
  'thumbnails',
  'decode',
  'backdrops',
  'trash',
  'appCache',
]);

const opfsOwnedDirs = Object.freeze({
  thumbnails: 'fms-web-thumb-cache',
  decode: 'fms-web-decode-cache',
  backdrops: 'fms-web-audio-backdrops',
});

export async function readOriginStorage({ nav = globalThis.navigator } = {}) {
  const storage = nav?.storage;
  if (!storage || typeof storage.estimate !== 'function') {
    return { supported: false, usage: null, quota: null, persisted: null };
  }
  let estimate = null;
  try {
    estimate = await storage.estimate();
  } catch (error) {
    log.info(`storage estimate unavailable (${error && error.name})`);
    return { supported: false, usage: null, quota: null, persisted: null };
  }
  let persisted = null;
  if (typeof storage.persisted === 'function') {
    try {
      persisted = await storage.persisted();
    } catch (error) {
      log.info(`storage persisted check unavailable (${error && error.name})`);
    }
  }
  const usage = typeof estimate?.usage === 'number' && Number.isFinite(estimate.usage) ? estimate.usage : null;
  const quota = typeof estimate?.quota === 'number' && Number.isFinite(estimate.quota) ? estimate.quota : null;
  if (usage === null && quota === null) {
    return { supported: false, usage: null, quota: null, persisted };
  }
  return { supported: true, usage, quota, persisted };
}

export async function requestPersistentStorage({ nav = globalThis.navigator } = {}) {
  const storage = nav?.storage;
  if (!storage || typeof storage.persist !== 'function') {
    return { supported: false, granted: false };
  }
  try {
    const granted = Boolean(await storage.persist());
    return { supported: true, granted };
  } catch (error) {
    log.info(`persistent storage request refused (${error && error.name})`);
    return { supported: true, granted: false };
  }
}

async function measureOpfsDirectory(root, dirName) {
  try {
    const dir = await root.getDirectoryHandle(dirName, { create: false });
    let bytes = 0;
    let count = 0;
    for await (const [, handle] of dir.entries()) {
      if (handle.kind === 'file') {
        const file = await handle.getFile();
        bytes += file.size;
        count += 1;
      } else if (handle.kind === 'directory') {
        const nested = await measureNestedDir(handle);
        bytes += nested.bytes;
        count += nested.count;
      }
    }
    return { available: true, bytes, count, reason: null };
  } catch (error) {
    if (error && error.name === 'NotFoundError') {
      return { available: true, bytes: 0, count: 0, reason: null };
    }
    log.warn(`OPFS cache measurement failed for ${dirName} (${error && error.name})`);
    return { available: false, bytes: null, count: null, reason: error?.name || 'unavailable' };
  }
}

async function measureNestedDir(dir) {
  let bytes = 0;
  let count = 0;
  for await (const [, handle] of dir.entries()) {
    if (handle.kind === 'file') {
      const file = await handle.getFile();
      bytes += file.size;
      count += 1;
    } else if (handle.kind === 'directory') {
      const nested = await measureNestedDir(handle);
      bytes += nested.bytes;
      count += nested.count;
    }
  }
  return { bytes, count };
}

async function clearOpfsDirectory(root, dirName) {
  try {
    const dir = await root.getDirectoryHandle(dirName, { create: false });
    let removedCount = 0;
    let freedBytes = 0;
    let partial = false;
    const entries = [];
    for await (const [name, handle] of dir.entries()) {
      entries.push([name, handle]);
    }
    for (const [name, handle] of entries) {
      let itemBytes = 0;
      if (handle.kind === 'file') {
        const file = await handle.getFile();
        itemBytes = file.size;
      } else if (handle.kind === 'directory') {
        itemBytes = (await measureNestedDir(handle)).bytes;
      }
      try {
        await dir.removeEntry(name, { recursive: true });
        removedCount += 1;
        freedBytes += itemBytes;
      } catch (error) {
        partial = true;
        log.warn(`OPFS cache item removal failed for ${name} (${error && error.name})`);
      }
    }
    return { ok: !partial, removedCount, freedBytes, partial, reason: partial ? 'partial' : null };
  } catch (error) {
    if (error && error.name === 'NotFoundError') {
      return { ok: true, removedCount: 0, freedBytes: 0, partial: false, reason: null };
    }
    log.warn(`OPFS cache clear failed for ${dirName} (${error && error.name})`);
    return { ok: false, removedCount: 0, freedBytes: 0, partial: false, reason: error?.name || 'failed' };
  }
}

async function measureAppCache(cachesApi) {
  if (!cachesApi || typeof cachesApi.keys !== 'function') {
    return { available: false, bytes: null, count: null, reason: 'unsupported' };
  }
  try {
    const names = (await cachesApi.keys()).filter((name) => name.startsWith('fms-web-'));
    let count = 0;
    let bytes = 0;
    let bytesKnown = true;
    for (const name of names) {
      const cache = await cachesApi.open(name);
      const reqs = await cache.keys();
      count += reqs.length;
      for (const req of reqs) {
        const res = await cache.match(req);
        if (!res) continue;
        const len = res.headers?.get?.('content-length');
        if (len && Number.isFinite(Number(len))) {
          bytes += Number(len);
        } else if (typeof res.clone === 'function') {
          try {
            const buf = await res.clone().arrayBuffer();
            bytes += buf.byteLength;
          } catch (error) {
            bytesKnown = false;
            log.info(`cache response size unreadable (${error && error.name})`);
          }
        }
      }
    }
    return { available: true, bytes: bytesKnown ? bytes : null, count, reason: null };
  } catch (error) {
    log.warn(`CacheStorage measurement failed (${error && error.name})`);
    return { available: false, bytes: null, count: null, reason: error?.name || 'unavailable' };
  }
}

export async function measureOwnedCaches({
  storage = globalThis.navigator?.storage,
  cachesApi = globalThis.caches,
  trash = null,
  activeOps = null,
} = {}) {
  let opfsRoot = null;
  if (storage && typeof storage.getDirectory === 'function') {
    try {
      opfsRoot = await storage.getDirectory();
    } catch (error) {
      log.info(`OPFS root unavailable (${error && error.name})`);
    }
  }
  const results = [];
  for (const id of ['thumbnails', 'decode', 'backdrops']) {
    const busy = Boolean(activeOps?.has?.(id));
    if (!opfsRoot) {
      results.push({ id, available: false, bytes: null, count: null, busy, reason: 'opfs-unavailable' });
    } else {
      const measured = await measureOpfsDirectory(opfsRoot, opfsOwnedDirs[id]);
      results.push({ id, ...measured, busy });
    }
  }
  const trashBusy = Boolean(activeOps?.has?.('trash'));
  if (trash && typeof trash.listItems === 'function') {
    try {
      const items = await trash.listItems();
      const bytes = items.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
      results.push({ id: 'trash', available: true, bytes, count: items.length, busy: trashBusy, reason: null });
    } catch (error) {
      log.warn(`trash measurement failed (${error && error.name})`);
      results.push({ id: 'trash', available: false, bytes: null, count: null, busy: trashBusy, reason: error?.name || 'unavailable' });
    }
  } else {
    results.push({ id: 'trash', available: false, bytes: null, count: null, busy: trashBusy, reason: 'trash-unavailable' });
  }
  const appCacheBusy = Boolean(activeOps?.has?.('appCache'));
  const appCache = await measureAppCache(cachesApi);
  results.push({ id: 'appCache', ...appCache, busy: appCacheBusy });
  return results;
}

export async function clearOwnedCacheCategory(categoryId, {
  storage = globalThis.navigator?.storage,
  cachesApi = globalThis.caches,
  trash = null,
  activeOps = null,
} = {}) {
  if (!DISPOSABLE_CATEGORIES.includes(categoryId)) {
    return { ok: false, removedCount: 0, freedBytes: 0, partial: false, reason: 'unknown-category' };
  }
  if (activeOps?.has?.(categoryId)) {
    return { ok: false, removedCount: 0, freedBytes: 0, partial: false, reason: 'busy' };
  }
  if (categoryId in opfsOwnedDirs) {
    if (!storage || typeof storage.getDirectory !== 'function') {
      return { ok: false, removedCount: 0, freedBytes: 0, partial: false, reason: 'opfs-unavailable' };
    }
    try {
      const root = await storage.getDirectory();
      return await clearOpfsDirectory(root, opfsOwnedDirs[categoryId]);
    } catch (error) {
      log.warn(`OPFS clear unavailable for ${categoryId} (${error && error.name})`);
      return { ok: false, removedCount: 0, freedBytes: 0, partial: false, reason: error?.name || 'failed' };
    }
  }
  if (categoryId === 'trash') {
    if (!trash || typeof trash.emptyTrash !== 'function') {
      return { ok: false, removedCount: 0, freedBytes: 0, partial: false, reason: 'trash-unavailable' };
    }
    try {
      const items = typeof trash.listItems === 'function' ? await trash.listItems() : [];
      const freedBytes = items.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
      const removedCount = await trash.emptyTrash();
      return { ok: true, removedCount, freedBytes, partial: false, reason: null };
    } catch (error) {
      log.warn(`trash clear failed (${error && error.name})`);
      return { ok: false, removedCount: 0, freedBytes: 0, partial: false, reason: error?.name || 'failed' };
    }
  }
  if (categoryId === 'appCache') {
    if (!cachesApi || typeof cachesApi.keys !== 'function' || typeof cachesApi.delete !== 'function') {
      return { ok: false, removedCount: 0, freedBytes: 0, partial: false, reason: 'unsupported' };
    }
    try {
      const names = (await cachesApi.keys()).filter((name) => name.startsWith('fms-web-'));
      let removedCount = 0;
      let partial = false;
      for (const name of names) {
        const deleted = await cachesApi.delete(name);
        if (deleted) removedCount += 1;
        else partial = true;
      }
      return { ok: !partial, removedCount, freedBytes: 0, partial, reason: partial ? 'partial' : null };
    } catch (error) {
      log.warn(`CacheStorage clear failed (${error && error.name})`);
      return { ok: false, removedCount: 0, freedBytes: 0, partial: false, reason: error?.name || 'failed' };
    }
  }
  return { ok: false, removedCount: 0, freedBytes: 0, partial: false, reason: 'unsupported' };
}
