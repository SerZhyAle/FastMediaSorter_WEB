import assert from 'node:assert/strict';
import { createSourcePinStore, isValidPinFormat } from '../web/data/source-pin-store.js';
import { createSourcePinSession } from '../web/app/source-pin.js';
import { createLocalBrowser } from '../web/app/local-browser.js';
import { recentFolderKey } from '../web/data/local-history.js';
import { log } from '../web/data/log.js';
import { buildReport } from '../web/app/diagnostic-report.js';
import { exportSettingsBackup } from '../web/app/settings-backup.js';

function createMemoryBackend(initial = new Map()) {
  const map = new Map(initial);
  return {
    map,
    async get(k) { return map.get(k) ?? null; },
    async put(rec) { map.set(rec.sourceKey, rec); },
    async delete(k) { map.delete(k); },
    async keys() { return [...map.keys()]; },
  };
}

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
}

await check('PIN format preserves leading zeroes as exact strings', () => {
  assert.equal(isValidPinFormat('0042'), true);
  assert.equal(isValidPinFormat('42'), true);
  assert.equal(isValidPinFormat(''), false);
  assert.equal(isValidPinFormat(' 0042'), false);
  assert.equal(isValidPinFormat('12ab'), false);
});

await check('SOURCE-PIN section 4 conformance cases', async () => {
  const backend = createMemoryBackend();
  const flags = new Map();
  const store = createSourcePinStore({ backend });
  const pinSession = createSourcePinSession({
    store,
    onFlagChange: async (key, val) => { flags.set(key, val); },
  });

  // 1. Legacy unprotected source opens without prompt.
  let readsA = 0;
  let readsB = 0;
  let readsLegacy = 0;
  const legacySource = {
    label: 'LegacyFolder',
    handle: { name: 'LegacyFolder', kind: 'directory' },
    writable: false,
    async list() { readsLegacy += 1; return [{ name: 'a.jpg', isFolder: false, size: 1, lastModified: 1 }]; },
  };
  const sourceA = {
    label: 'FolderA',
    handle: { name: 'FolderA', kind: 'directory' },
    writable: false,
    async list() { readsA += 1; return [{ name: 'b.jpg', isFolder: false, size: 2, lastModified: 2 }]; },
  };
  const sourceB = {
    label: 'FolderB',
    handle: { name: 'FolderB', kind: 'directory' },
    writable: false,
    async list() { readsB += 1; return [{ name: 'c.jpg', isFolder: false, size: 3, lastModified: 3 }]; },
  };

  const keyLegacy = recentFolderKey(legacySource.label, legacySource.handle);
  const keyA = recentFolderKey(sourceA.label, sourceA.handle);
  const keyB = recentFolderKey(sourceB.label, sourceB.handle);

  const browser = createLocalBrowser({ locale: () => 'en', onChange: () => {}, sourcePin: pinSession });
  browser.open(legacySource);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(readsLegacy, 1);
  assert.equal(browser.state.pinGate, null);

  // 2. Set PINs with leading zeroes on two distinct sources.
  assert.equal((await pinSession.setPin(keyA, '0042', '0042')).ok, true);
  assert.equal((await pinSession.setPin(keyB, '0999', '0999')).ok, true);
  assert.equal(flags.get(keyA), true);
  assert.equal(flags.get(keyB), true);

  // 3. Reload simulation: new session shares store, no persisted unlock.
  const reloadedPin = createSourcePinSession({ store: createSourcePinStore({ backend }), onFlagChange: async (k, v) => flags.set(k, v) });
  const reloadedBrowser = createLocalBrowser({ locale: () => 'en', onChange: () => {}, sourcePin: reloadedPin });
  assert.equal((await reloadedPin.checkAccess(keyA, { markedProtected: true })).status, 'locked');

  // 4. Entry paths (direct open, recent list, direct link) perform ZERO reads before proof.
  reloadedBrowser.open(sourceA);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(readsA, 0);
  assert.equal(reloadedBrowser.state.pinGate?.sourceKey, keyA);
  assert.equal(reloadedBrowser.state.pinGate?.status, 'locked');

  // Wrong PIN ("42" instead of "0042") fails and leaves locked with 0 reads.
  assert.equal((await reloadedBrowser.resolvePinGate('42')).ok, false);
  assert.equal(readsA, 0);
  assert.equal(reloadedBrowser.state.pinGate?.sourceKey, keyA);

  // Cancel leaves locked with 0 reads.
  reloadedBrowser.cancelPinGate();
  assert.equal(reloadedBrowser.state.pinGate, null);
  assert.equal(readsA, 0);

  // Recent item entry path performs 0 reads and 0 permission prompts before proof.
  let permissionAsked = 0;
  const recentA = {
    key: keyA,
    label: 'FolderA',
    pinProtected: true,
    handle: {
      name: 'FolderA',
      kind: 'directory',
      async queryPermission() { permissionAsked += 1; return 'granted'; },
    },
  };
  const recentRes = await reloadedBrowser.reopenRecent(recentA);
  assert.equal(recentRes, 'locked');
  assert.equal(permissionAsked, 0);
  assert.equal(readsA, 0);

  // Direct link entry path performs 0 reads before proof.
  const linkRes = await reloadedBrowser.openSavedSourceByKey(keyA);
  assert.equal(linkRes, 'locked');
  assert.equal(readsA, 0);

  // Exact PIN "0042" unlocks sourceA and proceeds.
  const okUnlock = await reloadedBrowser.resolvePinGate('0042');
  assert.equal(okUnlock.ok, true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(reloadedPin.isUnlockedInMemory(keyA), true);

  // 5. Two distinct protected sources: unlocking sourceB clears unlock of sourceA (never leaks).
  reloadedBrowser.open(sourceB);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(readsB, 0);
  assert.equal(reloadedBrowser.state.pinGate?.sourceKey, keyB);
  assert.equal((await reloadedBrowser.resolvePinGate('0999')).ok, true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(readsB, 1);
  assert.equal(reloadedPin.isUnlockedInMemory(keyB), true);
  assert.equal(reloadedPin.isUnlockedInMemory(keyA), false);

  // 6. Change & remove PIN require current PIN.
  assert.equal((await reloadedPin.changePin(keyA, '9999', '1234', '1234')).ok, false);
  assert.equal((await reloadedPin.changePin(keyA, '0042', '0123', '0123')).ok, true);
  assert.equal((await reloadedPin.removePin(keyA, '0042')).ok, false);
  assert.equal((await reloadedPin.removePin(keyA, '0123')).ok, true);
  assert.equal(flags.get(keyA), false);

  // 7. Missing or corrupt verifier fails closed (never treated as unprotected).
  backend.map.delete(keyB);
  const missingCheck = await reloadedPin.checkAccess(keyB, { markedProtected: true });
  assert.equal(missingCheck.status, 'verifier-unavailable');
  backend.map.set(keyB, { sourceKey: keyB, algorithm: 'BROKEN', saltHex: '00', hashHex: '00' });
  const corruptCheck = await reloadedPin.checkAccess(keyB, { markedProtected: true });
  assert.equal(corruptCheck.status, 'verifier-unavailable');

  // 8. PIN and verifier excluded from logs, diagnostics, and general settings backup.
  const serializedBackend = JSON.stringify([...backend.map.values()]);
  assert.equal(serializedBackend.includes('0042'), false);
  assert.equal(serializedBackend.includes('0999'), false);
  assert.equal(log.recent().lines.join('\n').includes('0042'), false);
  assert.equal(log.recent().lines.join('\n').includes('0999'), false);
  const report = buildReport({
    facts: {
      buildStamp: 'test', userAgent: 'ua', brands: 'b', platform: 'p', languages: ['en'],
      viewport: '100x100', devicePixelRatio: 1, online: true, secureContext: true, storagePersisted: false,
      apis: {},
    },
    preferences: { language: 'en', theme: 'light', inputProfile: 'pointer', size: 1 },
    resolvedTheme: 'light',
    log: log.recent(),
  });
  const reportText = Buffer.from(report.bytes).toString('utf8');
  assert.equal(reportText.includes('0999'), false);
  const backup = exportSettingsBackup({
    store: { readValue: (_, fb) => fb, writeValue: () => {}, removeValue: () => {} },
  });
  assert.equal(backup.json.includes('0999'), false);
  assert.equal(backup.json.includes('fms-web-source-pins'), false);
});

console.log(`SOURCE-PIN: PASS (${passed} checks)`);
