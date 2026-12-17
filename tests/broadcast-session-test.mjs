// Fast Node suite for FMSWEB-0088 phase 3 (item GX; DT, DV, DX; LIVE-BROADCAST item AB): the browser
// broadcaster's start order, the directory and outward descriptors, the sealed box, the relay records the
// upload carries, refusals, the end writes, the password change, and the roles enroll declares.
// Run: node tests/broadcast-session-test.mjs

import assert from 'node:assert/strict';
import { createBroadcastProducer } from '../web/app/broadcast-producer.js';
import { createEncoderPipeline } from '../web/data/broadcast/encoders.js';
import { declaredRoles, roles as baseRoles } from '../web/app/account-session.js';
import { openBroadcastKeys, readBroadcast } from '../web/app/broadcast-endpoint.js';
import { createRelayReader } from '../web/data/broadcast/relay-records.js';
import { verifiersFor } from '../web/data/broadcast/link-verifier.js';
import { decodeBarcode } from '../web/data/broadcast/descriptor-codec.js';
import { concat, fromBase64Url } from '../web/data/e2e/bytes.js';

// The server's known roles and receiver bounds (exchange-server wire/validate.go:45, wire/record.go:165-209).
const serverRoles = ['resource-producer', 'resource-consumer', 'broadcaster', 'receiver', 'clipboard', 'notes', 'ticket-inbox'];
const publicEndpoint = 'relay.example:443';
const trusts = () => true;

let checks = 0;
async function check(name, run) {
  try {
    await run();
    checks += 1;
  } catch (error) {
    console.log(`BROADCAST-SESSION: FAIL - ${name}: ${error && error.message}`);
    process.exit(1);
  }
}

async function deviceOf(deviceId) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  return { deviceId, privateKey: pair.privateKey, publicKey: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)) };
}

const allModes = Object.freeze({
  AUDIO_ONLY: { available: true, reason: null },
  VIDEO_AUDIO: { available: true, reason: null },
  VIDEO_ONLY: { available: true, reason: null },
});
const allSources = Object.freeze({
  mic: { available: true, reason: null },
  camera: { available: true, reason: null },
  screen: { available: true, reason: null },
  file: { available: true, reason: null },
});

function world({ self, other, features = ['relay', 'sealed', 'cast'], startAnswer = null, uploadAnswer = { type: 'upload-accepted' }, beforeUpload = () => {}, nowMs = () => 1000 }) {
  const events = [];
  const sent = [];
  const written = [];
  let pipe = null;
  let keyframeRequests = 0;
  const data = {
    sendFrame(message) {
      events.push(`data-frame:${message.type}`);
      sent.push(message);
    },
    async readFrame() {
      events.push('data-answer');
      return { kind: 'frame', message: uploadAnswer };
    },
    async writeBytes(bytes) {
      events.push(`bytes:${bytes.length}`);
      written.push(bytes.slice());
      return true;
    },
    endBytes() {
      events.push('end-bytes');
      return true;
    },
    close() {
      events.push('data-close');
    },
  };
  const account = {
    async request(message, answer) {
      events.push(`request:${message.type}`);
      sent.push(message);
      return startAnswer ?? { kind: 'answer', message: { type: answer, broadcastId: message.broadcast.broadcastId } };
    },
    post(message) {
      events.push(`post:${message.type}`);
      sent.push(message);
      return true;
    },
    self: () => self,
    welcome: () => ({ account: 'owner', accountKind: 'member', publicEndpoint, features, keepaliveSeconds: 120, serverVersion: '' }),
    accountKind: () => 'member',
    async openDataStream() {
      events.push('open-data');
      beforeUpload(pipe);
      return { kind: 'welcome', stream: data };
    },
  };
  const producer = createBroadcastProducer({
    account,
    directory: { recipients: () => [{ deviceId: other.deviceId, publicKey: other.publicKey }] },
    openCapture: async () => {
      events.push('capture');
      return { ok: true, stream: {}, stop: () => events.push('capture-stop') };
    },
    createEncoderPipeline: (options) => {
      pipe = options;
      return {
        start: async () => ({ ok: true, video: true, audio: true }),
        stop: async () => events.push('pipeline-stop'),
        requestKeyframe: () => {
          keyframeRequests += 1;
          events.push('keyframe-request');
          return true;
        },
      };
    },
    encoderSupport: async () => allModes,
    sourceSupport: () => allSources,
    makeVerifiers: (passwords) => verifiersFor(passwords, { iterations: 1000 }),
    generatePassword: () => 'generated-link-pass',
    timers: { now: nowMs },
  });
  return { events, sent, written, producer, pipe: () => pipe, keyframeRequests: () => keyframeRequests };
}

