// Fast Node suite for FMSWEB-0088 phase 4 (feature matrix rows 24, 25, 152): a broadcast imported by link,
// barcode text, plain JSON, file or scanned code (LIVE-BROADCAST section 4, items S, AB; DEVICE-EXCHANGE
// item FO); casts between the account's devices (DEVICE-EXCHANGE 7.8, items R, CJ, DK); broadcasts prepared
// before their start (items DW, GX item 4) in the sealed prepared store.
// Run: node tests/broadcast-handoff-test.mjs

import assert from 'node:assert/strict';
import { createBroadcastImport } from '../web/app/broadcast-import.js';
import { coversCast, createBroadcastCast } from '../web/app/broadcast-cast.js';
import { createBroadcastPrepare } from '../web/app/broadcast-prepare.js';
import { createPreparedStore, maxLivePrepared } from '../web/data/broadcast/prepared-store.js';
import { decodeBarcode, encodeBarcode, linkText, readLink } from '../web/data/broadcast/descriptor-codec.js';
import { fromBase64Url, toBase64Url, utf8 } from '../web/data/e2e/bytes.js';
import { qrCode } from '../web/data/qr-code.js';

const publicEndpoint = 'relay.example:443';
const dayMs = 86400000;

let checks = 0;
async function check(name, run) {
  try {
    await run();
    checks += 1;
  } catch (error) {
    console.log(`BROADCAST-HANDOFF: FAIL - ${name}: ${error && error.message}`);
    process.exit(1);
  }
}

function accountOf({ features = ['relay', 'sealed', 'cast'], signedIn = true, kind = 'member' } = {}) {
  const posted = [];
  return {
    posted,
    welcome: () => (signedIn ? { publicEndpoint, features } : null),
    self: () => (signedIn ? { deviceId: 'self', publicKey: new Uint8Array(65) } : null),
    accountKind: () => kind,
    post(message) {
      if (!signedIn) return false;
      posted.push(message);
      return true;
    },
  };
}

function playerOf() {
  const played = [];
  const state = { phase: 'idle', broadcastId: null };
  let stops = 0;
  return {
    played,
    state,
    get stops() {
      return stops;
    },
    playRecord(item) {
      played.push(item);
      state.phase = 'playing';
      state.broadcastId = item.record.broadcastId;
    },
    stop() {
      stops += 1;
      state.phase = 'idle';
      state.broadcastId = null;
    },
  };
}

function outward({ broadcastId = 'bcast-one', host = publicEndpoint, key = new Uint8Array(32).fill(7), auth = true, pending = null, seal = undefined } = {}) {
  const url = `https://${host}/v2/b/${broadcastId}/stream`;
  const descriptor = { schemaVersion: 1, mode: 'VIDEO_AUDIO', title: 'Kitchen camera', url, isLive: true };
  if (auth) descriptor.auth = { scheme: 'password-v1', user: 'listener' };
  if (pending) descriptor.pending = { until: pending };
  descriptor.endpoints = [{ transport: 'RELAY', url, mode: 'VIDEO_AUDIO', seal: seal === undefined ? { v: 1, key: toBase64Url(key) } : seal }];
  if (seal === null) delete descriptor.endpoints[0].seal;
  return descriptor;
}

