import { saveCapabilities } from './capture-output.js';
import { GPS_DEFAULT_POLICY, validateGpsFix } from './image-codecs.js';
import { log } from './log.js';
import { probeRecordingCapabilities } from './mp4-inspector.js';

// Browser hardware/permission adapters for F104-F108 and F161: camera/microphone/screen streams,
// device enumeration, opt-in geolocation fix acquisition, and Async Clipboard PNG write.
// Never probes permissions silently on load; prompts only on explicit user gesture.

export function captureCapabilities(win = globalThis.window) {
  const nav = win?.navigator;
  const mediaDevices = nav?.mediaDevices;
  const camera = Boolean(typeof mediaDevices?.getUserMedia === 'function');
  const microphone = camera;
  const screenCapture = Boolean(typeof mediaDevices?.getDisplayMedia === 'function');
  const geolocation = Boolean(typeof nav?.geolocation?.getCurrentPosition === 'function');
  const clipboardImage = Boolean(
    typeof nav?.clipboard?.write === 'function'
    && typeof (win?.ClipboardItem ?? globalThis.ClipboardItem) === 'function',
  );
  const webShareFiles = Boolean(typeof nav?.share === 'function' && typeof nav?.canShare === 'function');
  const recording = probeRecordingCapabilities(win);
  const save = saveCapabilities(win);
  return Object.freeze({
    camera,
    microphone,
    screenCapture,
    geolocation,
    clipboardImage,
    webShareFiles,
    recording,
    save,
  });
}

export async function listVideoDevices(win = globalThis.window) {
  const enumerate = win?.navigator?.mediaDevices?.enumerateDevices;
  if (typeof enumerate !== 'function') return [];
  try {
    const devices = await enumerate.call(win.navigator.mediaDevices);
    return devices
      .filter((d) => d.kind === 'videoinput')
      .map((d, index) => ({
        deviceId: d.deviceId || '',
        label: d.label || `Camera ${index + 1}`,
      }));
  } catch (error) {
    log.info(`video device enumeration failed (${error && error.name})`);
    return [];
  }
}

function classifyMediaError(error) {
  const name = error?.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') return 'denied';
  if (name === 'AbortError') return 'cancelled';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return 'no-device';
  if (name === 'NotReadableError' || name === 'TrackStartError') return 'busy';
  return 'failed';
}

export function stopMediaStream(stream) {
  if (!stream) return;
  for (const track of stream.getTracks?.() ?? []) {
    try {
      track.stop();
    } catch (error) {
      log.info(`media track stop failed (${error && error.name})`);
    }
  }
}

export async function openCameraStream({ deviceId = '', facingMode = 'environment', audio = false, win = globalThis.window } = {}) {
  const getUserMedia = win?.navigator?.mediaDevices?.getUserMedia;
  if (typeof getUserMedia !== 'function') return { ok: false, reason: 'unsupported' };
  const video = deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: facingMode } };
  try {
    const stream = await getUserMedia.call(win.navigator.mediaDevices, { video, audio: Boolean(audio) });
    return { ok: true, stream };
  } catch (error) {
    log.info(`camera stream open failed (${error && error.name})`);
    return { ok: false, reason: classifyMediaError(error) };
  }
}

export async function openMicrophoneStream({ win = globalThis.window } = {}) {
  const getUserMedia = win?.navigator?.mediaDevices?.getUserMedia;
  if (typeof getUserMedia !== 'function') return { ok: false, reason: 'unsupported' };
  try {
    const stream = await getUserMedia.call(win.navigator.mediaDevices, { audio: true });
    return { ok: true, stream };
  } catch (error) {
    log.info(`microphone stream open failed (${error && error.name})`);
    return { ok: false, reason: classifyMediaError(error) };
  }
}

export async function openDisplayStream({ withAudio = false, win = globalThis.window } = {}) {
  const getDisplayMedia = win?.navigator?.mediaDevices?.getDisplayMedia;
  if (typeof getDisplayMedia !== 'function') return { ok: false, reason: 'unsupported' };
  try {
    const stream = await getDisplayMedia.call(win.navigator.mediaDevices, { video: true, audio: Boolean(withAudio) });
    return { ok: true, stream };
  } catch (error) {
    log.info(`display stream open failed (${error && error.name})`);
    return { ok: false, reason: classifyMediaError(error) };
  }
}

export function requestGpsFix({ policy = GPS_DEFAULT_POLICY, win = globalThis.window, now = Date.now } = {}) {
  const geo = win?.navigator?.geolocation;
  if (typeof geo?.getCurrentPosition !== 'function') {
    return Promise.resolve({ ok: false, reason: 'unsupported' });
  }
  return new Promise((resolve) => {
    geo.getCurrentPosition(
      (pos) => {
        const check = validateGpsFix({
          latitude: pos?.coords?.latitude,
          longitude: pos?.coords?.longitude,
          altitude: pos?.coords?.altitude ?? null,
          accuracy: pos?.coords?.accuracy ?? null,
          timestamp: pos?.timestamp ?? now(),
        }, policy, now());
        if (!check.ok) {
          resolve({ ok: false, reason: check.reason });
          return;
        }
        resolve({ ok: true, fix: check.fix });
      },
      (error) => {
        const code = error?.code;
        if (code === 1) resolve({ ok: false, reason: 'denied' });
        else if (code === 3) resolve({ ok: false, reason: 'timeout' });
        else resolve({ ok: false, reason: 'unavailable' });
      },
      {
        enableHighAccuracy: true,
        timeout: policy.timeoutMs ?? GPS_DEFAULT_POLICY.timeoutMs,
        maximumAge: policy.maxAgeMs ?? GPS_DEFAULT_POLICY.maxAgeMs,
      },
    );
  });
}

export async function copyPngToClipboard(pngBytes, win = globalThis.window) {
  const clipboard = win?.navigator?.clipboard;
  const ClipboardItemCtor = win?.ClipboardItem ?? globalThis.ClipboardItem;
  const BlobCtor = win?.Blob ?? globalThis.Blob;
  if (typeof clipboard?.write !== 'function' || typeof ClipboardItemCtor !== 'function') {
    return { ok: false, reason: 'unsupported' };
  }
  try {
    const blob = new BlobCtor([pngBytes], { type: 'image/png' });
    await clipboard.write([new ClipboardItemCtor({ 'image/png': blob })]);
    return { ok: true };
  } catch (error) {
    log.info(`clipboard image write failed (${error && error.name})`);
    return { ok: false, reason: error?.name === 'NotAllowedError' ? 'denied' : 'failed' };
  }
}
