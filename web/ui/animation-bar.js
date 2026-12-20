import { createAnimationPlayer, DEFAULT_SPEED, SPEED_OPTIONS } from '../app/animation-player.js';
import { getPlayerStrings } from '../app/player-strings.js';
import { sniffAnimationHead } from '../data/animation-frames.js';
import { log } from '../data/log.js';
import { commandButton, element, setCommandGlyph } from './components.js';

// Compact animation control bar below the viewer stage for multi-frame GIF, animated WebP, and
// APNG images: playback toggle, frame stepping, speed selector, scrubber with frame counter,
// single-frame PNG save, cancellable ZIP all-frame export, loading indicator, and disabled-with-
// reason fallback on browsers without animated WebP decoding.

const HEAD_SNIFF_BYTES = 65536;
const LARGE_ANIM_LOADING_THRESHOLD = 256 * 1024;

function fill(text, values) {
  return String(text ?? '').replace(/\{(\w+)\}/gu, (match, name) => String(values[name] ?? match));
}

function isAnimationCandidate(entry) {
  return Boolean(entry && entry.category === 'IMAGE' && /\.(gif|webp|png|apng)$/iu.test(entry.name || ''));
}

export function createAnimationBar({
  strings = null,
  allocator = null,
  onCanvasReady = null,
} = {}) {
  const fallback = getPlayerStrings('en');
  const s = (key) => strings?.[key] ?? fallback[key] ?? key;

  const canvas = element('canvas', {
    class: 'viewer-image viewer-animation-canvas',
    hidden: true,
    'aria-hidden': 'true',
  });
  const ctx = canvas.getContext?.('2d') ?? null;

  let activeEntry = null;
  let canvasActivated = false;
  let attachGen = 0;

  const loadingLine = element('p', {
    class: 'viewer-note anim-loading',
    role: 'status',
    text: s('animLoading'),
    hidden: true,
  });

  const scrubber = element('input', {
    id: 'anim-frame-slider',
    type: 'range',
    class: 'anim-range',
    dir: 'ltr',
    min: '1',
    max: '1',
    step: '1',
    value: '1',
    'aria-label': s('animFrameScrub'),
  });
  const counter = element('span', { class: 'anim-counter', dir: 'ltr', 'aria-live': 'off' });
  const scrubRow = element('div', { class: 'anim-scrub-row', dir: 'ltr' }, [scrubber, counter]);

  const playPauseBtn = commandButton({
    id: 'anim.playPause',
    label: s('animPause'),
    glyphMeaning: 'media.pause',
    compact: true,
    onActivate: () => player.togglePlay(),
    attributes: { title: `${s('animPause')} (Space)` },
  });
  const stepBackBtn = commandButton({
    id: 'anim.stepBack',
    label: s('animStepBack'),
    glyphMeaning: 'media.frame-back',
    onActivate: () => player.stepBack(),
    attributes: { title: `${s('animStepBack')} (,)` },
  });
  const stepForwardBtn = commandButton({
    id: 'anim.stepForward',
    label: s('animStepForward'),
    glyphMeaning: 'media.frame-forward',
    onActivate: () => player.stepForward(),
    attributes: { title: `${s('animStepForward')} (.)` },
  });

  const speedSelect = element('select', {
    id: 'anim-speed',
    class: 'select-field anim-speed',
    'aria-label': s('animSpeedLabel'),
  }, SPEED_OPTIONS.map((rate) => element('option', {
    value: String(rate),
    text: `${rate}x`,
    selected: rate === DEFAULT_SPEED ? true : null,
  })));
  const speedField = element('div', { class: 'anim-speed-field' }, [
    element('label', { for: 'anim-speed', class: 'anim-speed-label', text: s('animSpeedLabel') }),
    speedSelect,
  ]);

  const saveFrameBtn = commandButton({
    id: 'anim.saveFrame',
    label: s('animSaveFrame'),
    glyphMeaning: 'media.capture-frame',
    onActivate: () => player.saveCurrentFrame({ allocator }),
  });
  const exportAllBtn = commandButton({
    id: 'anim.exportAll',
    label: s('animExportAll'),
    glyphMeaning: 'action.export',
    onActivate: () => player.exportAllFrames({ allocator }),
  });

  const buttonsRow = element('div', { class: 'anim-buttons command-row' }, [
    playPauseBtn,
    stepBackBtn,
    stepForwardBtn,
    speedField,
    saveFrameBtn,
    exportAllBtn,
  ]);

  const exportProgress = element('progress', { class: 'anim-export-progress', max: '1', value: '0' });
  const exportLabel = element('span', { class: 'anim-export-label', role: 'status' });
  const cancelExportBtn = commandButton({
    id: 'anim.exportCancel',
    label: s('animExportCancel'),
    glyphMeaning: 'action.cancel',
    rank: 'secondary',
    onActivate: () => player.cancelExport(),
  });
  const exportRow = element('div', { class: 'anim-export-row', hidden: true }, [
    exportProgress,
    exportLabel,
    cancelExportBtn,
  ]);

  const unsupportedLine = element('p', {
    id: 'anim-unsupported-reason',
    class: 'unavailable-reason anim-unsupported',
    role: 'status',
    hidden: true,
  });

  const noticeLine = element('p', {
    class: 'viewer-note anim-notice',
    role: 'status',
    hidden: true,
  });

  const controlsBody = element('div', { class: 'anim-controls-body' }, [
    scrubRow,
    buttonsRow,
    exportRow,
    unsupportedLine,
    noticeLine,
  ]);

  const bar = element('div', {
    class: 'anim-controls',
    role: 'region',
    'aria-label': s('animControlsLabel'),
    hidden: true,
  }, [loadingLine, controlsBody]);

  const actionButtons = [playPauseBtn, stepBackBtn, stepForwardBtn, saveFrameBtn, exportAllBtn];

  function setButtonDisabled(btn, disabled, reasonId = null) {
    if (disabled) {
      btn.setAttribute('aria-disabled', 'true');
      btn.classList.add('is-unavailable');
      if (reasonId) btn.setAttribute('aria-describedby', reasonId);
    } else {
      btn.removeAttribute('aria-disabled');
      btn.classList.remove('is-unavailable');
      if (btn.getAttribute('aria-describedby') === 'anim-unsupported-reason') {
        btn.removeAttribute('aria-describedby');
      }
    }
  }

  function paintFrame(frame) {
    if (!ctx || !frame || !(frame.width > 0 && frame.height > 0)) return;
    if (canvas.width !== frame.width || canvas.height !== frame.height) {
      canvas.width = frame.width;
      canvas.height = frame.height;
    }
    ctx.clearRect(0, 0, frame.width, frame.height);
    if (frame.source) {
      ctx.drawImage(frame.source, 0, 0, frame.width, frame.height);
    } else if (frame.rgba) {
      const imgData = ctx.createImageData(frame.width, frame.height);
      imgData.data.set(frame.rgba);
      ctx.putImageData(imgData, 0, 0);
    }
    if (!canvasActivated && activeEntry) {
      canvasActivated = true;
      canvas.hidden = false;
      canvas.setAttribute('alt', activeEntry.name || '');
      onCanvasReady?.({ entry: activeEntry, canvas, width: frame.width, height: frame.height });
    }
  }

  function sync(snap) {
    if (snap.status === 'idle' || snap.status === 'error') {
      bar.hidden = true;
      loadingLine.hidden = true;
      controlsBody.hidden = true;
      return;
    }
    if (snap.status === 'loading') {
      bar.hidden = false;
      loadingLine.hidden = false;
      controlsBody.hidden = true;
      return;
    }

    bar.hidden = false;
    loadingLine.hidden = true;
    controlsBody.hidden = false;

    const isUnsupported = snap.status === 'unsupported';
    const total = Math.max(1, snap.frameCount);
    const current = Math.min(total, Math.max(1, snap.currentFrame + 1));
    const counterText = fill(s('animFrameCounter'), { current, total });
    scrubber.max = String(total);
    scrubber.value = String(current);
    scrubber.setAttribute('aria-valuetext', counterText);
    counter.textContent = counterText;

    const caption = playPauseBtn.querySelector('.command-caption');
    const playLabel = snap.playing ? s('animPause') : s('animPlay');
    if (caption) caption.textContent = playLabel;
    setCommandGlyph(playPauseBtn, snap.playing ? 'media.pause' : 'media.play');
    playPauseBtn.setAttribute('title', `${playLabel} (Space)`);

    speedSelect.value = String(snap.speed);

    if (isUnsupported) {
      const reasonText = snap.unsupportedReason === 'webp-decode-unavailable'
        ? s('animWebpUnsupported')
        : s('animDecodeUnsupported');
      unsupportedLine.textContent = reasonText;
      unsupportedLine.hidden = false;
      scrubber.disabled = true;
      scrubber.setAttribute('aria-describedby', 'anim-unsupported-reason');
      speedSelect.disabled = true;
      speedSelect.setAttribute('aria-describedby', 'anim-unsupported-reason');
      for (const btn of actionButtons) setButtonDisabled(btn, true, 'anim-unsupported-reason');
      exportRow.hidden = true;
      noticeLine.hidden = true;
      return;
    }

    unsupportedLine.hidden = true;
    scrubber.disabled = false;
    scrubber.removeAttribute('aria-describedby');
    speedSelect.disabled = false;
    speedSelect.removeAttribute('aria-describedby');
    setButtonDisabled(playPauseBtn, false);
    setButtonDisabled(stepBackBtn, false);
    setButtonDisabled(stepForwardBtn, false);
    setButtonDisabled(saveFrameBtn, snap.savingFrame || snap.exporting);
    setButtonDisabled(exportAllBtn, snap.exporting);

    exportRow.hidden = !snap.exporting;
    if (snap.exporting) {
      exportProgress.max = String(Math.max(1, snap.exportTotal));
      exportProgress.value = String(snap.exportDone);
      exportLabel.textContent = fill(s('animExportProgress'), { done: snap.exportDone, total: snap.exportTotal });
    }

    if (snap.notice) {
      noticeLine.textContent = fill(s(snap.notice.key), snap.notice.values ?? {});
      noticeLine.hidden = false;
    } else {
      noticeLine.textContent = '';
      noticeLine.hidden = true;
    }
  }

  const player = createAnimationPlayer({
    onStateChange: sync,
    onFrame: paintFrame,
  });

  scrubber.addEventListener('input', () => {
    if (scrubber.disabled) return;
    player.seekTo(Number(scrubber.value) - 1);
  });

  speedSelect.addEventListener('change', () => {
    if (speedSelect.disabled) return;
    player.setSpeed(Number(speedSelect.value));
  });

  const onVisibility = () => player.setHidden(document.hidden);
  document.addEventListener('visibilitychange', onVisibility);

  function detach() {
    attachGen += 1;
    activeEntry = null;
    canvasActivated = false;
    canvas.hidden = true;
    player.reset();
    bar.hidden = true;
  }

  async function attachEntry(entry, ensureEntryFile) {
    if (!entry || !isAnimationCandidate(entry)) {
      detach();
      return;
    }
    if (activeEntry === entry) return;

    detach();
    activeEntry = entry;
    const gen = ++attachGen;

    let file = entry.file ?? null;
    if (!file && typeof ensureEntryFile === 'function') {
      try {
        file = await ensureEntryFile(entry);
      } catch (error) {
        log.info(`animation file load skipped (${error && error.name})`);
        return;
      }
    }
    if (!file || gen !== attachGen || activeEntry !== entry) return;

    try {
      const headBuf = await file.slice(0, HEAD_SNIFF_BYTES).arrayBuffer();
      if (gen !== attachGen || activeEntry !== entry) return;
      const sniff = sniffAnimationHead(new Uint8Array(headBuf), file.size);
      if (!sniff.maybeAnimated) return;
      if (file.size >= LARGE_ANIM_LOADING_THRESHOLD) {
        bar.hidden = false;
        loadingLine.hidden = false;
        controlsBody.hidden = true;
      }
      const fullBuf = await file.arrayBuffer();
      if (gen !== attachGen || activeEntry !== entry) return;
      await player.load({
        bytes: new Uint8Array(fullBuf),
        mime: file.type || '',
        name: file.name || entry.name,
      });
    } catch (error) {
      if (gen !== attachGen) return;
      log.warn(`animation attach failed (${error && (error.name || error.message)})`);
      detach();
    }
  }

  function runCommand(command) {
    if (player.snapshot().status !== 'ready') return false;
    if (command === 'animPlayPause') return player.togglePlay();
    if (command === 'animStepBack') { player.stepBack(); return true; }
    if (command === 'animStepForward') { player.stepForward(); return true; }
    return false;
  }

  return {
    bar,
    canvas,
    attachEntry,
    detach,
    runCommand,
    isCanvasActiveFor(entry) {
      return Boolean(entry && activeEntry === entry && canvasActivated && player.snapshot().status === 'ready');
    },
    isReadyFor(entry) {
      return Boolean(entry && activeEntry === entry && player.snapshot().status === 'ready');
    },
    snapshot: () => player.snapshot(),
    dispose() {
      attachGen += 1;
      document.removeEventListener('visibilitychange', onVisibility);
      player.dispose();
    },
  };
}
