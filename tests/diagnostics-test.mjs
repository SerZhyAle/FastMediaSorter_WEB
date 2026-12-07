// Fast Node unit test suite for FMSWEB-0097 (Diagnostics: F146, F148, F149, F164).
// Covers redaction/preview/ceiling/handoff, bounded sysinfo & masking/search, count-only
// local stats & monotonic time guard, feedback composer & retention, plus registries & parity.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildReportPreview,
  MAX_MAIL_ATTACHMENT_BYTES,
} from '../web/app/diagnostic-report.js';
import {
  buildSystemInfoReport,
  filterSystemInfoSections,
  formatSystemInfoField,
  formatSystemInfoSection,
  formatSystemInfoText,
  loadCollapsedSystemInfoSections,
  saveCollapsedSystemInfoSections,
} from '../web/app/system-info.js';
import {
  collectSystemInfoSnapshot,
  withTimeout,
} from '../web/data/system-info-collector.js';
import {
  createStatsStore,
  sanitizeStatsRecord,
} from '../web/data/stats-store.js';
import {
  buildUsageDashboard,
  createUsageStatsTracker,
  detectBrowserEngine,
  detectPlatformClass,
  formatDurationMs,
  formatUsageStatsReport,
  MAX_FOREGROUND_SEGMENT_MS,
} from '../web/app/usage-stats.js';
import {
  createFeedbackComposer,
  MAX_FEEDBACK_IMAGES,
} from '../web/app/feedback-composer.js';
import {
  buildMailtoUrl,
  canShareFiles,
  canShareTextPayload,
  copyTextToClipboard,
  SUPPORT_EMAIL,
} from '../web/data/diagnostics-handoff.js';
import {
  createVoiceRecorder,
  voiceRecordingSupport,
} from '../web/data/voice-recorder.js';
import { normalizePreferences } from '../web/app/preferences.js';
import {
  defaultSettingsSnapshot,
  exportSettingsBackup,
  parseBackupJson,
  previewBackupImport,
} from '../web/app/settings-backup.js';
import { surfaces } from '../web/app/surfaces.js';
import { helpEntries } from '../web/app/help.js';
import { missingHelpTexts } from '../web/app/help-text.js';
import { getStrings, localeCodes, missingKeys } from '../web/app/strings.js';
import { getSettingsStrings, missingSettingsKeys } from '../web/app/settings-strings.js';
import { searchSettings } from '../web/app/settings-search.js';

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

await check('F146 buildReportPreview redacts before truncation, detects truncation, and enforces 20 MB mail ceiling', () => {
  const facts = {
    userAgent: 'TestAgent/1.0',
    brands: null,
    platform: 'Linux',
    languages: ['en'],
    viewport: '1280x720',
    devicePixelRatio: 1,
    online: true,
    secureContext: true,
    storagePersisted: true,
    apis: { directoryPicker: true, indexedDb: true, webCrypto: true, shareFiles: false, asyncClipboard: true, wakeLock: false, fullScreen: true },
    buildStamp: '26.1202.0500',
  };
  const prefs = normalizePreferences({ language: 'en', theme: 'dark' });
  const preview = buildReportPreview({
    facts,
    preferences: prefs,
    resolvedTheme: 'dark',
    log: {
      lines: ['2026-12-02T04:00:00Z INFO token=secret999', '2026-12-02T04:00:01Z WARN [Diag] LOG TRUNCATED | dropped_bytes=50'],
      droppedBytes: 120,
      keptBytes: 100,
    },
    now: new Date(2026, 11, 2, 5, 0, 0),
  });
  assert.equal(preview.hasLogs, true);
  assert.equal(preview.exceedsMailCeiling, false);
  assert.equal(MAX_MAIL_ATTACHMENT_BYTES, 20 * 1024 * 1024);
  assert.equal(preview.entries.length, 2);
  const logEntry = preview.entries.find((e) => e.name === 'session-log.txt');
  assert.ok(logEntry.truncated);
  assert.ok(!logEntry.text.includes('secret999'));
  assert.ok(logEntry.text.includes('token=[REDACTED]'));
  assert.ok(logEntry.text.includes('[Diag] LOG COMPACTED'));

  const emptyPreview = buildReportPreview({
    facts,
    preferences: prefs,
    resolvedTheme: 'dark',
    log: { lines: [], droppedBytes: 0, keptBytes: 0 },
  });
  assert.equal(emptyPreview.hasLogs, false);
});

