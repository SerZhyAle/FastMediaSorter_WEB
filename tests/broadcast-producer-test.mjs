// Fast Node checks of the broadcast producer data modules (FMSWEB-0088 phase 1): the sealed relay writer
// against the e2e-v1 relay vector and the relay reader, the MPEG-TS muxer against TsDemux on real Android
// frames, the link verifiers against node:crypto PBKDF2, and the descriptor hand-off codec.
// Run: node tests/broadcast-producer-test.mjs

import assert from 'node:assert/strict';
import { pbkdf2Sync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createRelayReader, keyIdOf, RelayRefusal } from '../web/data/broadcast/relay-records.js';
import { chunkOf, createRelayWriter, endChunk, flagJoinable, flagMedia, maxChunkLength, maxMediaPerChunk } from '../web/data/broadcast/relay-writer.js';
import { TsDemux } from '../web/data/broadcast/ts-demux.js';
import { createTsMuxer, crc32Mpeg2, isKeyAnnexB } from '../web/data/broadcast/ts-mux.js';
import { linkUser, makeVerifier, newOwnPassword, ownUser, pbkdf2Iterations, validLinkPassword, verifiersFor } from '../web/data/broadcast/link-verifier.js';
import { barcodePrefix, decodeBarcode, encodeBarcode, fallbackPage, linkText, maxFileBytes, readDescriptorFile, readDescriptorText, readLink } from '../web/data/broadcast/descriptor-codec.js';
import { concat, fromBase64Url, utf8 } from '../web/data/e2e/bytes.js';

const rootDir = resolve(import.meta.dirname, '..');
let checks = 0;

function check(condition, message) {
  assert.ok(condition, message);
  checks += 1;
}

function checkEqual(actual, expected, message) {
  assert.deepStrictEqual(actual, expected, message);
  checks += 1;
}

async function checkRejects(promise, matcher, message) {
  await assert.rejects(promise, matcher, message);
  checks += 1;
}

const hex = (text) => Uint8Array.from(Buffer.from(text, 'hex'));
const hexOf = (bytes) => Buffer.from(bytes).toString('hex');
const sameBytes = (left, right) => left.length === right.length && Buffer.from(left).equals(Buffer.from(right));
const uint32 = (bytes, at) => ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;

function recordsOf(payload) {
  const records = [];
  for (let at = 0; at < payload.length;) {
    const length = uint32(payload, at);
    records.push({ type: payload[at + 4], body: payload.subarray(at + 5, at + 4 + length) });
    at += 4 + length;
  }
  return records;
}

function chunksOf(bytes) {
  const chunks = [];
  for (let at = 0; at < bytes.length;) {
    const length = uint32(bytes, at);
    chunks.push({ length, flag: bytes[at + 4], payload: bytes.subarray(at + 5, at + 4 + length) });
    at += 4 + length;
  }
  return chunks;
}

