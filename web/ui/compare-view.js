import { saveBytes } from '../data/file-download.js';
import { decodeJxlImage, isJxlName } from '../data/jxl-decoder.js';
import { log } from '../data/log.js';
import { readFileMetadata } from '../data/media-metadata.js';
import {
  COMPARE_ZOOM_STEP,
  computeEffectiveScale,
  computePixelPan,
  formatCompareCamera,
  formatCompareExposure,
  listRemainingCompareImages,
} from '../app/photo-compare.js';
import { commandButton, element, markUnavailable } from './components.js';

// Side-by-side 2-photo comparison view inside Local Files (FMSWEB-0151): synchronized zoom/pan,
// EXIF metadata details, and per-tile Keep, Move to folder, Trash, Download and Remove actions.

function fill(text, values) {
  return String(text || '').replace(/\{(\w+)\}/gu, (match, name) => String(values?.[name] ?? match));
}

export function createCompareView({
  browser,
  compare,
  sorter,
  fileOps = null,
  slots,
  strings,
  compareStrings,
  locale,
  format,
  destinationSlot,
}) {
  const root = element('section', {
    id: 'local-compare',
    class: 'local-compare',
    'aria-label': compareStrings.compareTitle,
    hidden: true,
  });

  const stageRefs = [null, null];
  const resizeObservers = [null, null];
  const fallbackUrls = [];
  const metadataRequests = [null, null];

  function revokeFallbackUrls() {
    while (fallbackUrls.length > 0) {
      URL.revokeObjectURL(fallbackUrls.pop());
    }
  }

  function disconnectObservers() {
    for (let i = 0; i < 2; i += 1) {
      resizeObservers[i]?.disconnect();
      resizeObservers[i] = null;
      stageRefs[i] = null;
    }
  }

  function stageCentre(stage) {
    const box = stage.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  }

  function anchorFrom(stage, clientX, clientY) {
    const centre = stageCentre(stage);
    return { x: clientX - centre.x, y: clientY - centre.y };
  }

  function attachStageGestures(stage, slotIndex) {
    const pointers = new Map();
    let gesture = null;

    const pinchDistance = () => {
      const [a, b] = [...pointers.values()];
      return Math.hypot(a.x - b.x, a.y - b.y) || 1;
    };

    stage.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      compare.setActiveSlot(slotIndex);
      stage.setPointerCapture?.(event.pointerId);
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size === 1) gesture = { kind: 'drag' };
      else if (pointers.size === 2) gesture = { kind: 'pinch', distance: pinchDistance() };
    });

    stage.addEventListener('pointermove', (event) => {
      const prev = pointers.get(event.pointerId);
      if (!prev || !gesture) return;
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (gesture.kind === 'pinch' && pointers.size === 2) {
        const dist = pinchDistance();
        const [a, b] = [...pointers.values()];
        compare.zoomBy(slotIndex, dist / gesture.distance, anchorFrom(stage, (a.x + b.x) / 2, (a.y + b.y) / 2));
        gesture.distance = dist;
      } else if (gesture.kind === 'drag') {
        compare.panBy(slotIndex, event.clientX - prev.x, event.clientY - prev.y);
      }
    });

    const endPointer = (event) => {
      pointers.delete(event.pointerId);
      gesture = pointers.size === 0 ? null : { kind: 'drag' };
    };
    stage.addEventListener('pointerup', endPointer);
    stage.addEventListener('pointercancel', endPointer);

    stage.addEventListener('wheel', (event) => {
      event.preventDefault();
      compare.setActiveSlot(slotIndex);
      if (event.deltaY === 0) return;
      compare.zoomBy(slotIndex, event.deltaY < 0 ? COMPARE_ZOOM_STEP : 1 / COMPARE_ZOOM_STEP, anchorFrom(stage, event.clientX, event.clientY));
    }, { passive: false });

    stage.addEventListener('dblclick', (event) => {
      compare.setActiveSlot(slotIndex);
      const slot = compare.state.slots[slotIndex];
      const nextPreset = slot?.transform?.zoom === null ? '100' : 'fit';
      compare.setZoomPreset(nextPreset, slotIndex);
      if (nextPreset === '100' && stage) {
        const anchor = anchorFrom(stage, event.clientX, event.clientY);
        if (Math.abs(anchor.x) > 0 || Math.abs(anchor.y) > 0) {
          compare.zoomBy(slotIndex, 1, anchor);
        }
      }
    });
  }

  async function ensureSlotMetadata(slotIndex, entry, natural) {
    if (!entry) return;
    const slot = compare.state.slots[slotIndex];
    if (!slot || slot.entry !== entry) return;
    if (slot.metadata && (!natural || (slot.metadata.width && slot.metadata.height))) return;
    if (metadataRequests[slotIndex] === entry && !natural) return;
    metadataRequests[slotIndex] = entry;
    try {
      const file = await browser.ensureEntryFile(entry);
      const data = await readFileMetadata(file ?? entry, { category: entry.category, natural });
      compare.setSlotMetadata(slotIndex, entry, data);
    } catch (error) {
      log.warn(`compare metadata skipped (${error && error.name})`);
      compare.setSlotMetadata(slotIndex, entry, {
        name: entry.name,
        size: entry.size,
        lastModified: entry.lastModified,
        width: natural?.width ?? null,
        height: natural?.height ?? null,
        exif: null,
      });
    }
  }

  async function handleDownloadSlot(entry) {
    if (!entry) return;
    try {
      const file = await browser.ensureEntryFile(entry);
      if (!file) return;
      const bytes = new Uint8Array(await file.arrayBuffer());
      saveBytes(file.name, bytes, file.type || 'application/octet-stream');
    } catch (error) {
      log.warn(`compare download failed (${error && error.name})`);
    }
  }

  async function handleMoveSlot(slotIndex, digit) {
    const slot = compare.state.slots[slotIndex];
    const entry = slot?.entry;
    if (!entry || sorter.unavailableReason()) return;
    const dest = sorter.state.slots.get(digit);
    if (!dest) {
      compare.setNotice('moveNotSet', { n: digit });
      return;
    }
    const res = await sorter.moveEntriesTo([entry], digit);
    if (res && res.moved > 0) {
      const msg = { key: 'compareMovedMessage', values: { name: entry.name, folder: dest.name } };
      compare.clearSlot(slotIndex, msg);
      compare.setNotice(msg.key, msg.values);
    } else if (res?.errorKey) {
      compare.setNotice(res.errorKey, { n: digit });
    } else {
      compare.setNotice('moveFailed', { name: entry.name, folder: dest.name });
    }
  }

  async function handleTrashSlot(slotIndex) {
    const slot = compare.state.slots[slotIndex];
    const entry = slot?.entry;
    if (!entry || sorter.unavailableReason() || !fileOps) return;
    const res = await fileOps.trashEntries([entry]);
    if (res && res.trashed > 0) {
      const msg = { key: 'compareTrashedMessage', values: { name: entry.name } };
      compare.clearSlot(slotIndex, msg);
      compare.setNotice(msg.key, msg.values);
    }
  }

  function handleRemoveSlot(slotIndex) {
    const slot = compare.state.slots[slotIndex];
    const entry = slot?.entry;
    if (!entry) return;
    const msg = { key: 'compareRemovedMessage', values: { name: entry.name } };
    compare.clearSlot(slotIndex, msg);
    compare.setNotice(msg.key, msg.values);
  }

  function formatNoticeText(notice) {
    if (!notice || !notice.key) return '';
    const template = compareStrings[notice.key] ?? strings[notice.key];
    if (!template) return '';
    return fill(template, notice.values);
  }

  function applyTransforms() {
    if (!compare.state.open) return;
    const presetButtons = {
      fit: root.querySelector('[data-command="compare.zoomFit"]'),
      '100': root.querySelector('[data-command="compare.zoom100"]'),
      '200': root.querySelector('[data-command="compare.zoom200"]'),
    };
    for (const [preset, btn] of Object.entries(presetButtons)) {
      if (btn) btn.setAttribute('aria-pressed', String(compare.state.zoomPreset === preset));
    }

    for (let i = 0; i < 2; i += 1) {
      const slot = compare.state.slots[i];
      const tile = root.querySelector(`.compare-tile[data-slot="${i}"]`);
      if (!tile || !slot.entry) continue;
      const stage = stageRefs[i];
      const img = stage?.querySelector('.compare-image');
      if (!img) continue;
      if (!slot.natural) {
        img.style.visibility = 'hidden';
        continue;
      }
      const scale = computeEffectiveScale(slot);
      const pan = computePixelPan(slot);
      img.style.visibility = '';
      img.style.width = `${slot.natural.width}px`;
      img.style.height = `${slot.natural.height}px`;
      img.style.transform = `translate(-50%, -50%) translate(${pan.x}px, ${pan.y}px) scale(${scale})`;
      stage.classList.toggle('is-zoomed', slot.transform.zoom !== null);
      const resNode = tile.querySelector('.compare-tile-resolution');
      if (resNode) resNode.textContent = `${slot.natural.width} x ${slot.natural.height}`;
    }
  }

  function syncFocusOnly() {
    for (let i = 0; i < 2; i += 1) {
      const tile = root.querySelector(`.compare-tile[data-slot="${i}"]`);
      if (!tile) continue;
      const active = compare.state.activeSlot === i;
      tile.classList.toggle('is-active', active);
      if (active) tile.setAttribute('aria-current', 'true');
      else tile.removeAttribute('aria-current');
      const badge = tile.querySelector('.compare-active-badge');
      if (badge) badge.hidden = !active;
    }
  }

  function buildMovePicker(slotIndex, entry) {
    const assigned = slots.filter((digit) => sorter.state.slots.get(digit));
    const list = assigned.map((digit) => {
      const handle = sorter.state.slots.get(digit);
      const color = sorter.slotColor(digit);
      const btn = element('button', {
        type: 'button',
        class: 'compare-dest-option',
        'data-command': `compare.moveSlot.${slotIndex}.${digit}`,
      }, [
        element('span', { class: `dest-swatch dest-color-${color}`, text: digit }),
        element('bdi', { class: 'compare-dest-folder', dir: 'ltr', text: handle.name }),
      ]);
      btn.addEventListener('click', () => handleMoveSlot(slotIndex, digit));
      return btn;
    });

    if (list.length === 0) {
      const chooseButtons = slots.map((digit) => commandButton({
        id: `compare.chooseDest.${slotIndex}.${digit}`,
        label: `${digit}: ${strings.chooseDestination}`,
        rank: 'secondary',
        onActivate: async () => {
          await sorter.choose(digit);
          rebuild();
        },
      }));
      return element('div', { class: 'compare-dest-picker', role: 'group', 'aria-label': fill(compareStrings.compareMovePickerTitle, { name: entry.name }) }, [
        element('p', { class: 'local-note', text: compareStrings.compareNoDestinationsSet }),
        element('div', { class: 'command-row' }, chooseButtons),
      ]);
    }

    return element('div', { class: 'compare-dest-picker', role: 'group', 'aria-label': fill(compareStrings.compareMovePickerTitle, { name: entry.name }) }, [
      element('p', { class: 'compare-dest-title', text: fill(compareStrings.compareMovePickerTitle, { name: entry.name }) }),
      element('div', { class: 'compare-dest-grid' }, list),
    ]);
  }

  function buildMetadataSection(slot) {
    const entry = slot.entry;
    if (!entry || !compare.state.showDetails) return null;
    const meta = slot.metadata;
    const width = slot.natural?.width ?? meta?.width ?? null;
    const height = slot.natural?.height ?? meta?.height ?? null;
    const rows = [];
    const add = (label, value) => {
      if (!value) return;
      rows.push(element('div', { class: 'compare-meta-item' }, [
        element('dt', { text: label }),
        element('dd', { text: String(value) }),
      ]));
    };
    if (width && height) add(compareStrings.compareDetailsResolution, `${width} x ${height}`);
    if (Number.isFinite(entry.size)) add(compareStrings.compareDetailsSize, format.size(entry.size, locale()));
    const captureDate = meta?.exif?.dateTaken || (Number.isFinite(entry.lastModified) && entry.lastModified > 0 ? format.date(entry.lastModified, locale()) : null);
    add(compareStrings.compareDetailsCapture, captureDate);
    add(compareStrings.compareDetailsCamera, formatCompareCamera(meta?.exif));
    add(compareStrings.compareDetailsExposure, formatCompareExposure(meta?.exif));

    return element('div', { class: 'compare-tile-details' }, [
      element('dl', { class: 'compare-meta-list' }, rows),
    ]);
  }

  function buildTile(slotIndex) {
    const slot = compare.state.slots[slotIndex];
    const active = compare.state.activeSlot === slotIndex;
    const tile = element('article', {
      class: `compare-tile${active ? ' is-active' : ''}`,
      'data-slot': String(slotIndex),
      'aria-current': active ? 'true' : null,
      'aria-label': fill(compareStrings.comparePaneLabel, { n: slotIndex + 1 }),
    });
    tile.addEventListener('pointerdown', () => compare.setActiveSlot(slotIndex));
    tile.addEventListener('focusin', () => compare.setActiveSlot(slotIndex));

    if (!slot.entry) {
      const remaining = listRemainingCompareImages(browser.state.files, compare.state.slots);
      const noticeText = slot.emptyNotice ? formatNoticeText(slot.emptyNotice) : '';
      let loadNextBtn = commandButton({
        id: `compare.loadNext.${slotIndex}`,
        label: compareStrings.compareLoadNext,
        rank: 'primary',
        onActivate: () => compare.loadNextIntoSlot(slotIndex),
      });
      if (remaining.length === 0) {
        loadNextBtn = markUnavailable(loadNextBtn, compareStrings.compareNoMorePhotos);
      }
      let pickerField = null;
      if (remaining.length > 0) {
        const selectId = `compare-add-select-${slotIndex}`;
        const select = element('select', { id: selectId, class: 'select-field' }, [
          element('option', { value: '', text: compareStrings.compareAddPhotoPlaceholder }),
          ...remaining.map((item) => element('option', { value: item.name, text: item.name })),
        ]);
        select.addEventListener('change', () => {
          const picked = remaining.find((item) => item.name === select.value);
          if (picked) compare.assignSlot(slotIndex, picked);
        });
        pickerField = element('div', { class: 'local-field' }, [
          element('label', { for: selectId, text: compareStrings.compareAddPhotoLabel }),
          select,
        ]);
      }
      const returnBtn = commandButton({
        id: `compare.returnNormal.${slotIndex}`,
        label: compareStrings.compareReturnToNormal,
        rank: 'secondary',
        onActivate: () => compare.close({ openRemainingInViewer: true }),
      });
      tile.append(element('div', { class: 'compare-empty-slot' }, [
        element('h3', { class: 'block-heading', text: fill(compareStrings.comparePaneLabel, { n: slotIndex + 1 }) }),
        noticeText ? element('p', { class: 'local-note', role: 'status', text: noticeText }) : null,
        element('p', { class: 'explanation', text: compareStrings.compareEmptySlotHint }),
        element('div', { class: 'command-row compare-empty-actions' }, [loadNextBtn, returnBtn]),
        pickerField,
      ].filter(Boolean)));
      return tile;
    }

    const entry = slot.entry;
    const writeReason = sorter.unavailableReason();
    const starred = browser.isFavourite ? browser.isFavourite(entry) : false;
    const width = slot.natural?.width ?? slot.metadata?.width ?? null;
    const height = slot.natural?.height ?? slot.metadata?.height ?? null;
    const resText = width && height ? `${width} x ${height}` : '';

    const header = element('header', { class: 'compare-tile-header' }, [
      element('div', { class: 'compare-tile-title-row' }, [
        element('span', { class: 'compare-pane-tag', text: fill(compareStrings.comparePaneLabel, { n: slotIndex + 1 }) }),
        element('span', { class: 'compare-badge compare-active-badge', text: compareStrings.compareActiveBadge, hidden: !active }),
        starred ? element('span', { class: 'compare-badge compare-kept-badge', text: compareStrings.compareKept }) : null,
        element('strong', { class: 'compare-tile-name ltr-token', dir: 'ltr', text: entry.name }),
      ]),
      element('div', { class: 'compare-tile-meta' }, [
        element('span', { class: 'compare-tile-resolution', text: resText }),
        element('span', { class: 'compare-tile-size', text: format.size(entry.size, locale()) }),
      ]),
    ]);

    const keepBtn = commandButton({
      id: `compare.keep.${slotIndex}`,
      label: compareStrings.compareKeep,
      glyphMeaning: starred ? 'action.favorite' : 'action.favorite--off',
      attributes: { 'aria-pressed': String(starred) },
      onActivate: () => browser.toggleFavourite?.(entry),
    });
    let moveBtn = commandButton({
      id: `compare.move.${slotIndex}`,
      label: compareStrings.compareMoveToFolder,
      attributes: { 'aria-expanded': String(!writeReason && slot.movePickerOpen) },
      onActivate: () => compare.toggleMovePicker(slotIndex),
    });
    let trashBtn = commandButton({
      id: `compare.trash.${slotIndex}`,
      label: compareStrings.compareTrash,
      rank: 'danger',
      onActivate: () => handleTrashSlot(slotIndex),
    });
    if (writeReason) {
      moveBtn = markUnavailable(moveBtn, strings[writeReason]);
      trashBtn = markUnavailable(trashBtn, strings[writeReason]);
    }
    const downloadBtn = commandButton({
      id: `compare.download.${slotIndex}`,
      label: compareStrings.compareDownload,
      onActivate: () => handleDownloadSlot(entry),
    });
    const removeBtn = commandButton({
      id: `compare.remove.${slotIndex}`,
      label: compareStrings.compareRemove,
      rank: 'secondary',
      onActivate: () => handleRemoveSlot(slotIndex),
    });

    const actions = element('div', { class: 'command-row compare-tile-actions' }, [
      keepBtn, moveBtn, trashBtn, downloadBtn, removeBtn,
    ]);

    const stage = element('div', { class: 'compare-stage' });
    stageRefs[slotIndex] = stage;
    attachStageGestures(stage, slotIndex);
    const observer = new ResizeObserver(() => {
      compare.setStage(slotIndex, stage.clientWidth, stage.clientHeight);
    });
    resizeObservers[slotIndex] = observer;
    observer.observe(stage);

    const url = browser.urlFor(entry);
    if (url) {
      const img = element('img', {
        class: 'compare-image',
        alt: entry.name,
        draggable: 'false',
        decoding: 'async',
        src: url,
      });
      img.addEventListener('load', () => {
        const natural = { width: img.naturalWidth, height: img.naturalHeight };
        compare.setNatural(slotIndex, natural.width, natural.height);
        ensureSlotMetadata(slotIndex, entry, natural);
      });
      let jxlTried = false;
      img.addEventListener('error', async () => {
        if (!jxlTried && isJxlName(entry.name) && entry.file) {
          jxlTried = true;
          try {
            const raw = new Uint8Array(await entry.file.arrayBuffer());
            const decoded = await decodeJxlImage(raw);
            if (decoded.ok && decoded.blob && compare.state.slots[slotIndex]?.entry === entry) {
              const fallbackUrl = URL.createObjectURL(decoded.blob);
              fallbackUrls.push(fallbackUrl);
              img.src = fallbackUrl;
              return;
            }
          } catch (error) {
            log.warn(`compare JXL fallback failed (${error && error.name})`);
          }
        }
        stage.replaceChildren(element('p', { class: 'viewer-message', role: 'status', text: strings.cannotShowImage }));
      });
      stage.append(img);
    } else {
      stage.append(element('p', { class: 'viewer-message', role: 'status', text: compareStrings.compareLoadingImage }));
      browser.ensureEntryFile(entry).then((file) => {
        if (file && compare.state.open && compare.state.slots[slotIndex]?.entry === entry) rebuild();
      }, (error) => {
        log.warn(`compare entry load failed (${error && error.name})`);
      });
    }

    ensureSlotMetadata(slotIndex, entry, slot.natural);

    tile.append(...[
      header,
      actions,
      !writeReason && slot.movePickerOpen ? buildMovePicker(slotIndex, entry) : null,
      stage,
      buildMetadataSection(slot),
    ].filter(Boolean));
    return tile;
  }

  function rebuild() {
    disconnectObservers();
    revokeFallbackUrls();
    const st = compare.state;
    root.hidden = !st.open;
    if (!st.open) {
      root.replaceChildren();
      return;
    }

    const writeReason = sorter.unavailableReason();
    const toolbar = element('div', { class: 'compare-toolbar command-row', role: 'toolbar', 'aria-label': compareStrings.compareTitle }, [
      element('h2', { class: 'compare-title block-heading', text: compareStrings.compareTitle }),
      commandButton({
        id: 'compare.sync',
        label: compareStrings.compareSyncZoom,
        attributes: { 'aria-pressed': String(Boolean(st.sync)) },
        onActivate: () => compare.setSync(!compare.state.sync),
      }),
      commandButton({
        id: 'compare.zoomOut',
        label: strings.zoomOut,
        onActivate: () => compare.zoomBy(compare.state.activeSlot, 1 / COMPARE_ZOOM_STEP),
      }),
      commandButton({
        id: 'compare.zoomIn',
        label: strings.zoomIn,
        onActivate: () => compare.zoomBy(compare.state.activeSlot, COMPARE_ZOOM_STEP),
      }),
      commandButton({
        id: 'compare.zoomFit',
        label: compareStrings.compareZoomFit,
        attributes: { 'aria-pressed': String(st.zoomPreset === 'fit') },
        onActivate: () => compare.setZoomPreset('fit'),
      }),
      commandButton({
        id: 'compare.zoom100',
        label: compareStrings.compareZoom100,
        attributes: { 'aria-pressed': String(st.zoomPreset === '100') },
        onActivate: () => compare.setZoomPreset('100'),
      }),
      commandButton({
        id: 'compare.zoom200',
        label: compareStrings.compareZoom200,
        attributes: { 'aria-pressed': String(st.zoomPreset === '200') },
        onActivate: () => compare.setZoomPreset('200'),
      }),
      commandButton({
        id: 'compare.details',
        label: compareStrings.compareShowDetails,
        attributes: { 'aria-pressed': String(Boolean(st.showDetails)) },
        onActivate: () => compare.setShowDetails(!compare.state.showDetails),
      }),
      commandButton({
        id: 'compare.close',
        label: compareStrings.compareClose,
        rank: 'secondary',
        onActivate: () => compare.close(),
      }),
    ]);

    const notices = element('div', { class: 'compare-notices' }, [
      st.warningKey ? element('p', { class: 'local-note', role: 'status', text: compareStrings[st.warningKey] }) : null,
      writeReason ? element('p', { class: 'local-note', text: compareStrings.compareReadOnlyNote }) : null,
      st.notice ? element('p', { class: 'local-note', role: 'status', text: formatNoticeText(st.notice) }) : null,
      element('p', { class: 'local-note compare-shortcut-hint', text: compareStrings.compareShortcutHint }),
    ].filter(Boolean));

    const grid = element('div', { class: 'compare-grid' }, [buildTile(0), buildTile(1)]);
    root.replaceChildren(toolbar, notices, grid);
    applyTransforms();
  }

  function handleKeyDown(event) {
    if (!compare.state.open) return false;
    const target = event.target;
    if (event.key === 'Escape') {
      event.preventDefault();
      const active = compare.state.slots[compare.state.activeSlot];
      if (active?.movePickerOpen) compare.toggleMovePicker(compare.state.activeSlot, false);
      else compare.close();
      return true;
    }
    if (target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))) {
      return false;
    }
    const digit = typeof destinationSlot === 'function' ? destinationSlot(event) : null;
    if (digit !== null) {
      event.preventDefault();
      handleMoveSlot(compare.state.activeSlot, digit);
      return true;
    }
    if (event.key === 'Delete' && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      handleTrashSlot(compare.state.activeSlot);
      return true;
    }
    if ((event.key === '+' || event.key === '=') && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      compare.zoomBy(compare.state.activeSlot, COMPARE_ZOOM_STEP);
      return true;
    }
    if ((event.key === '-' || event.key === '_') && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      compare.zoomBy(compare.state.activeSlot, 1 / COMPARE_ZOOM_STEP);
      return true;
    }
    if (event.key === '/' || event.code === 'NumpadDivide') {
      event.preventDefault();
      compare.setZoomPreset('fit');
      return true;
    }
    if (event.key === '*' || event.code === 'NumpadMultiply') {
      event.preventDefault();
      compare.setZoomPreset('100');
      return true;
    }
    if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !event.ctrlKey && !event.altKey && !event.metaKey) {
      if (target instanceof HTMLElement && ['BUTTON', 'A'].includes(target.tagName)) return false;
      event.preventDefault();
      compare.setActiveSlot(event.key === 'ArrowLeft' ? 0 : 1);
      return true;
    }
    return false;
  }

  return {
    node: root,
    isOpen: () => Boolean(compare.state.open),
    update(part = 'compare') {
      if (part === 'compareTransform') applyTransforms();
      else if (part === 'compareFocus') syncFocusOnly();
      else rebuild();
    },
    handleKeyDown,
    dispose() {
      disconnectObservers();
      revokeFallbackUrls();
    },
  };
}
