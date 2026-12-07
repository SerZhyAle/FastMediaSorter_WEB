import { isArchiveName, openArchiveSource } from '../data/archive-reader.js';
import { createFolderWatcher, folderWatchSupport } from '../data/folder-watch.js';
import { access, pickDirectoryHandle, sourceFromDirectoryHandle, sourceFromDrop, sourceFromFileList } from '../data/local-files.js';
import {
  clearPosition,
  clearRecentFolders,
  ensureReadable,
  getRecentFolderByKey,
  loadPosition,
  loadRecentFolders,
  positionKey,
  recentFolderKey,
  savePosition,
  saveRecentFolder,
} from '../data/local-history.js';
import { deleteFile, ensureWritable } from '../data/local-move.js';
import { readValue, writeValue } from '../data/local-store.js';
import { log } from '../data/log.js';
import { readFileMetadata } from '../data/media-metadata.js';
import { arrange, kindGroups, parseJump, prepareEntries, randomIndex, sortKeys, step } from './browse.js';
import { loadLocalSettings, saveLocalSettings } from './local-settings.js';

// State and use cases of the local surface: the open source and its folder stack, the listing
// choices, the open file and its view transform (MEDIA-VIEWER section 1 rules 1-3), plus batch
// selection, file metadata, recent folders/playback resume, folder watch, archives and row swipe.
// `onChange(part)` tells the view which part to redraw: 'all', 'viewer', 'transform', 'selection',
// 'info', 'recent', 'watch', or 'resume'.

export const zoomStep = 1.25;
const zoomMin = 1 / 20;
const zoomMax = 32;
const viewKey = 'local-view';

function loadView() {
  const saved = readValue(viewKey, {});
  const values = saved && typeof saved === 'object' ? saved : {};
  const kinds = Array.isArray(values.kinds) ? values.kinds.filter((kind) => kindGroups.includes(kind)) : null;
  return {
    mode: values.mode === 'list' ? 'list' : 'grid',
    sortKey: sortKeys.includes(values.sortKey) ? values.sortKey : 'name',
    descending: values.descending === true,
    kinds: kinds ?? ['image', 'video', 'audio'],
  };
}

function freshTransform() {
  return { zoom: null, rotation: 0, panX: 0, panY: 0 };
}

