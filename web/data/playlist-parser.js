import { log } from './log.js';
import { classifyStreamMediaKind, isLaunchableStreamUrl } from './streams-catalog.js';

// USER-PLAYLIST 0.15 parser & exporter: Extended M3U8 (#EXTINF group-title/tvg-id, entry-scoped
// #EXTVLCOPT:http-user-agent/http-referrer with validation), #EXT-X- line-start HLS manifest refusal,
// .sza-playlist.json refusal (JsonCarrierUnread), 32 MiB ceiling, media-stream response header
// refusal, exact section 11 raw-component duplicate key derivation, and privacy-by-default export.

export const MAX_PLAYLIST_BYTES = 33554432;
export const MAX_USER_AGENT_LENGTH = 1024;
export const MAX_REFERRER_LENGTH = 2048;

const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/u;

const DEFAULT_PORTS = Object.freeze({ http: '80', https: '443', rtsp: '554' });
const PLAYLIST_CONTENT_TYPES = new Set([
  'audio/x-mpegurl',
  'audio/mpegurl',
  'audio/x-scpls',
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
]);
const RAW_URL_RE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)(\/[^?#]*)?(\?[^#]*)?(#.*)?$/;

function splitAuthority(authority) {
  const atIdx = authority.lastIndexOf('@');
  const userinfo = atIdx >= 0 ? authority.slice(0, atIdx + 1) : '';
  const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
  if (hostPort.startsWith('[')) {
    const closeIdx = hostPort.indexOf(']');
    if (closeIdx < 0) return { userinfo, host: hostPort.toLowerCase(), port: '' };
    const host = hostPort.slice(0, closeIdx + 1).toLowerCase();
    const rest = hostPort.slice(closeIdx + 1);
    const port = rest.startsWith(':') ? rest.slice(1) : '';
    return { userinfo, host, port };
  }
  const colonIdx = hostPort.lastIndexOf(':');
  if (colonIdx >= 0) {
    const maybePort = hostPort.slice(colonIdx + 1);
    if (/^\d*$/u.test(maybePort)) {
      return {
        userinfo,
        host: hostPort.slice(0, colonIdx).toLowerCase(),
        port: maybePort,
      };
    }
  }
  return { userinfo, host: hostPort.toLowerCase(), port: '' };
}

// USER-PLAYLIST 0.14 section 11: fold only scheme + host case, elide default ports (80/443/554),
// normalize empty/slash root for HTTP/HTTPS, and keep userinfo, path case, trailing non-root slash,
// percent escapes, query and fragment verbatim.
export function normalizeDuplicateKey(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  const match = RAW_URL_RE.exec(trimmed);
  if (!match) return trimmed;
  const scheme = match[1].toLowerCase();
  const authority = match[2];
  if (!authority) return trimmed;
  const { userinfo, host, port } = splitAuthority(authority);
  if (!host) return trimmed;
  const normalizedPort = port && port !== DEFAULT_PORTS[scheme] ? `:${port}` : '';
  let path = match[3] ?? '';
  if ((scheme === 'http' || scheme === 'https') && (path === '' || path === '/')) {
    path = '/';
  }
  const query = match[4] ?? '';
  const fragment = match[5] ?? '';
  return `${scheme}://${userinfo}${host}${normalizedPort}${path}${query}${fragment}`;
}

export function isMediaStreamResponse(headers) {
  if (!headers) return false;
  let contentType = '';
  const entries = typeof headers.entries === 'function'
    ? [...headers.entries()]
    : Object.entries(headers);
  for (const [rawName, rawVal] of entries) {
    const name = String(rawName).toLowerCase();
    if (name.startsWith('icy-')) return true;
    if (name === 'content-type') contentType = String(rawVal ?? '');
  }
  const mime = contentType.split(';')[0].trim().toLowerCase();
  if (!mime) return false;
  if ((mime.startsWith('audio/') || mime.startsWith('video/')) && !PLAYLIST_CONTENT_TYPES.has(mime)) {
    return true;
  }
  return false;
}

function parseExtInfAttributes(attrText) {
  const attrs = {};
  const attrRe = /([A-Za-z0-9_-]+)="([^"]*)"/gu;
  let match;
  while ((match = attrRe.exec(attrText)) !== null) {
    attrs[match[1].toLowerCase()] = match[2];
  }
  return attrs;
}

