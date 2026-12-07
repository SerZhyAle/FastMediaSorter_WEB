import { log } from './log.js';

// CAPTURE-OUTPUT 0.13 (0.12 Part A + 0.13 rule 16): strict ISO-BMFF (MP4/M4A) MediaRecorder capability probe,
// byte-level container/codec/mvhd-creation-time validation (1904-01-01T00:00:00Z UTC epoch, 0 = NO-CARRIER,
// local UTC offset comparison against rule 3 filename), and UTC mvhd stamper.
// Never silently substitutes WebM/Opus/Ogg/VP8/VP9/AV1 or mislabels non-compliant bytes.

const MAC_EPOCH_OFFSET_SEC = 2082844800;

const VIDEO_AUDIO_MIMES = Object.freeze([
  'video/mp4;codecs="avc1.42E01E,mp4a.40.2"',
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/mp4;codecs="avc1.4D401E,mp4a.40.2"',
  'video/mp4;codecs="avc1.64001F,mp4a.40.2"',
  'video/mp4;codecs=avc1,mp4a.40.2',
]);

const VIDEO_ONLY_MIMES = Object.freeze([
  'video/mp4;codecs="avc1.42E01E"',
  'video/mp4;codecs=avc1.42E01E',
  'video/mp4;codecs="avc1.4D401E"',
  'video/mp4;codecs="avc1.64001F"',
  'video/mp4;codecs=avc1',
]);

const AUDIO_ONLY_MIMES = Object.freeze([
  'audio/mp4;codecs="mp4a.40.2"',
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4;codecs=mp4a',
  'audio/mp4',
]);

const NON_COMPLIANT_CODECS = new Set(['vp08', 'vp09', 'av01', 'Opus', 'vorb', 'theo']);
const CONTAINER_BOXES = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'moof', 'traf']);

function ascii(bytes, from, len) {
  if (!bytes || from < 0 || from + len > bytes.length) return '';
  let s = '';
  for (let i = 0; i < len; i += 1) s += String.fromCharCode(bytes[from + i]);
  return s;
}

function u16be(bytes, at) {
  return (bytes[at] << 8) | bytes[at + 1];
}

function u32be(bytes, at) {
  return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

function putU32be(bytes, at, val) {
  bytes[at] = (val >>> 24) & 0xff;
  bytes[at + 1] = (val >>> 16) & 0xff;
  bytes[at + 2] = (val >>> 8) & 0xff;
  bytes[at + 3] = val & 0xff;
}

function u64beAsSafeInt(bytes, at) {
  const hi = u32be(bytes, at);
  const lo = u32be(bytes, at + 4);
  return hi * 4294967296 + lo;
}

function putU64be(bytes, at, val) {
  const hi = Math.floor(val / 4294967296) >>> 0;
  const lo = (val - hi * 4294967296) >>> 0;
  putU32be(bytes, at, hi);
  putU32be(bytes, at + 4, lo);
}

const RULE3_STAMP_RE = /^(?:photo|video|audio|screenshot|screen_video|stream_video|stream_audio|video_frame|drawing|text|ocr_text|translation)_(\d{2})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})(?:_.*| \(\d+\))?\.[a-z0-9]+$/iu;

function pad2(n) {
  return String(Math.trunc(n)).padStart(2, '0');
}

