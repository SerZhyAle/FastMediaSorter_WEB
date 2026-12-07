import { log } from './log.js';

// Local file and folder operations through the File System Access API (MEDIA-VIEWER section 1 rule 4,
// plus copy, conflict resolution, rename, folder creation/transfer and delete). Because the API has
// no atomic exclusive-create flag on external directories, moves and renames verify destination size
// before removing the source entry; failed or cancelled writes discard any partial target and keep
// the source intact.

export function hasWriteAccess() {
  const proto = globalThis.FileSystemFileHandle?.prototype;
  return typeof globalThis.showDirectoryPicker === 'function'
    && !!proto && typeof proto.createWritable === 'function';
}

export const writeAccess = hasWriteAccess();

const maxFreeNameIndex = 9999;

// Returns null when the person cancels the picker; any other refusal is reported to the caller.
export async function pickDestination() {
  try {
    return await globalThis.showDirectoryPicker({ id: 'fms-web-destination', mode: 'readwrite' });
  } catch (error) {
    if (error && error.name === 'AbortError') {
      log.info('destination pick cancelled');
      return null;
    }
    throw error;
  }
}

// Asks for write access only when it is not already granted; the caller is inside a key press or a
// click, which is the user activation the request needs.
export async function ensureWritable(handle) {
  if (!handle) return false;
  const options = { mode: 'readwrite' };
  if (typeof handle.queryPermission !== 'function') return true;
  if (await handle.queryPermission(options) === 'granted') return true;
  if (typeof handle.requestPermission !== 'function') return false;
  return await handle.requestPermission(options) === 'granted';
}

export function validateEntryName(name) {
  if (typeof name !== 'string') return null;
  const clean = name.trim();
  if (!clean || clean === '.' || clean === '..') return null;
  if (clean.includes('/') || clean.includes('\\') || clean.includes('\0')) return null;
  for (let i = 0; i < clean.length; i += 1) {
    if (clean.charCodeAt(i) < 32) return null;
  }
  return clean;
}

export async function existsEntry(directory, name) {
  try {
    await directory.getFileHandle(name, { create: false });
    return true;
  } catch (error) {
    if (error && error.name === 'TypeMismatchError') return true;
    if (error && error.name !== 'NotFoundError') throw error;
  }
  if (typeof directory.getDirectoryHandle !== 'function') return false;
  try {
    await directory.getDirectoryHandle(name, { create: false });
    return true;
  } catch (error) {
    if (error && error.name === 'NotFoundError') return false;
    if (error && error.name === 'TypeMismatchError') return true;
    throw error;
  }
}

// Mirrors FMS_Win FreeNameRule.Find: "IMG_0001.jpg" -> "IMG_0001 (2).jpg" .. "9999".
// Splits at the last dot after index 0 so a leading dot is not treated as an extension.
export async function findFreeName(fileName, existsFn, reserved = null) {
  const dot = fileName.lastIndexOf('.');
  const base = dot > 0 ? fileName.slice(0, dot) : fileName;
  const ext = dot > 0 ? fileName.slice(dot) : '';
  for (let n = 2; n <= maxFreeNameIndex; n += 1) {
    const candidate = `${base} (${n})${ext}`;
    if (reserved && reserved.has(candidate)) continue;
    if (!await existsFn(candidate)) return candidate;
  }
  return null;
}

async function discardPartial(destination, name) {
  try {
    await destination.removeEntry(name);
  } catch (error) {
    log.warn(`partial destination file was not removed (${error && error.name})`);
  }
}

async function streamFileToTarget({ file, target, onProgress, isCancelled }) {
  const writable = await target.createWritable({ keepExistingData: false });
  const writer = typeof writable.getWriter === 'function' ? writable.getWriter() : null;
  const writeChunk = (chunk) => (writer ? writer.write(chunk) : writable.write(chunk));
  const closeWrite = () => (writer ? writer.close() : writable.close());
  const abortWrite = () => (writer ? writer.abort() : writable.abort());

  if (typeof file.stream !== 'function') {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (isCancelled?.()) {
      await abortWrite().catch((abortError) => log.warn(`write abort failed (${abortError && abortError.name})`));
      throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
    }
    try {
      await writeChunk(bytes);
      await closeWrite();
      onProgress?.(bytes.byteLength);
    } catch (error) {
      await abortWrite().catch((abortError) => log.warn(`write abort failed (${abortError && abortError.name})`));
      throw error;
    }
    return;
  }
  const reader = file.stream().getReader();
  try {
    while (true) {
      if (isCancelled?.()) {
        await reader.cancel().catch((cancelError) => log.warn(`stream cancel failed (${cancelError && cancelError.name})`));
        await abortWrite().catch((abortError) => log.warn(`write abort failed (${abortError && abortError.name})`));
        throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
      }
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        await writeChunk(value);
        onProgress?.(value.byteLength);
      }
    }
    await closeWrite();
  } catch (error) {
    await reader.cancel().catch((cancelError) => log.warn(`stream cancel failed (${cancelError && cancelError.name})`));
    await abortWrite().catch((abortError) => log.warn(`write abort failed (${abortError && abortError.name})`));
    throw error;
  }
}

