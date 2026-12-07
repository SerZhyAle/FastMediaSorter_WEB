// Pure-JS Standard MIDI File (SMF 0 and 1) parser and Web Audio polyphonic synthesizer
// (matrix row 158, F158), exposing an HTMLMediaElement-compatible adapter for createPlayerControl.

import { log } from './log.js';

export function isMidiBytes(bytes) {
  return Boolean(bytes && bytes.length >= 4 && bytes[0] === 0x4d && bytes[1] === 0x54 && bytes[2] === 0x68 && bytes[3] === 0x64);
}

export function isMidiFileName(name) {
  return /\.(?:mid|midi)$/iu.test(String(name || ''));
}

function u16(bytes, at) { return (bytes[at] << 8) | bytes[at + 1]; }
function u32(bytes, at) { return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0; }

function readVlq(bytes, pos, end) {
  let value = 0;
  let cur = pos;
  while (cur < end) {
    const b = bytes[cur];
    cur += 1;
    value = (value << 7) | (b & 0x7f);
    if ((b & 0x80) === 0) return { value, next: cur };
  }
  return { value, next: cur };
}

function parseTrackEvents(bytes, start, end) {
  const events = [];
  let pos = start;
  let tick = 0;
  let runningStatus = 0;
  while (pos < end) {
    const vlq = readVlq(bytes, pos, end);
    tick += vlq.value;
    pos = vlq.next;
    if (pos >= end) break;
    let status = bytes[pos];
    if (status < 0x80) {
      if (!runningStatus) break;
      status = runningStatus;
    } else {
      pos += 1;
      if (status < 0xf0) runningStatus = status;
    }
    if (status === 0xff) {
      if (pos >= end) break;
      const metaType = bytes[pos];
      pos += 1;
      const lenInfo = readVlq(bytes, pos, end);
      pos = lenInfo.next;
      const dataEnd = Math.min(end, pos + lenInfo.value);
      if (metaType === 0x51 && dataEnd - pos >= 3) {
        const usPerQuarter = (bytes[pos] << 16) | (bytes[pos + 1] << 8) | bytes[pos + 2];
        events.push({ tick, kind: 'tempo', usPerQuarter });
      } else if (metaType === 0x2f) {
        events.push({ tick, kind: 'eot' });
        break;
      }
      pos = dataEnd;
    } else if (status === 0xf0 || status === 0xf7) {
      const lenInfo = readVlq(bytes, pos, end);
      pos = Math.min(end, lenInfo.next + lenInfo.value);
    } else {
      const type = status & 0xf0;
      const channel = status & 0x0f;
      const data1 = pos < end ? bytes[pos++] : 0;
      const needsSecond = type !== 0xc0 && type !== 0xd0;
      const data2 = needsSecond && pos < end ? bytes[pos++] : 0;
      if (type === 0x90 && data2 > 0) events.push({ tick, kind: 'noteOn', channel, note: data1, velocity: data2 });
      else if (type === 0x80 || (type === 0x90 && data2 === 0)) events.push({ tick, kind: 'noteOff', channel, note: data1 });
      else if (type === 0xc0) events.push({ tick, kind: 'program', channel, program: data1 });
    }
  }
  return events;
}

