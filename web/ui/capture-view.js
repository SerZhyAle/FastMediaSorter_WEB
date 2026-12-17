import { ASPECT_RATIOS, CAMERA_SCENARIOS } from '../app/capture-geometry.js';
import { formatTime } from '../app/media-player.js';
import { booleanRow, commandButton, element, markUnavailable } from './components.js';
import { openImageEditorModal } from './image-editor-view.js';

// DOM view for `#/capture` (F104-F107, F161; CAPTURE-OUTPUT 0.12).
// Keeps all state and media streams in capture-session.js; renders accessible controls,
// disabled-with-reason floor fallbacks, disclosures, post-capture routes and recovery items.

function fill(text, values = {}) {
  return String(text ?? '').replace(/\{(\w+)\}/gu, (match, key) => String(values[key] ?? match));
}

function formatStatusText(status, cs) {
  if (!status) return '';
  const { code, params = {} } = status;
  if (code === 'cameraReady') return cs.captureStatusCameraReady;
  if (code === 'cameraNotStarted') return cs.captureUnsupportedCamera;
  if (code === 'cameraUnavailable') return cs.captureUnsupportedCamera;
  if (code === 'screenUnavailable') return cs.captureUnsupportedScreen;
  if (code === 'photoCaptured') return fill(cs.captureStatusPhotoCaptured, params);
  if (code === 'photoCapturedNoGps') return fill(cs.captureStatusPhotoNoGps, { name: params.name, reason: params.gpsReason });
  if (code === 'screenshotCaptured') return fill(cs.captureStatusScreenshotCaptured, params);
  if (code === 'recordingReady') return fill(cs.captureStatusRecordingReady, params);
  if (code === 'recordingReadyAudioAbsent') return fill(cs.captureStatusRecordingAudioAbsent, params);
  if (code === 'recordingIncompleteRecovery') return fill(cs.captureStatusIncompleteRecovery, params);
  if (code === 'savedPicker') return fill(cs.captureStatusSavedPicker, params);
  if (code === 'downloadHandedOff') return fill(cs.captureStatusDownloadHandedOff, params);
  if (code === 'downloadConfirmed') return cs.captureStatusDownloadConfirmed;
  if (code === 'saveCancelled') return cs.captureStatusSaveCancelled;
  if (code === 'saveDenied') return cs.captureStatusSaveDenied;
  if (code === 'pickerUnsupported') return cs.captureStatusPickerUnsupported;
  if (code === 'screenshotCopied') return cs.captureStatusCopied;
  if (code === 'storageQuotaWarning') return cs.captureStatusQuotaWarning;
  if (code === 'encoderUnavailable') return params.kind === 'audio' ? cs.captureUnsupportedM4a : cs.captureUnsupportedMp4;
  if (code.endsWith(':denied')) return cs.captureStatusErrorDenied;
  if (code.endsWith(':no-device')) return cs.captureStatusErrorNoDevice;
  if (code.endsWith(':busy')) return cs.captureStatusErrorBusy;
  if (code === 'recordingActive') return fill(cs.captureRecordingBadge, { elapsed: '0:00' });
  return cs.captureStatusFailed;
}

