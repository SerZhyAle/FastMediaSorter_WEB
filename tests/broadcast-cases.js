// Cases of the broadcast player (ticket FMSWEB-0016), shared by tests/broadcast.js in a browser and by a direct call
// under Node. Each case is deterministic: a scripted relay, a manual clock, and a media element and sink that keep
// only what the player reads (buffered ranges, the position, the rate). The real Media Source playback is the
// browser page's own part. No key, password, broadcast id or media byte is ever written to the results.

import { concat, toBase64Url, utf8 } from '../web/data/e2e/bytes.js';
import { seal } from '../web/data/e2e/aead.js';
import { boxContext, sealBox } from '../web/data/e2e/sealed-box.js';
import { keyIdOf, sealedContentType } from '../web/data/broadcast/relay-records.js';
import { bodyParser, Transmuxer } from '../web/data/broadcast/transmux.js';
import { authorityOf, readBroadcast } from '../web/app/broadcast-endpoint.js';
import { createBroadcastSession, createEdgeKeeper, liveWindow, pendingProbeMs, reconnectDelaysMs } from '../web/app/broadcast-player.js';

export const broadcastId = 'bC4s7-vector-0000000001';
export const publicEndpoint = 'exchange.example:22022';
export const pageHost = '192.168.1.20:22022';
export const origin = `https://${pageHost}`;

export function assert(condition, message) {
  if (!condition) throw new Error(message);
}

export function assertEqual(actual, expected, message) {
  assert(actual === expected, `${message} (got ${actual}, expected ${expected})`);
}

const u32 = (value) => Uint8Array.of((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);

function record(type, body) {
  return concat(u32(body.length + 1), Uint8Array.of(type), body);
}

// The sealed relay of DEVICE-EXCHANGE item DL around a fixture: the header chunk (ring, then the format header for
// TS), then one media record per chunk. Returns the listener's view of the body: the payloads, no chunk framing.
export async function sealFixture({ fixture, groupKey, epoch = 1, id = broadcastId, flip = -1, mediaType = fixture.info.mediaType }) {
  const epochKey = crypto.getRandomValues(new Uint8Array(32));
  const ringNonce = crypto.getRandomValues(new Uint8Array(12));
  const wrapped = await seal(groupKey, ringNonce, utf8(`relay-ring:${id}:${epoch}`), epochKey);
  const type = utf8(mediaType);
  const ring = record(0x4b, concat(u32(epoch), Uint8Array.of(type.length), type, Uint8Array.of(1), await keyIdOf(groupKey), ringNonce, wrapped));
  const parts = [ring];
  let index = 0;
  for (const chunk of fixture.info.chunks) {
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const clear = fixture.blob.subarray(chunk.off, chunk.off + chunk.len);
    const sealed = await seal(epochKey, nonce, utf8(`relay-media:${id}:${epoch}:${chunk.flag}`), clear);
    if (index === flip) sealed[sealed.length - 1] ^= 1;
    parts.push(record(0x4d, concat(u32(epoch), nonce, sealed)));
    index += 1;
  }
  return concat(...parts);
}

export async function deviceKeys(deviceId) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { deviceId, privateKey: pair.privateKey, publicKey };
}

// A directory record of 6.3 with its box (item DK), its descriptor's one sealed RELAY endpoint on publicEndpoint.
export async function broadcastRecord({ producer, self, groupKey, mode = 'AUDIO_ONLY', credentials = null, descriptor = {}, endpoint = {}, recipients = [self] }) {
  const payload = { relayKey: toBase64Url(groupKey) };
  if (credentials) payload.credentials = credentials;
  const { box } = await sealBox({ payload, context: boxContext.broadcast(broadcastId), sender: producer, recipients });
  const url = `https://${publicEndpoint}/v2/b/${broadcastId}/stream`;
  return {
    broadcastId,
    deviceId: producer.deviceId,
    title: 'Kitchen radio',
    mode,
    descriptor: {
      schemaVersion: 1,
      url,
      mode,
      isLive: true,
      endpoints: [{ transport: 'RELAY', url, mode, targetLatencyMs: 2000, seal: { v: 1 }, ...endpoint }],
      ...descriptor,
    },
    sealed: box,
  };
}

// WebCrypto answers on its own thread, in real time. The manual clock below never moves while an operation is in
// flight, so a case reads the same however fast the machine is.
const inFlight = { count: 0 };
const trackedMethods = ['decrypt', 'encrypt', 'deriveBits', 'deriveKey', 'digest', 'exportKey', 'generateKey', 'importKey'];
let tracking = false;

function trackCrypto() {
  if (tracking) return;
  tracking = true;
  const subtle = crypto.subtle;
  for (const name of trackedMethods) {
    const original = subtle[name].bind(subtle);
    subtle[name] = (...args) => {
      inFlight.count += 1;
      return original(...args).finally(() => {
        inFlight.count -= 1;
      });
    };
  }
}

