import { createAppTrash } from '../data/app-trash.js';
import { saveBytes, saveTextWithPicker } from '../data/file-download.js';
import { log } from '../data/log.js';
import { clearOwnedCacheCategory, requestPersistentStorage } from '../data/storage-caches.js';
import {
  applyBackupImport,
  exportSettingsBackup,
  parseBackupJson,
  previewBackupImport,
  resetAllSettings,
  restoreRecoverySnapshot,
} from './settings-backup.js';
import { getSettingsStrings } from './settings-strings.js';
import { saveStorageSettings } from './storage-settings.js';

// Extracted settings backup and storage action handlers for web/main.js.

function fillTemplate(text, values) {
  return String(text ?? '').replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));
}

const BACKUP_REFUSAL_KEY_BY_CODE = Object.freeze({
  'oversized-input': 'backupRefusalOversizedInput',
  'empty-input': 'backupRefusalEmptyInput',
  'invalid-utf8': 'backupRefusalInvalidUtf8',
  'duplicate-key': 'backupRefusalDuplicateKey',
  'malformed-json': 'backupRefusalMalformedJson',
  'invalid-root': 'backupRefusalInvalidRoot',
  'max-depth-exceeded': 'backupRefusalMaxDepthExceeded',
  'unsupported-format': 'backupRefusalUnsupportedFormat',
  'invalid-producer': 'backupRefusalInvalidProducer',
  'unsupported-producer': 'backupRefusalUnsupportedProducer',
  'invalid-version': 'backupRefusalInvalidVersion',
  'unsupported-major-version': 'backupRefusalUnsupportedMajorVersion',
  'missing-settings': 'backupRefusalMissingSettings',
  'invalid-extensions': 'backupRefusalInvalidExtensions',
  'invalid-type': 'backupRefusalInvalidType',
  'read-failed': 'backupRefusalReadFailed',
});

export function formatBackupRefusalMessage(reasonCode, language) {
  const ss = getSettingsStrings(language);
  const raw = String(reasonCode ?? '');
  const baseCode = raw.includes(':') ? raw.slice(0, raw.indexOf(':')) : raw;
  const key = BACKUP_REFUSAL_KEY_BY_CODE[baseCode] ?? 'backupRefusalUnknown';
  const plainReason = ss[key] ?? ss.backupRefusalUnknown;
  return fillTemplate(ss.backupImportErrorInvalid, { reason: plainReason });
}