export function createLocalBrowser({ locale, onChange, watchHost = globalThis, watchDocument = globalThis.document, sourcePin = null }) {
  const view = loadView();
  const state = {
    source: null,
    path: [],
    entries: [],
    folders: [],
    files: [],
    index: -1,
    mode: view.mode,
    sortKey: view.sortKey,
    descending: view.descending,
    kinds: view.kinds,
    filter: '',
    loading: false,
    failure: null,
    transform: freshTransform(),
    natural: null,
    stage: { width: 0, height: 0 },
    fullscreen: 'none',
    jump: null,
    settings: loadLocalSettings(),
    selected: new Set(),
    selectedFolders: new Set(),
    selectionAnchor: -1,
    infoOpen: false,
    infoData: null,
    infoLoading: false,
    infoEntry: null,
    recentFolders: [],
    resumeNotice: null,
    pendingResume: null,
    watchMode: 'none',
    watchReason: null,
    launchedFromApp: false,
    launchedFileName: null,
    lastRemoteUrl: '',
    archiveParent: null,
    archiveNotice: null,
    pinGate: null,
    decryptedContainer: null,
  };
  const urls = new Map();
  let generation = 0;
  let watcher = null;
  let refreshing = false;

  const changed = (part = 'all') => onChange(part);

  loadRecentFolders().then((items) => {
    state.recentFolders = items;
    changed('recent');
  }, (error) => log.warn(`recent folders could not be loaded (${error && error.name})`));

  function saveView() {
    writeValue(viewKey, { mode: state.mode, sortKey: state.sortKey, descending: state.descending, kinds: state.kinds });
  }

  function releaseUrls() {
    for (const url of urls.values()) URL.revokeObjectURL(url);
    urls.clear();
  }

  function stopWatcher() {
    if (watcher) {
      watcher.stop();
      watcher = null;
    }
  }

  function syncWatcher() {
    stopWatcher();
    const support = folderWatchSupport(state.source, watchHost);
    state.watchMode = support.mode;
    state.watchReason = support.reason;
    if (!state.source || !state.settings.watchEnabled) return;
    if (support.mode !== 'observer' && support.mode !== 'focus') return;
    watcher = createFolderWatcher({
      source: state.source,
      path: state.path,
      win: watchHost,
      doc: watchDocument,
      onDirty: () => { api.refreshFolder(); },
      onModeChange: (nextMode) => {
        state.watchMode = nextMode;
        state.watchReason = nextMode === 'focus' ? 'watchFocusFallback' : null;
        changed('watch');
      },
    });
    watcher.start();
  }

  function pruneSelection() {
    const names = new Set(state.files.map((item) => item.name));
    for (const name of [...state.selected]) {
      if (!names.has(name)) state.selected.delete(name);
    }
    if (state.selectionAnchor >= state.files.length) {
      state.selectionAnchor = state.files.length - 1;
    }
  }

  function rearrange() {
    const current = state.files[state.index] ?? null;
    const { folders, files } = arrange(state.entries, {
      sortKey: state.sortKey, descending: state.descending, filter: state.filter, kinds: state.kinds, locale: locale(),
    });
    state.folders = folders;
    state.files = files;
    state.index = current ? files.indexOf(current) : -1;
    if (current && state.index < 0) resetView();
    pruneSelection();
  }

  function resetView() {
    state.transform = freshTransform();
    state.natural = null;
    state.jump = null;
    state.infoOpen = false;
    state.infoData = null;
    state.infoEntry = null;
    state.resumeNotice = null;
  }

  function rememberFolder(lastFile = null) {
    if (!state.source || state.source.isArchive || state.source.isRemote || state.source.isDecryptedFdSec || state.launchedFromApp) return;
    const key = recentFolderKey(state.source.label, state.source.handle);
    saveRecentFolder({
      key,
      label: state.source.label,
      handle: state.source.handle ?? null,
      lastPath: state.path,
      lastFile: lastFile ?? api.current()?.name ?? null,
    }).then((items) => {
      state.recentFolders = items;
      changed('recent');
    }, (error) => log.warn(`recent folder was not saved (${error && error.name})`));
  }

  async function applyPendingResume() {
    const resume = state.pendingResume;
    if (!resume || !state.source || state.source.isArchive) return;
    if (Array.isArray(resume.path) && resume.path.length > 0 && state.path.length === 0) {
      const target = resume.path[0];
      const hasSubfolder = state.folders.some((folder) => folder.name === target);
      if (hasSubfolder) {
        state.path = [...resume.path];
        await load();
        return;
      }
    }
    if (resume.file) {
      const idx = state.files.findIndex((item) => item.name === resume.file);
      state.pendingResume = null;
      if (idx >= 0) api.openFile(idx);
    } else {
      state.pendingResume = null;
    }
  }

  async function load() {
    const ticket = ++generation;
    state.loading = true;
    state.failure = null;
    state.selected.clear();
    state.selectedFolders.clear();
    state.selectionAnchor = -1;
    stopWatcher();
    changed();
    try {
      const entries = await state.source.list(state.path);
      if (ticket !== generation) return;
      releaseUrls();
      state.entries = prepareEntries(entries);
      state.index = -1;
      resetView();
      rearrange();
      syncWatcher();
      rememberFolder(null);
      state.loading = false;
      changed();
      await applyPendingResume();
    } catch (error) {
      if (ticket !== generation) return;
      log.warn(`folder could not be read (${error && error.name})`);
      state.entries = [];
      state.folders = [];
      state.files = [];
      state.index = -1;
      state.failure = 'unreadable';
      state.loading = false;
      changed();
    }
  }

  function effectiveScale() {
    const { natural, stage, transform } = state;
    if (transform.zoom !== null) return transform.zoom;
    if (!natural || stage.width <= 0 || stage.height <= 0) return 1;
    const turned = transform.rotation % 2 !== 0;
    const width = turned ? natural.height : natural.width;
    const height = turned ? natural.width : natural.height;
    return Math.min(1, stage.width / width, stage.height / height);
  }

  function setScale(next, anchor) {
    const before = effectiveScale();
    const scale = Math.min(zoomMax, Math.max(zoomMin, next));
    const { transform } = state;
    // The point under the pointer stays under it: anchor and pan are offsets from the stage centre.
    const point = anchor ?? { x: 0, y: 0 };
    transform.panX = point.x - (point.x - transform.panX) * (scale / before);
    transform.panY = point.y - (point.y - transform.panY) * (scale / before);
    transform.zoom = scale;
    changed('transform');
  }

  const api = {
    state,
    effectiveScale,
    current() {
      return state.files[state.index] ?? null;
    },
    urlFor(entry) {
      if (!entry || !entry.file) return null;
      if (!urls.has(entry)) urls.set(entry, URL.createObjectURL(entry.file));
      return urls.get(entry);
    },
    access,
    async ensureEntryFile(entry) {
      if (!entry) return null;
      if (entry.file) return entry.file;
      if (typeof entry.loadFile === 'function') {
        const file = await entry.loadFile();
        entry.file = file;
        return file;
      }
      return null;
    },
    // Only for a browser with the folder picker; the others open through the folder input.
    async pickFolder() {
      try {
        const source = await pickDirectoryHandle();
        if (source) api.open(source);
      } catch (error) {
        log.warn(`folder picker refused (${error && error.name})`);
        state.failure = 'unreadable';
        changed();
      }
    },
    openFileList(fileList, fallbackLabel) {
      if (!fileList || fileList.length === 0) return;
      if (fileList.length === 1 && isArchiveName(fileList[0].name)) {
        api.openArchiveFile(fileList[0]);
        return;
      }
      api.open(sourceFromFileList(fileList, fallbackLabel));
    },
    // Called inside the drop event: the drop APIs are asked before its first await.
    openDrop(dataTransfer, fallbackLabel) {
      sourceFromDrop(dataTransfer, fallbackLabel).then((source) => {
        if (!source) return;
        const files = [...(dataTransfer?.files ?? [])];
        if (!source.writable && files.length === 1 && isArchiveName(files[0].name)) {
          api.openArchiveFile(files[0]);
          return;
        }
        api.open(source);
      }, (error) => {
        log.warn(`dropped items could not be read (${error && error.name})`);
        state.failure = 'unreadable';
        changed();
      });
    },
    open(source, options = {}) {
      const { resumePath = null, resumeFile = null, launched = false, keepArchiveParent = false, _pinVerified = false } = options;
      if (!source) return;
      if (sourcePin && !_pinVerified && !source.isArchive && !source.isRemote && !source.isDecryptedFdSec) {
        const key = recentFolderKey(source.label, source.handle);
        const markedProtected = Boolean(state.recentFolders.find((item) => item.key === key)?.pinProtected);
        Promise.resolve(sourcePin.checkAccess(key, { markedProtected })).then((gate) => {
          if (gate.status === 'locked' || gate.status === 'verifier-unavailable') {
            state.pinGate = { kind: 'open', sourceKey: key, label: source.label, status: gate.status, source, options };
            changed('pinGate');
            return;
          }
          api.open(source, { ...options, _pinVerified: true });
        });
        return;
      }
      if (!keepArchiveParent && state.source?.isArchive && state.source !== source) {
        state.source.close?.();
      }
      if (!keepArchiveParent) {
        state.archiveParent = null;
        state.archiveNotice = null;
      }
      if (!source.isDecryptedFdSec) {
        state.decryptedContainer = null;
      }
      if (sourcePin && !source.isArchive && !source.isDecryptedFdSec) {
        const nextKey = recentFolderKey(source.label, source.handle);
        const prevKey = state.source ? recentFolderKey(state.source.label, state.source.handle) : null;
        if (prevKey && prevKey !== nextKey) sourcePin.lockAll();
      }
      state.pinGate = null;
      if (!launched) {
        if (state.launchedFromApp && state.launchedFileName && !resumeFile) {
          state.pendingResume = { path: [], file: state.launchedFileName };
        } else if (resumePath || resumeFile) {
          state.pendingResume = { path: resumePath ?? [], file: resumeFile ?? null };
        } else if (state.pendingResume && state.pendingResume.label && state.pendingResume.label !== source.label) {
          state.pendingResume = null;
        }
        state.launchedFromApp = false;
        state.launchedFileName = null;
      }
      state.source = source;
      state.path = [];
      state.filter = '';
      state.fullscreen = 'none';
      load();
    },
    openDecryptedContainer(result) {
      if (!result || !result.file) return;
      const name = result.name;
      const file = result.file;
      state.decryptedContainer = {
        containerName: result.containerName || name,
        name,
        obfuscationOnly: Boolean(result.obfuscationOnly),
        digestHex: result.digestHex || '',
      };
      const source = {
        label: result.containerName || name,
        writable: false,
        isDecryptedFdSec: true,
        async list() {
          return [{ name, isFolder: false, size: result.size ?? file.size ?? 0, lastModified: file.lastModified ?? 0, file }];
        },
      };
      api.open(source, { resumePath: [], resumeFile: name, _pinVerified: true });
    },
    closeDecryptedContainer() {
      if (!state.source?.isDecryptedFdSec) return;
      stopWatcher();
      releaseUrls();
      state.source = null;
      state.decryptedContainer = null;
      state.path = [];
      state.entries = [];
      state.folders = [];
      state.files = [];
      state.index = -1;
      resetView();
      changed();
    },
    async openArchiveFile(file) {
      if (!file) return false;
      const result = await openArchiveSource(file);
      if (!result.ok) {
        state.archiveNotice = { reason: result.reason, format: result.format ?? null, name: file.name };
        changed();
        return false;
      }
      const parent = state.source && !state.source.isArchive
        ? { source: state.source, path: [...state.path], index: state.index }
        : state.archiveParent;
      state.archiveParent = parent ?? null;
      state.archiveNotice = null;
      api.open(result.source, { keepArchiveParent: true });
      return true;
    },
    async leaveArchive() {
      if (!state.source?.isArchive) return;
      state.source.close?.();
      const parent = state.archiveParent;
      state.archiveParent = null;
      state.archiveNotice = null;
      if (parent && parent.source) {
        state.source = parent.source;
        state.path = [...parent.path];
        state.pendingResume = parent.index >= 0 ? { path: [], file: null } : null;
        await load();
        if (parent.index >= 0 && parent.index < state.files.length) api.openFile(parent.index);
      } else {
        stopWatcher();
        releaseUrls();
        state.source = null;
        state.path = [];
        state.entries = [];
        state.folders = [];
        state.files = [];
        state.index = -1;
        resetView();
        changed();
      }
    },
    openLaunchedFiles(files, fallbackLabel) {
      if (!files || files.length === 0) return;
      state.launchedFromApp = true;
      state.launchedFileName = files[0].name;
      if (files.length === 1 && isArchiveName(files[0].name)) {
        api.openArchiveFile(files[0]);
        return;
      }
      const source = sourceFromFileList(files, fallbackLabel);
      state.pendingResume = { path: [], file: files[0].name };
      api.open(source, { launched: true });
    },
    openRemoteUrl({ url, displayName }) {
      if (!url) return;
      state.lastRemoteUrl = url;
      const name = displayName || 'stream';
      const source = {
        label: name,
        writable: false,
        isRemote: true,
        async list() {
          return [{ name, isFolder: false, size: 0, lastModified: 0, file: null, remoteUrl: url }];
        },
      };
      state.pendingResume = { path: [], file: name };
      api.open(source, { launched: true });
    },
    enterFolder(name) {
      state.path = [...state.path, name];
      load();
    },
    // depth 0 is the picked folder itself.
    goToDepth(depth) {
      if (depth >= state.path.length) return;
      state.path = state.path.slice(0, depth);
      load();
    },
    setMode(mode) {
      state.mode = mode === 'list' ? 'list' : 'grid';
      saveView();
      changed();
    },
    toggleMode() {
      api.setMode(state.mode === 'grid' ? 'list' : 'grid');
    },
    setSort(sortKey) {
      state.sortKey = sortKey;
      saveView();
      rearrange();
      changed();
    },
    setDescending(descending) {
      state.descending = descending === true;
      saveView();
      rearrange();
      changed();
    },
    setKind(kind, on) {
      const kinds = new Set(state.kinds);
      if (on) kinds.add(kind); else kinds.delete(kind);
      state.kinds = kindGroups.filter((group) => kinds.has(group));
      saveView();
      rearrange();
      changed();
    },
    setFilter(text) {
      state.filter = text;
      rearrange();
      changed();
    },
    openFile(index) {
      if (index < 0 || index >= state.files.length) return;
      const target = state.files[index];
      if (!state.source?.isArchive && isArchiveName(target.name) && target.file) {
        api.openArchiveFile(target.file);
        return;
      }
      if (index !== state.index) resetView();
      state.index = index;
      rememberFolder(target.name);
      changed('viewer');
      if (!target.file && typeof target.loadFile === 'function') {
        const ticket = generation;
        api.ensureEntryFile(target).then(() => {
          if (ticket === generation && state.files[state.index] === target) changed('viewer');
        }, (error) => {
          log.warn(`archive entry could not be opened (${error && error.message})`);
          if (ticket === generation && state.files[state.index] === target) {
            state.archiveNotice = { reason: 'entry-failed', format: null, name: target.name };
            changed('viewer');
          }
        });
      }
    },
    // After a move or delete (MEDIA-VIEWER rule 4): the removed file leaves the list and the file
    // that took its place shows; the list left empty closes the viewer.
    removeFile(entry) {
      const at = state.files.indexOf(entry);
      state.entries = state.entries.filter((item) => item !== entry);
      state.selected.delete(entry.name);
      if (urls.has(entry)) {
        URL.revokeObjectURL(urls.get(entry));
        urls.delete(entry);
      }
      const wasCurrent = at >= 0 && at === state.index;
      if (wasCurrent) state.index = -1;
      rearrange();
      if (wasCurrent) {
        // The next file wraps to the first, as paging does.
        state.index = state.files.length === 0 ? -1 : at % state.files.length;
        if (state.index < 0) state.fullscreen = 'none';
        resetView();
      }
      changed();
    },
    closeViewer() {
      if (state.source?.isDecryptedFdSec) {
        api.closeDecryptedContainer();
        return;
      }
      state.index = -1;
      state.fullscreen = 'none';
      resetView();
      changed('viewer');
    },
    navigate(move) {
      if (state.files.length === 0) return;
      const from = state.index < 0 ? 0 : state.index;
      api.openFile(state.index < 0 && move === 'next' ? 0 : step(from, state.files.length, move));
    },
    random() {
      if (state.files.length === 0) return;
      api.openFile(randomIndex(state.index, state.files.length));
    },
    openJump() {
      if (state.files.length === 0) return;
      state.jump = { text: String(Math.max(state.index, 0) + 1), invalid: false };
      changed('viewer');
    },
    submitJump(text) {
      const target = parseJump(text, state.files.length);
      if (target === null) {
        state.jump = { text, invalid: true };
        changed('viewer');
        return false;
      }
      state.jump = null;
      api.openFile(target);
      return true;
    },
    cancelJump() {
      state.jump = null;
      changed('viewer');
    },
    setNatural(width, height) {
      state.natural = width > 0 && height > 0 ? { width, height } : null;
      changed('transform');
    },
    setStage(width, height) {
      state.stage = { width, height };
      changed('transform');
    },
    zoomIn(anchor) { setScale(effectiveScale() * zoomStep, anchor); },
    zoomOut(anchor) { setScale(effectiveScale() / zoomStep, anchor); },
    zoomBy(factor, anchor) { setScale(effectiveScale() * factor, anchor); },
    fit() {
      state.transform = { ...freshTransform(), rotation: state.transform.rotation };
      changed('transform');
    },
    actualSize() {
      state.transform = { ...freshTransform(), rotation: state.transform.rotation, zoom: 1 };
      changed('transform');
    },
    // Quarter turns of the view only; the file is never written (rule 3).
    rotate(direction) {
      const { transform } = state;
      transform.rotation = (transform.rotation + (direction < 0 ? 3 : 1)) % 4;
      transform.panX = 0;
      transform.panY = 0;
      changed('transform');
    },
    panBy(dx, dy) {
      if (state.transform.zoom === null) return;
      state.transform.panX += dx;
      state.transform.panY += dy;
      changed('transform');
    },
    setFullscreen(mode) {
      state.fullscreen = mode;
      changed('viewer');
    },
    toggleSelect(index, { range = false } = {}) {
      if (index < 0 || index >= state.files.length) return;
      const target = state.files[index];
      if (range && state.selectionAnchor >= 0 && state.selectionAnchor < state.files.length) {
        const from = Math.min(state.selectionAnchor, index);
        const to = Math.max(state.selectionAnchor, index);
        for (let i = from; i <= to; i += 1) state.selected.add(state.files[i].name);
      } else if (state.selected.has(target.name)) {
        state.selected.delete(target.name);
        state.selectionAnchor = index;
      } else {
        state.selected.add(target.name);
        state.selectionAnchor = index;
      }
      changed('selection');
    },
    setSelectionByNames(names, { additive = false } = {}) {
      if (!additive) state.selected.clear();
      const valid = new Set(state.files.map((item) => item.name));
      for (const name of names) {
        if (valid.has(name)) state.selected.add(name);
      }
      changed('selection');
    },
    selectAll() {
      for (const item of state.files) state.selected.add(item.name);
      if (state.files.length > 0 && state.selectionAnchor < 0) state.selectionAnchor = 0;
      changed('selection');
    },
    clearSelection() {
      if (state.selected.size === 0 && state.selectedFolders.size === 0) return;
      state.selected.clear();
      state.selectedFolders.clear();
      state.selectionAnchor = -1;
      changed('selection');
    },
    toggleSelectFolder(name) {
      if (!state.folders.some((item) => item.name === name)) return;
      if (state.selectedFolders.has(name)) state.selectedFolders.delete(name);
      else state.selectedFolders.add(name);
      changed('selection');
    },
    isFolderSelected(entry) {
      return Boolean(entry && state.selectedFolders.has(entry.name));
    },
    selectedFolderNames() {
      return state.folders.filter((item) => state.selectedFolders.has(item.name)).map((item) => item.name);
    },
    applyRename(entry, newName, updatedFile = entry.file) {
      const oldName = entry.name;
      entry.name = newName;
      if (updatedFile) entry.file = updatedFile;
      if (state.selected.has(oldName)) {
        state.selected.delete(oldName);
        state.selected.add(newName);
      }
      rearrange();
      changed('all');
    },
    selectedEntries() {
      return state.files.filter((item) => state.selected.has(item.name));
    },
    isSelected(entry) {
      return Boolean(entry && state.selected.has(entry.name));
    },
    async openInfo(entry = api.current(), mediaElement = null) {
      if (!entry) return null;
      state.infoEntry = entry;
      state.infoOpen = true;
      state.infoLoading = true;
      state.infoData = null;
      changed('info');
      try {
        const file = await api.ensureEntryFile(entry);
        const natural = entry === api.current() ? state.natural : null;
        const data = await readFileMetadata(file ?? entry, {
          category: entry.category,
          natural,
          mediaElement,
        });
        if (state.infoEntry === entry && state.infoOpen) {
          state.infoData = data;
          state.infoLoading = false;
          changed('info');
        }
        return data;
      } catch (error) {
        log.warn(`file metadata could not be read (${error && error.name})`);
        if (state.infoEntry === entry && state.infoOpen) {
          state.infoData = { name: entry.name, size: entry.size, lastModified: entry.lastModified, category: entry.category };
          state.infoLoading = false;
          changed('info');
        }
        return state.infoData;
      }
    },
    closeInfo() {
      if (!state.infoOpen) return;
      state.infoOpen = false;
      state.infoLoading = false;
      changed('info');
    },
    updateSettings(patch) {
      const watchChanged = Object.prototype.hasOwnProperty.call(patch, 'watchEnabled')
        && patch.watchEnabled !== state.settings.watchEnabled;
      state.settings = saveLocalSettings({ ...state.settings, ...patch });
      if (watchChanged) syncWatcher();
      changed('all');
    },
    async refreshFolder() {
      if (!state.source || state.loading || refreshing || state.source.isArchive) return;
      refreshing = true;
      const ticket = generation;
      const openName = api.current()?.name ?? null;
      const oldIndex = state.index;
      try {
        const raw = await state.source.list(state.path);
        if (ticket !== generation || !state.source) return;
        const prepared = prepareEntries(raw);
        // Reuse existing entry objects for unchanged files so active object URLs stay valid.
        const oldByName = new Map(state.entries.filter((item) => !item.isFolder).map((item) => [item.name, item]));
        state.entries = prepared.map((item) => {
          if (item.isFolder) return item;
          const prev = oldByName.get(item.name);
          if (prev && prev.size === item.size && prev.lastModified === item.lastModified) {
            return { ...prev, order: item.order };
          }
          if (prev && urls.has(prev)) {
            URL.revokeObjectURL(urls.get(prev));
            urls.delete(prev);
          }
          return item;
        });
        rearrange();
        if (openName) {
          const found = state.files.findIndex((item) => item.name === openName);
          if (found >= 0) {
            state.index = found;
          } else {
            state.index = state.files.length === 0 ? -1 : Math.min(Math.max(oldIndex, 0), state.files.length - 1);
            resetView();
          }
        }
        changed('all');
      } catch (error) {
        log.warn(`folder refresh failed (${error && error.name})`);
      } finally {
        refreshing = false;
      }
    },
    async refreshRecent() {
      state.recentFolders = await loadRecentFolders();
      changed('recent');
    },
    async reopenRecent(item) {
      if (!item) return 'missing';
      if (sourcePin) {
        const key = item.key || recentFolderKey(item.label, item.handle);
        const gate = await sourcePin.checkAccess(key, { markedProtected: Boolean(item.pinProtected) });
        if (gate.status === 'locked' || gate.status === 'verifier-unavailable') {
          state.pinGate = { kind: 'recent', sourceKey: key, label: item.label, status: gate.status, item };
          changed('pinGate');
          return gate.status;
        }
      }
      if (item.handle) {
        const granted = await ensureReadable(item.handle);
        if (!granted) return 'denied';
        api.open(sourceFromDirectoryHandle(item.handle), {
          resumePath: item.lastPath ?? [],
          resumeFile: item.lastFile ?? null,
          _pinVerified: true,
        });
        return 'opened';
      }
      state.pendingResume = {
        label: item.label,
        path: item.lastPath ?? [],
        file: item.lastFile ?? null,
      };
      changed('recent');
      return 'needs-pick';
    },
    async openSavedSourceByKey(sourceKey) {
      const key = String(sourceKey || '');
      if (!key) return 'missing';
      const item = state.recentFolders.find((row) => row.key === key) ?? await getRecentFolderByKey(key);
      if (sourcePin) {
        const gate = await sourcePin.checkAccess(key, { markedProtected: Boolean(item?.pinProtected) });
        if (gate.status === 'locked' || gate.status === 'verifier-unavailable') {
          state.pinGate = {
            kind: item ? 'recent' : 'link',
            sourceKey: key,
            label: item?.label ?? key,
            status: gate.status,
            item,
          };
          changed('pinGate');
          return gate.status;
        }
      }
      if (!item) return 'missing';
      return api.reopenRecent(item);
    },
    async resolvePinGate(pin) {
      const gate = state.pinGate;
      if (!gate || !sourcePin) return { ok: false, reason: 'missing-gate' };
      const res = await sourcePin.unlock(gate.sourceKey, pin);
      if (!res.ok) return res;
      state.pinGate = null;
      changed('pinGate');
      if (gate.kind === 'recent' && gate.item) {
        const status = await api.reopenRecent(gate.item);
        return { ok: true, status, item: gate.item };
      }
      if (gate.kind === 'open' && gate.source) {
        api.open(gate.source, { ...(gate.options || {}), _pinVerified: true });
        return { ok: true, status: 'opened' };
      }
      return { ok: true, status: 'unlocked' };
    },
    cancelPinGate() {
      if (!state.pinGate) return;
      state.pinGate = null;
      changed('pinGate');
    },
    async clearRecent() {
      await clearRecentFolders();
      state.recentFolders = [];
      changed('recent');
    },
    async loadPlaybackPosition(entry) {
      if (!entry || !state.source || state.source.isDecryptedFdSec) return null;
      return loadPosition(positionKey(state.source.label, state.path, entry));
    },
    async savePlaybackPosition(entry, position, duration) {
      if (!entry || !state.source || state.source.isDecryptedFdSec) return false;
      return savePosition(positionKey(state.source.label, state.path, entry), position, duration);
    },
    async clearPlaybackPosition(entry) {
      if (!entry || !state.source || state.source.isDecryptedFdSec) return;
      await clearPosition(positionKey(state.source.label, state.path, entry));
    },
    setResumeNotice(text) {
      state.resumeNotice = text || null;
      changed('resume');
    },
    async deleteEntry(entry) {
      if (!entry || !state.source?.writable || !state.source?.handle || state.source?.isArchive) {
        return 'unavailable';
      }
      try {
        if (!await ensureWritable(state.source.handle)) return 'denied';
        const dir = await state.source.directory(state.path);
        const outcome = await deleteFile({ sourceDirectory: dir, name: entry.name });
        if (outcome === 'deleted') api.removeFile(entry);
        return outcome;
      } catch (error) {
        log.warn(`delete failed (${error && error.name})`);
        return error && error.name === 'NotAllowedError' ? 'denied' : 'failed';
      }
    },
    dispose() {
      stopWatcher();
      releaseUrls();
    },
  };
  return api;
}
