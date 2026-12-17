// Pure state and synchronized transform math for 2-photo comparison inside Local Files (FMSWEB-0151).

export const MAX_COMPARE_SLOTS = 2;
export const COMPARE_ZOOM_MIN = 0.05;
export const COMPARE_ZOOM_MAX = 16;
export const COMPARE_ZOOM_STEP = 1.25;
export const COMPARE_ZOOM_PRESETS = Object.freeze(['fit', '100', '200']);

function isCompareImage(entry) {
  return Boolean(entry && !entry.isFolder && entry.category === 'IMAGE');
}

function makeTransform() {
  return { zoom: null, normX: 0, normY: 0 };
}

function makeSlot(index) {
  return {
    index,
    entry: null,
    natural: null,
    stage: { width: 0, height: 0 },
    transform: makeTransform(),
    metadata: null,
    metadataLoading: false,
    movePickerOpen: false,
    emptyNotice: null,
  };
}

export function evaluateCompareSelection(selectedEntries, selectedFolders = []) {
  const selected = Array.isArray(selectedEntries) ? selectedEntries : [];
  const folders = Array.isArray(selectedFolders) ? selectedFolders : [];
  const images = selected.filter(isCompareImage);
  const nonImageCount = (selected.length - images.length) + folders.length;
  if (images.length === 0) {
    return { canCompare: false, images, nonImageCount, reasonKey: 'compareOnlyImages', warningKey: null };
  }
  if (images.length === 1) {
    return { canCompare: false, images, nonImageCount, reasonKey: 'compareNeedTwo', warningKey: null };
  }
  if (images.length > MAX_COMPARE_SLOTS) {
    return { canCompare: false, images, nonImageCount, reasonKey: 'compareMaxTwo', warningKey: null };
  }
  return {
    canCompare: true,
    images,
    nonImageCount,
    reasonKey: null,
    warningKey: nonImageCount > 0 ? 'compareIgnoringNonImages' : null,
  };
}

export function findNextCompareImage(files, currentEntry, excludeNames = new Set()) {
  if (!Array.isArray(files) || files.length === 0) return null;
  const start = currentEntry ? files.indexOf(currentEntry) : -1;
  const total = files.length;
  for (let offset = 1; offset <= total; offset += 1) {
    const idx = start >= 0 ? (start + offset) % total : offset - 1;
    const candidate = files[idx];
    if (!isCompareImage(candidate)) continue;
    if (candidate === currentEntry) continue;
    if (excludeNames.has(candidate.name)) continue;
    return candidate;
  }
  return null;
}

export function listRemainingCompareImages(files, slots) {
  if (!Array.isArray(files)) return [];
  const activeNames = new Set((slots || []).map((slot) => slot?.entry?.name).filter(Boolean));
  return files.filter((entry) => isCompareImage(entry) && !activeNames.has(entry.name));
}

export function computeEffectiveScale(slotState) {
  const zoom = slotState?.transform?.zoom;
  if (typeof zoom === 'number' && Number.isFinite(zoom) && zoom > 0) return zoom;
  const nat = slotState?.natural;
  const stage = slotState?.stage;
  if (!nat || !stage || nat.width <= 0 || nat.height <= 0 || stage.width <= 0 || stage.height <= 0) return 1;
  return Math.min(1, stage.width / nat.width, stage.height / nat.height);
}

export function computePixelPan(slotState) {
  const transform = slotState?.transform;
  const nat = slotState?.natural;
  if (!transform || transform.zoom === null || !nat || nat.width <= 0 || nat.height <= 0) {
    return { x: 0, y: 0 };
  }
  const scale = computeEffectiveScale(slotState);
  return {
    x: transform.normX * nat.width * scale,
    y: transform.normY * nat.height * scale,
  };
}

