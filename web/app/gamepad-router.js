import { GAMEPAD_SYSTEM_BUTTON, SYSTEM_REMOTE_KEYS } from './input-bindings.js';

// Gamepad API poller and TV-remote key dispatcher (F143).
// Gamepad polling runs only while at least one gamepad is connected; Guide (button 16)
// and system remote Home/Power keys are never intercepted.

const REPEAT_INITIAL_MS = 420;
const REPEAT_STEADY_MS = 140;
const REPEAT_FAST_MS = 70;
const REPEAT_FAST_AFTER_MS = 1400;
const STICK_DEADZONE = 0.55;

const REMOTE_KNOWN_KEYS = new Set([
  'GoBack', 'BrowserBack', 'MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop',
  'MediaRewind', 'MediaFastForward', 'MediaTrackNext', 'MediaTrackPrevious',
  'ChannelUp', 'ChannelDown', 'ContextMenu', 'Info', 'ColorF0Red', 'ColorF1Green',
  'ColorF2Yellow', 'ColorF3Blue',
]);

export function isRemoteNavigationEvent(event) {
  if (!event || typeof event !== 'object') return false;
  return REMOTE_KNOWN_KEYS.has(event.key) || SYSTEM_REMOTE_KEYS.has(event.key);
}

// Resolves a TV-remote key event into { action, direction, reserved, key }.
export function resolveRemoteKeyAction(event, { bindings, context = 'browse', isEditable = false } = {}) {
  if (!event || typeof event.key !== 'string') return null;
  if (SYSTEM_REMOTE_KEYS.has(event.key)) {
    return { action: null, reserved: true, key: event.key };
  }
  if (isEditable) return null;
  const view = context === 'player' ? 'player' : 'browse';
  const viewMap = bindings?.remote?.[view] ?? {};
  for (const [actionId, boundKey] of Object.entries(viewMap)) {
    if (boundKey && boundKey === event.key) {
      return { action: actionId, reserved: false, key: event.key };
    }
  }
  if (event.key === 'MediaPlay' || event.key === 'MediaPause') {
    return { action: 'playPause', reserved: false, key: event.key };
  }
  return null;
}

