// Replays the adopted directory and clipboard corpus of DEVICE-EXCHANGE (the transcript directory of
// vectors/server-frames-v2.json; clipboard, sealed-devices and sealed-clipboard of vectors/fmsw-234/frames-v2.json
// with its sealed clipboard case; the device keys of vectors/e2e-v1.json; copied under tests/vectors/) through the
// page's own codec, directory model and clipboard code, and drives the directory and clipboard sessions over fake
// servers. Plain ES module with no DOM: tests/exchange.js runs it in a browser page, and a direct call under Node
// runs the same checks.

import { decodeFrame, encodeFrame, envelope } from '../web/data/exchange-frame.js';
import {
  clipboardGetEnvelope,
  clipboardInfoEnvelope,
  clipboardPutEnvelope,
  enrollEnvelope,
  helloEnvelope,
  listEnvelope,
  pairingRequestEnvelope,
  revokeEnvelope,
  subscribeEnvelope,
} from '../web/data/account-stream.js';
import { serverHandOnString } from '../web/data/connection-string.js';
import { qrCode } from '../web/data/qr-code.js';
import { createDataStream, messageCut } from '../web/data/data-stream.js';
import { createSha256, sha256Hex } from '../web/data/e2e/sha256.js';
import { openBox } from '../web/data/e2e/sealed-box.js';
import { deriveValueKey, openValue, sealedSizeOf } from '../web/data/e2e/clipboard-segments.js';
import { fromBase64Url, toBase64Url } from '../web/data/e2e/bytes.js';
import { createMemorySink } from '../web/data/clipboard-sink.js';
import { createDirectoryModel, createDirectorySession, programOf } from '../web/app/directory.js';
import { createClipboardSession, normalizeLineEnds, receivedName, savedName, wireName } from '../web/app/clipboard-session.js';
import { createAccountSession, declaredRoles } from '../web/app/account-session.js';
import { accountMessage } from '../web/app/account-messages.js';
import { log } from '../web/data/log.js';
import { fakeSocketClass } from './account-replay.js';

export const replayChecks = 21;

const directorySource = 'afa1a68273670f98c5dd615261759d1853a4cafd9086254e23acbdc7d0aea107';
const clipboardSource = '7ddf9fb472b825efcc77d54405681cdbf0f2e2b485e0b58bc7782bddfce5d2fd';

function hex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(text) {
  const bytes = new Uint8Array(text.length / 2);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  assert(actual === expected, `${message} (got ${actual}, expected ${expected})`);
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function settle(rounds = 20) {
  for (let i = 0; i < rounds; i += 1) await tick();
}

function transcript(vectors, name) {
  const found = vectors.transcripts.find((item) => item.name === name);
  assert(found, `transcript ${name} is in the copy`);
  return found;
}

const builders = Object.freeze({
  list: () => listEnvelope(),
  subscribe: () => subscribeEnvelope(),
  revoke: revokeEnvelope,
  'pairing-request': () => pairingRequestEnvelope(),
  hello: helloEnvelope,
  enroll: enrollEnvelope,
  'clipboard-info': () => clipboardInfoEnvelope(),
  'clipboard-put': clipboardPutEnvelope,
  'clipboard-get': clipboardGetEnvelope,
});

// Every client frame re-encodes through the page's builder to its bytes; every server frame decodes to its
// members; a raw step is bytes with no length word.
function replayFrames(item) {
  let frames = 0;
  let built = 0;
  for (const stepItem of item.steps) {
    if (stepItem.json === undefined) continue;
    const message = JSON.parse(stepItem.json);
    const bytes = fromHex(stepItem.hex);
    if (stepItem.direction === 'client->server') {
      const { schemaVersion, type, ...members } = message;
      const build = builders[type];
      const rebuilt = build ? build(members) : envelope(type, members);
      if (build) built += 1;
      assertEqual(hex(encodeFrame(rebuilt, 262144)), stepItem.hex, `${item.name}: ${type} re-encodes`);
      assertEqual(schemaVersion, 2, `${item.name}: schemaVersion`);
    } else {
      assertEqual(JSON.stringify(decodeFrame(bytes)), JSON.stringify(message), `${item.name}: ${message.type} decodes`);
    }
    frames += 1;
  }
  return { frames, built };
}

function serverMessages(item, stream) {
  return item.steps.filter((s) => s.stream === stream && s.direction === 'server->client' && s.json !== undefined).map((s) => JSON.parse(s.json));
}

async function vectorKeys(e2e, name) {
  const device = e2e.devices.find((item) => item.name === name);
  const publicKey = fromBase64Url(device.e2eKey.kem);
  const privateKey = await crypto.subtle.importKey('jwk', {
    kty: 'EC', crv: 'P-256', ext: false, key_ops: ['deriveBits'],
    x: toBase64Url(publicKey.subarray(1, 33)), y: toBase64Url(publicKey.subarray(33)), d: toBase64Url(fromHex(device.privateKey)),
  }, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  return { privateKey, publicKey };
}

async function freshKeys() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  return { privateKey: pair.privateKey, publicKey: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)) };
}

function deviceRecord(deviceId, name, keys, extra = {}) {
  return {
    deviceId,
    deviceName: name,
    product: 'fms-android',
    presence: 'online',
    capabilities: keys ? ['e2e-v1'] : undefined,
    e2eKey: keys ? { v: 1, kem: toBase64Url(keys.publicKey) } : undefined,
    ...extra,
  };
}

function memoryTrust() {
  const kept = new Map();
  return {
    kept,
    loadTrust: (owner) => new Map(kept.get(owner) ?? []),
    saveTrust: (owner, map) => kept.set(owner, new Map(map)),
  };
}

// A fake control facade over recorded requests: `answers[type]` gives the reply of a request.
function fakeControl(self, answers) {
  const sent = [];
  return {
    sent,
    async request(message, answer) {
      sent.push(message);
      const reply = answers[message.type]?.(message);
      return reply ?? null;
    },
    post(message) {
      sent.push(message);
      return true;
    },
    self: () => self,
  };
}

