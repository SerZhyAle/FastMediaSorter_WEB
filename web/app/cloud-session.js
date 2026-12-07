import * as cloudAuth from '../data/cloud-auth.js';
import * as dropboxAdapter from '../data/cloud-dropbox.js';
import * as googleAdapter from '../data/cloud-google.js';
import { CloudError } from '../data/cloud-http.js';
import * as onedriveAdapter from '../data/cloud-onedrive.js';
import { log } from '../data/log.js';
import {
  CLOUD_PROVIDERS,
  clearHostCloudConfig,
  loadHostCloudConfig,
  resolveProviderConfig,
  saveHostCloudConfig,
} from './cloud-config.js';
import {
  addSavedCloudSource,
  arrangeCloudEntries,
  loadSavedCloudSources,
  normalizeFolderIdOrPath,
  prepareCloudEntries,
  removeSavedCloudSource,
  saveCloudSources,
  updateSavedCloudSource,
} from './cloud-sources.js';
import {
  copyCloudToLocal,
  deleteCloudItem,
  moveCloudToLocal,
  transferCloudToCloud,
  uploadLocalToCloud,
} from './cloud-transfer.js';

// Foreground cloud storage session for F120 (CLOUD-SOURCES 0.1 rules 1-7).
// Keeps OAuth access credentials in memory by default (optional opt-in tab sessionStorage only),
// never writes tokens to localStorage, and distinguishes errors/cancellations from empty folders.

const SESSION_AUTH_KEY = 'fms-web.cloud-tab-auth';

const DEFAULT_ADAPTERS = Object.freeze({
  'google-drive': googleAdapter,
  dropbox: dropboxAdapter,
  onedrive: onedriveAdapter,
});

function createTransientOpfsStager(nav = globalThis.navigator) {
  return {
    async stage(blob) {
      if (!nav?.storage?.getDirectory) return blob;
      try {
        const root = await nav.storage.getDirectory();
        const dir = await root.getDirectoryHandle('fms-cloud-staging', { create: true });
        const name = `stage-${Date.now()}-${Math.random().toString(36).slice(2)}.bin`;
        const handle = await dir.getFileHandle(name, { create: true });
        const writable = await handle.createWritable({ keepExistingData: false });
        await writable.write(blob);
        await writable.close();
        const stagedFile = await handle.getFile();
        stagedFile._opfsCleanup = () => dir.removeEntry(name);
        return stagedFile;
      } catch (error) {
        log.info(`OPFS staging fell back to memory blob (${error && error.name})`);
        return blob;
      }
    },
    async cleanup(staged) {
      if (staged && typeof staged._opfsCleanup === 'function') {
        await staged._opfsCleanup();
      }
    },
  };
}

function emptyProviderStates() {
  return {
    'google-drive': { status: 'Idle', accountId: '', accountLabel: '', errorKind: '', errorMessage: '' },
    dropbox: { status: 'Idle', accountId: '', accountLabel: '', errorKind: '', errorMessage: '' },
    onedrive: { status: 'Idle', accountId: '', accountLabel: '', errorKind: '', errorMessage: '' },
  };
}

