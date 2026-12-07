// Bounded-slice audio and subtitle track inspector (matrix rows 69 and 70, F069 and F070)
// for MP4/MOV (ISO BMFF) and MKV/WebM (EBML) containers, plus sibling sidecar discovery.

import { readHead } from './local-files.js';
import { log } from './log.js';

const probeBytes = 524288;

const audioCodecs = new Set(['mp4a', 'Opus', 'fLaC', 'ac-3', 'ec-3', 'alac', 'dtsc', 'dtse', 'dtsl', 'mlpa', 'mp3 ']);
const unsupportedAudioHint = new Set(['ac-3', 'ec-3', 'dtsc', 'dtse', 'dtsl', 'mlpa', 'A_AC3', 'A_EAC3', 'A_DTS', 'A_TRUEHD']);
const mimeForCodec = Object.freeze({
  mp4a: 'audio/mp4; codecs="mp4a.40.2"',
  Opus: 'audio/webm; codecs="opus"',
  fLaC: 'audio/flac',
  alac: 'audio/mp4; codecs="alac"',
  'ac-3': 'audio/mp4; codecs="ac-3"',
  'ec-3': 'audio/mp4; codecs="ec-3"',
  A_AAC: 'audio/mp4; codecs="mp4a.40.2"',
  A_OPUS: 'audio/webm; codecs="opus"',
  A_VORBIS: 'audio/webm; codecs="vorbis"',
  A_FLAC: 'audio/flac',
  A_MPEG: 'audio/mpeg',
  A_AC3: 'audio/mp4; codecs="ac-3"',
  A_EAC3: 'audio/mp4; codecs="ec-3"',
});

const subtitleExts = new Set(['srt', 'vtt', 'ass', 'ssa']);
const sidecarAudioExts = new Set(['m4a', 'mp3', 'ogg', 'opus', 'wav', 'aac', 'flac']);

function ascii(bytes, from, len) {
  if (!bytes || from < 0 || from + len > bytes.length) return '';
  let out = '';
  for (let i = 0; i < len; i += 1) out += String.fromCharCode(bytes[from + i]);
  return out;
}

function u16(bytes, at) {
  if (at < 0 || at + 2 > bytes.length) return 0;
  return (bytes[at] << 8) | bytes[at + 1];
}

