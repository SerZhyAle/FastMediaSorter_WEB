import { crc32 } from './capture-output.js';
import { existsEntry, findFreeName } from './local-move.js';
import { log } from './log.js';

// Pure-JS image encoders (BMP, TIFF), EXIF extraction/sanitization (Orientation=1, stale thumbnail
// strip, DateTimeOriginal), EXIF re-insertion into JPEG/PNG/WebP/TIFF (F095, F096 rule 16), and
// safe directory writes for edited/derived copies.

export const SUPPORTED_IMAGE_FORMATS = Object.freeze(['png', 'jpg', 'bmp', 'tiff', 'webp']);
export const WRITABLE_IMAGE_EXTENSIONS = Object.freeze(['png', 'jpg', 'jpeg', 'bmp', 'tif', 'tiff', 'webp']);
export const REFUSED_IMAGE_EXTENSIONS = Object.freeze(['gif', 'ico', 'wmf', 'emf', 'exif']);

// F081 (MEDIA-VIEWER 1.2 rules 8.1, 6): HEIC/HEIF/AVIF decoding is engine- and device-owned, so a
// decode failure on these names must disclose the format reason rather than the generic picture message.
export function isPlatformPhotoName(name) {
  return /\.(heic|heif|avif)$/iu.test(String(name || ''));
}

const TIFF_PIXEL_STORAGE_TAGS = new Set([
  0x0100, 0x0101, 0x0102, 0x0103, 0x0106, 0x0111, 0x0115,
  0x0116, 0x0117, 0x011c, 0x0142, 0x0143, 0x0144, 0x0145, 0x0152,
]);
const STALE_THUMBNAIL_TAGS = new Set([0x0201, 0x0202]);

const TYPE_SIZES = Object.freeze({ 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 });
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function u16(bytes, at, le = false) {
  if (at < 0 || at + 2 > bytes.length) return 0;
  return le ? bytes[at] | (bytes[at + 1] << 8) : (bytes[at] << 8) | bytes[at + 1];
}