// A manual clock. advance() runs due timers in order and, between steps, yields real tasks until no WebCrypto
// operation is in flight.
export function createClock(yieldTask) {
  let now = 1800000000000;
  let sequence = 0;
  const due = new Map();
  const timers = Object.freeze({
    setTimeout(run, ms) {
      sequence += 1;
      due.set(sequence, { at: now + Math.max(0, ms), run, every: 0 });
      return sequence;
    },
    clearTimeout(id) {
      due.delete(id);
    },
    setInterval(run, ms) {
      sequence += 1;
      due.set(sequence, { at: now + ms, run, every: ms });
      return sequence;
    },
    clearInterval(id) {
      due.delete(id);
    },
    now: () => now,
  });
  async function settle() {
    for (let i = 0; i < 4; i += 1) await yieldTask();
    for (let spins = 0; inFlight.count > 0 && spins < 100000; spins += 1) await yieldTask();
    for (let i = 0; i < 4; i += 1) await yieldTask();
  }
  async function advance(ms, step = 50) {
    const end = now + ms;
    await settle();
    while (now < end) {
      now = Math.min(end, now + step);
      for (const [id, timer] of [...due].sort((left, right) => left[1].at - right[1].at)) {
        if (!due.has(id) || timer.at > now) continue;
        if (timer.every) timer.at += timer.every;
        else due.delete(id);
        timer.run();
      }
      await settle();
    }
  }
  async function until(condition, limitMs, step = 50) {
    const end = now + limitMs;
    await settle();
    while (!condition() && now < end) await advance(step, step);
    return condition();
  }
  return { timers, advance, until, settle, get now() { return now; } };
}

function mergeRange(ranges, start, end) {
  const all = [...ranges, [start, end]].sort((left, right) => left[0] - right[0]);
  const out = [];
  for (const range of all) {
    const last = out[out.length - 1];
    if (last && range[0] <= last[1] + 0.1) last[1] = Math.max(last[1], range[1]);
    else out.push([range[0], range[1]]);
  }
  return out;
}

function intersect(left, right) {
  const out = [];
  for (const a of left) for (const b of right) {
    const start = Math.max(a[0], b[0]);
    const end = Math.min(a[1], b[1]);
    if (end > start) out.push([start, end]);
  }
  return out.sort((x, y) => x[0] - y[0]);
}

// The members of a media element the player reads and sets, with buffered ranges as Media Source keeps them: the
// intersection of the tracks' own ranges.
export function createFakeMedia({ refusePlay = false } = {}) {
  const listeners = new Map();
  const media = {
    currentTime: 0,
    playbackRate: 1,
    paused: true,
    muted: false,
    readyState: 4,
    plays: 0,
    tracks: new Map(),
    ranges: null,
    get buffered() {
      let list = this.ranges;
      if (!list) {
        const lists = [...this.tracks.values()].filter((item) => item.length > 0);
        list = lists.length ? lists.reduce(intersect) : [];
      }
      return { length: list.length, start: (index) => list[index][0], end: (index) => list[index][1] };
    },
    extend(track, start, end) {
      this.tracks.set(track, mergeRange(this.tracks.get(track) ?? [], start, end));
    },
    clear() {
      this.tracks.clear();
    },
    play() {
      this.plays += 1;
      if (refusePlay && this.plays === 1) {
        const error = new Error('refused');
        error.name = 'NotAllowedError';
        return Promise.reject(error);
      }
      this.paused = false;
      return Promise.resolve();
    },
    pause() {
      this.paused = true;
    },
    addEventListener(name, listener) {
      listeners.set(name, [...(listeners.get(name) ?? []), listener]);
    },
    removeEventListener(name, listener) {
      listeners.set(name, (listeners.get(name) ?? []).filter((item) => item !== listener));
    },
    dispatch(name) {
      for (const listener of listeners.get(name) ?? []) listener();
    },
    removeAttribute() {},
    load() {},
  };
  return media;
}

export function createFakeSinkFactory(media, seen) {
  return () => ({
    open: async () => {
      seen.opens += 1;
      return true;
    },
    init(track, mime) {
      seen.inits.push(mime);
      return 'ok';
    },
    append(track, bytes, start, end) {
      seen.appends += 1;
      media.extend(track, start, end);
    },
    evict() {},
    close() {
      seen.closes += 1;
      media.clear();
    },
  });
}

