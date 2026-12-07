import { log } from './log.js';

// STREAM-PLAYBACK 0.1 section 2.1 (F099): bounded ICY metadata parser, chunk-boundary demuxer
// separating pure audio bytes from in-band metadata, and CORS-aware ICY fetch probe.

export const MAX_ICY_METAINT = 1048576;
export const MAX_ICY_TITLE_LEN = 256;

export function parseIcyMetaint(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!/^\d+$/u.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_ICY_METAINT) return null;
  return value;
}

function decodeIcyBytes(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('latin1').decode(bytes);
  }
}

function sanitizePlainTitle(raw) {
  const cleaned = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.slice(0, MAX_ICY_TITLE_LEN);
}

// Extracts StreamTitle='...'; as bounded plain text (never markup or links).
export function parseIcyMetadataBlock(bytes) {
  if (!bytes || bytes.byteLength === 0) return null;
  const text = decodeIcyBytes(bytes);
  const marker = /StreamTitle\s*=\s*(['"])/iu.exec(text);
  if (!marker) return null;
  const quote = marker[1];
  const start = marker.index + marker[0].length;
  const endToken = `${quote};`;
  let end = text.indexOf(endToken, start);
  if (end < 0) end = text.lastIndexOf(quote);
  if (end < start) return null;
  return sanitizePlainTitle(text.slice(start, end));
}

export function createIcyDemuxer({
  metaint,
  onAudio = () => {},
  onTitle = () => {},
  onMalformed = () => {},
} = {}) {
  const interval = parseIcyMetaint(metaint);
  if (!interval) {
    throw new Error('invalid-icy-metaint');
  }
  let state = 'audio';
  let audioRemaining = interval;
  let metaNeeded = 0;
  let metaPos = 0;
  let metaBuf = null;
  let lastTitle = undefined;
  let failed = false;

  function emitAudio(slice) {
    if (slice.byteLength > 0) onAudio(slice);
  }

  return Object.freeze({
    push(chunk) {
      if (failed || !chunk || chunk.byteLength === 0) return;
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      let offset = 0;
      while (offset < bytes.byteLength) {
        if (state === 'audio') {
          const take = Math.min(audioRemaining, bytes.byteLength - offset);
          emitAudio(bytes.subarray(offset, offset + take));
          offset += take;
          audioRemaining -= take;
          if (audioRemaining === 0) state = 'meta-len';
          continue;
        }
        if (state === 'meta-len') {
          const units = bytes[offset];
          offset += 1;
          if (units === 0) {
            state = 'audio';
            audioRemaining = interval;
            continue;
          }
          metaNeeded = units * 16;
          if (metaNeeded > 4080) {
            failed = true;
            onMalformed('icy-block-oversize');
            return;
          }
          metaBuf = new Uint8Array(metaNeeded);
          metaPos = 0;
          state = 'meta-body';
          continue;
        }
        if (state === 'meta-body') {
          const take = Math.min(metaNeeded - metaPos, bytes.byteLength - offset);
          metaBuf.set(bytes.subarray(offset, offset + take), metaPos);
          offset += take;
          metaPos += take;
          if (metaPos === metaNeeded) {
            const parsed = parseIcyMetadataBlock(metaBuf);
            metaBuf = null;
            if (parsed !== lastTitle) {
              lastTitle = parsed;
              onTitle(parsed);
            }
            state = 'audio';
            audioRemaining = interval;
          }
        }
      }
    },

    end() {
      if (state === 'meta-body' && metaPos < metaNeeded) {
        onMalformed('icy-truncated-block');
      }
    },
  });
}

export async function openIcyRadioFetch({
  url,
  fetchImpl = globalThis.fetch,
  signal,
  pageProtocol = globalThis.location?.protocol || 'https:',
} = {}) {
  const cleanUrl = String(url ?? '').trim();
  if (!/^https?:\/\/[^/?#]+/iu.test(cleanUrl)) {
    return { ok: false, reason: 'invalid-url', status: 0 };
  }
  if (pageProtocol === 'https:' && /^http:\/\//iu.test(cleanUrl)) {
    return { ok: false, reason: 'mixed-content', status: 0 };
  }
  let response;
  try {
    response = await fetchImpl(cleanUrl, {
      mode: 'cors',
      credentials: 'omit',
      headers: { 'Icy-MetaData': '1' },
      signal,
    });
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') {
      return { ok: false, reason: 'aborted', status: 0 };
    }
    log.info(`icy fetch blocked or failed (${error && error.name})`);
    return { ok: false, reason: 'cors-or-network', status: 0 };
  }
  if (pageProtocol === 'https:' && response.url && /^http:\/\//iu.test(response.url)) {
    await response.body?.cancel?.().catch((err) => log.info(`icy cancel (${err && err.name})`));
    return { ok: false, reason: 'mixed-content', status: response.status };
  }
  if (response.status === 429 || response.status >= 500) {
    await response.body?.cancel?.().catch((err) => log.info(`icy cancel (${err && err.name})`));
    return { ok: false, reason: 'http-transient', status: response.status };
  }
  if (!response.ok) {
    await response.body?.cancel?.().catch((err) => log.info(`icy cancel (${err && err.name})`));
    return { ok: false, reason: 'http-terminal', status: response.status };
  }
  const metaint = parseIcyMetaint(response.headers?.get?.('icy-metaint'));
  if (!metaint || !response.body || typeof response.body.getReader !== 'function') {
    await response.body?.cancel?.().catch((err) => log.info(`icy cancel (${err && err.name})`));
    return {
      ok: false,
      reason: 'no-metaint',
      status: response.status,
      contentType: response.headers?.get?.('content-type') || '',
    };
  }
  return {
    ok: true,
    status: response.status,
    metaint,
    contentType: response.headers?.get?.('content-type') || '',
    reader: response.body.getReader(),
  };
}
