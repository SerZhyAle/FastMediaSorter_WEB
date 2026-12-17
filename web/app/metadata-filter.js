import { log } from '../data/log.js';
import { readFileMetadata } from '../data/media-metadata.js';

// Metadata filter predicates, active-filter summaries, EXIF orientation/camera helpers, and
// incremental cancellable on-demand photo header scanner for Local Files (FMSWEB-0150).

export const BYTES_PER_MB = 1024 * 1024;
export const UNKNOWN_CAMERA = '__unknown__';
export const sizeBands = Object.freeze(['any', 'under1mb', '1to10mb', '10to100mb', 'over100mb', 'custom']);
export const orientations = Object.freeze(['any', 'portrait', 'landscape', 'square']);

export function defaultMetaFilters() {
  return {
    dateFrom: '',
    dateTo: '',
    sizeBand: 'any',
    minSizeMb: '',
    maxSizeMb: '',
    orientation: 'any',
    camera: 'any',
  };
}

export function normalizeMetaFilters(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    dateFrom: typeof src.dateFrom === 'string' ? src.dateFrom.trim() : '',
    dateTo: typeof src.dateTo === 'string' ? src.dateTo.trim() : '',
    sizeBand: sizeBands.includes(src.sizeBand) ? src.sizeBand : 'any',
    minSizeMb: src.minSizeMb === undefined || src.minSizeMb === null ? '' : String(src.minSizeMb).trim(),
    maxSizeMb: src.maxSizeMb === undefined || src.maxSizeMb === null ? '' : String(src.maxSizeMb).trim(),
    orientation: orientations.includes(src.orientation) ? src.orientation : 'any',
    camera: typeof src.camera === 'string' && src.camera.trim() ? src.camera.trim() : 'any',
  };
}