function abortError() {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

// A scripted relay. Each answer: { status, contentType, retryAfter, pieces: [Uint8Array], end: 'clean'|'hang'|'error' }
// or { fail: true } for a refused connection; when the script runs out, every request is refused. A body delivers
// one piece every `paceMs` of the manual clock (20 by default), as a live body arrives over time.
export function createRelay(script, clock) {
  const requests = [];
  async function fetchImpl(url, init = {}) {
    requests.push({ url, init, at: clock.now });
    const answer = script.shift() ?? { fail: true };
    if (answer.fail) throw new TypeError('Failed to fetch');
    const pieces = [...(answer.pieces ?? [])];
    let aborted = false;
    let wakeHang = null;
    init.signal?.addEventListener('abort', () => {
      aborted = true;
      wakeHang?.();
    });
    const headers = new Map([['content-type', answer.contentType ?? sealedContentType]]);
    if (answer.retryAfter !== undefined) headers.set('retry-after', String(answer.retryAfter));
    const wait = (ms) => new Promise((resolve) => {
      clock.timers.setTimeout(resolve, ms);
    });
    // end 'stall': no byte for stall.ms, then stall.burst at once, then stall.pieces at stall.paceMs, then a hang.
    let stall = answer.end === 'stall' ? answer.stall : null;
    let pace = answer.paceMs ?? 20;
    const burst = [];
    const reader = {
      async read() {
        if (aborted) throw abortError();
        if (burst.length) return { done: false, value: burst.shift() };
        if (!pieces.length && stall) {
          await wait(stall.ms);
          if (aborted) throw abortError();
          burst.push(...stall.burst);
          pieces.push(...stall.pieces);
          pace = stall.paceMs;
          stall = null;
          if (burst.length) return { done: false, value: burst.shift() };
        }
        if (pieces.length) {
          await wait(pace);
          if (aborted) throw abortError();
          return { done: false, value: pieces.shift() };
        }
        if (answer.end === 'error') throw new TypeError('network error');
        if (answer.end === 'hang' || answer.end === 'stall') {
          await new Promise((resolve) => {
            wakeHang = resolve;
          });
          throw abortError();
        }
        return { done: true, value: undefined };
      },
      cancel: async () => undefined,
    };
    return {
      status: answer.status ?? 200,
      ok: (answer.status ?? 200) >= 200 && (answer.status ?? 200) < 300,
      headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
      body: { getReader: () => reader, cancel: async () => undefined },
    };
  }
  return { fetchImpl, requests };
}

// The records of a sealed body, one Uint8Array each, as a relay would deliver them chunk by chunk.
export function recordsOf(body) {
  const out = [];
  let at = 0;
  while (at + 4 <= body.length) {
    const length = ((body[at] << 24) | (body[at + 1] << 16) | (body[at + 2] << 8) | body[at + 3]) >>> 0;
    out.push(body.subarray(at, at + 4 + length));
    at += 4 + length;
  }
  return out;
}

export function split(bytes, size) {
  const out = [];
  for (let at = 0; at < bytes.length; at += size) out.push(bytes.subarray(at, Math.min(bytes.length, at + size)));
  return out;
}

const welcomeSealed = Object.freeze({ publicEndpoint, features: ['sealed', 'clipboard'] });

// One session over the fakes. `records` maps a broadcastId to its record.
async function harness({ yieldTask, records, script, refusePlay = false, welcome = welcomeSealed, self, producer }) {
  const clock = createClock(yieldTask);
  const media = createFakeMedia({ refusePlay });
  const seen = { opens: 0, inits: [], appends: 0, closes: 0, phases: [] };
  const relay = createRelay(script, clock);
  const directory = {
    state: { phase: 'ready' },
    broadcastRecord: (id) => records.get(id) ?? null,
    trusts: (from, fromKey) => from === producer.deviceId && fromKey.length === producer.publicKey.length && fromKey.every((value, index) => value === producer.publicKey[index]),
    nameOf: () => 'Phone',
  };
  const account = { self: () => self, welcome: () => welcome };
  const scope = { MediaSource: { isTypeSupported: () => true } };
  const session = createBroadcastSession({
    media,
    directory,
    account,
    pageHost,
    origin,
    scope,
    fetchImpl: relay.fetchImpl,
    makeSink: createFakeSinkFactory(media, seen),
    timers: clock.timers,
    onChange: (state) => {
      if (seen.phases[seen.phases.length - 1] !== state.phase) seen.phases.push(state.phase);
    },
  });
  return { clock, media, seen, relay, session, directory };
}

const realTimers = Object.freeze({
  setTimeout: (run, ms) => globalThis.setTimeout(run, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id),
  setInterval: (run, ms) => globalThis.setInterval(run, ms),
  clearInterval: (id) => globalThis.clearInterval(id),
  now: () => Date.now(),
});

function realWait(ms) {
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms);
  });
}

async function realUntil(condition, limitMs) {
  const end = Date.now() + limitMs;
  while (!condition() && Date.now() < end) await realWait(25);
  return condition();
}

// The player on a real media element and Media Source, on the real clock; only the relay is scripted. The
// element is muted so a headless engine lets it play without a click.
async function playReal({ media, record, self, producer, script }) {
  const relay = createRelay(script, { timers: realTimers, get now() { return Date.now(); } });
  const phases = [];
  const session = createBroadcastSession({
    media,
    directory: { state: { phase: 'ready' }, broadcastRecord: (id) => (id === record.broadcastId ? record : null), trusts: (from) => from === producer.deviceId, nameOf: () => 'Phone' },
    account: { self: () => self, welcome: () => welcomeSealed },
    pageHost,
    origin,
    fetchImpl: relay.fetchImpl,
    onChange: (state) => {
      if (phases[phases.length - 1] !== state.phase) phases.push(state.phase);
    },
  });
  session.toggleMute();
  session.play(record.broadcastId);
  return { session, relay, phases };
}

// The delay at the playhead: how far behind the newest buffered media the position is, in seconds.
function lagOf(media) {
  const ranges = media.buffered;
  return ranges.length ? ranges.end(ranges.length - 1) - media.currentTime : Number.NaN;
}