export function parseMidi(bytes) {
  if (!isMidiBytes(bytes) || bytes.length < 14) throw new Error('Invalid MIDI header');
  const hdrLen = u32(bytes, 4);
  const format = u16(bytes, 8);
  const trackCount = u16(bytes, 10);
  const division = u16(bytes, 12);
  if (division & 0x8000) throw new Error('SMPTE MIDI timing is not supported');
  const ticksPerQuarter = Math.max(1, division);
  let pos = 8 + hdrLen;
  const rawEvents = [];
  for (let t = 0; t < trackCount && pos + 8 <= bytes.length; t += 1) {
    const chunkId = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
    const chunkLen = u32(bytes, pos + 4);
    const bodyStart = pos + 8;
    const bodyEnd = Math.min(bytes.length, bodyStart + chunkLen);
    if (chunkId === 'MTrk') {
      for (const ev of parseTrackEvents(bytes, bodyStart, bodyEnd)) rawEvents.push(ev);
    }
    pos = bodyEnd;
  }
  rawEvents.sort((a, b) => a.tick - b.tick);

  // Convert ticks to seconds using tempo map (default 120 BPM = 500000 us/quarter).
  let usPerQuarter = 500000;
  let lastTick = 0;
  let elapsedSec = 0;
  const activeNotes = new Map();
  const channelPrograms = new Uint8Array(16);
  const notes = [];
  for (const ev of rawEvents) {
    if (ev.tick > lastTick) {
      elapsedSec += ((ev.tick - lastTick) * usPerQuarter) / (ticksPerQuarter * 1e6);
      lastTick = ev.tick;
    }
    if (ev.kind === 'tempo') {
      usPerQuarter = ev.usPerQuarter || 500000;
    } else if (ev.kind === 'program') {
      channelPrograms[ev.channel] = ev.program;
    } else if (ev.kind === 'noteOn') {
      const key = `${ev.channel}:${ev.note}`;
      activeNotes.set(key, { start: elapsedSec, note: ev.note, velocity: ev.velocity, channel: ev.channel, program: channelPrograms[ev.channel] });
    } else if (ev.kind === 'noteOff') {
      const key = `${ev.channel}:${ev.note}`;
      const started = activeNotes.get(key);
      if (started) {
        activeNotes.delete(key);
        notes.push({ ...started, end: Math.max(started.start + 0.05, elapsedSec) });
      }
    }
  }
  for (const started of activeNotes.values()) {
    notes.push({ ...started, end: Math.max(started.start + 0.25, elapsedSec) });
  }
  notes.sort((a, b) => a.start - b.start);
  const lastEnd = notes.reduce((acc, n) => Math.max(acc, n.end), elapsedSec);
  return { format, trackCount, ticksPerQuarter, duration: Math.max(0.1, lastEnd), notes };
}

function midiNoteToHz(note) {
  return 440 * (2 ** ((note - 69) / 12));
}

function waveformForProgram(program, channel) {
  if (channel === 9) return 'triangle';
  if (program < 24) return 'triangle';
  if (program < 56) return 'sawtooth';
  return 'sine';
}

