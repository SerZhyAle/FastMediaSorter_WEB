import { log } from '../log.js';
import { fromBase64Url, fromUtf8, toBase64Url, utf8 } from '../e2e/bytes.js';
import { modes, sources } from './encoders.js';

// Broadcasts prepared before their start (DEVICE-EXCHANGE items DW and GX 4). The broadcastId, the
// outward password, the own pair's password and the outward relay group key are fixed now and used by
// one later start; nothing reaches the server before it, so this browser is their only home. The
// secrets live only as AES-256-GCM ciphertext under a non-extractable key kept in this database, with
// a fresh nonce on every write, bound to their broadcastId. The rest of a record (mode, title, dates,
// password choice) stays in clear so the list shows without opening anything.
//
// A database of its own; version 1 is its first, and its upgrade handler only adds what an older
// version lacks, so a later version upgrades a version 1 database. Clearing site data loses every
// prepared broadcast together with its key.

const databaseName = 'fms-web-prepared';
const databaseVersion = 1;
const keyStoreName = 'keys';
const linkStoreName = 'links';
const keyRecordName = 'secrets';
const storedVersion = 1;
const nonceLength = 12;
const tagBits = 128;
const linkKeyLength = 32;
const dayMs = 86400000;
// A caller may round createdAt and until differently.
const clockSlackMs = 60000;

export const maxLivePrepared = 5;
export const defaultDays = 7;
export const maxDays = 30;
export const minDays = 1;
export const passwordChoices = Object.freeze(['generated', 'own', 'none']);

export const PreparedFailure = Object.freeze({ UNAVAILABLE: 'unavailable', LIMIT: 'limit' });

function timeOf(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Date.parse(value);
  return Number.NaN;
}

function rfc3339(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function shortId(broadcastId) {
  return String(broadcastId).slice(0, 8);
}

// The `until` of a broadcast prepared at `createdAt` for `days`, the days kept within the DW range.
export function preparedUntil(createdAt, days = defaultDays) {
  const wanted = Number.isFinite(Number(days)) ? Math.round(Number(days)) : defaultDays;
  const span = Math.min(maxDays, Math.max(minDays, wanted));
  return rfc3339(timeOf(createdAt) + span * dayMs);
}

function checkRecord(record) {
  const refuse = (what) => {
    throw new TypeError(`a prepared broadcast needs ${what}`);
  };
  if (!record || typeof record !== 'object') refuse('a record');
  if (typeof record.broadcastId !== 'string' || record.broadcastId.length === 0) refuse('a broadcastId');
  const created = timeOf(record.createdAt);
  const until = timeOf(record.until);
  if (!Number.isFinite(created) || !Number.isFinite(until) || until <= created
    || until - created > maxDays * dayMs + clockSlackMs) {
    refuse('an until within the allowed days');
  }
  if (!modes.includes(record.mode)) refuse('a broadcast mode');
  if (record.sourceId !== undefined && !sources.includes(record.sourceId)) refuse('a known source');
  if (record.title !== undefined && typeof record.title !== 'string') refuse('a text title');
  if (!passwordChoices.includes(record.passwordChoice)) refuse('a password choice');
  const secrets = record.secrets;
  if (!secrets || typeof secrets.ownPassword !== 'string' || secrets.ownPassword.length === 0
    || fromBase64Url(secrets.linkKey)?.length !== linkKeyLength) {
    refuse('its own password and link key');
  }
  const linkPassword = typeof secrets.linkPassword === 'string' && secrets.linkPassword.length > 0;
  if (linkPassword !== (record.passwordChoice !== 'none')) refuse('a link password exactly when one is chosen');
}

function publicPart(record) {
  const part = {
    broadcastId: record.broadcastId,
    createdAt: rfc3339(timeOf(record.createdAt)),
    until: rfc3339(timeOf(record.until)),
    mode: record.mode,
    passwordChoice: record.passwordChoice,
  };
  if (record.sourceId !== undefined) part.sourceId = record.sourceId;
  if (record.title !== undefined) part.title = record.title;
  return part;
}

function secretPart(secrets) {
  const part = { ownPassword: secrets.ownPassword, linkKey: secrets.linkKey };
  if (typeof secrets.linkPassword === 'string' && secrets.linkPassword.length > 0) part.linkPassword = secrets.linkPassword;
  return part;
}

function usableKey(key) {
  return Boolean(key) && typeof key === 'object' && key.type === 'secret' && key.extractable === false
    && key.algorithm?.name === 'AES-GCM';
}

function request(operation) {
  return new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });
}

