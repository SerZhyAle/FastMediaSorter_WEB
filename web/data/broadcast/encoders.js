import { log } from '../log.js';

// Encoding for a broadcast this browser sends (LIVE-BROADCAST item AB, DEVICE-EXCHANGE item GX).
// WebCodecs gives whole ADTS AAC-LC frames and Annex B H.264 straight from the engine, the shapes
// 7.6 carries; MediaRecorder never gives ADTS or MPEG-TS. Tracks are read with
// MediaStreamTrackProcessor, which only Chromium exposes on a page: an engine without it reports the
// mode unavailable instead of guessing. Every check here is report-only and never asks a permission.

export const sources = Object.freeze(['mic', 'camera', 'screen', 'file']);

export const BroadcastMode = Object.freeze({
  AUDIO_ONLY: 'AUDIO_ONLY',
  VIDEO_AUDIO: 'VIDEO_AUDIO',
  VIDEO_ONLY: 'VIDEO_ONLY',
});

export const modes = Object.freeze(Object.values(BroadcastMode));

export const contentTypes = Object.freeze({
  [BroadcastMode.AUDIO_ONLY]: 'audio/aac',
  [BroadcastMode.VIDEO_AUDIO]: 'video/mp2t',
  [BroadcastMode.VIDEO_ONLY]: 'video/mp2t',
});

export const sourceModes = Object.freeze({
  mic: Object.freeze([BroadcastMode.AUDIO_ONLY]),
  camera: Object.freeze([BroadcastMode.VIDEO_AUDIO, BroadcastMode.VIDEO_ONLY]),
  screen: Object.freeze([BroadcastMode.VIDEO_AUDIO, BroadcastMode.VIDEO_ONLY]),
  file: modes,
});

export const keyframeIntervalMs = 2000;
export const keyframeHintMinIntervalMs = 250;

// 128 kbps: the Chromium AAC encoder measured on Windows refused 64 kbps.
export const audioSettings = Object.freeze({ codec: 'mp4a.40.2', bitrate: 128000, sampleRate: 48000, numberOfChannels: 2 });

export const videoSettings = Object.freeze({ maxWidth: 1280, maxHeight: 720, bitrate: 2500000, framerate: 30 });

// Constrained baseline, main and high profile at level 3.1, which holds 1280x720 at 30 frames a second.
export const h264Codecs = Object.freeze(['avc1.42E01F', 'avc1.4D401F', 'avc1.64001F']);

export const EncoderGap = Object.freeze({
  NO_WEBCODECS: 'no-webcodecs',
  NO_AAC: 'no-aac-encoder',
  NO_H264: 'no-h264-encoder',
  NO_TRACK_READER: 'no-track-reader',
});

export const SourceGap = Object.freeze({
  NO_USER_MEDIA: 'no-user-media',
  NO_DISPLAY_MEDIA: 'no-display-media',
  NO_ELEMENT_CAPTURE: 'no-element-capture',
});

export const CaptureFailure = Object.freeze({ DENIED: 'denied', CANCELLED: 'cancelled', UNAVAILABLE: 'unavailable' });

export const PipelineFailure = Object.freeze({
  NO_TRACK: 'no-track',
  NO_TRACK_READER: 'no-track-reader',
  NO_H264: 'no-h264-encoder',
  AUDIO_FORMAT: 'audio-format',
  ENCODER: 'encoder',
  READER: 'reader',
  SOURCE_ENDED: 'source-ended',
});

// Forced a little early: forcing at the first frame at or past the interval would land up to one
// frame period beyond the 2 s ceiling.
const keyframeDueMs = keyframeIntervalMs - 100;
const maxVideoQueue = 3;
const maxAudioQueue = 64;
const repeatTickMs = 100;

const now = () => globalThis.performance.now();

export function videoConfig(codec, width, height) {
  return {
    codec,
    width,
    height,
    bitrate: videoSettings.bitrate,
    framerate: videoSettings.framerate,
    latencyMode: 'realtime',
    avc: { format: 'annexb' },
  };
}

export function audioConfig(sampleRate = audioSettings.sampleRate, numberOfChannels = audioSettings.numberOfChannels) {
  return { codec: audioSettings.codec, sampleRate, numberOfChannels, bitrate: audioSettings.bitrate, aac: { format: 'adts' } };
}

