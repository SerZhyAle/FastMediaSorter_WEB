import { readValue, writeValue } from '../data/local-store.js';
import { log } from '../data/log.js';

// Input bindings and chord rules (F142, F143), following INPUT-CHORD 0.6 section 2 and
// INPUT-PARITY 0.9 sections 3-4. Stored under `fms-web.input-bindings`.

const bindingsStorageKey = 'input-bindings';

export const MODIFIER_ORDER = Object.freeze(['Ctrl', 'Shift', 'Alt', 'Win']);

const NAMED_TRIGGERS = new Map([
  ['space', 'Space'],
  ['enter', 'Enter'],
  ['return', 'Enter'],
  ['tab', 'Tab'],
  ['esc', 'Esc'],
  ['escape', 'Esc'],
  ['backspace', 'Backspace'],
  ['delete', 'Delete'],
  ['del', 'Delete'],
  ['insert', 'Insert'],
  ['ins', 'Insert'],
  ['home', 'Home'],
  ['end', 'End'],
  ['pageup', 'PageUp'],
  ['pgup', 'PageUp'],
  ['pagedown', 'PageDown'],
  ['pgdn', 'PageDown'],
  ['printscreen', 'PrintScreen'],
  ['prtsc', 'PrintScreen'],
  ['prtscn', 'PrintScreen'],
  ['up', 'Up'],
  ['arrowup', 'Up'],
  ['down', 'Down'],
  ['arrowdown', 'Down'],
  ['left', 'Left'],
  ['arrowleft', 'Left'],
  ['right', 'Right'],
  ['arrowright', 'Right'],
  ['+', '+'],
  ['-', '-'],
  ['/', '/'],
  ['*', '*'],
  ['[', '['],
  [']', ']'],
  ['\\', '\\'],
  [',', ','],
  ['.', '.'],
]);

const MODIFIER_ALIASES = new Map([
  ['ctrl', 'Ctrl'],
  ['control', 'Ctrl'],
  ['shift', 'Shift'],
  ['alt', 'Alt'],
  ['win', 'Win'],
  ['meta', 'Win'],
  ['super', 'Win'],
]);

function canonicalTrigger(rawToken) {
  const lower = rawToken.toLowerCase();
  if (/^[a-z]$/u.test(lower)) return lower.toUpperCase();
  if (/^[0-9]$/u.test(lower)) return lower;
  const fMatch = /^f([1-9]|1[0-9]|2[0-4])$/u.exec(lower);
  if (fMatch) return `F${fMatch[1]}`;
  return NAMED_TRIGGERS.get(lower) ?? null;
}

// Parses a chord string per INPUT-CHORD 0.6 §2.1 rules 1-3. Returns null (inert) on empty,
// missing trigger, multiple triggers, or unknown tokens.
export function parseChord(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parts = trimmed.split('+').map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const mods = new Set();
  let trigger = null;
  for (const part of parts) {
    const mod = MODIFIER_ALIASES.get(part.toLowerCase());
    if (mod) {
      mods.add(mod);
      continue;
    }
    const trig = canonicalTrigger(part);
    if (!trig) return null;
    if (trigger !== null) return null;
    trigger = trig;
  }
  if (!trigger) return null;
  const modifiers = MODIFIER_ORDER.filter((m) => mods.has(m));
  return Object.freeze({
    ctrl: mods.has('Ctrl'),
    shift: mods.has('Shift'),
    alt: mods.has('Alt'),
    win: mods.has('Win'),
    modifiers,
    trigger,
    canonical: [...modifiers, trigger].join('+'),
  });
}

export function formatChord(parsed) {
  if (!parsed) return '';
  if (typeof parsed === 'string') return parseChord(parsed)?.canonical ?? '';
  return parsed.canonical ?? [...(parsed.modifiers ?? []), parsed.trigger].join('+');
}

