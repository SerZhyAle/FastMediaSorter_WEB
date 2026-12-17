import { readValue, removeValue, writeValue } from '../data/local-store.js';
import { kindGroups, sortKeys } from './browse.js';
import {
  DEFAULT_GAMEPAD_BINDINGS,
  DEFAULT_REMOTE_BINDINGS,
  GAMEPAD_BUTTONS,
  SYSTEM_REMOTE_KEYS,
  defaultInputBindings,
  isConfigurableAction,
  normalizeInputBindings,
  parseChord,
} from './input-bindings.js';
import { defaultLocalSettings, normalizeLocalSettings } from './local-settings.js';
import { normalizePreferences } from './preferences.js';
import {
  CANONICAL_EXCLUDED_CATEGORIES,
  SHARED_KEY_REGISTRY,
  WEB_ONLY_LOCAL_SETTINGS_KEYS,
  WEB_ONLY_PREF_KEYS,
  applySharedKeyToPartial,
  matchesPrimitiveType,
  snapshotToSharedSettings,
  webOnlyExtensionFromSnapshot,
} from './settings-backup-registry.js';
import { defaultInterval, normalizeInterval } from './slideshow.js';
import { defaultStorageSettings, normalizeStorageSettings } from './storage-settings.js';

// Settings backup, preview (Merge / Replace), recovery snapshot, and reset (F141).
// Implements SETTINGS-BACKUP 0.2 (sza-settings-backup 1.0) plus explicit legacy fms-web-settings-backup read adapter.

export const BACKUP_FORMAT = 'sza-settings-backup';
export const LEGACY_BACKUP_FORMAT = 'fms-web-settings-backup';
export const BACKUP_PRODUCER = 'fms-web';
export const BACKUP_MAJOR = 1;
export const BACKUP_MINOR = 0;
export const MAX_BACKUP_BYTES = 1024 * 1024;
export const MAX_BACKUP_DEPTH = 8;

export const BACKUP_REFUSAL_CODES = Object.freeze([
  'oversized-input',
  'empty-input',
  'invalid-utf8',
  'duplicate-key',
  'malformed-json',
  'invalid-root',
  'max-depth-exceeded',
  'unsupported-format',
  'invalid-producer',
  'unsupported-producer',
  'invalid-version',
  'unsupported-major-version',
  'missing-settings',
  'invalid-extensions',
  'invalid-type',
]);

const recoveryStoreKey = 'settings-recovery';

export const EXCLUDED_CATEGORIES = CANONICAL_EXCLUDED_CATEGORIES;

const SECRET_LIKE_KEYS = new Set([
  'password', 'passwords', 'pass', 'pin', 'pins', 'token', 'tokens',
  'secret', 'privatekey', 'privatekeys', 'devicekey', 'devicekeys',
  'secreturl', 'secreturls', 'invitation', 'connectionstring', 'fmsexch',
  'credentials', 'auth', 'oauth', 'code_verifier', 'uploadurl', 'authcode',
  'accesstoken', 'refreshtoken', 'apikey', 'clientsecret',
]);

const VALID_GAMEPAD_INDICES = new Set(GAMEPAD_BUTTONS.map((b) => b.index));
const WEB_ONLY_PREF_SET = new Set(WEB_ONLY_PREF_KEYS);
const WEB_ONLY_LOCAL_SET = new Set(WEB_ONLY_LOCAL_SETTINGS_KEYS);
const SHARED_TOP_LEVEL_KEYS = new Set([
  'format', 'version', 'producer', 'exportedAt', 'excludedCategories', 'settings', 'extensions',
]);
const LEGACY_TOP_LEVEL_KEYS = new Set([
  'format', 'version', 'producer', 'exportedAt', 'excludedCategories', 'settings',
]);
const LEGACY_SECTION_KEYS = new Set([
  'preferences', 'localSettings', 'localView', 'slideshow', 'inputBindings', 'storageSettings',
]);

const defaultLocalView = Object.freeze({
  mode: 'grid',
  sortKey: 'name',
  descending: false,
  kinds: Object.freeze(['image', 'video', 'audio']),
});

export function normalizeLocalView(saved = {}) {
  const values = saved && typeof saved === 'object' ? saved : {};
  const kinds = Array.isArray(values.kinds) ? values.kinds.filter((k) => kindGroups.includes(k)) : null;
  return {
    mode: values.mode === 'list' ? 'list' : 'grid',
    sortKey: sortKeys.includes(values.sortKey) ? values.sortKey : 'name',
    descending: values.descending === true,
    kinds: kinds ?? [...defaultLocalView.kinds],
  };
}

function defaultStore() {
  return { readValue, writeValue, removeValue };
}

export function defaultSettingsSnapshot(pointerOnly = false) {
  return {
    preferences: normalizePreferences({}, pointerOnly),
    localSettings: normalizeLocalSettings(defaultLocalSettings),
    localView: normalizeLocalView(defaultLocalView),
    slideshow: { interval: defaultInterval },
    inputBindings: defaultInputBindings(),
    storageSettings: normalizeStorageSettings(defaultStorageSettings),
  };
}

