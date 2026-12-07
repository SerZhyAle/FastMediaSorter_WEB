import { kindGroups, sortKeys } from './browse.js';
import { defaultInterval, normalizeInterval } from './slideshow.js';
import { cacheBudgetOptionsMb, thumbnailSizeTiers } from './storage-settings.js';
import {
  audioBackdrops,
  conflictModes,
  haloSpeeds,
  playbackOrders,
  swipeActions,
  videoFrameFormats,
} from './local-settings.js';
import { projections, stereoModes } from './stereo-projection.js';

// SETTINGS-BACKUP 0.2 shared-key registry (sza-settings-backup 1.0, 41 shared keys)
// and allowlisted fms-web product extension key lists.

export const CANONICAL_EXCLUDED_CATEGORIES = Object.freeze([
  'credentials',
  'passwords',
  'pins',
  'tokens',
  'privateKeys',
  'deviceKeys',
  'serverConnections',
  'secretUrls',
  'localPaths',
  'folderHandles',
  'history',
  'trash',
  'installState',
]);

const REGISTRY_LANGUAGES = new Set([
  'en', 'ru', 'uk', 'de', 'fr', 'es', 'it', 'pt', 'pl', 'tr', 'ja', 'ko', 'zh',
]);
const WEB_LANGUAGES = new Set(['en', 'ru', 'uk']);
const WEB_THEMES = new Set(['system', 'light', 'dark']);

const REGISTRY_SORT_KEYS = new Set(['name', 'date', 'size', 'type']);
const REGISTRY_MEDIA_KINDS = new Set(['image', 'video', 'audio', 'document', 'gif', 'other']);
const WEB_MEDIA_KINDS = new Set(kindGroups);
const REGISTRY_CONFLICT_MODES = new Set(['ask', 'skip', 'rename', 'overwrite']);

const END_ACTION_WIRE_TO_WEB = Object.freeze({
  next: 'next',
  repeatOne: 'repeat-one',
  shuffle: 'shuffle',
  stop: 'stop',
});
const END_ACTION_WEB_TO_WIRE = Object.freeze({
  next: 'next',
  'repeat-one': 'repeatOne',
  shuffle: 'shuffle',
  stop: 'stop',
});

const BACKDROP_WIRE_TO_WEB = Object.freeze({
  waveParticles: 'wave-particles',
  equalizerBars: 'equalizer-bars',
  videoBackdrop: 'video-backdrop',
  none: 'none',
});
const BACKDROP_WEB_TO_WIRE = Object.freeze({
  'wave-particles': 'waveParticles',
  'equalizer-bars': 'equalizerBars',
  'video-backdrop': 'videoBackdrop',
  none: 'none',
});

const STEREO_WIRE_TO_WEB = Object.freeze({
  auto: 'auto',
  mono: 'mono',
  sbs: 'sbs',
  ou: 'ou',
  anaglyphSbs: 'anaglyph-sbs',
  anaglyphOu: 'anaglyph-ou',
});
const STEREO_WEB_TO_WIRE = Object.freeze({
  auto: 'auto',
  mono: 'mono',
  sbs: 'sbs',
  ou: 'ou',
  'anaglyph-sbs': 'anaglyphSbs',
  'anaglyph-ou': 'anaglyphOu',
});

const POSITIVE_BUDGET_OPTIONS = cacheBudgetOptionsMb.filter((v) => v > 0);

