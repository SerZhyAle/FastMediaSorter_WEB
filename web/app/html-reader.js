import { extractPlainTextFromHtml } from './epub-reader.js';
import { log } from '../data/log.js';

// Isolated HTML document viewer (F155, MEDIA-VIEWER 1.2 rule 8.8): renders inside a sandboxed
// iframe with scripts disabled and strict CSP, restricts local links and subresources to the
// granted folder, tracks Back/Forward history, search, presentation mode, and explicit external links.

const SANDBOX_CSP = "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline' data: blob:; font-src data: blob:;";

export function classifyHtmlHref(href) {
  const raw = String(href ?? '').trim();
  if (!raw) return { kind: 'blocked', target: '' };
  if (raw.startsWith('#')) return { kind: 'anchor', target: raw.slice(1) };
  if (/^(javascript|vbscript|file):/iu.test(raw) || /^data:\s*text\/html/iu.test(raw)) {
    return { kind: 'blocked', target: raw };
  }
  if (/^(https?:|mailto:|\/\/)/iu.test(raw)) {
    return { kind: 'external', target: raw.startsWith('//') ? `https:${raw}` : raw };
  }
  if (/^data:/iu.test(raw) || /^blob:/iu.test(raw)) {
    return { kind: 'inline', target: raw };
  }
  return { kind: 'local', target: raw };
}

export function resolveSafeLocalPath(baseDirSegments = [], href = '') {
  const clean = String(href ?? '').split('#')[0].split('?')[0].trim();
  if (!clean) return null;
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch (error) {
    log.info(`HTML href decode failed (${error && error.name})`);
  }
  if (/^[a-zA-Z]:/u.test(decoded) || decoded.startsWith('\\') || decoded.startsWith('/')) {
    return null;
  }
  const stack = [...baseDirSegments];
  for (const segment of decoded.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(segment);
    }
  }
  return stack;
}

export function extractLocalResourceRefs(html, baseDirSegments = []) {
  const refs = [];
  const seen = new Set();
  const pattern = /<(?:img|source|link)\b[^>]*(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)')/giu;
  let match;
  while ((match = pattern.exec(String(html || ''))) !== null) {
    const raw = match[1] ?? match[2] ?? '';
    const info = classifyHtmlHref(raw);
    if (info.kind !== 'local') continue;
    const segments = resolveSafeLocalPath(baseDirSegments, info.target);
    if (!segments) continue;
    const key = segments.join('/');
    if (!seen.has(key)) {
      seen.add(key);
      refs.push({ raw, key, segments });
    }
  }
  return refs;
}

export function sanitizeHtmlForSandbox(html, {
  baseDirSegments = [],
  resourceMap = new Map(),
} = {}) {
  const missingResources = [];
  const externalLinks = [];
  let text = String(html ?? '');

  text = text
    .replace(/<script\b[\s\S]*?<\/script>/giu, '')
    .replace(/<script\b[^>]*\/?>/giu, '')
    .replace(/<(iframe|object|embed|base)\b[\s\S]*?<\/\1>/giu, '')
    .replace(/<(iframe|object|embed|base)\b[^>]*\/?>/giu, '')
    .replace(/<meta\b[^>]*http-equiv\s*=\s*(?:"refresh"|'refresh'|refresh)[^>]*\/?>/giu, '')
    .replace(/<meta\b[^>]*http-equiv\s*=\s*(?:"Content-Security-Policy"|'Content-Security-Policy')[^>]*\/?>/giu, '')
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu, '');

  text = text.replace(/\b(src|href)\s*=\s*(?:"([^"]*)"|'([^']*)')/giu, (full, attr, dq, sq) => {
    const val = dq ?? sq ?? '';
    const info = classifyHtmlHref(val);
    if (info.kind === 'blocked') return `${attr}=""`;
    if (info.kind === 'anchor' || info.kind === 'inline') return `${attr}="${val.replace(/"/gu, '&quot;')}"`;
    if (info.kind === 'external') {
      if (attr.toLowerCase() === 'href') {
        externalLinks.push(info.target);
        return `data-fms-external="${info.target.replace(/"/gu, '&quot;')}" href="#fms-external"`;
      }
      return `${attr}=""`;
    }
    const segments = resolveSafeLocalPath(baseDirSegments, info.target);
    if (!segments) return `${attr}=""`;
    const key = segments.join('/');
    if (attr.toLowerCase() === 'src' || full.toLowerCase().includes('.css')) {
      const resolvedUrl = resourceMap.get(key);
      if (resolvedUrl) return `${attr}="${resolvedUrl}"`;
      missingResources.push(key);
      return `${attr}=""`;
    }
    return `data-fms-local="${key.replace(/"/gu, '&quot;')}" href="#fms-local"`;
  });

  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">`;
  if (/<head\b[^>]*>/iu.test(text)) {
    text = text.replace(/<head\b([^>]*)>/iu, `<head$1>${cspMeta}`);
  } else {
    text = `<!DOCTYPE html><html><head><meta charset="utf-8">${cspMeta}</head><body>${text}</body></html>`;
  }

  return {
    safeHtml: text,
    plainText: extractPlainTextFromHtml(text),
    missingResources,
    externalLinks,
  };
}

