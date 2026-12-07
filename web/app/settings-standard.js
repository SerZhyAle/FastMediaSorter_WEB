import { loadSettingsStandardMeta, saveSettingsStandardMeta } from '../data/account-store.js';
import { settingsGetStandardEnvelope, settingsSaveStandardEnvelope } from '../data/account-stream.js';
import { fromBase64Url, utf8 } from '../data/e2e/bytes.js';
import { boxContext, maxRecipients, openBox, OpenFailure, sealBox } from '../data/e2e/sealed-box.js';
import { encodeFrame, frameLimitAuthenticated, FrameError } from '../data/exchange-frame.js';
import { readValue, writeValue } from '../data/local-store.js';
import { log } from '../data/log.js';
import { defaultInputBindings, normalizeInputBindings } from './input-bindings.js';
import { defaultLocalSettings, normalizeLocalSettings } from './local-settings.js';
import { normalizePreferences } from './preferences.js';
import { defaultSettingsSnapshot, normalizeLocalView, readCurrentSettingsSnapshot } from './settings-backup.js';
import { defaultInterval, normalizeInterval } from './slideshow.js';
import { normalizeStorageSettings } from './storage-settings.js';

// Exchange account sealed settings standard (DEVICE-EXCHANGE 1.28 section 52, items GY to HC;
// matrix row 151, register F151). Saves and reads ticked settings groups as an end-to-end sealed
// formatVersion 2 payload for same-product devices (`fms_web`), keeping secrets, keys and local
// bindings out on both ends and never sending frames automatically.

export const SETTINGS_APP_ID = 'fms_web';
export const SETTINGS_PRODUCT = 'fms-web';
export const SETTINGS_FORMAT_VERSION = 2;
export const SETTINGS_INNER_VERSION = 1;
export const MAX_CLEAR_PAYLOAD_BYTES = 65536;
export const MAX_SEALED_PAYLOAD_BYTES = 122880;

export const SETTINGS_GROUPS = Object.freeze([
  Object.freeze({
    id: 'preferences',
    snapshotKey: 'preferences',
    storeKey: 'preferences',
    labelKey: 'settingsStandardGroupPreferences',
    descKey: 'settingsStandardGroupPreferencesDesc',
  }),
  Object.freeze({
    id: 'local-settings',
    snapshotKey: 'localSettings',
    storeKey: 'local-settings',
    labelKey: 'settingsStandardGroupLocalSettings',
    descKey: 'settingsStandardGroupLocalSettingsDesc',
  }),
  Object.freeze({
    id: 'local-view',
    snapshotKey: 'localView',
    storeKey: 'local-view',
    labelKey: 'settingsStandardGroupLocalView',
    descKey: 'settingsStandardGroupLocalViewDesc',
  }),
  Object.freeze({
    id: 'slideshow',
    snapshotKey: 'slideshow',
    storeKey: 'slideshow-interval',
    labelKey: 'settingsStandardGroupSlideshow',
    descKey: 'settingsStandardGroupSlideshowDesc',
  }),
  Object.freeze({
    id: 'input-bindings',
    snapshotKey: 'inputBindings',
    storeKey: 'input-bindings',
    labelKey: 'settingsStandardGroupInputBindings',
    descKey: 'settingsStandardGroupInputBindingsDesc',
  }),
  Object.freeze({
    id: 'storage-settings',
    snapshotKey: 'storageSettings',
    storeKey: 'storage-settings',
    labelKey: 'settingsStandardGroupStorageSettings',
    descKey: 'settingsStandardGroupStorageSettingsDesc',
  }),
]);

export const MANDATORY_EXCLUSIONS = Object.freeze([
  'device_key',
  'private_key',
  'auth_tokens',
  'passwords',
  'hardware_paths',
  'drive_letters',
  'port_bindings',
  'loopback_ip',
  'window_bounds',
  'window_state',
  'screen_dpi',
  'deviceKey',
  'accountCredentials',
  'serverConnections',
  'cachedPins',
  'folderHandles',
  'appTrash',
  'localHistory',
]);

const EXCLUSION_LOOKUP = new Set([
  ...MANDATORY_EXCLUSIONS.map((k) => k.toLowerCase()),
  'password', 'pass', 'pin', 'token', 'secret', 'privatekey',
  'invitation', 'connectionstring', 'fmsexch', 'credentials', 'auth', 'oauth',
]);

