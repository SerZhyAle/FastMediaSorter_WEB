import { crc32 } from './capture-output.js';
import { log } from './log.js';
import { createZip } from './zip-store.js';

// Animated image (GIF, APNG, animated WebP) inspection, bounded-memory on-demand frame decoding,
// PNG frame encoding, and cancellable ZIP archive export.

export const DEFAULT_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const MIN_FRAME_DELAY_MS = 20;
const DEFAULT_FRAME_DELAY_MS = 100;
const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const APNG_SHARED_CHUNKS = new Set(['PLTE', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB']);

function u16le(b, i) { return b[i] | (b[i + 1] << 8); }
function u16be(b, i) { return (b[i] << 8) | b[i + 1]; }
function u24le(b, i) { return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) >>> 0; }
function u32le(b, i) { return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0; }
function u32be(b, i) { return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0; }

function writeU32be(b, i, value) {
  b[i] = (value >>> 24) & 0xff;
  b[i + 1] = (value >>> 16) & 0xff;
  b[i + 2] = (value >>> 8) & 0xff;
  b[i + 3] = value & 0xff;
}

function ascii(b, i, n) {
  let out = '';
  for (let k = 0; k < n && i + k < b.length; k += 1) out += String.fromCharCode(b[i + k]);
  return out;
}

function normalizeDelayMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return DEFAULT_FRAME_DELAY_MS;
  return Math.max(MIN_FRAME_DELAY_MS, Math.round(ms));
}

function yieldTick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function closeFrameResource(value) {
  if (value && typeof value.close === 'function') {
    try {
      value.close();
    } catch (error) {
      log.info(`frame resource close skipped (${error && error.name})`);
    }
  }
}

// Fast prefix sniff on the first ~64 KB so ordinary still PNG/WebP/GIF files never read their full buffer.
export function sniffAnimationHead(bytes, totalSize = bytes?.length ?? 0) {
  if (!bytes || bytes.length < 12) {
    return { maybeAnimated: false, definite: true, format: null, frameCount: 0 };
  }
  // PNG / APNG: acTL must appear before IDAT.
  if (bytes[0] === 0x89 && ascii(bytes, 1, 3) === 'PNG') {
    let pos = 8;
    while (pos + 12 <= bytes.length) {
      const len = u32be(bytes, pos);
      const type = ascii(bytes, pos + 4, 4);
      if (type === 'acTL') {
        if (pos + 12 > bytes.length || len < 4) return { maybeAnimated: true, definite: false, format: 'apng', frameCount: 0 };
        const count = u32be(bytes, pos + 8);
        return { maybeAnimated: count > 1, definite: true, format: count > 1 ? 'apng' : 'png', frameCount: count };
      }
      if (type === 'IDAT' || type === 'IEND') {
        return { maybeAnimated: false, definite: true, format: 'png', frameCount: 1 };
      }
      if (pos + 12 + len > bytes.length) {
        return { maybeAnimated: totalSize > bytes.length, definite: totalSize <= bytes.length, format: 'png', frameCount: 1 };
      }
      pos += 12 + len;
    }
    return { maybeAnimated: totalSize > bytes.length, definite: totalSize <= bytes.length, format: 'png', frameCount: 1 };
  }
  // WebP: VP8X flag bit 1 (0x02) marks animated WebP; VP8 / VP8L without VP8X are always single-frame.
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    if (bytes.length < 21) return { maybeAnimated: totalSize > bytes.length, definite: false, format: 'webp', frameCount: 0 };
    const firstChunk = ascii(bytes, 12, 4);
    if (firstChunk !== 'VP8X') {
      return { maybeAnimated: false, definite: true, format: 'webp', frameCount: 1 };
    }
    const animFlag = (bytes[20] & 0x02) !== 0;
    if (!animFlag) {
      return { maybeAnimated: false, definite: true, format: 'webp', frameCount: 1 };
    }
    return { maybeAnimated: true, definite: false, format: 'webp', frameCount: 0 };
  }
  // GIF87a / GIF89a: count descriptors; if we hit 2 frames we know it is animated, if trailer hits at <=1 it is still.
  if (ascii(bytes, 0, 4) === 'GIF8') {
    let pos = 13;
    const packed = bytes[10];
    if (packed & 0x80) pos += 3 * (1 << ((packed & 0x07) + 1));
    let frames = 0;
    while (pos < bytes.length) {
      const code = bytes[pos];
      if (code === 0x3b) {
        return { maybeAnimated: frames > 1, definite: true, format: 'gif', frameCount: frames };
      }
      if (code === 0x21) {
        if (pos + 2 > bytes.length) break;
        pos += 2;
        while (pos < bytes.length) {
          const sz = bytes[pos];
          pos += 1;
          if (sz === 0) break;
          pos += sz;
        }
      } else if (code === 0x2c) {
        frames += 1;
        if (frames > 1) return { maybeAnimated: true, definite: true, format: 'gif', frameCount: frames };
        if (pos + 10 > bytes.length) break;
        const lPacked = bytes[pos + 9];
        pos += 10;
        if (lPacked & 0x80) pos += 3 * (1 << ((lPacked & 0x07) + 1));
        if (pos >= bytes.length) break;
        pos += 1;
        while (pos < bytes.length) {
          const sz = bytes[pos];
          pos += 1;
          if (sz === 0) break;
          pos += sz;
        }
      } else {
        break;
      }
    }
    const truncated = totalSize > bytes.length;
    return { maybeAnimated: truncated, definite: !truncated, format: 'gif', frameCount: frames };
  }
  return { maybeAnimated: false, definite: true, format: null, frameCount: 0 };
}

