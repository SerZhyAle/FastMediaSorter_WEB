import {
  ALLOWED_MEDIA_KINDS,
  ALLOWED_OPERATIONS,
  ALLOWED_SURFACES,
  createEmptyStatsRecord,
  sanitizeStatsRecord,
} from '../data/stats-store.js';

// Local usage statistics tracker and report formatter (F149).
// Count-only, zero-PII, monotonic active-time tracking with no reset action.

export const MAX_FOREGROUND_SEGMENT_MS = 24 * 60 * 60 * 1000;

function pad(value, width = 2) {
  return String(value).padStart(width, '0');
}

export function usageStatsFileName(now = new Date()) {
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `FastMediaSorterForWeb-stats-${stamp}.txt`;
}

export function formatDurationMs(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) return `${hours}h ${pad(minutes)}m ${pad(seconds)}s`;
  if (minutes > 0) return `${minutes}m ${pad(seconds)}s`;
  return `${seconds}s`;
}

export function detectPlatformClass(nav = globalThis.navigator) {
  const ua = String(nav?.userAgent ?? '');
  if (!ua) return 'unknown';
  if (/iPad|Tablet|PlayBook|Silk/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) return 'tablet';
  if (/Mobi|iPhone|iPod|Android/i.test(ua)) return 'mobile';
  return 'desktop';
}