const GROUP_BY_ID = new Map(SETTINGS_GROUPS.map((g) => [g.id, g]));

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function defaultStore() {
  return { readValue, writeValue };
}

function defaultMetaStore() {
  return { load: loadSettingsStandardMeta, save: saveSettingsStandardMeta };
}

function isExcludedKey(key) {
  return EXCLUSION_LOOKUP.has(String(key ?? '').toLowerCase());
}

function stripExcluded(value) {
  if (Array.isArray(value)) return value.map(stripExcluded);
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (isExcludedKey(k)) continue;
    out[k] = stripExcluded(v);
  }
  return out;
}

function countExcludedDeep(value) {
  if (!isPlainObject(value)) return 0;
  let count = 0;
  for (const [k, v] of Object.entries(value)) {
    if (isExcludedKey(k)) count += 1;
    else if (isPlainObject(v)) count += countExcludedDeep(v);
  }
  return count;
}

export function buildClearSettingsPayload({
  selectedGroups = SETTINGS_GROUPS.map((g) => g.id),
  store = defaultStore(),
  pointerOnly = false,
} = {}) {
  const picked = new Set(Array.isArray(selectedGroups) ? selectedGroups : []);
  const snapshot = readCurrentSettingsSnapshot({ store, pointerOnly });
  const groups = {};
  for (const group of SETTINGS_GROUPS) {
    if (!picked.has(group.id)) continue;
    groups[group.id] = stripExcluded(snapshot[group.snapshotKey]);
  }
  if (Object.keys(groups).length === 0) {
    return { ok: false, reason: 'no-groups' };
  }
  const payload = { version: SETTINGS_INNER_VERSION, groups };
  const bytes = utf8(JSON.stringify(payload)).length;
  if (bytes > MAX_CLEAR_PAYLOAD_BYTES) {
    return { ok: false, reason: 'clear-payload-too-large', bytes };
  }
  return { ok: true, payload, bytes };
}

export async function sealSettingsStandard({
  clearPayload,
  sender,
  recipients,
  context = boxContext.settings(SETTINGS_APP_ID),
}) {
  if (!isPlainObject(clearPayload) || clearPayload.version !== SETTINGS_INNER_VERSION || !isPlainObject(clearPayload.groups)) {
    return { ok: false, reason: 'invalid-clear-payload' };
  }
  const clearBytes = utf8(JSON.stringify(clearPayload)).length;
  if (clearBytes > MAX_CLEAR_PAYLOAD_BYTES) {
    return { ok: false, reason: 'clear-payload-too-large', bytes: clearBytes };
  }
  const list = Array.isArray(recipients) ? [...recipients] : [];
  if (!sender || !sender.deviceId || !sender.privateKey || !sender.publicKey) {
    return { ok: false, reason: 'missing-sender' };
  }
  if (!list.some((r) => r && r.deviceId === sender.deviceId)) {
    list.unshift({ deviceId: sender.deviceId, publicKey: sender.publicKey });
  }
  if (list.length === 0 || list.length > maxRecipients) {
    return { ok: false, reason: 'invalid-recipients' };
  }
  const { box } = await sealBox({ payload: clearPayload, context, sender, recipients: list });
  const settingsPayload = JSON.stringify({ version: SETTINGS_FORMAT_VERSION, sealed: box });
  const bytes = utf8(settingsPayload).length;
  if (bytes > MAX_SEALED_PAYLOAD_BYTES) {
    return { ok: false, reason: 'sealed-payload-too-large', bytes };
  }
  return { ok: true, settingsPayload, box, bytes };
}

function validSealedWrapperShape(outer) {
  if (!isPlainObject(outer) || !isPlainObject(outer.sealed)) return false;
  const box = outer.sealed;
  if (box.v !== 1) return false;
  if (typeof box.from !== 'string' || !box.from || utf8(box.from).length > 128) return false;
  if (typeof box.fromKey !== 'string' || !box.fromKey || utf8(box.fromKey).length > 128) return false;
  if (typeof box.n !== 'string' || !box.n || utf8(box.n).length > 32) return false;
  if (typeof box.ct !== 'string' || !box.ct) return false;
  if (!Array.isArray(box.keys) || box.keys.length < 1 || box.keys.length > maxRecipients) return false;
  for (const entry of box.keys) {
    if (!isPlainObject(entry)) return false;
    if (typeof entry.to !== 'string' || !entry.to) return false;
    if (typeof entry.enc !== 'string' || !entry.enc) return false;
    if (typeof entry.wk !== 'string' || !entry.wk) return false;
  }
  return true;
}

