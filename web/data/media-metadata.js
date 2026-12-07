import { readHead } from './local-files.js';
import { log } from './log.js';

// Pure-JS bounded-slice metadata inspector (matrix row 48, F048): parses EXIF and pixel size
// for images (JPEG, PNG, WebP, GIF) and container/codec details for video and audio (MP4/MOV,
// WebM/Matroska, AVI, WAV, FLAC, Ogg, MP3) without external dependencies or whole-file reads.

const headSliceBytes = 262144;
const tailSliceBytes = 262144;

function ascii(bytes, from, length) {
  if (!bytes || from < 0 || from + length > bytes.length) return '';
  let out = '';
  for (let i = 0; i < length; i += 1) out += String.fromCharCode(bytes[from + i]);
  return out;
}

function u16(bytes, at, littleEndian = false) {
  if (at < 0 || at + 2 > bytes.length) return 0;
  return littleEndian
    ? bytes[at] | (bytes[at + 1] << 8)
    : (bytes[at] << 8) | bytes[at + 1];
}

function u24le(bytes, at) {
  if (at < 0 || at + 3 > bytes.length) return 0;
  return bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);
}

function u32(bytes, at, littleEndian = false) {
  if (at < 0 || at + 4 > bytes.length) return 0;
  return littleEndian
    ? (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0
    : ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

function i32(bytes, at, littleEndian = false) {
  return u32(bytes, at, littleEndian) | 0;
}

function readAsciiZ(bytes, start, maxBytes) {
  const end = Math.min(bytes.length, start + maxBytes);
  let text = '';
  for (let i = start; i < end; i += 1) {
    if (bytes[i] === 0) break;
    if (bytes[i] >= 32 && bytes[i] < 127) text += String.fromCharCode(bytes[i]);
  }
  return text.trim();
}

function readRational(bytes, offset, littleEndian, signed = false) {
  if (offset < 0 || offset + 8 > bytes.length) return null;
  const num = signed ? i32(bytes, offset, littleEndian) : u32(bytes, offset, littleEndian);
  const den = signed ? i32(bytes, offset + 4, littleEndian) : u32(bytes, offset + 4, littleEndian);
  if (!den) return null;
  return { num, den, value: num / den };
}

function formatExposure(rat) {
  if (!rat || rat.value <= 0) return null;
  if (rat.value < 1) {
    const reciprocal = Math.round(1 / rat.value);
    if (reciprocal > 1) return `1/${reciprocal} s`;
  }
  return `${Math.round(rat.value * 100) / 100} s`;
}

function formatFNumber(rat) {
  if (!rat || rat.value <= 0) return null;
  const rounded = Math.round(rat.value * 10) / 10;
  return `f/${rounded}`;
}

function formatFocal(rat) {
  if (!rat || rat.value <= 0) return null;
  const rounded = Math.round(rat.value * 10) / 10;
  return `${rounded} mm`;
}

function parseIfd(bytes, tiffStart, ifdRelOffset, littleEndian) {
  const abs = tiffStart + ifdRelOffset;
  if (abs < tiffStart || abs + 2 > bytes.length) return { entries: new Map(), next: 0 };
  const count = u16(bytes, abs, littleEndian);
  const entries = new Map();
  const typeSizes = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };
  for (let i = 0; i < count; i += 1) {
    const pos = abs + 2 + i * 12;
    if (pos + 12 > bytes.length) break;
    const tag = u16(bytes, pos, littleEndian);
    const type = u16(bytes, pos + 2, littleEndian);
    const numValues = u32(bytes, pos + 4, littleEndian);
    const totalSize = (typeSizes[type] ?? 1) * numValues;
    const valueOffset = totalSize <= 4 ? pos + 8 : tiffStart + u32(bytes, pos + 8, littleEndian);
    if (valueOffset < tiffStart || valueOffset + totalSize > bytes.length) continue;
    entries.set(tag, { tag, type, numValues, valueOffset, raw4: u32(bytes, pos + 8, littleEndian) });
  }
  const nextPos = abs + 2 + count * 12;
  const next = nextPos + 4 <= bytes.length ? u32(bytes, nextPos, littleEndian) : 0;
  return { entries, next };
}

function dmsToDecimal(bytes, offset, littleEndian, ref) {
  const deg = readRational(bytes, offset, littleEndian);
  const min = readRational(bytes, offset + 8, littleEndian);
  const sec = readRational(bytes, offset + 16, littleEndian);
  if (!deg || !min || !sec) return null;
  let dec = deg.value + min.value / 60 + sec.value / 3600;
  if (ref === 'S' || ref === 'W') dec = -dec;
  return Math.round(dec * 1e6) / 1e6;
}

export function parseTiffExif(bytes, tiffStart) {
  if (!bytes || tiffStart < 0 || tiffStart + 8 > bytes.length) return null;
  const order = ascii(bytes, tiffStart, 2);
  if (order !== 'II' && order !== 'MM') return null;
  const littleEndian = order === 'II';
  if (u16(bytes, tiffStart + 2, littleEndian) !== 42) return null;
  const ifd0Offset = u32(bytes, tiffStart + 4, littleEndian);
  const ifd0 = parseIfd(bytes, tiffStart, ifd0Offset, littleEndian);
  const exif = {};

  const readStr = (map, tag) => {
    const entry = map.get(tag);
    return entry ? readAsciiZ(bytes, entry.valueOffset, entry.numValues) || null : null;
  };
  const readShort = (map, tag) => {
    const entry = map.get(tag);
    return entry ? u16(bytes, entry.valueOffset, littleEndian) : null;
  };
  const readShortOrLong = (map, tag) => {
    const entry = map.get(tag);
    if (!entry) return null;
    if (entry.type === 3) return u16(bytes, entry.valueOffset, littleEndian);
    if (entry.type === 4) return u32(bytes, entry.valueOffset, littleEndian);
    return null;
  };

  exif.make = readStr(ifd0.entries, 0x010f);
  exif.model = readStr(ifd0.entries, 0x0110);
  exif.orientation = readShort(ifd0.entries, 0x0112);
  const dateIfd0 = readStr(ifd0.entries, 0x0132);

  const exifPtr = ifd0.entries.get(0x8769);
  if (exifPtr) {
    const sub = parseIfd(bytes, tiffStart, exifPtr.raw4, littleEndian).entries;
    exif.dateTaken = readStr(sub, 0x9003) || readStr(sub, 0x9004) || dateIfd0;
    const exp = sub.get(0x829a);
    if (exp) exif.exposureTime = formatExposure(readRational(bytes, exp.valueOffset, littleEndian));
    const fnum = sub.get(0x829d);
    if (fnum) exif.fNumber = formatFNumber(readRational(bytes, fnum.valueOffset, littleEndian));
    exif.iso = readShort(sub, 0x8827);
    const focal = sub.get(0x920a);
    if (focal) exif.focalLength = formatFocal(readRational(bytes, focal.valueOffset, littleEndian));
    exif.lensModel = readStr(sub, 0xa434);
    exif.pixelXDimension = readShortOrLong(sub, 0xa002);
    exif.pixelYDimension = readShortOrLong(sub, 0xa003);
  } else if (dateIfd0) {
    exif.dateTaken = dateIfd0;
  }

  const gpsPtr = ifd0.entries.get(0x8825);
  if (gpsPtr) {
    const gpsMap = parseIfd(bytes, tiffStart, gpsPtr.raw4, littleEndian).entries;
    const latRef = readStr(gpsMap, 0x0001);
    const latEntry = gpsMap.get(0x0002);
    const lonRef = readStr(gpsMap, 0x0003);
    const lonEntry = gpsMap.get(0x0004);
    if (latEntry && latEntry.numValues >= 3 && lonEntry && lonEntry.numValues >= 3) {
      const lat = dmsToDecimal(bytes, latEntry.valueOffset, littleEndian, latRef);
      const lon = dmsToDecimal(bytes, lonEntry.valueOffset, littleEndian, lonRef);
      if (lat !== null && lon !== null) exif.gps = { lat, lon };
    }
  }

  const hasAny = Object.values(exif).some((v) => v !== null && v !== undefined);
  return hasAny ? exif : null;
}

export function parseImageMetadata(bytes) {
  if (!bytes || bytes.length < 10) return { format: null, width: null, height: null, exif: null };
  // JPEG
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let width = null;
    let height = null;
    let exif = null;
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
        exif = parseTiffExif(bytes, pos + 8) ?? exif;
      } else if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        if (pos + 7 <= bytes.length) {
          height = u16(bytes, pos + 3, false);
          width = u16(bytes, pos + 5, false);
        }
      }
      pos += segLen;
    }
    return { format: 'JPEG', width, height, exif };
  }
  // PNG
  if (bytes[0] === 0x89 && ascii(bytes, 1, 3) === 'PNG') {
    let width = null;
    let height = null;
    let exif = null;
    let pos = 8;
    while (pos + 12 <= bytes.length) {
      const len = u32(bytes, pos, false);
      const type = ascii(bytes, pos + 4, 4);
      const dataStart = pos + 8;
      if (dataStart + len > bytes.length) break;
      if (type === 'IHDR' && len >= 8) {
        width = u32(bytes, dataStart, false);
        height = u32(bytes, dataStart + 4, false);
      } else if (type === 'eXIf') {
        exif = parseTiffExif(bytes, dataStart) ?? exif;
      } else if (type === 'IEND') {
        break;
      }
      pos += 12 + len;
    }
    return { format: 'PNG', width, height, exif };
  }
  // WebP
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    let width = null;
    let height = null;
    let exif = null;
    let pos = 12;
    while (pos + 8 <= bytes.length) {
      const id = ascii(bytes, pos, 4);
      const len = u32(bytes, pos + 4, true);
      const dataStart = pos + 8;
      if (dataStart + len > bytes.length) break;
      if (id === 'VP8X' && len >= 10) {
        width = u24le(bytes, dataStart + 4) + 1;
        height = u24le(bytes, dataStart + 7) + 1;
      } else if (id === 'VP8 ' && len >= 10 && width === null) {
        if (bytes[dataStart + 3] === 0x9d && bytes[dataStart + 4] === 0x01 && bytes[dataStart + 5] === 0x2a) {
          width = u16(bytes, dataStart + 6, true) & 0x3fff;
          height = u16(bytes, dataStart + 8, true) & 0x3fff;
        }
      } else if (id === 'VP8L' && len >= 5 && width === null && bytes[dataStart] === 0x2f) {
        const packed = u32(bytes, dataStart + 1, true);
        width = (packed & 0x3fff) + 1;
        height = ((packed >> 14) & 0x3fff) + 1;
      } else if (id === 'EXIF') {
        const tiffStart = ascii(bytes, dataStart, 6) === 'Exif\0\0' ? dataStart + 6 : dataStart;
        exif = parseTiffExif(bytes, tiffStart) ?? exif;
      }
      pos += 8 + len + (len % 2);
    }
    return { format: 'WebP', width, height, exif };
  }
  // GIF
  if (ascii(bytes, 0, 4) === 'GIF8') {
    return { format: 'GIF', width: u16(bytes, 6, true), height: u16(bytes, 8, true), exif: null };
  }
  return { format: null, width: null, height: null, exif: null };
}

