import { log } from './log.js';

// Shared HTTPS transport, error classification, Retry-After backoff, and 1x silent auth refresh
// for cloud storage providers (CLOUD-SOURCES 0.1 rules 2, 5, 6).
// Never logs or embeds Authorization headers, bearer tokens, auth codes, verifiers, or uploadUrl strings.

export class CloudError extends Error {
  constructor({ kind = 'network', status = 0, retryAfterMs = 0, provider = '', safeMessage = '' } = {}) {
    super(safeMessage || `${provider || 'cloud'} ${kind}${status ? ` (${status})` : ''}`);
    this.name = 'CloudError';
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.provider = provider;
    this.safeMessage = safeMessage;
  }
}

export function assertHttpsUrl(url, provider = '') {
  const value = String(url ?? '');
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new CloudError({ kind: 'invalid-url', provider, safeMessage: 'Invalid cloud endpoint URL.' });
  }
  if (parsed.protocol !== 'https:') {
    throw new CloudError({ kind: 'insecure-url', provider, safeMessage: 'Cloud endpoint requires HTTPS.' });
  }
  return parsed.toString();
}

export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (!headerValue) return 0;
  const raw = String(headerValue).trim();
  if (!raw) return 0;
  if (/^\d+$/.test(raw)) {
    return Math.max(0, Number(raw) * 1000);
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return 0;
}

function defaultSleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function readErrorHint(bodyText) {
  if (!bodyText || typeof bodyText !== 'string') return '';
  try {
    const parsed = JSON.parse(bodyText);
    const code = parsed?.error?.code
      || parsed?.error?.status
      || parsed?.error?.['.tag']
      || parsed?.error_summary
      || (typeof parsed?.error === 'string' ? parsed.error : '');
    const reason = parsed?.error?.errors?.[0]?.reason || '';
    return `${code} ${reason}`.trim().toLowerCase();
  } catch {
    return '';
  }
}

export function classifyHttpFailure({ status, bodyText = '', retryAfterMs = 0, provider = '' }) {
  const hint = readErrorHint(bodyText);
  if (status === 401) {
    return new CloudError({ kind: 'auth-expired', status, provider, safeMessage: 'Authorization expired.' });
  }
  if (status === 507 || hint.includes('insufficient_space') || hint.includes('quota') || hint.includes('storagequotaexceeded')) {
    return new CloudError({ kind: 'quota', status: status || 507, provider, safeMessage: 'Cloud storage quota exceeded.' });
  }
  if (status === 403) {
    return new CloudError({ kind: 'forbidden', status, provider, safeMessage: 'Access denied or scope blocked.' });
  }
  if (status === 404 || (status === 409 && hint.includes('not_found'))) {
    return new CloudError({ kind: 'not-found', status, provider, safeMessage: 'Cloud item or folder not found.' });
  }
  if (status === 409) {
    return new CloudError({ kind: 'conflict', status, provider, safeMessage: 'Destination file conflict.' });
  }
  if (status === 429) {
    return new CloudError({ kind: 'rate-limited', status, retryAfterMs, provider, safeMessage: 'Provider rate limit reached.' });
  }
  if (status >= 500 && status <= 599) {
    return new CloudError({ kind: 'server', status, retryAfterMs, provider, safeMessage: `Provider service error (${status}).` });
  }
  return new CloudError({ kind: 'request-failed', status, provider, safeMessage: `Cloud request failed (${status}).` });
}

function isRetryableKind(kind) {
  return kind === 'rate-limited' || kind === 'server' || kind === 'network';
}

export async function fetchWithAuthAndRetry({
  url,
  options = {},
  buildOptions = null,
  provider = '',
  getAuthHeader = null,
  refreshAuth = null,
  fetchFn = globalThis.fetch,
  sleep = defaultSleep,
  signal = null,
  maxRetries = 3,
  baseDelayMs = 250,
  stripAuthHeader = false,
  acceptedStatuses = null,
  nowFn = () => Date.now(),
}) {
  const safeUrl = assertHttpsUrl(url, provider);
  let refreshed = false;
  let attempt = 0;

  while (true) {
    if (signal?.aborted) {
      throw new CloudError({ kind: 'cancelled', provider, safeMessage: 'Transfer cancelled.' });
    }
    const baseOpts = buildOptions ? buildOptions() : options;
    const headers = new Headers(baseOpts.headers || {});
    if (stripAuthHeader) {
      headers.delete('Authorization');
      headers.delete('authorization');
    } else if (getAuthHeader) {
      const authValue = await getAuthHeader();
      if (authValue) headers.set('Authorization', authValue);
    }

    let response;
    try {
      response = await fetchFn(safeUrl, { ...baseOpts, headers, signal });
    } catch (error) {
      if (error && error.name === 'AbortError') {
        throw new CloudError({ kind: 'cancelled', provider, safeMessage: 'Transfer cancelled.' });
      }
      if (attempt < maxRetries) {
        const delayMs = baseDelayMs * (2 ** attempt);
        attempt += 1;
        log.info(`${provider || 'cloud'} transport retry ${attempt}/${maxRetries}`);
        await sleep(delayMs, signal);
        continue;
      }
      throw new CloudError({ kind: 'network', provider, safeMessage: 'Network request failed.' });
    }

    if (response.ok || (acceptedStatuses && acceptedStatuses.includes(response.status))) return response;

    const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('Retry-After'), nowFn());
    let bodyText = '';
    try {
      bodyText = await response.text();
    } catch (readError) {
      log.info(`${provider || 'cloud'} error body read skipped (${readError && readError.name})`);
    }
    const classified = classifyHttpFailure({ status: response.status, bodyText, retryAfterMs, provider });

    if (classified.kind === 'auth-expired' && !stripAuthHeader && refreshAuth && !refreshed) {
      refreshed = true;
      let refreshResult = null;
      try {
        refreshResult = await refreshAuth();
      } catch (refreshError) {
        if (refreshError instanceof CloudError) throw refreshError;
        throw new CloudError({ kind: 'reauth-required', status: 401, provider, safeMessage: 'Re-authentication required.' });
      }
      if (refreshResult && refreshResult.ok) continue;
      throw new CloudError({ kind: 'reauth-required', status: 401, provider, safeMessage: 'Re-authentication required.' });
    }

    if (classified.kind === 'auth-expired') {
      throw new CloudError({ kind: 'reauth-required', status: 401, provider, safeMessage: 'Re-authentication required.' });
    }

    if (isRetryableKind(classified.kind) && attempt < maxRetries) {
      const delayMs = classified.retryAfterMs > 0 ? classified.retryAfterMs : baseDelayMs * (2 ** attempt);
      attempt += 1;
      log.info(`${provider || 'cloud'} HTTP ${classified.status} retry ${attempt}/${maxRetries}`);
      await sleep(delayMs, signal);
      continue;
    }

    throw classified;
  }
}