export async function transferFile({
  sourceDirectory,
  name,
  destination,
  mode = 'move',
  conflict = 'skip',
  targetName = name,
  reserved = null,
  onProgress = null,
  isCancelled = null,
}) {
  if (typeof destination.isSameEntry === 'function' && await destination.isSameEntry(sourceDirectory)) {
    if (mode === 'move' || targetName === name) return { outcome: 'same', targetName, bytes: 0 };
  }
  let sourceHandle;
  try {
    sourceHandle = await sourceDirectory.getFileHandle(name, { create: false });
  } catch (error) {
    log.warn(`source file is gone (${error && error.name})`);
    return { outcome: 'missing', targetName, bytes: 0 };
  }
  let finalName = targetName;
  try {
    const clash = await existsEntry(destination, finalName);
    if (clash) {
      if (conflict === 'skip') return { outcome: 'clash', targetName: finalName, bytes: 0 };
      if (conflict === 'rename') {
        const candidate = await findFreeName(finalName, (n) => existsEntry(destination, n), reserved);
        if (!candidate) return { outcome: 'clash', targetName: finalName, bytes: 0 };
        finalName = candidate;
      }
    }
  } catch (error) {
    log.warn(`destination could not be checked (${error && error.name})`);
    return { outcome: error && error.name === 'NotAllowedError' ? 'denied' : 'failed', targetName: finalName, bytes: 0 };
  }
  if (reserved) reserved.add(finalName);

  const file = await sourceHandle.getFile();
  let created = false;
  let existedBefore = false;
  if (conflict === 'overwrite') {
    existedBefore = await existsEntry(destination, finalName).catch(() => false);
  }
  try {
    const target = await destination.getFileHandle(finalName, { create: true });
    created = !existedBefore;
    await streamFileToTarget({ file, target, onProgress, isCancelled });
    const written = await target.getFile();
    if (written.size !== file.size) throw new Error(`size ${written.size} of ${file.size}`);
  } catch (error) {
    if (created) await discardPartial(destination, finalName);
    if (error && error.name === 'AbortError') {
      return { outcome: 'cancelled', targetName: finalName, bytes: 0 };
    }
    log.warn(`file was not written to the destination (${error && (error.name || error.message)})`);
    return { outcome: error && error.name === 'NotAllowedError' ? 'denied' : 'failed', targetName: finalName, bytes: 0 };
  }
  if (mode === 'move') {
    try {
      await sourceDirectory.removeEntry(name);
    } catch (error) {
      log.warn(`source file was copied but not removed (${error && error.name})`);
      return { outcome: 'copiedOnly', targetName: finalName, bytes: file.size };
    }
    return { outcome: 'moved', targetName: finalName, bytes: file.size };
  }
  return { outcome: 'copied', targetName: finalName, bytes: file.size };
}

// Preserves the historical S0024 string return contract:
// 'moved' | 'clash' | 'same' | 'denied' | 'missing' | 'failed' | 'copiedOnly'.
export async function moveFile({ sourceDirectory, name, destination }) {
  const result = await transferFile({ sourceDirectory, name, destination, mode: 'move', conflict: 'skip' });
  return result.outcome;
}

export async function deleteFile({ sourceDirectory, name }) {
  try {
    await sourceDirectory.getFileHandle(name, { create: false });
  } catch (error) {
    if (error && error.name === 'NotFoundError') return 'missing';
    log.warn(`file check before delete failed (${error && error.name})`);
    return error && error.name === 'NotAllowedError' ? 'denied' : 'failed';
  }
  try {
    await sourceDirectory.removeEntry(name);
    return 'deleted';
  } catch (error) {
    log.warn(`file could not be deleted (${error && error.name})`);
    return error && error.name === 'NotAllowedError' ? 'denied' : 'failed';
  }
}

