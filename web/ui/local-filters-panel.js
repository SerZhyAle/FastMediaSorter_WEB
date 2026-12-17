import {
  countActiveMetaFilters,
  describeActiveFilters,
  hasAnyActiveFilter,
  UNKNOWN_CAMERA,
} from '../app/metadata-filter.js';
import { commandButton, element } from './components.js';

// Expandable metadata filter panel, active-filter empty state, and manual drag/keyboard
// reorder helpers for the local surface (FMSWEB-0150).

const REORDER_MIME = 'application/x-fms-reorder';

function fill(text, values) {
  return String(text || '').replace(/\{(\w+)\}/gu, (match, name) => String(values[name] ?? match));
}

export function hasReorderDragType(dataTransfer) {
  const types = [...(dataTransfer?.types ?? [])];
  return types.includes(REORDER_MIME);
}

export function buildMetaFiltersPanel({ browser, strings }) {
  const dateFrom = element('input', {
    id: 'local-meta-date-from',
    type: 'date',
    class: 'text-field',
  });
  dateFrom.addEventListener('change', () => browser.setMetaFilters({ dateFrom: dateFrom.value }));

  const dateTo = element('input', {
    id: 'local-meta-date-to',
    type: 'date',
    class: 'text-field',
  });
  dateTo.addEventListener('change', () => browser.setMetaFilters({ dateTo: dateTo.value }));

  const sizeBand = element('select', { id: 'local-meta-size-band', class: 'select-field' }, [
    element('option', { value: 'any', text: strings.sizeBandAny }),
    element('option', { value: 'under1mb', text: strings.sizeBandUnder1 }),
    element('option', { value: '1to10mb', text: strings.sizeBand1To10 }),
    element('option', { value: '10to100mb', text: strings.sizeBand10To100 }),
    element('option', { value: 'over100mb', text: strings.sizeBandOver100 }),
    element('option', { value: 'custom', text: strings.sizeBandCustom }),
  ]);
  sizeBand.addEventListener('change', () => browser.setMetaFilters({ sizeBand: sizeBand.value }));

  const minMb = element('input', {
    id: 'local-meta-min-mb',
    type: 'number',
    min: '0',
    step: '0.1',
    class: 'text-field local-meta-num',
  });
  minMb.addEventListener('input', () => browser.setMetaFilters({ minSizeMb: minMb.value }));

  const maxMb = element('input', {
    id: 'local-meta-max-mb',
    type: 'number',
    min: '0',
    step: '0.1',
    class: 'text-field local-meta-num',
  });
  maxMb.addEventListener('input', () => browser.setMetaFilters({ maxSizeMb: maxMb.value }));

  const customSizeWrap = element('div', { class: 'local-meta-custom-size' }, [
    element('div', { class: 'local-field' }, [
      element('label', { for: 'local-meta-min-mb', text: strings.sizeMinMb }),
      minMb,
    ]),
    element('div', { class: 'local-field' }, [
      element('label', { for: 'local-meta-max-mb', text: strings.sizeMaxMb }),
      maxMb,
    ]),
  ]);

  const orientation = element('select', { id: 'local-meta-orientation', class: 'select-field' }, [
    element('option', { value: 'any', text: strings.orientationAny }),
    element('option', { value: 'portrait', text: strings.orientationPortrait }),
    element('option', { value: 'landscape', text: strings.orientationLandscape }),
    element('option', { value: 'square', text: strings.orientationSquare }),
  ]);
  orientation.addEventListener('change', () => browser.setMetaFilters({ orientation: orientation.value }));

  const camera = element('select', { id: 'local-meta-camera', class: 'select-field' });
  camera.addEventListener('change', () => browser.setMetaFilters({ camera: camera.value }));

  const scanText = element('span', { class: 'local-meta-scan-text', role: 'status' });
  const scanProgress = element('progress', { class: 'local-meta-progress', max: '1', value: '0', hidden: true });
  const cancelBtn = commandButton({
    id: 'local.metaScanCancel',
    label: strings.metaScanCancel,
    glyphMeaning: 'action.cancel',
    rank: 'secondary',
    onActivate: () => browser.cancelMetadataScan(),
  });
  const resumeBtn = commandButton({
    id: 'local.metaScanResume',
    label: strings.metaScanResume,
    glyphMeaning: 'action.refresh',
    rank: 'secondary',
    onActivate: () => browser.resumeMetadataScan(),
  });
  const clearBtn = commandButton({
    id: 'local.metaClearFilters',
    label: strings.clearFilters,
    glyphMeaning: 'action.clear-all',
    rank: 'secondary',
    onActivate: () => browser.clearAllFilters(),
  });

  const panel = element('section', {
    id: 'local-meta-filters',
    class: 'local-meta-filters',
    'aria-label': strings.metaFiltersRegion,
  }, [
    element('div', { class: 'local-meta-grid' }, [
      element('div', { class: 'local-field' }, [element('label', { for: 'local-meta-date-from', text: strings.filterDateFrom }), dateFrom]),
      element('div', { class: 'local-field' }, [element('label', { for: 'local-meta-date-to', text: strings.filterDateTo }), dateTo]),
      element('div', { class: 'local-field' }, [element('label', { for: 'local-meta-size-band', text: strings.filterSizeBand }), sizeBand]),
      customSizeWrap,
      element('div', { class: 'local-field' }, [element('label', { for: 'local-meta-orientation', text: strings.filterOrientation }), orientation]),
      element('div', { class: 'local-field' }, [element('label', { for: 'local-meta-camera', text: strings.filterCamera }), camera]),
    ]),
    element('div', { class: 'local-meta-scan' }, [
      scanText,
      scanProgress,
      cancelBtn,
      resumeBtn,
      clearBtn,
    ]),
  ]);

  syncMetaFiltersPanel(panel, { browser, strings });
  return panel;
}