export function readCurrentSettingsSnapshot({ store = defaultStore(), pointerOnly = false } = {}) {
  return {
    preferences: normalizePreferences(store.readValue('preferences', {}), pointerOnly),
    localSettings: normalizeLocalSettings(store.readValue('local-settings', {})),
    localView: normalizeLocalView(store.readValue('local-view', {})),
    slideshow: { interval: normalizeInterval(store.readValue('slideshow-interval', defaultInterval)) },
    inputBindings: normalizeInputBindings(store.readValue('input-bindings', {})),
    storageSettings: normalizeStorageSettings(store.readValue('storage-settings', {})),
  };
}

export function exportSettingsBackup({
  store = defaultStore(),
  pointerOnly = false,
  now = () => new Date().toISOString(),
} = {}) {
  const snapshot = readCurrentSettingsSnapshot({ store, pointerOnly });
  const payload = {
    format: BACKUP_FORMAT,
    version: { major: BACKUP_MAJOR, minor: BACKUP_MINOR },
    producer: BACKUP_PRODUCER,
    exportedAt: now(),
    excludedCategories: [...EXCLUDED_CATEGORIES],
    settings: snapshotToSharedSettings(snapshot),
    extensions: {
      [BACKUP_PRODUCER]: webOnlyExtensionFromSnapshot(snapshot),
    },
  };
  const datePart = String(payload.exportedAt).slice(0, 10) || 'backup';
  return {
    filename: `fms-web-settings-${datePart}.json`,
    json: JSON.stringify(payload, null, 2),
    snapshot,
    excludedCategories: [...EXCLUDED_CATEGORIES],
  };
}

function readJsonStringToken(text, startIndex) {
  let i = startIndex + 1;
  const len = text.length;
  while (i < len) {
    const ch = text[i];
    if (ch === '"') {
      const end = i + 1;
      try {
        return { ok: true, value: JSON.parse(text.slice(startIndex, end)), nextIndex: end };
      } catch {
        return { ok: false, nextIndex: end };
      }
    }
    if (ch === '\\') {
      i += 2;
    } else {
      i += 1;
    }
  }
  return { ok: false, nextIndex: len };
}

// Scans raw JSON text for duplicate unescaped keys at every nesting level before JSON.parse collapses them.
function hasDuplicateJsonKey(text) {
  const stack = [];
  let i = 0;
  const len = text.length;
  while (i < len) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '{') {
      stack.push({ type: 'obj', keys: new Set(), expectKey: true });
      i += 1;
    } else if (ch === '}') {
      stack.pop();
      i += 1;
      if (stack.at(-1)?.type === 'obj') stack.at(-1).expectKey = false;
    } else if (ch === '[') {
      stack.push({ type: 'arr' });
      i += 1;
    } else if (ch === ']') {
      stack.pop();
      i += 1;
      if (stack.at(-1)?.type === 'obj') stack.at(-1).expectKey = false;
    } else if (ch === ',') {
      if (stack.at(-1)?.type === 'obj') stack.at(-1).expectKey = true;
      i += 1;
    } else if (ch === ':') {
      if (stack.at(-1)?.type === 'obj') stack.at(-1).expectKey = false;
      i += 1;
    } else if (ch === '"') {
      const top = stack.at(-1);
      const tok = readJsonStringToken(text, i);
      if (!tok.ok) return null;
      i = tok.nextIndex;
      if (top?.type === 'obj' && top.expectKey) {
        if (top.keys.has(tok.value)) return tok.value;
        top.keys.add(tok.value);
        top.expectKey = false;
      }
    } else {
      i += 1;
    }
  }
  return null;
}

