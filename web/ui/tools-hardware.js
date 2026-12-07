import { SOS_MODES, resolveSosCapabilities } from '../app/sos-signal.js';
import { FLASHLIGHT_COLORS, FLASHLIGHT_STEPS, MIRROR_ZOOM_PRESETS } from '../app/tools-settings.js';
import { formatCaptureName, handoffCaptureViaDownload, saveCapabilities, saveCaptureViaPicker } from '../data/capture-output.js';
import { openCameraStream, stopMediaStream } from '../data/capture-devices.js';
import { saveBytes } from '../data/file-download.js';
import { log } from '../data/log.js';
import { probeTorchEnvironment } from '../data/torch-device.js';
import { booleanRow, choiceGroup, commandButton, element, markUnavailable } from './components.js';

// Hardware and light panels for F135 and F162 (SMALL-TOOLS 0.1 §2.2.2-2.2.5, SOS-SIGNAL 0.1 §2.3).

function fill(text, values) {
  return String(text ?? '').replace(/\{(\w+)\}/gu, (m, k) => (k in values ? String(values[k]) : m));
}

export function renderFlashlightPanel({
  settings,
  onUpdateSettings,
  wakeLock,
  toolsStrings,
  locale,
  registerCleanup,
}) {
  const panel = element('section', { class: 'tools-panel', 'aria-labelledby': 'tools-fl-h' });
  let lit = false;
  let clockTimer = null;

  const colorLabels = {
    white: toolsStrings.flashlightColorWhite,
    warm: toolsStrings.flashlightColorWarm,
    red: toolsStrings.flashlightColorRed,
    amber: toolsStrings.flashlightColorAmber,
    green: toolsStrings.flashlightColorGreen,
    blue: toolsStrings.flashlightColorBlue,
  };

  const clockEl = element('span', { class: 'tools-fl-clock' });
  const closeOverlayBtn = commandButton({
    id: 'tools.flashlightClose',
    label: toolsStrings.flashlightStop,
    rank: 'secondary',
    onActivate: () => setLit(false),
  });
  const overlay = element('div', {
    class: `tools-fl-overlay fl-color-${settings.flashlightColor}`,
    role: 'dialog',
    'aria-label': toolsStrings.flashlightHeading,
    tabindex: '-1',
    hidden: true,
  }, [
    element('div', { class: 'tools-fl-overlay-bar' }, [
      clockEl,
      element('span', { class: 'tools-fl-hint', text: toolsStrings.flashlightFullscreenHint }),
      closeOverlayBtn,
    ]),
  ]);

  function updateClock() {
    const tag = locale === 'ru' ? 'ru-RU' : locale === 'uk' ? 'uk-UA' : 'en-US';
    clockEl.textContent = new Date().toLocaleTimeString(tag, { hour: '2-digit', minute: '2-digit' });
  }

  function applyLampStyle() {
    overlay.className = `tools-fl-overlay fl-color-${settings.flashlightColor}`;
    const factor = FLASHLIGHT_STEPS[Math.max(0, Math.min(4, settings.flashlightIntensity - 1))];
    overlay.style.opacity = String(factor);
  }

  function setLit(next) {
    lit = Boolean(next);
    overlay.hidden = !lit;
    if (lit) {
      applyLampStyle();
      updateClock();
      if (clockTimer === null) clockTimer = setInterval(updateClock, 15000);
      wakeLock?.acquire?.();
      overlay.focus();
    } else {
      if (clockTimer !== null) {
        clearInterval(clockTimer);
        clockTimer = null;
      }
      wakeLock?.release?.();
      if (document.fullscreenElement === overlay) {
        Promise.resolve(document.exitFullscreen()).catch((error) => log.info(`flashlight fullscreen exit skipped (${error && error.name})`));
      }
    }
  }

  overlay.addEventListener('click', (event) => {
    if (event.target instanceof HTMLElement && event.target.closest('button')) return;
    setLit(false);
  });
  overlay.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setLit(false);
    }
  });

  const canFs = typeof overlay.requestFullscreen === 'function';
  let fsBtn = commandButton({
    id: 'tools.flashlightFs',
    label: toolsStrings.flashlightFullscreen,
    rank: 'secondary',
    onActivate: async () => {
      setLit(true);
      try {
        await overlay.requestFullscreen();
      } catch (error) {
        log.info(`flashlight fullscreen skipped (${error && error.name})`);
      }
    },
  });
  if (!canFs) fsBtn = markUnavailable(fsBtn, toolsStrings.flashlightFullscreenUnavailable);

  registerCleanup(() => setLit(false));

  panel.append(
    element('h3', { id: 'tools-fl-h', class: 'block-heading', text: toolsStrings.flashlightHeading }),
    element('p', { class: 'local-note', text: toolsStrings.flashlightDisclosure }),
    choiceGroup({
      id: 'tools-fl-color',
      legend: toolsStrings.flashlightColorLabel,
      value: settings.flashlightColor,
      options: FLASHLIGHT_COLORS.map((c) => ({ value: c, label: colorLabels[c] })),
      onChange: (c) => {
        settings = { ...settings, flashlightColor: c };
        onUpdateSettings({ flashlightColor: c });
        applyLampStyle();
      },
    }),
    element('div', { class: 'tools-step-group', role: 'group', 'aria-label': toolsStrings.flashlightIntensityLabel }, [
      element('span', { class: 'local-note', text: toolsStrings.flashlightIntensityLabel }),
      element('div', { class: 'command-row' }, [1, 2, 3, 4, 5].map((step) => (
        commandButton({
          id: `tools.flStep.${step}`,
          label: String(step),
          rank: settings.flashlightIntensity === step ? 'primary' : 'secondary',
          onActivate: () => {
            settings = { ...settings, flashlightIntensity: step };
            onUpdateSettings({ flashlightIntensity: step });
            applyLampStyle();
          },
        })
      ))),
    ]),
    element('div', { class: 'command-row' }, [
      commandButton({
        id: 'tools.flashlightStart',
        label: toolsStrings.flashlightStart,
        rank: 'primary',
        onActivate: () => setLit(true),
      }),
      fsBtn,
    ]),
    overlay,
  );
  return panel;
}