async function relayChecks() {
  const relay = JSON.parse(readFileSync(resolve(rootDir, 'tests/vectors/e2e-v1.json'), 'utf8')).relay;
  const named = Object.entries(relay.groupKeys).map(([name, text]) => ({ name, key: hex(text) }));
  for (const entry of named) entry.id = hexOf(await keyIdOf(entry.key));

  // The vector's epoch keys and nonces, in the order the writer draws them: the epoch key when the
  // epoch opens, one nonce per ring entry, one per media record.
  const draws = [];
  const plan = [];
  for (const chunk of relay.chunks) {
    const payload = fromBase64Url(chunk.payload);
    const step = { chunk, payload, members: null };
    for (const record of recordsOf(payload)) {
      if (record.type === 0x4b) {
        draws.push(hex(relay.epochKeys[String(chunk.epoch)]));
        const typeLength = record.body[4];
        const count = record.body[5 + typeLength];
        step.members = [];
        for (let index = 0, at = 6 + typeLength; index < count; index += 1, at += 68) {
          step.members.push(named.find((entry) => entry.id === hexOf(record.body.subarray(at, at + 8))));
          draws.push(record.body.slice(at + 8, at + 20));
        }
      } else {
        draws.push(record.body.slice(4, 16));
      }
    }
    plan.push(step);
  }
  const randomBytes = (length) => {
    const next = draws.shift();
    assert.equal(next?.length, length, 'the writer draws random bytes in the vector order');
    return next;
  };

  let writer = null;
  let members = null;
  const written = [];
  for (const [index, step] of plan.entries()) {
    const { chunk } = step;
    const clear = concat(...chunk.clearMedia.map(hex));
    let out;
    if (chunk.flag === 2) {
      members = step.members;
      const keys = members.map((entry) => entry.key);
      if (writer) {
        checkEqual(await writer.newEpoch(keys), chunk.epoch, `newEpoch opens epoch ${chunk.epoch}`);
      } else {
        writer = createRelayWriter({ broadcastId: relay.broadcastId, groupKeys: keys, mediaType: relay.mediaType, randomBytes });
        checkEqual(writer.epoch, chunk.epoch, 'the first epoch is the vector first epoch');
      }
      out = await writer.headerChunk(clear);
    } else {
      out = await writer.mediaChunk(clear, { joinable: chunk.flag === flagJoinable });
    }
    check(sameBytes(out, chunkOf(chunk.flag, step.payload)), `chunk ${index} (flag ${chunk.flag}, epoch ${chunk.epoch}) equals the vector byte for byte`);
    written.push({ flag: chunk.flag, members: members.map((entry) => entry.name), out, clear: chunk.clearMedia });
  }
  checkEqual(draws.length, 0, 'every vector random value was drawn');

  for (const entry of named) {
    const opened = [];
    const reader = createRelayReader({ broadcastId: relay.broadcastId, groupKeys: [entry.key], onClear: (bytes) => opened.push(hexOf(bytes)) });
    const expected = [];
    let shut = null;
    for (const item of written) {
      if (item.members.includes(entry.name)) {
        await reader.push(item.out.subarray(5));
        expected.push(...item.clear);
      } else if (item.flag === 2 && expected.length > 0) {
        shut = item;
        break;
      }
    }
    checkEqual(opened, expected, `the reader opens every writer chunk addressed to ${entry.name}`);
    if (shut) await checkRejects(reader.push(shut.out.subarray(5)), (error) => error instanceof RelayRefusal && error.kind === 'sealed-failed', `${entry.name}, dropped from the next ring, opens nothing of it`);
  }

  checkEqual(endChunk(), new Uint8Array(4), 'the end chunk is a zero length word');
  assert.throws(() => chunkOf(flagMedia, new Uint8Array(maxChunkLength)), RangeError);
  checks += 1;

  const key = crypto.getRandomValues(new Uint8Array(32));
  const audioWriter = createRelayWriter({ broadcastId: 'b-1', groupKeys: [key], mediaType: 'audio/aac' });
  const audioHeader = chunksOf(await audioWriter.headerChunk());
  check(audioHeader.length === 1 && audioHeader[0].flag === 2 && recordsOf(audioHeader[0].payload).length === 1, 'an ADTS header chunk holds the ring alone');
  const big = Uint8Array.from({ length: maxMediaPerChunk + 1000 }, (_, index) => index & 0xff);
  const split = chunksOf(await audioWriter.mediaChunk(big, { joinable: true }));
  checkEqual(split.map((chunk) => [chunk.flag, chunk.length <= maxChunkLength]), [[1, true], [0, true]], 'an oversized run splits into a joinable chunk and a flag 0 continuation');
  checkEqual(split[0].length, maxChunkLength, 'the first chunk fills the item U bound exactly');
  const reopened = [];
  const bigReader = createRelayReader({ broadcastId: 'b-1', groupKeys: [key], onClear: (bytes) => reopened.push(bytes) });
  await bigReader.push(audioHeader[0].payload);
  for (const chunk of split) await bigReader.push(chunk.payload);
  check(sameBytes(concat(...reopened), big), 'the reader reassembles the split run');
  checkEqual(await audioWriter.newEpoch(), 2, 'a new epoch without a key change keeps counting');
}

function annexBOf(unit) {
  const startCode = Uint8Array.of(0, 0, 0, 1);
  const nals = unit.key ? [unit.sps, unit.pps, ...unit.nals] : unit.nals;
  return concat(...nals.flatMap((nal) => [startCode, nal]));
}

