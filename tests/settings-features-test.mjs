// Fast Node verification suite for FMSWEB-0095 (matrix rows 140..145; register F140..F145):
// covers settings search, allowlisted backup/preview/recovery/reset, INPUT-CHORD & viewer-keys,
// gamepad/remote routing, welcome eligibility, storage settings & owned cache cleanup, and
// locale/help integrity.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getStrings, missingKeys } from '../web/app/strings.js';
import { getSettingsStrings, missingSettingsKeys } from '../web/app/settings-strings.js';
import { surfaces } from '../web/app/surfaces.js';
import { getOcrStrings } from '../web/app/ocr-strings.js';
import { helpEntries } from '../web/app/help.js';
import { missingHelpTexts } from '../web/app/help-text.js';
import { searchSettings } from '../web/app/settings-search.js';
import {
  BACKUP_FORMAT,
  BACKUP_PRODUCER,
  BACKUP_REFUSAL_CODES,
  EXCLUDED_CATEGORIES,
  LEGACY_BACKUP_FORMAT,
  MAX_BACKUP_BYTES,
  applyBackupImport,
  defaultSettingsSnapshot,
  exportSettingsBackup,
  getRecoveryInfo,
  parseBackupJson,
  previewBackupImport,
  resetAllSettings,
  restoreRecoverySnapshot,
} from '../web/app/settings-backup.js';
import { createSettingsActions, formatBackupRefusalMessage } from '../web/app/settings-actions.js';
import { log } from '../web/data/log.js';
import { CANONICAL_EXCLUDED_CATEGORIES, SHARED_KEY_REGISTRY } from '../web/app/settings-backup-registry.js';
import {
  checkChordPolicy,
  chordFromKeyEvent,
  defaultInputBindings,
  findConflict,
  formatChord,
  matchesChord,
  parseChord,
} from '../web/app/input-bindings.js';
import { effectiveCommandChords, viewerCommand } from '../web/app/viewer-keys.js';
import { createGamepadRouter, resolveRemoteKeyAction } from '../web/app/gamepad-router.js';
import {
  collectBrowserCapabilities,
  isEligibleFreshProfile,
  markWelcomeCompleted,
  markWelcomeSkipped,
} from '../web/app/welcome.js';
import { normalizeStorageSettings } from '../web/app/storage-settings.js';
import { clearOwnedCacheCategory, measureOwnedCaches, readOriginStorage } from '../web/data/storage-caches.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
  } catch (error) {
    failures.push(`${name}: ${error?.stack || error?.message || error}`);
  }
}

function makeMemStore(initial = {}, { failKeys = new Set(), corruptReadKeys = new Set() } = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, structuredClone(v)]));
  return {
    map,
    readValue(key, fallback) {
      if (corruptReadKeys.has(key)) return null;
      return map.has(key) ? structuredClone(map.get(key)) : fallback;
    },
    writeValue(key, value) {
      if (failKeys.has(key)) return false;
      map.set(key, structuredClone(value));
      return true;
    },
    removeValue(key) {
      map.delete(key);
      return true;
    },
  };
}

function makeMemOpfsDir(name = 'root') {
  const files = new Map();
  const dirs = new Map();
  return {
    kind: 'directory',
    name,
    _files: files,
    _dirs: dirs,
    async getDirectoryHandle(dname, { create = false } = {}) {
      if (!dirs.has(dname)) {
        if (!create) throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
        dirs.set(dname, makeMemOpfsDir(dname));
      }
      return dirs.get(dname);
    },
    async getFileHandle(fname, { create = false } = {}) {
      if (!files.has(fname)) {
        if (!create) throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
        files.set(fname, new Uint8Array(0));
      }
      return {
        kind: 'file',
        name: fname,
        async getFile() {
          const bytes = files.get(fname);
          return { size: bytes.byteLength };
        },
      };
    },
    async removeEntry(entryName) {
      if (files.has(entryName)) {
        if (entryName === 'locked.bin') throw Object.assign(new Error('busy'), { name: 'NoModificationAllowedError' });
        files.delete(entryName);
        return;
      }
      if (dirs.has(entryName)) {
        dirs.delete(entryName);
        return;
      }
      throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
    },
    async *entries() {
      for (const [dname, sub] of dirs.entries()) yield [dname, sub];
      for (const [fname] of files.entries()) yield [fname, await this.getFileHandle(fname)];
    },
  };
}

