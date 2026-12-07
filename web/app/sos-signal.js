// Foreground SOS Morse distress signal controller (SOS-SIGNAL 0.1 §2.3, F162).
// Three modes: ALL, SOUND_ONLY, LIGHT_ONLY. Shared cadence across sound and light:
// DOT = 150 ms, DASH = 450 ms, intra-letter gap = 150 ms, inter-letter gap = 450 ms,
// cycle gap = 1050 ms (sum = 5100 ms matching FMS_A SosMorseCadence.kt).

export const SOS_MODES = Object.freeze(['ALL', 'SOUND_ONLY', 'LIGHT_ONLY']);

export const SOS_TIMING = Object.freeze({
  dotMs: 150,
  dashMs: 450,
  intraGapMs: 150,
  letterGapMs: 450,
  cycleGapMs: 1050,
});

function buildLetterSpans(markMs) {
  return [
    { durationMs: markMs, engaged: true },
    { durationMs: SOS_TIMING.intraGapMs, engaged: false },
    { durationMs: markMs, engaged: true },
    { durationMs: SOS_TIMING.intraGapMs, engaged: false },
    { durationMs: markMs, engaged: true },
  ];
}

export const SOS_CADENCE = Object.freeze([
  ...buildLetterSpans(SOS_TIMING.dotMs),
  { durationMs: SOS_TIMING.letterGapMs, engaged: false },
  ...buildLetterSpans(SOS_TIMING.dashMs),
  { durationMs: SOS_TIMING.letterGapMs, engaged: false },
  ...buildLetterSpans(SOS_TIMING.dotMs),
  { durationMs: SOS_TIMING.cycleGapMs, engaged: false },
].map((span) => Object.freeze(span)));

export const SOS_CYCLE_MS = SOS_CADENCE.reduce((sum, span) => sum + span.durationMs, 0);

export function sosEngagedAt(elapsedMs) {
  const mod = ((Math.floor(Number(elapsedMs) || 0) % SOS_CYCLE_MS) + SOS_CYCLE_MS) % SOS_CYCLE_MS;
  let cursor = 0;
  for (let i = 0; i < SOS_CADENCE.length; i += 1) {
    const span = SOS_CADENCE[i];
    if (mod < cursor + span.durationMs) {
      return { engaged: span.engaged, spanIndex: i, cycleOffsetMs: mod };
    }
    cursor += span.durationMs;
  }
  return { engaged: false, spanIndex: SOS_CADENCE.length - 1, cycleOffsetMs: mod };
}

export function resolveSosCapabilities({
  audioAvailable = true,
  torchAvailable = false,
  screenAvailable = true,
} = {}) {
  const soundOnlyAvailable = Boolean(audioAvailable);
  const lightOnlyAvailable = Boolean(screenAvailable || torchAvailable);
  const canStart = soundOnlyAvailable || lightOnlyAvailable;
  return Object.freeze({
    canStart,
    startDisabledReason: canStart ? null : 'no-output',
    soundOnlyAvailable,
    soundUnavailableReason: soundOnlyAvailable ? null : 'audio-unavailable',
    lightOnlyAvailable,
    torchAvailable: Boolean(torchAvailable),
    torchUnavailableReason: torchAvailable ? null : 'torch-unavailable',
  });
}

export function createSosController({
  audioSynth = null,
  torchController = null,
  wakeLock = null,
  setTimeoutFn = globalThis.setTimeout,
  clearTimeoutFn = globalThis.clearTimeout,
  onChange = () => {},
} = {}) {
  let mode = 'ALL';
  let active = false;
  let lightOn = false;
  let soundActive = false;
  let torchActive = false;
  let soundReason = null;
  let torchReason = null;
  let timer = null;
  let spanIndex = 0;

  function emit() {
    onChange(snapshot());
  }

  function snapshot() {
    return Object.freeze({
      active,
      mode,
      lightOn,
      soundActive,
      torchActive,
      soundReason,
      torchReason,
    });
  }

  function clearStepTimer() {
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
  }

  function applyPhase(engaged) {
    if (soundActive && audioSynth) {
      audioSynth.setEngaged(engaged);
    }
    if (mode !== 'SOUND_ONLY') {
      lightOn = engaged;
      if (torchActive && torchController) {
        torchController.setTorch(engaged);
      }
    } else {
      lightOn = false;
    }
    emit();
  }

  function scheduleNextSpan() {
    if (!active) return;
    const span = SOS_CADENCE[spanIndex];
    applyPhase(span.engaged);
    timer = setTimeoutFn(() => {
      if (!active) return;
      spanIndex = (spanIndex + 1) % SOS_CADENCE.length;
      scheduleNextSpan();
    }, span.durationMs);
  }

  return {
    get state() {
      return snapshot();
    },

    setMode(nextMode) {
      if (!SOS_MODES.includes(nextMode)) return;
      mode = nextMode;
      emit();
    },

    async start() {
      if (active) return { ok: true };
      soundReason = null;
      torchReason = null;
      soundActive = false;
      torchActive = false;

      if (mode !== 'LIGHT_ONLY') {
        if (audioSynth) {
          const audioRes = await audioSynth.start();
          if (audioRes.ok) {
            soundActive = true;
          } else {
            soundReason = audioRes.reason || 'audio-blocked';
          }
        } else {
          soundReason = 'audio-unavailable';
        }
      }

      if (mode !== 'SOUND_ONLY') {
        if (torchController) {
          const torchRes = await torchController.activate();
          if (torchRes.ok) {
            torchActive = true;
          } else {
            torchReason = torchRes.reason || 'torch-unsupported';
          }
        } else {
          torchReason = 'torch-unsupported';
        }
      }

      if (mode === 'SOUND_ONLY' && !soundActive) {
        emit();
        return { ok: false, reason: soundReason || 'audio-unavailable' };
      }

      active = true;
      spanIndex = 0;
      wakeLock?.acquire?.();
      scheduleNextSpan();
      return { ok: true };
    },

    async stop() {
      clearStepTimer();
      active = false;
      lightOn = false;
      if (audioSynth) audioSynth.stop();
      soundActive = false;
      if (torchController) await torchController.deactivate();
      torchActive = false;
      wakeLock?.release?.();
      emit();
    },
  };
}
