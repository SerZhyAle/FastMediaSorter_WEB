import { readValue, writeValue } from './local-store.js';
import { log } from './log.js';

// Per-folder favourites (stars) and manual ordering persisted in browser localStorage under
// `fms-web.local-curation`. Keyed by normalized folder label + subpath so read-only folder
// re-picks match across visits without modifying user files (FMSWEB-0150).

const storageKey = 'local-curation';
const defaultMaxFolders = 200;

export function folderCurationKey(label, path = []) {
  const parts = [String(label ?? '').trim()];
  if (Array.isArray(path)) {
    for (const seg of path) {
      const clean = String(seg ?? '').trim();
      if (clean) parts.push(clean);
    }
  }
  return parts.filter(Boolean).join('/');
}

function uniqueStrings(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeStoreData(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!key || !value || typeof value !== 'object') continue;
    const favourites = uniqueStrings(value.favourites);
    const manualOrder = uniqueStrings(value.manualOrder);
    if (favourites.length === 0 && manualOrder.length === 0) continue;
    out[key] = {
      favourites,
      manualOrder,
      updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
    };
  }
  return out;
}

export function createCurationStore({ read = readValue, write = writeValue, maxFolders = defaultMaxFolders, now = () => Date.now() } = {}) {
  let data = normalizeStoreData(read(storageKey, {}));

  function pruneAndPersist() {
    const entries = Object.entries(data);
    if (entries.length > maxFolders) {
      entries.sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0));
      data = Object.fromEntries(entries.slice(0, maxFolders));
    }
    try {
      write(storageKey, data);
    } catch (error) {
      log.warn(`local curation store write failed (${error && error.name})`);
    }
  }

  function ensureRecord(folderKey) {
    const clean = String(folderKey || '').trim();
    if (!clean) return null;
    if (!data[clean]) {
      data[clean] = { favourites: [], manualOrder: [], updatedAt: now() };
    }
    return clean;
  }

  function commitRecord(cleanKey, record) {
    if (record.favourites.length === 0 && record.manualOrder.length === 0) {
      delete data[cleanKey];
    } else {
      data[cleanKey] = {
        favourites: record.favourites,
        manualOrder: record.manualOrder,
        updatedAt: now(),
      };
    }
    pruneAndPersist();
  }

  return {
    getFolder(folderKey) {
      const clean = String(folderKey || '').trim();
      const rec = clean ? data[clean] : null;
      return {
        favourites: new Set(rec?.favourites ?? []),
        manualOrder: [...(rec?.manualOrder ?? [])],
      };
    },
    isFavourite(folderKey, name) {
      const clean = String(folderKey || '').trim();
      if (!clean || !name) return false;
      return Boolean(data[clean]?.favourites.includes(name));
    },
    toggleFavourite(folderKey, name) {
      const clean = ensureRecord(folderKey);
      if (!clean || !name) return false;
      const rec = data[clean];
      const set = new Set(rec.favourites);
      let next;
      if (set.has(name)) {
        set.delete(name);
        next = false;
      } else {
        set.add(name);
        next = true;
      }
      commitRecord(clean, { ...rec, favourites: [...set] });
      return next;
    },
    setFavourites(folderKey, names) {
      const clean = ensureRecord(folderKey);
      if (!clean) return [];
      const rec = data[clean];
      const next = uniqueStrings(names);
      commitRecord(clean, { ...rec, favourites: next });
      return [...next];
    },
    getManualOrder(folderKey) {
      const clean = String(folderKey || '').trim();
      return [...(clean ? data[clean]?.manualOrder ?? [] : [])];
    },
    setManualOrder(folderKey, names) {
      const clean = ensureRecord(folderKey);
      if (!clean) return [];
      const rec = data[clean];
      const next = uniqueStrings(names);
      commitRecord(clean, { ...rec, manualOrder: next });
      return [...next];
    },
    renameFile(folderKey, oldName, newName) {
      const clean = String(folderKey || '').trim();
      if (!clean || !data[clean] || !oldName || !newName || oldName === newName) return false;
      const rec = data[clean];
      let touched = false;
      const favSet = new Set(rec.favourites);
      if (favSet.has(oldName)) {
        favSet.delete(oldName);
        favSet.add(newName);
        touched = true;
      }
      const nextOrder = [];
      const seen = new Set();
      for (const item of rec.manualOrder) {
        const mapped = item === oldName ? newName : item;
        if (item === oldName) touched = true;
        if (!seen.has(mapped)) {
          seen.add(mapped);
          nextOrder.push(mapped);
        }
      }
      if (!touched) return false;
      commitRecord(clean, { favourites: [...favSet], manualOrder: nextOrder });
      return true;
    },
    removeFile(folderKey, name) {
      const clean = String(folderKey || '').trim();
      if (!clean || !data[clean] || !name) return false;
      const rec = data[clean];
      const nextFavs = rec.favourites.filter((item) => item !== name);
      const nextOrder = rec.manualOrder.filter((item) => item !== name);
      if (nextFavs.length === rec.favourites.length && nextOrder.length === rec.manualOrder.length) return false;
      commitRecord(clean, { favourites: nextFavs, manualOrder: nextOrder });
      return true;
    },
    reload() {
      data = normalizeStoreData(read(storageKey, {}));
    },
  };
}