// The encoded size of a source picture: within 1280x720 on its long and short side (a portrait camera
// stays portrait), aspect kept, both sides even as 4:2:0 H.264 needs.
export function fitVideoSize(width, height) {
  if (!(width > 0 && height > 0)) return { width: videoSettings.maxWidth, height: videoSettings.maxHeight };
  const scale = Math.min(1, videoSettings.maxWidth / Math.max(width, height), videoSettings.maxHeight / Math.min(width, height));
  const even = (side) => Math.max(2, Math.round((side * scale) / 2) * 2);
  return { width: even(width), height: even(height) };
}

async function supported(Codec, config) {
  try {
    const result = await Codec.isConfigSupported(config);
    return Boolean(result && result.supported);
  } catch (error) {
    log.info(`encoder configuration check refused (${error && error.name})`);
    return false;
  }
}

// The first H.264 codec string this engine encodes at the given size, or null.
export async function pickH264Codec(width, height, scope = globalThis) {
  if (typeof scope.VideoEncoder?.isConfigSupported !== 'function') return null;
  for (const codec of h264Codecs) {
    if (await supported(scope.VideoEncoder, videoConfig(codec, width, height))) return codec;
  }
  return null;
}

// Per mode { available, reason }, reason one of EncoderGap or null.
export async function encoderSupport(scope = globalThis) {
  const audioCodecs = typeof scope.AudioEncoder?.isConfigSupported === 'function';
  const videoCodecs = typeof scope.VideoEncoder?.isConfigSupported === 'function';
  const aac = audioCodecs && await supported(scope.AudioEncoder, audioConfig());
  const h264 = videoCodecs && (await pickH264Codec(videoSettings.maxWidth, videoSettings.maxHeight, scope)) !== null;
  const reader = typeof scope.MediaStreamTrackProcessor === 'function';
  const verdict = (needsAudio, needsVideo) => {
    let reason = null;
    if ((needsAudio && !audioCodecs) || (needsVideo && !videoCodecs)) reason = EncoderGap.NO_WEBCODECS;
    else if (needsVideo && !h264) reason = EncoderGap.NO_H264;
    else if (needsAudio && !aac) reason = EncoderGap.NO_AAC;
    else if (!reader) reason = EncoderGap.NO_TRACK_READER;
    return Object.freeze({ available: reason === null, reason });
  };
  return Object.freeze({
    [BroadcastMode.AUDIO_ONLY]: verdict(true, false),
    [BroadcastMode.VIDEO_AUDIO]: verdict(true, true),
    [BroadcastMode.VIDEO_ONLY]: verdict(false, true),
  });
}

// Per source { available, reason }, reason one of SourceGap or null. Android Chromium has no
// getDisplayMedia, so its screen source stays visible and disabled.
export function sourceSupport(scope = globalThis) {
  const devices = scope.navigator?.mediaDevices;
  const userMedia = typeof devices?.getUserMedia === 'function';
  const displayMedia = typeof devices?.getDisplayMedia === 'function';
  const elementCapture = typeof scope.HTMLMediaElement?.prototype?.captureStream === 'function';
  const entry = (available, gap) => Object.freeze({ available, reason: available ? null : gap });
  return Object.freeze({
    mic: entry(userMedia, SourceGap.NO_USER_MEDIA),
    camera: entry(userMedia, SourceGap.NO_USER_MEDIA),
    screen: entry(displayMedia, SourceGap.NO_DISPLAY_MEDIA),
    file: entry(elementCapture, SourceGap.NO_ELEMENT_CAPTURE),
  });
}

function captureFailure(error) {
  if (error && error.name === 'NotAllowedError') return CaptureFailure.DENIED;
  if (error && error.name === 'AbortError') return CaptureFailure.CANCELLED;
  return CaptureFailure.UNAVAILABLE;
}

function stopTracks(stream) {
  for (const track of stream.getTracks()) track.stop();
}

