import { log } from './log.js';

// Local-only count-only usage statistics store (F149).
// Uses dedicated IndexedDB `fms-web-stats` v1 with strict allowlisted sanitization so no filenames,
// paths, URLs, account names, or user identifiers can ever be persisted.

const DATABASE_NAME = 'fms-web-stats';
const STORE_NAME = 'records';
const RECORD_ID = 'usage-v1';
const BUILD_STAMP_RE = /^[A-Za-z0-9._+-]{1,64}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

export const ALLOWED_MEDIA_KINDS = Object.freeze(['image', 'video', 'audio', 'other']);
export const ALLOWED_OPERATIONS = Object.freeze([
  'folderOpened',
  'filesOpened',
  'filesViewed',
  'filesMoved',
  'filesCopied',
  'filesDeleted',
  'slideshowsStarted',
  'diagnosticSaved',
  'diagnosticSent',
  'systemInfoExported',
  'statsExported',
  'feedbackPrepared',
]);
export const ALLOWED_SURFACES = Object.freeze([
  'start',
  'local',
  'exchange',
  'broadcasts',
  'admin',
  'externalControl',
  'settings',
  'diagnostics',
]);

function nonNegInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(Math.floor(n), Number.MAX_SAFE_INTEGER);
}

function zeroMap(keys) {
  const out = {};
  for (const key of keys) out[key] = 0;
  return out;
}

export function createEmptyStatsRecord() {
  return {
    id: RECORD_ID,
    schemaVersion: 1,
    launchCount: 0,
    firstLaunchUtc: null,
    firstInstallVersion: null,
    sessionCount: 0,
    activeForegroundMs: 0,
    media: zeroMap(ALLOWED_MEDIA_KINDS),
    operations: zeroMap(ALLOWED_OPERATIONS),
    surfaces: zeroMap(ALLOWED_SURFACES),
  };
}

export function sanitizeStatsRecord(raw) {
  const empty = createEmptyStatsRecord();
  if (!raw || typeof raw !== 'object') return empty;
  const media = {};
  for (const k of ALLOWED_MEDIA_KINDS) media[k] = nonNegInt(raw.media?.[k]);
  const operations = {};
  for (const k of ALLOWED_OPERATIONS) operations[k] = nonNegInt(raw.operations?.[k]);
  const surfaces = {};
  for (const k of ALLOWED_SURFACES) surfaces[k] = nonNegInt(raw.surfaces?.[k]);

  const rawUtc = typeof raw.firstLaunchUtc === 'string' ? raw.firstLaunchUtc.trim() : '';
  const rawVer = typeof raw.firstInstallVersion === 'string' ? raw.firstInstallVersion.trim() : '';
  return {
    id: RECORD_ID,
    schemaVersion: 1,
    launchCount: nonNegInt(raw.launchCount),
    firstLaunchUtc: ISO_UTC_RE.test(rawUtc) ? rawUtc : null,
    firstInstallVersion: rawVer === 'unpackaged' || BUILD_STAMP_RE.test(rawVer) ? rawVer : null,
    sessionCount: nonNegInt(raw.sessionCount),
    activeForegroundMs: nonNegInt(raw.activeForegroundMs),
    media,
    operations,
    surfaces,
  };
}

function idbRequest(operation) {
  return new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });
}

export function createStatsStore({ idbFactory = globalThis.indexedDB } = {}) {
  let memoryFallback = null;
  let opening = null;
  let mode = idbFactory ? 'indexeddb' : 'memory';

  function openDb() {
    if (!idbFactory) {
      mode = 'memory';
      return Promise.resolve(null);
    }
    opening ??= new Promise((resolve) => {
      let req;
      try {
        req = idbFactory.open(DATABASE_NAME, 1);
      } catch (error) {
        log.warn(`usage stats store unavailable (${error && error.name})`);
        mode = 'memory';
        resolve(null);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => {
        mode = 'indexeddb';
        resolve(req.result);
      };
      req.onerror = () => {
        log.warn(`usage stats store unavailable (${req.error && req.error.name})`);
        mode = 'memory';
        resolve(null);
      };
      req.onblocked = () => log.warn('usage stats store is blocked by another tab');
    });
    return opening;
  }

  return {
    persistenceMode() {
      return mode;
    },
    async load() {
      const db = await openDb();
      if (!db) return sanitizeStatsRecord(memoryFallback);
      try {
        const raw = await idbRequest(db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(RECORD_ID));
        return sanitizeStatsRecord(raw ?? memoryFallback);
      } catch (error) {
        log.warn(`usage stats read failed (${error && error.name})`);
        mode = 'memory';
        return sanitizeStatsRecord(memoryFallback);
      }
    },
    async save(record) {
      const clean = sanitizeStatsRecord(record);
      memoryFallback = clean;
      const db = await openDb();
      if (!db) return false;
      try {
        await idbRequest(db.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).put(clean));
        return true;
      } catch (error) {
        log.warn(`usage stats write failed (${error && error.name})`);
        mode = 'memory';
        return false;
      }
    },
  };
}
