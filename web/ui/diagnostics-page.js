import { buildUsageDashboard, formatDurationMs } from '../app/usage-stats.js';
import { commandButton, element, markUnavailable, topicGroup } from './components.js';

// Settings -> Diagnostics page (F148 System info, F149 Usage stats, F164 Send feedback).

function fill(text, values) {
  return String(text ?? '').replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));
}

function formatLocalTimestamp(isoUtc) {
  if (!isoUtc) return 'unavailable';
  const parsed = new Date(isoUtc);
  if (Number.isNaN(parsed.getTime())) return isoUtc;
  return parsed.toLocaleString();
}

function formatAttachmentBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function systemInfoBlock({ diagnostics, capabilities, settingsStrings, actions }) {
  const filtered = diagnostics.sysInfoFiltered ?? { query: '', active: false, totalMatches: 0, sections: [] };
  const collapsed = diagnostics.sysInfoCollapsed ?? new Set();
  const hasSensitive = Boolean(diagnostics.sysInfoReport?.hasSensitive);

  const searchInput = element('input', {
    id: 'sysinfo-search',
    type: 'search',
    class: 'settings-search-input',
    placeholder: settingsStrings.sysInfoSearchPlaceholder,
    value: filtered.query ?? '',
    oninput: (event) => actions.setSystemInfoQuery(event.target.value),
  });

  const shareBtn = commandButton({
    id: 'sysinfo.share',
    label: settingsStrings.sysInfoShareBtn,
    rank: 'secondary',
    onActivate: actions.shareSystemInfo,
  });
  const canShareAny = Boolean(capabilities?.shareText || capabilities?.shareFiles);
  const shareControl = canShareAny
    ? shareBtn
    : markUnavailable(shareBtn, settingsStrings.sysInfoShareUnavailable);

  const revealArea = [];
  if (hasSensitive) {
    if (diagnostics.sysInfoConfirmFull) {
      revealArea.push(element('div', { id: 'sysinfo-reveal-confirm', class: 'settings-confirm-box' }, [
        element('p', { text: settingsStrings.sysInfoRevealPrompt }),
        element('div', { class: 'command-row' }, [
          commandButton({
            id: 'sysinfo.cancelReveal',
            label: settingsStrings.sysInfoRevealCancelBtn,
            rank: 'secondary',
            onActivate: actions.cancelCopySystemInfoFull,
          }),
          commandButton({
            id: 'sysinfo.confirmReveal',
            label: settingsStrings.sysInfoRevealConfirmBtn,
            rank: 'destructive',
            onActivate: actions.confirmCopySystemInfoFull,
          }),
        ]),
      ]));
    } else {
      revealArea.push(commandButton({
        id: 'sysinfo.copyFull',
        label: settingsStrings.sysInfoCopyFullBtn,
        rank: 'secondary',
        onActivate: actions.askCopySystemInfoFull,
      }));
    }
  }

  const sectionNodes = [];
  if (filtered.active && filtered.sections.length === 0) {
    sectionNodes.push(element('p', {
      id: 'sysinfo-empty-search',
      class: 'explanation',
      text: fill(settingsStrings.sysInfoSearchEmpty, { query: filtered.query }),
    }));
  } else {
    for (const sec of filtered.sections) {
      const expanded = filtered.active ? true : !collapsed.has(sec.id);
      const rows = sec.fields.map((field) => element('li', { class: 'sysinfo-field-row', 'data-field-id': field.id }, [
        element('div', { class: 'sysinfo-field-text' }, [
          element('span', { class: 'sysinfo-field-label', text: settingsStrings[field.labelKey] ?? field.labelKey }),
          element('bdi', { class: 'sysinfo-field-value', dir: 'ltr', text: field.maskedValue }),
        ]),
        commandButton({
          id: `sysinfo.copyField.${field.id}`,
          label: settingsStrings.sysInfoCopyFieldBtn,
          rank: 'secondary',
          onActivate: () => actions.copySystemInfoField(sec.id, field.id),
        }),
      ]));

      sectionNodes.push(topicGroup({
        id: `sysinfo-sec-${sec.id}`,
        title: settingsStrings[sec.titleKey] ?? sec.titleKey,
        expanded,
        onToggle: () => actions.toggleSystemInfoSection(sec.id),
        body: [
          element('div', { class: 'command-row sysinfo-section-actions' }, [
            commandButton({
              id: `sysinfo.copySection.${sec.id}`,
              label: settingsStrings.sysInfoCopySectionBtn,
              rank: 'secondary',
              onActivate: () => actions.copySystemInfoSection(sec.id),
            }),
          ]),
          element('ul', { class: 'sysinfo-field-list uk-list-frame' }, rows),
        ],
      }));
    }
  }

  return element('section', {
    id: 'diagnostics-sysinfo-block',
    class: 'settings-section',
    'aria-labelledby': 'diagnostics-sysinfo-heading',
  }, [
    element('h3', { id: 'diagnostics-sysinfo-heading', class: 'block-heading', text: settingsStrings.sysInfoBlockTitle }),
    element('p', { text: settingsStrings.sysInfoIntro }),
    element('div', { class: 'settings-search-row' }, [
      element('label', { for: 'sysinfo-search', class: 'settings-search-label', text: settingsStrings.sysInfoSearchLabel }),
      searchInput,
      filtered.active ? commandButton({
        id: 'sysinfo.clearSearch',
        label: settingsStrings.sysInfoSearchClear,
        rank: 'secondary',
        onActivate: () => actions.setSystemInfoQuery(''),
      }) : null,
    ]),
    element('div', { class: 'command-row diag-toolbar' }, [
      commandButton({
        id: 'sysinfo.expandAll',
        label: settingsStrings.sysInfoExpandAllBtn,
        rank: 'secondary',
        onActivate: actions.expandAllSystemInfo,
      }),
      commandButton({
        id: 'sysinfo.collapseAll',
        label: settingsStrings.sysInfoCollapseAllBtn,
        rank: 'secondary',
        onActivate: actions.collapseAllSystemInfo,
      }),
      commandButton({
        id: 'sysinfo.refresh',
        label: settingsStrings.sysInfoRefreshBtn,
        rank: 'secondary',
        onActivate: actions.refreshSystemInfo,
      }),
      commandButton({
        id: 'sysinfo.copyAll',
        label: settingsStrings.sysInfoCopyAllBtn,
        rank: 'secondary',
        onActivate: actions.copySystemInfoMasked,
      }),
      commandButton({
        id: 'sysinfo.save',
        label: settingsStrings.sysInfoSaveBtn,
        rank: 'secondary',
        onActivate: actions.saveSystemInfo,
      }),
      shareControl,
      ...revealArea,
    ]),
    element('p', { id: 'sysinfo-status-line', class: 'settings-status-line', role: 'status', text: diagnostics.sysInfoStatus ?? '' }),
    ...sectionNodes,
  ]);
}

