import { log } from './log.js';

// Pure-JS archive reader (matrix row 55, F055): reads ZIP and CBZ (plus ZIP-backed CBR) via
// Central Directory parsing and standard Web DecompressionStream('deflate-raw'). Detects 7z and
// RAR4/RAR5 by magic bytes to report an honest refusal when no WASM unpacker is bundled.

export const archiveExtensions = Object.freeze(['zip', 'cbz', '7z', 'rar', 'cbr']);

const maxArchiveEntries = 20000;
const maxEntryBytes = 256 * 1024 * 1024;
const maxBombRatio = 200;
const minBombCheckBytes = 10 * 1024 * 1024;
const tailWindowBytes = 66 * 1024;

export function isArchiveName(name) {
  const clean = String(name || '').trim().toLowerCase();
  const dot = clean.lastIndexOf('.');
  return dot >= 0 && archiveExtensions.includes(clean.slice(dot + 1));
}

export function detectArchiveFormat(bytes) {
  if (!bytes || bytes.length < 4) return null;
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05) && (bytes[3] === 0x04 || bytes[3] === 0x06)) {
    return 'zip';
  }
  if (bytes.length >= 6 && bytes[0] === 0x37 && bytes[1] === 0x7a && bytes[2] === 0xbc && bytes[3] === 0xaf && bytes[4] === 0x27 && bytes[5] === 0x1c) {
    return '7z';
  }
  if (bytes.length >= 8 && bytes[0] === 0x52 && bytes[1] === 0x61 && bytes[2] === 0x72 && bytes[3] === 0x21 && bytes[4] === 0x1a && bytes[5] === 0x07 && bytes[6] === 0x01 && bytes[7] === 0x00) {
    return 'rar5';
  }
  if (bytes.length >= 7 && bytes[0] === 0x52 && bytes[1] === 0x61 && bytes[2] === 0x72 && bytes[3] === 0x21 && bytes[4] === 0x1a && bytes[5] === 0x07 && bytes[6] === 0x00) {
    return 'rar4';
  }
  return null;
}

function u16le(bytes, at) {
  return bytes[at] | (bytes[at + 1] << 8);
}

function u32le(bytes, at) {
  return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
}

function dosToMs(dosTime, dosDate) {
  const year = ((dosDate >> 9) & 0x7f) + 1980;
  const month = Math.max(1, (dosDate >> 5) & 0x0f) - 1;
  const day = Math.max(1, dosDate & 0x1f);
  const hour = (dosTime >> 11) & 0x1f;
  const min = (dosTime >> 5) & 0x3f;
  const sec = (dosTime & 0x1f) * 2;
  return new Date(year, month, day, hour, min, sec).getTime();
}

function decodeName(nameBytes, utf8Flag) {
  try {
    return new TextDecoder(utf8Flag ? 'utf-8' : 'utf-8', { fatal: false }).decode(nameBytes);
  } catch {
    return String.fromCharCode(...nameBytes);
  }
}

function safeSegments(rawName) {
  if (!rawName || rawName.includes('\0')) return null;
  if (rawName.endsWith('/')) return null;
  if (rawName.startsWith('/') || rawName.startsWith('\\') || /^[A-Za-z]:/u.test(rawName)) return null;
  const parts = rawName.replace(/\\/gu, '/').split('/').filter((segment) => segment.length > 0 && segment !== '.');
  if (parts.length === 0) return null;
  if (parts.some((segment) => segment === '..')) return null;
  if (parts[0] === '__MACOSX') return null;
  return parts;
}

function findEocdOffset(bytes) {
  const minPos = Math.max(0, bytes.length - tailWindowBytes);
  for (let i = bytes.length - 22; i >= minPos; i -= 1) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
      const commentLen = u16le(bytes, i + 20);
      if (i + 22 + commentLen <= bytes.length) return i;
    }
  }
  return -1;
}

export function parseZipEocd(bytes) {
  const eocdOffset = findEocdOffset(bytes);
  if (eocdOffset < 0) return null;
  return {
    totalEntries: u16le(bytes, eocdOffset + 10),
    centralSize: u32le(bytes, eocdOffset + 12),
    centralOffset: u32le(bytes, eocdOffset + 16),
  };
}

export function parseZipCentralDirectory(cdBytes, { maxEntries = maxArchiveEntries } = {}) {
  const entries = [];
  let pos = 0;
  while (pos + 46 <= cdBytes.length) {
    if (u32le(cdBytes, pos) !== 0x02014b50) break;
    const flags = u16le(cdBytes, pos + 8);
    const method = u16le(cdBytes, pos + 10);
    const dosTime = u16le(cdBytes, pos + 12);
    const dosDate = u16le(cdBytes, pos + 14);
    const compressedSize = u32le(cdBytes, pos + 20);
    const uncompressedSize = u32le(cdBytes, pos + 24);
    const nameLen = u16le(cdBytes, pos + 28);
    const extraLen = u16le(cdBytes, pos + 30);
    const commentLen = u16le(cdBytes, pos + 32);
    const localHeaderOffset = u32le(cdBytes, pos + 42);
    const nameStart = pos + 46;
    if (nameStart + nameLen > cdBytes.length) break;
    if ((flags & 0x0001) !== 0) return { ok: false, reason: 'encrypted' };
    const rawName = decodeName(cdBytes.subarray(nameStart, nameStart + nameLen), (flags & 0x0800) !== 0);
    const segments = safeSegments(rawName);
    if (segments && uncompressedSize > 0) {
      if (entries.length >= maxEntries) return { ok: false, reason: 'too-many-entries' };
      entries.push({
        fullPath: segments.join('/'),
        segments,
        name: segments[segments.length - 1],
        method,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
        lastModified: dosToMs(dosTime, dosDate),
      });
    }
    pos = nameStart + nameLen + extraLen + commentLen;
  }
  return { ok: true, entries };
}

