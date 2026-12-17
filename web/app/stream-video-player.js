import { canPlay, createMediaSink } from '../data/broadcast/media-sink.js';
import { Transmuxer } from '../data/broadcast/transmux.js';
import { TsDemux } from '../data/broadcast/ts-demux.js';
import { parseHlsManifest, selectTrackByPreference, selectVariantBySemantics, sortVariantsAscending } from '../data/hls-parser.js';
import { log } from '../data/log.js';

// STREAM-PLAYBACK 0.1 section 2.2 (F100) + STREAM-BANK 06 section 6.1:
// adaptive HLS/progressive stream player with 2-in-120s stall step-down, upward probe backoff,
// semantic per-channel quality/audio/subtitle memory, MSE vs native degraded routing, and 15 s
// first-open no-progress bound.

export const STALL_WINDOW_MS = 120000;
export const STALL_THRESHOLD = 2;
export const FIRST_CONNECT_TIMEOUT_MS = 15000;
export const PROBE_STABLE_MS = 30000;
export const PROBE_BACKOFF_BASE_MS = 30000;
export const BUFFER_AHEAD_SEC = 30;
export const EVICT_BEHIND_SEC = 10;
export const MIN_LIVE_RELOAD_MS = 1000;
export const BUFFER_PACE_POLL_MS = 500;
export const MAX_LIVE_RELOAD_ERRORS = 3;
const DEFAULT_FMP4_MIME = 'video/mp4; codecs="avc1.42E01E"';

const defaultTimers = Object.freeze({
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id),
  now: () => Date.now(),
});

export function createAdaptiveStepDownController({ variants, initialCap = null, now = Date.now } = {}) {
  const sorted = sortVariantsAscending(variants);
  let selected = selectVariantBySemantics(sorted, { cap: initialCap });
  let currentIndex = selected ? sorted.indexOf(selected) : -1;
  let cap = initialCap ? { ...initialCap } : null;
  let started = false;
  let paused = false;
  let seeking = false;
  let stallTimes = [];
  let probe = null;
  let backoffStep = 0;
  let backoffUntil = 0;

  return Object.freeze({
    get variants() { return sorted; },
    get currentVariant() { return currentIndex >= 0 ? sorted[currentIndex] : null; },
    get cap() { return cap ? { ...cap } : null; },
    get probing() { return Boolean(probe); },

    markStarted() { started = true; },
    markPaused(value) { paused = Boolean(value); },
    markSeeking(value) { seeking = Boolean(value); },

    recordStall() {
      if (!started || paused || seeking || sorted.length <= 1 || currentIndex <= 0) {
        return { steppedDown: false, variant: this.currentVariant, cap: this.cap };
      }
      if (probe) {
        const res = this.failProbeUp();
        return { steppedDown: true, variant: res.variant, cap: res.cap };
      }
      const ts = now();
      stallTimes = stallTimes.filter((t) => ts - t <= STALL_WINDOW_MS);
      stallTimes.push(ts);
      if (stallTimes.length < STALL_THRESHOLD) {
        return { steppedDown: false, variant: this.currentVariant, cap: this.cap };
      }
      stallTimes = [];
      currentIndex -= 1;
      const v = sorted[currentIndex];
      cap = { maxHeight: v.height || 0, maxBandwidth: v.bandwidth || 0 };
      return { steppedDown: true, variant: v, cap: this.cap };
    },

    beginProbeUp() {
      if (probe || sorted.length <= 1 || currentIndex < 0 || currentIndex >= sorted.length - 1) {
        return { probing: false, variant: this.currentVariant };
      }
      if (now() < backoffUntil) {
        return { probing: false, variant: this.currentVariant };
      }
      probe = { prevIndex: currentIndex, prevCap: cap ? { ...cap } : null };
      currentIndex += 1;
      return { probing: true, variant: sorted[currentIndex] };
    },

    confirmProbeStable() {
      if (!probe) return { confirmed: false, cap: this.cap };
      probe = null;
      backoffStep = 0;
      backoffUntil = 0;
      if (currentIndex === sorted.length - 1) {
        cap = null;
      } else {
        const v = sorted[currentIndex];
        cap = { maxHeight: v.height || 0, maxBandwidth: v.bandwidth || 0 };
      }
      return { confirmed: true, cap: this.cap };
    },

    failProbeUp() {
      if (!probe) return { reverted: false, variant: this.currentVariant, cap: this.cap };
      currentIndex = probe.prevIndex;
      cap = probe.prevCap;
      probe = null;
      const delay = PROBE_BACKOFF_BASE_MS * (2 ** Math.min(backoffStep, 4));
      backoffStep += 1;
      backoffUntil = now() + delay;
      return { reverted: true, variant: sorted[currentIndex], cap: this.cap };
    },

    setManualHeight(height) {
      stallTimes = [];
      probe = null;
      if (!height) {
        cap = null;
        selected = sorted[sorted.length - 1] ?? null;
        currentIndex = selected ? sorted.indexOf(selected) : -1;
        return this.currentVariant;
      }
      const next = selectVariantBySemantics(sorted, { preferHeight: height });
      if (next) {
        currentIndex = sorted.indexOf(next);
        cap = { maxHeight: next.height || height, maxBandwidth: next.bandwidth || 0 };
      }
      return this.currentVariant;
    },
  });
}