export function syncMetaFiltersPanel(panel, { browser, strings }) {
  if (!panel) return;
  const { metaFilters, metaScan, cameraOptions } = browser.state;
  const activeEl = globalThis.document?.activeElement ?? null;

  const dateFrom = panel.querySelector('#local-meta-date-from');
  const dateTo = panel.querySelector('#local-meta-date-to');
  const sizeBand = panel.querySelector('#local-meta-size-band');
  const minMb = panel.querySelector('#local-meta-min-mb');
  const maxMb = panel.querySelector('#local-meta-max-mb');
  const customWrap = panel.querySelector('.local-meta-custom-size');
  const orientation = panel.querySelector('#local-meta-orientation');
  const camera = panel.querySelector('#local-meta-camera');

  if (dateFrom && activeEl !== dateFrom) dateFrom.value = metaFilters.dateFrom;
  if (dateTo && activeEl !== dateTo) dateTo.value = metaFilters.dateTo;
  if (sizeBand && activeEl !== sizeBand) sizeBand.value = metaFilters.sizeBand;
  if (minMb && activeEl !== minMb) minMb.value = metaFilters.minSizeMb;
  if (maxMb && activeEl !== maxMb) maxMb.value = metaFilters.maxSizeMb;
  if (customWrap) customWrap.hidden = metaFilters.sizeBand !== 'custom';
  if (orientation && activeEl !== orientation) orientation.value = metaFilters.orientation;

  if (camera) {
    const selected = metaFilters.camera;
    const desired = [
      { value: 'any', text: strings.cameraAny },
      { value: UNKNOWN_CAMERA, text: strings.cameraUnknown },
      ...cameraOptions.map((name) => ({ value: name, text: name })),
    ];
    if (selected !== 'any' && selected !== UNKNOWN_CAMERA && !cameraOptions.includes(selected)) {
      desired.push({ value: selected, text: selected });
    }
    const signature = desired.map((o) => `${o.value}\t${o.text}`).join('\n');
    if (camera.dataset.optionsSig !== signature) {
      camera.dataset.optionsSig = signature;
      camera.replaceChildren(...desired.map((o) => element('option', { value: o.value, text: o.text })));
    }
    if (activeEl !== camera) camera.value = selected;
  }

  const scanText = panel.querySelector('.local-meta-scan-text');
  const scanProgress = panel.querySelector('.local-meta-progress');
  const cancelBtn = panel.querySelector('[data-command="local.metaScanCancel"]');
  const resumeBtn = panel.querySelector('[data-command="local.metaScanResume"]');
  const clearBtn = panel.querySelector('[data-command="local.metaClearFilters"]');

  if (scanText) {
    if (metaScan.active) {
      scanText.textContent = fill(strings.metaScanRunning, { done: metaScan.done, total: metaScan.total });
    } else if (metaScan.cancelled) {
      scanText.textContent = fill(strings.metaScanCancelled, { done: metaScan.done, total: metaScan.total });
    } else if (metaScan.completed) {
      scanText.textContent = metaScan.total > 0
        ? fill(strings.metaScanDone, { total: metaScan.total })
        : strings.metaScanNone;
    } else {
      scanText.textContent = '';
    }
  }
  if (scanProgress) {
    scanProgress.hidden = !metaScan.active || metaScan.total <= 0;
    if (metaScan.total > 0) {
      scanProgress.max = metaScan.total;
      scanProgress.value = Math.min(metaScan.done, metaScan.total);
    }
  }
  if (cancelBtn) cancelBtn.hidden = !metaScan.active;
  if (resumeBtn) resumeBtn.hidden = metaScan.active || !metaScan.cancelled;
  if (clearBtn) {
    const anyActive = countActiveMetaFilters(metaFilters) > 0 || hasAnyActiveFilter(browser.state);
    clearBtn.hidden = !anyActive;
  }
}