function u32(bytes, at) {
  if (at < 0 || at + 4 > bytes.length) return 0;
  return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

export function decodeIso639Packed(packed) {
  if (!packed || packed === 0x55c4 || packed === 0x7fff) return '';
  const c1 = ((packed >> 10) & 0x1f) + 0x60;
  const c2 = ((packed >> 5) & 0x1f) + 0x60;
  const c3 = (packed & 0x1f) + 0x60;
  if (c1 < 97 || c1 > 122 || c2 < 97 || c2 > 122 || c3 < 97 || c3 > 122) return '';
  const code = String.fromCharCode(c1, c2, c3);
  return code === 'und' ? '' : code;
}

export function isCodecSupportedByBrowser(codec, mediaEl = null, mse = globalThis.MediaSource) {
  if (!codec) return true;
  const base = String(codec).split('/')[0];
  const mime = mimeForCodec[codec] ?? mimeForCodec[base];
  if (!mime) {
    return !unsupportedAudioHint.has(codec) && !unsupportedAudioHint.has(base);
  }
  let canPlay = false;
  if (mediaEl && typeof mediaEl.canPlayType === 'function') {
    try {
      const verdict = mediaEl.canPlayType(mime);
      canPlay = verdict === 'probably' || verdict === 'maybe';
    } catch (error) {
      log.info(`canPlayType check failed (${error && error.name})`);
    }
  }
  let mseOk = false;
  if (mse && typeof mse.isTypeSupported === 'function') {
    try {
      mseOk = Boolean(mse.isTypeSupported(mime));
    } catch (error) {
      log.info(`MediaSource.isTypeSupported failed (${error && error.name})`);
    }
  }
  if (!mediaEl && !mse) return !unsupportedAudioHint.has(codec) && !unsupportedAudioHint.has(base);
  return canPlay || mseOk;
}

function scanIsoBmffTracks(bytes, start, end, out, currentTrack = null) {
  let pos = start;
  while (pos + 8 <= end) {
    let size = u32(bytes, pos);
    const type = ascii(bytes, pos + 4, 4);
    let headerSize = 8;
    if (size === 1 && pos + 16 <= end) {
      const hi = u32(bytes, pos + 8);
      const lo = u32(bytes, pos + 12);
      size = hi === 0 ? lo : end - pos;
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) break;
    const bodyStart = pos + headerSize;
    const bodyEnd = pos + size;
    if (type === 'trak') {
      const ctx = { id: null, kind: null, language: '', codec: '', channels: null, label: '' };
      scanIsoBmffTracks(bytes, bodyStart, bodyEnd, out, ctx);
      if (ctx.kind === 'soun') {
        out.audioTracks.push({
          id: ctx.id ?? out.audioTracks.length + 1,
          language: ctx.language,
          codec: ctx.codec || 'unknown',
          channels: ctx.channels,
          label: ctx.label || ctx.language || `Track ${out.audioTracks.length + 1}`,
          source: 'container',
          supported: true,
        });
      } else if (ctx.kind === 'sbtl' || ctx.kind === 'text' || ctx.kind === 'subt') {
        out.subtitleTracks.push({
          id: ctx.id ?? out.subtitleTracks.length + 1,
          language: ctx.language,
          codec: ctx.codec || ctx.kind,
          label: ctx.label || ctx.language || `Subtitle ${out.subtitleTracks.length + 1}`,
          source: 'container',
        });
      }
    } else if (currentTrack) {
      if (type === 'tkhd' && bodyStart + 24 <= bodyEnd) {
        const version = bytes[bodyStart];
        currentTrack.id = u32(bytes, version === 1 ? bodyStart + 20 : bodyStart + 12);
      } else if (type === 'mdhd' && bodyStart + 24 <= bodyEnd) {
        const version = bytes[bodyStart];
        const langOffset = version === 1 ? bodyStart + 28 : bodyStart + 20;
        if (langOffset + 2 <= bodyEnd) {
          currentTrack.language = decodeIso639Packed(u16(bytes, langOffset));
        }
      } else if (type === 'hdlr' && bodyStart + 12 <= bodyEnd) {
        currentTrack.kind = ascii(bytes, bodyStart + 8, 4);
      } else if (type === 'stsd' && bodyStart + 16 <= bodyEnd) {
        const fourcc = ascii(bytes, bodyStart + 12, 4);
        currentTrack.codec = fourcc;
        if (audioCodecs.has(fourcc) && bodyStart + 26 <= bodyEnd) {
          const ch = u16(bytes, bodyStart + 24);
          if (ch > 0) currentTrack.channels = ch;
        }
      } else if (type === 'name' && bodyEnd > bodyStart) {
        const raw = new TextDecoder().decode(bytes.subarray(bodyStart, bodyEnd)).replace(/\0+$/u, '').trim();
        if (raw) currentTrack.label = raw;
      } else if (['mdia', 'minf', 'stbl', 'udta'].includes(type)) {
        scanIsoBmffTracks(bytes, bodyStart, bodyEnd, out, currentTrack);
      }
    } else if (['moov'].includes(type)) {
      scanIsoBmffTracks(bytes, bodyStart, bodyEnd, out, null);
    }
    pos += size;
  }
}

function readEbmlId(bytes, at) {
  if (at >= bytes.length || bytes[at] === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 4 && (bytes[at] & mask) === 0) { len += 1; mask >>= 1; }
  if (len > 4 || at + len > bytes.length) return null;
  let id = 0;
  for (let i = 0; i < len; i += 1) id = (id * 256) + bytes[at + i];
  return { id, length: len };
}

function readEbmlSize(bytes, at) {
  if (at >= bytes.length || bytes[at] === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && (bytes[at] & mask) === 0) { len += 1; mask >>= 1; }
  if (len > 8 || at + len > bytes.length) return null;
  let val = bytes[at] & (mask - 1);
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

function readEbmlUtf8(bytes, start, end) {
  return new TextDecoder().decode(bytes.subarray(start, end)).replace(/\0+$/u, '').trim();
}

function scanEbmlTracks(bytes, start, end, out, entryCtx = null) {
  let pos = start;
  while (pos < end) {
    const idInfo = readEbmlId(bytes, pos);
    if (!idInfo) break;
    const sizeInfo = readEbmlSize(bytes, pos + idInfo.length);
    if (!sizeInfo) break;
    const bodyStart = pos + idInfo.length + sizeInfo.length;
    const bodyEnd = sizeInfo.value < 0 ? end : Math.min(end, bodyStart + sizeInfo.value);
    const id = idInfo.id;
    if (id === 0x18538067 || id === 0x1654ae6b || id === 0xe1) {
      scanEbmlTracks(bytes, bodyStart, bodyEnd, out, entryCtx);
    } else if (id === 0xae) {
      const ctx = { id: null, type: null, codec: '', language: '', label: '', channels: null };
      scanEbmlTracks(bytes, bodyStart, bodyEnd, out, ctx);
      if (ctx.type === 2) {
        out.audioTracks.push({
          id: ctx.id ?? out.audioTracks.length + 1,
          language: ctx.language === 'und' ? '' : ctx.language,
          codec: ctx.codec || 'unknown',
          channels: ctx.channels,
          label: ctx.label || ctx.language || `Track ${out.audioTracks.length + 1}`,
          source: 'container',
          supported: true,
        });
      } else if (ctx.type === 17) {
        out.subtitleTracks.push({
          id: ctx.id ?? out.subtitleTracks.length + 1,
          language: ctx.language === 'und' ? '' : ctx.language,
          codec: ctx.codec || 'subtitle',
          label: ctx.label || ctx.language || `Subtitle ${out.subtitleTracks.length + 1}`,
          source: 'container',
        });
      }
    } else if (entryCtx) {
      if (id === 0xd7) entryCtx.id = readEbmlUint(bytes, bodyStart, bodyEnd - bodyStart);
      else if (id === 0x83) entryCtx.type = readEbmlUint(bytes, bodyStart, bodyEnd - bodyStart);
      else if (id === 0x86) entryCtx.codec = readEbmlUtf8(bytes, bodyStart, bodyEnd);
      else if (id === 0x22b59c && !entryCtx.language) entryCtx.language = readEbmlUtf8(bytes, bodyStart, bodyEnd);
      else if (id === 0x22b59d) entryCtx.language = readEbmlUtf8(bytes, bodyStart, bodyEnd);
      else if (id === 0x536e) entryCtx.label = readEbmlUtf8(bytes, bodyStart, bodyEnd);
      else if (id === 0x9f) entryCtx.channels = readEbmlUint(bytes, bodyStart, bodyEnd - bodyStart);
    }
    if (sizeInfo.value < 0) break;
    pos = bodyEnd;
  }
}

export function inspectMediaTracks(headBytes, tailBytes = null, mediaEl = null, mse = globalThis.MediaSource) {
  const out = { audioTracks: [], subtitleTracks: [] };
  if (!headBytes || headBytes.length < 12) return out;
  if (ascii(headBytes, 4, 4) === 'ftyp') {
    scanIsoBmffTracks(headBytes, 0, headBytes.length, out, null);
    if (tailBytes && tailBytes.length > 0 && out.audioTracks.length === 0 && out.subtitleTracks.length === 0) {
      scanIsoBmffTracks(tailBytes, 0, tailBytes.length, out, null);
    }
  } else if (headBytes[0] === 0x1a && headBytes[1] === 0x45 && headBytes[2] === 0xdf && headBytes[3] === 0xa3) {
    scanEbmlTracks(headBytes, 0, headBytes.length, out, null);
  }
  for (const track of out.audioTracks) {
    track.supported = isCodecSupportedByBrowser(track.codec, mediaEl, mse);
  }
  return out;
}

export async function readMediaTracks(file, mediaEl = null, mse = globalThis.MediaSource) {
  if (!file || typeof file.slice !== 'function') return { audioTracks: [], subtitleTracks: [] };
  const head = await readHead(file, probeBytes);
  let tail = null;
  if (file.size > probeBytes) {
    const start = Math.max(probeBytes, file.size - probeBytes);
    tail = new Uint8Array(await file.slice(start, file.size).arrayBuffer());
  }
  return inspectMediaTracks(head, tail, mediaEl, mse);
}

export function findSidecarTracks(fileName, siblingEntries = []) {
  const name = String(fileName || '');
  const dot = name.lastIndexOf('.');
  const stem = (dot > 0 ? name.slice(0, dot) : name).toLowerCase();
  const subtitles = [];
  const audio = [];
  if (!stem || !Array.isArray(siblingEntries)) return { subtitles, audio };
  for (const entry of siblingEntries) {
    if (!entry || entry.isFolder || !entry.name || entry.name === fileName) continue;
    const lower = entry.name.toLowerCase();
    const extDot = lower.lastIndexOf('.');
    if (extDot < 0) continue;
    const ext = lower.slice(extDot + 1);
    const base = lower.slice(0, extDot);
    if (base !== stem && !base.startsWith(`${stem}.`)) continue;
    const langSuffix = base.length > stem.length ? base.slice(stem.length + 1) : '';
    const lang = /^[a-z]{2,3}(?:-[a-z0-9]{2,4})?$/u.test(langSuffix) ? langSuffix : '';
    if (subtitleExts.has(ext)) {
      subtitles.push({
        id: `sidecar:${entry.name}`,
        language: lang,
        codec: ext.toUpperCase(),
        label: lang ? `${entry.name} (${lang})` : entry.name,
        source: 'sidecar',
        entry,
      });
    } else if (sidecarAudioExts.has(ext)) {
      audio.push({
        id: `sidecar:${entry.name}`,
        language: lang,
        codec: ext.toUpperCase(),
        channels: null,
        label: lang ? `${entry.name} (${lang})` : entry.name,
        source: 'sidecar',
        supported: true,
        entry,
      });
    }
  }
  return { subtitles, audio };
}
