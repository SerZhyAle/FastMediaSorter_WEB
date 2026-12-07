import { CloudError, fetchWithAuthAndRetry } from './cloud-http.js';

// Google Drive REST v3 adapter for F120 (CLOUD-SOURCES 0.1 rules 1-7).
// Operates strictly under drive.file + Google Picker folder/file grants.

export const GOOGLE_RESUMABLE_THRESHOLD = 5 * 1024 * 1024;
export const GOOGLE_CHUNK_SIZE = 4 * 1024 * 1024;
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const API_BASE = 'https://www.googleapis.com/drive/v3';
const UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';

export function isGoogleVirtualMime(mimeType) {
  const mime = String(mimeType || '').toLowerCase();
  return mime.startsWith('application/vnd.google-apps.') && mime !== FOLDER_MIME;
}

function escapeDriveQuery(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function mapDriveEntry(file, accountId, parentId, relPrefix = '') {
  const isFolder = file.mimeType === FOLDER_MIME;
  const virtual = isGoogleVirtualMime(file.mimeType);
  const name = String(file.name || file.id || '');
  const path = relPrefix ? `${relPrefix}/${name}` : name;
  return {
    id: String(file.id),
    name,
    path,
    isFolder,
    size: isFolder || virtual ? 0 : Math.max(0, Number(file.size) || 0),
    lastModified: file.modifiedTime ? Date.parse(file.modifiedTime) || 0 : 0,
    mimeType: String(file.mimeType || ''),
    isVirtual: virtual,
    virtualReason: virtual ? 'google-workspace-virtual' : '',
    trashed: Boolean(file.trashed),
    provider: 'google-drive',
    accountId: String(accountId || ''),
    parentIdOrPath: parentId,
  };
}

export async function getAccountInfo(ctx, { signal = null } = {}) {
  const res = await fetchWithAuthAndRetry({
    url: `${API_BASE}/about?fields=user(emailAddress,displayName,permissionId)`,
    provider: 'google-drive',
    getAuthHeader: ctx.getAuthHeader,
    refreshAuth: ctx.refreshAuth,
    fetchFn: ctx.fetchFn,
    sleep: ctx.sleep,
    signal,
  });
  const data = await res.json();
  const user = data?.user || {};
  return {
    accountId: String(user.permissionId || user.emailAddress || 'google-user'),
    displayName: String(user.displayName || user.emailAddress || ''),
    email: String(user.emailAddress || ''),
  };
}

async function listSingleFolderPageLoop(ctx, folderId, relPrefix, signal) {
  const entries = [];
  let pageToken = '';
  const query = `'${escapeDriveQuery(folderId)}' in parents and trashed = false`;

  do {
    const url = new URL(`${API_BASE}/files`);
    url.searchParams.set('q', query);
    url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,size,modifiedTime,trashed,parents)');
    url.searchParams.set('pageSize', '200');
    url.searchParams.set('supportsAllDrives', 'true');
    url.searchParams.set('includeItemsFromAllDrives', 'true');
    if (pageToken) url.searchParams.set('pageToken', pageToken);

    const res = await fetchWithAuthAndRetry({
      url: url.toString(),
      provider: 'google-drive',
      getAuthHeader: ctx.getAuthHeader,
      refreshAuth: ctx.refreshAuth,
      fetchFn: ctx.fetchFn,
      sleep: ctx.sleep,
      signal,
    });
    const data = await res.json();
    for (const file of data?.files || []) {
      if (file?.trashed) continue;
      entries.push(mapDriveEntry(file, ctx.accountId, folderId, relPrefix));
    }
    pageToken = data?.nextPageToken || '';
  } while (pageToken);

  return entries;
}

export async function listFolder(ctx, folderId, { scanSubdirectories = false, signal = null } = {}) {
  const rootId = String(folderId || 'root');
  if (!scanSubdirectories) {
    return listSingleFolderPageLoop(ctx, rootId, '', signal);
  }
  const visited = new Set([rootId]);
  const queue = [{ id: rootId, prefix: '' }];
  const all = [];
  while (queue.length > 0) {
    const current = queue.shift();
    const children = await listSingleFolderPageLoop(ctx, current.id, current.prefix, signal);
    for (const entry of children) {
      all.push(entry);
      if (entry.isFolder && !visited.has(entry.id)) {
        visited.add(entry.id);
        queue.push({ id: entry.id, prefix: entry.path });
      }
    }
  }
  return all;
}

