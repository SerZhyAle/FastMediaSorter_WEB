// Web Audio processing pipeline (matrix rows 75 and 77, F075 and F077):
// mono downmix (safe on mono streams per FMS_A AF:997), stereo balance presets (AF:925),
// and an AnalyserNode for the equalizer bars backdrop.

import { log } from './log.js';

export const balancePresets = Object.freeze({
  center: 0,
  left: -0.4,
  right: 0.4,
});

export function isWebAudioSupported(win = globalThis) {
  return Boolean(win && (typeof win.AudioContext === 'function' || typeof win.webkitAudioContext === 'function'));
}

export function createAudioProcessor({ media, AudioContextCtor = globalThis.AudioContext || globalThis.webkitAudioContext } = {}) {
  const supported = Boolean(media && typeof AudioContextCtor === 'function');
  const state = {
    supported,
    ready: false,
    mono: false,
    balance: 0,
    failedReason: null,
  };
  let ctx = null;
  let source = null;
  let monoNode = null;
  let panner = null;
  let leftGain = null;
  let rightGain = null;
  let analyser = null;
  let freqData = null;

  function applyRouting() {
    if (!state.ready) return;
    if (monoNode) {
      // Mono-safe downmix: 1 channel mixes L+R equally; 1-channel sources stay intact (AF:997).
      monoNode.channelCount = state.mono ? 1 : 2;
      monoNode.channelCountMode = state.mono ? 'explicit' : 'max';
      monoNode.channelInterpretation = 'speakers';
    }
    const clamped = Math.max(-1, Math.min(1, Number(state.balance) || 0));
    if (panner && panner.pan) {
      panner.pan.value = state.mono ? 0 : clamped;
    } else if (leftGain && rightGain) {
      const effective = state.mono ? 0 : clamped;
      leftGain.gain.value = effective <= 0 ? 1 : 1 - effective;
      rightGain.gain.value = effective >= 0 ? 1 : 1 + effective;
    }
  }

  function ensureActive() {
    if (!supported || state.failedReason) return false;
    if (!ctx) {
      try {
        ctx = new AudioContextCtor();
        source = ctx.createMediaElementSource(media);
        monoNode = ctx.createGain();
        analyser = ctx.createAnalyser();
        analyser.fftSize = 64;
        freqData = new Uint8Array(analyser.frequencyBinCount);
        if (typeof ctx.createStereoPanner === 'function') {
          panner = ctx.createStereoPanner();
          source.connect(monoNode);
          monoNode.connect(panner);
          panner.connect(analyser);
        } else {
          const splitter = ctx.createChannelSplitter(2);
          const merger = ctx.createChannelMerger(2);
          leftGain = ctx.createGain();
          rightGain = ctx.createGain();
          source.connect(monoNode);
          monoNode.connect(splitter);
          splitter.connect(leftGain, 0);
          splitter.connect(rightGain, 1);
          leftGain.connect(merger, 0, 0);
          rightGain.connect(merger, 0, 1);
          merger.connect(analyser);
        }
        analyser.connect(ctx.destination);
        state.ready = true;
      } catch (error) {
        state.failedReason = error && error.name ? error.name : 'AudioContextError';
        log.info(`Web Audio pipeline unavailable (${state.failedReason})`);
        return false;
      }
    }
    if (ctx && ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      Promise.resolve(ctx.resume()).catch((error) => log.info(`AudioContext resume skipped (${error && error.name})`));
    }
    applyRouting();
    return true;
  }

  return {
    state,
    ensureActive,
    setMono(enabled) {
      state.mono = Boolean(enabled);
      if (state.mono || state.balance !== 0) ensureActive();
      applyRouting();
    },
    setBalance(value) {
      state.balance = Math.max(-1, Math.min(1, Number(value) || 0));
      if (state.mono || state.balance !== 0) ensureActive();
      applyRouting();
    },
    getFrequencyLevels(barCount = 16) {
      if (!analyser || !freqData) return null;
      analyser.getByteFrequencyData(freqData);
      const levels = new Array(barCount);
      const step = Math.max(1, Math.floor(freqData.length / barCount));
      for (let i = 0; i < barCount; i += 1) {
        levels[i] = freqData[Math.min(freqData.length - 1, i * step)] / 255;
      }
      return levels;
    },
    dispose() {
      if (ctx && typeof ctx.close === 'function') {
        Promise.resolve(ctx.close()).catch((error) => log.info(`AudioContext close skipped (${error && error.name})`));
      }
      ctx = null;
      source = null;
      monoNode = null;
      panner = null;
      leftGain = null;
      rightGain = null;
      analyser = null;
      state.ready = false;
    },
  };
}