// The clipboard on a fake server: data streams that answer puts and gets the way items BW and BY say.
function fakeClipboardServer({ accountKind = 'member', features = ['directory', 'clipboard', 'sealed'], tamper = null, refusePut = null, chunk = 100000 } = {}) {
  const server = { value: null, frames: [], opened: 0, gets: 0 };
  function stream() {
    server.opened += 1;
    const out = [];
    let wake = null;
    let put = null;
    let bytes = [];
    const push = (item) => {
      out.push(item);
      wake?.();
      wake = null;
    };
    async function next() {
      while (out.length === 0) await new Promise((resolve) => { wake = resolve; });
      return out.shift();
    }
    return {
      sendFrame(message) {
        server.frames.push(message);
        if (message.type === 'clipboard-put') {
          if (refusePut) push({ kind: 'frame', message: { type: 'refused', reason: refusePut } });
          else {
            put = message;
            push({ kind: 'frame', message: { type: 'clipboard-ready' } });
          }
        } else if (message.type === 'clipboard-get') {
          server.gets += 1;
          const value = server.value;
          if (!value) {
            push({ kind: 'frame', message: { type: 'clipboard-empty' } });
            push(null);
            return true;
          }
          push({ kind: 'frame', message: { type: 'clipboard-value', ...value.members } });
          const sealed = tamper ? tamper(value.bytes.slice()) : value.bytes;
          for (let at = 0; at < sealed.length; at += chunk) push({ kind: 'bytes', bytes: sealed.subarray(at, at + chunk) });
          push(null);
        }
        return true;
      },
      async readFrame() {
        const item = await next();
        return item && item.kind === 'frame' ? item : { kind: 'closed' };
      },
      async readBytes() {
        const item = await next();
        return item && item.kind === 'bytes' ? item.bytes : null;
      },
      async writeBytes(written) {
        bytes.push(written.slice());
        return true;
      },
      endBytes() {
        const total = bytes.reduce((sum, part) => sum + part.length, 0);
        const all = new Uint8Array(total);
        let at = 0;
        for (const part of bytes) {
          all.set(part, at);
          at += part.length;
        }
        bytes = [];
        if (total !== put.size) {
          push(null);
          return true;
        }
        const members = {
          clipId: `clip-${String(server.opened).padStart(17, '0')}`,
          size: total,
          sha256: sha256Hex(all),
          storedAt: '2026-10-29T14:30:05Z',
          sourceDeviceId: server.sender ?? 'unknown',
          sourceDeviceName: 'Test browser',
          kind: put.kind,
          sealed: put.sealed,
        };
        server.value = { members, bytes: all };
        push({ kind: 'frame', message: { type: 'clipboard-stored', clipId: members.clipId, sha256: members.sha256, storedAt: members.storedAt } });
        return true;
      },
      close() {},
    };
  }
  function account(self) {
    return {
      welcome: () => ({ accountKind, features }),
      accountKind: () => accountKind,
      self: () => self,
      async request(message) {
        server.frames.push(message);
        if (message.type !== 'clipboard-info') return null;
        return { kind: 'answer', message: { type: 'clipboard-state', ...(server.value ? { value: server.value.members } : {}) } };
      },
      async openDataStream() {
        server.sender = self.deviceId;
        return { kind: 'welcome', stream: stream() };
      },
    };
  }
  return { server, account };
}

function fakeDirectory(recipients, trusted) {
  return {
    recipients: () => recipients,
    trusts: (deviceId, key) => trusted.has(deviceId) && toBase64Url(trusted.get(deviceId)) === toBase64Url(key),
  };
}

async function twoDevices() {
  const a = { deviceId: 'device-A-000000000000a', ...(await freshKeys()) };
  const b = { deviceId: 'device-B-000000000000b', ...(await freshKeys()) };
  const recipients = [a, b].map((d) => ({ deviceId: d.deviceId, publicKey: d.publicKey }));
  const trusted = new Map([[a.deviceId, a.publicKey], [b.deviceId, b.publicKey]]);
  return { a, b, recipients, trusted };
}

function clipboardOn(fake, self, directory, dependencies = {}) {
  return createClipboardSession({
    account: fake.account(self),
    directory,
    dependencies: {
      createFileSink: async () => createMemorySink(),
      freeStorage: async () => null,
      save: () => {},
      ...dependencies,
    },
  });
}

// A fake WebSocket server for the account session: answers by `answer(message, socket)`.
function accountHarness(answer) {
  const sockets = [];
  const Base = fakeSocketClass(sockets);
  const received = [];
  class ServerSocket extends Base {
    constructor(url, protocol) {
      super(url, protocol);
      setTimeout(() => this.open(), 0);
    }

    send(bytes) {
      super.send(bytes);
      const message = decodeFrame(bytes);
      received.push(message);
      setTimeout(() => {
        for (const reply of answer(message, this) ?? []) {
          if (reply === 'close') this.close(1000);
          else this.deliver(encodeFrame(reply, 262144));
        }
      }, 0);
    }
  }
  const kept = { entry: null, token: null };
  const held = new Map();
  const store = {
    loadEntry: () => null,
    async saveEntry(entry, keys, token) {
      kept.entry = { ...entry };
      kept.token = token ?? null;
      return true;
    },
    async loadToken() {
      return kept.token;
    },
    forgetEntry() {
      kept.entry = null;
      kept.token = null;
      return true;
    },
    async keepStorage() {
      return true;
    },
  };
  const keys = {
    async create(deviceId) {
      const made = { deviceId, ...(await freshKeys()) };
      held.set(deviceId, made);
      return { ok: true, keys: made };
    },
    async load(deviceId) {
      return held.get(deviceId) ?? null;
    },
    async forget(deviceId) {
      held.delete(deviceId);
      return true;
    },
  };
  const session = createAccountSession({
    host: 'exchange.example.net:22022',
    url: 'wss://exchange.example.net:22022/v2/ws',
    Socket: ServerSocket,
    productVersion: 'test',
    deviceName: 'Test browser',
    store,
    keys,
    makeDeviceId: () => 'device-id-number-00001',
    timers: { start: () => 0, stop: () => {} },
  });
  return { session, sockets, received, kept, held };
}

