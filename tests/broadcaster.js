// Broadcaster test (ticket FMSWEB-0088; DEVICE-EXCHANGE item GX, LIVE-BROADCAST item AB). The byte layers of the
// browser broadcaster in this engine's own WebCrypto, compression streams and IndexedDB. Only check names, the
// engine's encoder report and the verdict are written: never a key, a password or a byte of the media.

import { encoderSupport, modes, sourceSupport, sources } from '../web/data/broadcast/encoders.js';
import { createRelayReader } from '../web/data/broadcast/relay-records.js';
import { createRelayWriter } from '../web/data/broadcast/relay-writer.js';
import { TsDemux } from '../web/data/broadcast/ts-demux.js';
import { createTsMuxer } from '../web/data/broadcast/ts-mux.js';
import { decodeBarcode, encodeBarcode, linkText, readLink } from '../web/data/broadcast/descriptor-codec.js';
import { hashLength, linkUser, newOwnPassword, ownUser, saltLength, verifiersFor } from '../web/data/broadcast/link-verifier.js';
import { createPreparedStore } from '../web/data/broadcast/prepared-store.js';
import { concat, fromBase64Url, toBase64Url } from '../web/data/e2e/bytes.js';
import { log } from '../web/data/log.js';

const declaredChecks = 7;
// IndexedDB and WebCrypto answer on the real clock.
const smokeClock = 'real';
const results = document.getElementById('results');
const lines = [];
let failures = 0;
let executed = 0;

function report(text) {
  lines.push(text);
  results.textContent = [...lines, 'running...'].join('\n');
  log.info(text);
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function sameBytes(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

async function check(name, run) {
  executed += 1;
  try {
    const note = await run();
    report(`ok ${name}${note ? ` (${note})` : ''}`);
  } catch (error) {
    failures += 1;
    report(`FAIL ${name}: ${error && error.message ? error.message : error}`);
  }
}

function chunksOf(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks = [];
  for (let at = 0; at < bytes.length;) {
    const length = view.getUint32(at);
    chunks.push({ flag: bytes[at + 4], payload: bytes.subarray(at + 5, at + 4 + length) });
    at += 4 + length;
  }
  return chunks;
}

function annexBOf(unit) {
  const startCode = Uint8Array.of(0, 0, 0, 1);
  const nals = unit.key ? [unit.sps, unit.pps, ...unit.nals] : unit.nals;
  return concat(...nals.flatMap((nal) => [startCode, nal]));
}

function demuxAll(bytes) {
  const found = { units: [], frames: [] };
  const demux = new TsDemux({
    onProgram: () => {},
    onVideo: (unit) => found.units.push({ pts: unit.pts, key: unit.key, nals: unit.nals.map((nal) => Uint8Array.from(nal)), sps: unit.sps && Uint8Array.from(unit.sps), pps: unit.pps && Uint8Array.from(unit.pps) }),
    onAudio: (frame) => found.frames.push({ pts: frame.pts, adts: Uint8Array.from(new Uint8Array(frame.payload.buffer, frame.payload.byteOffset - frame.header.headerLength, frame.header.length)) }),
  });
  for (let at = 0; at < bytes.length; at += 4096) demux.push(bytes.subarray(at, at + 4096));
  demux.flushAll();
  return found;
}

function readAll(name, store) {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(name);
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      const request = db.transaction(store, 'readonly').objectStore(store).getAll();
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        db.close();
        resolve(request.result);
      };
    };
  });
}

await check('encoder report: every mode answers available with a reason id when not', async () => {
  const report = await encoderSupport();
  for (const mode of modes) {
    expect(typeof report[mode]?.available === 'boolean', `${mode} has no answer`);
    expect(report[mode].available ? report[mode].reason === null : typeof report[mode].reason === 'string', `${mode} reason`);
  }
  return modes.map((mode) => `${mode}=${report[mode].available ? 'yes' : report[mode].reason}`).join(', ');
});

await check('source report: every source answers available with a reason id when not', () => {
  const report = sourceSupport();
  for (const source of sources) {
    expect(typeof report[source]?.available === 'boolean', `${source} has no answer`);
    expect(report[source].available || typeof report[source].reason === 'string', `${source} reason`);
  }
  return sources.map((source) => `${source}=${report[source].available ? 'yes' : report[source].reason}`).join(', ');
});

await check('relay records written here open with each group key of the ring (item DL)', async () => {
  const keys = [crypto.getRandomValues(new Uint8Array(32)), crypto.getRandomValues(new Uint8Array(32))];
  const writer = createRelayWriter({ broadcastId: 'smoke-broadcast', groupKeys: keys, mediaType: 'audio/aac' });
  const media = crypto.getRandomValues(new Uint8Array(4096));
  const header = chunksOf(await writer.headerChunk());
  const body = chunksOf(await writer.mediaChunk(media, { joinable: true }));
  for (const key of keys) {
    const opened = [];
    const reader = createRelayReader({ broadcastId: 'smoke-broadcast', groupKeys: [key], onClear: (bytes) => opened.push(bytes) });
    for (const chunk of [...header, ...body]) await reader.push(chunk.payload);
    expect(sameBytes(concat(...opened), media), 'the reader did not give the media back');
  }
});

