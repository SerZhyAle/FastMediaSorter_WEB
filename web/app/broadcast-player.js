import { bodyParser, Transmuxer } from '../data/broadcast/transmux.js';
import { createRelayReader, RelayRefusal, sealedContentType } from '../data/broadcast/relay-records.js';
import { listen, probe } from '../data/broadcast/relay-listen.js';
import { canPlay, createMediaSink } from '../data/broadcast/media-sink.js';
import { log } from '../data/log.js';
import { basicAuthorization, openBroadcastKeys, readBroadcast } from './broadcast-endpoint.js';

// The broadcast player of the exchange screen (feature matrix rows 22-23): one broadcast of the account
// at a time, read from the relay of this page's own server, opened in the page and played at the live
// edge (LIVE-BROADCAST section 1 rules 1-4, 8-10; items M, S, T, U, Y; DEVICE-EXCHANGE 7.6, items DL,
// FN, FO). The controller reads and sets only the documented members of the media element, so a plain
// object with the same members drives it in a test. Nothing here logs a broadcast id, a URL carrying
// one, a key, a password or a byte of the media.

// The states a view words. Terminal ones wait for the person's Reconnect or Stop.
export const terminalPhases = Object.freeze(['ended', 'lost', 'denied', 'sealed-failed', 'format-unsupported', 'cannot-play', 'expired', 'server-no-e2e']);
export const pendingProbeMs = 30000;
export const reconnectDelaysMs = Object.freeze([500, 1000, 2000, 4000, 8000, 8000]);
const watchdogMs = 8000;
const edgeTickMs = 200;
const evictBehindS = 4;
const waitRetryMinMs = 5000;

// The live buffer from the endpoint's targetLatencyMs (rule 4, item L), bounded by S0015's measurement.
export function liveWindow(targetLatencyMs) {
  const bufferS = Math.min(1.5, Math.max(0.35, targetLatencyMs / 4000));
  return Object.freeze({ bufferS, softLagS: bufferS + 0.3, hardLagS: Math.max(bufferS + 0.8, targetLatencyMs / 1000) });
}

const defaultTimers = Object.freeze({
  setTimeout: (run, ms) => globalThis.setTimeout(run, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id),
  setInterval: (run, ms) => globalThis.setInterval(run, ms),
  clearInterval: (id) => globalThis.clearInterval(id),
  now: () => Date.now(),
});

// The live-edge rules over one media element: the first sound or picture as soon as a little is
// buffered, the delay kept near the live buffer, a stall or a skip rejoined at the live edge, and after
// an underrun the buffer rebuilt before play goes on (S0015 note section 8). Returns what happened.
export function createEdgeKeeper({ media, window, requestPlay }) {
  let started = false;
  let underrun = false;
  let holding = false;
  const counters = { rejoins: 0, nudges: 0, holds: 0 };

  function hold() {
    if (!holding) counters.holds += 1;
    holding = true;
    if (!media.paused) media.pause();
    return 'holding';
  }

  function release() {
    holding = false;
    if (media.paused) requestPlay();
  }

  return Object.freeze({
    counters,
    get started() {
      return started;
    },
    underrun() {
      if (started) underrun = true;
    },
    tick() {
      const ranges = media.buffered;
      if (!ranges || ranges.length === 0) return started ? (holding ? 'holding' : 'waiting') : 'buffering';
      const last = ranges.length - 1;
      const start = ranges.start(last);
      const end = ranges.end(last);
      if (!started) {
        if (end - start < Math.min(window.bufferS, 0.25)) return 'buffering';
        media.currentTime = Math.max(start, end - window.bufferS);
        started = true;
        release();
        return 'started';
      }
      const position = media.currentTime;
      const lag = end - position;
      const behindNewest = position < start - 0.05;
      if (behindNewest || (underrun && lag > window.softLagS) || lag > window.hardLagS) {
        // A skip left the newest range short: wait for the live buffer to fill before playing it.
        if (behindNewest && end - start < window.bufferS) return hold();
        const target = Math.max(start, end - window.bufferS);
        if (target > position + 0.05) {
          media.currentTime = target;
          counters.rejoins += 1;
        }
        media.playbackRate = 1;
        underrun = false;
        release();
        return 'rejoined';
      }
      if (underrun) {
        if (lag < window.bufferS) return hold();
        underrun = false;
        release();
        return 'resumed';
      }
      if (lag > window.softLagS) {
        if (media.playbackRate === 1) counters.nudges += 1;
        media.playbackRate = 1.05;
      } else if (lag < window.bufferS) {
        media.playbackRate = 1;
      }
      if (holding || media.paused) release();
      return 'playing';
    },
  });
}

