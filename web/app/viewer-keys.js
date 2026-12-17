import { CONFIGURABLE_ACTIONS, matchesChord } from './input-bindings.js';

// The viewer rows of VIEWER-KEYBOARD (INPUT-PARITY 0.9) that this surface offers. Letters are read
// from the physical key (`code`), so they work on every layout (INPUT-CHORD rule 1). A chord with
// Ctrl, Alt or the platform key stays the browser's unless explicitly customized.

const letterCommands = Object.freeze({
  KeyY: 'random',
  KeyN: 'jump',
  KeyG: 'toggleGrid',
  KeyF: 'fullscreen',
  KeyS: 'slideshow',
  KeyI: 'randomSlideshow',
  KeyU: 'undo',
  KeyH: 'toggleFavourite',
});

const playerActionIds = new Set(
  CONFIGURABLE_ACTIONS.filter((a) => a.scope === 'player').map((a) => a.id),
);

// The player rows of the same table: on a video or audio view. Ctrl+arrows exist only there; any
// other chord with Ctrl stays the browser's.
function playerCommand({ key, code, shiftKey, ctrlKey }) {
  if (ctrlKey) {
    if (shiftKey) return null;
    return { ArrowLeft: 'seekBack60', ArrowRight: 'seekForward60', ArrowUp: 'volumeUp', ArrowDown: 'volumeDown' }[key] ?? null;
  }
  if (key === 'MediaPlayPause') return 'playPause';
  if (key === 'ArrowLeft') return shiftKey ? 'seekBack3' : 'seekBack10';
  if (key === 'ArrowRight') return shiftKey ? 'seekForward3' : 'seekForward10';
  if (shiftKey) return code === 'KeyL' ? 'abLoop' : null;
  if (key === ' ' || code === 'KeyK') return 'playPause';
  return {
    BracketLeft: 'slower', BracketRight: 'faster', Backslash: 'normalSpeed',
    Period: 'frameForward', Comma: 'frameBack', KeyM: 'mute',
    KeyA: 'cycleAudioTrack', KeyV: 'cycleSubtitleTrack', KeyB: 'toggleBlackScreen', KeyP: 'togglePip',
  }[code] ?? null;
}

function defaultViewerCommand(event, isPlayer) {
  if (event.altKey || event.metaKey) return null;
  if (isPlayer) {
    const command = playerCommand(event);
    if (command || event.ctrlKey) return command;
  }
  if (event.ctrlKey) return null;
  const { key, code, shiftKey } = event;
  switch (key) {
    case 'PageDown': return shiftKey ? 'forward100' : 'next';
    case 'PageUp': return shiftKey ? 'back100' : 'previous';
    case 'Home': return 'first';
    case 'End': return 'last';
    case 'ArrowUp': return 'back10';
    case 'ArrowDown': return 'forward10';
    case 'ArrowRight': return isPlayer ? null : 'next';
    case 'ArrowLeft': return isPlayer ? null : 'previous';
    case ' ': return isPlayer || shiftKey ? null : 'next';
    case 'F2':
    case 'F6': return shiftKey ? null : 'rename';
    case 'F4': return 'chooseFromList';
    case 'Delete': return shiftKey ? 'deletePermanent' : 'deleteTrash';
    case 'Escape': return 'back';
    default: break;
  }
  if (code === 'KeyD') return shiftKey ? 'deletePermanent' : 'deleteTrash';
  if (code === 'NumpadAdd' || key === '+' || key === '=') return 'zoomIn';
  if (code === 'NumpadSubtract' || key === '-') return 'zoomOut';
  if (code === 'NumpadDivide') return 'fit';
  if (code === 'NumpadMultiply') return 'actualSize';
  if (code === 'KeyR') return shiftKey ? 'rotateLeft' : 'rotateRight';
  if (!shiftKey && letterCommands[code]) return letterCommands[code];
  return null;
}

