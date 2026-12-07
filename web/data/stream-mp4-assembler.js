import { AdtsReader, audioConfigOf, parseSps, TsDemux } from './broadcast/ts-demux.js';
import { canUseSavePicker, saveBytes } from './file-download.js';
import { parseHlsManifest, selectTrackByPreference, selectVariantBySemantics } from './hls-parser.js';
import { log } from './log.js';
import { inspectIsoBmff } from './mp4-inspector.js';

// STREAM-PLAYBACK 0.1 section 2.3 (F103): bounded finite-HLS and direct-MP4 download/remux to one
// validated playable MP4, safe filenames without source URLs/tokens, atomic save picker or OPFS
// staged download handoff with scratch cleanup.

export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
export const MAX_SEGMENTS = 1200;
export const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

const MAC_EPOCH_OFFSET_SEC = 2082844800;
const OPFS_SCRATCH_DIR = 'fms-web-stream-dl';
const AUDIO_TIMESCALE_SAMPLE_COUNT = 1024;

export function buildSafeMp4Filename(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `stream-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.mp4`;
}

function concatParts(parts) {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function u16be(val) {
  return Uint8Array.of((val >>> 8) & 0xff, val & 0xff);
}

function u32be(val) {
  return Uint8Array.of((val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff);
}

function asciiBytes(text) {
  return Uint8Array.from(text, (ch) => ch.charCodeAt(0));
}

function box(type, ...payloads) {
  const body = concatParts(payloads);
  return concatParts([u32be(body.byteLength + 8), asciiBytes(type), body]);
}

function fullBox(type, version, flags, ...payloads) {
  return box(type, Uint8Array.of(version & 0xff, (flags >>> 16) & 0xff, (flags >>> 8) & 0xff, flags & 0xff), ...payloads);
}

const IDENTITY_MATRIX = Uint8Array.of(
  0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0x40, 0, 0, 0,
);

function buildAvc1Stsd(width, height, sps, pps) {
  const avcC = box(
    'avcC',
    Uint8Array.of(1, sps[1] ?? 0x42, sps[2] ?? 0xc0, sps[3] ?? 0x1f, 0xff, 0xe1),
    u16be(sps.byteLength),
    sps,
    Uint8Array.of(1),
    u16be(pps.byteLength),
    pps,
  );
  const entry = box(
    'avc1',
    new Uint8Array(6),
    u16be(1),
    new Uint8Array(16),
    u16be(width),
    u16be(height),
    u32be(0x00480000),
    u32be(0x00480000),
    u32be(0),
    u16be(1),
    new Uint8Array(32),
    u16be(0x18),
    u16be(0xffff),
    avcC,
  );
  return fullBox('stsd', 0, 0, u32be(1), entry);
}

function buildMp4aStsd(config) {
  const asc = config.audioSpecificConfig;
  const decSpec = concatParts([Uint8Array.of(0x05, asc.byteLength), asc]);
  const decCfg = concatParts([Uint8Array.of(0x04, 13 + decSpec.byteLength, 0x40, 0x15, 0, 0, 0), u32be(64000), u32be(64000), decSpec]);
  const slCfg = Uint8Array.of(0x06, 1, 2);
  const inner = concatParts([u16be(1), Uint8Array.of(0), decCfg, slCfg]);
  const esds = fullBox('esds', 0, 0, Uint8Array.of(0x03, inner.byteLength), inner);
  const entry = box(
    'mp4a',
    new Uint8Array(6),
    u16be(1),
    new Uint8Array(8),
    u16be(config.channels),
    u16be(16),
    new Uint8Array(4),
    u32be(config.sampleRate * 65536),
    esds,
  );
  return fullBox('stsd', 0, 0, u32be(1), entry);
}

function buildStts(durations) {
  const runs = [];
  for (const d of durations) {
    const val = Math.max(1, Math.round(d));
    if (runs.length > 0 && runs[runs.length - 1].duration === val) {
      runs[runs.length - 1].count += 1;
    } else {
      runs.push({ count: 1, duration: val });
    }
  }
  const parts = [u32be(runs.length)];
  for (const run of runs) parts.push(u32be(run.count), u32be(run.duration));
  return fullBox('stts', 0, 0, ...parts);
}

function buildStsz(sizes) {
  const parts = [u32be(0), u32be(sizes.length)];
  for (const size of sizes) parts.push(u32be(size));
  return fullBox('stsz', 0, 0, ...parts);
}

function buildTrackBox({ trackId, isVideo, timescale, mediaDuration, movieDuration = mediaDuration, width, height, stsd, samples, chunkOffset, sec1904 }) {
  const tkhd = fullBox(
    'tkhd',
    0,
    3,
    u32be(sec1904),
    u32be(sec1904),
    u32be(trackId),
    u32be(0),
    u32be(movieDuration),
    new Uint8Array(8),
    u16be(0),
    u16be(0),
    u16be(isVideo ? 0 : 0x0100),
    u16be(0),
    IDENTITY_MATRIX,
    u32be((isVideo ? width : 0) << 16),
    u32be((isVideo ? height : 0) << 16),
  );
  const mdhd = fullBox('mdhd', 0, 0, u32be(sec1904), u32be(sec1904), u32be(timescale), u32be(mediaDuration), u16be(0x55c4), u16be(0));
  const hdlr = fullBox('hdlr', 0, 0, u32be(0), asciiBytes(isVideo ? 'vide' : 'soun'), new Uint8Array(12), asciiBytes(isVideo ? 'VideoHandler\0' : 'SoundHandler\0'));
  const mhd = isVideo ? fullBox('vmhd', 0, 1, new Uint8Array(8)) : fullBox('smhd', 0, 0, new Uint8Array(4));
  const dinf = box('dinf', fullBox('dref', 0, 0, u32be(1), fullBox('url ', 0, 1)));

  const stts = buildStts(samples.map((s) => s.duration));
  const stsc = fullBox('stsc', 0, 0, u32be(1), u32be(1), u32be(samples.length), u32be(1));
  const stsz = buildStsz(samples.map((s) => s.data.byteLength));
  const stco = fullBox('stco', 0, 0, u32be(1), u32be(chunkOffset));

  const stblChildren = [stsd, stts];
  if (isVideo) {
    const syncIndices = [];
    for (let i = 0; i < samples.length; i += 1) {
      if (samples[i].key) syncIndices.push(i + 1);
    }
    if (syncIndices.length > 0 && syncIndices.length < samples.length) {
      stblChildren.push(fullBox('stss', 0, 0, u32be(syncIndices.length), ...syncIndices.map(u32be)));
    }
  }
  stblChildren.push(stsc, stsz, stco);

  return box('trak', tkhd, box('mdia', mdhd, hdlr, box('minf', mhd, dinf, box('stbl', ...stblChildren))));
}

// Fast-start MP4 muxer (ftyp + moov + mdat) for H.264 video + optional AAC-LC audio.
export function muxSamplesToMp4({ video, audio = null, creationDate = new Date() }) {
  if (!video || !video.sps || !video.pps || !Array.isArray(video.samples) || video.samples.length === 0) {
    throw new Error('missing-h264-samples');
  }
  const info = parseSps(video.sps);
  const vTimescale = video.timescale || 90000;
  const vDuration = video.samples.reduce((sum, s) => sum + Math.max(1, Math.round(s.duration)), 0);
  const sec1904 = Math.max(0, Math.floor(creationDate.getTime() / 1000) + MAC_EPOCH_OFFSET_SEC) >>> 0;

  const hasAudio = Boolean(audio && audio.config && Array.isArray(audio.samples) && audio.samples.length > 0);
  const aTimescale = hasAudio ? audio.config.sampleRate : 0;
  const aDuration = hasAudio ? audio.samples.reduce((sum, s) => sum + Math.max(1, Math.round(s.duration)), 0) : 0;
  const mvhdDuration = hasAudio
    ? Math.max(vDuration, Math.round((aDuration / aTimescale) * vTimescale))
    : vDuration;

  const ftyp = box('ftyp', asciiBytes('isom'), u32be(0x200), asciiBytes('isomiso2avc1mp41'));
  const mvhd = fullBox(
    'mvhd',
    0,
    0,
    u32be(sec1904),
    u32be(sec1904),
    u32be(vTimescale),
    u32be(mvhdDuration),
    u32be(0x00010000),
    u16be(0x0100),
    new Uint8Array(10),
    IDENTITY_MATRIX,
    new Uint8Array(24),
    u32be(hasAudio ? 3 : 2),
  );
  const vStsd = buildAvc1Stsd(info.width, info.height, video.sps, video.pps);
  const aStsd = hasAudio ? buildMp4aStsd(audio.config) : null;

  const buildMoov = (videoOffset, audioOffset) => {
    const traks = [
      buildTrackBox({
        trackId: 1,
        isVideo: true,
        timescale: vTimescale,
        mediaDuration: vDuration,
        movieDuration: vDuration,
        width: info.width,
        height: info.height,
        stsd: vStsd,
        samples: video.samples,
        chunkOffset: videoOffset,
        sec1904,
      }),
    ];
    if (hasAudio) {
      traks.push(
        buildTrackBox({
          trackId: 2,
          isVideo: false,
          timescale: aTimescale,
          mediaDuration: aDuration,
          movieDuration: Math.max(1, Math.round((aDuration / aTimescale) * vTimescale)),
          width: 0,
          height: 0,
          stsd: aStsd,
          samples: audio.samples,
          chunkOffset: audioOffset,
          sec1904,
        }),
      );
    }
    return box('moov', mvhd, ...traks);
  };

  const vChunkBytes = concatParts(video.samples.map((s) => s.data));
  const aChunkBytes = hasAudio ? concatParts(audio.samples.map((s) => s.data)) : new Uint8Array(0);
  const placeholderMoov = buildMoov(0, 0);
  const mdatPayloadStart = ftyp.byteLength + placeholderMoov.byteLength + 8;
  const finalMoov = buildMoov(mdatPayloadStart, mdatPayloadStart + vChunkBytes.byteLength);
  const mdat = box('mdat', vChunkBytes, aChunkBytes);
  return concatParts([ftyp, finalMoov, mdat]);
}

function readTopDuration(bytes) {
  let pos = 0;
  let mvhdDuration = 0;
  let hasNonEmptyMdat = false;
  while (pos + 8 <= bytes.byteLength) {
    const size = ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>> 0;
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    if (size < 8 || pos + size > bytes.byteLength) return { mvhdDuration: 0, hasNonEmptyMdat: false, truncated: true };
    if (type === 'mdat' && size > 8) hasNonEmptyMdat = true;
    if (type === 'moov') {
      let inner = pos + 8;
      const limit = pos + size;
      while (inner + 8 <= limit) {
        const bSize = ((bytes[inner] << 24) | (bytes[inner + 1] << 16) | (bytes[inner + 2] << 8) | bytes[inner + 3]) >>> 0;
        const bType = String.fromCharCode(bytes[inner + 4], bytes[inner + 5], bytes[inner + 6], bytes[inner + 7]);
        if (bSize < 8 || inner + bSize > limit) break;
        if (bType === 'mvhd' && inner + 28 <= limit) {
          const version = bytes[inner + 8];
          if (version === 0) {
            mvhdDuration = ((bytes[inner + 24] << 24) | (bytes[inner + 25] << 16) | (bytes[inner + 26] << 8) | bytes[inner + 27]) >>> 0;
          } else if (version === 1 && inner + 36 <= limit) {
            const hi = ((bytes[inner + 28] << 24) | (bytes[inner + 29] << 16) | (bytes[inner + 30] << 8) | bytes[inner + 31]) >>> 0;
            const lo = ((bytes[inner + 32] << 24) | (bytes[inner + 33] << 16) | (bytes[inner + 34] << 8) | bytes[inner + 35]) >>> 0;
            mvhdDuration = hi * 4294967296 + lo;
          }
        }
        inner += bSize;
      }
    }
    pos += size;
  }
  return { mvhdDuration, hasNonEmptyMdat, truncated: false };
}

export function validateAssembledMp4(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  if (data.byteLength < 24) return { ok: false, reason: 'invalid-mp4-size' };
  const inspection = inspectIsoBmff(data);
  if (!inspection.valid || !inspection.hasMoov) {
    return { ok: false, reason: inspection.hasNonCompliantCodec ? 'unsupported-codec' : 'invalid-mp4-structure' };
  }
  if (!inspection.hasH264 && !inspection.hasAac) {
    return { ok: false, reason: 'missing-playable-track' };
  }
  const structural = readTopDuration(data);
  if (structural.truncated || !structural.hasNonEmptyMdat) {
    return { ok: false, reason: 'truncated-mp4' };
  }
  if (structural.mvhdDuration <= 0 && !inspection.hasMoof) {
    return { ok: false, reason: 'zero-duration-mp4' };
  }
  return { ok: true, reason: null, inspection };
}

async function fetchBoundedBytes({ url, byteRange = null, maxBytes, fetchImpl, signal, pageProtocol }) {
  if (pageProtocol === 'https:' && /^http:\/\//iu.test(url)) {
    return { ok: false, reason: 'mixed-content' };
  }
  const headers = {};
  if (byteRange) {
    headers.Range = `bytes=${byteRange.offset}-${byteRange.offset + byteRange.length - 1}`;
  }
  let response;
  try {
    response = await fetchImpl(url, { mode: 'cors', credentials: 'omit', cache: 'no-store', headers, signal });
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') return { ok: false, reason: 'aborted' };
    return { ok: false, reason: 'cors-or-network' };
  }
  if (pageProtocol === 'https:' && response.url && /^http:\/\//iu.test(response.url)) {
    await response.body?.cancel?.().catch((err) => log.info(`mp4 cancel (${err && err.name})`));
    return { ok: false, reason: 'mixed-content' };
  }
  if (!response.ok && response.status !== 206) {
    await response.body?.cancel?.().catch((err) => log.info(`mp4 cancel (${err && err.name})`));
    return { ok: false, reason: `http-${response.status}` };
  }
  const declaredLen = Number(response.headers?.get?.('content-length') ?? 0);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await response.body?.cancel?.().catch((err) => log.info(`mp4 cancel (${err && err.name})`));
    return { ok: false, reason: 'size-limit-exceeded' };
  }

  let bytes;
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch((err) => log.info(`mp4 reader cancel (${err && err.name})`));
          return { ok: false, reason: 'size-limit-exceeded' };
        }
        chunks.push(value);
      }
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') return { ok: false, reason: 'aborted' };
      return { ok: false, reason: 'truncated-response' };
    }
    bytes = concatParts(chunks);
  } else {
    bytes = new Uint8Array(await response.arrayBuffer());
  }

  if (Number.isFinite(declaredLen) && declaredLen > 0 && bytes.byteLength < declaredLen) {
    return { ok: false, reason: 'truncated-response' };
  }
  if (byteRange && bytes.byteLength < byteRange.length) {
    return { ok: false, reason: 'truncated-response' };
  }
  return {
    ok: true,
    bytes,
    contentType: (response.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase(),
    finalUrl: response.url || url,
  };
}

