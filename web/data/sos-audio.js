import { log } from './log.js';

// Local synthesized SOS siren (SOS-SIGNAL 0.1 §2.3.3): multi-harmonic band-limited square wave
// (odd partials up to the 5th harmonic, Nyquist-capped) with warbled fundamental 1500-2400 Hz
// via 8 Hz triangle sweep and 4 ms edge ramps. Zero external audio fetches.

export function buildNyquistOddHarmonicWave(ctx, maxFreqHz = 2400) {
  const sampleRate = Number(ctx?.sampleRate) || 44100;
  const nyquist = sampleRate / 2;
  const imag = new Float32Array(6);
  const real = new Float32Array(6);
  for (const harmonic of [1, 3, 5]) {
    if (harmonic === 1 || harmonic * maxFreqHz < nyquist) {
      imag[harmonic] = 4 / (Math.PI * harmonic);
    }
  }
  return ctx.createPeriodicWave(real, imag, { disableNormalization: false });
}

export function createSosAudioSynth({ win = globalThis.window } = {}) {
  let ctx = null;
  let carrier = null;
  let lfo = null;
  let lfoGain = null;
  let outputGain = null;
  let running = false;
  let engaged = false;

  function teardownNodes() {
    for (const node of [carrier, lfo]) {
      if (!node) continue;
      try {
        node.stop();
      } catch (error) {
        log.info(`sos oscillator stop skipped (${error && error.name})`);
      }
      try {
        node.disconnect();
      } catch (error) {
        log.info(`sos oscillator disconnect skipped (${error && error.name})`);
      }
    }
    for (const node of [lfoGain, outputGain]) {
      if (!node) continue;
      try {
        node.disconnect();
      } catch (error) {
        log.info(`sos gain disconnect skipped (${error && error.name})`);
      }
    }
    carrier = null;
    lfo = null;
    lfoGain = null;
    outputGain = null;
    if (ctx) {
      const closing = ctx;
      ctx = null;
      if (typeof closing.close === 'function') {
        Promise.resolve(closing.close()).catch((error) => log.info(`sos audio close skipped (${error && error.name})`));
      }
    }
    running = false;
    engaged = false;
  }

  return {
    get isAvailable() {
      return typeof (win?.AudioContext || win?.webkitAudioContext) === 'function';
    },

    get isRunning() {
      return running;
    },

    async start() {
      const AudioCtx = win?.AudioContext || win?.webkitAudioContext;
      if (typeof AudioCtx !== 'function') {
        return { ok: false, reason: 'audio-unavailable' };
      }
      if (running && ctx) {
        return { ok: true };
      }
      try {
        ctx = new AudioCtx();
        if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
          await ctx.resume();
        }
        const wave = buildNyquistOddHarmonicWave(ctx, 2400);
        carrier = ctx.createOscillator();
        carrier.setPeriodicWave(wave);
        carrier.frequency.setValueAtTime(1950, ctx.currentTime);

        lfo = ctx.createOscillator();
        lfo.type = 'triangle';
        lfo.frequency.setValueAtTime(8, ctx.currentTime);

        lfoGain = ctx.createGain();
        lfoGain.gain.setValueAtTime(450, ctx.currentTime);

        outputGain = ctx.createGain();
        outputGain.gain.setValueAtTime(0, ctx.currentTime);

        lfo.connect(lfoGain);
        lfoGain.connect(carrier.frequency);
        carrier.connect(outputGain);
        outputGain.connect(ctx.destination);

        carrier.start();
        lfo.start();
        running = true;
        engaged = false;
        return { ok: true };
      } catch (error) {
        log.info(`sos audio start failed (${error && error.name})`);
        teardownNodes();
        return { ok: false, reason: 'audio-blocked' };
      }
    },

    setEngaged(nextEngaged) {
      const target = Boolean(nextEngaged);
      if (!running || !ctx || !outputGain) return;
      if (engaged === target) return;
      engaged = target;
      const now = ctx.currentTime;
      const param = outputGain.gain;
      if (typeof param.cancelScheduledValues === 'function') param.cancelScheduledValues(now);
      if (typeof param.setValueAtTime === 'function') param.setValueAtTime(param.value ?? (target ? 0 : 0.85), now);
      if (typeof param.linearRampToValueAtTime === 'function') {
        param.linearRampToValueAtTime(target ? 0.85 : 0, now + 0.004);
      } else {
        param.value = target ? 0.85 : 0;
      }
    },

    stop() {
      if (ctx && outputGain) {
        try {
          const now = ctx.currentTime;
          outputGain.gain.cancelScheduledValues?.(now);
          outputGain.gain.setValueAtTime?.(0, now);
        } catch (error) {
          log.info(`sos gain mute skipped (${error && error.name})`);
        }
      }
      teardownNodes();
    },
  };
}