function bufferedEnd(media) {
  try {
    if (!media?.buffered || media.buffered.length === 0) return 0;
    return media.buffered.end(media.buffered.length - 1);
  } catch {
    return 0;
  }
}

function isIsoBmffBytes(bytes) {
  if (!bytes || bytes.byteLength < 8) return false;
  const boxType = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  return boxType === 'ftyp' || boxType === 'styp' || boxType === 'moof';
}

function fmp4MimeForCodecs(codecs) {
  const parts = String(codecs ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return parts.length > 0 ? `video/mp4; codecs="${parts.join(', ')}"` : DEFAULT_FMP4_MIME;
}

function isMixedContentUrl(url, pageProtocol) {
  return pageProtocol === 'https:' && /^http:\/\//iu.test(String(url ?? ''));
}

function isFmp4UriHint(uri, codecs = '') {
  return /\.m4s(?:[?#]|$)/iu.test(String(uri ?? '')) || (String(codecs ?? '').includes('avc1') && String(uri ?? '').includes('fmp4'));
}

export function createVideoStreamPlayer({
  videoElement = null,
  fetchImpl = globalThis.fetch,
  makeSink = createMediaSink,
  store = null,
  scope = globalThis,
  timers = defaultTimers,
  pageProtocol = globalThis.location?.protocol || 'https:',
  getGlobalLanguage = () => 'en',
  onChange = () => {},
} = {}) {
  const state = {
    phase: 'idle',
    channelId: null,
    title: '',
    url: '',
    route: 'none',
    degraded: false,
    degradedReason: null,
    variants: [],
    currentVariant: null,
    qualityCap: null,
    audioTracks: [],
    selectedAudioLang: null,
    subtitleTracks: [],
    selectedSubtitleLang: null,
    subtitlesEnabled: false,
    errorReason: null,
    retryable: false,
  };

  let mediaEl = videoElement;
  let generation = 0;
  let active = null;
  let currentChannel = null;

  function emit() {
    onChange({ ...state });
  }

  function stopPump(session) {
    if (!session) return;
    session.pumpGen += 1;
    session.pumpAbort?.abort();
    session.pumpAbort = null;
    if (session.pumpTimer) {
      timers.clearTimeout(session.pumpTimer);
      session.pumpTimer = null;
    }
    if (session.cancelPumpWait) {
      const cancel = session.cancelPumpWait;
      session.cancelPumpWait = null;
      cancel();
    }
  }

  function waitPumpDelay(session, mine, myPump, ms) {
    return new Promise((resolve) => {
      if (mine !== generation || myPump !== session.pumpGen) {
        resolve(false);
        return;
      }
      let settled = false;
      const onCancel = () => {
        if (settled) return;
        settled = true;
        if (session.pumpTimer) {
          timers.clearTimeout(session.pumpTimer);
          session.pumpTimer = null;
        }
        session.cancelPumpWait = null;
        resolve(false);
      };
      session.cancelPumpWait = onCancel;
      session.pumpTimer = timers.setTimeout(() => {
        if (settled) return;
        settled = true;
        session.pumpTimer = null;
        if (session.cancelPumpWait === onCancel) session.cancelPumpWait = null;
        resolve(mine === generation && myPump === session.pumpGen);
      }, ms);
    });
  }

  function cleanupActive() {
    generation += 1;
    const prev = active;
    active = null;
    if (!prev) return;
    stopPump(prev);
    prev.abort?.abort();
    if (prev.connectTimer) timers.clearTimeout(prev.connectTimer);
    if (prev.probeTimer) timers.clearTimeout(prev.probeTimer);
    if (prev.sink) prev.sink.close();
    if (prev.media) {
      for (const [name, fn] of prev.listeners) prev.media.removeEventListener(name, fn);
      prev.media.pause?.();
      prev.media.removeAttribute?.('src');
      prev.media.load?.();
    }
  }

  function fail(reason, { route = state.route, retryable = true } = {}) {
    cleanupActive();
    state.phase = 'failed';
    state.route = route;
    state.errorReason = reason;
    state.retryable = retryable;
    emit();
  }

  function stop() {
    cleanupActive();
    currentChannel = null;
    state.phase = 'idle';
    state.channelId = null;
    state.title = '';
    state.url = '';
    state.route = 'none';
    state.degraded = false;
    state.degradedReason = null;
    state.variants = [];
    state.currentVariant = null;
    state.qualityCap = null;
    state.audioTracks = [];
    state.subtitleTracks = [];
    state.errorReason = null;
    state.retryable = false;
    emit();
  }

  function armConnectTimer(session, mine) {
    if (session.started) return;
    if (session.connectTimer) timers.clearTimeout(session.connectTimer);
    session.connectTimer = timers.setTimeout(() => {
      if (mine !== generation || session.started) return;
      fail('timeout', { retryable: true });
    }, FIRST_CONNECT_TIMEOUT_MS);
  }

  function attachVideoEvents(session, mine, channel) {
    const media = session.media;
    if (!media || typeof media.addEventListener !== 'function') return;
    const on = (name, fn) => {
      media.addEventListener(name, fn);
      session.listeners.push([name, fn]);
    };

    on('playing', () => {
      if (mine !== generation) return;
      session.started = true;
      session.controller?.markStarted();
      session.controller?.markSeeking(false);
      session.controller?.markPaused(false);
      if (session.connectTimer) {
        timers.clearTimeout(session.connectTimer);
        session.connectTimer = null;
      }
      state.phase = 'playing';
      state.errorReason = null;
      emit();
    });

    on('pause', () => {
      if (mine === generation) session.controller?.markPaused(true);
    });

    on('seeking', () => {
      if (mine === generation) session.controller?.markSeeking(true);
    });

    on('seeked', () => {
      if (mine === generation) session.controller?.markSeeking(false);
    });

    on('waiting', () => {
      if (mine !== generation || !session.started || !session.controller) return;
      const res = session.controller.recordStall();
      if (res.steppedDown && res.variant) {
        state.currentVariant = res.variant;
        state.qualityCap = res.cap;
        store?.setQualityCap(channel.url, res.cap).catch((err) => log.info(`quality save (${err && err.name})`));
        emit();
        switchVariant(session, mine, res.variant);
      }
    });

    on('progress', () => {
      if (mine !== generation || session.started) return;
      const end = bufferedEnd(media);
      if (end > session.lastBufferedEnd) {
        session.lastBufferedEnd = end;
        armConnectTimer(session, mine);
      }
    });

    on('error', () => {
      if (mine !== generation) return;
      fail('playback-failed', { retryable: true });
    });
  }

  async function pumpHlsPlaylist(session, mine, mediaUrl, { isFmp4Hint = false, codecs = '' } = {}) {
    stopPump(session);
    const myPump = session.pumpGen;
    const pumpAbort = new AbortController();
    session.pumpAbort = pumpAbort;
    const isActive = () => mine === generation && myPump === session.pumpGen && !session.abort.signal.aborted && !pumpAbort.signal.aborted;

    async function fetchPlaylist() {
      if (isMixedContentUrl(mediaUrl, pageProtocol)) {
        return { ok: false, reason: 'mixed-content', retryable: false };
      }
      let mediaResp;
      try {
        mediaResp = await fetchImpl(mediaUrl, { mode: 'cors', credentials: 'omit', cache: 'no-store', signal: pumpAbort.signal });
      } catch (error) {
        if (!isActive() || error?.name === 'AbortError') return { ok: false, aborted: true };
        return { ok: false, reason: 'cors-or-network', retryable: true };
      }
      if (!isActive()) return { ok: false, aborted: true };
      if (isMixedContentUrl(mediaResp.url, pageProtocol)) {
        return { ok: false, reason: 'mixed-content', retryable: false };
      }
      if (!mediaResp.ok) {
        return { ok: false, reason: `http-${mediaResp.status}`, retryable: mediaResp.status >= 500 || mediaResp.status === 429 };
      }
      const text = await mediaResp.text();
      if (!isActive()) return { ok: false, aborted: true };
      const pl = parseHlsManifest(text, mediaResp.url || mediaUrl);
      if (pl.encrypted) {
        return { ok: false, reason: 'encrypted-stream', retryable: false };
      }
      return { ok: true, playlist: pl };
    }

    const initial = await fetchPlaylist();
    if (!initial.ok) {
      if (!initial.aborted && isActive()) fail(initial.reason, { retryable: initial.retryable });
      return;
    }
    let currentPl = initial.playlist;
    if (currentPl.segments.length === 0) {
      fail('empty-manifest', { retryable: false });
      return;
    }

    const sink = makeSink({
      media: session.media,
      scope,
      onFailure: () => {
        if (isActive()) fail('decode-failed', { retryable: true });
      },
    });
    session.sink = sink;
    const opened = await sink.open();
    if (!isActive()) return;
    if (!opened) {
      fail('mse-unavailable', { retryable: false });
      return;
    }

    const transmuxer = new Transmuxer({
      emit: (seg) => {
        if (!isActive()) return;
        if (seg.init) {
          if (sink.init(seg.track, seg.mime, seg.bytes) === 'unsupported') {
            fail('unsupported-codec', { retryable: false });
          }
          return;
        }
        sink.append(seg.track, seg.bytes, seg.start, seg.end);
      },
      onRefuse: () => {
        if (isActive()) fail('unsupported-codec', { retryable: false });
      },
    });
    const demux = new TsDemux({
      onProgram: (prog) => transmuxer.program(prog),
      onVideo: (unit) => transmuxer.video(unit),
      onAudio: (frame) => transmuxer.audio(frame),
    });

    session.media.play?.()?.catch?.((err) => log.info(`video autoplay (${err && err.name})`));

    const fmp4Mime = fmp4MimeForCodecs(codecs);
    let activeMapKey = null;
    let fmp4Initialized = false;
    let usedTs = false;
    let lastDiscontinuity = null;
    let nextSeq = currentPl.mediaSequence;
    let consecutiveReloadErrors = 0;

    while (isActive()) {
      if (currentPl.mediaSequence + currentPl.segments.length < nextSeq) {
        nextSeq = currentPl.mediaSequence;
      }
      let appendedInPass = 0;

      for (let i = 0; i < currentPl.segments.length; i += 1) {
        if (!isActive()) return;
        const seg = currentPl.segments[i];
        const seq = currentPl.mediaSequence + i;
        if (seq < nextSeq) continue;

        while (isActive()) {
          const currentTime = Number(session.media.currentTime) || 0;
          if (currentTime > EVICT_BEHIND_SEC) sink.evict?.(currentTime - EVICT_BEHIND_SEC);
          if ((bufferedEnd(session.media) - currentTime) < BUFFER_AHEAD_SEC) break;
          const ok = await waitPumpDelay(session, mine, myPump, BUFFER_PACE_POLL_MS);
          if (!ok || !isActive()) return;
        }
        if (!isActive()) return;
        const currentTime = Number(session.media.currentTime) || 0;
        if (currentTime > EVICT_BEHIND_SEC) sink.evict?.(currentTime - EVICT_BEHIND_SEC);

        if (seg.map && seg.map.uri) {
          const mapKey = `${seg.map.uri}|${seg.map.byteRange?.offset ?? ''}:${seg.map.byteRange?.length ?? ''}`;
          if (mapKey !== activeMapKey) {
            if (isMixedContentUrl(seg.map.uri, pageProtocol)) {
              fail('mixed-content', { retryable: false });
              return;
            }
            let mapResp;
            try {
              const mapHeaders = seg.map.byteRange
                ? { Range: `bytes=${seg.map.byteRange.offset}-${seg.map.byteRange.offset + seg.map.byteRange.length - 1}` }
                : {};
              mapResp = await fetchImpl(seg.map.uri, { mode: 'cors', credentials: 'omit', cache: 'no-store', headers: mapHeaders, signal: pumpAbort.signal });
            } catch (error) {
              if (!isActive() || error?.name === 'AbortError') return;
              fail('segment-fetch-failed', { retryable: true });
              return;
            }
            if (!isActive()) return;
            if (isMixedContentUrl(mapResp.url, pageProtocol)) {
              fail('mixed-content', { retryable: false });
              return;
            }
            if (!mapResp.ok && mapResp.status !== 206) {
              fail(`http-${mapResp.status}`, { retryable: true });
              return;
            }
            const initBytes = new Uint8Array(await mapResp.arrayBuffer());
            if (!isActive()) return;
            if (sink.init('video', fmp4Mime, initBytes) === 'unsupported') {
              fail('unsupported-codec', { retryable: false });
              return;
            }
            activeMapKey = mapKey;
            fmp4Initialized = true;
          }
        }

        if (isMixedContentUrl(seg.uri, pageProtocol)) {
          fail('mixed-content', { retryable: false });
          return;
        }
        let segResp;
        try {
          const headers = seg.byteRange
            ? { Range: `bytes=${seg.byteRange.offset}-${seg.byteRange.offset + seg.byteRange.length - 1}` }
            : {};
          segResp = await fetchImpl(seg.uri, { mode: 'cors', credentials: 'omit', cache: 'no-store', headers, signal: pumpAbort.signal });
        } catch (error) {
          if (!isActive() || error?.name === 'AbortError') return;
          fail('segment-fetch-failed', { retryable: true });
          return;
        }
        if (!isActive()) return;
        if (isMixedContentUrl(segResp.url, pageProtocol)) {
          fail('mixed-content', { retryable: false });
          return;
        }
        if (!segResp.ok && segResp.status !== 206) {
          fail(`http-${segResp.status}`, { retryable: true });
          return;
        }
        const segBytes = new Uint8Array(await segResp.arrayBuffer());
        if (!isActive()) return;
        if (!session.started) armConnectTimer(session, mine);

        const isFmp4Seg = Boolean(seg.map && seg.map.uri) || isFmp4Hint || isIsoBmffBytes(segBytes);
        if (isFmp4Seg) {
          if (!fmp4Initialized) {
            if (sink.init('video', fmp4Mime, segBytes) === 'unsupported') {
              fail('unsupported-codec', { retryable: false });
              return;
            }
            fmp4Initialized = true;
          } else {
            sink.append('video', segBytes);
          }
        } else {
          if (lastDiscontinuity !== null && seg.discontinuitySequence !== lastDiscontinuity) {
            demux.flushAll();
            transmuxer.flush();
          }
          lastDiscontinuity = seg.discontinuitySequence;
          usedTs = true;
          demux.push(segBytes);
          transmuxer.flush();
        }
        nextSeq = seq + 1;
        appendedInPass += 1;
      }

      if (!isActive()) return;
      if (currentPl.endList) {
        if (usedTs) {
          demux.flushAll();
          transmuxer.flush(true);
        }
        return;
      }

      const lastDur = currentPl.segments[currentPl.segments.length - 1]?.duration || 0;
      const targetMs = Math.max(MIN_LIVE_RELOAD_MS, Math.round((currentPl.targetDuration || lastDur || 2) * 1000));
      let delayMs = appendedInPass > 0 ? targetMs : Math.max(Math.floor(MIN_LIVE_RELOAD_MS / 2), Math.round(targetMs / 2));

      for (;;) {
        const waited = await waitPumpDelay(session, mine, myPump, delayMs);
        if (!waited || !isActive()) return;
        const reload = await fetchPlaylist();
        if (!reload.ok) {
          if (reload.aborted || !isActive()) return;
          if (!reload.retryable) {
            fail(reload.reason, { retryable: false });
            return;
          }
          consecutiveReloadErrors += 1;
          if (!session.started || consecutiveReloadErrors > MAX_LIVE_RELOAD_ERRORS) {
            fail(reload.reason, { retryable: true });
            return;
          }
          if (state.phase === 'playing') {
            state.phase = 'reconnecting';
            emit();
          }
          delayMs = targetMs;
          continue;
        }
        consecutiveReloadErrors = 0;
        if (state.phase === 'reconnecting') {
          state.phase = 'playing';
          emit();
        }
        const nextPl = reload.playlist;
        if (nextPl.endList && nextPl.segments.length === 0) {
          if (usedTs) {
            demux.flushAll();
            transmuxer.flush(true);
          }
          return;
        }
        if (nextPl.segments.length > 0) {
          currentPl = nextPl;
          break;
        }
        delayMs = Math.max(Math.floor(MIN_LIVE_RELOAD_MS / 2), Math.round(targetMs / 2));
      }
    }
  }

  function switchVariant(session, mine, variant) {
    if (!variant || mine !== generation) return;
    stopPump(session);
    if (session.sink) {
      session.sink.close();
      session.sink = null;
    }
    pumpHlsPlaylist(session, mine, variant.uri, {
      isFmp4Hint: isFmp4UriHint(variant.uri, variant.codecs || ''),
      codecs: variant.codecs || '',
    });
  }

  function startNativeRoute(session, mine, channel, degradedReason = null) {
    if (mine !== generation) return;
    const canNative = Boolean(session.media?.canPlayType?.('application/vnd.apple.mpegurl'));
    const isHls = /\.m3u8(?:[?#]|$)/iu.test(channel.url);
    if (isHls && !canNative) {
      fail('hls-unsupported', { route: 'unsupported', retryable: false });
      return;
    }
    state.route = isHls ? 'native' : 'progressive';
    state.degraded = Boolean(degradedReason || isHls);
    state.degradedReason = degradedReason || (isHls ? 'native-controls-limited' : null);
    state.variants = [];
    state.currentVariant = null;
    emit();
    armConnectTimer(session, mine);
    session.media.src = channel.url;
    session.media.load?.();
    session.media.play?.()?.catch?.((err) => log.info(`video play (${err && err.name})`));
  }

  async function startSession(channel) {
    cleanupActive();
    const mine = generation;
    currentChannel = channel;
    state.phase = 'connecting';
    state.channelId = channel.id;
    state.title = channel.title || channel.url;
    state.url = channel.url;
    state.route = 'none';
    state.degraded = false;
    state.degradedReason = null;
    state.variants = [];
    state.currentVariant = null;
    state.audioTracks = [];
    state.subtitleTracks = [];
    state.errorReason = null;
    state.retryable = false;

    if (/^rtsp:\/\//iu.test(channel.url)) {
      fail('rtsp-unsupported', { route: 'unsupported', retryable: false });
      return;
    }
    if (/\.mpd(?:[?#]|$)/iu.test(channel.url)) {
      fail('dash-unsupported', { route: 'unsupported', retryable: false });
      return;
    }
    if (pageProtocol === 'https:' && /^http:\/\//iu.test(channel.url)) {
      fail('mixed-content', { route: 'unsupported', retryable: false });
      return;
    }
    if (!mediaEl) {
      fail('video-element-missing', { route: 'unsupported', retryable: false });
      return;
    }

    const [savedCap, savedTracks] = await Promise.all([
      store?.getQualityCap(channel.url) ?? Promise.resolve(null),
      store?.getTrackPreference(channel.url) ?? Promise.resolve(null),
    ]);
    if (mine !== generation) return;

    state.qualityCap = savedCap;
    state.selectedAudioLang = savedTracks?.audioLang ?? null;
    state.selectedSubtitleLang = savedTracks?.subtitleLang ?? null;
    state.subtitlesEnabled = savedTracks?.subtitlesEnabled === true;
    emit();

    const session = {
      media: mediaEl,
      abort: new AbortController(),
      connectTimer: null,
      probeTimer: null,
      sink: null,
      controller: null,
      listeners: [],
      started: false,
      lastBufferedEnd: 0,
      pumpGen: 0,
      pumpAbort: null,
      pumpTimer: null,
      cancelPumpWait: null,
    };
    active = session;
    attachVideoEvents(session, mine, channel);
    armConnectTimer(session, mine);

    const isHls = /\.m3u8(?:[?#]|$)/iu.test(channel.url);
    if (!isHls) {
      startNativeRoute(session, mine, channel, null);
      return;
    }

    if (!canPlay('video', scope)) {
      startNativeRoute(session, mine, channel, 'native-controls-limited');
      return;
    }

    let resp;
    try {
      resp = await fetchImpl(channel.url, { mode: 'cors', credentials: 'omit', cache: 'no-store', signal: session.abort.signal });
    } catch (error) {
      if (mine !== generation || error?.name === 'AbortError') return;
      if (mediaEl.canPlayType?.('application/vnd.apple.mpegurl')) {
        startNativeRoute(session, mine, channel, 'native-controls-limited');
      } else {
        fail('cors-or-network', { route: 'mse', retryable: true });
      }
      return;
    }
    if (mine !== generation) return;
    if (!resp.ok) {
      fail(`http-${resp.status}`, { route: 'mse', retryable: resp.status >= 500 || resp.status === 429 });
      return;
    }
    const manifestText = await resp.text();
    if (mine !== generation) return;
    const parsed = parseHlsManifest(manifestText, resp.url || channel.url);
    if (parsed.encrypted) {
      fail('encrypted-stream', { route: 'mse', retryable: false });
      return;
    }

    state.route = 'mse';
    if (parsed.kind === 'master') {
      session.controller = createAdaptiveStepDownController({ variants: parsed.variants, initialCap: savedCap, now: timers.now });
      state.variants = session.controller.variants;
      state.currentVariant = session.controller.currentVariant;
      state.audioTracks = parsed.media.filter((m) => m.type === 'AUDIO');
      state.subtitleTracks = parsed.media.filter((m) => m.type === 'SUBTITLES');

      const chosenAudio = selectTrackByPreference(state.audioTracks, {
        rememberedLang: savedTracks?.audioLang ?? null,
        globalLang: getGlobalLanguage(),
        enabled: true,
      });
      if (chosenAudio) state.selectedAudioLang = chosenAudio.language || chosenAudio.name;

      const subsOn = savedTracks?.subtitlesEnabled === true;
      state.subtitlesEnabled = subsOn;
      const chosenSub = selectTrackByPreference(state.subtitleTracks, {
        rememberedLang: savedTracks?.subtitleLang ?? null,
        globalLang: getGlobalLanguage(),
        enabled: subsOn,
      });
      if (chosenSub) state.selectedSubtitleLang = chosenSub.language || chosenSub.name;

      emit();
      if (!state.currentVariant) {
        fail('empty-manifest', { route: 'mse', retryable: false });
        return;
      }
      await pumpHlsPlaylist(session, mine, state.currentVariant.uri, {
        isFmp4Hint: isFmp4UriHint(state.currentVariant.uri, state.currentVariant.codecs || ''),
        codecs: state.currentVariant.codecs || '',
      });
      return;
    }

    state.variants = [];
    state.currentVariant = null;
    emit();
    await pumpHlsPlaylist(session, mine, resp.url || channel.url, {
      isFmp4Hint: isFmp4UriHint(resp.url || channel.url),
      codecs: '',
    });
  }

  return Object.freeze({
    get state() { return { ...state }; },

    attachVideo(el) {
      mediaEl = el;
    },

    play(channel) {
      if (!channel || !channel.url) return;
      startSession(channel);
    },

    stop,

    retry() {
      if (currentChannel) startSession(currentChannel);
    },

    async setQualityCapHeight(height) {
      if (!active?.controller || !currentChannel) return;
      const next = active.controller.setManualHeight(height);
      state.currentVariant = next;
      state.qualityCap = active.controller.cap;
      await store?.setQualityCap(currentChannel.url, state.qualityCap);
      emit();
      switchVariant(active, generation, next);
    },

    async setAudioLanguage(lang) {
      if (!currentChannel) return;
      state.selectedAudioLang = lang || null;
      await store?.setTrackPreference(currentChannel.url, { audioLang: state.selectedAudioLang });
      emit();
    },

    async setSubtitlePreference(lang, enabled) {
      if (!currentChannel) return;
      state.subtitlesEnabled = Boolean(enabled);
      state.selectedSubtitleLang = lang !== undefined ? (lang || null) : state.selectedSubtitleLang;
      await store?.setTrackPreference(currentChannel.url, {
        subtitleLang: state.selectedSubtitleLang,
        subtitlesEnabled: state.subtitlesEnabled,
      });
      emit();
    },
  });
}