function tsSamplesFromSegments(segmentPayloads) {
  let sps = null;
  let pps = null;
  let audioConfig = null;
  const videoSamples = [];
  const audioSamples = [];
  let lastVideoDts = 0;
  let endTicks = 0;

  for (const item of segmentPayloads) {
    let segOffset = null;
    let segLastDts = null;
    const segStartBase = endTicks;
    let pending = null;

    const demux = new TsDemux({
      onProgram: () => {},
      onVideo: (unit) => {
        if (unit.sps) sps = unit.sps;
        if (unit.pps) pps = unit.pps;
        if (!sps || !pps) return;
        if (segOffset === null) segOffset = segStartBase - unit.dts;
        let dts = unit.dts + segOffset;
        if (segLastDts !== null && dts < segLastDts) dts = segLastDts + 3000;
        segLastDts = dts;
        const parts = [];
        for (const nal of unit.nals) {
          parts.push(u32be(nal.byteLength), nal);
        }
        const sample = { dts, key: unit.key, duration: 3000, data: concatParts(parts) };
        if (pending) {
          const delta = Math.round(dts - pending.dts);
          pending.duration = delta > 0 && delta < 90000 ? delta : 3000;
          videoSamples.push(pending);
        }
        pending = sample;
        lastVideoDts = dts;
        endTicks = Math.max(endTicks, dts + 3000);
      },
      onAudio: (frame) => {
        const cfg = audioConfigOf(frame.header);
        if (cfg.objectType !== 2) return;
        if (!audioConfig) audioConfig = cfg;
        audioSamples.push({ duration: AUDIO_TIMESCALE_SAMPLE_COUNT, data: frame.payload });
      },
    });
    demux.push(item.bytes);
    demux.flushAll();
    if (pending) {
      pending.duration = 3000;
      videoSamples.push(pending);
      endTicks = Math.max(endTicks, lastVideoDts + 3000);
    }
  }

  return { sps, pps, videoSamples, audioConfig, audioSamples };
}

