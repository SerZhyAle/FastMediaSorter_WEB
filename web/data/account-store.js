import { readValue, removeValue, writeValue } from './local-store.js';
import { createDeviceKeys, forgetDeviceKeys, loadDeviceKeys, openStored, sealStored } from './device-key-store.js';
import { toBase64Url } from './e2e/bytes.js';
import { log } from './log.js';

// The page's one account entry (DEVICE-EXCHANGE items AA and DF, WEB-BINDING device-key-and-token-store):
// the server it belongs to, the login, this browser's deviceId and name and the account's kind, kept in
// local storage, and the device token kept only as ciphertext under the device's non-extractable store
// key. No password and no invitation is ever kept. Losing the device key loses the token with it.

const entryKey = 'exchange-entry';
const entryVersion = 1;

export function newDeviceId() {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
}

// The public half of the device key as the record's `e2eKey` (item DF): the 65-byte SEC1 point.
export function e2eKeyOf(keys) {
  return { v: 1, kem: toBase64Url(keys.publicKey) };
}

function validEntry(value, host) {
  return value && value.v === entryVersion && value.host === host && typeof value.login === 'string'
    && typeof value.deviceId === 'string' && value.deviceId.length === 22;
}

// The entry of this page's server, without its token, or null when the browser holds none.
export function loadEntry(host) {
  const value = readValue(entryKey, null);
  if (!validEntry(value, host)) return null;
  return Object.freeze({
    host: value.host,
    login: value.login,
    deviceId: value.deviceId,
    deviceName: typeof value.deviceName === 'string' ? value.deviceName : '',
    accountKind: value.accountKind === 'guest' ? 'guest' : 'member',
    hasToken: Boolean(value.token),
  });
}

// Keeps the entry; `token` is sealed under the device's store key, or dropped when null (a device that
// was signed out keeps its entry and asks for the password).
export async function saveEntry(entry, keys, token) {
  const record = {
    v: entryVersion,
    host: entry.host,
    login: entry.login,
    deviceId: entry.deviceId,
    deviceName: entry.deviceName,
    accountKind: entry.accountKind,
    token: token && keys ? await sealStored(keys, token) : null,
  };
  return writeValue(entryKey, record);
}

// The device token of the entry, or null when none is kept or this browser's key no longer opens it.
export async function loadToken(entry, keys) {
  const value = readValue(entryKey, null);
  if (!validEntry(value, entry.host) || value.deviceId !== entry.deviceId || !value.token || !keys) return null;
  try {
    return await openStored(keys, value.token);
  } catch (error) {
    log.warn(`device token could not be opened (${error && error.name})`);
    return null;
  }
}

// The device keys this entry trusts (item DG, trust on first use): `deviceId` -> the `kem` first seen for
// it. Public keys, not secrets; they belong to one entry and go with it.
const trustKey = 'exchange-trust';

export function loadTrust(ownDeviceId) {
  const value = readValue(trustKey, null);
  const kept = new Map();
  if (!value || value.v !== entryVersion || value.owner !== ownDeviceId || typeof value.keys !== 'object' || value.keys === null) return kept;
  for (const [deviceId, kem] of Object.entries(value.keys)) {
    if (typeof kem === 'string') kept.set(deviceId, kem);
  }
  return kept;
}

export function saveTrust(ownDeviceId, kept) {
  return writeValue(trustKey, { v: entryVersion, owner: ownDeviceId, keys: Object.fromEntries(kept) });
}

// Per-entry auto-attach preference and attached folder metadata (DEVICE-EXCHANGE item AD step 5,
// sections 9.3 and 9.8). Keyed by server host + login so attachments survive sign-out and rebind
// when the same account signs in again. Holds non-secret metadata only - never `access`,
// `sealedAccess`, `shareId` or a PIN.
const attachmentsKey = 'exchange-attachments';

function attachmentAccountKey(host, login) {
  if (!host || !login) return '';
  return `${String(host)}|${String(login).toLowerCase()}`;
}

function sanitizeAttachedItem(item) {
  if (!item || typeof item !== 'object' || typeof item.resourceId !== 'string' || !item.resourceId) return null;
  return {
    resourceId: item.resourceId,
    deviceId: typeof item.deviceId === 'string' ? item.deviceId : '',
    deviceName: typeof item.deviceName === 'string' ? item.deviceName : '',
    name: typeof item.name === 'string' && item.name ? item.name : item.resourceId,
    kind: typeof item.kind === 'string' ? item.kind : '',
    locked: item.locked === true,
  };
}