const isobmffCodecs = {
  avc1: 'H.264', avc3: 'H.264', hvc1: 'HEVC', hev1: 'HEVC', av01: 'AV1', vp09: 'VP9',
  mp4v: 'MPEG-4', mp4a: 'AAC', Opus: 'Opus', fLaC: 'FLAC', 'ac-3': 'AC-3', 'ec-3': 'E-AC-3', alac: 'ALAC',
};

function scanIsoBmffBoxes(bytes, start, end, out, ctx = { trackType: null }) {
  let pos = start;
  while (pos + 8 <= end) {
    let size = u32(bytes, pos, false);
    const type = ascii(bytes, pos + 4, 4);
    let headerSize = 8;
    if (size === 1 && pos + 16 <= end) {
      const hi = u32(bytes, pos + 8, false);
      const lo = u32(bytes, pos + 12, false);
      size = hi === 0 ? lo : end - pos;
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) break;
    const bodyStart = pos + headerSize;
    const bodyEnd = pos + size;
    if (type === 'mvhd' && bodyStart + 20 <= bodyEnd) {
      const version = bytes[bodyStart];
      if (version === 0 && bodyStart + 20 <= bodyEnd) {
        const timescale = u32(bytes, bodyStart + 12, false);
        const duration = u32(bytes, bodyStart + 16, false);
        if (timescale > 0) out.duration = duration / timescale;
      } else if (version === 1 && bodyStart + 32 <= bodyEnd) {
        const timescale = u32(bytes, bodyStart + 20, false);
        const hi = u32(bytes, bodyStart + 24, false);
        const lo = u32(bytes, bodyStart + 28, false);
        if (timescale > 0 && hi === 0) out.duration = lo / timescale;
      }
    } else if (type === 'hdlr' && bodyStart + 12 <= bodyEnd) {
      ctx.trackType = ascii(bytes, bodyStart + 8, 4);
    } else if (type === 'stsz' && bodyStart + 12 <= bodyEnd) {
      const sampleCount = u32(bytes, bodyStart + 8, false);
      if (sampleCount > 0 && (ctx.trackType === 'vide' || (!ctx.trackType && out.videoCodec))) {
        out.frameCount ??= sampleCount;
      }
    } else if (type === 'stsd' && bodyStart + 16 <= bodyEnd) {
      const entrySize = u32(bytes, bodyStart + 8, false);
      const fourcc = ascii(bytes, bodyStart + 12, 4);
      const codec = isobmffCodecs[fourcc] ?? fourcc;
      const entryEnd = Math.min(bodyEnd, bodyStart + 8 + entrySize);
      if (['avc1', 'avc3', 'hvc1', 'hev1', 'av01', 'vp09', 'mp4v'].includes(fourcc)) {
        out.videoCodec ??= codec;
        if (bodyStart + 44 <= entryEnd) {
          const w = u16(bytes, bodyStart + 32, false);
          const h = u16(bytes, bodyStart + 34, false);
          if (w > 0 && h > 0) { out.width ??= w; out.height ??= h; }
        }
      } else if (['mp4a', 'Opus', 'fLaC', 'ac-3', 'ec-3', 'alac'].includes(fourcc)) {
        out.audioCodec ??= codec;
        if (bodyStart + 40 <= entryEnd) {
          const channels = u16(bytes, bodyStart + 24, false);
          const sr = u16(bytes, bodyStart + 32, false);
          if (channels > 0) out.channels ??= channels;
          if (sr > 0) out.sampleRate ??= sr;
        }
      }
    } else if (type === 'trak') {
      scanIsoBmffBoxes(bytes, bodyStart, bodyEnd, out, { trackType: null });
    } else if (['moov', 'mdia', 'minf', 'stbl'].includes(type)) {
      scanIsoBmffBoxes(bytes, bodyStart, bodyEnd, out, ctx);
    }
    pos += size;
  }
}

