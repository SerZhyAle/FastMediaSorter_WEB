import { log } from './log.js';
import { normalizeDuplicateKey } from './playlist-parser.js';
import { classifyStreamMediaKind, isLaunchableStreamUrl } from './streams-catalog.js';

// Streams persistence (STREAM-BANK 2.16 rules 5-6, USER-PLAYLIST 0.15 sections 11-12, STREAM-PLAYBACK 0.1
// quality/track memory): IndexedDB `fms-web-streams` v1 with memory fallback when IndexedDB is refused.

export const QUALITY_MEMORY_MAX_ENTRIES = 200;
export const QUALITY_MEMORY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const DB_NAME = 'fms-web-streams';
const SOURCES_STORE = 'sources';
const META_STORE = 'meta';
const META_CATALOG = 'catalog-meta';
const META_ATLAS = 'catalog-atlas';
const META_QUALITY = 'quality-memory';
const META_TRACKS = 'track-memory';
const META_HIDDEN_CATALOG = 'hidden-catalog';

function idbRequest(op) {
  return new Promise((resolve, reject) => {
    op.onsuccess = () => resolve(op.result);
    op.onerror = () => reject(op.error);
  });
}

function makeUuid() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `str-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// Stable identity across catalog refreshes (folds http and https only for channel memory, distinct
// from USER-PLAYLIST section 11 duplicateKey).
export function channelIdentityKey(rawUrl) {
  const normalized = normalizeDuplicateKey(rawUrl);
  if (normalized.startsWith('https://')) return `http://${normalized.slice(8)}`;
  return normalized;
}