function demuxAll(bytes, pieceSize) {
  const found = { programs: [], units: [], frames: [] };
  const demux = new TsDemux({
    onProgram: (program) => found.programs.push(program),
    onVideo: (unit) => found.units.push({ pts: unit.pts, key: unit.key, nals: unit.nals.map((nal) => Uint8Array.from(nal)), sps: unit.sps && Uint8Array.from(unit.sps), pps: unit.pps && Uint8Array.from(unit.pps) }),
    onAudio: (frame) => found.frames.push({ pts: frame.pts, adts: Uint8Array.from(new Uint8Array(frame.payload.buffer, frame.payload.byteOffset - frame.header.headerLength, frame.header.length)) }),
  });
  for (let at = 0; at < bytes.length; at += pieceSize) demux.push(bytes.subarray(at, at + pieceSize));
  demux.flushAll();
  found.stats = demux.stats;
  return found;
}

function packetsOf(bytes) {
  const packets = [];
  for (let at = 0; at < bytes.length; at += 188) packets.push(bytes.subarray(at, at + 188));
  return packets;
}

const pesStarts = (bytes, pid) => packetsOf(bytes).filter((packet) => (packet[1] & 0x40) && (((packet[1] & 0x1f) << 8) | packet[2]) === pid);
const sameUnits = (left, right) => left.length === right.length && left.every((unit, index) => unit.key === right[index].key && unit.pts === right[index].pts && unit.nals.map(hexOf).join('.') === right[index].nals.map(hexOf).join('.'));
const sameFrames = (left, right) => left.length === right.length && left.every((frame, index) => sameBytes(frame.adts, right[index].adts) && Math.abs(frame.pts - right[index].pts) <= 1);

function tsChecks() {
  checkEqual(crc32Mpeg2(utf8('123456789')), 0x0376e6e7, 'CRC-32/MPEG-2 check value');
  const source = demuxAll(Uint8Array.from(readFileSync(resolve(rootDir, 'tests/vectors/broadcast/ts-and.bin'))), 65536);
  check(source.units.length > 10 && source.frames.length > 10 && source.units[0].key, 'the Android sample yields access units and AAC frames');
  check(source.units.every((unit) => isKeyAnnexB(annexBOf(unit)) === unit.key), 'isKeyAnnexB finds the IDR slice of every keyframe and no other');

  const muxer = createTsMuxer({ video: true, audio: true });
  const header = muxer.header();
  check(header.length === 376 && packetsOf(header).every((packet) => crc32Mpeg2(packet.subarray(5, 5 + 3 + (((packet[6] & 0x0f) << 8) | packet[7]))) === 0), 'PAT and PMT are two packets whose sections carry a valid CRC');
  const events = [...source.units.map((unit) => ({ pts: unit.pts, unit })), ...source.frames.map((frame) => ({ pts: frame.pts, frame }))].sort((left, right) => left.pts - right.pts);
  const parts = [header];
  for (const event of events) {
    parts.push(event.unit ? muxer.video(annexBOf(event.unit), (event.unit.pts * 100) / 9, event.unit.key) : muxer.audio(event.frame.adts, (event.frame.pts * 100) / 9));
  }
  const stream = concat(...parts);
  check(stream.length % 188 === 0 && packetsOf(stream).every((packet) => packet[0] === 0x47), 'the muxer writes whole 188-byte packets');
  const muxed = demuxAll(stream, 1000);
  checkEqual(muxed.programs, [{ hasVideo: true, hasAudio: true }], 'the PMT names H.264 and ADTS AAC');
  check(sameUnits(muxed.units, source.units.map((unit) => ({ ...unit, pts: Math.round(unit.pts) }))), 'TsDemux returns every access unit with its NAL units, key flag and PTS');
  checkEqual(muxed.units[0].sps && hexOf(muxed.units[0].sps), hexOf(source.units[0].sps), 'the keyframe carries the SPS');
  check(sameFrames(muxed.frames, source.frames), 'TsDemux returns every ADTS frame with its PTS');
  checkEqual([muxed.stats.continuityBreaks, muxed.stats.resyncs, muxed.stats.droppedPes, muxed.stats.droppedBeforeKey], [0, 0, 0, 0], 'no continuity break, resync or dropped PES');
  const videoStarts = pesStarts(stream, 0x100);
  const deltaIndex = source.units.findIndex((unit) => !unit.key);
  check(videoStarts.length === source.units.length, 'one video PES per access unit');
  check((videoStarts[0][3] & 0x20) && videoStarts[0][5] === 0x50, 'a keyframe packet carries the PCR and the random access indicator');
  check((videoStarts[deltaIndex][3] & 0x20) && videoStarts[deltaIndex][5] === 0x10, 'other video PES starts carry the PCR alone');

  const audioOnly = createTsMuxer({ video: false, audio: true });
  const audioStream = concat(audioOnly.header(), ...source.frames.map((frame) => audioOnly.audio([frame.adts], (frame.pts * 100) / 9)));
  const audioMuxed = demuxAll(audioStream, 777);
  checkEqual(audioMuxed.programs, [{ hasVideo: false, hasAudio: true }], 'an audio-only PMT names ADTS AAC alone');
  check(sameFrames(audioMuxed.frames, source.frames), 'audio-only frames come back whole');
  check(pesStarts(audioStream, 0x101).every((packet) => (packet[3] & 0x20) && (packet[5] & 0x10)), 'without video the PCR rides on the audio PID');
  assert.throws(() => createTsMuxer({ video: false, audio: false }), RangeError);
  assert.throws(() => audioOnly.video(annexBOf(source.units[0]), 0), RangeError);
  checks += 2;
}