const CODE_TO_TRIGGER = Object.freeze({
  Space: 'Space',
  Enter: 'Enter',
  NumpadEnter: 'Enter',
  Tab: 'Tab',
  Escape: 'Esc',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Insert: 'Insert',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  PrintScreen: 'PrintScreen',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  NumpadAdd: '+',
  Equal: '+',
  NumpadSubtract: '-',
  Minus: '-',
  NumpadDivide: '/',
  NumpadMultiply: '*',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Comma: ',',
  Period: '.',
});

const MODIFIER_CODES = new Set([
  'ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight',
  'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'AltGraph',
]);

// Extracts canonical chord from a KeyboardEvent using physical `code` (layout-independent).
// Returns null for AltGr (INPUT-CHORD rule 7) and lone modifier keys.
export function chordFromKeyEvent(event) {
  if (!event || typeof event !== 'object') return null;
  if (typeof event.getModifierState === 'function' && event.getModifierState('AltGraph')) return null;
  if (MODIFIER_CODES.has(event.code)) return null;
  const code = String(event.code ?? '');
  let trigger = CODE_TO_TRIGGER[code] ?? null;
  if (!trigger && /^Key([A-Z])$/u.test(code)) trigger = code.slice(3);
  if (!trigger && /^Digit([0-9])$/u.test(code)) trigger = code.slice(5);
  if (!trigger && /^F([1-9]|1[0-9]|2[0-4])$/u.test(code)) trigger = code;
  if (!trigger && typeof event.key === 'string') trigger = canonicalTrigger(event.key);
  if (!trigger) return null;
  const mods = [];
  if (event.ctrlKey) mods.push('Ctrl');
  if (event.shiftKey) mods.push('Shift');
  if (event.altKey) mods.push('Alt');
  if (event.metaKey) mods.push('Win');
  return parseChord([...mods, trigger].join('+'));
}

// Exact modifier equality + physical trigger match (INPUT-CHORD §2.4 rule 9, §2.3 rule 7).
export function matchesChord(event, parsedOrString) {
  const target = typeof parsedOrString === 'string' ? parseChord(parsedOrString) : parsedOrString;
  if (!target || !event) return false;
  if (typeof event.getModifierState === 'function' && event.getModifierState('AltGraph')) return false;
  if (Boolean(event.ctrlKey) !== target.ctrl) return false;
  if (Boolean(event.shiftKey) !== target.shift) return false;
  if (Boolean(event.altKey) !== target.alt) return false;
  if (Boolean(event.metaKey) !== target.win) return false;
  const actual = chordFromKeyEvent(event);
  return Boolean(actual && actual.trigger === target.trigger);
}

const CTRL_EDITING_TRIGGERS = new Set([
  'C', 'V', 'X', 'Z', 'Y', 'A', 'S', 'Insert', 'Delete', 'Backspace', 'Space', 'Home', 'End',
]);
const BROWSER_RESERVED_CHORDS = new Set([
  'Ctrl+N', 'Ctrl+T', 'Ctrl+W', 'Ctrl+R', 'Ctrl+L', 'Ctrl+P', 'Ctrl+H', 'Ctrl+J', 'Ctrl+F',
  'Ctrl+Tab', 'Ctrl+F4', 'Ctrl+Shift+T', 'Ctrl+Shift+N', 'Ctrl+Shift+Tab', 'F5', 'F11', 'F12',
]);
const LOCKABLE_BROWSER_CHORDS = new Set([
  'Ctrl+N', 'Ctrl+T', 'Ctrl+W', 'Ctrl+Shift+T', 'Ctrl+Shift+N',
]);

function isFunctionKey(trigger) {
  return /^F([1-9]|1[0-9]|2[0-4])$/u.test(trigger);
}

