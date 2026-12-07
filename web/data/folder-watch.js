import { log } from './log.js';

// Live folder watch (matrix row 50, F050): uses FileSystemObserver on Chrome/Edge 133+ when a
// directory handle is open, falls back to throttled window focus/visibility rescans when the
// observer is absent or errors out, and reports read-only snapshots/archives honestly.

export function folderWatchSupport(source, win = globalThis) {
  if (!source) return Object.freeze({ mode: 'none', reason: null });
  if (source.isArchive) return Object.freeze({ mode: 'unsupported', reason: 'watchUnavailableArchive' });
  if (!source.writable || !source.handle) return Object.freeze({ mode: 'unsupported', reason: 'watchUnavailableSnapshot' });
  if (typeof win?.FileSystemObserver === 'function') return Object.freeze({ mode: 'observer', reason: null });
  return Object.freeze({ mode: 'focus', reason: 'watchFocusFallback' });
}

export function createFolderWatcher({
  source,
  path = [],
  onDirty,
  onModeChange,
  debounceMs = 500,
  focusThrottleMs = 1000,
  win = globalThis,
  doc = globalThis.document,
}) {
  let currentMode = folderWatchSupport(source, win).mode;
  let observer = null;
  let debounceTimer = null;
  let stopped = false;
  let lastFocusCheck = 0;

  function scheduleDirty() {
    if (stopped || debounceTimer !== null) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!stopped) onDirty();
    }, debounceMs);
  }

  function onFocusOrVisible() {
    if (stopped) return;
    if (doc && doc.visibilityState === 'hidden') return;
    const now = Date.now();
    if (now - lastFocusCheck < focusThrottleMs) return;
    lastFocusCheck = now;
    onDirty();
  }

  function attachFocusListeners() {
    win?.addEventListener?.('focus', onFocusOrVisible);
    doc?.addEventListener?.('visibilitychange', onFocusOrVisible);
  }

  function detachFocusListeners() {
    win?.removeEventListener?.('focus', onFocusOrVisible);
    doc?.removeEventListener?.('visibilitychange', onFocusOrVisible);
  }

  function degradeToFocus(error) {
    if (error) log.warn(`folder observer degraded to focus rescan (${error.name || error.message || 'error'})`);
    if (observer) {
      try {
        observer.disconnect();
      } catch (disconnectError) {
        log.info(`folder observer disconnect failed (${disconnectError && disconnectError.name})`);
      }
      observer = null;
    }
    if (currentMode !== 'focus') {
      currentMode = 'focus';
      onModeChange?.('focus');
    }
  }

  async function start() {
    if (stopped || (currentMode !== 'observer' && currentMode !== 'focus')) return currentMode;
    attachFocusListeners();
    if (currentMode !== 'observer') return currentMode;
    try {
      const directory = typeof source.directory === 'function' ? await source.directory(path) : source.handle;
      if (stopped || !directory) return currentMode;
      observer = new win.FileSystemObserver((records) => {
        if (stopped) return;
        if (Array.isArray(records) && records.some((record) => record?.type === 'errored')) {
          degradeToFocus(new Error('observer errored'));
          return;
        }
        scheduleDirty();
      });
      await observer.observe(directory, { recursive: false });
    } catch (error) {
      degradeToFocus(error);
    }
    return currentMode;
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (observer) {
      try {
        observer.disconnect();
      } catch (error) {
        log.info(`folder observer disconnect failed (${error && error.name})`);
      }
      observer = null;
    }
    detachFocusListeners();
  }

  return {
    start,
    stop,
    mode: () => currentMode,
  };
}
