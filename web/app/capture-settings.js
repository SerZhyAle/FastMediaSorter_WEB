import { readValue, writeValue } from '../data/local-store.js';
import { ASPECT_RATIOS, CAMERA_SCENARIOS, clampZoom } from './capture-geometry.js';

// Capture preferences stored under `fms-web.capture-settings`.
// CAPTURE-OUTPUT 0.11 Part B item 1: geotagEnabled ALWAYS defaults to false.

const settingsKey = 'capture-settings';

export const defaultCaptureSettings = Object.freeze({
  deviceId: '',
  facingMode: 'environment',
  zoom: 1,
  aspectRatio: '16:9',
  gridEnabled: false,
  geotagEnabled: false,
  cameraAudioEnabled: true,
  screenAudioEnabled: false,
  scenario: 'none',
});

export function normalizeCaptureSettings(saved = {}) {
  const values = saved && typeof saved === 'object' ? saved : {};
  return {
    deviceId: typeof values.deviceId === 'string' ? values.deviceId.slice(0, 256) : '',
    facingMode: values.facingMode === 'user' ? 'user' : 'environment',
    zoom: clampZoom(values.zoom),
    aspectRatio: ASPECT_RATIOS.includes(values.aspectRatio) ? values.aspectRatio : '16:9',
    gridEnabled: values.gridEnabled === true,
    geotagEnabled: values.geotagEnabled === true,
    cameraAudioEnabled: values.cameraAudioEnabled !== false,
    screenAudioEnabled: values.screenAudioEnabled === true,
    scenario: CAMERA_SCENARIOS.includes(values.scenario) ? values.scenario : 'none',
  };
}

export function loadCaptureSettings() {
  return normalizeCaptureSettings(readValue(settingsKey, {}));
}

export function saveCaptureSettings(next) {
  const normalized = normalizeCaptureSettings(next);
  writeValue(settingsKey, normalized);
  return normalized;
}