export function sanitizePlaylistHeaderValue(rawValue, maxLength) {
  const trimmed = String(rawValue ?? '').replace(/^ +| +$/gu, '');
  if (!trimmed || /^\s+$/u.test(trimmed)) return { ok: false, value: null };
  if (trimmed.length > maxLength) return { ok: false, value: null };
  if (ASCII_CONTROL_RE.test(trimmed)) return { ok: false, value: null };
  return { ok: true, value: trimmed };
}

function sanitizeExtInfAttribute(value) {
  return String(value ?? '').replace(/[\r\n]+/gu, ' ').replace(/"/gu, '').trim();
}

// USER-PLAYLIST 0.15 sections 8.2 & 12.1: title is the trimmed text after the first unquoted comma.
export function parseExtInfTitle(line) {
  const rest = line.replace(/^#EXTINF:\s*/iu, '');
  let inQuotes = false;
  let splitAt = -1;
  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ',' && !inQuotes) {
      splitAt = i;
      break;
    }
  }
  const metaPart = splitAt >= 0 ? rest.slice(0, splitAt) : rest;
  const title = splitAt >= 0 ? rest.slice(splitAt + 1).trim() : '';
  const attrs = parseExtInfAttributes(metaPart);
  return {
    title,
    tvgName: (attrs['tvg-name'] ?? '').trim(),
    tvgId: (attrs['tvg-id'] ?? '').trim(),
    groupTitle: (attrs['group-title'] ?? '').trim(),
  };
}

function hostFallbackTitle(rawUrl) {
  const match = RAW_URL_RE.exec(rawUrl);
  if (!match) return rawUrl;
  const { host } = splitAuthority(match[2]);
  return host.replace(/^\[|\]$/gu, '') || rawUrl;
}

export function parseUserPlaylist({ text = '', bytes = null, filename = '' } = {}) {
  const cleanName = String(filename ?? '').trim().toLowerCase();
  if (cleanName.endsWith('.sza-playlist.json')) {
    return { status: 'JsonCarrierUnread', entries: [], skipped: 0, invalid: 0, ignoredHeaders: 0 };
  }
  if (bytes && bytes.byteLength > MAX_PLAYLIST_BYTES) {
    return { status: 'TooLarge', entries: [], skipped: 0, invalid: 0, ignoredHeaders: 0 };
  }
  const sourceText = typeof text === 'string' && text.length > 0
    ? text
    : (bytes ? new TextDecoder('utf-8').decode(bytes) : '');
  if (!bytes && new TextEncoder().encode(sourceText).byteLength > MAX_PLAYLIST_BYTES) {
    return { status: 'TooLarge', entries: [], skipped: 0, invalid: 0, ignoredHeaders: 0 };
  }
  const cleanText = sourceText.charCodeAt(0) === 0xfeff ? sourceText.slice(1) : sourceText;
  const lines = cleanText.split(/\r?\n/u);

  for (const rawLine of lines) {
    if (rawLine.trim().startsWith('#EXT-X-')) {
      return { status: 'HlsManifest', entries: [], skipped: 0, invalid: 0, ignoredHeaders: 0 };
    }
  }

  const entries = [];
  const seenKeys = new Set();
  let skipped = 0;
  let invalid = 0;
  let ignoredHeaders = 0;
  let pendingInfo = null;
  let pendingHeaders = { httpUserAgent: null, httpReferrer: null };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      if (/^#EXTINF:/iu.test(line)) {
        pendingInfo = parseExtInfTitle(line);
      } else {
        const directiveLine = rawLine.replace(/^[ \t]+/gu, '');
        const uaMatch = /^#EXTVLCOPT:http-user-agent=(.*)$/iu.exec(directiveLine);
        if (uaMatch) {
          const checked = sanitizePlaylistHeaderValue(uaMatch[1], MAX_USER_AGENT_LENGTH);
          if (checked.ok) pendingHeaders.httpUserAgent = checked.value;
          else ignoredHeaders += 1;
        } else {
          const refMatch = /^#EXTVLCOPT:http-referrer=(.*)$/iu.exec(directiveLine);
          if (refMatch) {
            const checked = sanitizePlaylistHeaderValue(refMatch[1], MAX_REFERRER_LENGTH);
            if (checked.ok) pendingHeaders.httpReferrer = checked.value;
            else ignoredHeaders += 1;
          }
        }
      }
      continue;
    }
    const info = pendingInfo;
    const headers = pendingHeaders;
    pendingInfo = null;
    pendingHeaders = { httpUserAgent: null, httpReferrer: null };
    if (!isLaunchableStreamUrl(line)) {
      invalid += 1;
      continue;
    }
    const duplicateKey = normalizeDuplicateKey(line);
    if (seenKeys.has(duplicateKey)) {
      skipped += 1;
      continue;
    }
    seenKeys.add(duplicateKey);
    const title = (info?.title || info?.tvgName || '').trim() || hostFallbackTitle(line);
    entries.push({
      url: line,
      duplicateKey,
      title,
      mediaKind: classifyStreamMediaKind(line, ''),
      category: info?.groupTitle || null,
      tvgId: info?.tvgId || null,
      httpUserAgent: headers.httpUserAgent,
      httpReferrer: headers.httpReferrer,
    });
  }

  return { status: 'Ok', entries, skipped, invalid, ignoredHeaders };
}