export function viewerCommand(event, { isPlayer = false, customBindings = null } = {}) {
  const kb = customBindings?.keyboard;
  if (kb && typeof kb === 'object') {
    for (const action of CONFIGURABLE_ACTIONS) {
      if (!isPlayer && playerActionIds.has(action.id)) continue;
      const entry = kb[action.id];
      if (!entry || entry.enabled === false || !entry.chord) continue;
      if (entry.chord !== action.defaultChord && matchesChord(event, entry.chord)) {
        return action.id;
      }
    }
  }
  const fallback = defaultViewerCommand(event, isPlayer);
  if (!fallback || !kb || typeof kb !== 'object') return fallback;
  const entry = kb[fallback];
  if (!entry) return fallback;
  const action = CONFIGURABLE_ACTIONS.find((a) => a.id === fallback);
  if (!action) return fallback;
  if (entry.enabled === false || entry.chord !== action.defaultChord) return null;
  return fallback;
}

// The ten destination slots of VIEWER-KEYBOARD: the top-row digits and the keypad digits, read
// from the physical key so every layout works. Shift+digit stays separated for destinationCopySlot.
export function destinationSlot(event) {
  if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return null;
  const match = /^(Digit|Numpad)([0-9])$/u.exec(event.code ?? '');
  if (!match) return null;
  // With Num Lock off a keypad key is End, PageDown and the rest, and stays navigation.
  if (match[1] === 'Numpad' && event.key !== match[2]) return null;
  return match[2];
}

// Shift + top-row digit (matrix row 57, F057): copies the current file into destination folder N.
// Uses top-row Digit0..9 only, because Shift+Numpad1 arrives as End on Windows.
export function destinationCopySlot(event) {
  if (!event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return null;
  const match = /^Digit([0-9])$/u.exec(event.code ?? '');
  return match ? match[1] : null;
}

export const destinationSlots = Object.freeze(['1', '2', '3', '4', '5', '6', '7', '8', '9', '0']);

// Chords as INPUT-CHORD rule 5 shows them: Latin modifier names, `+` between keys.
export const commandChords = Object.freeze({
  next: 'PageDown',
  previous: 'PageUp',
  random: 'Y',
  jump: 'N',
  zoomIn: '+',
  zoomOut: '-',
  rotateRight: 'R',
  rotateLeft: 'Shift+R',
  fullscreen: 'F',
  slideshow: 'S',
  randomSlideshow: 'I',
  back: 'Esc',
  playPause: 'K',
  seekBack10: 'Left',
  seekForward10: 'Right',
  slower: '[',
  faster: ']',
  normalSpeed: '\\',
  frameForward: '.',
  frameBack: ',',
  abLoop: 'Shift+L',
  mute: 'M',
  cycleAudioTrack: 'A',
  cycleSubtitleTrack: 'V',
  toggleBlackScreen: 'B',
  volumeUp: 'Ctrl+Up',
  volumeDown: 'Ctrl+Down',
  rename: 'F2 / F6',
  deleteTrash: 'Delete',
  deletePermanent: 'Shift+Delete',
  undo: 'U',
  toggleFavourite: 'H',
  copyToSlot: 'Shift+1..0',
});

export function effectiveCommandChords(customBindings = null) {
  if (!customBindings?.keyboard) return commandChords;
  const out = { ...commandChords };
  for (const action of CONFIGURABLE_ACTIONS) {
    const entry = customBindings.keyboard[action.id];
    if (!entry) continue;
    out[action.id] = entry.enabled === false ? '' : entry.chord;
  }
  return Object.freeze(out);
}

export function readerCommand(event) {
  if (!event) return null;
  if (event.ctrlKey && !event.altKey && !event.metaKey && event.code === 'KeyF') return 'find';
  if (event.altKey && !event.ctrlKey && !event.metaKey) {
    if (event.key === 'ArrowLeft') return 'htmlBack';
    if (event.key === 'ArrowRight') return 'htmlForward';
    return null;
  }
  if (event.ctrlKey || event.metaKey) return null;
  if (event.key === 'PageUp') return 'readerPrev';
  if (event.key === 'PageDown') return 'readerNext';
  if (event.key === 'Escape') return 'closePanel';
  return null;
}

// Animated image shortcuts in the local viewer (FMSWEB-0149): Space toggles play/pause,
// Comma and Period step one frame back or forward.
export function animationCommand(event) {
  if (!event || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return null;
  if (event.key === ' ' || event.code === 'Space') return 'animPlayPause';
  if (event.code === 'Comma' || event.key === ',') return 'animStepBack';
  if (event.code === 'Period' || event.key === '.') return 'animStepForward';
  return null;
}