await check('F140 settings search supports EN/RU/UK, multiword, collapsed reveal metadata, unavailable state, and excludes values', () => {
  const enEmpty = searchSettings('', { strings: getStrings('en'), settingsStrings: getSettingsStrings('en') });
  assert.equal(enEmpty.state, 'empty');

  const ruRes = searchSettings('резервная копия', { strings: getStrings('ru'), settingsStrings: getSettingsStrings('ru') });
  assert.equal(ruRes.state, 'matches');
  assert.ok(ruRes.results.some((r) => r.surfaceId === 'settings.backup'));

  const yoRes = searchSettings('темная', { strings: getStrings('ru'), settingsStrings: getSettingsStrings('ru') });
  assert.equal(yoRes.state, 'matches');
  assert.ok(yoRes.results.some((r) => r.id === 'theme'));

  const ukRes = searchSettings('мініатюр розмір', { strings: getStrings('uk'), settingsStrings: getSettingsStrings('uk') });
  assert.equal(ukRes.state, 'matches');
  assert.ok(ukRes.results.some((r) => r.id === 'storageThumbnails'));

  const collapsedMatch = searchSettings('browser-key lock', {
    strings: getStrings('en'),
    settingsStrings: getSettingsStrings('en'),
    capabilities: { keyboardLock: false, gamepad: false, storageEstimate: false },
  });
  const lockItem = collapsedMatch.results.find((r) => r.id === 'keyboardLock');
  assert.ok(lockItem);
  assert.equal(lockItem.groupId, 'settings-group-keyboard');
  assert.equal(lockItem.unavailable, true);

  const noSecretHit = searchSettings('super-secret-password-value', {
    strings: getStrings('en'),
    settingsStrings: getSettingsStrings('en'),
  });
  assert.equal(noSecretHit.state, 'no-results');
});