export function buildEmptyFiltersNotice({ browser, strings }) {
  const active = describeActiveFilters(browser.state, strings);
  const text = active.length > 0
    ? fill(strings.emptyActiveFilters, { filters: active.join(', ') })
    : strings.nothingMatches;
  return element('div', { id: 'local-empty-state', class: 'local-empty-state', role: 'status' }, [
    element('p', { class: 'local-empty-text', text }),
    commandButton({
      id: 'local.clearFilters',
      label: strings.clearFilters,
      glyphMeaning: 'action.clear-all',
      rank: 'primary',
      onActivate: () => browser.clearAllFilters(),
    }),
  ]);
}

export function attachManualReorder({ row, entry, index, total, browser, strings }) {
  row.draggable = true;
  row.dataset.reorderName = entry.name;

  const clearDragOver = () => {
    row.classList.remove('is-drag-over-before', 'is-drag-over-after');
  };

  row.addEventListener('dragstart', (event) => {
    if (!event.dataTransfer) return;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(REORDER_MIME, entry.name);
    event.dataTransfer.setData('text/plain', entry.name);
    row.classList.add('is-dragging');
  });

  row.addEventListener('dragover', (event) => {
    if (!hasReorderDragType(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    const rect = row.getBoundingClientRect();
    const isGrid = browser.state.mode === 'grid';
    const before = isGrid
      ? event.clientX < rect.left + rect.width / 2
      : event.clientY < rect.top + rect.height / 2;
    row.classList.toggle('is-drag-over-before', before);
    row.classList.toggle('is-drag-over-after', !before);
  });

  row.addEventListener('dragleave', (event) => {
    if (!row.contains(event.relatedTarget)) clearDragOver();
  });

  row.addEventListener('drop', (event) => {
    if (!hasReorderDragType(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    const sourceName = event.dataTransfer.getData(REORDER_MIME);
    const pos = row.classList.contains('is-drag-over-after') ? 'after' : 'before';
    clearDragOver();
    if (sourceName && sourceName !== entry.name) {
      browser.reorderFileTo(sourceName, entry.name, pos);
    }
  });

  row.addEventListener('dragend', () => {
    row.classList.remove('is-dragging');
    clearDragOver();
  });

  const earlierBtn = commandButton({
    id: 'local.moveEarlier',
    label: fill(strings.moveEarlierItemLabel, { name: entry.name }),
    glyphMeaning: 'nav.back',
    iconOnly: true,
    rank: 'secondary',
    attributes: {
      class: 'item-reorder-btn',
      'data-reorder-focus': `earlier:${entry.name}`,
      disabled: index <= 0,
    },
    onActivate: (event) => {
      event.stopPropagation();
      browser.moveFileOrder(entry.name, -1);
    },
  });

  const laterBtn = commandButton({
    id: 'local.moveLater',
    label: fill(strings.moveLaterItemLabel, { name: entry.name }),
    glyphMeaning: 'nav.forward',
    iconOnly: true,
    rank: 'secondary',
    attributes: {
      class: 'item-reorder-btn',
      'data-reorder-focus': `later:${entry.name}`,
      disabled: index >= total - 1,
    },
    onActivate: (event) => {
      event.stopPropagation();
      browser.moveFileOrder(entry.name, 1);
    },
  });

  return element('span', { class: 'local-reorder-controls' }, [earlierBtn, laterBtn]);
}