await check('F146 handoff mailto and pure-module network isolation hold', async () => {
  const url = buildMailtoUrl({ subject: 'Test subj', body: 'Hello world' });
  assert.ok(url.startsWith(`mailto:${SUPPORT_EMAIL}?`));
  assert.ok(url.includes('subject=Test%20subj'));

  const forbidden = ['fetch(', 'XMLHttpRequest', 'sendBeacon', 'WebSocket', 'mailto:', 'navigator.share', 'EventSource'];
  for (const rel of [
    'web/data/redact.js',
    'web/data/zip-store.js',
    'web/data/log.js',
    'web/data/browser-facts.js',
    'web/data/file-download.js',
    'web/app/diagnostic-report.js',
    'web/data/system-info-collector.js',
    'web/app/usage-stats.js',
  ]) {
    const src = await fs.readFile(path.join(rootDir, rel), 'utf8');
    for (const token of forbidden) {
      assert.equal(src.includes(token), false, `${rel} must not contain ${token}`);
    }
  }
});

await check('F148 bounded collector degrades timed-out probes and missing APIs honestly to unavailable', async () => {
  const stalled = new Promise(() => {});
  const res = await withTimeout(stalled, 15, null);
  assert.equal(res.timedOut, true);
  assert.equal(res.value, null);

  const snapshot = await collectSystemInfoSnapshot({
    win: {
      navigator: {
        userAgent: 'TestUA',
        languages: ['uk-UA'],
        storage: {
          estimate: () => new Promise(() => {}),
          persisted: () => Promise.resolve(false),
        },
      },
      screen: { width: 1920, height: 1080, colorDepth: 24 },
      innerWidth: 1280,
      innerHeight: 720,
      devicePixelRatio: 1,
      isSecureContext: true,
      location: { host: '192.168.1.42:8443' },
    },
    doc: { documentElement: {} },
    build: '26.1202.0500',
    probeTimeoutMs: 15,
  });

  const report = buildSystemInfoReport(snapshot, { now: new Date('2026-12-02T05:00:00Z') });
  assert.equal(report.hasSensitive, true);
  const hwSec = report.sections.find((s) => s.id === 'hardware');
  const rawIdField = hwSec.fields.find((f) => f.id === 'hardware.rawIds');
  assert.equal(rawIdField.maskedValue, 'unavailable');
  const storageSec = report.sections.find((s) => s.id === 'storage');
  const estField = storageSec.fields.find((f) => f.id === 'storage.estimate');
  assert.equal(estField.maskedValue, 'unavailable (timed out)');
});

await check('F148 masking hides sensitive values across display/copy/save/search and reveal exposes only when confirmed', () => {
  const report = buildSystemInfoReport({
    app: { appName: 'FastMediaSorter for Web', buildStamp: '1.0', edition: 'web', originHost: '10.0.0.99:9000' },
    browser: { userAgent: 'Mozilla/5.0', platform: 'Linux', languages: 'en-US', online: true, secureContext: true },
    display: { viewport: '1280x720', screenSize: '1920x1080' },
    hardware: { hardwareConcurrency: '8', rawHardwareIds: null },
    storage: { indexedDb: true },
    capabilities: { shareFiles: false },
  }, { now: new Date('2026-12-02T05:00:00Z') });

  const maskedText = formatSystemInfoText(report);
  assert.equal(maskedText.includes('10.0.0.99'), false, 'default report masks sensitive originHost');
  assert.ok(maskedText.includes('[REDACTED]'));

  const appSec = report.sections.find((s) => s.id === 'app');
  const hostField = appSec.fields.find((f) => f.id === 'app.originHost');
  assert.equal(formatSystemInfoField(hostField).includes('10.0.0.99'), false);
  assert.equal(formatSystemInfoSection(appSec).includes('10.0.0.99'), false);

  const unmaskedText = formatSystemInfoText(report, { includeSensitive: true });
  assert.ok(unmaskedText.includes('10.0.0.99:9000'));

  const leakSearch = filterSystemInfoSections(report, '10.0.0.99');
  assert.equal(leakSearch.sections.length, 0, 'search must not match unmasked sensitive value');

  const ru = getSettingsStrings('ru');
  const yoSearch = filterSystemInfoSections(report, 'хост', {
    resolveTitle: (k) => ru[k] ?? k,
    resolveLabel: (k) => ru[k] ?? k,
  });
  assert.equal(yoSearch.totalMatches, 1);

  const mem = new Map();
  saveCollapsedSystemInfoSections(new Set(['hardware', 'storage']), (k, v) => mem.set(k, v));
  const restored = loadCollapsedSystemInfoSections((k, fb) => (mem.has(k) ? mem.get(k) : fb));
  assert.deepEqual([...restored], ['hardware', 'storage']);
});

