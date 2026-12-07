import { readValue, writeValue } from '../data/local-store.js';
import { projections, stereoEyes, stereoModes } from './stereo-projection.js';
import { defaultTouchZoneMap, normalizeTouchZoneMap } from './touch-zones.js';

// Local browsing & viewing preferences (rows 48, 50, 53, 57, 58, 61, 64, 69-79, 154, 157-159),
// stored under `fms-web.local-settings`.

export const swipeActions = Object.freeze(['delete', 'send', 'info', 'off']);
export const haloSpeeds = Object.freeze(['slow', 'medium', 'fast']);
export const conflictModes = Object.freeze(['skip', 'rename', 'overwrite']);
export const trashRetentionOptions = Object.freeze([1, 7, 30, 0]);
export const slotColorCount = 10;

export const subtitleFonts = Object.freeze(['sans', 'serif', 'mono']);
export const subtitleSizes = Object.freeze(['small', 'medium', 'large', 'xlarge']);
export const subtitleColors = Object.freeze(['white', 'yellow', 'cyan', 'green']);
export const playbackOrders = Object.freeze(['next', 'repeat-one', 'shuffle', 'stop']);
export const audioBackdrops = Object.freeze(['wave-particles', 'equalizer-bars', 'video-backdrop', 'none']);
export const wavePalettes = Object.freeze(['DYNAMIC', 'GREEN', 'PINK', 'BLUE']);
export const stereoBalancePresets = Object.freeze(['center', 'left', 'right', 'custom']);
export const lyricsFontSizes = Object.freeze(['small', 'medium', 'large']);
export const videoFrameFormats = Object.freeze(['jpg', 'png']);
export const dimClockHourModes = Object.freeze(['auto', '12h', '24h']);

const settingsKey = 'local-settings';

export function defaultSlotColor(slot) {
  const index = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'].indexOf(String(slot));
  return index >= 0 ? index + 1 : 1;
}

function normalizeSlotColors(saved) {
  const out = {};
  const digits = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'];
  for (const digit of digits) {
    const raw = Number(saved?.[digit]);
    out[digit] = Number.isInteger(raw) && raw >= 1 && raw <= slotColorCount ? raw : defaultSlotColor(digit);
  }
  return out;
}