function chunksOf(written) {
  const bytes = concat(...written);
  const out = [];
  for (let at = 0; at + 4 <= bytes.length;) {
    const length = new DataView(bytes.buffer, bytes.byteOffset + at, 4).getUint32(0);
    if (length === 0) {
      out.push({ end: true });
      at += 4;
      continue;
    }
    out.push({ flag: bytes[at + 4], payload: bytes.subarray(at + 5, at + 4 + length) });
    at += 4 + length;
  }
  return out;
}

async function openAll(broadcastId, key, chunks) {
  const clear = [];
  const reader = createRelayReader({ broadcastId, groupKeys: [key], onClear: (bytes) => clear.push(bytes.slice()) });
  for (const chunk of chunks) if (!chunk.end) await reader.push(chunk.payload);
  return clear;
}

const keyFrame = Uint8Array.of(0, 0, 0, 1, 0x67, 0x42, 0, 0x1f, 0, 0, 0, 1, 0x65, 0x88, 0x80, 0x10);
const deltaFrame = Uint8Array.of(0, 0, 0, 1, 0x41, 0x9a, 0x20, 0x04);
const adts = (n) => Uint8Array.of(0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc, n & 0xff, (n >> 8) & 0xff);
const index = (events, name) => events.findIndex((item) => item === name || (name.endsWith(':') && item.startsWith(name)));

const self = await deviceOf('selfDevice00000000000A');
const other = await deviceOf('otherDevice0000000000B');

// MPEG-TS, generated password: two units arrive while the data stream opens (held), the rest live.
const ts = world({
  self,
  other,
  beforeUpload: (pipe) => {
    pipe.onVideo(keyFrame, 0, true);
    pipe.onAudio(adts(1), 10000);
  },
});
const started = await ts.producer.start({ source: 'camera', mode: 'VIDEO_AUDIO', title: 'Desk', passwordChoice: 'generated' });
ts.pipe().onVideo(deltaFrame, 100000, false);
ts.pipe().onVideo(keyFrame, 2000000, true);
ts.pipe().onAudio(adts(2), 2010000);
ts.pipe().onVideo(deltaFrame, 2600000, false);
await ts.producer.flushed();
const startMessage = ts.sent[0];
const record = startMessage.broadcast;
const broadcastId = record.broadcastId;
const chunks = chunksOf(ts.written);
let relayKey = null;