export async function checkExists(ctx, folderId, name, { signal = null } = {}) {
  const query = `'${escapeDriveQuery(folderId)}' in parents and name = '${escapeDriveQuery(name)}' and trashed = false`;
  const url = new URL(`${API_BASE}/files`);
  url.searchParams.set('q', query);
  url.searchParams.set('fields', 'files(id,name,mimeType,size)');
  url.searchParams.set('pageSize', '2');
  url.searchParams.set('supportsAllDrives', 'true');
  url.searchParams.set('includeItemsFromAllDrives', 'true');

  const res = await fetchWithAuthAndRetry({
    url: url.toString(),
    provider: 'google-drive',
    getAuthHeader: ctx.getAuthHeader,
    refreshAuth: ctx.refreshAuth,
    fetchFn: ctx.fetchFn,
    sleep: ctx.sleep,
    signal,
  });
  const data = await res.json();
  const hit = (data?.files || []).find((file) => !file.trashed);
  return hit ? { id: String(hit.id), name: String(hit.name) } : null;
}

export async function downloadFile(ctx, item, { signal = null, onProgress = null } = {}) {
  if (item?.isVirtual || isGoogleVirtualMime(item?.mimeType)) {
    throw new CloudError({
      kind: 'unsupported-virtual',
      provider: 'google-drive',
      safeMessage: 'Google Workspace virtual documents cannot be downloaded as binary media.',
    });
  }
  const url = `${API_BASE}/files/${encodeURIComponent(item.id)}?alt=media&supportsAllDrives=true`;
  const res = await fetchWithAuthAndRetry({
    url,
    provider: 'google-drive',
    getAuthHeader: ctx.getAuthHeader,
    refreshAuth: ctx.refreshAuth,
    fetchFn: ctx.fetchFn,
    sleep: ctx.sleep,
    signal,
  });
  const blob = await res.blob();
  onProgress?.(blob.size, item.size || blob.size);
  return blob;
}

