// Stereo 3D, VR180, 360 detection, per-file override store, and single-eye crop helpers
// (matrix rows 79 and 159, F079 and F159; FMS_A AF:171, AF:179, AF:182, AF:192, AF:193, AF:1264).

import { readValue, writeValue } from '../data/local-store.js';

const overrideStorageKey = 'stereo-overrides';
const maxOverrides = 200;

export const stereoModes = Object.freeze(['auto', 'mono', 'sbs', 'ou', 'anaglyph-sbs', 'anaglyph-ou']);
export const projections = Object.freeze(['auto', 'flat', '360', 'vr180']);
export const stereoEyes = Object.freeze(['left', 'right']);

export function detectStereoProjection(filename = '', width = 0, height = 0) {
  const upper = String(filename || '').toUpperCase();
  let stereo = 'mono';
  if (/(?:^|[._\-\s])(SBS|HSBS|FSBS|3DH|LR|RL)(?:$|[._\-\s])/u.test(upper)) stereo = 'sbs';
  else if (/(?:^|[._\-\s])(OU|HOU|TB|3DV)(?:$|[._\-\s])/u.test(upper)) stereo = 'ou';

  let projection = 'flat';
  if (/(?:^|[._\-\s])(VR180|180X180|_180|FISHEYE180)(?:$|[._\-\s])/u.test(upper)) projection = 'vr180';
  else if (/(?:^|[._\-\s])(360|EQUIRECT|SPHERE|PANO360)(?:$|[._\-\s])/u.test(upper)) projection = '360';
  else if (width > 0 && height > 0 && Math.abs(width / height - 2) < 0.05 && width >= 1024) {
    projection = '360';
  }

  return { stereo, projection };
}

// Resolves effective stereo and projection; animated GIFs remain uncropped per FMS_A AF:1264.
export function resolveEffectiveStereo({
  settingStereo = 'auto',
  settingProjection = 'auto',
  override = null,
  detected = { stereo: 'mono', projection: 'flat' },
  isAnimatedGif = false,
} = {}) {
  const rawStereo = override?.stereo && override.stereo !== 'auto'
    ? override.stereo
    : (settingStereo !== 'auto' ? settingStereo : detected.stereo);
  const rawProj = override?.projection && override.projection !== 'auto'
    ? override.projection
    : (settingProjection !== 'auto' ? settingProjection : detected.projection);
  if (isAnimatedGif) {
    return { stereo: 'mono', projection: 'flat' };
  }
  return { stereo: rawStereo || 'mono', projection: rawProj || 'flat' };
}

export function computeEyeCropTransform(stereo, eye = 'left') {
  const right = eye === 'right';
  if (stereo === 'sbs') {
    return { widthScale: 2, heightScale: 1, offsetXPercent: right ? -50 : 0, offsetYPercent: 0 };
  }
  if (stereo === 'ou') {
    return { widthScale: 1, heightScale: 2, offsetXPercent: 0, offsetYPercent: right ? -50 : 0 };
  }
  return null;
}

export function loadStereoOverrides() {
  const saved = readValue(overrideStorageKey, {});
  return saved && typeof saved === 'object' ? saved : {};
}

export function saveStereoOverride(fileKey, value) {
  if (!fileKey) return {};
  const map = { ...loadStereoOverrides() };
  if (!value || (value.stereo === 'auto' && value.projection === 'auto')) {
    delete map[fileKey];
  } else {
    map[fileKey] = {
      stereo: stereoModes.includes(value.stereo) ? value.stereo : 'auto',
      projection: projections.includes(value.projection) ? value.projection : 'auto',
    };
  }
  const keys = Object.keys(map);
  if (keys.length > maxOverrides) {
    for (const k of keys.slice(0, keys.length - maxOverrides)) delete map[k];
  }
  writeValue(overrideStorageKey, map);
  return map;
}

export function clearStereoOverride(fileKey) {
  return saveStereoOverride(fileKey, null);
}