function readEbmlId(bytes, at) {
  if (at >= bytes.length) return null;
  const first = bytes[at];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 4 && (first & mask) === 0) {
    len += 1;
    mask >>= 1;
  }
  if (len > 4 || at + len > bytes.length) return null;
  let id = 0;
  for (let i = 0; i < len; i += 1) id = (id * 256) + bytes[at + i];
  return { id, length: len };
}

function readEbmlSize(bytes, at) {
  if (at >= bytes.length) return null;
  const first = bytes[at];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && (first & mask) === 0) {
    len += 1;
    mask >>= 1;
  }
  if (len > 8 || at + len > bytes.length) return null;
  let val = first & (mask - 1);
  let allOnes = val === (mask - 1);
  for (let i = 1; i < len; i += 1) {
    val = (val * 256) + bytes[at + i];
    if (bytes[at + i] !== 0xff) allOnes = false;
  }
  return { value: allOnes ? -1 : val, length: len };
}

function readEbmlUint(bytes, start, len) {
  let v = 0;
  for (let i = 0; i < len && start + i < bytes.length; i += 1) v = (v * 256) + bytes[start + i];
  return v;
}

function readEbmlFloat(bytes, start, len) {
  if (start + len > bytes.length) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset + start, len);
  if (len === 4) return view.getFloat32(0, false);
  if (len === 8) return view.getFloat64(0, false);
  return null;
}