export function detectBrowserEngine(nav = globalThis.navigator) {
  const ua = String(nav?.userAgent ?? '');
  if (!ua) return 'unknown';
  if (/Edg(A|iOS)?\//.test(ua)) return 'Edge';
  if (/SamsungBrowser\//.test(ua)) return 'Samsung Internet';
  if (/(Chrome|CriOS)\//.test(ua)) return 'Chrome';
  if (/(Firefox|FxiOS)\//.test(ua)) return 'Firefox';
  if (/Safari\//.test(ua)) return 'Safari';
  return 'Browser';
}

export function createUsageStatsTracker({
  store,
  buildVersion = null,
  monoNow = () => (typeof performance?.now === 'function' ? performance.now() : Date.now()),
  wallNow = () => new Date(),
  onChange = null,
} = {}) {
  let record = createEmptyStatsRecord();
  let foregroundStartMono = null;
  let initialized = false;
  let pendingWrite = Promise.resolve();

  function enqueueSave() {
    if (!store?.save) return Promise.resolve();
    const snapshot = sanitizeStatsRecord(record);
    pendingWrite = pendingWrite.then(() => store.save(snapshot)).catch(() => false);
    return pendingWrite;
  }

  function liveActiveMs() {
    if (foregroundStartMono === null) return record.activeForegroundMs;
    const rawDelta = monoNow() - foregroundStartMono;
    if (!Number.isFinite(rawDelta) || rawDelta <= 0) return record.activeForegroundMs;
    const bounded = Math.min(Math.floor(rawDelta), MAX_FOREGROUND_SEGMENT_MS);
    return Math.min(Number.MAX_SAFE_INTEGER, record.activeForegroundMs + bounded);
  }

  return {
    async init({ visible = true } = {}) {
      if (initialized) return this.getSnapshot();
      const loaded = store?.load ? await store.load() : createEmptyStatsRecord();
      record = sanitizeStatsRecord(loaded);
      if (!record.firstLaunchUtc) {
        record.firstLaunchUtc = wallNow().toISOString();
      }
      if (!record.firstInstallVersion) {
        record.firstInstallVersion = buildVersion || 'unpackaged';
      }
      record.launchCount = Math.min(Number.MAX_SAFE_INTEGER, record.launchCount + 1);
      initialized = true;
      if (visible) {
        foregroundStartMono = monoNow();
        record.sessionCount = Math.min(Number.MAX_SAFE_INTEGER, record.sessionCount + 1);
      }
      await enqueueSave();
      onChange?.(this.getSnapshot());
      return this.getSnapshot();
    },
    startForeground() {
      if (!initialized || foregroundStartMono !== null) return false;
      foregroundStartMono = monoNow();
      record.sessionCount = Math.min(Number.MAX_SAFE_INTEGER, record.sessionCount + 1);
      enqueueSave();
      onChange?.(this.getSnapshot());
      return true;
    },
    stopForeground() {
      if (foregroundStartMono === null) return 0;
      const start = foregroundStartMono;
      foregroundStartMono = null;
      const rawDelta = monoNow() - start;
      if (!Number.isFinite(rawDelta) || rawDelta <= 0) return 0;
      const clamped = Math.min(Math.floor(rawDelta), MAX_FOREGROUND_SEGMENT_MS);
      record.activeForegroundMs = Math.min(Number.MAX_SAFE_INTEGER, record.activeForegroundMs + clamped);
      enqueueSave();
      onChange?.(this.getSnapshot());
      return clamped;
    },
    incrementMedia(kind, delta = 1) {
      if (!ALLOWED_MEDIA_KINDS.includes(kind)) return false;
      const add = Math.max(0, Math.floor(Number(delta) || 0));
      if (add <= 0) return false;
      record.media[kind] = Math.min(Number.MAX_SAFE_INTEGER, record.media[kind] + add);
      enqueueSave();
      onChange?.(this.getSnapshot());
      return true;
    },
    incrementOperation(opName, delta = 1) {
      if (!ALLOWED_OPERATIONS.includes(opName)) return false;
      const add = Math.max(0, Math.floor(Number(delta) || 0));
      if (add <= 0) return false;
      record.operations[opName] = Math.min(Number.MAX_SAFE_INTEGER, record.operations[opName] + add);
      enqueueSave();
      onChange?.(this.getSnapshot());
      return true;
    },
    incrementSurface(surfaceKey, delta = 1) {
      if (!ALLOWED_SURFACES.includes(surfaceKey)) return false;
      const add = Math.max(0, Math.floor(Number(delta) || 0));
      if (add <= 0) return false;
      record.surfaces[surfaceKey] = Math.min(Number.MAX_SAFE_INTEGER, record.surfaces[surfaceKey] + add);
      enqueueSave();
      onChange?.(this.getSnapshot());
      return true;
    },
    flush() {
      return pendingWrite;
    },
    getSnapshot() {
      const clean = sanitizeStatsRecord(record);
      return Object.freeze({
        ...clean,
        activeForegroundMs: liveActiveMs(),
        persistenceMode: store?.persistenceMode?.() ?? 'memory',
      });
    },
  };
}

export function buildUsageDashboard(snapshot) {
  const clean = sanitizeStatsRecord(snapshot);
  const mediaTotal = ALLOWED_MEDIA_KINDS.reduce((sum, k) => sum + clean.media[k], 0);
  const operationsTotal = ALLOWED_OPERATIONS.reduce((sum, k) => sum + clean.operations[k], 0);
  const surfacesTotal = ALLOWED_SURFACES.reduce((sum, k) => sum + clean.surfaces[k], 0);

  // Baseline rows stay always visible; category detail rows hide zero counts per F149 contract.
  const baseline = [
    { key: 'launchCount', value: clean.launchCount },
    { key: 'sessionCount', value: clean.sessionCount },
    { key: 'activeForegroundMs', value: clean.activeForegroundMs, formatted: formatDurationMs(clean.activeForegroundMs) },
    { key: 'firstLaunchUtc', value: clean.firstLaunchUtc || 'unavailable' },
    { key: 'firstInstallVersion', value: clean.firstInstallVersion || 'unpackaged' },
  ];

  const mediaDistribution = ALLOWED_MEDIA_KINDS
    .map((key) => ({ key, count: clean.media[key] }))
    .filter((row) => row.count > 0);

  const operations = ALLOWED_OPERATIONS
    .map((key) => ({ key, count: clean.operations[key] }))
    .filter((row) => row.count > 0);

  const surfaces = ALLOWED_SURFACES
    .map((key) => ({ key, count: clean.surfaces[key] }))
    .filter((row) => row.count > 0);

  return {
    summary: {
      launchCount: clean.launchCount,
      sessionCount: clean.sessionCount,
      activeForegroundFormatted: formatDurationMs(clean.activeForegroundMs),
      mediaTotal,
      operationsTotal,
      surfacesTotal,
    },
    baseline,
    categories: [
      { id: 'media', rows: mediaDistribution },
      { id: 'operations', rows: operations },
      { id: 'surfaces', rows: surfaces },
    ],
  };
}

export function formatUsageStatsReport(
  snapshot,
  { appVersion = null, platformClass = 'unknown', browserEngine = 'unknown' } = {},
  { resolveLabel = (k) => k } = {},
) {
  const dash = buildUsageDashboard(snapshot);
  const lines = [
    'FastMediaSorter for Web - Usage Statistics',
    '',
    '[Usage baseline]',
  ];
  for (const row of dash.baseline) {
    const val = row.formatted ?? row.value;
    lines.push(`${resolveLabel(row.key)}: ${val}`);
  }
  lines.push('');
  lines.push('[Summary]');
  lines.push(`${resolveLabel('mediaTotal')}: ${dash.summary.mediaTotal}`);
  lines.push(`${resolveLabel('operationsTotal')}: ${dash.summary.operationsTotal}`);
  lines.push(`${resolveLabel('surfacesTotal')}: ${dash.summary.surfacesTotal}`);
  for (const cat of dash.categories) {
    if (cat.rows.length === 0) continue;
    lines.push('');
    lines.push(`[${resolveLabel(`cat_${cat.id}`)}]`);
    for (const row of cat.rows) {
      lines.push(`${resolveLabel(row.key)}: ${row.count}`);
    }
  }
  // Minimal non-identifying technical context only (4 fields, zero fingerprints/IPs/paths/URLs).
  lines.push('');
  lines.push('[Technical context]');
  lines.push(`app_version=${appVersion || 'unpackaged'}`);
  lines.push('app_edition=web');
  lines.push(`platform_class=${platformClass}`);
  lines.push(`browser_engine=${browserEngine}`);
  return `${lines.join('\n')}\n`;
}