// All 41 shared stable keys from SETTINGS-BACKUP 0.2 SHARED-KEY-REGISTRY.md section 3.
export const SHARED_KEY_REGISTRY = Object.freeze({
  'ui.language': Object.freeze({ type: 'string', supported: true }),
  'ui.theme': Object.freeze({ type: 'string', supported: true }),
  'ui.reduceMotion': Object.freeze({ type: 'boolean', supported: false }),
  'ui.keepScreenOnPlayback': Object.freeze({ type: 'boolean', supported: true }),
  'browse.viewMode': Object.freeze({ type: 'string', supported: true }),
  'browse.sortKey': Object.freeze({ type: 'string', supported: true }),
  'browse.sortDescending': Object.freeze({ type: 'boolean', supported: true }),
  'browse.mediaKinds': Object.freeze({ type: 'stringArray', supported: true }),
  'browse.showHiddenFiles': Object.freeze({ type: 'boolean', supported: false }),
  'browse.includeSubfolders': Object.freeze({ type: 'boolean', supported: false }),
  'browse.swipeLeftAction': Object.freeze({ type: 'string', supported: true }),
  'browse.swipeRightAction': Object.freeze({ type: 'string', supported: true }),
  'sorting.advanceAfterCopy': Object.freeze({ type: 'boolean', supported: true }),
  'sorting.copyConflict': Object.freeze({ type: 'string', supported: true }),
  'sorting.moveConflict': Object.freeze({ type: 'string', supported: true }),
  'sorting.useTrash': Object.freeze({ type: 'boolean', supported: false }),
  'sorting.confirmDelete': Object.freeze({ type: 'string', supported: false }),
  'viewer.letterboxExtension': Object.freeze({ type: 'boolean', supported: true }),
  'viewer.letterboxHalo': Object.freeze({ type: 'boolean', supported: true }),
  'viewer.letterboxHaloAnimated': Object.freeze({ type: 'boolean', supported: true }),
  'viewer.letterboxHaloSpeed': Object.freeze({ type: 'string', supported: true }),
  'viewer.touchZonesEnabled': Object.freeze({ type: 'boolean', supported: true }),
  'viewer.resumeLastPlayback': Object.freeze({ type: 'boolean', supported: false }),
  'slideshow.intervalSec': Object.freeze({ type: 'integer', supported: true }),
  'slideshow.backgroundMusicEnabled': Object.freeze({ type: 'boolean', supported: false }),
  'playback.preferredAudioLanguage': Object.freeze({ type: 'string', supported: true }),
  'playback.preferredSubtitleLanguage': Object.freeze({ type: 'string', supported: true }),
  'playback.endAction': Object.freeze({ type: 'string', supported: true }),
  'playback.audioBackdrop': Object.freeze({ type: 'string', supported: true }),
  'playback.allowOnlineAudioLookup': Object.freeze({ type: 'boolean', supported: true }),
  'playback.controlsAutoHideSec': Object.freeze({ type: 'integer', supported: false }),
  'vr.stereoMode': Object.freeze({ type: 'string', supported: true }),
  'vr.stereoProjection': Object.freeze({ type: 'string', supported: true }),
  'vr.singleEyePhoto': Object.freeze({ type: 'boolean', supported: true }),
  'vr.showFpsOverlay': Object.freeze({ type: 'boolean', supported: true }),
  'capture.videoFrameFormat': Object.freeze({ type: 'string', supported: true }),
  'storage.thumbnailSizeTier': Object.freeze({ type: 'string', supported: true }),
  'storage.thumbnailCacheBudgetMb': Object.freeze({ type: 'integer', supported: true }),
  'storage.decodeCacheBudgetMb': Object.freeze({ type: 'integer', supported: true }),
  'programs.enableFeedback': Object.freeze({ type: 'boolean', supported: true }),
  'programs.dimClockEnabled': Object.freeze({ type: 'boolean', supported: false }),
});

export const WEB_ONLY_PREF_KEYS = Object.freeze(['inputProfile', 'size']);

// Allowlisted product-only localSettings keys; excludes activeVideoBackdropId (local resource ID).
export const WEB_ONLY_LOCAL_SETTINGS_KEYS = Object.freeze([
  'infoOverlay',
  'watchEnabled',
  'destOverlay',
  'trashRetentionDays',
  'slotColors',
  'subtitleFont',
  'subtitleSize',
  'subtitleColor',
  'sleepFadeOut',
  'touchZoneMap',
  'wavePalette',
  'audioMono',
  'stereoBalance',
  'stereoBalanceValue',
  'videoHue',
  'videoBrightness',
  'stereoEye',
  'vrDepth',
  'lyricsFontSize',
  'videoFrameIncludeTimecode',
  'dimClockShowSeconds',
  'dimClockHour12',
  'dimClockShowBattery',
]);

export function matchesPrimitiveType(value, type) {
  if (type === 'string') return typeof value === 'string';
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (type === 'stringArray') return Array.isArray(value) && value.every((item) => typeof item === 'string');
  return false;
}

function snapBudgetMb(value) {
  if (value <= 0) return { value: 0, degraded: value < 0 };
  if (cacheBudgetOptionsMb.includes(value)) return { value, degraded: false };
  if (value > 1024) return { value: 1024, degraded: true };
  let best = POSITIVE_BUDGET_OPTIONS[0];
  let bestDiff = Math.abs(best - value);
  for (const option of POSITIVE_BUDGET_OPTIONS.slice(1)) {
    const diff = Math.abs(option - value);
    if (diff < bestDiff) {
      best = option;
      bestDiff = diff;
    }
  }
  return { value: best, degraded: true };
}

