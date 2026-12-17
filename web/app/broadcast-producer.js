import { broadcastEndEnvelope, broadcastStartEnvelope, broadcastUpdateEnvelope, uploadEnvelope } from '../data/account-stream.js';
import { concat, fromBase64Url, toBase64Url, utf8 } from '../data/e2e/bytes.js';
import { boxContext, maxRecipients, sealBox } from '../data/e2e/sealed-box.js';
import { encodeBarcode, fileExtension, fileMime, linkText } from '../data/broadcast/descriptor-codec.js';
import {
  contentTypes,
  createEncoderPipeline as encoderPipeline,
  encoderSupport as encoderGaps,
  keyframeHintMinIntervalMs,
  keyframeIntervalMs,
  openCapture as captureMedia,
  sourceModes,
  sourceSupport as sourceGaps,
  sources,
} from '../data/broadcast/encoders.js';
import { linkUser, newOwnPassword, ownUser, validLinkPassword, verifiersFor } from '../data/broadcast/link-verifier.js';
import { groupKeyLength, sealedContentType } from '../data/broadcast/relay-records.js';
import { createRelayWriter, endChunk } from '../data/broadcast/relay-writer.js';
import { createTsMuxer } from '../data/broadcast/ts-mux.js';
import { randomPassword } from '../data/random-password.js';
import { log } from '../data/log.js';
import { maxRecordBytes } from './directory.js';

// This browser as a broadcaster through the sealed relay (DEVICE-EXCHANGE item GX; DT, DU, DK, DL, DV,
// DX; LIVE-BROADCAST item AB). Start order is strict: capture and encoder ready, `broadcast-start`,
// `broadcast-started`, the data stream, `upload`, `upload-accepted`, the header chunk, then media. Any
// refusal leaves no local broadcast and a reason id in `state.failure`.
//
// Never in `state`, never logged: a group key, a password, a verifier. A log line names at most the
// first 8 characters of a broadcastId. The ring holds two group keys: the own-devices `relayKey` (sealed
// box of the directory record) and the outward link key (the hand-out descriptor).

const relayLatencyMs = 2000;
const answerWaitMs = 15000;
// Coalescing by media time: ADTS chunks of about 250 ms, MPEG-TS cut at each key frame and after 500 ms.
const adtsChunkUs = 250000;
const tsChunkUs = 500000;
// Encoded units that arrive before `upload-accepted`: from the latest key frame (TS) or the last second (ADTS).
const heldUs = 1000000;
const maxHeldUnits = 600;
const maxTitle = 128;

function short(broadcastId) {
  return String(broadcastId ?? '').slice(0, 8);
}

function idleValues() {
  return { phase: 'idle', failure: null, broadcastId: null, mode: null, sourceId: null, passwordChoice: null, serverName: '' };
}

// emit(bytes, joinable) receives the clear media of one chunk.
function makeChunker(muxer, emit) {
  let parts = [];
  let firstUs = null;
  let joinable = false;
  let keySeen = false;

  function flush() {
    if (parts.length > 0) emit(parts.length === 1 ? parts[0] : concat(...parts), joinable);
    parts = [];
    firstUs = null;
    joinable = false;
  }

  return Object.freeze({
    push(unit) {
      if (!muxer) {
        if (firstUs !== null && unit.ptsUs - firstUs >= adtsChunkUs) flush();
        if (firstUs === null) {
          firstUs = unit.ptsUs;
          joinable = true;
        }
        parts.push(unit.bytes);
        return;
      }
      if (unit.track === 'video' && unit.isKey) {
        flush();
        keySeen = true;
        joinable = true;
        firstUs = unit.ptsUs;
      }
      if (!keySeen) return;
      if (firstUs !== null && unit.ptsUs - firstUs >= tsChunkUs) flush();
      if (firstUs === null) firstUs = unit.ptsUs;
      parts.push(unit.track === 'video' ? muxer.video(unit.bytes, unit.ptsUs, unit.isKey) : muxer.audio(unit.bytes, unit.ptsUs));
    },
    flush,
  });
}

