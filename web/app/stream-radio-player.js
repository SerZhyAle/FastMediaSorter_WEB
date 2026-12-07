import { createMediaSink, mediaSourceClass } from '../data/broadcast/media-sink.js';
import { Transmuxer } from '../data/broadcast/transmux.js';
import { AdtsReader } from '../data/broadcast/ts-demux.js';
import { createIcyDemuxer, openIcyRadioFetch } from '../data/icy-reader.js';
import { log } from '../data/log.js';

// STREAM-PLAYBACK 0.1 section 2.1 (F099) + STREAM-BANK 06 section 2.4 & 6.1:
// internet radio player with CORS ICY metadata demuxing, audio-only fallback when ICY is
// absent/blocked, 15 s first-open no-progress bound, bounded transient retry, and strict session isolation.

export const FIRST_CONNECT_TIMEOUT_MS = 15000;
export const RECONNECT_DELAYS_MS = Object.freeze([2000, 4000, 8000, 8000]);

const defaultTimers = Object.freeze({
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id),
  now: () => Date.now(),
});

function defaultAudioFactory() {
  if (typeof globalThis.Audio === 'function') return new globalThis.Audio();
  if (typeof globalThis.document?.createElement === 'function') return globalThis.document.createElement('audio');
  return null;
}

function bufferedEnd(media) {
  try {
    if (!media?.buffered || media.buffered.length === 0) return 0;
    return media.buffered.end(media.buffered.length - 1);
  } catch {
    return 0;
  }
}

