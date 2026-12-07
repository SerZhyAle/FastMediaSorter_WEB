import { saveBytes } from './file-download.js';
import { log } from './log.js';

// CAPTURE-OUTPUT 0.12 (including 0.9 local Notes/private draft allowances, 0.10 browser save-boundary
// amendment, and 0.11 Part A granted-folder atomic publish boundary): handles capture naming,
// character/byte sanitization, PNG tIME chunk, UTF-8/UTF-16 BOM/EOL preservation, single-file save
// picker, disclosed browser-managed download hand-off, and confirmed in-place text writes.

export const CAPTURE_KINDS = Object.freeze({
  photo: Object.freeze({ prefix: 'photo', role: 'camera', defaultExt: '.jpg', allowedExts: Object.freeze(['.jpg']) }),
  video: Object.freeze({ prefix: 'video', role: 'camera', defaultExt: '.mp4', allowedExts: Object.freeze(['.mp4']) }),
  audio: Object.freeze({ prefix: 'audio', role: 'recordings', defaultExt: '.m4a', allowedExts: Object.freeze(['.m4a']) }),
  screenshot: Object.freeze({ prefix: 'screenshot', role: 'screenshots', defaultExt: '.png', allowedExts: Object.freeze(['.png']) }),
  screen_video: Object.freeze({ prefix: 'screen_video', role: 'screen-recordings', defaultExt: '.mp4', allowedExts: Object.freeze(['.mp4']) }),
  video_frame: Object.freeze({ prefix: 'video_frame', role: 'frames', defaultExt: '.jpg', allowedExts: Object.freeze(['.jpg', '.png']) }),
  drawing: Object.freeze({ prefix: 'drawing', role: 'drawings', defaultExt: '.png', allowedExts: Object.freeze(['.png', '.jpg']) }),
  text: Object.freeze({ prefix: 'text', role: 'documents', defaultExt: '.txt', allowedExts: Object.freeze(['.txt']) }),
  ocr_text: Object.freeze({ prefix: 'ocr_text', role: 'documents', defaultExt: '.txt', allowedExts: Object.freeze(['.txt']) }),
  translation: Object.freeze({ prefix: 'translation', role: 'documents', defaultExt: '.txt', allowedExts: Object.freeze(['.txt']) }),
});

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes, start = 0, end = bytes.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// Per CAPTURE-OUTPUT 0.11 Part A item 1: browser granted directory handles lack a standards-based
// atomic exclusive-create / non-overwrite move primitive against external writers.
export function hasAtomicFolderPublish() {
  return false;
}

export function saveCapabilities(win = globalThis.window) {
  return Object.freeze({
    savePicker: typeof win?.showSaveFilePicker === 'function',
    directoryPicker: typeof win?.showDirectoryPicker === 'function',
    download: typeof globalThis.document !== 'undefined',
    atomicFolderPublish: false,
  });
}

function pad2(n) {
  return String(Math.trunc(n)).padStart(2, '0');
}

// Rule 3: ASCII digits 0-9 in local wall-clock time at capture start (`yyMMdd_HHmmss`).
export function formatCaptureTimestamp(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const yy = pad2(d.getFullYear() % 100);
  const mm = pad2(d.getMonth() + 1);
  const dd = pad2(d.getDate());
  const hh = pad2(d.getHours());
  const mi = pad2(d.getMinutes());
  const ss = pad2(d.getSeconds());
  return `${yy}${mm}${dd}_${hh}${mi}${ss}`;
}

function replaceForbiddenChars(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    const ch = raw[i];
    if (code < 32 || code === 127 || '\\/:*?"<>|'.includes(ch)) out += '_';
    else out += ch;
  }
  return out.replace(/^ +/u, '').replace(/[ .]+$/u, '');
}