// Cases that need a browser's own Media Source and media element; each builds its own <video>.
export async function buildPlaybackCases({ load, makeMedia }) {
  const producer = await deviceKeys('producer-phone');
  const self = await deviceKeys('this-browser');
  const groupKey = crypto.getRandomValues(new Uint8Array(32));
  const fixtures = { 'adts-mono': await load('adts-mono'), 'ts-win': await load('ts-win'), 'ts-and': await load('ts-and') };
  const paceOf = (fixture) => Math.round((fixture.info.duration * 1000) / fixture.info.chunks.length);

  // One record per chunk at the chunk's own pace, as the relay hands a live upload on.
  async function playFixture(name, mode) {
    const fixture = fixtures[name];
    const media = makeMedia();
    const record = await broadcastRecord({ producer, self, groupKey, mode });
    const records = recordsOf(await sealFixture({ fixture, groupKey }));
    const run = await playReal({ media, record, self, producer, script: [{ pieces: records, paceMs: paceOf(fixture), end: 'hang' }] });
    assert(await realUntil(() => run.session.state.phase === 'playing', 4000), `${name}: phases ${run.phases.join(',')}`);
    const at = media.currentTime;
    await realWait(1200);
    assert(media.currentTime - at > 0.6, `${name}: position moved ${(media.currentTime - at).toFixed(2)} s`);
    assert(!media.error, `${name}: media error ${media.error && media.error.code}`);
    if (mode !== 'AUDIO_ONLY') assertEqual(media.videoWidth, 320, `${name}: picture width`);
    assert(lagOf(media) < 2, `${name}: delay ${lagOf(media).toFixed(2)} s`);
    run.session.stop();
    media.remove();
  }

  return [
    ['MSE: sealed sound (ADTS, the phone shape) plays at the live edge', () => playFixture('adts-mono', 'AUDIO_ONLY')],
    ['MSE: sealed video of the FMS_Win shape plays, picture and sound', () => playFixture('ts-win', 'VIDEO_AUDIO')],
    ['MSE: sealed video of the FMS_A shape plays, picture and sound', () => playFixture('ts-and', 'VIDEO_AUDIO')],
    // The ring and 10 chunks at pace (about 1.1 s), a 1.5 s stall, then the relay skips the 13 chunks it could not
    // keep and goes on at pace. The delay is read 0.9 s after the stall: rejoined, the live buffer rebuilt.
    ['stall-adts: a stall with a skip rejoins at the live edge', async () => {
      const fixture = fixtures['adts-mono'];
      const media = makeMedia();
      const record = await broadcastRecord({ producer, self, groupKey });
      const records = recordsOf(await sealFixture({ fixture, groupKey }));
      const pace = paceOf(fixture);
      const started = Date.now();
      const run = await playReal({ media, record, self, producer, script: [{ pieces: records.slice(0, 11), paceMs: pace, end: 'stall', stall: { ms: 1500, burst: [], pieces: records.slice(24), paceMs: pace } }] });
      assert(await realUntil(() => run.session.state.phase === 'playing', 4000), `phases ${run.phases.join(',')}`);
      await realWait(Math.max(0, started + 11 * pace + 1500 + 900 - Date.now()));
      assert(lagOf(media) < 1.3, `delay after the stall ${lagOf(media).toFixed(2)} s`);
      assertEqual(run.session.state.phase, 'playing', 'phase');
      run.session.stop();
      media.remove();
    }],
    // The same stall, but the backlog of 13 chunks (about 1.5 s) arrives at once: rule 2 drops it.
    ['burst-adts: the backlog after a stall is dropped, not played', async () => {
      const fixture = fixtures['adts-mono'];
      const media = makeMedia();
      const record = await broadcastRecord({ producer, self, groupKey });
      const records = recordsOf(await sealFixture({ fixture, groupKey }));
      const pace = paceOf(fixture);
      const started = Date.now();
      const run = await playReal({ media, record, self, producer, script: [{ pieces: records.slice(0, 11), paceMs: pace, end: 'stall', stall: { ms: 1500, burst: records.slice(11, 24), pieces: records.slice(24), paceMs: pace } }] });
      assert(await realUntil(() => run.session.state.phase === 'playing', 4000), `phases ${run.phases.join(',')}`);
      await realWait(Math.max(0, started + 11 * pace + 1500 + 900 - Date.now()));
      assert(lagOf(media) < 1.3, `delay after the burst ${lagOf(media).toFixed(2)} s`);
      run.session.stop();
      media.remove();
    }],
  ];
}