export function createSettingsActions({
  pointerOnly,
  getLanguage,
  getBackupUiState,
  setBackupUiState,
  getStorageSettings,
  setStorageSettings,
  getStorageRuntime,
  setStorageRuntime,
  activeCacheOps,
  refreshStorageStats,
  reloadSettingsFromStore,
  render,
}) {
  return {
    async exportBackupWithPicker() {
      const ss = getSettingsStrings(getLanguage());
      const exp = exportSettingsBackup({ pointerOnly });
      const res = await saveTextWithPicker(exp.filename, exp.json);
      const msg = res.ok
        ? fillTemplate(ss.backupSavedStatus, { name: res.name })
        : res.cancelled
          ? ss.backupSaveCancelled
          : ss.backupSaveFailed;
      setBackupUiState({ ...getBackupUiState(), statusMessage: msg });
      render();
    },
    downloadBackupFile() {
      const ss = getSettingsStrings(getLanguage());
      const exp = exportSettingsBackup({ pointerOnly });
      saveBytes(exp.filename, new TextEncoder().encode(exp.json), 'application/json');
      setBackupUiState({ ...getBackupUiState(), statusMessage: fillTemplate(ss.backupSavedStatus, { name: exp.filename }) });
      render();
    },
    async readBackupFile(file) {
      try {
        const raw = typeof file.arrayBuffer === 'function'
          ? new Uint8Array(await file.arrayBuffer())
          : await file.text();
        const parsed = parseBackupJson(raw, { pointerOnly });
        if (!parsed.ok) {
          log.warn(`settings backup refused: ${parsed.reason}`);
          setBackupUiState({
            ...getBackupUiState(),
            parsed: null,
            preview: null,
            fileName: '',
            statusMessage: formatBackupRefusalMessage(parsed.reason, getLanguage()),
          });
        } else {
          const exp = exportSettingsBackup({ pointerOnly });
          const preview = previewBackupImport(parsed, exp.snapshot, getBackupUiState().mode, { pointerOnly });
          setBackupUiState({ ...getBackupUiState(), parsed, preview, fileName: file.name, statusMessage: '' });
        }
      } catch {
        log.warn('settings backup refused: read-failed');
        setBackupUiState({
          ...getBackupUiState(),
          parsed: null,
          preview: null,
          fileName: '',
          statusMessage: formatBackupRefusalMessage('read-failed', getLanguage()),
        });
      }
      render();
    },
    setBackupImportMode(mode) {
      const nextMode = mode === 'replace' ? 'replace' : 'merge';
      const cur = getBackupUiState();
      let preview = cur.preview;
      if (cur.parsed) {
        const exp = exportSettingsBackup({ pointerOnly });
        preview = previewBackupImport(cur.parsed, exp.snapshot, nextMode, { pointerOnly });
      }
      setBackupUiState({ ...cur, mode: nextMode, preview });
      render();
    },
    applyBackupPreview() {
      const cur = getBackupUiState();
      if (!cur.parsed) return;
      const ss = getSettingsStrings(getLanguage());
      const res = applyBackupImport({ parsed: cur.parsed, mode: cur.mode, pointerOnly });
      if (!res.ok) {
        setBackupUiState({ ...cur, statusMessage: ss.backupRecoveryFailed });
        render();
        return;
      }
      reloadSettingsFromStore();
      const afterStrings = getSettingsStrings(getLanguage());
      setBackupUiState({
        ...cur,
        parsed: null,
        preview: null,
        fileName: '',
        statusMessage: fillTemplate(afterStrings.backupImportApplied, { count: res.changes.length }),
      });
      render({ updateRoot: true });
    },
    cancelBackupPreview() {
      setBackupUiState({ ...getBackupUiState(), parsed: null, preview: null, fileName: '', statusMessage: '' });
      render();
    },
    restoreFromRecovery() {
      const res = restoreRecoverySnapshot({ pointerOnly });
      if (!res.ok) {
        const ss = getSettingsStrings(getLanguage());
        setBackupUiState({ ...getBackupUiState(), statusMessage: ss.backupRecoveryFailed });
        render();
        return;
      }
      reloadSettingsFromStore();
      const afterStrings = getSettingsStrings(getLanguage());
      setBackupUiState({ ...getBackupUiState(), parsed: null, preview: null, fileName: '', statusMessage: afterStrings.backupRecoveryRestored });
      render({ updateRoot: true });
    },
    askResetAllSettings() {
      setBackupUiState({ ...getBackupUiState(), confirmReset: true });
      render();
    },
    cancelResetAllSettings() {
      setBackupUiState({ ...getBackupUiState(), confirmReset: false });
      render();
    },
    confirmResetAllSettings() {
      const res = resetAllSettings({ pointerOnly });
      if (!res.ok) {
        const ss = getSettingsStrings(getLanguage());
        setBackupUiState({ ...getBackupUiState(), confirmReset: false, statusMessage: ss.backupRecoveryFailed });
        render();
        return;
      }
      reloadSettingsFromStore();
      const afterStrings = getSettingsStrings(getLanguage());
      setBackupUiState({ ...getBackupUiState(), confirmReset: false, parsed: null, preview: null, statusMessage: afterStrings.backupResetDone });
      render({ updateRoot: true });
    },
    updateStorageSettings(change) {
      setStorageSettings(saveStorageSettings({ ...getStorageSettings(), ...change }));
      render({ updateRoot: true });
    },
    refreshStorageStats() {
      refreshStorageStats({ updateDomOnly: false });
    },
    async requestPersistence() {
      const ss = getSettingsStrings(getLanguage());
      const res = await requestPersistentStorage();
      const cur = getStorageRuntime();
      setStorageRuntime({
        ...cur,
        origin: { ...cur.origin, persisted: res.granted },
        statusMessage: res.granted ? ss.storagePersistedYes : ss.storagePersistedNo,
      });
      render();
    },
    askClearStorageCategory(id) {
      setStorageRuntime({ ...getStorageRuntime(), confirmClearId: id });
      render();
    },
    cancelClearStorageCategory() {
      setStorageRuntime({ ...getStorageRuntime(), confirmClearId: null });
      render();
    },
    async confirmClearStorageCategory(id) {
      const ss = getSettingsStrings(getLanguage());
      const catNames = {
        thumbnails: ss.storageCatThumbnails,
        decode: ss.storageCatDecode,
        backdrops: ss.storageCatBackdrops,
        trash: ss.storageCatTrash,
        appCache: ss.storageCatAppCache,
      };
      const res = await clearOwnedCacheCategory(id, { trash: createAppTrash(), activeOps: activeCacheOps() });
      const label = catNames[id] ?? id;
      const msg = res.ok
        ? fillTemplate(ss.storageCatCleared, { category: label, count: res.removedCount })
        : res.partial
          ? fillTemplate(ss.storageCatClearPartial, { category: label })
          : res.reason === 'busy'
            ? ss.storageCatBusy
            : fillTemplate(ss.storageCatClearFailed, { category: label });
      setStorageRuntime({ ...getStorageRuntime(), confirmClearId: null, statusMessage: msg });
      await refreshStorageStats({ updateDomOnly: false });
    },
  };
}
