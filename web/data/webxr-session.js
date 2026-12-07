// WebXR immersive session probe, haptics and flat-player state snapshot/restore
// (matrix row 159, F159; FMS_A AF:178-200, AF:196).

import { log } from './log.js';

export async function probeWebXrSupport(navigatorObject = globalThis.navigator) {
  const xr = navigatorObject && navigatorObject.xr;
  if (!xr || typeof xr.isSessionSupported !== 'function') {
    return { supported: false, reason: 'no-webxr-api' };
  }
  try {
    const ok = await xr.isSessionSupported('immersive-vr');
    return ok
      ? { supported: true, reason: null }
      : { supported: false, reason: 'no-immersive-runtime' };
  } catch (error) {
    log.info(`WebXR probe refused (${error && error.name})`);
    return { supported: false, reason: 'webxr-blocked' };
  }
}

export function triggerHapticPulse(inputSource, intensity = 0.4, durationMs = 25) {
  const actuator = inputSource?.gamepad?.hapticActuators?.[0];
  if (!actuator || typeof actuator.pulse !== 'function') return false;
  try {
    Promise.resolve(actuator.pulse(intensity, durationMs)).catch((error) => {
      log.info(`XR haptic pulse skipped (${error && error.name})`);
    });
    return true;
  } catch (error) {
    log.info(`XR haptic pulse failed (${error && error.name})`);
    return false;
  }
}

export function createXrSnapshot(playerState = {}) {
  return {
    currentTime: Number.isFinite(playerState.currentTime) ? playerState.currentTime : 0,
    paused: Boolean(playerState.paused),
    playbackRate: Number.isFinite(playerState.playbackRate) ? playerState.playbackRate : 1,
    volume: Number.isFinite(playerState.volume) ? playerState.volume : 1,
    muted: Boolean(playerState.muted),
    stereoMode: playerState.stereoMode || 'auto',
    vrDepth: Number.isFinite(playerState.vrDepth) ? playerState.vrDepth : 0,
  };
}

export function restoreXrSnapshot(snapshot, apply) {
  if (!snapshot || typeof apply !== 'function') return false;
  apply({ ...snapshot });
  return true;
}
