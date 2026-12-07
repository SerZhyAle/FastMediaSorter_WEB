import { buildReportPreview } from './diagnostic-report.js';
import { createFeedbackComposer } from './feedback-composer.js';
import {
  buildSystemInfoReport,
  filterSystemInfoSections,
  formatSystemInfoField,
  formatSystemInfoSection,
  formatSystemInfoText,
  loadCollapsedSystemInfoSections,
  saveCollapsedSystemInfoSections,
  systemInfoFileName,
} from './system-info.js';
import {
  createUsageStatsTracker,
  detectBrowserEngine,
  detectPlatformClass,
  formatDurationMs,
  formatUsageStatsReport,
  usageStatsFileName,
} from './usage-stats.js';
import { readBrowserFacts } from '../data/browser-facts.js';
import {
  buildMailtoUrl,
  canShareFiles,
  copyTextToClipboard,
  openMailto,
  readClipboardImage,
  saveTextReport,
  shareFilesHandoff,
  shareTextHandoff,
} from '../data/diagnostics-handoff.js';
import { saveBytes } from '../data/file-download.js';
import { log } from '../data/log.js';
import { createStatsStore } from '../data/stats-store.js';
import { collectSystemInfoSnapshot } from '../data/system-info-collector.js';
import { createVoiceRecorder } from '../data/voice-recorder.js';

// Coordinates F146 (About review/send), F148 (System info), F149 (Usage stats), and F164 (Feedback).

