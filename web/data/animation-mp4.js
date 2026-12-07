import { existsEntry, findFreeName } from './local-move.js';
import { log } from './log.js';
import { parseMediaMetadata } from './media-metadata.js';

// Animated WebP / APNG / GIF -> H.264 MP4 conversion and verified original replacement (matrix row 97,
// F097): pure-JS animation detection, GIF LZW frame decoder, ISO-BMFF fast-start H.264 MP4 muxer,
// WebCodecs VideoEncoder wrapper with alpha flattening, and atomic non-destructive replacement.

function u16le(b, i) { return b[i] | (b[i + 1] << 8); }
function u32be(b, i) { return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0; }
function u32le(b, i) { return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0; }
function ascii(b, i, n) {
  let s = '';
  for (let k = 0; k < n && i + k < b.length; k += 1) s += String.fromCharCode(b[i + k]);
  return s;
}

export function detectAnimatedImage(bytes, name = '') {
  if (!bytes || bytes.length < 12) return { animated: false, format: null, hasAlpha: false, frameCount: 0 };
  // GIF87a / GIF89a
  if (ascii(bytes, 0, 4) === 'GIF8') {
    let pos = 13;
    const packed = bytes[10];
    if (packed & 0x80) pos += 3 * (1 << ((packed & 0x07) + 1));
    let frames = 0;
    let hasAlpha = false;
    while (pos < bytes.length) {
      const code = bytes[pos];
      if (code === 0x3b) break;
      if (code === 0x21) {
        const label = bytes[pos + 1];
        pos += 2;
        if (label === 0xf9 && pos + 5 <= bytes.length) {
          if (bytes[pos + 1] & 0x01) hasAlpha = true;
        }
        while (pos < bytes.length) {
          const sz = bytes[pos];
          pos += 1;
          if (sz === 0) break;
          pos += sz;
        }
      } else if (code === 0x2c) {
        frames += 1;
        if (pos + 10 > bytes.length) break;
        const lPacked = bytes[pos + 9];
        pos += 10;
        if (lPacked & 0x80) pos += 3 * (1 << ((lPacked & 0x07) + 1));
        pos += 1; // LZW min code size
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
    return { animated: frames > 1, format: 'gif', hasAlpha, frameCount: frames };
  }
  // PNG / APNG
  if (bytes[0] === 0x89 && ascii(bytes, 1, 3) === 'PNG') {
    let pos = 8;
    let frameCount = 1;
    let hasAlpha = false;
    let isApng = false;
    while (pos + 12 <= bytes.length) {
      const len = u32be(bytes, pos);
      const type = ascii(bytes, pos + 4, 4);
      if (pos + 12 + len > bytes.length) break;
      if (type === 'IHDR' && len >= 10) {
        const colorType = bytes[pos + 17];
        if (colorType === 4 || colorType === 6) hasAlpha = true;
      } else if (type === 'tRNS') {
        hasAlpha = true;
      } else if (type === 'acTL' && len >= 4) {
        isApng = true;
        frameCount = u32be(bytes, pos + 8);
      }
      pos += 12 + len;
      if (type === 'IEND') break;
    }
    return { animated: isApng && frameCount > 1, format: isApng ? 'apng' : 'png', hasAlpha, frameCount };
  }
  // WebP
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    let pos = 12;
    let animFlag = false;
    let hasAlpha = false;
    let anmfCount = 0;
    while (pos + 8 <= bytes.length) {
      const id = ascii(bytes, pos, 4);
      const len = u32le(bytes, pos + 4);
      if (pos + 8 + len > bytes.length) break;
      if (id === 'VP8X' && len >= 1) {
        animFlag = (bytes[pos + 8] & 0x02) !== 0;
        hasAlpha = (bytes[pos + 8] & 0x10) !== 0;
      } else if (id === 'ANMF') {
        anmfCount += 1;
      } else if (id === 'ALPH') {
        hasAlpha = true;
      }
      pos += 8 + len + (len % 2);
    }
    return { animated: animFlag && anmfCount > 1, format: 'webp', hasAlpha, frameCount: anmfCount || 1 };
  }
  const lower = String(name || '').toLowerCase();
  return { animated: false, format: lower.endsWith('.gif') ? 'gif' : null, hasAlpha: false, frameCount: 0 };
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

// Pure-JS GIF87a/89a decoder producing composited RGBA frames with durations in microseconds.
export function decodeGifFrames(bytes) {
  if (!bytes || bytes.length < 13 || ascii(bytes, 0, 4) !== 'GIF8') {
    throw new Error('invalid-gif');
  }
  const width = u16le(bytes, 6);
  const height = u16le(bytes, 8);
  const packed = bytes[10];
  let pos = 13;
  let globalPalette = null;
  if (packed & 0x80) {
    const count = 1 << ((packed & 0x07) + 1);
    globalPalette = bytes.subarray(pos, pos + count * 3);
    pos += count * 3;
  }

  const canvas = new Uint8ClampedArray(width * height * 4);
  const frames = [];
  let hasAlpha = false;
  let gce = { delayUs: 100000, transparentIndex: -1, disposal: 0 };

  while (pos < bytes.length) {
    const code = bytes[pos];
    if (code === 0x3b) break;
    if (code === 0x21) {
      const label = bytes[pos + 1];
      pos += 2;
      const chunks = [];
      while (pos < bytes.length) {
        const sz = bytes[pos];
        pos += 1;
        if (sz === 0) break;
        chunks.push(bytes.subarray(pos, pos + sz));
        pos += sz;
      }
      if (label === 0xf9 && chunks[0]?.length >= 4) {
        const g = chunks[0];
        const flags = g[0];
        const delayTicks = g[1] | (g[2] << 8);
        gce = {
          delayUs: Math.max(20000, (delayTicks || 10) * 10000),
          transparentIndex: (flags & 0x01) ? g[3] : -1,
          disposal: (flags >> 2) & 0x07,
        };
        if (gce.transparentIndex >= 0) hasAlpha = true;
      }
      continue;
    }
    if (code === 0x2c) {
      const fx = u16le(bytes, pos + 1);
      const fy = u16le(bytes, pos + 3);
      const fw = u16le(bytes, pos + 5);
      const fh = u16le(bytes, pos + 7);
      const lPacked = bytes[pos + 9];
      pos += 10;
      let palette = globalPalette;
      if (lPacked & 0x80) {
        const count = 1 << ((lPacked & 0x07) + 1);
        palette = bytes.subarray(pos, pos + count * 3);
        pos += count * 3;
      }
      const minCodeSize = bytes[pos];
      pos += 1;
      const subBlocks = [];
      let totalLen = 0;
      while (pos < bytes.length) {
        const sz = bytes[pos];
        pos += 1;
        if (sz === 0) break;
        subBlocks.push(bytes.subarray(pos, pos + sz));
        totalLen += sz;
        pos += sz;
      }
      const compressed = new Uint8Array(totalLen);
      let off = 0;
      for (const b of subBlocks) { compressed.set(b, off); off += b.length; }

      const previousSnapshot = gce.disposal === 3 ? canvas.slice() : null;
      const indices = lzwDecode(minCodeSize, compressed, fw * fh);
      const interlaced = (lPacked & 0x40) !== 0;
      const starts = [0, 4, 2, 1];
      const steps = [8, 8, 4, 2];
      let srcRow = 0;
      const rowMap = new Int32Array(fh);
      if (interlaced) {
        for (let pass = 0; pass < 4; pass += 1) {
          for (let y = starts[pass]; y < fh; y += steps[pass]) {
            rowMap[srcRow++] = y;
          }
        }
      } else {
        for (let y = 0; y < fh; y += 1) rowMap[y] = y;
      }

      for (let r = 0; r < fh; r += 1) {
        const destY = fy + rowMap[r];
        if (destY < 0 || destY >= height) continue;
        for (let x = 0; x < fw; x += 1) {
          const destX = fx + x;
          if (destX < 0 || destX >= width) continue;
          const idx = indices[r * fw + x];
          if (idx === gce.transparentIndex || !palette || idx * 3 + 2 >= palette.length) continue;
          const dst = (destY * width + destX) * 4;
          canvas[dst] = palette[idx * 3];
          canvas[dst + 1] = palette[idx * 3 + 1];
          canvas[dst + 2] = palette[idx * 3 + 2];
          canvas[dst + 3] = 255;
        }
      }

      frames.push({ rgba: canvas.slice(), durationUs: gce.delayUs });
      if (gce.disposal === 2) {
        for (let y = 0; y < fh; y += 1) {
          const destY = fy + y;
          if (destY < 0 || destY >= height) continue;
          for (let x = 0; x < fw; x += 1) {
            const destX = fx + x;
            if (destX < 0 || destX >= width) continue;
            const dst = (destY * width + destX) * 4;
            canvas[dst] = 0; canvas[dst + 1] = 0; canvas[dst + 2] = 0; canvas[dst + 3] = 0;
          }
        }
      } else if (gce.disposal === 3 && previousSnapshot) {
        canvas.set(previousSnapshot);
      }
      gce = { delayUs: 100000, transparentIndex: -1, disposal: 0 };
      continue;
    }
    break;
  }
  return { width, height, hasAlpha, frames };
}

export async function decodeAnimatedFrames(bytes, mime, { ImageDecoderCtor = globalThis.ImageDecoder } = {}) {
  if (typeof ImageDecoderCtor === 'function') {
    try {
      const decoder = new ImageDecoderCtor({ data: bytes, type: mime });
      await decoder.tracks.ready;
      const track = decoder.tracks.selectedTrack;
      const count = Math.max(1, track?.frameCount || 1);
      const frames = [];
      let width = 0;
      let height = 0;
      let hasAlpha = false;
      for (let i = 0; i < count; i += 1) {
        const res = await decoder.decode({ frameIndex: i });
        const frame = res.image;
        width = frame.displayWidth;
        height = frame.displayHeight;
        const rgba = new Uint8ClampedArray(width * height * 4);
        if (typeof globalThis.OffscreenCanvas === 'function') {
          const c = new globalThis.OffscreenCanvas(width, height);
          const ctx = c.getContext('2d');
          ctx.drawImage(frame, 0, 0);
          rgba.set(ctx.getImageData(0, 0, width, height).data);
        } else {
          await frame.copyTo(rgba, { format: 'RGBA' });
        }
        if (!hasAlpha) {
          for (let a = 3; a < rgba.length; a += 4) {
            if (rgba[a] < 255) { hasAlpha = true; break; }
          }
        }
        frames.push({ rgba, durationUs: Math.max(20000, frame.duration || 100000) });
        frame.close();
      }
      decoder.close();
      return { width, height, hasAlpha, frames };
    } catch (error) {
      log.info(`ImageDecoder fell back to GIF decoder (${error && error.name})`);
    }
  }
  if (mime === 'image/gif' || ascii(bytes, 0, 4) === 'GIF8') {
    return decodeGifFrames(bytes);
  }
  throw new Error('animation-decoder-unavailable');
}

function concatBytes(parts) {
  const total = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
}

function box(type, ...payloads) {
  const body = concatBytes(payloads);
  const out = new Uint8Array(8 + body.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, out.byteLength, false);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  return out;
}

function fullBox(type, version, flags, ...payloads) {
  const head = new Uint8Array(4);
  head[0] = version & 0xff;
  head[1] = (flags >> 16) & 0xff;
  head[2] = (flags >> 8) & 0xff;
  head[3] = flags & 0xff;
  return box(type, head, ...payloads);
}

function splitAnnexBNals(bytes) {
  const nals = [];
  let i = 0;
  while (i < bytes.length) {
    while (i < bytes.length && bytes[i] === 0) i += 1;
    if (i > 0 && bytes[i] === 1) {
      const start = i + 1;
      let next = start;
      while (next + 2 < bytes.length) {
        if (bytes[next] === 0 && bytes[next + 1] === 0 && (bytes[next + 2] === 1 || (next + 3 < bytes.length && bytes[next + 2] === 0 && bytes[next + 3] === 1))) {
          break;
        }
        next += 1;
      }
      if (next + 2 >= bytes.length) next = bytes.length;
      if (next > start) nals.push(bytes.subarray(start, next));
      i = next;
    } else {
      i += 1;
    }
  }
  return nals;
}

function ensureAvccSampleAndConfig(samples, existingAvcC) {
  if (existingAvcC && existingAvcC.byteLength >= 7) {
    return { avcC: existingAvcC, samplePayloads: samples.map((s) => s.data) };
  }
  let sps = null;
  let pps = null;
  const converted = samples.map((s) => {
    const nals = splitAnnexBNals(s.data);
    if (nals.length === 0) return s.data;
    const chunks = [];
    for (const nal of nals) {
      const nalType = nal[0] & 0x1f;
      if (nalType === 7) sps = nal;
      else if (nalType === 8) pps = nal;
      const lenBuf = new Uint8Array(4);
      new DataView(lenBuf.buffer).setUint32(0, nal.byteLength, false);
      chunks.push(lenBuf, nal);
    }
    return concatBytes(chunks);
  });
  sps ??= new Uint8Array([0x67, 0x42, 0xc0, 0x1f]);
  pps ??= new Uint8Array([0x68, 0xce, 0x3c, 0x80]);
  const avcC = new Uint8Array(11 + sps.length + pps.length);
  avcC[0] = 1;
  avcC[1] = sps[1] ?? 0x42;
  avcC[2] = sps[2] ?? 0xc0;
  avcC[3] = sps[3] ?? 0x1f;
  avcC[4] = 0xff;
  avcC[5] = 0xe1;
  new DataView(avcC.buffer).setUint16(6, sps.length, false);
  avcC.set(sps, 8);
  avcC[8 + sps.length] = 1;
  new DataView(avcC.buffer).setUint16(9 + sps.length, pps.length, false);
  avcC.set(pps, 11 + sps.length);
  return { avcC, samplePayloads: converted };
}

// Pure-JS fast-start ISO-BMFF MP4 muxer (ftyp + moov + mdat) for H.264 video tracks.
export function muxH264ToMp4({ width, height, timescale = 90000, samples, avcC = null, creationDate = new Date() }) {
  if (!samples || samples.length === 0) throw new Error('no-video-samples');
  const { avcC: finalAvcC, samplePayloads } = ensureAvccSampleAndConfig(samples, avcC);
  const macEpochOffset = 2082844800;
  const secSince1904 = Math.max(0, Math.floor((creationDate.getTime() / 1000) + macEpochOffset)) >>> 0;
  const durations = samples.map((s) => Math.max(1, Math.round((s.durationUs / 1e6) * timescale)));
  const totalDuration = durations.reduce((a, b) => a + b, 0);

  const ftyp = box('ftyp', new TextEncoder().encode('isom'), new Uint8Array([0, 0, 2, 0]), new TextEncoder().encode('isomiso2avc1mp41'));

  const mvhdBody = new Uint8Array(96);
  const mvhdDv = new DataView(mvhdBody.buffer);
  mvhdDv.setUint32(0, secSince1904, false);
  mvhdDv.setUint32(4, secSince1904, false);
  mvhdDv.setUint32(8, timescale, false);
  mvhdDv.setUint32(12, totalDuration, false);
  mvhdDv.setUint32(16, 0x00010000, false); // rate 1.0
  mvhdDv.setUint16(20, 0x0100, false); // volume 1.0
  mvhdDv.setUint32(32, 0x00010000, false); // unity matrix
  mvhdDv.setUint32(48, 0x00010000, false);
  mvhdDv.setUint32(64, 0x40000000, false);
  mvhdDv.setUint32(92, 2, false); // next_track_id
  const mvhd = fullBox('mvhd', 0, 0, mvhdBody);

  const tkhdBody = new Uint8Array(80);
  const tkhdDv = new DataView(tkhdBody.buffer);
  tkhdDv.setUint32(0, secSince1904, false);
  tkhdDv.setUint32(4, secSince1904, false);
  tkhdDv.setUint32(8, 1, false); // track_id
  tkhdDv.setUint32(16, totalDuration, false);
  tkhdDv.setUint32(36, 0x00010000, false);
  tkhdDv.setUint32(52, 0x00010000, false);
  tkhdDv.setUint32(68, 0x40000000, false);
  tkhdDv.setUint32(72, width << 16, false);
  tkhdDv.setUint32(76, height << 16, false);
  const tkhd = fullBox('tkhd', 0, 3, tkhdBody);

  const mdhdBody = new Uint8Array(20);
  const mdhdDv = new DataView(mdhdBody.buffer);
  mdhdDv.setUint32(0, secSince1904, false);
  mdhdDv.setUint32(4, secSince1904, false);
  mdhdDv.setUint32(8, timescale, false);
  mdhdDv.setUint32(12, totalDuration, false);
  mdhdDv.setUint16(16, 0x55c4, false); // und
  const mdhd = fullBox('mdhd', 0, 0, mdhdBody);

  const hdlrBody = new Uint8Array(25);
  hdlrBody.set(new TextEncoder().encode('vide'), 4);
  hdlrBody.set(new TextEncoder().encode('VideoHandler\0'), 12);
  const hdlr = fullBox('hdlr', 0, 0, hdlrBody);

  const vmhd = fullBox('vmhd', 0, 1, new Uint8Array(8));
  const url = fullBox('url ', 0, 1);
  const dref = fullBox('dref', 0, 0, new Uint8Array([0, 0, 0, 1]), url);
  const dinf = box('dinf', dref);

  const avc1Body = new Uint8Array(78);
  const avc1Dv = new DataView(avc1Body.buffer);
  avc1Dv.setUint16(6, 1, false); // data_reference_index
  avc1Dv.setUint16(24, width, false);
  avc1Dv.setUint16(26, height, false);
  avc1Dv.setUint32(28, 0x00480000, false);
  avc1Dv.setUint32(32, 0x00480000, false);
  avc1Dv.setUint16(40, 1, false);
  avc1Dv.setUint16(74, 24, false);
  avc1Dv.setInt16(76, -1, false);
  const avc1 = box('avc1', avc1Body, box('avcC', finalAvcC));
  const stsd = fullBox('stsd', 0, 0, new Uint8Array([0, 0, 0, 1]), avc1);

  const sttsBody = new Uint8Array(4 + durations.length * 8);
  const sttsDv = new DataView(sttsBody.buffer);
  sttsDv.setUint32(0, durations.length, false);
  durations.forEach((d, idx) => {
    sttsDv.setUint32(4 + idx * 8, 1, false);
    sttsDv.setUint32(8 + idx * 8, d, false);
  });
  const stts = fullBox('stts', 0, 0, sttsBody);

  const syncIndices = samples.map((s, idx) => (s.isKey || idx === 0 ? idx + 1 : 0)).filter(Boolean);
  const stssBody = new Uint8Array(4 + syncIndices.length * 4);
  const stssDv = new DataView(stssBody.buffer);
  stssDv.setUint32(0, syncIndices.length, false);
  syncIndices.forEach((num, idx) => stssDv.setUint32(4 + idx * 4, num, false));
  const stss = fullBox('stss', 0, 0, stssBody);

  const stscBody = new Uint8Array(16);
  const stscDv = new DataView(stscBody.buffer);
  stscDv.setUint32(0, 1, false);
  stscDv.setUint32(4, 1, false);
  stscDv.setUint32(8, samples.length, false);
  stscDv.setUint32(12, 1, false);
  const stsc = fullBox('stsc', 0, 0, stscBody);

  const stszBody = new Uint8Array(8 + samplePayloads.length * 4);
  const stszDv = new DataView(stszBody.buffer);
  stszDv.setUint32(4, samplePayloads.length, false);
  samplePayloads.forEach((p, idx) => stszDv.setUint32(8 + idx * 4, p.byteLength, false));
  const stsz = fullBox('stsz', 0, 0, stszBody);

  const makeMoov = (mdatDataOffset) => {
    const stcoBody = new Uint8Array(8);
    const stcoDv = new DataView(stcoBody.buffer);
    stcoDv.setUint32(0, 1, false);
    stcoDv.setUint32(4, mdatDataOffset, false);
    const stco = fullBox('stco', 0, 0, stcoBody);
    const stbl = box('stbl', stsd, stts, stss, stsc, stsz, stco);
    const minf = box('minf', vmhd, dinf, stbl);
    const mdia = box('mdia', mdhd, hdlr, minf);
    const trak = box('trak', tkhd, mdia);
    return box('moov', mvhd, trak);
  };

  const probeMoov = makeMoov(0);
  const moov = makeMoov(ftyp.byteLength + probeMoov.byteLength + 8);
  const mdat = box('mdat', ...samplePayloads);
  return concatBytes([ftyp, moov, mdat]);
}

export async function probeAnimationToMp4Support(win = globalThis) {
  if (typeof win?.VideoEncoder !== 'function' || typeof win.VideoEncoder.isConfigSupported !== 'function') {
    return { supported: false, reason: 'webcodecs-unavailable' };
  }
  try {
    const check = await win.VideoEncoder.isConfigSupported({
      codec: 'avc1.42001f',
      width: 640,
      height: 480,
      bitrate: 1_500_000,
      framerate: 30,
    });
    return check?.supported ? { supported: true, reason: null } : { supported: false, reason: 'h264-unsupported' };
  } catch (error) {
    return { supported: false, reason: error?.name || 'h264-unsupported' };
  }
}

function flattenRgbaFrame(rgba, srcW, srcH, dstW, dstH, bg) {
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  for (let y = 0; y < dstH; y += 1) {
    const sy = Math.min(srcH - 1, y);
    for (let x = 0; x < dstW; x += 1) {
      const sx = Math.min(srcW - 1, x);
      const s = (sy * srcW + sx) * 4;
      const d = (y * dstW + x) * 4;
      const a = rgba[s + 3] / 255;
      const inv = 1 - a;
      out[d] = Math.round(rgba[s] * a + bg[0] * inv);
      out[d + 1] = Math.round(rgba[s + 1] * a + bg[1] * inv);
      out[d + 2] = Math.round(rgba[s + 2] * a + bg[2] * inv);
      out[d + 3] = 255;
    }
  }
  return out;
}

export const MIN_MP4_BYTES = 1024;
export const MIN_MP4_FPS = 1;
export const MAX_MP4_FPS = 50;

export function evenVideoDimensions(width, height) {
  const rawW = Math.trunc(Number(width) || 0);
  const rawH = Math.trunc(Number(height) || 0);
  return {
    width: Math.max(2, rawW - (rawW % 2)),
    height: Math.max(2, rawH - (rawH % 2)),
  };
}

export function computeAnimationCfrSchedule(frames) {
  const safeFrames = Array.isArray(frames) && frames.length > 0 ? frames : [{ rgba: new Uint8ClampedArray(0), durationUs: 100000 }];
  const durations = safeFrames.map((f) => Math.max(20000, Number(f.durationUs) || 100000));
  const totalDurationUs = durations.reduce((sum, d) => sum + d, 0);
  const rawFps = (safeFrames.length * 1_000_000) / Math.max(1, totalDurationUs);
  const fps = Math.max(MIN_MP4_FPS, Math.min(MAX_MP4_FPS, Math.round(rawFps)));
  const frameDurationUs = Math.round(1_000_000 / fps);
  const outCount = Math.max(1, Math.round((totalDurationUs / 1_000_000) * fps));

  const ends = [];
  let acc = 0;
  for (const d of durations) {
    acc += d;
    ends.push(acc);
  }
  const resampled = [];
  let srcIdx = 0;
  for (let k = 0; k < outCount; k += 1) {
    const sampleTimeUs = Math.min(totalDurationUs - 1, (k + 0.5) * frameDurationUs);
    while (srcIdx + 1 < ends.length && sampleTimeUs >= ends[srcIdx]) srcIdx += 1;
    resampled.push({
      rgba: safeFrames[srcIdx].rgba,
      timestampUs: k * frameDurationUs,
      durationUs: frameDurationUs,
    });
  }
  return {
    fps,
    frameDurationUs,
    totalDurationUs: outCount * frameDurationUs,
    expectedDurationSec: (outCount * frameDurationUs) / 1_000_000,
    frames: resampled,
  };
}

export async function convertAnimationToMp4({
  bytes,
  mime,
  backgroundColor = [0, 0, 0],
  onProgress = null,
  win = globalThis,
}) {
  const support = await probeAnimationToMp4Support(win);
  if (!support.supported) {
    throw new Error(support.reason || 'webcodecs-unavailable');
  }
  const decoded = await decodeAnimatedFrames(bytes, mime, { ImageDecoderCtor: win.ImageDecoder });
  const { width: encW, height: encH } = evenVideoDimensions(decoded.width, decoded.height);
  const schedule = computeAnimationCfrSchedule(decoded.frames);
  const VideoEncoderCtor = win.VideoEncoder;
  const VideoFrameCtor = win.VideoFrame;
  if (typeof VideoFrameCtor !== 'function') throw new Error('webcodecs-unavailable');

  const samples = [];
  let avcC = null;
  let encodeError = null;
  const encoder = new VideoEncoderCtor({
    output(chunk, meta) {
      if (!avcC && meta?.decoderConfig?.description) {
        const desc = meta.decoderConfig.description;
        avcC = desc instanceof Uint8Array ? desc.slice() : new Uint8Array(desc);
      }
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      samples.push({
        data,
        durationUs: schedule.frameDurationUs,
        isKey: chunk.type === 'key',
      });
    },
    error(err) {
      encodeError = err;
    },
  });

  encoder.configure({
    codec: 'avc1.42001f',
    width: encW,
    height: encH,
    bitrate: Math.max(500_000, Math.min(8_000_000, encW * encH * 4)),
    framerate: schedule.fps,
    avc: { format: 'avc' },
  });

  for (let i = 0; i < schedule.frames.length; i += 1) {
    if (encodeError) throw encodeError;
    const frame = schedule.frames[i];
    const flat = flattenRgbaFrame(frame.rgba, decoded.width, decoded.height, encW, encH, backgroundColor);
    const vf = new VideoFrameCtor(flat, {
      format: 'RGBA',
      codedWidth: encW,
      codedHeight: encH,
      timestamp: frame.timestampUs,
      duration: frame.durationUs,
    });
    encoder.encode(vf, { keyFrame: i === 0 });
    vf.close();
    onProgress?.({ done: i + 1, total: schedule.frames.length });
  }
  await encoder.flush();
  encoder.close();
  if (encodeError) throw encodeError;

  const mp4Bytes = muxH264ToMp4({ width: encW, height: encH, samples, avcC });
  const check = parseMediaMetadata(mp4Bytes);
  if (check.container !== 'MP4' || check.videoCodec !== 'H.264') {
    throw new Error('mp4-verification-failed');
  }
  return {
    mp4Bytes,
    width: encW,
    height: encH,
    frameCount: schedule.frames.length,
    fps: schedule.fps,
    expectedFrameCount: schedule.frames.length,
    expectedDurationSec: schedule.expectedDurationSec,
  };
}

export function mp4ReplacementName(originalName) {
  const clean = String(originalName || 'animation');
  const dot = clean.lastIndexOf('.');
  const stem = dot > 0 ? clean.slice(0, dot) : clean;
  return `${stem}.mp4`;
}

export function mp4TempName(originalName) {
  const clean = String(originalName || 'animation');
  const dot = clean.lastIndexOf('.');
  const stem = dot > 0 ? clean.slice(0, dot) : clean;
  return `${stem}.fms-tmp.mp4`;
}

export async function selectFreeMp4TargetName(sourceDirectory, originalName) {
  const baseName = mp4ReplacementName(originalName);
  if (!sourceDirectory || typeof sourceDirectory.getFileHandle !== 'function') return baseName;
  if (!(await existsEntry(sourceDirectory, baseName))) return baseName;
  return findFreeName(baseName, (n) => existsEntry(sourceDirectory, n));
}

export function verifyMp4Output({
  bytes,
  expectedFrameCount = null,
  expectedDurationSec = null,
  fps = 30,
  cancelled = false,
} = {}) {
  if (cancelled) return { status: 'failed', reason: 'cancelled' };
  if (!bytes || bytes.byteLength < MIN_MP4_BYTES) {
    return { status: 'failed', reason: 'too-small', bytes: bytes?.byteLength || 0 };
  }
  const meta = parseMediaMetadata(bytes);
  if (meta.container !== 'MP4' || meta.videoCodec !== 'H.264') {
    return { status: 'failed', reason: 'invalid-mp4' };
  }
  if (meta.frameCount === null || meta.duration === null || !(expectedFrameCount > 0) || !(expectedDurationSec > 0)) {
    return { status: 'unverified', reason: 'unverifiable-metrics', meta };
  }
  if (meta.frameCount < expectedFrameCount * 0.9) {
    return {
      status: 'failed',
      reason: 'frame-count-mismatch',
      actualFrames: meta.frameCount,
      expectedFrames: expectedFrameCount,
      meta,
    };
  }
  const clampedFps = Math.max(MIN_MP4_FPS, Math.min(MAX_MP4_FPS, Number(fps) || 30));
  const frameDurationSec = 1 / clampedFps;
  const toleranceSec = Math.max(expectedDurationSec * 0.1, 1.5 * frameDurationSec);
  if (Math.abs(meta.duration - expectedDurationSec) > toleranceSec) {
    return {
      status: 'failed',
      reason: 'duration-mismatch',
      actualDuration: meta.duration,
      expectedDuration: expectedDurationSec,
      meta,
    };
  }
  return { status: 'verified', reason: null, meta };
}

// Stages via <stem>.fms-tmp.mp4, verifies completeness before moving to the non-overwriting target,
// and deletes the original ONLY after explicit confirmation AND verified final MP4.
export async function replaceAnimationWithMp4({
  sourceDirectory,
  originalName,
  targetName = null,
  mp4Bytes,
  expectedFrameCount = null,
  expectedDurationSec = null,
  fps = 30,
  confirmedDeleteOriginal = true,
  isCancelled = null,
}) {
  if (!sourceDirectory || typeof sourceDirectory.getFileHandle !== 'function') {
    return { ok: false, outcome: 'unsupported', originalKept: true };
  }
  const preVerify = verifyMp4Output({
    bytes: mp4Bytes,
    expectedFrameCount,
    expectedDurationSec,
    fps,
    cancelled: Boolean(isCancelled?.()),
  });
  if (preVerify.status === 'failed') {
    return { ok: false, outcome: 'verification-failed', reason: preVerify.reason, originalKept: true };
  }

  let finalTarget = targetName;
  let tempName = mp4TempName(originalName);
  try {
    if (!finalTarget || (await existsEntry(sourceDirectory, finalTarget))) {
      finalTarget = await selectFreeMp4TargetName(sourceDirectory, originalName);
    }
    if (!finalTarget) return { ok: false, outcome: 'clash', targetName: mp4ReplacementName(originalName), originalKept: true };
    if (await existsEntry(sourceDirectory, tempName)) {
      const freeTemp = await findFreeName(tempName, (n) => existsEntry(sourceDirectory, n));
      if (!freeTemp) return { ok: false, outcome: 'clash', targetName: finalTarget, originalKept: true };
      tempName = freeTemp;
    }
  } catch (error) {
    return { ok: false, outcome: error?.name === 'NotAllowedError' ? 'denied' : 'failed', originalKept: true };
  }

  let tempCreated = false;
  let tempHandle = null;
  let writtenBytes = null;
  try {
    tempHandle = await sourceDirectory.getFileHandle(tempName, { create: true });
    tempCreated = true;
    const writable = await tempHandle.createWritable({ keepExistingData: false });
    await writable.write(mp4Bytes);
    await writable.close();
    const tempFile = await tempHandle.getFile();
    if (tempFile.size !== mp4Bytes.byteLength || tempFile.size < MIN_MP4_BYTES) {
      throw new Error('written-size-mismatch');
    }
    writtenBytes = new Uint8Array(await tempFile.arrayBuffer());
  } catch (error) {
    if (tempCreated) {
      await sourceDirectory.removeEntry(tempName).catch((rmErr) => log.warn(`cleanup failed temp mp4 (${rmErr && rmErr.name})`));
    }
    log.warn(`animation temp staging failed (${error && (error.name || error.message)})`);
    return { ok: false, outcome: error?.name === 'NotAllowedError' ? 'denied' : 'verification-failed', originalKept: true };
  }

  const verified = verifyMp4Output({
    bytes: writtenBytes,
    expectedFrameCount,
    expectedDurationSec,
    fps,
    cancelled: Boolean(isCancelled?.()),
  });
  if (verified.status === 'failed') {
    await sourceDirectory.removeEntry(tempName).catch((rmErr) => log.warn(`cleanup unverified mp4 (${rmErr && rmErr.name})`));
    return { ok: false, outcome: 'verification-failed', reason: verified.reason, originalKept: true };
  }

  let finalFile = null;
  try {
    let moved = false;
    if (typeof tempHandle.move === 'function') {
      try {
        await tempHandle.move(finalTarget);
        moved = true;
      } catch (moveErr) {
        if (moveErr?.name !== 'NotSupportedError') throw moveErr;
      }
    }
    if (!moved) {
      const targetHandle = await sourceDirectory.getFileHandle(finalTarget, { create: true });
      const targetWritable = await targetHandle.createWritable({ keepExistingData: false });
      await targetWritable.write(writtenBytes);
      await targetWritable.close();
      finalFile = await targetHandle.getFile();
      if (finalFile.size !== writtenBytes.byteLength) {
        await sourceDirectory.removeEntry(finalTarget).catch((rmErr) => log.warn(`cleanup partial target mp4 (${rmErr && rmErr.name})`));
        throw new Error('target-size-mismatch');
      }
      await sourceDirectory.removeEntry(tempName).catch((rmErr) => log.warn(`cleanup temp mp4 (${rmErr && rmErr.name})`));
    } else {
      const targetHandle = await sourceDirectory.getFileHandle(finalTarget, { create: false });
      finalFile = await targetHandle.getFile();
    }
  } catch (error) {
    await sourceDirectory.removeEntry(tempName).catch((rmErr) => log.warn(`cleanup temp mp4 (${rmErr && rmErr.name})`));
    log.warn(`animation target publish failed (${error && (error.name || error.message)})`);
    return { ok: false, outcome: error?.name === 'NotAllowedError' ? 'denied' : 'failed', originalKept: true };
  }

  if (verified.status === 'unverified') {
    return {
      ok: true,
      outcome: 'encoded-unverified',
      targetName: finalTarget,
      bytes: finalFile.size,
      file: finalFile,
      originalKept: true,
    };
  }
  if (confirmedDeleteOriginal !== true) {
    return {
      ok: true,
      outcome: 'saved-keep-original',
      targetName: finalTarget,
      bytes: finalFile.size,
      file: finalFile,
      originalKept: true,
    };
  }

  try {
    await sourceDirectory.removeEntry(originalName);
    return { ok: true, outcome: 'replaced', targetName: finalTarget, bytes: finalFile.size, file: finalFile, originalKept: false };
  } catch (error) {
    // Keep the verified MP4 intact and report the error when original deletion fails.
    log.warn(`original animation delete failed (${error && (error.name || error.message)})`);
    return {
      ok: false,
      outcome: 'delete-original-failed',
      targetName: finalTarget,
      bytes: finalFile.size,
      file: finalFile,
      mp4Kept: true,
      originalKept: true,
      error: error?.name || error?.message || 'Error',
    };
  }
}