export function exportExtendedM3u8(channels, { includeCustomHeaders = false } = {}) {
  const lines = ['#EXTM3U'];
  for (const ch of channels ?? []) {
    if (!ch || !ch.url) continue;
    const flatTitle = String(ch.title ?? ch.url).replace(/[\r\n]+/gu, ' ').trim() || ch.url;
    const flatTvgId = sanitizeExtInfAttribute(ch.tvgId);
    const flatGroup = sanitizeExtInfAttribute(ch.category);
    let attrs = '';
    if (flatTvgId) attrs += ` tvg-id="${flatTvgId}"`;
    if (flatGroup) attrs += ` group-title="${flatGroup}"`;
    lines.push(`#EXTINF:-1${attrs},${flatTitle}`);
    if (includeCustomHeaders) {
      const ua = sanitizePlaylistHeaderValue(ch.httpUserAgent, MAX_USER_AGENT_LENGTH);
      if (ua.ok) lines.push(`#EXTVLCOPT:http-user-agent=${ua.value}`);
      const ref = sanitizePlaylistHeaderValue(ch.httpReferrer, MAX_REFERRER_LENGTH);
      if (ref.ok) lines.push(`#EXTVLCOPT:http-referrer=${ref.value}`);
    }
    lines.push(ch.url);
  }
  return `${lines.join('\n')}\n`;
}

export async function fetchPlaylistUrl({
  url,
  fetchImpl = globalThis.fetch,
  signal,
  pageProtocol = globalThis.location?.protocol || 'https:',
} = {}) {
  const trimmed = String(url ?? '').trim();
  if (!/^https?:\/\/[^/?#]+/iu.test(trimmed)) {
    return { status: 'InvalidUrl', entries: [], skipped: 0, invalid: 0 };
  }
  if (pageProtocol === 'https:' && /^http:\/\//iu.test(trimmed)) {
    return { status: 'MixedContent', entries: [], skipped: 0, invalid: 0 };
  }
  let response;
  try {
    response = await fetchImpl(trimmed, {
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      signal,
    });
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') {
      return { status: 'Aborted', entries: [], skipped: 0, invalid: 0 };
    }
    log.warn(`playlist fetch failed (${error && error.name})`);
    return { status: 'NetworkError', entries: [], skipped: 0, invalid: 0 };
  }
  if (pageProtocol === 'https:' && response.url && /^http:\/\//iu.test(response.url)) {
    return { status: 'MixedContent', entries: [], skipped: 0, invalid: 0 };
  }
  if (!response.ok) {
    return { status: 'HttpError', httpStatus: response.status, entries: [], skipped: 0, invalid: 0 };
  }
  if (isMediaStreamResponse(response.headers)) {
    await response.body?.cancel?.().catch((err) => log.info(`playlist cancel (${err && err.name})`));
    return { status: 'MediaStreamRefused', entries: [], skipped: 0, invalid: 0 };
  }

  const contentLength = Number(response.headers?.get?.('content-length') ?? 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_PLAYLIST_BYTES) {
    await response.body?.cancel?.().catch((err) => log.info(`playlist cancel (${err && err.name})`));
    return { status: 'TooLarge', entries: [], skipped: 0, invalid: 0 };
  }

  let bytes;
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_PLAYLIST_BYTES) {
          await reader.cancel().catch((err) => log.info(`playlist reader cancel (${err && err.name})`));
          return { status: 'TooLarge', entries: [], skipped: 0, invalid: 0 };
        }
        chunks.push(value);
      }
    } catch (error) {
      log.warn(`playlist stream read failed (${error && error.name})`);
      return { status: 'NetworkError', entries: [], skipped: 0, invalid: 0 };
    }
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } else {
    bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_PLAYLIST_BYTES) {
      return { status: 'TooLarge', entries: [], skipped: 0, invalid: 0 };
    }
  }

  const pathPart = trimmed.split('#')[0].split('?')[0];
  return parseUserPlaylist({ bytes, filename: pathPart });
}