// Root object/array has depth 1; each nested object/array increments depth by 1.
function measureDepth(value, currentDepth = 0) {
  if (currentDepth > MAX_BACKUP_DEPTH) return currentDepth;
  if (!value || typeof value !== 'object') return currentDepth;
  const nextDepth = currentDepth + 1;
  if (nextDepth > MAX_BACKUP_DEPTH) return nextDepth;
  let max = nextDepth;
  const children = Array.isArray(value) ? value : Object.values(value);
  for (const child of children) {
    const d = measureDepth(child, nextDepth);
    if (d > max) max = d;
    if (max > MAX_BACKUP_DEPTH) return max;
  }
  return max;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isSecretLikeKey(key) {
  return SECRET_LIKE_KEYS.has(String(key).toLowerCase());
}

function countNestedSecrets(value) {
  if (!value || typeof value !== 'object') return 0;
  if (Array.isArray(value)) {
    let count = 0;
    for (const item of value) count += countNestedSecrets(item);
    return count;
  }
  let count = 0;
  for (const [k, v] of Object.entries(value)) {
    if (isSecretLikeKey(k)) count += 1;
    else if (v && typeof v === 'object') count += countNestedSecrets(v);
  }
  return count;
}

function decodeBackupInput(rawInput) {
  if (typeof rawInput === 'string') {
    const bytes = new TextEncoder().encode(rawInput).byteLength;
    if (bytes > MAX_BACKUP_BYTES) return { ok: false, reason: 'oversized-input' };
    const text = rawInput.startsWith('\uFEFF') ? rawInput.slice(1) : rawInput;
    if (!text.trim()) return { ok: false, reason: 'empty-input' };
    return { ok: true, text };
  }
  let view = null;
  if (rawInput instanceof ArrayBuffer) view = new Uint8Array(rawInput);
  else if (ArrayBuffer.isView(rawInput)) view = new Uint8Array(rawInput.buffer, rawInput.byteOffset, rawInput.byteLength);
  if (!view) return { ok: false, reason: 'empty-input' };
  if (view.byteLength > MAX_BACKUP_BYTES) return { ok: false, reason: 'oversized-input' };
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(view);
  } catch {
    return { ok: false, reason: 'invalid-utf8' };
  }
  if (!text.trim()) return { ok: false, reason: 'empty-input' };
  return { ok: true, text };
}

function parseAllowlistedPreferences(rawPrefs, allowedKeys, prefix, pointerOnly, targetPartial, diagnostics) {
  if (!isPlainObject(rawPrefs)) {
    diagnostics.skippedInvalidKeys.push(prefix);
    return;
  }
  const dest = targetPartial.preferences ?? {};
  for (const [k, v] of Object.entries(rawPrefs)) {
    if (isSecretLikeKey(k)) {
      diagnostics.ignoredSecretKeys += 1;
      diagnostics.ignoredSecretKeys += countNestedSecrets(v);
      continue;
    }
    if (!allowedKeys.has(k)) {
      diagnostics.skippedUnknownKeys.push(`${prefix}.${k}`);
      diagnostics.ignoredSecretKeys += countNestedSecrets(v);
      continue;
    }
    diagnostics.ignoredSecretKeys += countNestedSecrets(v);
    const normalized = normalizePreferences({ [k]: v }, pointerOnly);
    if (JSON.stringify(normalized[k]) === JSON.stringify(v)) {
      dest[k] = normalized[k];
    } else {
      diagnostics.skippedInvalidKeys.push(`${prefix}.${k}`);
    }
  }
  if (Object.keys(dest).length > 0) targetPartial.preferences = dest;
}

function parseAllowlistedLocalSettings(rawLs, allowedKeys, prefix, targetPartial, diagnostics) {
  if (!isPlainObject(rawLs)) {
    diagnostics.skippedInvalidKeys.push(prefix);
    return;
  }
  const dest = targetPartial.localSettings ?? {};
  for (const [k, v] of Object.entries(rawLs)) {
    if (isSecretLikeKey(k)) {
      diagnostics.ignoredSecretKeys += 1;
      diagnostics.ignoredSecretKeys += countNestedSecrets(v);
      continue;
    }
    if (!allowedKeys.has(k)) {
      diagnostics.skippedUnknownKeys.push(`${prefix}.${k}`);
      diagnostics.ignoredSecretKeys += countNestedSecrets(v);
      continue;
    }
    diagnostics.ignoredSecretKeys += countNestedSecrets(v);
    const normalized = normalizeLocalSettings({ [k]: v });
    if (JSON.stringify(normalized[k]) === JSON.stringify(v) || (k === 'stereoBalanceValue' && Number(v) === normalized[k])) {
      dest[k] = normalized[k];
    } else {
      diagnostics.skippedInvalidKeys.push(`${prefix}.${k}`);
    }
  }
  if (Object.keys(dest).length > 0) targetPartial.localSettings = dest;
}