export function createCaptureView({
  session,
  strings,
  captureStrings,
  editorStrings,
  allocator = null,
  draftStore = null,
  onOpenInViewer = null,
  onSendFile = null,
  onShareFile = null,
  onTranslateCapture = null,
  translateUnavailable = '',
}) {
  const cs = captureStrings;
  const root = element('div', { class: 'capture-surface' });
  const modalHost = element('div', { class: 'capture-modal-host' });
  const statusLine = element('p', { class: 'local-note', role: 'status', id: 'capture-status', hidden: true });
  const disclosure = element('p', { class: 'capture-disclosure', text: cs.captureStorageDisclosure });

  const tabsHost = element('div', { id: 'capture-tabs', class: 'capture-tabs', role: 'tablist', 'aria-label': cs.captureTitle });
  const bodyHost = element('div', { class: 'capture-body' });
  const resultHost = element('div', { class: 'capture-result-host' });
  const recoverySection = element('section', { id: 'capture-recovery', class: 'capture-panel', 'aria-labelledby': 'capture-recovery-title' });

  const videoEl = element('video', { class: 'capture-viewfinder', autoplay: true, muted: true, playsinline: true });
  const gridOverlay = element('div', { class: 'capture-grid-overlay', 'aria-hidden': 'true', hidden: true });
  for (let i = 0; i < 9; i += 1) gridOverlay.append(element('span', { class: 'capture-grid-cell' }));

  let previewUrl = null;
  let previewArtifactId = null;
  let activeEditor = null;
  let voiceNameDraft = '';
  let lastStream = null;
  let lastStructureKey = '';

  function revokePreviewUrl() {
    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
      previewUrl = null;
      previewArtifactId = null;
    }
  }

  function artifactToFile(artifact) {
    return new File([artifact.bytes], artifact.filename, { type: artifact.mime });
  }

  function renderTabs(snap) {
    const defs = [
      ['camera', cs.captureTabCamera],
      ['voice', cs.captureTabVoice],
      ['screen', cs.captureTabScreen],
    ];
    tabsHost.replaceChildren(...defs.map(([id, label]) => commandButton({
      id: `capture.tab.${id}`,
      label,
      onActivate: () => session.setTab(id),
      attributes: {
        role: 'tab',
        class: `command command-ordinary capture-tab${snap.activeTab === id ? ' is-active' : ''}`,
        'aria-selected': String(snap.activeTab === id),
      },
    })));
  }

  function buildCameraPanel(snap) {
    const { capabilities: caps, settings, videoDevices, cameraActive, recording } = snap;
    const isVideoRec = recording?.kind === 'video';
    const recMp4Ok = caps.recording.videoWithAudio || caps.recording.videoOnly;

    if (videoEl.srcObject !== snap.previewStream) {
      lastStream = snap.previewStream;
      videoEl.srcObject = snap.previewStream;
      if (snap.previewStream) videoEl.play?.().catch(() => { /* autoplay guard handled by muted playsinline */ });
    }
    gridOverlay.hidden = !settings.gridEnabled;

    const scenarioBanner = settings.scenario === 'ocr-translate'
      ? element('p', { class: 'capture-scenario-banner', text: cs.captureScenarioOcrBanner })
      : null;

    let cameraToggleBtn = commandButton({
      id: 'capture.cameraToggle',
      label: cameraActive ? cs.captureCameraStop : cs.captureCameraStart,
      rank: cameraActive ? 'secondary' : 'primary',
      onActivate: () => (cameraActive ? session.stopCamera() : session.startCamera()),
    });
    if (!caps.camera) cameraToggleBtn = markUnavailable(cameraToggleBtn, cs.captureUnsupportedCamera);

    let shootBtn = commandButton({
      id: 'capture.photoShoot',
      label: cs.capturePhotoShoot,
      rank: 'primary',
      onActivate: () => session.capturePhoto(videoEl),
    });
    if (!caps.camera) shootBtn = markUnavailable(shootBtn, cs.captureUnsupportedCamera);

    let videoBtn = commandButton({
      id: 'capture.videoToggle',
      label: isVideoRec ? cs.captureVideoStop : cs.captureVideoStart,
      onActivate: () => (isVideoRec ? session.stopRecording() : session.startRecording({ kind: 'video' })),
    });
    if (!caps.camera) videoBtn = markUnavailable(videoBtn, cs.captureUnsupportedCamera);
    else if (!recMp4Ok) videoBtn = markUnavailable(videoBtn, cs.captureUnsupportedMp4);

    const lensSelect = element('select', { id: 'capture-lens', class: 'select-field' }, (
      videoDevices.length > 0
        ? videoDevices.map((d) => element('option', { value: d.deviceId, text: d.label, selected: d.deviceId === settings.deviceId }))
        : [element('option', { value: '', text: cs.captureLensDefault, selected: true })]
    ));
    lensSelect.addEventListener('change', () => session.selectLens(lensSelect.value));

    const zoomSlider = element('input', {
      type: 'range',
      id: 'capture-zoom',
      class: 'player-range',
      min: '1',
      max: '4',
      step: '0.1',
      value: String(settings.zoom),
    });
    const zoomValue = element('span', { class: 'player-slider-val', text: `${settings.zoom}x` });
    zoomSlider.addEventListener('input', () => {
      const val = Number(zoomSlider.value);
      zoomValue.textContent = `${val}x`;
      session.updateSettings({ zoom: val });
    });
    const zoomPresets = [1, 2, 3].map((z) => commandButton({
      id: `capture.zoom.${z}`,
      label: `${z}x`,
      onActivate: () => session.updateSettings({ zoom: z }),
    }));

    const aspectLabels = {
      '16:9': cs.captureAspect16x9,
      '4:3': cs.captureAspect4x3,
      '1:1': cs.captureAspect1x1,
      full: cs.captureAspectFull,
    };
    const aspectSelect = element('select', { id: 'capture-aspect', class: 'select-field' }, ASPECT_RATIOS.map((r) => (
      element('option', { value: r, text: aspectLabels[r], selected: settings.aspectRatio === r })
    )));
    aspectSelect.addEventListener('change', () => session.updateSettings({ aspectRatio: aspectSelect.value }));

    const scenarioLabels = {
      none: cs.captureScenarioNone,
      'ocr-translate': cs.captureScenarioOcr,
    };
    const scenarioSelect = element('select', { id: 'capture-scenario', class: 'select-field' }, CAMERA_SCENARIOS.map((sc) => (
      element('option', { value: sc, text: scenarioLabels[sc], selected: settings.scenario === sc })
    )));
    scenarioSelect.addEventListener('change', () => session.updateSettings({ scenario: scenarioSelect.value }));

    const gridCheck = element('input', { type: 'checkbox', id: 'capture-grid', class: 'boolean-check', checked: settings.gridEnabled });
    gridCheck.addEventListener('change', () => session.updateSettings({ gridEnabled: gridCheck.checked }));

    const camAudioCheck = element('input', { type: 'checkbox', id: 'capture-camera-audio', class: 'boolean-check', checked: settings.cameraAudioEnabled });
    camAudioCheck.addEventListener('change', () => session.updateSettings({ cameraAudioEnabled: camAudioCheck.checked }));

    const geotagRow = booleanRow({
      id: 'capture-geotag',
      label: cs.captureGeotagLabel,
      explanation: caps.geolocation ? cs.captureGeotagHint : cs.captureUnsupportedGeo,
      checked: settings.geotagEnabled,
      disabled: !caps.geolocation,
      onChange: (checked) => session.updateSettings({ geotagEnabled: checked }),
    });

    return element('section', { class: 'capture-panel', role: 'tabpanel' }, [
      scenarioBanner,
      isVideoRec ? element('p', { class: 'capture-recording-badge', role: 'status', text: fill(cs.captureRecordingBadge, { elapsed: formatTime(recording.elapsedMs / 1000) }) }) : null,
      element('div', { class: 'capture-viewfinder-wrap' }, [videoEl, gridOverlay]),
      element('div', { class: 'command-row' }, [cameraToggleBtn, shootBtn, videoBtn]),
      element('div', { class: 'capture-controls-grid' }, [
        element('div', { class: 'local-field' }, [element('label', { for: 'capture-lens', text: cs.captureLensLabel }), lensSelect]),
        element('div', { class: 'local-field' }, [element('label', { for: 'capture-aspect', text: cs.captureAspectLabel }), aspectSelect]),
        element('div', { class: 'local-field' }, [element('label', { for: 'capture-scenario', text: cs.captureScenarioLabel }), scenarioSelect]),
      ]),
      element('div', { class: 'capture-zoom-row' }, [
        element('label', { for: 'capture-zoom', text: cs.captureZoomLabel }),
        zoomSlider,
        zoomValue,
        ...zoomPresets,
      ]),
      element('label', { class: 'choice-option', for: 'capture-grid' }, [gridCheck, element('span', { text: cs.captureGridLabel })]),
      element('label', { class: 'choice-option', for: 'capture-camera-audio' }, [camAudioCheck, element('span', { text: cs.captureCameraAudioLabel })]),
      geotagRow,
    ]);
  }

  function buildVoicePanel(snap) {
    const { capabilities: caps, recording } = snap;
    const isVoiceRec = recording?.kind === 'audio';
    const voiceInput = element('input', {
      type: 'text',
      id: 'capture-voice-name',
      class: 'text-field',
      value: voiceNameDraft,
      autocomplete: 'off',
    });
    voiceInput.addEventListener('input', () => { voiceNameDraft = voiceInput.value; });

    let voiceBtn = commandButton({
      id: 'capture.voiceToggle',
      label: isVoiceRec ? cs.captureVoiceStop : cs.captureVoiceStart,
      rank: 'primary',
      onActivate: () => (isVoiceRec ? session.stopRecording() : session.startRecording({ kind: 'audio', userTypedName: voiceNameDraft })),
    });
    if (!caps.microphone) voiceBtn = markUnavailable(voiceBtn, cs.captureUnsupportedMic);
    else if (!caps.recording.audioOnly) voiceBtn = markUnavailable(voiceBtn, cs.captureUnsupportedM4a);

    return element('section', { class: 'capture-panel', role: 'tabpanel' }, [
      isVoiceRec ? element('p', { class: 'capture-recording-badge', role: 'status', text: fill(cs.captureRecordingBadge, { elapsed: formatTime(recording.elapsedMs / 1000) }) }) : null,
      element('div', { class: 'local-field' }, [element('label', { for: 'capture-voice-name', text: cs.captureVoiceNameLabel }), voiceInput]),
      element('div', { class: 'command-row' }, [voiceBtn]),
    ]);
  }

  function buildScreenPanel(snap) {
    const { capabilities: caps, settings, recording } = snap;
    const isScreenRec = recording?.kind === 'screen_video';
    const recMp4Ok = caps.recording.videoWithAudio || caps.recording.videoOnly;

    let shotBtn = commandButton({
      id: 'capture.screenshot',
      label: cs.captureScreenshotBtn,
      rank: 'primary',
      onActivate: () => session.captureScreenshot(),
    });
    if (!caps.screenCapture) shotBtn = markUnavailable(shotBtn, cs.captureUnsupportedScreen);

    const screenAudioCheck = element('input', { type: 'checkbox', id: 'capture-screen-audio', class: 'boolean-check', checked: settings.screenAudioEnabled });
    screenAudioCheck.addEventListener('change', () => session.updateSettings({ screenAudioEnabled: screenAudioCheck.checked }));

    let screenRecBtn = commandButton({
      id: 'capture.screenToggle',
      label: isScreenRec ? cs.captureScreenStop : cs.captureScreenStart,
      onActivate: () => (isScreenRec ? session.stopRecording() : session.startRecording({ kind: 'screen_video' })),
    });
    if (!caps.screenCapture) screenRecBtn = markUnavailable(screenRecBtn, cs.captureUnsupportedScreen);
    else if (!recMp4Ok) screenRecBtn = markUnavailable(screenRecBtn, cs.captureUnsupportedMp4);

    return element('section', { class: 'capture-panel', role: 'tabpanel' }, [
      isScreenRec ? element('p', { class: 'capture-recording-badge', role: 'status', text: fill(cs.captureRecordingBadge, { elapsed: formatTime(recording.elapsedMs / 1000) }) }) : null,
      element('label', { class: 'choice-option', for: 'capture-screen-audio' }, [screenAudioCheck, element('span', { text: cs.captureScreenAudioLabel })]),
      element('div', { class: 'command-row' }, [shotBtn, screenRecBtn]),
    ]);
  }

  function renderResult(snap) {
    const artifact = snap.latestArtifact;
    if (!artifact) {
      revokePreviewUrl();
      resultHost.replaceChildren();
      return;
    }
    if (previewArtifactId !== artifact.id) {
      revokePreviewUrl();
      previewArtifactId = artifact.id;
      previewUrl = URL.createObjectURL(new Blob([artifact.bytes], { type: artifact.mime }));
    }

    let previewNode = null;
    if (artifact.mime.startsWith('image/')) {
      previewNode = element('img', { class: 'capture-result-preview', src: previewUrl, alt: artifact.filename });
    } else if (artifact.complete && artifact.mime.startsWith('video/')) {
      previewNode = element('video', { class: 'capture-result-preview', src: previewUrl, dir: 'ltr', controls: true });
    } else if (artifact.complete && artifact.mime.startsWith('audio/')) {
      previewNode = element('audio', { dir: 'ltr', controls: true, src: previewUrl });
    }

    const caps = snap.capabilities;
    const actionButtons = [];
    if (artifact.complete) {
      let saveBtn = commandButton({
        id: 'capture.savePicker',
        label: cs.captureSavePicker,
        rank: 'primary',
        onActivate: () => session.saveArtifactViaPicker(artifact),
      });
      if (!caps.save.savePicker) saveBtn = markUnavailable(saveBtn, cs.captureStatusPickerUnsupported);
      const downloadBtn = commandButton({
        id: 'capture.download',
        label: cs.captureDownload,
        onActivate: () => session.handoffArtifactViaDownload(artifact),
      });
      actionButtons.push(saveBtn, downloadBtn);
    } else {
      actionButtons.push(commandButton({
        id: 'capture.exportRecovery',
        label: cs.captureExportRecovery,
        rank: 'primary',
        onActivate: () => session.exportRecoveryCopy(artifact.id),
      }));
    }

    if (artifact.kind === 'screenshot' && artifact.complete) {
      let copyBtn = commandButton({
        id: 'capture.copyClipboard',
        label: cs.captureCopyClipboard,
        onActivate: () => session.copyScreenshotToClipboard(artifact),
      });
      if (!caps.clipboardImage) copyBtn = markUnavailable(copyBtn, cs.captureUnsupportedClipboard);

      let shareBtn = commandButton({
        id: 'capture.share',
        label: cs.captureShare,
        onActivate: () => onShareFile?.(artifactToFile(artifact)),
      });
      if (!caps.webShareFiles) shareBtn = markUnavailable(shareBtn, cs.captureUnsupportedShare);

      const sendBtn = commandButton({
        id: 'capture.send',
        label: cs.captureSend,
        onActivate: () => onSendFile?.(artifactToFile(artifact)),
      });
      const viewerBtn = commandButton({
        id: 'capture.openViewer',
        label: cs.captureOpenViewer,
        onActivate: () => onOpenInViewer?.(artifactToFile(artifact)),
      });
      const editorBtn = commandButton({
        id: 'capture.openEditor',
        label: cs.captureOpenEditor,
        onActivate: () => {
          activeEditor?.close();
          activeEditor = openImageEditorModal({
            host: modalHost,
            file: artifactToFile(artifact),
            isBlankCanvas: false,
            strings,
            editorStrings,
            allocator,
            draftStore,
            onClose: () => { activeEditor = null; },
          });
        },
      });
      actionButtons.push(copyBtn, shareBtn, sendBtn, viewerBtn, editorBtn);
    }
    if (artifact.complete && (artifact.kind === 'screenshot' || artifact.kind === 'photo')) {
      let translateBtn = commandButton({
        id: 'capture.translate',
        label: cs.captureTranslateLabel,
        glyphMeaning: 'action.translate',
        onActivate: () => onTranslateCapture?.(artifactToFile(artifact)),
      });
      if (translateUnavailable || typeof onTranslateCapture !== 'function') {
        translateBtn = markUnavailable(translateBtn, translateUnavailable || cs.captureTranslateUnavailable);
      }
      actionButtons.push(translateBtn);
    }

    resultHost.replaceChildren(element('section', { class: 'capture-result-card', 'aria-labelledby': 'capture-result-title' }, [
      element('h3', { id: 'capture-result-title', class: 'block-heading', text: `${cs.captureResultHeading}: ${artifact.filename}` }),
      artifact.audioAbsent ? element('p', { class: 'local-note', text: cs.captureAudioAbsentNotice }) : null,
      !artifact.complete ? element('p', {
        class: 'local-note',
        text: fill(cs.captureIncompleteNotice, { format: String(artifact.detectedFormat || 'raw').toUpperCase(), reason: artifact.failureReason || 'interrupted' }),
      }) : null,
      artifact.pendingConfirmation ? element('p', { class: 'local-note', text: cs.captureDownloadDisclosure }) : null,
      previewNode,
      element('div', { class: 'command-row' }, actionButtons),
    ]));
  }

  function renderRecovery(snap) {
    const items = snap.recoveryList;
    if (!items || items.length === 0) {
      recoverySection.hidden = true;
      recoverySection.replaceChildren();
      return;
    }
    recoverySection.hidden = false;
    recoverySection.replaceChildren(
      element('h3', { id: 'capture-recovery-title', class: 'block-heading', text: cs.captureRecoveryHeading }),
      element('ul', { class: 'capture-recovery-list' }, items.map((item) => {
        const isPendingDownload = item.status === 'pending-download';
        const isIncomplete = item.status === 'incomplete' || item.status === 'recording';
        const label = isIncomplete
          ? fill(cs.captureIncompleteNotice, {
            format: String(item.detectedFormat || 'raw').toUpperCase(),
            reason: item.failureReason || item.status,
          })
          : `${item.filename} (${item.byteLength || 0} B)`;
        const btns = [];
        if (isPendingDownload) {
          btns.push(
            commandButton({ id: `capture.confirm.${item.id}`, label: cs.captureConfirmDownload, rank: 'primary', onActivate: () => session.confirmDownloadArrival(item.id) }),
            commandButton({ id: `capture.retry.${item.id}`, label: cs.captureRetryDownload, onActivate: () => session.exportRecoveryCopy(item.id) }),
          );
        } else {
          btns.push(commandButton({ id: `capture.export.${item.id}`, label: cs.captureExportRecovery, rank: 'primary', onActivate: () => session.exportRecoveryCopy(item.id) }));
        }
        btns.push(commandButton({ id: `capture.discard.${item.id}`, label: cs.captureDiscard, rank: 'secondary', onActivate: () => session.discardRecovery(item.id) }));
        return element('li', { class: 'capture-recovery-item' }, [
          element('p', { text: label }),
          element('div', { class: 'command-row' }, btns),
        ]);
      })),
    );
  }

  function render(snap = session.snapshot()) {
    const statusText = formatStatusText(snap.lastStatus, cs);
    statusLine.textContent = statusText;
    statusLine.hidden = !statusText;

    const structureKey = `${snap.activeTab}:${snap.cameraActive}:${Boolean(snap.recording)}:${snap.settings.aspectRatio}:${snap.settings.gridEnabled}:${snap.settings.geotagEnabled}:${snap.settings.scenario}:${snap.settings.cameraAudioEnabled}:${snap.settings.screenAudioEnabled}:${snap.videoDevices.length}`;
    if (structureKey !== lastStructureKey || lastStream !== snap.previewStream) {
      lastStructureKey = structureKey;
      renderTabs(snap);
      if (snap.activeTab === 'camera') bodyHost.replaceChildren(buildCameraPanel(snap));
      else if (snap.activeTab === 'voice') bodyHost.replaceChildren(buildVoicePanel(snap));
      else bodyHost.replaceChildren(buildScreenPanel(snap));
    } else if (snap.recording) {
      const badge = bodyHost.querySelector('.capture-recording-badge');
      if (badge) badge.textContent = fill(cs.captureRecordingBadge, { elapsed: formatTime(snap.recording.elapsedMs / 1000) });
    }
    renderResult(snap);
    renderRecovery(snap);
  }

  root.append(disclosure, statusLine, tabsHost, bodyHost, resultHost, recoverySection, modalHost);
  render();

  return {
    root,
    update: render,
    dispose() {
      activeEditor?.close();
      revokePreviewUrl();
      videoEl.srcObject = null;
    },
  };
}