export function snapshotToSharedSettings(snapshot) {
  const pref = snapshot.preferences;
  const ls = snapshot.localSettings;
  const lv = snapshot.localView;
  const st = snapshot.storageSettings;
  return {
    'ui.language': pref.language,
    'ui.theme': pref.theme,
    'ui.keepScreenOnPlayback': Boolean(ls.keepScreenOnPlayback),
    'browse.viewMode': lv.mode,
    'browse.sortKey': lv.sortKey,
    'browse.sortDescending': Boolean(lv.descending),
    'browse.mediaKinds': [...lv.kinds],
    'browse.swipeLeftAction': ls.swipeLeft,
    'browse.swipeRightAction': ls.swipeRight,
    'sorting.advanceAfterCopy': Boolean(ls.advanceAfterCopy),
    'sorting.copyConflict': ls.copyConflict,
    'sorting.moveConflict': ls.moveConflict,
    'viewer.letterboxExtension': Boolean(ls.perspectiveBars),
    'viewer.letterboxHalo': Boolean(ls.perspectiveHalo),
    'viewer.letterboxHaloAnimated': Boolean(ls.perspectiveAnimated),
    'viewer.letterboxHaloSpeed': ls.perspectiveSpeed,
    'viewer.touchZonesEnabled': Boolean(ls.touchZonesEnabled),
    'slideshow.intervalSec': snapshot.slideshow?.interval ?? defaultInterval,
    'playback.preferredAudioLanguage': ls.preferredAudioLang ?? '',
    'playback.preferredSubtitleLanguage': ls.preferredSubtitleLang ?? '',
    'playback.endAction': END_ACTION_WEB_TO_WIRE[ls.playbackOrder] ?? 'next',
    'playback.audioBackdrop': BACKDROP_WEB_TO_WIRE[ls.audioBackdrop] ?? 'waveParticles',
    'playback.allowOnlineAudioLookup': Boolean(ls.allowOnlineAudioLookup),
    'vr.stereoMode': STEREO_WEB_TO_WIRE[ls.stereoMode] ?? 'auto',
    'vr.stereoProjection': ls.stereoProjection,
    'vr.singleEyePhoto': Boolean(ls.stereoSingleEyePhoto),
    'vr.showFpsOverlay': Boolean(ls.vrFpsOverlay),
    'capture.videoFrameFormat': ls.videoFrameFormat,
    'storage.thumbnailSizeTier': st.thumbnailSizeTier,
    'storage.thumbnailCacheBudgetMb': st.thumbnailCacheBudgetMb,
    'storage.decodeCacheBudgetMb': st.decodeCacheBudgetMb,
    'programs.enableFeedback': Boolean(pref.enableFeedback),
  };
}

export function webOnlyExtensionFromSnapshot(snapshot) {
  const localOnly = {};
  for (const key of WEB_ONLY_LOCAL_SETTINGS_KEYS) {
    localOnly[key] = structuredClone(snapshot.localSettings[key]);
  }
  return {
    preferences: {
      inputProfile: snapshot.preferences.inputProfile,
      size: snapshot.preferences.size,
    },
    localSettings: localOnly,
    inputBindings: structuredClone(snapshot.inputBindings),
  };
}

function setSectionKey(targetPartial, section, field, value) {
  if (!targetPartial[section]) targetPartial[section] = {};
  targetPartial[section][field] = value;
}

function recordUnsupported(diagnostics, key) {
  diagnostics.skippedUnsupportedKeys.push(`settings.${key}`);
}

function recordInvalid(diagnostics, key) {
  diagnostics.skippedInvalidKeys.push(`settings.${key}`);
}

function recordDegraded(diagnostics, key) {
  diagnostics.degradedKeys.push(`settings.${key}`);
}

function applyConflictMode(key, value, field, targetPartial, diagnostics) {
  if (conflictModes.includes(value)) {
    setSectionKey(targetPartial, 'localSettings', field, value);
    diagnostics.sharedSettings[key] = value;
  } else if (REGISTRY_CONFLICT_MODES.has(value)) {
    setSectionKey(targetPartial, 'localSettings', field, 'skip');
    diagnostics.sharedSettings[key] = 'skip';
    recordDegraded(diagnostics, key);
  } else {
    recordInvalid(diagnostics, key);
  }
}

function applyMappedEnum(key, value, wireToWeb, allowedWebValues, section, field, targetPartial, diagnostics, unsupportedTokens = null) {
  const mapped = wireToWeb[value];
  if (mapped && allowedWebValues.includes(mapped)) {
    setSectionKey(targetPartial, section, field, mapped);
    diagnostics.sharedSettings[key] = value;
    return;
  }
  if (unsupportedTokens && unsupportedTokens.has(value)) {
    recordUnsupported(diagnostics, key);
  } else {
    recordInvalid(diagnostics, key);
  }
}