// Indexes GIF87a/89a frames without decoding pixels so large GIFs use minimal metadata memory.
export function parseGifIndex(bytes) {
  if (!bytes || bytes.length < 13 || ascii(bytes, 0, 4) !== 'GIF8') return null;
  const width = u16le(bytes, 6);
  const height = u16le(bytes, 8);
  if (width <= 0 || height <= 0) return null;
  const packed = bytes[10];
  let pos = 13;
  let globalPalette = null;
  if (packed & 0x80) {
    const count = 1 << ((packed & 0x07) + 1);
    globalPalette = bytes.subarray(pos, pos + count * 3);
    pos += count * 3;
  }

  const frames = [];
  let hasAlpha = false;
  let gce = { delayMs: DEFAULT_FRAME_DELAY_MS, transparentIndex: -1, disposal: 0 };

  while (pos < bytes.length) {
    const code = bytes[pos];
    if (code === 0x3b) break;
    if (code === 0x21) {
      if (pos + 2 > bytes.length) break;
      const label = bytes[pos + 1];
      pos += 2;
      const firstStart = pos;
      let firstSize = 0;
      let firstRead = false;
      while (pos < bytes.length) {
        const sz = bytes[pos];
        pos += 1;
        if (sz === 0) break;
        if (!firstRead) {
          firstSize = sz;
          firstRead = true;
        }
        pos += sz;
      }
      if (label === 0xf9 && firstSize >= 4 && firstStart + 1 + firstSize <= bytes.length) {
        const gStart = firstStart + 1;
        const flags = bytes[gStart];
        const delayTicks = bytes[gStart + 1] | (bytes[gStart + 2] << 8);
        const transparentIndex = (flags & 0x01) ? bytes[gStart + 3] : -1;
        if (transparentIndex >= 0) hasAlpha = true;
        gce = {
          delayMs: normalizeDelayMs((delayTicks || 10) * 10),
          transparentIndex,
          disposal: (flags >> 2) & 0x07,
        };
      }
      continue;
    }
    if (code === 0x2c) {
      if (pos + 10 > bytes.length) break;
      const fx = u16le(bytes, pos + 1);
      const fy = u16le(bytes, pos + 3);
      const fw = u16le(bytes, pos + 5);
      const fh = u16le(bytes, pos + 7);
      const lPacked = bytes[pos + 9];
      pos += 10;
      let localPalette = null;
      if (lPacked & 0x80) {
        const count = 1 << ((lPacked & 0x07) + 1);
        localPalette = bytes.subarray(pos, pos + count * 3);
        pos += count * 3;
      }
      if (pos >= bytes.length) break;
      const minCodeSize = bytes[pos];
      pos += 1;
      const dataStart = pos;
      let compressedLength = 0;
      while (pos < bytes.length) {
        const sz = bytes[pos];
        pos += 1;
        if (sz === 0) break;
        compressedLength += sz;
        pos += sz;
      }
      frames.push({
        fx,
        fy,
        fw,
        fh,
        interlaced: (lPacked & 0x40) !== 0,
        palette: localPalette || globalPalette,
        minCodeSize,
        dataStart,
        dataEnd: pos,
        compressedLength,
        delayMs: gce.delayMs,
        transparentIndex: gce.transparentIndex,
        disposal: gce.disposal,
      });
      gce = { delayMs: DEFAULT_FRAME_DELAY_MS, transparentIndex: -1, disposal: 0 };
      continue;
    }
    break;
  }

  return {
    format: 'gif',
    width,
    height,
    hasAlpha,
    frameCount: frames.length,
    durationsMs: frames.map((f) => f.delayMs),
    frames,
  };
}