export function createRadioPlayer({
  audioFactory = defaultAudioFactory,
  fetchImpl = globalThis.fetch,
  makeSink = createMediaSink,
  scope = globalThis,
  timers = defaultTimers,
  pageProtocol = globalThis.location?.protocol || 'https:',
  onChange = () => {},
} = {}) {
  const state = {
    phase: 'stopped',
    channelId: null,
    stationTitle: '',
    url: '',
    nowPlaying: null,
    icyState: 'none',
    autoplayBlocked: false,
    errorReason: null,
    retryable: false,
  };

  let generation = 0;
  let active = null;
  let currentChannel = null;

  function emit() {
    onChange({ ...state });
  }

  function cleanupActive() {
    generation += 1;
    const prev = active;
    active = null;
    if (!prev) return;
    prev.abort?.abort();
    if (prev.connectTimer) timers.clearTimeout(prev.connectTimer);
    if (prev.retryTimer) timers.clearTimeout(prev.retryTimer);
    if (prev.sink) prev.sink.close();
    if (prev.media) {
      for (const [name, fn] of prev.listeners) prev.media.removeEventListener(name, fn);
      prev.media.pause?.();
      prev.media.removeAttribute?.('src');
      prev.media.load?.();
    }
  }

  function fail(reason, { retryable = true } = {}) {
    cleanupActive();
    state.phase = 'failed';
    state.errorReason = reason;
    state.retryable = retryable;
    state.autoplayBlocked = false;
    emit();
  }

  function stop() {
    cleanupActive();
    currentChannel = null;
    state.phase = 'stopped';
    state.channelId = null;
    state.stationTitle = '';
    state.url = '';
    state.nowPlaying = null;
    state.icyState = 'none';
    state.autoplayBlocked = false;
    state.errorReason = null;
    state.retryable = false;
    emit();
  }

  function requestAudioPlay(session, mine) {
    if (!session.media || typeof session.media.play !== 'function') return;
    try {
      const res = session.media.play();
      if (res && typeof res.then === 'function') {
        res.then(() => {
          if (mine !== generation) return;
          if (state.autoplayBlocked) {
            state.autoplayBlocked = false;
            emit();
          }
        }, (error) => {
          if (mine !== generation) return;
          if (error?.name === 'NotAllowedError') {
            state.autoplayBlocked = true;
            emit();
          }
        });
      }
    } catch (error) {
      if (error?.name === 'NotAllowedError') {
        state.autoplayBlocked = true;
        emit();
      }
    }
  }

  function armConnectTimer(session, mine) {
    if (session.started) return;
    if (session.connectTimer) timers.clearTimeout(session.connectTimer);
    session.connectTimer = timers.setTimeout(() => {
      if (mine !== generation || session.started) return;
      fail('timeout', { retryable: true });
    }, FIRST_CONNECT_TIMEOUT_MS);
  }

  function attachMediaEvents(session, mine, channel) {
    const media = session.media;
    if (!media || typeof media.addEventListener !== 'function') return;
    const on = (name, fn) => {
      media.addEventListener(name, fn);
      session.listeners.push([name, fn]);
    };

    on('playing', () => {
      if (mine !== generation) return;
      session.started = true;
      session.retryIndex = 0;
      if (session.connectTimer) {
        timers.clearTimeout(session.connectTimer);
        session.connectTimer = null;
      }
      state.phase = 'playing';
      state.autoplayBlocked = false;
      state.errorReason = null;
      emit();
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

    on('ended', () => {
      if (mine !== generation) return;
      const dur = media.duration;
      if (Number.isFinite(dur) && dur > 0) {
        cleanupActive();
        state.phase = 'stopped';
        state.nowPlaying = null;
        emit();
        return;
      }
      if (!session.started) {
        fail('playback-failed', { retryable: true });
        return;
      }
      scheduleReconnect(session, mine, channel);
    });
  }

  function scheduleReconnect(session, mine, channel) {
    if (mine !== generation) return;
    if (session.retryIndex >= RECONNECT_DELAYS_MS.length) {
      fail('reconnect-exhausted', { retryable: true });
      return;
    }
    const delay = RECONNECT_DELAYS_MS[session.retryIndex];
    session.retryIndex += 1;
    state.phase = 'connecting';
    emit();
    session.retryTimer = timers.setTimeout(() => {
      if (mine !== generation) return;
      startSession(channel, session.retryIndex);
    }, delay);
  }

  function startPlainAudio(session, mine, channel, icyUnavailableReason = true) {
    if (mine !== generation) return;
    if (!session.media) {
      fail('audio-unavailable', { retryable: false });
      return;
    }
    if (icyUnavailableReason) state.icyState = 'unavailable';
    state.nowPlaying = null;
    session.lastBufferedEnd = 0;
    armConnectTimer(session, mine);
    session.media.src = channel.url;
    session.media.load?.();
    requestAudioPlay(session, mine);
    emit();
  }

  async function pumpIcyAdts(session, mine, channel, fetchRes) {
    const sink = makeSink({
      media: session.media,
      scope,
      onFailure: () => {
        if (mine === generation) {
          session.sink?.close();
          session.sink = null;
          startPlainAudio(session, mine, channel, true);
        }
      },
    });
    session.sink = sink;
    const opened = await sink.open();
    if (mine !== generation) return;
    if (!opened) {
      await fetchRes.reader.cancel?.().catch((err) => log.info(`icy cancel (${err && err.name})`));
      startPlainAudio(session, mine, channel, true);
      return;
    }

    const transmuxer = new Transmuxer({
      emit: (seg) => {
        if (mine !== generation) return;
        if (seg.init) {
          if (sink.init(seg.track, seg.mime, seg.bytes) === 'unsupported') {
            startPlainAudio(session, mine, channel, true);
          }
          return;
        }
        sink.append(seg.track, seg.bytes, seg.start, seg.end);
      },
      onRefuse: () => {
        if (mine === generation) startPlainAudio(session, mine, channel, true);
      },
    });
    transmuxer.program({ hasVideo: false, hasAudio: true });
    const adts = new AdtsReader((frame) => transmuxer.audio(frame));
    const demux = createIcyDemuxer({
      metaint: fetchRes.metaint,
      onAudio: (audioBytes) => {
        if (mine !== generation) return;
        if (!session.started) armConnectTimer(session, mine);
        adts.push(audioBytes);
        transmuxer.flush();
      },
      onTitle: (title) => {
        if (mine !== generation) return;
        state.nowPlaying = title;
        emit();
      },
      onMalformed: () => {
        if (mine === generation) startPlainAudio(session, mine, channel, true);
      },
    });

    state.icyState = 'live';
    emit();
    requestAudioPlay(session, mine);

    try {
      for (;;) {
        const { done, value } = await fetchRes.reader.read();
        if (mine !== generation) return;
        if (done) {
          demux.end();
          transmuxer.flush(true);
          if (session.started) scheduleReconnect(session, mine, channel);
          else fail('stream-ended', { retryable: true });
          return;
        }
        demux.push(value);
      }
    } catch (error) {
      if (mine !== generation || error?.name === 'AbortError') return;
      if (session.started) scheduleReconnect(session, mine, channel);
      else fail('network-failed', { retryable: true });
    }
  }

  async function startSession(channel, retryIndex = 0) {
    cleanupActive();
    const mine = generation;
    currentChannel = channel;
    state.phase = 'connecting';
    state.channelId = channel.id;
    state.stationTitle = channel.title || channel.url;
    state.url = channel.url;
    state.nowPlaying = null;
    state.icyState = 'none';
    state.autoplayBlocked = false;
    state.errorReason = null;
    state.retryable = false;
    emit();

    if (/^rtsp:\/\//iu.test(channel.url)) {
      fail('rtsp-unsupported', { retryable: false });
      return;
    }
    if (pageProtocol === 'https:' && /^http:\/\//iu.test(channel.url)) {
      fail('mixed-content', { retryable: false });
      return;
    }

    const media = audioFactory();
    if (!media) {
      fail('audio-unavailable', { retryable: false });
      return;
    }

    const session = {
      media,
      abort: new AbortController(),
      connectTimer: null,
      retryTimer: null,
      sink: null,
      listeners: [],
      started: false,
      lastBufferedEnd: 0,
      retryIndex,
    };
    active = session;
    attachMediaEvents(session, mine, channel);
    armConnectTimer(session, mine);

    const icyRes = await openIcyRadioFetch({
      url: channel.url,
      fetchImpl,
      signal: session.abort.signal,
      pageProtocol,
    });
    if (mine !== generation) return;

    if (!icyRes.ok) {
      if (icyRes.reason === 'aborted') return;
      if (icyRes.reason === 'mixed-content') {
        fail('mixed-content', { retryable: false });
        return;
      }
      if (icyRes.reason === 'http-transient') {
        scheduleReconnect(session, mine, channel);
        return;
      }
      if (icyRes.reason === 'http-terminal') {
        fail(`http-${icyRes.status}`, { retryable: false });
        return;
      }
      // cors-or-network or no-metaint: probe plain audio path independently without ICY header.
      startPlainAudio(session, mine, channel, true);
      return;
    }

    const ct = icyRes.contentType.toLowerCase();
    const SourceCtor = mediaSourceClass(scope);
    const canAdtsMse = Boolean(SourceCtor?.isTypeSupported?.('audio/mp4; codecs="mp4a.40.2"'));
    if ((ct.includes('aac') || ct.includes('aacp')) && canAdtsMse) {
      await pumpIcyAdts(session, mine, channel, icyRes);
      return;
    }

    // For MP3 / unsupported MSE audio container, do not feed unknown interleaved bytes; fall back cleanly.
    await icyRes.reader.cancel?.().catch((err) => log.info(`icy cancel (${err && err.name})`));
    startPlainAudio(session, mine, channel, true);
  }

  return Object.freeze({
    get state() {
      return { ...state };
    },
    play(channel) {
      if (!channel || !channel.url) return;
      startSession(channel, 0);
    },
    stop,
    retry() {
      if (currentChannel) startSession(currentChannel, 0);
    },
    resumeAfterGesture() {
      if (active) requestAudioPlay(active, generation);
    },
  });
}
