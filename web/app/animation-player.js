import {
  encodeFrameToPngBytes,
  exportAllFramesToZip,
  framePngFilename,
  openAnimationDecoder,
} from '../data/animation-frames.js';
import { handoffCaptureViaDownload, saveCaptureViaPicker } from '../data/capture-output.js';
import { saveBytes } from '../data/file-download.js';
import { log } from '../data/log.js';

// State machine and use cases for animated image (GIF, animated WebP, APNG) playback controls
// and single-frame PNG / all-frames ZIP export in the local viewer.

export const SPEED_OPTIONS = Object.freeze([0.25, 0.5, 1, 2, 4]);
export const DEFAULT_SPEED = 1;
const MIN_TICK_MS = 10;

export function computeFrameDelayMs(baseDelayMs, speed = DEFAULT_SPEED) {
  const safeBase = Number.isFinite(baseDelayMs) && baseDelayMs > 0 ? baseDelayMs : 100;
  const safeSpeed = Number.isFinite(speed) && speed > 0 ? speed : DEFAULT_SPEED;
  return Math.max(MIN_TICK_MS, Math.round(safeBase / safeSpeed));
}

export function normalizeSpeed(value) {
  const num = Number(value);
  return SPEED_OPTIONS.includes(num) ? num : DEFAULT_SPEED;
}