// Enforces INPUT-CHORD rule 6, help F1 reservation, and browser-reserved chords.
export function checkChordPolicy(chordInput, { keyboardLockActive = false, lockedKeys = new Set() } = {}) {
  const parsed = typeof chordInput === 'string' ? parseChord(chordInput) : chordInput;
  if (!parsed) return { allowed: false, reason: 'invalid' };
  const { ctrl, shift, alt, win, trigger, canonical } = parsed;
  if (canonical === 'F1') return { allowed: false, reason: 'reserved-help' };
  if (canonical === 'Tab' || canonical === 'Shift+Tab') return { allowed: false, reason: 'reserved-editing' };
  if (shift && !ctrl && !alt && !win && !isFunctionKey(trigger)) {
    return { allowed: false, reason: 'reserved-editing' };
  }
  if (ctrl && !shift && !alt && !win && CTRL_EDITING_TRIGGERS.has(trigger)) {
    return { allowed: false, reason: 'reserved-editing' };
  }
  if ((canonical === 'Shift+Insert' || canonical === 'Shift+Delete')) {
    return { allowed: false, reason: 'reserved-editing' };
  }
  if (canonical === 'Alt+F4' || canonical === 'Alt+Space') {
    return { allowed: false, reason: 'reserved-editing' };
  }
  if (ctrl && alt && !isFunctionKey(trigger) && !['Up', 'Down', 'Left', 'Right', 'Home', 'End', 'PageUp', 'PageDown', 'Esc', 'Tab'].includes(trigger)) {
    return { allowed: false, reason: 'reserved-editing' };
  }
  if (BROWSER_RESERVED_CHORDS.has(canonical)) {
    if (LOCKABLE_BROWSER_CHORDS.has(canonical) && keyboardLockActive && lockedKeys.has(canonical)) {
      return { allowed: true, reason: null };
    }
    return { allowed: false, reason: 'reserved-browser' };
  }
  return { allowed: true, reason: null };
}

export const CONFIGURABLE_ACTIONS = Object.freeze([
  { id: 'next', scope: 'browse', labelKey: 'inputActNext', defaultChord: 'PageDown' },
  { id: 'previous', scope: 'browse', labelKey: 'inputActPrevious', defaultChord: 'PageUp' },
  { id: 'random', scope: 'browse', labelKey: 'inputActRandom', defaultChord: 'Y' },
  { id: 'jump', scope: 'browse', labelKey: 'inputActJump', defaultChord: 'N' },
  { id: 'toggleGrid', scope: 'browse', labelKey: 'inputActToggleGrid', defaultChord: 'G' },
  { id: 'fullscreen', scope: 'browse', labelKey: 'inputActFullscreen', defaultChord: 'F' },
  { id: 'slideshow', scope: 'browse', labelKey: 'inputActSlideshow', defaultChord: 'S' },
  { id: 'randomSlideshow', scope: 'browse', labelKey: 'inputActRandomSlideshow', defaultChord: 'I' },
  { id: 'undo', scope: 'browse', labelKey: 'inputActUndo', defaultChord: 'U' },
  { id: 'toggleFavourite', scope: 'browse', labelKey: 'inputActToggleFavourite', defaultChord: 'H' },
  { id: 'zoomIn', scope: 'browse', labelKey: 'inputActZoomIn', defaultChord: '+' },
  { id: 'zoomOut', scope: 'browse', labelKey: 'inputActZoomOut', defaultChord: '-' },
  { id: 'fit', scope: 'browse', labelKey: 'inputActFit', defaultChord: '/' },
  { id: 'actualSize', scope: 'browse', labelKey: 'inputActActualSize', defaultChord: '*' },
  { id: 'rotateRight', scope: 'browse', labelKey: 'inputActRotateRight', defaultChord: 'R' },
  { id: 'rotateLeft', scope: 'browse', labelKey: 'inputActRotateLeft', defaultChord: 'Shift+R' },
  { id: 'deleteTrash', scope: 'browse', labelKey: 'inputActDeleteTrash', defaultChord: 'Delete' },
  { id: 'deletePermanent', scope: 'browse', labelKey: 'inputActDeletePermanent', defaultChord: 'Shift+Delete' },
  { id: 'rename', scope: 'browse', labelKey: 'inputActRename', defaultChord: 'F2' },
  { id: 'chooseFromList', scope: 'browse', labelKey: 'inputActChooseFromList', defaultChord: 'F4' },
  { id: 'back', scope: 'browse', labelKey: 'inputActBack', defaultChord: 'Esc' },
  { id: 'playPause', scope: 'player', labelKey: 'inputActPlayPause', defaultChord: 'K' },
  { id: 'seekBack10', scope: 'player', labelKey: 'inputActSeekBack10', defaultChord: 'Left' },
  { id: 'seekForward10', scope: 'player', labelKey: 'inputActSeekForward10', defaultChord: 'Right' },
  { id: 'seekBack60', scope: 'player', labelKey: 'inputActSeekBack60', defaultChord: 'Ctrl+Left' },
  { id: 'seekForward60', scope: 'player', labelKey: 'inputActSeekForward60', defaultChord: 'Ctrl+Right' },
  { id: 'slower', scope: 'player', labelKey: 'inputActSlower', defaultChord: '[' },
  { id: 'faster', scope: 'player', labelKey: 'inputActFaster', defaultChord: ']' },
  { id: 'normalSpeed', scope: 'player', labelKey: 'inputActNormalSpeed', defaultChord: '\\' },
  { id: 'frameForward', scope: 'player', labelKey: 'inputActFrameForward', defaultChord: '.' },
  { id: 'frameBack', scope: 'player', labelKey: 'inputActFrameBack', defaultChord: ',' },
  { id: 'abLoop', scope: 'player', labelKey: 'inputActAbLoop', defaultChord: 'Shift+L' },
  { id: 'mute', scope: 'player', labelKey: 'inputActMute', defaultChord: 'M' },
  { id: 'volumeUp', scope: 'player', labelKey: 'inputActVolumeUp', defaultChord: 'Ctrl+Up' },
  { id: 'volumeDown', scope: 'player', labelKey: 'inputActVolumeDown', defaultChord: 'Ctrl+Down' },
  { id: 'cycleAudioTrack', scope: 'player', labelKey: 'inputActCycleAudioTrack', defaultChord: 'A' },
  { id: 'cycleSubtitleTrack', scope: 'player', labelKey: 'inputActCycleSubtitleTrack', defaultChord: 'V' },
  { id: 'toggleBlackScreen', scope: 'player', labelKey: 'inputActToggleBlackScreen', defaultChord: 'B' },
  { id: 'togglePip', scope: 'player', labelKey: 'inputActTogglePip', defaultChord: 'P' },
]);

