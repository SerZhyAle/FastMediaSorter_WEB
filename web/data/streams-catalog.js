import { extractZipEntry, parseZipIndex } from './archive-reader.js';
import { log } from './log.js';

// STREAM-BANK 2.16 browser consumer: explicit CORS catalog fetch, RFC-4180 header-named CSV parser,
// URL media-kind classifier, facet normalizers, bounds-checked 32x32x16 favicon atlas coordinates,
// and atomic ZIP assembly handling over-cap atlases without failing CSV import.

export const BROWSER_CATALOG_URL = 'https://raw.githubusercontent.com/SerZhyAle/FastMediaSorter_mob_v2/delivery-web-v1/stream-catalog.zip';
export const MAX_ATLAS_BYTES = 31457280;
export const FAVICON_TILE_SIZE = 32;
export const FAVICON_ATLAS_COLS = 16;

const MAX_INT32 = 2147483647;
const MAX_CSV_BYTES = 64 * 1024 * 1024;
const VIDEO_EXTENSIONS = new Set(['m3u8', 'mpd', 'mp4', 'mkv', 'webm', 'ts', 'mov']);

const CATEGORY_ALIASES = new Map([
  ['radio', 'Radio'],
  ['radio (somafm)', 'Radio'],
  ['somafm', 'Radio'],
  ['live tv', 'Live TV'],
  ['tv', 'Live TV'],
  ['on-demand video', 'On-demand video'],
  ['open movies', 'On-demand video'],
  ['movie', 'On-demand video'],
  ['movies', 'On-demand video'],
  ['test streams', 'Test streams'],
  ['test stream', 'Test streams'],
  ['webcam', 'Webcam'],
  ['webcams', 'Webcam'],
  ['cam', 'Webcam'],
  ['cams', 'Webcam'],
]);

const CANONICAL_TOPICS = new Map([
  ['general', 'General'],
  ['jazz', 'Jazz'],
  ['classical', 'Classical'],
  ['ambient', 'Ambient'],
  ['news', 'News'],
  ['music', 'Music'],
  ['movie', 'Movie'],
  ['movies', 'Movie'],
  ['sports', 'Sports'],
  ['sport', 'Sports'],
  ['talk', 'Talk'],
  ['rock', 'Rock'],
  ['pop', 'Pop'],
  ['electronic', 'Electronic'],
  ['folk', 'Folk'],
  ['science', 'Science'],
  ['nature', 'Nature'],
  ['city', 'City'],
  ['traffic', 'Traffic'],
  ['weather', 'Weather'],
  ['kids', 'Kids'],
  ['education', 'Education'],
  ['culture', 'Culture'],
  ['documentary', 'Documentary'],
  ['chill', 'Ambient'],
  ['lounge', 'Ambient'],
]);

const LANGUAGE_MAP = new Map([
  ['en', 'english'],
  ['eng', 'english'],
  ['english', 'english'],
  ['american english', 'english'],
  ['british english', 'english'],
  ['ru', 'russian'],
  ['rus', 'russian'],
  ['russian', 'russian'],
  ['uk', 'ukrainian'],
  ['ua', 'ukrainian'],
  ['ukr', 'ukrainian'],
  ['ukrainian', 'ukrainian'],
  ['de', 'german'],
  ['deu', 'german'],
  ['ger', 'german'],
  ['deutsch', 'german'],
  ['swiss german', 'german'],
  ['german', 'german'],
  ['fr', 'french'],
  ['fra', 'french'],
  ['fre', 'french'],
  ['french', 'french'],
  ['es', 'spanish'],
  ['spa', 'spanish'],
  ['spanish', 'spanish'],
  ['it', 'italian'],
  ['ita', 'italian'],
  ['italian', 'italian'],
  ['pt', 'portuguese'],
  ['por', 'portuguese'],
  ['brazilian portuguese', 'portuguese'],
  ['portuguese', 'portuguese'],
  ['pl', 'polish'],
  ['pol', 'polish'],
  ['polish', 'polish'],
  ['tr', 'turkish'],
  ['tur', 'turkish'],
  ['turkish', 'turkish'],
  ['ja', 'japanese'],
  ['jpn', 'japanese'],
  ['japanese', 'japanese'],
  ['zh', 'chinese'],
  ['zho', 'chinese'],
  ['chi', 'chinese'],
  ['chinese', 'chinese'],
  ['ko', 'korean'],
  ['kor', 'korean'],
  ['korean', 'korean'],
  ['ar', 'arabic'],
  ['ara', 'arabic'],
  ['arabic', 'arabic'],
  ['id', 'indonesian'],
  ['ind', 'indonesian'],
  ['bahasa indonesia', 'indonesian'],
  ['indonesian', 'indonesian'],
  ['nl', 'dutch'],
  ['dutch', 'dutch'],
  ['sv', 'swedish'],
  ['swedish', 'swedish'],
  ['no', 'norwegian'],
  ['norwegian', 'norwegian'],
  ['fi', 'finnish'],
  ['finnish', 'finnish'],
  ['cs', 'czech'],
  ['czech', 'czech'],
  ['el', 'greek'],
  ['greek', 'greek'],
  ['he', 'hebrew'],
  ['hebrew', 'hebrew'],
  ['hi', 'hindi'],
  ['hindi', 'hindi'],
]);