const ebmlCodecNames = [
  ['V_VP9', 'VP9'], ['V_VP8', 'VP8'], ['V_AV1', 'AV1'], ['V_MPEG4/ISO/AVC', 'H.264'],
  ['V_MPEGH/ISO/HEVC', 'HEVC'], ['A_OPUS', 'Opus'], ['A_VORBIS', 'Vorbis'],
  ['A_AAC', 'AAC'], ['A_FLAC', 'FLAC'], ['A_MPEG/L3', 'MP3'], ['A_AC3', 'AC-3'],
];

function mapEbmlCodec(codecId) {
  for (const [prefix, name] of ebmlCodecNames) {
    if (codecId.startsWith(prefix)) return name;
  }
  return codecId;
}

function scanEbml(bytes, start, end, out, trackCtx = null) {
  let pos = start;
  while (pos < end) {
    const idInfo = readEbmlId(bytes, pos);
    if (!idInfo) break;
    const sizeInfo = readEbmlSize(bytes, pos + idInfo.length);
    if (!sizeInfo) break;
    const bodyStart = pos + idInfo.length + sizeInfo.length;
    const bodyEnd = sizeInfo.value < 0 ? end : Math.min(end, bodyStart + sizeInfo.value);
    const id = idInfo.id;
    if (id === 0x18538067 || id === 0x1654ae6b || id === 0x1549a966 || id === 0xe0 || id === 0xe1) {
      scanEbml(bytes, bodyStart, bodyEnd, out, trackCtx);
    } else if (id === 0xae) {
      const ctx = { type: null, codec: null, width: null, height: null, channels: null, sampleRate: null };
      scanEbml(bytes, bodyStart, bodyEnd, out, ctx);
      if (ctx.type === 1) {
        out.videoCodec ??= ctx.codec;
        out.width ??= ctx.width;
        out.height ??= ctx.height;
      } else if (ctx.type === 2) {
        out.audioCodec ??= ctx.codec;
        out.channels ??= ctx.channels;
        out.sampleRate ??= ctx.sampleRate;
      }
    } else if (id === 0x2ad7b1) {
      out.timecodeScale = readEbmlUint(bytes, bodyStart, bodyEnd - bodyStart);
    } else if (id === 0x4489) {
      const dur = readEbmlFloat(bytes, bodyStart, bodyEnd - bodyStart);
      if (dur && dur > 0) out.rawDuration = dur;
    } else if (trackCtx) {
      if (id === 0x83) trackCtx.type = readEbmlUint(bytes, bodyStart, bodyEnd - bodyStart);
      else if (id === 0x86) trackCtx.codec = mapEbmlCodec(readAsciiZ(bytes, bodyStart, bodyEnd - bodyStart));
      else if (id === 0xb0) trackCtx.width = readEbmlUint(bytes, bodyStart, bodyEnd - bodyStart);
      else if (id === 0xba) trackCtx.height = readEbmlUint(bytes, bodyStart, bodyEnd - bodyStart);
      else if (id === 0x9f) trackCtx.channels = readEbmlUint(bytes, bodyStart, bodyEnd - bodyStart);
      else if (id === 0xb5) trackCtx.sampleRate = Math.round(readEbmlFloat(bytes, bodyStart, bodyEnd - bodyStart) ?? 0) || null;
    }
    if (sizeInfo.value < 0) break;
    pos = bodyEnd;
  }
}

