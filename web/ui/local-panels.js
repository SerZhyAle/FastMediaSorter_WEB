import { saveBytes } from '../data/file-download.js';
import { log } from '../data/log.js';
import { createZip } from '../data/zip-store.js';
import { evaluateCompareSelection } from '../app/photo-compare.js';
import { describeShareTargetCapability } from '../app/sharing.js';
import { conflictModes, haloSpeeds, swipeActions, trashRetentionOptions } from '../app/local-settings.js';
import { formatEta, formatSpeed } from '../app/transfer-progress.js';
import { booleanRow, commandButton, dialogPanel, element, glyph, markUnavailable, markUnavailableGroup, topicGroup } from './components.js';

// Helper panels and pure gesture geometry for the local surface: recent folders (row 49),
// batch toolbar & rubber-band rect intersection (row 47), local options (rows 48, 50, 53, 54,
// 154), and row swipe calculation + safe delete confirmation (row 154).

export function rectsIntersect(a, b) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

export function computeSwipeState(dx, dy, threshold = 72) {
  if (Math.abs(dx) < 12 || Math.abs(dy) > Math.abs(dx) * 0.75) {
    return { direction: null, active: false, triggered: false, distance: 0 };
  }
  const direction = dx < 0 ? 'left' : 'right';
  return {
    direction,
    active: true,
    triggered: Math.abs(dx) >= threshold,
    distance: dx,
  };
}

function fill(text, values) {
  return text.replace(/\{(\w+)\}/gu, (match, name) => String(values[name] ?? match));
}

export function buildRecentPanel({ browser, strings, secureStrings = null, onNeedPick, onManagePin = null, onPinGate = null }) {
  const { recentFolders, pendingResume } = browser.state;
  const panel = element('section', {
    id: 'local-recent',
    class: 'local-recent',
    'aria-label': strings.recentFolders,
    hidden: recentFolders.length === 0,
  });
  if (recentFolders.length === 0) return panel;

  const list = element('div', { class: 'command-row recent-list' }, recentFolders.map((item, idx) => {
    const caption = item.lastFile
      ? `${item.label} (${item.lastFile})`
      : item.label;
    const isProtected = Boolean(item.pinProtected);
    const pinBadge = isProtected
      ? element('span', {
        class: 'pin-badge',
        'aria-label': secureStrings?.pinProtectedTitle ?? 'PIN',
        text: secureStrings?.pinBadgeLabel ?? 'PIN',
      })
      : null;
    const openBtn = commandButton({
      id: `local.recent.${idx}`,
      label: caption,
      glyphMeaning: isProtected ? 'status.locked' : 'content.folder',
      rank: 'secondary',
      onActivate: async () => {
        const status = await browser.reopenRecent(item);
        if (status === 'locked' || status === 'verifier-unavailable') onPinGate?.({ status, item });
        else if (status === 'needs-pick') onNeedPick?.({ kind: 'pick', item });
        else if (status === 'denied') onNeedPick?.({ kind: 'denied', item });
      },
    });
    if (pinBadge) openBtn.append(pinBadge);
    const pinBtn = onManagePin
      ? commandButton({
        id: `local.recentPin.${idx}`,
        label: secureStrings?.pinManageAction ?? 'PIN',
        glyphMeaning: isProtected ? 'status.locked' : 'status.locked--off',
        iconOnly: true,
        rank: 'secondary',
        attributes: { 'aria-label': `${item.label}: ${secureStrings?.pinManageAction ?? 'PIN'}` },
        onActivate: () => onManagePin(item),
      })
      : null;
    return element('div', { class: 'recent-entry-group', 'data-source-key': item.key }, [openBtn, pinBtn]);
  }));

  const clearBtn = commandButton({
    id: 'local.recentClear',
    label: strings.recentClear,
    rank: 'secondary',
    onActivate: () => browser.clearRecent(),
  });

  const hint = pendingResume?.label && pendingResume?.file
    ? element('p', { class: 'local-note', role: 'status', text: fill(strings.recentPickAgain, { folder: pendingResume.label, file: pendingResume.file }) })
    : null;

  panel.append(...[
    element('div', { class: 'recent-header' }, [
      element('h3', { class: 'block-heading', text: strings.recentFolders }),
      clearBtn,
    ]),
    list,
    hint,
  ].filter(Boolean));
  return panel;
}