await check('F141 backup export writes sza-settings-backup 1.0, excludes secrets/local IDs, and round-trips', () => {
  const store = makeMemStore({
    preferences: { language: 'uk', theme: 'dark', inputProfile: 'pointer', size: 1.25, enableFeedback: true },
    'local-settings': {
      keepScreenOnPlayback: false,
      activeVideoBackdropId: 'local-opfs-backdrop-99',
      playbackOrder: 'repeat-one',
      audioBackdrop: 'equalizer-bars',
      stereoMode: 'anaglyph-sbs',
      videoFrameFormat: 'png',
    },
    'local-view': { mode: 'list', sortKey: 'date', descending: true, kinds: ['image', 'audio'] },
    'slideshow-interval': 25,
    'storage-settings': { thumbnailSizeTier: 'large', thumbnailCacheBudgetMb: 256, decodeCacheBudgetMb: 64 },
    'account-entry': { secretToken: 'SHOULD_NOT_EXPORT' },
  });
  const exported = exportSettingsBackup({ store, pointerOnly: true, now: () => '2026-12-03T12:00:00Z' });
  assert.ok(!exported.json.startsWith('\uFEFF'), 'UTF-8 JSON must not include BOM');
  assert.ok(!exported.json.includes('SHOULD_NOT_EXPORT'));
  assert.ok(!exported.json.includes('local-opfs-backdrop-99'));
  const doc = JSON.parse(exported.json);
  assert.equal(doc.format, BACKUP_FORMAT);
  assert.deepEqual(doc.version, { major: 1, minor: 0 });
  assert.equal(doc.producer, BACKUP_PRODUCER);
  assert.deepEqual(doc.excludedCategories, [...CANONICAL_EXCLUDED_CATEGORIES]);
  assert.equal(Object.keys(SHARED_KEY_REGISTRY).length, 41);
  assert.equal(Object.keys(doc.settings).length, 32);
  assert.equal(doc.settings['ui.language'], 'uk');
  assert.equal(doc.settings['playback.endAction'], 'repeatOne');
  assert.equal(doc.settings['playback.audioBackdrop'], 'equalizerBars');
  assert.equal(doc.settings['vr.stereoMode'], 'anaglyphSbs');
  assert.equal('activeVideoBackdropId' in doc.extensions['fms-web'].localSettings, false);

  const parsed = parseBackupJson(exported.json, { pointerOnly: true });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.format, 'sza-settings-backup');
  assert.equal(parsed.settings.preferences.language, 'uk');
  assert.equal(parsed.settings.preferences.size, 1.25);
  assert.equal(parsed.settings.storageSettings.thumbnailSizeTier, 'large');
  assert.equal(parsed.settings.localSettings.playbackOrder, 'repeat-one');

  assert.equal(parseBackupJson('{"format":"sza-settings-backup","format":"dup"}').reason, 'duplicate-key:format');
  assert.equal(parseBackupJson('{"format":"sza-settings-backup","version":{"major":1,"minor":0},"producer":"fms-web","settings":{"ui.theme":"dark","ui\\u002etheme":"light"}}').reason, 'duplicate-key:ui.theme');
  assert.equal(parseBackupJson('{bad').reason, 'malformed-json');
  assert.equal(parseBackupJson('x'.repeat(MAX_BACKUP_BYTES + 1)).reason, 'oversized-input');
  assert.equal(parseBackupJson(new Uint8Array([0xff, 0xfe, 0x7b])).reason, 'invalid-utf8');
  assert.equal(parseBackupJson(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(exported.json, 'utf8')])).ok, true);
  assert.equal(parseBackupJson(JSON.stringify({ settings: { 'ui.language': 'uk' } })).reason, 'unsupported-format');

  const current = exportSettingsBackup({ store: makeMemStore(), pointerOnly: true }).snapshot;
  const mergePreview = previewBackupImport(parsed, current, 'merge', { pointerOnly: true });
  assert.equal(mergePreview.nextSnapshot.preferences.language, 'uk');
  assert.equal(mergePreview.nextSnapshot.storageSettings.thumbnailSizeTier, 'large');

  const otherExtParsed = parseBackupJson(JSON.stringify({
    format: 'sza-settings-backup',
    version: { major: 1, minor: 0 },
    producer: 'fms-a',
    settings: {
      'ui.theme': 'future-token',
      'storage.thumbnailCacheBudgetMb': 200,
      'storage.decodeCacheBudgetMb': 4096,
      'sorting.copyConflict': 'ask',
    },
    extensions: {
      'fms-a': { someFlag: true },
      'fms-lite': { panel: 'left' },
    },
  }));
  assert.equal(otherExtParsed.ok, true);
  assert.deepEqual(otherExtParsed.skippedOtherProductExtensions, ['fms-a', 'fms-lite']);
  assert.equal(otherExtParsed.settings.storageSettings.thumbnailCacheBudgetMb, 256);
  assert.equal(otherExtParsed.settings.storageSettings.decodeCacheBudgetMb, 1024);
  assert.equal(otherExtParsed.settings.localSettings.copyConflict, 'skip');
  assert.ok(otherExtParsed.degradedKeys.includes('settings.storage.thumbnailCacheBudgetMb'));
  assert.ok(otherExtParsed.degradedKeys.includes('settings.storage.decodeCacheBudgetMb'));
  assert.ok(otherExtParsed.degradedKeys.includes('settings.sorting.copyConflict'));
  const localDark = { ...defaultSettingsSnapshot(), preferences: { ...defaultSettingsSnapshot().preferences, theme: 'dark' } };
  assert.equal(previewBackupImport(otherExtParsed, localDark, 'merge').nextSnapshot.preferences.theme, 'dark');
  assert.equal(previewBackupImport(otherExtParsed, localDark, 'replace').nextSnapshot.preferences.theme, 'system');
});

