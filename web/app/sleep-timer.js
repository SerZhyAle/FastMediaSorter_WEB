// Sleep timer controller (matrix row 71, F071): presets up to 3 hours (180 minutes),
// optional 10-second linear volume fade-out before pausing, and volume restoration.

export const sleepPresetsMinutes = Object.freeze([15, 30, 45, 60, 90, 120, 180]);
export const maxSleepMinutes = 180;
const fadeWindowSeconds = 10;

export function createSleepTimer({
  now = () => Date.now(),
  setIntervalFn = globalThis.setInterval,
  clearIntervalFn = globalThis.clearInterval,
  onTick = () => {},
  onFade = () => {},
  onExpire = () => {},
} = {}) {
  let endsAt = null;
  let fadeOut = true;
  let intervalId = null;

  function clearTicker() {
    if (intervalId !== null && typeof clearIntervalFn === 'function') {
      clearIntervalFn(intervalId);
      intervalId = null;
    }
  }

  function remainingSeconds() {
    if (endsAt === null) return 0;
    return Math.max(0, Math.ceil((endsAt - now()) / 1000));
  }

  function step() {
    if (endsAt === null) return;
    const remMs = endsAt - now();
    if (remMs <= 0) {
      clearTicker();
      endsAt = null;
      if (fadeOut) onFade(0);
      onExpire();
      onTick(0);
      return;
    }
    const remSec = remMs / 1000;
    if (fadeOut && remSec <= fadeWindowSeconds) {
      onFade(Math.max(0, Math.min(1, remSec / fadeWindowSeconds)));
    }
    onTick(Math.ceil(remSec));
  }

  return {
    active() {
      return endsAt !== null;
    },
    remainingSeconds,
    start(minutes, { fade = true } = {}) {
      const clamped = Math.max(1, Math.min(maxSleepMinutes, Math.round(Number(minutes) || 0)));
      clearTicker();
      fadeOut = Boolean(fade);
      endsAt = now() + clamped * 60 * 1000;
      if (typeof setIntervalFn === 'function') {
        intervalId = setIntervalFn(step, 500);
      }
      onTick(clamped * 60);
      return clamped;
    },
    cancel() {
      const wasActive = endsAt !== null;
      clearTicker();
      endsAt = null;
      if (wasActive) {
        onFade(1);
        onTick(0);
      }
    },
    step,
    dispose() {
      clearTicker();
      endsAt = null;
    },
  };
}
