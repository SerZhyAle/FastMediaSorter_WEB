import { saveBytes } from './file-download.js';
import { ensureWritable, existsEntry, findFreeName, validateEntryName } from './local-move.js';
import { log } from './log.js';

// Outbound browser sharing primitives (F121, SYSTEM-SHARING 0.2 rules 1, 2, 5) plus local
// destination save helpers for incoming shares (F122, rule 4 non-overwrite guard).

export function probeWebShareSupport(win = globalThis.window) {
  const nav = win?.navigator;
  const secureContext = win?.isSecureContext !== false;
  const shareApi = typeof nav?.share === 'function';
  const canShareApi = typeof nav?.canShare === 'function';
  const agent = String(nav?.userAgent ?? '');
  const isFirefox = /(Firefox|FxiOS)\//u.test(agent);
  const isAndroid = /Android/u.test(agent);

  if (!secureContext) {
    return Object.freeze({
      secureContext: false,
      shareApi,
      canShareApi,
      textSupported: false,
      fileSupported: false,
      reason: 'insecure-context',
    });
  }
  if (!shareApi) {
    return Object.freeze({
      secureContext: true,
      shareApi: false,
      canShareApi,
      textSupported: false,
      fileSupported: false,
      reason: isFirefox && !isAndroid ? 'firefox-desktop' : 'no-share-api',
    });
  }

  let textSupported = true;
  if (canShareApi) {
    try {
      textSupported = Boolean(nav.canShare({ text: 'FastMediaSorter for Web' }));
    } catch (error) {
      log.info(`text share capability check failed (${error && error.name})`);
      textSupported = false;
    }
  }

  let fileSupported = false;
  let fileReason = null;
  if (!canShareApi) {
    fileReason = isFirefox && isAndroid ? 'firefox-android-no-files' : 'no-file-share';
  } else {
    try {
      const probe = typeof File === 'function'
        ? new File(['probe'], 'probe.txt', { type: 'text/plain' })
        : { name: 'probe.txt', type: 'text/plain', size: 5 };
      fileSupported = Boolean(nav.canShare({ files: [probe] }));
      if (!fileSupported) {
        fileReason = isFirefox && isAndroid ? 'firefox-android-no-files' : 'no-file-share';
      }
    } catch (error) {
      log.info(`file share capability check failed (${error && error.name})`);
      fileSupported = false;
      fileReason = isFirefox && isAndroid ? 'firefox-android-no-files' : 'no-file-share';
    }
  }

  return Object.freeze({
    secureContext: true,
    shareApi: true,
    canShareApi,
    textSupported,
    fileSupported,
    reason: fileSupported ? null : fileReason,
  });
}

function buildCleanSharePayload(payload) {
  const clean = {};
  if (Array.isArray(payload?.files) && payload.files.length > 0) clean.files = payload.files;
  if (typeof payload?.title === 'string' && payload.title.trim()) clean.title = payload.title.trim();
  if (typeof payload?.text === 'string' && payload.text.trim()) clean.text = payload.text.trim();
  if (typeof payload?.url === 'string' && payload.url.trim()) clean.url = payload.url.trim();
  return clean;
}

export function canSharePayload(payload, win = globalThis.window) {
  const nav = win?.navigator;
  if (win?.isSecureContext === false) return { allowed: false, reason: 'insecure-context' };
  if (typeof nav?.share !== 'function') return { allowed: false, reason: 'no-share-api' };
  const clean = buildCleanSharePayload(payload);
  if (Object.keys(clean).length === 0) return { allowed: false, reason: 'empty-payload' };

  const hasFiles = Array.isArray(clean.files) && clean.files.length > 0;
  if (hasFiles && typeof nav.canShare !== 'function') {
    return { allowed: false, reason: 'no-file-share' };
  }
  if (typeof nav.canShare === 'function') {
    try {
      if (!nav.canShare(clean)) {
        return { allowed: false, reason: hasFiles ? 'payload-unsupported-files' : 'payload-unsupported' };
      }
    } catch (error) {
      log.info(`web share payload check failed (${error && error.name})`);
      return { allowed: false, reason: hasFiles ? 'payload-unsupported-files' : 'payload-unsupported' };
    }
  }
  return { allowed: true, reason: null, payload: clean };
}