function fileOf(bytes, size = bytes.length) {
  return { size, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
}

// In-memory IndexedDB stand-in: the calls prepared-store.js makes, each answered on a later tick.
function fakeIndexedDB() {
  const databases = new Map();
  const later = (run) => setTimeout(run, 0);
  function makeTx(stores) {
    const tx = { pending: 0, finished: false, oncomplete: null, onerror: null, onabort: null };
    tx.settle = () => later(() => {
      if (tx.pending === 0 && !tx.finished) {
        tx.finished = true;
        tx.oncomplete?.();
      }
    });
    function req(run) {
      const r = { result: undefined, error: null, onsuccess: null, onerror: null };
      tx.pending += 1;
      later(() => {
        try {
          r.result = run();
          r.onsuccess?.({ target: r });
        } catch (error) {
          r.error = error;
          r.onerror?.({ target: r });
          tx.finished = true;
          tx.onerror?.({ target: r });
          tx.onabort?.();
        }
        tx.pending -= 1;
        tx.settle();
      });
      return r;
    }
    tx.objectStore = (name) => {
      const s = stores.get(name);
      const keyOf = (value, key) => (s.keyPath ? value[s.keyPath] : key);
      return {
        get: (key) => req(() => s.rows.get(key)),
        getAll: () => req(() => [...s.rows.values()]),
        put: (value, key) => req(() => {
          s.rows.set(keyOf(value, key), value);
        }),
        add: (value, key) => req(() => {
          if (s.rows.has(keyOf(value, key))) throw new DOMException('exists', 'ConstraintError');
          s.rows.set(keyOf(value, key), value);
        }),
        delete: (key) => req(() => {
          s.rows.delete(key);
        }),
      };
    };
    tx.settle();
    return tx;
  }
  return {
    open(name, version) {
      const r = { result: null, error: null };
      later(() => {
        let entry = databases.get(name);
        const oldVersion = entry ? entry.version : 0;
        if (!entry) {
          entry = { version: 0, stores: new Map() };
          databases.set(name, entry);
        }
        r.result = {
          objectStoreNames: { contains: (n) => entry.stores.has(n) },
          createObjectStore: (n, options) => {
            entry.stores.set(n, { keyPath: options?.keyPath, rows: new Map() });
          },
          transaction: () => makeTx(entry.stores),
          close() {},
        };
        if (oldVersion < version) {
          entry.version = version;
          r.onupgradeneeded?.({ oldVersion, newVersion: version });
        }
        r.onsuccess?.();
      });
      return r;
    },
  };
}

// ---- Row 24: import ----

const key = new Uint8Array(32).fill(7);

await check('a link of this server imports and plays with the descriptor key', async () => {
  const player = playerOf();
  const imports = createBroadcastImport({ player, account: accountOf(), pageHost: 'app.example', canPlayKind: () => true });
  const link = linkText(await encodeBarcode(outward({ key })));
  const result = await imports.importText(link);
  assert.equal(result.ok, true);
  assert.equal(result.entry.via, 'link');
  assert.equal(result.entry.protected, true);
  assert.equal(result.entry.server, publicEndpoint);
  assert.deepEqual(imports.availability(result.entry), { playable: true, reason: null });
  assert.equal(imports.play(result.entry).ok, true);
  assert.equal(player.played.length, 1);
  assert.equal(player.played[0].record.broadcastId, 'bcast-one');
  assert.equal(player.played[0].record.title, 'Kitchen camera');
  assert.deepEqual([...player.played[0].groupKeys[0]], [...key]);
});

await check('barcode text, plain JSON and a .fmsbcast file import', async () => {
  const imports = createBroadcastImport({ player: playerOf(), account: accountOf(), canPlayKind: () => true });
  const barcode = await encodeBarcode(outward({ broadcastId: 'b-two' }));
  assert.equal((await imports.importText(barcode)).entry.via, 'barcode');
  assert.equal((await imports.importText(JSON.stringify(outward({ broadcastId: 'b-three' })))).entry.via, 'text');
  const file = await imports.importFile(fileOf(utf8(JSON.stringify(outward({ broadcastId: 'b-four' })))));
  assert.equal(file.ok, true);
  assert.equal(file.entry.via, 'file');
  assert.deepEqual(imports.state.entries.map((entry) => entry.id), ['b-two', 'b-three', 'b-four']);
});

await check('another deployment stays listed and disabled with other-server (item FO)', async () => {
  const player = playerOf();
  const imports = createBroadcastImport({ player, account: accountOf(), canPlayKind: () => true });
  const result = await imports.importText(JSON.stringify(outward({ host: 'elsewhere.example:443' })));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'other-server');
  assert.equal(imports.state.entries.length, 1);
  assert.deepEqual(imports.availability(result.entry), { playable: false, reason: 'other-server' });
  assert.deepEqual(imports.play(result.entry), { ok: false, reason: 'other-server' });
  assert.equal(player.played.length, 0);
});

