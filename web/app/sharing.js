import { validateEntryName } from '../data/local-move.js';
import { canSharePayload, probeWebShareSupport } from '../data/web-share.js';
import { classifyMediaUrl } from './media-url.js';

// Application rules for F121 ("Send to..") and F122 (Web Share Target review),
// governed by SYSTEM-SHARING 0.2 sections 2 (rules 1-6) and 4.

export const SHARE_LIMITS = Object.freeze({
  maxFiles: 50,
  maxTotalBytes: 256 * 1024 * 1024,
  maxTextChars: 16384,
  maxUrlChars: 4096,
});

export const MANIFEST_SHARE_ACCEPT = Object.freeze([
  'image/*',
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif', '.heic', '.heif', '.svg', '.jxl',
  'video/*',
  '.mp4', '.mkv', '.mov', '.webm', '.avi', '.wmv', '.m4v',
  'audio/*',
  '.mp3', '.m4a', '.flac', '.aac', '.ogg', '.opus', '.wav',
  'application/pdf', '.pdf',
  'application/epub+zip', '.epub',
  'text/plain', '.txt', '.md',
  'text/html', '.html', '.htm',
  'application/zip', '.zip', '.cbz',
  'application/x-7z-compressed', '.7z',
  'application/vnd.rar', '.rar', '.cbr',
]);

export const SHARE_ACCEPTED_MIME_PREFIXES = Object.freeze(['image/', 'video/', 'audio/']);

export const SHARE_ACCEPTED_MIME_TYPES = new Set([
  'application/pdf',
  'application/epub+zip',
  'text/plain',
  'text/markdown',
  'text/html',
  'application/zip',
  'application/x-zip-compressed',
  'application/x-7z-compressed',
  'application/vnd.rar',
  'application/x-rar-compressed',
  'application/vnd.comicbook+zip',
  'application/vnd.comicbook-rar',
]);

export const SHARE_ACCEPTED_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif', '.heic', '.heif', '.svg', '.jxl',
  '.mp4', '.mkv', '.mov', '.webm', '.avi', '.wmv', '.m4v',
  '.mp3', '.m4a', '.flac', '.aac', '.ogg', '.opus', '.wav',
  '.pdf', '.epub', '.txt', '.md', '.html', '.htm',
  '.zip', '.cbz', '.7z', '.rar', '.cbr',
]);

const PRINTABLE_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif', '.svg', '.jxl',
  '.txt', '.md', '.html', '.htm', '.pdf',
]);

function fileExtension(name) {
  const clean = String(name ?? '').trim();
  const dot = clean.lastIndexOf('.');
  return dot > 0 ? clean.slice(dot).toLowerCase() : '';
}

function normalizedMime(type) {
  return String(type ?? '').split(';')[0].trim().toLowerCase();
}

export function isAcceptedShareFile(file) {
  if (!file) return false;
  const mime = normalizedMime(file.type);
  const ext = fileExtension(file.name);
  if (ext && SHARE_ACCEPTED_EXTENSIONS.has(ext)) return true;
  if (mime && SHARE_ACCEPTED_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix))) {
    return ext === '' || SHARE_ACCEPTED_EXTENSIONS.has(ext);
  }
  if (mime && SHARE_ACCEPTED_MIME_TYPES.has(mime)) {
    return ext === '' || SHARE_ACCEPTED_EXTENSIONS.has(ext);
  }
  return false;
}

export function sanitizeShareFilename(rawName, fallbackIndex = 0) {
  if (typeof rawName !== 'string' || rawName.trim() === '') {
    return `shared-${fallbackIndex + 1}`;
  }
  return validateEntryName(rawName);
}

export function validateSharedUrl(rawUrl) {
  const text = String(rawUrl ?? '').trim();
  if (!text) return { ok: false, reason: 'empty', scheme: '', raw: '' };
  if (text.length > SHARE_LIMITS.maxUrlChars) {
    return { ok: false, reason: 'oversized', scheme: '', raw: text.slice(0, 120) };
  }
  const classified = classifyMediaUrl(text);
  if (!classified.ok) {
    return {
      ok: false,
      reason: classified.reason,
      scheme: classified.scheme || '',
      raw: text,
    };
  }
  return {
    ok: true,
    url: classified.url,
    displayName: classified.displayName,
    scheme: classified.scheme,
  };
}

