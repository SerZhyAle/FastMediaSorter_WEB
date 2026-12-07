import { log } from '../log.js';

// The listen request of the relay (DEVICE-EXCHANGE 7.6): `GET /v2/b/<broadcastId>/stream` on this page's
// own origin (item FO), streamed. `credentials: 'omit'` keeps the browser's own login dialog away from a
// `401`; the pair of a protected broadcast travels only in the `Authorization` header, never in the URL
// (LIVE-BROADCAST item M). Neither the URL nor the header is ever logged: the id is a capability (item AF).

export function relayPath(broadcastId) {
  return `/v2/b/${encodeURIComponent(broadcastId)}/stream`;
}

function headersFor(authorization) {
  return authorization ? { Authorization: authorization } : {};
}

// { kind: 'answer', status, retryAfterSeconds, contentType, reader } or { kind: 'failed' } for a network
// failure, { kind: 'aborted' } when the signal stopped it. `reader` is set only for a 200 with a body.
export async function listen({ url, authorization = null, signal, fetchImpl = globalThis.fetch }) {
  let response;
  try {
    response = await fetchImpl(url, { method: 'GET', signal, cache: 'no-store', credentials: 'omit', redirect: 'error', headers: headersFor(authorization) });
  } catch (error) {
    if (error && error.name === 'AbortError') return { kind: 'aborted' };
    return { kind: 'failed', name: error && error.name };
  }
  const retry = Number.parseInt(response.headers.get('Retry-After') ?? '', 10);
  const contentType = (response.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
  const reader = response.ok && response.body ? response.body.getReader() : null;
  if (!reader && response.body) response.body.cancel().catch((error) => log.info(`relay answer body not cancelled (${error && error.name})`));
  return {
    kind: 'answer',
    status: response.status,
    retryAfterSeconds: Number.isFinite(retry) && retry >= 0 ? retry : null,
    contentType,
    reader,
  };
}

// LIVE-BROADCAST item S: the status code alone, the connection closed right after it, so a wait spends
// no listener slot. 0 when nothing answered.
export async function probe({ url, authorization = null, fetchImpl = globalThis.fetch }) {
  const controller = new AbortController();
  try {
    const response = await fetchImpl(url, { method: 'GET', signal: controller.signal, cache: 'no-store', credentials: 'omit', redirect: 'error', headers: headersFor(authorization) });
    return response.status;
  } catch (error) {
    log.info(`relay probe got no answer (${error && error.name})`);
    return 0;
  } finally {
    controller.abort();
  }
}