function formatUtcOffset(offsetMinutes) {
  const mins = Number.isFinite(offsetMinutes) ? (Math.trunc(offsetMinutes) || 0) : 0;
  const sign = mins >= 0 ? '+' : '-';
  const abs = Math.abs(mins);
  return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

function formatWallClockUtcSec(wallSec) {
  const d = new Date(wallSec * 1000);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

// Parses a rule 3 `<prefix>_<yyMMdd>_<HHmmss>[_<label>][ (<n>)].<ext>` local wall-clock stamp.
export function parseRule3FilenameTimestamp(filename, { century = 2000 } = {}) {
  if (typeof filename !== 'string' || !filename) return null;
  const base = filename.split(/[/\\]/u).pop() || '';
  const m = RULE3_STAMP_RE.exec(base);
  if (!m) return null;
  const year = century + Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const dt = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    dt.getUTCFullYear() !== year
    || dt.getUTCMonth() !== month - 1
    || dt.getUTCDate() !== day
    || dt.getUTCHours() !== hour
    || dt.getUTCMinutes() !== minute
    || dt.getUTCSeconds() !== second
  ) {
    return null;
  }
  const wallEpochSec = Math.floor(dt.getTime() / 1000);
  return {
    wallEpochSec,
    formatted: formatWallClockUtcSec(wallEpochSec),
    stamp: `${m[1]}${m[2]}${m[3]}_${m[4]}${m[5]}${m[6]}`,
  };
}

function firstSupportedMime(MediaRecorderCtor, candidates) {
  if (typeof MediaRecorderCtor?.isTypeSupported !== 'function') return '';
  for (const mime of candidates) {
    try {
      if (MediaRecorderCtor.isTypeSupported(mime)) return mime;
    } catch (error) {
      log.info(`recorder mime check failed (${error && error.name})`);
    }
  }
  return '';
}

export function probeRecordingCapabilities(win = globalThis.window) {
  const MediaRecorderCtor = win?.MediaRecorder;
  const hasRecorder = typeof MediaRecorderCtor === 'function';
  if (!hasRecorder) {
    return Object.freeze({
      supported: false,
      videoWithAudio: false,
      videoOnly: false,
      audioOnly: false,
      videoWithAudioMime: '',
      videoOnlyMime: '',
      audioOnlyMime: '',
    });
  }
  const videoWithAudioMime = firstSupportedMime(MediaRecorderCtor, VIDEO_AUDIO_MIMES);
  const videoOnlyMime = firstSupportedMime(MediaRecorderCtor, VIDEO_ONLY_MIMES);
  const audioOnlyMime = firstSupportedMime(MediaRecorderCtor, AUDIO_ONLY_MIMES);
  return Object.freeze({
    supported: true,
    videoWithAudio: Boolean(videoWithAudioMime),
    videoOnly: Boolean(videoOnlyMime),
    audioOnly: Boolean(audioOnlyMime),
    videoWithAudioMime,
    videoOnlyMime,
    audioOnlyMime,
  });
}

export function detectContainerFormat(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  if (data.length >= 8 && ascii(data, 4, 4) === 'ftyp') {
    const brand = ascii(data, 8, 4).trim().toLowerCase();
    if (brand === 'm4a') return { container: 'm4a', ext: '.m4a', mime: 'audio/mp4' };
    return { container: 'mp4', ext: '.mp4', mime: 'video/mp4' };
  }
  if (data.length >= 4 && data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) {
    return { container: 'webm', ext: '.webm', mime: 'video/webm' };
  }
  if (data.length >= 4 && ascii(data, 0, 4) === 'OggS') {
    return { container: 'ogg', ext: '.ogg', mime: 'audio/ogg' };
  }
  if (data.length >= 4 && ascii(data, 0, 4) === 'RIFF') {
    return { container: 'riff', ext: '.bin', mime: 'application/octet-stream' };
  }
  return { container: 'raw', ext: '.bin', mime: 'application/octet-stream' };
}

function readBoxHeader(bytes, offset, limit) {
  if (offset + 8 > limit) return null;
  let size = u32be(bytes, offset);
  const type = ascii(bytes, offset + 4, 4);
  let headerSize = 8;
  if (size === 1) {
    if (offset + 16 > limit) return null;
    size = u64beAsSafeInt(bytes, offset + 8);
    headerSize = 16;
  } else if (size === 0) {
    size = limit - offset;
  }
  if (size < headerSize || offset + size > limit) return null;
  return { size, headerSize, type, start: offset, bodyStart: offset + headerSize, end: offset + size };
}

export function inspectIsoBmff(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  const out = {
    valid: false,
    majorBrand: null,
    hasMoov: false,
    hasMoof: false,
    hasMdat: false,
    mvhdVersion: null,
    mvhdCarrier: 'NO-CARRIER',
    mvhdCreationSec1904: null,
    mvhdCreationDate: null,
    codecs: [],
    hasH264: false,
    hasAac: false,
    hasNonCompliantCodec: false,
  };
  if (data.length < 12 || ascii(data, 4, 4) !== 'ftyp') return out;
  const codecSet = new Set();

  function walk(from, to) {
    let pos = from;
    while (pos + 8 <= to) {
      const b = readBoxHeader(data, pos, to);
      if (!b) break;
      if (b.type === 'ftyp' && b.bodyStart + 4 <= b.end) {
        out.majorBrand = ascii(data, b.bodyStart, 4);
      } else if (b.type === 'moov') {
        out.hasMoov = true;
      } else if (b.type === 'moof') {
        out.hasMoof = true;
      } else if (b.type === 'mdat') {
        out.hasMdat = true;
      } else if (b.type === 'mvhd' && b.bodyStart + 12 <= b.end) {
        const version = data[b.bodyStart];
        let sec = null;
        if (version === 1) {
          if (b.bodyStart + 20 <= b.end) {
            sec = u64beAsSafeInt(data, b.bodyStart + 4);
          }
        } else if (version === 0) {
          sec = u32be(data, b.bodyStart + 4);
        }
        if (sec !== null) {
          out.mvhdVersion = version;
          out.mvhdCreationSec1904 = sec;
          if (sec === 0) {
            out.mvhdCreationDate = null;
            out.mvhdCarrier = 'NO-CARRIER';
          } else {
            out.mvhdCreationDate = new Date((sec - MAC_EPOCH_OFFSET_SEC) * 1000);
            out.mvhdCarrier = 'UTC';
          }
        }
      } else if (b.type === 'stsd' && b.bodyStart + 8 <= b.end) {
        const entryCount = u32be(data, b.bodyStart + 4);
        let ePos = b.bodyStart + 8;
        for (let i = 0; i < entryCount && ePos + 8 <= b.end; i += 1) {
          const entry = readBoxHeader(data, ePos, b.end);
          if (!entry) break;
          codecSet.add(entry.type);
          ePos = entry.end;
        }
      }
      if (CONTAINER_BOXES.has(b.type)) {
        walk(b.bodyStart, b.end);
      }
      pos = b.end;
    }
  }

  walk(0, data.length);
  out.codecs = [...codecSet];
  out.hasH264 = codecSet.has('avc1') || codecSet.has('avc3');
  out.hasAac = codecSet.has('mp4a');
  out.hasNonCompliantCodec = out.codecs.some((c) => NON_COMPLIANT_CODECS.has(c));
  out.valid = Boolean(out.majorBrand && out.hasMoov && !out.hasNonCompliantCodec);
  return out;
}

export function dateToMacEpochSec(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const ms = d.getTime();
  if (!Number.isFinite(ms)) return 0;
  return Math.max(0, Math.floor(ms / 1000) + MAC_EPOCH_OFFSET_SEC);
}

// Writes UTC seconds since 1904-01-01T00:00:00Z per ISO/IEC 14496-12 and CAPTURE-OUTPUT 0.13 rule 16
// into mvhd, tkhd, and mdhd creation/modification timestamps (v0 32-bit, v1 64-bit).
export function stampMp4CreationTime(bytes, captureDate = new Date()) {
  const out = new Uint8Array(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0));
  if (out.length < 12 || ascii(out, 4, 4) !== 'ftyp') return out;
  const sec = dateToMacEpochSec(captureDate);

  function walk(from, to) {
    let pos = from;
    while (pos + 8 <= to) {
      const b = readBoxHeader(out, pos, to);
      if (!b) break;
      if ((b.type === 'mvhd' || b.type === 'tkhd' || b.type === 'mdhd') && b.bodyStart + 12 <= b.end) {
        const version = out[b.bodyStart];
        if (version === 1 && b.bodyStart + 20 <= b.end) {
          putU64be(out, b.bodyStart + 4, sec);
          putU64be(out, b.bodyStart + 12, sec);
        } else if (version === 0 && b.bodyStart + 12 <= b.end) {
          putU32be(out, b.bodyStart + 4, sec);
          putU32be(out, b.bodyStart + 8, sec);
        }
      } else if (CONTAINER_BOXES.has(b.type)) {
        walk(b.bodyStart, b.end);
      }
      pos = b.end;
    }
  }

  walk(0, out.length);
  return out;
}