await check('refusals: too large, garbage, unsealed, no key, expired pending, not connected', async () => {
  const imports = createBroadcastImport({ player: playerOf(), account: accountOf(), canPlayKind: () => true, now: () => Date.parse('2026-12-01T12:00:00Z') });
  assert.equal((await imports.importFile(fileOf(new Uint8Array(10), 70000))).reason, 'too-large');
  assert.equal((await imports.importText('hello there')).reason, 'not-a-broadcast');
  assert.equal((await imports.importText('fmsbcast://import?payload=%%%')).ok, false);
  assert.equal((await imports.importText(JSON.stringify(outward({ seal: null })))).reason, 'unsealed');
  assert.equal((await imports.importText(JSON.stringify(outward({ seal: { v: 1 } })))).reason, 'no-key');
  assert.equal((await imports.importText(JSON.stringify(outward({ pending: '2026-12-01T11:00:00Z' })))).reason, 'expired');
  const waiting = await imports.importText(JSON.stringify(outward({ broadcastId: 'b-later', pending: '2026-12-03T11:00:00Z' })));
  assert.equal(waiting.ok, true);
  assert.equal(waiting.entry.pendingUntil, '2026-12-03T11:00:00Z');
  const offline = createBroadcastImport({ player: playerOf(), account: accountOf({ signedIn: false }), pageHost: publicEndpoint, canPlayKind: () => true });
  const listed = await offline.importText(JSON.stringify(outward()));
  assert.equal(listed.ok, true);
  assert.deepEqual(offline.availability(listed.entry), { playable: false, reason: 'not-connected' });
});

function renderQrImageData(text, scale = 4, quiet = 4) {
  const qr = qrCode(text);
  assert.ok(qr, 'QR matrix encoded');
  const w = (qr.size + quiet * 2) * scale;
  const data = new Uint8ClampedArray(w * w * 4);
  for (let y = 0; y < w; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const mx = Math.floor(x / scale) - quiet;
      const my = Math.floor(y / scale) - quiet;
      const dark = mx >= 0 && my >= 0 && mx < qr.size && my < qr.size && qr.modules[my][mx];
      const v = dark ? 0 : 255;
      const idx = (y * w + x) * 4;
      data[idx] = v;
      data[idx + 1] = v;
      data[idx + 2] = v;
      data[idx + 3] = 255;
    }
  }
  return { data, width: w, height: w };
}

await check('scanning works via local jsQR when BarcodeDetector is absent and via BarcodeDetector when present', async () => {
  const disabled = createBroadcastImport({ player: playerOf(), account: accountOf(), scope: {}, localDecoder: null, canPlayKind: () => true });
  assert.deepEqual(await disabled.scanSupport(), { available: false, reason: 'no-barcode-detector' });
  assert.equal((await disabled.scanFrame({})).reason, 'no-barcode-detector');

  const barcode = await encodeBarcode(outward({ broadcastId: 'b-scan' }));
  const localOnly = createBroadcastImport({ player: playerOf(), account: accountOf(), scope: {}, canPlayKind: () => true });
  assert.deepEqual(await localOnly.scanSupport(), { available: true, reason: null });
  const localRead = await localOnly.scanFrame(renderQrImageData(barcode));
  assert.equal(localRead.ok, true);
  assert.equal(localRead.entry.via, 'scan');
  assert.equal(localRead.entry.id, 'b-scan');

  let codes = [];
  class BarcodeDetector {
    static async getSupportedFormats() {
      return ['qr_code'];
    }
    async detect() {
      return codes;
    }
  }
  const scanning = createBroadcastImport({ player: playerOf(), account: accountOf(), scope: { BarcodeDetector }, localDecoder: null, canPlayKind: () => true });
  assert.deepEqual(await scanning.scanSupport(), { available: true, reason: null });
  assert.equal((await scanning.scanFrame({})).reason, 'no-code');
  codes = [{ rawValue: 'something else' }, { rawValue: barcode }];
  const read = await scanning.scanFrame({});
  assert.equal(read.ok, true);
  assert.equal(read.entry.via, 'scan');
  assert.equal(read.entry.id, 'b-scan');
});

