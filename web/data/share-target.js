import { log } from './log.js';

// Inbound Web Share Target inbox reader (F122, SYSTEM-SHARING 0.2 rules 3 and 4).
// Reads payloads placed into Cache Storage by sw.js and deletes consumed keys immediately.

export const SHARE_INBOX_CACHE = 'fms-share-inbox-v1';
export const SHARE_INBOX_PREFIX = '/_share-inbox/';
export const SHARE_TTL_MS = 30 * 60 * 1000;

export function parseIncomingShareLocation(loc = globalThis.location) {
  const hash = String(loc?.hash ?? '');
  if (!hash.startsWith('#/local?')) return null;
  const params = new URLSearchParams(hash.slice('#/local?'.length));
  const error = params.get('share-error');
  if (error) return { kind: 'error', reason: error };
  const id = params.get('share');
  if (id) return { kind: 'inbox', id };
  const hasQueryFields = params.has('share-title') || params.has('share-text') || params.has('share-url');
  if (!hasQueryFields) return null;
  return {
    kind: 'query',
    title: params.get('share-title') ?? '',
    text: params.get('share-text') ?? '',
    url: params.get('share-url') ?? '',
  };
}

async function sweepExpiredEntries(cache, nowMs) {
  try {
    const keys = await cache.keys();
    const expiredIds = new Set();
    for (const req of keys) {
      const pathname = new URL(req.url).pathname;
      if (!pathname.startsWith(SHARE_INBOX_PREFIX) || !pathname.endsWith('/meta.json')) continue;
      const res = await cache.match(req);
      if (!res) continue;
      try {
        const meta = await res.json();
        if (typeof meta?.receivedAt !== 'number' || nowMs - meta.receivedAt > SHARE_TTL_MS) {
          const parts = pathname.slice(SHARE_INBOX_PREFIX.length).split('/');
          if (parts[0]) expiredIds.add(parts[0]);
        }
      } catch (error) {
        log.info(`share inbox metadata parse skipped (${error && error.name})`);
      }
    }
    if (expiredIds.size === 0) return;
    for (const req of keys) {
      const pathname = new URL(req.url).pathname;
      if (!pathname.startsWith(SHARE_INBOX_PREFIX)) continue;
      const id = pathname.slice(SHARE_INBOX_PREFIX.length).split('/')[0];
      if (expiredIds.has(id)) await cache.delete(req);
    }
  } catch (error) {
    log.info(`share inbox sweep skipped (${error && error.name})`);
  }
}

export async function consumeInboxShare(id, { cachesObj = globalThis.caches, now = () => Date.now() } = {}) {
  if (!id || !cachesObj || typeof cachesObj.open !== 'function') return null;
  const cleanId = encodeURIComponent(String(id));
  const itemPrefix = `${SHARE_INBOX_PREFIX}${cleanId}/`;
  let cache;
  try {
    cache = await cachesObj.open(SHARE_INBOX_CACHE);
  } catch (error) {
    log.warn(`share inbox open failed (${error && error.name})`);
    return null;
  }

  let payload = null;
  try {
    const metaReq = `${itemPrefix}meta.json`;
    const metaRes = await cache.match(metaReq);
    if (metaRes) {
      const meta = await metaRes.json();
      const files = [];
      const entries = Array.isArray(meta.files) ? meta.files : [];
      for (const item of entries) {
        const fileRes = await cache.match(`${itemPrefix}file-${item.index}`);
        if (!fileRes) continue;
        const blob = await fileRes.blob();
        const fileName = typeof item.name === 'string' ? item.name : `shared-${item.index}`;
        const fileType = typeof item.type === 'string' ? item.type : (blob.type || 'application/octet-stream');
        const reconstructed = typeof File === 'function'
          ? new File([blob], fileName, { type: fileType })
          : Object.assign(blob, { name: fileName });
        files.push(reconstructed);
      }
      payload = {
        title: String(meta.title ?? ''),
        text: String(meta.text ?? ''),
        url: String(meta.url ?? ''),
        files,
        rejected: Array.isArray(meta.rejected) ? meta.rejected : [],
        receivedAt: typeof meta.receivedAt === 'number' ? meta.receivedAt : now(),
      };
    }
  } catch (error) {
    log.warn(`share inbox read failed (${error && error.name})`);
  } finally {
    try {
      const keys = await cache.keys();
      for (const req of keys) {
        if (new URL(req.url).pathname.startsWith(itemPrefix)) {
          await cache.delete(req);
        }
      }
    } catch (error) {
      log.info(`share inbox cleanup failed (${error && error.name})`);
    }
    await sweepExpiredEntries(cache, now());
  }

  return payload;
}
