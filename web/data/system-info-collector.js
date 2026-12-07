import { canShareFiles, canShareTextPayload } from './diagnostics-handoff.js';
import { log } from './log.js';

// Bounded non-blocking collector for System Information (F148).
// Reads only safe browser-exposed properties and bounds async probes with explicit timeouts.
// Zero network requests, zero file/folder/account data.

const PROBE_TIMEOUT_MS = 1500;

export async function withTimeout(promise, ms = PROBE_TIMEOUT_MS, fallback = null) {
  let timer = null;
  try {
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true, value: fallback }), ms);
    });
    const result = await Promise.race([
      Promise.resolve(promise).then((value) => ({ timedOut: false, value })),
      timeout,
    ]);
    return result;
  } catch (error) {
    log.info(`system info probe failed (${error && error.name})`);
    return { timedOut: false, value: fallback };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function readWebGlRenderer(doc) {
  try {
    if (!doc?.createElement) return null;
    const canvas = doc.createElement('canvas');
    const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
    if (!gl) return null;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    if (ext) {
      const renderer = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
      if (typeof renderer === 'string' && renderer.trim()) return renderer.trim();
    }
    const base = gl.getParameter(gl.RENDERER);
    return typeof base === 'string' && base.trim() ? base.trim() : null;
  } catch (error) {
    log.info(`webgl probe unavailable (${error && error.name})`);
    return null;
  }
}

function readBrands(nav) {
  const list = nav?.userAgentData?.brands;
  if (!Array.isArray(list) || list.length === 0) return null;
  return list.map((entry) => `${entry.brand} ${entry.version}`).join('; ');
}

function matchFlag(win, query) {
  try {
    if (typeof win?.matchMedia !== 'function') return null;
    return Boolean(win.matchMedia(query)?.matches);
  } catch (error) {
    log.info(`matchMedia probe failed (${error && error.name})`);
    return null;
  }
}

export async function collectSystemInfoSnapshot({
  win = globalThis.window,
  doc = globalThis.document,
  build = null,
  probeTimeoutMs = PROBE_TIMEOUT_MS,
} = {}) {
  const nav = win?.navigator ?? {};
  const scr = win?.screen ?? {};

  const estimateProbe = typeof nav.storage?.estimate === 'function'
    ? withTimeout(nav.storage.estimate(), probeTimeoutMs, null)
    : Promise.resolve({ timedOut: false, value: null });
  const persistedProbe = typeof nav.storage?.persisted === 'function'
    ? withTimeout(nav.storage.persisted(), probeTimeoutMs, null)
    : Promise.resolve({ timedOut: false, value: null });

  const [estimateRes, persistedRes] = await Promise.all([estimateProbe, persistedProbe]);

  const languages = Array.isArray(nav.languages) && nav.languages.length > 0
    ? nav.languages.join(', ')
    : (nav.language || null);

  const originHost = win?.location?.host ? String(win.location.host) : null;

  return {
    app: {
      appName: 'FastMediaSorter for Web',
      buildStamp: build ?? null,
      edition: 'web',
      originHost,
    },
    browser: {
      userAgent: nav.userAgent ?? null,
      brands: readBrands(nav),
      platform: nav.userAgentData?.platform || nav.platform || null,
      languages,
      online: typeof nav.onLine === 'boolean' ? nav.onLine : null,
      secureContext: typeof win?.isSecureContext === 'boolean' ? win.isSecureContext : null,
      cookiesEnabled: typeof nav.cookieEnabled === 'boolean' ? nav.cookieEnabled : null,
      reducedMotion: matchFlag(win, '(prefers-reduced-motion: reduce)'),
      colorScheme: matchFlag(win, '(prefers-color-scheme: dark)') === true
        ? 'dark'
        : matchFlag(win, '(prefers-color-scheme: light)') === true
          ? 'light'
          : null,
    },
    display: {
      viewport: typeof win?.innerWidth === 'number' && typeof win?.innerHeight === 'number'
        ? `${win.innerWidth}x${win.innerHeight}`
        : null,
      screenSize: typeof scr.width === 'number' && typeof scr.height === 'number'
        ? `${scr.width}x${scr.height}`
        : null,
      colorDepth: typeof scr.colorDepth === 'number' ? `${scr.colorDepth}-bit` : null,
      devicePixelRatio: typeof win?.devicePixelRatio === 'number' ? String(win.devicePixelRatio) : null,
      pointerType: matchFlag(win, '(pointer: coarse)') ? 'coarse' : matchFlag(win, '(pointer: fine)') ? 'fine' : null,
      maxTouchPoints: typeof nav.maxTouchPoints === 'number' ? String(nav.maxTouchPoints) : null,
    },
    hardware: {
      hardwareConcurrency: typeof nav.hardwareConcurrency === 'number' ? String(nav.hardwareConcurrency) : null,
      deviceMemory: typeof nav.deviceMemory === 'number' ? `${nav.deviceMemory} GiB` : null,
      webglRenderer: readWebGlRenderer(doc),
      rawHardwareIds: null,
    },
    storage: {
      originUsageBytes: typeof estimateRes.value?.usage === 'number' ? estimateRes.value.usage : null,
      originQuotaBytes: typeof estimateRes.value?.quota === 'number' ? estimateRes.value.quota : null,
      storageTimedOut: Boolean(estimateRes.timedOut || persistedRes.timedOut),
      storagePersisted: typeof persistedRes.value === 'boolean' ? persistedRes.value : null,
      indexedDb: Boolean(win?.indexedDB),
      opfs: typeof nav.storage?.getDirectory === 'function',
      cacheApi: typeof win?.caches !== 'undefined',
    },
    capabilities: {
      directoryPicker: typeof win?.showDirectoryPicker === 'function',
      savePicker: typeof win?.showSaveFilePicker === 'function',
      webCrypto: Boolean(win?.crypto?.subtle),
      shareFiles: canShareFiles(nav),
      shareText: canShareTextPayload(nav),
      asyncClipboard: typeof nav.clipboard?.writeText === 'function',
      clipboardImageRead: typeof nav.clipboard?.read === 'function',
      mediaRecorder: typeof win?.MediaRecorder === 'function' && typeof nav.mediaDevices?.getUserMedia === 'function',
      wakeLock: 'wakeLock' in nav,
      fullScreen: typeof doc?.documentElement?.requestFullscreen === 'function',
      gamepad: typeof nav.getGamepads === 'function',
      keyboardLock: typeof nav.keyboard?.lock === 'function',
      serviceWorker: Boolean(nav.serviceWorker),
    },
  };
}