export function createMidiMediaAdapter({ bytes = null, AudioContextCtor = globalThis.AudioContext || globalThis.webkitAudioContext } = {}) {
  let parsed = null;
  let parseError = null;
  if (bytes !== null && bytes !== undefined) {
    try {
      parsed = parseMidi(bytes);
    } catch (error) {
      parseError = error;
    }
  }
  const listeners = new Map();
  let ctx = null;
  let masterGain = null;
  let timer = null;
  let lastWall = 0;
  let nextNoteIdx = 0;
  let currentTime = 0;
  let paused = true;
  let ended = false;
  let playbackRate = 1;
  let volume = 1;
  let muted = false;
  const activeVoices = new Set();

  const emit = (type) => {
    for (const handler of listeners.get(type) ?? []) {
      try {
        handler({ type, target: adapter });
      } catch (error) {
        log.warn(`MIDI listener error (${error && error.name})`);
      }
    }
  };

  function stopVoices() {
    for (const osc of activeVoices) {
      try { osc.stop(); } catch { /* already stopped */ }
    }
    activeVoices.clear();
  }

  function ensureAudio() {
    if (!ctx && typeof AudioContextCtor === 'function') {
      ctx = new AudioContextCtor();
      masterGain = ctx.createGain();
      masterGain.gain.value = muted ? 0 : volume * 0.25;
      masterGain.connect(ctx.destination);
    }
    if (ctx && ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      Promise.resolve(ctx.resume()).catch((error) => log.info(`MIDI AudioContext resume skipped (${error && error.name})`));
    }
  }

  function triggerNote(noteObj) {
    if (!ctx || !masterGain) return;
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    const now = ctx.currentTime;
    const dur = Math.max(0.06, (noteObj.end - noteObj.start) / playbackRate);
    const amp = Math.max(0.05, Math.min(1, noteObj.velocity / 127)) * 0.35;
    osc.type = waveformForProgram(noteObj.program, noteObj.channel);
    osc.frequency.setValueAtTime(midiNoteToHz(noteObj.note), now);
    env.gain.setValueAtTime(0.001, now);
    env.gain.linearRampToValueAtTime(amp, now + 0.015);
    env.gain.exponentialRampToValueAtTime(0.001, now + dur);
    osc.connect(env);
    env.connect(masterGain);
    activeVoices.add(osc);
    osc.onended = () => activeVoices.delete(osc);
    osc.start(now);
    osc.stop(now + dur + 0.02);
  }

  function advance() {
    if (paused || !parsed) return;
    const nowWall = Date.now();
    const dt = Math.min(0.2, (nowWall - lastWall) / 1000) * playbackRate;
    lastWall = nowWall;
    const prevTime = currentTime;
    currentTime = Math.min(parsed.duration, currentTime + dt);
    while (nextNoteIdx < parsed.notes.length && parsed.notes[nextNoteIdx].start <= currentTime) {
      if (parsed.notes[nextNoteIdx].start >= prevTime - 0.05) triggerNote(parsed.notes[nextNoteIdx]);
      nextNoteIdx += 1;
    }
    emit('timeupdate');
    if (currentTime >= parsed.duration) {
      paused = true;
      ended = true;
      clearInterval(timer);
      timer = null;
      emit('pause');
      emit('ended');
    }
  }

  function syncNoteCursor() {
    if (!parsed) return;
    nextNoteIdx = parsed.notes.findIndex((n) => n.start >= currentTime);
    if (nextNoteIdx < 0) nextNoteIdx = parsed.notes.length;
  }

  const adapter = {
    videoWidth: 0,
    videoHeight: 0,
    get duration() { return parsed ? parsed.duration : 0; },
    get currentTime() { return currentTime; },
    set currentTime(val) {
      if (!parsed) return;
      currentTime = Math.max(0, Math.min(parsed.duration, Number(val) || 0));
      ended = false;
      stopVoices();
      syncNoteCursor();
      emit('seeked');
      emit('timeupdate');
    },
    get paused() { return paused; },
    get ended() { return ended; },
    get playbackRate() { return playbackRate; },
    set playbackRate(val) {
      playbackRate = Math.max(0.25, Math.min(4, Number(val) || 1));
      emit('ratechange');
    },
    get volume() { return volume; },
    set volume(val) {
      volume = Math.max(0, Math.min(1, Number(val) || 0));
      if (masterGain) masterGain.gain.value = muted ? 0 : volume * 0.25;
      emit('volumechange');
    },
    get muted() { return muted; },
    set muted(val) {
      muted = Boolean(val);
      if (masterGain) masterGain.gain.value = muted ? 0 : volume * 0.25;
      emit('volumechange');
    },
    get error() { return parseError ? { code: 3 } : null; },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(handler);
    },
    removeEventListener(type, handler) {
      if (!listeners.has(type)) return;
      listeners.set(type, listeners.get(type).filter((h) => h !== handler));
    },
    play() {
      if (parseError || !parsed) {
        emit('error');
        return Promise.reject(parseError ?? new Error('MIDI decode error'));
      }
      if (ended) {
        currentTime = 0;
        ended = false;
        syncNoteCursor();
      }
      ensureAudio();
      if (!paused) return Promise.resolve();
      paused = false;
      lastWall = Date.now();
      timer = setInterval(advance, 50);
      emit('play');
      return Promise.resolve();
    },
    pause() {
      if (paused) return;
      paused = true;
      if (timer) { clearInterval(timer); timer = null; }
      stopVoices();
      emit('pause');
    },
    removeAttribute() { /* virtual adapter */ },
    load() {
      stopVoices();
      if (ctx && typeof ctx.close === 'function') {
        Promise.resolve(ctx.close()).catch((error) => log.info(`MIDI AudioContext close skipped (${error && error.name})`));
      }
      ctx = null;
      masterGain = null;
    },
    initSignals() {
      if (parseError) {
        emit('error');
      } else if (parsed) {
        emit('loadedmetadata');
        emit('durationchange');
      }
    },
    loadBytes(nextBytes) {
      if (!paused) {
        paused = true;
        if (timer) { clearInterval(timer); timer = null; }
      }
      stopVoices();
      currentTime = 0;
      ended = false;
      nextNoteIdx = 0;
      parseError = null;
      parsed = null;
      try {
        parsed = parseMidi(nextBytes);
      } catch (error) {
        parseError = error;
      }
      adapter.initSignals();
    },
  };
  return adapter;
}