function parseAllowlistedInputBindings(rawIb, prefix, diagnostics) {
  if (!isPlainObject(rawIb)) {
    diagnostics.skippedInvalidKeys.push(prefix);
    return null;
  }
  const out = {};
  for (const [section, rawSection] of Object.entries(rawIb)) {
    if (isSecretLikeKey(section)) {
      diagnostics.ignoredSecretKeys += 1;
      diagnostics.ignoredSecretKeys += countNestedSecrets(rawSection);
      continue;
    }
    if (section === 'keyboard') {
      if (!isPlainObject(rawSection)) {
        diagnostics.skippedInvalidKeys.push(`${prefix}.keyboard`);
        continue;
      }
      const kb = {};
      for (const [actionId, entry] of Object.entries(rawSection)) {
        if (isSecretLikeKey(actionId)) {
          diagnostics.ignoredSecretKeys += 1;
          diagnostics.ignoredSecretKeys += countNestedSecrets(entry);
          continue;
        }
        if (!isConfigurableAction(actionId)) {
          diagnostics.skippedUnknownKeys.push(`${prefix}.keyboard.${actionId}`);
          diagnostics.ignoredSecretKeys += countNestedSecrets(entry);
          continue;
        }
        if (!isPlainObject(entry)) {
          diagnostics.skippedInvalidKeys.push(`${prefix}.keyboard.${actionId}`);
          continue;
        }
        const parsed = entry.chord === '' ? null : parseChord(entry.chord);
        if (entry.chord !== '' && !parsed) {
          diagnostics.skippedInvalidKeys.push(`${prefix}.keyboard.${actionId}`);
          continue;
        }
        kb[actionId] = {
          chord: entry.chord === '' ? '' : parsed.canonical,
          enabled: entry.enabled !== false,
        };
      }
      if (Object.keys(kb).length > 0) out.keyboard = kb;
    } else if (section === 'gamepad') {
      if (!isPlainObject(rawSection)) {
        diagnostics.skippedInvalidKeys.push(`${prefix}.gamepad`);
        continue;
      }
      const pad = {};
      for (const [view, rawView] of Object.entries(rawSection)) {
        if (isSecretLikeKey(view)) {
          diagnostics.ignoredSecretKeys += 1;
          diagnostics.ignoredSecretKeys += countNestedSecrets(rawView);
          continue;
        }
        if (!(view in DEFAULT_GAMEPAD_BINDINGS)) {
          diagnostics.skippedUnknownKeys.push(`${prefix}.gamepad.${view}`);
          diagnostics.ignoredSecretKeys += countNestedSecrets(rawView);
          continue;
        }
        if (!isPlainObject(rawView)) {
          diagnostics.skippedInvalidKeys.push(`${prefix}.gamepad.${view}`);
          continue;
        }
        const viewOut = {};
        const validActions = DEFAULT_GAMEPAD_BINDINGS[view];
        for (const [actionId, rawIdx] of Object.entries(rawView)) {
          if (isSecretLikeKey(actionId)) {
            diagnostics.ignoredSecretKeys += 1;
            continue;
          }
          if (!(actionId in validActions)) {
            diagnostics.skippedUnknownKeys.push(`${prefix}.gamepad.${view}.${actionId}`);
            continue;
          }
          if (rawIdx === null) {
            viewOut[actionId] = null;
          } else if (typeof rawIdx === 'number' && Number.isInteger(rawIdx) && VALID_GAMEPAD_INDICES.has(rawIdx)) {
            viewOut[actionId] = rawIdx;
          } else {
            diagnostics.skippedInvalidKeys.push(`${prefix}.gamepad.${view}.${actionId}`);
          }
        }
        if (Object.keys(viewOut).length > 0) pad[view] = viewOut;
      }
      if (Object.keys(pad).length > 0) out.gamepad = pad;
    } else if (section === 'remote') {
      if (!isPlainObject(rawSection)) {
        diagnostics.skippedInvalidKeys.push(`${prefix}.remote`);
        continue;
      }
      const rem = {};
      for (const [view, rawView] of Object.entries(rawSection)) {
        if (isSecretLikeKey(view)) {
          diagnostics.ignoredSecretKeys += 1;
          diagnostics.ignoredSecretKeys += countNestedSecrets(rawView);
          continue;
        }
        if (!(view in DEFAULT_REMOTE_BINDINGS)) {
          diagnostics.skippedUnknownKeys.push(`${prefix}.remote.${view}`);
          diagnostics.ignoredSecretKeys += countNestedSecrets(rawView);
          continue;
        }
        if (!isPlainObject(rawView)) {
          diagnostics.skippedInvalidKeys.push(`${prefix}.remote.${view}`);
          continue;
        }
        const viewOut = {};
        const validActions = DEFAULT_REMOTE_BINDINGS[view];
        for (const [actionId, rawKey] of Object.entries(rawView)) {
          if (isSecretLikeKey(actionId)) {
            diagnostics.ignoredSecretKeys += 1;
            continue;
          }
          if (!(actionId in validActions)) {
            diagnostics.skippedUnknownKeys.push(`${prefix}.remote.${view}.${actionId}`);
            continue;
          }
          if (rawKey === null || rawKey === '') {
            viewOut[actionId] = null;
          } else if (typeof rawKey === 'string' && !SYSTEM_REMOTE_KEYS.has(rawKey.trim()) && rawKey.trim()) {
            viewOut[actionId] = rawKey.trim().slice(0, 32);
          } else {
            diagnostics.skippedInvalidKeys.push(`${prefix}.remote.${view}.${actionId}`);
          }
        }
        if (Object.keys(viewOut).length > 0) rem[view] = viewOut;
      }
      if (Object.keys(rem).length > 0) out.remote = rem;
    } else {
      diagnostics.skippedUnknownKeys.push(`${prefix}.${section}`);
      diagnostics.ignoredSecretKeys += countNestedSecrets(rawSection);
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function parseSharedEnvelope(doc, { pointerOnly }) {
  if (typeof doc.producer !== 'string' || !doc.producer.trim()) {
    return { ok: false, reason: 'invalid-producer' };
  }
  if (
    !isPlainObject(doc.version)
    || !Number.isInteger(doc.version.major)
    || doc.version.major < 1
    || !Number.isInteger(doc.version.minor)
    || doc.version.minor < 0
  ) {
    return { ok: false, reason: 'invalid-version' };
  }
  if (doc.version.major > BACKUP_MAJOR) return { ok: false, reason: 'unsupported-major-version' };
  if (!isPlainObject(doc.settings)) return { ok: false, reason: 'missing-settings' };
  if (doc.extensions !== undefined && !isPlainObject(doc.extensions)) {
    return { ok: false, reason: 'invalid-extensions' };
  }

  const diagnostics = {
    sharedSettings: {},
    skippedUnknownKeys: [],
    skippedInvalidKeys: [],
    skippedUnsupportedKeys: [],
    degradedKeys: [],
    skippedOtherProductExtensions: [],
    ignoredSecretKeys: 0,
  };

  for (const [k, v] of Object.entries(doc)) {
    if (!SHARED_TOP_LEVEL_KEYS.has(k)) {
      if (isSecretLikeKey(k)) {
        diagnostics.ignoredSecretKeys += 1;
        diagnostics.ignoredSecretKeys += countNestedSecrets(v);
      } else {
        diagnostics.skippedUnknownKeys.push(k);
        diagnostics.ignoredSecretKeys += countNestedSecrets(v);
      }
    } else if (k !== 'settings' && k !== 'extensions') {
      diagnostics.ignoredSecretKeys += countNestedSecrets(v);
    }
  }

  const validSettings = {};
  for (const [key, val] of Object.entries(doc.settings)) {
    if (Object.hasOwn(SHARED_KEY_REGISTRY, key)) {
      const meta = SHARED_KEY_REGISTRY[key];
      if (!matchesPrimitiveType(val, meta.type)) {
        return { ok: false, reason: `invalid-type:${key}` };
      }
      if (!meta.supported) {
        diagnostics.skippedUnsupportedKeys.push(`settings.${key}`);
        continue;
      }
      applySharedKeyToPartial(key, val, validSettings, diagnostics);
    } else if (isSecretLikeKey(key)) {
      diagnostics.ignoredSecretKeys += 1;
      diagnostics.ignoredSecretKeys += countNestedSecrets(val);
    } else {
      diagnostics.skippedUnknownKeys.push(`settings.${key}`);
      diagnostics.ignoredSecretKeys += countNestedSecrets(val);
    }
  }

  if (isPlainObject(doc.extensions)) {
    for (const [prodId, subtree] of Object.entries(doc.extensions)) {
      if (isSecretLikeKey(prodId)) {
        diagnostics.ignoredSecretKeys += 1;
        diagnostics.ignoredSecretKeys += countNestedSecrets(subtree);
        continue;
      }
      if (prodId !== BACKUP_PRODUCER) {
        diagnostics.skippedOtherProductExtensions.push(prodId);
        continue;
      }
      if (!isPlainObject(subtree)) {
        diagnostics.skippedInvalidKeys.push(`extensions.${BACKUP_PRODUCER}`);
        continue;
      }
      for (const [extSection, extValue] of Object.entries(subtree)) {
        if (isSecretLikeKey(extSection)) {
          diagnostics.ignoredSecretKeys += 1;
          diagnostics.ignoredSecretKeys += countNestedSecrets(extValue);
        } else if (extSection === 'preferences') {
          parseAllowlistedPreferences(
            extValue,
            WEB_ONLY_PREF_SET,
            `extensions.${BACKUP_PRODUCER}.preferences`,
            pointerOnly,
            validSettings,
            diagnostics,
          );
        } else if (extSection === 'localSettings') {
          parseAllowlistedLocalSettings(
            extValue,
            WEB_ONLY_LOCAL_SET,
            `extensions.${BACKUP_PRODUCER}.localSettings`,
            validSettings,
            diagnostics,
          );
        } else if (extSection === 'inputBindings') {
          const ib = parseAllowlistedInputBindings(extValue, `extensions.${BACKUP_PRODUCER}.inputBindings`, diagnostics);
          if (ib) validSettings.inputBindings = ib;
        } else {
          diagnostics.skippedUnknownKeys.push(`extensions.${BACKUP_PRODUCER}.${extSection}`);
          diagnostics.ignoredSecretKeys += countNestedSecrets(extValue);
        }
      }
    }
  }

  return {
    ok: true,
    format: BACKUP_FORMAT,
    version: { major: doc.version.major, minor: doc.version.minor },
    producer: doc.producer,
    exportedAt: typeof doc.exportedAt === 'string' ? doc.exportedAt : null,
    settings: validSettings,
    sharedSettings: diagnostics.sharedSettings,
    skippedUnknownKeys: diagnostics.skippedUnknownKeys,
    skippedInvalidKeys: diagnostics.skippedInvalidKeys,
    skippedUnsupportedKeys: diagnostics.skippedUnsupportedKeys,
    degradedKeys: diagnostics.degradedKeys,
    skippedOtherProductExtensions: diagnostics.skippedOtherProductExtensions,
    ignoredSecretKeys: diagnostics.ignoredSecretKeys,
  };
}

function parseLegacyWebEnvelope(doc, { pointerOnly }) {
  if (doc.producer !== BACKUP_PRODUCER) return { ok: false, reason: 'unsupported-producer' };
  if (
    !isPlainObject(doc.version)
    || !Number.isInteger(doc.version.major)
    || doc.version.major < 1
    || (doc.version.minor !== undefined && (!Number.isInteger(doc.version.minor) || doc.version.minor < 0))
  ) {
    return { ok: false, reason: 'invalid-version' };
  }
  if (doc.version.major > BACKUP_MAJOR) return { ok: false, reason: 'unsupported-major-version' };
  if (!isPlainObject(doc.settings)) return { ok: false, reason: 'missing-settings' };

  const defaults = defaultSettingsSnapshot(pointerOnly);
  const diagnostics = {
    skippedUnknownKeys: [],
    skippedInvalidKeys: [],
    ignoredSecretKeys: 0,
  };

  for (const [k, v] of Object.entries(doc)) {
    if (!LEGACY_TOP_LEVEL_KEYS.has(k)) {
      if (isSecretLikeKey(k)) {
        diagnostics.ignoredSecretKeys += 1;
        diagnostics.ignoredSecretKeys += countNestedSecrets(v);
      } else {
        diagnostics.skippedUnknownKeys.push(k);
        diagnostics.ignoredSecretKeys += countNestedSecrets(v);
      }
    } else if (k !== 'settings') {
      diagnostics.ignoredSecretKeys += countNestedSecrets(v);
    }
  }

  const validSettings = {};
  const prefAllowed = new Set(Object.keys(defaults.preferences));
  const localAllowed = new Set(Object.keys(defaults.localSettings));

  for (const [section, rawSection] of Object.entries(doc.settings)) {
    if (isSecretLikeKey(section)) {
      diagnostics.ignoredSecretKeys += 1;
      diagnostics.ignoredSecretKeys += countNestedSecrets(rawSection);
      continue;
    }
    if (!LEGACY_SECTION_KEYS.has(section)) {
      diagnostics.skippedUnknownKeys.push(`settings.${section}`);
      diagnostics.ignoredSecretKeys += countNestedSecrets(rawSection);
      continue;
    }
    if (!isPlainObject(rawSection)) {
      diagnostics.skippedInvalidKeys.push(`settings.${section}`);
      continue;
    }
    if (section === 'preferences') {
      parseAllowlistedPreferences(rawSection, prefAllowed, 'settings.preferences', pointerOnly, validSettings, diagnostics);
    } else if (section === 'localSettings') {
      parseAllowlistedLocalSettings(rawSection, localAllowed, 'settings.localSettings', validSettings, diagnostics);
    } else if (section === 'localView') {
      const lv = {};
      for (const [k, v] of Object.entries(rawSection)) {
        if (isSecretLikeKey(k)) {
          diagnostics.ignoredSecretKeys += 1;
          diagnostics.ignoredSecretKeys += countNestedSecrets(v);
        } else if (!(k in defaults.localView)) {
          diagnostics.skippedUnknownKeys.push(`settings.localView.${k}`);
        } else {
          const normalized = normalizeLocalView({ [k]: v });
          if (JSON.stringify(normalized[k]) === JSON.stringify(v)) lv[k] = v;
          else diagnostics.skippedInvalidKeys.push(`settings.localView.${k}`);
        }
      }
      validSettings.localView = lv;
    } else if (section === 'slideshow') {
      const sl = {};
      for (const [k, v] of Object.entries(rawSection)) {
        if (isSecretLikeKey(k)) {
          diagnostics.ignoredSecretKeys += 1;
        } else if (k !== 'interval') {
          diagnostics.skippedUnknownKeys.push(`settings.slideshow.${k}`);
        } else {
          const n = Number(v);
          const norm = normalizeInterval(n);
          if (Number.isFinite(n) && Math.round(n) === norm) sl.interval = norm;
          else diagnostics.skippedInvalidKeys.push('settings.slideshow.interval');
        }
      }
      validSettings.slideshow = sl;
    } else if (section === 'inputBindings') {
      const ib = parseAllowlistedInputBindings(rawSection, 'settings.inputBindings', diagnostics);
      if (ib) validSettings.inputBindings = ib;
    } else if (section === 'storageSettings') {
      const st = {};
      for (const [k, v] of Object.entries(rawSection)) {
        if (isSecretLikeKey(k)) {
          diagnostics.ignoredSecretKeys += 1;
        } else if (!(k in defaults.storageSettings)) {
          diagnostics.skippedUnknownKeys.push(`settings.storageSettings.${k}`);
        } else {
          const normalized = normalizeStorageSettings({ [k]: v });
          if (normalized[k] === v) st[k] = v;
          else diagnostics.skippedInvalidKeys.push(`settings.storageSettings.${k}`);
        }
      }
      validSettings.storageSettings = st;
    }
  }

  return {
    ok: true,
    format: LEGACY_BACKUP_FORMAT,
    version: { major: doc.version.major, minor: doc.version.minor ?? 0 },
    producer: doc.producer,
    exportedAt: typeof doc.exportedAt === 'string' ? doc.exportedAt : null,
    settings: validSettings,
    sharedSettings: null,
    skippedUnknownKeys: diagnostics.skippedUnknownKeys,
    skippedInvalidKeys: diagnostics.skippedInvalidKeys,
    skippedUnsupportedKeys: [],
    degradedKeys: [],
    skippedOtherProductExtensions: [],
    ignoredSecretKeys: diagnostics.ignoredSecretKeys,
  };
}

// Validates raw JSON backup (UTF-8 bytes or string) without mutating any stored settings.
export function parseBackupJson(rawInput, { pointerOnly = false } = {}) {
  const decoded = decodeBackupInput(rawInput);
  if (!decoded.ok) return decoded;
  const text = decoded.text;
  const dupKey = hasDuplicateJsonKey(text);
  if (dupKey !== null) {
    return { ok: false, reason: `duplicate-key:${dupKey}` };
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'malformed-json' };
  }
  if (!isPlainObject(doc)) return { ok: false, reason: 'invalid-root' };
  if (measureDepth(doc) > MAX_BACKUP_DEPTH) return { ok: false, reason: 'max-depth-exceeded' };

  if (doc.format === BACKUP_FORMAT) {
    return parseSharedEnvelope(doc, { pointerOnly });
  }
  if (doc.format === LEGACY_BACKUP_FORMAT) {
    return parseLegacyWebEnvelope(doc, { pointerOnly });
  }
  return { ok: false, reason: 'unsupported-format' };
}

function diffSnapshots(before, after) {
  const changes = [];
  let unchangedCount = 0;
  for (const section of Object.keys(before)) {
    const bSec = before[section] ?? {};
    const aSec = after[section] ?? {};
    for (const key of Object.keys(aSec)) {
      const bVal = JSON.stringify(bSec[key]);
      const aVal = JSON.stringify(aSec[key]);
      if (bVal !== aVal) {
        changes.push({ path: `${section}.${key}`, from: bSec[key], to: aSec[key] });
      } else {
        unchangedCount += 1;
      }
    }
  }
  return { changes, unchangedCount };
}

export function previewBackupImport(parsed, currentSnapshot, mode = 'merge', { pointerOnly = false } = {}) {
  const base = mode === 'replace' ? defaultSettingsSnapshot(pointerOnly) : structuredClone(currentSnapshot);
  const incoming = parsed?.settings ?? {};
  const nextSnapshot = {
    preferences: normalizePreferences({ ...base.preferences, ...(incoming.preferences ?? {}) }, pointerOnly),
    localSettings: normalizeLocalSettings({ ...base.localSettings, ...(incoming.localSettings ?? {}) }),
    localView: normalizeLocalView({ ...base.localView, ...(incoming.localView ?? {}) }),
    slideshow: { interval: normalizeInterval(incoming.slideshow?.interval ?? base.slideshow.interval) },
    inputBindings: incoming.inputBindings
      ? normalizeInputBindings({
        keyboard: { ...base.inputBindings.keyboard, ...(incoming.inputBindings.keyboard ?? {}) },
        gamepad: {
          browse: { ...base.inputBindings.gamepad.browse, ...(incoming.inputBindings.gamepad?.browse ?? {}) },
          player: { ...base.inputBindings.gamepad.player, ...(incoming.inputBindings.gamepad?.player ?? {}) },
        },
        remote: {
          browse: { ...base.inputBindings.remote.browse, ...(incoming.inputBindings.remote?.browse ?? {}) },
          player: { ...base.inputBindings.remote.player, ...(incoming.inputBindings.remote?.player ?? {}) },
        },
      })
      : base.inputBindings,
    storageSettings: normalizeStorageSettings({ ...base.storageSettings, ...(incoming.storageSettings ?? {}) }),
  };
  const { changes, unchangedCount } = diffSnapshots(currentSnapshot, nextSnapshot);
  const skippedUnknown = parsed?.skippedUnknownKeys?.length ?? 0;
  const skippedInvalid = parsed?.skippedInvalidKeys?.length ?? 0;
  const skippedUnsupported = parsed?.skippedUnsupportedKeys?.length ?? 0;
  const degraded = parsed?.degradedKeys?.length ?? 0;
  return {
    mode: mode === 'replace' ? 'replace' : 'merge',
    format: parsed?.format ?? BACKUP_FORMAT,
    producer: parsed?.producer ?? null,
    exportedAt: parsed?.exportedAt ?? null,
    nextSnapshot,
    changes,
    unchangedCount,
    skippedCount: skippedUnknown + skippedInvalid + skippedUnsupported + degraded,
    skippedOtherProductExtensions: [...(parsed?.skippedOtherProductExtensions ?? [])],
    skippedUnsupportedKeys: [...(parsed?.skippedUnsupportedKeys ?? [])],
    degradedKeys: [...(parsed?.degradedKeys ?? [])],
    ignoredSecretKeys: parsed?.ignoredSecretKeys ?? 0,
    excludedCategories: [...EXCLUDED_CATEGORIES],
  };
}

export function createVerifiedRecovery({
  store = defaultStore(),
  reason = 'before-import',
  snapshot,
  now = () => new Date().toISOString(),
} = {}) {
  const record = {
    format: BACKUP_FORMAT,
    version: { major: BACKUP_MAJOR, minor: BACKUP_MINOR },
    reason,
    createdAt: now(),
    settings: snapshot,
  };
  const written = store.writeValue(recoveryStoreKey, record);
  if (!written) return { ok: false, error: 'recovery-write-failed' };
  const readBack = store.readValue(recoveryStoreKey, null);
  if (!readBack || JSON.stringify(readBack) !== JSON.stringify(record)) {
    return { ok: false, error: 'recovery-verify-failed' };
  }
  return { ok: true, recovery: record };
}

function writeSnapshot(store, snapshot) {
  const pairs = [
    ['preferences', snapshot.preferences],
    ['local-settings', snapshot.localSettings],
    ['local-view', snapshot.localView],
    ['slideshow-interval', snapshot.slideshow.interval],
    ['input-bindings', snapshot.inputBindings],
    ['storage-settings', snapshot.storageSettings],
  ];
  for (const [key, value] of pairs) {
    if (!store.writeValue(key, value)) return false;
  }
  return true;
}

export function applyBackupImport({
  parsed,
  mode = 'merge',
  store = defaultStore(),
  pointerOnly = false,
  now = () => new Date().toISOString(),
} = {}) {
  const current = readCurrentSettingsSnapshot({ store, pointerOnly });
  const preview = previewBackupImport(parsed, current, mode, { pointerOnly });
  const recovery = createVerifiedRecovery({ store, reason: 'import', snapshot: current, now });
  if (!recovery.ok) {
    return { ok: false, error: 'recovery-failed', changes: [], appliedSnapshot: current };
  }
  if (!writeSnapshot(store, preview.nextSnapshot)) {
    writeSnapshot(store, current);
    return { ok: false, error: 'apply-write-failed', changes: [], appliedSnapshot: current };
  }
  return {
    ok: true,
    appliedSnapshot: preview.nextSnapshot,
    changes: preview.changes,
    recovery: recovery.recovery,
  };
}

export function resetAllSettings({
  store = defaultStore(),
  pointerOnly = false,
  now = () => new Date().toISOString(),
} = {}) {
  const current = readCurrentSettingsSnapshot({ store, pointerOnly });
  const recovery = createVerifiedRecovery({ store, reason: 'reset', snapshot: current, now });
  if (!recovery.ok) {
    return { ok: false, error: 'recovery-failed', appliedSnapshot: current };
  }
  const defaults = defaultSettingsSnapshot(pointerOnly);
  if (!writeSnapshot(store, defaults)) {
    writeSnapshot(store, current);
    return { ok: false, error: 'reset-write-failed', appliedSnapshot: current };
  }
  return { ok: true, appliedSnapshot: defaults, recovery: recovery.recovery };
}

export function getRecoveryInfo({ store = defaultStore() } = {}) {
  const record = store.readValue(recoveryStoreKey, null);
  if (!isPlainObject(record) || !isPlainObject(record.settings)) return null;
  return {
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : '',
    reason: typeof record.reason === 'string' ? record.reason : 'import',
    settings: record.settings,
  };
}

export function restoreRecoverySnapshot({ store = defaultStore(), pointerOnly = false } = {}) {
  const info = getRecoveryInfo({ store });
  if (!info) return { ok: false, error: 'missing-recovery' };
  const defaults = defaultSettingsSnapshot(pointerOnly);
  const restored = {
    preferences: normalizePreferences(info.settings.preferences ?? defaults.preferences, pointerOnly),
    localSettings: normalizeLocalSettings(info.settings.localSettings ?? defaults.localSettings),
    localView: normalizeLocalView(info.settings.localView ?? defaults.localView),
    slideshow: { interval: normalizeInterval(info.settings.slideshow?.interval ?? defaultInterval) },
    inputBindings: normalizeInputBindings(info.settings.inputBindings ?? defaults.inputBindings),
    storageSettings: normalizeStorageSettings(info.settings.storageSettings ?? defaults.storageSettings),
  };
  if (!writeSnapshot(store, restored)) return { ok: false, error: 'restore-write-failed' };
  store.removeValue?.(recoveryStoreKey);
  return { ok: true, appliedSnapshot: restored };
}