// account: the control object of account-session.js. directory: recipients(). The data modules are
// injected so a test can stand in for them; makeVerifiers exists for tests (fewer PBKDF2 iterations).
export function createBroadcastProducer({
  account,
  directory,
  pageHost = '',
  makeWriter = createRelayWriter,
  makeMuxer = createTsMuxer,
  openCapture = captureMedia,
  createEncoderPipeline = encoderPipeline,
  encoderSupport = encoderGaps,
  sourceSupport = sourceGaps,
  makeVerifiers = verifiersFor,
  randomBytes = (length) => crypto.getRandomValues(new Uint8Array(length)),
  generatePassword = () => randomPassword(20),
  timers = {},
  onChange = () => {},
}) {
  const startTimer = timers.start ?? ((run, ms) => setTimeout(run, ms));
  const stopTimer = timers.stop ?? ((timer) => clearTimeout(timer));
  const clockNow = timers.now ?? (() => Date.now());
  const state = idleValues();
  let current = null;

  function set(values) {
    Object.assign(state, values);
    onChange(state);
  }

  function withDeadline(promise, ms) {
    let timer = null;
    const expiry = new Promise((resolve) => {
      timer = startTimer(() => resolve(null), ms);
    });
    return Promise.race([promise, expiry]).finally(() => stopTimer(timer));
  }

  // GX item 2: the signed-in member entry, `relay` and `sealed` in welcome.features. Null when met.
  function accountGap() {
    const welcome = account.welcome();
    if (!welcome || !account.self()) return 'not-signed-in';
    if (account.accountKind() !== 'member') return 'guest-account';
    if (!welcome.features.includes('sealed')) return 'server-no-e2e';
    if (!welcome.features.includes('relay') || !(welcome.publicEndpoint || pageHost)) return 'no-relay';
    return null;
  }

  async function encoderGapsNow() {
    try {
      return (await encoderSupport()) ?? {};
    } catch (error) {
      log.warn(`broadcast encoders unknown (${error && error.name})`);
      return {};
    }
  }

  function sourceGapsNow() {
    try {
      return sourceSupport() ?? {};
    } catch (error) {
      log.warn(`broadcast sources unknown (${error && error.name})`);
      return {};
    }
  }

  // Per source and mode: { available, reason }; a missing prerequisite of the account comes first.
  async function availability() {
    const gap = accountGap();
    const encoders = await encoderGapsNow();
    const capturing = sourceGapsNow();
    const result = { ok: gap === null, reason: gap, sources: {} };
    for (const source of sources) {
      const sourceGap = capturing[source]?.available === true ? null : (capturing[source]?.reason ?? 'unavailable');
      const modesOf = {};
      for (const mode of sourceModes[source]) {
        const encoderGap = encoders[mode]?.available === true ? null : (encoders[mode]?.reason ?? 'no-webcodecs');
        const reason = gap ?? sourceGap ?? encoderGap;
        modesOf[mode] = Object.freeze({ available: reason === null, reason });
      }
      result.sources[source] = Object.freeze({ available: gap === null && sourceGap === null, reason: gap ?? sourceGap, modes: Object.freeze(modesOf) });
    }
    return Object.freeze(result);
  }

  function recipientsOf(self) {
    const list = (directory?.recipients?.() ?? []).filter((item) => item.deviceId !== self.deviceId);
    return [{ deviceId: self.deviceId, publicKey: self.publicKey }, ...list].slice(0, maxRecipients);
  }

  function descriptorOf(run, seal) {
    const url = `https://${run.endpoint}/v2/b/${encodeURIComponent(run.broadcastId)}/stream`;
    const descriptor = { schemaVersion: 1, mode: run.mode };
    if (run.title) descriptor.title = run.title;
    Object.assign(descriptor, { url, isLive: true, targetLatencyMs: relayLatencyMs, keyframeIntervalMs, sourceId: run.sourceId });
    if (run.linkPassword !== null) descriptor.auth = { scheme: 'password-v1', user: linkUser };
    descriptor.endpoints = [{ transport: 'RELAY', url, mode: run.mode, seal, targetLatencyMs: relayLatencyMs, keyframeIntervalMs }];
    return descriptor;
  }

  // The directory record (DK) and the listener verifiers (BF, DV): `[]` exactly when there is no password.
  async function recordOf(run) {
    const self = account.self();
    if (!self) throw new TypeError('no device keys');
    const protectedByPassword = run.linkPassword !== null;
    const payload = { relayKey: toBase64Url(run.relayKey) };
    if (protectedByPassword) payload.credentials = { user: ownUser, password: run.pairPassword };
    const { box } = await sealBox({ payload, context: boxContext.broadcast(run.broadcastId), sender: self, recipients: recipientsOf(self) });
    const record = { broadcastId: run.broadcastId, mode: run.mode };
    if (run.title) record.title = run.title;
    record.descriptor = descriptorOf(run, { v: 1 });
    record.sealed = box;
    if (utf8(JSON.stringify(record)).length > maxRecordBytes) throw new RangeError('a broadcast record is at most 16 KiB');
    const verifiers = await makeVerifiers(protectedByPassword ? { linkPassword: run.linkPassword, ownPassword: run.pairPassword } : {});
    return { record, verifiers };
  }

  function stopMedia(run) {
    const { pipeline, capture } = run;
    run.pipeline = null;
    run.capture = null;
    run.held = [];
    if (pipeline) Promise.resolve(pipeline.stop()).catch((error) => log.warn(`broadcast encoder stop failed (${error && error.name})`));
    capture?.stop();
  }

  // DX: `broadcast-end` first on the control stream, then the zero-length chunk and the empty message
  // on the upload stream; no answer is awaited. A stream that is gone is skipped.
  function halt(run) {
    if (current === run) current = null;
    run.state = 'ended';
    stopMedia(run);
    if (run.announced) account.post(broadcastEndEnvelope({ broadcastId: run.broadcastId }));
    const data = run.data;
    if (data && run.accepted && !run.lost) {
      run.queue = run.queue
        .then(() => data.writeBytes(endChunk()))
        .then(() => data.endBytes())
        .catch((error) => log.warn(`broadcast end not written (${error && error.name})`));
    } else if (data) {
      data.close();
    }
    return run.queue;
  }

  function fail(run, reason) {
    if (run !== current) return { ok: false, reason: run.failure ?? 'cancelled' };
    run.failure = reason;
    halt(run);
    log.info(`broadcast ${short(run.broadcastId)}: not on the server (${reason})`);
    set({ ...idleValues(), phase: 'failed', failure: reason, mode: run.mode, sourceId: run.sourceId, passwordChoice: run.passwordChoice, serverName: run.endpoint });
    return { ok: false, reason };
  }

  function lost(run) {
    run.lost = true;
    if (run === current) fail(run, 'upload-ended');
  }

  function enqueue(run, work) {
    run.queue = run.queue
      .then(async () => {
        if (run.lost) return;
        if ((await work()) === false) lost(run);
      })
      .catch((error) => {
        log.warn(`broadcast upload write failed (${error && error.name})`);
        lost(run);
      });
  }

  function hold(run, unit) {
    if (run.muxer === undefined ? contentTypes[run.mode] === 'video/mp2t' : run.muxer) {
      if (unit.track === 'video' && unit.isKey) run.held = [unit];
      else if (run.held.length > 0 && run.held.length < maxHeldUnits) run.held.push(unit);
      return;
    }
    run.held.push(unit);
    while (run.held.length > 1 && unit.ptsUs - run.held[0].ptsUs > heldUs) run.held.shift();
  }

  function take(run, unit) {
    if (run.state === 'held') hold(run, unit);
    else if (run.state === 'live') run.chunker.push(unit);
  }

  function pipelineFailed(run, reason) {
    if (run !== current) return;
    if (reason === 'source-ended' && run.state === 'live') {
      stop().catch((error) => log.warn(`broadcast stop failed (${error && error.name})`));
      return;
    }
    fail(run, reason);
  }

  function linkPasswordOf(choice, typed) {
    if (choice === 'none') return { ok: true, value: null };
    if (choice === 'generated') return { ok: true, value: generatePassword() };
    if (choice === 'own' && validLinkPassword(typed)) return { ok: true, value: typed };
    return { ok: false };
  }

  async function start({ source, mode, file = null, title = '', passwordChoice = 'generated', ownPassword = '', prepared = null } = {}) {
    if (current) return { ok: false, reason: 'busy' };
    const gap = accountGap() ?? (sourceModes[source]?.includes(mode) ? null : 'mode');
    const choice = prepared?.passwordChoice ?? passwordChoice;
    const password = prepared
      ? { ok: true, value: typeof prepared.secrets?.linkPassword === 'string' ? prepared.secrets.linkPassword : null }
      : linkPasswordOf(choice, ownPassword);
    const refusal = gap ?? (password.ok ? null : 'password-invalid');
    if (refusal) {
      set({ ...idleValues(), phase: 'failed', failure: refusal });
      return { ok: false, reason: refusal };
    }
    const welcome = account.welcome();
    const run = {
      state: 'opening',
      mode,
      sourceId: source,
      title: String(title ?? '').trim().slice(0, maxTitle),
      passwordChoice: choice,
      endpoint: welcome.publicEndpoint || pageHost,
      broadcastId: prepared?.broadcastId ?? toBase64Url(randomBytes(16)),
      relayKey: randomBytes(groupKeyLength),
      linkKey: prepared ? fromBase64Url(prepared.secrets.linkKey) : randomBytes(groupKeyLength),
      pairPassword: prepared?.secrets?.ownPassword ?? newOwnPassword(),
      linkPassword: password.value,
      held: [],
      queue: Promise.resolve(),
      announced: false,
      accepted: false,
      lost: false,
      lastKeyframeHintMs: -Infinity,
      failure: null,
      capture: null,
      pipeline: null,
      data: null,
      muxer: undefined,
    };
    current = run;
    set({ ...idleValues(), phase: 'announcing', mode, sourceId: source, passwordChoice: choice, serverName: run.endpoint });

    const support = (await encoderGapsNow())[mode];
    if (run !== current) return { ok: false, reason: 'cancelled' };
    if (support?.available !== true) return fail(run, support?.reason ?? 'no-webcodecs');
    const capture = await openCapture({ source, mode, file });
    if (run !== current) {
      if (capture?.ok) capture.stop();
      return { ok: false, reason: run.failure ?? 'cancelled' };
    }
    if (!capture?.ok) return fail(run, capture?.reason ?? 'unavailable');
    run.capture = capture;
    run.state = 'held';
    run.pipeline = createEncoderPipeline({
      stream: capture.stream,
      mode,
      onVideo: (bytes, ptsUs, isKey) => take(run, { track: 'video', bytes, ptsUs, isKey: Boolean(isKey) }),
      onAudio: (bytes, ptsUs) => take(run, { track: 'audio', bytes, ptsUs, isKey: false }),
      onError: (reason) => pipelineFailed(run, reason),
    });
    const ready = await run.pipeline.start();
    if (run !== current) return { ok: false, reason: run.failure ?? 'cancelled' };
    if (!ready?.ok) return fail(run, ready?.reason ?? 'encoder');

    let made;
    try {
      made = await recordOf(run);
    } catch (error) {
      log.warn(`broadcast record not made (${error && error.name})`);
      return fail(run, 'record');
    }
    if (run !== current) return { ok: false, reason: run.failure ?? 'cancelled' };
    const startMembers = { broadcast: made.record, verifiers: made.verifiers };
    if (mode !== 'AUDIO_ONLY') startMembers.keyframeHint = true;
    const answer = await account.request(broadcastStartEnvelope(startMembers), 'broadcast-started');
    if (run !== current) {
      if (answer?.kind === 'answer') account.post(broadcastEndEnvelope({ broadcastId: run.broadcastId }));
      return { ok: false, reason: run.failure ?? 'cancelled' };
    }
    if (!answer) return fail(run, 'unreachable');
    if (answer.kind === 'refused') return fail(run, answer.reason || 'refused');
    run.announced = true;
    set({ phase: 'uploading', broadcastId: run.broadcastId });

    const opened = await account.openDataStream();
    if (run !== current) {
      opened?.stream?.close();
      return { ok: false, reason: run.failure ?? 'cancelled' };
    }
    if (opened?.kind !== 'welcome') return fail(run, opened?.kind === 'refused' ? (opened.reason || 'refused') : 'unreachable');
    run.data = opened.stream;
    run.data.sendFrame(uploadEnvelope({ broadcastId: run.broadcastId, contentType: sealedContentType }));
    const reply = await withDeadline(run.data.readFrame(), answerWaitMs);
    if (run !== current) return { ok: false, reason: run.failure ?? 'cancelled' };
    if (reply?.kind !== 'frame' || reply.message.type !== 'upload-accepted') {
      const reason = reply?.kind === 'frame' && reply.message.type === 'refused' ? (String(reply.message.reason ?? '') || 'refused') : 'unanswered';
      return fail(run, reason);
    }
    run.accepted = true;
    run.writer = makeWriter({ broadcastId: run.broadcastId, groupKeys: [run.relayKey, run.linkKey], mediaType: contentTypes[mode] });
    run.muxer = contentTypes[mode] === 'video/mp2t' ? makeMuxer({ video: true, audio: mode === 'VIDEO_AUDIO' }) : null;
    run.chunker = makeChunker(run.muxer, (bytes, joinable) => enqueue(run, async () => run.data.writeBytes(await run.writer.mediaChunk(bytes, { joinable }))));
    const headerMedia = run.muxer ? run.muxer.header() : null;
    enqueue(run, async () => run.data.writeBytes(await run.writer.headerChunk(headerMedia)));
    const held = run.held;
    run.held = [];
    run.state = 'live';
    for (const unit of held) run.chunker.push(unit);
    set({ phase: 'on-server' });
    log.info(`broadcast ${short(run.broadcastId)}: on the server`);
    return { ok: true, broadcastId: run.broadcastId };
  }

  async function stop() {
    const run = current;
    if (!run) return;
    set({ phase: 'stopping' });
    await halt(run);
    log.info(`broadcast ${short(run.broadcastId)}: ended`);
    set(idleValues());
  }

  // pagehide: the same DX writes, best effort and without waiting (GX item 5).
  function leave() {
    const run = current;
    if (!run) return;
    current = null;
    run.state = 'ended';
    stopMedia(run);
    if (run.announced) account.post(broadcastEndEnvelope({ broadcastId: run.broadcastId }));
    if (run.data && run.accepted && !run.lost) {
      run.data.writeBytes(endChunk()).catch((error) => log.warn(`broadcast end not written (${error && error.name})`));
      run.data.endBytes();
    }
    set(idleValues());
  }

  // F153, BF, DV: new verifiers replace the list at the relay at once; the record carries a new box.
  async function changePassword({ choice, ownPassword = '' } = {}) {
    const run = current;
    if (!run || !run.announced) return { ok: false, reason: 'not-broadcasting' };
    const password = linkPasswordOf(choice, ownPassword);
    if (!password.ok) return { ok: false, reason: 'password-invalid' };
    const previous = { linkPassword: run.linkPassword, passwordChoice: run.passwordChoice };
    run.linkPassword = password.value;
    run.passwordChoice = choice;
    let made;
    try {
      made = await recordOf(run);
    } catch (error) {
      log.warn(`broadcast record not made (${error && error.name})`);
      Object.assign(run, previous);
      return { ok: false, reason: 'record' };
    }
    if (run !== current) return { ok: false, reason: 'cancelled' };
    if (!account.post(broadcastUpdateEnvelope({ broadcast: made.record, verifiers: made.verifiers }))) {
      Object.assign(run, previous);
      return { ok: false, reason: 'unreachable' };
    }
    set({ passwordChoice: choice });
    return { ok: true };
  }

  // DK before a cast: the record carries a box sealed for the directory's recipients now (a device that
  // gained a trusted key since the start is addressed); the passwords stay, the verifiers get fresh salts.
  async function updateRecipients() {
    const run = current;
    if (!run || !run.announced) return { ok: false, reason: 'not-broadcasting' };
    let made;
    try {
      made = await recordOf(run);
    } catch (error) {
      log.warn(`broadcast record not made (${error && error.name})`);
      return { ok: false, reason: 'record' };
    }
    if (run !== current) return { ok: false, reason: 'cancelled' };
    if (!account.post(broadcastUpdateEnvelope({ broadcast: made.record, verifiers: made.verifiers }))) return { ok: false, reason: 'unreachable' };
    return { ok: true };
  }

  // LIVE-BROADCAST item AB: the one sealed RELAY endpoint with the outward group key; no tunnelPin.
  function outwardDescriptor() {
    const run = current;
    if (!run || !run.announced) return null;
    return descriptorOf(run, { v: 1, key: toBase64Url(run.linkKey) });
  }

  // The barcode text, the link and the `.fmsbcast` file of the outward descriptor (LIVE-BROADCAST 11.4).
  async function handOff({ number = 1 } = {}) {
    const descriptor = outwardDescriptor();
    if (!descriptor) return null;
    const barcode = await encodeBarcode(descriptor);
    return Object.freeze({
      barcode,
      link: linkText(barcode),
      file: Object.freeze({ name: `broadcast_${number}${fileExtension}`, type: fileMime, bytes: utf8(JSON.stringify(descriptor)) }),
    });
  }

  // LIVE-BROADCAST 1.11 item AC / DEVICE-EXCHANGE 1.34 item HR: best-effort keyframe hint from relay.
  function message(frame) {
    const run = current;
    if (!frame || frame.type !== 'broadcast-keyframe-hint' || !run || run.state !== 'live' || !run.accepted || run.mode === 'AUDIO_ONLY') {
      return false;
    }
    if (typeof frame.broadcastId !== 'string' || frame.broadcastId !== run.broadcastId) return false;
    if (typeof run.pipeline?.requestKeyframe !== 'function') return false;
    const nowMs = clockNow();
    if (nowMs - run.lastKeyframeHintMs < keyframeHintMinIntervalMs) return false;
    run.lastKeyframeHintMs = nowMs;
    return Boolean(run.pipeline.requestKeyframe());
  }

  return Object.freeze({
    state,
    availability,
    start,
    stop,
    leave,
    changePassword,
    updateRecipients,
    outwardDescriptor,
    handOff,
    message,
    // The link password the person passes on with the link; null with no password.
    linkPassword() {
      return current?.linkPassword ?? null;
    },
    // Resolves when every chunk written so far left through writeBytes.
    flushed() {
      return current?.queue ?? Promise.resolve();
    },
  });
}