export function loadAttachments(host, login) {
  const key = attachmentAccountKey(host, login);
  const empty = { autoAttach: false, seen: [], attached: [] };
  if (!key) return empty;
  const store = readValue(attachmentsKey, null);
  const record = store?.v === entryVersion && store.byAccount && typeof store.byAccount === 'object'
    ? store.byAccount[key]
    : null;
  if (!record || typeof record !== 'object') return empty;
  const seen = Array.isArray(record.seen) ? record.seen.filter((id) => typeof id === 'string' && id) : [];
  const attached = Array.isArray(record.attached) ? record.attached.map(sanitizeAttachedItem).filter(Boolean) : [];
  return {
    autoAttach: record.autoAttach === true,
    seen,
    attached,
  };
}

export function saveAttachments(host, login, data) {
  const key = attachmentAccountKey(host, login);
  if (!key) return false;
  const existing = readValue(attachmentsKey, null);
  const byAccount = existing?.v === entryVersion && existing.byAccount && typeof existing.byAccount === 'object'
    ? { ...existing.byAccount }
    : {};
  byAccount[key] = {
    autoAttach: data?.autoAttach === true,
    seen: [...new Set((Array.isArray(data?.seen) ? data.seen : []).filter((id) => typeof id === 'string' && id))],
    attached: (Array.isArray(data?.attached) ? data.attached : []).map(sanitizeAttachedItem).filter(Boolean),
  };
  return writeValue(attachmentsKey, { v: entryVersion, byAccount });
}

export function forgetEntry() {
  removeValue(trustKey);
  return removeValue(entryKey);
}

// Per-entry settings standard metadata (DEVICE-EXCHANGE item ER): non-secret timestamps and
// version only (`lastSavedAt`, `lastReadAt`, `lastVersion`), keyed by server host + login.
const settingsStandardKey = 'exchange-settings-standard';

export function loadSettingsStandardMeta(host, login) {
  const key = attachmentAccountKey(host, login);
  const empty = { lastSavedAt: '', lastReadAt: '', lastVersion: null };
  if (!key) return empty;
  const store = readValue(settingsStandardKey, null);
  const record = store?.v === entryVersion && store.byAccount && typeof store.byAccount === 'object'
    ? store.byAccount[key]
    : null;
  if (!record || typeof record !== 'object') return empty;
  return {
    lastSavedAt: typeof record.lastSavedAt === 'string' ? record.lastSavedAt : '',
    lastReadAt: typeof record.lastReadAt === 'string' ? record.lastReadAt : '',
    lastVersion: Number.isInteger(record.lastVersion) && record.lastVersion >= 1 ? record.lastVersion : null,
  };
}

export function saveSettingsStandardMeta(host, login, meta) {
  const key = attachmentAccountKey(host, login);
  if (!key) return false;
  const existing = readValue(settingsStandardKey, null);
  const byAccount = existing?.v === entryVersion && existing.byAccount && typeof existing.byAccount === 'object'
    ? { ...existing.byAccount }
    : {};
  byAccount[key] = {
    lastSavedAt: typeof meta?.lastSavedAt === 'string' ? meta.lastSavedAt : '',
    lastReadAt: typeof meta?.lastReadAt === 'string' ? meta.lastReadAt : '',
    lastVersion: Number.isInteger(meta?.lastVersion) && meta.lastVersion >= 1 ? meta.lastVersion : null,
  };
  return writeValue(settingsStandardKey, { v: entryVersion, byAccount });
}

// Asks the browser to keep this page's storage; returns whether it is kept (null where the browser
// does not say). WebKit erases script-written storage after 7 days of use without a visit.
export async function keepStorage(nav = globalThis.navigator) {
  try {
    if (typeof nav?.storage?.persisted !== 'function') return null;
    if (await nav.storage.persisted()) return true;
    if (typeof nav.storage.persist !== 'function') return false;
    return await nav.storage.persist();
  } catch (error) {
    log.info(`storage persistence is not available (${error && error.name})`);
    return null;
  }
}

export const deviceKeys = Object.freeze({ create: createDeviceKeys, load: loadDeviceKeys, forget: forgetDeviceKeys });