export const FIXED_CHORDS = Object.freeze({
  F1: 'app.help',
  'Ctrl+F': 'settings.search',
  '1': 'destination.1', '2': 'destination.2', '3': 'destination.3', '4': 'destination.4',
  '5': 'destination.5', '6': 'destination.6', '7': 'destination.7', '8': 'destination.8',
  '9': 'destination.9', '0': 'destination.0',
  'Shift+1': 'destination.copy.1', 'Shift+2': 'destination.copy.2', 'Shift+3': 'destination.copy.3',
  'Shift+4': 'destination.copy.4', 'Shift+5': 'destination.copy.5', 'Shift+6': 'destination.copy.6',
  'Shift+7': 'destination.copy.7', 'Shift+8': 'destination.copy.8', 'Shift+9': 'destination.copy.9',
  'Shift+0': 'destination.copy.0',
});

// Checks against all fixed chords and all configurable actions including disabled ones (INPUT-CHORD rule 8).
export function findConflict(actionId, chordInput, bindings) {
  const parsed = typeof chordInput === 'string' ? parseChord(chordInput) : chordInput;
  if (!parsed) return null;
  const target = parsed.canonical;
  if (FIXED_CHORDS[target]) return { kind: 'fixed', ownerId: FIXED_CHORDS[target] };
  const keyboard = bindings?.keyboard ?? {};
  for (const action of CONFIGURABLE_ACTIONS) {
    if (action.id === actionId) continue;
    const entry = keyboard[action.id];
    const ownerChord = entry ? entry.chord : action.defaultChord;
    if (ownerChord && ownerChord === target) {
      return { kind: 'action', ownerId: action.id, labelKey: action.labelKey };
    }
  }
  return null;
}

