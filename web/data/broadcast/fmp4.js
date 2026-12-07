// The fragmented MP4 writer of the broadcast player: one init segment and moof+mdat fragments per
// track, so each track gets its own SourceBuffer. Pure byte building: no DOM and no Media Source.

const asciiBytes = (text) => Uint8Array.from(text, (character) => character.charCodeAt(0));

function concat(parts) {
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

const u8 = (value) => Uint8Array.of(value & 0xff);
const u16 = (value) => Uint8Array.of((value >>> 8) & 0xff, value & 0xff);
const u24 = (value) => Uint8Array.of((value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
const u32 = (value) => Uint8Array.of((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
const u64 = (value) => concat([u32(Math.floor(value / 0x100000000)), u32(value % 0x100000000)]);
const zeros = (count) => new Uint8Array(count);

function box(type, ...payload) {
  const body = concat(payload);
  return concat([u32(body.length + 8), asciiBytes(type), body]);
}

const fullBox = (type, version, flags, ...payload) => box(type, u8(version), u24(flags), ...payload);

const matrix = Uint8Array.of(0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x40, 0, 0, 0);

function avc1Entry(track) {
  const avcC = box('avcC', Uint8Array.of(1, track.sps[1], track.sps[2], track.sps[3], 0xff, 0xe1), u16(track.sps.length), track.sps,
    u8(1), u16(track.pps.length), track.pps);
  return box('avc1', zeros(6), u16(1), zeros(16), u16(track.width), u16(track.height), u32(0x00480000), u32(0x00480000), u32(0),
    u16(1), zeros(32), u16(0x18), u16(0xffff), avcC);
}

function esds(track) {
  const config = track.audioSpecificConfig;
  const decoderSpecific = concat([Uint8Array.of(0x05, config.length), config]);
  const decoderConfig = concat([Uint8Array.of(0x04, 13 + decoderSpecific.length, 0x40, 0x15), u24(0), u32(0), u32(0), decoderSpecific]);
  const slConfig = Uint8Array.of(0x06, 1, 2);
  const inner = concat([u16(1), u8(0), decoderConfig, slConfig]);
  return fullBox('esds', 0, 0, Uint8Array.of(0x03, inner.length), inner);
}

function mp4aEntry(track) {
  return box('mp4a', zeros(6), u16(1), zeros(8), u16(track.channels), u16(16), zeros(4), u32(track.sampleRate * 65536), esds(track));
}

// track: { kind: 'video', timescale, width, height, sps, pps } or { kind: 'audio', timescale, channels, sampleRate, audioSpecificConfig }.
export function initSegment(track) {
  const isVideo = track.kind === 'video';
  const ftyp = box('ftyp', asciiBytes('isom'), u32(1), asciiBytes('isom'), asciiBytes('iso5'), asciiBytes(isVideo ? 'avc1' : 'mp41'));
  const mvhd = fullBox('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(0), u32(0x00010000), u16(0x0100), zeros(10), matrix, zeros(24), u32(2));
  const tkhd = fullBox('tkhd', 0, 3, u32(0), u32(0), u32(1), zeros(4), u32(0), zeros(8), u16(0), u16(0), u16(isVideo ? 0 : 0x0100), u16(0),
    matrix, u32((isVideo ? track.width : 0) * 65536), u32((isVideo ? track.height : 0) * 65536));
  const mdhd = fullBox('mdhd', 0, 0, u32(0), u32(0), u32(track.timescale), u32(0), u16(0x55c4), u16(0));
  const hdlr = fullBox('hdlr', 0, 0, u32(0), asciiBytes(isVideo ? 'vide' : 'soun'), zeros(12), asciiBytes(isVideo ? 'video\0' : 'audio\0'));
  const mediaHeader = isVideo ? fullBox('vmhd', 0, 1, zeros(8)) : fullBox('smhd', 0, 0, zeros(4));
  const dinf = box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));
  const stsd = fullBox('stsd', 0, 0, u32(1), isVideo ? avc1Entry(track) : mp4aEntry(track));
  const stbl = box('stbl', stsd, fullBox('stts', 0, 0, u32(0)), fullBox('stsc', 0, 0, u32(0)), fullBox('stsz', 0, 0, u32(0), u32(0)), fullBox('stco', 0, 0, u32(0)));
  const moov = box('moov', mvhd, box('trak', tkhd, box('mdia', mdhd, hdlr, box('minf', mediaHeader, dinf, stbl))),
    box('mvex', fullBox('trex', 0, 0, u32(1), u32(1), u32(0), u32(0), u32(0))));
  return concat([ftyp, moov]);
}

const syncFlags = 0x02000000;
const nonSyncFlags = 0x01010000;
// trun carries the data offset and, per sample, duration, size, flags and composition offset.
const trunFlags = 0x000f01;

// samples: { duration, size, key, cts, parts: Uint8Array[] }; baseTime in the track's timescale.
export function fragment(sequence, samples, baseTime) {
  const entries = [];
  const parts = [];
  for (const sample of samples) {
    entries.push(u32(sample.duration), u32(sample.size), u32(sample.key ? syncFlags : nonSyncFlags), u32(sample.cts >>> 0));
    for (const part of sample.parts) parts.push(part);
  }
  const trunBody = (dataOffset) => [u32(samples.length), u32(dataOffset), ...entries];
  const moofFor = (dataOffset) => box('moof', fullBox('mfhd', 0, 0, u32(sequence)),
    box('traf', fullBox('tfhd', 0, 0x020000, u32(1)), fullBox('tfdt', 1, 0, u64(baseTime)), fullBox('trun', 1, trunFlags, ...trunBody(dataOffset))));
  const moofSize = moofFor(0).length;
  return concat([moofFor(moofSize + 8), box('mdat', ...parts)]);
}
