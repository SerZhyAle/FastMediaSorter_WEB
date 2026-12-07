import { readValue, writeValue } from '../data/local-store.js';

// In-app quick-launch state and safe deep-link helpers for APP-SHORTCUTS 0.1 (F133).

export const VALID_QUICK_SURFACES = Object.freeze([
  'local',
  'exchange',
  'broadcasts',
  'notes',
  'capture',
  'streams',
  'tools',
  'cloud',
]);

export const VALID_TOOL_IDS = Object.freeze([
  'shortcuts',
  'flashlight',
  'water-flashlight',
  'mirror',
  'torch',
  'stopwatch',
  'calculator',
  'tally',
  'game',
  'sos',
]);

const storageKey = 'quick-launch';
const maxRecent = 8;
const maxPinned = 20;

function normalizeRecent(items) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const id = typeof item?.id === 'string' ? item.id : '';
    if (!VALID_QUICK_SURFACES.includes(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, lastVisitedAt: Number(item?.lastVisitedAt) || 0 });
    if (out.length >= maxRecent) break;
  }
  return out;
}

function normalizePinned(items) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id: id.slice(0, 128),
      title: String(item?.title || id).slice(0, 120),
      mediaKind: String(item?.mediaKind || 'RADIO').slice(0, 24),
    });
    if (out.length >= maxPinned) break;
  }
  return out;
}

export function loadQuickLaunch() {
  const raw = readValue(storageKey, {});
  const data = raw && typeof raw === 'object' ? raw : {};
  return {
    recentSurfaces: normalizeRecent(data.recentSurfaces),
    pinnedStreams: normalizePinned(data.pinnedStreams),
  };
}

function saveQuickLaunch(state) {
  const normalized = {
    recentSurfaces: normalizeRecent(state?.recentSurfaces),
    pinnedStreams: normalizePinned(state?.pinnedStreams),
  };
  writeValue(storageKey, normalized);
  return normalized;
}

export function recordSurfaceVisit(surfaceId, timestamp = Date.now()) {
  if (!VALID_QUICK_SURFACES.includes(surfaceId)) return loadQuickLaunch();
  const current = loadQuickLaunch();
  const next = [
    { id: surfaceId, lastVisitedAt: Number(timestamp) || Date.now() },
    ...current.recentSurfaces.filter((item) => item.id !== surfaceId),
  ].slice(0, maxRecent);
  return saveQuickLaunch({ ...current, recentSurfaces: next });
}

export function removeRecentSurface(surfaceId) {
  const current = loadQuickLaunch();
  return saveQuickLaunch({
    ...current,
    recentSurfaces: current.recentSurfaces.filter((item) => item.id !== surfaceId),
  });
}

export function clearRecentSurfaces() {
  const current = loadQuickLaunch();
  return saveQuickLaunch({ ...current, recentSurfaces: [] });
}

export function pinStreamShortcut({ id, title, mediaKind = 'RADIO' }) {
  const cleanId = typeof id === 'string' ? id.trim() : '';
  if (!cleanId) return loadQuickLaunch();
  const current = loadQuickLaunch();
  const next = [
    { id: cleanId.slice(0, 128), title: String(title || cleanId).slice(0, 120), mediaKind: String(mediaKind || 'RADIO').slice(0, 24) },
    ...current.pinnedStreams.filter((item) => item.id !== cleanId),
  ].slice(0, maxPinned);
  return saveQuickLaunch({ ...current, pinnedStreams: next });
}

export function unpinStreamShortcut(id) {
  const current = loadQuickLaunch();
  return saveQuickLaunch({
    ...current,
    pinnedStreams: current.pinnedStreams.filter((item) => item.id !== id),
  });
}

export function syncPinnedStreams(streamList) {
  if (!Array.isArray(streamList)) return loadQuickLaunch();
  const current = loadQuickLaunch();
  const pinned = streamList
    .filter((item) => item && item.pinned === true && typeof item.id === 'string' && item.id.trim())
    .slice(0, maxPinned)
    .map((item) => ({
      id: item.id.trim().slice(0, 128),
      title: String(item.title || item.name || item.id).slice(0, 120),
      mediaKind: String(item.mediaKind || 'RADIO').slice(0, 24),
    }));
  return saveQuickLaunch({ ...current, pinnedStreams: pinned });
}

// Safe in-scope route builders: accept identifiers only, rejecting arbitrary URLs.
export function buildSafeStreamRoute(channelId) {
  const id = typeof channelId === 'string' ? channelId.trim() : '';
  if (!id || /^(https?|javascript|data):/iu.test(id)) return '#/streams';
  return `#/streams?channel=${encodeURIComponent(id.slice(0, 128))}`;
}

export function buildSafeToolRoute(toolId) {
  const id = typeof toolId === 'string' ? toolId.trim() : '';
  if (!VALID_TOOL_IDS.includes(id)) return '#/tools';
  return `#/tools?tool=${encodeURIComponent(id)}`;
}

export function describeShortcutCapability(supportInfo = {}) {
  const supported = supportInfo.supported === true;
  const standalone = supportInfo.standalone === true;
  if (!supported) {
    const reason = supportInfo.reason === 'ios-safari'
      ? 'ios-safari'
      : supportInfo.reason === 'old-safari'
        ? 'old-safari'
        : 'firefox';
    return Object.freeze({ supported: false, standalone, statusKey: reason });
  }
  return Object.freeze({
    supported: true,
    standalone,
    statusKey: standalone ? 'installed' : 'not-installed',
  });
}