// ---- Row 25: cast ----

function receiverDevice(deviceId, receiver, roles = ['receiver']) {
  return { deviceId, deviceName: deviceId.toUpperCase(), roles, receiver };
}

function directoryOf({ broadcast = null } = {}) {
  const records = new Map([
    ['self', { deviceId: 'self', roles: ['receiver'], receiver: { modes: ['VIDEO_AUDIO'], transports: ['RELAY'] } }],
    ['tv', receiverDevice('tv', { modes: ['VIDEO_AUDIO', 'AUDIO_ONLY'], transports: ['RELAY'] })],
    ['speaker', receiverDevice('speaker', { plays: [{ mode: 'AUDIO_ONLY', transport: 'RELAY' }] })],
    ['laptop', receiverDevice('laptop', { modes: ['VIDEO_AUDIO'], transports: ['LAN'] })],
    ['phone', receiverDevice('phone', { modes: ['VIDEO_AUDIO'], transports: ['RELAY'] }, ['clipboard'])],
  ]);
  return {
    state: {
      devices: [...records.values()].map((record) => ({ deviceId: record.deviceId, deviceName: record.deviceName ?? record.deviceId, self: record.deviceId === 'self', presence: 'online' })),
    },
    deviceRecord: (deviceId) => records.get(deviceId) ?? null,
    broadcastRecord: (broadcastId) => (broadcast && broadcast.broadcastId === broadcastId ? broadcast : null),
    recipients: () => [],
    recipientOf: (deviceId) => (records.has(deviceId) ? { deviceId } : null),
    nameOf: (deviceId) => records.get(deviceId)?.deviceName ?? '',
  };
}

