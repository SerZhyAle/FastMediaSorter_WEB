import { decodeTextPreservingFormat, inPlaceSaveText } from './capture-output.js';
import { log } from './log.js';

// Notes store (matrix row 160, F160; CAPTURE-OUTPUT 0.9 rule 9 + 0.11 Part A rule 3): stores
// browser-private local Notes in IndexedDB `fms-web-notes` v1 + optional OPFS mirror `fms-web-notes/`
// serialized with `navigator.locks`, and manages an optional user-granted `Documents/Notes` folder.

const databaseName = 'fms-web-notes';
const notesStoreName = 'notes';
const metaStoreName = 'meta';
const opfsDirName = 'fms-web-notes';
const folderMetaKey = 'notes-folder-handle';

export const NOTES_PREVIEW_PREFIX_BYTES = 8192;
export const NOTES_PREVIEW_PREFIX_CHARS = 2048;

function request(operation) {
  return new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });
}

export function createNotesStore({
  idbFactory = globalThis.indexedDB,
  opfsRoot = null,
  locks = globalThis.navigator?.locks,
  now = Date.now,
} = {}) {
  const memoryNotes = new Map();
  let memoryFolder = null;
  let opening = null;
  let resolvedOpfs = null;
  let lockTail = Promise.resolve();

  async function withLock(fn) {
    if (locks && typeof locks.request === 'function') {
      return locks.request('fms-web-notes-store', fn);
    }
    const next = lockTail.then(fn, fn);
    lockTail = next.catch((error) => log.info(`notes lock step failed (${error && error.name})`));
    return next;
  }

  function database() {
    if (!idbFactory) return Promise.resolve(null);
    opening ??= new Promise((resolve) => {
      let open;
      try {
        open = idbFactory.open(databaseName, 1);
      } catch (error) {
        log.warn(`notes store unavailable (${error && error.name})`);
        resolve(null);
        return;
      }
      open.onupgradeneeded = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains(notesStoreName)) db.createObjectStore(notesStoreName, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(metaStoreName)) db.createObjectStore(metaStoreName, { keyPath: 'key' });
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => {
        log.warn(`notes store unavailable (${open.error && open.error.name})`);
        resolve(null);
      };
      open.onblocked = () => log.warn('notes store is blocked by another tab');
    });
    return opening;
  }

  async function inStore(store, mode, run) {
    const db = await database();
    if (!db) return { ok: false, unavailable: true, value: null };
    try {
      const value = await request(run(db.transaction(store, mode).objectStore(store)));
      return { ok: true, value };
    } catch (error) {
      log.warn(`notes ${store} ${mode} failed (${error && error.name})`);
      return { ok: false, error: error?.name || 'Error', value: null };
    }
  }

  async function getOpfsDir() {
    if (resolvedOpfs !== null) return resolvedOpfs || null;
    try {
      const root = opfsRoot ?? (globalThis.navigator?.storage?.getDirectory ? await globalThis.navigator.storage.getDirectory() : null);
      if (!root) {
        resolvedOpfs = false;
        return null;
      }
      resolvedOpfs = await root.getDirectoryHandle(opfsDirName, { create: true });
      return resolvedOpfs;
    } catch (error) {
      log.info(`notes OPFS mirror unavailable (${error && error.name})`);
      resolvedOpfs = false;
      return null;
    }
  }

  async function mirrorToOpfs(name, text) {
    const dir = await getOpfsDir();
    if (!dir) return;
    try {
      const h = await dir.getFileHandle(name, { create: true });
      const w = await h.createWritable({ keepExistingData: false });
      await w.write(new TextEncoder().encode(text));
      await w.close();
    } catch (error) {
      log.warn(`notes OPFS mirror write failed (${error && error.name})`);
    }
  }

  async function removeFromOpfs(name) {
    const dir = await getOpfsDir();
    if (!dir || !name) return;
    await dir.removeEntry(name).catch((error) => {
      if (error?.name !== 'NotFoundError') log.warn(`notes OPFS remove failed (${error && error.name})`);
    });
  }

  return {
    async listPrivateNotes() {
      const res = await inStore(notesStoreName, 'readonly', (s) => s.getAll());
      if (res.ok && Array.isArray(res.value)) return res.value;
      return [...memoryNotes.values()];
    },
    async getPrivateNote(id) {
      const res = await inStore(notesStoreName, 'readonly', (s) => s.get(id));
      if (res.ok) return res.value ?? memoryNotes.get(id) ?? null;
      return memoryNotes.get(id) ?? null;
    },
    async putPrivateNote(note) {
      return withLock(async () => {
        const record = {
          id: note.id || note.name,
          name: note.name,
          content: String(note.content ?? ''),
          lastModified: note.lastModified ?? now(),
          storage: 'private',
        };
        memoryNotes.set(record.id, record);
        const res = await inStore(notesStoreName, 'readwrite', (s) => s.put(record));
        await mirrorToOpfs(record.name, record.content);
        if (!res.ok && !res.unavailable) return { ok: false, error: res.error, note: record };
        return { ok: true, note: record };
      });
    },
    async deletePrivateNote(id) {
      return withLock(async () => {
        const existing = memoryNotes.get(id) || (await this.getPrivateNote(id));
        memoryNotes.delete(id);
        const res = await inStore(notesStoreName, 'readwrite', (s) => s.delete(id));
        if (existing?.name) await removeFromOpfs(existing.name);
        return res.ok || res.unavailable;
      });
    },
    async saveFolderHandle(handle) {
      memoryFolder = handle;
      const res = await inStore(metaStoreName, 'readwrite', (s) => s.put({ key: folderMetaKey, handle }));
      return res.ok || res.unavailable;
    },
    async loadFolderHandle() {
      const res = await inStore(metaStoreName, 'readonly', (s) => s.get(folderMetaKey));
      if (res.ok && res.value?.handle) return res.value.handle;
      return memoryFolder;
    },
    async clearFolderHandle() {
      memoryFolder = null;
      const res = await inStore(metaStoreName, 'readwrite', (s) => s.delete(folderMetaKey));
      return res.ok || res.unavailable;
    },
    async listFolderNotes(
      dirHandle,
      {
        fullBody = false,
        maxPrefixBytes = NOTES_PREVIEW_PREFIX_BYTES,
        maxPrefixChars = NOTES_PREVIEW_PREFIX_CHARS,
      } = {},
    ) {
      if (!dirHandle || typeof dirHandle.values !== 'function') return [];
      const items = [];
      for await (const child of dirHandle.values()) {
        if (child.kind !== 'file') continue;
        const lower = child.name.toLowerCase();
        if (!lower.endsWith('.txt') && !lower.endsWith('.md')) continue;
        try {
          const file = await child.getFile();
          const fileSize = Number(file.size) || 0;
          if (fullBody) {
            const bytes = new Uint8Array(await file.arrayBuffer());
            const decoded = decodeTextPreservingFormat(bytes);
            items.push({
              id: `folder:${child.name}`,
              name: child.name,
              content: decoded.text,
              previewText: decoded.text.slice(0, maxPrefixChars),
              format: decoded.format,
              isPrefixOnly: false,
              size: fileSize,
              lastModified: file.lastModified || 0,
              handle: child,
              storage: 'folder',
            });
          } else {
            const sliceBlob = typeof file.slice === 'function' ? file.slice(0, maxPrefixBytes) : file;
            const bytes = new Uint8Array(await sliceBlob.arrayBuffer());
            const decoded = decodeTextPreservingFormat(bytes);
            const isPrefixOnly = fileSize > maxPrefixBytes || decoded.text.length > maxPrefixChars;
            const previewText = decoded.text.slice(0, maxPrefixChars);
            items.push({
              id: `folder:${child.name}`,
              name: child.name,
              content: isPrefixOnly ? null : decoded.text,
              previewText,
              format: decoded.format,
              isPrefixOnly,
              size: fileSize,
              lastModified: file.lastModified || 0,
              handle: child,
              storage: 'folder',
            });
          }
        } catch (error) {
          log.warn(`skipping unreadable note ${child.name} (${error && (error.name || error.message)})`);
        }
      }
      return items;
    },
    async readFolderNoteFull(dirHandle, nameOrHandle) {
      if (!dirHandle && typeof nameOrHandle === 'string') return { ok: false, unsupported: true };
      try {
        const handle = typeof nameOrHandle === 'string'
          ? await dirHandle.getFileHandle(nameOrHandle, { create: false })
          : nameOrHandle;
        const file = await handle.getFile();
        const bytes = new Uint8Array(await file.arrayBuffer());
        const decoded = decodeTextPreservingFormat(bytes);
        return {
          ok: true,
          content: decoded.text,
          format: decoded.format,
          lastModified: file.lastModified || 0,
        };
      } catch (error) {
        log.warn(`failed reading full note (${error && (error.name || error.message)})`);
        return { ok: false, error: error?.name || error?.message || 'Error' };
      }
    },
    async saveFolderNoteInPlace(dirHandle, name, text, originalFormat) {
      if (!dirHandle || typeof dirHandle.getFileHandle !== 'function') {
        return { ok: false, unsupported: true };
      }
      try {
        const handle = await dirHandle.getFileHandle(name, { create: false });
        return await inPlaceSaveText({ fileHandle: handle, text, originalFormat });
      } catch (error) {
        return { ok: false, denied: error?.name === 'NotAllowedError', error: error?.name || 'Error' };
      }
    },
    async deleteFolderNote(dirHandle, name) {
      if (!dirHandle || typeof dirHandle.removeEntry !== 'function') return { ok: false, unsupported: true };
      try {
        await dirHandle.removeEntry(name);
        return { ok: true };
      } catch (error) {
        return { ok: false, denied: error?.name === 'NotAllowedError', error: error?.name || 'Error' };
      }
    },
  };
}
