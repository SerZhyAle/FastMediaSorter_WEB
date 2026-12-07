// What this browser tells the page about itself, read once for the diagnostic report. Plain values
// only: every field is a fact the report's allowlist names (app/diagnostic-report.js). Nothing here
// reads a file, a folder, a destination, a stored value or an account. A fact the browser does not
// give is null, never a guess. Presence of an API is reported as presence: it proves nothing about
// what the API does when called.

const buildPattern = /^[A-Za-z0-9._+-]{1,64}$/;

// The build stamp is written into the served page at packaging (a `<meta name="fms-build">` tag);
// the page carries none until then.
export function buildStamp(doc) {
  const content = doc.querySelector('meta[name="fms-build"]')?.getAttribute('content')?.trim();
  return content && buildPattern.test(content) ? content : null;
}

// "<browser> (<system>)" from the user agent, for the device name this browser proposes to its
// account; the person may edit it. Proper nouns only, so the name reads the same in every language.
export function browserDeviceName(nav) {
  const agent = String(nav?.userAgent ?? '');
  const browser = [
    [/SamsungBrowser\//, 'Samsung Internet'],
    [/Edg(A|iOS)?\//, 'Edge'],
    [/(Firefox|FxiOS)\//, 'Firefox'],
    [/(Chrome|CriOS)\//, 'Chrome'],
    [/Safari\//, 'Safari'],
  ].find(([pattern]) => pattern.test(agent))?.[1] ?? 'Browser';
  const system = [
    [/iPhone|iPad|iPod/, 'iOS'],
    [/Android/, 'Android'],
    [/CrOS/, 'ChromeOS'],
    [/Windows/, 'Windows'],
    [/Macintosh|Mac OS X/, 'macOS'],
    [/Linux/, 'Linux'],
  ].find(([pattern]) => pattern.test(agent))?.[1];
  return system ? `${browser} (${system})` : browser;
}

// Manifest `shortcuts` support per BCD 8.1.11: Chrome 96/Android 84, Edge 96, Samsung Internet 14.0,
// Safari macOS 17.4+; Safari iOS and Firefox (desktop & Android) do not support manifest shortcuts.
export function clipboardShortcutSupport(win = globalThis.window) {
  const nav = win?.navigator;
  const agent = String(nav?.userAgent ?? '');
  const standalone = Boolean(
    (typeof win?.matchMedia === 'function' && win.matchMedia('(display-mode: standalone)')?.matches)
    || nav?.standalone === true,
  );
  if (/(Firefox|FxiOS)\//.test(agent)) {
    return Object.freeze({ supported: false, standalone, reason: 'firefox' });
  }
  if (/iPhone|iPad|iPod/.test(agent) && !/Chrome|CriOS|Edg|EdgA|EdgiOS|OPR|SamsungBrowser/.test(agent)) {
    return Object.freeze({ supported: false, standalone, reason: 'ios-safari' });
  }
  if (/Macintosh|Mac OS X/.test(agent) && /Safari\//.test(agent) && !/Chrome|Chromium|Edg|OPR/.test(agent)) {
    const match = /Version\/(\d+)\.(\d+)/.exec(agent);
    if (match) {
      const major = Number(match[1]);
      const minor = Number(match[2]);
      if (major < 17 || (major === 17 && minor < 4)) {
        return Object.freeze({ supported: false, standalone, reason: 'old-safari' });
      }
    }
  }
  return Object.freeze({ supported: true, standalone, reason: null });
}

// Manifest `file_handlers` support per BCD 8.1.11: Chrome/Edge desktop 102+, Android/Firefox/Safari false.
export function fileHandlingSupport(win = globalThis.window) {
  const nav = win?.navigator;
  const agent = String(nav?.userAgent ?? '');
  const hasLaunchQueue = typeof win?.launchQueue?.setConsumer === 'function';
  if (/(Firefox|FxiOS)\//.test(agent)) {
    return Object.freeze({ supported: false, hasLaunchQueue, reason: 'firefox' });
  }
  if (/Safari\//.test(agent) && !/Chrome|Chromium|CriOS|Edg|EdgA|EdgiOS|OPR|SamsungBrowser/.test(agent)) {
    return Object.freeze({ supported: false, hasLaunchQueue, reason: 'safari' });
  }
  if (/Android/.test(agent)) {
    return Object.freeze({ supported: false, hasLaunchQueue, reason: 'android' });
  }
  if (!hasLaunchQueue) {
    return Object.freeze({ supported: false, hasLaunchQueue: false, reason: 'no-launch-queue' });
  }
  return Object.freeze({ supported: true, hasLaunchQueue: true, reason: null });
}

// Manifest `share_target` support per BCD 8.1.11: Chrome 89/Android 76, Edge 89, Samsung 12.0;
// Firefox and Safari do not support Web Share Target, and browsers require an installed secure PWA.
export function shareTargetSupport(win = globalThis.window) {
  const nav = win?.navigator;
  const agent = String(nav?.userAgent ?? '');
  const installed = Boolean(
    (typeof win?.matchMedia === 'function' && win.matchMedia('(display-mode: standalone)')?.matches)
    || nav?.standalone === true,
  );
  if (win?.isSecureContext === false) {
    return Object.freeze({ supported: false, installed, reason: 'insecure-context' });
  }
  if (/(Firefox|FxiOS)\//u.test(agent)) {
    return Object.freeze({ supported: false, installed, reason: 'firefox' });
  }
  if (/Safari\//u.test(agent) && !/Chrome|Chromium|CriOS|Edg|EdgA|EdgiOS|OPR|SamsungBrowser/u.test(agent)) {
    return Object.freeze({ supported: false, installed, reason: 'safari' });
  }
  if (!installed) {
    return Object.freeze({ supported: true, installed: false, reason: 'not-installed' });
  }
  return Object.freeze({ supported: true, installed: true, reason: null });
}

async function storagePersisted(nav) {
  try {
    if (typeof nav.storage?.persisted !== 'function') return null;
    return await nav.storage.persisted();
  } catch {
    return null;
  }
}

function brands(nav) {
  const list = nav.userAgentData?.brands;
  if (!Array.isArray(list) || list.length === 0) return null;
  return list.map((entry) => `${entry.brand} ${entry.version}`).join('; ');
}

export async function readBrowserFacts(win = window) {
  const nav = win.navigator;
  const doc = win.document;
  return {
    userAgent: nav.userAgent ?? null,
    brands: brands(nav),
    platform: nav.userAgentData?.platform || nav.platform || null,
    languages: Array.isArray(nav.languages) ? [...nav.languages] : (nav.language ? [nav.language] : []),
    viewport: `${win.innerWidth}x${win.innerHeight}`,
    devicePixelRatio: win.devicePixelRatio ?? null,
    online: typeof nav.onLine === 'boolean' ? nav.onLine : null,
    secureContext: typeof win.isSecureContext === 'boolean' ? win.isSecureContext : null,
    storagePersisted: await storagePersisted(nav),
    apis: {
      directoryPicker: typeof win.showDirectoryPicker === 'function',
      indexedDb: Boolean(win.indexedDB),
      webCrypto: Boolean(win.crypto?.subtle),
      shareFiles: typeof nav.canShare === 'function',
      asyncClipboard: typeof nav.clipboard?.writeText === 'function',
      wakeLock: 'wakeLock' in nav,
      fullScreen: typeof doc.documentElement.requestFullscreen === 'function',
    },
    buildStamp: buildStamp(doc),
  };
}