function sliceUtf16Safe(text, maxUnits) {
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  if (end > 0) {
    const prev = text.charCodeAt(end - 1);
    const curr = text.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

function sliceUtf8Safe(text, maxBytes) {
  const encoder = new TextEncoder();
  if (encoder.encode(text).byteLength <= maxBytes) return text;
  let used = 0;
  let out = '';
  for (const cp of text) {
    const len = encoder.encode(cp).byteLength;
    if (used + len > maxBytes) break;
    out += cp;
    used += len;
  }
  return out;
}

// Rule 3/7 label: sanitized and cut to at most 80 UTF-16 code units without splitting surrogates.
export function sanitizeLabel(text) {
  if (typeof text !== 'string') return '';
  const cleaned = replaceForbiddenChars(text);
  if (!cleaned) return '';
  return sliceUtf16Safe(cleaned, 80).replace(/[ .]+$/u, '');
}

function normalizeKindExtension(ext, fallback = '.txt') {
  const raw = String(ext || fallback).toLowerCase();
  const dotted = raw.startsWith('.') ? raw : `.${raw}`;
  return dotted === '.jpeg' ? '.jpg' : dotted;
}

// Rule 7: sanitized user-typed name, lowercase kind extension (no `.txt.txt` / `.jpeg`), max 255 UTF-8 bytes.
export function sanitizeUserFilename(raw, ext = '.txt') {
  if (typeof raw !== 'string') return null;
  const finalExt = normalizeKindExtension(ext);
  let cleaned = replaceForbiddenChars(raw);
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  if (lower.endsWith(finalExt)) {
    cleaned = cleaned.slice(0, -finalExt.length);
  } else if (finalExt === '.jpg' && lower.endsWith('.jpeg')) {
    cleaned = cleaned.slice(0, -5);
  }
  cleaned = cleaned.replace(/[ .]+$/u, '');
  if (!cleaned) return null;
  const extBytes = new TextEncoder().encode(finalExt).byteLength;
  const maxStemBytes = Math.max(1, 255 - extBytes);
  const stem = sliceUtf8Safe(cleaned, maxStemBytes).replace(/[ .]+$/u, '');
  if (!stem) return null;
  return `${stem}${finalExt}`;
}

export function withOrdinalSuffix(filename, ordinal) {
  if (!ordinal || ordinal <= 1) return filename;
  const dot = filename.lastIndexOf('.');
  if (dot <= 0) return `${filename} (${ordinal})`;
  return `${filename.slice(0, dot)} (${ordinal})${filename.slice(dot)}`;
}

// Rules 1, 3, 4, 5, 7: forms `<prefix>_<yyMMdd>_<HHmmss>[_<label>][ (<n>)].<ext>` or sanitized user name.
export function formatCaptureName({ kind = 'text', ext = null, date = new Date(), label = '', userTyped = '', ordinal = 1 } = {}) {
  const spec = CAPTURE_KINDS[kind] ?? CAPTURE_KINDS.text;
  const normalizedExt = normalizeKindExtension(ext || spec.defaultExt, spec.defaultExt);
  const finalExt = spec.allowedExts.includes(normalizedExt) ? normalizedExt : spec.defaultExt;
  const typed = userTyped ? sanitizeUserFilename(userTyped, finalExt) : null;
  let baseName;
  if (typed) {
    baseName = typed;
  } else {
    const stamp = formatCaptureTimestamp(date);
    const cleanLabel = sanitizeLabel(label);
    baseName = cleanLabel ? `${spec.prefix}_${stamp}_${cleanLabel}${finalExt}` : `${spec.prefix}_${stamp}${finalExt}`;
  }
  return withOrdinalSuffix(baseName, ordinal);
}

// CAPTURE-OUTPUT 0.12 Part B item 2: optional sanitized media timecode label (`HH_MM_SS` ASCII digits).
export function formatMediaTimecodeLabel(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.floor(seconds);
  const hh = pad2(Math.floor(total / 3600));
  const mm = pad2(Math.floor((total % 3600) / 60));
  const ss = pad2(total % 60);
  return `${hh}_${mm}_${ss}`;
}

// CAPTURE-OUTPUT 0.12 Part B items 1-2: wall-clock stamp is mandatory; optional media timecode joins as `<label>`.
export function formatVideoFrameName({ date = new Date(), timecodeSeconds = null, includeTimecode = true, ext = '.jpg', ordinal = 1 } = {}) {
  const label = includeTimecode ? formatMediaTimecodeLabel(timecodeSeconds) : '';
  return formatCaptureName({ kind: 'video_frame', ext, date, label, ordinal });
}

// Serializes cooperating same-origin contexts with navigator.locks when available and allocates
// distinct in-session ordinals (`name.ext`, `name (2).ext`, `name (3).ext`, ..).
export function createOrdinalAllocator({ lockName = 'fms-web-capture-ordinal', locks = globalThis.navigator?.locks } = {}) {
  const used = new Set();
  let tail = Promise.resolve();

  async function runSerialized(fn) {
    if (locks && typeof locks.request === 'function') {
      return locks.request(lockName, fn);
    }
    const next = tail.then(fn, fn);
    tail = next.catch((error) => log.info(`ordinal queue step failed (${error && error.name})`));
    return next;
  }

  return {
    async allocate(baseName, existsFn = null) {
      return runSerialized(async () => {
        for (let n = 1; n <= 9999; n += 1) {
          const candidate = withOrdinalSuffix(baseName, n);
          const key = candidate.toLowerCase();
          if (used.has(key)) continue;
          if (typeof existsFn === 'function' && await existsFn(candidate)) continue;
          used.add(key);
          return { name: candidate, ordinal: n };
        }
        throw new Error('ordinal-exhausted');
      });
    },
    has(name) {
      return used.has(String(name).toLowerCase());
    },
  };
}

function u32be(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function writeU32be(bytes, offset, value) {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function isPng(bytes) {
  return bytes && bytes.length >= 33 && PNG_SIG.every((b, idx) => bytes[idx] === b);
}

// Rule 16 (0.5 / 0.9): PNG `tIME` chunk immediately after `IHDR` storing the local wall-clock second.
export function insertPngTimeChunk(pngBytes, date = new Date()) {
  if (!isPng(pngBytes)) throw new Error('invalid-png');
  const d = date instanceof Date ? date : new Date(date);
  const data = new Uint8Array(7);
  const year = d.getFullYear();
  data[0] = (year >> 8) & 0xff;
  data[1] = year & 0xff;
  data[2] = d.getMonth() + 1;
  data[3] = d.getDate();
  data[4] = d.getHours();
  data[5] = d.getMinutes();
  data[6] = Math.min(59, Math.max(0, d.getSeconds()));

  const timeChunk = new Uint8Array(12 + 7);
  writeU32be(timeChunk, 0, 7);
  timeChunk[4] = 0x74; // t
  timeChunk[5] = 0x49; // I
  timeChunk[6] = 0x4d; // M
  timeChunk[7] = 0x45; // E
  timeChunk.set(data, 8);
  writeU32be(timeChunk, 15, crc32(timeChunk, 4, 15));

  const chunks = [pngBytes.slice(0, 8)];
  let pos = 8;
  let inserted = false;
  while (pos + 12 <= pngBytes.length) {
    const len = u32be(pngBytes, pos);
    const total = 12 + len;
    if (pos + total > pngBytes.length) break;
    const type = String.fromCharCode(pngBytes[pos + 4], pngBytes[pos + 5], pngBytes[pos + 6], pngBytes[pos + 7]);
    if (type !== 'tIME') {
      chunks.push(pngBytes.slice(pos, pos + total));
    }
    if (type === 'IHDR' && !inserted) {
      chunks.push(timeChunk);
      inserted = true;
    }
    pos += total;
    if (type === 'IEND') break;
  }
  const totalLen = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function readPngTimeChunk(pngBytes) {
  if (!isPng(pngBytes)) return null;
  let pos = 8;
  while (pos + 12 <= pngBytes.length) {
    const len = u32be(pngBytes, pos);
    const total = 12 + len;
    if (pos + total > pngBytes.length) break;
    const type = String.fromCharCode(pngBytes[pos + 4], pngBytes[pos + 5], pngBytes[pos + 6], pngBytes[pos + 7]);
    if (type === 'tIME' && len === 7) {
      const p = pos + 8;
      return {
        year: (pngBytes[p] << 8) | pngBytes[p + 1],
        month: pngBytes[p + 2],
        day: pngBytes[p + 3],
        hour: pngBytes[p + 4],
        minute: pngBytes[p + 5],
        second: pngBytes[p + 6],
      };
    }
    pos += total;
    if (type === 'IEND') break;
  }
  return null;
}

function detectEol(text) {
  if (text.includes('\r\n')) return '\r\n';
  if (text.includes('\r')) return '\r';
  return '\n';
}

// Rule 14: decode UTF-8 (with/without BOM) or UTF-16LE/BE (with BOM) and remember BOM + line endings.
export function decodeTextPreservingFormat(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  let encoding = 'utf-8';
  let bom = false;
  let slice = data;
  if (data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) {
    bom = true;
    slice = data.subarray(3);
  } else if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
    encoding = 'utf-16le';
    bom = true;
    slice = data.subarray(2);
  } else if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
    encoding = 'utf-16be';
    bom = true;
    slice = data.subarray(2);
  }
  let text;
  if (encoding === 'utf-16le') {
    text = new TextDecoder('utf-16le').decode(slice);
  } else if (encoding === 'utf-16be') {
    const even = slice.length - (slice.length % 2);
    const swapped = new Uint8Array(even);
    for (let i = 0; i < even; i += 2) {
      swapped[i] = slice[i + 1];
      swapped[i + 1] = slice[i];
    }
    text = new TextDecoder('utf-16le').decode(swapped);
  } else {
    text = new TextDecoder('utf-8').decode(slice);
  }
  const eol = detectEol(text);
  const normalized = text.replace(/\r\n/gu, '\n').replace(/\r/gu, '\n');
  return { text: normalized, format: Object.freeze({ encoding, bom, eol }) };
}

export function encodeNewTextCapture(text) {
  const lf = String(text ?? '').replace(/\r\n/gu, '\n').replace(/\r/gu, '\n');
  return new TextEncoder().encode(lf);
}

export function encodeRecognitionCapture(original, translation = '') {
  if (!translation) return { kind: 'ocr_text', bytes: encodeNewTextCapture(original) };
  const content = `=== TRANSLATION ===\n${translation.trimEnd()}\n\n=== ORIGINAL ===\n${original}`;
  return { kind: 'translation', bytes: encodeNewTextCapture(content) };
}

// Rules 8 & 14: preserve original encoding, BOM and line endings on in-place TXT/Markdown saves.
export function encodeTextPreservingFormat(text, format = { encoding: 'utf-8', bom: false, eol: '\n' }) {
  const lf = String(text ?? '').replace(/\r\n/gu, '\n').replace(/\r/gu, '\n');
  const eol = format?.eol || '\n';
  const rendered = eol === '\n' ? lf : lf.replace(/\n/gu, eol);
  const encoding = format?.encoding || 'utf-8';
  const bom = format?.bom === true;
  if (encoding === 'utf-16le' || encoding === 'utf-16be') {
    const units = new Uint8Array(rendered.length * 2 + (bom ? 2 : 0));
    let out = 0;
    if (bom) {
      units[0] = encoding === 'utf-16le' ? 0xff : 0xfe;
      units[1] = encoding === 'utf-16le' ? 0xfe : 0xff;
      out = 2;
    }
    for (let i = 0; i < rendered.length; i += 1) {
      const code = rendered.charCodeAt(i);
      if (encoding === 'utf-16le') {
        units[out] = code & 0xff;
        units[out + 1] = (code >> 8) & 0xff;
      } else {
        units[out] = (code >> 8) & 0xff;
        units[out + 1] = code & 0xff;
      }
      out += 2;
    }
    return units;
  }
  const payload = new TextEncoder().encode(rendered);
  if (!bom) return payload;
  const out = new Uint8Array(3 + payload.byteLength);
  out[0] = 0xef;
  out[1] = 0xbb;
  out[2] = 0xbf;
  out.set(payload, 3);
  return out;
}

// Amendment 0.10 item 2: single-file save picker with pre-filled suggested contract name.
export async function saveCaptureViaPicker({
  bytes,
  suggestedName,
  mime = 'application/octet-stream',
  ext = '.txt',
  description = 'File',
  win = globalThis.window,
}) {
  if (typeof win?.showSaveFilePicker !== 'function') {
    return { ok: false, unsupported: true };
  }
  try {
    const handle = await win.showSaveFilePicker({
      suggestedName,
      types: [{ description, accept: { [mime]: [normalizeKindExtension(ext)] } }],
    });
    const writable = await handle.createWritable({ keepExistingData: false });
    await writable.write(bytes);
    await writable.close();
    if (typeof handle.getFile === 'function') {
      const written = await handle.getFile();
      if (written.size !== bytes.byteLength) {
        throw new Error(`size ${written.size} of ${bytes.byteLength}`);
      }
    }
    return { ok: true, mode: 'picker', name: handle.name || suggestedName, bytes: bytes.byteLength };
  } catch (error) {
    if (error && error.name === 'AbortError') return { ok: false, cancelled: true };
    if (error && error.name === 'NotAllowedError') return { ok: false, denied: true };
    log.warn(`save picker failed (${error && (error.name || error.message)})`);
    return { ok: false, error: error?.name || error?.message || 'Error' };
  }
}

// Amendment 0.10 item 3: disclosed browser-managed download hand-off with distinct in-session ordinals.
export async function handoffCaptureViaDownload({
  bytes,
  suggestedName,
  mime = 'application/octet-stream',
  allocator = null,
  saveBytesFn = saveBytes,
}) {
  const allocated = allocator ? await allocator.allocate(suggestedName) : { name: suggestedName, ordinal: 1 };
  saveBytesFn(allocated.name, bytes, mime);
  return {
    ok: true,
    mode: 'download',
    suggestedName: allocated.name,
    ordinal: allocated.ordinal,
    requiresConfirmation: true,
  };
}

// Rules 8 & 14 + 0.11 Part A rule 3: confirmed in-place edit of an existing user-opened file handle.
export async function inPlaceSaveText({ fileHandle, text, originalFormat }) {
  if (!fileHandle || typeof fileHandle.createWritable !== 'function') {
    return { ok: false, unsupported: true };
  }
  const bytes = encodeTextPreservingFormat(text, originalFormat);
  try {
    const writable = await fileHandle.createWritable({ keepExistingData: false });
    await writable.write(bytes);
    await writable.close();
    if (typeof fileHandle.getFile === 'function') {
      const written = await fileHandle.getFile();
      if (written.size !== bytes.byteLength) {
        throw new Error(`size ${written.size} of ${bytes.byteLength}`);
      }
    }
    return { ok: true, mode: 'in-place', name: fileHandle.name || '', bytes: bytes.byteLength };
  } catch (error) {
    if (error && error.name === 'AbortError') return { ok: false, cancelled: true };
    if (error && error.name === 'NotAllowedError') return { ok: false, denied: true };
    log.warn(`in-place text save failed (${error && (error.name || error.message)})`);
    return { ok: false, error: error?.name || error?.message || 'Error' };
  }
}