function isIsoBmffBytes(bytes) {
  if (!bytes || bytes.byteLength < 8) return false;
  const boxType = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  return boxType === 'styp' || boxType === 'moof' || boxType === 'ftyp';
}

function isMpegTsBytes(bytes) {
  return Boolean(bytes && bytes.byteLength >= 188 && bytes[0] === 0x47 && (bytes.byteLength < 376 || bytes[188] === 0x47));
}

function stripLeadingId3v2(bytes) {
  let offset = 0;
  while (offset + 10 <= bytes.byteLength && bytes[offset] === 0x49 && bytes[offset + 1] === 0x44 && bytes[offset + 2] === 0x33) {
    const flags = bytes[offset + 5];
    const size = ((bytes[offset + 6] & 0x7f) << 21)
      | ((bytes[offset + 7] & 0x7f) << 14)
      | ((bytes[offset + 8] & 0x7f) << 7)
      | (bytes[offset + 9] & 0x7f);
    const footer = (flags & 0x10) ? 10 : 0;
    const next = offset + 10 + size + footer;
    if (next > bytes.byteLength) break;
    offset = next;
  }
  return offset > 0 ? bytes.subarray(offset) : bytes;
}

function audioSamplesFromSegments(segmentPayloads) {
  let audioConfig = null;
  let inconsistent = false;
  const audioSamples = [];

  const handleFrame = (frame) => {
    const cfg = audioConfigOf(frame.header);
    if (cfg.objectType !== 2) return;
    if (!audioConfig) {
      audioConfig = cfg;
    } else if (cfg.sampleRate !== audioConfig.sampleRate || cfg.channels !== audioConfig.channels) {
      inconsistent = true;
      return;
    }
    audioSamples.push({ duration: AUDIO_TIMESCALE_SAMPLE_COUNT, data: frame.payload });
  };

  for (const item of segmentPayloads) {
    if (isIsoBmffBytes(item.bytes)) {
      return { ok: false, reason: 'unsupported-codec' };
    }
    if (isMpegTsBytes(item.bytes)) {
      const demux = new TsDemux({
        onProgram: () => {},
        onVideo: () => {},
        onAudio: handleFrame,
      });
      demux.push(item.bytes);
      demux.flushAll();
    } else {
      const reader = new AdtsReader(handleFrame);
      reader.push(stripLeadingId3v2(item.bytes));
    }
    if (inconsistent) return { ok: false, reason: 'inconsistent-audio' };
  }

  if (!audioConfig || audioSamples.length === 0) {
    return { ok: false, reason: 'unsupported-codec' };
  }
  return { ok: true, audioConfig, audioSamples };
}

