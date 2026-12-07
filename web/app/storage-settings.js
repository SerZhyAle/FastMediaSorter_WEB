import { readValue, writeValue } from '../data/local-store.js';

// Storage page preferences (F145): thumbnail size tiers and owned cache budgets in MB.
// Stored under `fms-web.storage-settings`.

export const thumbnailSizeTiers = Object.freeze(['small', 'medium', 'large', 'xlarge']);

export const thumbnailTierPx = Object.freeze({
  small: 128,
  medium: 256,
  large: 384,
  xlarge: 512,
});

export const thumbnailTierRem = Object.freeze({
  small: '6rem',
  medium: '8rem',
  large: '11rem',
  xlarge: '14rem',
});

// 0 means default / no fixed application cap.
export const cacheBudgetOptionsMb = Object.freeze([0, 64, 128, 256, 512, 1024]);

const storageKey = 'storage-settings';

export const defaultStorageSettings = Object.freeze({
  thumbnailSizeTier: 'medium',
  thumbnailCacheBudgetMb: 0,
  decodeCacheBudgetMb: 0,
});

function normalizeBudget(value) {
  const n = Number(value);
  return cacheBudgetOptionsMb.includes(n) ? n : 0;
}

export function normalizeStorageSettings(saved = {}) {
  const values = saved && typeof saved === 'object' ? saved : {};
  return {
    thumbnailSizeTier: thumbnailSizeTiers.includes(values.thumbnailSizeTier) ? values.thumbnailSizeTier : 'medium',
    thumbnailCacheBudgetMb: normalizeBudget(values.thumbnailCacheBudgetMb),
    decodeCacheBudgetMb: normalizeBudget(values.decodeCacheBudgetMb),
  };
}

export function loadStorageSettings(reader = readValue) {
  return normalizeStorageSettings(reader(storageKey, {}));
}

export function saveStorageSettings(next, writer = writeValue) {
  const normalized = normalizeStorageSettings(next);
  writer(storageKey, normalized);
  return normalized;
}