await check('F149 stats sanitizer strips PII/unknown fields, monotonic time guards clock jumps, and export contains zero PII', async () => {
  const dirty = sanitizeStatsRecord({
    launchCount: 4,
    firstLaunchUtc: '2026-12-01T10:00:00.000Z',
    firstInstallVersion: '26.1201.0001',
    sessionCount: 5,
    activeForegroundMs: 12000,
    media: { image: 3, secretFilename: 'private.jpg' },
    operations: { diagnosticSaved: 2, userEmail: 'test@example.com' },
    surfaces: { local: 7, url: 'https://secret.example' },
    accountName: 'anna',
  });
  assert.equal('accountName' in dirty, false);
  assert.equal('secretFilename' in dirty.media, false);
  assert.equal('userEmail' in dirty.operations, false);
  assert.equal('url' in dirty.surfaces, false);

  let mono = 1000;
  const store = createStatsStore({ idbFactory: null });
  const tracker = createUsageStatsTracker({
    store,
    buildVersion: '26.1202.0500',
    monoNow: () => mono,
    wallNow: () => new Date('2026-12-02T05:00:00.000Z'),
  });
  await tracker.init({ visible: true });
  assert.equal(tracker.stopForeground(), 0, 'zero delta ignored');
  tracker.startForeground();
  mono += 5000;
  assert.equal(tracker.stopForeground(), 5000);
  assert.equal(tracker.stopForeground(), 0, 'orphan stop ignored');

  tracker.startForeground();
  mono -= 10000;
  assert.equal(tracker.stopForeground(), 0, 'negative monotonic jump ignored');

  tracker.startForeground();
  mono += MAX_FOREGROUND_SEGMENT_MS + 60000;
  assert.equal(tracker.stopForeground(), MAX_FOREGROUND_SEGMENT_MS, 'huge sleep jump clamped');

  tracker.incrementMedia('image', 3);
  tracker.incrementOperation('diagnosticSaved', 1);
  tracker.incrementSurface('diagnostics', 2);

  const dash = buildUsageDashboard(tracker.getSnapshot());
  assert.ok(dash.baseline.length === 5, 'baseline always shown');
  const mediaCat = dash.categories.find((c) => c.id === 'media');
  assert.equal(mediaCat.rows.length, 1, 'zero-count media rows hidden');
  assert.equal(mediaCat.rows[0].key, 'image');

  const txt = formatUsageStatsReport(tracker.getSnapshot(), {
    appVersion: '26.1202.0500',
    platformClass: detectPlatformClass({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0' }),
    browserEngine: detectBrowserEngine({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0' }),
  });
  assert.ok(txt.includes('app_edition=web'));
  assert.ok(txt.includes('platform_class=desktop'));
  assert.ok(txt.includes('browser_engine=Chrome'));
  assert.equal(txt.includes('Mozilla/5.0'), false, 'raw UA never emitted in stats export');
  assert.equal(formatDurationMs(3661000), '1h 01m 01s');
});

await check('F164 preferences default enableFeedback=false, backup round-trips it, and composer enforces invariants', async () => {
  const defaults = normalizePreferences({});
  assert.equal(defaults.enableFeedback, false);
  const storeMem = new Map();
  const store = {
    readValue: (k, fb) => (storeMem.has(k) ? storeMem.get(k) : fb),
    writeValue: (k, v) => { storeMem.set(k, v); return true; },
    removeValue: (k) => storeMem.delete(k),
  };
  store.writeValue('preferences', { language: 'uk', theme: 'dark', inputProfile: 'pointer', size: 1, enableFeedback: true });
  const exp = exportSettingsBackup({ store, now: () => '2026-12-02T05:00:00Z' });
  const parsed = parseBackupJson(exp.json);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.settings.preferences.enableFeedback, true);
  const prev = previewBackupImport(parsed, defaultSettingsSnapshot(), 'merge');
  assert.equal(prev.nextSnapshot.preferences.enableFeedback, true);

  const composer = createFeedbackComposer({ now: () => new Date(2026, 11, 2, 5, 0, 0) });
  assert.equal(composer.canSubmit(), false, 'empty form cannot submit');
  const emptyBundle = await composer.buildHandoffBundle();
  assert.equal(emptyBundle.ok, false);

  const emptyLogs = composer.attachLogs({ buildPreview: () => ({ hasLogs: false }) });
  assert.equal(emptyLogs.ok, false);
  assert.equal(emptyLogs.reason, 'empty');
  assert.equal(composer.getState().logState, 'empty');

  const failedLogs = composer.attachLogs({ buildPreview: () => { throw new Error('boom'); } });
  assert.equal(failedLogs.ok, false);
  assert.equal(failedLogs.reason, 'failed');
  assert.equal(composer.getState().logState, 'failed');

  const okLogs = composer.attachLogs({
    buildPreview: () => ({
      hasLogs: true,
      filename: 'FastMediaSorterForWeb-logs.zip',
      byteLength: 4,
      bytes: new Uint8Array([1, 2, 3, 4]),
    }),
  });
  assert.equal(okLogs.ok, true);
  assert.equal(composer.getState().logState, 'attached');

  const mixed = composer.addImageFiles([
    { name: 'doc.pdf', type: 'application/pdf', size: 100 },
    { name: 'shot.png', type: 'image/png', size: 12, arrayBuffer: async () => new Uint8Array([9, 8, 7]).buffer },
  ]);
  assert.equal(mixed.added.length, 1);
  assert.equal(mixed.rejected.length, 1);
  assert.equal(MAX_FEEDBACK_IMAGES, 8);

  composer.setText('Please check playback speed.');
  const bundle = await composer.buildHandoffBundle();
  assert.equal(bundle.ok, true);
  assert.ok(bundle.zipBytes.length > 22);
  assert.equal(composer.getState().text, 'Please check playback speed.', 'form retained after handoff');
  assert.equal(composer.getState().images.length, 1);

  composer.removeImage(mixed.added[0].id);
  composer.removeLogs();
  composer.clear();
  assert.equal(composer.canSubmit(), false);
});

await check('F164 voice recorder handles permission denial and releases tracks on dispose', async () => {
  assert.equal(voiceRecordingSupport({}), false);
  let stopped = false;
  class FakeRecorder {
    constructor() { this.mimeType = 'audio/webm'; }
    start() {}
    stop() { this.onstop?.(); }
  }
  const fakeWin = {
    MediaRecorder: FakeRecorder,
    Blob: class FakeBlob { constructor(parts, opts) { this.size = 4; this.type = opts.type; } },
    File: class FakeFile { constructor(parts, name, opts) { this.name = name; this.size = 4; this.type = opts.type; } },
    navigator: {
      mediaDevices: {
        async getUserMedia() {
          return {
            getTracks: () => [{ stop: () => { stopped = true; } }],
          };
        },
      },
    },
  };
  const rec = createVoiceRecorder({ win: fakeWin });
  const started = await rec.start();
  assert.equal(started.ok, true);
  assert.equal(rec.isRecording(), true);
  rec.dispose();
  assert.equal(rec.isRecording(), false);
  assert.equal(stopped, true, 'microphone tracks stopped on dispose');

  const deniedWin = {
    MediaRecorder: FakeRecorder,
    navigator: {
      mediaDevices: {
        async getUserMedia() {
          throw Object.assign(new Error('denied'), { name: 'NotAllowedError' });
        },
      },
    },
  };
  const deniedRec = createVoiceRecorder({ win: deniedWin });
  const deniedRes = await deniedRec.start();
  assert.equal(deniedRes.ok, false);
  assert.equal(deniedRes.reason, 'permission-denied');
});

await check('FMSWEB-0097 handoff checks, surface registry, help map/texts, search, and EN/RU/UK parity hold', async () => {
  assert.equal(canShareFiles({}), false);
  assert.equal(canShareTextPayload({}), false);
  const clipRes = await copyTextToClipboard('abc', {});
  assert.equal(clipRes.unsupported, true);

  assert.equal(missingKeys().length, 0);
  assert.equal(missingSettingsKeys().length, 0);
  const entryIds = helpEntries.map((e) => e.id);
  assert.equal(missingHelpTexts(entryIds, localeCodes).length, 0);

  const diagSurfaceIdx = surfaces.findIndex((s) => s.id === 'settings.diagnostics');
  const aboutIdx = surfaces.findIndex((s) => s.id === 'settings.about');
  assert.ok(diagSurfaceIdx > 0 && diagSurfaceIdx < aboutIdx, 'Diagnostics sits before About');

  const helpMap = JSON.parse(await fs.readFile(path.join(rootDir, 'web/help/help-map.json'), 'utf8'));
  assert.ok(helpMap.surfaces.some((row) => row.id === 'settings.diagnostics'));

  const srch = searchSettings('статистика', { strings: getStrings('ru'), settingsStrings: getSettingsStrings('ru') });
  assert.equal(srch.state, 'matches');
  assert.ok(srch.results.some((r) => r.id === 'usageStats' && r.surfaceId === 'settings.diagnostics'));
});

if (failures.length > 0) {
  for (const f of failures) console.error('FAIL', f);
  process.exit(1);
}
console.log(`DIAGNOSTICS_TESTS: ${passed} passed, 0 failed`);
