// Declarative index and matcher for Settings search (F140).
// Searches only localized labels, descriptions, and option names; never indexes secret or
// user-entered values.

export const SETTINGS_SEARCH_ITEMS = Object.freeze([
  {
    id: 'theme',
    surfaceId: 'settings.general',
    groupId: null,
    focusSelector: '#theme-system',
    labelKey: 'searchItemTheme',
    descriptionSource: 'strings',
    descriptionKey: 'themeHint',
    optionKeys: ['system', 'light', 'dark'],
    optionSource: 'strings',
  },
  {
    id: 'language',
    surfaceId: 'settings.general',
    groupId: null,
    focusSelector: '#language-en',
    labelKey: 'searchItemLanguage',
    descriptionKey: 'welcomeWhereBody',
    optionKeys: [],
  },
  {
    id: 'inputProfile',
    surfaceId: 'settings.general',
    groupId: null,
    focusSelector: '#input-profile-touch',
    labelKey: 'searchItemInputProfile',
    descriptionSource: 'strings',
    descriptionKey: 'inputProfileHint',
    optionKeys: ['touch', 'pointer'],
    optionSource: 'strings',
  },
  {
    id: 'interfaceSize',
    surfaceId: 'settings.general',
    groupId: null,
    focusSelector: '#size-1',
    labelKey: 'searchItemSize',
    descriptionKey: null,
    optionKeys: ['compact', 'ordinary', 'comfortable', 'large', 'veryLarge'],
    optionSource: 'strings',
  },
  {
    id: 'welcomeReplay',
    surfaceId: 'settings.general',
    groupId: null,
    focusSelector: '[data-command="settings.replayWelcome"]',
    labelKey: 'searchItemWelcomeReplay',
    descriptionKey: 'welcomeReplayHint',
    optionKeys: ['welcomeReplay'],
  },
  {
    id: 'keyboardShortcuts',
    surfaceId: 'settings.input',
    groupId: 'settings-group-keyboard',
    focusSelector: '[data-command="input.resetAll"]',
    labelKey: 'searchItemKeyboardShortcuts',
    descriptionKey: 'inputKeyboardIntro',
    optionKeys: ['inputHelpCardTitle', 'inputResetAllKeys'],
  },
  {
    id: 'keyboardLock',
    surfaceId: 'settings.input',
    groupId: 'settings-group-keyboard',
    focusSelector: '[data-command="input.keyboardLock"]',
    labelKey: 'searchItemKeyboardLock',
    descriptionKey: 'inputKeyboardLockNeedFullscreen',
    optionKeys: ['inputKeyboardLockAction'],
    available: (caps) => Boolean(caps?.keyboardLock),
  },
  {
    id: 'gamepadRemote',
    surfaceId: 'settings.input',
    groupId: 'settings-group-gamepad',
    focusSelector: '[data-command="input.remoteTest"]',
    labelKey: 'searchItemGamepadRemote',
    descriptionKey: 'inputGamepadIntro',
    optionKeys: ['inputRemoteTitle', 'inputRemoteTestBtn'],
    available: (caps) => Boolean(caps?.gamepad),
  },
  {
    id: 'backupExport',
    surfaceId: 'settings.backup',
    groupId: null,
    focusSelector: '[data-command="backup.export"]',
    labelKey: 'searchItemBackupExport',
    descriptionKey: 'backupExportIntro',
    optionKeys: ['backupSavePickerBtn', 'backupDownloadBtn'],
  },
  {
    id: 'backupImport',
    surfaceId: 'settings.backup',
    groupId: null,
    focusSelector: '[data-command="backup.chooseImport"]',
    labelKey: 'searchItemBackupImport',
    descriptionKey: 'backupImportIntro',
    optionKeys: ['backupModeMerge', 'backupModeReplace'],
  },
  {
    id: 'backupReset',
    surfaceId: 'settings.backup',
    groupId: null,
    focusSelector: '[data-command="backup.reset"]',
    labelKey: 'searchItemBackupReset',
    descriptionKey: 'backupResetIntro',
    optionKeys: ['backupResetBtn'],
  },
  {
    id: 'storageEstimate',
    surfaceId: 'settings.storage',
    groupId: null,
    focusSelector: '[data-command="storage.persist"]',
    labelKey: 'searchItemStorageEstimate',
    descriptionKey: 'storageOriginTitle',
    optionKeys: ['storagePersistBtn', 'storageRefreshBtn'],
    available: (caps) => Boolean(caps?.storageEstimate),
  },
  {
    id: 'storageThumbnails',
    surfaceId: 'settings.storage',
    groupId: null,
    focusSelector: '#thumb-tier-medium',
    labelKey: 'searchItemStorageThumbnails',
    descriptionKey: 'storageThumbHint',
    optionKeys: ['storageThumbSmall', 'storageThumbMedium', 'storageThumbLarge', 'storageThumbXlarge'],
  },
  {
    id: 'storageBudgets',
    surfaceId: 'settings.storage',
    groupId: null,
    focusSelector: '#storage-budget-thumb',
    labelKey: 'searchItemStorageBudgets',
    descriptionKey: 'storageBudgetsIntro',
    optionKeys: ['storageBudgetThumbLabel', 'storageBudgetDecodeLabel'],
  },
  {
    id: 'storageCleanup',
    surfaceId: 'settings.storage',
    groupId: null,
    focusSelector: '[data-command="storage.clear.thumbnails"]',
    labelKey: 'searchItemStorageCleanup',
    descriptionKey: 'storageCategoriesIntro',
    optionKeys: ['storageCatThumbnails', 'storageCatDecode', 'storageCatBackdrops', 'storageCatTrash', 'storageCatAppCache'],
  },
  {
    id: 'enableFeedback',
    surfaceId: 'settings.general',
    groupId: null,
    focusSelector: '#pref-enable-feedback-input',
    labelKey: 'searchItemEnableFeedback',
    descriptionKey: 'feedbackEnableHint',
    optionKeys: ['feedbackEnableLabel'],
  },
  {
    id: 'systemInfo',
    surfaceId: 'settings.diagnostics',
    groupId: null,
    focusSelector: '#sysinfo-search',
    labelKey: 'searchItemSystemInfo',
    descriptionKey: 'sysInfoIntro',
    optionKeys: ['sysInfoCopyAllBtn', 'sysInfoSaveBtn', 'sysInfoShareBtn'],
  },
  {
    id: 'usageStats',
    surfaceId: 'settings.diagnostics',
    groupId: null,
    focusSelector: '[data-command="stats.export"]',
    labelKey: 'searchItemUsageStats',
    descriptionKey: 'statsIntro',
    optionKeys: ['statsExportBtn', 'statsSendBtn'],
  },
  {
    id: 'feedbackComposer',
    surfaceId: 'settings.diagnostics',
    groupId: null,
    focusSelector: '#diagnostics-feedback-block',
    labelKey: 'searchItemFeedbackComposer',
    descriptionKey: 'feedbackIntro',
    optionKeys: ['feedbackSendBtn', 'feedbackDownloadBtn'],
  },
  {
    id: 'externalControl',
    surfaceId: 'settings.general',
    groupId: null,
    focusSelector: '[data-command="settings.externalControl"]',
    labelKey: 'searchItemExternalControl',
    descriptionKey: 'aboutExternalControlHint',
    optionKeys: [],
  },
  {
    id: 'cachedCopy',
    surfaceId: 'settings.about',
    groupId: null,
    focusSelector: '[data-command="about.update"]',
    labelKey: 'searchItemCachedCopy',
    descriptionSource: 'strings',
    descriptionKey: 'cachedCopyIntro',
    optionKeys: ['updateNow'],
    optionSource: 'strings',
  },
  {
    id: 'diagnostic',
    surfaceId: 'settings.about',
    groupId: null,
    focusSelector: '[data-command="about.diagnostic"]',
    labelKey: 'searchItemDiagnostic',
    descriptionSource: 'strings',
    descriptionKey: 'diagnosticIntro',
    optionKeys: ['diagnosticSave'],
    optionSource: 'strings',
  },
  {
    id: 'sendLogs',
    surfaceId: 'settings.about',
    groupId: null,
    focusSelector: '[data-command="about.diagnosticSend"]',
    labelKey: 'searchItemSendLogs',
    descriptionSource: 'strings',
    descriptionKey: 'diagnosticIntro',
    optionKeys: ['diagnosticSend'],
    optionSource: 'strings',
  },
  {
    id: 'resources',
    surfaceId: 'settings.about',
    groupId: null,
    focusSelector: '#resource-site',
    labelKey: 'searchItemResources',
    descriptionSource: 'strings',
    descriptionKey: 'aboutResources',
    optionKeys: ['officialSite', 'quickStartGuide', 'supportContact', 'privacy', 'license'],
    optionSource: 'strings',
  },
]);