export async function createHtmlReader({
  fileName = 'index.html',
  initialHtml = '',
  basePath = [],
  hasFolderGrant = false,
  resolveLocalFile = null,
} = {}) {
  const createdUrls = [];
  const history = [];
  let historyIndex = -1;
  let presentationMode = false;
  let matches = [];
  let matchIndex = -1;
  let folderGranted = Boolean(hasFolderGrant);
  let resolver = resolveLocalFile;

  async function buildEntry(segments, rawHtml) {
    const dirSegments = segments.slice(0, -1);
    const refs = extractLocalResourceRefs(rawHtml, dirSegments);
    const resourceMap = new Map();
    if (folderGranted && typeof resolver === 'function') {
      for (const ref of refs) {
        try {
          const loaded = await resolver(ref.segments);
          if (loaded?.blob && typeof globalThis.URL?.createObjectURL === 'function') {
            const url = URL.createObjectURL(loaded.blob);
            createdUrls.push(url);
            resourceMap.set(ref.key, url);
          } else if (loaded?.url) {
            resourceMap.set(ref.key, loaded.url);
          }
        } catch (error) {
          log.info(`HTML local resource unreadable: ${ref.key} (${error && error.name})`);
        }
      }
    }
    const sanitized = sanitizeHtmlForSandbox(rawHtml, { baseDirSegments: dirSegments, resourceMap });
    const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(rawHtml);
    return {
      pathSegments: segments,
      fileName: segments[segments.length - 1] || fileName,
      title: titleMatch ? titleMatch[1].trim() : (segments[segments.length - 1] || fileName),
      rawHtml,
      ...sanitized,
    };
  }

  const initialSegments = [...basePath, fileName];
  history.push(await buildEntry(initialSegments, initialHtml));
  historyIndex = 0;

  function current() {
    return history[historyIndex] ?? null;
  }

  return {
    get current() { return current(); },
    get canBack() { return historyIndex > 0; },
    get canForward() { return historyIndex >= 0 && historyIndex < history.length - 1; },
    get hasFolderGrant() { return folderGranted; },
    get presentationMode() { return presentationMode; },
    set presentationMode(next) { presentationMode = Boolean(next); },
    get matches() { return matches; },
    get matchIndex() { return matchIndex; },

    async openLocal(href) {
      const entry = current();
      if (!entry) return { ok: false, reason: 'no-entry' };
      const info = classifyHtmlHref(href);
      if (info.kind === 'external') return { ok: false, kind: 'external', url: info.target };
      if (info.kind !== 'local') return { ok: false, reason: info.kind };
      const targetSegments = resolveSafeLocalPath(entry.pathSegments.slice(0, -1), info.target);
      if (!targetSegments) return { ok: false, reason: 'outside-grant' };
      if (!folderGranted || typeof resolver !== 'function') {
        return { ok: false, reason: 'no-grant', path: targetSegments.join('/') };
      }
      try {
        const loaded = await resolver(targetSegments);
        if (!loaded || typeof loaded.text !== 'string') {
          return { ok: false, reason: 'not-found' };
        }
        const nextEntry = await buildEntry(targetSegments, loaded.text);
        history.splice(historyIndex + 1);
        history.push(nextEntry);
        historyIndex = history.length - 1;
        matches = [];
        matchIndex = -1;
        return { ok: true, entry: nextEntry };
      } catch (error) {
        log.warn(`HTML navigation failed (${error && error.name})`);
        return { ok: false, reason: 'read-failed' };
      }
    },

    back() {
      if (historyIndex <= 0) return null;
      historyIndex -= 1;
      matches = [];
      matchIndex = -1;
      return current();
    },

    forward() {
      if (historyIndex >= history.length - 1) return null;
      historyIndex += 1;
      matches = [];
      matchIndex = -1;
      return current();
    },

    async grantFolder(nextResolver) {
      if (typeof nextResolver === 'function') resolver = nextResolver;
      folderGranted = typeof resolver === 'function';
      if (!folderGranted || !current()) return current();
      const refreshed = await buildEntry(current().pathSegments, current().rawHtml);
      history[historyIndex] = refreshed;
      return refreshed;
    },

    search(query) {
      const needle = String(query ?? '').trim().toLowerCase();
      matches = [];
      matchIndex = -1;
      const text = current()?.plainText ?? '';
      if (!needle || !text) return matches;
      const lower = text.toLowerCase();
      let from = 0;
      while (from < lower.length) {
        const hit = lower.indexOf(needle, from);
        if (hit < 0) break;
        const start = Math.max(0, hit - 24);
        const end = Math.min(text.length, hit + needle.length + 24);
        matches.push({ offset: hit, snippet: text.slice(start, end) });
        from = hit + Math.max(1, needle.length);
      }
      if (matches.length > 0) matchIndex = 0;
      return matches;
    },

    nextMatch() {
      if (matches.length === 0) return null;
      matchIndex = (matchIndex + 1) % matches.length;
      return matches[matchIndex];
    },

    prevMatch() {
      if (matches.length === 0) return null;
      matchIndex = (matchIndex - 1 + matches.length) % matches.length;
      return matches[matchIndex];
    },

    dispose() {
      for (const url of createdUrls) {
        URL.revokeObjectURL(url);
      }
      createdUrls.length = 0;
    },
  };
}
