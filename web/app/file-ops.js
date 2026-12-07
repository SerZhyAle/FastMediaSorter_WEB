import { saveBytes } from '../data/file-download.js';
import { findDuplicateGroups } from '../data/file-hash.js';
import {
  createSubfolder,
  deleteFile,
  deleteFolderTree,
  ensureWritable,
  existsEntry,
  removeEmptyFolder,
  renameFile,
  transferFile,
  transferFolder,
  validateEntryName,
} from '../data/local-move.js';
import { log } from '../data/log.js';
import { createCompressedZip, extractZipWithPassword, inspectZipEntries } from '../data/zip-crypto.js';

// Local file operations (matrix rows 59, 61, 62, 63, 65, 66): single & batch rename, app trash
// with restore and auto-cleanup, 50-step undo, folder creation/undo, duplicate finder, delete by
// size, named ZIP creation and password-protected ZIP extraction.

function splitExt(name) {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return { stem: name, ext: '' };
  return { stem: name.slice(0, dot), ext: name.slice(dot + 1) };
}

export function buildBatchRenamePlan(entries, { pattern = '{name}', find = '', replace = '', startNumber = 1, existingNames = [] } = {}) {
  const occupied = new Set(existingNames);
  const selectedNames = new Set(entries.map((item) => item.name));
  const plannedTargets = new Set();
  const rows = [];

  entries.forEach((entry, idx) => {
    const oldName = entry.name;
    const { stem, ext } = splitExt(oldName);
    let nextStem = stem;
    if (find) nextStem = nextStem.split(find).join(replace ?? '');

    const seq = Number(startNumber) + idx;
    let candidate = String(pattern || '{name}')
      .replace(/\{name\}/gu, nextStem)
      .replace(/\{ext\}/gu, ext)
      .replace(/\{n(?::(\d+))?\}/gu, (_, pad) => (pad ? String(seq).padStart(Number(pad), '0') : String(seq)));
    if (ext && !String(pattern || '').includes('{ext}') && !candidate.endsWith(`.${ext}`)) {
      candidate = `${candidate}.${ext}`;
    }

    const valid = validateEntryName(candidate);
    let status = 'ok';
    if (!valid) status = 'invalid';
    else if (valid === oldName) status = 'unchanged';
    else if (plannedTargets.has(valid.toLowerCase())) status = 'clash';
    else if (occupied.has(valid) && !selectedNames.has(valid)) status = 'clash';

    if (valid) plannedTargets.add(valid.toLowerCase());
    rows.push({ entry, oldName, newName: valid || candidate, status });
  });
  return rows;
}

export function filterBySize(items, { mode = 'below', bytes = 0 } = {}) {
  const threshold = Math.max(0, Number(bytes) || 0);
  return items.filter((item) => {
    const size = Number(item.size ?? item.file?.size ?? 0);
    return mode === 'above' ? size >= threshold : size <= threshold;
  });
}

async function collectEntries(source, basePath, { recursive = false } = {}) {
  const collected = [];
  async function walk(path) {
    const raw = await source.list(path);
    for (const item of raw) {
      if (item.isFolder) {
        if (recursive) await walk([...path, item.name]);
      } else {
        collected.push({ ...item, path: [...path] });
      }
    }
  }
  await walk(basePath);
  return collected;
}