function extractUrlCandidateFromText(text) {
  const match = /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/\S+|(?:javascript|data|vbscript|file|blob|content):[^\s]+)/u.exec(String(text ?? ''));
  return match ? match[1] : '';
}

export function normalizeIncomingShare({
  title = '',
  text = '',
  url = '',
  files = [],
  rejected = [],
} = {}) {
  const outRejected = Array.isArray(rejected) ? rejected.map((item) => ({ ...item })) : [];

  let cleanTitle = String(title ?? '').trim();
  if (cleanTitle.length > SHARE_LIMITS.maxTextChars) {
    outRejected.push({ kind: 'title', reason: 'oversized', value: cleanTitle.slice(0, 80) });
    cleanTitle = cleanTitle.slice(0, SHARE_LIMITS.maxTextChars);
  }

  let cleanText = String(text ?? '').trim();
  if (cleanText.length > SHARE_LIMITS.maxTextChars) {
    outRejected.push({ kind: 'text', reason: 'oversized', value: cleanText.slice(0, 80) });
    cleanText = cleanText.slice(0, SHARE_LIMITS.maxTextChars);
  }

  let link = null;
  const rawUrl = String(url ?? '').trim();
  if (rawUrl) {
    const verdict = validateSharedUrl(rawUrl);
    if (verdict.ok) {
      link = { url: verdict.url, displayName: verdict.displayName, scheme: verdict.scheme };
    } else {
      outRejected.push({
        kind: 'url',
        value: verdict.raw || rawUrl.slice(0, 120),
        reason: verdict.reason,
        scheme: verdict.scheme,
      });
    }
  } else if (cleanText) {
    const candidate = extractUrlCandidateFromText(cleanText);
    if (candidate) {
      const verdict = validateSharedUrl(candidate);
      if (verdict.ok) {
        link = { url: verdict.url, displayName: verdict.displayName, scheme: verdict.scheme };
      } else {
        outRejected.push({
          kind: 'url',
          value: candidate.slice(0, 120),
          reason: verdict.reason,
          scheme: verdict.scheme,
        });
      }
    }
  }

  const acceptedFiles = [];
  let totalBytes = 0;
  const list = Array.isArray(files) ? [...files] : [];
  for (let i = 0; i < list.length; i += 1) {
    const file = list[i];
    if (!file) continue;
    const safeName = sanitizeShareFilename(file.name, i);
    if (!safeName) {
      outRejected.push({ kind: 'file', name: String(file.name ?? ''), reason: 'invalid-name' });
      continue;
    }
    if (!isAcceptedShareFile(file)) {
      outRejected.push({ kind: 'file', name: safeName, reason: 'unsupported-type' });
      continue;
    }
    const size = typeof file.size === 'number' ? file.size : 0;
    if (acceptedFiles.length >= SHARE_LIMITS.maxFiles) {
      outRejected.push({ kind: 'file', name: safeName, reason: 'too-many-files' });
      continue;
    }
    if (totalBytes + size > SHARE_LIMITS.maxTotalBytes) {
      outRejected.push({ kind: 'file', name: safeName, reason: 'oversized' });
      continue;
    }
    totalBytes += size;
    acceptedFiles.push(file);
  }

  return Object.freeze({
    title: cleanTitle,
    text: cleanText,
    link,
    files: Object.freeze(acceptedFiles),
    rejected: Object.freeze(outRejected),
    totalBytes,
    hasAcceptedContent: acceptedFiles.length > 0 || Boolean(link) || Boolean(cleanTitle) || Boolean(cleanText),
    hasRejectedContent: outRejected.length > 0,
  });
}

function isPrintableFile(file) {
  if (!file) return false;
  const mime = normalizedMime(file.type);
  const ext = fileExtension(file.name);
  if (mime.startsWith('image/') || mime.startsWith('text/') || mime === 'application/pdf') return true;
  return PRINTABLE_EXTENSIONS.has(ext);
}