function statsLabelMap(settingsStrings) {
  return {
    launchCount: settingsStrings.statsLabelLaunchCount,
    sessionCount: settingsStrings.statsLabelSessionCount,
    activeForegroundMs: settingsStrings.statsLabelActiveTime,
    firstLaunchUtc: settingsStrings.statsLabelFirstLaunch,
    firstInstallVersion: settingsStrings.statsLabelFirstVersion,
    mediaTotal: settingsStrings.statsLabelMediaTotal,
    operationsTotal: settingsStrings.statsLabelOpsTotal,
    surfacesTotal: settingsStrings.statsLabelSurfacesTotal,
    media: settingsStrings.statsCatMedia,
    operations: settingsStrings.statsCatOperations,
    surfaces: settingsStrings.statsCatSurfaces,
    image: settingsStrings.statsKeyImage,
    video: settingsStrings.statsKeyVideo,
    audio: settingsStrings.statsKeyAudio,
    other: settingsStrings.statsKeyOther,
    folderOpened: settingsStrings.statsKeyFolderOpened,
    filesOpened: settingsStrings.statsKeyFilesOpened,
    filesViewed: settingsStrings.statsKeyFilesViewed,
    filesMoved: settingsStrings.statsKeyFilesMoved,
    filesCopied: settingsStrings.statsKeyFilesCopied,
    filesDeleted: settingsStrings.statsKeyFilesDeleted,
    slideshowsStarted: settingsStrings.statsKeySlideshowsStarted,
    diagnosticSaved: settingsStrings.statsKeyDiagnosticSaved,
    diagnosticSent: settingsStrings.statsKeyDiagnosticSent,
    systemInfoExported: settingsStrings.statsKeySystemInfoExported,
    statsExported: settingsStrings.statsKeyStatsExported,
    feedbackPrepared: settingsStrings.statsKeyFeedbackPrepared,
    start: settingsStrings.statsKeySurfaceStart,
    local: settingsStrings.statsKeySurfaceLocal,
    exchange: settingsStrings.statsKeySurfaceExchange,
    broadcasts: settingsStrings.statsKeySurfaceBroadcasts,
    admin: settingsStrings.statsKeySurfaceAdmin,
    externalControl: settingsStrings.statsKeySurfaceExternalControl,
    settings: settingsStrings.statsKeySurfaceSettings,
    diagnostics: settingsStrings.statsKeySurfaceDiagnostics,
  };
}