await check('MPEG-TS muxed here demuxes to the same units and frames (phone sample)', async () => {
  const sample = new Uint8Array(await (await fetch('./vectors/broadcast/ts-and.bin')).arrayBuffer());
  const source = demuxAll(sample);
  expect(source.units.length > 0 && source.frames.length > 0, 'the sample holds no media');
  const events = [
    ...source.units.map((unit) => ({ pts: unit.pts, unit })),
    ...source.frames.map((frame) => ({ pts: frame.pts, frame })),
  ].sort((left, right) => left.pts - right.pts);
  const muxer = createTsMuxer({ video: true, audio: true });
  const parts = [muxer.header()];
  for (const event of events) {
    parts.push(event.unit
      ? muxer.video(annexBOf(event.unit), (event.unit.pts * 100) / 9, event.unit.key)
      : muxer.audio([event.frame.adts], (event.frame.pts * 100) / 9));
  }
  const muxed = demuxAll(concat(...parts));
  expect(muxed.units.length === source.units.length, `units ${muxed.units.length} of ${source.units.length}`);
  expect(muxed.units.every((unit, index) => unit.key === source.units[index].key), 'key flags differ');
  expect(muxed.frames.length === source.frames.length, `frames ${muxed.frames.length} of ${source.frames.length}`);
  return `${muxed.units.length} units, ${muxed.frames.length} frames`;
});

await check('the outward descriptor round-trips as barcode text and link (LIVE-BROADCAST 11.4)', async () => {
  const url = 'https://relay.example:443/v2/b/smoke-broadcast/stream';
  const descriptor = { schemaVersion: 1, mode: 'VIDEO_AUDIO', url, isLive: true, endpoints: [{ transport: 'RELAY', url, mode: 'VIDEO_AUDIO', seal: { v: 1, key: toBase64Url(new Uint8Array(32)) } }] };
  const barcode = await encodeBarcode(descriptor);
  const fromBarcode = await decodeBarcode(barcode);
  expect(fromBarcode.ok && JSON.stringify(fromBarcode.descriptor) === JSON.stringify(descriptor), 'barcode round trip');
  const fromLink = await readLink(linkText(barcode));
  expect(fromLink.ok && JSON.stringify(fromLink.descriptor) === JSON.stringify(descriptor), 'link round trip');
});

await check('link verifiers: the listener and own pairs with a 16-byte salt and a 32-byte hash (item BF)', async () => {
  const pairs = await verifiersFor({ linkPassword: 'smoke password', ownPassword: newOwnPassword() }, { iterations: 1000 });
  expect(pairs.length === 2, `${pairs.length} pairs`);
  expect(pairs.map((pair) => pair.user).sort().join() === [linkUser, ownUser].sort().join(), 'users');
  expect(pairs.every((pair) => fromBase64Url(pair.salt).length === saltLength && fromBase64Url(pair.hash).length === hashLength), 'sizes');
});

await check('prepared secrets are sealed in IndexedDB and reopen (GX item 4)', async () => {
  const store = createPreparedStore();
  const broadcastId = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  const linkPassword = `smoke-${toBase64Url(crypto.getRandomValues(new Uint8Array(9)))}`;
  const secrets = { ownPassword: newOwnPassword(), linkKey: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), linkPassword };
  const createdAt = Date.now();
  const saved = await store.savePrepared({ broadcastId, createdAt, until: new Date(createdAt + 86400000).toISOString().replace(/\.\d{3}Z$/, 'Z'), mode: 'AUDIO_ONLY', passwordChoice: 'own', secrets });
  try {
    expect(saved.ok, `save refused: ${saved.reason}`);
    const listed = await store.listPrepared();
    expect(listed.some((item) => item.broadcastId === broadcastId) && !JSON.stringify(listed).includes(linkPassword), 'list');
    const rows = await readAll('fms-web-prepared', 'links');
    const text = JSON.stringify(rows);
    expect(!text.includes(linkPassword) && !text.includes(secrets.ownPassword) && !text.includes(secrets.linkKey), 'a clear secret is in the database');
    const opened = await store.openPrepared(broadcastId);
    expect(opened && JSON.stringify(opened.secrets) === JSON.stringify(secrets), 'reopened secrets differ');
  } finally {
    await store.removePrepared(broadcastId);
  }
  expect(await store.openPrepared(broadcastId) === null, 'the record stayed after removal');
});

const verdict = failures === 0 && executed === declaredChecks
  ? `SMOKE: PASS (${executed} checks)`
  : `SMOKE: FAIL (${failures} failed, ${executed} of ${declaredChecks} executed)`;
lines.push(verdict);
results.textContent = lines.join('\n');