function fakeTimers() {
  const pending = new Map();
  let next = 1;
  return {
    pending,
    setTimeout(run, ms) {
      pending.set(next, { run, ms });
      return next++;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    fire() {
      for (const [id, item] of [...pending]) {
        pending.delete(id);
        item.run();
      }
    },
  };
}

const ownRecord = Object.freeze({
  broadcastId: 'b-cast',
  deviceId: 'other',
  mode: 'VIDEO_AUDIO',
  title: 'Garden',
  descriptor: outward({ broadcastId: 'b-cast' }),
  sealed: { from: 'other', keys: [{ to: 'self' }, { to: 'tv' }] },
});

await check('item CJ: targets are the receivers covering the mode over RELAY', async () => {
  assert.equal(coversCast({ roles: ['receiver'], receiver: { plays: [{ mode: 'AUDIO_ONLY', transport: 'relay' }] } }, 'AUDIO_ONLY'), true);
  assert.equal(coversCast({ roles: ['clipboard'], receiver: { modes: ['AUDIO_ONLY'], transports: ['RELAY'] } }, 'AUDIO_ONLY'), false);
  const cast = createBroadcastCast({ account: accountOf(), directory: directoryOf({ broadcast: ownRecord }), player: playerOf(), timers: fakeTimers() });
  assert.deepEqual(cast.targets('b-cast').map((item) => item.deviceId), ['tv']);
  assert.deepEqual(cast.availability(), { offered: true, reason: null });
  const plain = createBroadcastCast({ account: accountOf({ features: ['relay', 'sealed'] }), directory: directoryOf({ broadcast: ownRecord }), player: playerOf() });
  assert.deepEqual(plain.availability(), { offered: false, reason: 'not-offered' });
  assert.deepEqual(await plain.send('b-cast', 'tv'), { ok: false, reason: 'not-offered' });
});

await check('send posts cast, cast-result sets accepted or the reason, the guard times out', async () => {
  const account = accountOf();
  const timers = fakeTimers();
  const cast = createBroadcastCast({ account, directory: directoryOf({ broadcast: ownRecord }), player: playerOf(), timers });
  assert.deepEqual(await cast.send('b-cast', 'tv'), { ok: true });
  assert.deepEqual(account.posted.at(-1), { schemaVersion: 2, type: 'cast', broadcastId: 'b-cast', receiverDeviceId: 'tv' });
  assert.equal(cast.state.casts[0].state, 'pending');
  cast.message({ type: 'cast-result', broadcastId: 'b-cast', receiverDeviceId: 'tv', accepted: true });
  assert.equal(cast.targets('b-cast')[0].state, 'accepted');
  await cast.send('b-cast', 'tv');
  cast.message({ type: 'cast-result', broadcastId: 'b-cast', receiverDeviceId: 'tv', accepted: false, reason: 'declined' });
  assert.equal(cast.targets('b-cast')[0].state, 'declined');
  await cast.send('b-cast', 'tv');
  timers.fire();
  assert.equal(cast.targets('b-cast')[0].state, 'timeout');
  assert.deepEqual(cast.stop('b-cast', 'tv'), { ok: true });
  assert.equal(account.posted.at(-1).type, 'cast-stop');
  assert.equal(cast.targets('b-cast')[0].state, 'stopped');
});

await check('item DK: an own broadcast whose box misses the receiver is re-sealed before the cast', async () => {
  const account = accountOf();
  let updates = 0;
  const producer = {
    state: { broadcastId: 'b-own', mode: 'VIDEO_AUDIO' },
    async updateRecipients() {
      updates += 1;
      return { ok: true };
    },
  };
  const own = { ...ownRecord, broadcastId: 'b-own', deviceId: 'self', sealed: { from: 'self', keys: [{ to: 'self' }] } };
  const cast = createBroadcastCast({ account, directory: directoryOf({ broadcast: own }), player: playerOf(), producer, timers: fakeTimers() });
  assert.deepEqual(await cast.send('b-own', 'tv'), { ok: true });
  assert.equal(updates, 1);
  assert.equal(account.posted.at(-1).type, 'cast');
});

await check('an incoming offer is asked; accept answers accepted and plays the record', async () => {
  const account = accountOf();
  const player = playerOf();
  const cast = createBroadcastCast({ account, directory: directoryOf(), player, pageHost: publicEndpoint, canPlayKind: () => true, timers: fakeTimers() });
  assert.equal(cast.message({ type: 'cast-offer', broadcast: ownRecord, fromDeviceId: 'tv' }), true);
  assert.equal(cast.state.incoming.broadcastId, 'b-cast');
  assert.equal(cast.state.incoming.title, 'Garden');
  assert.equal(cast.state.incoming.fromName, 'TV');
  assert.equal(account.posted.length, 0);
  assert.deepEqual(cast.accept(), { ok: true });
  assert.deepEqual(account.posted.at(-1), { schemaVersion: 2, type: 'cast-answer', broadcastId: 'b-cast', accepted: true });
  assert.equal(cast.state.incoming, null);
  assert.equal(player.played[0].record, ownRecord);
  assert.equal(player.played[0].groupKeys, undefined);
  cast.message({ type: 'cast-stop', broadcastId: 'b-cast', receiverDeviceId: 'self' });
  assert.equal(player.stops, 1);
});

await check('decline answers declined; an offer this page cannot play is answered unsupported at once', async () => {
  const account = accountOf();
  const cast = createBroadcastCast({ account, directory: directoryOf(), player: playerOf(), pageHost: publicEndpoint, canPlayKind: () => true, timers: fakeTimers() });
  cast.message({ type: 'cast-offer', broadcast: ownRecord, fromDeviceId: 'tv' });
  assert.deepEqual(cast.decline(), { ok: true });
  assert.deepEqual(account.posted.at(-1), { schemaVersion: 2, type: 'cast-answer', broadcastId: 'b-cast', accepted: false, reason: 'declined' });
  const mute = createBroadcastCast({ account, directory: directoryOf(), player: playerOf(), pageHost: publicEndpoint, canPlayKind: () => false, timers: fakeTimers() });
  mute.message({ type: 'cast-offer', broadcast: ownRecord, fromDeviceId: 'tv' });
  assert.deepEqual(account.posted.at(-1), { schemaVersion: 2, type: 'cast-answer', broadcastId: 'b-cast', accepted: false, reason: 'unsupported' });
  assert.equal(mute.state.incoming, null);
  assert.equal(mute.state.refused.reason, 'cannot-play');
  const unsealed = { ...ownRecord, sealed: undefined };
  mute.message({ type: 'cast-offer', broadcast: unsealed, fromDeviceId: 'tv' });
  assert.equal(mute.state.refused.reason, 'unsealed');
});

// ---- Row 152: prepared broadcasts ----

function prepareOf({ account = accountOf(), clock = { now: Date.parse('2026-12-01T10:00:00Z') } } = {}) {
  const store = createPreparedStore({ indexedDB: fakeIndexedDB(), crypto: globalThis.crypto });
  return createBroadcastPrepare({ account, store, now: () => clock.now, generatePassword: () => 'generated-link-pw' });
}

await check('up to five live prepared links, the sixth is refused with limit', async () => {
  const prepare = prepareOf();
  for (let index = 0; index < maxLivePrepared; index += 1) {
    const made = await prepare.create({ mode: 'AUDIO_ONLY', sourceId: 'mic', title: `Talk ${index}` });
    assert.equal(made.ok, true);
  }
  assert.equal((await prepare.list()).length, 5);
  assert.deepEqual(await prepare.create({ mode: 'AUDIO_ONLY', sourceId: 'mic' }), { ok: false, reason: 'limit' });
  assert.deepEqual(await prepare.create({ mode: 'AUDIO_ONLY', sourceId: 'screen' }), { ok: false, reason: 'mode' });
  assert.equal(JSON.stringify(prepare.state.items).includes('generated-link-pw'), false);
});

await check('days are kept within 1..30 and until is written in RFC 3339 UTC', async () => {
  const start = Date.parse('2026-12-01T10:00:00Z');
  const prepare = prepareOf();
  const long = await prepare.create({ mode: 'VIDEO_AUDIO', sourceId: 'camera', days: 45 });
  assert.equal(Date.parse(long.until) - start, 30 * dayMs);
  const short = await prepare.create({ mode: 'VIDEO_AUDIO', sourceId: 'camera', days: 0 });
  assert.equal(Date.parse(short.until) - start, dayMs);
  const usual = await prepare.create({ mode: 'VIDEO_AUDIO', sourceId: 'camera' });
  assert.equal(usual.until, '2026-12-08T10:00:00Z');
});

await check('the hand-out is a pending descriptor with one sealed RELAY endpoint (items S, AB)', async () => {
  const prepare = prepareOf();
  const made = await prepare.create({ mode: 'VIDEO_AUDIO', sourceId: 'screen', title: 'Slides', days: 3 });
  const out = await prepare.handOff(made.broadcastId);
  assert.equal(out.ok, true);
  assert.equal(out.password, 'generated-link-pw');
  assert.equal(out.fileName, 'broadcast_1.fmsbcast');
  const fromBarcode = await decodeBarcode(out.barcodeText);
  assert.equal(fromBarcode.ok, true);
  const descriptor = fromBarcode.descriptor;
  assert.equal(descriptor.pending.until, made.until);
  assert.deepEqual(descriptor.auth, { scheme: 'password-v1', user: 'listener' });
  assert.equal(descriptor.endpoints.length, 1);
  assert.equal(descriptor.endpoints.every((endpoint) => endpoint.transport === 'RELAY'), true);
  assert.equal(descriptor.endpoints[0].url, `https://${publicEndpoint}/v2/b/${made.broadcastId}/stream`);
  assert.equal(fromBase64Url(descriptor.endpoints[0].seal.key).length, 32);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(out.fileBytes)), descriptor);
  const fromLink = await readLink(out.linkText);
  assert.deepEqual(fromLink.descriptor, descriptor);
  // The prepared link imports on another page of the same server and waits for the start.
  const imports = createBroadcastImport({ player: playerOf(), account: accountOf(), canPlayKind: () => true, now: () => Date.parse('2026-12-01T10:00:00Z') });
  const imported = await imports.importText(out.linkText);
  assert.equal(imported.ok, true);
  assert.equal(imported.entry.pendingUntil, made.until);
});