// load(name) -> { info, blob } of tests/vectors/broadcast/<name>.
export async function buildCases({ load, yieldTask }) {
  trackCrypto();
  const audio = await load('adts-mono');
  const video = await load('ts-win');
  const producer = await deviceKeys('producer-phone');
  const self = await deviceKeys('this-browser');
  const groupKey = crypto.getRandomValues(new Uint8Array(32));
  const sealedAudio = await sealFixture({ fixture: audio, groupKey });
  const plain = await broadcastRecord({ producer, self, groupKey });
  const recordsOf = (...items) => new Map(items.map((item) => [item.broadcastId, item]));
  const base = (extra) => ({ yieldTask, records: recordsOf(plain), self, producer, ...extra });
  const phaseReached = (run, phase) => run.seen.phases.includes(phase);

  return [
    ['endpoint: the relay of this server on the page origin, latency 2000', async () => {
      const read = readBroadcast({ record: plain, publicEndpoint, pageHost });
      assert(read.ok, `read ${read.reason}`);
      assertEqual(read.kind, 'audio', 'kind');
      assertEqual(read.path, `/v2/b/${broadcastId}/stream`, 'path');
      assertEqual(read.targetLatencyMs, 2000, 'latency');
      assertEqual(authorityOf('Exchange.Example'), 'exchange.example:443', 'default port');
    }],
    ['endpoint: refusals - higher schema, unsealed, unknown seal, other server, tunnel only, no mode', async () => {
      const make = (descriptor) => ({ ...plain, descriptor: { ...plain.descriptor, ...descriptor } });
      const relayUrl = plain.descriptor.endpoints[0].url;
      assertEqual(readBroadcast({ record: make({ schemaVersion: 2 }), publicEndpoint, pageHost }).reason, 'format-unsupported', 'schema 2');
      assertEqual(readBroadcast({ record: make({ endpoints: [{ transport: 'RELAY', url: relayUrl }] }), publicEndpoint, pageHost }).reason, 'unsealed', 'unsealed');
      assertEqual(readBroadcast({ record: make({ endpoints: [{ transport: 'RELAY', url: relayUrl, seal: { v: 2 } }] }), publicEndpoint, pageHost }).reason, 'no-relay', 'unknown seal');
      assertEqual(readBroadcast({ record: make({ endpoints: [{ transport: 'RELAY', url: `https://other.example/v2/b/${broadcastId}/stream`, seal: { v: 1 } }] }), publicEndpoint, pageHost }).reason, 'other-server', 'other server');
      assertEqual(readBroadcast({ record: make({ endpoints: [{ transport: 'TUNNEL', url: `fmsx://${publicEndpoint}/b/${broadcastId}/rtsp`, inner: 'rtsp://192.0.2.1/', seal: { v: 1, pin: 'x' } }] }), publicEndpoint, pageHost }).reason, 'no-relay', 'tunnel');
      assertEqual(readBroadcast({ record: make({ mode: 'SCREEN_3D', endpoints: [{ transport: 'RELAY', url: relayUrl, seal: { v: 1 } }] }), publicEndpoint, pageHost }).reason, 'mode', 'mode');
    }],
    ['sealed sound plays from the page origin, no Authorization, credentials omitted; 410 ends it', async () => {
      const run = await harness(base({ script: [{ pieces: split(sealedAudio, 4096), end: 'clean' }, { status: 410 }] }));
      run.session.play(broadcastId);
      assert(await run.clock.until(() => run.session.state.phase === 'ended', 20000), `phases ${run.seen.phases.join(',')}`);
      assert(phaseReached(run, 'playing'), `never playing: ${run.seen.phases.join(',')}`);
      assertEqual(run.relay.requests[0].url, `${origin}/v2/b/${broadcastId}/stream`, 'url');
      assertEqual(run.relay.requests[0].init.credentials, 'omit', 'credentials');
      assert(!run.relay.requests[0].init.headers.Authorization, 'no Authorization');
      assert(run.seen.inits.includes('audio/mp4; codecs="mp4a.40.2"'), `inits ${run.seen.inits}`);
      assertEqual(run.relay.requests.length, 2, 'one reconnect after the clean end');
    }],
    ['sealed video of the FMS_Win shape gives an H.264 and an AAC track', async () => {
      const videoRecord = await broadcastRecord({ producer, self, groupKey, mode: 'VIDEO_AUDIO' });
      const body = await sealFixture({ fixture: video, groupKey });
      const run = await harness(base({ records: recordsOf(videoRecord), script: [{ pieces: split(body, 16384), end: 'hang' }] }));
      run.session.play(broadcastId);
      assert(await run.clock.until(() => run.session.state.phase === 'playing', 20000), `phases ${run.seen.phases.join(',')}`);
      assert(run.seen.inits.some((mime) => /^video\/mp4; codecs="avc1\./.test(mime)), `inits ${run.seen.inits}`);
      assert(run.seen.inits.includes('audio/mp4; codecs="mp4a.40.2"'), 'audio init');
      run.session.stop();
      assertEqual(run.session.state.phase, 'idle', 'stopped');
    }],
    ['401 is denied, never retried', async () => {
      const run = await harness(base({ script: [{ status: 401 }, { status: 200 }] }));
      run.session.play(broadcastId);
      assert(await run.clock.until(() => run.session.state.phase === 'denied', 5000), run.seen.phases.join(','));
      await run.clock.advance(20000, 500);
      assertEqual(run.relay.requests.length, 1, 'requests');
    }],
    ['a clean end followed by 404 is an end', async () => {
      const run = await harness(base({ script: [{ pieces: split(sealedAudio, 8192), end: 'clean' }, { status: 404 }] }));
      run.session.play(broadcastId);
      assert(await run.clock.until(() => run.session.state.phase === 'ended', 20000), run.seen.phases.join(','));
    }],
    ['a refused connection reconnects with backoff, then stays lost', async () => {
      const run = await harness(base({ script: [] }));
      run.session.play(broadcastId);
      assert(await run.clock.until(() => run.session.state.phase === 'lost', 60000, 250), run.seen.phases.join(','));
      assertEqual(run.relay.requests.length, reconnectDelaysMs.length + 1, 'attempts');
      const gaps = run.relay.requests.slice(1).map((request, index) => request.at - run.relay.requests[index].at);
      assert(gaps.every((gap, index) => gap >= reconnectDelaysMs[index]), `gaps ${gaps}`);
      assert(phaseReached(run, 'reconnecting'), 'reconnecting shown');
    }],
    ['a reset while playing reconnects at the live edge and plays again', async () => {
      const run = await harness(base({ script: [{ pieces: split(sealedAudio.subarray(0, 12000), 4000), end: 'error' }, { pieces: split(sealedAudio, 4096), end: 'hang' }] }));
      run.session.play(broadcastId);
      assert(await run.clock.until(() => run.relay.requests.length === 2 && run.session.state.phase === 'playing', 20000), run.seen.phases.join(','));
      assert(phaseReached(run, 'reconnecting'), `phases ${run.seen.phases.join(',')}`);
      run.session.stop();
    }],
    ['404 before any play waits and probes no more often than every 30 s', async () => {
      const run = await harness(base({ script: [{ status: 404 }, { status: 404 }, { status: 200 }, { pieces: split(sealedAudio, 4096), end: 'hang' }] }));
      run.session.play(broadcastId);
      assert(await run.clock.until(() => run.session.state.phase === 'waiting', 2000), run.seen.phases.join(','));
      assert(await run.clock.until(() => run.session.state.phase === 'playing', 120000, 500), run.seen.phases.join(','));
      const times = run.relay.requests.map((request) => request.at);
      assert(times[1] - times[0] >= pendingProbeMs && times[2] - times[1] >= pendingProbeMs, `times ${times.map((time) => time - times[0])}`);
      run.session.stop();
    }],
    ['a pending descriptor waits, probes only while visible, and expires at until', async () => {
      const clockStart = 1800000000000;
      const pending = await broadcastRecord({ producer, self, groupKey, descriptor: { pending: { until: new Date(clockStart + 100000).toISOString() } } });
      const run = await harness(base({ records: recordsOf(pending), script: [] }));
      run.session.setVisible(false);
      run.session.play(broadcastId);
      await run.clock.advance(70000, 500);
      assertEqual(run.relay.requests.length, 0, 'no probe while hidden');
      run.session.setVisible(true);
      assert(await run.clock.until(() => run.session.state.phase === 'expired', 60000, 500), run.seen.phases.join(','));
      assert(run.relay.requests.length >= 1, 'probed while visible');
    }],
    ['503 waits for Retry-After, at least 5 s, then plays', async () => {
      const run = await harness(base({ script: [{ status: 503, retryAfter: 1 }, { pieces: split(sealedAudio, 4096), end: 'hang' }] }));
      run.session.play(broadcastId);
      assert(await run.clock.until(() => run.session.state.phase === 'playing', 20000, 100), run.seen.phases.join(','));
      assert(run.relay.requests[1].at - run.relay.requests[0].at >= 5000, 'retry gap');
      run.session.stop();
    }],
    ['protected: credentials of the box (user, else username) go only into Authorization', async () => {
      for (const credentials of [{ user: 'own', password: 'pässword' }, { username: 'own', password: 'pässword' }]) {
        const guarded = await broadcastRecord({ producer, self, groupKey, credentials, descriptor: { auth: { scheme: 'password-v1', user: 'own' } } });
        const run = await harness(base({ records: recordsOf(guarded), script: [{ status: 401 }] }));
        run.session.play(broadcastId);
        assert(await run.clock.until(() => run.session.state.phase === 'denied', 5000), run.seen.phases.join(','));
        const expected = `Basic ${btoa(String.fromCharCode(...new TextEncoder().encode('own:pässword')))}`;
        assertEqual(run.relay.requests[0].init.headers.Authorization, expected, 'header');
        assert(!run.relay.requests[0].url.includes('own') && !run.relay.requests[0].url.includes('word'), 'no pair in the URL');
      }
    }],
    ['protected with no pair in the box asks for the password once', async () => {
      const guarded = await broadcastRecord({ producer, self, groupKey, descriptor: { auth: { scheme: 'password-v1', user: 'guest' } } });
      const run = await harness(base({ records: recordsOf(guarded), script: [{ pieces: split(sealedAudio, 4096), end: 'hang' }] }));
      run.session.play(broadcastId);
      assert(await run.clock.until(() => run.session.state.phase === 'password', 5000), run.seen.phases.join(','));
      assertEqual(run.relay.requests.length, 0, 'nothing asked of the relay before the password');
      run.session.submitPassword('typed');
      assert(await run.clock.until(() => run.session.state.phase === 'playing', 20000), run.seen.phases.join(','));
      assertEqual(run.relay.requests[0].init.headers.Authorization, `Basic ${btoa('guest:typed')}`, 'header');
      run.session.stop();
    }],
    ['a flipped tag is sealed-failed and nothing is appended after it', async () => {
      // Records 0 to 2 open; record 3 carries the flipped tag. The run appends exactly the fragments of the first
      // three chunks, counted here by the transmuxer alone, one push per chunk as the player pushes them.
      let expected = 0;
      const muxer = new Transmuxer({ emit: (segment) => { if (!segment.init) expected += 1; } });
      const parser = bodyParser(audio.info.mediaType, muxer);
      for (const chunk of audio.info.chunks.slice(0, 3)) parser.push(audio.blob.subarray(chunk.off, chunk.off + chunk.len));
      const broken = await sealFixture({ fixture: audio, groupKey, flip: 3 });
      const run = await harness(base({ script: [{ pieces: [broken], end: 'hang' }] }));
      run.session.play(broadcastId);
      assert(await run.clock.until(() => run.session.state.phase === 'sealed-failed', 10000), run.seen.phases.join(','));
      await run.clock.advance(3000);
      assert(expected > 0, 'the first three chunks give fragments');
      assertEqual(run.seen.appends, expected, 'appends: none after the failed record');
      assert(run.seen.closes >= 1, 'the media source is closed');
    }],
    ['clear bytes on a sealed endpoint are never played', async () => {
      const run = await harness(base({ script: [{ contentType: 'audio/aac', pieces: [audio.blob], end: 'hang' }] }));
      run.session.play(broadcastId);
      assert(await run.clock.until(() => run.session.state.phase === 'sealed-failed', 5000), run.seen.phases.join(','));
      assertEqual(run.seen.appends, 0, 'appends');
    }],
    ['a box that does not address this device is sealed-failed', async () => {
      const other = await deviceKeys('another-device');
      const notMine = await broadcastRecord({ producer, self, groupKey, recipients: [other] });
      const run = await harness(base({ records: recordsOf(notMine), script: [{ pieces: [sealedAudio], end: 'hang' }] }));
      run.session.play(broadcastId);
      assert(await run.clock.until(() => run.session.state.phase === 'sealed-failed', 5000), run.seen.phases.join(','));
      assertEqual(run.relay.requests.length, 0, 'no listen without keys');
    }],
    ['a media record of an unknown epoch reconnects once; twice is sealed-failed', async () => {
      const ring = sealedAudio.subarray(0, 5 + new DataView(sealedAudio.buffer, sealedAudio.byteOffset).getUint32(0) - 1);
      const media = sealedAudio.subarray(ring.length);
      const strange = await sealFixture({ fixture: audio, groupKey, epoch: 7 });
      const strangeMedia = strange.subarray(ring.length);
      const once = await harness(base({ script: [{ pieces: [ring, strangeMedia], end: 'hang' }, { pieces: [ring, media], end: 'hang' }] }));
      once.session.play(broadcastId);
      assert(await once.clock.until(() => once.session.state.phase === 'playing', 20000), once.seen.phases.join(','));
      assertEqual(once.relay.requests.length, 2, 'one reconnect');
      once.session.stop();
      const twice = await harness(base({ script: [{ pieces: [strangeMedia], end: 'hang' }, { pieces: [strangeMedia], end: 'hang' }] }));
      twice.session.play(broadcastId);
      assert(await twice.clock.until(() => twice.session.state.phase === 'sealed-failed', 20000), twice.seen.phases.join(','));
    }],
    ['a second media type inside one sealed connection starts a new pipeline', async () => {
      const videoRecord = await broadcastRecord({ producer, self, groupKey, mode: 'VIDEO_AUDIO' });
      const second = await sealFixture({ fixture: video, groupKey, epoch: 2 });
      const run = await harness(base({ records: recordsOf(videoRecord), script: [{ pieces: [sealedAudio, second], end: 'hang' }, { pieces: [second], end: 'hang' }] }));
      run.session.play(broadcastId);
      assert(await run.clock.until(() => run.seen.inits.some((mime) => mime.startsWith('video/')), 20000), `inits ${run.seen.inits}`);
      assert(run.seen.opens >= 2, `opens ${run.seen.opens}`);
      run.session.stop();
    }],
    ['the directory removal of a playing broadcast ends it when the stream stops, not before', async () => {
      const records = recordsOf(plain);
      const run = await harness(base({ records, script: [{ pieces: split(sealedAudio, 4096), end: 'error' }, { pieces: [sealedAudio], end: 'hang' }] }));
      run.session.play(broadcastId);
      assert(await run.clock.until(() => run.seen.appends > 0, 20000), 'media');
      records.delete(broadcastId);
      run.session.directoryChanged();
      assert(run.session.state.phase !== 'ended', 'still playing while it delivers');
      assert(await run.clock.until(() => run.session.state.phase === 'ended', 20000), run.seen.phases.join(','));
      assertEqual(run.relay.requests.length, 1, 'no reconnect after the removal');
    }],
    ['a closed control stream removes nothing', async () => {
      const records = recordsOf(plain);
      const run = await harness(base({ records, script: [{ pieces: [sealedAudio], end: 'hang' }] }));
      run.directory.state.phase = 'idle';
      run.session.play(broadcastId);
      assert(await run.clock.until(() => run.session.state.phase === 'playing', 20000), run.seen.phases.join(','));
      records.delete(broadcastId);
      run.session.directoryChanged();
      run.directory.state.phase = 'ready';
      await run.clock.advance(1000);
      assertEqual(run.session.state.phase, 'playing', 'phase');
      run.session.stop();
    }],
    ['no byte for 8 s is a lost connection', async () => {
      const run = await harness(base({ script: [{ pieces: [sealedAudio], end: 'hang' }, { pieces: [sealedAudio], end: 'hang' }] }));
      run.session.play(broadcastId);
      assert(await run.clock.until(() => run.relay.requests.length === 2, 20000, 250), `requests ${run.relay.requests.length}`);
      assert(run.relay.requests[1].at - run.relay.requests[0].at >= 8000, 'watchdog');
      run.session.stop();
    }],
    ['a browser that holds sound back shows Start sound', async () => {
      const run = await harness(base({ refusePlay: true, script: [{ pieces: [sealedAudio], end: 'hang' }] }));
      run.session.play(broadcastId);
      assert(await run.clock.until(() => run.session.state.soundBlocked, 5000), 'blocked');
      const before = run.media.plays;
      run.session.startSound();
      await run.clock.advance(500);
      assert(run.media.plays > before && !run.session.state.soundBlocked, 'start sound');
      run.session.stop();
    }],
    ['availability: server without sealed, other server, schema 2, cannot play', async () => {
      const runNoE2e = await harness(base({ welcome: { publicEndpoint, features: ['clipboard'] }, script: [] }));
      assertEqual(runNoE2e.session.availability(broadcastId).reason, 'server-no-e2e', 'no e2e');
      const newer = { ...plain, descriptor: { ...plain.descriptor, schemaVersion: 2 } };
      const runNewer = await harness(base({ records: recordsOf(newer), script: [] }));
      assertEqual(runNewer.session.availability(broadcastId).reason, 'format-unsupported', 'newer');
      runNewer.session.play(broadcastId);
      await runNewer.clock.settle();
      assertEqual(runNewer.session.state.phase, 'format-unsupported', 'nothing plays');
      assertEqual(runNewer.relay.requests.length, 0, 'no request');
      const run = await harness(base({ script: [] }));
      assert(run.session.availability(broadcastId).playable, 'playable');
    }],
    ['edge: first sound at 0.25 s buffered, delay held, drift nudged', async () => {
      const media = createFakeMedia();
      media.ranges = [[0, 0.2]];
      const keeper = createEdgeKeeper({ media, window: liveWindow(2000), requestPlay: () => media.play() });
      assertEqual(keeper.tick(), 'buffering', 'too little');
      media.ranges = [[0, 0.3]];
      assertEqual(keeper.tick(), 'started', 'start');
      assert(!media.paused && media.currentTime === 0, 'position');
      media.currentTime = 1;
      media.ranges = [[0, 2.0]];
      keeper.tick();
      assertEqual(media.playbackRate, 1.05, 'drift nudge at lag 1.0');
      media.currentTime = 1.7;
      keeper.tick();
      assertEqual(media.playbackRate, 1, 'back to 1 under the live buffer');
    }],
    ['edge: stall then skip rebuilds the buffer before playing the newest range', async () => {
      const media = createFakeMedia();
      media.ranges = [[0, 0.3]];
      const keeper = createEdgeKeeper({ media, window: liveWindow(2000), requestPlay: () => media.play() });
      keeper.tick();
      media.currentTime = 6;
      media.ranges = [[0, 6.05], [10, 10.2]];
      assertEqual(keeper.tick(), 'holding', 'short newest range');
      assert(media.paused, 'held');
      media.ranges = [[0, 6.05], [10, 10.6]];
      assertEqual(keeper.tick(), 'rejoined', 'rejoin');
      assert(Math.abs(media.currentTime - 10.1) < 1e-9 && !media.paused, `position ${media.currentTime}`);
      assertEqual(keeper.counters.rejoins, 1, 'rejoins');
    }],
    ['edge: a burst after an underrun is dropped, a thin buffer is rebuilt first', async () => {
      const media = createFakeMedia();
      media.ranges = [[0, 0.3]];
      const keeper = createEdgeKeeper({ media, window: liveWindow(2000), requestPlay: () => media.play() });
      keeper.tick();
      media.currentTime = 3;
      media.ranges = [[0, 3.02]];
      keeper.underrun();
      assertEqual(keeper.tick(), 'holding', 'thin buffer after underrun');
      media.ranges = [[0, 3.55]];
      assertEqual(keeper.tick(), 'resumed', 'rebuilt');
      assert(!media.paused && media.currentTime === 3, 'no seek for a rebuilt buffer');
      keeper.underrun();
      media.ranges = [[0, 4.6]];
      assertEqual(keeper.tick(), 'rejoined', 'burst');
      assert(Math.abs(media.currentTime - 4.1) < 1e-9, `burst dropped to ${media.currentTime}`);
      media.currentTime = 4.2;
      media.ranges = [[0, 6.5]];
      assertEqual(keeper.tick(), 'rejoined', 'lag above targetLatencyMs');
    }],
  ];
}