export async function renameFile({ sourceDirectory, oldName, newName }) {
  const clean = validateEntryName(newName);
  if (!clean) return { outcome: 'invalid', oldName, newName };
  if (clean === oldName) return { outcome: 'same', oldName, newName: clean };
  let sourceHandle;
  try {
    sourceHandle = await sourceDirectory.getFileHandle(oldName, { create: false });
  } catch (error) {
    if (error && error.name === 'NotFoundError') return { outcome: 'missing', oldName, newName: clean };
    log.warn(`rename source check failed (${error && error.name})`);
    return { outcome: error && error.name === 'NotAllowedError' ? 'denied' : 'failed', oldName, newName: clean };
  }
  const caseOnly = clean.toLowerCase() === oldName.toLowerCase();
  if (!caseOnly) {
    try {
      if (await existsEntry(sourceDirectory, clean)) return { outcome: 'clash', oldName, newName: clean };
    } catch (error) {
      log.warn(`rename collision check failed (${error && error.name})`);
      return { outcome: error && error.name === 'NotAllowedError' ? 'denied' : 'failed', oldName, newName: clean };
    }
  }
  if (typeof sourceHandle.move === 'function') {
    try {
      await sourceHandle.move(clean);
      return { outcome: 'renamed', oldName, newName: clean };
    } catch (error) {
      log.info(`native handle move fell back to copy+remove (${error && error.name})`);
    }
  }
  if (caseOnly) {
    // Case-only fallback via a temporary name on case-insensitive filesystems.
    const tempName = await findFreeName(`${clean}.tmp-rename`, (n) => existsEntry(sourceDirectory, n));
    if (!tempName) return { outcome: 'failed', oldName, newName: clean };
    const step1 = await transferFile({ sourceDirectory, name: oldName, destination: sourceDirectory, mode: 'move', conflict: 'skip', targetName: tempName });
    if (step1.outcome !== 'moved') return { outcome: step1.outcome, oldName, newName: clean };
    const step2 = await transferFile({ sourceDirectory, name: tempName, destination: sourceDirectory, mode: 'move', conflict: 'skip', targetName: clean });
    if (step2.outcome !== 'moved') return { outcome: step2.outcome, oldName, newName: clean };
    return { outcome: 'renamed', oldName, newName: clean };
  }
  const copied = await transferFile({ sourceDirectory, name: oldName, destination: sourceDirectory, mode: 'move', conflict: 'skip', targetName: clean });
  if (copied.outcome !== 'moved') return { outcome: copied.outcome, oldName, newName: clean };
  return { outcome: 'renamed', oldName, newName: clean };
}

export async function createSubfolder({ parentDirectory, name }) {
  const clean = validateEntryName(name);
  if (!clean) return { outcome: 'invalid', name, handle: null };
  try {
    if (await existsEntry(parentDirectory, clean)) return { outcome: 'clash', name: clean, handle: null };
    const handle = await parentDirectory.getDirectoryHandle(clean, { create: true });
    return { outcome: 'created', name: clean, handle };
  } catch (error) {
    log.warn(`subfolder creation failed (${error && error.name})`);
    return { outcome: error && error.name === 'NotAllowedError' ? 'denied' : 'failed', name: clean, handle: null };
  }
}

export async function removeEmptyFolder({ parentDirectory, name }) {
  let dir;
  try {
    dir = await parentDirectory.getDirectoryHandle(name, { create: false });
  } catch (error) {
    if (error && error.name === 'NotFoundError') return 'missing';
    log.warn(`folder lookup failed (${error && error.name})`);
    return error && error.name === 'NotAllowedError' ? 'denied' : 'failed';
  }
  try {
    for await (const child of dir.values()) {
      if (child) return 'not-empty';
    }
    await parentDirectory.removeEntry(name, { recursive: false });
    return 'removed';
  } catch (error) {
    log.warn(`empty folder removal failed (${error && error.name})`);
    return error && error.name === 'NotAllowedError' ? 'denied' : 'failed';
  }
}

export async function isSameOrDescendant(sourceFolder, targetDir) {
  if (!sourceFolder || !targetDir) return false;
  if (typeof sourceFolder.isSameEntry === 'function' && await sourceFolder.isSameEntry(targetDir)) return true;
  if (typeof sourceFolder.resolve === 'function') {
    const resolved = await sourceFolder.resolve(targetDir);
    if (Array.isArray(resolved)) return true;
  }
  return false;
}

export async function scanFolderStats(dirHandle) {
  let fileCount = 0;
  let totalBytes = 0;
  async function walk(dir) {
    for await (const child of dir.values()) {
      if (child.kind === 'directory') {
        await walk(child);
      } else {
        const file = await child.getFile();
        fileCount += 1;
        totalBytes += file.size;
      }
    }
  }
  await walk(dirHandle);
  return { fileCount, totalBytes };
}