export async function openSettingsStandard({
  appId,
  formatVersion,
  settingsPayload,
  self,
  senderTrustStatus,
  context = boxContext.settings(SETTINGS_APP_ID),
}) {
  if (appId !== SETTINGS_APP_ID) return { ok: false, code: 'sealed-failed' };
  if (!Number.isInteger(formatVersion)) return { ok: false, code: 'sealed-failed' };
  if (formatVersion > SETTINGS_FORMAT_VERSION) {
    return { ok: false, code: 'format-unsupported', detail: 'DEVICE-EXCHANGE' };
  }
  if (formatVersion !== SETTINGS_FORMAT_VERSION) {
    // Item GY: fms-web MUST NOT apply formatVersion 1 plaintext payloads.
    return { ok: false, code: 'sealed-failed' };
  }
  if (typeof settingsPayload !== 'string' || utf8(settingsPayload).length > MAX_SEALED_PAYLOAD_BYTES) {
    return { ok: false, code: 'sealed-failed' };
  }
  let outer;
  try {
    outer = JSON.parse(settingsPayload);
  } catch {
    return { ok: false, code: 'sealed-failed' };
  }
  if (!isPlainObject(outer)) return { ok: false, code: 'sealed-failed' };
  if (Number.isInteger(outer.version) && outer.version > SETTINGS_FORMAT_VERSION) {
    return { ok: false, code: 'format-unsupported', detail: 'DEVICE-EXCHANGE' };
  }
  if (outer.version !== SETTINGS_FORMAT_VERSION || !validSealedWrapperShape(outer)) {
    return { ok: false, code: 'sealed-failed' };
  }
  const box = outer.sealed;
  if (!self || !self.deviceId || !self.privateKey || !self.publicKey) {
    return { ok: false, code: 'sealed-failed' };
  }
  if (!box.keys.some((entry) => entry.to === self.deviceId)) {
    return { ok: false, code: 'settings-not-addressed' };
  }
  const fromKey = fromBase64Url(box.fromKey);
  if (!fromKey || fromKey.length !== 65) return { ok: false, code: 'sealed-failed' };
  const trust = typeof senderTrustStatus === 'function' ? senderTrustStatus(box.from, fromKey) : 'unknown';
  if (trust === 'key-changed') return { ok: false, code: 'key-changed' };
  if (trust !== 'trusted') return { ok: false, code: 'sealed-failed' };

  const opened = await openBox({ box, context, self, trusts: () => true });
  if (!opened.ok) {
    return {
      ok: false,
      code: opened.reason === OpenFailure.NO_ENTRY ? 'settings-not-addressed' : 'sealed-failed',
    };
  }
  const inner = opened.payload;
  if (!isPlainObject(inner)) return { ok: false, code: 'sealed-failed' };
  if (Number.isInteger(inner.version) && inner.version > SETTINGS_INNER_VERSION) {
    return { ok: false, code: 'format-unsupported', detail: 'DEVICE-EXCHANGE' };
  }
  if (inner.version !== SETTINGS_INNER_VERSION || !isPlainObject(inner.groups)) {
    return { ok: false, code: 'sealed-failed' };
  }
  for (const groupValue of Object.values(inner.groups)) {
    if (!isPlainObject(groupValue)) return { ok: false, code: 'sealed-failed' };
  }
  return {
    ok: true,
    clearPayload: inner,
    from: opened.from,
    availableGroups: Object.keys(inner.groups),
  };
}

function mergeInputBindingsGroup(current, incoming, defaults, skippedKeys) {
  const clean = {};
  if ('keyboard' in incoming) {
    if (isPlainObject(incoming.keyboard)) {
      const kb = { ...current.keyboard };
      for (const [action, binding] of Object.entries(incoming.keyboard)) {
        if (!Object.hasOwn(defaults.keyboard, action)) {
          skippedKeys.push(`input-bindings.keyboard.${action}`);
          continue;
        }
        kb[action] = binding;
      }
      clean.keyboard = kb;
    } else {
      skippedKeys.push('input-bindings.keyboard');
    }
  } else {
    clean.keyboard = current.keyboard;
  }
  for (const kind of ['gamepad', 'remote']) {
    if (!(kind in incoming)) {
      clean[kind] = current[kind];
      continue;
    }
    if (!isPlainObject(incoming[kind])) {
      skippedKeys.push(`input-bindings.${kind}`);
      clean[kind] = current[kind];
      continue;
    }
    clean[kind] = {};
    for (const view of ['browse', 'player']) {
      if (!(view in incoming[kind]) || !isPlainObject(incoming[kind][view])) {
        if (view in incoming[kind]) skippedKeys.push(`input-bindings.${kind}.${view}`);
        clean[kind][view] = current[kind][view];
        continue;
      }
      const nextMap = { ...current[kind][view] };
      for (const [action, code] of Object.entries(incoming[kind][view])) {
        if (!Object.hasOwn(defaults[kind][view], action)) {
          skippedKeys.push(`input-bindings.${kind}.${view}.${action}`);
          continue;
        }
        nextMap[action] = code;
      }
      clean[kind][view] = nextMap;
    }
  }
  return normalizeInputBindings(clean);
}