export function keyboardLockSupport(nav = globalThis.navigator, doc = globalThis.document) {
  return Object.freeze({
    supported: typeof nav?.keyboard?.lock === 'function',
    inFullscreen: Boolean(doc?.fullscreenElement),
  });
}

export async function requestKeyboardLock(codes = ['KeyN', 'KeyT', 'KeyW'], { nav = globalThis.navigator, doc = globalThis.document } = {}) {
  if (typeof nav?.keyboard?.lock !== 'function') return { ok: false, reason: 'unsupported' };
  if (!doc?.fullscreenElement) return { ok: false, reason: 'not-fullscreen' };
  try {
    await nav.keyboard.lock(codes);
    return { ok: true, locked: [...codes] };
  } catch (error) {
    log.info(`keyboard lock refused (${error && error.name})`);
    return { ok: false, reason: error?.name || 'refused' };
  }
}

export const GAMEPAD_BUTTONS = Object.freeze([
  { index: 0, label: 'A (Button 0)' },
  { index: 1, label: 'B (Button 1)' },
  { index: 2, label: 'X (Button 2)' },
  { index: 3, label: 'Y (Button 3)' },
  { index: 4, label: 'LB (Button 4)' },
  { index: 5, label: 'RB (Button 5)' },
  { index: 6, label: 'LT (Button 6)' },
  { index: 7, label: 'RT (Button 7)' },
  { index: 8, label: 'Back / View (Button 8)' },
  { index: 9, label: 'Start / Menu (Button 9)' },
  { index: 12, label: 'D-pad Up (12)' },
  { index: 13, label: 'D-pad Down (13)' },
  { index: 14, label: 'D-pad Left (14)' },
  { index: 15, label: 'D-pad Right (15)' },
]);
export const GAMEPAD_SYSTEM_BUTTON = 16; // Guide / Xbox / PS belongs to the system (INPUT-PARITY rule 3).

export const PAD_ACTIONS_BROWSE = Object.freeze([
  { id: 'confirm', labelKey: 'inputPadConfirm' },
  { id: 'cancel', labelKey: 'inputPadCancel' },
  { id: 'select', labelKey: 'inputPadSelect' },
  { id: 'context', labelKey: 'inputPadContext' },
  { id: 'search', labelKey: 'inputPadSearch' },
  { id: 'next', labelKey: 'inputActNext' },
  { id: 'previous', labelKey: 'inputActPrevious' },
]);

export const PAD_ACTIONS_PLAYER = Object.freeze([
  { id: 'playPause', labelKey: 'inputActPlayPause' },
  { id: 'cancel', labelKey: 'inputPadCancel' },
  { id: 'next', labelKey: 'inputActNext' },
  { id: 'previous', labelKey: 'inputActPrevious' },
  { id: 'seekBack', labelKey: 'inputPadSeekBack' },
  { id: 'seekForward', labelKey: 'inputPadSeekForward' },
]);

export const DEFAULT_GAMEPAD_BINDINGS = Object.freeze({
  browse: Object.freeze({
    confirm: 0,
    cancel: 1,
    select: 2,
    context: 3,
    search: 9,
    next: 5,
    previous: 4,
  }),
  player: Object.freeze({
    playPause: 0,
    cancel: 1,
    next: 2,
    previous: 3,
    seekBack: 4,
    seekForward: 5,
  }),
});

export const SYSTEM_REMOTE_KEYS = new Set(['Home', 'GoHome', 'BrowserHome', 'Power', 'Standby']);

export const DEFAULT_REMOTE_BINDINGS = Object.freeze({
  browse: Object.freeze({
    confirm: 'Enter',
    cancel: 'GoBack',
    context: 'ContextMenu',
    next: 'ChannelUp',
    previous: 'ChannelDown',
  }),
  player: Object.freeze({
    playPause: 'MediaPlayPause',
    cancel: 'GoBack',
    next: 'MediaTrackNext',
    previous: 'MediaTrackPrevious',
    seekBack: 'MediaRewind',
    seekForward: 'MediaFastForward',
  }),
});