function normalizeText(value) {
  return String(value ?? '').toLowerCase().replace(/ё/gu, 'е').trim();
}

const SURFACE_TITLE_KEYS = Object.freeze({
  'settings.general': 'general',
  'settings.input': 'inputSettings',
  'settings.backup': 'backupRestore',
  'settings.storage': 'storageSettings',
  'settings.diagnostics': 'diagnosticsSettings',
  'settings.about': 'about',
});

export function searchSettings(query, { strings, settingsStrings, capabilities = null } = {}) {
  const normalized = normalizeText(query);
  if (!normalized) {
    return { state: 'empty', query: '', results: [] };
  }
  const tokens = normalized.split(/\s+/u).filter(Boolean);
  const matches = [];
  for (const item of SETTINGS_SEARCH_ITEMS) {
    const label = settingsStrings[item.labelKey] ?? strings[item.labelKey] ?? '';
    const descDict = item.descriptionSource === 'strings' ? strings : settingsStrings;
    const description = item.descriptionKey ? (descDict[item.descriptionKey] ?? '') : '';
    const optDict = item.optionSource === 'strings' ? strings : settingsStrings;
    const optionsText = (item.optionKeys ?? []).map((k) => optDict[k] ?? '').join(' ');
    const pageTitle = strings[SURFACE_TITLE_KEYS[item.surfaceId]] ?? '';

    const labelNorm = normalizeText(label);
    const haystack = normalizeText(`${label} ${description} ${optionsText} ${pageTitle}`);
    if (!tokens.every((tok) => haystack.includes(tok))) continue;

    const titleScore = tokens.filter((tok) => labelNorm.includes(tok)).length;
    const unavailable = typeof item.available === 'function' ? !item.available(capabilities) : false;
    matches.push({
      id: item.id,
      surfaceId: item.surfaceId,
      groupId: item.groupId,
      focusSelector: item.focusSelector,
      label,
      description,
      pageTitle,
      unavailable,
      score: titleScore * 10 + (labelNorm.startsWith(tokens[0]) ? 5 : 0),
    });
  }
  matches.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
  if (matches.length === 0) {
    return { state: 'no-results', query: String(query).trim(), results: [] };
  }
  return { state: 'matches', query: String(query).trim(), results: matches };
}
