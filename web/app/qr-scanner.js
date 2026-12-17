import { openCameraStream, stopMediaStream } from '../data/capture-devices.js';
import { connectionStringFromFragment, readConnectionString } from '../data/connection-string.js';
import { log } from '../data/log.js';
import { createQrReader } from '../data/qr-decoder.js';

// Camera + image QR scan session (FMSWEB-0148): requests camera only on start, stops the stream
// immediately on a valid code or cancellation, and never logs decoded strings.

export function extractExchangeConnectionString(rawText) {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('FMSEXCH')) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      return connectionStringFromFragment(url.hash);
    } catch {
      return null;
    }
  }
  return null;
}

export function validateExchangeQrValues(values) {
  let sawNewerMajor = false;
  for (const raw of Array.isArray(values) ? values : []) {
    const candidate = extractExchangeConnectionString(raw);
    if (!candidate) continue;
    const parsed = readConnectionString(candidate);
    if (parsed.ok) return { ok: true, text: candidate, parsed };
    if (parsed.reason === 'newer-major') sawNewerMajor = true;
  }
  return { ok: false, reason: sawNewerMajor ? 'newer-major' : 'invalid-code' };
}

async function applyContinuousFocus(stream) {
  try {
    const track = stream?.getVideoTracks?.()[0];
    const capabilities = track?.getCapabilities?.();
    if (Array.isArray(capabilities?.focusMode) && capabilities.focusMode.includes('continuous')) {
      await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
    }
  } catch (error) {
    log.info(`camera focus constraint skipped (${error && error.name})`);
  }
}

export function createQrScanSession({
  reader = createQrReader(),
  openCamera = openCameraStream,
  stopStream = stopMediaStream,
  onCandidate,
  onStateChange = () => {},
  intervalMs = 250,
  schedule = (fn, ms) => globalThis.setTimeout(fn, ms),
  cancelSchedule = (id) => globalThis.clearTimeout(id),
} = {}) {
  const state = {
    status: 'idle',
    reason: null,
    streamActive: false,
  };
  let stream = null;
  let videoEl = null;
  let timerId = null;
  let scanning = false;
  let closed = false;

  function emit() {
    onStateChange({ ...state });
  }

  function clearTimer() {
    if (timerId !== null) {
      cancelSchedule(timerId);
      timerId = null;
    }
  }

  function releaseStream() {
    clearTimer();
    const active = stream;
    stream = null;
    if (active) stopStream(active);
    if (videoEl) {
      try {
        videoEl.srcObject = null;
      } catch (error) {
        log.info(`video clear skipped (${error && error.name})`);
      }
    }
    state.streamActive = false;
  }

  function queueNextTick() {
    if (closed || !stream || state.status !== 'scanning') return;
    clearTimer();
    timerId = schedule(() => {
      timerId = null;
      return runTick();
    }, intervalMs);
  }

  async function runTick() {
    if (closed || !stream || state.status !== 'scanning' || scanning) return;
    if (!videoEl || Number(videoEl.readyState) < 2 || Number(videoEl.videoWidth) <= 0) {
      queueNextTick();
      return;
    }
    scanning = true;
    try {
      const decoded = await reader.decodeSource(videoEl, { multiPass: false });
      if (closed || !stream || state.status !== 'scanning') return;
      if (decoded.ok) {
        const verdict = await onCandidate(decoded.values);
        if (closed) return;
        if (verdict?.accepted) {
          stop();
          return;
        }
        state.reason = verdict?.reason ?? 'invalid-code';
        emit();
      }
    } catch (error) {
      log.info(`qr live tick failed (${error && error.name})`);
    } finally {
      scanning = false;
    }
    queueNextTick();
  }

  async function start(videoElement) {
    if (closed) return { ok: false, reason: 'closed' };
    videoEl = videoElement ?? null;
    state.status = 'starting';
    state.reason = null;
    emit();

    const opened = await openCamera({ facingMode: 'environment', audio: false });
    if (closed) {
      if (opened.ok && opened.stream) stopStream(opened.stream);
      return { ok: false, reason: 'closed' };
    }
    if (!opened.ok || !opened.stream) {
      state.status = 'error';
      state.reason = opened.reason || 'failed';
      state.streamActive = false;
      emit();
      return { ok: false, reason: state.reason };
    }

    stream = opened.stream;
    state.streamActive = true;
    if (videoEl) {
      videoEl.srcObject = stream;
      try {
        await videoEl.play?.();
      } catch (error) {
        log.info(`camera preview play skipped (${error && error.name})`);
      }
    }
    if (closed) {
      releaseStream();
      return { ok: false, reason: 'closed' };
    }
    await applyContinuousFocus(stream);
    if (closed) {
      releaseStream();
      return { ok: false, reason: 'closed' };
    }
    state.status = 'scanning';
    state.reason = null;
    emit();
    queueNextTick();
    return { ok: true };
  }

  async function scanImageFile(file) {
    if (closed) return { accepted: false, reason: 'closed' };
    releaseStream();
    const decoded = await reader.decodeFile(file);
    if (closed) return { accepted: false, reason: 'closed' };
    if (!decoded.ok) {
      state.status = 'error';
      state.reason = decoded.reason === 'no-code' ? 'no-code' : 'image-read-failed';
      emit();
      return { accepted: false, reason: state.reason };
    }
    const verdict = await onCandidate(decoded.values);
    if (closed) return { accepted: false, reason: 'closed' };
    if (verdict?.accepted) {
      stop();
      return { accepted: true };
    }
    state.status = 'error';
    state.reason = verdict?.reason ?? 'invalid-code';
    emit();
    return { accepted: false, reason: state.reason };
  }

  function stop() {
    if (closed && !stream && timerId === null) return;
    closed = true;
    releaseStream();
    state.status = 'closed';
    emit();
  }

  return Object.freeze({
    state,
    start,
    scanImageFile,
    stop,
  });
}