export function parseMediaMetadata(bytes, tailBytes = null) {
  const out = {
    container: null, duration: null, width: null, height: null, frameCount: null,
    videoCodec: null, audioCodec: null, sampleRate: null, channels: null, bitrate: null,
  };
  if (!bytes || bytes.length < 12) return out;
  // ISO BMFF (MP4 / MOV / 3GP)
  if (ascii(bytes, 4, 4) === 'ftyp') {
    const brand = ascii(bytes, 8, 4);
    out.container = brand === 'qt  ' ? 'MOV' : brand.startsWith('3g') ? '3GP' : 'MP4';
    scanIsoBmffBoxes(bytes, 0, bytes.length, out);
    if (tailBytes && tailBytes.length > 0 && (!out.videoCodec && !out.audioCodec)) {
      scanIsoBmffBoxes(tailBytes, 0, tailBytes.length, out);
    }
    return out;
  }
  // EBML (WebM / Matroska)
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    out.container = ascii(bytes, 0, Math.min(bytes.length, 64)).includes('webm') ? 'WebM' : 'Matroska';
    const ebmlState = { timecodeScale: 1000000, rawDuration: null };
    scanEbml(bytes, 0, bytes.length, Object.assign(out, ebmlState));
    if (out.rawDuration) out.duration = (out.rawDuration * (out.timecodeScale || 1000000)) / 1e9;
    delete out.timecodeScale;
    delete out.rawDuration;
    return out;
  }
  // RIFF (WAV / AVI)
  if (ascii(bytes, 0, 4) === 'RIFF') {
    const form = ascii(bytes, 8, 4);
    if (form === 'WAVE') {
      out.container = 'WAV';
      let pos = 12;
      while (pos + 8 <= bytes.length) {
        const id = ascii(bytes, pos, 4);
        const len = u32(bytes, pos + 4, true);
        const body = pos + 8;
        if (id === 'fmt ' && body + 16 <= bytes.length) {
          const fmt = u16(bytes, body, true);
          out.audioCodec = fmt === 1 ? 'PCM' : fmt === 3 ? 'PCM Float' : `WAVE(${fmt})`;
          out.channels = u16(bytes, body + 2, true) || null;
          out.sampleRate = u32(bytes, body + 4, true) || null;
          const byteRate = u32(bytes, body + 8, true);
          if (byteRate > 0) out.bitrate = byteRate * 8;
        } else if (id === 'data' && out.bitrate && len > 0) {
          out.duration = (len * 8) / out.bitrate;
        }
        pos += 8 + len + (len % 2);
      }
      return out;
    }
    if (form === 'AVI ') {
      out.container = 'AVI';
      let pos = 12;
      while (pos + 12 <= bytes.length) {
        const id = ascii(bytes, pos, 4);
        const len = u32(bytes, pos + 4, true);
        if (id === 'avih' && pos + 8 + 40 <= bytes.length) {
          const usPerFrame = u32(bytes, pos + 8, true);
          const totalFrames = u32(bytes, pos + 24, true);
          out.width = u32(bytes, pos + 40, true) || null;
          out.height = u32(bytes, pos + 44, true) || null;
          if (usPerFrame > 0 && totalFrames > 0) out.duration = (usPerFrame * totalFrames) / 1e6;
        } else if (id === 'LIST' && ascii(bytes, pos + 8, 4) === 'hdrl') {
          pos += 12;
          continue;
        }
        pos += 8 + len + (len % 2);
      }
      return out;
    }
  }
  // FLAC
  if (ascii(bytes, 0, 4) === 'fLaC' && bytes.length >= 42) {
    out.container = 'FLAC';
    out.audioCodec = 'FLAC';
    const b10 = u32(bytes, 18, false);
    out.sampleRate = (b10 >>> 12) & 0xfffff;
    out.channels = ((b10 >>> 9) & 0x07) + 1;
    const totalSamplesHi = bytes[21] & 0x0f;
    const totalSamplesLo = u32(bytes, 22, false);
    const totalSamples = totalSamplesHi * 0x100000000 + totalSamplesLo;
    if (out.sampleRate > 0 && totalSamples > 0) out.duration = totalSamples / out.sampleRate;
    return out;
  }
  // Ogg
  if (ascii(bytes, 0, 4) === 'OggS' && bytes.length >= 36) {
    out.container = 'Ogg';
    const segCount = bytes[26];
    const payloadAt = 27 + segCount;
    if (payloadAt + 8 <= bytes.length) {
      const sig = ascii(bytes, payloadAt, 8);
      if (sig === 'OpusHead') {
        out.audioCodec = 'Opus';
        out.channels = bytes[payloadAt + 9] || null;
        out.sampleRate = 48000;
      } else if (ascii(bytes, payloadAt + 1, 6) === 'vorbis') {
        out.audioCodec = 'Vorbis';
        out.channels = bytes[payloadAt + 11] || null;
        out.sampleRate = u32(bytes, payloadAt + 12, true) || null;
      }
    }
    return out;
  }
  // MP3 (ID3 or frame sync)
  if (ascii(bytes, 0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) {
    out.container = 'MP3';
    out.audioCodec = 'MP3';
    let offset = 0;
    if (ascii(bytes, 0, 3) === 'ID3' && bytes.length >= 10) {
      const size = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
      offset = 10 + size;
    }
    if (offset + 4 <= bytes.length && bytes[offset] === 0xff && (bytes[offset + 1] & 0xe0) === 0xe0) {
      const srTable = [44100, 48000, 32000];
      const srIdx = (bytes[offset + 2] >> 2) & 0x03;
      if (srIdx < 3) out.sampleRate = srTable[srIdx];
      out.channels = ((bytes[offset + 3] >> 6) & 0x03) === 3 ? 1 : 2;
    }
    return out;
  }
  return out;
}

