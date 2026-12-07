import { log } from './log.js';

// Local source PIN verifier store (SOURCE-PIN 0.1): dedicated IndexedDB database
// `fms-web-source-pins` storing salted PBKDF2-SHA-256 verifiers only (never raw PINs).
// Falls back cleanly to an in-memory map when IndexedDB is unavailable, and flags
// unreadable/malformed records so callers fail closed.

const databaseName = 'fms-web-source-pins';
const storeName = 'pins';
const pbkdf2Iterations = 100000;
const saltBytes = 16;
const hashBytes = 32;
const utf8 = new TextEncoder();

function toHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function fromHex(hex) {
  if (typeof hex !== 'string' || hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/iu.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.byteLength; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function constantTimeEqual(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function isValidPinFormat(pin) {
  return typeof pin === 'string' && /^\d{1,32}$/u.test(pin);
}

export function isValidVerifierRecord(record) {
  if (!record || typeof record !== 'object') return false;
  if (record.algorithm !== 'PBKDF2-SHA-256') return false;
  if (!Number.isInteger(record.iterations) || record.iterations < 10000) return false;
  if (typeof record.saltHex !== 'string' || record.saltHex.length !== saltBytes * 2) return false;
  if (typeof record.hashHex !== 'string' || record.hashHex.length !== hashBytes * 2) return false;
  return fromHex(record.saltHex) !== null && fromHex(record.hashHex) !== null;
}

async function derivePinHash(pin, salt, iterations = pbkdf2Iterations) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('WebCrypto subtle is unavailable');
  const key = await subtle.importKey('raw', utf8.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    key,
    hashBytes * 8,
  );
  return new Uint8Array(bits);
}

export async function createPinVerifier(sourceKey, pin) {
  if (!isValidPinFormat(pin)) throw new RangeError('PIN must be 1..32 ASCII digits');
  const salt = new Uint8Array(saltBytes);
  globalThis.crypto.getRandomValues(salt);
  const hash = await derivePinHash(pin, salt, pbkdf2Iterations);
  const record = {
    sourceKey: String(sourceKey),
    algorithm: 'PBKDF2-SHA-256',
    iterations: pbkdf2Iterations,
    saltHex: toHex(salt),
    hashHex: toHex(hash),
    updatedAt: Date.now(),
  };
  hash.fill(0);
  return record;
}

export async function verifyPinAgainstRecord(pin, record) {
  if (!isValidPinFormat(pin) || !isValidVerifierRecord(record)) return false;
  const salt = fromHex(record.saltHex);
  const expected = fromHex(record.hashHex);
  if (!salt || !expected) return false;
  try {
    const actual = await derivePinHash(pin, salt, record.iterations);
    const ok = constantTimeEqual(actual, expected);
    actual.fill(0);
    return ok;
  } catch (error) {
    log.warn(`source PIN verification failed (${error && error.name})`);
    return false;
  }
}

function request(op) {
  return new Promise((resolve, reject) => {
    op.onsuccess = () => resolve(op.result);
    op.onerror = () => reject(op.error);
  });
}

function createIndexedDbBackend() {
  const memory = new Map();
  let opening = null;

  function openDb() {
    if (!globalThis.indexedDB) return Promise.resolve(null);
    opening ??= new Promise((resolve) => {
      let req;
      try {
        req = globalThis.indexedDB.open(databaseName, 1);
      } catch (error) {
        log.warn(`source PIN store unavailable (${error && error.name})`);
        resolve(null);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName, { keyPath: 'sourceKey' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        log.warn(`source PIN store unavailable (${req.error && req.error.name})`);
        resolve(null);
      };
      req.onblocked = () => log.warn('source PIN store blocked by another tab');
    });
    return opening;
  }

  return {
    async get(key) {
      const db = await openDb();
      if (!db) return memory.get(key) ?? null;
      try {
        const row = await request(db.transaction(storeName, 'readonly').objectStore(storeName).get(key));
        return row ?? memory.get(key) ?? null;
      } catch (error) {
        log.warn(`source PIN read failed (${error && error.name})`);
        throw error;
      }
    },
    async put(record) {
      memory.set(record.sourceKey, record);
      const db = await openDb();
      if (!db) return;
      await request(db.transaction(storeName, 'readwrite').objectStore(storeName).put(record));
    },
    async delete(key) {
      memory.delete(key);
      const db = await openDb();
      if (!db) return;
      await request(db.transaction(storeName, 'readwrite').objectStore(storeName).delete(key));
    },
    async keys() {
      const db = await openDb();
      if (!db) return [...memory.keys()];
      const all = await request(db.transaction(storeName, 'readonly').objectStore(storeName).getAllKeys());
      return Array.isArray(all) ? all.map(String) : [...memory.keys()];
    },
  };
}

export function createSourcePinStore({ backend = null } = {}) {
  const store = backend ?? createIndexedDbBackend();
  return {
    async getVerifier(sourceKey) {
      const key = String(sourceKey || '');
      if (!key) return { ok: false, reason: 'missing-key', record: null };
      try {
        const record = await store.get(key);
        if (!record) return { ok: true, record: null };
        if (!isValidVerifierRecord(record)) return { ok: false, reason: 'corrupt-verifier', record: null };
        return { ok: true, record };
      } catch {
        return { ok: false, reason: 'store-error', record: null };
      }
    },
    async saveVerifier(record) {
      await store.put(record);
    },
    async deleteVerifier(sourceKey) {
      const key = String(sourceKey || '');
      if (!key) return;
      await store.delete(key);
    },
    async listProtectedKeys() {
      try {
        return new Set(await store.keys());
      } catch (error) {
        log.warn(`source PIN key listing failed (${error && error.name})`);
        return new Set();
      }
    },
  };
}
