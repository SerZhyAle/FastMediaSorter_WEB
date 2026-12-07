// The two body formats of DEVICE-EXCHANGE 7.6, read from bytes split anywhere: ADTS AAC-LC frames
// (`AUDIO_ONLY`) and MPEG-TS with H.264 and ADTS AAC-LC on the PIDs the PAT and PMT name (the video
// modes). A listener receives the payloads with no chunk framing, so a relay skip shows only as a
// continuity break, after which video waits for the next keyframe.

const sampleRates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
const tsPacket = 188;
const tsSync = 0x47;
const streamTypeH264 = 0x1b;
const streamTypeAdts = 0x0f;
export const wrap33 = 2 ** 33;

export function joinBytes(parts) {
  if (parts.length === 1) return parts[0];
  let size = 0;
  for (const part of parts) size += part.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

// { length, headerLength, profile, rateIndex, sampleRate, channels }, or null when the bytes are no ADTS header.
export function parseAdtsHeader(bytes, at) {
  if (bytes[at] !== 0xff || (bytes[at + 1] & 0xf6) !== 0xf0) return null;
  const rateIndex = (bytes[at + 2] >> 2) & 0x0f;
  if (rateIndex >= sampleRates.length) return null;
  const length = ((bytes[at + 3] & 0x03) << 11) | (bytes[at + 4] << 3) | (bytes[at + 5] >> 5);
  const headerLength = bytes[at + 1] & 0x01 ? 7 : 9;
  if (length <= headerLength) return null;
  return {
    length,
    headerLength,
    profile: ((bytes[at + 2] >> 6) & 0x03) + 1,
    rateIndex,
    sampleRate: sampleRates[rateIndex],
    channels: ((bytes[at + 2] & 0x01) << 2) | (bytes[at + 3] >> 6),
  };
}

export function audioConfigOf(header) {
  return {
    objectType: header.profile,
    sampleRate: header.sampleRate,
    channels: header.channels,
    audioSpecificConfig: Uint8Array.of((header.profile << 3) | (header.rateIndex >> 1), ((header.rateIndex & 1) << 7) | (header.channels << 3)),
  };
}

// Feeds whole ADTS frames to onFrame({ header, payload }), keeping a partial frame for the next push.
export class AdtsReader {
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.rest = new Uint8Array(0);
    this.resyncs = 0;
  }

  push(bytes) {
    const data = this.rest.length ? joinBytes([this.rest, bytes]) : bytes;
    let at = 0;
    while (data.length - at >= 7) {
      const header = parseAdtsHeader(data, at);
      if (!header) {
        at += 1;
        this.resyncs += 1;
        continue;
      }
      if (data.length - at < header.length) break;
      this.onFrame({ header, payload: data.subarray(at + header.headerLength, at + header.length) });
      at += header.length;
    }
    this.rest = data.slice(at);
  }
}

function readTimestamp(bytes, at) {
  return (bytes[at] & 0x0e) * 0x20000000 + (bytes[at + 1] << 22) + ((bytes[at + 2] & 0xfe) << 14) + (bytes[at + 3] << 7) + (bytes[at + 4] >> 1);
}

function splitAnnexB(bytes) {
  const nals = [];
  let start = -1;
  for (let i = 0; i + 2 < bytes.length; i += 1) {
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1) {
      if (start >= 0) {
        let end = i;
        while (end > start && bytes[end - 1] === 0) end -= 1;
        nals.push(bytes.subarray(start, end));
      }
      start = i + 3;
      i += 2;
    }
  }
  if (start >= 0) nals.push(bytes.subarray(start));
  return nals;
}

function unescapeRbsp(nal) {
  const out = new Uint8Array(nal.length);
  let n = 0;
  for (let i = 0; i < nal.length; i += 1) {
    if (i >= 2 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) continue;
    out[n++] = nal[i];
  }
  return out.subarray(0, n);
}

class Bits {
  constructor(bytes) {
    this.bytes = bytes;
    this.at = 0;
  }

  bit() {
    const value = (this.bytes[this.at >> 3] >> (7 - (this.at & 7))) & 1;
    this.at += 1;
    return value;
  }

  bits(count) {
    let value = 0;
    for (let i = 0; i < count; i += 1) value = value * 2 + this.bit();
    return value;
  }

  ue() {
    let zeros = 0;
    while (this.at < this.bytes.length * 8 && this.bit() === 0) zeros += 1;
    return 2 ** zeros - 1 + this.bits(zeros);
  }

  se() {
    const value = this.ue();
    return value % 2 ? (value + 1) / 2 : -value / 2;
  }
}

