import { log } from './log.js';

// Persistent 50-step operation undo stack (matrix row 62, F062), stored in dedicated IndexedDB
// `fms-web-undo` v1 with an in-memory fallback when IndexedDB is unavailable.

export const MAX_UNDO_STEPS = 50;

const databaseName = 'fms-web-undo';
const storeName = 'steps';

function request(operation) {
  return new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });
}

export function createUndoStore({ maxSteps = MAX_UNDO_STEPS, idbFactory = globalThis.indexedDB, now = Date.now } = {}) {
  let memorySteps = [];
  let seq = 0;
  let opening = null;

  function database() {
    if (!idbFactory) return Promise.resolve(null);
    opening ??= new Promise((resolve) => {
      let open;
      try {
        open = idbFactory.open(databaseName, 1);
      } catch (error) {
        log.warn(`undo store unavailable (${error && error.name})`);
        resolve(null);
        return;
      }
      open.onupgradeneeded = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName, { keyPath: 'id' });
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => {
        log.warn(`undo store unavailable (${open.error && open.error.name})`);
        resolve(null);
      };
      open.onblocked = () => log.warn('undo store is blocked by another tab');
    });
    return opening;
  }

  async function inStore(mode, run) {
    const db = await database();
    if (!db) return null;
    try {
      return await request(run(db.transaction(storeName, mode).objectStore(storeName)));
    } catch (error) {
      log.warn(`undo store ${mode} failed (${error && error.name})`);
      return null;
    }
  }

  function sortChronological(list) {
    return [...list].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  }

  return {
    async loadSteps() {
      const fromDb = await inStore('readonly', (store) => store.getAll());
      if (Array.isArray(fromDb)) {
        memorySteps = sortChronological(fromDb).slice(-maxSteps);
        for (const item of memorySteps) {
          if (Number(item.seq) > seq) seq = Number(item.seq);
        }
      }
      return [...memorySteps];
    },

    async pushStep(step) {
      await this.loadSteps();
      seq += 1;
      const record = {
        ...step,
        id: step.id || `undo-${now()}-${seq}`,
        seq,
        createdAt: step.createdAt ?? now(),
      };
      memorySteps.push(record);
      const dropped = [];
      while (memorySteps.length > maxSteps) {
        dropped.push(memorySteps.shift());
      }
      await inStore('readwrite', (store) => store.put(record));
      for (const old of dropped) {
        if (old?.id) await inStore('readwrite', (store) => store.delete(old.id));
      }
      return record;
    },

    async popStep() {
      await this.loadSteps();
      if (memorySteps.length === 0) return null;
      const top = memorySteps.pop();
      if (top?.id) await inStore('readwrite', (store) => store.delete(top.id));
      return top;
    },

    async peekStep() {
      await this.loadSteps();
      return memorySteps.length > 0 ? memorySteps[memorySteps.length - 1] : null;
    },

    async clearSteps() {
      memorySteps = [];
      await inStore('readwrite', (store) => store.clear());
    },
  };
}
