// Configurable 3x3 player touch zones, swipe navigation, and vertical edge brightness/volume
// bars (matrix row 72, F072; FMS_A AF:351, AF:352, AF:167; INPUT-PARITY 0.9 touch rules).

export const touchZoneActions = Object.freeze([
  'none',
  'playPause',
  'previous',
  'next',
  'seekBack10',
  'seekForward10',
  'mute',
  'toggleOverlay',
  'toggleBlackScreen',
  'fullscreen',
]);

export const defaultTouchZoneMap = Object.freeze([
  'previous', 'toggleOverlay', 'next',
  'seekBack10', 'playPause', 'seekForward10',
  'previous', 'toggleBlackScreen', 'next',
]);

export function normalizeTouchZoneMap(saved) {
  if (!Array.isArray(saved) || saved.length !== 9) return [...defaultTouchZoneMap];
  return saved.map((action, idx) => (touchZoneActions.includes(action) ? action : defaultTouchZoneMap[idx]));
}

// Maps normalized coordinates [0..1, 0..1] into row-major 3x3 index 0..8.
export function zoneIndexForPoint(relX, relY) {
  const col = Math.min(2, Math.max(0, Math.floor((Number(relX) || 0) * 3)));
  const row = Math.min(2, Math.max(0, Math.floor((Number(relY) || 0) * 3)));
  return row * 3 + col;
}

export function clampBrightnessDim(value) {
  return Math.max(0, Math.min(0.85, Number(value) || 0));
}

// Distinguishes tap (3x3 zone), horizontal swipe (INPUT-PARITY: left -> next, right -> previous),
// and vertical edge drag (left 25% -> brightness dim, right 25% -> volume).
export function classifyPlayerPointerGesture({
  startX,
  startY,
  endX,
  endY,
  stageWidth,
  stageHeight,
  moved = false,
  swipeThreshold = 56,
  dragThreshold = 14,
} = {}) {
  const w = Math.max(1, Number(stageWidth) || 1);
  const h = Math.max(1, Number(stageHeight) || 1);
  const dx = (Number(endX) || 0) - (Number(startX) || 0);
  const dy = (Number(endY) || 0) - (Number(startY) || 0);
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);

  if (absX >= swipeThreshold && absX > absY * 1.25) {
    return { kind: 'swipe', action: dx < 0 ? 'next' : 'previous' };
  }
  if (absY >= dragThreshold && absY > absX * 1.25) {
    const relStartX = (Number(startX) || 0) / w;
    if (relStartX <= 0.25) {
      return { kind: 'vertical', target: 'brightness', delta: -dy / h };
    }
    if (relStartX >= 0.75) {
      return { kind: 'vertical', target: 'volume', delta: -dy / h };
    }
  }
  if (!moved && absX < dragThreshold && absY < dragThreshold) {
    const relX = Math.min(0.999, Math.max(0, (Number(endX) || 0) / w));
    const relY = Math.min(0.999, Math.max(0, (Number(endY) || 0) / h));
    return { kind: 'tap', zone: zoneIndexForPoint(relX, relY) };
  }
  return { kind: 'none' };
}
