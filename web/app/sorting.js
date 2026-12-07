import { clearSlot, loadSlots, saveSlot } from '../data/destination-store.js';
import { ensureWritable, hasWriteAccess, pickDestination, scanFolderStats, transferFile, transferFolder } from '../data/local-move.js';
import { log } from '../data/log.js';
import { defaultSlotColor, slotColorCount } from './local-settings.js';
import { createTransferTracker } from './transfer-progress.js';

// Sorting into the ten destination folders (MEDIA-VIEWER section 1 rule 4, rows 56-58, 63, 64):
// move, Shift+digit copy, sequential batch move/copy, folder transfer, conflict resolution,
// progress with speed/ETA, per-destination colours, and undo recording.

const outcomeKeys = Object.freeze({
  moved: 'movedTo',
  copied: 'copiedTo',
  clash: 'moveClash',
  same: 'moveSameFolder',
  denied: 'moveDenied',
  missing: 'moveMissing',
  failed: 'moveFailed',
  copiedOnly: 'moveCopiedOnly',
  cancelled: 'transferCancelled',
});

export function createSorter({ browser, fileOps = null, onChange }) {
  const state = { slots: new Map(), panelOpen: false, busy: false, message: null, batch: null };
  let batchCancelled = false;
  const changed = (part = 'sorting') => onChange(part);

  loadSlots().then((stored) => {
    for (const [slot, handle] of stored) if (!state.slots.has(slot)) state.slots.set(slot, handle);
    changed();
  }, (error) => log.warn(`destinations could not be read (${error && error.name})`));

  function say(key, values = {}) {
    state.message = { key, values, entry: browser.current() };
    changed();
  }

  // The strings key of the line that says why moving is unavailable, or null.
  function unavailableReason() {
    if (!hasWriteAccess()) return 'sortUnavailable';
    const { source } = browser.state;
    if (source && (!source.writable || source.isArchive)) return 'sortNeedsFolder';
    return null;
  }

  function conflictFor(mode) {
    const settings = browser.state.settings ?? {};
    return mode === 'copy' ? (settings.copyConflict || 'skip') : (settings.moveConflict || 'skip');
  }

  async function transfer(entry, destination, { mode = 'move', conflict = 'skip', reserved = null, onProgress = null, isCancelled = null } = {}) {
    const { source, path } = browser.state;
    if (!await ensureWritable(source.handle) || !await ensureWritable(destination)) {
      return { outcome: 'denied', targetName: entry.name, bytes: 0 };
    }
    const sourceDirectory = await source.directory(path);
    return transferFile({
      sourceDirectory,
      name: entry.name,
      destination,
      mode,
      conflict,
      reserved,
      onProgress,
      isCancelled,
    });
  }

  function slotColor(slot) {
    const map = browser.state.settings?.slotColors;
    const raw = Number(map?.[slot]);
    return Number.isInteger(raw) && raw >= 1 && raw <= slotColorCount ? raw : defaultSlotColor(slot);
  }

  function cycleSlotColor(slot) {
    const current = slotColor(slot);
    const next = (current % slotColorCount) + 1;
    const prevMap = browser.state.settings?.slotColors ?? {};
    browser.updateSettings({ slotColors: { ...prevMap, [slot]: next } });
    changed();
    return next;
  }

  async function runSingle(slot, mode) {
    const entry = browser.current();
    if (!entry || state.busy) return;
    const reason = unavailableReason();
    if (reason) {
      say(reason);
      return;
    }
    const destination = state.slots.get(slot);
    if (!destination) {
      say('moveNotSet', { n: slot });
      return;
    }
    const values = { name: entry.name, folder: destination.name };
    state.busy = true;
    say(mode === 'copy' ? 'copying' : 'moving', values);
    let result;
    try {
      const { source, path } = browser.state;
      const sourceDirectory = await source.directory(path);
      result = await transfer(entry, destination, { mode, conflict: conflictFor(mode) });
      if (result.outcome === 'moved' || result.outcome === 'copied') {
        await fileOps?.recordUndo({
          kind: mode === 'copy' ? 'copy' : 'move',
          summary: `${mode}:${entry.name}`,
          items: [{
            sourceDir: sourceDirectory,
            sourceName: entry.name,
            destDir: destination,
            destName: result.targetName,
          }],
        });
      }
    } catch (error) {
      log.warn(`${mode} failed (${error && error.name})`);
      result = { outcome: error && error.name === 'NotAllowedError' ? 'denied' : 'failed', targetName: entry.name, bytes: 0 };
    }
    state.busy = false;
    const outcome = result.outcome;
    if (outcome === 'moved') {
      browser.removeFile(entry);
    } else if (outcome === 'copied' && browser.state.settings?.advanceAfterCopy && browser.state.files.length > 1) {
      browser.navigate('next');
    }
    say(outcomeKeys[outcome] ?? (mode === 'copy' ? 'copyFailed' : 'moveFailed'), {
      name: result.targetName || entry.name,
      folder: destination.name,
    });
  }

  async function runBatch(entries, slot, mode = 'move') {
    if (!Array.isArray(entries) || entries.length === 0 || state.busy) return null;
    const reason = unavailableReason();
    if (reason) {
      state.batch = {
        active: false, mode, total: entries.length, done: 0,
        moved: 0, copied: 0, clash: 0, same: 0, denied: 0, missing: 0, failed: 0,
        skipped: [], bytesPerSec: 0, etaSeconds: 0, percent: 0,
        cancelled: false, folder: null, errorKey: reason,
      };
      changed('batch');
      return state.batch;
    }
    const destination = state.slots.get(slot);
    if (!destination) {
      state.batch = {
        active: false, mode, total: entries.length, done: 0,
        moved: 0, copied: 0, clash: 0, same: 0, denied: 0, missing: 0, failed: 0,
        skipped: [], bytesPerSec: 0, etaSeconds: 0, percent: 0,
        cancelled: false, folder: null, errorKey: 'moveNotSet', slot,
      };
      changed('batch');
      return state.batch;
    }

    state.busy = true;
    batchCancelled = false;
    const totalBytes = entries.reduce((sum, item) => sum + Number(item.size ?? 0), 0);
    const tracker = createTransferTracker({ totalFiles: entries.length, totalBytes });
    const summary = {
      active: true,
      mode,
      total: entries.length,
      done: 0,
      moved: 0,
      copied: 0,
      clash: 0,
      same: 0,
      denied: 0,
      missing: 0,
      failed: 0,
      skipped: [],
      bytesPerSec: 0,
      etaSeconds: 0,
      percent: 0,
      cancelled: false,
      folder: destination.name,
      errorKey: null,
    };
    state.batch = summary;
    changed('batch');

    const { source, path } = browser.state;
    let sourceDirectory = null;
    try {
      sourceDirectory = await source.directory(path);
    } catch (error) {
      log.warn(`batch source directory lookup failed (${error && error.name})`);
    }
    const conflict = conflictFor(mode);
    const reserved = new Set();
    const undoItems = [];

    for (const entry of entries) {
      if (batchCancelled) {
        summary.cancelled = true;
        break;
      }
      tracker.setCurrentFile(entry.name);
      let result;
      try {
        result = await transfer(entry, destination, {
          mode,
          conflict,
          reserved,
          onProgress: (delta) => {
            tracker.addBytes(delta);
            const snap = tracker.snapshot();
            summary.bytesPerSec = snap.bytesPerSec;
            summary.etaSeconds = snap.etaSeconds;
            summary.percent = snap.percent;
            changed('batch');
          },
          isCancelled: () => batchCancelled,
        });
      } catch (error) {
        log.warn(`batch ${mode} failed (${error && error.name})`);
        result = { outcome: error && error.name === 'NotAllowedError' ? 'denied' : 'failed', targetName: entry.name };
      }
      tracker.advanceFile(entry.name);
      const snap = tracker.snapshot();
      summary.done += 1;
      summary.bytesPerSec = snap.bytesPerSec;
      summary.etaSeconds = snap.etaSeconds;
      summary.percent = snap.percent;

      const outcome = result.outcome;
      if (outcome === 'moved') {
        summary.moved += 1;
        browser.removeFile(entry);
        if (sourceDirectory) undoItems.push({ sourceDir: sourceDirectory, sourceName: entry.name, destDir: destination, destName: result.targetName });
      } else if (outcome === 'copied') {
        summary.copied += 1;
        if (sourceDirectory) undoItems.push({ sourceDir: sourceDirectory, sourceName: entry.name, destDir: destination, destName: result.targetName });
      } else if (outcome === 'cancelled') {
        summary.cancelled = true;
        break;
      } else if (outcome === 'clash') {
        summary.clash += 1;
        summary.skipped.push(entry.name);
      } else if (outcome === 'same') {
        summary.same += 1;
        summary.skipped.push(entry.name);
      } else if (outcome === 'denied') {
        summary.denied += 1;
        summary.skipped.push(entry.name);
      } else if (outcome === 'missing') {
        summary.missing += 1;
        summary.skipped.push(entry.name);
      } else {
        summary.failed += 1;
        summary.skipped.push(entry.name);
      }
      changed('batch');
    }

    if (undoItems.length > 0) {
      await fileOps?.recordUndo({
        kind: mode === 'copy' ? 'copy' : 'move',
        summary: `${mode}:${undoItems.length}`,
        items: undoItems,
      });
    }
    summary.active = false;
    state.busy = false;
    changed('batch');
    return summary;
  }

  async function transferFoldersTo(folderNames, slot, mode = 'move') {
    if (!Array.isArray(folderNames) || folderNames.length === 0 || state.busy) return null;
    const reason = unavailableReason();
    if (reason) return { outcome: reason, skipped: [], transferred: 0 };
    const destination = state.slots.get(slot);
    if (!destination) return { outcome: 'moveNotSet', slot, skipped: [], transferred: 0 };

    const { source, path } = browser.state;
    if (!await ensureWritable(source.handle) || !await ensureWritable(destination)) {
      return { outcome: 'denied', skipped: [], transferred: 0 };
    }
    const sourceParent = await source.directory(path);
    state.busy = true;
    batchCancelled = false;

    let totalFiles = 0;
    let totalBytes = 0;
    for (const name of folderNames) {
      try {
        const sub = await sourceParent.getDirectoryHandle(name, { create: false });
        const stats = await scanFolderStats(sub);
        totalFiles += stats.fileCount;
        totalBytes += stats.totalBytes;
      } catch (error) {
        log.warn(`folder stats failed (${error && error.name})`);
      }
    }
    const tracker = createTransferTracker({ totalFiles: Math.max(1, totalFiles), totalBytes });
    const summary = {
      active: true,
      mode: `folder-${mode}`,
      total: totalFiles,
      done: 0,
      moved: 0,
      copied: 0,
      clash: 0,
      same: 0,
      denied: 0,
      missing: 0,
      failed: 0,
      skipped: [],
      bytesPerSec: 0,
      etaSeconds: 0,
      percent: 0,
      cancelled: false,
      folder: destination.name,
      errorKey: null,
    };
    state.batch = summary;
    changed('batch');

    const conflict = conflictFor(mode);
    const undoFolders = [];
    for (const name of folderNames) {
      if (batchCancelled) {
        summary.cancelled = true;
        break;
      }
      const res = await transferFolder({
        sourceParent,
        name,
        destination,
        mode,
        conflict,
        onProgress: ({ deltaBytes = 0, fileDone = false, file = '' }) => {
          if (deltaBytes > 0) tracker.addBytes(deltaBytes);
          if (fileDone) {
            tracker.advanceFile(file);
            summary.done += 1;
          }
          const snap = tracker.snapshot();
          summary.bytesPerSec = snap.bytesPerSec;
          summary.etaSeconds = snap.etaSeconds;
          summary.percent = snap.percent;
          changed('batch');
        },
        isCancelled: () => batchCancelled,
      });
      if (res.skipped?.length) summary.skipped.push(...res.skipped.map((s) => `${name}/${s}`));
      if (res.outcome === 'moved') {
        summary.moved += 1;
        undoFolders.push({ sourceParent, sourceName: name, destParent: destination, destName: res.targetName });
      } else if (res.outcome === 'copied') {
        summary.copied += 1;
        undoFolders.push({ sourceParent, sourceName: name, destParent: destination, destName: res.targetName });
      } else if (res.outcome === 'unsafe-target') {
        summary.errorKey = 'folderUnsafeTarget';
      } else if (res.outcome === 'cancelled') {
        summary.cancelled = true;
        break;
      } else if (res.outcome === 'clash') {
        summary.clash += 1;
      } else {
        summary.failed += res.failed || 1;
      }
      changed('batch');
    }

    if (undoFolders.length > 0) {
      await fileOps?.recordUndo({
        kind: mode === 'copy' ? 'folder-copy' : 'folder-move',
        summary: `folder-${mode}:${undoFolders.length}`,
        items: undoFolders,
      });
      await browser.refreshFolder();
    }
    summary.active = false;
    state.busy = false;
    changed('batch');
    return summary;
  }

  return {
    state,
    unavailableReason,
    slotColor,
    cycleSlotColor,
    message() {
      const { message } = state;
      return message && message.entry === browser.current() ? message : null;
    },
    togglePanel() {
      state.panelOpen = !state.panelOpen;
      changed();
    },
    closePanel() {
      if (!state.panelOpen) return false;
      state.panelOpen = false;
      changed();
      return true;
    },
    async choose(slot) {
      if (unavailableReason() === 'sortUnavailable') return;
      try {
        const handle = await pickDestination();
        if (!handle) return;
        state.slots.set(slot, handle);
        await saveSlot(slot, handle);
        changed();
      } catch (error) {
        log.warn(`destination folder refused (${error && error.name})`);
        say('destinationNotChosen');
      }
    },
    async clear(slot) {
      state.slots.delete(slot);
      await clearSlot(slot);
      changed();
    },
    cancelBatch() {
      if (state.batch?.active) batchCancelled = true;
    },
    moveEntriesTo(entries, slot) {
      return runBatch(entries, slot, 'move');
    },
    copyEntriesTo(entries, slot) {
      return runBatch(entries, slot, 'copy');
    },
    transferFoldersTo,
    moveCurrentTo(slot) {
      return runSingle(slot, 'move');
    },
    copyCurrentTo(slot) {
      return runSingle(slot, 'copy');
    },
  };
}