export function prepareOutboundPlan({
  files = [],
  remoteUrls = [],
  skippedNames = [],
  title = '',
  text = '',
  url = '',
} = {}, win = globalThis.window) {
  const cleanFiles = Array.isArray(files) ? files.filter(Boolean) : [];
  const cleanRemoteUrls = Array.isArray(remoteUrls) ? remoteUrls.filter((item) => item && item.url) : [];
  const cleanSkipped = Array.isArray(skippedNames) ? [...skippedNames] : [];
  const cleanTitle = String(title ?? '').trim();
  const cleanText = String(text ?? '').trim();
  const cleanUrl = String(url ?? '').trim();

  const totalBytes = cleanFiles.reduce((sum, file) => sum + (typeof file.size === 'number' ? file.size : 0), 0);
  const hasFiles = cleanFiles.length > 0;
  const singleRemoteUrl = !hasFiles && !cleanUrl && cleanRemoteUrls.length === 1 ? cleanRemoteUrls[0].url : cleanUrl;
  const multiRemoteUrls = !hasFiles && !cleanUrl && cleanRemoteUrls.length > 1
    ? cleanRemoteUrls.map((item) => `${item.name ? `${item.name}: ` : ''}${item.url}`).join('\n')
    : '';

  const mixed = (hasFiles && cleanRemoteUrls.length > 0) || cleanSkipped.length > 0;
  const omittedForShare = hasFiles ? cleanRemoteUrls.map((item) => item.name || item.url) : [];
  const allSkipped = [...cleanSkipped, ...omittedForShare];

  const sharePayload = {};
  if (hasFiles) {
    sharePayload.files = cleanFiles;
    sharePayload.title = cleanTitle || (cleanFiles.length === 1 ? cleanFiles[0].name : `${cleanFiles.length} files`);
  } else if (singleRemoteUrl) {
    sharePayload.url = singleRemoteUrl;
    if (cleanTitle) sharePayload.title = cleanTitle;
    if (cleanText) sharePayload.text = cleanText;
  } else if (multiRemoteUrls || cleanText) {
    sharePayload.text = multiRemoteUrls || cleanText;
    if (cleanTitle) sharePayload.title = cleanTitle;
  }

  const probe = probeWebShareSupport(win);
  const canCheck = canSharePayload(sharePayload, win);
  let webShareReason = null;
  if (!canCheck.allowed) {
    if (canCheck.reason === 'no-file-share' || canCheck.reason === 'payload-unsupported-files' || canCheck.reason === 'no-share-api') {
      webShareReason = probe.reason || canCheck.reason;
    } else {
      webShareReason = canCheck.reason;
    }
  }

  const copyValue = singleRemoteUrl || multiRemoteUrls || cleanText || '';
  let printAvailable = false;
  let printReason = null;
  if (typeof win?.print !== 'function') {
    printReason = 'no-print';
  } else if (!hasFiles) {
    printReason = 'no-printable-file';
  } else if (cleanFiles.length > 1) {
    printReason = 'multiple-files';
  } else if (!isPrintableFile(cleanFiles[0])) {
    printReason = 'unprintable-type';
  } else {
    printAvailable = true;
  }

  const kind = hasFiles
    ? (cleanFiles.length === 1 ? 'single-file' : 'multi-file')
    : (singleRemoteUrl ? 'url' : 'text');

  return Object.freeze({
    kind,
    files: Object.freeze(cleanFiles),
    remoteUrls: Object.freeze(cleanRemoteUrls),
    skippedNames: Object.freeze(allSkipped),
    mixed,
    totalBytes,
    title: cleanTitle,
    text: cleanText,
    url: singleRemoteUrl,
    sharePayload,
    webShare: Object.freeze({
      available: canCheck.allowed,
      reason: webShareReason,
    }),
    download: Object.freeze({
      available: hasFiles,
      mode: !hasFiles ? 'none' : (cleanFiles.length === 1 ? 'single' : 'zip'),
    }),
    copy: Object.freeze({
      available: Boolean(copyValue),
      value: copyValue,
    }),
    print: Object.freeze({
      available: printAvailable,
      reason: printReason,
    }),
  });
}

export function describeShareTargetCapability(support) {
  if (!support) {
    return Object.freeze({ statusKey: 'not-installed', supported: false, showInstallHint: false });
  }
  if (!support.supported) {
    return Object.freeze({
      statusKey: support.reason || 'unsupported',
      supported: false,
      showInstallHint: false,
    });
  }
  if (!support.installed) {
    return Object.freeze({
      statusKey: 'not-installed',
      supported: true,
      showInstallHint: true,
    });
  }
  return Object.freeze({
    statusKey: 'installed',
    supported: true,
    showInstallHint: false,
  });
}
