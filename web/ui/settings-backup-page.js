import { choiceGroup, commandButton, element, glyph, markUnavailable } from './components.js';

// Backup, import preview (Replace or Merge), verified recovery, and reset page (F141).

function fill(text, values) {
  return String(text ?? '').replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));
}

export function backupSettingsPage({
  capabilities,
  backupUiState = {},
  recoveryInfo = null,
  settingsStrings,
  actions,
}) {
  const pickerSupported = Boolean(capabilities?.savePicker);
  const savePickerBtn = commandButton({
    id: 'backup.export',
    label: settingsStrings.backupSavePickerBtn,
    glyphMeaning: 'action.export',
    rank: 'primary',
    onActivate: actions.exportBackupWithPicker,
  });
  const exportControls = pickerSupported
    ? [savePickerBtn]
    : [
      markUnavailable(savePickerBtn, settingsStrings.backupSavePickerFallback),
      commandButton({
        id: 'backup.download',
        label: settingsStrings.backupDownloadBtn,
        glyphMeaning: 'action.export',
        rank: 'primary',
        onActivate: actions.downloadBackupFile,
      }),
    ];

  const exportBlock = element('section', {
    id: 'backup-export-block',
    class: 'settings-section',
    'aria-labelledby': 'backup-export-heading',
  }, [
    element('h3', { id: 'backup-export-heading', class: 'block-heading', text: settingsStrings.backupExportTitle }),
    element('p', { text: settingsStrings.backupExportIntro }),
    element('div', { class: 'settings-warning-box uk-notice uk-notice-warning' }, [
      glyph('status.warning'),
      element('div', { class: 'uk-notice-text' }, [
        element('p', { text: settingsStrings.backupPrivacyWarning }),
        element('strong', { text: settingsStrings.backupExcludedTitle }),
        element('p', { text: settingsStrings.backupExcludedBody }),
      ]),
    ]),
    element('div', { class: 'command-row' }, exportControls),
  ]);

  const fileInput = element('input', {
    id: 'backup-import-file',
    type: 'file',
    accept: '.json,application/json',
    class: 'settings-file-input',
    'aria-label': settingsStrings.backupImportChooseBtn,
  });
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file) actions.readBackupFile(file);
    fileInput.value = '';
  });

  const importChildren = [
    element('h3', { id: 'backup-import-heading', class: 'block-heading', text: settingsStrings.backupImportTitle }),
    element('p', { text: settingsStrings.backupImportIntro }),
    fileInput,
    choiceGroup({
      id: 'backup-mode',
      legend: settingsStrings.backupImportModeLegend,
      value: backupUiState.mode === 'replace' ? 'replace' : 'merge',
      options: [
        { value: 'merge', label: settingsStrings.backupModeMerge },
        { value: 'replace', label: settingsStrings.backupModeReplace },
      ],
      onChange: actions.setBackupImportMode,
    }),
    element('div', { class: 'command-row' }, [
      commandButton({
        id: 'backup.chooseImport',
        label: settingsStrings.backupImportChooseBtn,
        glyphMeaning: 'action.import',
        rank: 'secondary',
        onActivate: () => fileInput.click(),
      }),
    ]),
  ];

  if (backupUiState.preview) {
    const p = backupUiState.preview;
    const summaryText = p.changes.length > 0
      ? fill(settingsStrings.backupPreviewChanges, { count: p.changes.length, unchanged: p.unchangedCount })
      : fill(settingsStrings.backupPreviewNoChanges, { unchanged: p.unchangedCount });
    const previewChildren = [
      element('h4', { class: 'block-heading', text: fill(settingsStrings.backupPreviewTitle, { name: backupUiState.fileName ?? '' }) }),
    ];
    if (p.producer) {
      previewChildren.push(element('p', { text: fill(settingsStrings.backupPreviewSource, { producer: p.producer }) }));
    }
    if (p.exportedAt) {
      const formattedDate = Number.isNaN(Date.parse(p.exportedAt)) ? p.exportedAt : new Date(p.exportedAt).toLocaleString();
      previewChildren.push(element('p', { text: fill(settingsStrings.backupPreviewExportedAt, { date: formattedDate }) }));
    }
    previewChildren.push(element('p', { text: summaryText }));
    if (p.skippedCount > 0) {
      previewChildren.push(element('p', { text: fill(settingsStrings.backupPreviewSkipped, { count: p.skippedCount }) }));
    }
    if (p.skippedOtherProductExtensions?.length > 0) {
      previewChildren.push(element('p', {
        text: fill(settingsStrings.backupPreviewOtherExtensions, { products: p.skippedOtherProductExtensions.join(', ') }),
      }));
    }
    if (p.ignoredSecretKeys > 0) {
      previewChildren.push(element('p', { text: fill(settingsStrings.backupPreviewSecretsIgnored, { count: p.ignoredSecretKeys }) }));
    }
    if (p.changes.length > 0) {
      previewChildren.push(element('ul', { class: 'plain-list' }, p.changes.slice(0, 12).map((ch) =>
        element('li', { text: `${ch.path}: ${JSON.stringify(ch.from)} -> ${JSON.stringify(ch.to)}` }),
      )));
    }
    previewChildren.push(element('div', { class: 'command-row' }, [
      commandButton({
        id: 'backup.apply',
        label: settingsStrings.backupApplyBtn,
        rank: 'primary',
        onActivate: actions.applyBackupPreview,
      }),
      commandButton({
        id: 'backup.cancelPreview',
        label: settingsStrings.backupCancelPreviewBtn,
        rank: 'secondary',
        onActivate: actions.cancelBackupPreview,
      }),
    ]));
    importChildren.push(element('div', { class: 'settings-warning-box uk-notice uk-notice-warning' }, [
      glyph('status.warning'),
      element('div', { class: 'uk-notice-text' }, previewChildren),
    ]));
  }

  const importBlock = element('section', {
    id: 'backup-import-block',
    class: 'settings-section',
    'aria-labelledby': 'backup-import-heading',
  }, importChildren);

  const blocks = [
    element('p', {
      id: 'backup-status-line',
      class: 'settings-status-line',
      role: 'status',
      text: backupUiState.statusMessage ?? '',
    }),
    exportBlock,
    importBlock,
  ];

  if (recoveryInfo) {
    const reasonText = recoveryInfo.reason === 'reset'
      ? settingsStrings.backupReasonReset
      : settingsStrings.backupReasonImport;
    blocks.push(element('section', {
      id: 'backup-recovery-block',
      class: 'settings-section',
      'aria-labelledby': 'backup-recovery-heading',
    }, [
      element('h3', { id: 'backup-recovery-heading', class: 'block-heading', text: settingsStrings.backupRecoveryTitle }),
      element('p', { text: fill(settingsStrings.backupRecoveryIntro, { date: recoveryInfo.createdAt.slice(0, 19).replace('T', ' '), reason: reasonText }) }),
      element('div', { class: 'command-row' }, [
        commandButton({
          id: 'backup.restoreRecovery',
          label: settingsStrings.backupRecoveryRestoreBtn,
          glyphMeaning: 'action.reset',
          rank: 'secondary',
          onActivate: actions.restoreFromRecovery,
        }),
      ]),
    ]));
  }

  const resetChildren = [
    element('h3', { id: 'backup-reset-heading', class: 'block-heading', text: settingsStrings.backupResetTitle }),
    element('p', { text: settingsStrings.backupResetIntro }),
    element('div', { class: 'command-row' }, [
      commandButton({
        id: 'backup.reset',
        label: settingsStrings.backupResetBtn,
        glyphMeaning: 'action.reset',
        rank: 'destructive',
        onActivate: actions.askResetAllSettings,
      }),
    ]),
  ];

  if (backupUiState.confirmReset) {
    resetChildren.push(element('div', { class: 'settings-confirm-box' }, [
      element('p', { text: settingsStrings.backupResetConfirmPrompt }),
      element('div', { class: 'command-row' }, [
        commandButton({
          id: 'backup.confirmReset',
          label: settingsStrings.backupResetConfirmBtn,
          rank: 'destructive',
          onActivate: actions.confirmResetAllSettings,
        }),
        commandButton({
          id: 'backup.cancelReset',
          label: settingsStrings.backupResetCancelBtn,
          rank: 'secondary',
          onActivate: actions.cancelResetAllSettings,
        }),
      ]),
    ]));
  }

  blocks.push(element('section', {
    id: 'backup-reset-block',
    class: 'settings-section',
    'aria-labelledby': 'backup-reset-heading',
  }, resetChildren));

  return blocks;
}