export function createCloudSession({
  origin = globalThis.location?.origin || '',
  doc = globalThis.document,
  win = globalThis.window,
  fetchFn = globalThis.fetch,
  cryptoApi = globalThis.crypto,
  sessionStore = null,
  readLocal = undefined,
  writeLocal = undefined,
  removeLocal = undefined,
  adapters = DEFAULT_ADAPTERS,
  authApi = cloudAuth,
  saveBytesFn = null,
  pickLocalDestination = null,
  hasLocalWriteAccess = () => false,
  onOpenFile = null,
  onChange = () => {},
  getLocale = () => 'en',
} = {}) {
  const getSessionStorage = () => {
    if (sessionStore !== null) return sessionStore;
    try {
      return win?.sessionStorage ?? null;
    } catch {
      return null;
    }
  };

  let hostConfig = loadHostCloudConfig({ doc, readFn: readLocal });
  let savedSources = loadSavedCloudSources(readLocal);
  let sessionStorageOptIn = false;
  const memoryTokens = new Map();
  const providerStates = emptyProviderStates();

  let activeSourceId = null;
  let currentFolder = null;
  let folderStack = [];
  let rawEntries = [];
  let preparedEntries = [];
  let loading = false;
  let browseError = null;
  let statusNotice = null;
  let sortKey = 'name';
  let descending = false;
  let filterText = '';
  let kinds = ['image', 'video', 'audio', 'other'];
  let showHidden = false;
  let activeTransfer = null;
  let transferAbort = null;
  let pendingDelete = null;
  let pendingConflict = null;
  let configJsonLoaded = false;

  const stager = createTransientOpfsStager(win?.navigator);

  function persistSessionTokens() {
    const store = getSessionStorage();
    if (!store) return;
    if (!sessionStorageOptIn) {
      store.removeItem(SESSION_AUTH_KEY);
      return;
    }
    const payload = {};
    for (const [provider, cred] of memoryTokens.entries()) {
      if (cred?.accessToken) {
        payload[provider] = {
          accessToken: cred.accessToken,
          expiresAt: cred.expiresAt || 0,
          accountId: cred.accountId || '',
          accountLabel: cred.accountLabel || '',
        };
      }
    }
    try {
      store.setItem(SESSION_AUTH_KEY, JSON.stringify(payload));
    } catch (error) {
      log.warn(`tab session storage write failed (${error && error.name})`);
    }
  }

  function restoreSessionTokensIfOptedIn() {
    const store = getSessionStorage();
    if (!store || !sessionStorageOptIn) return;
    try {
      const raw = store.getItem(SESSION_AUTH_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      for (const provider of CLOUD_PROVIDERS) {
        const row = parsed?.[provider];
        if (row?.accessToken && (!row.expiresAt || row.expiresAt > Date.now())) {
          memoryTokens.set(provider, row);
          providerStates[provider] = {
            status: 'Authenticated',
            accountId: row.accountId || '',
            accountLabel: row.accountLabel || '',
            errorKind: '',
            errorMessage: '',
          };
        }
      }
    } catch (error) {
      log.warn(`tab session restore skipped (${error && error.name})`);
    }
  }

  function emit() {
    onChange();
  }

  function providerConfigs() {
    const map = {};
    for (const provider of CLOUD_PROVIDERS) {
      map[provider] = resolveProviderConfig({ provider, origin, hostConfig });
    }
    return map;
  }

  function makeContext(provider) {
    const cred = memoryTokens.get(provider);
    return {
      provider,
      accountId: cred?.accountId || '',
      fetchFn,
      getAuthHeader: async () => {
        const latest = memoryTokens.get(provider);
        return latest?.accessToken ? `Bearer ${latest.accessToken}` : '';
      },
      refreshAuth: async () => {
        if (provider !== 'google-drive') return { ok: false };
        const cfg = resolveProviderConfig({ provider, origin, hostConfig });
        if (!cfg.enabled) return { ok: false };
        try {
          const res = await authApi.requestGoogleAccess({
            clientId: cfg.clientId,
            prompt: '',
            win,
            doc,
          });
          if (res?.cancelled || !res?.accessToken) return { ok: false };
          const prev = memoryTokens.get(provider) || {};
          memoryTokens.set(provider, { ...prev, accessToken: res.accessToken, expiresAt: res.expiresAt });
          persistSessionTokens();
          return { ok: true };
        } catch {
          return { ok: false };
        }
      },
    };
  }

  function recomputePrepared() {
    preparedEntries = prepareCloudEntries(rawEntries, { showHidden });
  }

  function handleActionError(provider, error) {
    if (error instanceof CloudError) {
      if (error.kind === 'cancelled') {
        statusNotice = { kind: 'info', code: 'cancelled', message: error.safeMessage };
        return;
      }
      if (error.kind === 'reauth-required') {
        memoryTokens.delete(provider);
        persistSessionTokens();
        providerStates[provider] = {
          ...providerStates[provider],
          status: 'AuthFailed',
          errorKind: 'reauth-required',
          errorMessage: error.safeMessage,
        };
      }
      browseError = { kind: error.kind, status: error.status, provider, message: error.safeMessage };
      return;
    }
    browseError = { kind: 'network', status: 0, provider, message: error?.message || 'Cloud operation failed.' };
  }

  async function loadOptionalHostJson() {
    if (configJsonLoaded || !String(origin).startsWith('https://') || typeof fetchFn !== 'function') return;
    configJsonLoaded = true;
    try {
      const res = await fetchFn(`${origin}/cloud-config.json`, { cache: 'no-store' });
      if (!res.ok) return;
      const json = await res.json();
      if (json && typeof json === 'object') {
        const current = loadHostCloudConfig({ doc, readFn: readLocal });
        const merged = {
          'google-drive': {
            clientId: current['google-drive'].clientId || json['google-drive']?.clientId || '',
            apiKey: current['google-drive'].apiKey || json['google-drive']?.apiKey || '',
            appId: current['google-drive'].appId || json['google-drive']?.appId || '',
          },
          dropbox: { clientId: current.dropbox.clientId || json.dropbox?.clientId || '' },
          onedrive: { clientId: current.onedrive.clientId || json.onedrive?.clientId || '' },
        };
        hostConfig = merged;
        emit();
      }
    } catch (error) {
      log.info(`optional host cloud-config.json skipped (${error && error.name})`);
    }
  }

  async function connect(provider) {
    const cfg = resolveProviderConfig({ provider, origin, hostConfig });
    if (!cfg.enabled) return { ok: false, reason: cfg.reasonKey };

    const priorState = { ...providerStates[provider] };
    providerStates[provider] = { ...priorState, status: 'Authenticating', errorKind: '', errorMessage: '' };
    statusNotice = null;
    emit();

    try {
      let authRes;
      if (provider === 'google-drive') {
        authRes = await authApi.requestGoogleAccess({
          clientId: cfg.clientId,
          prompt: 'select_account',
          win,
          doc,
        });
      } else {
        authRes = await authApi.runPkcePopupAuth({
          provider,
          clientId: cfg.clientId,
          redirectUri: cfg.redirectUri,
          win,
          cryptoApi,
          fetchFn,
        });
      }

      if (authRes?.cancelled) {
        providerStates[provider] = priorState;
        emit();
        return { ok: false, cancelled: true };
      }

      memoryTokens.set(provider, {
        accessToken: authRes.accessToken,
        expiresAt: authRes.expiresAt,
        accountId: authRes.accountId || '',
        accountLabel: '',
      });

      const ctx = makeContext(provider);
      const info = await adapters[provider].getAccountInfo(ctx);
      const accountId = info.accountId || authRes.accountId || `${provider}-user`;
      const accountLabel = info.displayName || info.email || accountId;

      memoryTokens.set(provider, {
        accessToken: authRes.accessToken,
        expiresAt: authRes.expiresAt,
        accountId,
        accountLabel,
      });
      persistSessionTokens();

      providerStates[provider] = {
        status: 'Authenticated',
        accountId,
        accountLabel,
        errorKind: '',
        errorMessage: '',
      };

      if (provider === 'dropbox' || provider === 'onedrive') {
        const rootFolder = provider === 'dropbox' ? '/' : 'root';
        const rootLabel = provider === 'dropbox' ? 'Dropbox' : 'OneDrive';
        const added = addSavedCloudSource(savedSources, {
          provider,
          accountId,
          accountLabel,
          folderIdOrPath: rootFolder,
          label: rootLabel,
          isDestination: true,
          scanSubdirectories: false,
        });
        if (added.ok) {
          savedSources = saveCloudSources(added.sources, writeLocal);
        }
        const target = savedSources.find(
          (item) => item.provider === provider && item.accountId === accountId && item.folderIdOrPath === rootFolder,
        );
        if (target && !currentFolder) {
          await openSource(target.id);
          return { ok: true };
        }
      }
      emit();
      return { ok: true };
    } catch (error) {
      memoryTokens.delete(provider);
      persistSessionTokens();
      const kind = error instanceof CloudError ? error.kind : 'auth-failed';
      const msg = error instanceof CloudError ? error.safeMessage : 'Authorization failed.';
      providerStates[provider] = {
        status: 'AuthFailed',
        accountId: '',
        accountLabel: '',
        errorKind: kind,
        errorMessage: msg,
      };
      emit();
      return { ok: false, error: msg };
    }
  }

  async function pickGoogleFolder() {
    const cfg = resolveProviderConfig({ provider: 'google-drive', origin, hostConfig });
    if (!cfg.enabled) return { ok: false, reason: cfg.reasonKey };
    let cred = memoryTokens.get('google-drive');
    if (!cred?.accessToken) {
      const conn = await connect('google-drive');
      if (!conn.ok) return conn;
      cred = memoryTokens.get('google-drive');
    }
    try {
      const picked = await authApi.openGoogleDrivePicker({
        apiKey: cfg.apiKey,
        appId: cfg.appId,
        accessToken: cred.accessToken,
        win,
        doc,
      });
      if (picked?.cancelled) return { ok: false, cancelled: true };

      const added = addSavedCloudSource(savedSources, {
        provider: 'google-drive',
        accountId: cred.accountId,
        accountLabel: cred.accountLabel,
        folderIdOrPath: picked.folderId,
        label: picked.name || picked.folderId,
        isDestination: true,
        scanSubdirectories: false,
      });
      if (added.ok) {
        savedSources = saveCloudSources(added.sources, writeLocal);
        await openSource(added.source.id);
      } else if (added.reason === 'duplicate') {
        const existing = savedSources.find(
          (s) => s.provider === 'google-drive' && s.accountId === cred.accountId && s.folderIdOrPath === picked.folderId,
        );
        statusNotice = { kind: 'info', code: 'duplicate-source', message: 'This cloud folder is already in saved sources.' };
        if (existing) await openSource(existing.id);
      }
      emit();
      return { ok: true };
    } catch (error) {
      handleActionError('google-drive', error);
      emit();
      return { ok: false };
    }
  }

  async function signOut(provider) {
    const cred = memoryTokens.get(provider);
    memoryTokens.delete(provider);
    persistSessionTokens();
    providerStates[provider] = { status: 'Idle', accountId: '', accountLabel: '', errorKind: '', errorMessage: '' };
    if (currentFolder?.provider === provider) {
      activeSourceId = null;
      currentFolder = null;
      folderStack = [];
      rawEntries = [];
      preparedEntries = [];
      browseError = null;
    }
    emit();
    if (cred?.accessToken) {
      await authApi.revokeProviderSession({ provider, accessToken: cred.accessToken, fetchFn });
    }
    return { ok: true };
  }

  async function loadFolderInternal({ provider, folderIdOrPath, label, scanSubdirectories = false, pushStack = false }) {
    const cred = memoryTokens.get(provider);
    if (!cred?.accessToken) {
      browseError = { kind: 'reauth-required', provider, message: 'Sign in to browse this cloud folder.' };
      emit();
      return { ok: false };
    }
    loading = true;
    browseError = null;
    statusNotice = null;
    emit();

    const controller = new AbortController();
    transferAbort = controller;
    try {
      const ctx = makeContext(provider);
      const list = await adapters[provider].listFolder(ctx, folderIdOrPath, {
        scanSubdirectories,
        signal: controller.signal,
      });
      if (pushStack && currentFolder) {
        folderStack = [...folderStack, currentFolder];
      }
      currentFolder = {
        provider,
        accountId: cred.accountId,
        folderIdOrPath: normalizeFolderIdOrPath(provider, folderIdOrPath),
        label: label || folderIdOrPath,
        scanSubdirectories,
      };
      rawEntries = list;
      recomputePrepared();
      loading = false;
      transferAbort = null;
      emit();
      return { ok: true };
    } catch (error) {
      loading = false;
      transferAbort = null;
      handleActionError(provider, error);
      emit();
      return { ok: false };
    }
  }

  async function openSource(sourceId) {
    const source = savedSources.find((item) => item.id === sourceId);
    if (!source) return { ok: false };
    activeSourceId = source.id;
    folderStack = [];
    return loadFolderInternal({
      provider: source.provider,
      folderIdOrPath: source.folderIdOrPath,
      label: source.label,
      scanSubdirectories: source.scanSubdirectories,
      pushStack: false,
    });
  }

  async function openSubfolder(entry) {
    if (!entry?.isFolder || !currentFolder) return { ok: false };
    const nextIdOrPath = entry.provider === 'dropbox' ? (entry.fullPath || entry.id) : entry.id;
    return loadFolderInternal({
      provider: currentFolder.provider,
      folderIdOrPath: nextIdOrPath,
      label: entry.name,
      scanSubdirectories: currentFolder.scanSubdirectories,
      pushStack: true,
    });
  }

  async function navigateUp() {
    if (folderStack.length === 0) return { ok: false };
    const prev = folderStack[folderStack.length - 1];
    folderStack = folderStack.slice(0, -1);
    return loadFolderInternal({
      provider: prev.provider,
      folderIdOrPath: prev.folderIdOrPath,
      label: prev.label,
      scanSubdirectories: prev.scanSubdirectories,
      pushStack: false,
    });
  }

  async function refresh() {
    if (!currentFolder) return { ok: false };
    return loadFolderInternal({
      provider: currentFolder.provider,
      folderIdOrPath: currentFolder.folderIdOrPath,
      label: currentFolder.label,
      scanSubdirectories: currentFolder.scanSubdirectories,
      pushStack: false,
    });
  }

  function saveCurrentFolderAsSource({ isDestination = true, scanSubdirectories = false } = {}) {
    if (!currentFolder) return { ok: false };
    const cred = memoryTokens.get(currentFolder.provider);
    const res = addSavedCloudSource(savedSources, {
      provider: currentFolder.provider,
      accountId: currentFolder.accountId,
      accountLabel: cred?.accountLabel || currentFolder.accountId,
      folderIdOrPath: currentFolder.folderIdOrPath,
      label: currentFolder.label,
      isDestination,
      scanSubdirectories,
    });
    if (res.ok) {
      savedSources = saveCloudSources(res.sources, writeLocal);
      activeSourceId = res.source.id;
      statusNotice = { kind: 'ok', code: 'source-added', message: res.source.label };
    } else if (res.reason === 'duplicate') {
      statusNotice = { kind: 'info', code: 'duplicate-source', message: currentFolder.label };
    }
    emit();
    return res;
  }

  function toggleSourceFlag(id, flag) {
    if (flag !== 'isDestination' && flag !== 'scanSubdirectories') return;
    const current = savedSources.find((item) => item.id === id);
    if (!current) return;
    savedSources = saveCloudSources(
      updateSavedCloudSource(savedSources, id, { [flag]: !current[flag] }),
      writeLocal,
    );
    emit();
  }

  function removeSource(id) {
    savedSources = saveCloudSources(removeSavedCloudSource(savedSources, id), writeLocal);
    if (activeSourceId === id) activeSourceId = null;
    statusNotice = { kind: 'info', code: 'source-removed', message: '' };
    emit();
  }

  function setBrowseOptions(patch) {
    if (typeof patch?.sortKey === 'string') sortKey = patch.sortKey;
    if (typeof patch?.descending === 'boolean') descending = patch.descending;
    if (typeof patch?.filterText === 'string') filterText = patch.filterText;
    if (Array.isArray(patch?.kinds)) kinds = [...patch.kinds];
    if (typeof patch?.showHidden === 'boolean' && patch.showHidden !== showHidden) {
      showHidden = patch.showHidden;
      recomputePrepared();
    }
    emit();
  }

  async function runWithTransfer(label, taskFn) {
    if (activeTransfer) return { ok: false, reason: 'busy' };
    transferAbort = new AbortController();
    activeTransfer = { label, doneBytes: 0, totalBytes: 0 };
    browseError = null;
    statusNotice = null;
    emit();
    try {
      const res = await taskFn(transferAbort.signal, (doneBytes, totalBytes) => {
        if (activeTransfer) {
          activeTransfer = { label, doneBytes: doneBytes || 0, totalBytes: totalBytes || 0 };
          emit();
        }
      });
      return res;
    } finally {
      activeTransfer = null;
      transferAbort = null;
      emit();
    }
  }

  function cancelTransfer() {
    if (transferAbort) {
      transferAbort.abort();
    }
  }

  async function copyToLocal(item, { conflict = 'skip', useDirectoryPicker = true } = {}) {
    if (!item || item.isVirtual || item.isFolder) return { ok: false };
    let localDirHandle = null;
    if (useDirectoryPicker && hasLocalWriteAccess() && typeof pickLocalDestination === 'function') {
      try {
        localDirHandle = await pickLocalDestination();
      } catch (error) {
        handleActionError(item.provider, error);
        emit();
        return { ok: false };
      }
      if (!localDirHandle) return { ok: false, cancelled: true };
    }

    return runWithTransfer(item.name, async (signal, onProgress) => {
      try {
        const res = await copyCloudToLocal({
          adapter: adapters[item.provider],
          ctx: makeContext(item.provider),
          item,
          localDirHandle,
          conflict,
          saveBytesFn,
          signal,
          onProgress,
        });
        if (res.outcome === 'clash') {
          pendingConflict = { action: 'copy-local', item, localDirHandle };
        } else {
          statusNotice = { kind: 'ok', code: res.outcome, message: res.targetName || item.name };
        }
        return res;
      } catch (error) {
        handleActionError(item.provider, error);
        return { ok: false };
      }
    });
  }

  async function moveToLocal(item, { conflict = 'skip' } = {}) {
    if (!hasLocalWriteAccess() || typeof pickLocalDestination !== 'function') {
      return { outcome: 'unsupported-local-write' };
    }
    let localDirHandle;
    try {
      localDirHandle = await pickLocalDestination();
    } catch (error) {
      handleActionError(item.provider, error);
      emit();
      return { ok: false };
    }
    if (!localDirHandle) return { ok: false, cancelled: true };

    return runWithTransfer(item.name, async (signal, onProgress) => {
      try {
        const res = await moveCloudToLocal({
          adapter: adapters[item.provider],
          ctx: makeContext(item.provider),
          item,
          localDirHandle,
          conflict,
          signal,
          onProgress,
        });
        if (res.outcome === 'clash') {
          pendingConflict = { action: 'move-local', item, localDirHandle };
        } else if (res.outcome === 'moved') {
          rawEntries = rawEntries.filter((e) => e.id !== item.id);
          recomputePrepared();
          statusNotice = { kind: 'ok', code: 'moved', message: res.targetName };
        } else {
          statusNotice = { kind: 'warn', code: res.outcome, message: res.targetName || item.name };
        }
        return res;
      } catch (error) {
        handleActionError(item.provider, error);
        return { ok: false };
      }
    });
  }

  async function uploadFiles(fileList, { conflict = 'skip' } = {}) {
    if (!currentFolder) return { ok: false };
    const files = [...(fileList || [])];
    if (files.length === 0) return { ok: false };
    const provider = currentFolder.provider;
    return runWithTransfer(files[0].name, async (signal, onProgress) => {
      const results = [];
      try {
        for (const file of files) {
          const res = await uploadLocalToCloud({
            adapter: adapters[provider],
            ctx: makeContext(provider),
            destFolderIdOrPath: currentFolder.folderIdOrPath,
            file,
            conflict,
            signal,
            onProgress,
          });
          results.push(res);
          if (res.outcome === 'clash') {
            pendingConflict = { action: 'upload', file, destFolder: currentFolder };
            break;
          }
        }
        await refresh();
        return { ok: true, results };
      } catch (error) {
        handleActionError(provider, error);
        return { ok: false };
      }
    });
  }

  async function transferToCloud(item, destSourceId, { mode = 'copy', conflict = 'skip' } = {}) {
    const dstFolder = savedSources.find((s) => s.id === destSourceId && s.isDestination);
    if (!dstFolder) return { ok: false };
    return runWithTransfer(item.name, async (signal, onProgress) => {
      try {
        const res = await transferCloudToCloud({
          srcAdapter: adapters[item.provider],
          srcCtx: makeContext(item.provider),
          dstAdapter: adapters[dstFolder.provider],
          dstCtx: makeContext(dstFolder.provider),
          item,
          dstFolder,
          mode,
          conflict,
          stageBlob: stager,
          signal,
          onProgress,
        });
        if (res.outcome === 'clash') {
          pendingConflict = { action: 'cloud-transfer', item, destSourceId, mode };
        } else if (res.outcome === 'moved') {
          rawEntries = rawEntries.filter((e) => e.id !== item.id);
          recomputePrepared();
          statusNotice = { kind: 'ok', code: 'moved', message: res.targetName };
        } else {
          statusNotice = { kind: res.outcome === 'copied' ? 'ok' : 'warn', code: res.outcome, message: res.targetName || item.name };
        }
        return res;
      } catch (error) {
        handleActionError(item.provider, error);
        return { ok: false };
      }
    });
  }

  function requestDelete(item) {
    pendingDelete = { item, permanent: false };
    emit();
  }

  function setPendingDeletePermanent(permanent) {
    if (!pendingDelete) return;
    pendingDelete = { ...pendingDelete, permanent: Boolean(permanent) };
    emit();
  }

  function cancelPendingDelete() {
    pendingDelete = null;
    emit();
  }

  async function confirmPendingDelete() {
    if (!pendingDelete) return { ok: false };
    const { item, permanent } = pendingDelete;
    pendingDelete = null;
    return runWithTransfer(item.name, async (signal) => {
      try {
        const res = await deleteCloudItem({
          adapter: adapters[item.provider],
          ctx: makeContext(item.provider),
          item,
          confirmed: true,
          permanent,
          permanentConfirmed: permanent,
          signal,
        });
        rawEntries = rawEntries.filter((e) => e.id !== item.id);
        recomputePrepared();
        statusNotice = { kind: 'ok', code: res.outcome, message: item.name };
        return res;
      } catch (error) {
        handleActionError(item.provider, error);
        return { ok: false };
      }
    });
  }

  async function resolveConflict(choice) {
    const conflictState = pendingConflict;
    pendingConflict = null;
    emit();
    if (!conflictState || choice === 'skip') return { outcome: 'skipped' };
    if (conflictState.action === 'copy-local') {
      return copyCloudToLocal({
        adapter: adapters[conflictState.item.provider],
        ctx: makeContext(conflictState.item.provider),
        item: conflictState.item,
        localDirHandle: conflictState.localDirHandle,
        conflict: choice,
        saveBytesFn,
      }).then((res) => {
        statusNotice = { kind: 'ok', code: res.outcome, message: res.targetName };
        emit();
        return res;
      });
    }
    if (conflictState.action === 'move-local') {
      return moveCloudToLocal({
        adapter: adapters[conflictState.item.provider],
        ctx: makeContext(conflictState.item.provider),
        item: conflictState.item,
        localDirHandle: conflictState.localDirHandle,
        conflict: choice,
      }).then((res) => {
        if (res.outcome === 'moved') {
          rawEntries = rawEntries.filter((e) => e.id !== conflictState.item.id);
          recomputePrepared();
        }
        statusNotice = { kind: res.outcome === 'moved' ? 'ok' : 'warn', code: res.outcome, message: res.targetName };
        emit();
        return res;
      });
    }
    if (conflictState.action === 'upload') {
      return uploadFiles([conflictState.file], { conflict: choice });
    }
    if (conflictState.action === 'cloud-transfer') {
      return transferToCloud(conflictState.item, conflictState.destSourceId, {
        mode: conflictState.mode,
        conflict: choice,
      });
    }
    return { outcome: 'skipped' };
  }

  async function openItemInViewer(item) {
    if (!item || item.isVirtual || item.isFolder || typeof onOpenFile !== 'function') return { ok: false };
    return runWithTransfer(item.name, async (signal, onProgress) => {
      try {
        const blob = await adapters[item.provider].downloadFile(makeContext(item.provider), item, { signal, onProgress });
        const file = new File([blob], item.name, { type: blob.type || item.mimeType || 'application/octet-stream' });
        onOpenFile(file, currentFolder?.label || item.name);
        return { ok: true };
      } catch (error) {
        handleActionError(item.provider, error);
        return { ok: false };
      }
    });
  }

  function setSessionStorageOptIn(enabled) {
    sessionStorageOptIn = Boolean(enabled);
    persistSessionTokens();
    emit();
  }

  function updateHostConfig(nextConfig) {
    hostConfig = saveHostCloudConfig(nextConfig, writeLocal);
    emit();
  }

  function resetHostConfig() {
    clearHostCloudConfig(removeLocal);
    hostConfig = loadHostCloudConfig({ doc, readFn: readLocal });
    emit();
  }

  function getViewState() {
    const arranged = arrangeCloudEntries(preparedEntries, {
      sortKey,
      descending,
      filter: filterText,
      kinds,
      locale: getLocale(),
    });
    return {
      origin,
      configs: providerConfigs(),
      hostConfig,
      providerStates: {
        'google-drive': { ...providerStates['google-drive'] },
        dropbox: { ...providerStates.dropbox },
        onedrive: { ...providerStates.onedrive },
      },
      sessionStorageOptIn,
      savedSources: [...savedSources],
      destinations: savedSources.filter((item) => item.isDestination),
      activeSourceId,
      currentFolder,
      canNavigateUp: folderStack.length > 0,
      arranged,
      totalEntries: preparedEntries.length,
      loading,
      browseError,
      statusNotice,
      sortKey,
      descending,
      filterText,
      kinds: [...kinds],
      showHidden,
      activeTransfer,
      pendingDelete,
      pendingConflict,
    };
  }

  return {
    init: loadOptionalHostJson,
    restoreSessionTokens: (optIn) => {
      sessionStorageOptIn = Boolean(optIn);
      restoreSessionTokensIfOptedIn();
      emit();
    },
    connect,
    pickGoogleFolder,
    signOut,
    openSource,
    openSubfolder,
    navigateUp,
    refresh,
    saveCurrentFolderAsSource,
    toggleSourceFlag,
    removeSource,
    setBrowseOptions,
    copyToLocal,
    moveToLocal,
    uploadFiles,
    transferToCloud,
    requestDelete,
    setPendingDeletePermanent,
    cancelPendingDelete,
    confirmPendingDelete,
    resolveConflict,
    openItemInViewer,
    cancelTransfer,
    setSessionStorageOptIn,
    updateHostConfig,
    resetHostConfig,
    getViewState,
  };
}