async function openFile(file, withVideo, scope) {
  const doc = scope.document;
  const urls = scope.URL ?? globalThis.URL;
  if (!file || !doc || typeof scope.HTMLMediaElement?.prototype?.captureStream !== 'function') {
    return { ok: false, reason: CaptureFailure.UNAVAILABLE };
  }
  const element = doc.createElement(withVideo ? 'video' : 'audio');
  const objectUrl = urls.createObjectURL(file);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    element.pause();
    element.removeAttribute('src');
    element.load();
    urls.revokeObjectURL(objectUrl);
  };
  element.preload = 'auto';
  element.playsInline = true;
  element.src = objectUrl;
  try {
    await element.play();
    const stream = element.captureStream();
    return {
      ok: true,
      stream,
      requestKeyframe() {
      if (state !== 'running' || !videoTrack) return false;
      const lane = lanes.find((entry) => entry.kind === 'video');
      return lane ? Boolean(lane.requestKeyframe()) : false;
    },

    stop() {
        stopTracks(stream);
        release();
      },
    };
  } catch (error) {
    release();
    log.info(`broadcast file did not play (${error && error.name})`);
    return { ok: false, reason: captureFailure(error) };
  }
}

// { ok: true, stream, stop() } or { ok: false, reason } with a CaptureFailure. A file plays in a
// detached media element from an object URL, revoked on stop.
export async function openCapture({ source, mode, file = null, scope = globalThis }) {
  if (!Object.hasOwn(sourceModes, source) || !sourceModes[source].includes(mode)) {
    throw new TypeError('this source cannot feed this broadcast mode');
  }
  const withVideo = mode !== BroadcastMode.AUDIO_ONLY;
  const withAudio = mode !== BroadcastMode.VIDEO_ONLY;
  if (source === 'file') return openFile(file, withVideo, scope);
  const devices = scope.navigator?.mediaDevices;
  const ask = source === 'screen' ? devices?.getDisplayMedia : devices?.getUserMedia;
  if (typeof ask !== 'function') return { ok: false, reason: CaptureFailure.UNAVAILABLE };
  const frameRate = { ideal: videoSettings.framerate, max: videoSettings.framerate };
  let constraints;
  if (source === 'mic') constraints = { audio: true };
  else if (source === 'camera') {
    constraints = {
      video: { width: { ideal: videoSettings.maxWidth }, height: { ideal: videoSettings.maxHeight }, frameRate },
      audio: withAudio,
    };
  } else constraints = { video: { frameRate }, audio: withAudio };
  try {
    const stream = await ask.call(devices, constraints);
    return { ok: true, stream, stop: () => stopTracks(stream) };
  } catch (error) {
    log.info(`broadcast source ${source} was not opened (${error && error.name})`);
    return { ok: false, reason: captureFailure(error) };
  }
}

// Each track's own timestamps are anchored to one wall clock at its first sample, so audio and video
// share a timeline starting near 0 even when the engine stamps each track from a different base.
// Per track the result only grows.
function createClock() {
  let originMs = null;
  const lanes = new Map();
  return {
    anchor(lane, timestampUs, wallMs) {
      if (lanes.has(lane)) return;
      originMs ??= wallMs;
      lanes.set(lane, { firstUs: timestampUs, offsetUs: Math.round((wallMs - originMs) * 1000), lastUs: -1 });
    },
    pts(lane, timestampUs) {
      const entry = lanes.get(lane);
      let pts = entry.offsetUs + (timestampUs - entry.firstUs);
      if (pts <= entry.lastUs) pts = entry.lastUs + 1;
      entry.lastUs = pts;
      return pts;
    },
  };
}

function chunkBytes(chunk) {
  const bytes = new Uint8Array(chunk.byteLength);
  chunk.copyTo(bytes);
  return bytes;
}

// AAC-LC from the engines' encoders takes one or two channels; a multichannel file keeps its first two,
// front left and right in the usual SMPTE order.
function frontPair(data, scope) {
  const frames = data.numberOfFrames;
  const planes = new Float32Array(frames * 2);
  for (let plane = 0; plane < 2; plane += 1) {
    data.copyTo(planes.subarray(plane * frames, (plane + 1) * frames), { planeIndex: plane, format: 'f32-planar' });
  }
  return new scope.AudioData({
    format: 'f32-planar',
    sampleRate: data.sampleRate,
    numberOfFrames: frames,
    numberOfChannels: 2,
    timestamp: data.timestamp,
    data: planes,
  });
}

