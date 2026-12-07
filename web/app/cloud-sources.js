import { readValue, writeValue } from '../data/local-store.js';
import { sortKeys } from './browse.js';
import { classify, isExcluded } from './media-kind.js';

// Saved cloud source registry (non-secret metadata only) and MIME-first classification +
// folders-first case-insensitive arrangement (CLOUD-SOURCES 0.1 rules 1, 3, 6).

const SOURCES_KEY = 'cloud-sources';
const CLOUD_KINDS = Object.freeze(['image', 'video', 'audio', 'other']);

export function normalizeFolderIdOrPath(provider, value) {
  const raw = String(value ?? '').trim();
  if (provider === 'dropbox') {
    if (!raw || raw === '/') return '/';
    const prefixed = raw.startsWith('/') ? raw : `/${raw}`;
    return prefixed.replace(/\/+$/u, '') || '/';
  }
  if (provider === 'onedrive') {
    return !raw || raw === '/' ? 'root' : raw;
  }
  return raw || 'root';
}

export function sourceTupleKey({ provider, accountId, folderIdOrPath }) {
  const normFolder = normalizeFolderIdOrPath(provider, folderIdOrPath);
  const folderKey = provider === 'dropbox' ? normFolder.toLowerCase() : normFolder;
  return `${provider}::${String(accountId || '').trim()}::${folderKey}`;
}

function normalizeSavedSource(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const provider = String(raw.provider || '').trim();
  const accountId = String(raw.accountId || '').trim();
  const folderIdOrPath = normalizeFolderIdOrPath(provider, raw.folderIdOrPath);
  if (!provider || !accountId || !folderIdOrPath) return null;
  const tuple = sourceTupleKey({ provider, accountId, folderIdOrPath });
  return {
    id: String(raw.id || tuple),
    provider,
    accountId,
    accountLabel: String(raw.accountLabel || accountId),
    folderIdOrPath,
    label: String(raw.label || folderIdOrPath),
    isDestination: Boolean(raw.isDestination),
    scanSubdirectories: Boolean(raw.scanSubdirectories),
    addedAt: Number(raw.addedAt) || 0,
  };
}

export function loadSavedCloudSources(readFn = readValue) {
  const raw = readFn(SOURCES_KEY, []);
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const row of raw) {
    const clean = normalizeSavedSource(row);
    if (!clean) continue;
    const key = sourceTupleKey(clean);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

export function saveCloudSources(list, writeFn = writeValue) {
  const clean = (Array.isArray(list) ? list : []).map(normalizeSavedSource).filter(Boolean);
  writeFn(SOURCES_KEY, clean);
  return clean;
}

export function addSavedCloudSource(list, candidate, nowFn = () => Date.now()) {
  const clean = normalizeSavedSource({ ...candidate, addedAt: candidate?.addedAt || nowFn() });
  if (!clean) return { ok: false, reason: 'invalid', sources: list };
  const targetKey = sourceTupleKey(clean);
  if ((list || []).some((item) => sourceTupleKey(item) === targetKey)) {
    return { ok: false, reason: 'duplicate', sources: list };
  }
  return { ok: true, source: clean, sources: [...(list || []), clean] };
}

export function updateSavedCloudSource(list, id, patch) {
  return (list || []).map((item) => {
    if (item.id !== id) return item;
    return normalizeSavedSource({
      ...item,
      ...(typeof patch?.isDestination === 'boolean' ? { isDestination: patch.isDestination } : {}),
      ...(typeof patch?.scanSubdirectories === 'boolean' ? { scanSubdirectories: patch.scanSubdirectories } : {}),
      ...(typeof patch?.label === 'string' && patch.label.trim() ? { label: patch.label.trim() } : {}),
    });
  }).filter(Boolean);
}

export function removeSavedCloudSource(list, id) {
  return (list || []).filter((item) => item.id !== id);
}

const BOOK_MIMES = new Set([
  'application/pdf',
  'application/epub+zip',
  'application/x-cbz',
  'application/x-cbr',
  'application/vnd.amazon.ebook',
]);

const CONTAINER_MIMES = new Set([
  'application/zip',
  'application/x-zip-compressed',
  'application/x-7z-compressed',
  'application/x-rar-compressed',
  'application/vnd.rar',
  'application/x-tar',
  'application/gzip',
]);

const DOC_MIMES = new Set([
  'application/json',
  'application/xml',
  'application/rtf',
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
]);

// MEDIA-CLASSIFICATION rule 6: MIME-first with extension fallback.
export function classifyCloudItem(name, mimeType = '') {
  const mime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (mime && mime !== 'application/octet-stream' && mime !== 'binary/octet-stream') {
    if (mime.startsWith('image/')) return 'IMAGE';
    if (mime.startsWith('video/')) return 'VIDEO';
    if (mime.startsWith('audio/')) return 'AUDIO';
    if (BOOK_MIMES.has(mime)) return 'BOOK';
    if (CONTAINER_MIMES.has(mime)) return 'CONTAINER';
    if (
      mime.startsWith('text/')
      || DOC_MIMES.has(mime)
      || mime.startsWith('application/vnd.openxmlformats-officedocument.')
      || mime.startsWith('application/vnd.oasis.opendocument.')
    ) {
      return 'DOCUMENT';
    }
  }
  return classify(name);
}

export function cloudKindGroup(category) {
  if (category === 'IMAGE') return 'image';
  if (category === 'VIDEO') return 'video';
  if (category === 'AUDIO') return 'audio';
  return 'other';
}

// Filters trashed items and hidden/junk entries before classification (MEDIA-CLASSIFICATION rule 5).
export function prepareCloudEntries(rawEntries, { showHidden = false } = {}) {
  const out = [];
  for (let i = 0; i < (rawEntries || []).length; i += 1) {
    const entry = rawEntries[i];
    if (!entry || entry.trashed) continue;
    if (!showHidden && isExcluded(entry.name)) continue;
    const category = entry.isFolder
      ? null
      : entry.isVirtual
        ? 'UNSUPPORTED_VIRTUAL'
        : classifyCloudItem(entry.name, entry.mimeType);
    out.push({ ...entry, order: i, category });
  }
  return out;
}

export function arrangeCloudEntries(entries, {
  sortKey = 'name',
  descending = false,
  filter = '',
  kinds = CLOUD_KINDS,
  locale = 'en',
} = {}) {
  const collator = new Intl.Collator(locale, { sensitivity: 'base' });
  const needle = String(filter || '').trim().toLocaleLowerCase(locale);
  const wanted = new Set(Array.isArray(kinds) ? kinds : CLOUD_KINDS);
  const effectiveKey = sortKeys.includes(sortKey) ? sortKey : 'name';
  const direction = descending ? -1 : 1;

  const folders = (entries || [])
    .filter((entry) => entry.isFolder)
    .filter((entry) => needle === '' || entry.name.toLocaleLowerCase(locale).includes(needle))
    .sort((a, b) => direction * collator.compare(a.name, b.name) || a.order - b.order);

  const compare = effectiveKey === 'date'
    ? (a, b) => a.lastModified - b.lastModified
    : effectiveKey === 'size'
      ? (a, b) => a.size - b.size
      : (a, b) => collator.compare(a.name, b.name);

  const files = (entries || [])
    .filter((entry) => !entry.isFolder)
    .filter((entry) => wanted.has(cloudKindGroup(entry.category)))
    .filter((entry) => needle === '' || entry.name.toLocaleLowerCase(locale).includes(needle))
    .sort((a, b) => direction * compare(a, b) || a.order - b.order);

  return { folders, files };
}