// Parses APNG chunks into a frame table while preserving shared PNG chunks for standalone frame synthesis.
export function parseApngIndex(bytes) {
  if (!bytes || bytes.length < 33 || bytes[0] !== 0x89 || ascii(bytes, 1, 3) !== 'PNG') return null;
  let pos = 8;
  let ihdrData = null;
  let width = 0;
  let height = 0;
  let hasAlpha = false;
  let numFrames = 0;
  let isApng = false;
  const sharedChunks = [];
  const frames = [];
  let currentFrame = null;
  let seenFctlBeforeIdat = false;
  let seenIdat = false;

  while (pos + 12 <= bytes.length) {
    const len = u32be(bytes, pos);
    const type = ascii(bytes, pos + 4, 4);
    const dataStart = pos + 8;
    const chunkEnd = pos + 12 + len;
    if (chunkEnd > bytes.length) break;

    if (type === 'IHDR' && len === 13) {
      ihdrData = bytes.subarray(dataStart, dataStart + 13);
      width = u32be(bytes, dataStart);
      height = u32be(bytes, dataStart + 4);
      const colorType = bytes[dataStart + 9];
      if (colorType === 4 || colorType === 6) hasAlpha = true;
    } else if (APNG_SHARED_CHUNKS.has(type)) {
      if (type === 'tRNS') hasAlpha = true;
      sharedChunks.push(bytes.subarray(pos, chunkEnd));
    } else if (type === 'acTL' && len >= 8) {
      isApng = true;
      numFrames = u32be(bytes, dataStart);
    } else if (type === 'fcTL' && len >= 26) {
      if (!seenIdat) seenFctlBeforeIdat = true;
      const delayNum = u16be(bytes, dataStart + 20);
      const delayDen = u16be(bytes, dataStart + 22) || 100;
      const delayMs = delayNum === 0
        ? DEFAULT_FRAME_DELAY_MS
        : normalizeDelayMs((delayNum / delayDen) * 1000);
      currentFrame = {
        width: u32be(bytes, dataStart + 4),
        height: u32be(bytes, dataStart + 8),
        xOffset: u32be(bytes, dataStart + 12),
        yOffset: u32be(bytes, dataStart + 16),
        delayMs,
        disposeOp: bytes[dataStart + 24],
        blendOp: bytes[dataStart + 25],
        dataChunks: [],
      };
      frames.push(currentFrame);
    } else if (type === 'IDAT') {
      seenIdat = true;
      if (seenFctlBeforeIdat && currentFrame) {
        currentFrame.dataChunks.push(bytes.subarray(dataStart, dataStart + len));
      }
    } else if (type === 'fdAT' && len >= 4) {
      if (currentFrame) {
        // Strip the 4-byte APNG sequence number so payload is a standard PNG IDAT body.
        currentFrame.dataChunks.push(bytes.subarray(dataStart + 4, dataStart + len));
      }
    } else if (type === 'IEND') {
      break;
    }
    pos = chunkEnd;
  }

  if (!ihdrData || width <= 0 || height <= 0) return null;
  const usableFrames = frames.filter((f) => f.dataChunks.length > 0);
  const frameCount = isApng ? Math.max(usableFrames.length, numFrames) : 1;
  return {
    format: isApng ? 'apng' : 'png',
    width,
    height,
    hasAlpha,
    isApng,
    frameCount: isApng ? usableFrames.length : 1,
    declaredFrameCount: frameCount,
    durationsMs: usableFrames.map((f) => f.delayMs),
    ihdrData,
    sharedChunks,
    frames: usableFrames,
  };
}

function makePngChunk(type, payload) {
  const out = new Uint8Array(12 + payload.byteLength);
  writeU32be(out, 0, payload.byteLength);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  writeU32be(out, 8 + payload.byteLength, crc32(out, 4, 8 + payload.byteLength));
  return out;
}

// Builds a standalone single-frame PNG byte array for an APNG frame so native PNG decoders can rasterize it.
export function buildApngFramePng(apngIndex, frameIndex) {
  const frame = apngIndex?.frames?.[frameIndex];
  if (!frame || !apngIndex.ihdrData) throw new RangeError('invalid-apng-frame');
  const ihdrBody = new Uint8Array(apngIndex.ihdrData);
  writeU32be(ihdrBody, 0, frame.width);
  writeU32be(ihdrBody, 4, frame.height);
  const parts = [
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdrBody),
    ...apngIndex.sharedChunks,
    ...frame.dataChunks.map((data) => makePngChunk('IDAT', data)),
    makePngChunk('IEND', new Uint8Array(0)),
  ];
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const part of parts) {
    out.set(part, off);
    off += part.byteLength;
  }
  return out;
}