function transaction(db, storeName, mode) {
  const tx = db.transaction(storeName, mode);
  const done = new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    // A failed request reaches the transaction's error handler before the abort sets tx.error.
    tx.onerror = (event) => reject(event.target.error);
    tx.onabort = () => reject(tx.error);
  });
  return { store: tx.objectStore(storeName), done };
}

// indexedDB and crypto are injectable for tests; the page uses the shared store below.
export function createPreparedStore({ indexedDB: idb = globalThis.indexedDB, crypto: webCrypto = globalThis.crypto } = {}) {
  let opening = null;
  let keyLoading = null;

  function database() {
    if (!idb) return Promise.resolve(null);
    opening ??= new Promise((resolve) => {
      let open;
      try {
        open = idb.open(databaseName, databaseVersion);
      } catch (error) {
        log.warn(`prepared broadcast store is unavailable (${error && error.name})`);
        resolve(null);
        return;
      }
      open.onupgradeneeded = (event) => {
        const db = open.result;
        if (event.oldVersion < 1) {
          if (!db.objectStoreNames.contains(keyStoreName)) db.createObjectStore(keyStoreName);
          if (!db.objectStoreNames.contains(linkStoreName)) db.createObjectStore(linkStoreName, { keyPath: 'broadcastId' });
        }
      };
      open.onsuccess = () => {
        const db = open.result;
        db.onversionchange = () => {
          db.close();
          opening = null;
          keyLoading = null;
        };
        resolve(db);
      };
      open.onerror = () => {
        log.warn(`prepared broadcast store is unavailable (${open.error && open.error.name})`);
        opening = null;
        resolve(null);
      };
      open.onblocked = () => log.warn('prepared broadcast store is blocked by another tab');
    });
    return opening;
  }

  async function readKey(db) {
    const { store } = transaction(db, keyStoreName, 'readonly');
    const kept = await request(store.get(keyRecordName));
    return kept && kept.v === storedVersion && usableKey(kept.key) ? kept.key : null;
  }

  async function loadOrCreateKey(db) {
    try {
      const kept = await readKey(db);
      if (kept) return kept;
    } catch (error) {
      log.warn(`prepared broadcast key read failed (${error && error.name})`);
      return null;
    }
    let key;
    try {
      key = await webCrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    } catch (error) {
      log.warn(`prepared broadcast key was not made (${error && error.name})`);
      return null;
    }
    try {
      const { store, done } = transaction(db, keyStoreName, 'readwrite');
      store.add({ v: storedVersion, key, created: new Date().toISOString() }, keyRecordName);
      await done;
      return key;
    } catch (error) {
      // Another tab kept its key first: both tabs then seal under that one.
      if (error && error.name === 'ConstraintError') return readKey(db);
      log.warn(`prepared broadcast key was not kept (${error && error.name})`);
      return null;
    }
  }

  function storeKey(db) {
    keyLoading ??= loadOrCreateKey(db).then((key) => {
      if (!key) keyLoading = null;
      return key;
    });
    return keyLoading;
  }

  function gcm(nonce, broadcastId) {
    return { name: 'AES-GCM', iv: nonce, additionalData: utf8(`fms-web-prepared:${broadcastId}`), tagLength: tagBits };
  }

  async function sealSecrets(key, broadcastId, secrets) {
    const nonce = webCrypto.getRandomValues(new Uint8Array(nonceLength));
    const sealed = await webCrypto.subtle.encrypt(gcm(nonce, broadcastId), key, utf8(JSON.stringify(secrets)));
    return { v: storedVersion, n: toBase64Url(nonce), ct: toBase64Url(new Uint8Array(sealed)) };
  }

  // The secrets, or null when the value is not one this store's key sealed for this broadcastId.
  async function openSecrets(key, broadcastId, sealed) {
    if (!sealed || sealed.v !== storedVersion) return null;
    const nonce = fromBase64Url(sealed.n);
    const ct = fromBase64Url(sealed.ct);
    if (!nonce || nonce.length !== nonceLength || !ct) return null;
    let clear;
    try {
      clear = new Uint8Array(await webCrypto.subtle.decrypt(gcm(nonce, broadcastId), key, ct));
    } catch (error) {
      if (error && error.name === 'OperationError') return null;
      throw error;
    }
    const text = fromUtf8(clear);
    if (text === null) return null;
    try {
      return JSON.parse(text);
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  }

  // Counts the live records and writes inside one transaction, so two tabs cannot both pass the limit.
  function putWithinLimit(db, stored, nowMs) {
    const { store, done } = transaction(db, linkStoreName, 'readwrite');
    let outcome = 'ok';
    const all = store.getAll();
    all.onsuccess = () => {
      const live = all.result.filter((row) => row.broadcastId !== stored.broadcastId && timeOf(row.until) > nowMs).length;
      if (live >= maxLivePrepared) {
        outcome = 'limit';
        return;
      }
      store.put(stored);
    };
    return done.then(() => outcome);
  }

  // Keeps or replaces one prepared broadcast. { ok: true } or { ok: false, reason } with a PreparedFailure.
  async function savePrepared(record) {
    checkRecord(record);
    const db = await database();
    if (!db) return { ok: false, reason: PreparedFailure.UNAVAILABLE };
    const key = await storeKey(db);
    if (!key) return { ok: false, reason: PreparedFailure.UNAVAILABLE };
    try {
      const stored = {
        v: storedVersion,
        ...publicPart(record),
        secrets: await sealSecrets(key, record.broadcastId, secretPart(record.secrets)),
      };
      if (await putWithinLimit(db, stored, Date.now()) === 'limit') {
        log.info(`prepared broadcast refused, ${maxLivePrepared} are already live`);
        return { ok: false, reason: PreparedFailure.LIMIT };
      }
      return { ok: true };
    } catch (error) {
      log.warn(`prepared broadcast ${shortId(record.broadcastId)} was not kept (${error && error.name})`);
      return { ok: false, reason: PreparedFailure.UNAVAILABLE };
    }
  }

  // Every kept record without its secrets, oldest first; [] when the store is unavailable.
  async function listPrepared() {
    const db = await database();
    if (!db) return [];
    try {
      const { store } = transaction(db, linkStoreName, 'readonly');
      const rows = await request(store.getAll());
      return rows.filter((row) => row && row.v === storedVersion)
        .map((row) => Object.freeze(publicPart(row)))
        .sort((left, right) => timeOf(left.createdAt) - timeOf(right.createdAt));
    } catch (error) {
      log.warn(`prepared broadcast list failed (${error && error.name})`);
      return [];
    }
  }

  // The record with its secrets opened, or null when none is kept or its secrets do not open.
  async function openPrepared(broadcastId) {
    const db = await database();
    if (!db) return null;
    let row;
    try {
      const { store } = transaction(db, linkStoreName, 'readonly');
      row = await request(store.get(broadcastId));
    } catch (error) {
      log.warn(`prepared broadcast read failed (${error && error.name})`);
      return null;
    }
    if (!row || row.v !== storedVersion) return null;
    const key = await storeKey(db);
    const secrets = key ? await openSecrets(key, row.broadcastId, row.secrets) : null;
    if (!secrets) {
      log.info(`prepared broadcast ${shortId(broadcastId)} does not open with this browser's key`);
      return null;
    }
    return { ...publicPart(row), secrets: secretPart(secrets) };
  }

  // True when nothing is kept for broadcastId any more.
  async function removePrepared(broadcastId) {
    const db = await database();
    if (!db) return false;
    try {
      const { store, done } = transaction(db, linkStoreName, 'readwrite');
      store.delete(broadcastId);
      await done;
      return true;
    } catch (error) {
      log.warn(`prepared broadcast ${shortId(broadcastId)} was not removed (${error && error.name})`);
      return false;
    }
  }

  // Drops every record whose until has passed at `now` (ms, Date or RFC 3339). Returns how many went.
  async function purgeExpired(now = Date.now()) {
    const nowMs = timeOf(now);
    const db = await database();
    if (!db || !Number.isFinite(nowMs)) return 0;
    try {
      const { store, done } = transaction(db, linkStoreName, 'readwrite');
      let removed = 0;
      const all = store.getAll();
      all.onsuccess = () => {
        for (const row of all.result) {
          if (!(timeOf(row.until) > nowMs)) {
            store.delete(row.broadcastId);
            removed += 1;
          }
        }
      };
      await done;
      return removed;
    } catch (error) {
      log.warn(`expired prepared broadcasts were not removed (${error && error.name})`);
      return 0;
    }
  }

  return Object.freeze({ savePrepared, listPrepared, openPrepared, removePrepared, purgeExpired });
}

let shared = null;

function sharedStore() {
  shared ??= createPreparedStore();
  return shared;
}

export function savePrepared(record) {
  return sharedStore().savePrepared(record);
}

export function listPrepared() {
  return sharedStore().listPrepared();
}

export function openPrepared(broadcastId) {
  return sharedStore().openPrepared(broadcastId);
}

export function removePrepared(broadcastId) {
  return sharedStore().removePrepared(broadcastId);
}

export function purgeExpired(now) {
  return sharedStore().purgeExpired(now);
}