await check('no password: no auth and no password in the hand-out; not connected: refused', async () => {
  const account = accountOf();
  const prepare = prepareOf({ account });
  const made = await prepare.create({ mode: 'AUDIO_ONLY', sourceId: 'file', passwordChoice: 'none' });
  const out = await prepare.handOff(made.broadcastId);
  assert.equal(out.ok, true);
  assert.equal('password' in out, false);
  assert.equal('auth' in (await decodeBarcode(out.barcodeText)).descriptor, false);
  const own = await prepare.create({ mode: 'AUDIO_ONLY', sourceId: 'mic', passwordChoice: 'own', ownPassword: 'my own words' });
  assert.equal((await prepare.handOff(own.broadcastId)).password, 'my own words');
  assert.deepEqual(await prepare.create({ mode: 'AUDIO_ONLY', passwordChoice: 'own', ownPassword: '' }), { ok: false, reason: 'password-invalid' });
  const offline = prepareOf({ account: accountOf({ signedIn: false }) });
  const kept = await offline.create({ mode: 'AUDIO_ONLY', sourceId: 'mic' });
  assert.equal(kept.ok, true);
  assert.deepEqual(await offline.handOff(kept.broadcastId), { ok: false, reason: 'not-connected' });
});

await check('revoke drops the record; one start consumes it; a refused start keeps it; expiry removes it', async () => {
  const clock = { now: Date.parse('2026-12-01T10:00:00Z') };
  const prepare = prepareOf({ clock });
  const first = await prepare.create({ mode: 'AUDIO_ONLY', sourceId: 'mic' });
  assert.deepEqual(await prepare.revoke(first.broadcastId), { ok: true });
  assert.deepEqual(await prepare.handOff(first.broadcastId), { ok: false, reason: 'unknown' });
  const second = await prepare.create({ mode: 'AUDIO_ONLY', sourceId: 'mic', passwordChoice: 'own', ownPassword: 'pass words' });
  const starts = [];
  let answer = { ok: false, reason: 'capacity' };
  const producer = {
    async start(options) {
      starts.push(options);
      return answer;
    },
  };
  assert.deepEqual(await prepare.start({ producer, broadcastId: second.broadcastId }), { ok: false, reason: 'capacity' });
  assert.equal((await prepare.list()).length, 1);
  assert.equal(starts[0].prepared.broadcastId, second.broadcastId);
  assert.equal(starts[0].prepared.secrets.linkPassword, 'pass words');
  assert.equal(starts[0].source, 'mic');
  answer = { ok: true, broadcastId: second.broadcastId };
  assert.equal((await prepare.start({ producer, broadcastId: second.broadcastId })).ok, true);
  assert.equal((await prepare.list()).length, 0);
  const third = await prepare.create({ mode: 'AUDIO_ONLY', sourceId: 'mic', days: 1 });
  clock.now += 2 * dayMs;
  assert.deepEqual(await prepare.takeForStart(third.broadcastId), { ok: false, reason: 'expired' });
  assert.equal((await prepare.list()).length, 0);
});

console.log(`BROADCAST-HANDOFF: PASS (${checks} checks)`);