function fill(text, values) {
  return String(text ?? '').replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function createDiagnosticsSession({
  win = globalThis.window,
  doc = globalThis.document,
  nav = globalThis.navigator,
  build = null,
  getPreferences,
  getResolvedTheme,
  getSettingsStrings,
  onRender,
  onOpenGeneral,
} = {}) {
  const statsStore = createStatsStore({ idbFactory: win?.indexedDB });
  const usageTracker = createUsageStatsTracker({
    store: statsStore,
    buildVersion: build,
  });
  const feedback = createFeedbackComposer();

  let diagnosticPreview = null;
  let diagnosticPreviewStatus = '';
  let sysInfoReport = null;
  let sysInfoQuery = '';
  let sysInfoCollapsed = loadCollapsedSystemInfoSections();
  let sysInfoConfirmFull = false;
  let sysInfoStatus = '';
  let statsStatus = '';
  let voiceRecording = false;
  let voiceElapsedMs = 0;

  const voiceRecorder = createVoiceRecorder({
    win,
    onStateChange: (v) => {
      voiceRecording = v.recording;
      voiceElapsedMs = v.elapsedMs;
      onRender?.();
    },
  });

  function ss() {
    return getSettingsStrings();
  }

  function resolveFieldLabel(key) {
    return ss()[key] ?? key;
  }

  function statsLabelMap() {
    const d = ss();
    return {
      launchCount: d.statsLabelLaunchCount,
      sessionCount: d.statsLabelSessionCount,
      activeForegroundMs: d.statsLabelActiveTime,
      firstLaunchUtc: d.statsLabelFirstLaunch,
      firstInstallVersion: d.statsLabelFirstVersion,
      mediaTotal: d.statsLabelMediaTotal,
      operationsTotal: d.statsLabelOpsTotal,
      surfacesTotal: d.statsLabelSurfacesTotal,
      cat_media: d.statsCatMedia,
      cat_operations: d.statsCatOperations,
      cat_surfaces: d.statsCatSurfaces,
      image: d.statsKeyImage,
      video: d.statsKeyVideo,
      audio: d.statsKeyAudio,
      other: d.statsKeyOther,
      folderOpened: d.statsKeyFolderOpened,
      filesOpened: d.statsKeyFilesOpened,
      filesViewed: d.statsKeyFilesViewed,
      filesMoved: d.statsKeyFilesMoved,
      filesCopied: d.statsKeyFilesCopied,
      filesDeleted: d.statsKeyFilesDeleted,
      slideshowsStarted: d.statsKeySlideshowsStarted,
      diagnosticSaved: d.statsKeyDiagnosticSaved,
      diagnosticSent: d.statsKeyDiagnosticSent,
      systemInfoExported: d.statsKeySystemInfoExported,
      statsExported: d.statsKeyStatsExported,
      feedbackPrepared: d.statsKeyFeedbackPrepared,
      start: d.statsKeySurfaceStart,
      local: d.statsKeySurfaceLocal,
      exchange: d.statsKeySurfaceExchange,
      broadcasts: d.statsKeySurfaceBroadcasts,
      admin: d.statsKeySurfaceAdmin,
      externalControl: d.statsKeySurfaceExternalControl,
      settings: d.statsKeySurfaceSettings,
      diagnostics: d.statsKeySurfaceDiagnostics,
    };
  }

  function resolveStatsLabel(key) {
    return statsLabelMap()[key] ?? key;
  }

  function previewStatusText(key, params = {}) {
    const d = ss();
    return key ? fill(d[key] ?? key, params) : '';
  }

  async function refreshSystemInfo() {
    const snapshot = await collectSystemInfoSnapshot({ win, doc, build });
    sysInfoReport = buildSystemInfoReport(snapshot);
    sysInfoConfirmFull = false;
    onRender?.();
  }

  function disposeVoice() {
    if (voiceRecorder.isRecording()) {
      voiceRecorder.dispose();
      voiceRecording = false;
      voiceElapsedMs = 0;
    }
  }

  const actions = {
    async openDiagnosticPreview() {
      try {
        const facts = await readBrowserFacts(win);
        diagnosticPreview = buildReportPreview({
          facts,
          preferences: getPreferences(),
          resolvedTheme: getResolvedTheme(),
          log: log.recent(),
        });
        diagnosticPreviewStatus = '';
      } catch (error) {
        log.warn(`diagnostic preview failed (${error && error.name})`);
        diagnosticPreview = null;
        diagnosticPreviewStatus = ss().feedbackLogsFailed;
      }
      onRender?.();
    },
    cancelDiagnosticPreview() {
      diagnosticPreview = null;
      diagnosticPreviewStatus = ss().diagPreviewClearedStatus;
      onRender?.();
    },
    downloadDiagnosticPreview() {
      if (!diagnosticPreview) return;
      saveBytes(diagnosticPreview.filename, diagnosticPreview.bytes, 'application/zip');
      diagnosticPreviewStatus = fill(ss().diagPreviewMailHintStatus, { name: diagnosticPreview.filename });
      usageTracker.incrementOperation('diagnosticSent');
      onRender?.();
    },
    async shareDiagnosticPreview() {
      if (!diagnosticPreview) return;
      const FileCtor = win?.File ?? globalThis.File;
      const file = typeof FileCtor === 'function'
        ? new FileCtor([diagnosticPreview.bytes], diagnosticPreview.filename, { type: 'application/zip' })
        : null;
      if (!file || !canShareFiles(nav)) {
        diagnosticPreviewStatus = ss().diagPreviewShareUnavailable;
        onRender?.();
        return;
      }
      const res = await shareFilesHandoff({
        files: [file],
        title: diagnosticPreview.filename,
        text: ss().diagPreviewPrivacy,
        nav,
      });
      if (res.ok) {
        diagnosticPreviewStatus = fill(ss().diagPreviewSharedStatus, { name: diagnosticPreview.filename });
        usageTracker.incrementOperation('diagnosticSent');
      } else if (res.cancelled) {
        diagnosticPreviewStatus = ss().diagPreviewCancelledStatus;
      } else {
        diagnosticPreviewStatus = ss().diagPreviewShareUnavailable;
      }
      onRender?.();
    },
    mailDiagnosticPreview() {
      if (!diagnosticPreview) return;
      const url = buildMailtoUrl({
        subject: `FastMediaSorter for Web - Diagnostic Report (${diagnosticPreview.filename})`,
        body: `Diagnostic archive: ${diagnosticPreview.filename} (${formatSize(diagnosticPreview.byteLength)})\n\n${diagnosticPreview.entries.find((e) => e.name === 'environment.txt')?.text ?? ''}`,
      });
      openMailto(url, doc);
      diagnosticPreviewStatus = fill(ss().diagPreviewMailHintStatus, { name: diagnosticPreview.filename });
      usageTracker.incrementOperation('diagnosticSent');
      onRender?.();
    },
    refreshSystemInfo,
    setSystemInfoQuery(query) {
      sysInfoQuery = String(query ?? '');
      onRender?.();
    },
    toggleSystemInfoSection(sectionId) {
      if (sysInfoQuery.trim()) return;
      if (sysInfoCollapsed.has(sectionId)) sysInfoCollapsed.delete(sectionId);
      else sysInfoCollapsed.add(sectionId);
      saveCollapsedSystemInfoSections(sysInfoCollapsed);
      onRender?.();
    },
    expandAllSystemInfo() {
      sysInfoCollapsed.clear();
      saveCollapsedSystemInfoSections(sysInfoCollapsed);
      onRender?.();
    },
    collapseAllSystemInfo() {
      for (const sec of sysInfoReport?.sections ?? []) {
        sysInfoCollapsed.add(sec.id);
      }
      saveCollapsedSystemInfoSections(sysInfoCollapsed);
      onRender?.();
    },
    async copySystemInfoField(sectionId, fieldId) {
      const sec = sysInfoReport?.sections.find((s) => s.id === sectionId);
      const field = sec?.fields.find((f) => f.id === fieldId);
      if (!field) return;
      const text = formatSystemInfoField(field, { resolveLabel: resolveFieldLabel, includeSensitive: false });
      const res = await copyTextToClipboard(text, nav);
      sysInfoStatus = res.ok
        ? fill(ss().sysInfoCopiedFieldStatus, { field: resolveFieldLabel(field.labelKey) })
        : ss().sysInfoCopyFailedStatus;
      onRender?.();
    },
    async copySystemInfoSection(sectionId) {
      const sec = sysInfoReport?.sections.find((s) => s.id === sectionId);
      if (!sec) return;
      const text = formatSystemInfoSection(sec, {
        resolveTitle: resolveFieldLabel,
        resolveLabel: resolveFieldLabel,
        includeSensitive: false,
      });
      const res = await copyTextToClipboard(text, nav);
      sysInfoStatus = res.ok
        ? fill(ss().sysInfoCopiedSectionStatus, { section: resolveFieldLabel(sec.titleKey) })
        : ss().sysInfoCopyFailedStatus;
      onRender?.();
    },
    async copySystemInfoMasked() {
      if (!sysInfoReport) return;
      const text = formatSystemInfoText(sysInfoReport, {
        resolveTitle: resolveFieldLabel,
        resolveLabel: resolveFieldLabel,
        includeSensitive: false,
      });
      const res = await copyTextToClipboard(text, nav);
      sysInfoStatus = res.ok ? ss().sysInfoCopiedStatus : ss().sysInfoCopyFailedStatus;
      onRender?.();
    },
    askCopySystemInfoFull() {
      if (!sysInfoReport?.hasSensitive) return;
      sysInfoConfirmFull = true;
      onRender?.();
    },
    cancelCopySystemInfoFull() {
      sysInfoConfirmFull = false;
      onRender?.();
    },
    async confirmCopySystemInfoFull() {
      if (!sysInfoReport) return;
      sysInfoConfirmFull = false;
      const text = formatSystemInfoText(sysInfoReport, {
        resolveTitle: resolveFieldLabel,
        resolveLabel: resolveFieldLabel,
        includeSensitive: true,
      });
      const res = await copyTextToClipboard(text, nav);
      sysInfoStatus = res.ok ? ss().sysInfoCopiedFullStatus : ss().sysInfoCopyFailedStatus;
      onRender?.();
    },
    async saveSystemInfo() {
      if (!sysInfoReport) return;
      const text = formatSystemInfoText(sysInfoReport, {
        resolveTitle: resolveFieldLabel,
        resolveLabel: resolveFieldLabel,
        includeSensitive: false,
      });
      const filename = systemInfoFileName();
      const res = await saveTextReport(filename, text, { win });
      if (res.ok) {
        sysInfoStatus = fill(ss().sysInfoSavedStatus, { name: res.name });
        usageTracker.incrementOperation('systemInfoExported');
      } else {
        sysInfoStatus = ss().sysInfoSaveCancelledStatus;
      }
      onRender?.();
    },
    async shareSystemInfo() {
      if (!sysInfoReport) return;
      const text = formatSystemInfoText(sysInfoReport, {
        resolveTitle: resolveFieldLabel,
        resolveLabel: resolveFieldLabel,
        includeSensitive: false,
      });
      const res = await shareTextHandoff({ title: 'FastMediaSorter for Web - System Information', text, nav });
      if (res.ok) {
        sysInfoStatus = ss().sysInfoSharedStatus;
        usageTracker.incrementOperation('systemInfoExported');
      } else if (res.cancelled) {
        sysInfoStatus = ss().sysInfoShareCancelledStatus;
      } else {
        sysInfoStatus = ss().sysInfoShareUnavailable;
      }
      onRender?.();
    },
    async exportUsageStats() {
      const snap = usageTracker.getSnapshot();
      const text = formatUsageStatsReport(
        snap,
        {
          appVersion: build,
          platformClass: detectPlatformClass(nav),
          browserEngine: detectBrowserEngine(nav),
        },
        { resolveLabel: resolveStatsLabel },
      );
      const filename = usageStatsFileName();
      const res = await saveTextReport(filename, text, { win });
      if (res.ok) {
        statsStatus = fill(ss().statsExportedStatus, { name: res.name });
        usageTracker.incrementOperation('statsExported');
      } else {
        statsStatus = ss().statsExportCancelledStatus;
      }
      onRender?.();
    },
    async sendUsageStats() {
      const snap = usageTracker.getSnapshot();
      const text = formatUsageStatsReport(
        snap,
        {
          appVersion: build,
          platformClass: detectPlatformClass(nav),
          browserEngine: detectBrowserEngine(nav),
        },
        { resolveLabel: resolveStatsLabel },
      );
      const filename = usageStatsFileName();
      const FileCtor = win?.File ?? globalThis.File;
      if (typeof FileCtor === 'function' && canShareFiles(nav)) {
        const file = new FileCtor([text], filename, { type: 'text/plain' });
        const res = await shareFilesHandoff({ files: [file], title: filename, text, nav });
        if (res.ok) {
          statsStatus = fill(ss().statsSharedStatus, { name: filename });
          usageTracker.incrementOperation('statsExported');
          onRender?.();
          return;
        }
        if (res.cancelled) {
          statsStatus = ss().statsShareCancelledStatus;
          onRender?.();
          return;
        }
      }
      const textRes = await shareTextHandoff({ title: filename, text, nav });
      if (textRes.ok) {
        statsStatus = fill(ss().statsSharedStatus, { name: filename });
        usageTracker.incrementOperation('statsExported');
      } else if (textRes.cancelled) {
        statsStatus = ss().statsShareCancelledStatus;
      } else {
        statsStatus = ss().statsSendUnavailable;
      }
      onRender?.();
    },
    mailUsageStats() {
      const snap = usageTracker.getSnapshot();
      const text = formatUsageStatsReport(
        snap,
        {
          appVersion: build,
          platformClass: detectPlatformClass(nav),
          browserEngine: detectBrowserEngine(nav),
        },
        { resolveLabel: resolveStatsLabel },
      );
      const url = buildMailtoUrl({
        subject: 'FastMediaSorter for Web - Usage Statistics',
        body: text,
      });
      openMailto(url, doc);
      statsStatus = ss().statsMailStatus;
      onRender?.();
    },
    openGeneralSettings() {
      onOpenGeneral?.();
    },
    feedbackSetText(value) {
      feedback.setText(value);
      const btn = doc?.querySelector('[data-command="feedback.send"]');
      if (btn) {
        const empty = !feedback.canSubmit();
        btn.dataset.emptyForm = empty ? 'true' : 'false';
      }
    },
    feedbackAddImages(fileList) {
      const res = feedback.addImageFiles(fileList);
      if (res.rejected.length > 0) {
        feedback.setStatus('feedbackImageRejected', { name: res.rejected[0].name });
      } else {
        feedback.setStatus('');
      }
      onRender?.();
    },
    async feedbackPasteImage() {
      const res = await readClipboardImage(nav);
      if (res.ok && res.file) {
        const addRes = feedback.addImageFiles([res.file]);
        if (addRes.added.length > 0) {
          feedback.setStatus('feedbackImagePasted', { name: res.file.name });
        } else if (addRes.rejected.length > 0) {
          feedback.setStatus('feedbackImageRejected', { name: addRes.rejected[0].name });
        }
      } else if (res.reason === 'permission-denied') {
        feedback.setStatus('feedbackClipboardDenied');
      } else if (res.reason === 'no-image') {
        feedback.setStatus('feedbackNoClipboardImage');
      } else {
        feedback.setStatus('feedbackPasteUnavailable');
      }
      onRender?.();
    },
    feedbackRemoveImage(id) {
      feedback.removeImage(id);
      onRender?.();
    },
    async feedbackStartVoice() {
      const res = await voiceRecorder.start();
      if (!res.ok) {
        const map = {
          'permission-denied': 'feedbackMicDenied',
          'no-microphone': 'feedbackMicMissing',
          unsupported: 'feedbackVoiceUnavailable',
        };
        feedback.setStatus(map[res.reason] || 'feedbackMicFailed');
      } else {
        feedback.setStatus('');
      }
      onRender?.();
    },
    async feedbackStopVoice() {
      const res = await voiceRecorder.stop();
      voiceRecording = false;
      voiceElapsedMs = 0;
      if (res.ok && res.file) {
        const setRes = feedback.setVoiceNote(res.file, res.durationMs);
        if (setRes.ok) {
          feedback.setStatus('feedbackVoiceReady', { duration: formatDurationMs(res.durationMs) });
        }
      }
      onRender?.();
    },
    feedbackRemoveVoice() {
      feedback.removeVoiceNote();
      onRender?.();
    },
    async feedbackAttachLogs() {
      const facts = await readBrowserFacts(win);
      const res = feedback.attachLogs({
        buildPreview: () => buildReportPreview({
          facts,
          preferences: getPreferences(),
          resolvedTheme: getResolvedTheme(),
          log: log.recent(),
        }),
      });
      if (res.ok) {
        feedback.setStatus('');
      } else if (res.reason === 'empty') {
        feedback.setStatus('feedbackLogsEmpty');
      } else {
        feedback.setStatus('feedbackLogsFailed');
      }
      onRender?.();
    },
    feedbackRemoveLogs() {
      feedback.removeLogs();
      onRender?.();
    },
    async feedbackSendTo() {
      if (!feedback.canSubmit()) {
        feedback.setStatus('feedbackEmptyError');
        onRender?.();
        return;
      }
      const bundle = await feedback.buildHandoffBundle();
      if (!bundle.ok) {
        feedback.setStatus('feedbackEmptyError');
        onRender?.();
        return;
      }
      if (bundle.files.length > 0 && canShareFiles(nav)) {
        const res = await shareFilesHandoff({
          files: bundle.files,
          title: bundle.mailSubject,
          text: bundle.text,
          nav,
        });
        if (res.ok) {
          feedback.setStatus('feedbackSharedStatus');
          usageTracker.incrementOperation('feedbackPrepared');
        } else if (res.cancelled) {
          feedback.setStatus('feedbackShareCancelled');
        } else {
          feedback.setStatus('feedbackSendUnavailable');
        }
        onRender?.();
        return;
      }
      if (bundle.files.length === 0 && bundle.text) {
        const res = await shareTextHandoff({
          title: bundle.mailSubject,
          text: bundle.text,
          nav,
        });
        if (res.ok) {
          feedback.setStatus('feedbackSharedStatus');
          usageTracker.incrementOperation('feedbackPrepared');
        } else if (res.cancelled) {
          feedback.setStatus('feedbackShareCancelled');
        } else {
          feedback.setStatus('feedbackSendUnavailable');
        }
        onRender?.();
        return;
      }
      feedback.setStatus('feedbackSendUnavailable');
      onRender?.();
    },
    async feedbackDownloadBundle() {
      if (!feedback.canSubmit()) {
        feedback.setStatus('feedbackEmptyError');
        onRender?.();
        return;
      }
      const bundle = await feedback.buildHandoffBundle();
      if (!bundle.ok) return;
      saveBytes(bundle.zipFilename, bundle.zipBytes, 'application/zip');
      feedback.setStatus('feedbackDownloadedStatus', { name: bundle.zipFilename });
      usageTracker.incrementOperation('feedbackPrepared');
      onRender?.();
    },
    async feedbackOpenMail() {
      if (!feedback.canSubmit()) {
        feedback.setStatus('feedbackEmptyError');
        onRender?.();
        return;
      }
      const bundle = await feedback.buildHandoffBundle();
      if (!bundle.ok) return;
      const url = buildMailtoUrl({
        subject: bundle.mailSubject,
        body: bundle.mailBody,
      });
      openMailto(url, doc);
      feedback.setStatus('feedbackMailOpenedStatus');
      usageTracker.incrementOperation('feedbackPrepared');
      onRender?.();
    },
    feedbackClear() {
      disposeVoice();
      feedback.clear();
      feedback.setStatus('feedbackClearedStatus');
      onRender?.();
    },
  };

  return {
    actions,
    usageTracker,
    init() {
      return usageTracker.init({ visible: doc?.visibilityState !== 'hidden' });
    },
    recordDiagnosticSaved() {
      usageTracker.incrementOperation('diagnosticSaved');
    },
    onRoute(surface) {
      if (!surface) return;
      if (surface.id !== 'settings.about' && diagnosticPreview) {
        diagnosticPreview = null;
        diagnosticPreviewStatus = '';
      }
      if (surface.id !== 'settings.diagnostics') {
        disposeVoice();
      } else if (!sysInfoReport) {
        refreshSystemInfo();
      }
      const surfaceKeyMap = {
        start: 'start',
        local: 'local',
        exchange: 'exchange',
        broadcasts: 'broadcasts',
        admin: 'admin',
        'external-control': 'externalControl',
        'settings.diagnostics': 'diagnostics',
      };
      const key = surfaceKeyMap[surface.id] ?? (surface.kind === 'settings' ? 'settings' : null);
      if (key) usageTracker.incrementSurface(key);
    },
    onVisibilityChange(visible) {
      if (visible) usageTracker.startForeground();
      else usageTracker.stopForeground();
    },
    onPageHide() {
      disposeVoice();
      usageTracker.stopForeground();
    },
    getViewState() {
      const filteredSysInfo = sysInfoReport
        ? filterSystemInfoSections(sysInfoReport, sysInfoQuery, {
          resolveTitle: resolveFieldLabel,
          resolveLabel: resolveFieldLabel,
        })
        : { query: sysInfoQuery, active: false, totalMatches: 0, sections: [] };
      const fbState = feedback.getState();
      return {
        diagnosticPreview,
        diagnosticPreviewStatus,
        sysInfoReport,
        sysInfoFiltered: filteredSysInfo,
        sysInfoCollapsed,
        sysInfoConfirmFull,
        sysInfoStatus,
        statsSnapshot: usageTracker.getSnapshot(),
        statsStatus,
        feedbackState: fbState,
        feedbackStatusText: previewStatusText(fbState.statusKey, fbState.statusParams),
        voiceRecording,
        voiceElapsedMs,
      };
    },
  };
}