const ACTION_IDS = new Set(CONFIGURABLE_ACTIONS.map((a) => a.id));

export function defaultInputBindings() {
  const keyboard = {};
  for (const action of CONFIGURABLE_ACTIONS) {
    keyboard[action.id] = { chord: action.defaultChord, enabled: true };
  }
  return {
    keyboard,
    gamepad: {
      browse: { ...DEFAULT_GAMEPAD_BINDINGS.browse },
      player: { ...DEFAULT_GAMEPAD_BINDINGS.player },
    },
    remote: {
      browse: { ...DEFAULT_REMOTE_BINDINGS.browse },
      player: { ...DEFAULT_REMOTE_BINDINGS.player },
    },
  };
}

function normalizePadView(savedView, defaults) {
  const out = {};
  const validIndices = new Set(GAMEPAD_BUTTONS.map((b) => b.index));
  for (const [actionId, defIdx] of Object.entries(defaults)) {
    const raw = savedView?.[actionId];
    if (raw === null) out[actionId] = null;
    else {
      const idx = Number(raw);
      out[actionId] = Number.isInteger(idx) && validIndices.has(idx) ? idx : defIdx;
    }
  }
  return out;
}

function normalizeRemoteView(savedView, defaults) {
  const out = {};
  for (const [actionId, defKey] of Object.entries(defaults)) {
    const raw = savedView?.[actionId];
    if (raw === null || raw === '') out[actionId] = null;
    else if (typeof raw === 'string' && !SYSTEM_REMOTE_KEYS.has(raw.trim())) {
      out[actionId] = raw.trim().slice(0, 32);
    } else {
      out[actionId] = defKey;
    }
  }
  return out;
}

export function normalizeInputBindings(saved = {}) {
  const defaults = defaultInputBindings();
  const values = saved && typeof saved === 'object' ? saved : {};
  const kbIn = values.keyboard && typeof values.keyboard === 'object' ? values.keyboard : {};
  const keyboard = {};
  for (const action of CONFIGURABLE_ACTIONS) {
    const entry = kbIn[action.id];
    if (entry && typeof entry === 'object') {
      const parsed = entry.chord === '' ? null : parseChord(entry.chord);
      keyboard[action.id] = {
        chord: entry.chord === '' ? '' : (parsed ? parsed.canonical : action.defaultChord),
        enabled: entry.enabled !== false,
      };
    } else {
      keyboard[action.id] = defaults.keyboard[action.id];
    }
  }
  return {
    keyboard,
    gamepad: {
      browse: normalizePadView(values.gamepad?.browse, DEFAULT_GAMEPAD_BINDINGS.browse),
      player: normalizePadView(values.gamepad?.player, DEFAULT_GAMEPAD_BINDINGS.player),
    },
    remote: {
      browse: normalizeRemoteView(values.remote?.browse, DEFAULT_REMOTE_BINDINGS.browse),
      player: normalizeRemoteView(values.remote?.player, DEFAULT_REMOTE_BINDINGS.player),
    },
  };
}

export function loadInputBindings(reader = readValue) {
  return normalizeInputBindings(reader(bindingsStorageKey, {}));
}

export function saveInputBindings(next, writer = writeValue) {
  const normalized = normalizeInputBindings(next);
  writer(bindingsStorageKey, normalized);
  return normalized;
}

export function resetInputBindings(writer = writeValue) {
  const defaults = defaultInputBindings();
  writer(bindingsStorageKey, defaults);
  return defaults;
}

export function effectiveChordMap(bindings) {
  const map = {};
  const kb = bindings?.keyboard ?? {};
  for (const action of CONFIGURABLE_ACTIONS) {
    const entry = kb[action.id];
    if (!entry) map[action.id] = action.defaultChord;
    else if (entry.enabled === false || !entry.chord) map[action.id] = '';
    else map[action.id] = entry.chord;
  }
  return map;
}

export function isConfigurableAction(id) {
  return ACTION_IDS.has(id);
}