await check('F141 conformance vectors (12/12 from manifest.json) match SETTINGS-BACKUP 0.2', async () => {
  const vecDir = path.join(rootDir, 'tests/vectors/sza-settings-backup-v1');
  const manifest = JSON.parse(await fs.readFile(path.join(vecDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.sharedKeyCount, 41);
  assert.equal(manifest.maxBytes, MAX_BACKUP_BYTES);
  assert.equal(manifest.cases.length, 12);

  const byId = new Map();
  for (const c of manifest.cases) {
    if (c.programmatic) continue;
    const rawBytes = await fs.readFile(path.join(vecDir, c.file));
    assert.equal(rawBytes.byteLength, c.bytes, `${c.id} byte count`);
    const digest = createHash('sha256').update(rawBytes).digest('hex');
    assert.equal(digest, c.sha256, `${c.id} sha256`);
    byId.set(c.id, rawBytes);
  }

  const v1 = parseBackupJson(byId.get('01-valid-minimal'));
  assert.equal(v1.ok, true);
  assert.equal(v1.settings.preferences.language, 'en');

  const v2 = parseBackupJson(byId.get('02-valid-full-shared'));
  assert.equal(v2.ok, true);
  assert.equal(v2.producer, 'fms-a');
  assert.equal(v2.skippedUnsupportedKeys.length, 10); // 9 unsupported keys + browse.mediaKinds 'gif'
  const v2Replace = previewBackupImport(v2, defaultSettingsSnapshot(), 'replace');
  assert.equal(v2Replace.nextSnapshot.preferences.language, 'uk');
  assert.equal(v2Replace.nextSnapshot.preferences.theme, 'dark');
  assert.equal(v2Replace.nextSnapshot.localView.mode, 'list');
  assert.deepEqual(v2Replace.nextSnapshot.localView.kinds, ['image', 'video', 'audio']);
  assert.equal(v2Replace.nextSnapshot.localSettings.playbackOrder, 'repeat-one');
  assert.equal(v2Replace.nextSnapshot.localSettings.audioBackdrop, 'equalizer-bars');
  assert.equal(v2Replace.nextSnapshot.storageSettings.thumbnailCacheBudgetMb, 512);

  const v3 = parseBackupJson(byId.get('03-valid-with-extensions'));
  assert.equal(v3.ok, true);
  assert.ok(v3.skippedUnknownKeys.includes('extensions.fms-web.webOnly'));

  const v4 = parseBackupJson(byId.get('04-merge-explicit-defaults'));
  assert.equal(v4.ok, true);
  const customStore = makeMemStore({
    preferences: { language: 'ru', theme: 'dark', inputProfile: 'touch', size: 1.5 },
    'local-settings': { advanceAfterCopy: false },
    'slideshow-interval': 45,
  });
  const v4Applied = applyBackupImport({ parsed: v4, mode: 'merge', store: customStore });
  assert.equal(v4Applied.ok, true);
  assert.equal(v4Applied.appliedSnapshot.preferences.theme, 'system');
  assert.equal(v4Applied.appliedSnapshot.localSettings.advanceAfterCopy, true);
  assert.equal(v4Applied.appliedSnapshot.slideshow.interval, 10);

  const v5 = parseBackupJson(byId.get('05-forward-compat-minor-unknowns'));
  assert.equal(v5.ok, true);
  assert.equal(v5.producer, 'fms-tv');
  assert.ok(v5.skippedUnknownKeys.includes('futureMeta'));
  assert.ok(v5.skippedUnknownKeys.includes('settings.future.flag'));
  assert.ok(v5.skippedInvalidKeys.includes('settings.playback.endAction'));

  assert.equal(parseBackupJson(byId.get('06-reject-higher-major')).reason, 'unsupported-major-version');
  assert.equal(parseBackupJson(byId.get('07-reject-duplicate-key')).reason, 'duplicate-key:ui.theme');
  assert.equal(parseBackupJson(byId.get('08-reject-invalid-type')).reason, 'invalid-type:slideshow.intervalSec');
  assert.equal(parseBackupJson(byId.get('09-reject-over-depth')).reason, 'max-depth-exceeded');

  const v10 = parseBackupJson(byId.get('10-hostile-nested-secrets'));
  assert.equal(v10.ok, true);
  assert.equal(v10.ignoredSecretKeys, 15);
  assert.equal(v10.settings.preferences.language, 'uk');

  assert.equal(parseBackupJson(byId.get('11-reject-malformed')).reason, 'malformed-json');
  assert.equal(parseBackupJson(Buffer.alloc(1048577, ' ')).reason, 'oversized-input');
});

await check('F141 legacy fms-web-settings-backup adapter and verified recovery restore preserve compatibility', () => {
  const legacyHostile = JSON.stringify({
    format: LEGACY_BACKUP_FORMAT,
    producer: 'fms-web',
    version: { major: 1, minor: 0 },
    settings: {
      preferences: { language: 'en', theme: 'light', password: 'leak', unknownField: 123 },
      localSettings: { perspectiveBars: true },
      storageSettings: { thumbnailSizeTier: 'xlarge' },
      secret: { token: 'bad' },
    },
  });
  const parsedLegacy = parseBackupJson(legacyHostile, { pointerOnly: false });
  assert.equal(parsedLegacy.ok, true);
  assert.equal(parsedLegacy.format, 'fms-web-settings-backup');
  assert.equal(parsedLegacy.settings.preferences.language, 'en');
  assert.equal(parsedLegacy.settings.localSettings.perspectiveBars, true);
  assert.equal(parsedLegacy.settings.storageSettings.thumbnailSizeTier, 'xlarge');
  assert.equal(parsedLegacy.ignoredSecretKeys, 3);
  assert.deepEqual(parsedLegacy.skippedUnknownKeys, ['settings.preferences.unknownField']);

  const failingStore = makeMemStore(
    { preferences: { language: 'ru', theme: 'dark', inputProfile: 'touch', size: 1 } },
    { failKeys: new Set(['settings-recovery']) },
  );
  const parsed = parseBackupJson(JSON.stringify({
    format: 'sza-settings-backup',
    producer: 'fms-web',
    version: { major: 1, minor: 0 },
    settings: { 'ui.language': 'en' },
  }));
  const failApply = applyBackupImport({ parsed, mode: 'merge', store: failingStore });
  assert.equal(failApply.ok, false);
  assert.equal(failApply.error, 'recovery-failed');
  assert.equal(failingStore.readValue('preferences', {}).language, 'ru');

  const failReset = resetAllSettings({ store: failingStore });
  assert.equal(failReset.ok, false);
  assert.equal(failingStore.readValue('preferences', {}).language, 'ru');

  const goodStore = makeMemStore({
    preferences: { language: 'ru', theme: 'dark', inputProfile: 'touch', size: 1.5 },
    'account-entry': { deviceId: 'keep-me' },
  });
  const applied = applyBackupImport({ parsed, mode: 'replace', store: goodStore });
  assert.equal(applied.ok, true);
  assert.equal(goodStore.readValue('preferences', {}).language, 'en');
  assert.equal(goodStore.readValue('account-entry', {}).deviceId, 'keep-me');
  assert.ok(getRecoveryInfo({ store: goodStore }));

  const restored = restoreRecoverySnapshot({ store: goodStore });
  assert.equal(restored.ok, true);
  assert.equal(goodStore.readValue('preferences', {}).language, 'ru');
  assert.equal(goodStore.readValue('preferences', {}).size, 1.5);
});

await check('FMSWEB-0154 every settings reader refusal code maps to a plain-word sentence in EN/RU/UK with no code in UI and code in log only', async () => {
  const readerSource = await fs.readFile(path.join(rootDir, 'web/app/settings-backup.js'), 'utf8');
  const sourceCodes = new Set();
  for (const m of readerSource.matchAll(/return\s*\{\s*ok:\s*false,\s*reason:\s*(?:'([^']+)'|`([^`$]+):\$\{[^}]+\}`)\s*\}/g)) {
    sourceCodes.add(m[1] ?? m[2]);
  }
  assert.deepEqual([...sourceCodes].sort(), [...BACKUP_REFUSAL_CODES].sort());

  const expectedSuffix = {
    en: 'No settings were changed.',
    ru: 'Настройки не изменены.',
    uk: 'Налаштування не змінено.',
  };
  const allCodes = [
    ...BACKUP_REFUSAL_CODES,
    'duplicate-key:ui.theme',
    'invalid-type:slideshow.intervalSec',
    'read-failed',
    'unexpected-future-code',
  ];

  for (const lang of ['en', 'ru', 'uk']) {
    for (const code of allCodes) {
      const baseCode = code.includes(':') ? code.slice(0, code.indexOf(':')) : code;
      const msg = formatBackupRefusalMessage(code, lang);
      assert.ok(msg.length > 0, `${lang}:${code} must be non-empty`);
      assert.ok(msg.endsWith(expectedSuffix[lang]), `${lang}:${code} must end with unchanged notice`);
      assert.equal(msg.includes('('), false, `${lang}:${code} must not contain brackets`);
      assert.equal(msg.includes(')'), false, `${lang}:${code} must not contain brackets`);
      assert.equal(msg.includes(code), false, `${lang}:${code} must not leak raw code`);
      assert.equal(msg.includes(baseCode), false, `${lang}:${code} must not leak base code`);
      assert.equal(msg.includes('ui.theme'), false, `${lang}:${code} must not leak setting key`);
      assert.equal(msg.includes('slideshow.intervalSec'), false, `${lang}:${code} must not leak setting key`);
      assert.equal(/\b[a-z]+-[a-z-]+\b/.test(msg), false, `${lang}:${code} must not contain kebab-case code: ${msg}`);
    }
  }

  let uiState = { mode: 'merge', parsed: null, preview: null, fileName: '', statusMessage: '' };
  let renderCount = 0;
  const actions = createSettingsActions({
    pointerOnly: false,
    getLanguage: () => 'ru',
    getBackupUiState: () => uiState,
    setBackupUiState: (next) => { uiState = next; },
    getStorageSettings: () => ({}),
    setStorageSettings: () => {},
    getStorageRuntime: () => ({}),
    setStorageRuntime: () => {},
    activeCacheOps: () => new Set(),
    refreshStorageStats: async () => {},
    reloadSettingsFromStore: () => {},
    render: () => { renderCount += 1; },
  });

  const badFiles = [
    { name: 'secret-name-big.json', expectedCode: 'oversized-input', bytes: Buffer.alloc(MAX_BACKUP_BYTES + 1, ' ') },
    { name: 'secret-name-dup.json', expectedCode: 'duplicate-key:ui.theme', text: '{"format":"sza-settings-backup","version":{"major":1,"minor":0},"producer":"fms-web","settings":{"ui.theme":"dark","ui.theme":"light"}}' },
    { name: 'secret-name-bad.json', expectedCode: 'malformed-json', text: '{bad' },
    { name: 'secret-name-deep.json', expectedCode: 'max-depth-exceeded', text: '{"a":{"b":{"c":{"d":{"e":{"f":{"g":{"h":{"i":1}}}}}}}}}' },
    { name: 'secret-name-major.json', expectedCode: 'unsupported-major-version', text: '{"format":"sza-settings-backup","version":{"major":2,"minor":0},"producer":"fms-web","settings":{}}' },
    { name: 'secret-name-type.json', expectedCode: 'invalid-type:slideshow.intervalSec', text: '{"format":"sza-settings-backup","version":{"major":1,"minor":0},"producer":"fms-web","settings":{"slideshow.intervalSec":"fast"}}' },
    { name: 'secret-name-empty.json', expectedCode: 'empty-input', text: '   ' },
    { name: 'secret-name-unreadable.json', expectedCode: 'read-failed', throwRead: true },
  ];

  const origWarn = console.warn;
  console.warn = () => {};
  try {
    for (const item of badFiles) {
      const beforeLines = log.recent().lines.length;
      const fakeFile = item.throwRead
        ? { name: item.name, async arrayBuffer() { throw new Error('disk error'); } }
        : item.bytes
          ? { name: item.name, async arrayBuffer() { return item.bytes.buffer.slice(item.bytes.byteOffset, item.bytes.byteOffset + item.bytes.byteLength); } }
          : { name: item.name, async text() { return item.text; } };
      await actions.readBackupFile(fakeFile);
      assert.equal(uiState.parsed, null);
      assert.equal(uiState.preview, null);
      assert.ok(uiState.statusMessage.endsWith('Настройки не изменены.'));
      assert.equal(uiState.statusMessage.includes(item.expectedCode), false);
      assert.equal(/\b[a-z]+-[a-z-]+\b/.test(uiState.statusMessage), false);
      const newLines = log.recent().lines.slice(beforeLines);
      assert.ok(newLines.some((line) => line.includes(item.expectedCode)), `log must contain ${item.expectedCode}`);
      assert.equal(newLines.some((line) => line.includes(item.name)), false, 'log must not contain user file name');
    }
  } finally {
    console.warn = origWarn;
  }
  assert.equal(renderCount, badFiles.length);
});

await check('F142 INPUT-CHORD parsing, refusal rules, conflict registry with disabled bindings, and viewerCommand overrides', () => {
  assert.equal(formatChord(parseChord('alt + control + shift + f12')), 'Ctrl+Shift+Alt+F12');
  assert.equal(formatChord(parseChord('Escape')), 'Esc');
  assert.equal(parseChord(''), null);
  assert.equal(parseChord('Ctrl+A+B'), null);
  assert.equal(parseChord('Ctrl+Hyper+F12'), null);

  const altGrEvent = { code: 'KeyE', key: '€', ctrlKey: true, altKey: true, shiftKey: false, metaKey: false, getModifierState: (m) => m === 'AltGraph' };
  assert.equal(chordFromKeyEvent(altGrEvent), null);
  assert.equal(matchesChord(altGrEvent, 'Ctrl+Alt+E'), false);

  assert.equal(checkChordPolicy('F1').reason, 'reserved-help');
  assert.equal(checkChordPolicy('Ctrl+C').reason, 'reserved-editing');
  assert.equal(checkChordPolicy('Shift+A').reason, 'reserved-editing');
  assert.equal(checkChordPolicy('Ctrl+Alt+E').reason, 'reserved-editing');
  assert.equal(checkChordPolicy('Ctrl+N').reason, 'reserved-browser');
  assert.equal(checkChordPolicy('Ctrl+N', { keyboardLockActive: true, lockedKeys: new Set(['Ctrl+N']) }).allowed, true);
  assert.equal(checkChordPolicy('Alt+Q').allowed, true);

  const bindings = defaultInputBindings();
  bindings.keyboard.random = { chord: 'Alt+Q', enabled: false };
  assert.equal(findConflict('fullscreen', 'Alt+Q', bindings)?.ownerId, 'random');
  assert.equal(findConflict('fullscreen', 'F1', bindings)?.kind, 'fixed');

  // Custom binding overrides default and stops old default from firing.
  const custom = defaultInputBindings();
  custom.keyboard.random = { chord: 'Alt+Q', enabled: true };
  assert.equal(viewerCommand({ code: 'KeyQ', key: 'q', altKey: true, ctrlKey: false, shiftKey: false, metaKey: false }, { customBindings: custom }), 'random');
  assert.equal(viewerCommand({ code: 'KeyY', key: 'y', altKey: false, ctrlKey: false, shiftKey: false, metaKey: false }, { customBindings: custom }), null);
  assert.equal(effectiveCommandChords(custom).random, 'Alt+Q');
});

await check('F143 gamepad router and TV-remote dispatcher behave separately and refuse system buttons', () => {
  const listeners = new Map();
  let fakePad = {
    index: 0,
    id: 'MockPad',
    connected: true,
    buttons: Array.from({ length: 17 }, () => ({ pressed: false })),
    axes: [0, 0, 0, 0],
  };
  let nowMs = 100;
  const actions = [];
  const bindings = defaultInputBindings();
  const router = createGamepadRouter({
    getBindings: () => bindings,
    getContext: () => 'browse',
    onAction: (a) => actions.push(a),
    win: {
      addEventListener: (name, fn) => listeners.set(name, fn),
      removeEventListener: (name) => listeners.delete(name),
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
    },
    nav: { getGamepads: () => [fakePad] },
    now: () => nowMs,
  });

  fakePad.buttons[16].pressed = true;
  fakePad.buttons[0].pressed = true;
  router.pollOnce();
  assert.equal(actions.length, 1);
  assert.equal(actions[0].action, 'confirm');

  // Held D-pad repeat
  fakePad.buttons[0].pressed = false;
  fakePad.buttons[13].pressed = true;
  nowMs = 200;
  router.pollOnce();
  nowMs = 700;
  router.pollOnce();
  assert.equal(actions.filter((a) => a.action === 'move' && a.direction === 'down').length, 2);
  router.dispose();

  // TV remote independent path
  assert.equal(resolveRemoteKeyAction({ key: 'Home' }, { bindings, context: 'browse' }).reserved, true);
  assert.equal(resolveRemoteKeyAction({ key: 'MediaPlayPause' }, { bindings, context: 'player' }).action, 'playPause');
  assert.equal(resolveRemoteKeyAction({ key: 'MediaPlayPause' }, { bindings, context: 'player', isEditable: true }), null);
});

await check('F144 welcome eligibility protects existing profiles, deep links, and file launches', () => {
  assert.equal(isEligibleFreshProfile({ hasPreferences: false, hasLastScreen: false, hash: '#/', hasLaunchedFiles: false }), true);
  assert.equal(isEligibleFreshProfile({ hasPreferences: true, hasLastScreen: false, hash: '#/' }), false);
  assert.equal(isEligibleFreshProfile({ hasPreferences: false, hasLastScreen: true, hash: '#/' }), false);
  assert.equal(isEligibleFreshProfile({ hasPreferences: false, hasLastScreen: false, hash: '#admin' }), false);
  assert.equal(isEligibleFreshProfile({ hasPreferences: false, hasLastScreen: false, hash: '#/', hasLaunchedFiles: true }), false);

  const store = makeMemStore();
  markWelcomeSkipped(() => '2026-12-02T00:00:00Z', store.writeValue);
  assert.equal(isEligibleFreshProfile({ welcomeState: store.readValue('welcome-state', null) }), false);
  markWelcomeCompleted(() => '2026-12-02T00:01:00Z', store.writeValue);
  assert.equal(store.readValue('welcome-state', null).completed, true);
  assert.equal(typeof collectBrowserCapabilities({}).folderReadWrite, 'boolean');
});

await check('F145 storage settings, unavailable origin estimate, and scoped owned cache cleanup', async () => {
  const norm = normalizeStorageSettings({ thumbnailSizeTier: 'xlarge', thumbnailCacheBudgetMb: 512, decodeCacheBudgetMb: 9999 });
  assert.equal(norm.thumbnailSizeTier, 'xlarge');
  assert.equal(norm.thumbnailCacheBudgetMb, 512);
  assert.equal(norm.decodeCacheBudgetMb, 0);

  const noEst = await readOriginStorage({ nav: {} });
  assert.equal(noEst.supported, false);
  assert.equal(noEst.usage, null);

  const opfsRoot = makeMemOpfsDir();
  const thumbDir = await opfsRoot.getDirectoryHandle('fms-web-thumb-cache', { create: true });
  thumbDir._files.set('a.webp', new Uint8Array(1200));
  const foreignDir = await opfsRoot.getDirectoryHandle('other-user-data', { create: true });
  foreignDir._files.set('keep.dat', new Uint8Array(50));

  const storageMock = { getDirectory: async () => opfsRoot };
  const cacheNames = new Set(['fms-web-v1', 'foreign-site-cache']);
  const cachesMock = {
    keys: async () => [...cacheNames],
    open: async () => ({ keys: async () => [], match: async () => null }),
    delete: async (name) => cacheNames.delete(name),
  };

  const busyRes = await clearOwnedCacheCategory('thumbnails', { storage: storageMock, cachesApi: cachesMock, activeOps: new Set(['thumbnails']) });
  assert.equal(busyRes.ok, false);
  assert.equal(busyRes.reason, 'busy');

  const cats = await measureOwnedCaches({ storage: storageMock, cachesApi: cachesMock, trash: { listItems: async () => [{ id: '1', size: 300 }] } });
  assert.equal(cats.find((c) => c.id === 'thumbnails').bytes, 1200);
  assert.equal(cats.find((c) => c.id === 'trash').bytes, 300);

  const clearedThumb = await clearOwnedCacheCategory('thumbnails', { storage: storageMock, cachesApi: cachesMock });
  assert.equal(clearedThumb.ok, true);
  assert.equal(clearedThumb.removedCount, 1);
  assert.equal(foreignDir._files.has('keep.dat'), true);

  const clearedAppCache = await clearOwnedCacheCategory('appCache', { storage: storageMock, cachesApi: cachesMock });
  assert.equal(clearedAppCache.ok, true);
  assert.equal(cacheNames.has('foreign-site-cache'), true);
});

await check('Locales and help-map/help-text cover every surface and entry across EN/RU/UK', async () => {
  assert.deepEqual(missingKeys(), []);
  assert.deepEqual(missingSettingsKeys(), []);
  const ids = helpEntries.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(missingHelpTexts(ids, ['en', 'ru', 'uk']), []);

  const mapRaw = await fs.readFile(path.join(rootDir, 'web/help/help-map.json'), 'utf8');
  const map = JSON.parse(mapRaw);
  // The OCR surface takes its title from its own string table, as the UI shows it.
  const en = { ...getStrings('en'), ...getOcrStrings('en') };
  assert.deepEqual(map.surfaces.map((s) => s.id), surfaces.map((s) => s.id));
  for (const row of map.surfaces) {
    const surface = surfaces.find((s) => s.id === row.id);
    assert.equal(row.help, surface.helpTopic);
    assert.equal(row.name, en[surface.titleKey]);
  }
});

console.log(`SETTINGS_FEATURES_TESTS: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  for (const f of failures) console.error(f);
  process.exit(1);
}
