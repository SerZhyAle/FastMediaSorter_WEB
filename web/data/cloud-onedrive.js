import { CloudError, fetchWithAuthAndRetry } from './cloud-http.js';

// Microsoft OneDrive Graph v1.0 adapter for F120 (CLOUD-SOURCES 0.1 rules 1-7).
// Strips Authorization headers from pre-authenticated uploadUrl and 202 monitor URLs,
// chunks >= 4 MiB in 320 KiB multiples, and polls HTTP 202 copy monitor to completion.

export const ONEDRIVE_SESSION_THRESHOLD = 4 * 1024 * 1024;
export const ONEDRIVE_CHUNK_SIZE = 327680 * 12;
const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';

function mapOneDriveEntry(item, accountId, parentId, relPrefix = '') {
  const isFolder = Boolean(item.folder);
  const name = String(item.name || item.id || '');
  const path = relPrefix ? `${relPrefix}/${name}` : name;
  return {
    id: String(item.id),
    name,
    path,
    isFolder,
    size: isFolder ? 0 : Math.max(0, Number(item.size) || 0),
    lastModified: item.lastModifiedDateTime ? Date.parse(item.lastModifiedDateTime) || 0 : 0,
    mimeType: String(item.file?.mimeType || ''),
    isVirtual: false,
    virtualReason: '',
    trashed: Boolean(item.deleted),
    provider: 'onedrive',
    accountId: String(accountId || ''),
    parentIdOrPath: parentId,
  };
}

function childrenUrl(folderIdOrPath) {
  const id = String(folderIdOrPath || 'root');
  if (id === 'root' || id === '/') return `${GRAPH_BASE}/me/drive/root/children`;
  return `${GRAPH_BASE}/me/drive/items/${encodeURIComponent(id)}/children`;
}

function itemPathUrl(folderIdOrPath, name) {
  const id = String(folderIdOrPath || 'root');
  const encoded = encodeURIComponent(name);
  if (id === 'root' || id === '/') return `${GRAPH_BASE}/me/drive/root:/${encoded}`;
  return `${GRAPH_BASE}/me/drive/items/${encodeURIComponent(id)}:/${encoded}`;
}

export async function getAccountInfo(ctx, { signal = null } = {}) {
  const res = await fetchWithAuthAndRetry({
    url: `${GRAPH_BASE}/me/drive`,
    provider: 'onedrive',
    getAuthHeader: ctx.getAuthHeader,
    refreshAuth: ctx.refreshAuth,
    fetchFn: ctx.fetchFn,
    sleep: ctx.sleep,
    signal,
  });
  const data = await res.json();
  const user = data?.owner?.user || {};
  return {
    accountId: String(user.id || data?.id || 'onedrive-user'),
    displayName: String(user.displayName || user.email || data?.name || ''),
    email: String(user.email || ''),
  };
}

async function listSingleFolderPages(ctx, folderId, relPrefix, signal) {
  const entries = [];
  let nextUrl = childrenUrl(folderId);
  while (nextUrl) {
    const res = await fetchWithAuthAndRetry({
      url: nextUrl,
      provider: 'onedrive',
      getAuthHeader: ctx.getAuthHeader,
      refreshAuth: ctx.refreshAuth,
      fetchFn: ctx.fetchFn,
      sleep: ctx.sleep,
      signal,
    });
    const data = await res.json();
    for (const item of data?.value || []) {
      if (!item || item.deleted) continue;
      entries.push(mapOneDriveEntry(item, ctx.accountId, folderId, relPrefix));
    }
    nextUrl = data?.['@odata.nextLink'] || '';
  }
  return entries;
}