export async function assembleStreamToMp4({
  url,
  preferredHeight = null,
  preferredAudioLang = null,
  fetchImpl = globalThis.fetch,
  signal,
  pageProtocol = globalThis.location?.protocol || 'https:',
  onProgress = () => {},
} = {}) {
  const cleanUrl = String(url ?? '').trim();
  if (!/^https?:\/\/[^/?#]+/iu.test(cleanUrl)) {
    const reason = /\.mpd(?:[?#]|$)/iu.test(cleanUrl)
      ? 'dash-unsupported'
      : (/^rtsp:\/\//iu.test(cleanUrl) ? 'rtsp-unsupported' : 'invalid-url');
    return { ok: false, reason };
  }
  if (/\.mpd(?:[?#]|$)/iu.test(cleanUrl)) {
    return { ok: false, reason: 'dash-unsupported' };
  }

  onProgress({ phase: 'probing', completed: 0, total: 0, bytes: 0, indeterminate: true });
  const initial = await fetchBoundedBytes({
    url: cleanUrl,
    maxBytes: MAX_OUTPUT_BYTES,
    fetchImpl,
    signal,
    pageProtocol,
  });
  if (!initial.ok) return initial;

  const isMp4Content = initial.contentType === 'video/mp4'
    || (initial.bytes.byteLength >= 8 && String.fromCharCode(...initial.bytes.subarray(4, 8)) === 'ftyp');
  if (isMp4Content) {
    const check = validateAssembledMp4(initial.bytes);
    if (!check.ok) return { ok: false, reason: check.reason };
    return { ok: true, bytes: initial.bytes, profile: 'direct-mp4', qualityNote: null };
  }

  if (initial.contentType.includes('text/html') || initial.contentType.includes('application/json')) {
    return { ok: false, reason: 'not-media' };
  }

  if (initial.bytes.byteLength > MAX_MANIFEST_BYTES) {
    return { ok: false, reason: 'manifest-too-large' };
  }
  const headText = new TextDecoder('utf-8').decode(initial.bytes);
  if (!headText.trimStart().startsWith('#EXTM3U')) {
    return { ok: false, reason: 'unsupported-format' };
  }

  let manifest = parseHlsManifest(headText, initial.finalUrl);
  if (manifest.encrypted) return { ok: false, reason: 'encrypted-stream' };

  let qualityNote = null;
  let audioPlaylistUri = null;
  if (manifest.kind === 'master') {
    const variant = selectVariantBySemantics(manifest.variants, { preferHeight: preferredHeight });
    if (!variant) return { ok: false, reason: 'no-compatible-rendition' };
    if (preferredHeight && variant.height > 0 && variant.height !== preferredHeight) {
      qualityNote = `fallback-${variant.height}p`;
    }
    if (variant.audioGroup) {
      const groupAudios = manifest.media.filter((m) => m.type === 'AUDIO' && m.groupId === variant.audioGroup);
      const chosenAudio = selectTrackByPreference(groupAudios, { rememberedLang: preferredAudioLang, enabled: true });
      if (chosenAudio && chosenAudio.uri) audioPlaylistUri = chosenAudio.uri;
    }
    const mediaResp = await fetchBoundedBytes({
      url: variant.uri,
      maxBytes: MAX_MANIFEST_BYTES,
      fetchImpl,
      signal,
      pageProtocol,
    });
    if (!mediaResp.ok) return mediaResp;
    manifest = parseHlsManifest(new TextDecoder('utf-8').decode(mediaResp.bytes), mediaResp.finalUrl);
  }

  if (manifest.encrypted) return { ok: false, reason: 'encrypted-stream' };
  if (!manifest.endList) return { ok: false, reason: 'unbounded-live-stream' };
  if (manifest.segments.length === 0) return { ok: false, reason: 'empty-manifest' };
  if (manifest.segments.length > MAX_SEGMENTS) return { ok: false, reason: 'too-many-segments' };

  let totalBytes = 0;
  const segments = [];
  const initCache = new Map();
  const totalCount = manifest.segments.length;

  for (let i = 0; i < totalCount; i += 1) {
    const seg = manifest.segments[i];
    if (seg.map && seg.map.uri) {
      const mapKey = `${seg.map.uri}|${seg.map.byteRange?.offset ?? ''}:${seg.map.byteRange?.length ?? ''}`;
      if (!initCache.has(mapKey)) {
        const initRes = await fetchBoundedBytes({
          url: seg.map.uri,
          byteRange: seg.map.byteRange,
          maxBytes: MAX_OUTPUT_BYTES - totalBytes,
          fetchImpl,
          signal,
          pageProtocol,
        });
        if (!initRes.ok) return initRes;
        totalBytes += initRes.bytes.byteLength;
        initCache.set(mapKey, initRes.bytes);
      }
      seg.initBytes = initCache.get(mapKey);
    }

    const segRes = await fetchBoundedBytes({
      url: seg.uri,
      byteRange: seg.byteRange,
      maxBytes: MAX_OUTPUT_BYTES - totalBytes,
      fetchImpl,
      signal,
      pageProtocol,
    });
    if (!segRes.ok) return segRes;
    totalBytes += segRes.bytes.byteLength;
    segments.push({ ...seg, bytes: segRes.bytes });
    onProgress({ phase: 'downloading', completed: i + 1, total: totalCount, bytes: totalBytes, indeterminate: false });
  }

  const isFmp4 = Boolean(segments[0].initBytes)
    || (segments[0].bytes.byteLength >= 8 && ['styp', 'moof', 'ftyp'].includes(String.fromCharCode(...segments[0].bytes.subarray(4, 8))));

  let assembledBytes;
  if (isFmp4) {
    const parts = [];
    const seenInits = new Set();
    for (const seg of segments) {
      if (seg.initBytes && !seenInits.has(seg.initBytes)) {
        seenInits.add(seg.initBytes);
        parts.push(seg.initBytes);
      }
      parts.push(seg.bytes);
    }
    assembledBytes = concatParts(parts);
  } else {
    const demuxed = tsSamplesFromSegments(segments);
    if (!demuxed.sps || !demuxed.pps || demuxed.videoSamples.length === 0) {
      return { ok: false, reason: 'unsupported-codec' };
    }
    let finalAudioConfig = demuxed.audioConfig;
    let finalAudioSamples = demuxed.audioSamples;
    if (audioPlaylistUri) {
      const audioPlResp = await fetchBoundedBytes({
        url: audioPlaylistUri,
        maxBytes: MAX_MANIFEST_BYTES,
        fetchImpl,
        signal,
        pageProtocol,
      });
      if (!audioPlResp.ok) return audioPlResp;
      const audioText = new TextDecoder('utf-8').decode(audioPlResp.bytes);
      if (!audioText.trimStart().startsWith('#EXTM3U')) {
        return { ok: false, reason: 'unsupported-format' };
      }
      const audioPl = parseHlsManifest(audioText, audioPlResp.finalUrl);
      if (audioPl.encrypted) return { ok: false, reason: 'encrypted-stream' };
      if (!audioPl.endList) return { ok: false, reason: 'unbounded-live-stream' };
      if (audioPl.segments.length === 0) return { ok: false, reason: 'empty-manifest' };
      if (totalCount + audioPl.segments.length > MAX_SEGMENTS) return { ok: false, reason: 'too-many-segments' };

      const audioSegments = [];
      for (let j = 0; j < audioPl.segments.length; j += 1) {
        const aseg = audioPl.segments[j];
        const asegRes = await fetchBoundedBytes({
          url: aseg.uri,
          byteRange: aseg.byteRange,
          maxBytes: MAX_OUTPUT_BYTES - totalBytes,
          fetchImpl,
          signal,
          pageProtocol,
        });
        if (!asegRes.ok) return asegRes;
        totalBytes += asegRes.bytes.byteLength;
        audioSegments.push({ ...aseg, bytes: asegRes.bytes });
        onProgress({
          phase: 'downloading',
          completed: totalCount + j + 1,
          total: totalCount + audioPl.segments.length,
          bytes: totalBytes,
          indeterminate: false,
        });
      }
      const audioDemux = audioSamplesFromSegments(audioSegments);
      if (!audioDemux.ok) return { ok: false, reason: audioDemux.reason };
      finalAudioConfig = audioDemux.audioConfig;
      finalAudioSamples = audioDemux.audioSamples;
    }
    assembledBytes = muxSamplesToMp4({
      video: { sps: demuxed.sps, pps: demuxed.pps, samples: demuxed.videoSamples },
      audio: finalAudioConfig && finalAudioSamples.length > 0
        ? { config: finalAudioConfig, samples: finalAudioSamples }
        : null,
    });
  }

  const check = validateAssembledMp4(assembledBytes);
  if (!check.ok) return { ok: false, reason: check.reason };
  return { ok: true, bytes: assembledBytes, profile: isFmp4 ? 'hls-fmp4' : 'hls-ts', qualityNote };
}

export async function saveAssembledMp4({
  bytes,
  filename = buildSafeMp4Filename(),
  win = globalThis.window,
  opfsRoot = null,
} = {}) {
  const check = validateAssembledMp4(bytes);
  if (!check.ok) return { ok: false, cancelled: false, reason: check.reason };

  if (canUseSavePicker(win)) {
    let writable = null;
    try {
      const handle = await win.showSaveFilePicker({
        suggestedName: filename,
        types: [{ description: 'MP4 Video', accept: { 'video/mp4': ['.mp4'] } }],
      });
      writable = await handle.createWritable();
      await writable.write(bytes);
      await writable.close();
      writable = null;
      return { ok: true, outcome: 'saved-picker', filename: handle.name || filename };
    } catch (error) {
      if (writable && typeof writable.abort === 'function') {
        await writable.abort().catch((err) => log.info(`mp4 writable abort (${err && err.name})`));
      }
      if (error && error.name === 'AbortError') {
        return { ok: false, cancelled: true, reason: 'cancelled' };
      }
      log.warn(`mp4 save picker failed (${error && error.name})`);
      return { ok: false, cancelled: false, reason: error?.name === 'QuotaExceededError' ? 'quota-exceeded' : 'save-failed' };
    }
  }

  let scratchDir = null;
  let stagedName = '';
  try {
    const root = opfsRoot ?? (globalThis.navigator?.storage?.getDirectory ? await globalThis.navigator.storage.getDirectory() : null);
    if (root) {
      scratchDir = await root.getDirectoryHandle(OPFS_SCRATCH_DIR, { create: true });
      stagedName = filename;
      const fh = await scratchDir.getFileHandle(stagedName, { create: true });
      const w = await fh.createWritable({ keepExistingData: false });
      await w.write(bytes);
      await w.close();
    }
    saveBytes(filename, bytes, 'video/mp4');
    return { ok: true, outcome: 'download-handoff', filename };
  } catch (error) {
    log.warn(`mp4 download staging failed (${error && error.name})`);
    return { ok: false, cancelled: false, reason: error?.name === 'QuotaExceededError' ? 'quota-exceeded' : 'save-failed' };
  } finally {
    if (scratchDir && stagedName) {
      await scratchDir.removeEntry(stagedName).catch((err) => {
        if (err?.name !== 'NotFoundError') log.info(`mp4 scratch cleanup (${err && err.name})`);
      });
    }
  }
}
