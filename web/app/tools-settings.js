import { readValue, writeValue } from '../data/local-store.js';

// Local persisted preferences for small tools (SMALL-TOOLS 0.1, F135).

export const FLASHLIGHT_COLORS = Object.freeze(['white', 'warm', 'red', 'amber', 'green', 'blue']);
export const FLASHLIGHT_STEPS = Object.freeze([0.2, 0.4, 0.6, 0.8, 1.0]);
export const MIRROR_ZOOM_PRESETS = Object.freeze([1, 2, 3, 5]);
export const MINI_GAME_SKINS = Object.freeze(['geometric', 'contrast', 'blueprint']);
export const CALC_LAYOUTS = Object.freeze(['standard', 'scientific', 'compact']);
export const CALC_FONT_SIZES = Object.freeze(['small', 'medium', 'large']);

const storageKey = 'tools-settings';

export const defaultToolsSettings = Object.freeze({
  miniGameEnabled: false,
  mirrorFlipped: true,
  mirrorBacklight: true,
  mirrorZoom: 1,
  flashlightColor: 'white',
  flashlightIntensity: 5,
  miniGameSkin: 'geometric',
  calcThousands: true,
  calcFontSize: 'medium',
  calcLayout: 'standard',
});

export function normalizeToolsSettings(saved = {}) {
  const values = saved && typeof saved === 'object' ? saved : {};
  const intensityRaw = Number(values.flashlightIntensity);
  const intensity = Number.isInteger(intensityRaw) && intensityRaw >= 1 && intensityRaw <= 5
    ? intensityRaw
    : defaultToolsSettings.flashlightIntensity;
  const zoomRaw = Number(values.mirrorZoom);
  const zoom = MIRROR_ZOOM_PRESETS.includes(zoomRaw) ? zoomRaw : defaultToolsSettings.mirrorZoom;
  return {
    miniGameEnabled: values.miniGameEnabled === true,
    mirrorFlipped: values.mirrorFlipped !== false,
    mirrorBacklight: values.mirrorBacklight !== false,
    mirrorZoom: zoom,
    flashlightColor: FLASHLIGHT_COLORS.includes(values.flashlightColor) ? values.flashlightColor : defaultToolsSettings.flashlightColor,
    flashlightIntensity: intensity,
    miniGameSkin: MINI_GAME_SKINS.includes(values.miniGameSkin) ? values.miniGameSkin : defaultToolsSettings.miniGameSkin,
    calcThousands: values.calcThousands !== false,
    calcFontSize: CALC_FONT_SIZES.includes(values.calcFontSize) ? values.calcFontSize : defaultToolsSettings.calcFontSize,
    calcLayout: CALC_LAYOUTS.includes(values.calcLayout) ? values.calcLayout : defaultToolsSettings.calcLayout,
  };
}

export function loadToolsSettings() {
  return normalizeToolsSettings(readValue(storageKey, {}));
}

export function saveToolsSettings(next) {
  const normalized = normalizeToolsSettings(next);
  writeValue(storageKey, normalized);
  return normalized;
}