// media: the page's own <video>. directory: { state, broadcastRecord(id), trusts(from, key), nameOf(deviceId) }.
// account: { self(), welcome() }. pageHost: location.host; origin: location.origin.
export function createBroadcastSession({
  media,
  directory,
  account,
  pageHost,
  origin,
  scope = globalThis,
  fetchImpl = (...args) => globalThis.fetch(...args),
  makeSink = createMediaSink,
  timers = defaultTimers,
  onChange = () => {},
}) {
  const state = {
    phase: 'idle',
    broadcastId: null,
    title: '',
    deviceName: '',
    kind: null,
    muted: false,
    soundBlocked: false,
    askPassword: false,
    pendingUntil: null,
    visible: true,
  };
  let generation = 0;
  let run = null;
  let typedPassword = null;
  let wake = null;
  // A broadcast played from outside the directory (an imported descriptor, a cast offer): its record and,
  // for an imported one, the group key the descriptor carried. Reconnect and the typed password reuse it.
  let external = null;

  function changed() {
    onChange(state);
  }

  function setPhase(phase) {
    if (state.phase === phase) return;
    state.phase = phase;
    log.info(`broadcast ${phase}`);
    changed();
  }

  function sleep(ms, mine) {
    return new Promise((resolve) => {
      const id = timers.setTimeout(() => {
        wake = null;
        resolve(mine === generation);
      }, ms);
      wake = () => {
        timers.clearTimeout(id);
        wake = null;
        resolve(mine === generation);
      };
    });
  }

  function teardown() {
    generation += 1;
    const current = run;
    run = null;
    wake?.();
    if (!current) return;
    current.abort?.abort();
    timers.clearInterval(current.edgeTimer);
    current.sink?.close();
    for (const [name, listener] of current.listeners) media.removeEventListener(name, listener);
  }

  function finish(phase) {
    teardown();
    state.soundBlocked = false;
    setPhase(phase);
  }

  // Asked inside the person's click as well, so an engine that wants a gesture per element has its answer
  // before any data arrives; a refusal shows "Start sound".
  function requestPlay(current) {
    if (current.playPending) return;
    const answer = media.play();
    if (!answer || typeof answer.then !== 'function') return;
    current.playPending = true;
    answer.then(() => {
      current.playPending = false;
      if (state.soundBlocked) {
        state.soundBlocked = false;
        changed();
      }
    }, (error) => {
      current.playPending = false;
      if (error && error.name === 'NotAllowedError' && run === current) {
        current.blocked = true;
        state.soundBlocked = true;
        changed();
      }
    });
  }

  function attachPipeline(current) {
    current.sink = makeSink({ media, scope, onFailure: (kind, detail) => {
      log.warn(`broadcast media ${kind} failure (${detail})`);
      if (run === current) finish('cannot-play');
    } });
    current.transmuxer = new Transmuxer({
      emit: (segment) => {
        if (run !== current) return;
        if (segment.init) {
          if (current.sink.init(segment.track, segment.mime, segment.bytes) === 'unsupported') finish('cannot-play');
          return;
        }
        current.sink.append(segment.track, segment.bytes, segment.start, segment.end);
        current.delivered = true;
        current.fresh = true;
      },
      onRefuse: (reason) => {
        log.warn(`broadcast media refused (${reason})`);
        if (run === current) finish('cannot-play');
      },
    });
    current.keeper = createEdgeKeeper({ media, window: current.window, requestPlay: () => {
      if (!current.blocked) requestPlay(current);
    } });
    current.mediaType = null;
    current.parser = null;
    return current.sink.open();
  }

  // One body: 'clean' (the end of the chunked body), 'lost', 'epoch' (reconnect once), 'restart' (another
  // media type: a new pipeline), 'failed' (finished already).
  async function readBody(current, answer, mine) {
    if (answer.contentType !== sealedContentType) {
      // A sealed endpoint answered with clear bytes: they are never played (LIVE-BROADCAST rule 8).
      finish('sealed-failed');
      return 'failed';
    }
    current.reader.resetConnection();
    let lastByte = timers.now();
    const watchdog = timers.setInterval(() => {
      if (timers.now() - lastByte > watchdogMs) current.abort.abort();
    }, 1000);
    try {
      for (;;) {
        const { done, value } = await answer.reader.read();
        if (mine !== generation) return 'failed';
        if (done) return 'clean';
        lastByte = timers.now();
        await current.reader.push(value);
        if (mine !== generation) return 'failed';
      }
    } catch (error) {
      if (mine !== generation) return 'failed';
      if (error instanceof RelayRefusal) {
        if (error.kind === 'unknown-epoch') return 'epoch';
        log.warn(`broadcast record refused (${error.message})`);
        finish('sealed-failed');
        return 'failed';
      }
      if (error && error.name === 'BroadcastRestart') return 'restart';
      log.info(`broadcast body ended (${error && error.name})`);
      return 'lost';
    } finally {
      timers.clearInterval(watchdog);
      answer.reader.cancel?.().catch((error) => log.info(`broadcast body not cancelled (${error && error.name})`));
    }
  }

  // LIVE-BROADCAST item S: waiting probes the status code no more often than every 30 s, only while the
  // section is visible, and stops at `until`.
  async function waitForStart(current, mine) {
    setPhase('waiting');
    for (;;) {
      if (current.endpoint.pendingUntil && timers.now() > Date.parse(current.endpoint.pendingUntil)) {
        finish('expired');
        return false;
      }
      if (!(await sleep(pendingProbeMs, mine))) return false;
      if (!state.visible) continue;
      const status = await probe({ url: current.url, authorization: current.authorization, fetchImpl });
      if (mine !== generation) return false;
      if (status === 200 || status === 401 || status === 503) return true;
    }
  }

  async function connectLoop(current, mine) {
    // The bounded reconnect of 5.2 item 3. The directory's removal ends it, also while it waits (item U).
    async function backoff(failures) {
      if (current.removed) {
        finish('ended');
        return false;
      }
      if (failures >= reconnectDelaysMs.length) {
        finish('lost');
        return false;
      }
      reconnecting(current);
      if (!(await sleep(reconnectDelaysMs[failures], mine))) return false;
      if (current.removed) {
        finish('ended');
        return false;
      }
      return true;
    }

    let failures = 0;
    let lastEndClean = false;
    let epochOnce = false;
    let played = false;
    if (current.endpoint.pendingUntil && !(await waitForStart(current, mine))) return;
    while (mine === generation) {
      current.abort = new AbortController();
      if (!current.keeper.started && !played) setPhase('connecting');
      const answer = await listen({ url: current.url, authorization: current.authorization, signal: current.abort.signal, fetchImpl });
      if (mine !== generation) return;
      if (answer.kind === 'aborted') return;
      const status = answer.kind === 'answer' ? answer.status : 0;
      // Item T: a clean end followed by a refused, 404 or 410 reconnect is an end; so is the directory's removal.
      if (lastEndClean && (status === 0 || status === 404 || status === 410)) {
        finish('ended');
        return;
      }
      if (status === 410 || (status === 404 && (played || current.removed))) {
        finish('ended');
        return;
      }
      if (status === 401) {
        finish('denied');
        return;
      }
      if (status === 404) {
        if (!(await waitForStart(current, mine))) return;
        continue;
      }
      if (status === 503) {
        setPhase('waiting');
        const retryMs = Math.min(pendingProbeMs, Math.max(waitRetryMinMs, (answer.retryAfterSeconds ?? 0) * 1000));
        if (!(await sleep(retryMs, mine))) return;
        continue;
      }
      if (status !== 200 || !answer.reader) {
        if (!(await backoff(failures))) return;
        failures += 1;
        continue;
      }
      current.delivered = false;
      const outcome = await readBody(current, answer, mine);
      if (outcome === 'failed' || mine !== generation) return;
      if (current.delivered) {
        played = true;
        failures = 0;
        epochOnce = false;
      }
      lastEndClean = outcome === 'clean';
      if (outcome === 'epoch') {
        if (epochOnce) {
          finish('sealed-failed');
          return;
        }
        epochOnce = true;
        continue;
      }
      if (outcome === 'restart') {
        current.sink.close();
        if (!(await attachPipeline(current)) || mine !== generation) return;
        continue;
      }
      if (current.removed) {
        finish('ended');
        return;
      }
      if (outcome === 'lost') {
        if (!(await backoff(failures))) return;
        failures += 1;
      }
    }
  }

  // A lost connection shows as reconnecting until media of a new connection arrives, even while what was
  // buffered still plays.
  function reconnecting(current) {
    current.fresh = false;
    setPhase('reconnecting');
  }

  function tick(current) {
    if (run !== current) return;
    const outcome = current.keeper.tick();
    const moving = outcome === 'started' || outcome === 'rejoined' || outcome === 'resumed' || outcome === 'playing';
    if (moving && current.fresh && (state.phase === 'connecting' || state.phase === 'reconnecting' || state.phase === 'buffering' || state.phase === 'waiting')) {
      setPhase('playing');
    } else if (outcome === 'buffering' && state.phase === 'connecting' && current.delivered) {
      setPhase('buffering');
    }
    current.sink.evict(media.currentTime - evictBehindS);
  }

  async function start(broadcastId) {
    teardown();
    const mine = generation;
    const source = external && external.record.broadcastId === broadcastId ? external : null;
    const record = source ? source.record : directory.broadcastRecord(broadcastId);
    const welcome = account.welcome();
    const endpoint = record ? readBroadcast({ record, publicEndpoint: welcome?.publicEndpoint ?? '', pageHost }) : { ok: false, reason: 'no-relay' };
    state.broadcastId = broadcastId;
    state.title = record && typeof record.title === 'string' && record.title ? record.title : broadcastId;
    state.deviceName = source ? source.deviceName : (record ? directory.nameOf(record.deviceId) : '');
    state.kind = endpoint.ok ? endpoint.kind : null;
    state.soundBlocked = false;
    state.askPassword = false;
    state.pendingUntil = endpoint.ok ? endpoint.pendingUntil : null;
    if (!welcome?.features?.includes('sealed')) {
      finish('server-no-e2e');
      return;
    }
    if (!endpoint.ok) {
      finish(endpoint.reason === 'format-unsupported' ? 'format-unsupported' : 'cannot-play');
      return;
    }
    if (!canPlay(endpoint.kind, scope)) {
      finish('cannot-play');
      return;
    }
    const current = {
      endpoint,
      url: new URL(endpoint.path, origin).href,
      window: liveWindow(endpoint.targetLatencyMs),
      listeners: new Map(),
      removed: false,
      blocked: false,
      playPending: false,
    };
    run = current;
    media.muted = state.muted;
    setPhase('connecting');
    const opening = attachPipeline(current);
    requestPlay(current);
    const onWaiting = () => current.keeper.underrun();
    current.listeners.set('waiting', onWaiting);
    media.addEventListener('waiting', onWaiting);
    // An imported outward descriptor carries its group key in the endpoint's `seal.key` (item AB).
    const keys = source?.groupKeys
      ? { ok: true, groupKeys: source.groupKeys, credentials: null }
      : await openBroadcastKeys({ record, self: account.self(), trusts: (from, fromKey) => directory.trusts(from, fromKey) });
    if (mine !== generation) return;
    if (!keys.ok) {
      finish('sealed-failed');
      return;
    }
    if (endpoint.protectedBy) {
      if (keys.credentials) {
        current.authorization = basicAuthorization(keys.credentials.user, keys.credentials.password);
      } else if (typedPassword !== null) {
        current.authorization = basicAuthorization(endpoint.protectedBy.user, typedPassword);
      } else {
        teardown();
        state.askPassword = true;
        setPhase('password');
        return;
      }
    }
    typedPassword = null;
    current.reader = createRelayReader({
      broadcastId,
      groupKeys: keys.groupKeys,
      onClear: async (bytes, mediaType) => {
        if (current.mediaType !== mediaType) {
          if (current.parser) {
            const restart = new Error('another media type');
            restart.name = 'BroadcastRestart';
            throw restart;
          }
          current.mediaType = mediaType;
          current.parser = bodyParser(mediaType, current.transmuxer);
          if (!current.parser) {
            log.warn('broadcast media type outside DEVICE-EXCHANGE 7.6');
            finish('cannot-play');
            return;
          }
        }
        current.parser.push(bytes);
      },
    });
    if (!(await opening) || mine !== generation) {
      if (mine === generation) finish('cannot-play');
      return;
    }
    current.edgeTimer = timers.setInterval(() => tick(current), edgeTickMs);
    await connectLoop(current, mine);
  }

  function launch(broadcastId) {
    start(broadcastId).catch((error) => {
      log.error(`broadcast player failed (${error && error.name})`);
      finish('cannot-play');
    });
  }

  return Object.freeze({
    state,

    // Whether a broadcast row's Play can be pressed, and the reason when it cannot (the view's words).
    availability(broadcastId) {
      const record = directory.broadcastRecord(broadcastId);
      const welcome = account.welcome();
      if (!welcome) return { playable: false, reason: 'not-connected' };
      if (!record) return { playable: false, reason: 'no-relay' };
      if (!welcome.features?.includes('sealed')) return { playable: false, reason: 'server-no-e2e' };
      const endpoint = readBroadcast({ record, publicEndpoint: welcome.publicEndpoint, pageHost });
      if (!endpoint.ok) return { playable: false, reason: endpoint.reason };
      if (!canPlay(endpoint.kind, scope)) return { playable: false, reason: 'cannot-play' };
      return { playable: true, reason: null };
    },

    // The person's Play: replaces whatever plays now (one stream at a time).
    play(broadcastId) {
      typedPassword = null;
      external = null;
      launch(broadcastId);
    },

    // A broadcast that is not in the directory: an imported outward descriptor with the group key it
    // carried (LIVE-BROADCAST item AB), or the record of a cast offer, opened like a directory record
    // (DEVICE-EXCHANGE 7.8, item DK). Replaces whatever plays now.
    playRecord({ record, groupKeys = null, deviceName = '' }) {
      typedPassword = null;
      external = Object.freeze({ record, groupKeys, deviceName: String(deviceName ?? '') });
      launch(record.broadcastId);
    },

    // The password of a protected broadcast whose box carries none: used for this one start only.
    submitPassword(password) {
      if (state.phase !== 'password' || !state.broadcastId) return;
      typedPassword = String(password ?? '');
      launch(state.broadcastId);
    },

    reconnect() {
      if (state.broadcastId) launch(state.broadcastId);
    },

    stop() {
      teardown();
      typedPassword = null;
      external = null;
      state.broadcastId = null;
      state.title = '';
      state.deviceName = '';
      state.kind = null;
      state.soundBlocked = false;
      state.askPassword = false;
      state.pendingUntil = null;
      setPhase('idle');
    },

    // "Start sound": the engine held play back until a click.
    startSound() {
      if (!run) return;
      run.blocked = false;
      requestPlay(run);
    },

    toggleMute() {
      state.muted = !state.muted;
      media.muted = state.muted;
      changed();
    },

    // The section shown or hidden (the screen left, the tab hidden): probes wait while it is hidden.
    setVisible(visible) {
      state.visible = Boolean(visible);
    },

    // The directory changed: a removal of the playing broadcast is read when its stream stops (item U). A
    // list that is not current (the control stream closed) removes nothing.
    directoryChanged() {
      if (directory.state?.phase !== 'ready') return;
      // A broadcast from outside the directory ends by its relay's answer (item T), never by the list.
      if (!run || !state.broadcastId || external || directory.broadcastRecord(state.broadcastId)) return;
      run.removed = true;
      if (state.phase === 'reconnecting') wake?.();
    },
  });
}