// stream: from openCapture. onVideo(annexB, ptsUs, isKey), onAudio(adts, ptsUs), onError(reason) with a
// PipelineFailure, called once. start() -> { ok: true, video, audio } or { ok: false, reason };
// stop() -> Promise, flushes and closes the encoders and stops the tracks.
export function createEncoderPipeline({ stream, mode, onVideo, onAudio, onError = () => {}, scope = globalThis, now: clockNow = now }) {
  if (!Object.hasOwn(contentTypes, mode)) throw new TypeError('an unknown broadcast mode');
  const videoTrack = mode === BroadcastMode.AUDIO_ONLY ? null : stream.getVideoTracks()[0] ?? null;
  const audioTrack = mode === BroadcastMode.VIDEO_ONLY ? null : stream.getAudioTracks()[0] ?? null;
  const clock = createClock();
  const lanes = [];
  const readers = [];
  let state = 'idle';
  let timer = null;
  let stopping = null;

  function fail(reason) {
    if (state !== 'running') return;
    state = 'failed';
    log.warn(`broadcast encoding stopped (${reason})`);
    onError(reason);
  }

  function encoderFailed(kind, error) {
    if (state !== 'running') return;
    log.warn(`broadcast ${kind} encoder failed (${error && error.name})`);
    fail(PipelineFailure.ENCODER);
  }

  async function finishEncoder(kind, encoder) {
    if (!encoder) return;
    if (encoder.state === 'configured') {
      await encoder.flush().catch((error) => log.info(`broadcast ${kind} encoder did not flush (${error && error.name})`));
    }
    if (encoder.state !== 'closed') encoder.close();
  }

  function videoLane() {
    let encoder = null;
    let held = null;
    let lastKeyWallMs = -Infinity;
    let lastFrameWallMs = 0;
    let pendingHintKey = false;
    let lastHintAcceptedMs = -Infinity;
    let dropped = 0;

    async function configure(frame) {
      const { width, height } = fitVideoSize(frame.displayWidth, frame.displayHeight);
      const codec = await pickH264Codec(width, height, scope);
      if (!codec) {
        fail(PipelineFailure.NO_H264);
        return false;
      }
      if (state !== 'running') return false;
      encoder = new scope.VideoEncoder({
        output: (chunk) => onVideo(chunkBytes(chunk), clock.pts('video', chunk.timestamp), chunk.type === 'key'),
        error: (error) => encoderFailed('video', error),
      });
      encoder.configure(videoConfig(codec, width, height));
      return true;
    }

    function encode(frame, wallMs, forceKey) {
      const keyFrame = forceKey || wallMs - lastKeyWallMs >= keyframeDueMs;
      // A key frame that is due is never dropped: it keeps the stream joinable within the ceiling.
      if (!keyFrame && encoder.encodeQueueSize > maxVideoQueue) {
        dropped += 1;
        if (dropped === 1 || dropped % 100 === 0) log.info(`broadcast video frames dropped behind the encoder (${dropped})`);
        return;
      }
      encoder.encode(frame, { keyFrame });
      if (keyFrame) lastKeyWallMs = wallMs;
    }

    return {
      kind: 'video',
      requestKeyframe() {
        if (state !== 'running') return false;
        const wallMs = clockNow();
        if (wallMs - lastHintAcceptedMs < keyframeHintMinIntervalMs) return false;
        lastHintAcceptedMs = wallMs;
        pendingHintKey = true;
        return true;
      },
      async handle(frame) {
        const wallMs = clockNow();
        clock.anchor('video', frame.timestamp, wallMs);
        try {
          if (!encoder && !(await configure(frame))) return;
          if (state !== 'running') return;
          const forceKey = pendingHintKey;
          pendingHintKey = false;
          encode(frame, wallMs, forceKey);
          held?.close();
          held = frame.clone();
          lastFrameWallMs = wallMs;
        } catch (error) {
          encoderFailed('video', error);
        } finally {
          frame.close();
        }
      },
      // A still screen sends few or no frames; the last picture is encoded again as a key frame so a
      // listener can still join within the ceiling, or immediately when a relay listener hint asked.
      tick() {
        if (!encoder || !held || state !== 'running') return;
        const wallMs = clockNow();
        const hinted = pendingHintKey;
        if (!hinted && (wallMs - lastKeyWallMs < keyframeDueMs || wallMs - lastFrameWallMs < repeatTickMs)) return;
        pendingHintKey = false;
        let repeat = null;
        try {
          repeat = new scope.VideoFrame(held, { timestamp: Math.round(held.timestamp + (wallMs - lastFrameWallMs) * 1000) });
          encode(repeat, wallMs, true);
        } catch (error) {
          encoderFailed('video', error);
        } finally {
          repeat?.close();
        }
      },
      async finish() {
        held?.close();
        held = null;
        await finishEncoder('video', encoder);
      },
    };
  }

  function audioLane() {
    let encoder = null;
    let dropped = 0;

    async function configure(data) {
      const config = audioConfig(data.sampleRate, Math.min(2, data.numberOfChannels));
      if (!(await supported(scope.AudioEncoder, config))) {
        fail(PipelineFailure.AUDIO_FORMAT);
        return false;
      }
      if (state !== 'running') return false;
      encoder = new scope.AudioEncoder({
        output: (chunk) => onAudio(chunkBytes(chunk), clock.pts('audio', chunk.timestamp)),
        error: (error) => encoderFailed('audio', error),
      });
      encoder.configure(config);
      return true;
    }

    return {
      kind: 'audio',
      async handle(data) {
        clock.anchor('audio', data.timestamp, now());
        let input = data;
        try {
          if (!encoder && !(await configure(data))) return;
          if (state !== 'running') return;
          if (encoder.encodeQueueSize > maxAudioQueue) {
            dropped += 1;
            if (dropped === 1 || dropped % 100 === 0) log.info(`broadcast audio dropped behind the encoder (${dropped})`);
            return;
          }
          if (data.numberOfChannels > 2) input = frontPair(data, scope);
          encoder.encode(input);
        } catch (error) {
          encoderFailed('audio', error);
        } finally {
          if (input !== data) input.close();
          data.close();
        }
      },
      async finish() {
        await finishEncoder('audio', encoder);
      },
    };
  }

  async function pump(reader, lane) {
    for (;;) {
      let next;
      try {
        next = await reader.read();
      } catch (error) {
        log.info(`broadcast ${lane.kind} track read failed (${error && error.name})`);
        fail(PipelineFailure.READER);
        return;
      }
      if (next.done) {
        fail(PipelineFailure.SOURCE_ENDED);
        return;
      }
      if (state !== 'running') {
        next.value.close();
        return;
      }
      await lane.handle(next.value);
    }
  }

  return Object.freeze({
    start() {
      if (state !== 'idle') throw new Error('an encoder pipeline starts once');
      const needed = mode === BroadcastMode.AUDIO_ONLY ? audioTrack : videoTrack;
      if (!needed) return { ok: false, reason: PipelineFailure.NO_TRACK };
      if (typeof scope.MediaStreamTrackProcessor !== 'function') return { ok: false, reason: PipelineFailure.NO_TRACK_READER };
      const pairs = [];
      try {
        if (videoTrack) pairs.push([videoTrack, videoLane()]);
        if (audioTrack) pairs.push([audioTrack, audioLane()]);
        for (const [track, lane] of pairs) {
          readers.push(new scope.MediaStreamTrackProcessor({ track }).readable.getReader());
          lanes.push(lane);
        }
      } catch (error) {
        state = 'failed';
        log.warn(`broadcast track reader was not created (${error && error.name})`);
        return { ok: false, reason: PipelineFailure.READER };
      }
      state = 'running';
      lanes.forEach((lane, index) => {
        pump(readers[index], lane).catch((error) => {
          log.warn(`broadcast ${lane.kind} reading stopped (${error && error.name})`);
          fail(PipelineFailure.READER);
        });
      });
      if (videoTrack) timer = setInterval(() => lanes[0].tick(), repeatTickMs);
      return Object.freeze({ ok: true, video: Boolean(videoTrack), audio: Boolean(audioTrack) });
    },

    requestKeyframe() {
      if (state !== 'running' || !videoTrack) return false;
      const lane = lanes.find((entry) => entry.kind === 'video');
      return lane ? Boolean(lane.requestKeyframe()) : false;
    },

    stop() {
      stopping ??= (async () => {
        state = 'stopping';
        if (timer !== null) clearInterval(timer);
        await Promise.all(readers.map((reader) => reader.cancel()
          .catch((error) => log.info(`broadcast track reader did not cancel (${error && error.name})`))));
        await Promise.all(lanes.map((lane) => lane.finish()));
        videoTrack?.stop();
        audioTrack?.stop();
      })();
      return stopping;
    },
  });
}