export function parseZipIndex(bytes, options = {}) {
  const eocd = parseZipEocd(bytes);
  if (!eocd) return { ok: false, reason: 'broken' };
  if (eocd.centralOffset + eocd.centralSize > bytes.length) return { ok: false, reason: 'broken' };
  return parseZipCentralDirectory(bytes.subarray(eocd.centralOffset, eocd.centralOffset + eocd.centralSize), options);
}

export async function inflateRawBytes(compressedBytes) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('deflate stream unavailable');
  }
  const stream = new Blob([compressedBytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function sliceBytes(fileOrBytes, start, end) {
  if (fileOrBytes instanceof Uint8Array) return fileOrBytes.subarray(start, end);
  return new Uint8Array(await fileOrBytes.slice(start, end).arrayBuffer());
}

export async function extractZipEntry(fileOrBytes, meta, { maxBytes = maxEntryBytes } = {}) {
  if (meta.uncompressedSize > maxBytes) throw new Error('archive entry exceeds size limit');
  if (meta.uncompressedSize > minBombCheckBytes && meta.compressedSize > 0 && (meta.uncompressedSize / meta.compressedSize) > maxBombRatio) {
    throw new Error('archive entry compression ratio exceeds safety limit');
  }
  if (meta.method !== 0 && meta.method !== 8) {
    throw new Error(`unsupported zip compression method ${meta.method}`);
  }
  const localHeader = await sliceBytes(fileOrBytes, meta.localHeaderOffset, meta.localHeaderOffset + 30);
  if (localHeader.length < 30 || u32le(localHeader, 0) !== 0x04034b50) {
    throw new Error('invalid zip local header');
  }
  const nameLen = u16le(localHeader, 26);
  const extraLen = u16le(localHeader, 28);
  const dataStart = meta.localHeaderOffset + 30 + nameLen + extraLen;
  const compressed = await sliceBytes(fileOrBytes, dataStart, dataStart + meta.compressedSize);
  const payload = meta.method === 0 ? compressed : await inflateRawBytes(compressed);
  if (payload.length > maxBytes) throw new Error('archive entry exceeds size limit');
  if (typeof File === 'function') {
    return new File([payload], meta.name, { lastModified: meta.lastModified || Date.now() });
  }
  const blob = new Blob([payload]);
  Object.defineProperty(blob, 'name', { value: meta.name });
  Object.defineProperty(blob, 'lastModified', { value: meta.lastModified || Date.now() });
  return blob;
}

function buildTreeSource(fileOrBytes, label, indexEntries) {
  const tree = new Map([['', []]]);
  const seenFolders = new Set();
  for (const meta of indexEntries) {
    const parts = meta.segments;
    for (let depth = 0; depth < parts.length - 1; depth += 1) {
      const parent = parts.slice(0, depth).join('/');
      const key = parts.slice(0, depth + 1).join('/');
      if (!seenFolders.has(key)) {
        seenFolders.add(key);
        if (!tree.has(parent)) tree.set(parent, []);
        tree.get(parent).push({ name: parts[depth], isFolder: true, size: 0, lastModified: 0, file: null });
        tree.set(key, tree.get(key) ?? []);
      }
    }
    const parent = parts.slice(0, -1).join('/');
    if (!tree.has(parent)) tree.set(parent, []);
    const entry = {
      name: meta.name,
      isFolder: false,
      size: meta.uncompressedSize,
      lastModified: meta.lastModified,
      file: null,
      loadFile: null,
    };
    let loading = null;
    entry.loadFile = () => {
      if (entry.file) return Promise.resolve(entry.file);
      loading ??= extractZipEntry(fileOrBytes, meta).then((extracted) => {
        entry.file = extracted;
        return extracted;
      }, (error) => {
        loading = null;
        log.warn(`archive entry extraction failed (${error && error.message})`);
        throw error;
      });
      return loading;
    };
    tree.get(parent).push(entry);
  }
  return {
    label,
    writable: false,
    isArchive: true,
    archiveFormat: 'zip',
    entryCount: indexEntries.length,
    async list(path) {
      return [...(tree.get((path ?? []).join('/')) ?? [])];
    },
    close() {
      tree.clear();
    },
  };
}

export async function openArchiveSource(file) {
  if (!file || typeof file.slice !== 'function') return { ok: false, reason: 'not-archive' };
  const head = new Uint8Array(await file.slice(0, Math.min(file.size, 64)).arrayBuffer());
  const format = detectArchiveFormat(head);
  if (format === '7z' || format === 'rar4' || format === 'rar5') {
    return { ok: false, reason: 'unsupported-archive-format', format };
  }
  if (format !== 'zip') return { ok: false, reason: 'not-archive' };
  try {
    const tailStart = Math.max(0, file.size - tailWindowBytes);
    const tail = new Uint8Array(await file.slice(tailStart, file.size).arrayBuffer());
    const eocd = parseZipEocd(tail);
    if (!eocd || eocd.centralOffset + eocd.centralSize > file.size) {
      return { ok: false, reason: 'broken' };
    }
    const cdBytes = await sliceBytes(file, eocd.centralOffset, eocd.centralOffset + eocd.centralSize);
    const parsed = parseZipCentralDirectory(cdBytes);
    if (!parsed.ok) return parsed;
    if (parsed.entries.length === 0) return { ok: false, reason: 'empty' };
    return { ok: true, source: buildTreeSource(file, file.name, parsed.entries) };
  } catch (error) {
    log.warn(`archive could not be opened (${error && error.message})`);
    return { ok: false, reason: 'broken' };
  }
}