export function applySettingsStandardGroups({
  clearPayload,
  selectedGroups = SETTINGS_GROUPS.map((g) => g.id),
  store = defaultStore(),
  pointerOnly = false,
} = {}) {
  const picked = new Set(Array.isArray(selectedGroups) ? selectedGroups : []);
  const incomingGroups = isPlainObject(clearPayload?.groups) ? clearPayload.groups : {};
  const defaults = defaultSettingsSnapshot(pointerOnly);
  const current = readCurrentSettingsSnapshot({ store, pointerOnly });
  const inputDefaults = defaultInputBindings();
  const appliedGroups = [];
  const skippedKeys = [];
  let ignoredExclusions = 0;

  for (const [groupId, rawGroup] of Object.entries(incomingGroups)) {
    if (isExcludedKey(groupId)) {
      ignoredExclusions += 1;
      continue;
    }
    if (!GROUP_BY_ID.has(groupId)) {
      skippedKeys.push(groupId);
      ignoredExclusions += countExcludedDeep(rawGroup);
      continue;
    }
    ignoredExclusions += countExcludedDeep(rawGroup);
    if (!picked.has(groupId) || !isPlainObject(rawGroup)) continue;

    if (groupId === 'preferences') {
      const merged = { ...current.preferences };
      let changed = false;
      for (const [k, v] of Object.entries(rawGroup)) {
        if (isExcludedKey(k)) continue;
        if (!(k in defaults.preferences)) {
          skippedKeys.push(`preferences.${k}`);
          continue;
        }
        const normalized = normalizePreferences({ [k]: v }, pointerOnly);
        if (JSON.stringify(normalized[k]) === JSON.stringify(v)) {
          merged[k] = normalized[k];
          changed = true;
        } else {
          skippedKeys.push(`preferences.${k}`);
        }
      }
      if (changed) store.writeValue('preferences', normalizePreferences(merged, pointerOnly));
      appliedGroups.push(groupId);
    } else if (groupId === 'local-settings') {
      const merged = { ...current.localSettings };
      let changed = false;
      for (const [k, v] of Object.entries(rawGroup)) {
        if (isExcludedKey(k)) continue;
        if (!(k in defaults.localSettings)) {
          skippedKeys.push(`local-settings.${k}`);
          continue;
        }
        const normalized = normalizeLocalSettings({ [k]: v });
        if (JSON.stringify(normalized[k]) === JSON.stringify(v) || (k === 'stereoBalanceValue' && Number(v) === normalized[k])) {
          merged[k] = normalized[k];
          changed = true;
        } else {
          skippedKeys.push(`local-settings.${k}`);
        }
      }
      if (changed) store.writeValue('local-settings', normalizeLocalSettings(merged));
      appliedGroups.push(groupId);
    } else if (groupId === 'local-view') {
      const merged = { ...current.localView };
      let changed = false;
      for (const [k, v] of Object.entries(rawGroup)) {
        if (isExcludedKey(k)) continue;
        if (!(k in defaults.localView)) {
          skippedKeys.push(`local-view.${k}`);
          continue;
        }
        const normalized = normalizeLocalView({ [k]: v });
        if (JSON.stringify(normalized[k]) === JSON.stringify(v)) {
          merged[k] = normalized[k];
          changed = true;
        } else {
          skippedKeys.push(`local-view.${k}`);
        }
      }
      if (changed) store.writeValue('local-view', normalizeLocalView(merged));
      appliedGroups.push(groupId);
    } else if (groupId === 'slideshow') {
      if ('interval' in rawGroup) {
        const n = Number(rawGroup.interval);
        const norm = normalizeInterval(n);
        if (Number.isFinite(n) && Math.round(n) === norm) {
          store.writeValue('slideshow-interval', norm);
        } else {
          skippedKeys.push('slideshow.interval');
        }
      }
      for (const k of Object.keys(rawGroup)) {
        if (!isExcludedKey(k) && k !== 'interval') skippedKeys.push(`slideshow.${k}`);
      }
      appliedGroups.push(groupId);
    } else if (groupId === 'input-bindings') {
      const next = mergeInputBindingsGroup(current.inputBindings, stripExcluded(rawGroup), inputDefaults, skippedKeys);
      for (const k of Object.keys(rawGroup)) {
        if (!isExcludedKey(k) && !['keyboard', 'gamepad', 'remote'].includes(k)) {
          skippedKeys.push(`input-bindings.${k}`);
        }
      }
      store.writeValue('input-bindings', next);
      appliedGroups.push(groupId);
    } else if (groupId === 'storage-settings') {
      const merged = { ...current.storageSettings };
      let changed = false;
      for (const [k, v] of Object.entries(rawGroup)) {
        if (isExcludedKey(k)) continue;
        if (!(k in defaults.storageSettings)) {
          skippedKeys.push(`storage-settings.${k}`);
          continue;
        }
        const normalized = normalizeStorageSettings({ [k]: v });
        if (normalized[k] === v) {
          merged[k] = normalized[k];
          changed = true;
        } else {
          skippedKeys.push(`storage-settings.${k}`);
        }
      }
      if (changed) store.writeValue('storage-settings', normalizeStorageSettings(merged));
      appliedGroups.push(groupId);
    }
  }

  return { ok: true, appliedGroups, skippedKeys, ignoredExclusions };
}

