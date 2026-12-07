import { log } from '../data/log.js';

// In-player dimmed clock and status overlay controller (DIM-CLOCK-OVERLAY 0.1 §2.4, F163).
// Separate from OS brightness and OS Always-On Display.

export const DIM_CLOCK_CONSTANTS = Object.freeze({
  fastTickMs: 1000,
  slowTickMs: 30000,
  shiftPeriodMs: 60000,
  idleFadeMs: 60000,
  fadedOpacity: 0.2,
  fullOpacity: 1.0,
});

export const BURN_IN_OFFSETS = Object.freeze([
  Object.freeze({ x: 0, y: 0 }),
  Object.freeze({ x: 4, y: 0 }),
  Object.freeze({ x: 4, y: 4 }),
  Object.freeze({ x: 0, y: 4 }),
  Object.freeze({ x: -4, y: 4 }),
  Object.freeze({ x: -4, y: 0 }),
  Object.freeze({ x: -4, y: -4 }),
  Object.freeze({ x: 0, y: -4 }),
]);

export function formatDimClock(date, { locale = 'en', hour12 = 'auto', showSeconds = false } = {}) {
  const tag = locale === 'ru' ? 'ru-RU' : locale === 'uk' ? 'uk-UA' : 'en-US';
  const timeOptions = {
    hour: '2-digit',
    minute: '2-digit',
  };
  if (showSeconds) timeOptions.second = '2-digit';
  if (hour12 === '12h') timeOptions.hour12 = true;
  else if (hour12 === '24h') timeOptions.hour12 = false;
  const dateOptions = {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  };
  return {
    timeText: date.toLocaleTimeString(tag, timeOptions),
    dateText: date.toLocaleDateString(tag, dateOptions),
  };
}

export function createDimClockController({
  wakeLock = null,
  getBattery = null,
  now = () => new Date(),
  setIntervalFn = globalThis.setInterval,
  clearIntervalFn = globalThis.clearInterval,
  setTimeoutFn = globalThis.setTimeout,
  clearTimeoutFn = globalThis.clearTimeout,
  onChange = () => {},
} = {}) {
  let active = false;
  let opacity = DIM_CLOCK_CONSTANTS.fullOpacity;
  let shiftIndex = 0;
  let options = { locale: 'en', hour12: 'auto', showSeconds: false, showBattery: true };
  let timeText = '';
  let dateText = '';
  let battery = Object.freeze({ status: 'unavailable', level: null, charging: null });
  let tickTimer = null;
  let shiftTimer = null;
  let idleTimer = null;
  let batteryManager = null;

  function snapshot() {
    return Object.freeze({
      active,
      opacity,
      shiftIndex,
      shiftOffset: BURN_IN_OFFSETS[shiftIndex],
      timeText,
      dateText,
      battery,
      wakeLockStatus: wakeLock?.status ?? 'unavailable',
      options: { ...options },
    });
  }

  function emit() {
    onChange(snapshot());
  }

  function refreshClock() {
    const formatted = formatDimClock(now(), options);
    timeText = formatted.timeText;
    dateText = formatted.dateText;
  }

  function scheduleIdleFade() {
    if (idleTimer !== null) clearTimeoutFn(idleTimer);
    idleTimer = setTimeoutFn(() => {
      if (!active) return;
      opacity = DIM_CLOCK_CONSTANTS.fadedOpacity;
      emit();
    }, DIM_CLOCK_CONSTANTS.idleFadeMs);
  }

  function startTickTimer() {
    if (tickTimer !== null) clearIntervalFn(tickTimer);
    const period = options.showSeconds ? DIM_CLOCK_CONSTANTS.fastTickMs : DIM_CLOCK_CONSTANTS.slowTickMs;
    tickTimer = setIntervalFn(() => {
      if (!active) return;
      refreshClock();
      emit();
    }, period);
  }

  function updateBatteryFromManager() {
    if (!batteryManager) return;
    const rawLevel = Number(batteryManager.level);
    if (!Number.isFinite(rawLevel)) {
      battery = Object.freeze({ status: 'unavailable', level: null, charging: null });
    } else {
      battery = Object.freeze({
        status: 'ok',
        level: Math.max(0, Math.min(100, Math.round(rawLevel * 100))),
        charging: Boolean(batteryManager.charging),
      });
    }
    if (active) emit();
  }

  function detachBattery() {
    if (!batteryManager) return;
    batteryManager.removeEventListener?.('levelchange', updateBatteryFromManager);
    batteryManager.removeEventListener?.('chargingchange', updateBatteryFromManager);
    batteryManager = null;
  }

  async function initBattery() {
    if (!options.showBattery || typeof getBattery !== 'function') {
      battery = Object.freeze({ status: 'unavailable', level: null, charging: null });
      return;
    }
    battery = Object.freeze({ status: 'loading', level: null, charging: null });
    try {
      const mgr = await getBattery();
      if (!active) return;
      if (!mgr || !Number.isFinite(Number(mgr.level))) {
        battery = Object.freeze({ status: 'unavailable', level: null, charging: null });
        emit();
        return;
      }
      batteryManager = mgr;
      mgr.addEventListener?.('levelchange', updateBatteryFromManager);
      mgr.addEventListener?.('chargingchange', updateBatteryFromManager);
      updateBatteryFromManager();
    } catch (error) {
      log.info(`battery status unavailable (${error && error.name})`);
      battery = Object.freeze({ status: 'unavailable', level: null, charging: null });
      if (active) emit();
    }
  }

  return {
    get state() {
      return snapshot();
    },

    open(nextOptions = {}) {
      options = { ...options, ...nextOptions };
      active = true;
      opacity = DIM_CLOCK_CONSTANTS.fullOpacity;
      shiftIndex = 0;
      refreshClock();
      startTickTimer();
      if (shiftTimer !== null) clearIntervalFn(shiftTimer);
      shiftTimer = setIntervalFn(() => {
        if (!active) return;
        shiftIndex = (shiftIndex + 1) % BURN_IN_OFFSETS.length;
        emit();
      }, DIM_CLOCK_CONSTANTS.shiftPeriodMs);
      scheduleIdleFade();
      wakeLock?.acquire?.();
      initBattery();
      emit();
    },

    updateOptions(nextOptions = {}) {
      const prevSeconds = options.showSeconds;
      const prevShowBattery = options.showBattery;
      options = { ...options, ...nextOptions };
      if (!active) return;
      refreshClock();
      if (prevSeconds !== options.showSeconds) startTickTimer();
      if (prevShowBattery !== options.showBattery) {
        detachBattery();
        initBattery();
      }
      emit();
    },

    recordActivity() {
      if (!active) return;
      const changed = opacity !== DIM_CLOCK_CONSTANTS.fullOpacity;
      opacity = DIM_CLOCK_CONSTANTS.fullOpacity;
      scheduleIdleFade();
      if (changed) emit();
    },

    onVisibilityChange(visible) {
      if (!active) return;
      if (visible) wakeLock?.acquire?.();
    },

    close() {
      active = false;
      if (tickTimer !== null) {
        clearIntervalFn(tickTimer);
        tickTimer = null;
      }
      if (shiftTimer !== null) {
        clearIntervalFn(shiftTimer);
        shiftTimer = null;
      }
      if (idleTimer !== null) {
        clearTimeoutFn(idleTimer);
        idleTimer = null;
      }
      detachBattery();
      wakeLock?.release?.();
      emit();
    },
  };
}