// Parses WebP RIFF/VP8X/ANMF headers to extract canvas size, frame count, and per-frame durations.
export function parseWebpIndex(bytes) {
  if (!bytes || bytes.length < 20 || ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WEBP') return null;
  let pos = 12;
  let animFlag = false;
  let hasAlpha = false;
  let width = 0;
  let height = 0;
  const durationsMs = [];

  while (pos + 8 <= bytes.length) {
    const id = ascii(bytes, pos, 4);
    const len = u32le(bytes, pos + 4);
    const bodyStart = pos + 8;
    if (bodyStart + len > bytes.length) break;
    if (id === 'VP8X' && len >= 10) {
      const flags = bytes[bodyStart];
      animFlag = (flags & 0x02) !== 0;
      hasAlpha = (flags & 0x10) !== 0;
      width = u24le(bytes, bodyStart + 4) + 1;
      height = u24le(bytes, bodyStart + 7) + 1;
    } else if (id === 'ANMF' && len >= 16) {
      const dur = u24le(bytes, bodyStart + 12);
      durationsMs.push(normalizeDelayMs(dur));
    } else if (id === 'ALPH') {
      hasAlpha = true;
    }
    pos = bodyStart + len + (len % 2);
  }

  return {
    format: 'webp',
    width,
    height,
    hasAlpha,
    animFlag,
    frameCount: animFlag ? durationsMs.length : 1,
    durationsMs,
  };
}

export function inspectAnimatedImage(bytes, name = '') {
  if (!bytes || bytes.length < 12) {
    return { animated: false, format: null, width: 0, height: 0, frameCount: 0, durationsMs: [], hasAlpha: false, index: null };
  }
  const gif = parseGifIndex(bytes);
  if (gif) {
    return {
      animated: gif.frameCount > 1,
      format: 'gif',
      width: gif.width,
      height: gif.height,
      frameCount: gif.frameCount,
      durationsMs: gif.durationsMs,
      hasAlpha: gif.hasAlpha,
      index: gif,
    };
  }
  const apng = parseApngIndex(bytes);
  if (apng) {
    return {
      animated: apng.isApng && apng.frameCount > 1,
      format: apng.isApng ? 'apng' : 'png',
      width: apng.width,
      height: apng.height,
      frameCount: apng.frameCount,
      durationsMs: apng.durationsMs,
      hasAlpha: apng.hasAlpha,
      index: apng,
    };
  }
  const webp = parseWebpIndex(bytes);
  if (webp) {
    return {
      animated: webp.animFlag && webp.frameCount > 1,
      format: 'webp',
      width: webp.width,
      height: webp.height,
      frameCount: webp.frameCount,
      durationsMs: webp.durationsMs,
      hasAlpha: webp.hasAlpha,
      index: webp,
    };
  }
  const lower = String(name || '').toLowerCase();
  return {
    animated: false,
    format: lower.endsWith('.gif') ? 'gif' : null,
    width: 0,
    height: 0,
    frameCount: 0,
    durationsMs: [],
    hasAlpha: false,
    index: null,
  };
}

// Byte-budgeted LRU frame cache; always admits the newest frame and evicts older entries past maxBytes.
export function createBoundedFrameCache({ maxBytes = DEFAULT_CACHE_MAX_BYTES, onEvict = null } = {}) {
  const budget = Math.max(1, Number(maxBytes) || DEFAULT_CACHE_MAX_BYTES);
  const map = new Map();
  let totalBytes = 0;

  function evictOldest() {
    const first = map.keys().next();
    if (first.done) return false;
    const key = first.value;
    const entry = map.get(key);
    map.delete(key);
    totalBytes = Math.max(0, totalBytes - entry.bytes);
    onEvict?.(key, entry.value);
    return true;
  }

  return {
    get(key) {
      if (!map.has(key)) return null;
      const entry = map.get(key);
      map.delete(key);
      map.set(key, entry);
      return entry.value;
    },
    has(key) {
      return map.has(key);
    },
    set(key, value, bytes) {
      const size = Math.max(1, Number(bytes) || 1);
      if (map.has(key)) {
        const prev = map.get(key);
        map.delete(key);
        totalBytes = Math.max(0, totalBytes - prev.bytes);
        if (prev.value !== value) onEvict?.(key, prev.value);
      }
      while (map.size > 0 && totalBytes + size > budget) {
        evictOldest();
      }
      map.set(key, { value, bytes: size });
      totalBytes += size;
    },
    keys() {
      return [...map.keys()];
    },
    stats() {
      return { entries: map.size, totalBytes, maxBytes: budget };
    },
    clear() {
      for (const [key, entry] of map.entries()) {
        onEvict?.(key, entry.value);
      }
      map.clear();
      totalBytes = 0;
    },
  };
}

function mimeForFormat(format) {
  if (format === 'gif') return 'image/gif';
  if (format === 'webp') return 'image/webp';
  if (format === 'apng' || format === 'png') return 'image/png';
  return 'application/octet-stream';
}

export async function probeAnimationFrameSupport(format, win = globalThis) {
  const ImageDecoderCtor = win?.ImageDecoder;
  const mime = mimeForFormat(format);
  if (typeof ImageDecoderCtor === 'function') {
    if (typeof ImageDecoderCtor.isTypeSupported === 'function') {
      try {
        const supported = await ImageDecoderCtor.isTypeSupported(mime);
        if (supported) return { supported: true, backend: 'image-decoder', reason: null };
      } catch (error) {
        log.info(`ImageDecoder.isTypeSupported failed for ${mime} (${error && error.name})`);
      }
    } else {
      return { supported: true, backend: 'image-decoder', reason: null };
    }
  }
  if (format === 'gif') {
    return { supported: true, backend: 'gif-js', reason: null };
  }
  if (format === 'apng') {
    const canRasterPng = typeof win?.createImageBitmap === 'function';
    if (canRasterPng) return { supported: true, backend: 'apng-js', reason: null };
    return { supported: false, backend: null, reason: 'apng-decode-unavailable' };
  }
  if (format === 'webp') {
    return { supported: false, backend: null, reason: 'webp-decode-unavailable' };
  }
  return { supported: false, backend: null, reason: 'animation-decode-unavailable' };
}

function lzwDecode(minCodeSize, data, pixelCount) {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  const prefix = new Int32Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint8Array(4096);
  for (let i = 0; i < clearCode; i += 1) suffix[i] = i;

  const out = new Uint8Array(pixelCount);
  let outIdx = 0;
  let bitBuf = 0;
  let bitCount = 0;
  let bytePos = 0;
  let prevCode = -1;
  let firstChar = 0;

  const reset = () => {
    codeSize = minCodeSize + 1;
    nextCode = eoiCode + 1;
    prevCode = -1;
  };

  while (outIdx < pixelCount) {
    while (bitCount < codeSize && bytePos < data.length) {
      bitBuf |= data[bytePos] << bitCount;
      bitCount += 8;
      bytePos += 1;
    }
    if (bitCount < codeSize) break;
    const code = bitBuf & ((1 << codeSize) - 1);
    bitBuf >>>= codeSize;
    bitCount -= codeSize;

    if (code === clearCode) { reset(); continue; }
    if (code === eoiCode) break;
    if (prevCode === -1) {
      out[outIdx++] = suffix[code];
      prevCode = code;
      firstChar = code;
      continue;
    }
    let inCode = code;
    let stackTop = 0;
    if (code >= nextCode) {
      stack[stackTop++] = firstChar;
      inCode = prevCode;
    }
    while (inCode >= clearCode && stackTop < 4096) {
      stack[stackTop++] = suffix[inCode];
      inCode = prefix[inCode];
    }
    firstChar = suffix[inCode];
    stack[stackTop++] = firstChar;
    while (stackTop > 0 && outIdx < pixelCount) {
      out[outIdx++] = stack[--stackTop];
    }
    if (nextCode < 4096) {
      prefix[nextCode] = prevCode;
      suffix[nextCode] = firstChar;
      nextCode += 1;
      if (nextCode === (1 << codeSize) && codeSize < 12) codeSize += 1;
    }
    prevCode = code;
  }
  return out;
}

function readGifSubBlocks(bytes, frame) {
  const compressed = new Uint8Array(frame.compressedLength);
  let pos = frame.dataStart;
  let off = 0;
  while (pos < frame.dataEnd && pos < bytes.length) {
    const sz = bytes[pos];
    pos += 1;
    if (sz === 0) break;
    compressed.set(bytes.subarray(pos, pos + sz), off);
    off += sz;
    pos += sz;
  }
  return compressed;
}

function createGifJsDecoder(bytes, gifIndex, maxCacheBytes) {
  const { width, height, frames, durationsMs } = gifIndex;
  const frameByteSize = Math.max(4, width * height * 4);
  // Each cached entry holds the rendered frame RGBA and the post-disposal canvas state for fast forward resumes.
  const cache = createBoundedFrameCache({ maxBytes: maxCacheBytes });
  const working = new Uint8ClampedArray(frameByteSize);
  let cursor = -1;
  let closed = false;

  function applyGifFrame(frameIdx) {
    const f = frames[frameIdx];
    const previousSnapshot = f.disposal === 3 ? working.slice() : null;
    const compressed = readGifSubBlocks(bytes, f);
    const indices = lzwDecode(f.minCodeSize, compressed, f.fw * f.fh);
    const rowMap = new Int32Array(f.fh);
    if (f.interlaced) {
      const starts = [0, 4, 2, 1];
      const steps = [8, 8, 4, 2];
      let srcRow = 0;
      for (let pass = 0; pass < 4; pass += 1) {
        for (let y = starts[pass]; y < f.fh; y += steps[pass]) rowMap[srcRow++] = y;
      }
    } else {
      for (let y = 0; y < f.fh; y += 1) rowMap[y] = y;
    }

    for (let r = 0; r < f.fh; r += 1) {
      const destY = f.fy + rowMap[r];
      if (destY < 0 || destY >= height) continue;
      for (let x = 0; x < f.fw; x += 1) {
        const destX = f.fx + x;
        if (destX < 0 || destX >= width) continue;
        const idx = indices[r * f.fw + x];
        if (idx === f.transparentIndex || !f.palette || idx * 3 + 2 >= f.palette.length) continue;
        const dst = (destY * width + destX) * 4;
        working[dst] = f.palette[idx * 3];
        working[dst + 1] = f.palette[idx * 3 + 1];
        working[dst + 2] = f.palette[idx * 3 + 2];
        working[dst + 3] = 255;
      }
    }

    const rendered = working.slice();
    if (f.disposal === 2) {
      for (let y = 0; y < f.fh; y += 1) {
        const destY = f.fy + y;
        if (destY < 0 || destY >= height) continue;
        for (let x = 0; x < f.fw; x += 1) {
          const destX = f.fx + x;
          if (destX < 0 || destX >= width) continue;
          const dst = (destY * width + destX) * 4;
          working[dst] = 0;
          working[dst + 1] = 0;
          working[dst + 2] = 0;
          working[dst + 3] = 0;
        }
      }
    } else if (f.disposal === 3 && previousSnapshot) {
      working.set(previousSnapshot);
    }

    const postDisposal = working.slice();
    cache.set(frameIdx, { rendered, postDisposal }, frameByteSize * 2);
    cursor = frameIdx;
    return rendered;
  }

  async function getFrame(index) {
    if (closed) throw new Error('decoder-closed');
    const target = Math.max(0, Math.min(frames.length - 1, Math.trunc(index)));
    const hit = cache.get(target);
    if (hit) {
      return { index: target, width, height, durationMs: durationsMs[target], rgba: hit.rendered, source: null };
    }
    if (cursor < 0 || target < cursor) {
      // Resume from the nearest cached post-disposal state at or before target.
      let best = -1;
      for (const key of cache.keys()) {
        if (key < target && key > best) best = key;
      }
      if (best >= 0) {
        working.set(cache.get(best).postDisposal);
        cursor = best;
      } else {
        working.fill(0);
        cursor = -1;
      }
    }
    let rendered = null;
    for (let i = cursor + 1; i <= target; i += 1) {
      rendered = applyGifFrame(i);
    }
    return { index: target, width, height, durationMs: durationsMs[target], rgba: rendered, source: null };
  }

  return {
    supported: true,
    backend: 'gif-js',
    reason: null,
    format: 'gif',
    width,
    height,
    frameCount: frames.length,
    durationsMs: [...durationsMs],
    cacheStats: () => cache.stats(),
    getFrame,
    close() {
      closed = true;
      cache.clear();
    },
  };
}

function createApngJsDecoder(apngIndex, maxCacheBytes, { win = globalThis, decodePngFrame = null } = {}) {
  const { width, height, frames, durationsMs } = apngIndex;
  const frameByteSize = Math.max(4, width * height * 4);
  const cache = createBoundedFrameCache({
    maxBytes: maxCacheBytes,
    onEvict: (_key, item) => {
      closeFrameResource(item?.renderedBitmap);
      closeFrameResource(item?.postDisposalBitmap);
    },
  });
  let closed = false;

  const useCustomRgba = typeof decodePngFrame === 'function';
  let workingRgba = useCustomRgba ? new Uint8ClampedArray(frameByteSize) : null;
  let workingCanvas = null;
  let workingCtx = null;
  if (!useCustomRgba) {
    if (typeof win?.OffscreenCanvas === 'function') {
      workingCanvas = new win.OffscreenCanvas(width, height);
    } else if (win?.document) {
      workingCanvas = win.document.createElement('canvas');
      workingCanvas.width = width;
      workingCanvas.height = height;
    }
    workingCtx = workingCanvas?.getContext('2d') ?? null;
  }
  let cursor = -1;

  function compositeRgba(dst, dstW, dstH, src, srcW, srcH, xOff, yOff, blendOp) {
    for (let y = 0; y < srcH; y += 1) {
      const dy = yOff + y;
      if (dy < 0 || dy >= dstH) continue;
      for (let x = 0; x < srcW; x += 1) {
        const dx = xOff + x;
        if (dx < 0 || dx >= dstW) continue;
        const s = (y * srcW + x) * 4;
        const d = (dy * dstW + dx) * 4;
        if (blendOp === 0) {
          dst[d] = src[s];
          dst[d + 1] = src[s + 1];
          dst[d + 2] = src[s + 2];
          dst[d + 3] = src[s + 3];
        } else {
          const sa = src[s + 3] / 255;
          const da = dst[d + 3] / 255;
          const outA = sa + da * (1 - sa);
          if (outA <= 0) {
            dst[d] = 0; dst[d + 1] = 0; dst[d + 2] = 0; dst[d + 3] = 0;
          } else {
            dst[d] = Math.round((src[s] * sa + dst[d] * da * (1 - sa)) / outA);
            dst[d + 1] = Math.round((src[s + 1] * sa + dst[d + 1] * da * (1 - sa)) / outA);
            dst[d + 2] = Math.round((src[s + 2] * sa + dst[d + 2] * da * (1 - sa)) / outA);
            dst[d + 3] = Math.round(outA * 255);
          }
        }
      }
    }
  }

  async function applyApngFrame(frameIdx) {
    const f = frames[frameIdx];
    const pngBytes = buildApngFramePng(apngIndex, frameIdx);
    if (useCustomRgba) {
      const prev = f.disposeOp === 2 ? workingRgba.slice() : null;
      const frameRgba = await decodePngFrame(pngBytes, f, frameIdx);
      compositeRgba(workingRgba, width, height, frameRgba, f.width, f.height, f.xOffset, f.yOffset, f.blendOp);
      const rendered = workingRgba.slice();
      if (f.disposeOp === 1) {
        for (let y = 0; y < f.height; y += 1) {
          const dy = f.yOffset + y;
          if (dy < 0 || dy >= height) continue;
          for (let x = 0; x < f.width; x += 1) {
            const dx = f.xOffset + x;
            if (dx < 0 || dx >= width) continue;
            const d = (dy * width + dx) * 4;
            workingRgba[d] = 0; workingRgba[d + 1] = 0; workingRgba[d + 2] = 0; workingRgba[d + 3] = 0;
          }
        }
      } else if (f.disposeOp === 2 && prev) {
        workingRgba.set(prev);
      }
      const postDisposal = workingRgba.slice();
      cache.set(frameIdx, { renderedRgba: rendered, postDisposalRgba: postDisposal }, frameByteSize * 2);
      cursor = frameIdx;
      return { renderedRgba: rendered, renderedBitmap: null };
    }

    const bitmap = await win.createImageBitmap(new Blob([pngBytes], { type: 'image/png' }));
    let prevImageData = null;
    if (f.disposeOp === 2) {
      prevImageData = workingCtx.getImageData(0, 0, width, height);
    }
    if (f.blendOp === 0) {
      workingCtx.clearRect(f.xOffset, f.yOffset, f.width, f.height);
    }
    workingCtx.drawImage(bitmap, f.xOffset, f.yOffset, f.width, f.height);
    bitmap.close();

    const renderedBitmap = await win.createImageBitmap(workingCanvas);
    if (f.disposeOp === 1) {
      workingCtx.clearRect(f.xOffset, f.yOffset, f.width, f.height);
    } else if (f.disposeOp === 2 && prevImageData) {
      workingCtx.putImageData(prevImageData, 0, 0);
    }
    const postDisposalBitmap = await win.createImageBitmap(workingCanvas);
    cache.set(frameIdx, { renderedBitmap, postDisposalBitmap }, frameByteSize * 2);
    cursor = frameIdx;
    return { renderedRgba: null, renderedBitmap };
  }

  async function getFrame(index) {
    if (closed) throw new Error('decoder-closed');
    const target = Math.max(0, Math.min(frames.length - 1, Math.trunc(index)));
    const hit = cache.get(target);
    if (hit) {
      return {
        index: target,
        width,
        height,
        durationMs: durationsMs[target],
        rgba: hit.renderedRgba ?? null,
        source: hit.renderedBitmap ?? null,
      };
    }
    if (cursor < 0 || target < cursor) {
      let best = -1;
      for (const key of cache.keys()) {
        if (key < target && key > best) best = key;
      }
      if (best >= 0) {
        const snap = cache.get(best);
        if (useCustomRgba) {
          workingRgba.set(snap.postDisposalRgba);
        } else {
          workingCtx.clearRect(0, 0, width, height);
          workingCtx.drawImage(snap.postDisposalBitmap, 0, 0);
        }
        cursor = best;
      } else {
        if (useCustomRgba) workingRgba.fill(0);
        else workingCtx.clearRect(0, 0, width, height);
        cursor = -1;
      }
    }
    let last = null;
    for (let i = cursor + 1; i <= target; i += 1) {
      last = await applyApngFrame(i);
    }
    return {
      index: target,
      width,
      height,
      durationMs: durationsMs[target],
      rgba: last?.renderedRgba ?? null,
      source: last?.renderedBitmap ?? null,
    };
  }

  return {
    supported: true,
    backend: 'apng-js',
    reason: null,
    format: 'apng',
    width,
    height,
    frameCount: frames.length,
    durationsMs: [...durationsMs],
    cacheStats: () => cache.stats(),
    getFrame,
    close() {
      closed = true;
      cache.clear();
    },
  };
}

async function createImageDecoderBackend(bytes, mime, info, maxCacheBytes, win) {
  const decoder = new win.ImageDecoder({ data: bytes, type: mime });
  await decoder.tracks.ready;
  const track = decoder.tracks.selectedTrack;
  const frameCount = Math.max(info.frameCount || 0, track?.frameCount || 1);
  let width = info.width || 0;
  let height = info.height || 0;
  const durationsMs = Array.from({ length: frameCount }, (_, i) => info.durationsMs?.[i] ?? DEFAULT_FRAME_DELAY_MS);
  const cache = createBoundedFrameCache({
    maxBytes: maxCacheBytes,
    onEvict: (_key, item) => closeFrameResource(item?.source),
  });
  let closed = false;

  async function getFrame(index) {
    if (closed) throw new Error('decoder-closed');
    const target = Math.max(0, Math.min(frameCount - 1, Math.trunc(index)));
    const hit = cache.get(target);
    if (hit) {
      return {
        index: target,
        width: hit.width,
        height: hit.height,
        durationMs: durationsMs[target],
        source: hit.source,
        rgba: hit.rgba,
      };
    }
    const result = await decoder.decode({ frameIndex: target });
    const vf = result.image;
    const fw = vf.displayWidth || vf.codedWidth || width;
    const fh = vf.displayHeight || vf.codedHeight || height;
    width = width || fw;
    height = height || fh;
    if (Number.isFinite(vf.duration) && vf.duration > 0) {
      durationsMs[target] = normalizeDelayMs(vf.duration / 1000);
    }
    let source = null;
    let rgba = null;
    if (typeof win?.createImageBitmap === 'function') {
      source = await win.createImageBitmap(vf);
    } else if (typeof vf.copyTo === 'function') {
      rgba = new Uint8ClampedArray(fw * fh * 4);
      await vf.copyTo(rgba, { format: 'RGBA' });
    }
    closeFrameResource(vf);
    const approxBytes = Math.max(4, fw * fh * 4);
    cache.set(target, { width: fw, height: fh, source, rgba }, approxBytes);
    return { index: target, width: fw, height: fh, durationMs: durationsMs[target], source, rgba };
  }

  return {
    supported: true,
    backend: 'image-decoder',
    reason: null,
    format: info.format,
    width,
    height,
    frameCount,
    durationsMs,
    cacheStats: () => cache.stats(),
    getFrame,
    close() {
      closed = true;
      cache.clear();
      closeFrameResource(decoder);
    },
  };
}

export async function openAnimationDecoder({
  bytes,
  mime = '',
  name = '',
  maxCacheBytes = DEFAULT_CACHE_MAX_BYTES,
  win = globalThis,
  decodePngFrame = null,
} = {}) {
  const info = inspectAnimatedImage(bytes, name);
  if (!info.animated || info.frameCount <= 1) {
    return {
      supported: false,
      animated: false,
      backend: null,
      reason: 'not-animated',
      format: info.format,
      width: info.width,
      height: info.height,
      frameCount: info.frameCount,
      durationsMs: info.durationsMs,
      close() {},
    };
  }
  const resolvedMime = mime || mimeForFormat(info.format);
  const support = await probeAnimationFrameSupport(info.format, win);

  if (support.backend === 'image-decoder') {
    try {
      const dec = await createImageDecoderBackend(bytes, resolvedMime, info, maxCacheBytes, win);
      return { ...dec, animated: true };
    } catch (error) {
      log.info(`ImageDecoder open fell back for ${info.format} (${error && error.name})`);
    }
  }
  if (info.format === 'gif' && info.index) {
    return { ...createGifJsDecoder(bytes, info.index, maxCacheBytes), animated: true };
  }
  if (info.format === 'apng' && info.index && (typeof decodePngFrame === 'function' || typeof win?.createImageBitmap === 'function')) {
    return { ...createApngJsDecoder(info.index, maxCacheBytes, { win, decodePngFrame }), animated: true };
  }
  return {
    supported: false,
    animated: true,
    backend: null,
    reason: info.format === 'webp' ? 'webp-decode-unavailable' : 'animation-decode-unavailable',
    format: info.format,
    width: info.width,
    height: info.height,
    frameCount: info.frameCount,
    durationsMs: info.durationsMs,
    close() {},
  };
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Pure-JS spec-compliant PNG encoder (zlib stored blocks) used when canvas PNG encoding is unavailable.
export function encodeRgbaToPng(rgba, width, height) {
  const rowBytes = width * 4;
  const raw = new Uint8Array((rowBytes + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const outRow = y * (rowBytes + 1);
    raw[outRow] = 0; // filter type None
    raw.set(rgba.subarray(y * rowBytes, (y + 1) * rowBytes), outRow + 1);
  }
  const blockMax = 65535;
  const blockCount = Math.max(1, Math.ceil(raw.length / blockMax));
  const zlib = new Uint8Array(2 + raw.length + blockCount * 5 + 4);
  zlib[0] = 0x78;
  zlib[1] = 0x01;
  let zOff = 2;
  let rOff = 0;
  for (let b = 0; b < blockCount; b += 1) {
    const len = Math.min(blockMax, raw.length - rOff);
    const isFinal = b === blockCount - 1 ? 1 : 0;
    zlib[zOff] = isFinal;
    zlib[zOff + 1] = len & 0xff;
    zlib[zOff + 2] = (len >> 8) & 0xff;
    const nlen = (~len) & 0xffff;
    zlib[zOff + 3] = nlen & 0xff;
    zlib[zOff + 4] = (nlen >> 8) & 0xff;
    zlib.set(raw.subarray(rOff, rOff + len), zOff + 5);
    zOff += 5 + len;
    rOff += len;
  }
  writeU32be(zlib, zOff, adler32(raw));

  const ihdr = new Uint8Array(13);
  writeU32be(ihdr, 0, width);
  writeU32be(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const chunks = [
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', zlib),
    makePngChunk('IEND', new Uint8Array(0)),
  ];
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

export async function encodeFrameToPngBytes(frame, { doc = globalThis.document, OffscreenCanvasCtor = globalThis.OffscreenCanvas } = {}) {
  if (!frame || !(frame.width > 0 && frame.height > 0)) throw new Error('empty-frame');
  if (doc && typeof doc.createElement === 'function') {
    const canvas = doc.createElement('canvas');
    canvas.width = frame.width;
    canvas.height = frame.height;
    const ctx = canvas.getContext('2d');
    if (ctx && typeof canvas.toBlob === 'function') {
      if (frame.source) {
        ctx.drawImage(frame.source, 0, 0, frame.width, frame.height);
      } else if (frame.rgba) {
        const imgData = ctx.createImageData(frame.width, frame.height);
        imgData.data.set(frame.rgba);
        ctx.putImageData(imgData, 0, 0);
      }
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (blob) return new Uint8Array(await blob.arrayBuffer());
    }
  }
  if (typeof OffscreenCanvasCtor === 'function') {
    const canvas = new OffscreenCanvasCtor(frame.width, frame.height);
    const ctx = canvas.getContext('2d');
    if (ctx && typeof canvas.convertToBlob === 'function') {
      if (frame.source) ctx.drawImage(frame.source, 0, 0, frame.width, frame.height);
      else if (frame.rgba) ctx.putImageData(new ImageData(new Uint8ClampedArray(frame.rgba), frame.width, frame.height), 0, 0);
      const blob = await canvas.convertToBlob({ type: 'image/png' });
      return new Uint8Array(await blob.arrayBuffer());
    }
  }
  if (frame.rgba) {
    return encodeRgbaToPng(frame.rgba, frame.width, frame.height);
  }
  throw new Error('png-encode-unavailable');
}

function cleanStem(originalName) {
  const raw = String(originalName || 'animation');
  const dot = raw.lastIndexOf('.');
  const stem = (dot > 0 ? raw.slice(0, dot) : raw).replace(/[\\/:*?"<>|]+/gu, '_').trim();
  return stem || 'animation';
}

export function framePngFilename(originalName, frameIndex, frameCount = 1) {
  const pad = Math.max(4, String(Math.max(1, frameCount)).length);
  const num = String(Math.max(1, Math.trunc(frameIndex) + 1)).padStart(pad, '0');
  return `${cleanStem(originalName)}_frame_${num}.png`;
}

export function framesZipFilename(originalName) {
  return `${cleanStem(originalName)}_frames.zip`;
}

export async function exportAllFramesToZip({
  decoder,
  originalName,
  encodeFrameFn = encodeFrameToPngBytes,
  signal = null,
  onProgress = null,
  yieldBetweenFrames = true,
}) {
  if (!decoder || !decoder.supported || !(decoder.frameCount > 0)) {
    return { ok: false, reason: 'decoder-unavailable' };
  }
  const total = decoder.frameCount;
  const entries = [];
  for (let i = 0; i < total; i += 1) {
    if (signal?.aborted) return { ok: false, cancelled: true };
    const frame = await decoder.getFrame(i);
    if (signal?.aborted) return { ok: false, cancelled: true };
    const pngBytes = await encodeFrameFn(frame);
    if (signal?.aborted) return { ok: false, cancelled: true };
    entries.push({
      name: framePngFilename(originalName, i, total),
      data: pngBytes,
    });
    onProgress?.({ done: i + 1, total });
    if (yieldBetweenFrames && i + 1 < total) {
      await yieldTick();
    }
  }
  if (signal?.aborted) return { ok: false, cancelled: true };
  const zipBytes = createZip(entries);
  return {
    ok: true,
    filename: framesZipFilename(originalName),
    zipBytes,
    frameCount: total,
  };
}