export function createFileOps({ browser, trash, undoStore, onChange }) {
  const state = {
    undoCount: 0,
    topUndoKind: null,
    trashItems: [],
    trashTotalBytes: 0,
    busy: false,
    progress: null,
    notice: null,
    duplicates: null,
    sizeScan: null,
    zipInspection: null,
  };
  let cancelled = false;
  const changed = (part = 'fileOps') => onChange(part);

  function setNotice(key, values = {}) {
    state.notice = key ? { key, values } : null;
    changed();
  }

  function isWritableSource() {
    const { source } = browser.state;
    return Boolean(source && source.writable && source.handle && !source.isArchive);
  }

  async function refreshTrashState() {
    const items = await trash.listItems();
    state.trashItems = items;
    state.trashTotalBytes = items.reduce((sum, item) => sum + Number(item.size || 0), 0);
    return items;
  }

  async function refreshUndoState() {
    const steps = await undoStore.loadSteps();
    state.undoCount = steps.length;
    state.topUndoKind = steps.length > 0 ? steps[steps.length - 1].kind : null;
    return steps;
  }

  async function recordUndo(step) {
    await undoStore.pushStep(step);
    await refreshUndoState();
    changed();
  }

  async function writeAll(writable, bytes) {
    if (typeof writable.getWriter === 'function') {
      const writer = writable.getWriter();
      await writer.write(bytes);
      await writer.close();
      return;
    }
    await writable.write(bytes);
    await writable.close();
  }

  async function writeEntryTree(targetDir, entries) {
    let written = 0;
    for (const item of entries) {
      let dir = targetDir;
      for (let i = 0; i < item.segments.length - 1; i += 1) {
        dir = await dir.getDirectoryHandle(item.segments[i], { create: true });
      }
      const handle = await dir.getFileHandle(item.name, { create: true });
      const writable = await handle.createWritable({ keepExistingData: false });
      await writeAll(writable, item.bytes);
      written += 1;
    }
    return written;
  }

  return {
    state,
    isWritableSource,
    clearNotice() {
      setNotice(null);
    },
    cancelWork() {
      if (state.busy) cancelled = true;
    },
    async init() {
      await refreshUndoState();
      await trash.cleanupExpired();
      await refreshTrashState();
      changed();
    },
    recordUndo,
    async refreshTrash() {
      await refreshTrashState();
      changed();
    },
    async runTrashCleanup() {
      const removed = await trash.cleanupExpired();
      await refreshTrashState();
      setNotice('trashCleanupDone', { count: removed });
      return removed;
    },

    async renameFileEntry(entry, newName) {
      if (!entry || !isWritableSource()) {
        setNotice('fileOpsUnavailable');
        return { outcome: 'unavailable' };
      }
      if (!await ensureWritable(browser.state.source.handle)) {
        setNotice('moveDenied', { name: entry.name });
        return { outcome: 'denied' };
      }
      const dir = await browser.state.source.directory(browser.state.path);
      const res = await renameFile({ sourceDirectory: dir, oldName: entry.name, newName });
      if (res.outcome === 'renamed') {
        let updatedFile = entry.file;
        try {
          const handle = await dir.getFileHandle(res.newName, { create: false });
          updatedFile = await handle.getFile();
        } catch (error) {
          log.warn(`renamed handle refresh failed (${error && error.name})`);
        }
        browser.applyRename(entry, res.newName, updatedFile);
        await recordUndo({
          kind: 'rename',
          summary: `rename:${res.oldName}->${res.newName}`,
          items: [{ dir, oldName: res.oldName, newName: res.newName }],
        });
        setNotice('renamedTo', { oldName: res.oldName, newName: res.newName });
      } else if (res.outcome === 'clash') {
        setNotice('renameClash', { name: newName });
      } else if (res.outcome === 'invalid') {
        setNotice('renameInvalid');
      } else if (res.outcome !== 'same') {
        setNotice('renameFailed', { name: entry.name });
      }
      return res;
    },

    async executeBatchRename(entries, rule) {
      if (!entries?.length || !isWritableSource()) {
        setNotice('fileOpsUnavailable');
        return { renamed: 0, skipped: entries?.length ?? 0 };
      }
      if (!await ensureWritable(browser.state.source.handle)) {
        setNotice('moveDenied', { name: entries[0].name });
        return { renamed: 0, skipped: entries.length };
      }
      const dir = await browser.state.source.directory(browser.state.path);
      const plan = buildBatchRenamePlan(entries, {
        ...rule,
        existingNames: browser.state.entries.map((item) => item.name),
      });
      const undoItems = [];
      let renamed = 0;
      let skipped = 0;
      for (const row of plan) {
        if (row.status !== 'ok') {
          skipped += 1;
          continue;
        }
        const res = await renameFile({ sourceDirectory: dir, oldName: row.oldName, newName: row.newName });
        if (res.outcome === 'renamed') {
          renamed += 1;
          undoItems.push({ dir, oldName: res.oldName, newName: res.newName });
        } else {
          skipped += 1;
        }
      }
      if (undoItems.length > 0) {
        await recordUndo({ kind: 'batch-rename', summary: `batch-rename:${undoItems.length}`, items: undoItems });
        await browser.refreshFolder();
      }
      setNotice('batchRenameDone', { renamed, skipped });
      return { renamed, skipped };
    },

    async createFolder(name) {
      if (!isWritableSource()) {
        setNotice('fileOpsUnavailable');
        return { outcome: 'unavailable' };
      }
      if (!await ensureWritable(browser.state.source.handle)) {
        setNotice('moveDenied', { name });
        return { outcome: 'denied' };
      }
      const parentDirectory = await browser.state.source.directory(browser.state.path);
      const res = await createSubfolder({ parentDirectory, name });
      if (res.outcome === 'created') {
        await recordUndo({
          kind: 'create-folder',
          summary: `mkdir:${res.name}`,
          items: [{ parentDir: parentDirectory, name: res.name }],
        });
        await browser.refreshFolder();
        setNotice('folderCreated', { name: res.name });
      } else if (res.outcome === 'clash') {
        setNotice('folderClash', { name: res.name });
      } else if (res.outcome === 'invalid') {
        setNotice('renameInvalid');
      } else {
        setNotice('folderCreateFailed', { name });
      }
      return res;
    },

    async trashEntries(entries) {
      if (!entries?.length || !isWritableSource()) {
        setNotice('fileOpsUnavailable');
        return { trashed: 0, failed: entries?.length ?? 0 };
      }
      if (!await ensureWritable(browser.state.source.handle)) {
        setNotice('moveDenied', { name: entries[0].name });
        return { trashed: 0, failed: entries.length };
      }
      const sourceDirectory = await browser.state.source.directory(browser.state.path);
      const retentionDays = browser.state.settings?.trashRetentionDays ?? 7;
      const undoItems = [];
      let trashed = 0;
      let failed = 0;
      for (const entry of entries) {
        const res = await trash.trashFile({
          sourceDirectory,
          name: entry.name,
          folderLabel: browser.state.source.label,
          path: browser.state.path,
          retentionDays,
        });
        if (res.outcome === 'trashed' && res.item) {
          trashed += 1;
          browser.removeFile(entry);
          undoItems.push({ trashId: res.item.id, name: res.item.name, dir: sourceDirectory });
        } else {
          failed += 1;
        }
      }
      if (undoItems.length > 0) {
        await recordUndo({ kind: 'trash-delete', summary: `trash:${undoItems.length}`, items: undoItems });
      }
      await refreshTrashState();
      setNotice('trashedDone', { count: trashed });
      return { trashed, failed };
    },

    async permanentDeleteEntries(entries) {
      if (!entries?.length || !isWritableSource()) {
        setNotice('fileOpsUnavailable');
        return { deleted: 0, failed: entries?.length ?? 0 };
      }
      if (!await ensureWritable(browser.state.source.handle)) {
        setNotice('moveDenied', { name: entries[0].name });
        return { deleted: 0, failed: entries.length };
      }
      const sourceDirectory = await browser.state.source.directory(browser.state.path);
      let deleted = 0;
      let failed = 0;
      for (const entry of entries) {
        const outcome = await deleteFile({ sourceDirectory, name: entry.name });
        if (outcome === 'deleted') {
          deleted += 1;
          browser.removeFile(entry);
        } else {
          failed += 1;
        }
      }
      setNotice('permanentDeleteDone', { count: deleted });
      return { deleted, failed };
    },

    async restoreTrashItem(id) {
      let fallbackDirectory = null;
      if (isWritableSource()) {
        try {
          fallbackDirectory = await browser.state.source.directory(browser.state.path);
        } catch (error) {
          log.warn(`fallback folder lookup failed (${error && error.name})`);
        }
      }
      const res = await trash.restoreItem(id, { fallbackDirectory, conflict: 'rename' });
      await refreshTrashState();
      if (res.outcome === 'restored') {
        if (isWritableSource()) await browser.refreshFolder();
        setNotice('trashRestored', { name: res.targetName });
      } else {
        setNotice('trashRestoreFailed');
      }
      return res;
    },

    async purgeTrashItem(id) {
      await trash.purgeItem(id);
      await refreshTrashState();
      changed();
    },

    async emptyTrash() {
      const count = await trash.emptyTrash();
      await refreshTrashState();
      setNotice('trashEmptied', { count });
      return count;
    },

    async downloadTrashItem(id) {
      const item = state.trashItems.find((row) => row.id === id);
      const bytes = await trash.readItemBytes(id);
      if (!item || !bytes) return false;
      saveBytes(item.name, bytes, 'application/octet-stream');
      return true;
    },

    async undoLast({ confirmedFolderCopyDelete = false } = {}) {
      const top = await undoStore.peekStep();
      if (!top) {
        setNotice('undoEmpty');
        return { outcome: 'empty' };
      }
      if (top.kind === 'folder-copy' && !confirmedFolderCopyDelete) {
        return { outcome: 'needs-confirm', step: top };
      }
      const step = await undoStore.popStep();
      await refreshUndoState();
      let undone = 0;

      if (step.kind === 'move') {
        for (const item of step.items) {
          if (await ensureWritable(item.destDir) && await ensureWritable(item.sourceDir)) {
            const res = await transferFile({
              sourceDirectory: item.destDir,
              name: item.destName,
              destination: item.sourceDir,
              mode: 'move',
              conflict: 'rename',
              targetName: item.sourceName,
            });
            if (res.outcome === 'moved') undone += 1;
          }
        }
      } else if (step.kind === 'copy') {
        for (const item of step.items) {
          if (await ensureWritable(item.destDir)) {
            const res = await deleteFile({ sourceDirectory: item.destDir, name: item.destName });
            if (res === 'deleted') undone += 1;
          }
        }
      } else if (step.kind === 'rename' || step.kind === 'batch-rename') {
        for (const item of [...step.items].reverse()) {
          if (await ensureWritable(item.dir)) {
            const res = await renameFile({ sourceDirectory: item.dir, oldName: item.newName, newName: item.oldName });
            if (res.outcome === 'renamed') undone += 1;
          }
        }
      } else if (step.kind === 'trash-delete') {
        for (const item of step.items) {
          if (await ensureWritable(item.dir)) {
            const res = await trash.restoreItem(item.trashId, { fallbackDirectory: item.dir, conflict: 'rename' });
            if (res.outcome === 'restored') undone += 1;
          }
        }
        await refreshTrashState();
      } else if (step.kind === 'create-folder') {
        for (const item of step.items) {
          if (await ensureWritable(item.parentDir)) {
            const res = await removeEmptyFolder({ parentDirectory: item.parentDir, name: item.name });
            if (res === 'removed') undone += 1;
          }
        }
      } else if (step.kind === 'folder-move') {
        for (const item of step.items) {
          if (await ensureWritable(item.destParent) && await ensureWritable(item.sourceParent)) {
            const res = await transferFolder({
              sourceParent: item.destParent,
              name: item.destName,
              destination: item.sourceParent,
              mode: 'move',
              conflict: 'rename',
              targetName: item.sourceName,
            });
            if (res.outcome === 'moved') undone += 1;
          }
        }
      } else if (step.kind === 'folder-copy') {
        for (const item of step.items) {
          if (await ensureWritable(item.destParent)) {
            const res = await deleteFolderTree({ parentDirectory: item.destParent, name: item.destName });
            if (res === 'deleted') undone += 1;
          }
        }
      }

      if (browser.state.source && !browser.state.source.isArchive) await browser.refreshFolder();
      setNotice(undone > 0 ? 'undoCompleted' : 'undoFailed', { count: undone });
      return { outcome: undone > 0 ? 'undone' : 'failed', undone, kind: step.kind };
    },

    async scanDuplicates({ recursive = false, includeEmpty = false } = {}) {
      if (!browser.state.source) return null;
      state.busy = true;
      cancelled = false;
      state.progress = { kind: 'duplicates', phase: 'scan', done: 0 };
      changed();
      try {
        const items = await collectEntries(browser.state.source, browser.state.path, { recursive });
        const result = await findDuplicateGroups(items, {
          includeEmpty,
          onProgress: (info) => {
            state.progress = { kind: 'duplicates', ...info };
            changed();
          },
          isCancelled: () => cancelled,
        });
        state.duplicates = result;
        return result;
      } finally {
        state.busy = false;
        state.progress = null;
        changed();
      }
    },

    async scanBySize({ mode = 'below', bytes = 0, recursive = false } = {}) {
      if (!browser.state.source) return [];
      const items = await collectEntries(browser.state.source, browser.state.path, { recursive });
      const matches = filterBySize(items, { mode, bytes });
      state.sizeScan = { mode, bytes, matches };
      changed();
      return matches;
    },

    async deleteScannedItems(items, { permanent = false } = {}) {
      if (!items?.length || !isWritableSource()) {
        setNotice('fileOpsUnavailable');
        return { count: 0 };
      }
      if (!await ensureWritable(browser.state.source.handle)) {
        setNotice('moveDenied', { name: items[0].name });
        return { count: 0 };
      }
      const retentionDays = browser.state.settings?.trashRetentionDays ?? 7;
      let count = 0;
      const undoItems = [];
      for (const item of items) {
        const dir = await browser.state.source.directory(item.path ?? browser.state.path);
        if (permanent) {
          if (await deleteFile({ sourceDirectory: dir, name: item.name }) === 'deleted') count += 1;
        } else {
          const res = await trash.trashFile({
            sourceDirectory: dir,
            name: item.name,
            folderLabel: browser.state.source.label,
            path: item.path ?? browser.state.path,
            retentionDays,
          });
          if (res.outcome === 'trashed' && res.item) {
            count += 1;
            undoItems.push({ trashId: res.item.id, name: res.item.name, dir });
          }
        }
      }
      if (undoItems.length > 0) {
        await recordUndo({ kind: 'trash-delete', summary: `trash:${undoItems.length}`, items: undoItems });
      }
      await refreshTrashState();
      await browser.refreshFolder();
      setNotice(permanent ? 'permanentDeleteDone' : 'trashedDone', { count });
      return { count };
    },

    async createZipArchive(entries, { archiveName = 'archive.zip', saveToFolder = false, compress = true } = {}) {
      if (!entries?.length) return { outcome: 'empty' };
      const cleanName = validateEntryName(archiveName) || 'archive.zip';
      const finalName = cleanName.toLowerCase().endsWith('.zip') ? cleanName : `${cleanName}.zip`;
      state.busy = true;
      cancelled = false;
      changed();
      try {
        const payloadEntries = [];
        for (const entry of entries) {
          if (cancelled) return { outcome: 'cancelled' };
          const file = await browser.ensureEntryFile(entry);
          if (!file) continue;
          payloadEntries.push({ name: entry.name, data: new Uint8Array(await file.arrayBuffer()) });
        }
        const zipBytes = await createCompressedZip(payloadEntries, {
          compress,
          onProgress: (p) => { state.progress = { kind: 'zip', ...p }; changed(); },
          isCancelled: () => cancelled,
        });
        if (!zipBytes) return { outcome: 'cancelled' };

        if (saveToFolder && isWritableSource()) {
          if (!await ensureWritable(browser.state.source.handle)) return { outcome: 'denied' };
          const dir = await browser.state.source.directory(browser.state.path);
          let targetName = finalName;
          if (await existsEntry(dir, targetName)) {
            targetName = `copy-${Date.now()}-${finalName}`;
          }
          const handle = await dir.getFileHandle(targetName, { create: true });
          const writable = await handle.createWritable({ keepExistingData: false });
          await writeAll(writable, zipBytes);
          await browser.refreshFolder();
          setNotice('zipSavedToFolder', { name: targetName });
          return { outcome: 'saved', name: targetName, bytes: zipBytes };
        }
        saveBytes(finalName, zipBytes, 'application/zip');
        setNotice('zipDownloaded', { name: finalName });
        return { outcome: 'downloaded', name: finalName, bytes: zipBytes };
      } finally {
        state.busy = false;
        state.progress = null;
        changed();
      }
    },

    async inspectZip(file) {
      const result = await inspectZipEntries(file);
      state.zipInspection = result;
      changed();
      return result;
    },

    async extractZipArchive(file, { password = '', saveToFolder = false, subfolder = '' } = {}) {
      state.busy = true;
      cancelled = false;
      changed();
      try {
        const result = await extractZipWithPassword(file, {
          password,
          onProgress: (p) => { state.progress = { kind: 'unzip', ...p }; changed(); },
          isCancelled: () => cancelled,
        });
        if (!result.ok) {
          setNotice(
            result.reason === 'needs-password' ? 'zipNeedsPassword'
              : result.reason === 'wrong-password' ? 'zipWrongPassword'
                : 'zipExtractFailed',
          );
          return result;
        }
        if (saveToFolder && isWritableSource()) {
          if (!await ensureWritable(browser.state.source.handle)) return { ok: false, reason: 'denied' };
          let targetDir = await browser.state.source.directory(browser.state.path);
          const cleanSub = validateEntryName(subfolder);
          if (cleanSub) targetDir = await targetDir.getDirectoryHandle(cleanSub, { create: true });
          const count = await writeEntryTree(targetDir, result.entries);
          await browser.refreshFolder();
          setNotice('zipExtractedFolder', { count });
          return { ok: true, count, mode: 'folder' };
        }
        for (const item of result.entries) {
          saveBytes(item.name, item.bytes, 'application/octet-stream');
        }
        setNotice('zipExtractedDownload', { count: result.entries.length });
        return { ok: true, count: result.entries.length, mode: 'download' };
      } finally {
        state.busy = false;
        state.progress = null;
        changed();
      }
    },
  };
}