const COUNTRY_ALIASES = new Map([
  ['uk', 'GB'],
  ['united kingdom', 'GB'],
  ['great britain', 'GB'],
  ['england', 'GB'],
  ['scotland', 'GB'],
  ['wales', 'GB'],
  ['usa', 'US'],
  ['united states', 'US'],
  ['united states of america', 'US'],
  ['russian federation', 'RU'],
  ['russia', 'RU'],
  ['ukraine', 'UA'],
  ['germany', 'DE'],
  ['france', 'FR'],
  ['spain', 'ES'],
  ['italy', 'IT'],
  ['poland', 'PL'],
  ['turkey', 'TR'],
  ['canada', 'CA'],
  ['australia', 'AU'],
  ['japan', 'JP'],
  ['china', 'CN'],
  ['brazil', 'BR'],
  ['netherlands', 'NL'],
  ['the netherlands', 'NL'],
  ['switzerland', 'CH'],
]);

export function isLaunchableStreamUrl(rawUrl) {
  const value = String(rawUrl ?? '').trim();
  if (!value) return false;
  const match = /^(https?|rtsp):\/\/([^/?#]+)/i.exec(value);
  return Boolean(match && match[2] && match[2].trim().length > 0);
}

export function classifyStreamMediaKind(url, declaredKind = '') {
  const declared = String(declaredKind ?? '').trim().toUpperCase();
  if (declared === 'AUDIO' || declared === 'VIDEO' || declared === 'RTSP') {
    return declared;
  }
  const raw = String(url ?? '').trim();
  if (/^rtsp:\/\//i.test(raw)) return 'RTSP';
  const stripped = raw.split('#')[0].split('?')[0];
  const slashIdx = stripped.lastIndexOf('/');
  const schemeIdx = stripped.indexOf('://');
  const tail = slashIdx > schemeIdx + 2 ? stripped.slice(slashIdx + 1) : '';
  const dotIdx = tail.lastIndexOf('.');
  if (dotIdx >= 0 && dotIdx < tail.length - 1) {
    const ext = tail.slice(dotIdx + 1).toLowerCase();
    if (VIDEO_EXTENSIONS.has(ext)) return 'VIDEO';
  }
  return 'AUDIO';
}

export function normalizeCategory(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  return CATEGORY_ALIASES.get(trimmed.toLowerCase()) ?? trimmed;
}

export function normalizeTopic(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  return CANONICAL_TOPICS.get(trimmed.toLowerCase()) ?? 'General';
}

export function normalizeLanguage(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const tokens = trimmed.split(/[,;/]+/u);
  const out = [];
  const seen = new Set();
  for (const token of tokens) {
    const clean = token.trim().toLowerCase();
    if (!clean) continue;
    const mapped = LANGUAGE_MAP.get(clean);
    if (mapped && !seen.has(mapped)) {
      seen.add(mapped);
      out.push(mapped);
    }
  }
  return out.length > 0 ? out.join(',') : 'english';
}

export function normalizeCountry(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  if (/[,;/]/u.test(trimmed)) return '';
  const lower = trimmed.toLowerCase().replace(/^the\s+/u, '');
  const aliased = COUNTRY_ALIASES.get(trimmed.toLowerCase()) ?? COUNTRY_ALIASES.get(lower);
  if (aliased) return aliased;
  if (/^[a-z]{2}$/iu.test(trimmed)) {
    const upper = trimmed.toUpperCase();
    if (upper === 'UK') return 'GB';
    if (upper === 'XX' || upper === 'ZZ') return '';
    return upper;
  }
  return '';
}

function parseFaviconIndex(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || !/^\d+$/u.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 0 || num > MAX_INT32) return null;
  return num;
}

function parseTriStateBool(raw, hasColumn) {
  if (!hasColumn) return null;
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  return trimmed.toLowerCase() === 'true';
}

export function resolveFaviconRect(index, atlasWidth, atlasHeight) {
  if (!Number.isInteger(index) || index < 0 || index > MAX_INT32) return null;
  if (!Number.isFinite(atlasWidth) || !Number.isFinite(atlasHeight)) return null;
  if (atlasWidth < FAVICON_TILE_SIZE || atlasHeight < FAVICON_TILE_SIZE) return null;
  const col = index % FAVICON_ATLAS_COLS;
  const row = Math.floor(index / FAVICON_ATLAS_COLS);
  const x = col * FAVICON_TILE_SIZE;
  const y = row * FAVICON_TILE_SIZE;
  if (x + FAVICON_TILE_SIZE > atlasWidth || y + FAVICON_TILE_SIZE > atlasHeight) return null;
  return { x, y, width: FAVICON_TILE_SIZE, height: FAVICON_TILE_SIZE };
}

function parseCsvRecords(input) {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const records = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let fieldStarted = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (!fieldStarted && field === '' && ch === '"') {
      inQuotes = true;
      fieldStarted = true;
      continue;
    }
    if (ch === ',') {
      row.push(field);
      field = '';
      fieldStarted = false;
      continue;
    }
    if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(field);
      records.push(row);
      row = [];
      field = '';
      fieldStarted = false;
      continue;
    }
    if (ch === '\n') {
      row.push(field);
      records.push(row);
      row = [];
      field = '';
      fieldStarted = false;
      continue;
    }
    field += ch;
    fieldStarted = true;
  }
  if (fieldStarted || row.length > 0) {
    row.push(field);
    records.push(row);
  }
  return records;
}

