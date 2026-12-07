import { hexDigest, sha256Bytes } from './file-hash.js';
import { log } from './log.js';

// Optional, capped, clearable OPFS decode cache for slow image formats (F083, MEDIA-VIEWER 1.2 rule 8.3).
// Shares the owned directory `fms-web-decode-cache` with storage-caches.js so Storage cleanup
// measures and clears it without touching user originals.

export const DECODE_CACHE_DIR = 'fms-web-decode-cache';
const INDEX_FILE = 'index.json';

function safeFileName(key) {
  return `${String(key).replace(/[^a-zA-Z0-9._-]/gu, '_')}.bin`;
}

function normalizeBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return new Uint8Array(0);
}

export function createDecodeCache({
  storage = globalThis.navigator?.storage,
  getBudgetMb = () => 0,
  now = () => Date.now(),
} = {}) {
  let queue = Promise.resolve();

  function enqueue(task) {
    const next = queue.then(task, task);
    queue = next.then(() => null, (error) => {
      log.info(`decode cache queue step finished with error (${error && error.name})`);
      return null;
    });
    return next;
  }

  function isAvailable() {
    return Boolean(storage && typeof storage.getDirectory === 'function');
  }

  function budgetBytes() {
    const mb = Number(getBudgetMb?.() ?? 0);
    if (!Number.isFinite(mb) || mb <= 0) return 0;
    return Math.floor(mb * 1024 * 1024);
  }

  async function openDir(create) {
    if (!isAvailable()) return null;
    try {
      const root = await storage.getDirectory();
      return await root.getDirectoryHandle(DECODE_CACHE_DIR, { create });
    } catch (error) {
      if (error && error.name === 'NotFoundError') return null;
      log.info(`decode cache directory unavailable (${error && error.name})`);
      return null;
    }
  }

  async function readIndex(dir) {
    try {
      const handle = await dir.getFileHandle(INDEX_FILE, { create: false });
      const file = await handle.getFile();
      const parsed = JSON.parse(await file.text());
      if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
        return { entries: parsed.entries };
      }
    } catch (error) {
      if (error?.name !== 'NotFoundError') {
        log.info(`decode cache index reset (${error && error.name})`);
      }
    }
    return { entries: {} };
  }

  async function writeIndex(dir, index) {
    const handle = await dir.getFileHandle(INDEX_FILE, { create: true });
    const writable = await handle.createWritable();
    await writable.write(JSON.stringify(index));
    await writable.close();
  }

  async function removeEntryFile(dir, fileName) {
    try {
      await dir.removeEntry(fileName, { recursive: false });
    } catch (error) {
      if (error?.name !== 'NotFoundError') {
        log.info(`decode cache entry removal skipped (${error && error.name})`);
      }
    }
  }

  async function makeKey(sourceBytes, format = 'img', settingsTag = 'default') {
    const bytes = normalizeBytes(sourceBytes);
    const digest = hexDigest(await sha256Bytes(bytes));
    const cleanFormat = String(format || 'img').toLowerCase().replace(/[^a-z0-9_-]/gu, '');
    const cleanTag = String(settingsTag || 'default').replace(/[^a-zA-Z0-9._-]/gu, '-');
    return `${cleanFormat}-${cleanTag}-${digest}`;
  }

  async function get(key) {
    if (!key || budgetBytes() <= 0) return null;
    return enqueue(async () => {
      if (budgetBytes() <= 0) return null;
      const dir = await openDir(false);
      if (!dir) return null;
      const index = await readIndex(dir);
      const record = index.entries[key];
      if (!record || !record.fileName) return null;
      try {
        const handle = await dir.getFileHandle(record.fileName, { create: false });
        const file = await handle.getFile();
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (bytes.byteLength === 0 || (Number.isFinite(record.size) && bytes.byteLength !== record.size)) {
          delete index.entries[key];
          await writeIndex(dir, index).catch((err) => log.info(`decode cache index update skipped (${err && err.name})`));
          await removeEntryFile(dir, record.fileName);
          return null;
        }
        record.lastUsed = now();
        await writeIndex(dir, index).catch((err) => log.info(`decode cache touch skipped (${err && err.name})`));
        return { bytes, meta: record.meta ?? null };
      } catch (error) {
        log.info(`decode cache miss for ${key} (${error && error.name})`);
        delete index.entries[key];
        await writeIndex(dir, index).catch((err) => log.info(`decode cache index prune skipped (${err && err.name})`));
        return null;
      }
    });
  }

  async function put(key, decodedBytes, meta = null) {
    const limit = budgetBytes();
    if (!key || limit <= 0) return { stored: false, reason: 'disabled' };
    const bytes = normalizeBytes(decodedBytes);
    if (bytes.byteLength === 0) return { stored: false, reason: 'empty' };
    if (bytes.byteLength > limit) return { stored: false, reason: 'oversized' };
    return enqueue(async () => {
      const currentLimit = budgetBytes();
      if (currentLimit <= 0) return { stored: false, reason: 'disabled' };
      if (bytes.byteLength > currentLimit) return { stored: false, reason: 'oversized' };
      const dir = await openDir(true);
      if (!dir) return { stored: false, reason: 'unavailable' };
      try {
        const index = await readIndex(dir);
        if (index.entries[key]) {
          await removeEntryFile(dir, index.entries[key].fileName);
          delete index.entries[key];
        }
        let used = Object.values(index.entries).reduce((sum, item) => sum + (Number(item.size) || 0), 0);
        if (used + bytes.byteLength > currentLimit) {
          const victims = Object.entries(index.entries)
            .sort((a, b) => (Number(a[1].lastUsed) || 0) - (Number(b[1].lastUsed) || 0));
          for (const [victimKey, victim] of victims) {
            if (used + bytes.byteLength <= currentLimit) break;
            await removeEntryFile(dir, victim.fileName);
            used -= Number(victim.size) || 0;
            delete index.entries[victimKey];
          }
        }
        const fileName = safeFileName(key);
        const fileHandle = await dir.getFileHandle(fileName, { create: true });
        const writable = await fileHandle.createWritable();
        await writable.write(bytes);
        await writable.close();
        index.entries[key] = {
          fileName,
          size: bytes.byteLength,
          lastUsed: now(),
          meta: meta && typeof meta === 'object' ? meta : null,
        };
        await writeIndex(dir, index);
        return { stored: true, reason: null, size: bytes.byteLength };
      } catch (error) {
        log.warn(`decode cache write skipped (${error && error.name})`);
        return { stored: false, reason: error?.name || 'write-failed' };
      }
    });
  }

  return {
    isAvailable,
    makeKey,
    get,
    put,
  };
}