function usageStatsBlock({ diagnostics, capabilities, settingsStrings, actions }) {
  const snap = diagnostics.statsSnapshot;
  const dash = buildUsageDashboard(snap);
  const labels = statsLabelMap(settingsStrings);

  const summaryCards = [
    [settingsStrings.statsLabelLaunchCount, String(dash.summary.launchCount)],
    [settingsStrings.statsLabelSessionCount, String(dash.summary.sessionCount)],
    [settingsStrings.statsLabelActiveTime, dash.summary.activeForegroundFormatted],
    [settingsStrings.statsLabelMediaTotal, String(dash.summary.mediaTotal)],
    [settingsStrings.statsLabelOpsTotal, String(dash.summary.operationsTotal)],
    [settingsStrings.statsLabelSurfacesTotal, String(dash.summary.surfacesTotal)],
  ].map(([title, value]) => element('div', { class: 'stats-card' }, [
    element('span', { class: 'stats-card-value', text: value }),
    element('span', { class: 'stats-card-label', text: title }),
  ]));

  const baselineRows = dash.baseline.map((row) => {
    const val = row.key === 'firstLaunchUtc'
      ? formatLocalTimestamp(row.value)
      : (row.formatted ?? String(row.value));
    return element('li', { class: 'sysinfo-field-row' }, [
      element('span', { class: 'sysinfo-field-label', text: labels[row.key] ?? row.key }),
      element('bdi', { class: 'sysinfo-field-value', dir: 'ltr', text: val }),
    ]);
  });

  const categoryNodes = [];
  for (const cat of dash.categories) {
    if (cat.rows.length === 0) continue;
    categoryNodes.push(topicGroup({
      id: `stats-cat-${cat.id}`,
      title: labels[cat.id] ?? cat.id,
      expanded: true,
      body: [
        element('ul', { class: 'sysinfo-field-list uk-list-frame' }, cat.rows.map((r) => element('li', { class: 'sysinfo-field-row' }, [
          element('span', { class: 'sysinfo-field-label', text: labels[r.key] ?? r.key }),
          element('span', { class: 'sysinfo-field-value', text: String(r.count) }),
        ]))),
      ],
    }));
  }

  const sendBtn = commandButton({
    id: 'stats.send',
    label: settingsStrings.statsSendBtn,
    rank: 'secondary',
    onActivate: actions.sendUsageStats,
  });
  const canShareAny = Boolean(capabilities?.shareFiles || capabilities?.shareText);
  const sendControl = canShareAny
    ? sendBtn
    : markUnavailable(sendBtn, settingsStrings.statsSendUnavailable);

  const persistenceLabel = snap?.persistenceMode === 'indexeddb'
    ? settingsStrings.statsPersistenceIndexedDb
    : settingsStrings.statsPersistenceMemory;

  return element('section', {
    id: 'diagnostics-stats-block',
    class: 'settings-section',
    'aria-labelledby': 'diagnostics-stats-heading',
  }, [
    element('h3', { id: 'diagnostics-stats-heading', class: 'block-heading', text: settingsStrings.statsBlockTitle }),
    element('p', { text: settingsStrings.statsIntro }),
    element('p', { class: 'explanation', text: `${persistenceLabel}. ${settingsStrings.statsQuotaNote}` }),
    element('div', { class: 'stats-summary-grid' }, summaryCards),
    topicGroup({
      id: 'stats-baseline-group',
      title: settingsStrings.statsBaselineTitle,
      expanded: true,
      body: [element('ul', { class: 'sysinfo-field-list uk-list-frame' }, baselineRows)],
    }),
    categoryNodes.length > 0
      ? element('div', { class: 'stats-categories' }, categoryNodes)
      : element('p', { class: 'explanation', text: settingsStrings.statsEmptyCategories }),
    element('div', { class: 'command-row diag-toolbar' }, [
      commandButton({
        id: 'stats.export',
        label: settingsStrings.statsExportBtn,
        rank: 'secondary',
        onActivate: actions.exportUsageStats,
      }),
      sendControl,
      commandButton({
        id: 'stats.mail',
        label: settingsStrings.statsMailBtn,
        rank: 'secondary',
        onActivate: actions.mailUsageStats,
      }),
    ]),
    element('p', { id: 'stats-status-line', class: 'settings-status-line', role: 'status', text: diagnostics.statsStatus ?? '' }),
  ]);
}