async function verifierChecks() {
  checkEqual(pbkdf2Iterations, 600000, 'the PBKDF2 count is 600000');
  const salt = Uint8Array.from({ length: 16 }, (_, index) => index * 7 + 1);
  const password = 'Пароль ü \u{1F511}';
  const verifier = await makeVerifier(linkUser, password, { salt });
  const expected = pbkdf2Sync(Buffer.from(password, 'utf8'), salt, 600000, 32, 'sha256');
  checkEqual(verifier, { user: 'listener', salt: Buffer.from(salt).toString('base64url'), hash: expected.toString('base64url') }, 'the default verifier equals node:crypto PBKDF2-HMAC-SHA256 at 600000');

  const [first, second] = await Promise.all([makeVerifier(ownUser, 'x', { iterations: 1000 }), makeVerifier(ownUser, 'x', { iterations: 1000 })]);
  check(fromBase64Url(first.salt).length === 16 && fromBase64Url(first.hash).length === 32 && first.salt !== second.salt, 'each verifier draws its own 16-byte salt');

  const cases = [['', false], ['a', true], ['a'.repeat(64), true], ['a'.repeat(65), false], ['ab\u0007c', false], ['tab\there', false], ['\u{1F511}'.repeat(64), true], ['\u{1F511}'.repeat(65), false], ['\uD800x', false], [null, false]];
  checkEqual(cases.map(([text]) => validLinkPassword(text)), cases.map(([, valid]) => valid), 'validLinkPassword counts code points and refuses control characters');

  const own = newOwnPassword();
  check(own.length === 32 && fromBase64Url(own).length === 24 && own !== newOwnPassword(), 'the own password is 24 random bytes in base64url');
  checkEqual(await verifiersFor({ linkPassword: null, ownPassword: own }), [], 'no password means no verifiers');
  const pair = await verifiersFor({ linkPassword: 'secret', ownPassword: own }, { iterations: 1000 });
  checkEqual(pair.map((entry) => entry.user), ['listener', 'own'], 'the link pair comes first, then the own pair');
  checkEqual(pair[1].hash, pbkdf2Sync(Buffer.from(own, 'utf8'), fromBase64Url(pair[1].salt), 1000, 32, 'sha256').toString('base64url'), 'the own pair hashes the own password');
  await checkRejects(verifiersFor({ linkPassword: 'a'.repeat(65), ownPassword: own }), RangeError, 'an invalid link password is refused');
}