export async function downloadFilesList(files, zipName = 'selected-files.zip') {
  if (!files || files.length === 0) return { ok: false };
  try {
    if (files.length === 1) {
      const file = files[0];
      const bytes = new Uint8Array(await file.arrayBuffer());
      saveBytes(file.name, bytes, file.type || 'application/octet-stream');
      return { ok: true, name: file.name };
    }
    const packed = [];
    for (const file of files) {
      packed.push({ name: file.name, data: new Uint8Array(await file.arrayBuffer()) });
    }
    if (packed.length === 0) return { ok: false };
    saveBytes(zipName, createZip(packed), 'application/zip');
    return { ok: true, name: zipName };
  } catch (error) {
    log.warn(`batch download failed (${error && error.name})`);
    return { ok: false };
  }
}

export function buildBatchBar({
  browser,
  sorter,
  strings,
  compareStrings = null,
  sharingStrings = null,
  slots,
  onCompareSelected = null,
  onDownloadSelected,
  onSendSelected = null,
  onBatchRename,
  onTrashSelected,
  onPermDeleteSelected,
  onZipSelected,
}) {
  const selected = browser.selectedEntries();
  const selectedFolders = browser.selectedFolderNames ? browser.selectedFolderNames() : [];
  const totalSelected = selected.length + selectedFolders.length;
  const bar = element('section', {
    id: 'local-batch',
    class: 'local-batch',
    'aria-label': strings.batchSelectedCount.replace('{n}', String(totalSelected)),
    hidden: totalSelected === 0 && !sorter.state.batch,
  });
  if (totalSelected === 0 && !sorter.state.batch) return bar;

  const slotSelect = element('select', { id: 'batch-slot', class: 'select-field', 'aria-label': strings.batchDestination }, slots.map((digit) => {
    const handle = sorter.state.slots.get(digit);
    const label = handle ? `${digit}: ${handle.name}` : `${digit}: ${strings.destinationNotSet}`;
    return element('option', { value: digit, text: label });
  }));

  let moveBtn = commandButton({
    id: 'local.batchMove',
    label: strings.batchMove,
    rank: 'primary',
    onActivate: () => {
      if (selectedFolders.length > 0 && sorter.transferFoldersTo) sorter.transferFoldersTo(selectedFolders, slotSelect.value, 'move');
      else sorter.moveEntriesTo(browser.selectedEntries(), slotSelect.value);
    },
  });
  let copyBtn = commandButton({
    id: 'local.batchCopy',
    label: strings.batchCopy,
    onActivate: () => {
      if (selectedFolders.length > 0 && sorter.transferFoldersTo) sorter.transferFoldersTo(selectedFolders, slotSelect.value, 'copy');
      else sorter.copyEntriesTo?.(browser.selectedEntries(), slotSelect.value);
    },
  });
  let renameBtn = commandButton({
    id: 'local.batchRename',
    label: strings.batchRename,
    onActivate: () => onBatchRename?.(browser.selectedEntries()),
  });
  let trashBtn = commandButton({
    id: 'local.batchTrash',
    label: strings.batchTrash,
    onActivate: () => onTrashSelected?.(browser.selectedEntries()),
  });
  let permBtn = commandButton({
    id: 'local.batchDeletePerm',
    label: strings.batchDeletePerm,
    rank: 'danger',
    onActivate: () => onPermDeleteSelected?.(browser.selectedEntries()),
  });
  const compareCheck = evaluateCompareSelection(selected, selectedFolders);
  let compareBtn = totalSelected > 0 && compareStrings ? commandButton({
    id: 'local.batchCompare',
    label: compareStrings.compareAction,
    onActivate: () => onCompareSelected?.(selected, selectedFolders),
  }) : null;
  if (compareBtn && !compareCheck.canCompare) {
    compareBtn = markUnavailable(compareBtn, compareStrings[compareCheck.reasonKey]);
  }

  const reason = sorter.unavailableReason();
  const rowControls = element('div', { class: 'command-row batch-actions' }, [
    element('span', { class: 'batch-count', text: fill(strings.batchSelectedCount, { n: totalSelected }) }),
    commandButton({ id: 'local.batchSelectAll', label: strings.batchSelectAll, onActivate: () => browser.selectAll() }),
    commandButton({ id: 'local.batchClear', label: strings.batchClear, onActivate: () => browser.clearSelection() }),
    compareBtn,
    slotSelect,
    moveBtn,
    copyBtn,
    selected.length > 0 ? renameBtn : null,
    selected.length > 0 ? trashBtn : null,
    selected.length > 0 ? permBtn : null,
    selected.length > 0 ? commandButton({ id: 'local.batchDownload', label: strings.batchDownload, onActivate: () => onDownloadSelected(browser.selectedEntries()) }) : null,
    selected.length > 0 && onSendSelected ? commandButton({ id: 'local.batchSendTo', label: sharingStrings?.sendToAction ?? strings.swipeActionSend, glyphMeaning: 'action.export', onActivate: () => onSendSelected(browser.selectedEntries()) }) : null,
    selected.length > 0 ? commandButton({ id: 'local.batchZip', label: strings.batchZip, onActivate: () => onZipSelected?.(browser.selectedEntries()) }) : null,
    sorter.state.batch?.active
      ? commandButton({ id: 'local.batchCancel', label: strings.cancel, onActivate: () => sorter.cancelBatch() })
      : null,
  ]);
  if (reason) {
    // One shared line after the row; the five neighbours keep their place (BUTTONS section 3 rule 4).
    rowControls.append(markUnavailableGroup([moveBtn, copyBtn, renameBtn, trashBtn, permBtn], strings[reason]));
  }

  let batchText = '';
  const b = sorter.state.batch;
  if (b) {
    if (b.errorKey) batchText = fill(strings[b.errorKey], { n: b.slot ?? '' });
    else if (b.active) {
      batchText = b.bytesPerSec > 0
        ? fill(strings.batchTransferSpeed, {
          done: b.done,
          total: b.total,
          folder: b.folder,
          percent: b.percent,
          speed: formatSpeed(b.bytesPerSec),
          eta: formatEta(b.etaSeconds),
        })
        : fill(strings.batchProgress, { done: b.done, total: b.total, folder: b.folder });
    } else if (b.cancelled) batchText = fill(strings.batchCancelled, { done: b.done, total: b.total });
    else {
      const doneCount = b.mode === 'copy' || b.mode === 'folder-copy' ? b.copied : b.moved;
      batchText = fill(strings.batchSummary, { moved: doneCount, total: b.total, skipped: b.skipped?.length ?? (b.total - doneCount) });
    }
  }
  const statusLine = element('p', { class: 'local-note', role: 'status', text: batchText, hidden: batchText === '' });
  const skippedLine = b && !b.active && Array.isArray(b.skipped) && b.skipped.length > 0
    ? element('p', { class: 'local-note', text: fill(strings.batchSkippedNames, { names: b.skipped.slice(0, 10).join(', ') }) })
    : null;
  const compareNotice = totalSelected > 0 && compareCheck.canCompare && compareCheck.warningKey && compareStrings
    ? element('p', { class: 'local-note', role: 'status', text: compareStrings[compareCheck.warningKey] })
    : null;

  bar.append(...[rowControls, compareNotice, statusLine, skippedLine].filter(Boolean));
  return bar;
}