export function formatCompareCamera(exif) {
  if (!exif) return null;
  const make = typeof exif.make === 'string' ? exif.make.trim() : '';
  const model = typeof exif.model === 'string' ? exif.model.trim() : '';
  if (!make && !model) return null;
  if (make && model && model.toLowerCase().startsWith(make.toLowerCase())) return model;
  return [make, model].filter(Boolean).join(' ');
}

export function formatCompareExposure(exif) {
  if (!exif) return null;
  const parts = [];
  if (exif.exposureTime) parts.push(String(exif.exposureTime));
  if (exif.fNumber) parts.push(String(exif.fNumber));
  if (exif.iso) parts.push(`ISO ${exif.iso}`);
  if (exif.focalLength) parts.push(String(exif.focalLength));
  return parts.length > 0 ? parts.join(' | ') : null;
}

export function createPhotoCompareSession({ browser, onChange = () => {} }) {
  const state = {
    open: false,
    sync: true,
    showDetails: true,
    activeSlot: 0,
    zoomPreset: 'fit',
    warningKey: null,
    notice: null,
    slots: [makeSlot(0), makeSlot(1)],
  };

  const notify = (part = 'compare') => onChange(part);

  function validSlot(index) {
    return index === 0 || index === 1 ? state.slots[index] : null;
  }

  function applyZoomToSlot(slot, nextScale, anchor = { x: 0, y: 0 }) {
    const beforeScale = computeEffectiveScale(slot);
    const scale = Math.min(COMPARE_ZOOM_MAX, Math.max(COMPARE_ZOOM_MIN, nextScale));
    const nat = slot.natural;
    if (nat && nat.width > 0 && nat.height > 0) {
      const oldPan = computePixelPan(slot);
      const ratio = scale / beforeScale;
      const nextPanX = anchor.x - (anchor.x - oldPan.x) * ratio;
      const nextPanY = anchor.y - (anchor.y - oldPan.y) * ratio;
      slot.transform = {
        zoom: scale,
        normX: nextPanX / (nat.width * scale),
        normY: nextPanY / (nat.height * scale),
      };
    } else {
      slot.transform = { zoom: scale, normX: slot.transform.normX, normY: slot.transform.normY };
    }
    return slot.transform;
  }

  function cloneTransform(t) {
    return { zoom: t.zoom, normX: t.normX, normY: t.normY };
  }

  function populateSlot(slot, entry) {
    slot.entry = entry;
    slot.natural = null;
    slot.transform = makeTransform();
    slot.metadata = null;
    slot.metadataLoading = Boolean(entry);
    slot.movePickerOpen = false;
    slot.emptyNotice = null;
  }

  function openPair(entryA, entryB, { warningKey = null } = {}) {
    if (!isCompareImage(entryA) || !isCompareImage(entryB) || entryA === entryB) return false;
    state.open = true;
    state.activeSlot = 0;
    state.zoomPreset = 'fit';
    state.warningKey = warningKey;
    state.notice = null;
    populateSlot(state.slots[0], entryA);
    populateSlot(state.slots[1], entryB);
    notify('compare');
    return true;
  }

  function openFromSelection(selectedEntries, selectedFolders = []) {
    const check = evaluateCompareSelection(selectedEntries, selectedFolders);
    if (!check.canCompare) return { ok: false, reasonKey: check.reasonKey };
    const opened = openPair(check.images[0], check.images[1], { warningKey: check.warningKey });
    return opened ? { ok: true, warningKey: check.warningKey } : { ok: false, reasonKey: 'compareNeedTwo' };
  }

  function openWithNext(entry = browser.current()) {
    if (!isCompareImage(entry)) return { ok: false, reasonKey: 'compareOnlyImages' };
    const next = findNextCompareImage(browser.state.files, entry);
    if (!next) return { ok: false, reasonKey: 'compareNoNextPhoto' };
    openPair(entry, next, { warningKey: null });
    return { ok: true, pair: [entry, next] };
  }

  function close({ openRemainingInViewer = false } = {}) {
    if (!state.open) return false;
    const remaining = state.slots.find((slot) => slot.entry)?.entry ?? null;
    state.open = false;
    state.warningKey = null;
    state.notice = null;
    state.slots[0] = makeSlot(0);
    state.slots[1] = makeSlot(1);
    if (openRemainingInViewer && remaining) {
      const idx = browser.state.files.indexOf(remaining);
      if (idx >= 0) browser.openFile(idx);
    }
    notify('compare');
    return true;
  }

  function setActiveSlot(slotIndex) {
    if (slotIndex !== 0 && slotIndex !== 1) return;
    if (state.activeSlot === slotIndex) return;
    state.activeSlot = slotIndex;
    notify('compareFocus');
  }

  function setSync(on) {
    const next = Boolean(on);
    if (state.sync === next) return;
    state.sync = next;
    if (next) {
      const source = validSlot(state.activeSlot) ?? state.slots[0];
      const other = state.slots[source.index === 0 ? 1 : 0];
      if (source.entry && other.entry) {
        other.transform = cloneTransform(source.transform);
      }
      state.zoomPreset = source.transform.zoom === null
        ? 'fit'
        : source.transform.zoom === 1
          ? '100'
          : source.transform.zoom === 2
            ? '200'
            : null;
    }
    notify('compareTransform');
  }

  function setShowDetails(on) {
    state.showDetails = Boolean(on);
    notify('compare');
  }

  function setNatural(slotIndex, width, height) {
    const slot = validSlot(slotIndex);
    if (!slot) return;
    slot.natural = width > 0 && height > 0 ? { width, height } : null;
    notify('compareTransform');
  }

  function setStage(slotIndex, width, height) {
    const slot = validSlot(slotIndex);
    if (!slot) return;
    if (slot.stage.width === width && slot.stage.height === height) return;
    slot.stage = { width, height };
    notify('compareTransform');
  }

  function setZoomPreset(preset, slotIndex = state.activeSlot) {
    if (!COMPARE_ZOOM_PRESETS.includes(preset)) return;
    const targets = state.sync ? state.slots : [validSlot(slotIndex) ?? state.slots[0]];
    for (const slot of targets) {
      if (!slot.entry) continue;
      if (preset === 'fit') {
        slot.transform = makeTransform();
      } else {
        const zoom = preset === '200' ? 2 : 1;
        slot.transform = { zoom, normX: slot.transform.normX, normY: slot.transform.normY };
      }
    }
    state.zoomPreset = preset;
    notify('compareTransform');
  }

  function zoomBy(slotIndex, factor, anchor = { x: 0, y: 0 }) {
    const source = validSlot(slotIndex);
    if (!source || !source.entry || !Number.isFinite(factor) || factor <= 0) return;
    state.activeSlot = slotIndex;
    const nextScale = computeEffectiveScale(source) * factor;
    const applied = applyZoomToSlot(source, nextScale, anchor);
    if (state.sync) {
      const other = state.slots[slotIndex === 0 ? 1 : 0];
      if (other.entry) other.transform = cloneTransform(applied);
    }
    state.zoomPreset = applied.zoom === 1 ? '100' : applied.zoom === 2 ? '200' : null;
    notify('compareTransform');
  }

  function panBy(slotIndex, dx, dy) {
    const source = validSlot(slotIndex);
    if (!source || !source.entry || source.transform.zoom === null) return;
    const nat = source.natural;
    if (!nat || nat.width <= 0 || nat.height <= 0) return;
    const scale = computeEffectiveScale(source);
    source.transform = {
      zoom: source.transform.zoom,
      normX: source.transform.normX + dx / (nat.width * scale),
      normY: source.transform.normY + dy / (nat.height * scale),
    };
    if (state.sync) {
      const other = state.slots[slotIndex === 0 ? 1 : 0];
      if (other.entry) other.transform = cloneTransform(source.transform);
    }
    notify('compareTransform');
  }

  function toggleMovePicker(slotIndex, forceState = null) {
    const slot = validSlot(slotIndex);
    if (!slot || !slot.entry) return;
    const next = forceState === null ? !slot.movePickerOpen : Boolean(forceState);
    for (const item of state.slots) item.movePickerOpen = false;
    slot.movePickerOpen = next;
    state.activeSlot = slotIndex;
    notify('compare');
  }

  function clearSlot(slotIndex, emptyNotice = null) {
    const slot = validSlot(slotIndex);
    if (!slot) return;
    slot.entry = null;
    slot.natural = null;
    slot.transform = makeTransform();
    slot.metadata = null;
    slot.metadataLoading = false;
    slot.movePickerOpen = false;
    slot.emptyNotice = emptyNotice;
    if (state.activeSlot === slotIndex) {
      const other = state.slots[slotIndex === 0 ? 1 : 0];
      if (other.entry) state.activeSlot = other.index;
    }
    notify('compare');
  }

  function assignSlot(slotIndex, entry) {
    const slot = validSlot(slotIndex);
    if (!slot || !isCompareImage(entry)) return false;
    const other = state.slots[slotIndex === 0 ? 1 : 0];
    if (other.entry === entry || other.entry?.name === entry.name) return false;
    populateSlot(slot, entry);
    if (state.sync && other.entry) {
      slot.transform = cloneTransform(other.transform);
    }
    state.activeSlot = slotIndex;
    state.notice = null;
    notify('compare');
    return true;
  }

  function loadNextIntoSlot(slotIndex) {
    const slot = validSlot(slotIndex);
    if (!slot) return null;
    const other = state.slots[slotIndex === 0 ? 1 : 0];
    const exclude = new Set(other.entry ? [other.entry.name] : []);
    const candidate = findNextCompareImage(browser.state.files, other.entry, exclude);
    if (!candidate) return null;
    assignSlot(slotIndex, candidate);
    return candidate;
  }

  function setNotice(key, values = {}) {
    state.notice = key ? { key, values } : null;
    notify('compare');
  }

  function setSlotMetadata(slotIndex, entry, metadata) {
    const slot = validSlot(slotIndex);
    if (!slot || slot.entry !== entry) return;
    slot.metadata = metadata;
    slot.metadataLoading = false;
    notify('compareMeta');
  }

  function syncWithBrowserFiles() {
    if (!state.open) return;
    if (!browser.state.source) {
      close();
      return;
    }
    const byName = new Map(browser.state.files.map((item) => [item.name, item]));
    let changedAny = false;
    for (const slot of state.slots) {
      if (!slot.entry) continue;
      if (browser.state.files.includes(slot.entry)) continue;
      const replacement = byName.get(slot.entry.name);
      if (replacement && isCompareImage(replacement)) {
        slot.entry = replacement;
        changedAny = true;
      } else {
        const preservedNotice = slot.emptyNotice;
        slot.entry = null;
        slot.natural = null;
        slot.transform = makeTransform();
        slot.metadata = null;
        slot.metadataLoading = false;
        slot.movePickerOpen = false;
        slot.emptyNotice = preservedNotice;
        changedAny = true;
      }
    }
    if (changedAny) {
      if (!state.slots[state.activeSlot].entry) {
        const other = state.slots[state.activeSlot === 0 ? 1 : 0];
        if (other.entry) state.activeSlot = other.index;
      }
      notify('compare');
    }
  }

  return {
    state,
    openPair,
    openFromSelection,
    openWithNext,
    close,
    setActiveSlot,
    setSync,
    setShowDetails,
    setNatural,
    setStage,
    setZoomPreset,
    zoomBy,
    panBy,
    toggleMovePicker,
    clearSlot,
    assignSlot,
    loadNextIntoSlot,
    setNotice,
    setSlotMetadata,
    syncWithBrowserFiles,
  };
}