export async function runReplay({ vectors, check }) {
  const secrets = [];

  await check('the vector copies are the adopted corpus (source hashes, transcripts)', async () => {
    assertEqual(vectors.directory.sourceSha256, directorySource, 'server-frames-v2.json hash (item BS)');
    assertEqual(vectors.clipboard.sourceSha256, clipboardSource, 'fmsw-234/frames-v2.json hash (PROVENANCE)');
    transcript(vectors.directory, 'directory');
    for (const name of ['clipboard', 'sealed-devices', 'sealed-clipboard']) transcript(vectors.clipboard, name);
    assertEqual(vectors.clipboard.sealed.cases.length, 1, 'one sealed clipboard case');
  });

  await check('frames: the directory transcript re-encodes list, subscribe, revoke, hello and bye byte for byte; every server frame decodes', async () => {
    const { frames, built } = replayFrames(transcript(vectors.directory, 'directory'));
    assert(frames >= 20 && built >= 6, `frames ${frames}, built ${built}`);
  });

  await check('frames: the clipboard transcripts re-encode clipboard-info, -put (sealed, box verbatim) and -get; every server frame decodes', async () => {
    let total = 0;
    for (const name of ['clipboard', 'sealed-devices', 'sealed-clipboard']) total += replayFrames(transcript(vectors.clipboard, name)).frames;
    assert(total > 80, `frames ${total}`);
    const put = transcript(vectors.clipboard, 'sealed-clipboard').steps.find((s) => s.json && JSON.parse(s.json).type === 'clipboard-put');
    assertEqual(JSON.stringify(Object.keys(JSON.parse(put.json))), '["schemaVersion","type","kind","size","sealed"]', 'a sealed put names no type and no name in clear');
  });

  await check('directory model: the transcript applied by revision - stale ignored, next applied, gap detected, removal takes the device and its folder', async () => {
    const item = transcript(vectors.directory, 'directory');
    const phoneId = '11dzk9APisi4M6OWpcla1g';
    const pcId = 'y8VbCtYiSQQ6zypQ2TkjnQ';
    const model = createDirectoryModel({ selfId: pcId, selfKey: new Uint8Array(65).fill(4) });
    const fromB = serverMessages(item, 'b-control').find((m) => m.type === 'directory');
    assertEqual(model.applyChanged(serverMessages(item, 'a-control')[1]), 'gap', 'a changed before any list is a gap');
    assertEqual(model.applyDirectory(fromB), 'applied', 'directory');
    const pushes = serverMessages(item, 'a-control').filter((m) => m.type === 'changed');
    assertEqual(model.applyChanged(pushes.find((m) => m.revision === 5)), 'stale', 'revision 5 is inside the answer');
    assertEqual(model.applyChanged(pushes.find((m) => m.revision === 6)), 'applied', 'revision 6 applies');
    const phone = model.devices().find((d) => d.deviceId === phoneId);
    assertEqual(phone.presence, 'online', 'phone online');
    assertEqual(phone.resources.map((r) => r.name).join(), 'Camera roll', 'folder under its device');
    assert(!JSON.stringify(model.devices()).includes('FMSSFTP2'), 'access never reaches the view');
    assertEqual(model.applyChanged({ revision: 9, upserts: {}, removals: {} }), 'gap', 'revision 9 after 6 is a gap');
    const resync = serverMessages(item, 'a-resync');
    model.applyDirectory(resync.find((m) => m.type === 'directory'));
    assertEqual(model.revision, 10, 'listed again at 10');
    assertEqual(model.applyChanged(resync.find((m) => m.type === 'changed')), 'applied', 'the revoke arrives as 11');
    assert(!model.devices().some((d) => d.deviceId === phoneId), 'revoked device gone');
    assertEqual(programOf('fms-windows').name, 'Fast Media Sorter & Sharing for Windows', 'program name of item CX');
    assertEqual(programOf('something-new').name, 'something-new', 'an unknown product shown raw');
  });

  await check('directory session: list then subscribe, next revision applied, a gap lists again, pushes during a list ignored, revoke sent', async () => {
    const self = { deviceId: 'self-device-0000000000', ...(await freshKeys()) };
    const other = await freshKeys();
    let revision = 3;
    let devices = [deviceRecord(self.deviceId, 'Test browser', self), deviceRecord('phone-device-000000000', 'Phone', other)];
    const control = fakeControl(self, { list: () => ({ kind: 'answer', message: { type: 'directory', revision, devices, resources: [], broadcasts: [] } }) });
    const trust = memoryTrust();
    const session = createDirectorySession({ control, store: trust });
    await session.online();
    assertEqual(control.sent.map((m) => m.type).join(), 'list,subscribe', 'list, then subscribe');
    assertEqual(session.state.devices[0].self, true, 'this browser first');
    assertEqual(trust.kept.get(self.deviceId).get('phone-device-000000000'), toBase64Url(other.publicKey), 'first key kept');
    await session.message({ type: 'changed', revision: 4, upserts: { devices: [{ ...devices[1], presence: 'offline', lastSeen: '2026-10-07T12:00:00Z' }] }, removals: {} });
    assertEqual(session.state.devices.find((d) => !d.self).presence, 'offline', 'presence changes without a list');
    revision = 9;
    devices = devices.slice(0, 1);
    await session.message({ type: 'changed', revision: 6, upserts: {}, removals: {} });
    assertEqual(control.sent.filter((m) => m.type === 'list').length, 2, 'a gap lists again');
    assertEqual(session.state.devices.length, 1, 'the new list replaced the old');
    assert(!trust.kept.get(self.deviceId).has('phone-device-000000000'), 'a device no longer listed loses its kept key');
    assert(session.revoke('phone-device-000000000'), 'revoke posted');
    assertEqual(JSON.stringify(control.sent.at(-1)), JSON.stringify(revokeEnvelope({ deviceId: 'phone-device-000000000' })), 'revoke envelope');
    session.offline();
    assertEqual(session.state.devices.length, 0, 'no stale list offline');
  });

  await check('trust on first use: no key is e2e-missing, a changed key is key-changed, neither is a recipient; at most 40 recipients', async () => {
    const self = { deviceId: 'self-device-0000000000', ...(await freshKeys()) };
    const first = await freshKeys();
    const second = await freshKeys();
    const model = createDirectoryModel({ selfId: self.deviceId, selfKey: self.publicKey, trust: new Map([['tablet-0000000000000000', toBase64Url(first.publicKey)]]) });
    model.applyDirectory({ revision: 1, devices: [
      deviceRecord(self.deviceId, 'Test browser', self),
      deviceRecord('legacy-0000000000000000', 'Old PC', null),
      deviceRecord('tablet-0000000000000000', 'Tablet', second),
    ] });
    const byId = new Map(model.devices().map((d) => [d.deviceId, d]));
    assertEqual(byId.get('legacy-0000000000000000').state, 'e2e-missing', 'no key');
    assertEqual(byId.get('tablet-0000000000000000').state, 'key-changed', 'changed key');
    assertEqual(byId.get(self.deviceId).state, null, 'own key');
    assertEqual(model.recipients().map((r) => r.deviceId).join(), self.deviceId, 'only this browser is a recipient');
    assert(!model.trusts('tablet-0000000000000000', second.publicKey), 'the changed key is not trusted');
    const many = await freshKeys();
    const records = [deviceRecord(self.deviceId, 'Test browser', self)];
    for (let i = 0; i < 45; i += 1) records.push(deviceRecord(`many-${String(i).padStart(17, '0')}`, `Device ${i}`, many, { presence: 'offline', lastSeen: `2026-10-07T12:${String(i).padStart(2, '0')}:00Z` }));
    const crowd = createDirectoryModel({ selfId: self.deviceId, selfKey: self.publicKey });
    crowd.applyDirectory({ revision: 1, devices: records });
    const chosen = crowd.recipients();
    assertEqual(chosen.length, 40, 'at most 40 (item DH)');
    assertEqual(chosen[0].deviceId, self.deviceId, 'an online device is the most recent');
    assert(!chosen.some((r) => r.deviceId === 'many-00000000000000000'), 'the least recent is left out');
  });

  await check('sha256: the incremental digest equals WebCrypto for every size and chunking', async () => {
    for (const size of [0, 1, 55, 56, 63, 64, 65, 1000, 65536 + 3, 200001]) {
      const data = new Uint8Array(size);
      for (let i = 0; i < size; i += 1) data[i] = (i * 31 + 7) & 255;
      const expected = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
      assertEqual(sha256Hex(data), expected, `whole ${size}`);
      const hasher = createSha256();
      for (let at = 0; at < size; at += 1009) hasher.update(data.subarray(at, at + 1009));
      assertEqual(hasher.hex(), expected, `chunked ${size}`);
    }
  });

  await check('sealed clipboard vector: the box opens as the tablet, the segments open, sizes and hashes match the case', async () => {
    const item = transcript(vectors.clipboard, 'sealed-clipboard');
    const [sealedCase] = vectors.clipboard.sealed.cases;
    const state = serverMessages(item, 'phone-control').find((m) => m.type === 'clipboard-state' && m.value);
    const tablet = { deviceId: sealedCase.to[0].deviceId, ...(await vectorKeys(vectors.e2e, 'tablet')) };
    const phoneKey = (await vectorKeys(vectors.e2e, 'phone')).publicKey;
    const opened = await openBox({ box: state.value.sealed, context: 'clipboard', self: tablet, trusts: (from, key) => from === sealedCase.from.deviceId && toBase64Url(key) === toBase64Url(phoneKey) });
    assert(opened.ok, `box opened (${opened.reason})`);
    assertEqual(JSON.stringify(opened.payload), JSON.stringify(sealedCase.payload), 'payload');
    const raw = item.steps.find((s) => s.stream === 'get' && s.direction === 'server->client' && s.json === undefined && s.hex);
    const sealed = fromHex(raw.hex);
    assertEqual(sealed.length, sealedCase.clipboard.sealedSize, 'sealed size');
    assertEqual(sha256Hex(sealed), sealedCase.clipboard.sealedSha256, 'sealed sha256');
    assertEqual(sealedSizeOf(sealedCase.payload.size), sealed.length, 'sealed size of the clear size');
    const clear = await openValue(await deriveValueKey(opened.contentKey), sealed);
    assertEqual(new TextDecoder().decode(clear), sealedCase.clipboard.clear, 'clear text');
    assertEqual(sha256Hex(clear), sealedCase.clipboard.clearSha256, 'clear sha256');
  });

  await check('data stream: hello, a frame, raw bytes cut at 256 KiB, the empty end message, then a get read as frame and bytes', async () => {
    const sockets = [];
    const Base = fakeSocketClass(sockets);
    class Socket extends Base {
      constructor(url, protocol) {
        super(url, protocol);
        this.bufferedAmount = 0;
        setTimeout(() => this.open(), 0);
      }
    }
    const stream = createDataStream({ url: 'wss://x/v2/ws', Socket, wait: tick });
    const opening = stream.open(helloEnvelope({ deviceId: 'device-id-number-00001', deviceToken: 'TOKEN-data-stream-000000000000000000000000', productVersion: 'test', keepaliveSeconds: 120 }));
    await settle(3);
    const [socket] = sockets;
    assertEqual(socket.protocol, 'fms-exchange-v2', 'subprotocol');
    assertEqual(decodeFrame(socket.sent[0]).type, 'hello', 'hello first');
    socket.deliver(encodeFrame({ schemaVersion: 2, type: 'welcome', accountKind: 'member', features: ['clipboard', 'sealed'] }));
    const outcome = await opening;
    assertEqual(outcome.kind, 'welcome', 'welcome');
    stream.sendFrame(clipboardPutEnvelope({ kind: 'sealed', size: 3, sealed: { v: 1 } }));
    socket.deliver(encodeFrame({ schemaVersion: 2, type: 'clipboard-ready' }));
    assertEqual((await stream.readFrame()).message.type, 'clipboard-ready', 'ready');
    assert(await stream.writeBytes(new Uint8Array(messageCut * 2 + 5)), 'bytes written');
    stream.endBytes();
    const sizes = socket.sent.slice(2).map((m) => m.length);
    assertEqual(sizes.join(), `${messageCut},${messageCut},5,0`, 'cut at 256 KiB, then the empty message');
    socket.deliver(encodeFrame({ schemaVersion: 2, type: 'clipboard-value', size: 4 }));
    socket.deliver(Uint8Array.of(1, 2));
    socket.deliver(Uint8Array.of(3, 4));
    socket.close(1000);
    assertEqual((await stream.readFrame()).message.type, 'clipboard-value', 'value members');
    assertEqual(hex(await stream.readBytes()), '0102', 'first run');
    assertEqual(hex(await stream.readBytes()), '0304', 'second run');
    assertEqual(await stream.readBytes(), null, 'end');
  });

  await check('clipboard: a text sent from one device is got on another, CRLF made LF, nothing in clear on the put', async () => {
    const { a, b, recipients, trusted } = await twoDevices();
    const fake = fakeClipboardServer();
    const sender = clipboardOn(fake, a, fakeDirectory(recipients, trusted), { readClipboard: async () => ({ ok: true, kind: 'text', text: 'line one\r\nline two\rend' }) });
    await sender.online();
    assert(await sender.sendSystemClipboard(), `sent (${JSON.stringify(sender.state.message)})`);
    assertEqual(sender.state.notice.key, 'clipboardSent', 'sent notice');
    const put = fake.server.frames.find((m) => m.type === 'clipboard-put');
    assertEqual(JSON.stringify(Object.keys(put)), '["schemaVersion","type","kind","size","sealed"]', 'put members');
    assertEqual(put.kind, 'sealed', 'sealed kind');
    assertEqual(put.sealed.keys.length, 2, 'sealed for both devices');
    assert(!new TextDecoder().decode(fake.server.value.bytes).includes('line'), 'the server holds no clear byte');
    secrets.push('line one', fake.server.value.members.sha256, fake.server.value.members.clipId);
    const receiver = clipboardOn(fake, b, fakeDirectory(recipients, trusted));
    await receiver.online();
    assertEqual(receiver.state.info.kind, 'text', 'the state line opens the box');
    assert(await receiver.get(), `got (${JSON.stringify(receiver.state.message)})`);
    assertEqual(receiver.state.received.text, 'line one\nline two\nend', 'text with LF');
    assertEqual(receiver.state.received.name, 'clipboard-20261029-143005.txt', 'name of item EL');
    let written = null;
    const copier = clipboardOn(fake, b, fakeDirectory(recipients, trusted), { writeText: async (text) => { written = text; return true; } });
    await copier.online();
    await copier.get();
    assert(await copier.copyReceived(), 'copied');
    assertEqual(written, 'line one\nline two\nend', 'placed on the system clipboard');
  });

  await check('clipboard: a multi-segment file goes through the file sink; name and type ride inside the box only', async () => {
    const { a, b, recipients, trusted } = await twoDevices();
    const fake = fakeClipboardServer({ chunk: 70001 });
    const size = 3 * 65536 + 3;
    const data = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) data[i] = (i * 13) & 255;
    const sender = clipboardOn(fake, a, fakeDirectory(recipients, trusted));
    await sender.online();
    const file = new Blob([data], { type: 'application/pdf' });
    file.name = 'dir/report:2026?.pdf';
    assert(await sender.sendFiles([file]), `sent (${JSON.stringify(sender.state.message)})`);
    assertEqual(fake.server.value.bytes.length, sealedSizeOf(size), 'sealed size: 16 bytes per segment');
    let sinkUsed = null;
    const receiver = clipboardOn(fake, b, fakeDirectory(recipients, trusted), { createFileSink: async () => { sinkUsed = createMemorySink(); return sinkUsed; } });
    await receiver.online();
    assert(await receiver.get(), `got (${JSON.stringify(receiver.state.message)})`);
    assert(sinkUsed, 'a file goes to the file sink');
    const got = new Uint8Array(await receiver.state.received.blob.arrayBuffer());
    assertEqual(sha256Hex(got), sha256Hex(data), 'the same bytes');
    assertEqual(receiver.state.received.name, 'report_2026_.pdf', 'the cleaned base name');
    assertEqual(receiver.state.received.mimeType, 'application/pdf', 'type from the box');
    assert(!await sender.sendFiles([file, file]), 'two files refused');
    assertEqual(sender.state.message.key, 'clipboardSeveralFiles', 'several objects (item BU)');
  });

  await check('clipboard: a changed sealed byte, a short value, a device outside the box and a clear value place nothing', async () => {
    const { a, b, recipients, trusted } = await twoDevices();
    const damaged = fakeClipboardServer({ tamper: (bytes) => { bytes[5] ^= 1; return bytes; } });
    const sender = clipboardOn(damaged, a, fakeDirectory(recipients, trusted), { readClipboard: async () => ({ ok: true, kind: 'text', text: 'value' }) });
    await sender.online();
    await sender.sendSystemClipboard();
    const receiver = clipboardOn(damaged, b, fakeDirectory(recipients, trusted));
    await receiver.online();
    assert(!await receiver.get(), 'damaged value refused');
    assertEqual(receiver.state.message.id, 'sealed-failed', 'a failed segment tag stops at once (item DN)');
    assertEqual(receiver.state.received, null, 'nothing placed');
    const wrongHash = { ...damaged.server.value.members, sha256: '0'.repeat(64) };
    const honest = fakeClipboardServer();
    honest.server.value = { members: wrongHash, bytes: damaged.server.value.bytes };
    const hashReceiver = clipboardOn(honest, b, fakeDirectory(recipients, trusted));
    await hashReceiver.online();
    assert(!await hashReceiver.get(), 'a sealed hash that differs');
    assertEqual(hashReceiver.state.message.key, 'clipboardDamaged', 'the transfer failed (item BY)');
    const short = fakeClipboardServer({ tamper: (bytes) => bytes.subarray(0, bytes.length - 1) });
    const shortSender = clipboardOn(short, a, fakeDirectory(recipients, trusted), { readClipboard: async () => ({ ok: true, kind: 'text', text: 'value' }) });
    await shortSender.online();
    await shortSender.sendSystemClipboard();
    const shortReceiver = clipboardOn(short, b, fakeDirectory(recipients, trusted));
    await shortReceiver.online();
    assert(!await shortReceiver.get(), 'short value refused');
    assertEqual(shortReceiver.state.received, null, 'nothing placed for a short value');
    const stranger = { deviceId: 'device-C-000000000000c', ...(await freshKeys()) };
    const outsider = clipboardOn(damaged, stranger, fakeDirectory(recipients, trusted));
    await outsider.online();
    assert(!await outsider.get(), 'a device outside the box');
    assertEqual(outsider.state.message.id, 'sealed-failed', 'sealed-failed (item DN)');
    damaged.server.value.members = { ...damaged.server.value.members, kind: 'text', sealed: undefined };
    assert(!await receiver.get(), 'a clear value');
    assertEqual(receiver.state.message.id, 'e2e-missing-peer', 'never placed (item DP)');
  });

  await check('clipboard: guest, a server without clipboard or sealed, and the storage guard refuse before any byte flows', async () => {
    const { a, recipients, trusted } = await twoDevices();
    const guest = fakeClipboardServer({ accountKind: 'guest' });
    const asGuest = clipboardOn(guest, a, fakeDirectory(recipients, trusted));
    await asGuest.online();
    assertEqual(asGuest.state.availability, 'guest', 'guest (item AO)');
    assert(!await asGuest.get(), 'guest get refused');
    assertEqual(guest.server.opened, 0, 'no stream for a guest');
    const plain = fakeClipboardServer({ features: ['directory'] });
    const noClipboard = clipboardOn(plain, a, fakeDirectory(recipients, trusted));
    await noClipboard.online();
    assertEqual(noClipboard.state.availability, 'not-offered', 'no clipboard feature (item BV)');
    const unsealed = fakeClipboardServer({ features: ['directory', 'clipboard'] });
    const noSealed = clipboardOn(unsealed, a, fakeDirectory(recipients, trusted));
    await noSealed.online();
    assert(!await noSealed.sendFiles([new Blob([Uint8Array.of(1)])]), 'nothing sent in clear');
    assertEqual(noSealed.state.message.id, 'server-no-e2e', 'server-no-e2e (item DP)');
    assertEqual(unsealed.server.opened, 0, 'no stream without sealed');
    const full = fakeClipboardServer();
    const sender = clipboardOn(full, a, fakeDirectory(recipients, trusted));
    await sender.online();
    const file = new Blob([new Uint8Array(1000)], { type: 'application/zip' });
    file.name = 'archive.zip';
    await sender.sendFiles([file]);
    const small = clipboardOn(full, a, fakeDirectory(recipients, trusted), { freeStorage: async () => 10 });
    await small.online();
    assert(!await small.get(), 'not enough room');
    assertEqual(small.state.message.id, 'clipboard-storage-insufficient', 'storage guard (WEB-BINDING clipboard 1)');
    assertEqual(full.server.gets, 0, 'no clipboard-get was sent');
  });

  await check('clipboard: refusals and the system clipboard - limit-reached, capacity, a refused read opens the paste box, several items', async () => {
    const { a, recipients, trusted } = await twoDevices();
    const limited = clipboardOn(fakeClipboardServer({ refusePut: 'limit-reached' }), a, fakeDirectory(recipients, trusted), { readClipboard: async () => ({ ok: true, kind: 'text', text: 'x' }) });
    await limited.online();
    await limited.sendSystemClipboard();
    assertEqual(limited.state.message.id, 'limit-reached-clipboard', 'the clipboard row of limit-reached');
    assertEqual(accountMessage('limit-reached-clipboard', 'en').code, 'limit-reached', 'its code');
    const busy = clipboardOn(fakeClipboardServer({ refusePut: 'capacity' }), a, fakeDirectory(recipients, trusted), { readClipboard: async () => ({ ok: true, kind: 'text', text: 'x' }) });
    await busy.online();
    await busy.sendSystemClipboard();
    assertEqual(busy.state.message.id, 'capacity', 'capacity');
    const refused = clipboardOn(fakeClipboardServer(), a, fakeDirectory(recipients, trusted), { readClipboard: async () => ({ ok: false, reason: 'refused' }) });
    await refused.online();
    await refused.sendSystemClipboard();
    assertEqual(refused.state.message.id, 'clipboard-read-refused', 'read refused row');
    assert(refused.state.pasteOpen, 'paste box offered');
    const pasted = fakeClipboardServer();
    const pasting = clipboardOn(pasted, a, fakeDirectory(recipients, trusted));
    await pasting.online();
    assert(await pasting.sendPasted({ text: 'pasted', files: [] }), 'pasted text sent');
    const several = clipboardOn(fakeClipboardServer(), a, fakeDirectory(recipients, trusted), { readClipboard: async () => ({ ok: false, reason: 'several' }) });
    await several.online();
    await several.sendSystemClipboard();
    assertEqual(several.state.message.key, 'clipboardSeveral', 'several items');
    const empty = clipboardOn(fakeClipboardServer(), a, fakeDirectory(recipients, trusted), { readClipboard: async () => ({ ok: true, kind: 'text', text: '' }) });
    await empty.online();
    await empty.sendSystemClipboard();
    assertEqual(empty.state.message.key, 'clipboardLocalEmpty', 'nothing to send');
    const nobody = fakeClipboardServer();
    const getter = clipboardOn(nobody, a, fakeDirectory(recipients, trusted));
    await getter.online();
    assertEqual(getter.state.info.empty, true, 'empty state');
    assert(!await getter.get(), 'nothing to get');
    assertEqual(getter.state.notice.key, 'clipboardServerEmpty', 'empty notice');
  });

  await check('names and line ends: item EL, the base name, no path, CRLF and CR to LF', async () => {
    assertEqual(receivedName({ kind: 'image', mimeType: 'image/png', storedAt: '2026-10-29T14:30:05Z' }), 'clipboard-20261029-143005.png', 'the example of item EL');
    assertEqual(receivedName({ kind: 'file', name: 'notes', mimeType: 'application/x-unknown', storedAt: '' }, new Date(Date.UTC(2026, 0, 2, 3, 4, 5))), 'notes', 'a name is kept');
    assertEqual(receivedName({ kind: 'file', name: '..', mimeType: 'application/x-unknown', storedAt: '' }, new Date(Date.UTC(2026, 0, 2, 3, 4, 5))), 'clipboard-20260102-030405', 'no extension for an unknown type');
    assertEqual(savedName('C:\\temp\\a<b>.txt'), 'a_b_.txt', 'base name, refused characters replaced');
    assertEqual(wireName('a/b\u0001c'), 'b_c', 'no path and no control character on the wire');
    assertEqual(Array.from(new TextEncoder().encode(wireName('я'.repeat(200)))).length <= 255, true, 'at most 255 bytes');
    assertEqual(normalizeLineEnds('a\r\nb\rc\nd'), 'a\nb\nc\nd', 'line ends of item CB');
  });

  await check('account session: online and pushes reach the listeners, requests queue one at a time (item EF), a removal on the open stream signs out', async () => {
    let held = null;
    const { session, sockets, received } = accountHarness((message, socket) => {
      if (message.type === 'enroll') return [{ schemaVersion: 2, type: 'enrolled', deviceToken: 'TOKEN-enrolled-00000000000000000000000000', account: 'carol', accountKind: 'member', keepaliveSeconds: 120, features: ['directory', 'clipboard', 'sealed'] }];
      if (message.type === 'list') {
        held = socket;
        return [];
      }
      if (message.type === 'hello') return [{ schemaVersion: 2, type: 'welcome', account: 'carol', accountKind: 'member', features: ['clipboard', 'sealed'] }];
      return [];
    });
    secrets.push('TOKEN-enrolled-00000000000000000000000000', 'Secret-password-1');
    const events = [];
    session.attach({ online: () => events.push('online'), offline: () => events.push('offline'), message: (m) => events.push(m.type) });
    assert(await session.signIn({ login: 'carol', password: 'Secret-password-1', deviceName: 'Test browser' }), 'signed in');
    await settle();
    assertEqual(events.join(), 'online', 'online after enrolled');
    // The clipboard and the folder consumer first, then `receiver` and `broadcaster` where this engine plays
    // and encodes a mode (item GX 1).
    assertEqual(received[0].roles.slice(0, 2).join(), 'clipboard,resource-consumer', 'the clipboard and folder-consumer roles (WEB-BINDING device-product 2; FMSWEB-0018)');
    assertEqual(received[0].roles.join(), (await declaredRoles()).roles.join(), 'the roles this engine declares (item GX 1)');
    const first = session.control.request(listEnvelope(), 'directory');
    const second = session.control.request(clipboardInfoEnvelope(), 'clipboard-state');
    await settle();
    assertEqual(received.filter((m) => m.type === 'clipboard-info').length, 0, 'the second waits for the first answer');
    held.deliver(encodeFrame({ schemaVersion: 2, type: 'directory', revision: 1, devices: [] }, 262144));
    await settle();
    assertEqual((await first).message.type, 'directory', 'first answered');
    assertEqual(received.filter((m) => m.type === 'clipboard-info').length, 1, 'then the second is sent');
    held.deliver(encodeFrame({ schemaVersion: 2, type: 'changed', revision: 2, upserts: {}, removals: {} }, 262144));
    await settle();
    assertEqual(events.at(-1), 'changed', 'a push reaches the listener');
    const data = await session.control.openDataStream();
    assertEqual(data.kind, 'welcome', `data stream (${data.kind})`);
    assertEqual(decodeFrame(sockets.at(-1).sent[0]).deviceToken, 'TOKEN-enrolled-00000000000000000000000000', 'a data stream says hello with the token');
    held.deliver(encodeFrame({ schemaVersion: 2, type: 'refused', reason: 'device-revoked' }, 262144));
    held.close(1000);
    await settle();
    assert((await second) === null, 'the request in flight ends with the session');
    assertEqual(session.state.phase, 'none', 'signed out at once');
    assertEqual(session.state.message.id, 'device-revoked', 'the contract row');
    assert(events.includes('offline'), 'offline reached the listeners');
  });

  await check('messages: the rows of items DR and FB, the clipboard limit and the two local rows exist in EN, RU and UK', async () => {
    for (const id of ['e2e-missing', 'key-changed', 'server-no-e2e', 'sealed-failed', 'e2e-missing-peer', 'limit-reached-clipboard', 'clipboard-storage-insufficient', 'clipboard-read-refused']) {
      for (const language of ['en', 'ru', 'uk']) {
        const words = accountMessage(id, language);
        assert(words.what && words.what !== accountMessage('refused', language).what, `${id} ${language}`);
      }
    }
    assertEqual(accountMessage('server-no-e2e', 'en').advice, accountMessage('unanswered', 'en').advice, 'server-no-e2e walks the operator step');
    // DEVICE-EXCHANGE 1.34 item HQ: clipboard send shows `no-other-device` instead of `e2e-missing` when no other device exists.
    const { a } = await twoDevices();
    const soloServer = fakeClipboardServer();
    const soloDir = {
      state: { phase: 'ready', devices: [{ deviceId: a.deviceId, self: true }] },
      recipients: () => [{ deviceId: a.deviceId, publicKey: a.publicKey }],
      trusts: () => true,
    };
    const soloSender = clipboardOn(soloServer, a, soloDir, { readClipboard: async () => ({ ok: true, kind: 'text', text: 'solo' }) });
    await soloSender.online();
    assertEqual(await soloSender.sendSystemClipboard(), false, 'solo account send refused');
    assertEqual(soloSender.state.message.id, 'no-other-device', 'no-other-device replaces e2e-missing when no other device exists');
  });

  await check('pairing-request and pairing-code match the DEVICE-EXCHANGE vector and stay out of logs (FMSWEB-0086, F012)', async () => {
    // Vectors from DEVICE-EXCHANGE vectors/server-frames-v2.json lines 151 and 157.
    const reqHex = '0000002c7b22736368656d6156657273696f6e223a322c2274797065223a2270616972696e672d72657175657374227d';
    const resHex = '0000005e7b22736368656d6156657273696f6e223a322c2274797065223a2270616972696e672d636f6465222c22636f6465223a22514a4a3930323346222c22657870697265734174223a22323032362d31302d30375431323a31303a30305a227d';
    assertEqual(hex(encodeFrame(pairingRequestEnvelope(), 262144)), reqHex, 'pairing-request wire bytes');
    const decoded = decodeFrame(fromHex(resHex));
    assertEqual(decoded.type, 'pairing-code', 'pairing-code type');
    assertEqual(decoded.code, 'QJJ9023F', 'pairing-code value');
    assertEqual(decoded.expiresAt, '2026-10-07T12:10:00Z', 'pairing-code expiresAt');

    const sockets = [];
    let held = null;
    const pairingSecret = 'Z9K4M7P2';
    secrets.push(pairingSecret);
    let mode = 'ok';
    let features = ['directory', 'pairing', 'clipboard'];
    const Base = fakeSocketClass(sockets);
    class ServerSocket extends Base {
      constructor(url, protocol) {
        super(url, protocol);
        setTimeout(() => this.open(), 0);
      }

      send(bytes) {
        super.send(bytes);
        const msg = decodeFrame(new Uint8Array(bytes));
        if (msg.type === 'enroll') {
          held = this;
          this.deliver(encodeFrame({
            schemaVersion: 2,
            type: 'enrolled',
            deviceToken: 'TOKEN-pair-0000000000000000000000000000000',
            account: 'alice',
            accountKind: 'member',
            publicEndpoint: 'exchange.example.net:22022',
            keepaliveSeconds: 120,
            features,
            serverVersion: 'test',
          }, 262144));
        } else if (msg.type === 'pairing-request') {
          if (mode === 'ok') {
            this.deliver(encodeFrame({ schemaVersion: 2, type: 'pairing-code', code: pairingSecret, expiresAt: '2026-12-01T18:10:00Z' }, 262144));
          } else {
            this.deliver(encodeFrame({ schemaVersion: 2, type: 'refused', reason: 'capacity' }, 262144));
          }
        }
      }
    }
    const keys = await freshKeys();
    const session = createAccountSession({
      host: 'exchange.example.net:22022',
      url: 'wss://exchange.example.net:22022/v2/ws',
      Socket: ServerSocket,
      productVersion: 'test',
      deviceName: 'Test browser',
      store: { loadEntry: () => null, saveEntry: async () => true, loadToken: async () => null, forgetEntry: () => true, keepStorage: async () => true },
      keys: { create: async () => ({ ok: true, keys }), load: async () => keys, forget: async () => true },
      makeDeviceId: () => 'pairBrowser00000000001',
      timers: { start: () => 1, stop: () => {} },
    });
    assertEqual(session.pairingAvailability().available, false, 'offline cannot issue pairing code');
    assertEqual(session.pairingAvailability().reason, 'offline', 'offline reason');
    assert(await session.signIn({ login: 'alice', password: 'Secret-password-1', deviceName: 'Test browser' }), 'signed in');
    assertEqual(session.pairingAvailability().available, true, 'online with pairing feature can issue');
    assert(await session.issuePairingCode(), 'pairing code issued');
    assertEqual(session.state.pairingCode.code, pairingSecret, 'code in memory');
    assertEqual(session.state.pairingCode.expiresAt, '2026-12-01T18:10:00Z', 'expiry kept');
    mode = 'refuse';
    assertEqual(await session.issuePairingCode(), false, 'capacity refusal returns false');
    assertEqual(session.state.pairingCode, null, 'refusal clears pairing code');
    assertEqual(session.state.message.id, 'capacity', 'capacity row shown');
    session.leave();
    assertEqual(session.state.pairingCode, null, 'leave clears pairing code');
    features = ['directory'];
    assert(await session.signIn({ login: 'alice', password: 'Secret-password-1', deviceName: 'Test browser' }), 'signed in without pairing');
    assertEqual(session.pairingAvailability().available, false, 'missing pairing feature disables issue');
    assertEqual(session.pairingAvailability().reason, 'not-offered', 'not-offered reason');
    assertEqual(await session.issuePairingCode(), false, 'refused locally when not offered');
    assertEqual(session.state.message.key, 'accountPairingNotOffered', 'not-offered local message');
    held?.close(1000);
  });

  await check('serverHandOnString builds canonical FMSEXCH1 without secrets and QR encodes it (FMSWEB-0086, F014)', async () => {
    const built = serverHandOnString('EXCHANGE.Example.Net:22022');
    assertEqual(built.ok, true, 'valid publicEndpoint accepted');
    assertEqual(built.x, 'exchange.example.net:22022', 'canonical lowercase host');
    assertEqual(built.text, 'FMSEXCH1:x=exchange.example.net%3A22022', 'canonical string with x only');
    assert(!built.text.includes('&fp=') && !built.text.includes('&u=') && !built.text.includes('&i='), 'no fp, u or i written');
    assertEqual(built.link, 'https://exchange.example.net:22022/#FMSEXCH1:x=exchange.example.net%3A22022', 'web link form');
    const qr = qrCode(built.text);
    assert(qr && qr.size >= 21 && qr.modules.length === qr.size, 'QR matrix drawn');
    for (const bad of ['', 'localhost:22022', 'sub.localhost:22022', '127.0.0.1:22022', '0.0.0.0:22022', '[::1]:22022', '[::]:22022', '[::ffff:127.0.0.1]:22022', 'bad-endpoint']) {
      const rejected = serverHandOnString(bad);
      assertEqual(rejected.ok, false, `refuses ${bad || 'empty'}`);
    }
    const ipv6 = serverHandOnString('[2001:0db8::0001]:443');
    assertEqual(ipv6.ok, true, 'public IPv6 accepted');
    assertEqual(ipv6.x, '[2001:db8::1]:443', 'RFC 5952 IPv6 canonicalized');
  });

  await check('directory auto-attach seeds existing folders, attaches new unprotected folders, skips PIN, and preserves on offline/sign-out (FMSWEB-0086, F013)', async () => {
    const selfKeys = await freshKeys();
    const peerKeys = await freshKeys();
    const selfId = 'selfBrowser00000000001';
    const peerId = 'peerPhone0000000000001';
    const saved = new Map();
    const attachmentsStore = {
      load: (host, login) => saved.get(`${host}|${login}`) ?? { autoAttach: false, seen: [], attached: [] },
      save: (host, login, data) => {
        saved.set(`${host}|${login}`, JSON.parse(JSON.stringify(data)));
        return true;
      },
    };
    let identity = { host: 'exchange.example.net:22022', login: 'alice' };
    const initialDir = {
      schemaVersion: 2,
      type: 'directory',
      revision: 1,
      devices: [
        { deviceId: selfId, deviceName: 'Browser', product: 'fms-web', presence: 'online', capabilities: ['e2e-v1', 'pin-v1'], e2eKey: { v: 1, kem: toBase64Url(selfKeys.publicKey) } },
        { deviceId: peerId, deviceName: 'Phone', product: 'fms-android', presence: 'online', capabilities: ['e2e-v1', 'pin-v1'], e2eKey: { v: 1, kem: toBase64Url(peerKeys.publicKey) } },
      ],
      resources: [
        { resourceId: 'res-existing', deviceId: peerId, name: 'Existing Photos', kind: 'sftp-share' },
      ],
      broadcasts: [],
    };
    const control = {
      request: async () => ({ kind: 'answer', message: initialDir }),
      post: () => true,
      self: () => ({ deviceId: selfId, publicKey: selfKeys.publicKey }),
      identity: () => identity,
    };
    const dir = createDirectorySession({
      control,
      store: { loadTrust: () => new Map(), saveTrust: () => true },
      attachmentsStore,
    });
    await dir.online();
    assertEqual(dir.state.autoAttach, false, 'autoAttach off by default');
    assertEqual(dir.state.attached.length, 0, 'nothing attached initially');

    // Turning auto-attach on seeds currently listed resources so existing ones are not attached by surprise.
    assertEqual(dir.setAutoAttach(true), true, 'autoAttach enabled');
    assertEqual(dir.state.autoAttach, true, 'state reflects autoAttach');
    assertEqual(dir.state.attached.length, 0, 'existing folder not attached by surprise');

    // A later changed push adds one unprotected folder and one PIN-protected folder.
    await dir.message({
      schemaVersion: 2,
      type: 'changed',
      revision: 2,
      upserts: {
        resources: [
          { resourceId: 'res-new-open', deviceId: peerId, name: 'Camera Roll', kind: 'sftp-share' },
          { resourceId: 'res-new-pin', deviceId: peerId, name: 'Private Vault', kind: 'sftp-share', protection: { scheme: 'pin-v1' } },
        ],
      },
      removals: {},
    });
    assertEqual(dir.state.attached.length, 1, 'only unprotected new folder auto-attached');
    assertEqual(dir.state.attached[0].resourceId, 'res-new-open', 'new open folder attached');
    assertEqual(dir.state.attached[0].status, 'available', 'available while peer online');
    assertEqual(dir.isAttached('res-new-pin'), false, 'PIN-protected folder not auto-attached');
    assertEqual(dir.attach('res-new-pin'), false, 'manual attach refuses PIN-protected folder before PIN proof');

    // After PIN verification opens the protected folder, markAttached records it.
    assertEqual(dir.markAttached('res-new-pin'), true, 'markAttached records PIN-verified folder');
    assertEqual(dir.state.attached.length, 2, 'two attached folders');

    // Device going offline marks attached folders offline without deleting them (DEVICE-EXCHANGE 9.3).
    await dir.message({
      schemaVersion: 2,
      type: 'changed',
      revision: 3,
      upserts: {
        devices: [
          { deviceId: peerId, deviceName: 'Phone', product: 'fms-android', presence: 'offline', capabilities: ['e2e-v1', 'pin-v1'], e2eKey: { v: 1, kem: toBase64Url(peerKeys.publicKey) } },
        ],
      },
      removals: {},
    });
    assertEqual(dir.state.attached.length, 2, 'offline deletes nothing');
    assert(dir.state.attached.every((item) => item.status === 'offline'), 'both marked offline');

    // Unpublishing marks unpublished without deleting (DEVICE-EXCHANGE 9.3).
    await dir.message({
      schemaVersion: 2,
      type: 'changed',
      revision: 4,
      upserts: {},
      removals: { resourceIds: ['res-new-open'] },
    });
    const openItem = dir.state.attached.find((item) => item.resourceId === 'res-new-open');
    assertEqual(openItem.status, 'unpublished', 'unpublished resource stays with unpublished status');

    // Persisted store carries no secret keys and survives sign-out (DEVICE-EXCHANGE 9.8).
    const rawSaved = JSON.stringify(saved.get('exchange.example.net:22022|alice'));
    assert(!rawSaved.includes('sealedAccess') && !rawSaved.includes('access') && !rawSaved.includes('shareId'), 'no secret fields stored');
    identity = null;
    dir.offline();
    assertEqual(dir.state.attached.length, 0, 'in-memory list cleared after sign-out');

    // Signing back into the same account rebinds persisted attachments and autoAttach preference.
    identity = { host: 'exchange.example.net:22022', login: 'alice' };
    await dir.online();
    assertEqual(dir.state.autoAttach, true, 'autoAttach restored on re-sign-in');
    assertEqual(dir.state.attached.length, 2, 'attachments restored on re-sign-in');
    assertEqual(dir.detach('res-new-open'), true, 'explicit detach removes folder');
    assertEqual(dir.state.attached.length, 1, 'one attached folder remains');
  });

  await check('no clipboard content, token, password, pairing code, sha256 or clipId reached the log', async () => {
    const lines = log.recent().lines.join('\n');
    for (const secret of secrets) assert(!lines.includes(secret), `the log holds ${secret.slice(0, 6)}..`);
    assert(lines.includes('clipboard sent'), 'the log names the transfer');
  });
}