export async function listFolder(ctx, folderIdOrPath = 'root', { scanSubdirectories = false, signal = null } = {}) {
  const rootId = String(folderIdOrPath || 'root');
  if (!scanSubdirectories) {
    return listSingleFolderPages(ctx, rootId, '', signal);
  }
  const visited = new Set([rootId]);
  const queue = [{ id: rootId, prefix: '' }];
  const all = [];
  while (queue.length > 0) {
    const current = queue.shift();
    const children = await listSingleFolderPages(ctx, current.id, current.prefix, signal);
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

export async function checkExists(ctx, folderIdOrPath, name, { signal = null } = {}) {
  try {
    const res = await fetchWithAuthAndRetry({
      url: itemPathUrl(folderIdOrPath, name),
      provider: 'onedrive',
      getAuthHeader: ctx.getAuthHeader,
      refreshAuth: ctx.refreshAuth,
      fetchFn: ctx.fetchFn,
      sleep: ctx.sleep,
      signal,
    });
    const data = await res.json();
    if (!data || data.deleted) return null;
    return { id: String(data.id), name: String(data.name || name) };
  } catch (error) {
    if (error?.kind === 'not-found') return null;
    throw error;
  }
}

export async function downloadFile(ctx, item, { signal = null, onProgress = null } = {}) {
  const url = `${GRAPH_BASE}/me/drive/items/${encodeURIComponent(item.id)}/content`;
  const res = await fetchWithAuthAndRetry({
    url,
    provider: 'onedrive',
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

export async function uploadFile(ctx, folderIdOrPath, name, blob, {
  overwrite = false,
  sessionThreshold = ONEDRIVE_SESSION_THRESHOLD,
  chunkSize = ONEDRIVE_CHUNK_SIZE,
  signal = null,
  onProgress = null,
} = {}) {
  const conflictBehavior = overwrite ? 'replace' : 'fail';
  const basePath = itemPathUrl(folderIdOrPath, name);

  if (blob.size < sessionThreshold) {
    const url = `${basePath}:/content?@microsoft.graph.conflictBehavior=${conflictBehavior}`;
    const res = await fetchWithAuthAndRetry({
      url,
      provider: 'onedrive',
      getAuthHeader: ctx.getAuthHeader,
      refreshAuth: ctx.refreshAuth,
      fetchFn: ctx.fetchFn,
      sleep: ctx.sleep,
      signal,
      buildOptions: () => ({
        method: 'PUT',
        headers: { 'Content-Type': blob.type || 'application/octet-stream' },
        body: blob,
      }),
    });
    const data = await res.json();
    onProgress?.(blob.size, blob.size);
    return { id: String(data?.id || ''), name: String(data?.name || name), size: blob.size };
  }

  const sessionRes = await fetchWithAuthAndRetry({
    url: `${basePath}:/createUploadSession`,
    provider: 'onedrive',
    getAuthHeader: ctx.getAuthHeader,
    refreshAuth: ctx.refreshAuth,
    fetchFn: ctx.fetchFn,
    sleep: ctx.sleep,
    signal,
    options: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        item: {
          '@microsoft.graph.conflictBehavior': conflictBehavior,
          name,
        },
      }),
    },
  });
  const sessionData = await sessionRes.json();
  const uploadUrl = sessionData?.uploadUrl;
  if (!uploadUrl) {
    throw new CloudError({ kind: 'request-failed', provider: 'onedrive', safeMessage: 'OneDrive returned no upload session URL.' });
  }

  let offset = 0;
  let lastResult = null;
  while (offset < blob.size) {
    const end = Math.min(offset + chunkSize, blob.size);
    const res = await fetchWithAuthAndRetry({
      url: uploadUrl,
      provider: 'onedrive',
      stripAuthHeader: true,
      fetchFn: ctx.fetchFn,
      sleep: ctx.sleep,
      signal,
      buildOptions: () => ({
        method: 'PUT',
        headers: {
          'Content-Range': `bytes ${offset}-${end - 1}/${blob.size}`,
        },
        body: blob.slice(offset, end),
      }),
    });
    offset = end;
    onProgress?.(offset, blob.size);
    const text = await res.text();
    if (text) {
      try {
        lastResult = JSON.parse(text);
      } catch {
        lastResult = null;
      }
    }
  }
  return {
    id: String(lastResult?.id || ''),
    name: String(lastResult?.name || name),
    size: blob.size,
  };
}

function defaultPollSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function sameProviderCopy(ctx, item, destFolderId, targetName, {
  overwrite = false,
  signal = null,
  pollIntervalMs = 500,
  maxPolls = 60,
  sleep = defaultPollSleep,
} = {}) {
  const conflictBehavior = overwrite ? 'replace' : 'fail';
  const url = `${GRAPH_BASE}/me/drive/items/${encodeURIComponent(item.id)}/copy?@microsoft.graph.conflictBehavior=${conflictBehavior}`;
  const parentRef = destFolderId === 'root' || destFolderId === '/'
    ? { path: '/drive/root:' }
    : { id: destFolderId };

  const res = await fetchWithAuthAndRetry({
    url,
    provider: 'onedrive',
    getAuthHeader: ctx.getAuthHeader,
    refreshAuth: ctx.refreshAuth,
    fetchFn: ctx.fetchFn,
    sleep: ctx.sleep,
    signal,
    options: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parentReference: parentRef, name: targetName }),
    },
  });

  if (res.status !== 202) {
    const data = await res.json();
    return { id: String(data?.id || ''), name: String(data?.name || targetName) };
  }

  const monitorUrl = res.headers?.get?.('Location');
  if (!monitorUrl) {
    throw new CloudError({ kind: 'request-failed', provider: 'onedrive', safeMessage: 'OneDrive copy did not return a monitor URL.' });
  }

  for (let poll = 0; poll < maxPolls; poll += 1) {
    if (signal?.aborted) {
      throw new CloudError({ kind: 'cancelled', provider: 'onedrive', safeMessage: 'Transfer cancelled.' });
    }
    const statusRes = await fetchWithAuthAndRetry({
      url: monitorUrl,
      provider: 'onedrive',
      stripAuthHeader: true,
      fetchFn: ctx.fetchFn,
      sleep: ctx.sleep,
      signal,
    });
    const statusData = await statusRes.json();
    const state = String(statusData?.status || '').toLowerCase();
    if (state === 'completed') {
      return { id: String(statusData?.resourceId || ''), name: targetName };
    }
    if (state === 'failed' || state === 'deletefailed' || state === 'notstarted') {
      if (state === 'failed' || state === 'deletefailed') {
        throw new CloudError({ kind: 'request-failed', provider: 'onedrive', safeMessage: 'OneDrive asynchronous copy failed.' });
      }
    }
    if (poll + 1 < maxPolls) await sleep(pollIntervalMs, signal);
  }
  throw new CloudError({ kind: 'timeout', provider: 'onedrive', safeMessage: 'OneDrive copy monitor timed out.' });
}

export async function deleteItem(ctx, item, { permanent = false, signal = null } = {}) {
  if (!permanent) {
    await fetchWithAuthAndRetry({
      url: `${GRAPH_BASE}/me/drive/items/${encodeURIComponent(item.id)}`,
      provider: 'onedrive',
      getAuthHeader: ctx.getAuthHeader,
      refreshAuth: ctx.refreshAuth,
      fetchFn: ctx.fetchFn,
      sleep: ctx.sleep,
      signal,
      options: { method: 'DELETE' },
    });
    return { outcome: 'trashed' };
  }
  await fetchWithAuthAndRetry({
    url: `${GRAPH_BASE}/me/drive/items/${encodeURIComponent(item.id)}/permanentDelete`,
    provider: 'onedrive',
    getAuthHeader: ctx.getAuthHeader,
    refreshAuth: ctx.refreshAuth,
    fetchFn: ctx.fetchFn,
    sleep: ctx.sleep,
    signal,
    options: { method: 'POST' },
  });
  return { outcome: 'deleted-permanent' };
}