async function descriptorChecks() {
  const descriptor = { schemaVersion: 1, title: 'Трансляція з браузера', url: 'https://relay.example/v2/b/abc/stream', endpoints: [{ kind: 'RELAY', seal: { v: 1, key: 'AAAA' } }], auth: { scheme: 'password-v1', user: 'listener' } };
  const barcode = await encodeBarcode(descriptor);
  const body = barcode.slice(barcodePrefix.length);
  check(barcode.startsWith(barcodePrefix) && /^[A-Za-z0-9+/]*={0,2}$/.test(body) && body.length % 4 === 0, 'the barcode is FMSBCAST1 and padded standard Base64');
  checkEqual(JSON.parse(gunzipSync(Buffer.from(body, 'base64')).toString('utf8')), descriptor, 'node:zlib inflates the barcode to the descriptor');
  checkEqual(await decodeBarcode(barcode), { ok: true, descriptor }, 'the barcode decodes to the descriptor');
  const fromDotNet = `${barcodePrefix}${gzipSync(Buffer.from(JSON.stringify(descriptor))).toString('base64')}`;
  checkEqual(await decodeBarcode(fromDotNet), { ok: true, descriptor }, 'a barcode gzipped elsewhere decodes');

  const packed = Buffer.from(body, 'base64');
  const damaged = Buffer.from(packed);
  damaged[Math.floor(damaged.length / 2)] ^= 0x55;
  const refusals = await Promise.all([
    decodeBarcode(`${barcodePrefix}${damaged.toString('base64')}`),
    decodeBarcode(`${barcodePrefix}${Buffer.concat([packed, packed]).toString('base64')}`),
    decodeBarcode(`${barcodePrefix}${Buffer.concat([packed, Buffer.from('junk')]).toString('base64')}`),
    decodeBarcode(`${barcodePrefix}${body.replace(/[A-Za-z]/, '-')}`),
    decodeBarcode(`FMSBCAST2:${body}`),
    decodeBarcode(`${barcodePrefix}${gzipSync(Buffer.from(`{"pad":"${' '.repeat(maxFileBytes)}"}`)).toString('base64')}`),
    decodeBarcode(`${barcodePrefix}${Buffer.from('{"a":1}').toString('base64')}`),
  ]);
  checkEqual(refusals.map((result) => result.ok), [false, false, false, false, false, false, false], 'damaged, doubled, trailing, unpadded, foreign, oversized and plain payloads are refused');
  checkEqual(refusals[5].reason, 'too-large', 'a gzip bomb stops at 64 KiB');

  const json = JSON.stringify(descriptor);
  checkEqual(await readDescriptorText(json), { ok: true, descriptor }, 'plain JSON text reads');
  checkEqual(await readDescriptorText(`  ${barcode}\n`), { ok: true, descriptor }, 'FMSBCAST1 text reads');
  checkEqual((await readDescriptorText('hello')).ok, false, 'other text is refused');
  checkEqual(await readDescriptorFile(concat(Uint8Array.of(0xef, 0xbb, 0xbf), utf8(json))), { ok: true, descriptor }, 'a UTF-8 file with a BOM reads');
  checkEqual(await readDescriptorFile(utf8(barcode)), { ok: true, descriptor }, 'a file holding FMSBCAST1 text reads');
  checkEqual(await readDescriptorFile(new Uint8Array(maxFileBytes + 1).fill(0x20)), { ok: false, reason: 'too-large' }, 'a file over 64 KiB is refused');
  checkEqual((await readDescriptorFile(Uint8Array.of(0x7b, 0xff, 0x7d))).reason, 'not-utf8', 'a file that is not UTF-8 is refused');

  checkEqual(
    linkText('FMSBCAST1:ab+/cd=='),
    'intent://import?payload=FMSBCAST1%3Aab%2B%2Fcd%3D%3D#Intent;scheme=fmsbcast;package=com.sza.fastmediasorter;S.browser_fallback_url=https%3A%2F%2Fserzhyale.github.io%2FFastMediaSorter_mob_v2%2Fbroadcast-import.html%23payload%3DFMSBCAST1%253Aab%252B%252Fcd%253D%253D;end',
    'linkText writes the FMS_Win intent link',
  );
  check(fallbackPage.endsWith('/broadcast-import.html'), 'the fallback page is the import page');
  checkEqual(await readLink(linkText(barcode)), { ok: true, descriptor }, 'the intent link reads back');
  checkEqual(await readLink(`fmsbcast://import?payload=${encodeURIComponent(barcode)}`), { ok: true, descriptor }, 'fmsbcast://import reads');
  checkEqual(await readLink(`fmsbcast://live?payload=${barcode}`), { ok: true, descriptor }, 'fmsbcast://live with a raw payload reads');
  const foreign = await Promise.all([readLink(`https://example.com/?payload=${encodeURIComponent(barcode)}`), readLink('fmsbcast://live?payload=hello'), readLink('intent://import?payload=x#Intent;scheme=other;end')]);
  checkEqual(foreign.map((result) => result.ok), [false, false, false], 'other links and payloads are refused');
}

try {
  await relayChecks();
  tsChecks();
  await verifierChecks();
  await descriptorChecks();
  console.log(`BROADCAST-PRODUCER: PASS (${checks} checks)`);
} catch (error) {
  console.log(`BROADCAST-PRODUCER: FAIL after ${checks} checks`);
  console.log(error && error.stack ? error.stack : String(error));
  process.exit(1);
}