// CAPTURE-OUTPUT 0.13 rule 16: compare mvhd UTC creation_time against the rule 3 local filename
// using the capture's local UTC offset, distinguishing creation_time = 0 as NO-CARRIER.
export function compareMvhdCreationTime(
  inspection,
  { captureDate = null, filename = '', utcOffsetMinutes = null, toleranceSec = 2 } = {},
) {
  const cap = captureDate instanceof Date
    ? captureDate
    : (captureDate !== null && captureDate !== undefined ? new Date(captureDate) : null);
  const validCaptureDate = Boolean(cap && Number.isFinite(cap.getTime()));
  const validMvhdDate = Boolean(inspection?.mvhdCreationDate && Number.isFinite(inspection.mvhdCreationDate.getTime()));

  let localOffsetMinutes;
  if (Number.isFinite(utcOffsetMinutes)) {
    localOffsetMinutes = Math.trunc(utcOffsetMinutes) || 0;
  } else if (validCaptureDate) {
    localOffsetMinutes = -cap.getTimezoneOffset() || 0;
  } else if (validMvhdDate) {
    localOffsetMinutes = -inspection.mvhdCreationDate.getTimezoneOffset() || 0;
  } else {
    localOffsetMinutes = -new Date().getTimezoneOffset() || 0;
  }
  const localOffset = formatUtcOffset(localOffsetMinutes);

  const refYear = validCaptureDate
    ? cap.getUTCFullYear()
    : (validMvhdDate ? inspection.mvhdCreationDate.getUTCFullYear() : new Date().getUTCFullYear());
  const century = Math.floor(refYear / 100) * 100;
  const parsedName = parseRule3FilenameTimestamp(filename, { century });
  const filenameTime = parsedName ? parsedName.formatted : null;
  const targetWallSec = parsedName
    ? parsedName.wallEpochSec
    : (validCaptureDate ? Math.floor(cap.getTime() / 1000) + localOffsetMinutes * 60 : null);

  if (!inspection || inspection.mvhdCreationSec1904 === null || inspection.mvhdCreationSec1904 === 0) {
    return {
      ok: false,
      status: 'NO-CARRIER',
      reason: 'mvhd-no-carrier',
      mvhdVersion: inspection?.mvhdVersion ?? null,
      mvhdCreationSec1904: inspection?.mvhdCreationSec1904 ?? null,
      mvhdUtc: null,
      mvhdLocal: null,
      filenameTime,
      deltaSec: null,
      localOffset,
      localOffsetMinutes,
    };
  }

  const utcUnixSec = inspection.mvhdCreationSec1904 - MAC_EPOCH_OFFSET_SEC;
  const mvhdUtc = new Date(utcUnixSec * 1000).toISOString();
  const localWallSec = utcUnixSec + localOffsetMinutes * 60;
  const mvhdLocal = formatWallClockUtcSec(localWallSec);

  if (targetWallSec === null) {
    return {
      ok: true,
      status: 'UTC',
      reason: null,
      mvhdVersion: inspection.mvhdVersion ?? null,
      mvhdCreationSec1904: inspection.mvhdCreationSec1904,
      mvhdUtc,
      mvhdLocal,
      filenameTime: null,
      deltaSec: null,
      localOffset,
      localOffsetMinutes,
    };
  }

  const deltaSec = localWallSec - targetWallSec;
  const ok = Math.abs(deltaSec) <= toleranceSec;
  return {
    ok,
    status: ok ? 'MATCH' : 'MISMATCH',
    reason: ok ? null : 'mvhd-timestamp-mismatch',
    mvhdVersion: inspection.mvhdVersion ?? null,
    mvhdCreationSec1904: inspection.mvhdCreationSec1904,
    mvhdUtc,
    mvhdLocal,
    filenameTime,
    deltaSec,
    localOffset,
    localOffsetMinutes,
  };
}