export function parseLocalDateBound(isoDate, endOfDay = false) {
  if (typeof isoDate !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(isoDate.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = endOfDay
    ? new Date(year, month - 1, day, 23, 59, 59, 999)
    : new Date(year, month - 1, day, 0, 0, 0, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date.getTime();
}

export function effectiveDimensions(meta) {
  const w = Number(meta?.width ?? meta?.exif?.pixelXDimension ?? 0);
  const h = Number(meta?.height ?? meta?.exif?.pixelYDimension ?? 0);
  if (!(w > 0 && h > 0)) return null;
  const ori = Number(meta?.exif?.orientation ?? 1);
  if (ori >= 5 && ori <= 8) return { width: h, height: w };
  return { width: w, height: h };
}

export function classifyOrientation(meta) {
  const dims = effectiveDimensions(meta);
  if (!dims) return null;
  if (dims.height > dims.width) return 'portrait';
  if (dims.width > dims.height) return 'landscape';
  return 'square';
}

export function formatCameraModel(exif) {
  const make = typeof exif?.make === 'string' ? exif.make.trim() : '';
  const model = typeof exif?.model === 'string' ? exif.model.trim() : '';
  if (!make && !model) return null;
  if (make && model) {
    return model.toLowerCase().startsWith(make.toLowerCase()) ? model : `${make} ${model}`;
  }
  return model || make;
}

export function entrySignature(entry) {
  return `${entry?.name ?? ''}|${Number(entry?.size ?? 0)}|${Number(entry?.lastModified ?? 0)}`;
}

function parseNonNegativeNumber(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

export function matchesMetaFilters(entry, rawFilters, metaRecord = null) {
  const f = normalizeMetaFilters(rawFilters);
  const modified = Number(entry?.lastModified ?? 0);
  const fromMs = parseLocalDateBound(f.dateFrom, false);
  if (fromMs !== null && modified < fromMs) return false;
  const toMs = parseLocalDateBound(f.dateTo, true);
  if (toMs !== null && modified > toMs) return false;

  const size = Number(entry?.size ?? 0);
  if (f.sizeBand === 'under1mb' && !(size < BYTES_PER_MB)) return false;
  if (f.sizeBand === '1to10mb' && !(size >= BYTES_PER_MB && size <= 10 * BYTES_PER_MB)) return false;
  if (f.sizeBand === '10to100mb' && !(size > 10 * BYTES_PER_MB && size <= 100 * BYTES_PER_MB)) return false;
  if (f.sizeBand === 'over100mb' && !(size > 100 * BYTES_PER_MB)) return false;
  if (f.sizeBand === 'custom') {
    const minMb = parseNonNegativeNumber(f.minSizeMb);
    const maxMb = parseNonNegativeNumber(f.maxSizeMb);
    if (minMb !== null && size < minMb * BYTES_PER_MB) return false;
    if (maxMb !== null && size > maxMb * BYTES_PER_MB) return false;
  }

  if (f.orientation !== 'any') {
    if (!metaRecord || metaRecord.orientation !== f.orientation) return false;
  }

  if (f.camera === UNKNOWN_CAMERA) {
    if (metaRecord?.camera) return false;
  } else if (f.camera !== 'any') {
    if (metaRecord?.camera !== f.camera) return false;
  }

  return true;
}

export function countActiveMetaFilters(rawFilters) {
  const f = normalizeMetaFilters(rawFilters);
  let count = 0;
  if (f.dateFrom || f.dateTo) count += 1;
  if (f.sizeBand !== 'any') count += 1;
  if (f.orientation !== 'any') count += 1;
  if (f.camera !== 'any') count += 1;
  return count;
}

function categoryToKind(category) {
  if (category === 'IMAGE') return 'image';
  if (category === 'VIDEO') return 'video';
  if (category === 'AUDIO') return 'audio';
  return 'other';
}

export function hasAnyActiveFilter({ filter = '', favouritesOnly = false, metaFilters = null, kinds = ['image', 'video', 'audio'], entries = [] } = {}) {
  if (String(filter || '').trim() !== '') return true;
  if (favouritesOnly) return true;
  if (countActiveMetaFilters(metaFilters) > 0) return true;
  const wanted = new Set(kinds);
  return entries.some((entry) => !entry.isFolder && !wanted.has(categoryToKind(entry.category)));
}

function fill(text, values) {
  return String(text || '').replace(/\{(\w+)\}/gu, (match, name) => String(values[name] ?? match));
}

export function describeActiveFilters({ filter = '', favouritesOnly = false, metaFilters = null, kinds = ['image', 'video', 'audio'], entries = [] } = {}, strings = {}) {
  const parts = [];
  const f = normalizeMetaFilters(metaFilters);
  const trimmedName = String(filter || '').trim();
  if (trimmedName) parts.push(fill(strings.activeFilterName ?? 'Name: {value}', { value: trimmedName }));
  if (favouritesOnly) parts.push(strings.activeFilterFavourites ?? 'Favourites only');
  if (f.dateFrom && f.dateTo) parts.push(fill(strings.activeFilterDateRange ?? 'Date: {from} - {to}', { from: f.dateFrom, to: f.dateTo }));
  else if (f.dateFrom) parts.push(fill(strings.activeFilterDateFrom ?? 'Date from {from}', { from: f.dateFrom }));
  else if (f.dateTo) parts.push(fill(strings.activeFilterDateTo ?? 'Date to {to}', { to: f.dateTo }));

  if (f.sizeBand === 'under1mb') parts.push(fill(strings.activeFilterSize ?? 'Size: {value}', { value: strings.sizeBandUnder1 ?? 'Under 1 MB' }));
  else if (f.sizeBand === '1to10mb') parts.push(fill(strings.activeFilterSize ?? 'Size: {value}', { value: strings.sizeBand1To10 ?? '1-10 MB' }));
  else if (f.sizeBand === '10to100mb') parts.push(fill(strings.activeFilterSize ?? 'Size: {value}', { value: strings.sizeBand10To100 ?? '10-100 MB' }));
  else if (f.sizeBand === 'over100mb') parts.push(fill(strings.activeFilterSize ?? 'Size: {value}', { value: strings.sizeBandOver100 ?? 'Over 100 MB' }));
  else if (f.sizeBand === 'custom') {
    parts.push(fill(strings.activeFilterSizeCustom ?? 'Size: {min}-{max} MB', {
      min: f.minSizeMb || '0',
      max: f.maxSizeMb || '*',
    }));
  }

  if (f.orientation !== 'any') {
    const oriLabels = {
      portrait: strings.orientationPortrait ?? 'Portrait',
      landscape: strings.orientationLandscape ?? 'Landscape',
      square: strings.orientationSquare ?? 'Square',
    };
    parts.push(fill(strings.activeFilterOrientation ?? 'Orientation: {value}', { value: oriLabels[f.orientation] ?? f.orientation }));
  }

  if (f.camera === UNKNOWN_CAMERA) {
    parts.push(fill(strings.activeFilterCamera ?? 'Camera: {value}', { value: strings.cameraUnknown ?? 'Unknown camera' }));
  } else if (f.camera !== 'any') {
    parts.push(fill(strings.activeFilterCamera ?? 'Camera: {value}', { value: f.camera }));
  }

  const wanted = new Set(kinds);
  const hidesByKind = entries.some((entry) => !entry.isFolder && !wanted.has(categoryToKind(entry.category)));
  if (hidesByKind) {
    const kindNames = {
      image: strings.kindImage ?? 'Images',
      video: strings.kindVideo ?? 'Video',
      audio: strings.kindAudio ?? 'Audio',
      other: strings.kindOther ?? 'Other',
    };
    const label = kinds.map((k) => kindNames[k] ?? k).join(', ') || '-';
    parts.push(fill(strings.activeFilterKinds ?? 'Types: {value}', { value: label }));
  }

  return parts;
}

export function collectCameraOptions(entries, metaMap) {
  if (!Array.isArray(entries) || !(metaMap instanceof Map)) return [];
  const cameras = new Set();
  for (const entry of entries) {
    if (entry.isFolder) continue;
    const rec = metaMap.get(entrySignature(entry));
    if (rec?.camera) cameras.add(rec.camera);
  }
  return [...cameras].sort((a, b) => a.localeCompare(b));
}

export async function scanFolderMetadata({
  entries = [],
  cache = new Map(),
  signal = null,
  onProgress = null,
  readMetadata = readFileMetadata,
  yieldBatch = 4,
  yieldFn = () => new Promise((resolve) => setTimeout(resolve, 0)),
} = {}) {
  const targets = entries.filter((entry) => !entry.isFolder && entry.category === 'IMAGE' && entry.file);
  const total = targets.length;
  if (total === 0) {
    const status = { active: false, done: 0, total: 0, cancelled: false, completed: true };
    onProgress?.(status);
    return status;
  }

  let done = 0;
  const pending = [];
  for (const entry of targets) {
    const sig = entrySignature(entry);
    if (cache.has(sig)) done += 1;
    else pending.push({ entry, sig });
  }

  if (pending.length === 0) {
    const status = { active: false, done, total, cancelled: false, completed: true };
    onProgress?.(status);
    return status;
  }

  onProgress?.({ active: true, done, total, cancelled: false, completed: false });

  let processedInBatch = 0;
  for (const { entry, sig } of pending) {
    if (signal?.aborted) {
      const status = { active: false, done, total, cancelled: true, completed: false };
      onProgress?.(status);
      return status;
    }
    try {
      const meta = await readMetadata(entry.file, { category: 'IMAGE' });
      if (signal?.aborted) {
        const status = { active: false, done, total, cancelled: true, completed: false };
        onProgress?.(status);
        return status;
      }
      const dims = effectiveDimensions(meta);
      cache.set(sig, {
        width: dims?.width ?? null,
        height: dims?.height ?? null,
        orientation: classifyOrientation(meta),
        camera: formatCameraModel(meta?.exif),
      });
    } catch (error) {
      log.warn(`metadata scan skipped for ${entry.name} (${error && error.name})`);
      cache.set(sig, { width: null, height: null, orientation: null, camera: null });
    }
    done += 1;
    processedInBatch += 1;
    onProgress?.({ active: true, done, total, cancelled: false, completed: false });
    if (processedInBatch >= yieldBatch) {
      processedInBatch = 0;
      await yieldFn();
    }
  }

  const finalStatus = { active: false, done, total, cancelled: false, completed: true };
  onProgress?.(finalStatus);
  return finalStatus;
}