export function createGamepadRouter({
  getBindings,
  getContext,
  onAction,
  onStateChange,
  win = globalThis.window,
  nav = globalThis.navigator,
  now = () => performance.now(),
} = {}) {
  const supported = typeof nav?.getGamepads === 'function';
  let rafHandle = null;
  let captureCallback = null;
  let connectedPads = [];
  const prevPressed = new Map();
  const heldDirs = new Map();

  function snapshotPads() {
    if (!supported) return [];
    const list = nav.getGamepads() ?? [];
    const out = [];
    for (const pad of list) {
      if (pad && pad.connected) out.push({ index: pad.index, id: pad.id });
    }
    return out;
  }

  function updateConnected(nextList) {
    const changed = nextList.length !== connectedPads.length
      || nextList.some((p, i) => connectedPads[i]?.index !== p.index || connectedPads[i]?.id !== p.id);
    connectedPads = nextList;
    if (changed) onStateChange?.({ supported, gamepads: connectedPads });
  }

  function emitDirection(dir) {
    onAction?.({ source: 'gamepad', action: 'move', direction: dir });
  }

  function handleHeldDirection(key, active, dir, ts) {
    if (!active) {
      heldDirs.delete(key);
      return;
    }
    const existing = heldDirs.get(key);
    if (!existing) {
      heldDirs.set(key, { start: ts, next: ts + REPEAT_INITIAL_MS });
      emitDirection(dir);
      return;
    }
    if (ts >= existing.next) {
      const heldFor = ts - existing.start;
      const stepMs = heldFor >= REPEAT_FAST_AFTER_MS ? REPEAT_FAST_MS : REPEAT_STEADY_MS;
      existing.next = ts + stepMs;
      emitDirection(dir);
    }
  }

  function tick() {
    rafHandle = null;
    if (!supported) return;
    const rawPads = nav.getGamepads() ?? [];
    const activePads = [];
    const ts = now();
    const bindings = getBindings?.();
    const context = getContext?.() === 'player' ? 'player' : 'browse';
    const viewBindings = bindings?.gamepad?.[context] ?? {};

    for (const pad of rawPads) {
      if (!pad || !pad.connected) continue;
      activePads.push({ index: pad.index, id: pad.id });
      const prev = prevPressed.get(pad.index) ?? [];
      const buttons = pad.buttons ?? [];
      for (let idx = 0; idx < buttons.length; idx += 1) {
        const down = Boolean(buttons[idx]?.pressed);
        const wasDown = Boolean(prev[idx]);
        if (down && !wasDown) {
          if (idx === GAMEPAD_SYSTEM_BUTTON) {
            if (captureCallback) captureCallback({ buttonIndex: idx, reserved: true });
          } else if (captureCallback) {
            const cb = captureCallback;
            captureCallback = null;
            cb({ buttonIndex: idx, reserved: false });
          } else if (idx >= 12 && idx <= 15) {
            // D-pad buttons handled via hold-repeat below.
          } else {
            for (const [actionId, boundIdx] of Object.entries(viewBindings)) {
              if (boundIdx === idx) {
                onAction?.({ source: 'gamepad', action: actionId, buttonIndex: idx });
              }
            }
          }
        }
        prev[idx] = down;
      }
      prevPressed.set(pad.index, prev);

      if (!captureCallback) {
        const axes = pad.axes ?? [];
        const axX = Number(axes[0] ?? 0);
        const axY = Number(axes[1] ?? 0);
        handleHeldDirection(`${pad.index}:up`, Boolean(buttons[12]?.pressed) || axY < -STICK_DEADZONE, 'up', ts);
        handleHeldDirection(`${pad.index}:down`, Boolean(buttons[13]?.pressed) || axY > STICK_DEADZONE, 'down', ts);
        handleHeldDirection(`${pad.index}:left`, Boolean(buttons[14]?.pressed) || axX < -STICK_DEADZONE, 'left', ts);
        handleHeldDirection(`${pad.index}:right`, Boolean(buttons[15]?.pressed) || axX > STICK_DEADZONE, 'right', ts);

        const rStickY = Number(axes[3] ?? 0);
        if (Math.abs(rStickY) > STICK_DEADZONE) {
          const rightKey = `${pad.index}:rstick:${rStickY < 0 ? 'up' : 'down'}`;
          const existing = heldDirs.get(rightKey);
          if (!existing || ts >= existing.next) {
            heldDirs.set(rightKey, { start: existing?.start ?? ts, next: ts + 180 });
            onAction?.({
              source: 'gamepad',
              action: context === 'player' ? 'volume' : 'page',
              direction: rStickY < 0 ? 'up' : 'down',
            });
          }
        } else {
          heldDirs.delete(`${pad.index}:rstick:up`);
          heldDirs.delete(`${pad.index}:rstick:down`);
        }
      }
    }

    updateConnected(activePads);
    if (activePads.length > 0 && typeof win?.requestAnimationFrame === 'function') {
      rafHandle = win.requestAnimationFrame(tick);
    }
  }

  function ensurePolling() {
    if (!supported || rafHandle !== null) return;
    if (connectedPads.length > 0 && typeof win?.requestAnimationFrame === 'function') {
      rafHandle = win.requestAnimationFrame(tick);
    }
  }

  function onConnected() {
    updateConnected(snapshotPads());
    ensurePolling();
  }

  function onDisconnected() {
    updateConnected(snapshotPads());
    if (connectedPads.length === 0 && rafHandle !== null && typeof win?.cancelAnimationFrame === 'function') {
      win.cancelAnimationFrame(rafHandle);
      rafHandle = null;
    }
  }

  if (supported && typeof win?.addEventListener === 'function') {
    win.addEventListener('gamepadconnected', onConnected);
    win.addEventListener('gamepaddisconnected', onDisconnected);
    updateConnected(snapshotPads());
    ensurePolling();
  }

  return {
    get state() {
      return { supported, gamepads: [...connectedPads] };
    },
    startCapture(cb) {
      captureCallback = cb;
      ensurePolling();
    },
    stopCapture() {
      captureCallback = null;
    },
    pollOnce: tick,
    dispose() {
      captureCallback = null;
      if (rafHandle !== null && typeof win?.cancelAnimationFrame === 'function') {
        win.cancelAnimationFrame(rafHandle);
        rafHandle = null;
      }
      if (typeof win?.removeEventListener === 'function') {
        win.removeEventListener('gamepadconnected', onConnected);
        win.removeEventListener('gamepaddisconnected', onDisconnected);
      }
    },
  };
}