// CAPTURE-OUTPUT 0.12 Part A items 1-4 + 0.13 rule 16: validate container, codecs, audio presence,
// and mvhd UTC creation time (0 = NO-CARRIER) against the rule 3 local filename or captureDate.
export function validateRecordingBytes(
  bytes,
  { kind = 'video', expectAudio = false, captureDate = null, filename = '', utcOffsetMinutes = null, toleranceSec = 2 } = {},
) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  const detected = detectContainerFormat(data);
  if (detected.container !== 'mp4' && detected.container !== 'm4a') {
    return {
      ok: false,
      reason: 'non-isobmff-container',
      detectedFormat: detected.container,
      audioPresent: false,
      audioAbsent: true,
      inspection: null,
    };
  }
  const inspection = inspectIsoBmff(data);
  if (!inspection.hasMoov || inspection.hasNonCompliantCodec) {
    return {
      ok: false,
      reason: inspection.hasNonCompliantCodec ? 'non-compliant-codec' : 'incomplete-moov',
      detectedFormat: detected.container,
      audioPresent: inspection.hasAac,
      audioAbsent: !inspection.hasAac,
      inspection,
    };
  }
  if (kind === 'audio') {
    if (!inspection.hasAac || inspection.hasH264) {
      return {
        ok: false,
        reason: inspection.hasAac ? 'unexpected-video-track' : 'missing-aac-track',
        detectedFormat: detected.container,
        audioPresent: inspection.hasAac,
        audioAbsent: !inspection.hasAac,
        inspection,
      };
    }
  } else {
    if (!inspection.hasH264) {
      return {
        ok: false,
        reason: 'missing-h264-track',
        detectedFormat: detected.container,
        audioPresent: inspection.hasAac,
        audioAbsent: !inspection.hasAac,
        inspection,
      };
    }
    if (expectAudio && !inspection.hasAac) {
      // Allowed under 0.12 Part A item 4 only with honest audio-absent disclosure.
      // Still verify mvhd time below before returning ok.
    }
  }
  const mvhdCheck = compareMvhdCreationTime(inspection, { captureDate, filename, utcOffsetMinutes, toleranceSec });
  if (!mvhdCheck.ok) {
    return {
      ok: false,
      reason: mvhdCheck.reason,
      detectedFormat: detected.container,
      audioPresent: inspection.hasAac,
      audioAbsent: !inspection.hasAac,
      inspection,
      mvhdCheck,
    };
  }
  return {
    ok: true,
    reason: null,
    detectedFormat: kind === 'audio' ? 'm4a' : 'mp4',
    audioPresent: inspection.hasAac,
    audioAbsent: !inspection.hasAac,
    inspection,
    mvhdCheck,
  };
}

export { u16be };
