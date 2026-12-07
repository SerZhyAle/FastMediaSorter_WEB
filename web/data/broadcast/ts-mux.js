import { bigEndian, concat } from '../e2e/bytes.js';

// The MPEG-TS body of the DEVICE-EXCHANGE 7.6 video modes (H.264 and ADTS AAC-LC), the inverse of
// ts-demux.js: PAT and PMT for the header chunk, then one PES per access unit or audio run. The demuxer
// skips access unit delimiters, so none is added.

const tsPacket = 188;
const tsPayload = tsPacket - 4;
const pidPat = 0x0000;
const pidPmt = 0x1000;
const pidVideo = 0x0100;
const pidAudio = 0x0101;
const streamTypeH264 = 0x1b;
const streamTypeAdts = 0x0f;
const streamIdVideo = 0xe0;
const streamIdAudio = 0xc0;
const wrap33 = 2 ** 33;
const flagRandomAccess = 0x40;
const flagPcr = 0x10;

let crcTable = null;

function buildCrcTable() {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index << 24;
    for (let bit = 0; bit < 8; bit += 1) value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1;
    table[index] = value >>> 0;
  }
  return table;
}

// CRC-32/MPEG-2 of the PSI sections: polynomial 0x04C11DB7, not reflected, no final XOR.
export function crc32Mpeg2(bytes) {
  crcTable ??= buildCrcTable();
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) crc = ((crc << 8) ^ crcTable[((crc >>> 24) ^ bytes[index]) & 0xff]) >>> 0;
  return crc;
}

// True when an Annex B access unit holds an IDR slice (NAL type 5).
export function isKeyAnnexB(bytes) {
  for (let index = 0; index + 3 < bytes.length; index += 1) {
    if (bytes[index] === 0 && bytes[index + 1] === 0 && bytes[index + 2] === 1) {
      if ((bytes[index + 3] & 0x1f) === 5) return true;
      index += 2;
    }
  }
  return false;
}

function ticksOf(microseconds) {
  const ticks = Math.round((microseconds * 9) / 100) % wrap33;
  return ticks < 0 ? ticks + wrap33 : ticks;
}

// The 33-bit value is split before any bitwise operator, which would cut it to 32 bits.
function timestampBytes(prefix, ticks) {
  const high = Math.floor(ticks / 2 ** 30) & 0x07;
  const low = ticks % 2 ** 30;
  return [(prefix << 4) | (high << 1) | 1, (low >> 22) & 0xff, (((low >> 15) & 0x7f) << 1) | 1, (low >> 7) & 0xff, ((low & 0x7f) << 1) | 1];
}

function pcrBytes(ticks) {
  return [Math.floor(ticks / 2 ** 25) & 0xff, Math.floor(ticks / 2 ** 17) & 0xff, Math.floor(ticks / 2 ** 9) & 0xff, Math.floor(ticks / 2) & 0xff, ((ticks & 1) << 7) | 0x7e, 0];
}

// DTS is left out: the encoders emit no B-frames, so it equals the PTS. A PES that fits the 16-bit
// length carries it, so a demuxer hands it on without waiting for the next unit start.
function pesOf(streamId, payload, ticks) {
  const headerData = timestampBytes(2, ticks);
  const length = 3 + headerData.length + payload.length;
  const bounded = length <= 0xffff ? length : 0;
  return concat(Uint8Array.of(0, 0, 1, streamId, bounded >> 8, bounded & 0xff, 0x84, 0x80, headerData.length, ...headerData), payload);
}

function psiPacket(pid, section, counter) {
  const packet = new Uint8Array(tsPacket).fill(0xff);
  packet.set([0x47, 0x40 | (pid >> 8), pid & 0xff, 0x10 | counter, 0x00], 0);
  packet.set(section, 5);
  packet.set(bigEndian(crc32Mpeg2(section), 4), 5 + section.length);
  return packet;
}

// createTsMuxer({ video, audio }) -> { header(), video(annexB, ptsUs, isKey), audio(adtsFrames, ptsUs) },
// each returning whole 188-byte packets. The PCR rides on the video PID, or on the audio PID without video.
export function createTsMuxer({ video = true, audio = true } = {}) {
  if (!video && !audio) throw new RangeError('a transport stream needs video or audio');
  const pcrPid = video ? pidVideo : pidAudio;
  const counters = new Map();

  function nextCounter(pid) {
    const counter = counters.get(pid) ?? 0;
    counters.set(pid, (counter + 1) & 0x0f);
    return counter;
  }

  function packetsOf(pid, pes, { pcr = null, randomAccess = false }) {
    const packets = [];
    for (let at = 0, first = true; at < pes.length; first = false) {
      const flags = first ? (randomAccess ? flagRandomAccess : 0) | (pcr === null ? 0 : flagPcr) : 0;
      const minimum = flags ? 2 + (flags & flagPcr ? 6 : 0) : 0;
      const take = Math.min(pes.length - at, tsPayload - minimum);
      const field = tsPayload - take;
      const packet = new Uint8Array(tsPacket);
      packet.set([0x47, (first ? 0x40 : 0) | (pid >> 8), pid & 0xff, (field > 0 ? 0x30 : 0x10) | nextCounter(pid)], 0);
      if (field > 0) {
        packet[4] = field - 1;
        if (field > 1) {
          packet[5] = flags;
          const stuffing = flags & flagPcr ? 12 : 6;
          if (flags & flagPcr) packet.set(pcrBytes(pcr), 6);
          packet.fill(0xff, stuffing, 4 + field);
        }
      }
      packet.set(pes.subarray(at, at + take), 4 + field);
      at += take;
      packets.push(packet);
    }
    return concat(...packets);
  }

  function pat() {
    return psiPacket(pidPat, Uint8Array.of(0x00, 0xb0, 13, 0x00, 0x01, 0xc1, 0x00, 0x00, 0x00, 0x01, 0xe0 | (pidPmt >> 8), pidPmt & 0xff), nextCounter(pidPat));
  }

  function pmt() {
    const streams = [];
    if (video) streams.push(streamTypeH264, 0xe0 | (pidVideo >> 8), pidVideo & 0xff, 0xf0, 0x00);
    if (audio) streams.push(streamTypeAdts, 0xe0 | (pidAudio >> 8), pidAudio & 0xff, 0xf0, 0x00);
    const length = 9 + streams.length + 4;
    const section = Uint8Array.of(0x02, 0xb0 | (length >> 8), length & 0xff, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xe0 | (pcrPid >> 8), pcrPid & 0xff, 0xf0, 0x00, ...streams);
    return psiPacket(pidPmt, section, nextCounter(pidPmt));
  }

  return Object.freeze({
    header() {
      return concat(pat(), pmt());
    },

    video(annexB, ptsUs, isKey = isKeyAnnexB(annexB)) {
      if (!video) throw new RangeError('this stream has no video');
      const ticks = ticksOf(ptsUs);
      return packetsOf(pidVideo, pesOf(streamIdVideo, annexB, ticks), { pcr: ticks, randomAccess: Boolean(isKey) });
    },

    // adtsFrames: whole ADTS frames, one Uint8Array or a list; ptsUs is the time of the first.
    audio(adtsFrames, ptsUs) {
      if (!audio) throw new RangeError('this stream has no audio');
      const ticks = ticksOf(ptsUs);
      const payload = Array.isArray(adtsFrames) ? concat(...adtsFrames) : adtsFrames;
      const carriesPcr = pcrPid === pidAudio;
      return packetsOf(pidAudio, pesOf(streamIdAudio, payload, ticks), { pcr: carriesPcr ? ticks : null, randomAccess: carriesPcr });
    },
  });
}