export async function invokeWebShare(payload, win = globalThis.window) {
  const check = canSharePayload(payload, win);
  if (!check.allowed) {
    return { ok: false, outcome: 'unsupported', unsupported: true, reason: check.reason };
  }
  try {
    await win.navigator.share(check.payload);
    return { ok: true, outcome: 'handed-off' };
  } catch (error) {
    if (error && error.name === 'AbortError') {
      return { ok: false, outcome: 'cancelled', cancelled: true };
    }
    log.info(`web share rejected (${error && error.name})`);
    return { ok: false, outcome: 'rejected', reason: error?.name || 'Error' };
  }
}

export function canShareText(win = globalThis.window) {
  const nav = win?.navigator;
  if (win?.isSecureContext === false || typeof nav?.share !== 'function') return false;
  if (typeof nav.canShare === 'function') {
    try {
      return Boolean(nav.canShare({ text: 'FMSEXCH1:x=example.com:443' }));
    } catch (error) {
      log.info(`web share capability check failed (${error && error.name})`);
      return false;
    }
  }
  return true;
}

export async function shareText({ text, title }, win = globalThis.window) {
  const nav = win?.navigator;
  if (typeof nav?.share !== 'function') return { ok: false, unsupported: true };
  try {
    await nav.share({ title, text });
    return { ok: true };
  } catch (error) {
    if (error && error.name === 'AbortError') return { ok: false, cancelled: true };
    log.info(`web share refused (${error && error.name})`);
    return { ok: false };
  }
}

export async function shareFile(file, win = globalThis.window) {
  if (!file) return { ok: false };
  const nav = win?.navigator;
  if (typeof nav?.share === 'function' && typeof nav?.canShare === 'function') {
    try {
      if (nav.canShare({ files: [file] })) {
        await nav.share({ files: [file], title: file.name });
        return { ok: true, mode: 'share' };
      }
    } catch (error) {
      if (error && error.name === 'AbortError') return { ok: false, cancelled: true };
      log.info(`file web share fell back to download (${error && error.name})`);
    }
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  saveBytes(file.name, bytes, file.type || 'application/octet-stream');
  return { ok: true, mode: 'download' };
}

export function printCurrentDocument(win = globalThis.window) {
  if (typeof win?.print !== 'function') return { ok: false, reason: 'no-print' };
  try {
    win.print();
    return { ok: true };
  } catch (error) {
    log.info(`print invocation failed (${error && error.name})`);
    return { ok: false, reason: error?.name || 'Error' };
  }
}

export async function saveFilesToDirectory({ files = [], directory, conflictMode = 'ask' } = {}) {
  if (!directory || typeof directory.getFileHandle !== 'function') {
    return { ok: false, reason: 'no-directory', saved: [], skipped: [] };
  }
  const writableOk = await ensureWritable(directory);
  if (!writableOk) {
    return { ok: false, reason: 'permission-denied', saved: [], skipped: [] };
  }

  const normalized = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const safeName = validateEntryName(file?.name);
    if (!safeName) return { ok: false, reason: 'invalid-name', saved: [], skipped: [] };
    normalized.push({ file, safeName });
  }

  const existingNames = [];
  for (const item of normalized) {
    if (await existsEntry(directory, item.safeName)) {
      existingNames.push(item.safeName);
    }
  }
  if (existingNames.length > 0 && conflictMode === 'ask') {
    return { ok: false, conflict: true, existingNames, saved: [], skipped: [] };
  }

  const reserved = new Set();
  const saved = [];
  const skipped = [];
  for (const item of normalized) {
    let targetName = item.safeName;
    const exists = existingNames.includes(targetName) || reserved.has(targetName);
    if (exists) {
      if (conflictMode === 'skip') {
        skipped.push(targetName);
        continue;
      }
      if (conflictMode === 'rename') {
        const free = await findFreeName(targetName, (candidate) => existsEntry(directory, candidate), reserved);
        if (!free) return { ok: false, reason: 'no-free-name', saved, skipped };
        targetName = free;
      }
    }
    reserved.add(targetName);
    const targetHandle = await directory.getFileHandle(targetName, { create: true });
    const writable = await targetHandle.createWritable({ keepExistingData: false });
    try {
      const bytes = new Uint8Array(await item.file.arrayBuffer());
      await writable.write(bytes);
      await writable.close();
      saved.push(targetName);
    } catch (error) {
      await writable.abort().catch((abortError) => log.warn(`write abort failed (${abortError && abortError.name})`));
      throw error;
    }
  }

  return { ok: true, conflict: false, existingNames, saved, skipped };
}
