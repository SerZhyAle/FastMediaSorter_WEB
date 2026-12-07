import { readValue, writeValue } from '../data/local-store.js';

// First-launch welcome state and browser capability summary (F144).

const welcomeKey = 'welcome-state';

export function normalizeWelcomeState(saved = null) {
  const values = saved && typeof saved === 'object' ? saved : {};
  return {
    completed: values.completed === true,
    skipped: values.skipped === true,
    version: Number.isInteger(values.version) && values.version >= 1 ? values.version : 1,
    updatedAt: typeof values.updatedAt === 'string' ? values.updatedAt : null,
  };
}

export function loadWelcomeState(reader = readValue) {
  return normalizeWelcomeState(reader(welcomeKey, null));
}

export function saveWelcomeState(state, writer = writeValue) {
  const normalized = normalizeWelcomeState(state);
  writer(welcomeKey, normalized);
  return normalized;
}

export function markWelcomeCompleted(now = () => new Date().toISOString(), writer = writeValue) {
  return saveWelcomeState({ completed: true, skipped: false, version: 1, updatedAt: now() }, writer);
}

export function markWelcomeSkipped(now = () => new Date().toISOString(), writer = writeValue) {
  return saveWelcomeState({ completed: false, skipped: true, version: 1, updatedAt: now() }, writer);
}

// Eligible only on a truly fresh profile at the normal start entry (never overrides an existing
// profile, deep link, invitation link, clipboard shortcut, or incoming launched files).
export function isEligibleFreshProfile({
  hasPreferences = false,
  hasLastScreen = false,
  hash = '#/',
  hasLaunchedFiles = false,
  welcomeState = null,
} = {}) {
  if (hasLaunchedFiles) return false;
  if (hasPreferences || hasLastScreen) return false;
  const state = normalizeWelcomeState(welcomeState);
  if (state.completed || state.skipped) return false;
  const normalizedHash = String(hash ?? '').trim();
  return normalizedHash === '' || normalizedHash === '#' || normalizedHash === '#/';
}

export function collectBrowserCapabilities(win = globalThis.window) {
  const nav = win?.navigator;
  return Object.freeze({
    folderReadWrite: typeof win?.showDirectoryPicker === 'function',
    savePicker: typeof win?.showSaveFilePicker === 'function',
    keyboardLock: typeof nav?.keyboard?.lock === 'function',
    gamepad: typeof nav?.getGamepads === 'function',
    storageEstimate: typeof nav?.storage?.estimate === 'function',
    storagePersist: typeof nav?.storage?.persist === 'function',
    opfs: typeof nav?.storage?.getDirectory === 'function',
    webSocket: typeof win?.WebSocket === 'function',
    webCrypto: Boolean(win?.crypto?.subtle),
    shareFiles: typeof nav?.share === 'function' && typeof nav?.canShare === 'function',
    shareText: typeof nav?.share === 'function',
    clipboardImageRead: typeof nav?.clipboard?.read === 'function',
    mediaRecorder: typeof win?.MediaRecorder === 'function' && typeof nav?.mediaDevices?.getUserMedia === 'function',
  });
}