export async function transferFolder({
  sourceParent,
  name,
  destination,
  mode = 'move',
  conflict = 'skip',
  targetName = name,
  onProgress = null,
  isCancelled = null,
}) {
  if (typeof destination.isSameEntry === 'function' && await destination.isSameEntry(sourceParent) && targetName === name) {
    return { outcome: 'same', targetName, copied: 0, skipped: [], failed: 0, bytes: 0, cancelled: false };
  }
  let sourceFolder;
  try {
    sourceFolder = await sourceParent.getDirectoryHandle(name, { create: false });
  } catch (error) {
    log.warn(`source folder is gone (${error && error.name})`);
    return { outcome: 'missing', targetName, copied: 0, skipped: [], failed: 0, bytes: 0, cancelled: false };
  }
  if (await isSameOrDescendant(sourceFolder, destination)) {
    return { outcome: 'unsafe-target', targetName, copied: 0, skipped: [], failed: 0, bytes: 0, cancelled: false };
  }

  let finalFolderName = targetName;
  try {
    if (await existsEntry(destination, finalFolderName)) {
      if (conflict === 'rename') {
        const candidate = await findFreeName(finalFolderName, (n) => existsEntry(destination, n));
        if (!candidate) {
          return { outcome: 'clash', targetName: finalFolderName, copied: 0, skipped: [name], failed: 0, bytes: 0, cancelled: false };
        }
        finalFolderName = candidate;
      } else if (conflict === 'skip') {
        return { outcome: 'clash', targetName: finalFolderName, copied: 0, skipped: [name], failed: 0, bytes: 0, cancelled: false };
      }
    }
  } catch (error) {
    log.warn(`destination folder check failed (${error && error.name})`);
    return { outcome: error && error.name === 'NotAllowedError' ? 'denied' : 'failed', targetName: finalFolderName, copied: 0, skipped: [], failed: 1, bytes: 0, cancelled: false };
  }

  let targetRoot;
  try {
    targetRoot = await destination.getDirectoryHandle(finalFolderName, { create: true });
  } catch (error) {
    log.warn(`destination folder create failed (${error && error.name})`);
    return { outcome: error && error.name === 'NotAllowedError' ? 'denied' : 'failed', targetName: finalFolderName, copied: 0, skipped: [], failed: 1, bytes: 0, cancelled: false };
  }

  const skipped = [];
  let copied = 0;
  let failed = 0;
  let bytes = 0;
  let cancelled = false;

  async function walkCopy(srcDir, dstDir, relPrefix) {
    for await (const child of srcDir.values()) {
      if (isCancelled?.()) {
        cancelled = true;
        return;
      }
      const relPath = relPrefix ? `${relPrefix}/${child.name}` : child.name;
      if (child.kind === 'directory') {
        let nextDst;
        try {
          nextDst = await dstDir.getDirectoryHandle(child.name, { create: true });
        } catch (error) {
          log.warn(`subfolder create failed (${error && error.name})`);
          failed += 1;
          continue;
        }
        await walkCopy(child, nextDst, relPath);
        if (cancelled) return;
      } else {
        const res = await transferFile({
          sourceDirectory: srcDir,
          name: child.name,
          destination: dstDir,
          mode: 'copy',
          conflict,
          onProgress: (delta) => onProgress?.({ file: relPath, deltaBytes: delta }),
          isCancelled,
        });
        if (res.outcome === 'copied') {
          copied += 1;
          bytes += res.bytes;
          onProgress?.({ file: relPath, deltaBytes: 0, fileDone: true });
        } else if (res.outcome === 'clash') {
          skipped.push(relPath);
          onProgress?.({ file: relPath, deltaBytes: 0, fileDone: true });
        } else if (res.outcome === 'cancelled') {
          cancelled = true;
          return;
        } else {
          failed += 1;
          onProgress?.({ file: relPath, deltaBytes: 0, fileDone: true });
        }
      }
    }
  }

  await walkCopy(sourceFolder, targetRoot, '');
  if (cancelled) {
    return { outcome: 'cancelled', targetName: finalFolderName, copied, skipped, failed, bytes, cancelled: true };
  }
  if (mode === 'move') {
    if (failed > 0 || skipped.length > 0) {
      return { outcome: 'partial', targetName: finalFolderName, copied, skipped, failed, bytes, cancelled: false };
    }
    try {
      await sourceParent.removeEntry(name, { recursive: true });
    } catch (error) {
      log.warn(`source folder copied but not removed (${error && error.name})`);
      return { outcome: 'copiedOnly', targetName: finalFolderName, copied, skipped, failed, bytes, cancelled: false };
    }
    return { outcome: 'moved', targetName: finalFolderName, copied, skipped, failed, bytes, cancelled: false };
  }
  return {
    outcome: failed > 0 ? 'partial' : 'copied',
    targetName: finalFolderName,
    copied,
    skipped,
    failed,
    bytes,
    cancelled: false,
  };
}

export async function deleteFolderTree({ parentDirectory, name }) {
  try {
    await parentDirectory.removeEntry(name, { recursive: true });
    return 'deleted';
  } catch (error) {
    if (error && error.name === 'NotFoundError') return 'missing';
    log.warn(`folder delete failed (${error && error.name})`);
    return error && error.name === 'NotAllowedError' ? 'denied' : 'failed';
  }
}