function feedbackBlock({ diagnostics, preferences, capabilities, settingsStrings, actions }) {
  if (!preferences.enableFeedback) {
    return element('section', {
      id: 'diagnostics-feedback-block',
      class: 'settings-section',
      'aria-labelledby': 'diagnostics-feedback-heading',
    }, [
      element('h3', { id: 'diagnostics-feedback-heading', class: 'block-heading', text: settingsStrings.feedbackBlockTitle }),
      element('p', { id: 'feedback-disabled-hint', text: settingsStrings.feedbackDisabledHint }),
      element('div', { class: 'command-row' }, [
        commandButton({
          id: 'feedback.openGeneral',
          label: settingsStrings.feedbackOpenGeneralBtn,
          rank: 'secondary',
          onActivate: actions.openGeneralSettings,
        }),
      ]),
    ]);
  }

  const fb = diagnostics.feedbackState ?? { text: '', images: [], voiceNote: null, logArchive: null, logState: 'none', canSubmit: false };

  const textarea = element('textarea', {
    id: 'feedback-text',
    class: 'feedback-textarea',
    rows: '4',
    placeholder: settingsStrings.feedbackTextPlaceholder,
    oninput: (event) => actions.feedbackSetText(event.target.value),
    onpaste: (event) => {
      const items = Array.from(event.clipboardData?.items ?? []);
      const files = items
        .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
        .map((it) => it.getAsFile())
        .filter(Boolean);
      if (files.length > 0) {
        event.preventDefault();
        actions.feedbackAddImages(files);
      }
    },
  });
  textarea.value = fb.text ?? '';

  const imageInput = element('input', {
    id: 'feedback-image-input',
    type: 'file',
    accept: 'image/*',
    multiple: true,
    class: 'settings-file-input',
    'aria-label': settingsStrings.feedbackAddImageBtn,
    onchange: (event) => {
      actions.feedbackAddImages(event.target.files);
      event.target.value = '';
    },
  });

  const cameraInput = element('input', {
    id: 'feedback-camera-input',
    type: 'file',
    accept: 'image/*',
    capture: 'environment',
    class: 'settings-file-input',
    'aria-label': settingsStrings.feedbackCameraBtn,
    onchange: (event) => {
      actions.feedbackAddImages(event.target.files);
      event.target.value = '';
    },
  });

  const pasteBtn = commandButton({
    id: 'feedback.pasteImage',
    label: settingsStrings.feedbackPasteImageBtn,
    rank: 'secondary',
    onActivate: actions.feedbackPasteImage,
  });
  const pasteControl = capabilities?.clipboardImageRead
    ? pasteBtn
    : markUnavailable(pasteBtn, settingsStrings.feedbackPasteUnavailable);

  const voiceBtn = diagnostics.voiceRecording
    ? commandButton({
      id: 'feedback.voiceStop',
      label: settingsStrings.feedbackVoiceStopBtn,
      rank: 'destructive',
      onActivate: actions.feedbackStopVoice,
    })
    : commandButton({
      id: 'feedback.voiceRecord',
      label: settingsStrings.feedbackVoiceRecordBtn,
      rank: 'secondary',
      onActivate: actions.feedbackStartVoice,
    });
  const voiceControl = capabilities?.mediaRecorder
    ? voiceBtn
    : markUnavailable(voiceBtn, settingsStrings.feedbackVoiceUnavailable);

  const attachmentRows = [];
  for (const img of fb.images) {
    attachmentRows.push(element('li', { class: 'binding-row', 'data-attachment-id': img.id }, [
      element('span', { text: `${img.name} (${formatAttachmentBytes(img.size)})` }),
      commandButton({
        id: `feedback.removeImage.${img.id}`,
        label: settingsStrings.feedbackRemoveBtn,
        rank: 'secondary',
        onActivate: () => actions.feedbackRemoveImage(img.id),
      }),
    ]));
  }
  if (fb.voiceNote) {
    attachmentRows.push(element('li', { class: 'binding-row', 'data-attachment-id': fb.voiceNote.id }, [
      element('span', { text: `${fb.voiceNote.name} (${formatDurationMs(fb.voiceNote.durationMs)}, ${formatAttachmentBytes(fb.voiceNote.size)})` }),
      commandButton({
        id: 'feedback.removeVoice',
        label: settingsStrings.feedbackRemoveBtn,
        rank: 'secondary',
        onActivate: actions.feedbackRemoveVoice,
      }),
    ]));
  }
  if (fb.logArchive) {
    attachmentRows.push(element('li', { class: 'binding-row', 'data-attachment-id': 'logs' }, [
      element('span', { text: fill(settingsStrings.feedbackLogsAttached, { name: fb.logArchive.name, size: formatAttachmentBytes(fb.logArchive.size) }) }),
      commandButton({
        id: 'feedback.removeLogs',
        label: settingsStrings.feedbackRemoveLogsBtn,
        rank: 'secondary',
        onActivate: actions.feedbackRemoveLogs,
      }),
    ]));
  }

  const sendBtn = commandButton({
    id: 'feedback.send',
    label: settingsStrings.feedbackSendBtn,
    rank: 'primary',
    onActivate: actions.feedbackSendTo,
  });
  const hasAttachments = fb.images.length > 0 || fb.voiceNote !== null || fb.logArchive !== null;
  const sharePossible = hasAttachments ? Boolean(capabilities?.shareFiles) : Boolean(capabilities?.shareText || capabilities?.shareFiles);
  const sendControl = sharePossible
    ? sendBtn
    : markUnavailable(sendBtn, settingsStrings.feedbackSendUnavailable);

  return element('section', {
    id: 'diagnostics-feedback-block',
    class: 'settings-section',
    'aria-labelledby': 'diagnostics-feedback-heading',
  }, [
    element('h3', { id: 'diagnostics-feedback-heading', class: 'block-heading', text: settingsStrings.feedbackBlockTitle }),
    element('p', { text: settingsStrings.feedbackIntro }),
    element('label', { for: 'feedback-text', class: 'settings-search-label', text: settingsStrings.feedbackTextLabel }),
    textarea,
    diagnostics.voiceRecording ? element('p', { id: 'feedback-recording-indicator', class: 'recording-indicator', role: 'status' }, [
      element('span', { class: 'recording-badge', text: 'REC' }),
      element('span', { text: fill(settingsStrings.feedbackVoiceActive, { duration: formatDurationMs(diagnostics.voiceElapsedMs) }) }),
    ]) : null,
    imageInput,
    cameraInput,
    element('div', { class: 'command-row diag-toolbar' }, [
      commandButton({
        id: 'feedback.addImage',
        label: settingsStrings.feedbackAddImageBtn,
        rank: 'secondary',
        onActivate: () => imageInput.click(),
      }),
      pasteControl,
      commandButton({
        id: 'feedback.camera',
        label: settingsStrings.feedbackCameraBtn,
        rank: 'secondary',
        onActivate: () => cameraInput.click(),
      }),
      voiceControl,
      fb.logArchive
        ? commandButton({
          id: 'feedback.removeLogsBtn',
          label: settingsStrings.feedbackRemoveLogsBtn,
          rank: 'secondary',
          onActivate: actions.feedbackRemoveLogs,
        })
        : commandButton({
          id: 'feedback.attachLogs',
          label: settingsStrings.feedbackAttachLogsBtn,
          rank: 'secondary',
          onActivate: actions.feedbackAttachLogs,
        }),
    ]),
    element('h4', { class: 'block-heading', text: settingsStrings.feedbackAttachmentsTitle }),
    attachmentRows.length > 0
      ? element('ul', { id: 'feedback-attachments-list', class: 'feedback-attachments' }, attachmentRows)
      : element('p', { id: 'feedback-attachments-empty', class: 'explanation', text: settingsStrings.feedbackAttachmentsEmpty }),
    element('div', { class: 'command-row diag-toolbar' }, [
      sendControl,
      commandButton({
        id: 'feedback.download',
        label: settingsStrings.feedbackDownloadBtn,
        rank: 'secondary',
        onActivate: actions.feedbackDownloadBundle,
      }),
      commandButton({
        id: 'feedback.mail',
        label: settingsStrings.feedbackMailBtn,
        rank: 'secondary',
        onActivate: actions.feedbackOpenMail,
      }),
      commandButton({
        id: 'feedback.clear',
        label: settingsStrings.feedbackClearBtn,
        rank: 'secondary',
        onActivate: actions.feedbackClear,
      }),
    ]),
    element('p', { id: 'feedback-status', class: 'settings-status-line', role: 'status', text: diagnostics.feedbackStatusText ?? '' }),
  ]);
}

export function diagnosticsSettingsPage({
  diagnostics = {},
  preferences = {},
  capabilities = {},
  settingsStrings,
  actions,
}) {
  return [
    systemInfoBlock({ diagnostics, capabilities, settingsStrings, actions }),
    usageStatsBlock({ diagnostics, capabilities, settingsStrings, actions }),
    feedbackBlock({ diagnostics, preferences, capabilities, settingsStrings, actions }),
  ];
}
