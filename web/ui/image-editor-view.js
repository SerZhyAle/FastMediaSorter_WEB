import {
  DRAW_COLORS,
  DRAW_TOOLS,
  IMAGE_FILTERS,
  createImageEditorState,
  exportEditedImage,
  renderEditorToCanvas,
  resizeCropHandle,
} from '../app/image-editor.js';
import {
  formatCaptureName,
  handoffCaptureViaDownload,
  saveCapabilities,
  saveCaptureViaPicker,
} from '../data/capture-output.js';
import {
  SUPPORTED_IMAGE_FORMATS,
  derivedImageName,
  extractDonorExifTiff,
  inspectImageReplaceability,
  probeCanvasWebpSupport,
  writeImageToDirectory,
} from '../data/image-codecs.js';
import { saveBytes } from '../data/file-download.js';
import { commandButton, element, markUnavailable } from './components.js';

// Modal image editor view (matrix rows 92-95 and 96 blank canvas): interactive crop frame with
// 8 handles, rotate/flip, colour sliders & filters, drawing tools, undo/redo, and save routes.

function fill(text, values) {
  return String(text ?? '').replace(/\{(\w+)\}/gu, (match, name) => String(values[name] ?? match));
}

function replaceabilityReasonText(reason, es) {
  if (reason === 'InsideArchive') return es.editorInsideArchiveReason;
  if (reason === 'FormatNotWritable') return es.editorFormatNotWritableReason;
  if (reason === 'MultiFrame') return es.editorMultiFrameReason;
  if (reason === 'WebpEncodeUnsupported') return es.editorWebpUnavailableReason;
  return es.editorReadOnlySaveUnavailable;
}

