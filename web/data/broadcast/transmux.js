import { fragment, initSegment } from './fmp4.js';
import { AdtsReader, audioConfigOf, parseSps, TsDemux, wrap33 } from './ts-demux.js';

// The transmuxer of the broadcast player: samples of ts-demux.js leave as fragmented MP4 on one shared
// timeline, one fragment stream per track. TS supplies the clock; ADTS has none, so a sound-only body
// counts its samples. Only H.264 and AAC-LC, the codecs DEVICE-EXCHANGE 7.6 names, are taken; anything
// else is refused, never guessed at.

export const mediaTypes = Object.freeze({ audio: 'audio/aac', video: 'video/mp2t' });

const clock = 90000;
const audioFrameSamples = 1024;
const rebaseBack = clock;
const rebaseForward = 15 * clock;
const audioFlushFrames = 4;
const audioWaitTicks = 1.5 * clock;
const defaultVideoDuration = 3600;

// A 33-bit PES timestamp brought next to the one before it, so the wrap after 26.5 hours is no jump.
export function unwrap(value, reference) {
  let result = value;
  while (result - reference > wrap33 / 2) result -= wrap33;
  while (reference - result > wrap33 / 2) result += wrap33;
  return result;
}

const sameBytes = (left, right) => left && right && left.length === right.length && left.every((value, index) => value === right[index]);

// emit({ track, init, bytes, mime }) for an init segment; emit({ track, bytes, start, end }) for a
// fragment, start and end in seconds of the session timeline. onRefuse(reason) for a codec outside 7.6.
export class Transmuxer {
  constructor({ emit, onRefuse = () => {} }) {
    this.emit = emit;
    this.onRefuse = onRefuse;
    this.hasVideo = false;
    this.hasAudio = false;
    this.offset = null;
    this.endTicks = 0;
    this.videoTrack = { held: null, ready: [], sequence: 1, sps: null, pps: null, lastRaw: null, lastTicks: null, opened: false };
    this.audioTrack = { ready: [], sequence: 1, config: null, nextTime: null, timescale: 0, lastRaw: null, lastTicks: null, opened: false };
    this.audioMissing = false;
    this.refused = false;
    this.stats = { videoSamples: 0, audioSamples: 0, fragments: 0, rebases: 0, gaps: 0 };
  }

  program({ hasVideo, hasAudio }) {
    this.hasVideo = hasVideo;
    this.hasAudio = hasAudio;
  }

  refuse(reason) {
    if (this.refused) return;
    this.refused = true;
    this.onRefuse(reason);
  }

  // Both inits leave together: a MediaSource needs every SourceBuffer before the first segment of any.
  openIfReady() {
    const videoKnown = !this.hasVideo || this.videoTrack.sps;
    const audioKnown = !this.hasAudio || this.audioTrack.config || this.audioMissing;
    if (!videoKnown || !audioKnown) return false;
    if (this.hasVideo && !this.videoTrack.opened) this.openVideo();
    if (this.hasAudio && this.audioTrack.config && !this.audioTrack.opened) this.openAudio();
    return true;
  }

  openVideo() {
    const track = this.videoTrack;
    const info = parseSps(track.sps);
    track.opened = true;
    this.emit({
      track: 'video',
      init: true,
      mime: `video/mp4; codecs="${info.codec}"`,
      bytes: initSegment({ kind: 'video', timescale: clock, width: info.width, height: info.height, sps: track.sps, pps: track.pps }),
    });
  }

  openAudio() {
    const track = this.audioTrack;
    track.opened = true;
    this.emit({
      track: 'audio',
      init: true,
      mime: `audio/mp4; codecs="mp4a.40.${track.config.objectType}"`,
      bytes: initSegment({
        kind: 'audio',
        timescale: track.config.sampleRate,
        channels: track.config.channels,
        sampleRate: track.config.sampleRate,
        audioSpecificConfig: track.config.audioSpecificConfig,
      }),
    });
  }

  // A stream timestamp on the session timeline. A jump back, or far forward, is a replacement upload
  // (item N): the new timeline continues where the old one ended. A shorter jump forward stays a gap the
  // player seeks over.
  ticks(track, raw) {
    const value = track.lastRaw === null ? raw : unwrap(raw, track.lastRaw);
    track.lastRaw = value;
    if (this.offset === null) this.offset = -value;
    let time = value + this.offset;
    if (track.lastTicks !== null && (time - track.lastTicks < -rebaseBack || time - track.lastTicks > rebaseForward)) {
      this.offset = this.endTicks - value;
      time = this.endTicks;
      this.stats.rebases += 1;
    }
    return time;
  }

  video(unit) {
    const track = this.videoTrack;
    if ((!sameBytes(unit.sps, track.sps) || !sameBytes(unit.pps, track.pps)) && unit.sps && unit.pps) {
      this.pushVideoHeld();
      this.flushVideo();
      track.sps = unit.sps;
      track.pps = unit.pps;
      track.opened = false;
    }
    if (!track.sps) return;
    const dts = this.ticks(track, unit.dts);
    track.lastTicks = dts;
    const cts = Math.round(unwrap(unit.pts, unit.dts) - unit.dts);
    let size = 0;
    const parts = [];
    for (const nal of unit.nals) {
      size += 4 + nal.length;
      parts.push(Uint8Array.of(nal.length >>> 24, (nal.length >>> 16) & 0xff, (nal.length >>> 8) & 0xff, nal.length & 0xff), nal);
    }
    const sample = { dts, cts, key: unit.key, size, parts, duration: defaultVideoDuration };
    if (track.held) {
      const delta = Math.round(dts - track.held.dts);
      track.held.duration = delta > 0 && delta < clock ? delta : defaultVideoDuration;
      track.ready.push(track.held);
    }
    track.held = sample;
    this.endTicks = Math.max(this.endTicks, dts + defaultVideoDuration);
  }