function skipScalingList(bits, size) {
  let last = 8;
  let next = 8;
  for (let i = 0; i < size; i += 1) {
    if (next !== 0) next = (last + bits.se() + 256) % 256;
    last = next === 0 ? last : next;
  }
}

const highProfiles = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

// The display size and the avc1 codec string of an SPS NAL.
export function parseSps(sps) {
  const bits = new Bits(unescapeRbsp(sps.subarray(1)));
  const profile = bits.bits(8);
  bits.bits(8);
  bits.bits(8);
  bits.ue();
  let chroma = 1;
  if (highProfiles.has(profile)) {
    chroma = bits.ue();
    if (chroma === 3) bits.bit();
    bits.ue();
    bits.ue();
    bits.bit();
    if (bits.bit()) {
      const lists = chroma === 3 ? 12 : 8;
      for (let i = 0; i < lists; i += 1) {
        if (bits.bit()) skipScalingList(bits, i < 6 ? 16 : 64);
      }
    }
  }
  bits.ue();
  const pocType = bits.ue();
  if (pocType === 0) {
    bits.ue();
  } else if (pocType === 1) {
    bits.bit();
    bits.se();
    bits.se();
    const cycle = bits.ue();
    for (let i = 0; i < cycle; i += 1) bits.se();
  }
  bits.ue();
  bits.bit();
  const widthMbs = bits.ue() + 1;
  const heightUnits = bits.ue() + 1;
  const frameMbsOnly = bits.bit();
  if (!frameMbsOnly) bits.bit();
  bits.bit();
  let crop = [0, 0, 0, 0];
  if (bits.bit()) crop = [bits.ue(), bits.ue(), bits.ue(), bits.ue()];
  const cropX = chroma === 0 || chroma === 3 ? 1 : 2;
  const cropY = (chroma === 1 ? 2 : 1) * (2 - frameMbsOnly);
  const hex = (value) => value.toString(16).padStart(2, '0');
  return {
    width: widthMbs * 16 - (crop[0] + crop[1]) * cropX,
    height: (2 - frameMbsOnly) * heightUnits * 16 - (crop[2] + crop[3]) * cropY,
    codec: `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`,
  };
}

// onProgram({ hasVideo, hasAudio }), onVideo({ pts, dts, key, nals, sps, pps }), onAudio({ pts, header, payload }).
export class TsDemux {
  constructor({ onProgram, onVideo, onAudio }) {
    this.onProgram = onProgram;
    this.onVideo = onVideo;
    this.onAudio = onAudio;
    this.rest = new Uint8Array(0);
    this.pmtPid = -1;
    this.videoPid = -1;
    this.audioPid = -1;
    this.pes = new Map();
    this.continuity = new Map();
    this.audioRest = new Uint8Array(0);
    this.needKey = true;
    this.sps = null;
    this.pps = null;
    this.stats = { packets: 0, resyncs: 0, continuityBreaks: 0, droppedPes: 0, droppedBeforeKey: 0 };
  }

  push(bytes) {
    const data = this.rest.length ? joinBytes([this.rest, bytes]) : bytes;
    let at = 0;
    while (data.length - at >= tsPacket) {
      if (data[at] !== tsSync) {
        at += 1;
        this.stats.resyncs += 1;
        continue;
      }
      this.packet(data, at);
      at += tsPacket;
    }
    this.rest = data.slice(at);
  }

  packet(bytes, at) {
    this.stats.packets += 1;
    const unitStart = (bytes[at + 1] & 0x40) !== 0;
    const pid = ((bytes[at + 1] & 0x1f) << 8) | bytes[at + 2];
    const control = (bytes[at + 3] >> 4) & 0x03;
    const counter = bytes[at + 3] & 0x0f;
    let payload = at + 4;
    if (control === 2 || control === 3) payload += 1 + bytes[at + 4];
    if (control === 0 || control === 2 || payload >= at + tsPacket) return;
    const body = bytes.subarray(payload, at + tsPacket);
    if (pid === 0) {
      this.pat(body, unitStart);
      return;
    }
    if (pid === this.pmtPid) {
      this.pmt(body, unitStart);
      return;
    }
    if (pid !== this.videoPid && pid !== this.audioPid) return;
    const expected = this.continuity.get(pid);
    const broken = expected !== undefined && counter !== expected;
    this.continuity.set(pid, (counter + 1) & 0x0f);
    if (broken) {
      this.stats.continuityBreaks += 1;
      this.drop(pid);
    }
    if (unitStart) {
      this.flush(pid);
      this.pes.set(pid, { parts: [body], size: body.length });
      this.checkBounded(pid);
      return;
    }
    const open = this.pes.get(pid);
    if (!open) return;
    open.parts.push(body);
    open.size += body.length;
    this.checkBounded(pid);
  }