export function createStreamsStore({ idbFactory = globalThis.indexedDB, now = Date.now } = {}) {
  const memSources = new Map();
  const memMeta = new Map();
  let opening = null;

  function openDb() {
    if (!idbFactory) return Promise.resolve(null);
    opening ??= new Promise((resolve) => {
      let req;
      try {
        req = idbFactory.open(DB_NAME, 1);
      } catch (error) {
        log.warn(`streams store unavailable (${error && error.name})`);
        resolve(null);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(SOURCES_STORE)) {
          db.createObjectStore(SOURCES_STORE, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(META_STORE)) {
          db.createObjectStore(META_STORE, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        log.warn(`streams store open failed (${req.error && req.error.name})`);
        resolve(null);
      };
      req.onblocked = () => log.warn('streams store blocked by another tab');
    });
    return opening;
  }

  async function readAllSources() {
    const db = await openDb();
    if (!db) return [...memSources.values()];
    try {
      const tx = db.transaction(SOURCES_STORE, 'readonly');
      return await idbRequest(tx.objectStore(SOURCES_STORE).getAll());
    } catch (error) {
      log.warn(`streams read failed (${error && error.name})`);
      return [...memSources.values()];
    }
  }

  async function writeSourcesDelta(puts = [], deletes = []) {
    for (const row of puts) memSources.set(row.id, row);
    for (const id of deletes) memSources.delete(id);
    const db = await openDb();
    if (!db) return;
    try {
      const tx = db.transaction(SOURCES_STORE, 'readwrite');
      const store = tx.objectStore(SOURCES_STORE);
      for (const row of puts) store.put(row);
      for (const id of deletes) store.delete(id);
      await new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } catch (error) {
      log.warn(`streams write failed (${error && error.name})`);
    }
  }

  async function readMeta(key, fallback = null) {
    const db = await openDb();
    if (!db) return memMeta.get(key) ?? fallback;
    try {
      const tx = db.transaction(META_STORE, 'readonly');
      const row = await idbRequest(tx.objectStore(META_STORE).get(key));
      return row ? row.value : fallback;
    } catch (error) {
      log.warn(`streams meta read failed (${error && error.name})`);
      return memMeta.get(key) ?? fallback;
    }
  }

  async function writeMeta(key, value) {
    memMeta.set(key, value);
    const db = await openDb();
    if (!db) return;
    try {
      const tx = db.transaction(META_STORE, 'readwrite');
      tx.objectStore(META_STORE).put({ key, value });
      await new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } catch (error) {
      log.warn(`streams meta write failed (${error && error.name})`);
    }
  }

  function nextMinSortIndex(rows) {
    let min = 0;
    for (const row of rows) {
      if (Number.isFinite(row.sortIndex) && row.sortIndex < min) min = row.sortIndex;
    }
    return min - 1;
  }

  return Object.freeze({
    async loadAll() {
      const [sources, catalogMeta, atlas, qualityMemory, trackMemory, hiddenCatalog] = await Promise.all([
        readAllSources(),
        readMeta(META_CATALOG, null),
        readMeta(META_ATLAS, null),
        readMeta(META_QUALITY, {}),
        readMeta(META_TRACKS, {}),
        readMeta(META_HIDDEN_CATALOG, {}),
      ]);
      return {
        sources,
        catalogMeta,
        atlas,
        qualityMemory,
        trackMemory,
        hiddenCatalog: hiddenCatalog && typeof hiddenCatalog === 'object' ? { ...hiddenCatalog } : {},
      };
    },

    async mergeCatalog(entries, { atlasBytes = null, atlasWidth = 0, atlasHeight = 0, updatedAt = now(), atlasDroppedReason = null } = {}) {
      const existing = await readAllSources();
      const hiddenCatalog = { ...(await readMeta(META_HIDDEN_CATALOG, {})) };
      let hiddenChanged = false;
      const userUrls = new Set();
      const catalogByUrl = new Map();
      for (const row of existing) {
        if (row.sourceOrigin === 'CATALOG') {
          catalogByUrl.set(row.url, row);
          if (hiddenCatalog[row.url]) {
            const saved = hiddenCatalog[row.url];
            const nextPinned = Boolean(row.pinned);
            const nextSort = Number.isFinite(row.sortIndex) ? row.sortIndex : 0;
            if (saved.pinned !== nextPinned || saved.sortIndex !== nextSort || saved.title !== row.title) {
              hiddenCatalog[row.url] = { ...saved, title: row.title, pinned: nextPinned, sortIndex: nextSort };
              hiddenChanged = true;
            }
          }
        } else {
          userUrls.add(row.url);
        }
      }

      const incomingUrls = new Set();
      const puts = [];
      let added = 0;
      let updated = 0;
      const batchTime = now();

      for (const entry of entries ?? []) {
        if (!entry || !entry.url || !entry.title) continue;
        incomingUrls.add(entry.url);
        if (userUrls.has(entry.url)) continue;
        const prev = catalogByUrl.get(entry.url);
        const hiddenEntry = hiddenCatalog[entry.url];
        if (prev) {
          puts.push({
            ...prev,
            title: entry.title,
            mediaKind: entry.mediaKind,
            category: entry.category || '',
            topic: entry.topic || '',
            language: entry.language || '',
            country: entry.country || '',
            access: entry.access ?? null,
            isLive: entry.isLive ?? null,
            faviconIndex: entry.faviconIndex ?? null,
            pinned: hiddenEntry ? Boolean(hiddenEntry.pinned) : Boolean(prev.pinned),
            sortIndex: hiddenEntry && Number.isFinite(hiddenEntry.sortIndex) ? hiddenEntry.sortIndex : prev.sortIndex,
          });
          if (hiddenEntry && hiddenEntry.title !== entry.title) {
            hiddenCatalog[entry.url] = { ...hiddenEntry, title: entry.title };
            hiddenChanged = true;
          }
          updated += 1;
        } else {
          puts.push({
            id: makeUuid(),
            url: entry.url,
            title: entry.title,
            mediaKind: entry.mediaKind,
            sourceOrigin: 'CATALOG',
            sortIndex: hiddenEntry && Number.isFinite(hiddenEntry.sortIndex) ? hiddenEntry.sortIndex : 0,
            pinned: hiddenEntry ? Boolean(hiddenEntry.pinned) : false,
            addedAt: batchTime,
            category: entry.category || '',
            topic: entry.topic || '',
            language: entry.language || '',
            country: entry.country || '',
            access: entry.access ?? null,
            isLive: entry.isLive ?? null,
            faviconIndex: entry.faviconIndex ?? null,
          });
          if (hiddenEntry && hiddenEntry.title !== entry.title) {
            hiddenCatalog[entry.url] = { ...hiddenEntry, title: entry.title };
            hiddenChanged = true;
          }
          added += 1;
        }
      }

      const deletes = [];
      for (const [url, row] of catalogByUrl.entries()) {
        if (!incomingUrls.has(url)) deletes.push(row.id);
      }

      await writeSourcesDelta(puts, deletes);
      if (hiddenChanged) await writeMeta(META_HIDDEN_CATALOG, hiddenCatalog);
      const atlasRecord = atlasBytes
        ? { bytes: atlasBytes, width: atlasWidth, height: atlasHeight, updatedAt }
        : null;
      await writeMeta(META_ATLAS, atlasRecord);
      await writeMeta(META_CATALOG, { updatedAt, count: entries.length, atlasDroppedReason });

      const after = await readAllSources();
      return { added, updated, removed: deletes.length, total: after.length };
    },

    async importPlaylistEntries(entries) {
      const existing = await readAllSources();
      const existingKeys = new Set(existing.map((row) => normalizeDuplicateKey(row.url)));
      const puts = [];
      let duplicate = 0;
      const batchTime = now();
      for (const entry of entries ?? []) {
        const key = entry.duplicateKey ?? normalizeDuplicateKey(entry.url);
        if (existingKeys.has(key)) {
          duplicate += 1;
          continue;
        }
        existingKeys.add(key);
        puts.push({
          id: makeUuid(),
          url: entry.url,
          title: entry.title,
          mediaKind: entry.mediaKind || classifyStreamMediaKind(entry.url, ''),
          sourceOrigin: 'IMPORTED',
          sortIndex: 0,
          pinned: false,
          addedAt: batchTime,
          category: entry.category || '',
          tvgId: entry.tvgId || '',
          httpUserAgent: entry.httpUserAgent || null,
          httpReferrer: entry.httpReferrer || null,
          topic: '',
          language: '',
          country: '',
          access: null,
          isLive: null,
          faviconIndex: null,
        });
      }
      if (puts.length > 0) await writeSourcesDelta(puts, []);
      return { added: puts.length, duplicate, total: existing.length + puts.length };
    },

    async addManual({ title, url, mediaKind = '' }) {
      const cleanUrl = String(url ?? '').trim();
      const cleanTitle = String(title ?? '').trim() || cleanUrl;
      if (!isLaunchableStreamUrl(cleanUrl)) return { ok: false, reason: 'invalid-url' };
      const existing = await readAllSources();
      const key = normalizeDuplicateKey(cleanUrl);
      if (existing.some((row) => normalizeDuplicateKey(row.url) === key)) {
        return { ok: false, reason: 'duplicate' };
      }
      const row = {
        id: makeUuid(),
        url: cleanUrl,
        title: cleanTitle,
        mediaKind: classifyStreamMediaKind(cleanUrl, mediaKind),
        sourceOrigin: 'MANUAL',
        sortIndex: 0,
        pinned: false,
        addedAt: now(),
        category: '',
        topic: '',
        language: '',
        country: '',
        access: null,
        isLive: null,
        faviconIndex: null,
      };
      await writeSourcesDelta([row], []);
      return { ok: true, channel: row };
    },

    async updateManual(id, { title, url, mediaKind = '' }) {
      const existing = await readAllSources();
      const target = existing.find((row) => row.id === id);
      if (!target || target.sourceOrigin !== 'MANUAL') return { ok: false, reason: 'not-manual' };
      const cleanUrl = String(url ?? target.url).trim();
      const cleanTitle = String(title ?? target.title).trim();
      if (!cleanTitle || !isLaunchableStreamUrl(cleanUrl)) return { ok: false, reason: 'invalid' };
      const key = normalizeDuplicateKey(cleanUrl);
      if (existing.some((row) => row.id !== id && normalizeDuplicateKey(row.url) === key)) {
        return { ok: false, reason: 'duplicate' };
      }
      const updated = {
        ...target,
        url: cleanUrl,
        title: cleanTitle,
        mediaKind: classifyStreamMediaKind(cleanUrl, mediaKind || target.mediaKind),
      };
      await writeSourcesDelta([updated], []);
      return { ok: true, channel: updated };
    },

    async removeChannel(id) {
      await writeSourcesDelta([], [id]);
    },

    async removeUserChannel(id) {
      const existing = await readAllSources();
      const target = existing.find((row) => row.id === id);
      if (!target || (target.sourceOrigin !== 'MANUAL' && target.sourceOrigin !== 'IMPORTED')) {
        return { ok: false, reason: 'not-user-owned' };
      }
      await writeSourcesDelta([], [id]);
      return { ok: true, id };
    },

    async hideCatalogChannel(id) {
      const existing = await readAllSources();
      const target = existing.find((row) => row.id === id);
      if (!target || target.sourceOrigin !== 'CATALOG') {
        return { ok: false, reason: 'not-catalog' };
      }
      const hiddenCatalog = { ...(await readMeta(META_HIDDEN_CATALOG, {})) };
      hiddenCatalog[target.url] = {
        url: target.url,
        title: target.title,
        hiddenAt: now(),
        pinned: Boolean(target.pinned),
        sortIndex: Number.isFinite(target.sortIndex) ? target.sortIndex : 0,
      };
      await writeMeta(META_HIDDEN_CATALOG, hiddenCatalog);
      return { ok: true, url: target.url };
    },

    async unhideCatalogChannel(url) {
      const cleanUrl = String(url ?? '');
      if (!cleanUrl) return { ok: true, removed: false };
      const hiddenCatalog = { ...(await readMeta(META_HIDDEN_CATALOG, {})) };
      if (!Object.prototype.hasOwnProperty.call(hiddenCatalog, cleanUrl)) {
        return { ok: true, removed: false };
      }
      delete hiddenCatalog[cleanUrl];
      await writeMeta(META_HIDDEN_CATALOG, hiddenCatalog);
      return { ok: true, removed: true };
    },

    async resetHiddenCatalogChannels() {
      const hiddenCatalog = await readMeta(META_HIDDEN_CATALOG, {});
      const count = hiddenCatalog && typeof hiddenCatalog === 'object' ? Object.keys(hiddenCatalog).length : 0;
      if (count > 0) await writeMeta(META_HIDDEN_CATALOG, {});
      return { ok: true, count };
    },

    async pinToTop(id) {
      const existing = await readAllSources();
      const target = existing.find((row) => row.id === id);
      if (!target) return false;
      const minSort = nextMinSortIndex(existing);
      await writeSourcesDelta([{ ...target, pinned: true, sortIndex: minSort }], []);
      if (target.sourceOrigin === 'CATALOG') {
        const hiddenCatalog = { ...(await readMeta(META_HIDDEN_CATALOG, {})) };
        if (hiddenCatalog[target.url]) {
          hiddenCatalog[target.url] = { ...hiddenCatalog[target.url], pinned: true, sortIndex: minSort };
          await writeMeta(META_HIDDEN_CATALOG, hiddenCatalog);
        }
      }
      return true;
    },

    async unpin(id) {
      const existing = await readAllSources();
      const target = existing.find((row) => row.id === id);
      if (!target) return false;
      await writeSourcesDelta([{ ...target, pinned: false }], []);
      if (target.sourceOrigin === 'CATALOG') {
        const hiddenCatalog = { ...(await readMeta(META_HIDDEN_CATALOG, {})) };
        if (hiddenCatalog[target.url]) {
          hiddenCatalog[target.url] = { ...hiddenCatalog[target.url], pinned: false };
          await writeMeta(META_HIDDEN_CATALOG, hiddenCatalog);
        }
      }
      return true;
    },

    async reorderPinned(orderedIds) {
      const existing = await readAllSources();
      const byId = new Map(existing.map((row) => [row.id, row]));
      const hiddenCatalog = { ...(await readMeta(META_HIDDEN_CATALOG, {})) };
      let hiddenChanged = false;
      const puts = [];
      let index = 0;
      for (const id of orderedIds) {
        const row = byId.get(id);
        if (row && row.pinned) {
          puts.push({ ...row, sortIndex: index });
          if (row.sourceOrigin === 'CATALOG' && hiddenCatalog[row.url]) {
            hiddenCatalog[row.url] = { ...hiddenCatalog[row.url], pinned: true, sortIndex: index };
            hiddenChanged = true;
          }
          index += 1;
        }
      }
      if (puts.length > 0) await writeSourcesDelta(puts, []);
      if (hiddenChanged) await writeMeta(META_HIDDEN_CATALOG, hiddenCatalog);
    },

    async getQualityCap(url, at = now()) {
      const map = await readMeta(META_QUALITY, {});
      const key = channelIdentityKey(url);
      const item = map[key];
      if (!item) return null;
      if (at - item.updatedAt > QUALITY_MEMORY_TTL_MS) {
        const next = { ...map };
        delete next[key];
        await writeMeta(META_QUALITY, next);
        return null;
      }
      return item.cap;
    },

    async setQualityCap(url, cap, at = now()) {
      const map = { ...(await readMeta(META_QUALITY, {})) };
      for (const [k, v] of Object.entries(map)) {
        if (at - v.updatedAt > QUALITY_MEMORY_TTL_MS) delete map[k];
      }
      const key = channelIdentityKey(url);
      if (cap === null || cap === undefined) {
        delete map[key];
      } else {
        map[key] = { cap, updatedAt: at };
        const entries = Object.entries(map).sort((a, b) => a[1].updatedAt - b[1].updatedAt);
        while (entries.length > QUALITY_MEMORY_MAX_ENTRIES) {
          const [oldestKey] = entries.shift();
          delete map[oldestKey];
        }
      }
      await writeMeta(META_QUALITY, map);
    },

    async getTrackPreference(url) {
      const map = await readMeta(META_TRACKS, {});
      return map[channelIdentityKey(url)] ?? null;
    },

    async setTrackPreference(url, pref) {
      const map = { ...(await readMeta(META_TRACKS, {})) };
      const key = channelIdentityKey(url);
      const prev = map[key] ?? { audioLang: null, subtitleLang: null, subtitlesEnabled: null };
      map[key] = {
        audioLang: pref.audioLang !== undefined ? pref.audioLang : prev.audioLang,
        subtitleLang: pref.subtitleLang !== undefined ? pref.subtitleLang : prev.subtitleLang,
        subtitlesEnabled: pref.subtitlesEnabled !== undefined ? pref.subtitlesEnabled : prev.subtitlesEnabled,
      };
      await writeMeta(META_TRACKS, map);
      return map[key];
    },
  });
}