export function parseStreamsCsv(text) {
  const records = parseCsvRecords(String(text ?? ''));
  if (records.length === 0) return [];
  const headerMap = new Map();
  const headerRow = records[0];
  for (let i = 0; i < headerRow.length; i += 1) {
    const key = headerRow[i].trim().toLowerCase();
    if (key && !headerMap.has(key)) headerMap.set(key, i);
  }
  const hasIsLive = headerMap.has('is_live');
  const cell = (row, name) => {
    const idx = headerMap.get(name);
    return idx === undefined || idx >= row.length ? '' : row[idx];
  };

  const entries = [];
  for (let r = 1; r < records.length; r += 1) {
    const row = records[r];
    if (row.length === 1 && row[0].trim() === '') continue;
    const name = cell(row, 'name').trim();
    const url = cell(row, 'url').trim();
    if (!name || !url || !isLaunchableStreamUrl(url)) continue;
    const declaredKind = cell(row, 'media_kind');
    const accessRaw = cell(row, 'access').trim();
    entries.push({
      title: name,
      url,
      mediaKind: classifyStreamMediaKind(url, declaredKind),
      category: normalizeCategory(cell(row, 'category')),
      topic: normalizeTopic(cell(row, 'topic')),
      language: normalizeLanguage(cell(row, 'language')),
      country: normalizeCountry(cell(row, 'country')),
      access: accessRaw || null,
      isLive: parseTriStateBool(cell(row, 'is_live'), hasIsLive),
      faviconIndex: parseFaviconIndex(cell(row, 'favicon_index')),
    });
  }
  return entries;
}

function findZipCsvMeta(entries) {
  if (!entries || entries.length === 0) return null;
  const first = entries[0];
  if (first.name.toLowerCase() === 'streams.csv' || first.fullPath.toLowerCase().endsWith('/streams.csv')) {
    return first;
  }
  const named = entries.find((entry) => entry.name.toLowerCase() === 'streams.csv');
  if (named) return named;
  return entries.find((entry) => entry.name.toLowerCase().endsWith('.csv') && entry.name.toLowerCase() !== 'collections.json') ?? null;
}