export function renderWaterFlashlightPanel({ toolsStrings }) {
  const panel = element('section', { class: 'tools-panel', 'aria-labelledby': 'tools-wfl-h' });
  const btn = commandButton({
    id: 'tools.waterFlashlightStart',
    label: toolsStrings.waterFlashlightStart,
    rank: 'primary',
    onActivate: () => {},
  });
  const disabledWrap = markUnavailable(btn, toolsStrings.waterFlashlightUnavailable);
  panel.append(
    element('h3', { id: 'tools-wfl-h', class: 'block-heading', text: toolsStrings.waterFlashlightHeading }),
    disabledWrap,
  );
  return panel;
}

export function renderMirrorPanel({
  settings,
  onUpdateSettings,
  allocator,
  draftStore,
  toolsStrings,
  captureStrings,
  registerCleanup,
}) {
  const panel = element('section', { class: 'tools-panel', 'aria-labelledby': 'tools-mirror-h' });
  const hasCamApi = typeof navigator?.mediaDevices?.getUserMedia === 'function';
  let stream = null;
  let trackZoomSupported = false;
  let pendingDraft = null;

  const videoEl = element('video', { class: 'tools-mirror-video', autoplay: true, playsinline: true, muted: true });
  const frameEl = element('div', {
    class: `tools-mirror-frame${settings.mirrorBacklight ? ' has-backlight' : ''}`,
  }, [videoEl]);
  const statusEl = element('p', { class: 'local-note', role: 'status', hidden: true });
  const zoomNoteEl = element('p', { class: 'local-note', hidden: true, text: toolsStrings.mirrorZoomDigitalNote });
  const draftActionsEl = element('div', { class: 'command-row', hidden: true });

  const errorReasons = {
    unsupported: toolsStrings.mirrorUnavailableApi,
    denied: toolsStrings.mirrorDenied,
    'no-device': toolsStrings.mirrorNoDevice,
    busy: toolsStrings.mirrorBusy,
    failed: toolsStrings.mirrorFailed,
  };

  function showStatus(text) {
    statusEl.textContent = text || '';
    statusEl.hidden = !text;
  }

  function applyVideoTransform() {
    const scaleX = settings.mirrorFlipped ? -settings.mirrorZoom : settings.mirrorZoom;
    const scaleY = settings.mirrorZoom;
    videoEl.style.transform = `scale(${scaleX}, ${scaleY})`;
    frameEl.classList.toggle('has-backlight', settings.mirrorBacklight);
  }

  async function applyZoom(zoom) {
    settings = { ...settings, mirrorZoom: zoom };
    onUpdateSettings({ mirrorZoom: zoom });
    const track = stream?.getVideoTracks?.()?.[0];
    const caps = typeof track?.getCapabilities === 'function' ? track.getCapabilities() : null;
    if (caps?.zoom && typeof track.applyConstraints === 'function') {
      const clamped = Math.min(caps.zoom.max, Math.max(caps.zoom.min, zoom));
      try {
        await track.applyConstraints({ advanced: [{ zoom: clamped }] });
        trackZoomSupported = true;
        zoomNoteEl.hidden = true;
        videoEl.style.transform = settings.mirrorFlipped ? 'scaleX(-1)' : '';
        return;
      } catch (error) {
        log.info(`mirror hardware zoom skipped (${error && error.name})`);
      }
    }
    trackZoomSupported = false;
    zoomNoteEl.hidden = zoom <= 1;
    applyVideoTransform();
  }

  function stopMirror() {
    if (stream) {
      stopMediaStream(stream);
      stream = null;
    }
    videoEl.srcObject = null;
    trackZoomSupported = false;
    zoomNoteEl.hidden = true;
  }

  let toggleBtn = commandButton({
    id: 'tools.mirrorToggle',
    label: toolsStrings.mirrorStart,
    rank: 'primary',
    onActivate: async () => {
      if (stream) {
        stopMirror();
        toggleBtn.querySelector('.command-caption').textContent = toolsStrings.mirrorStart;
        return;
      }
      const res = await openCameraStream({ facingMode: 'user', audio: false });
      if (!res.ok) {
        showStatus(errorReasons[res.reason] || toolsStrings.mirrorFailed);
        return;
      }
      stream = res.stream;
      videoEl.srcObject = stream;
      toggleBtn.querySelector('.command-caption').textContent = toolsStrings.mirrorStop;
      showStatus('');
      await applyZoom(settings.mirrorZoom);
    },
  });
  if (!hasCamApi) {
    toggleBtn = markUnavailable(toggleBtn, toolsStrings.mirrorUnavailableApi);
  }

  function drawDraftActions() {
    if (!pendingDraft) {
      draftActionsEl.hidden = true;
      draftActionsEl.replaceChildren();
      return;
    }
    draftActionsEl.hidden = false;
    draftActionsEl.replaceChildren(
      commandButton({
        id: 'tools.mirrorConfirmDownload',
        label: captureStrings.captureConfirmDownload,
        rank: 'primary',
        onActivate: async () => {
          const id = pendingDraft.id;
          pendingDraft = null;
          if (draftStore) await draftStore.deleteDraft(id);
          drawDraftActions();
          showStatus(captureStrings.captureStatusDownloadConfirmed);
        },
      }),
      commandButton({
        id: 'tools.mirrorRetryDownload',
        label: captureStrings.captureRetryDownload,
        onActivate: () => {
          if (pendingDraft) saveBytes(pendingDraft.name, pendingDraft.bytes, pendingDraft.mime);
        },
      }),
      commandButton({
        id: 'tools.mirrorDiscardDownload',
        label: captureStrings.captureDiscard,
        rank: 'secondary',
        onActivate: async () => {
          const id = pendingDraft.id;
          pendingDraft = null;
          if (draftStore) await draftStore.deleteDraft(id);
          drawDraftActions();
          showStatus('');
        },
      }),
    );
  }

  async function captureSnapshot() {
    if (!stream || !(videoEl.videoWidth > 0 && videoEl.videoHeight > 0)) {
      showStatus(captureStrings.frameNoVideoNotice);
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = videoEl.videoWidth;
    canvas.height = videoEl.videoHeight;
    const ctx = canvas.getContext('2d');
    if (settings.mirrorFlipped) {
      ctx.translate(canvas.width, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
    if (!blob) return;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const baseName = formatCaptureName({ kind: 'photo', ext: '.jpg', date: new Date(), label: 'mirror' });
    const allocated = allocator ? await allocator.allocate(baseName) : { name: baseName };
    const caps = saveCapabilities();
    if (caps.savePicker) {
      const saved = await saveCaptureViaPicker({
        bytes,
        suggestedName: allocated.name,
        mime: 'image/jpeg',
        ext: '.jpg',
        description: 'Mirror photo',
      });
      if (saved.ok) {
        showStatus(fill(toolsStrings.mirrorSavedNotice, { name: saved.name }));
        return;
      }
      if (saved.cancelled) {
        showStatus(captureStrings.captureStatusSaveCancelled);
        return;
      }
    }
    const draftId = `mirror-${Date.now()}`;
    if (draftStore) {
      await draftStore.saveDraft({ id: draftId, kind: 'photo', filename: allocated.name, mime: 'image/jpeg', bytes });
    }
    const handed = await handoffCaptureViaDownload({
      bytes,
      suggestedName: allocated.name,
      mime: 'image/jpeg',
      allocator: null,
      saveBytesFn: saveBytes,
    });
    pendingDraft = { id: draftId, name: handed.suggestedName, bytes, mime: 'image/jpeg' };
    drawDraftActions();
    showStatus(fill(toolsStrings.mirrorDownloadNotice, { name: handed.suggestedName }));
  }

  registerCleanup(stopMirror);
  applyVideoTransform();

  panel.append(
    element('h3', { id: 'tools-mirror-h', class: 'block-heading', text: toolsStrings.mirrorHeading }),
    element('p', { class: 'local-note', text: toolsStrings.mirrorDisclosure }),
    element('div', { class: 'command-row' }, [
      toggleBtn,
      commandButton({
        id: 'tools.mirrorCapture',
        label: toolsStrings.mirrorCapturePhoto,
        rank: 'secondary',
        onActivate: captureSnapshot,
      }),
    ]),
    element('div', { class: 'tools-options-row' }, [
      booleanRow({
        id: 'tools-mirror-flip',
        label: toolsStrings.mirrorFlip,
        checked: settings.mirrorFlipped,
        onChange: (checked) => {
          settings = { ...settings, mirrorFlipped: checked };
          onUpdateSettings({ mirrorFlipped: checked });
          if (!trackZoomSupported) applyVideoTransform();
          else videoEl.style.transform = checked ? 'scaleX(-1)' : '';
        },
      }),
      booleanRow({
        id: 'tools-mirror-backlight',
        label: toolsStrings.mirrorBacklight,
        checked: settings.mirrorBacklight,
        onChange: (checked) => {
          settings = { ...settings, mirrorBacklight: checked };
          onUpdateSettings({ mirrorBacklight: checked });
          applyVideoTransform();
        },
      }),
    ]),
    element('div', { class: 'command-row' }, MIRROR_ZOOM_PRESETS.map((z) => (
      commandButton({
        id: `tools.mirrorZoom.${z}`,
        label: `x${z}`,
        rank: settings.mirrorZoom === z ? 'primary' : 'secondary',
        onActivate: () => applyZoom(z),
      })
    ))),
    zoomNoteEl,
    frameEl,
    statusEl,
    draftActionsEl,
  );
  return panel;
}

export function renderTorchPanel({ torchController, toolsStrings, registerCleanup }) {
  const panel = element('section', { class: 'tools-panel', 'aria-labelledby': 'tools-torch-h' });
  const env = probeTorchEnvironment();
  const statusEl = element('p', { class: 'local-note', role: 'status', text: toolsStrings.torchOff });

  const envReasons = {
    'insecure-context': toolsStrings.torchInsecure,
    'no-camera-api': toolsStrings.torchNoApi,
    'torch-unsupported': toolsStrings.torchUnsupported,
    denied: toolsStrings.torchDenied,
    'no-device': toolsStrings.torchNoDevice,
    busy: toolsStrings.torchBusy,
  };

  let toggleBtn = commandButton({
    id: 'tools.torchToggle',
    label: toolsStrings.torchToggleOn,
    rank: 'primary',
    onActivate: async () => {
      if (torchController.state.active) {
        await torchController.deactivate();
        toggleBtn.querySelector('.command-caption').textContent = toolsStrings.torchToggleOn;
        statusEl.textContent = toolsStrings.torchOff;
        return;
      }
      const res = await torchController.activate();
      if (res.ok) {
        toggleBtn.querySelector('.command-caption').textContent = toolsStrings.torchToggleOff;
        statusEl.textContent = toolsStrings.torchActive;
      } else {
        const reasonText = envReasons[res.reason] || toolsStrings.torchUnsupported;
        statusEl.textContent = reasonText;
        markUnavailable(toggleBtn, reasonText);
      }
    },
  });
  if (!env.supported) {
    const reasonText = envReasons[env.reason] || toolsStrings.torchNoApi;
    toggleBtn = markUnavailable(toggleBtn, reasonText);
    statusEl.textContent = reasonText;
  }

  registerCleanup(() => {
    torchController.deactivate();
  });

  panel.append(
    element('h3', { id: 'tools-torch-h', class: 'block-heading', text: toolsStrings.torchHeading }),
    element('p', { class: 'local-note', text: toolsStrings.torchOsOnlyNote }),
    toggleBtn,
    statusEl,
  );
  return panel;
}

export function renderSosPanel({
  sosController,
  audioAvailable,
  torchAvailable,
  toolsStrings,
  registerCleanup,
}) {
  const panel = element('section', { class: 'tools-panel', 'aria-labelledby': 'tools-sos-h' });
  const caps = resolveSosCapabilities({ audioAvailable, torchAvailable, screenAvailable: true });
  const statusEl = element('p', { class: 'local-note', role: 'status', hidden: true });
  const strobeOverlay = element('div', {
    class: 'tools-sos-overlay',
    role: 'dialog',
    'aria-label': toolsStrings.sosActiveLabel,
    tabindex: '-1',
    hidden: true,
  }, [
    element('div', { class: 'tools-sos-banner' }, [
      element('p', { text: toolsStrings.sosActiveLabel }),
      commandButton({
        id: 'tools.sosOverlayStop',
        label: toolsStrings.sosStop,
        rank: 'danger',
        onActivate: () => sosController.stop(),
      }),
    ]),
  ]);

  strobeOverlay.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      sosController.stop();
    }
  });

  const modeLabels = {
    ALL: toolsStrings.sosModeAll,
    SOUND_ONLY: toolsStrings.sosModeSoundOnly,
    LIGHT_ONLY: toolsStrings.sosModeLightOnly,
  };

  let startBtn = commandButton({
    id: 'tools.sosStart',
    label: toolsStrings.sosStart,
    rank: 'danger',
    onActivate: async () => {
      await sosController.start();
    },
  });
  if (!caps.canStart) startBtn = markUnavailable(startBtn, toolsStrings.sosNoOutput);

  const stopBtn = commandButton({
    id: 'tools.sosStop',
    label: toolsStrings.sosStop,
    rank: 'secondary',
    onActivate: () => sosController.stop(),
  });

  const modeButtonsWrap = element('div', { class: 'tools-sos-modes', role: 'group', 'aria-label': toolsStrings.sosModeLabel });

  function drawState(state) {
    strobeOverlay.hidden = !state.active || state.mode === 'SOUND_ONLY';
    strobeOverlay.classList.toggle('is-lit', state.lightOn === true);
    if (state.active && !strobeOverlay.hidden && document.activeElement !== strobeOverlay) {
      strobeOverlay.focus();
    }
    const notices = [];
    if (state.soundReason) notices.push(toolsStrings.sosAudioUnavailable);
    if (state.torchReason) notices.push(fill(toolsStrings.sosTorchFallback, { reason: state.torchReason }));
    statusEl.textContent = notices.join(' ');
    statusEl.hidden = notices.length === 0;

    modeButtonsWrap.replaceChildren(...SOS_MODES.map((m) => {
      const btn = commandButton({
        id: `tools.sosMode.${m}`,
        label: modeLabels[m],
        rank: state.mode === m ? 'primary' : 'secondary',
        onActivate: () => sosController.setMode(m),
      });
      if (m === 'SOUND_ONLY' && !caps.soundOnlyAvailable) {
        return markUnavailable(btn, toolsStrings.sosAudioUnavailable);
      }
      return btn;
    }));
  }

  registerCleanup(() => {
    sosController.stop();
  });

  const onDocKey = (event) => {
    if (event.key === 'Escape' && sosController.state.active) {
      event.preventDefault();
      sosController.stop();
    }
  };
  document.addEventListener('keydown', onDocKey);
  registerCleanup(() => document.removeEventListener('keydown', onDocKey));

  drawState(sosController.state);

  panel.append(
    element('h3', { id: 'tools-sos-h', class: 'block-heading', text: toolsStrings.sosHeading }),
    element('p', { class: 'tools-sos-disclaimer', text: toolsStrings.sosResponderDisclaimer }),
    element('p', { class: 'local-note', text: toolsStrings.sosPhotosensitivityNotice }),
    element('p', { class: 'local-note', text: toolsStrings.sosAudioDisclosure }),
    element('p', { class: 'local-note', text: toolsStrings.sosWatchNote }),
    modeButtonsWrap,
    element('div', { class: 'command-row' }, [startBtn, stopBtn]),
    statusEl,
    strobeOverlay,
  );

  return {
    panel,
    sync: drawState,
  };
}
