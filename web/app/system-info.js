import { readValue, writeValue } from '../data/local-store.js';
import { redactText } from '../data/redact.js';

// System information report (F148): grouped sections, live search without mutating saved
// collapse state, default sensitive-value masking, explicit confirmation before unmasked copy,
// and honest `unavailable` degradation when browser engines withhold hardware details.

const COLLAPSED_KEY = 'system-info-collapsed';
const UNAVAILABLE = 'unavailable';

function pad(value, width = 2) {
  return String(value).padStart(width, '0');
}

export function systemInfoFileName(now = new Date()) {
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `FastMediaSorterForWeb-sysinfo-${stamp}.txt`;
}

function formatBytesSummary(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function boolWord(val) {
  if (val === true) return 'yes';
  if (val === false) return 'no';
  return UNAVAILABLE;
}

function presenceWord(val) {
  return val ? 'present' : 'absent';
}

function fieldEntry(id, labelKey, rawValue, { sensitive = false } = {}) {
  const hasRaw = rawValue !== null && rawValue !== undefined && String(rawValue).trim() !== '';
  const value = hasRaw ? String(rawValue).replace(/\s*[\r\n]+\s*/g, ' ').trim() : UNAVAILABLE;
  const isSensitive = Boolean(sensitive && hasRaw);
  const maskedValue = isSensitive ? '[REDACTED]' : redactText(value);
  return Object.freeze({
    id,
    labelKey,
    value,
    maskedValue,
    sensitive: isSensitive,
  });
}

export function buildSystemInfoReport(snapshot = {}, { now = new Date() } = {}) {
  const app = snapshot.app ?? {};
  const browser = snapshot.browser ?? {};
  const display = snapshot.display ?? {};
  const hardware = snapshot.hardware ?? {};
  const storage = snapshot.storage ?? {};
  const capabilities = snapshot.capabilities ?? {};

  const estimateText = storage.storageTimedOut
    ? 'unavailable (timed out)'
    : typeof storage.originUsageBytes === 'number' && typeof storage.originQuotaBytes === 'number'
      ? `${formatBytesSummary(storage.originUsageBytes)} / ${formatBytesSummary(storage.originQuotaBytes)}`
      : UNAVAILABLE;

  const sections = [
    {
      id: 'app',
      titleKey: 'sysInfoSecApp',
      fields: [
        fieldEntry('app.name', 'sysInfoFieldAppName', app.appName || 'FastMediaSorter for Web'),
        fieldEntry('app.version', 'sysInfoFieldAppVersion', app.buildStamp || 'unpackaged'),
        fieldEntry('app.edition', 'sysInfoFieldEdition', app.edition || 'web'),
        fieldEntry('app.originHost', 'sysInfoFieldOriginHost', app.originHost, { sensitive: true }),
      ],
    },
    {
      id: 'browser',
      titleKey: 'sysInfoSecBrowser',
      fields: [
        fieldEntry('browser.userAgent', 'sysInfoFieldUserAgent', browser.userAgent),
        fieldEntry('browser.brands', 'sysInfoFieldBrands', browser.brands),
        fieldEntry('browser.platform', 'sysInfoFieldPlatform', browser.platform),
        fieldEntry('browser.languages', 'sysInfoFieldLanguages', browser.languages),
        fieldEntry('browser.online', 'sysInfoFieldOnline', boolWord(browser.online)),
        fieldEntry('browser.secureContext', 'sysInfoFieldSecureContext', boolWord(browser.secureContext)),
        fieldEntry('browser.cookiesEnabled', 'sysInfoFieldCookies', boolWord(browser.cookiesEnabled)),
        fieldEntry('browser.colorScheme', 'sysInfoFieldColorScheme', browser.colorScheme),
        fieldEntry('browser.reducedMotion', 'sysInfoFieldReducedMotion', boolWord(browser.reducedMotion)),
      ],
    },
    {
      id: 'display',
      titleKey: 'sysInfoSecDisplay',
      fields: [
        fieldEntry('display.viewport', 'sysInfoFieldViewport', display.viewport),
        fieldEntry('display.screenSize', 'sysInfoFieldScreenSize', display.screenSize),
        fieldEntry('display.colorDepth', 'sysInfoFieldColorDepth', display.colorDepth),
        fieldEntry('display.dpr', 'sysInfoFieldDpr', display.devicePixelRatio),
        fieldEntry('display.pointerType', 'sysInfoFieldPointer', display.pointerType),
        fieldEntry('display.maxTouchPoints', 'sysInfoFieldTouchPoints', display.maxTouchPoints),
      ],
    },
    {
      id: 'hardware',
      titleKey: 'sysInfoSecHardware',
      fields: [
        fieldEntry('hardware.cores', 'sysInfoFieldCpuCores', hardware.hardwareConcurrency),
        fieldEntry('hardware.memory', 'sysInfoFieldMemory', hardware.deviceMemory),
        fieldEntry('hardware.gpu', 'sysInfoFieldGpu', hardware.webglRenderer),
        fieldEntry('hardware.rawIds', 'sysInfoFieldRawHardwareIds', hardware.rawHardwareIds),
      ],
    },
    {
      id: 'storage',
      titleKey: 'sysInfoSecStorage',
      fields: [
        fieldEntry('storage.estimate', 'sysInfoFieldStorageEstimate', estimateText),
        fieldEntry('storage.persisted', 'sysInfoFieldStoragePersisted', boolWord(storage.storagePersisted)),
        fieldEntry('storage.indexedDb', 'sysInfoFieldIndexedDb', presenceWord(storage.indexedDb)),
        fieldEntry('storage.opfs', 'sysInfoFieldOpfs', presenceWord(storage.opfs)),
        fieldEntry('storage.cacheApi', 'sysInfoFieldCacheApi', presenceWord(storage.cacheApi)),
      ],
    },
    {
      id: 'capabilities',
      titleKey: 'sysInfoSecCapabilities',
      fields: [
        fieldEntry('cap.directoryPicker', 'sysInfoFieldCapDirectoryPicker', presenceWord(capabilities.directoryPicker)),
        fieldEntry('cap.savePicker', 'sysInfoFieldCapSavePicker', presenceWord(capabilities.savePicker)),
        fieldEntry('cap.webCrypto', 'sysInfoFieldCapWebCrypto', presenceWord(capabilities.webCrypto)),
        fieldEntry('cap.shareFiles', 'sysInfoFieldCapShareFiles', presenceWord(capabilities.shareFiles)),
        fieldEntry('cap.shareText', 'sysInfoFieldCapShareText', presenceWord(capabilities.shareText)),
        fieldEntry('cap.clipboardText', 'sysInfoFieldCapClipboardText', presenceWord(capabilities.asyncClipboard)),
        fieldEntry('cap.clipboardImage', 'sysInfoFieldCapClipboardImage', presenceWord(capabilities.clipboardImageRead)),
        fieldEntry('cap.mediaRecorder', 'sysInfoFieldCapMediaRecorder', presenceWord(capabilities.mediaRecorder)),
        fieldEntry('cap.wakeLock', 'sysInfoFieldCapWakeLock', presenceWord(capabilities.wakeLock)),
        fieldEntry('cap.fullscreen', 'sysInfoFieldCapFullscreen', presenceWord(capabilities.fullScreen)),
        fieldEntry('cap.gamepad', 'sysInfoFieldCapGamepad', presenceWord(capabilities.gamepad)),
        fieldEntry('cap.keyboardLock', 'sysInfoFieldCapKeyboardLock', presenceWord(capabilities.keyboardLock)),
        fieldEntry('cap.serviceWorker', 'sysInfoFieldCapServiceWorker', presenceWord(capabilities.serviceWorker)),
      ],
    },
  ];

  const hasSensitive = sections.some((sec) => sec.fields.some((f) => f.sensitive));
  return Object.freeze({
    generatedAt: now.toISOString(),
    hasSensitive,
    sections: Object.freeze(sections.map((s) => Object.freeze({
      ...s,
      fields: Object.freeze(s.fields),
    }))),
  });
}

function normalizeQuery(text) {
  return String(text ?? '').toLowerCase().replace(/ё/gu, 'е').trim();
}

// Filters across section title, field label, and masked value ONLY (never searches raw unmasked
// sensitive values) so search never leaks redacted content.
export function filterSystemInfoSections(report, query, { resolveTitle, resolveLabel } = {}) {
  const sections = report?.sections ?? [];
  const normalized = normalizeQuery(query);
  if (!normalized) {
    return {
      query: '',
      active: false,
      totalMatches: sections.reduce((acc, s) => acc + s.fields.length, 0),
      sections,
    };
  }
  const tokens = normalized.split(/\s+/u).filter(Boolean);
  const filtered = [];
  let totalMatches = 0;
  for (const section of sections) {
    const title = resolveTitle ? resolveTitle(section.titleKey) : section.titleKey;
    const titleNorm = normalizeQuery(title);
    const titleMatches = tokens.every((tok) => titleNorm.includes(tok));
    const fields = section.fields.filter((field) => {
      if (titleMatches) return true;
      const label = resolveLabel ? resolveLabel(field.labelKey) : field.labelKey;
      const haystack = normalizeQuery(`${title} ${label} ${field.maskedValue}`);
      return tokens.every((tok) => haystack.includes(tok));
    });
    if (fields.length > 0) {
      totalMatches += fields.length;
      filtered.push({ ...section, fields });
    }
  }
  return {
    query: String(query ?? '').trim(),
    active: true,
    totalMatches,
    sections: filtered,
  };
}

export function formatSystemInfoField(field, { resolveLabel, includeSensitive = false } = {}) {
  const label = resolveLabel ? resolveLabel(field.labelKey) : field.labelKey;
  const val = includeSensitive && field.sensitive ? field.value : field.maskedValue;
  return `${label}: ${val}`;
}

export function formatSystemInfoSection(section, { resolveTitle, resolveLabel, includeSensitive = false } = {}) {
  const title = resolveTitle ? resolveTitle(section.titleKey) : section.titleKey;
  const lines = [`[${title}]`];
  for (const field of section.fields) {
    lines.push(formatSystemInfoField(field, { resolveLabel, includeSensitive }));
  }
  return lines.join('\n');
}

export function formatSystemInfoText(report, { resolveTitle, resolveLabel, includeSensitive = false } = {}) {
  const lines = [
    'FastMediaSorter for Web - System Information',
    `Generated: ${report?.generatedAt ?? ''}`,
    '',
  ];
  for (const section of report?.sections ?? []) {
    lines.push(formatSystemInfoSection(section, { resolveTitle, resolveLabel, includeSensitive }));
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

export function loadCollapsedSystemInfoSections(reader = readValue) {
  const saved = reader(COLLAPSED_KEY, []);
  if (!Array.isArray(saved)) return new Set();
  return new Set(saved.filter((id) => typeof id === 'string'));
}

export function saveCollapsedSystemInfoSections(collapsedSet, writer = writeValue) {
  const list = [...collapsedSet].filter((id) => typeof id === 'string').sort();
  writer(COLLAPSED_KEY, list);
  return list;
}