  pushVideoHeld() {
    const track = this.videoTrack;
    if (track.held) {
      track.ready.push(track.held);
      track.held = null;
    }
  }

  // A TS frame carries its PTS; a frame of a sound-only body has none.
  audio(frame) {
    const track = this.audioTrack;
    const config = audioConfigOf(frame.header);
    if (config.objectType !== 2) {
      this.refuse('audio-object-type');
      return;
    }
    if (!track.config || track.config.sampleRate !== config.sampleRate || track.config.channels !== config.channels) {
      this.flushAudio();
      track.nextTime = track.nextTime === null ? null : Math.round((track.nextTime / track.timescale) * config.sampleRate);
      track.config = config;
      track.opened = false;
    }
    track.timescale = config.sampleRate;
    if (frame.pts !== undefined) {
      if (this.hasVideo && this.offset === null) return;
      const time = this.ticks(track, frame.pts);
      if (time < 0) return;
      track.lastTicks = time;
      const asked = Math.round((time / clock) * track.timescale);
      if (track.nextTime === null || Math.abs(asked - track.nextTime) > 3 * audioFrameSamples) {
        if (track.nextTime !== null) this.stats.gaps += 1;
        track.nextTime = asked;
      }
    } else if (track.nextTime === null) {
      track.nextTime = 0;
    }
    const start = track.nextTime;
    track.nextTime += audioFrameSamples;
    track.ready.push({ time: start, duration: audioFrameSamples, size: frame.payload.length, key: true, cts: 0, parts: [frame.payload] });
    this.endTicks = Math.max(this.endTicks, (track.nextTime / track.timescale) * clock);
  }

  flushVideo() {
    const track = this.videoTrack;
    if (track.ready.length === 0) return;
    const samples = track.ready;
    track.ready = [];
    const base = Math.max(0, Math.round(samples[0].dts));
    const bytes = fragment(track.sequence++, samples, base);
    this.stats.videoSamples += samples.length;
    this.stats.fragments += 1;
    const last = samples[samples.length - 1];
    this.emit({ track: 'video', bytes, start: base / clock, end: (last.dts + last.duration) / clock });
  }

  flushAudio() {
    const track = this.audioTrack;
    if (track.ready.length === 0) return;
    const samples = track.ready;
    track.ready = [];
    // A run with a gap inside leaves as separate fragments: a fragment's samples are contiguous.
    let from = 0;
    for (let i = 1; i <= samples.length; i += 1) {
      if (i === samples.length || samples[i].time !== samples[i - 1].time + audioFrameSamples) {
        const run = samples.slice(from, i);
        const bytes = fragment(track.sequence++, run, run[0].time);
        this.stats.audioSamples += run.length;
        this.stats.fragments += 1;
        this.emit({ track: 'audio', bytes, start: run[0].time / track.timescale, end: (run[run.length - 1].time + audioFrameSamples) / track.timescale });
        from = i;
      }
    }
  }

  // After each read. Fragments leave only once the inits have.
  flush(final = false) {
    if (this.refused) return;
    if (!this.openIfReady()) {
      // A program that names audio which never comes still shows its picture.
      const track = this.videoTrack;
      if (this.hasAudio && !this.audioTrack.config && track.held && track.ready.length && track.held.dts - track.ready[0].dts > audioWaitTicks) {
        this.audioMissing = true;
        this.openIfReady();
      } else {
        return;
      }
    }
    if (this.hasVideo) {
      if (!this.videoTrack.opened) this.openVideo();
      this.flushVideo();
    }
    if (this.hasAudio && this.audioTrack.config) {
      if (!this.audioTrack.opened) this.openAudio();
      if (final || this.audioTrack.ready.length >= audioFlushFrames) this.flushAudio();
    }
  }
}

// One body of one connection: clear bytes in, Transmuxer calls out. Null for a media type outside 7.6.
export function bodyParser(mediaType, transmuxer) {
  if (mediaType === mediaTypes.audio) {
    transmuxer.program({ hasVideo: false, hasAudio: true });
    const reader = new AdtsReader((frame) => transmuxer.audio(frame));
    return Object.freeze({
      push(bytes) {
        reader.push(bytes);
        transmuxer.flush();
      },
      end: () => transmuxer.flush(true),
    });
  }
  if (mediaType === mediaTypes.video) {
    const demux = new TsDemux({
      onProgram: (program) => transmuxer.program(program),
      onVideo: (unit) => transmuxer.video(unit),
      onAudio: (frame) => transmuxer.audio(frame),
    });
    return Object.freeze({
      push(bytes) {
        demux.push(bytes);
        transmuxer.flush();
      },
      end: () => transmuxer.flush(true),
    });
  }
  return null;
}
