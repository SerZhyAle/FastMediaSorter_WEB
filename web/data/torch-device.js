import { stopMediaStream } from './capture-devices.js';
import { log } from './log.js';

// Rear-camera torch adapter for F135 and F162 (SMALL-TOOLS §2.2.5, SOS-SIGNAL §2.3).
// Never probes or opens the camera on load; activates only on explicit user action.

export function probeTorchEnvironment(win = globalThis.window) {
  const secureContext = win?.isSecureContext !== false;
  if (!secureContext) {
    return Object.freeze({ supported: false, secureContext: false, reason: 'insecure-context' });
  }
  const hasGetUserMedia = typeof win?.navigator?.mediaDevices?.getUserMedia === 'function';
  if (!hasGetUserMedia) {
    return Object.freeze({ supported: false, secureContext: true, reason: 'no-camera-api' });
  }
  return Object.freeze({ supported: true, secureContext: true, reason: null });
}

function classifyTorchError(error) {
  const name = error?.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') return 'denied';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return 'no-device';
  if (name === 'NotReadableError' || name === 'TrackStartError') return 'busy';
  return 'failed';
}

export function createTorchController({ win = globalThis.window } = {}) {
  let stream = null;
  let track = null;
  let torchOn = false;
  let reason = null;

  function clearStream() {
    if (stream) stopMediaStream(stream);
    stream = null;
    track = null;
    torchOn = false;
  }

  return {
    get state() {
      return Object.freeze({
        active: Boolean(stream && track),
        torchOn,
        reason,
      });
    },

    async activate() {
      const env = probeTorchEnvironment(win);
      if (!env.supported) {
        reason = env.reason;
        return { ok: false, reason };
      }
      if (stream && track) {
        const applied = await this.setTorch(true);
        return applied ? { ok: true } : { ok: false, reason: reason || 'torch-unsupported' };
      }
      try {
        const opened = await win.navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
        const videoTrack = opened?.getVideoTracks?.()?.[0] ?? null;
        if (!videoTrack) {
          stopMediaStream(opened);
          reason = 'no-device';
          return { ok: false, reason };
        }
        const caps = typeof videoTrack.getCapabilities === 'function' ? videoTrack.getCapabilities() : {};
        if (!caps || !caps.torch) {
          stopMediaStream(opened);
          reason = 'torch-unsupported';
          return { ok: false, reason };
        }
        await videoTrack.applyConstraints({ advanced: [{ torch: true }] });
        stream = opened;
        track = videoTrack;
        torchOn = true;
        reason = null;
        return { ok: true };
      } catch (error) {
        log.info(`camera torch activation failed (${error && error.name})`);
        clearStream();
        reason = classifyTorchError(error);
        return { ok: false, reason };
      }
    },

    async setTorch(on) {
      const target = Boolean(on);
      if (!track) return false;
      try {
        await track.applyConstraints({ advanced: [{ torch: target }] });
        torchOn = target;
        return true;
      } catch (error) {
        log.info(`camera torch constraint failed (${error && error.name})`);
        reason = 'torch-unsupported';
        return false;
      }
    },

    async deactivate() {
      if (track && torchOn) {
        try {
          await track.applyConstraints({ advanced: [{ torch: false }] });
        } catch (error) {
          log.info(`camera torch turn-off skipped (${error && error.name})`);
        }
      }
      clearStream();
      reason = null;
    },
  };
}