function clampRange(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

export const defaultLocalSettings = Object.freeze({
  infoOverlay: false,
  perspectiveBars: false,
  perspectiveHalo: false,
  perspectiveAnimated: true,
  perspectiveSpeed: 'medium',
  swipeLeft: 'delete',
  swipeRight: 'send',
  watchEnabled: true,
  destOverlay: false,
  advanceAfterCopy: true,
  copyConflict: 'skip',
  moveConflict: 'skip',
  trashRetentionDays: 7,
  slotColors: Object.freeze({ 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8, 9: 9, 0: 10 }),
  preferredAudioLang: '',
  preferredSubtitleLang: '',
  subtitleFont: 'sans',
  subtitleSize: 'medium',
  subtitleColor: 'white',
  playbackOrder: 'next',
  sleepFadeOut: true,
  touchZonesEnabled: true,
  touchZoneMap: defaultTouchZoneMap,
  keepScreenOnPlayback: true,
  audioBackdrop: 'wave-particles',
  wavePalette: 'DYNAMIC',
  activeVideoBackdropId: '',
  audioMono: false,
  stereoBalance: 'center',
  stereoBalanceValue: 0,
  videoHue: 0,
  videoBrightness: 0,
  stereoMode: 'auto',
  stereoProjection: 'auto',
  stereoEye: 'left',
  stereoSingleEyePhoto: false,
  vrDepth: 0,
  vrFpsOverlay: false,
  allowOnlineAudioLookup: false,
  lyricsFontSize: 'medium',
  videoFrameFormat: 'jpg',
  videoFrameIncludeTimecode: true,
  dimClockShowSeconds: false,
  dimClockHour12: 'auto',
  dimClockShowBattery: true,
});

export function normalizeLocalSettings(saved = {}) {
  const values = saved && typeof saved === 'object' ? saved : {};
  const retention = Number(values.trashRetentionDays);
  const balancePreset = stereoBalancePresets.includes(values.stereoBalance) ? values.stereoBalance : 'center';
  const presetVal = balancePreset === 'left' ? -0.4 : balancePreset === 'right' ? 0.4 : balancePreset === 'center' ? 0 : null;
  const balanceVal = presetVal !== null ? presetVal : clampRange(values.stereoBalanceValue, -1, 1, 0);

  return {
    infoOverlay: values.infoOverlay === true,
    perspectiveBars: values.perspectiveBars === true,
    perspectiveHalo: values.perspectiveHalo === true,
    perspectiveAnimated: values.perspectiveAnimated !== false,
    perspectiveSpeed: haloSpeeds.includes(values.perspectiveSpeed) ? values.perspectiveSpeed : 'medium',
    swipeLeft: swipeActions.includes(values.swipeLeft) ? values.swipeLeft : 'delete',
    swipeRight: swipeActions.includes(values.swipeRight) ? values.swipeRight : 'send',
    watchEnabled: values.watchEnabled !== false,
    destOverlay: values.destOverlay === true,
    advanceAfterCopy: values.advanceAfterCopy !== false,
    copyConflict: conflictModes.includes(values.copyConflict) ? values.copyConflict : 'skip',
    moveConflict: conflictModes.includes(values.moveConflict) ? values.moveConflict : 'skip',
    trashRetentionDays: trashRetentionOptions.includes(retention) ? retention : 7,
    slotColors: normalizeSlotColors(values.slotColors),
    preferredAudioLang: typeof values.preferredAudioLang === 'string' ? values.preferredAudioLang.trim().slice(0, 12) : '',
    preferredSubtitleLang: typeof values.preferredSubtitleLang === 'string' ? values.preferredSubtitleLang.trim().slice(0, 12) : '',
    subtitleFont: subtitleFonts.includes(values.subtitleFont) ? values.subtitleFont : 'sans',
    subtitleSize: subtitleSizes.includes(values.subtitleSize) ? values.subtitleSize : 'medium',
    subtitleColor: subtitleColors.includes(values.subtitleColor) ? values.subtitleColor : 'white',
    playbackOrder: playbackOrders.includes(values.playbackOrder) ? values.playbackOrder : 'next',
    sleepFadeOut: values.sleepFadeOut !== false,
    touchZonesEnabled: values.touchZonesEnabled !== false,
    touchZoneMap: normalizeTouchZoneMap(values.touchZoneMap),
    keepScreenOnPlayback: values.keepScreenOnPlayback !== false,
    audioBackdrop: audioBackdrops.includes(values.audioBackdrop) ? values.audioBackdrop : 'wave-particles',
    wavePalette: wavePalettes.includes(values.wavePalette) ? values.wavePalette : 'DYNAMIC',
    activeVideoBackdropId: typeof values.activeVideoBackdropId === 'string' ? values.activeVideoBackdropId.slice(0, 128) : '',
    audioMono: values.audioMono === true,
    stereoBalance: balancePreset,
    stereoBalanceValue: Math.round(balanceVal * 100) / 100,
    videoHue: Math.round(clampRange(values.videoHue, -180, 180, 0)),
    videoBrightness: Math.round(clampRange(values.videoBrightness, -50, 50, 0)),
    stereoMode: stereoModes.includes(values.stereoMode) ? values.stereoMode : 'auto',
    stereoProjection: projections.includes(values.stereoProjection) ? values.stereoProjection : 'auto',
    stereoEye: stereoEyes.includes(values.stereoEye) ? values.stereoEye : 'left',
    stereoSingleEyePhoto: values.stereoSingleEyePhoto === true,
    vrDepth: Math.round(clampRange(values.vrDepth, -0.05, 0.05, 0) * 1000) / 1000,
    vrFpsOverlay: values.vrFpsOverlay === true,
    allowOnlineAudioLookup: values.allowOnlineAudioLookup === true,
    lyricsFontSize: lyricsFontSizes.includes(values.lyricsFontSize) ? values.lyricsFontSize : 'medium',
    videoFrameFormat: videoFrameFormats.includes(values.videoFrameFormat) ? values.videoFrameFormat : 'jpg',
    videoFrameIncludeTimecode: values.videoFrameIncludeTimecode !== false,
    dimClockShowSeconds: values.dimClockShowSeconds === true,
    dimClockHour12: dimClockHourModes.includes(values.dimClockHour12) ? values.dimClockHour12 : 'auto',
    dimClockShowBattery: values.dimClockShowBattery !== false,
  };
}

export function loadLocalSettings() {
  return normalizeLocalSettings(readValue(settingsKey, {}));
}

export function saveLocalSettings(next) {
  const normalized = normalizeLocalSettings(next);
  writeValue(settingsKey, normalized);
  return normalized;
}