export function openImageEditorModal({
  host,
  file = null,
  sourceDirectory = null,
  isBlankCanvas = false,
  insideArchive = false,
  webpSupported = null,
  strings,
  editorStrings,
  allocator = null,
  draftStore = null,
  onSaved = null,
  onClose = null,
}) {
  const es = editorStrings;
  const caps = saveCapabilities();
  const canWriteDirectory = Boolean(!isBlankCanvas && sourceDirectory && file && typeof sourceDirectory.getFileHandle === 'function');
  const webpOk = webpSupported ?? probeCanvasWebpSupport();
  let replaceability = isBlankCanvas
    ? { allowed: false, format: 'png', reason: null }
    : inspectImageReplaceability({
        fileName: file?.name || '',
        canWriteDirectory,
        insideArchive,
        webpSupported: webpOk,
      });

  const sourceCanvas = document.createElement('canvas');
  const displayCanvas = element('canvas', { class: 'editor-canvas' });
  const cropOverlay = element('div', { class: 'editor-crop-overlay', hidden: true });
  for (const handle of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) {
    cropOverlay.append(element('button', {
      type: 'button',
      class: 'editor-crop-handle',
      'data-handle': handle,
      'aria-label': `${es.cropFrame} (${handle})`,
    }));
  }

  const canvasHolder = element('div', { class: 'editor-canvas-holder' }, [displayCanvas, cropOverlay]);
  const stageWrap = element('div', { class: 'editor-stage-wrap' }, [canvasHolder]);
  const statusBanner = element('p', { class: 'editor-note-banner', role: 'status', hidden: true });
  const confirmHost = element('div', { class: 'editor-confirm-host' });
  const draftControls = element('div', { class: 'command-row', hidden: true });

  const formatChoices = isBlankCanvas ? ['png', 'jpg'] : SUPPORTED_IMAGE_FORMATS;
  const defaultSaveFormat = !isBlankCanvas && replaceability.format && formatChoices.includes(replaceability.format) && (replaceability.format !== 'webp' || webpOk)
    ? replaceability.format
    : 'png';

  let editorState = null;
  let activeTool = 'brush';
  let activeColor = DRAW_COLORS[2];
  let activeThickness = 4;
  let cropMode = false;
  let saveFormat = defaultSaveFormat;
  let saveQuality = 0.92;
  let keepExif = true;
  let fileNameInputValue = '';
  let pendingDownload = null;
  let unsavedPromptOpen = false;
  let captureStart = new Date();
  let lastSavedBytes = null;
  let lastSuggestedName = '';

  function setStatus(text) {
    statusBanner.textContent = text || '';
    statusBanner.hidden = !text;
  }

  function redrawCanvas() {
    if (!editorState) return;
    const snap = editorState.snapshot();
    renderEditorToCanvas(snap, sourceCanvas, displayCanvas);
    cropOverlay.hidden = !cropMode;
    if (cropMode && snap.activeCrop) {
      cropOverlay.style.left = `${snap.activeCrop.x * 100}%`;
      cropOverlay.style.top = `${snap.activeCrop.y * 100}%`;
      cropOverlay.style.width = `${snap.activeCrop.w * 100}%`;
      cropOverlay.style.height = `${snap.activeCrop.h * 100}%`;
    }
    undoBtn.disabled = !snap.canUndo;
    redoBtn.disabled = !snap.canRedo;
  }

  function drawDraftControls() {
    if (!pendingDownload) {
      draftControls.hidden = true;
      draftControls.replaceChildren();
      return;
    }
    draftControls.hidden = false;
    draftControls.replaceChildren(
      commandButton({
        id: 'imageEditor.confirmDownload',
        label: es.confirmDownloadArrival,
        rank: 'primary',
        onActivate: async () => {
          pendingDownload = null;
          if (draftStore) await draftStore.deleteDraft('blank-canvas-draft');
          drawDraftControls();
          setStatus(es.editorSavedPicker.replace('{name}', lastSuggestedName));
        },
      }),
      commandButton({
        id: 'imageEditor.retryDownload',
        label: es.retryDownload,
        onActivate: () => {
          if (lastSavedBytes) saveBytes(lastSuggestedName, lastSavedBytes, saveFormat === 'jpg' ? 'image/jpeg' : 'image/png');
        },
      }),
      commandButton({
        id: 'imageEditor.discardDraft',
        label: es.discardDraft,
        rank: 'secondary',
        onActivate: async () => {
          pendingDownload = null;
          if (draftStore) await draftStore.deleteDraft('blank-canvas-draft');
          drawDraftControls();
          setStatus('');
        },
      }),
    );
  }

  async function buildExport(formatOverride = null, qualityOverride = null) {
    const outCanvas = document.createElement('canvas');
    renderEditorToCanvas(editorState.snapshot(), sourceCanvas, outCanvas);
    return exportEditedImage({
      canvas: outCanvas,
      format: formatOverride ?? saveFormat,
      quality: qualityOverride ?? saveQuality,
      keepExif,
      donorExifTiff: editorState.meta.donorExifTiff,
      isBlankCanvas,
      captureDate: captureStart,
    });
  }

  async function runSaveOverOriginal() {
    if (!editorState) return { ok: false };
    if (!replaceability.allowed || !replaceability.format) {
      setStatus(replaceabilityReasonText(replaceability.reason, es));
      return { ok: false };
    }
    let exported;
    try {
      exported = await buildExport(replaceability.format);
    } catch (error) {
      setStatus(error?.message === 'webp-encode-unsupported' ? es.editorWebpUnavailableReason : es.editorReadOnlySaveUnavailable);
      return { ok: false };
    }
    const res = await writeImageToDirectory({
      directory: sourceDirectory,
      filename: file.name,
      bytes: exported.bytes,
      overwrite: true,
    });
    if (res.ok) {
      editorState.markSaved();
      setStatus(fill(es.editorSavedOverOriginal, { name: res.name }));
      onSaved?.({ mode: 'overwrite', name: res.name });
      return { ok: true, mode: 'overwrite', name: res.name };
    }
    if (res.survivingPaths?.length) {
      setStatus(fill(es.editorSwapSurvivingPaths, { paths: res.survivingPaths.join(', ') }));
    } else {
      setStatus(es.editorReadOnlySaveUnavailable);
    }
    return { ok: false, error: res.error };
  }

  async function runSaveCopy({ suffix = 'edit', formatOverride = null, qualityOverride = null, useDownloadOnly = false } = {}) {
    if (!editorState) return { ok: false };
    let exported;
    try {
      exported = await buildExport(formatOverride, qualityOverride);
    } catch (error) {
      setStatus(error?.message === 'webp-encode-unsupported' ? es.editorWebpUnavailableReason : es.editorReadOnlySaveUnavailable);
      return { ok: false };
    }
    const suggestedName = isBlankCanvas
      ? formatCaptureName({ kind: 'drawing', ext: `.${exported.ext}`, date: captureStart, userTyped: fileNameInputValue })
      : derivedImageName(file?.name || 'image.png', suffix, exported.ext, new Date());

    if (!useDownloadOnly && canWriteDirectory && !isBlankCanvas) {
      const res = await writeImageToDirectory({
        directory: sourceDirectory,
        filename: suggestedName,
        bytes: exported.bytes,
        overwrite: false,
      });
      if (res.ok) {
        editorState.markSaved();
        setStatus(fill(es.editorSavedOverOriginal, { name: res.name }));
        onSaved?.({ mode: 'copy', name: res.name });
        return { ok: true, mode: 'copy', name: res.name };
      }
    }

    if (!useDownloadOnly && caps.savePicker) {
      const res = await saveCaptureViaPicker({
        bytes: exported.bytes,
        suggestedName,
        mime: exported.mime,
        ext: `.${exported.ext}`,
        description: exported.ext.toUpperCase(),
      });
      if (res.ok) {
        pendingDownload = null;
        if (draftStore) await draftStore.deleteDraft('blank-canvas-draft');
        drawDraftControls();
        editorState.markSaved();
        setStatus(fill(es.editorSavedPicker, { name: res.name }));
        onSaved?.({ mode: 'picker', name: res.name });
        return { ok: true, mode: 'picker', name: res.name };
      }
      if (res.cancelled) return { ok: false, cancelled: true };
    }

    lastSavedBytes = exported.bytes;
    if (draftStore && isBlankCanvas) {
      await draftStore.saveDraft({ id: 'blank-canvas-draft', kind: 'drawing', ext: exported.ext, name: suggestedName });
    }
    const handoff = await handoffCaptureViaDownload({
      bytes: exported.bytes,
      suggestedName,
      mime: exported.mime,
      allocator,
      saveBytesFn: saveBytes,
    });
    lastSuggestedName = handoff.suggestedName;
    pendingDownload = handoff;
    drawDraftControls();
    editorState.markSaved();
    setStatus(fill(es.editorDownloadDisclosed, { name: handoff.suggestedName }));
    return { ok: true, mode: 'download', name: handoff.suggestedName };
  }

  // Drawing pointer gestures over canvas
  let drawGesture = null;
  function relCoords(event) {
    const rect = displayCanvas.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width))),
      y: Math.max(0, Math.min(1, (event.clientY - rect.top) / Math.max(1, rect.height))),
    };
  }
  displayCanvas.addEventListener('pointerdown', (event) => {
    if (!editorState || cropMode || event.button !== 0) return;
    const pt = relCoords(event);
    if (activeTool === 'text') {
      const text = textInput.value.trim();
      if (text) editorState.addStroke({ tool: 'text', x1: pt.x, y1: pt.y, color: activeColor, thickness: activeThickness, text });
      return;
    }
    displayCanvas.setPointerCapture?.(event.pointerId);
    drawGesture = { pointerId: event.pointerId, start: pt, points: [pt] };
  });
  displayCanvas.addEventListener('pointermove', (event) => {
    if (!drawGesture || event.pointerId !== drawGesture.pointerId) return;
    drawGesture.points.push(relCoords(event));
  });
  displayCanvas.addEventListener('pointerup', (event) => {
    if (!drawGesture || event.pointerId !== drawGesture.pointerId) return;
    const end = relCoords(event);
    if (activeTool === 'brush' || activeTool === 'eraser') {
      editorState.addStroke({ tool: activeTool, points: drawGesture.points, color: activeColor, thickness: activeThickness });
    } else {
      editorState.addStroke({
        tool: activeTool,
        x1: drawGesture.start.x,
        y1: drawGesture.start.y,
        x2: end.x,
        y2: end.y,
        color: activeColor,
        thickness: activeThickness,
      });
    }
    drawGesture = null;
  });

  // Crop handle drag
  let cropDrag = null;
  cropOverlay.addEventListener('pointerdown', (event) => {
    if (!cropMode || !editorState) return;
    const handle = event.target instanceof HTMLElement ? event.target.dataset.handle || 'move' : 'move';
    event.preventDefault();
    cropOverlay.setPointerCapture?.(event.pointerId);
    cropDrag = { pointerId: event.pointerId, handle, lastX: event.clientX, lastY: event.clientY };
  });
  cropOverlay.addEventListener('pointermove', (event) => {
    if (!cropDrag || event.pointerId !== cropDrag.pointerId || !editorState) return;
    const rect = canvasHolder.getBoundingClientRect();
    const dx = (event.clientX - cropDrag.lastX) / Math.max(1, rect.width);
    const dy = (event.clientY - cropDrag.lastY) / Math.max(1, rect.height);
    cropDrag.lastX = event.clientX;
    cropDrag.lastY = event.clientY;
    const currentCrop = editorState.snapshot().activeCrop;
    editorState.setActiveCrop(resizeCropHandle(currentCrop, cropDrag.handle, dx, dy));
  });
  const endCropDrag = (event) => {
    if (cropDrag && event.pointerId === cropDrag.pointerId) cropDrag = null;
  };
  cropOverlay.addEventListener('pointerup', endCropDrag);
  cropOverlay.addEventListener('pointercancel', endCropDrag);

  function finishClose() {
    unsavedPromptOpen = false;
    confirmHost.replaceChildren();
    backdrop.remove();
    onClose?.();
  }

  function dismissUnsavedPrompt() {
    unsavedPromptOpen = false;
    confirmHost.replaceChildren();
    closeBtn.focus();
  }

  function openUnsavedPrompt() {
    unsavedPromptOpen = true;
    const cancelPromptBtn = commandButton({
      id: 'imageEditor.unsavedCancel',
      label: strings.cancel,
      rank: 'secondary',
      onActivate: dismissUnsavedPrompt,
    });
    const savePromptBtn = commandButton({
      id: 'imageEditor.unsavedSave',
      label: es.editorSaveAndClose,
      rank: 'primary',
      onActivate: async () => {
        const res = (!isBlankCanvas && replaceability.allowed)
          ? await runSaveOverOriginal()
          : await runSaveCopy({ suffix: 'edit', useDownloadOnly: false });
        if (res?.ok) finishClose();
        else dismissUnsavedPrompt();
      },
    });
    const discardPromptBtn = commandButton({
      id: 'imageEditor.unsavedDiscard',
      label: es.editorDiscardChanges,
      rank: 'danger',
      onActivate: finishClose,
    });
    const promptDialog = element('section', {
      class: 'confirm-dialog uk-dialog',
      role: 'alertdialog',
      'aria-modal': 'true',
      'aria-label': es.editorUnsavedTitle,
      'data-width': 'narrow',
    }, [
      element('h3', { class: 'block-heading', text: es.editorUnsavedTitle }),
      element('p', { class: 'explanation', text: es.editorUnsavedHint }),
      element('div', { class: 'command-row uk-answer-row' }, [cancelPromptBtn, savePromptBtn, discardPromptBtn]),
    ]);
    promptDialog.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        dismissUnsavedPrompt();
      }
    });
    confirmHost.replaceChildren(promptDialog);
    cancelPromptBtn.focus();
  }

  function requestClose() {
    if (unsavedPromptOpen) {
      dismissUnsavedPrompt();
      return;
    }
    if (!editorState || !editorState.snapshot().dirty) {
      finishClose();
      return;
    }
    openUnsavedPrompt();
  }

  const undoBtn = commandButton({ id: 'imageEditor.undo', label: es.undoEdit, glyphMeaning: 'action.undo', onActivate: () => editorState?.undo() });
  const redoBtn = commandButton({ id: 'imageEditor.redo', label: es.redoEdit, glyphMeaning: 'action.redo', onActivate: () => editorState?.redo() });
  const closeBtn = commandButton({
    id: 'imageEditor.close',
    label: es.closeEditor,
    glyphMeaning: 'nav.close',
    rank: 'secondary',
    onActivate: requestClose,
  });

  const textInput = element('input', {
    id: 'editor-text-stamp',
    type: 'text',
    class: 'text-field',
    'aria-label': es.textStampPrompt,
    placeholder: es.textStampPrompt,
  });

  // Transform section (F092)
  const cropToggleBtn = commandButton({
    id: 'imageEditor.cropToggle',
    label: es.cropFrame,
    glyphMeaning: 'action.crop',
    onActivate: () => {
      cropMode = !cropMode;
      redrawCanvas();
    },
  });
  const transformSection = element('section', { class: 'editor-section' }, [
    element('h3', { class: 'editor-section-title', text: `${es.rotateRight90} / ${es.cropFrame}` }),
    element('div', { class: 'command-row' }, [
      commandButton({ id: 'imageEditor.rotLeft', label: es.rotateLeft90, glyphMeaning: 'action.rotate-left', onActivate: () => editorState?.rotate(-90) }),
      commandButton({ id: 'imageEditor.rotRight', label: es.rotateRight90, glyphMeaning: 'action.rotate-right', onActivate: () => editorState?.rotate(90) }),
      commandButton({ id: 'imageEditor.rot180', label: es.rotate180, onActivate: () => editorState?.rotate(180) }),
      commandButton({ id: 'imageEditor.flipH', label: es.flipHorizontal, glyphMeaning: 'action.flip', onActivate: () => editorState?.flipHorizontal() }),
      commandButton({ id: 'imageEditor.flipV', label: es.flipVertical, glyphMeaning: 'action.flip-vertical', onActivate: () => editorState?.flipVertical() }),
      cropToggleBtn,
      commandButton({
        id: 'imageEditor.applyCrop',
        label: es.applyCrop,
        glyphMeaning: 'action.confirm',
        onActivate: () => {
          editorState?.applyCrop();
          cropMode = false;
          redrawCanvas();
        },
      }),
      commandButton({ id: 'imageEditor.resetCrop', label: es.resetCrop, glyphMeaning: 'action.revert', onActivate: () => editorState?.clearCrop() }),
      commandButton({
        id: 'imageEditor.cropNewFile',
        label: es.cropToNewFile,
        glyphMeaning: 'action.crop-to-file',
        onActivate: async () => {
          if (cropMode) { editorState?.applyCrop(); cropMode = false; redrawCanvas(); }
          await runSaveCopy({ suffix: 'crop' });
        },
      }),
    ]),
  ]);

  // Colour & Filter section (F093)
  function sliderRow(id, label, min, max, initial, onInput) {
    const out = element('span', { text: String(initial) });
    const input = element('input', { id, type: 'range', min: String(min), max: String(max), value: String(initial) });
    input.addEventListener('input', () => {
      out.textContent = input.value;
      onInput(Number(input.value));
    });
    return {
      input,
      out,
      row: element('div', { class: 'editor-slider-row' }, [element('label', { for: id, text: label }), input, out]),
    };
  }
  const bright = sliderRow('editor-brightness', es.brightnessLabel, -100, 100, 0, (v) => editorState?.setAdjustments({ brightness: v }));
  const contrast = sliderRow('editor-contrast', es.contrastLabel, -100, 100, 0, (v) => editorState?.setAdjustments({ contrast: v }));
  const sat = sliderRow('editor-saturation', es.saturationLabel, -100, 100, 0, (v) => editorState?.setAdjustments({ saturation: v }));
  const filterSelect = element('select', { id: 'editor-filter', class: 'select-field', 'aria-label': es.filterLabel }, IMAGE_FILTERS.map((f) => {
    const labelKey = `filter${f[0].toUpperCase()}${f.slice(1)}`;
    return element('option', { value: f, text: es[labelKey] });
  }));
  filterSelect.addEventListener('change', () => editorState?.setAdjustments({ filter: filterSelect.value }));

  const adjustSection = element('section', { class: 'editor-section' }, [
    element('h3', { class: 'editor-section-title', text: es.filterLabel }),
    bright.row,
    contrast.row,
    sat.row,
    element('div', { class: 'local-field' }, [element('label', { for: 'editor-filter', text: es.filterLabel }), filterSelect]),
    commandButton({
      id: 'imageEditor.resetAdj',
      label: es.resetAdjustments,
      glyphMeaning: 'action.reset',
      rank: 'secondary',
      onActivate: () => {
        bright.input.value = '0'; bright.out.textContent = '0';
        contrast.input.value = '0'; contrast.out.textContent = '0';
        sat.input.value = '0'; sat.out.textContent = '0';
        filterSelect.value = 'none';
        editorState?.resetAdjustments();
      },
    }),
  ]);

  // Draw tools section (F094)
  const toolLabels = { brush: es.toolBrush, rect: es.toolRect, ellipse: es.toolEllipse, text: es.toolText, eraser: es.toolEraser };
  const toolGlyphs = { brush: 'tool.brush', rect: 'tool.rectangle', ellipse: 'tool.oval', text: 'tool.text', eraser: 'tool.eraser' };
  const toolButtons = DRAW_TOOLS.map((tool) => {
    const btn = commandButton({
      id: `imageEditor.tool.${tool}`,
      label: toolLabels[tool],
      glyphMeaning: toolGlyphs[tool],
      onActivate: () => {
        activeTool = tool;
        toolButtons.forEach((b, idx) => b.setAttribute('aria-pressed', String(DRAW_TOOLS[idx] === tool)));
      },
      attributes: { 'aria-pressed': String(tool === activeTool) },
    });
    return btn;
  });
  const swatches = DRAW_COLORS.map((hex) => {
    const sw = element('button', {
      type: 'button',
      class: 'editor-swatch',
      'aria-label': `${es.colorLabel} ${hex}`,
      'aria-pressed': String(hex === activeColor),
    });
    sw.style.backgroundColor = hex;
    sw.addEventListener('click', () => {
      activeColor = hex;
      swatches.forEach((s, idx) => s.setAttribute('aria-pressed', String(DRAW_COLORS[idx] === hex)));
    });
    return sw;
  });
  const thick = sliderRow('editor-thickness', es.thicknessLabel, 1, 64, activeThickness, (v) => { activeThickness = v; });

  const drawSection = element('section', { class: 'editor-section' }, [
    element('h3', { class: 'editor-section-title', text: es.drawToolsLabel }),
    element('div', { class: 'command-row' }, toolButtons),
    element('div', { class: 'editor-swatches', role: 'group', 'aria-label': es.colorLabel }, swatches),
    thick.row,
    textInput,
  ]);

  // Save section (F095 / F096)
  const formatSelect = element('select', { id: 'editor-save-format', class: 'select-field', 'aria-label': es.formatLabel },
    formatChoices.map((fmt) => element('option', {
      value: fmt,
      text: fmt.toUpperCase(),
      disabled: fmt === 'webp' && !webpOk,
    })));
  formatSelect.value = saveFormat;
  formatSelect.addEventListener('change', () => { saveFormat = formatSelect.value; });
  const webpNotice = !isBlankCanvas && !webpOk
    ? element('p', { class: 'unavailable-reason', text: es.editorWebpUnavailableReason })
    : null;

  const qualityRow = sliderRow('editor-quality', es.qualityLabel, 10, 100, 92, (v) => { saveQuality = v / 100; });
  const exifBox = element('input', { id: 'editor-keep-exif', type: 'checkbox', class: 'boolean-check' });
  exifBox.checked = true;
  exifBox.addEventListener('change', () => { keepExif = exifBox.checked; });

  const nameInput = element('input', {
    id: 'editor-filename',
    type: 'text',
    class: 'text-field',
    placeholder: es.fileNameHint,
    'aria-label': es.fileNameLabel,
  });
  nameInput.addEventListener('input', () => { fileNameInputValue = nameInput.value; });

  const overwriteSlot = element('span', { class: 'editor-overwrite-slot' });
  function renderOverwriteControl() {
    if (isBlankCanvas) return;
    let btn = commandButton({
      id: 'imageEditor.saveOriginal',
      label: es.saveOverOriginal,
      glyphMeaning: 'action.save',
      rank: 'primary',
      onActivate: runSaveOverOriginal,
    });
    if (!replaceability.allowed) {
      btn = markUnavailable(btn, replaceabilityReasonText(replaceability.reason, es));
    }
    overwriteSlot.replaceChildren(btn);
  }
  renderOverwriteControl();

  let pickerBtn = commandButton({
    id: 'imageEditor.savePicker',
    label: isBlankCanvas ? es.saveViaPicker : es.saveAsCopy,
    glyphMeaning: 'action.save',
    rank: isBlankCanvas ? 'primary' : 'ordinary',
    onActivate: () => runSaveCopy({ suffix: 'edit', useDownloadOnly: false }),
  });
  if (isBlankCanvas && !caps.savePicker) pickerBtn = markUnavailable(pickerBtn, es.editorPickerUnavailable);

  const saveSection = element('section', { class: 'editor-section' }, [
    element('h3', { class: 'editor-section-title', text: es.saveAsCopy }),
    element('div', { class: 'local-field' }, [element('label', { for: 'editor-save-format', text: es.formatLabel }), formatSelect, webpNotice]),
    qualityRow.row,
    !isBlankCanvas ? element('label', { class: 'choice-option', for: 'editor-keep-exif' }, [exifBox, element('span', { text: es.keepExifLabel })]) : null,
    isBlankCanvas ? element('div', { class: 'local-field' }, [element('label', { for: 'editor-filename', text: es.fileNameLabel }), nameInput]) : null,
    element('div', { class: 'command-row' }, [
      !isBlankCanvas ? overwriteSlot : null,
      pickerBtn,
      !isBlankCanvas
        ? commandButton({ id: 'imageEditor.saveCompressed', label: es.saveCompressedCopy, glyphMeaning: 'action.compress', onActivate: () => runSaveCopy({ suffix: 'compress', formatOverride: 'jpg', qualityOverride: 0.72 }) })
        : commandButton({ id: 'imageEditor.download', label: es.downloadHandOff, glyphMeaning: 'action.download', onActivate: () => runSaveCopy({ useDownloadOnly: true }) }),
    ]),
  ]);

  const modal = element('div', {
    class: 'editor-modal uk-dialog',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': isBlankCanvas ? es.blankCanvas : es.editImage,
  }, [
    element('div', { class: 'editor-header uk-dialog-caption' }, [
      element('h2', { class: 'editor-title uk-dialog-title', text: isBlankCanvas ? es.blankCanvas : `${es.editImage}: ${file?.name || ''}` }),
      element('div', { class: 'command-row' }, [undoBtn, redoBtn, closeBtn]),
    ]),
    confirmHost,
    statusBanner,
    draftControls,
    element('div', { class: 'editor-workspace' }, [
      stageWrap,
      element('div', { class: 'editor-sidebar' }, [transformSection, adjustSection, drawSection, saveSection]),
    ]),
  ]);

  const backdrop = element('div', { class: 'editor-modal-backdrop uk-dialog-overlay', 'data-open': '' }, [modal]);
  modal.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      requestClose();
    }
  });
  host.append(backdrop);
  closeBtn.focus();

  (async () => {
    if (isBlankCanvas) {
      sourceCanvas.width = 1280;
      sourceCanvas.height = 720;
      const ctx = sourceCanvas.getContext('2d');
      // fixed-colour: initial blank drawing canvas background
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, sourceCanvas.width, sourceCanvas.height);
      editorState = createImageEditorState({ width: 1280, height: 720, isBlankCanvas: true, onChange: redrawCanvas });
      redrawCanvas();
      return;
    }
    if (file) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      replaceability = inspectImageReplaceability({
        fileName: file.name,
        bytes,
        canWriteDirectory,
        insideArchive,
        webpSupported: webpOk,
      });
      renderOverwriteControl();
      if (!replaceability.allowed && replaceability.reason !== 'ReadOnlyAttribute') {
        setStatus(replaceabilityReasonText(replaceability.reason, es));
      }
      const donorExifTiff = extractDonorExifTiff(bytes);
      const url = URL.createObjectURL(file);
      try {
        const img = await new Promise((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = reject;
          el.src = url;
        });
        sourceCanvas.width = img.naturalWidth || 1;
        sourceCanvas.height = img.naturalHeight || 1;
        sourceCanvas.getContext('2d').drawImage(img, 0, 0);
        editorState = createImageEditorState({
          width: sourceCanvas.width,
          height: sourceCanvas.height,
          fileName: file.name,
          donorExifTiff,
          isBlankCanvas: false,
          onChange: redrawCanvas,
        });
        redrawCanvas();
      } finally {
        URL.revokeObjectURL(url);
      }
    }
  })();

  return {
    requestClose,
    close: finishClose,
  };
}
