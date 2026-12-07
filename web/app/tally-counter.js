import { readValue, writeValue } from '../data/local-store.js';

// Tally counter session with step increments, starting number, and dated finished history (SMALL-TOOLS 0.1 §2.2.8).

export const TALLY_STEPS = Object.freeze([3, 5, 10, 50, 100, 1000]);

const storageKey = 'tools-tally-state';
const maxHistory = 100;

function normalizeState(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const startValue = Number.isFinite(Number(data.startValue)) ? Math.trunc(Number(data.startValue)) : 0;
  const value = Number.isFinite(Number(data.value)) ? Math.trunc(Number(data.value)) : startValue;
  const history = Array.isArray(data.history)
    ? data.history
      .filter((h) => h && typeof h.id === 'string' && Number.isFinite(Number(h.value)))
      .slice(0, maxHistory)
      .map((h) => ({
        id: h.id,
        label: String(h.label || '').slice(0, 80),
        value: Math.trunc(Number(h.value)),
        startValue: Math.trunc(Number(h.startValue) || 0),
        finishedAt: String(h.finishedAt || ''),
      }))
    : [];
  return {
    label: String(data.label || '').slice(0, 80),
    startValue,
    value,
    history,
  };
}

export function createTallySession({ wallNow = () => new Date() } = {}) {
  let state = normalizeState(readValue(storageKey, {}));

  function persist() {
    writeValue(storageKey, state);
  }

  return {
    get state() {
      return {
        label: state.label,
        startValue: state.startValue,
        value: state.value,
        history: state.history.map((h) => ({ ...h })),
      };
    },

    increment(delta = 1) {
      const step = Math.trunc(Number(delta) || 1);
      state = { ...state, value: state.value + step };
      persist();
    },

    decrement(delta = 1) {
      const step = Math.trunc(Number(delta) || 1);
      state = { ...state, value: state.value - step };
      persist();
    },

    setStartValue(nextStart) {
      const parsed = Math.trunc(Number(nextStart) || 0);
      state = { ...state, startValue: parsed };
      persist();
    },

    setLabel(text) {
      state = { ...state, label: String(text ?? '').slice(0, 80) };
      persist();
    },

    reset() {
      state = { ...state, value: state.startValue };
      persist();
    },

    finishAndSave() {
      const entry = {
        id: `tally-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        label: state.label,
        value: state.value,
        startValue: state.startValue,
        finishedAt: wallNow().toISOString(),
      };
      state = {
        ...state,
        value: state.startValue,
        history: [entry, ...state.history].slice(0, maxHistory),
      };
      persist();
      return entry;
    },

    deleteHistoryItem(id) {
      state = {
        ...state,
        history: state.history.filter((h) => h.id !== id),
      };
      persist();
    },

    clearHistory() {
      state = { ...state, history: [] };
      persist();
    },

    exportHistoryText() {
      return state.history
        .map((h) => `${h.finishedAt} | ${h.label || '-'} | ${h.value} (start ${h.startValue})`)
        .join('\n');
    },
  };
}
