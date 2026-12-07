import { log } from './log.js';

// Browser microphone voice-note capture for Send feedback (F164).
// Permission is requested ONLY on explicit user action; tracks are always stopped deterministically
// on stop or dispose so the microphone never stays active after leaving the page.

const PREFERRED_MIMES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/mp4',
];

export function voiceRecordingSupport(win = globalThis.window) {
  return Boolean(
    typeof win?.MediaRecorder === 'function'
    && typeof win?.navigator?.mediaDevices?.getUserMedia === 'function',
  );
}

function pickAudioMime(MediaRecorderCtor) {
  if (typeof MediaRecorderCtor?.isTypeSupported !== 'function') return '';
  return PREFERRED_MIMES.find((mime) => {
    try {
      return MediaRecorderCtor.isTypeSupported(mime);
    } catch (error) {
      log.info(`audio mime check failed (${error && error.name})`);
      return false;
    }
  }) || '';
}

function extForAudioMime(mime) {
  const lower = String(mime ?? '').toLowerCase();
  if (lower.includes('ogg')) return 'ogg';
  if (lower.includes('mp4') || lower.includes('m4a')) return 'm4a';
  return 'webm';
}

export function createVoiceRecorder({ win = globalThis.window, now = Date.now, onStateChange } = {}) {
  let stream = null;
  let recorder = null;
  let chunks = [];
  let startedAt = 0;
  let timer = null;
  let recording = false;

  function releaseStream() {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    if (stream) {
      for (const track of stream.getTracks?.() ?? []) {
        try {
          track.stop();
        } catch (error) {
          log.info(`audio track stop failed (${error && error.name})`);
        }
      }
      stream = null;
    }
  }

  function emit() {
    onStateChange?.({
      recording,
      elapsedMs: recording ? Math.max(0, now() - startedAt) : 0,
    });
  }

  return {
    isRecording() {
      return recording;
    },
    elapsedMs() {
      return recording ? Math.max(0, now() - startedAt) : 0;
    },
    async start() {
      if (recording) return { ok: false, reason: 'already-recording' };
      if (!voiceRecordingSupport(win)) return { ok: false, reason: 'unsupported' };
      try {
        stream = await win.navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (error) {
        releaseStream();
        log.info(`microphone request rejected (${error && error.name})`);
        if (error && (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError' || error.name === 'SecurityError')) {
          return { ok: false, reason: 'permission-denied' };
        }
        if (error && (error.name === 'NotFoundError' || error.name === 'DevicesNotFoundError')) {
          return { ok: false, reason: 'no-microphone' };
        }
        return { ok: false, reason: 'failed' };
      }

      try {
        const mimeType = pickAudioMime(win.MediaRecorder);
        recorder = mimeType ? new win.MediaRecorder(stream, { mimeType }) : new win.MediaRecorder(stream);
        chunks = [];
        recorder.ondataavailable = (event) => {
          if (event?.data && event.data.size > 0) chunks.push(event.data);
        };
        startedAt = now();
        recording = true;
        recorder.start();
        timer = setInterval(emit, 500);
        emit();
        return { ok: true };
      } catch (error) {
        log.warn(`media recorder start failed (${error && error.name})`);
        recording = false;
        recorder = null;
        releaseStream();
        emit();
        return { ok: false, reason: 'failed' };
      }
    },
    async stop() {
      if (!recording || !recorder) {
        releaseStream();
        return { ok: false, reason: 'not-recording' };
      }
      const active = recorder;
      const mimeType = active.mimeType || 'audio/webm';
      const durationMs = Math.max(0, now() - startedAt);
      const blob = await new Promise((resolve) => {
        active.onstop = () => {
          const BlobCtor = win?.Blob ?? globalThis.Blob;
          resolve(new BlobCtor(chunks, { type: mimeType }));
        };
        try {
          active.stop();
        } catch (error) {
          log.warn(`media recorder stop failed (${error && error.name})`);
          const BlobCtor = win?.Blob ?? globalThis.Blob;
          resolve(new BlobCtor(chunks, { type: mimeType }));
        }
      });
      recording = false;
      recorder = null;
      chunks = [];
      releaseStream();
      emit();

      const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const ext = extForAudioMime(mimeType);
      const filename = `feedback-voice-${stamp}.${ext}`;
      const FileCtor = win?.File ?? globalThis.File;
      const file = typeof FileCtor === 'function'
        ? new FileCtor([blob], filename, { type: mimeType })
        : Object.assign(blob, { name: filename });
      return { ok: true, file, durationMs };
    },
    dispose() {
      if (recorder && recording) {
        try {
          recorder.onstop = null;
          recorder.stop();
        } catch (error) {
          log.info(`media recorder dispose stop failed (${error && error.name})`);
        }
      }
      recording = false;
      recorder = null;
      chunks = [];
      releaseStream();
    },
  };
}
