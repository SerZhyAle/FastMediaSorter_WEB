import { log } from './log.js';
import { fromBase64Url, toBase64Url, utf8 } from './e2e/bytes.js';
import { nonceLength, open as aeadOpen, seal as aeadSeal } from './e2e/aead.js';

// The page's secret store (DEVICE-EXCHANGE item DF, WEB-BINDING device-key-and-token-store): one
// record per deviceId in a database of its own, holding the device's P-256 key pair and an AES-GCM
// key for values kept at rest (the device token, a resource's PIN). Both private keys are
// non-extractable CryptoKey objects, so no script and no export can read their bytes; only the
// public key is kept as bytes. A key lives exactly as long as its deviceId: there is no replace and
// no import, and clearing site data loses the device (WEB-BINDING device-key-and-token-store 2).
//
// Version 1 of this database is its first; any later version must upgrade a version 1 database.

const databaseName = 'fms-web-keys';
const databaseVersion = 1;
const storeName = 'devices';
const storedVersion = 1;
let opening = null;

export const KeyStoreFailure = Object.freeze({ UNAVAILABLE: 'unavailable', EXISTS: 'exists' });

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
      open = globalThis.indexedDB.open(databaseName, databaseVersion);
    } catch (error) {
      log.warn(`device key store is unavailable (${error && error.name})`);
      resolve(null);
      return;
    }
    open.onupgradeneeded = () => open.result.createObjectStore(storeName, { keyPath: 'deviceId' });
    open.onsuccess = () => {
      const db = open.result;
      db.onversionchange = () => {
        db.close();
        opening = null;
      };
      resolve(db);
    };
    open.onerror = () => {
      log.warn(`device key store is unavailable (${open.error && open.error.name})`);
      opening = null;
      resolve(null);
    };
    open.onblocked = () => log.warn('device key store is blocked by another tab');
  });
  return opening;
}

function transaction(db, mode) {
  const tx = db.transaction(storeName, mode);
  const done = new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    // A failed request reaches the transaction's error handler before the abort sets tx.error.
    tx.onerror = (event) => reject(event.target.error);
    tx.onabort = () => reject(tx.error);
  });
  return { store: tx.objectStore(storeName), done };
}

function keysOf(record) {
  if (!record || record.v !== storedVersion || !(record.privateKey instanceof CryptoKey)
    || !(record.storeKey instanceof CryptoKey) || !(record.publicKey instanceof Uint8Array)) {
    return null;
  }
  return Object.freeze({
    deviceId: record.deviceId,
    privateKey: record.privateKey,
    publicKey: record.publicKey,
    storeKey: record.storeKey,
  });
}

// Makes and keeps the keys of a new deviceId, before its enroll or register (item DF).
// Returns { ok: true, keys } or { ok: false, reason } with a KeyStoreFailure.
export async function createDeviceKeys(deviceId) {
  if (typeof deviceId !== 'string' || deviceId.length === 0) throw new TypeError('a deviceId is a non-empty string');
  const db = await database();
  if (!db) return { ok: false, reason: KeyStoreFailure.UNAVAILABLE };
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const storeKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const record = {
    v: storedVersion,
    deviceId,
    privateKey: pair.privateKey,
    publicKey: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)),
    storeKey,
    created: new Date().toISOString(),
  };
  try {
    const { store, done } = transaction(db, 'readwrite');
    store.add(record);
    await done;
  } catch (error) {
    if (error && error.name === 'ConstraintError') return { ok: false, reason: KeyStoreFailure.EXISTS };
    log.warn(`device key was not kept (${error && error.name})`);
    return { ok: false, reason: KeyStoreFailure.UNAVAILABLE };
  }
  return { ok: true, keys: keysOf(record) };
}

// Returns the kept keys of a deviceId, or null when this browser holds none for it.
export async function loadDeviceKeys(deviceId) {
  const db = await database();
  if (!db) return null;
  try {
    const { store } = transaction(db, 'readonly');
    const keys = keysOf(await request(store.get(deviceId)));
    if (!keys) log.info('no usable device key is kept for this entry');
    return keys;
  } catch (error) {
    log.warn(`device key store read failed (${error && error.name})`);
    return null;
  }
}

// Drops the keys of a deviceId (sign-out that deletes the registration, a removed device).
// Returns true when nothing is kept for it any more.
export async function forgetDeviceKeys(deviceId) {
  const db = await database();
  if (!db) return false;
  try {
    const { store, done } = transaction(db, 'readwrite');
    store.delete(deviceId);
    await done;
    return true;
  } catch (error) {
    log.warn(`device key was not removed (${error && error.name})`);
    return false;
  }
}

function storedContext(deviceId) {
  return utf8(`fms-web-store:${deviceId}`);
}

// A value kept at rest as { v, n, ct }: AES-256-GCM under the device's store key with a fresh nonce,
// bound to its deviceId. Never the value itself in IndexedDB, localStorage, a cookie or a URL.
export async function sealStored(keys, text) {
  const nonce = crypto.getRandomValues(new Uint8Array(nonceLength));
  const ct = await aeadSeal(keys.storeKey, nonce, storedContext(keys.deviceId), utf8(text));
  return { v: storedVersion, n: toBase64Url(nonce), ct: toBase64Url(ct) };
}

// Returns the kept text, or null when the record is not one this device's store key sealed.
export async function openStored(keys, stored) {
  if (!stored || stored.v !== storedVersion) return null;
  const nonce = fromBase64Url(stored.n);
  const ct = fromBase64Url(stored.ct);
  if (!nonce || nonce.length !== nonceLength || !ct) return null;
  const clear = await aeadOpen(keys.storeKey, nonce, storedContext(keys.deviceId), ct);
  return clear ? new TextDecoder().decode(clear) : null;
}