await check('start resolves on the server', () => {
  assert.equal(started.ok, true);
  assert.equal(ts.producer.state.phase, 'on-server');
  assert.equal(ts.producer.state.broadcastId, broadcastId);
  assert.equal(fromBase64Url(broadcastId).length, 16);
});
await check('capture, broadcast-start, data stream, upload, upload-accepted, then bytes', () => {
  const order = ['capture', 'request:broadcast-start', 'open-data', 'data-frame:upload', 'data-answer', 'bytes:'].map((name) => index(ts.events, name));
  assert.ok(order.every((at) => at >= 0), `missing step in ${ts.events.join(',')}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});
await check('broadcast-start carries the record, keyframeHint: true for video, and top-level verifiers (link, own)', () => {
  assert.equal(startMessage.type, 'broadcast-start');
  assert.deepEqual(Object.keys(record), ['broadcastId', 'mode', 'title', 'descriptor', 'sealed']);
  assert.equal('verifiers' in record, false);
  assert.equal('keyframeHint' in record, false);
  assert.equal(startMessage.keyframeHint, true);
  assert.deepEqual(startMessage.verifiers.map((item) => item.user), ['listener', 'own']);
});
await check('upload names the broadcast and the sealed content type', () => {
  const upload = ts.sent.find((message) => message.type === 'upload');
  assert.equal(upload.broadcastId, broadcastId);
  assert.equal(upload.contentType, 'application/x-fmsx-sealed');
});
await check('the directory descriptor passes readBroadcast', () => {
  const read = readBroadcast({ record, publicEndpoint, pageHost: '' });
  assert.equal(read.ok, true, read.reason);
  assert.equal(read.mode, 'VIDEO_AUDIO');
  assert.equal(read.protectedBy.user, 'listener');
});
await check('the directory descriptor: one RELAY endpoint, seal {v:1} without key, no tunnelPin', () => {
  const { descriptor } = record;
  const url = `https://${publicEndpoint}/v2/b/${broadcastId}/stream`;
  assert.equal(descriptor.endpoints.length, 1);
  assert.equal(descriptor.endpoints[0].transport, 'RELAY');
  assert.deepEqual(descriptor.endpoints[0].seal, { v: 1 });
  assert.equal(descriptor.endpoints[0].url, url);
  assert.equal(descriptor.url, url);
  assert.equal(descriptor.isLive, true);
  assert.equal(descriptor.targetLatencyMs, 2000);
  assert.equal(descriptor.keyframeIntervalMs, 2000);
  assert.equal(descriptor.sourceId, 'camera');
  assert.deepEqual(descriptor.auth, { scheme: 'password-v1', user: 'listener' });
  assert.equal(JSON.stringify(record).includes('tunnelPin'), false);
});
await check('the sealed box opens for a recipient and for this device', async () => {
  const opened = await openBroadcastKeys({ record, self: other, trusts });
  assert.equal(opened.ok, true);
  assert.equal(opened.groupKeys[0].length, 32);
  assert.equal(opened.credentials.user, 'own');
  relayKey = opened.groupKeys[0];
  const own = await openBroadcastKeys({ record, self, trusts });
  assert.equal(own.ok, true);
});
await check('the first chunk is a header chunk, media chunks join at each key frame', () => {
  assert.deepEqual(chunks.map((chunk) => chunk.flag), [2, 1, 1]);
});
await check('the relay key opens the upload: PAT+PMT header, TS media', async () => {
  const clear = await openAll(broadcastId, relayKey, chunks);
  assert.equal(clear.length, 3);
  assert.equal(clear[0].length, 376);
  assert.equal(clear[0][0], 0x47);
  assert.equal(clear[1][0], 0x47);
  assert.equal(clear[2][0], 0x47);
});
const outward = ts.producer.outwardDescriptor();
await check('the outward descriptor: one sealed RELAY endpoint with the link key, no LAN or TUNNEL', () => {
  assert.equal(outward.endpoints.length, 1);
  assert.equal(outward.endpoints[0].transport, 'RELAY');
  assert.equal(fromBase64Url(outward.endpoints[0].seal.key).length, 32);
  assert.equal(outward.endpoints.every((endpoint) => endpoint.transport === 'RELAY' && !('tunnelPin' in endpoint) && !('inner' in endpoint)), true);
  assert.equal('tunnelPin' in outward, false);
  assert.equal(outward.url, outward.endpoints[0].url);
  assert.deepEqual(outward.auth, { scheme: 'password-v1', user: 'listener' });
});
await check('the outward link key opens the same upload', async () => {
  const clear = await openAll(broadcastId, fromBase64Url(outward.endpoints[0].seal.key), chunks);
  assert.equal(clear.length, 3);
});
await check('hand-off: barcode, link and .fmsbcast file', async () => {
  const handed = await ts.producer.handOff();
  const decoded = await decodeBarcode(handed.barcode);
  assert.equal(decoded.ok, true);
  assert.deepEqual(decoded.descriptor, outward);
  assert.ok(handed.link.startsWith('intent://import?payload='));
  assert.equal(handed.file.name, 'broadcast_1.fmsbcast');
  assert.deepEqual(JSON.parse(new TextDecoder().decode(handed.file.bytes)), outward);
  assert.equal(ts.producer.linkPassword(), 'generated-link-pass');
});
await check('changePassword none: broadcast-update with verifiers [] and no auth or credentials', async () => {
  assert.deepEqual(await ts.producer.changePassword({ choice: 'none' }), { ok: true });
  const update = ts.sent.at(-1);
  assert.equal(update.type, 'broadcast-update');
  assert.deepEqual(update.verifiers, []);
  assert.equal(update.broadcast.broadcastId, broadcastId);
  assert.equal(update.broadcast.descriptor.auth, undefined);
  const opened = await openBroadcastKeys({ record: update.broadcast, self: other, trusts });
  assert.equal(opened.credentials, null);
});
await check('changePassword own: two verifiers again, auth back', async () => {
  assert.deepEqual(await ts.producer.changePassword({ choice: 'own', ownPassword: 'my own pass' }), { ok: true });
  const update = ts.sent.at(-1);
  assert.deepEqual(update.verifiers.map((item) => item.user), ['listener', 'own']);
  assert.deepEqual(update.broadcast.descriptor.auth, { scheme: 'password-v1', user: 'listener' });
  assert.equal(ts.producer.linkPassword(), 'my own pass');
  assert.deepEqual(await ts.producer.changePassword({ choice: 'own', ownPassword: '' }), { ok: false, reason: 'password-invalid' });
});
await check('stop: broadcast-end, then the zero chunk, then the empty message; capture stopped', async () => {
  const mark = ts.events.length;
  await ts.producer.stop();
  const tail = ts.events.slice(mark);
  const order = ['post:broadcast-end', 'bytes:4', 'end-bytes'].map((name) => tail.indexOf(name));
  assert.ok(order.every((at) => at >= 0), tail.join(','));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(tail.includes('capture-stop'));
  assert.deepEqual(ts.written.at(-1), new Uint8Array(4));
  assert.equal(ts.sent.findLast((message) => message.type === 'broadcast-end').broadcastId, broadcastId);
  assert.equal(ts.producer.state.phase, 'idle');
});

// ADTS: whole frames, every chunk joinable, a ring-only header chunk.
const audio = world({ self, other });
await audio.producer.start({ source: 'mic', mode: 'AUDIO_ONLY', passwordChoice: 'none' });
for (let n = 0; n < 15; n += 1) audio.pipe().onAudio(adts(n), n * 21333);
await audio.producer.flushed();
await check('ADTS: ring-only header, a joinable chunk of whole frames near 250 ms', async () => {
  const audioRecord = audio.sent[0].broadcast;
  assert.deepEqual(audio.sent[0].verifiers, []);
  assert.equal(audioRecord.descriptor.auth, undefined);
  const audioChunks = chunksOf(audio.written);
  assert.deepEqual(audioChunks.map((chunk) => chunk.flag), [2, 1]);
  const opened = await openBroadcastKeys({ record: audioRecord, self: other, trusts });
  const clear = await openAll(audioRecord.broadcastId, opened.groupKeys[0], audioChunks);
  assert.equal(clear.length, 1);
  assert.deepEqual(clear[0], concat(...Array.from({ length: 12 }, (_, n) => adts(n))));
  await audio.producer.stop();
});

// Refusals.
const refused = world({ self, other, startAnswer: { kind: 'refused', reason: 'id-collision' } });
const refusedStart = await refused.producer.start({ source: 'mic', mode: 'AUDIO_ONLY', passwordChoice: 'none' });
await check('broadcast-start refused: failed with the reason, capture stopped, no data stream', () => {
  assert.deepEqual(refusedStart, { ok: false, reason: 'id-collision' });
  assert.equal(refused.producer.state.phase, 'failed');
  assert.equal(refused.producer.state.failure, 'id-collision');
  assert.ok(refused.events.includes('capture-stop'));
  assert.equal(refused.events.includes('open-data'), false);
  assert.equal(refused.events.includes('post:broadcast-end'), false);
});
const uploadRefused = world({ self, other, uploadAnswer: { type: 'refused', reason: 'capacity' } });
const uploadStart = await uploadRefused.producer.start({ source: 'mic', mode: 'AUDIO_ONLY', passwordChoice: 'none' });
await check('upload refused after broadcast-started: broadcast-end sent, no bytes', () => {
  assert.deepEqual(uploadStart, { ok: false, reason: 'capacity' });
  assert.ok(uploadRefused.events.includes('post:broadcast-end'));
  assert.ok(uploadRefused.events.includes('data-close'));
  assert.ok(uploadRefused.events.includes('capture-stop'));
  assert.equal(index(uploadRefused.events, 'bytes:'), -1);
});
const noSealed = world({ self, other, features: ['relay'] });
const noSealedStart = await noSealed.producer.start({ source: 'mic', mode: 'AUDIO_ONLY' });
await check('no sealed feature: refused before any envelope or capture', async () => {
  assert.deepEqual(noSealedStart, { ok: false, reason: 'server-no-e2e' });
  assert.equal(noSealed.sent.length, 0);
  assert.equal(noSealed.events.length, 0);
  const gaps = await noSealed.producer.availability();
  assert.equal(gaps.sources.mic.modes.AUDIO_ONLY.reason, 'server-no-e2e');
});
await check('availability: no relay feature, and every pair available when all is met', async () => {
  const noRelay = await world({ self, other, features: ['sealed'] }).producer.availability();
  assert.equal(noRelay.reason, 'no-relay');
  const ready = await world({ self, other }).producer.availability();
  assert.equal(ready.ok, true);
  assert.equal(ready.sources.screen.modes.VIDEO_ONLY.available, true);
});

// The roles enroll declares (6.1, item GX 1) against the server's validation.
await check('roles: receiver {modes, transports [RELAY]} and broadcaster when the engine plays and encodes', async () => {
  const full = await declaredRoles({ encoders: async () => allModes, plays: () => true });
  assert.deepEqual(full.roles, [...baseRoles, 'receiver', 'broadcaster']);
  assert.deepEqual(full.receiver, { modes: ['AUDIO_ONLY', 'VIDEO_AUDIO', 'VIDEO_ONLY'], transports: ['RELAY'] });
  assert.ok(full.roles.every((role) => serverRoles.includes(role) && role.length <= 32));
  for (const list of [full.receiver.modes, full.receiver.transports]) assert.ok(list.length <= 8 && list.every((item) => item.length <= 16));
  const audioOnly = await declaredRoles({ encoders: async () => ({ AUDIO_ONLY: { available: true } }), plays: (kind) => kind === 'audio' });
  assert.deepEqual(audioOnly.receiver.modes, ['AUDIO_ONLY']);
  assert.deepEqual(audioOnly.broadcasterModes, ['AUDIO_ONLY']);
});
await check('roles: a throwing probe or an engine with neither keeps the base roles and no receiver', async () => {
  const broken = await declaredRoles({ encoders: async () => { throw new TypeError('probe'); }, plays: () => { throw new TypeError('probe'); } });
  assert.deepEqual(broken.roles, [...baseRoles]);
  assert.equal(broken.receiver, undefined);
  const plain = await declaredRoles();
  assert.deepEqual(plain.roles, [...baseRoles]);
  assert.equal(plain.receiver, undefined);
});

await check('keyframeHint: AUDIO_ONLY omits keyframeHint; video honors broadcast-keyframe-hint at most once per 250 ms', async () => {
  const audioOnly = world({ self, other });
  await audioOnly.producer.start({ source: 'mic', mode: 'AUDIO_ONLY', passwordChoice: 'none' });
  assert.equal('keyframeHint' in audioOnly.sent[0], false);
  assert.equal(audioOnly.producer.message({ type: 'broadcast-keyframe-hint', broadcastId: audioOnly.sent[0].broadcast.broadcastId }), false);
  assert.equal(audioOnly.keyframeRequests(), 0);
  await audioOnly.producer.stop();

  let now = 1000;
  const video = world({ self, other, nowMs: () => now });
  const startedVideo = await video.producer.start({ source: 'camera', mode: 'VIDEO_ONLY', passwordChoice: 'none' });
  assert.equal(startedVideo.ok, true);
  assert.equal(video.sent[0].keyframeHint, true);
  const id = startedVideo.broadcastId;
  const sentBefore = video.sent.length;
  assert.equal(video.producer.message({ type: 'broadcast-keyframe-hint', broadcastId: 'other-id' }), false);
  assert.equal(video.producer.message({ type: 'broadcast-keyframe-hint', broadcastId: id }), true);
  assert.equal(video.producer.message({ type: 'broadcast-keyframe-hint', broadcastId: id }), false);
  now += 249;
  assert.equal(video.producer.message({ type: 'broadcast-keyframe-hint', broadcastId: id }), false);
  now += 1;
  assert.equal(video.producer.message({ type: 'broadcast-keyframe-hint', broadcastId: id }), true);
  assert.equal(video.keyframeRequests(), 2);
  assert.equal(video.sent.length, sentBefore);
  await video.producer.stop();
});

await check('encoder pipeline: requestKeyframe forces next encoded frame to keyFrame with 250 ms throttle', async () => {
  let now = 1000;
  const encoded = [];
  const frames = [
    { displayWidth: 640, displayHeight: 360, timestamp: 0, clone() { return { ...this, close() {} }; }, close() {} },
    { displayWidth: 640, displayHeight: 360, timestamp: 33000, clone() { return { ...this, close() {} }; }, close() {} },
    { displayWidth: 640, displayHeight: 360, timestamp: 66000, clone() { return { ...this, close() {} }; }, close() {} },
  ];
  let idx = 0;
  let releaseThird = null;
  const thirdWait = new Promise((r) => { releaseThird = r; });
  let releaseDone = null;
  const doneWait = new Promise((r) => { releaseDone = r; });
  class FakeEncoder {
    constructor(cb) { this.cb = cb; this.state = 'unconfigured'; this.encodeQueueSize = 0; }
    static async isConfigSupported() { return { supported: true }; }
    configure() { this.state = 'configured'; }
    encode(frame, opts) {
      encoded.push({ ts: frame.timestamp, keyFrame: Boolean(opts?.keyFrame) });
      this.cb.output({ byteLength: 4, timestamp: frame.timestamp, type: opts?.keyFrame ? 'key' : 'delta', copyTo(b) { b.set([1, 2, 3, 4]); } });
    }
    async flush() { this.state = 'flushed'; }
    close() { this.state = 'closed'; }
  }
  class FakeProcessor {
    constructor() {
      this.readable = {
        getReader: () => ({
          async read() {
            if (idx < 2) return { done: false, value: frames[idx++] };
            if (idx === 2) {
              await thirdWait;
              return { done: false, value: frames[idx++] };
            }
            releaseDone();
            return { done: true };
          },
          async cancel() {},
        }),
      };
    }
  }
  const fakeScope = { VideoEncoder: FakeEncoder, MediaStreamTrackProcessor: FakeProcessor };
  const fakeStream = { getVideoTracks: () => [{ stop() {} }], getAudioTracks: () => [] };
  const pipeline = createEncoderPipeline({
    stream: fakeStream,
    mode: 'VIDEO_ONLY',
    onVideo: () => {},
    onAudio: () => {},
    scope: fakeScope,
    now: () => now,
  });
  const res = pipeline.start();
  assert.equal(res.ok, true);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(encoded[0].keyFrame, true, 'first frame is keyFrame');
  assert.equal(encoded[1].keyFrame, false, 'second frame is delta');
  assert.equal(pipeline.requestKeyframe(), true);
  assert.equal(pipeline.requestKeyframe(), false, 'throttled within 250 ms');
  now += 250;
  assert.equal(pipeline.requestKeyframe(), true, 'allowed after 250 ms');
  releaseThird();
  await doneWait;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(encoded[2].keyFrame, true, 'third frame forced to keyFrame by requestKeyframe');
  await pipeline.stop();
});

console.log(`BROADCAST-SESSION: PASS (${checks} checks)`);