export function createAnimationPlayer({
  onStateChange = null,
  onFrame = null,
  scheduleTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  openDecoderFn = openAnimationDecoder,
  savePickerFn = saveCaptureViaPicker,
  downloadFn = handoffCaptureViaDownload,
  saveBytesFn = saveBytes,
  encodeFrameFn = encodeFrameToPngBytes,
  win = globalThis.window ?? globalThis,
} = {}) {
  const state = {
    status: 'idle', // idle | loading | ready | unsupported | error
    format: null,
    fileName: '',
    width: 0,
    height: 0,
    frameCount: 0,
    currentFrame: 0,
    playing: false,
    speed: DEFAULT_SPEED,
    unsupportedReason: null,
    savingFrame: false,
    exporting: false,
    exportDone: 0,
    exportTotal: 0,
    notice: null,
  };

  let decoder = null;
  let currentFrameData = null;
  let timerId = null;
  let hidden = false;
  let disposed = false;
  let loadGen = 0;
  let frameToken = 0;
  let exportAbort = null;

  function emit() {
    onStateChange?.(snapshot());
  }

  function snapshot() {
    return { ...state };
  }

  function stopTimer() {
    if (timerId !== null) {
      clearTimer(timerId);
      timerId = null;
    }
  }

  function releaseDecoder() {
    stopTimer();
    exportAbort?.abort();
    exportAbort = null;
    if (decoder) {
      decoder.close();
      decoder = null;
    }
    currentFrameData = null;
  }

  function scheduleNextTick() {
    stopTimer();
    if (disposed || hidden || state.status !== 'ready' || !state.playing || state.frameCount <= 1 || !decoder) {
      return;
    }
    const baseMs = decoder.durationsMs?.[state.currentFrame] ?? currentFrameData?.durationMs ?? 100;
    const delayMs = computeFrameDelayMs(baseMs, state.speed);
    const activeGen = loadGen;
    timerId = scheduleTimer(() => {
      timerId = null;
      if (disposed || activeGen !== loadGen || !state.playing || state.status !== 'ready') return;
      const next = (state.currentFrame + 1) % state.frameCount;
      renderFrame(next, { continuePlayback: true });
    }, delayMs);
  }

  async function renderFrame(index, { continuePlayback = false } = {}) {
    if (disposed || !decoder || state.status !== 'ready') return false;
    const clamped = Math.max(0, Math.min(state.frameCount - 1, Math.trunc(index)));
    const token = ++frameToken;
    const activeGen = loadGen;
    try {
      const frame = await decoder.getFrame(clamped);
      if (disposed || activeGen !== loadGen || token !== frameToken) return false;
      currentFrameData = frame;
      state.currentFrame = clamped;
      if (frame.width > 0 && frame.height > 0) {
        state.width = frame.width;
        state.height = frame.height;
      }
      onFrame?.(frame);
      emit();
      if (continuePlayback && state.playing) {
        scheduleNextTick();
      }
      return true;
    } catch (error) {
      if (disposed || activeGen !== loadGen) return false;
      log.warn(`animation frame decode failed (${error && (error.name || error.message)})`);
      state.playing = false;
      stopTimer();
      emit();
      return false;
    }
  }

  async function load({ bytes, mime = '', name = '', maxCacheBytes, decodePngFrame = null } = {}) {
    const gen = ++loadGen;
    frameToken += 1;
    releaseDecoder();
    state.status = 'loading';
    state.format = null;
    state.fileName = String(name || '');
    state.width = 0;
    state.height = 0;
    state.frameCount = 0;
    state.currentFrame = 0;
    state.playing = false;
    state.speed = DEFAULT_SPEED;
    state.unsupportedReason = null;
    state.savingFrame = false;
    state.exporting = false;
    state.exportDone = 0;
    state.exportTotal = 0;
    state.notice = null;
    emit();

    let opened;
    try {
      opened = await openDecoderFn({ bytes, mime, name, maxCacheBytes, win, decodePngFrame });
    } catch (error) {
      if (disposed || gen !== loadGen) return { ok: false, aborted: true };
      log.warn(`animation open failed (${error && (error.name || error.message)})`);
      state.status = 'error';
      emit();
      return { ok: false, error: error?.message || 'open-failed' };
    }

    if (disposed || gen !== loadGen) {
      opened?.close?.();
      return { ok: false, aborted: true };
    }

    if (!opened || !opened.animated || opened.frameCount <= 1) {
      opened?.close?.();
      state.status = 'idle';
      emit();
      return { ok: false, animated: false };
    }

    if (!opened.supported) {
      opened.close?.();
      state.status = 'unsupported';
      state.format = opened.format;
      state.width = opened.width;
      state.height = opened.height;
      state.frameCount = opened.frameCount;
      state.unsupportedReason = opened.reason || 'animation-decode-unavailable';
      state.playing = false;
      emit();
      return { ok: false, animated: true, unsupported: true, reason: state.unsupportedReason };
    }

    let firstFrame;
    try {
      firstFrame = await opened.getFrame(0);
    } catch (error) {
      opened.close?.();
      if (disposed || gen !== loadGen) return { ok: false, aborted: true };
      log.warn(`animation first frame failed (${error && (error.name || error.message)})`);
      state.status = 'unsupported';
      state.format = opened.format;
      state.frameCount = opened.frameCount;
      state.unsupportedReason = opened.format === 'webp' ? 'webp-decode-unavailable' : 'animation-decode-unavailable';
      emit();
      return { ok: false, animated: true, unsupported: true, reason: state.unsupportedReason };
    }

    if (disposed || gen !== loadGen) {
      opened.close?.();
      return { ok: false, aborted: true };
    }

    decoder = opened;
    currentFrameData = firstFrame;
    state.status = 'ready';
    state.format = opened.format;
    state.width = firstFrame.width || opened.width;
    state.height = firstFrame.height || opened.height;
    state.frameCount = opened.frameCount;
    state.currentFrame = 0;
    state.playing = true;
    state.speed = DEFAULT_SPEED;
    state.unsupportedReason = null;
    onFrame?.(firstFrame);
    emit();
    scheduleNextTick();
    return { ok: true, animated: true, frameCount: state.frameCount, width: state.width, height: state.height, format: state.format };
  }

  function play() {
    if (state.status !== 'ready' || state.frameCount <= 1) return false;
    if (state.playing) return true;
    state.playing = true;
    emit();
    scheduleNextTick();
    return true;
  }

  function pause() {
    if (state.status !== 'ready') return false;
    if (!state.playing) return true;
    state.playing = false;
    stopTimer();
    emit();
    return true;
  }

  function togglePlay() {
    if (state.status !== 'ready') return false;
    return state.playing ? pause() : play();
  }

  async function stepBy(delta) {
    if (state.status !== 'ready' || state.frameCount <= 1) return false;
    state.playing = false;
    stopTimer();
    const next = ((state.currentFrame + delta) % state.frameCount + state.frameCount) % state.frameCount;
    return renderFrame(next, { continuePlayback: false });
  }

  function stepForward() {
    return stepBy(1);
  }

  function stepBack() {
    return stepBy(-1);
  }

  function seekTo(index) {
    if (state.status !== 'ready' || state.frameCount <= 1) return Promise.resolve(false);
    stopTimer();
    return renderFrame(index, { continuePlayback: state.playing });
  }

  function setSpeed(nextSpeed) {
    if (state.status !== 'ready') return false;
    const normalized = normalizeSpeed(nextSpeed);
    state.speed = normalized;
    emit();
    if (state.playing) scheduleNextTick();
    return true;
  }

  async function saveCurrentFrame({ allocator = null } = {}) {
    if (state.status !== 'ready' || !decoder || state.savingFrame) return { ok: false, reason: 'unavailable' };
    state.savingFrame = true;
    state.notice = null;
    emit();
    const activeGen = loadGen;
    try {
      const frame = currentFrameData ?? await decoder.getFrame(state.currentFrame);
      const pngBytes = await encodeFrameFn(frame);
      if (disposed || activeGen !== loadGen) return { ok: false, aborted: true };
      const suggestedName = framePngFilename(state.fileName, state.currentFrame, state.frameCount);
      const picked = await savePickerFn({
        bytes: pngBytes,
        suggestedName,
        mime: 'image/png',
        ext: '.png',
        description: 'PNG Image',
        win,
      });
      if (picked.ok) {
        state.notice = { key: 'animFrameSaved', values: { name: picked.name } };
        return { ok: true, mode: 'picker', name: picked.name, bytes: pngBytes };
      }
      if (picked.cancelled) {
        return { ok: false, cancelled: true };
      }
      const dl = await downloadFn({
        bytes: pngBytes,
        suggestedName,
        mime: 'image/png',
        allocator,
        saveBytesFn,
      });
      state.notice = { key: 'animFrameSaved', values: { name: dl.suggestedName } };
      return { ok: true, mode: 'download', name: dl.suggestedName, bytes: pngBytes };
    } catch (error) {
      log.warn(`save animation frame failed (${error && (error.name || error.message)})`);
      state.notice = { key: 'animFrameSaveFailed' };
      return { ok: false, error: error?.message || 'save-failed' };
    } finally {
      state.savingFrame = false;
      if (!disposed && activeGen === loadGen) emit();
    }
  }

  async function exportAllFrames({ allocator = null, yieldBetweenFrames = true } = {}) {
    if (state.status !== 'ready' || !decoder || state.exporting) return { ok: false, reason: 'unavailable' };
    const controller = new AbortController();
    exportAbort = controller;
    state.exporting = true;
    state.exportDone = 0;
    state.exportTotal = state.frameCount;
    state.notice = null;
    emit();
    const activeGen = loadGen;

    try {
      const res = await exportAllFramesToZip({
        decoder,
        originalName: state.fileName,
        encodeFrameFn,
        signal: controller.signal,
        yieldBetweenFrames,
        onProgress: ({ done, total }) => {
          if (disposed || activeGen !== loadGen) return;
          state.exportDone = done;
          state.exportTotal = total;
          emit();
        },
      });
      if (disposed || activeGen !== loadGen) return { ok: false, aborted: true };
      if (res.cancelled) {
        state.notice = { key: 'animExportCancelled' };
        return { ok: false, cancelled: true };
      }
      if (!res.ok) {
        state.notice = { key: 'animExportFailed' };
        return res;
      }
      const picked = await savePickerFn({
        bytes: res.zipBytes,
        suggestedName: res.filename,
        mime: 'application/zip',
        ext: '.zip',
        description: 'ZIP Archive',
        win,
      });
      if (picked.ok) {
        state.notice = { key: 'animExportSaved', values: { count: res.frameCount, name: picked.name } };
        return { ok: true, mode: 'picker', name: picked.name, frameCount: res.frameCount, zipBytes: res.zipBytes };
      }
      if (picked.cancelled) {
        state.notice = { key: 'animExportCancelled' };
        return { ok: false, cancelled: true };
      }
      const dl = await downloadFn({
        bytes: res.zipBytes,
        suggestedName: res.filename,
        mime: 'application/zip',
        allocator,
        saveBytesFn,
      });
      state.notice = { key: 'animExportSaved', values: { count: res.frameCount, name: dl.suggestedName } };
      return { ok: true, mode: 'download', name: dl.suggestedName, frameCount: res.frameCount, zipBytes: res.zipBytes };
    } catch (error) {
      log.warn(`export all animation frames failed (${error && (error.name || error.message)})`);
      state.notice = { key: 'animExportFailed' };
      return { ok: false, error: error?.message || 'export-failed' };
    } finally {
      if (exportAbort === controller) exportAbort = null;
      state.exporting = false;
      if (!disposed && activeGen === loadGen) emit();
    }
  }

  function cancelExport() {
    if (!exportAbort) return false;
    exportAbort.abort();
    return true;
  }

  function setHidden(isHidden) {
    hidden = Boolean(isHidden);
    if (hidden) stopTimer();
    else if (state.status === 'ready' && state.playing) scheduleNextTick();
  }

  function reset() {
    loadGen += 1;
    frameToken += 1;
    releaseDecoder();
    state.status = 'idle';
    state.format = null;
    state.fileName = '';
    state.width = 0;
    state.height = 0;
    state.frameCount = 0;
    state.currentFrame = 0;
    state.playing = false;
    state.speed = DEFAULT_SPEED;
    state.unsupportedReason = null;
    state.savingFrame = false;
    state.exporting = false;
    state.exportDone = 0;
    state.exportTotal = 0;
    state.notice = null;
    emit();
  }

  function dispose() {
    disposed = true;
    loadGen += 1;
    frameToken += 1;
    releaseDecoder();
  }

  return {
    snapshot,
    load,
    play,
    pause,
    togglePlay,
    stepForward,
    stepBack,
    seekTo,
    setSpeed,
    saveCurrentFrame,
    exportAllFrames,
    cancelExport,
    setHidden,
    reset,
    dispose,
  };
}