export async function readFileMetadata(file, { category = null, natural = null, mediaElement = null } = {}) {
  const base = {
    name: file?.name ?? '',
    size: Number(file?.size ?? 0),
    lastModified: Number(file?.lastModified ?? 0),
    mimeType: file?.type || null,
    category,
    width: natural?.width ?? (mediaElement?.videoWidth || null),
    height: natural?.height ?? (mediaElement?.videoHeight || null),
    duration: Number.isFinite(mediaElement?.duration) ? mediaElement.duration : null,
    format: null,
    exif: null,
    container: null,
    videoCodec: null,
    audioCodec: null,
    sampleRate: null,
    channels: null,
    bitrate: null,
  };
  if (!file || typeof file.slice !== 'function') return base;
  try {
    const head = await readHead(file, headSliceBytes);
    if (category === 'IMAGE') {
      const img = parseImageMetadata(head);
      base.format = img.format;
      base.width ??= img.width;
      base.height ??= img.height;
      base.exif = img.exif;
      return base;
    }
    let tail = null;
    if (file.size > headSliceBytes && ascii(head, 4, 4) === 'ftyp') {
      const start = Math.max(headSliceBytes, file.size - tailSliceBytes);
      tail = new Uint8Array(await file.slice(start, file.size).arrayBuffer());
    }
    const media = parseMediaMetadata(head, tail);
    base.container = media.container;
    base.duration ??= media.duration;
    base.width ??= media.width;
    base.height ??= media.height;
    base.videoCodec = media.videoCodec;
    base.audioCodec = media.audioCodec;
    base.sampleRate = media.sampleRate;
    base.channels = media.channels;
    base.bitrate = media.bitrate;
  } catch (error) {
    log.warn(`metadata parse skipped (${error && error.name})`);
  }
  return base;
}