export function buildLocalOptionsPanel({ browser, strings, fileHandlingInfo, shareTargetInfo = null, sharingStrings = null }) {
  const { settings, watchMode, watchReason } = browser.state;
  const fh = typeof fileHandlingInfo === 'function' ? fileHandlingInfo() : { supported: false, reason: 'no-launch-queue' };

  const overlayRow = booleanRow({
    id: 'local-opt-overlay',
    label: strings.fileInfoOverlay,
    checked: settings.infoOverlay,
    onChange: (checked) => browser.updateSettings({ infoOverlay: checked }),
  });

  const barsRow = booleanRow({
    id: 'local-opt-bars',
    label: strings.perspectiveBars,
    explanation: strings.perspectiveBarsHint,
    checked: settings.perspectiveBars,
    onChange: (checked) => browser.updateSettings({ perspectiveBars: checked }),
  });

  const haloRow = booleanRow({
    id: 'local-opt-halo',
    label: strings.perspectiveHalo,
    explanation: strings.perspectiveHaloHint,
    checked: settings.perspectiveHalo,
    onChange: (checked) => browser.updateSettings({ perspectiveHalo: checked }),
  });
  if (!settings.perspectiveBars) haloRow.querySelector('input').disabled = true;

  const animatedRow = booleanRow({
    id: 'local-opt-animated',
    label: strings.perspectiveAnimated,
    checked: settings.perspectiveAnimated,
    onChange: (checked) => browser.updateSettings({ perspectiveAnimated: checked }),
  });
  if (!settings.perspectiveBars || !settings.perspectiveHalo) animatedRow.querySelector('input').disabled = true;

  const speedLabels = { slow: strings.speedSlow, medium: strings.speedMedium, fast: strings.speedFast };
  const speedSelect = element('select', { id: 'local-opt-speed', class: 'select-field' }, haloSpeeds.map((key) => (
    element('option', { value: key, text: speedLabels[key], selected: settings.perspectiveSpeed === key })
  )));
  speedSelect.value = settings.perspectiveSpeed;
  if (!settings.perspectiveBars || !settings.perspectiveHalo || !settings.perspectiveAnimated) speedSelect.disabled = true;
  speedSelect.addEventListener('change', () => browser.updateSettings({ perspectiveSpeed: speedSelect.value }));
  const speedField = element('div', { class: 'local-field' }, [
    element('label', { for: 'local-opt-speed', text: strings.perspectiveSpeed }),
    speedSelect,
  ]);

  const watchRow = booleanRow({
    id: 'local-opt-watch',
    label: strings.watchFolder,
    checked: settings.watchEnabled,
    onChange: (checked) => browser.updateSettings({ watchEnabled: checked }),
  });
  const watchStatusText = watchMode === 'observer'
    ? strings.watchObserverActive
    : watchReason ? strings[watchReason] : '';
  const watchNote = watchStatusText ? element('p', { class: 'local-note', text: watchStatusText }) : null;
  const refreshBtn = commandButton({
    id: 'local.watchRefresh',
    label: strings.watchRefresh,
    onActivate: () => browser.refreshFolder(),
  });
  if (!browser.state.source || browser.state.source.isArchive) refreshBtn.setAttribute('aria-disabled', 'true');

  const actionLabels = {
    delete: strings.swipeActionDelete,
    send: strings.swipeActionSend,
    info: strings.swipeActionInfo,
    off: strings.swipeActionOff,
  };
  const makeSwipeSelect = (id, label, prop) => {
    const sel = element('select', { id, class: 'select-field' }, swipeActions.map((act) => (
      element('option', { value: act, text: actionLabels[act], selected: settings[prop] === act })
    )));
    sel.value = settings[prop];
    sel.addEventListener('change', () => browser.updateSettings({ [prop]: sel.value }));
    return element('div', { class: 'local-field' }, [element('label', { for: id, text: label }), sel]);
  };

  const fhStatus = element('div', { class: 'local-fh-status' });
  if (fh.supported) {
    fhStatus.append(element('p', { class: 'local-note', text: `${strings.fileHandlingTitle}: ${strings.fileHandlingSupported}` }));
  } else {
    const fhMarker = element('button', { type: 'button', class: 'command command-secondary', id: 'local-fh-capability', text: strings.fileHandlingTitle });
    fhStatus.append(fhMarker);
    markUnavailable(fhMarker, strings.fileHandlingUnsupported);
  }

  let stStatus = null;
  if (sharingStrings && typeof shareTargetInfo === 'function') {
    const cap = describeShareTargetCapability(shareTargetInfo());
    stStatus = element('div', { class: 'local-fh-status' });
    if (cap.statusKey === 'installed') {
      stStatus.append(element('p', { class: 'local-note', text: sharingStrings.incomingTargetInstalled }));
    } else if (cap.showInstallHint) {
      stStatus.append(element('p', { class: 'local-note', text: sharingStrings.incomingTargetInstallHint }));
    } else {
      const reason = cap.statusKey === 'firefox'
        ? sharingStrings.incomingTargetFirefox
        : cap.statusKey === 'safari'
          ? sharingStrings.incomingTargetSafari
          : sharingStrings.incomingTargetInsecure;
      const stMarker = element('button', { type: 'button', class: 'command command-secondary', id: 'local-st-capability', text: sharingStrings.incomingTargetLabel });
      stStatus.append(stMarker);
      markUnavailable(stMarker, reason);
    }
  }

  const destOverlayRow = booleanRow({
    id: 'local-opt-dest-overlay',
    label: strings.destOverlayToggle,
    checked: settings.destOverlay,
    onChange: (checked) => browser.updateSettings({ destOverlay: checked }),
  });

  const advanceCopyRow = booleanRow({
    id: 'local-opt-advance-copy',
    label: strings.advanceAfterCopy,
    checked: settings.advanceAfterCopy,
    onChange: (checked) => browser.updateSettings({ advanceAfterCopy: checked }),
  });

  const conflictLabels = {
    skip: strings.conflictSkip,
    rename: strings.conflictRename,
    overwrite: strings.conflictOverwrite,
  };
  const makeConflictSelect = (id, label, prop) => {
    const sel = element('select', { id, class: 'select-field' }, conflictModes.map((mode) => (
      element('option', { value: mode, text: conflictLabels[mode], selected: settings[prop] === mode })
    )));
    sel.value = settings[prop];
    sel.addEventListener('change', () => browser.updateSettings({ [prop]: sel.value }));
    return element('div', { class: 'local-field' }, [element('label', { for: id, text: label }), sel]);
  };

  const retentionSelect = element('select', { id: 'local-opt-trash-retention', class: 'select-field' }, trashRetentionOptions.map((days) => (
    element('option', {
      value: String(days),
      text: days === 0 ? strings.trashKeepForever : fill(strings.trashDaysCount, { n: days }),
      selected: settings.trashRetentionDays === days,
    })
  )));
  retentionSelect.value = String(settings.trashRetentionDays);
  retentionSelect.addEventListener('change', () => browser.updateSettings({ trashRetentionDays: Number(retentionSelect.value) }));
  const retentionField = element('div', { class: 'local-field' }, [
    element('label', { for: 'local-opt-trash-retention', text: strings.trashRetentionLabel }),
    retentionSelect,
  ]);

  const group = topicGroup({
    id: 'local-options',
    title: strings.localOptions,
    expanded: false,
    body: [
      overlayRow,
      destOverlayRow,
      advanceCopyRow,
      element('div', { class: 'local-swipe-options' }, [
        makeConflictSelect('local-opt-copy-conflict', strings.copyConflictLabel, 'copyConflict'),
        makeConflictSelect('local-opt-move-conflict', strings.moveConflictLabel, 'moveConflict'),
        retentionField,
      ]),
      barsRow,
      element('div', { class: 'local-nested-options' }, [haloRow, animatedRow, speedField]),
      watchRow,
      watchNote,
      element('div', { class: 'command-row' }, [refreshBtn]),
      element('div', { class: 'local-swipe-options' }, [
        makeSwipeSelect('local-opt-swipe-left', strings.swipeLeftLabel, 'swipeLeft'),
        makeSwipeSelect('local-opt-swipe-right', strings.swipeRightLabel, 'swipeRight'),
      ]),
      element('p', { class: 'local-note', text: strings.swipeHint }),
      fhStatus,
      stStatus,
    ],
  });
  group.id = 'local-options';
  return group;
}

export function buildConfirmDeleteDialog({ entryName, strings, onConfirm, onCancel }) {
  const cancelBtn = commandButton({
    id: 'confirm.cancel',
    label: strings.cancel,
    rank: 'secondary',
    onActivate: onCancel,
  });
  const deleteBtn = commandButton({
    id: 'confirm.delete',
    label: strings.confirmDeleteAction,
    rank: 'danger',
    onActivate: onConfirm,
  });
  return dialogPanel({
    className: 'confirm-dialog',
    role: 'alertdialog',
    ariaModal: 'true',
    ariaLabel: fill(strings.confirmDeleteTitle, { name: entryName }),
    title: fill(strings.confirmDeleteTitle, { name: entryName }),
    width: 'narrow',
    body: [element('p', { class: 'explanation', text: strings.confirmDeleteHint })],
    answers: [cancelBtn, deleteBtn],
  });
}