export function applySharedKeyToPartial(key, value, targetPartial, diagnostics) {
  switch (key) {
    case 'ui.language':
      if (WEB_LANGUAGES.has(value)) {
        setSectionKey(targetPartial, 'preferences', 'language', value);
        diagnostics.sharedSettings[key] = value;
      } else if (REGISTRY_LANGUAGES.has(value)) {
        recordUnsupported(diagnostics, key);
      } else {
        recordInvalid(diagnostics, key);
      }
      return;
    case 'ui.theme':
      if (WEB_THEMES.has(value)) {
        setSectionKey(targetPartial, 'preferences', 'theme', value);
        diagnostics.sharedSettings[key] = value;
      } else {
        recordInvalid(diagnostics, key);
      }
      return;
    case 'ui.keepScreenOnPlayback':
      setSectionKey(targetPartial, 'localSettings', 'keepScreenOnPlayback', value);
      diagnostics.sharedSettings[key] = value;
      return;
    case 'browse.viewMode':
      if (value === 'grid' || value === 'list') {
        setSectionKey(targetPartial, 'localView', 'mode', value);
        diagnostics.sharedSettings[key] = value;
      } else {
        recordInvalid(diagnostics, key);
      }
      return;
    case 'browse.sortKey':
      if (sortKeys.includes(value)) {
        setSectionKey(targetPartial, 'localView', 'sortKey', value);
        diagnostics.sharedSettings[key] = value;
      } else if (REGISTRY_SORT_KEYS.has(value)) {
        recordUnsupported(diagnostics, key);
      } else {
        recordInvalid(diagnostics, key);
      }
      return;
    case 'browse.sortDescending':
      setSectionKey(targetPartial, 'localView', 'descending', value);
      diagnostics.sharedSettings[key] = value;
      return;
    case 'browse.mediaKinds': {
      const seen = new Set();
      const kinds = [];
      let sawUnsupported = false;
      let sawInvalid = false;
      for (const token of value) {
        if (WEB_MEDIA_KINDS.has(token)) {
          if (!seen.has(token)) {
            seen.add(token);
            kinds.push(token);
          }
        } else if (REGISTRY_MEDIA_KINDS.has(token)) {
          sawUnsupported = true;
        } else {
          sawInvalid = true;
        }
      }
      if (sawUnsupported) recordUnsupported(diagnostics, key);
      if (sawInvalid) recordInvalid(diagnostics, key);
      if (value.length === 0 || kinds.length > 0) {
        setSectionKey(targetPartial, 'localView', 'kinds', kinds);
        diagnostics.sharedSettings[key] = kinds;
      }
      return;
    }
    case 'browse.swipeLeftAction':
      if (swipeActions.includes(value)) {
        setSectionKey(targetPartial, 'localSettings', 'swipeLeft', value);
        diagnostics.sharedSettings[key] = value;
      } else {
        recordInvalid(diagnostics, key);
      }
      return;
    case 'browse.swipeRightAction':
      if (swipeActions.includes(value)) {
        setSectionKey(targetPartial, 'localSettings', 'swipeRight', value);
        diagnostics.sharedSettings[key] = value;
      } else {
        recordInvalid(diagnostics, key);
      }
      return;
    case 'sorting.advanceAfterCopy':
      setSectionKey(targetPartial, 'localSettings', 'advanceAfterCopy', value);
      diagnostics.sharedSettings[key] = value;
      return;
    case 'sorting.copyConflict':
      applyConflictMode(key, value, 'copyConflict', targetPartial, diagnostics);
      return;
    case 'sorting.moveConflict':
      applyConflictMode(key, value, 'moveConflict', targetPartial, diagnostics);
      return;
    case 'viewer.letterboxExtension':
      setSectionKey(targetPartial, 'localSettings', 'perspectiveBars', value);
      diagnostics.sharedSettings[key] = value;
      return;
    case 'viewer.letterboxHalo':
      setSectionKey(targetPartial, 'localSettings', 'perspectiveHalo', value);
      diagnostics.sharedSettings[key] = value;
      return;
    case 'viewer.letterboxHaloAnimated':
      setSectionKey(targetPartial, 'localSettings', 'perspectiveAnimated', value);
      diagnostics.sharedSettings[key] = value;
      return;
    case 'viewer.letterboxHaloSpeed':
      if (haloSpeeds.includes(value)) {
        setSectionKey(targetPartial, 'localSettings', 'perspectiveSpeed', value);
        diagnostics.sharedSettings[key] = value;
      } else {
        recordInvalid(diagnostics, key);
      }
      return;
    case 'viewer.touchZonesEnabled':
      setSectionKey(targetPartial, 'localSettings', 'touchZonesEnabled', value);
      diagnostics.sharedSettings[key] = value;
      return;
    case 'slideshow.intervalSec': {
      const clamped = normalizeInterval(value);
      setSectionKey(targetPartial, 'slideshow', 'interval', clamped);
      diagnostics.sharedSettings[key] = clamped;
      if (clamped !== value) recordDegraded(diagnostics, key);
      return;
    }
    case 'playback.preferredAudioLanguage': {
      const trimmed = value.trim();
      const clamped = trimmed.slice(0, 12);
      setSectionKey(targetPartial, 'localSettings', 'preferredAudioLang', clamped);
      diagnostics.sharedSettings[key] = clamped;
      if (trimmed.length > 12) recordDegraded(diagnostics, key);
      return;
    }
    case 'playback.preferredSubtitleLanguage': {
      const trimmed = value.trim();
      const clamped = trimmed.slice(0, 12);
      setSectionKey(targetPartial, 'localSettings', 'preferredSubtitleLang', clamped);
      diagnostics.sharedSettings[key] = clamped;
      if (trimmed.length > 12) recordDegraded(diagnostics, key);
      return;
    }
    case 'playback.endAction':
      applyMappedEnum(key, value, END_ACTION_WIRE_TO_WEB, playbackOrders, 'localSettings', 'playbackOrder', targetPartial, diagnostics);
      return;
    case 'playback.audioBackdrop':
      applyMappedEnum(
        key,
        value,
        BACKDROP_WIRE_TO_WEB,
        audioBackdrops,
        'localSettings',
        'audioBackdrop',
        targetPartial,
        diagnostics,
        new Set(['photos']),
      );
      return;
    case 'playback.allowOnlineAudioLookup':
      setSectionKey(targetPartial, 'localSettings', 'allowOnlineAudioLookup', value);
      diagnostics.sharedSettings[key] = value;
      return;
    case 'vr.stereoMode':
      applyMappedEnum(key, value, STEREO_WIRE_TO_WEB, stereoModes, 'localSettings', 'stereoMode', targetPartial, diagnostics);
      return;
    case 'vr.stereoProjection':
      if (projections.includes(value)) {
        setSectionKey(targetPartial, 'localSettings', 'stereoProjection', value);
        diagnostics.sharedSettings[key] = value;
      } else {
        recordInvalid(diagnostics, key);
      }
      return;
    case 'vr.singleEyePhoto':
      setSectionKey(targetPartial, 'localSettings', 'stereoSingleEyePhoto', value);
      diagnostics.sharedSettings[key] = value;
      return;
    case 'vr.showFpsOverlay':
      setSectionKey(targetPartial, 'localSettings', 'vrFpsOverlay', value);
      diagnostics.sharedSettings[key] = value;
      return;
    case 'capture.videoFrameFormat':
      if (videoFrameFormats.includes(value)) {
        setSectionKey(targetPartial, 'localSettings', 'videoFrameFormat', value);
        diagnostics.sharedSettings[key] = value;
      } else {
        recordInvalid(diagnostics, key);
      }
      return;
    case 'storage.thumbnailSizeTier':
      if (thumbnailSizeTiers.includes(value)) {
        setSectionKey(targetPartial, 'storageSettings', 'thumbnailSizeTier', value);
        diagnostics.sharedSettings[key] = value;
      } else {
        recordInvalid(diagnostics, key);
      }
      return;
    case 'storage.thumbnailCacheBudgetMb': {
      const snapped = snapBudgetMb(value);
      setSectionKey(targetPartial, 'storageSettings', 'thumbnailCacheBudgetMb', snapped.value);
      diagnostics.sharedSettings[key] = snapped.value;
      if (snapped.degraded) recordDegraded(diagnostics, key);
      return;
    }
    case 'storage.decodeCacheBudgetMb': {
      const snapped = snapBudgetMb(value);
      setSectionKey(targetPartial, 'storageSettings', 'decodeCacheBudgetMb', snapped.value);
      diagnostics.sharedSettings[key] = snapped.value;
      if (snapped.degraded) recordDegraded(diagnostics, key);
      return;
    }
    case 'programs.enableFeedback':
      setSectionKey(targetPartial, 'preferences', 'enableFeedback', value);
      diagnostics.sharedSettings[key] = value;
      return;
    default:
      recordUnsupported(diagnostics, key);
  }
}