export function createSettingsStandardSession({
  account,
  directory,
  onChange = () => {},
  onApplied = () => {},
  store = defaultStore(),
  metaStore = defaultMetaStore(),
  pointerOnly = false,
  now = () => new Date().toISOString(),
}) {
  const state = {
    availability: 'offline',
    busy: null,
    message: null,
    notice: null,
    lastSavedAt: '',
    lastReadAt: '',
    lastVersion: null,
  };

  function changed() {
    onChange(state);
  }

  function row(id, detail = '') {
    state.message = detail ? { kind: 'row', id, detail } : { kind: 'row', id };
  }

  function local(key, values = {}) {
    state.message = { kind: 'local', key, values };
  }

  // Item HA: require authenticated member, `sealed`, `settings`, and `settings-sealed` in features.
  function availability() {
    const welcome = account.welcome();
    if (!welcome) return 'offline';
    if (account.accountKind() === 'guest') return 'guest';
    if (!welcome.features.includes('sealed')) return 'server-no-e2e';
    if (!welcome.features.includes('settings') || !welcome.features.includes('settings-sealed')) return 'not-offered';
    return 'ok';
  }

  function refuseIfUnavailable() {
    const current = availability();
    state.availability = current;
    if (current === 'ok') return false;
    if (current === 'server-no-e2e') row('server-no-e2e');
    else if (current === 'guest') row('not-permitted');
    else local(current === 'not-offered' ? 'settingsStandardNotOffered' : 'settingsStandardOffline');
    changed();
    return true;
  }

  function loadMeta() {
    const id = typeof account.identity === 'function' ? account.identity() : null;
    if (!id || typeof metaStore?.load !== 'function') {
      state.lastSavedAt = '';
      state.lastReadAt = '';
      state.lastVersion = null;
      return;
    }
    const meta = metaStore.load(id.host, id.login);
    state.lastSavedAt = meta.lastSavedAt ?? '';
    state.lastReadAt = meta.lastReadAt ?? '';
    state.lastVersion = meta.lastVersion ?? null;
  }

  function saveMeta() {
    const id = typeof account.identity === 'function' ? account.identity() : null;
    if (!id || typeof metaStore?.save !== 'function') return;
    metaStore.save(id.host, id.login, {
      lastSavedAt: state.lastSavedAt,
      lastReadAt: state.lastReadAt,
      lastVersion: state.lastVersion,
    });
  }

  return Object.freeze({
    state,

    // Item ER: opening the session loads only local timestamps and sends ZERO frames.
    online() {
      state.availability = availability();
      state.busy = null;
      state.message = null;
      state.notice = null;
      loadMeta();
      changed();
    },

    offline() {
      state.availability = 'offline';
      state.busy = null;
      changed();
    },

    async save(selectedGroups = SETTINGS_GROUPS.map((g) => g.id)) {
      if (state.busy || refuseIfUnavailable()) return false;
      const self = account.self();
      if (!self) {
        local('settingsStandardOffline');
        changed();
        return false;
      }
      state.busy = 'save';
      state.message = null;
      state.notice = null;
      changed();
      try {
        const built = buildClearSettingsPayload({ selectedGroups, store, pointerOnly });
        if (!built.ok) {
          local(built.reason === 'clear-payload-too-large' ? 'settingsStandardTooLarge' : 'settingsStandardNoGroupsSelected');
          return false;
        }
        const recipients = typeof directory?.recipientsForProduct === 'function'
          ? directory.recipientsForProduct(SETTINGS_PRODUCT)
          : [{ deviceId: self.deviceId, publicKey: self.publicKey }];
        const sealed = await sealSettingsStandard({
          clearPayload: built.payload,
          sender: self,
          recipients,
        });
        if (!sealed.ok) {
          local('settingsStandardTooLarge');
          return false;
        }
        const envelope = settingsSaveStandardEnvelope({
          appId: SETTINGS_APP_ID,
          formatVersion: SETTINGS_FORMAT_VERSION,
          settingsPayload: sealed.settingsPayload,
          timestamp: now(),
        });
        try {
          encodeFrame(envelope, frameLimitAuthenticated);
        } catch (error) {
          if (error instanceof FrameError) {
            local('settingsStandardTooLarge');
            return false;
          }
          throw error;
        }
        const reply = await account.request(envelope, 'settings_saved');
        if (!reply) {
          // Item ER: save stream closed before answer; repeating is safe.
          local('settingsStandardSaveInterrupted');
          return false;
        }
        if (reply.kind === 'refused') {
          row(reply.reason);
          return false;
        }
        const msg = reply.message ?? {};
        const updatedAt = typeof msg.updatedAt === 'string' && msg.updatedAt ? msg.updatedAt : now();
        const version = Number.isInteger(msg.version) ? msg.version : null;
        state.lastSavedAt = updatedAt;
        if (version !== null) state.lastVersion = version;
        saveMeta();
        state.notice = { key: 'settingsStandardSaved', values: { version: version ?? '', updatedAt } };
        log.info('settings standard saved');
        return true;
      } finally {
        state.busy = null;
        changed();
      }
    },

    async read(selectedGroups = SETTINGS_GROUPS.map((g) => g.id)) {
      if (state.busy || refuseIfUnavailable()) return false;
      const self = account.self();
      if (!self) {
        local('settingsStandardOffline');
        changed();
        return false;
      }
      const picked = Array.isArray(selectedGroups) ? selectedGroups.filter((id) => GROUP_BY_ID.has(id)) : [];
      if (picked.length === 0) {
        local('settingsStandardNoGroupsSelected');
        changed();
        return false;
      }
      state.busy = 'read';
      state.message = null;
      state.notice = null;
      changed();
      try {
        const reply = await account.request(
          settingsGetStandardEnvelope({ appId: SETTINGS_APP_ID }),
          'settings_standard_payload',
        );
        if (!reply) {
          // Item ER: interrupted read leaves local settings untouched.
          row('unanswered');
          return false;
        }
        if (reply.kind === 'refused') {
          row(reply.reason);
          return false;
        }
        const msg = reply.message ?? {};
        const opened = await openSettingsStandard({
          appId: msg.appId,
          formatVersion: msg.formatVersion,
          settingsPayload: msg.settingsPayload,
          self,
          senderTrustStatus: (from, fromKey) => (typeof directory?.senderTrustStatus === 'function'
            ? directory.senderTrustStatus(from, fromKey)
            : 'unknown'),
        });
        if (!opened.ok) {
          row(opened.code, opened.detail ?? '');
          return false;
        }
        const applied = applySettingsStandardGroups({
          clearPayload: opened.clearPayload,
          selectedGroups: picked,
          store,
          pointerOnly,
        });
        const readAt = now();
        state.lastReadAt = readAt;
        saveMeta();
        if (applied.appliedGroups.length > 0) {
          await onApplied(applied);
          state.notice = {
            key: 'settingsStandardReadDone',
            values: { count: applied.appliedGroups.length },
          };
        } else {
          state.notice = { key: 'settingsStandardReadNoGroups', values: {} };
        }
        log.info('settings standard read');
        return true;
      } finally {
        state.busy = null;
        changed();
      }
    },
  });
}