export async function parseCatalogZip(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  const index = parseZipIndex(data);
  if (!index.ok) {
    return { ok: false, reason: index.reason || 'invalid-zip', entries: [], faviconCoords: {}, atlasBytes: null, collections: null, atlasDroppedReason: null };
  }
  const csvMeta = findZipCsvMeta(index.entries);
  if (!csvMeta) {
    return { ok: false, reason: 'missing-csv', entries: [], faviconCoords: {}, atlasBytes: null, collections: null, atlasDroppedReason: null };
  }
  const csvFile = await extractZipEntry(data, csvMeta, { maxBytes: MAX_CSV_BYTES });
  const csvText = new TextDecoder('utf-8').decode(new Uint8Array(await csvFile.arrayBuffer()));
  const entries = parseStreamsCsv(csvText);

  const faviconCoords = {};
  for (const entry of entries) {
    if (entry.faviconIndex !== null) faviconCoords[entry.url] = entry.faviconIndex;
  }

  let atlasBytes = null;
  let atlasDroppedReason = null;
  const atlasMeta = index.entries.find((entry) => entry.name.toLowerCase() === 'favicon-atlas.png');
  if (atlasMeta) {
    if (atlasMeta.uncompressedSize > MAX_ATLAS_BYTES) {
      atlasDroppedReason = 'atlas-over-cap';
    } else {
      try {
        const atlasFile = await extractZipEntry(data, atlasMeta, { maxBytes: MAX_ATLAS_BYTES });
        const extracted = new Uint8Array(await atlasFile.arrayBuffer());
        if (extracted.byteLength > MAX_ATLAS_BYTES) {
          atlasDroppedReason = 'atlas-over-cap';
        } else {
          atlasBytes = extracted;
        }
      } catch (error) {
        atlasDroppedReason = 'atlas-unreadable';
        log.warn(`catalog atlas ignored (${error && error.message})`);
      }
    }
  }

  let collections = null;
  const collectionsMeta = index.entries.find((entry) => entry.name.toLowerCase() === 'collections.json');
  if (collectionsMeta && collectionsMeta.uncompressedSize <= 4 * 1024 * 1024) {
    try {
      const colFile = await extractZipEntry(data, collectionsMeta, { maxBytes: 4 * 1024 * 1024 });
      const parsed = JSON.parse(new TextDecoder('utf-8').decode(new Uint8Array(await colFile.arrayBuffer())));
      if (parsed && parsed.schemaVersion === 1 && Array.isArray(parsed.collections)) {
        collections = parsed.collections;
      }
    } catch (error) {
      log.info(`catalog collections ignored (${error && error.name})`);
    }
  }

  return { ok: true, entries, faviconCoords, atlasBytes, collections, atlasDroppedReason };
}

function defaultSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(false); return; }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function fetchStreamCatalog({
  fetchImpl = globalThis.fetch,
  signal,
  url = BROWSER_CATALOG_URL,
  maxRetries = 2,
  retryDelayMs = 1000,
  sleep = defaultSleep,
} = {}) {
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (signal?.aborted) return { ok: false, reason: 'aborted', status: 0, retryable: false };
    let response;
    try {
      response = await fetchImpl(url, {
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        signal,
      });
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') {
        return { ok: false, reason: 'aborted', status: 0, retryable: false };
      }
      log.warn(`catalog fetch network failure (${error && error.name})`);
      return { ok: false, reason: 'network', status: 0, retryable: true };
    }
    if (response.status === 404 && attempt < maxRetries) {
      const waited = await sleep(retryDelayMs, signal);
      if (!waited) return { ok: false, reason: 'aborted', status: 404, retryable: false };
      continue;
    }
    if (response.status === 404 || response.status === 429 || response.status >= 500) {
      return { ok: false, reason: `http-${response.status}`, status: response.status, retryable: true };
    }
    if (!response.ok) {
      return { ok: false, reason: `http-${response.status}`, status: response.status, retryable: false };
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    return parseCatalogZip(bytes);
  }
  return { ok: false, reason: 'http-404', status: 404, retryable: true };
}
