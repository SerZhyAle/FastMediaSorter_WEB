import { fetchWithAuthAndRetry } from './cloud-http.js';

// Dropbox HTTP v2 adapter for F120 (CLOUD-SOURCES 0.1 rules 1-7).
// Uses browser-safe 4 MiB upload_session chunks above 150 MiB and delete_v2 recoverable trash.

export const DROPBOX_SESSION_THRESHOLD = 150 * 1024 * 1024;
export const DROPBOX_CHUNK_SIZE = 4 * 1024 * 1024;
const API_BASE = 'https://api.dropboxapi.com/2';
const CONTENT_BASE = 'https://content.dropboxapi.com/2';

export function dropboxApiArg(obj) {
  return JSON.stringify(obj).replace(/[\u007f-\uffff]/g, (ch) =>
    `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

export function normalizeDropboxFolder(folderPath) {
  const raw = String(folderPath ?? '').trim();
  if (!raw || raw === '/') return '';
  return raw.startsWith('/') ? raw.replace(/\/+$/u, '') : `/${raw.replace(/\/+$/u, '')}`;
}

export function joinDropboxPath(folderPath, name) {
  const base = normalizeDropboxFolder(folderPath);
  const cleanName = String(name ?? '').replace(/^\/+/u, '');
  return `${base}/${cleanName}`;
}

function mapDropboxEntry(entry, accountId, rootPath) {
  const isFolder = entry['.tag'] === 'folder';
  const fullPath = String(entry.path_display || entry.path_lower || '');
  const rootPrefix = rootPath ? `${rootPath.toLowerCase()}/` : '/';
  const relPath = fullPath.toLowerCase().startsWith(rootPrefix)
    ? fullPath.slice(rootPrefix.length)
    : String(entry.name || '');
  const lastSlash = fullPath.lastIndexOf('/');
  const parentPath = lastSlash > 0 ? fullPath.slice(0, lastSlash) : '/';
  return {
    id: String(entry.id || fullPath),
    name: String(entry.name || ''),
    path: relPath || String(entry.name || ''),
    fullPath,
    isFolder,
    size: isFolder ? 0 : Math.max(0, Number(entry.size) || 0),
    lastModified: entry.server_modified ? Date.parse(entry.server_modified) || 0 : 0,
    mimeType: '',
    isVirtual: false,
    virtualReason: '',
    trashed: entry['.tag'] === 'deleted',
    provider: 'dropbox',
    accountId: String(accountId || ''),
    parentIdOrPath: parentPath,
  };
}

export async function getAccountInfo(ctx, { signal = null } = {}) {
  const res = await fetchWithAuthAndRetry({
    url: `${API_BASE}/users/get_current_account`,
    provider: 'dropbox',
    getAuthHeader: ctx.getAuthHeader,
    refreshAuth: ctx.refreshAuth,
    fetchFn: ctx.fetchFn,
    sleep: ctx.sleep,
    signal,
    options: { method: 'POST' },
  });
  const data = await res.json();
  return {
    accountId: String(data?.account_id || data?.email || 'dropbox-user'),
    displayName: String(data?.name?.display_name || data?.email || ''),
    email: String(data?.email || ''),
  };
}

export async function listFolder(ctx, folderPath = '/', { scanSubdirectories = false, signal = null } = {}) {
  const normalized = normalizeDropboxFolder(folderPath);
  const res = await fetchWithAuthAndRetry({
    url: `${API_BASE}/files/list_folder`,
    provider: 'dropbox',
    getAuthHeader: ctx.getAuthHeader,
    refreshAuth: ctx.refreshAuth,
    fetchFn: ctx.fetchFn,
    sleep: ctx.sleep,
    signal,
    options: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: normalized,
        recursive: Boolean(scanSubdirectories),
        include_deleted: false,
        include_mounted_folders: true,
      }),
    },
  });

  const collected = [];
  let page = await res.json();
  const rootCanonical = (normalized || '').toLowerCase();

  const collectPage = (data) => {
    for (const entry of data?.entries || []) {
      if (!entry || entry['.tag'] === 'deleted') continue;
      const lower = String(entry.path_lower || entry.path_display || '').toLowerCase();
      if (lower === rootCanonical) continue;
      collected.push(mapDropboxEntry(entry, ctx.accountId, normalized));
    }
  };

  collectPage(page);
  while (page?.has_more && page?.cursor) {
    const nextRes = await fetchWithAuthAndRetry({
      url: `${API_BASE}/files/list_folder/continue`,
      provider: 'dropbox',
      getAuthHeader: ctx.getAuthHeader,
      refreshAuth: ctx.refreshAuth,
      fetchFn: ctx.fetchFn,
      sleep: ctx.sleep,
      signal,
      options: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cursor: page.cursor }),
      },
    });
    page = await nextRes.json();
    collectPage(page);
  }
  return collected;
}

export async function checkExists(ctx, folderPath, name, { signal = null } = {}) {
  const targetPath = joinDropboxPath(folderPath, name);
  try {
    const res = await fetchWithAuthAndRetry({
      url: `${API_BASE}/files/get_metadata`,
      provider: 'dropbox',
      getAuthHeader: ctx.getAuthHeader,
      refreshAuth: ctx.refreshAuth,
      fetchFn: ctx.fetchFn,
      sleep: ctx.sleep,
      signal,
      options: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: targetPath, include_deleted: false }),
      },
    });
    const data = await res.json();
    return { id: String(data?.id || targetPath), name: String(data?.name || name), fullPath: targetPath };
  } catch (error) {
    if (error?.kind === 'not-found') return null;
    throw error;
  }
}

export async function downloadFile(ctx, item, { signal = null, onProgress = null } = {}) {
  const pathArg = item.fullPath || item.id;
  const res = await fetchWithAuthAndRetry({
    url: `${CONTENT_BASE}/files/download`,
    provider: 'dropbox',
    getAuthHeader: ctx.getAuthHeader,
    refreshAuth: ctx.refreshAuth,
    fetchFn: ctx.fetchFn,
    sleep: ctx.sleep,
    signal,
    options: {
      method: 'POST',
      headers: { 'Dropbox-API-Arg': dropboxApiArg({ path: pathArg }) },
    },
  });
  const blob = await res.blob();
  onProgress?.(blob.size, item.size || blob.size);
  return blob;
}

export async function uploadFile(ctx, folderPath, name, blob, {
  overwrite = false,
  sessionThreshold = DROPBOX_SESSION_THRESHOLD,
  chunkSize = DROPBOX_CHUNK_SIZE,
  signal = null,
  onProgress = null,
} = {}) {
  const targetPath = joinDropboxPath(folderPath, name);
  const mode = overwrite ? 'overwrite' : 'add';

  if (blob.size <= sessionThreshold) {
    const arg = dropboxApiArg({ path: targetPath, mode, autorename: false, mute: false });
    const res = await fetchWithAuthAndRetry({
      url: `${CONTENT_BASE}/files/upload`,
      provider: 'dropbox',
      getAuthHeader: ctx.getAuthHeader,
      refreshAuth: ctx.refreshAuth,
      fetchFn: ctx.fetchFn,
      sleep: ctx.sleep,
      signal,
      buildOptions: () => ({
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Dropbox-API-Arg': arg,
        },
        body: blob,
      }),
    });
    const data = await res.json();
    onProgress?.(blob.size, blob.size);
    return { id: String(data?.id || targetPath), name: String(data?.name || name), fullPath: targetPath, size: blob.size };
  }

  let offset = 0;
  const firstEnd = Math.min(chunkSize, blob.size);
  const startRes = await fetchWithAuthAndRetry({
    url: `${CONTENT_BASE}/files/upload_session/start`,
    provider: 'dropbox',
    getAuthHeader: ctx.getAuthHeader,
    refreshAuth: ctx.refreshAuth,
    fetchFn: ctx.fetchFn,
    sleep: ctx.sleep,
    signal,
    buildOptions: () => ({
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Dropbox-API-Arg': dropboxApiArg({ close: false }),
      },
      body: blob.slice(0, firstEnd),
    }),
  });
  const startData = await startRes.json();
  const sessionId = startData?.session_id;
  offset = firstEnd;
  onProgress?.(offset, blob.size);

  while (offset < blob.size) {
    const end = Math.min(offset + chunkSize, blob.size);
    const isLast = end >= blob.size;
    if (!isLast) {
      await fetchWithAuthAndRetry({
        url: `${CONTENT_BASE}/files/upload_session/append_v2`,
        provider: 'dropbox',
        getAuthHeader: ctx.getAuthHeader,
        refreshAuth: ctx.refreshAuth,
        fetchFn: ctx.fetchFn,
        sleep: ctx.sleep,
        signal,
        buildOptions: () => ({
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Dropbox-API-Arg': dropboxApiArg({ cursor: { session_id: sessionId, offset }, close: false }),
          },
          body: blob.slice(offset, end),
        }),
      });
      offset = end;
      onProgress?.(offset, blob.size);
    } else {
      const finishRes = await fetchWithAuthAndRetry({
        url: `${CONTENT_BASE}/files/upload_session/finish`,
        provider: 'dropbox',
        getAuthHeader: ctx.getAuthHeader,
        refreshAuth: ctx.refreshAuth,
        fetchFn: ctx.fetchFn,
        sleep: ctx.sleep,
        signal,
        buildOptions: () => ({
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Dropbox-API-Arg': dropboxApiArg({
              cursor: { session_id: sessionId, offset },
              commit: { path: targetPath, mode, autorename: false, mute: false },
            }),
          },
          body: blob.slice(offset, end),
        }),
      });
      const finishData = await finishRes.json();
      offset = end;
      onProgress?.(offset, blob.size);
      return {
        id: String(finishData?.id || targetPath),
        name: String(finishData?.name || name),
        fullPath: targetPath,
        size: blob.size,
      };
    }
  }

  const finishEmptyRes = await fetchWithAuthAndRetry({
    url: `${CONTENT_BASE}/files/upload_session/finish`,
    provider: 'dropbox',
    getAuthHeader: ctx.getAuthHeader,
    refreshAuth: ctx.refreshAuth,
    fetchFn: ctx.fetchFn,
    sleep: ctx.sleep,
    signal,
    options: {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Dropbox-API-Arg': dropboxApiArg({
          cursor: { session_id: sessionId, offset },
          commit: { path: targetPath, mode, autorename: false, mute: false },
        }),
      },
      body: new Blob([]),
    },
  });
  const doneData = await finishEmptyRes.json();
  return { id: String(doneData?.id || targetPath), name: String(doneData?.name || name), fullPath: targetPath, size: blob.size };
}

export async function sameProviderCopy(ctx, item, destFolderPath, targetName, { signal = null } = {}) {
  const fromPath = item.fullPath || item.id;
  const toPath = joinDropboxPath(destFolderPath, targetName);
  const res = await fetchWithAuthAndRetry({
    url: `${API_BASE}/files/copy_v2`,
    provider: 'dropbox',
    getAuthHeader: ctx.getAuthHeader,
    refreshAuth: ctx.refreshAuth,
    fetchFn: ctx.fetchFn,
    sleep: ctx.sleep,
    signal,
    options: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from_path: fromPath, to_path: toPath, autorename: false }),
    },
  });
  const data = await res.json();
  const meta = data?.metadata || {};
  return { id: String(meta.id || toPath), name: String(meta.name || targetName), fullPath: toPath };
}

export async function deleteItem(ctx, item, { permanent = false, signal = null } = {}) {
  const pathArg = item.fullPath || item.id;
  const endpoint = permanent ? `${API_BASE}/files/permanently_delete` : `${API_BASE}/files/delete_v2`;
  await fetchWithAuthAndRetry({
    url: endpoint,
    provider: 'dropbox',
    getAuthHeader: ctx.getAuthHeader,
    refreshAuth: ctx.refreshAuth,
    fetchFn: ctx.fetchFn,
    sleep: ctx.sleep,
    signal,
    options: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: pathArg }),
    },
  });
  return { outcome: permanent ? 'deleted-permanent' : 'trashed' };
}
