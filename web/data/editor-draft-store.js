import { log } from './log.js';

// Private crash-recovery draft store (CAPTURE-OUTPUT 0.9 / 0.12 section 5): keeps transient
// editor auto-save and unconfirmed download recovery drafts in dedicated IndexedDB
// `fms-web-editor-drafts` v1 with safe in-memory fallback when IndexedDB is unavailable.

const databaseName = 'fms-web-editor-drafts';
const storeName = 'drafts';

function request(operation) {
  return new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });
}

export function createEditorDraftStore({ idbFactory = globalThis.indexedDB, now = Date.now } = {}) {
  const memory = new Map();
  let opening = null;

  function database() {
    if (!idbFactory) return Promise.resolve(null);
    opening ??= new Promise((resolve) => {
      let open;
      try {
        open = idbFactory.open(databaseName, 1);
      } catch (error) {
        log.warn(`editor draft store unavailable (${error && error.name})`);
        resolve(null);
        return;
      }
      open.onupgradeneeded = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName, { keyPath: 'id' });
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => {
        log.warn(`editor draft store unavailable (${open.error && open.error.name})`);
        resolve(null);
      };
      open.onblocked = () => log.warn('editor draft store is blocked by another tab');
    });
    return opening;
  }

  async function inStore(mode, run) {
    const db = await database();
    if (!db) return { ok: false, unavailable: true, value: null };
    try {
      const value = await request(run(db.transaction(storeName, mode).objectStore(storeName)));
      return { ok: true, value };
    } catch (error) {
      log.warn(`editor draft ${mode} failed (${error && error.name})`);
      return { ok: false, error: error?.name || 'Error', value: null };
    }
  }

  return {
    async saveDraft(draft) {
      if (!draft?.id) return { ok: false, error: 'missing-id' };
      const record = { ...draft, updatedAt: now() };
      memory.set(record.id, record);
      const res = await inStore('readwrite', (store) => store.put(record));
      if (res.ok || res.unavailable) return { ok: true, persistent: res.ok, record };
      return { ok: false, persistent: false, error: res.error, record };
    },
    async loadDraft(id) {
      if (!id) return null;
      const res = await inStore('readonly', (store) => store.get(id));
      if (res.ok) return res.value ?? memory.get(id) ?? null;
      return memory.get(id) ?? null;
    },
    async listDrafts() {
      const res = await inStore('readonly', (store) => store.getAll());
      if (res.ok && Array.isArray(res.value)) return res.value;
      return [...memory.values()];
    },
    async deleteDraft(id) {
      if (!id) return true;
      memory.delete(id);
      const res = await inStore('readwrite', (store) => store.delete(id));
      return res.ok || res.unavailable;
    },
    async clearAll() {
      memory.clear();
      const res = await inStore('readwrite', (store) => store.clear());
      return res.ok || res.unavailable;
    },
  };
}
