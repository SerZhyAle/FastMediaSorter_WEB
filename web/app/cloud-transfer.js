import { existsEntry, findFreeName } from '../data/local-move.js';
import { log } from '../data/log.js';
import { normalizeFolderIdOrPath } from './cloud-sources.js';

// Copy, move, upload, download, conflict resolution, and recoverable trash rules for F120
// (CLOUD-SOURCES 0.1 rules 4 & 7). Never overwrites silently by default; deletes source only after
// verified destination write.

export function isSameCloudTarget(item, destFolder) {
  if (!item || !destFolder) return false;
  if (item.provider !== destFolder.provider) return false;
  if (String(item.accountId || '') !== String(destFolder.accountId || '')) return false;
  const dstFolderNorm = normalizeFolderIdOrPath(destFolder.provider, destFolder.folderIdOrPath);
  const srcParentNorm = normalizeFolderIdOrPath(item.provider, item.parentIdOrPath);
  if (destFolder.provider === 'dropbox') {
    if (String(item.fullPath || item.id).toLowerCase() === dstFolderNorm.toLowerCase()) return true;
    return srcParentNorm.toLowerCase() === dstFolderNorm.toLowerCase();
  }
  if (String(item.id) === dstFolderNorm) return true;
  return srcParentNorm === dstFolderNorm;
}

export async function resolveTargetName({
  desiredName,
  conflict = 'skip',
  checkExists,
  findFreeNameFn = findFreeName,
}) {
  const existing = await checkExists(desiredName);
  if (!existing) {
    return { action: 'write', targetName: desiredName, overwrite: false, existingId: null };
  }
  if (conflict === 'overwrite') {
    return {
      action: 'write',
      targetName: desiredName,
      overwrite: true,
      existingId: existing.id || null,
    };
  }
  if (conflict === 'rename') {
    const free = await findFreeNameFn(desiredName, async (candidate) => Boolean(await checkExists(candidate)));
    if (!free) return { action: 'clash', targetName: desiredName };
    return { action: 'write', targetName: free, overwrite: false, existingId: null };
  }
  return { action: 'clash', targetName: desiredName };
}

async function writeBlobToLocalDirectory({ localDirHandle, targetName, blob, overwrite, signal }) {
  let created = false;
  const existedBefore = overwrite ? await existsEntry(localDirHandle, targetName).catch(() => false) : false;
  try {
    const target = await localDirHandle.getFileHandle(targetName, { create: true });
    created = !existedBefore;
    const writable = await target.createWritable({ keepExistingData: false });
    try {
      if (signal?.aborted) {
        await writable.abort();
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }
      await writable.write(blob);
      await writable.close();
    } catch (writeError) {
      await writable.abort().catch((abortErr) => log.warn(`local write abort failed (${abortErr && abortErr.name})`));
      throw writeError;
    }
    const written = await target.getFile();
    if (written.size !== blob.size) {
      throw new Error(`Size mismatch (${written.size} vs ${blob.size})`);
    }
    return written.size;
  } catch (error) {
    if (created) {
      await localDirHandle.removeEntry(targetName).catch((rmErr) => log.warn(`partial local file not removed (${rmErr && rmErr.name})`));
    }
    throw error;
  }
}