function u32(bytes, at, le = false) {
  if (at < 0 || at + 4 > bytes.length) return 0;
  return le
    ? (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0
    : ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

function putU16le(out, at, v) {
  out[at] = v & 0xff;
  out[at + 1] = (v >> 8) & 0xff;
}

function putU32le(out, at, v) {
  out[at] = v & 0xff;
  out[at + 1] = (v >> 8) & 0xff;
  out[at + 2] = (v >> 16) & 0xff;
  out[at + 3] = (v >>> 24) & 0xff;
}

function putU32be(out, at, v) {
  out[at] = (v >>> 24) & 0xff;
  out[at + 1] = (v >> 16) & 0xff;
  out[at + 2] = (v >> 8) & 0xff;
  out[at + 3] = v & 0xff;
}

function ascii(bytes, from, len) {
  if (!bytes || from < 0 || from + len > bytes.length) return '';
  let out = '';
  for (let i = 0; i < len; i += 1) out += String.fromCharCode(bytes[from + i]);
  return out;
}

function pad2(n) {
  return String(Math.trunc(n)).padStart(2, '0');
}

export function formatExifDateTime(date = new Date()) {
  if (typeof date === 'string') return date;
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}:${pad2(d.getMonth() + 1)}:${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

// Derived name matching FMS_A ImageEditorFileNamer: `<base>_<suffix>-<yyMMdd-HHmm>.<ext>`.
export function derivedImageName(originalName, suffix = 'edit', ext = 'png', date = new Date()) {
  const cleanName = String(originalName || 'image.png');
  const dot = cleanName.lastIndexOf('.');
  const stem = dot > 0 ? cleanName.slice(0, dot) : cleanName;
  const d = date instanceof Date ? date : new Date(date);
  const stamp = `${pad2(d.getFullYear() % 100)}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
  const normalizedExt = String(ext || 'png').replace(/^\./u, '').toLowerCase();
  const finalExt = normalizedExt === 'jpeg' ? 'jpg' : normalizedExt;
  return `${stem}_${suffix}-${stamp}.${finalExt}`;
}

// Header-only multi-page TIFF check: reads IFD0 entry count and checks non-zero next-IFD pointer.
export function isMultiPageTiff(bytes) {
  if (!bytes || bytes.length < 10) return false;
  const order = ascii(bytes, 0, 2);
  if (order !== 'II' && order !== 'MM') return false;
  const le = order === 'II';
  if (u16(bytes, 2, le) !== 42) return false;
  const ifd0Offset = u32(bytes, 4, le);
  if (ifd0Offset < 8 || ifd0Offset + 2 > bytes.length) return false;
  const count = u16(bytes, ifd0Offset, le);
  const nextPos = ifd0Offset + 2 + count * 12;
  if (nextPos + 4 > bytes.length) return false;
  const nextIfdOffset = u32(bytes, nextPos, le);
  return nextIfdOffset >= 8 && nextIfdOffset + 2 <= bytes.length;
}

// Header-only multi-frame/animated check for APNG (acTL), WebP (VP8X anim flag), GIF, and multi-page TIFF.
export function isMultiFrameImageBytes(bytes) {
  if (!bytes || bytes.length < 8) return false;
  if (ascii(bytes, 0, 4) === 'GIF8') return true;
  if (bytes.length >= 33 && PNG_SIG.every((b, idx) => bytes[idx] === b)) {
    let pos = 8;
    while (pos + 12 <= bytes.length) {
      const len = u32(bytes, pos, false);
      const type = ascii(bytes, pos + 4, 4);
      if (pos + 12 + len > bytes.length) break;
      if (type === 'acTL' && len >= 4 && u32(bytes, pos + 8, false) > 1) return true;
      pos += 12 + len;
      if (type === 'IEND') break;
    }
    return false;
  }
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    let pos = 12;
    while (pos + 8 <= bytes.length) {
      const id = ascii(bytes, pos, 4);
      const len = u32(bytes, pos + 4, true);
      if (pos + 8 + len > bytes.length) break;
      if (id === 'VP8X' && len >= 1 && (bytes[pos + 8] & 0x02) !== 0) return true;
      pos += 8 + len + (len % 2);
    }
    return false;
  }
  return isMultiPageTiff(bytes);
}

export function probeCanvasWebpSupport(doc = globalThis.document) {
  if (!doc || typeof doc.createElement !== 'function') return false;
  try {
    const canvas = doc.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const url = canvas.toDataURL('image/webp');
    return typeof url === 'string' && url.startsWith('data:image/webp');
  } catch (error) {
    log.info(`canvas WebP probe unavailable (${error && error.name})`);
    return false;
  }
}

export function inspectImageReplaceability({
  fileName = '',
  bytes = null,
  canWriteDirectory = false,
  insideArchive = false,
  webpSupported = true,
} = {}) {
  if (insideArchive) return { allowed: false, format: null, reason: 'InsideArchive' };
  const clean = String(fileName || '');
  const dot = clean.lastIndexOf('.');
  const rawExt = dot > 0 ? clean.slice(dot + 1).toLowerCase() : '';
  if (!WRITABLE_IMAGE_EXTENSIONS.includes(rawExt)) {
    return { allowed: false, format: null, reason: 'FormatNotWritable' };
  }
  const format = rawExt === 'jpeg' ? 'jpg' : rawExt === 'tif' ? 'tiff' : rawExt;
  if (bytes && isMultiFrameImageBytes(bytes)) {
    return { allowed: false, format, reason: 'MultiFrame' };
  }
  if (format === 'webp' && !webpSupported) {
    return { allowed: false, format, reason: 'WebpEncodeUnsupported' };
  }
  if (!canWriteDirectory) {
    return { allowed: false, format, reason: 'ReadOnlyAttribute' };
  }
  return { allowed: true, format, reason: null };
}

export function mimeForImageFormat(ext) {
  const clean = String(ext || 'png').replace(/^\./u, '').toLowerCase();
  if (clean === 'jpg' || clean === 'jpeg') return 'image/jpeg';
  if (clean === 'bmp') return 'image/bmp';
  if (clean === 'tif' || clean === 'tiff') return 'image/tiff';
  if (clean === 'webp') return 'image/webp';
  return 'image/png';
}

// Pure-JS BMP encoder: 24-bit BGR when opaque, 32-bit BGRA when alpha < 255.
export function encodeBmp(rgba, width, height) {
  const w = Math.max(1, width | 0);
  const h = Math.max(1, height | 0);
  let hasAlpha = false;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] < 255) { hasAlpha = true; break; }
  }
  const bpp = hasAlpha ? 32 : 24;
  const rowBytes = hasAlpha ? w * 4 : ((w * 3 + 3) & ~3);
  const imageSize = rowBytes * h;
  const headerSize = 54;
  const fileSize = headerSize + imageSize;
  const out = new Uint8Array(fileSize);

  out[0] = 0x42; // B
  out[1] = 0x4d; // M
  putU32le(out, 2, fileSize);
  putU32le(out, 10, headerSize);
  putU32le(out, 14, 40); // BITMAPINFOHEADER
  putU32le(out, 18, w);
  putU32le(out, 22, h);
  putU16le(out, 26, 1); // planes
  putU16le(out, 28, bpp);
  putU32le(out, 30, 0); // BI_RGB
  putU32le(out, 34, imageSize);
  putU32le(out, 38, 2835);
  putU32le(out, 42, 2835);

  for (let y = 0; y < h; y += 1) {
    const srcRow = (h - 1 - y) * w * 4;
    let dst = headerSize + y * rowBytes;
    for (let x = 0; x < w; x += 1) {
      const s = srcRow + x * 4;
      out[dst] = rgba[s + 2];
      out[dst + 1] = rgba[s + 1];
      out[dst + 2] = rgba[s];
      if (hasAlpha) {
        out[dst + 3] = rgba[s + 3];
        dst += 4;
      } else {
        dst += 3;
      }
    }
  }
  return out;
}

function readRawIfdEntries(bytes, ifdOffset, le) {
  if (ifdOffset < 8 || ifdOffset + 2 > bytes.length) return [];
  const count = u16(bytes, ifdOffset, le);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const pos = ifdOffset + 2 + i * 12;
    if (pos + 12 > bytes.length) break;
    const tag = u16(bytes, pos, le);
    const type = u16(bytes, pos + 2, le);
    const numValues = u32(bytes, pos + 4, le);
    const elemSize = TYPE_SIZES[type];
    if (!elemSize || numValues === 0) continue;
    const totalSize = elemSize * numValues;
    const valOffset = totalSize <= 4 ? pos + 8 : u32(bytes, pos + 8, le);
    if (valOffset + totalSize > bytes.length) continue;
    const raw = bytes.slice(valOffset, valOffset + totalSize);
    out.push({ tag, type, numValues, elemSize, raw });
  }
  return out;
}

function convertEndianValues(entry, srcLe) {
  if (!srcLe) {
    const buf = new Uint8Array(entry.raw.length);
    if (entry.elemSize === 2) {
      for (let i = 0; i < entry.numValues; i += 1) {
        putU16le(buf, i * 2, u16(entry.raw, i * 2, false));
      }
      return buf;
    }
    if (entry.elemSize === 4) {
      for (let i = 0; i < entry.numValues; i += 1) {
        putU32le(buf, i * 4, u32(entry.raw, i * 4, false));
      }
      return buf;
    }
    if (entry.elemSize === 8) {
      for (let i = 0; i < entry.numValues * 2; i += 1) {
        putU32le(buf, i * 4, u32(entry.raw, i * 4, false));
      }
      return buf;
    }
  }
  return entry.raw;
}

function asciiTagBytes(text) {
  const clean = `${String(text)}\0`;
  return new TextEncoder().encode(clean);
}

function shortTagEntry(tag, values) {
  const raw = new Uint8Array(values.length * 2);
  values.forEach((v, idx) => putU16le(raw, idx * 2, v));
  return { tag, type: 3, numValues: values.length, elemSize: 2, raw };
}

function longTagEntry(tag, values) {
  const raw = new Uint8Array(values.length * 4);
  values.forEach((v, idx) => putU32le(raw, idx * 4, v));
  return { tag, type: 4, numValues: values.length, elemSize: 4, raw };
}

function asciiTagEntry(tag, text) {
  const raw = asciiTagBytes(text);
  return { tag, type: 2, numValues: raw.length, elemSize: 1, raw };
}

function byteTagEntry(tag, values) {
  const raw = new Uint8Array(values);
  return { tag, type: 1, numValues: raw.length, elemSize: 1, raw };
}

function rationalTagEntry(tag, pairs) {
  const raw = new Uint8Array(pairs.length * 8);
  pairs.forEach(([num, den], idx) => {
    putU32le(raw, idx * 8, num >>> 0);
    putU32le(raw, idx * 8 + 4, den >>> 0);
  });
  return { tag, type: 5, numValues: pairs.length, elemSize: 8, raw };
}

export const GPS_DEFAULT_POLICY = Object.freeze({
  maxAgeMs: 60000,
  timeoutMs: 8000,
  maxAccuracyMeters: 500,
});

// CAPTURE-OUTPUT 0.11 Part B item 2: validate GPS fix bounds, freshness and accuracy.
export function validateGpsFix(fix, policy = GPS_DEFAULT_POLICY, nowMs = Date.now()) {
  if (!fix || typeof fix !== 'object') return { ok: false, reason: 'invalid' };
  const lat = Number(fix.latitude);
  const lon = Number(fix.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return { ok: false, reason: 'invalid' };
  }
  const maxAgeMs = Number(policy?.maxAgeMs);
  if (fix.timestamp !== null && fix.timestamp !== undefined) {
    const ts = Number(fix.timestamp);
    if (!Number.isFinite(ts) || (Number.isFinite(maxAgeMs) && maxAgeMs >= 0 && (nowMs - ts) > maxAgeMs)) {
      return { ok: false, reason: 'stale' };
    }
  }
  const maxAcc = Number(policy?.maxAccuracyMeters);
  if (fix.accuracy !== null && fix.accuracy !== undefined) {
    const acc = Number(fix.accuracy);
    if (!Number.isFinite(acc) || acc < 0 || (Number.isFinite(maxAcc) && maxAcc > 0 && acc > maxAcc)) {
      return { ok: false, reason: 'inaccurate' };
    }
  }
  return {
    ok: true,
    fix: {
      latitude: lat,
      longitude: lon,
      altitude: Number.isFinite(Number(fix.altitude)) && fix.altitude !== null ? Number(fix.altitude) : null,
      timestamp: Number.isFinite(Number(fix.timestamp)) && fix.timestamp !== null ? Number(fix.timestamp) : null,
      accuracy: Number.isFinite(Number(fix.accuracy)) && fix.accuracy !== null ? Number(fix.accuracy) : null,
    },
  };
}

function toDmsRationals(absDecimal) {
  const deg = Math.floor(absDecimal);
  const minFloat = (absDecimal - deg) * 60;
  let min = Math.floor(minFloat);
  let secScaled = Math.round((minFloat - min) * 60 * 10000);
  if (secScaled >= 600000) {
    secScaled -= 600000;
    min += 1;
  }
  const finalDeg = min >= 60 ? deg + 1 : deg;
  const finalMin = min >= 60 ? min - 60 : min;
  return [[finalDeg, 1], [finalMin, 1], [secScaled, 10000]];
}

function serializeIfdBlock(entries, startOffset, nextIfdOffset = 0) {
  const sorted = [...entries].sort((a, b) => a.tag - b.tag);
  const tableSize = 2 + sorted.length * 12 + 4;
  let dataCursor = startOffset + tableSize;
  const extraChunks = [];
  const table = new Uint8Array(tableSize);
  putU16le(table, 0, sorted.length);
  sorted.forEach((entry, idx) => {
    const pos = 2 + idx * 12;
    putU16le(table, pos, entry.tag);
    putU16le(table, pos + 2, entry.type);
    putU32le(table, pos + 4, entry.numValues);
    if (entry.raw.length <= 4) {
      table.set(entry.raw, pos + 8);
    } else {
      putU32le(table, pos + 8, dataCursor);
      extraChunks.push(entry.raw);
      const paddedLen = entry.raw.length + (entry.raw.length % 2);
      if (paddedLen > entry.raw.length) extraChunks.push(new Uint8Array(1));
      dataCursor += paddedLen;
    }
  });
  putU32le(table, 2 + sorted.length * 12, nextIfdOffset);
  const totalBytes = dataCursor - startOffset;
  const out = new Uint8Array(totalBytes);
  out.set(table, 0);
  let off = tableSize;
  for (const chunk of extraChunks) {
    out.set(chunk, off);
    off += chunk.length;
  }
  return out;
}

function parseExifStructure(tiffBytes) {
  if (!tiffBytes || tiffBytes.length < 8) return null;
  const order = ascii(tiffBytes, 0, 2);
  if (order !== 'II' && order !== 'MM') return null;
  const le = order === 'II';
  if (u16(tiffBytes, 2, le) !== 42) return null;
  const ifd0Offset = u32(tiffBytes, 4, le);
  const rawIfd0 = readRawIfdEntries(tiffBytes, ifd0Offset, le);

  let exifSub = [];
  let gpsSub = [];
  const ifd0 = [];
  for (const entry of rawIfd0) {
    if (entry.tag === 0x8769 && entry.raw.length >= 4) {
      const ptr = u32(entry.raw, 0, le);
      exifSub = readRawIfdEntries(tiffBytes, ptr, le).map((e) => ({ ...e, raw: convertEndianValues(e, le) }));
    } else if (entry.tag === 0x8825 && entry.raw.length >= 4) {
      const ptr = u32(entry.raw, 0, le);
      gpsSub = readRawIfdEntries(tiffBytes, ptr, le).map((e) => ({ ...e, raw: convertEndianValues(e, le) }));
    } else if (entry.tag !== 0xa005) {
      ifd0.push({ ...entry, raw: convertEndianValues(entry, le) });
    }
  }
  return { ifd0, exifSub, gpsSub };
}

function upsertTag(list, entry) {
  const idx = list.findIndex((item) => item.tag === entry.tag);
  if (idx >= 0) list[idx] = entry;
  else list.push(entry);
}

function buildTiffFromLists({ ifd0, exifSub = [], gpsSub = [], pixelData = null }) {
  const cleanIfd0 = ifd0.filter((e) => e.tag !== 0x8769 && e.tag !== 0x8825);
  const exifEntries = [...exifSub];
  const gpsEntries = [...gpsSub];

  if (exifEntries.length > 0) upsertTag(cleanIfd0, longTagEntry(0x8769, [0]));
  if (gpsEntries.length > 0) upsertTag(cleanIfd0, longTagEntry(0x8825, [0]));

  const placeholder0 = serializeIfdBlock(cleanIfd0, 8, 0);
  let cursor = 8 + placeholder0.length;
  let exifOffset = 0;
  let exifBlock = new Uint8Array(0);
  if (exifEntries.length > 0) {
    exifOffset = cursor;
    exifBlock = serializeIfdBlock(exifEntries, exifOffset, 0);
    cursor += exifBlock.length;
    upsertTag(cleanIfd0, longTagEntry(0x8769, [exifOffset]));
  }
  let gpsOffset = 0;
  let gpsBlock = new Uint8Array(0);
  if (gpsEntries.length > 0) {
    gpsOffset = cursor;
    gpsBlock = serializeIfdBlock(gpsEntries, gpsOffset, 0);
    cursor += gpsBlock.length;
    upsertTag(cleanIfd0, longTagEntry(0x8825, [gpsOffset]));
  }
  if (pixelData) {
    upsertTag(cleanIfd0, longTagEntry(0x0111, [cursor]));
  }
  const finalIfd0 = serializeIfdBlock(cleanIfd0, 8, 0);
  const totalSize = cursor + (pixelData ? pixelData.length : 0);
  const out = new Uint8Array(totalSize);
  out[0] = 0x49;
  out[1] = 0x49;
  putU16le(out, 2, 42);
  putU32le(out, 4, 8);
  out.set(finalIfd0, 8);
  if (exifBlock.length) out.set(exifBlock, exifOffset);
  if (gpsBlock.length) out.set(gpsBlock, gpsOffset);
  if (pixelData) out.set(pixelData, cursor);
  return out;
}

// Rebuilds donor EXIF in canonical little-endian TIFF with thumbnail stripped, pixel dims updated,
// and Orientation removed when pixels are upright (IMAGE-EDITOR rule 5).
export function sanitizeExifTiff(
  tiffBytes,
  {
    orientationPolicy = 'PixelsAreUpright',
    orientation = null,
    width = null,
    height = null,
    dateTimeOriginal = null,
  } = {},
) {
  try {
    const parsed = parseExifStructure(tiffBytes);
    if (!parsed) {
      if (tiffBytes && tiffBytes.length > 0) log.warn('skipped corrupt donor EXIF metadata');
      return dateTimeOriginal ? buildMinimalExifTiff(dateTimeOriginal, { width, height }) : null;
    }
    const ifd0 = parsed.ifd0.filter((e) => !TIFF_PIXEL_STORAGE_TAGS.has(e.tag) && !STALE_THUMBNAIL_TAGS.has(e.tag));
    const exifSub = parsed.exifSub.filter((e) => !STALE_THUMBNAIL_TAGS.has(e.tag));
    const gpsSub = parsed.gpsSub;

    if (orientationPolicy === 'PixelsAreUpright') {
      const cleanedIfd0 = ifd0.filter((e) => e.tag !== 0x0112);
      ifd0.length = 0;
      ifd0.push(...cleanedIfd0);
    } else if (orientationPolicy !== 'PixelsAreRaw' && Number.isInteger(orientation) && orientation >= 1 && orientation <= 8) {
      upsertTag(ifd0, shortTagEntry(0x0112, [orientation]));
    }

    if (Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0) {
      upsertTag(exifSub, longTagEntry(0xa002, [width]));
      upsertTag(exifSub, longTagEntry(0xa003, [height]));
    }
    if (dateTimeOriginal) {
      const dt = formatExifDateTime(dateTimeOriginal);
      upsertTag(ifd0, asciiTagEntry(0x0132, dt));
      upsertTag(exifSub, asciiTagEntry(0x9003, dt));
      upsertTag(exifSub, asciiTagEntry(0x9004, dt));
    }
    if (ifd0.length === 0 && exifSub.length === 0 && gpsSub.length === 0) return null;
    return buildTiffFromLists({ ifd0, exifSub, gpsSub });
  } catch (error) {
    log.warn(`skipped corrupt donor EXIF metadata (${error && error.name})`);
    return dateTimeOriginal ? buildMinimalExifTiff(dateTimeOriginal, { width, height }) : null;
  }
}

// Minimal TIFF EXIF block carrying DateTimeOriginal for rule 16 JPEG blank drawings.
export function buildMinimalExifTiff(date = new Date(), { width = null, height = null } = {}) {
  const dt = formatExifDateTime(date);
  const ifd0 = [
    asciiTagEntry(0x0132, dt),
  ];
  const exifSub = [
    asciiTagEntry(0x9003, dt),
    asciiTagEntry(0x9004, dt),
  ];
  if (Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0) {
    upsertTag(exifSub, longTagEntry(0xa002, [width]));
    upsertTag(exifSub, longTagEntry(0xa003, [height]));
  }
  return buildTiffFromLists({ ifd0, exifSub });
}

// CAPTURE-OUTPUT 0.11 Part B: canonical EXIF TIFF with DateTimeOriginal and optional GPS sub-IFD (0x8825).
export function buildExifWithGps({ date = new Date(), gps = null, orientation = 1 } = {}) {
  const dt = formatExifDateTime(date);
  const ifd0 = [
    shortTagEntry(0x0112, [orientation]),
    asciiTagEntry(0x0132, dt),
  ];
  const exifSub = [
    asciiTagEntry(0x9003, dt),
    asciiTagEntry(0x9004, dt),
  ];
  let gpsSub = [];
  if (gps && Number.isFinite(gps.latitude) && Number.isFinite(gps.longitude)) {
    const latRef = gps.latitude < 0 ? 'S' : 'N';
    const lonRef = gps.longitude < 0 ? 'W' : 'E';
    gpsSub = [
      byteTagEntry(0x0000, [2, 2, 0, 0]),
      asciiTagEntry(0x0001, latRef),
      rationalTagEntry(0x0002, toDmsRationals(Math.abs(gps.latitude))),
      asciiTagEntry(0x0003, lonRef),
      rationalTagEntry(0x0004, toDmsRationals(Math.abs(gps.longitude))),
    ];
    if (gps.altitude !== null && gps.altitude !== undefined && Number.isFinite(Number(gps.altitude))) {
      const alt = Number(gps.altitude);
      gpsSub.push(byteTagEntry(0x0005, [alt < 0 ? 1 : 0]));
      gpsSub.push(rationalTagEntry(0x0006, [[Math.round(Math.abs(alt) * 100), 100]]));
    }
    if (gps.timestamp !== null && gps.timestamp !== undefined && Number.isFinite(Number(gps.timestamp))) {
      const gDate = new Date(Number(gps.timestamp));
      gpsSub.push(rationalTagEntry(0x0007, [
        [gDate.getUTCHours(), 1],
        [gDate.getUTCMinutes(), 1],
        [gDate.getUTCSeconds(), 1],
      ]));
      const dateStamp = `${gDate.getUTCFullYear()}:${pad2(gDate.getUTCMonth() + 1)}:${pad2(gDate.getUTCDate())}`;
      gpsSub.push(asciiTagEntry(0x001d, dateStamp));
    }
  }
  return buildTiffFromLists({ ifd0, exifSub, gpsSub });
}

export function stripGpsFromExifTiff(tiffBytes) {
  const parsed = parseExifStructure(tiffBytes);
  if (!parsed) return null;
  return buildTiffFromLists({ ifd0: parsed.ifd0, exifSub: parsed.exifSub, gpsSub: [] });
}

export function hasGpsIfd(bytes) {
  const tiff = extractDonorExifTiff(bytes);
  if (!tiff) return false;
  const parsed = parseExifStructure(tiff);
  return Boolean(parsed && parsed.gpsSub && parsed.gpsSub.length > 0);
}

// Pure-JS little-endian uncompressed RGBA Baseline TIFF encoder with optional sanitized EXIF tags.
export function encodeTiff(rgba, width, height, { exifTiffBytes = null } = {}) {
  const w = Math.max(1, width | 0);
  const h = Math.max(1, height | 0);
  const pixelData = rgba instanceof Uint8Array ? rgba : new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  const imageTags = [
    longTagEntry(0x0100, [w]),
    longTagEntry(0x0101, [h]),
    shortTagEntry(0x0102, [8, 8, 8, 8]),
    shortTagEntry(0x0103, [1]),
    shortTagEntry(0x0106, [2]),
    longTagEntry(0x0111, [0]),
    shortTagEntry(0x0115, [4]),
    longTagEntry(0x0116, [h]),
    longTagEntry(0x0117, [pixelData.byteLength]),
    shortTagEntry(0x0152, [2]),
  ];
  let exifSub = [];
  let gpsSub = [];
  if (exifTiffBytes) {
    const parsed = parseExifStructure(exifTiffBytes);
    if (parsed) {
      for (const entry of parsed.ifd0) {
        if (!TIFF_PIXEL_STORAGE_TAGS.has(entry.tag) && !STALE_THUMBNAIL_TAGS.has(entry.tag)) {
          imageTags.push(entry);
        }
      }
      exifSub = [...parsed.exifSub];
      gpsSub = [...parsed.gpsSub];
    }
  }
  upsertTag(exifSub, longTagEntry(0xa002, [w]));
  upsertTag(exifSub, longTagEntry(0xa003, [h]));
  return buildTiffFromLists({ ifd0: imageTags, exifSub, gpsSub, pixelData });
}

export function extractDonorExifTiff(bytes) {
  if (!bytes || bytes.length < 10) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let pos = 2;
    while (pos + 4 <= bytes.length) {
      if (bytes[pos] !== 0xff) break;
      while (pos < bytes.length && bytes[pos] === 0xff) pos += 1;
      if (pos >= bytes.length) break;
      const marker = bytes[pos];
      pos += 1;
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x00) continue;
      if (marker === 0xda) break;
      if (pos + 2 > bytes.length) break;
      const segLen = u16(bytes, pos, false);
      if (segLen < 2 || pos + segLen > bytes.length) break;
      if (marker === 0xe1 && ascii(bytes, pos + 2, 6) === 'Exif\0\0') {
        return bytes.slice(pos + 8, pos + segLen);
      }
      pos += segLen;
    }
    return null;
  }
  if (bytes.length >= 33 && PNG_SIG.every((b, idx) => bytes[idx] === b)) {
    let pos = 8;
    while (pos + 12 <= bytes.length) {
      const len = u32(bytes, pos, false);
      const type = ascii(bytes, pos + 4, 4);
      if (pos + 12 + len > bytes.length) break;
      if (type === 'eXIf') return bytes.slice(pos + 8, pos + 8 + len);
      pos += 12 + len;
      if (type === 'IEND') break;
    }
    return null;
  }
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    let pos = 12;
    while (pos + 8 <= bytes.length) {
      const id = ascii(bytes, pos, 4);
      const len = u32(bytes, pos + 4, true);
      if (pos + 8 + len > bytes.length) break;
      if (id === 'EXIF') {
        const start = ascii(bytes, pos + 8, 6) === 'Exif\0\0' ? pos + 14 : pos + 8;
        return bytes.slice(start, pos + 8 + len);
      }
      pos += 8 + len + (len % 2);
    }
    return null;
  }
  const order = ascii(bytes, 0, 2);
  if ((order === 'II' || order === 'MM') && u16(bytes, 2, order === 'II') === 42) {
    return bytes.slice();
  }
  return null;
}

export function injectExifIntoJpeg(jpegBytes, tiffBytes) {
  if (!jpegBytes || jpegBytes.length < 4 || jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8 || !tiffBytes?.length) {
    return jpegBytes;
  }
  const segPayloadLen = 2 + 6 + tiffBytes.length;
  if (segPayloadLen > 0xffff) {
    log.warn('EXIF segment exceeds JPEG APP1 limit');
    return jpegBytes;
  }
  const app1 = new Uint8Array(2 + segPayloadLen);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1[2] = (segPayloadLen >> 8) & 0xff;
  app1[3] = segPayloadLen & 0xff;
  app1[4] = 0x45; app1[5] = 0x78; app1[6] = 0x69; app1[7] = 0x66; app1[8] = 0; app1[9] = 0;
  app1.set(tiffBytes, 10);

  const parts = [jpegBytes.slice(0, 2)];
  let pos = 2;
  let inserted = false;
  while (pos + 2 <= jpegBytes.length) {
    if (jpegBytes[pos] !== 0xff) {
      if (!inserted) { parts.push(app1); inserted = true; }
      parts.push(jpegBytes.slice(pos));
      break;
    }
    let mPos = pos + 1;
    while (mPos < jpegBytes.length && jpegBytes[mPos] === 0xff) mPos += 1;
    if (mPos >= jpegBytes.length) { parts.push(jpegBytes.slice(pos)); break; }
    const marker = jpegBytes[mPos];
    if (marker === 0xda || marker === 0xd9) {
      if (!inserted) { parts.push(app1); inserted = true; }
      parts.push(jpegBytes.slice(pos));
      break;
    }
    if (marker === 0x00 || marker === 0xd8) {
      parts.push(jpegBytes.slice(pos, mPos + 1));
      pos = mPos + 1;
      continue;
    }
    if (mPos + 3 > jpegBytes.length) {
      if (!inserted) { parts.push(app1); inserted = true; }
      parts.push(jpegBytes.slice(pos));
      break;
    }
    const segLen = u16(jpegBytes, mPos + 1, false);
    const segEnd = mPos + 1 + segLen;
    if (segLen < 2 || segEnd > jpegBytes.length) {
      if (!inserted) { parts.push(app1); inserted = true; }
      parts.push(jpegBytes.slice(pos));
      break;
    }
    const isOldExif = marker === 0xe1 && ascii(jpegBytes, mPos + 3, 6) === 'Exif\0\0';
    if (!isOldExif) {
      parts.push(jpegBytes.slice(pos, segEnd));
    }
    if (!inserted && marker === 0xe0) {
      parts.push(app1);
      inserted = true;
    }
    pos = segEnd;
  }
  if (!inserted) parts.push(app1);
  const total = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
}

export function injectExifIntoPng(pngBytes, tiffBytes) {
  if (!pngBytes || pngBytes.length < 33 || !PNG_SIG.every((b, idx) => pngBytes[idx] === b) || !tiffBytes?.length) {
    return pngBytes;
  }
  const chunk = new Uint8Array(12 + tiffBytes.length);
  putU32be(chunk, 0, tiffBytes.length);
  chunk[4] = 0x65; chunk[5] = 0x58; chunk[6] = 0x49; chunk[7] = 0x66; // eXIf
  chunk.set(tiffBytes, 8);
  putU32be(chunk, 8 + tiffBytes.length, crc32(chunk, 4, 8 + tiffBytes.length));

  const parts = [pngBytes.slice(0, 8)];
  let pos = 8;
  let inserted = false;
  while (pos + 12 <= pngBytes.length) {
    const len = u32(pngBytes, pos, false);
    const total = 12 + len;
    if (pos + total > pngBytes.length) break;
    const type = ascii(pngBytes, pos + 4, 4);
    if (type !== 'eXIf') parts.push(pngBytes.slice(pos, pos + total));
    if (type === 'IHDR' && !inserted) {
      parts.push(chunk);
      inserted = true;
    }
    pos += total;
    if (type === 'IEND') break;
  }
  const size = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(size);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
}

function webpDimsFromChunk(id, data) {
  if (id === 'VP8X' && data.length >= 10) {
    const w = (data[4] | (data[5] << 8) | (data[6] << 16)) + 1;
    const h = (data[7] | (data[8] << 8) | (data[9] << 16)) + 1;
    return { w, h, flags: data[0] };
  }
  if (id === 'VP8 ' && data.length >= 10 && data[3] === 0x9d && data[4] === 0x01 && data[5] === 0x2a) {
    return { w: u16(data, 6, true) & 0x3fff, h: u16(data, 8, true) & 0x3fff, flags: 0 };
  }
  if (id === 'VP8L' && data.length >= 5 && data[0] === 0x2f) {
    const packed = u32(data, 1, true);
    return { w: (packed & 0x3fff) + 1, h: ((packed >> 14) & 0x3fff) + 1, flags: 0x10 };
  }
  return null;
}

function makeRiffChunk(id, payload) {
  const pad = payload.length % 2;
  const out = new Uint8Array(8 + payload.length + pad);
  for (let i = 0; i < 4; i += 1) out[i] = id.charCodeAt(i);
  putU32le(out, 4, payload.length);
  out.set(payload, 8);
  return out;
}

export function injectExifIntoWebp(webpBytes, tiffBytes) {
  if (!webpBytes || webpBytes.length < 12 || ascii(webpBytes, 0, 4) !== 'RIFF' || ascii(webpBytes, 8, 4) !== 'WEBP' || !tiffBytes?.length) {
    return webpBytes;
  }
  const chunks = [];
  let dims = null;
  let hasVp8x = false;
  let pos = 12;
  while (pos + 8 <= webpBytes.length) {
    const id = ascii(webpBytes, pos, 4);
    const len = u32(webpBytes, pos + 4, true);
    if (pos + 8 + len > webpBytes.length) break;
    const payload = webpBytes.slice(pos + 8, pos + 8 + len);
    if (id !== 'EXIF') {
      if (id === 'VP8X') hasVp8x = true;
      dims ??= webpDimsFromChunk(id, payload);
      chunks.push({ id, payload });
    }
    pos += 8 + len + (len % 2);
  }
  if (!dims) return webpBytes;
  if (hasVp8x) {
    chunks[0].payload[0] |= 0x08;
  } else {
    const vp8x = new Uint8Array(10);
    vp8x[0] = (dims.flags || 0) | 0x08;
    const wm1 = dims.w - 1;
    const hm1 = dims.h - 1;
    vp8x[4] = wm1 & 0xff; vp8x[5] = (wm1 >> 8) & 0xff; vp8x[6] = (wm1 >> 16) & 0xff;
    vp8x[7] = hm1 & 0xff; vp8x[8] = (hm1 >> 8) & 0xff; vp8x[9] = (hm1 >> 16) & 0xff;
    chunks.unshift({ id: 'VP8X', payload: vp8x });
  }
  const exifPayload = new Uint8Array(6 + tiffBytes.length);
  exifPayload[0] = 0x45; exifPayload[1] = 0x78; exifPayload[2] = 0x69; exifPayload[3] = 0x66;
  exifPayload.set(tiffBytes, 6);
  chunks.push({ id: 'EXIF', payload: exifPayload });

  const encoded = chunks.map((c) => makeRiffChunk(c.id, c.payload));
  const bodySize = 4 + encoded.reduce((s, c) => s + c.byteLength, 0);
  const out = new Uint8Array(8 + bodySize);
  out[0] = 0x52; out[1] = 0x49; out[2] = 0x46; out[3] = 0x46; // RIFF
  putU32le(out, 4, bodySize);
  out[8] = 0x57; out[9] = 0x45; out[10] = 0x42; out[11] = 0x50; // WEBP
  let off = 12;
  for (const c of encoded) { out.set(c, off); off += c.byteLength; }
  return out;
}

function siblingMarkerName(filename, marker, id = '') {
  const clean = String(filename || 'image.png');
  const dot = clean.lastIndexOf('.');
  const stem = dot > 0 ? clean.slice(0, dot) : clean;
  const ext = dot > 0 ? clean.slice(dot) : '';
  const suffix = id ? `${marker}-${id}` : marker;
  return `${stem}${suffix}${ext}`;
}

export function tempImageSiblingName(filename, id = '') {
  return siblingMarkerName(filename, '.fms-tmp', id);
}

export function backupImageSiblingName(filename, id = '') {
  return siblingMarkerName(filename, '.fms-bak', id);
}

async function pickFreeSiblingName(directory, candidate) {
  if (!(await existsEntry(directory, candidate))) return candidate;
  return findFreeName(candidate, (n) => existsEntry(directory, n));
}

async function writeVerifiedNewFile(directory, name, bytes) {
  const handle = await directory.getFileHandle(name, { create: true });
  const writable = await handle.createWritable({ keepExistingData: false });
  await writable.write(bytes);
  await writable.close();
  const written = await handle.getFile();
  if (written.size !== bytes.byteLength) {
    throw new Error(`size ${written.size} of ${bytes.byteLength}`);
  }
  return { handle, file: written };
}

export async function writeImageToDirectory({ directory, filename, bytes, overwrite = false }) {
  if (!directory || typeof directory.getFileHandle !== 'function') {
    return { ok: false, unsupported: true };
  }
  let targetName = filename;
  let existedBefore = false;
  try {
    existedBefore = await existsEntry(directory, targetName);
    if (existedBefore && !overwrite) {
      const free = await findFreeName(targetName, (n) => existsEntry(directory, n));
      if (!free) return { ok: false, outcome: 'clash', name: targetName };
      targetName = free;
      existedBefore = false;
    }
  } catch (error) {
    return { ok: false, denied: error?.name === 'NotAllowedError', error: error?.name || 'Error' };
  }

  if (!existedBefore) {
    let createdNew = false;
    try {
      createdNew = true;
      const { file } = await writeVerifiedNewFile(directory, targetName, bytes);
      return { ok: true, name: targetName, bytes: bytes.byteLength, file };
    } catch (error) {
      if (createdNew) {
        await directory.removeEntry(targetName).catch((rmErr) => log.warn(`cleanup partial image failed (${rmErr && rmErr.name})`));
      }
      if (error && error.name === 'NotAllowedError') return { ok: false, denied: true };
      log.warn(`image directory write failed (${error && (error.name || error.message)})`);
      return { ok: false, error: error?.name || error?.message || 'Error' };
    }
  }

  const stamp = Math.random().toString(36).slice(2, 8);
  let tempName;
  let tempHandle;
  try {
    tempName = await pickFreeSiblingName(directory, tempImageSiblingName(targetName, stamp));
    if (!tempName) return { ok: false, outcome: 'clash', name: targetName };
    ({ handle: tempHandle } = await writeVerifiedNewFile(directory, tempName, bytes));
  } catch (error) {
    if (tempName) {
      await directory.removeEntry(tempName).catch((rmErr) => log.warn(`cleanup temp image failed (${rmErr && rmErr.name})`));
    }
    if (error && error.name === 'NotAllowedError') return { ok: false, denied: true };
    log.warn(`image temp staging failed (${error && (error.name || error.message)})`);
    return { ok: false, error: error?.name || error?.message || 'Error' };
  }

  let origHandle;
  try {
    origHandle = await directory.getFileHandle(targetName, { create: false });
  } catch (error) {
    await directory.removeEntry(tempName).catch((rmErr) => log.warn(`cleanup temp image failed (${rmErr && rmErr.name})`));
    return { ok: false, error: error?.name || 'Error' };
  }

  if (typeof tempHandle.move === 'function') {
    if (typeof origHandle.move === 'function') {
      const backupName = await pickFreeSiblingName(directory, backupImageSiblingName(targetName, stamp));
      if (!backupName) {
        await directory.removeEntry(tempName).catch((rmErr) => log.warn(`cleanup temp image failed (${rmErr && rmErr.name})`));
        return { ok: false, outcome: 'clash', name: targetName };
      }
      let movedOriginal = false;
      try {
        await origHandle.move(backupName);
        movedOriginal = true;
        await tempHandle.move(targetName);
        await directory.removeEntry(backupName).catch((rmErr) => log.warn(`cleanup backup image failed (${rmErr && rmErr.name})`));
        const finalHandle = await directory.getFileHandle(targetName, { create: false });
        const finalFile = await finalHandle.getFile();
        return { ok: true, name: targetName, bytes: bytes.byteLength, file: finalFile, swappedViaTemp: true };
      } catch (error) {
        if (!movedOriginal) {
          await directory.removeEntry(tempName).catch((rmErr) => log.warn(`cleanup temp image failed (${rmErr && rmErr.name})`));
          return { ok: false, denied: error?.name === 'NotAllowedError', error: error?.name || error?.message || 'Error' };
        }
        let restored = false;
        try {
          const bakHandle = await directory.getFileHandle(backupName, { create: false });
          await bakHandle.move(targetName);
          restored = true;
        } catch (restoreErr) {
          log.warn(`failed to restore backup image (${restoreErr && restoreErr.name})`);
        }
        if (restored) {
          await directory.removeEntry(tempName).catch((rmErr) => log.warn(`cleanup temp image failed (${rmErr && rmErr.name})`));
          return { ok: false, restored: true, error: error?.name || error?.message || 'Error' };
        }
        // Rule 6: target is missing after original move; never delete surviving temp or backup files.
        return { ok: false, survivingPaths: [tempName, backupName], error: error?.name || error?.message || 'Error' };
      }
    }
    try {
      await tempHandle.move(targetName);
      const finalHandle = await directory.getFileHandle(targetName, { create: false });
      const finalFile = await finalHandle.getFile();
      return { ok: true, name: targetName, bytes: bytes.byteLength, file: finalFile, swappedViaTemp: true };
    } catch (error) {
      if (error?.name !== 'NotSupportedError') {
        const targetIntact = await existsEntry(directory, targetName).catch(() => false);
        if (targetIntact) {
          await directory.removeEntry(tempName).catch((rmErr) => log.warn(`cleanup temp image failed (${rmErr && rmErr.name})`));
          return { ok: false, denied: error?.name === 'NotAllowedError', error: error?.name || error?.message || 'Error' };
        }
        return { ok: false, survivingPaths: [tempName], error: error?.name || error?.message || 'Error' };
      }
    }
  }

  // Browser FSA fallback when handle.move is absent or unsupported: keep verified temp sibling until
  // writable swap onto targetName succeeds and matches exact byte length.
  try {
    const writable = await origHandle.createWritable({ keepExistingData: false });
    await writable.write(bytes);
    await writable.close();
    const written = await origHandle.getFile();
    if (written.size !== bytes.byteLength) {
      throw new Error(`size ${written.size} of ${bytes.byteLength}`);
    }
    await directory.removeEntry(tempName).catch((rmErr) => log.warn(`cleanup temp image failed (${rmErr && rmErr.name})`));
    return { ok: true, name: targetName, bytes: bytes.byteLength, file: written, swappedViaTemp: true };
  } catch (error) {
    let targetFile = null;
    try {
      targetFile = await origHandle.getFile();
    } catch (readErr) {
      log.warn(`target verification after overwrite failed (${readErr && readErr.name})`);
    }
    if (targetFile && targetFile.size > 0) {
      await directory.removeEntry(tempName).catch((rmErr) => log.warn(`cleanup temp image failed (${rmErr && rmErr.name})`));
      if (error && error.name === 'NotAllowedError') return { ok: false, denied: true };
      log.warn(`image overwrite failed (${error && (error.name || error.message)})`);
      return { ok: false, error: error?.name || error?.message || 'Error' };
    }
    return { ok: false, survivingPaths: [tempName], error: error?.name || error?.message || 'Error' };
  }
}

export { decodeJxlImage, isJxlBytes, isJxlName } from './jxl-decoder.js';