  pat(body, unitStart) {
    if (!unitStart) return;
    const start = 1 + body[0];
    if (body[start] !== 0x00) return;
    const sectionLength = ((body[start + 1] & 0x0f) << 8) | body[start + 2];
    for (let i = start + 8; i + 4 <= start + 3 + sectionLength - 4; i += 4) {
      const program = (body[i] << 8) | body[i + 1];
      if (program !== 0) {
        this.pmtPid = ((body[i + 2] & 0x1f) << 8) | body[i + 3];
        return;
      }
    }
  }

  pmt(body, unitStart) {
    if (!unitStart) return;
    const start = 1 + body[0];
    if (body[start] !== 0x02) return;
    const sectionLength = ((body[start + 1] & 0x0f) << 8) | body[start + 2];
    const end = start + 3 + sectionLength - 4;
    const infoLength = ((body[start + 10] & 0x0f) << 8) | body[start + 11];
    let video = -1;
    let audio = -1;
    for (let i = start + 12 + infoLength; i + 5 <= end;) {
      const type = body[i];
      const pid = ((body[i + 1] & 0x1f) << 8) | body[i + 2];
      if (type === streamTypeH264 && video < 0) video = pid;
      if (type === streamTypeAdts && audio < 0) audio = pid;
      i += 5 + (((body[i + 3] & 0x0f) << 8) | body[i + 4]);
    }
    if (video === this.videoPid && audio === this.audioPid) return;
    this.flushAll();
    this.videoPid = video;
    this.audioPid = audio;
    this.onProgram({ hasVideo: video >= 0, hasAudio: audio >= 0 });
  }

  drop(pid) {
    if (this.pes.delete(pid)) this.stats.droppedPes += 1;
    if (pid === this.videoPid) this.needKey = true;
    if (pid === this.audioPid) this.audioRest = new Uint8Array(0);
  }

  // A bounded PES ends at its length, so audio does not wait for the next packet of its PID.
  checkBounded(pid) {
    const open = this.pes.get(pid);
    if (!open || open.parts[0].length < 6) return;
    const first = open.parts[0];
    const length = (first[4] << 8) | first[5];
    if (length !== 0 && open.size >= length + 6) this.flush(pid);
  }

  flushAll() {
    for (const pid of [...this.pes.keys()]) this.flush(pid);
  }

  // An unbounded video PES ends at the next unit start: one access unit of delay.
  flush(pid) {
    const open = this.pes.get(pid);
    if (!open) return;
    this.pes.delete(pid);
    const bytes = joinBytes(open.parts);
    if (bytes.length < 9 || bytes[0] !== 0 || bytes[1] !== 0 || bytes[2] !== 1) return;
    const flags = bytes[7] >> 6;
    if ((flags & 2) === 0) return;
    const pts = readTimestamp(bytes, 9);
    const dts = flags === 3 ? readTimestamp(bytes, 14) : pts;
    const payload = bytes.subarray(9 + bytes[8]);
    if (pid === this.videoPid) this.video(payload, pts, dts);
    else this.audio(payload, pts);
  }

  video(payload, pts, dts) {
    const nals = [];
    let key = false;
    for (const nal of splitAnnexB(payload)) {
      const type = nal[0] & 0x1f;
      if (type === 7) this.sps = nal.slice();
      else if (type === 8) this.pps = nal.slice();
      else if (type === 9 || type === 12) continue;
      else {
        if (type === 5) key = true;
        nals.push(nal);
      }
    }
    if (nals.length === 0) return;
    if (this.needKey && !key) {
      this.stats.droppedBeforeKey += 1;
      return;
    }
    if (key) this.needKey = false;
    this.onVideo({ pts, dts, key, nals, sps: this.sps, pps: this.pps });
  }

  audio(payload, pts) {
    const data = this.audioRest.length ? joinBytes([this.audioRest, payload]) : payload;
    let at = 0;
    let index = 0;
    while (data.length - at >= 7) {
      const header = parseAdtsHeader(data, at);
      if (!header) {
        at += 1;
        continue;
      }
      if (data.length - at < header.length) break;
      const framePts = pts + (index * 1024 * 90000) / header.sampleRate;
      this.onAudio({ pts: framePts % wrap33, header, payload: data.subarray(at + header.headerLength, at + header.length) });
      at += header.length;
      index += 1;
    }
    this.audioRest = data.slice(at);
  }
}