export async function copyCloudToLocal({
  adapter,
  ctx,
  item,
  localDirHandle = null,
  conflict = 'skip',
  saveBytesFn,
  signal = null,
  onProgress = null,
}) {
  if (item?.isVirtual) return { outcome: 'unsupported-virtual', targetName: item.name, bytes: 0 };
  if (item?.isFolder) return { outcome: 'unsupported-folder', targetName: item.name, bytes: 0 };

  if (!localDirHandle) {
    const blob = await adapter.downloadFile(ctx, item, { signal, onProgress });
    if (item.size > 0 && blob.size !== item.size) {
      return { outcome: 'failed', targetName: item.name, bytes: 0 };
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    saveBytesFn(item.name, bytes, blob.type || item.mimeType || 'application/octet-stream');
    return { outcome: 'downloaded', mode: 'download', targetName: item.name, bytes: bytes.byteLength };
  }

  const plan = await resolveTargetName({
    desiredName: item.name,
    conflict,
    checkExists: (name) => existsEntry(localDirHandle, name),
  });
  if (plan.action === 'clash') {
    return { outcome: 'clash', targetName: plan.targetName, bytes: 0 };
  }

  const blob = await adapter.downloadFile(ctx, item, { signal, onProgress });
  try {
    const writtenBytes = await writeBlobToLocalDirectory({
      localDirHandle,
      targetName: plan.targetName,
      blob,
      overwrite: plan.overwrite,
      signal,
    });
    return { outcome: 'copied', mode: 'directory', targetName: plan.targetName, bytes: writtenBytes };
  } catch (error) {
    if (error && (error.name === 'AbortError' || error.kind === 'cancelled')) {
      return { outcome: 'cancelled', targetName: plan.targetName, bytes: 0 };
    }
    throw error;
  }
}

export async function moveCloudToLocal({
  adapter,
  ctx,
  item,
  localDirHandle,
  conflict = 'skip',
  signal = null,
  onProgress = null,
}) {
  if (!localDirHandle) {
    return { outcome: 'unsupported-local-write', targetName: item?.name || '', bytes: 0 };
  }
  const copyRes = await copyCloudToLocal({
    adapter,
    ctx,
    item,
    localDirHandle,
    conflict,
    signal,
    onProgress,
  });
  if (copyRes.outcome !== 'copied') return copyRes;

  try {
    await adapter.deleteItem(ctx, item, { permanent: false, signal });
    return { outcome: 'moved', targetName: copyRes.targetName, bytes: copyRes.bytes };
  } catch (error) {
    log.warn(`cloud-to-local copied file but source trash failed (${error && (error.kind || error.name)})`);
    return { outcome: 'partial-copied-only', targetName: copyRes.targetName, bytes: copyRes.bytes, error };
  }
}

export async function uploadLocalToCloud({
  adapter,
  ctx,
  destFolderIdOrPath,
  file,
  conflict = 'skip',
  signal = null,
  onProgress = null,
  uploadOptions = {},
}) {
  const plan = await resolveTargetName({
    desiredName: file.name,
    conflict,
    checkExists: (name) => adapter.checkExists(ctx, destFolderIdOrPath, name, { signal }),
  });
  if (plan.action === 'clash') {
    return { outcome: 'clash', targetName: plan.targetName, bytes: 0 };
  }
  const uploaded = await adapter.uploadFile(ctx, destFolderIdOrPath, plan.targetName, file, {
    mimeType: file.type || 'application/octet-stream',
    overwrite: plan.overwrite,
    existingId: plan.existingId,
    signal,
    onProgress,
    ...uploadOptions,
  });
  return { outcome: 'uploaded', targetName: uploaded.name || plan.targetName, bytes: file.size, item: uploaded };
}

export async function transferCloudToCloud({
  srcAdapter,
  srcCtx,
  dstAdapter,
  dstCtx,
  item,
  dstFolder,
  mode = 'copy',
  conflict = 'skip',
  stageBlob = null,
  signal = null,
  onProgress = null,
  uploadOptions = {},
}) {
  if (item?.isVirtual) return { outcome: 'unsupported-virtual', targetName: item.name, bytes: 0 };
  if (item?.isFolder) return { outcome: 'unsupported-folder', targetName: item.name, bytes: 0 };
  if (isSameCloudTarget(item, dstFolder)) {
    return { outcome: 'same', targetName: item.name, bytes: 0 };
  }

  const plan = await resolveTargetName({
    desiredName: item.name,
    conflict,
    checkExists: (name) => dstAdapter.checkExists(dstCtx, dstFolder.folderIdOrPath, name, { signal }),
  });
  if (plan.action === 'clash') {
    return { outcome: 'clash', targetName: plan.targetName, bytes: 0 };
  }

  let transferredBytes = item.size || 0;
  const sameAccount = item.provider === dstFolder.provider
    && String(srcCtx.accountId || '') === String(dstCtx.accountId || '');

  if (sameAccount && typeof srcAdapter.sameProviderCopy === 'function') {
    await srcAdapter.sameProviderCopy(srcCtx, item, dstFolder.folderIdOrPath, plan.targetName, {
      overwrite: plan.overwrite,
      signal,
    });
  } else {
    let staged = null;
    try {
      const downloaded = await srcAdapter.downloadFile(srcCtx, item, { signal, onProgress });
      transferredBytes = downloaded.size;
      const uploadBlob = stageBlob ? (staged = await stageBlob.stage(downloaded)) : downloaded;
      await dstAdapter.uploadFile(dstCtx, dstFolder.folderIdOrPath, plan.targetName, uploadBlob, {
        mimeType: item.mimeType || downloaded.type || 'application/octet-stream',
        overwrite: plan.overwrite,
        existingId: plan.existingId,
        signal,
        onProgress,
        ...uploadOptions,
      });
    } finally {
      if (staged && stageBlob?.cleanup) {
        await stageBlob.cleanup(staged).catch((err) => log.warn(`staging cleanup failed (${err && err.name})`));
      }
    }
  }

  if (mode === 'move') {
    try {
      await srcAdapter.deleteItem(srcCtx, item, { permanent: false, signal });
      return { outcome: 'moved', targetName: plan.targetName, bytes: transferredBytes };
    } catch (error) {
      log.warn(`cloud move copied item but source delete failed (${error && (error.kind || error.name)})`);
      return { outcome: 'partial-copied-only', targetName: plan.targetName, bytes: transferredBytes, error };
    }
  }
  return { outcome: 'copied', targetName: plan.targetName, bytes: transferredBytes };
}

export async function deleteCloudItem({
  adapter,
  ctx,
  item,
  confirmed = false,
  permanent = false,
  permanentConfirmed = false,
  signal = null,
}) {
  if (!confirmed) return { outcome: 'unconfirmed' };
  if (permanent && !permanentConfirmed) return { outcome: 'unconfirmed-permanent' };
  return adapter.deleteItem(ctx, item, { permanent: Boolean(permanent && permanentConfirmed), signal });
}