function buildMultipartBody(metadata, blob, mimeType) {
  const boundary = `fms_drive_${Date.now().toString(36)}`;
  const metaJson = JSON.stringify(metadata);
  const head = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metaJson}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`;
  const tail = `\r\n--${boundary}--`;
  return {
    contentType: `multipart/related; boundary=${boundary}`,
    body: new Blob([head, blob, tail]),
  };
}

export async function uploadFile(ctx, folderId, name, blob, {
  mimeType = blob.type || 'application/octet-stream',
  overwrite = false,
  existingId = null,
  resumableThreshold = GOOGLE_RESUMABLE_THRESHOLD,
  chunkSize = GOOGLE_CHUNK_SIZE,
  signal = null,
  onProgress = null,
} = {}) {
  const isReplace = Boolean(overwrite && existingId);
  if (blob.size <= resumableThreshold) {
    const metadata = isReplace ? { name } : { name, parents: [folderId] };
    const endpoint = isReplace
      ? `${UPLOAD_BASE}/files/${encodeURIComponent(existingId)}?uploadType=multipart&supportsAllDrives=true`
      : `${UPLOAD_BASE}/files?uploadType=multipart&supportsAllDrives=true`;
    const res = await fetchWithAuthAndRetry({
      url: endpoint,
      provider: 'google-drive',
      getAuthHeader: ctx.getAuthHeader,
      refreshAuth: ctx.refreshAuth,
      fetchFn: ctx.fetchFn,
      sleep: ctx.sleep,
      signal,
      buildOptions: () => {
        const multipart = buildMultipartBody(metadata, blob, mimeType);
        return {
          method: isReplace ? 'PATCH' : 'POST',
          headers: { 'Content-Type': multipart.contentType },
          body: multipart.body,
        };
      },
    });
    const created = await res.json();
    onProgress?.(blob.size, blob.size);
    return { id: String(created?.id || existingId || ''), name: String(created?.name || name), size: blob.size };
  }

  const initUrl = isReplace
    ? `${UPLOAD_BASE}/files/${encodeURIComponent(existingId)}?uploadType=resumable&supportsAllDrives=true`
    : `${UPLOAD_BASE}/files?uploadType=resumable&supportsAllDrives=true`;
  const metadata = isReplace ? { name } : { name, parents: [folderId] };
  const initRes = await fetchWithAuthAndRetry({
    url: initUrl,
    provider: 'google-drive',
    getAuthHeader: ctx.getAuthHeader,
    refreshAuth: ctx.refreshAuth,
    fetchFn: ctx.fetchFn,
    sleep: ctx.sleep,
    signal,
    options: {
      method: isReplace ? 'PATCH' : 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(blob.size),
      },
      body: JSON.stringify(metadata),
    },
  });

  const sessionUri = initRes.headers?.get?.('Location');
  if (!sessionUri) {
    throw new CloudError({ kind: 'request-failed', provider: 'google-drive', safeMessage: 'Google Drive returned no upload session URL.' });
  }

  let offset = 0;
  let lastResult = null;
  while (offset < blob.size) {
    const end = Math.min(offset + chunkSize, blob.size);
    const res = await fetchWithAuthAndRetry({
      url: sessionUri,
      provider: 'google-drive',
      stripAuthHeader: true,
      acceptedStatuses: [308],
      fetchFn: ctx.fetchFn,
      sleep: ctx.sleep,
      signal,
      buildOptions: () => ({
        method: 'PUT',
        headers: {
          'Content-Type': mimeType,
          'Content-Range': `bytes ${offset}-${end - 1}/${blob.size}`,
        },
        body: blob.slice(offset, end),
      }),
    });
    offset = end;
    onProgress?.(offset, blob.size);
    if (res.status !== 308) {
      lastResult = await res.json();
    }
  }
  return {
    id: String(lastResult?.id || existingId || ''),
    name: String(lastResult?.name || name),
    size: blob.size,
  };
}

export async function sameProviderCopy(ctx, item, destFolderId, targetName, { signal = null } = {}) {
  if (item?.isVirtual || isGoogleVirtualMime(item?.mimeType)) {
    throw new CloudError({
      kind: 'unsupported-virtual',
      provider: 'google-drive',
      safeMessage: 'Google Workspace virtual documents cannot be copied as binary media.',
    });
  }
  const url = `${API_BASE}/files/${encodeURIComponent(item.id)}/copy?supportsAllDrives=true`;
  const res = await fetchWithAuthAndRetry({
    url,
    provider: 'google-drive',
    getAuthHeader: ctx.getAuthHeader,
    refreshAuth: ctx.refreshAuth,
    fetchFn: ctx.fetchFn,
    sleep: ctx.sleep,
    signal,
    options: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ name: targetName, parents: [destFolderId] }),
    },
  });
  const data = await res.json();
  return { id: String(data?.id || ''), name: String(data?.name || targetName) };
}

export async function deleteItem(ctx, item, { permanent = false, signal = null } = {}) {
  const url = `${API_BASE}/files/${encodeURIComponent(item.id)}?supportsAllDrives=true`;
  if (!permanent) {
    await fetchWithAuthAndRetry({
      url,
      provider: 'google-drive',
      getAuthHeader: ctx.getAuthHeader,
      refreshAuth: ctx.refreshAuth,
      fetchFn: ctx.fetchFn,
      sleep: ctx.sleep,
      signal,
      options: {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify({ trashed: true }),
      },
    });
    return { outcome: 'trashed' };
  }
  await fetchWithAuthAndRetry({
    url,
    provider: 'google-drive',
    getAuthHeader: ctx.getAuthHeader,
    refreshAuth: ctx.refreshAuth,
    fetchFn: ctx.fetchFn,
    sleep: ctx.sleep,
    signal,
    options: { method: 'DELETE' },
  });
  return { outcome: 'deleted-permanent' };
}
