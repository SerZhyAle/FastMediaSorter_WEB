import { log } from './log.js';

// CAPTURE-OUTPUT 0.12 Part A items 5-6: dedicated IndexedDB `fms-web-capture-recovery` v1
// storing incremental recording chunks and incomplete/unconfirmed capture recovery metadata,
// with safe in-memory fallback when IndexedDB is unavailable or quota is exceeded.

const databaseName = 'fms-web-capture-recovery';
const sessionsStore = 'sessions';
const chunksStore = 'chunks';

function request(op) {
  return new Promise((resolve, reject) => {
    op.onsuccess = () => resolve(op.result);
    op.onerror = () => reject(op.error);
  });
}

function concatChunks(list) {
  const total = list.reduce((sum, item) => sum + item.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const part of list) {
    out.set(part, off);
    off += part.byteLength;
  }
  return out;
}

export function createCaptureRecoveryStore({ idbFactory = globalThis.indexedDB, now = Date.now } = {}) {
  const memorySessions = new Map();
  const memoryChunks = new Map();
  let opening = null;

  function database() {
    if (!idbFactory) return Promise.resolve(null);
    opening ??= new Promise((resolve) => {
      let open;
      try {
        open = idbFactory.open(databaseName, 1);
      } catch (error) {
        log.warn(`capture recovery store unavailable (${error && error.name})`);
        resolve(null);
        return;
      }
      open.onupgradeneeded = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains(sessionsStore)) {
          db.createObjectStore(sessionsStore, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(chunksStore)) {
          const store = db.createObjectStore(chunksStore, { keyPath: 'chunkKey' });
          store.createIndex('bySession', 'sessionId', { unique: false });
        }
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => {
        log.warn(`capture recovery store open failed (${open.error && open.error.name})`);
        resolve(null);
      };
      open.onblocked = () => log.warn('capture recovery store blocked by another tab');
    });
    return opening;
  }

  async function withStore(storeName, mode, run) {
    const db = await database();
    if (!db) return { ok: false, unavailable: true, value: null };
    try {
      const value = await request(run(db.transaction(storeName, mode).objectStore(storeName)));
      return { ok: true, value };
    } catch (error) {
      const name = error?.name || 'Error';
      log.warn(`capture recovery ${mode} on ${storeName} failed (${name})`);
      return { ok: false, quotaExceeded: name === 'QuotaExceededError', error: name, value: null };
    }
  }

  return {
    async createSession(meta) {
      if (!meta?.id) return { ok: false, error: 'missing-id' };
      const record = {
        ...meta,
        status: meta.status || 'recording',
        chunkCount: meta.chunkCount || 0,
        byteLength: meta.byteLength || 0,
        updatedAt: now(),
      };
      memorySessions.set(record.id, record);
      memoryChunks.set(record.id, memoryChunks.get(record.id) ?? []);
      const res = await withStore(sessionsStore, 'readwrite', (store) => store.put(record));
      return {
        ok: res.ok || res.unavailable,
        persistent: res.ok,
        quotaExceeded: Boolean(res.quotaExceeded),
        error: res.error || null,
        record,
      };
    },

    async appendChunk(sessionId, bytes) {
      if (!sessionId || !bytes) return { ok: false, error: 'invalid-args' };
      const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      const list = memoryChunks.get(sessionId) ?? [];
      const seq = list.length;
      list.push(data);
      memoryChunks.set(sessionId, list);
      const existing = memorySessions.get(sessionId);
      const updated = existing
        ? { ...existing, chunkCount: list.length, byteLength: existing.byteLength + data.byteLength, updatedAt: now() }
        : { id: sessionId, status: 'recording', chunkCount: list.length, byteLength: data.byteLength, updatedAt: now() };
      memorySessions.set(sessionId, updated);

      const chunkRes = await withStore(chunksStore, 'readwrite', (store) => store.put({
        chunkKey: `${sessionId}:${String(seq).padStart(6, '0')}`,
        sessionId,
        seq,
        bytes: data,
      }));
      if (chunkRes.ok) {
        await withStore(sessionsStore, 'readwrite', (store) => store.put(updated));
      }
      return {
        ok: true,
        persistent: chunkRes.ok,
        quotaExceeded: Boolean(chunkRes.quotaExceeded),
        error: chunkRes.error || null,
        seq,
        byteLength: updated.byteLength,
      };
    },

    async updateSession(sessionId, patch) {
      const current = await this.getSession(sessionId);
      if (!current) return { ok: false, error: 'not-found' };
      const next = { ...current, ...patch, id: sessionId, updatedAt: now() };
      memorySessions.set(sessionId, next);
      const res = await withStore(sessionsStore, 'readwrite', (store) => store.put(next));
      return {
        ok: res.ok || res.unavailable,
        persistent: res.ok,
        quotaExceeded: Boolean(res.quotaExceeded),
        record: next,
      };
    },

    async getSession(sessionId) {
      if (!sessionId) return null;
      const mem = memorySessions.get(sessionId);
      if (mem) return mem;
      const res = await withStore(sessionsStore, 'readonly', (store) => store.get(sessionId));
      return res.ok ? (res.value ?? null) : null;
    },

    async assembleSessionBytes(sessionId) {
      const memList = memoryChunks.get(sessionId);
      if (memList && memList.length > 0) return concatChunks(memList);
      const res = await withStore(chunksStore, 'readonly', (store) => store.index('bySession').getAll(sessionId));
      if (res.ok && Array.isArray(res.value) && res.value.length > 0) {
        const sorted = [...res.value].sort((a, b) => a.seq - b.seq);
        return concatChunks(sorted.map((row) => (row.bytes instanceof Uint8Array ? row.bytes : new Uint8Array(row.bytes))));
      }
      return new Uint8Array(0);
    },

    async listSessions() {
      const merged = new Map();
      const res = await withStore(sessionsStore, 'readonly', (store) => store.getAll());
      if (res.ok && Array.isArray(res.value)) {
        for (const row of res.value) merged.set(row.id, row);
      }
      for (const [id, row] of memorySessions.entries()) {
        merged.set(id, row);
      }
      return [...merged.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    },

    async deleteSession(sessionId) {
      if (!sessionId) return true;
      memorySessions.delete(sessionId);
      memoryChunks.delete(sessionId);
      const resSession = await withStore(sessionsStore, 'readwrite', (store) => store.delete(sessionId));
      const db = await database();
      if (db) {
        try {
          const tx = db.transaction(chunksStore, 'readwrite');
          const store = tx.objectStore(chunksStore);
          const keys = await request(store.index('bySession').getAllKeys(sessionId));
          for (const key of keys ?? []) {
            await request(store.delete(key));
          }
        } catch (error) {
          log.warn(`capture recovery chunk delete failed (${error && error.name})`);
        }
      }
      return resSession.ok || resSession.unavailable;
    },

    async clearAll() {
      memorySessions.clear();
      memoryChunks.clear();
      await withStore(sessionsStore, 'readwrite', (store) => store.clear());
      await withStore(chunksStore, 'readwrite', (store) => store.clear());
      return true;
    },
  };
}
