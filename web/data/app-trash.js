import { existsEntry, findFreeName } from './local-move.js';
import { log } from './log.js';

// App trash (matrix row 61, F061): moves deleted local files into OPFS under `fms-web-trash/`
// with metadata and the original directory handle stored in dedicated IndexedDB `fms-web-trash`
// v1, enabling restore and automatic retention-based cleanup. Falls back to an in-memory map when
// OPFS or IndexedDB is unavailable.

export const TRASH_RETENTION_DAYS = Object.freeze([1, 7, 30, 0]);

const databaseName = 'fms-web-trash';
const storeName = 'items';
const opfsFolderName = 'fms-web-trash';
const dayMs = 24 * 60 * 60 * 1000;

function request(operation) {
  return new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });
}

function makeId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `trash-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function copyFileBytes(file) {
  return new Uint8Array(await file.arrayBuffer());
}

async function writeAll(writable, bytes) {
  if (typeof writable.getWriter === 'function') {
    const writer = writable.getWriter();
    await writer.write(bytes);
    await writer.close();
    return;
  }
  await writable.write(bytes);
  await writable.close();
}

export function createAppTrash({ opfsRoot = null, idbFactory = globalThis.indexedDB, now = Date.now } = {}) {
  const memoryMeta = new Map();
  const memoryBlobs = new Map();
  let opening = null;
  let resolvedOpfs = null;

  function database() {
    if (!idbFactory) return Promise.resolve(null);
    opening ??= new Promise((resolve) => {
      let open;
      try {
        open = idbFactory.open(databaseName, 1);
      } catch (error) {
        log.warn(`app trash store unavailable (${error && error.name})`);
        resolve(null);
        return;
      }
      open.onupgradeneeded = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName, { keyPath: 'id' });
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => {
        log.warn(`app trash store unavailable (${open.error && open.error.name})`);
        resolve(null);
      };
      open.onblocked = () => log.warn('app trash store is blocked by another tab');
    });
    return opening;
  }

  async function inStore(mode, run) {
    const db = await database();
    if (!db) return null;
    try {
      return await request(run(db.transaction(storeName, mode).objectStore(storeName)));
    } catch (error) {
      log.warn(`app trash ${mode} failed (${error && error.name})`);
      return null;
    }
  }

  async function getTrashDir() {
    if (resolvedOpfs !== null) return resolvedOpfs || null;
    try {
      const root = opfsRoot ?? (globalThis.navigator?.storage?.getDirectory ? await globalThis.navigator.storage.getDirectory() : null);
      if (!root) {
        resolvedOpfs = false;
        return null;
      }
      resolvedOpfs = await root.getDirectoryHandle(opfsFolderName, { create: true });
      return resolvedOpfs;
    } catch (error) {
      log.warn(`OPFS trash directory unavailable (${error && error.name})`);
      resolvedOpfs = false;
      return null;
    }
  }

  async function writeBackupBytes(id, bytes) {
    const dir = await getTrashDir();
    if (dir) {
      try {
        const handle = await dir.getFileHandle(id, { create: true });
        const writable = await handle.createWritable({ keepExistingData: false });
        await writeAll(writable, bytes);
        const check = await handle.getFile();
        if (check.size !== bytes.byteLength) throw new Error('trash backup size mismatch');
        return 'opfs';
      } catch (error) {
        log.warn(`OPFS trash write failed, using fallback (${error && error.name})`);
      }
    }
    memoryBlobs.set(id, bytes);
    return 'memory';
  }

  async function readBackupBytes(record) {
    if (record.storage === 'opfs') {
      const dir = await getTrashDir();
      if (dir) {
        try {
          const handle = await dir.getFileHandle(record.id, { create: false });
          const file = await handle.getFile();
          return new Uint8Array(await file.arrayBuffer());
        } catch (error) {
          log.warn(`OPFS trash read failed (${error && error.name})`);
        }
      }
    }
    if (record.blob instanceof Uint8Array) return record.blob;
    return memoryBlobs.get(record.id) ?? null;
  }

  async function removeBackupBytes(record) {
    memoryBlobs.delete(record.id);
    if (record.storage === 'opfs') {
      const dir = await getTrashDir();
      if (dir) {
        try {
          await dir.removeEntry(record.id);
        } catch (error) {
          if (!error || error.name !== 'NotFoundError') {
            log.warn(`OPFS trash entry cleanup failed (${error && error.name})`);
          }
        }
      }
    }
  }

  async function loadAllRecords() {
    const fromDb = await inStore('readonly', (store) => store.getAll());
    if (Array.isArray(fromDb)) {
      for (const rec of fromDb) {
        if (rec && typeof rec.id === 'string') memoryMeta.set(rec.id, rec);
      }
    }
    return [...memoryMeta.values()].sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0));
  }

  function toPublic(record) {
    return {
      id: record.id,
      name: record.name,
      size: record.size,
      lastModified: record.lastModified,
      deletedAt: record.deletedAt,
      expiresAt: record.expiresAt,
      folderLabel: record.folderLabel,
      path: [...(record.path ?? [])],
      hasOriginalDir: Boolean(record.originalDirHandle),
    };
  }

  return {
    async trashFile({ sourceDirectory, name, folderLabel = '', path = [], retentionDays = 7 }) {
      let sourceHandle;
      try {
        sourceHandle = await sourceDirectory.getFileHandle(name, { create: false });
      } catch (error) {
        if (error && error.name === 'NotFoundError') return { outcome: 'missing', item: null };
        log.warn(`trash source lookup failed (${error && error.name})`);
        return { outcome: error && error.name === 'NotAllowedError' ? 'denied' : 'failed', item: null };
      }
      const file = await sourceHandle.getFile();
      const bytes = await copyFileBytes(file);
      const id = makeId();
      let storage;
      try {
        storage = await writeBackupBytes(id, bytes);
      } catch (error) {
        log.warn(`trash backup failed (${error && error.name})`);
        return { outcome: 'failed', item: null };
      }
      const deletedAt = now();
      const days = Number.isFinite(Number(retentionDays)) ? Number(retentionDays) : 7;
      const expiresAt = days > 0 ? deletedAt + days * dayMs : 0;
      const record = {
        id,
        name: file.name,
        size: file.size,
        lastModified: file.lastModified || deletedAt,
        deletedAt,
        expiresAt,
        folderLabel: String(folderLabel || sourceDirectory.name || ''),
        path: Array.isArray(path) ? [...path] : [],
        originalDirHandle: sourceDirectory,
        storage,
        // Keep inline bytes only when OPFS is unavailable and IDB is present.
        blob: storage === 'memory' && idbFactory ? bytes : null,
      };
      memoryMeta.set(id, record);
      await inStore('readwrite', (store) => store.put(record));
      try {
        await sourceDirectory.removeEntry(name);
      } catch (error) {
        memoryMeta.delete(id);
        await inStore('readwrite', (store) => store.delete(id));
        await removeBackupBytes(record);
        log.warn(`source could not be removed after trash backup (${error && error.name})`);
        return { outcome: error && error.name === 'NotAllowedError' ? 'denied' : 'failed', item: null };
      }
      return { outcome: 'trashed', item: toPublic(record) };
    },

    async listItems() {
      const records = await loadAllRecords();
      return records.map(toPublic);
    },

    async readItemBytes(id) {
      await loadAllRecords();
      const record = memoryMeta.get(id);
      if (!record) return null;
      return readBackupBytes(record);
    },

    async restoreItem(id, { fallbackDirectory = null, conflict = 'rename' } = {}) {
      await loadAllRecords();
      const record = memoryMeta.get(id);
      if (!record) return { outcome: 'missing', targetName: null };
      const targetDir = record.originalDirHandle ?? fallbackDirectory;
      if (!targetDir) return { outcome: 'no-target', targetName: record.name };
      const bytes = await readBackupBytes(record);
      if (!bytes) return { outcome: 'missing-data', targetName: record.name };

      let finalName = record.name;
      try {
        if (await existsEntry(targetDir, finalName)) {
          if (conflict === 'skip') return { outcome: 'clash', targetName: finalName };
          if (conflict === 'rename') {
            const candidate = await findFreeName(finalName, (n) => existsEntry(targetDir, n));
            if (!candidate) return { outcome: 'clash', targetName: finalName };
            finalName = candidate;
          }
        }
      } catch (error) {
        log.warn(`restore collision check failed (${error && error.name})`);
        return { outcome: error && error.name === 'NotAllowedError' ? 'denied' : 'failed', targetName: finalName };
      }

      try {
        const handle = await targetDir.getFileHandle(finalName, { create: true });
        const writable = await handle.createWritable({ keepExistingData: false });
        await writeAll(writable, bytes);
        const check = await handle.getFile();
        if (check.size !== bytes.byteLength) throw new Error('restored size mismatch');
      } catch (error) {
        log.warn(`restore write failed (${error && error.name})`);
        return { outcome: error && error.name === 'NotAllowedError' ? 'denied' : 'failed', targetName: finalName };
      }

      memoryMeta.delete(id);
      await inStore('readwrite', (store) => store.delete(id));
      await removeBackupBytes(record);
      return { outcome: 'restored', targetName: finalName, item: toPublic(record) };
    },

    async purgeItem(id) {
      await loadAllRecords();
      const record = memoryMeta.get(id);
      if (!record) return false;
      memoryMeta.delete(id);
      await inStore('readwrite', (store) => store.delete(id));
      await removeBackupBytes(record);
      return true;
    },

    async emptyTrash() {
      const records = await loadAllRecords();
      for (const record of records) {
        await removeBackupBytes(record);
      }
      memoryMeta.clear();
      memoryBlobs.clear();
      await inStore('readwrite', (store) => store.clear());
      return records.length;
    },

    async cleanupExpired(timestamp = now()) {
      const records = await loadAllRecords();
      let removed = 0;
      for (const record of records) {
        if (record.expiresAt > 0 && record.expiresAt <= timestamp) {
          memoryMeta.delete(record.id);
          await inStore('readwrite', (store) => store.delete(record.id));
          await removeBackupBytes(record);
          removed += 1;
        }
      }
      return removed;
    },
  };
}
