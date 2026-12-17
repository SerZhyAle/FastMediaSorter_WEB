// Pure STREAM-BANK rule 16 / 06 section 5.4 (items AJ-AL) ownership, failure classification,
// and redacted failure-report builders.

export const OWNERSHIP_CATALOG = 'catalog';
export const OWNERSHIP_USER = 'user';
export const OWNERSHIP_UNKNOWN = 'unknown';

const KNOWN_FAILURE_CODES = new Set([
  'timeout',
  'mixed-content',
  'encrypted-stream',
  'dash-unsupported',
  'rtsp-unsupported',
  'hls-unsupported',
  'cors-or-network',
  'network-failed',
  'segment-fetch-failed',
  'reconnect-exhausted',
  'playback-failed',
  'decode-failed',
  'unsupported-codec',
  'empty-manifest',
  'mse-unavailable',
  'audio-unavailable',
  'video-element-missing',
  'stream-ended',
]);

export function resolveChannelOwnership(channel) {
  const origin = channel?.sourceOrigin;
  if (origin === 'CATALOG') return OWNERSHIP_CATALOG;
  if (origin === 'MANUAL' || origin === 'IMPORTED') return OWNERSHIP_USER;
  return OWNERSHIP_UNKNOWN;
}

export function resolveFailureActions({ ownership = OWNERSHIP_UNKNOWN, retryable = false } = {}) {
  const ownershipAction = ownership === OWNERSHIP_CATALOG
    ? 'hide'
    : (ownership === OWNERSHIP_USER ? 'delete' : 'none');
  return Object.freeze({
    retry: Boolean(retryable),
    copyReport: true,
    keep: true,
    ownershipAction,
  });
}

export function classifyFailureCode(rawReason) {
  const clean = typeof rawReason === 'string' ? rawReason.trim() : '';
  if (!clean) return null;
  if (KNOWN_FAILURE_CODES.has(clean)) return clean;
  if (/^http-[1-5]\d{2}$/u.test(clean)) return clean;
  return null;
}

export function failureMessageKey(rawReason) {
  const code = classifyFailureCode(rawReason);
  if (code === 'timeout') return 'streamsErrorTimeout';
  if (code === 'mixed-content') return 'streamsErrorMixedContent';
  if (code === 'encrypted-stream') return 'streamsErrorEncrypted';
  if (code === 'dash-unsupported') return 'streamsErrorDash';
  if (code === 'rtsp-unsupported') return 'streamsRtspUnsupported';
  if (code && code.startsWith('http-')) return 'streamsErrorServerRefused';
  if (code === 'cors-or-network' || code === 'network-failed' || code === 'segment-fetch-failed' || code === 'reconnect-exhausted') {
    return 'streamsErrorUnreachable';
  }
  if (code === 'hls-unsupported' || code === 'unsupported-codec' || code === 'empty-manifest' || code === 'mse-unavailable') {
    return 'streamsErrorUnsupportedFormat';
  }
  return 'streamsErrorPlaybackFailed';
}

export function classifyTransportCategory({ surface = 'inline-audio', url = '', route = 'none' } = {}) {
  const raw = String(url ?? '').trim();
  const schemeMatch = raw.match(/^(https?|rtsp):\/\//iu);
  const scheme = schemeMatch ? schemeMatch[1].toLowerCase() : '';
  if (scheme === 'rtsp') return 'rtsp';

  // Inspect only scheme + pathname suffix; never keep host, credentials, query, or fragment.
  const withoutHash = raw.split('#', 1)[0];
  const withoutQuery = withoutHash.split('?', 1)[0];
  const lowerPath = withoutQuery.toLowerCase();

  if (lowerPath.endsWith('.mpd')) return 'dash';
  if (route === 'mse') return 'hls-mse';
  if (route === 'native') return 'hls-native';
  if (lowerPath.endsWith('.m3u8')) return 'hls';
  if (surface === 'inline-audio') {
    if (scheme === 'https') return 'https-audio';
    if (scheme === 'http') return 'http-audio';
    return 'audio';
  }
  if (scheme === 'https') return 'https-progressive';
  if (scheme === 'http') return 'http-progressive';
  return 'unknown';
}

export function sanitizeProductVersion(version) {
  const clean = typeof version === 'string' ? version.trim() : '';
  if (!clean || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/u.test(clean)) return 'unavailable';
  return clean;
}

export function buildFailureReport({
  productVersion = 'unavailable',
  surface = 'inline-audio',
  url = '',
  route = 'none',
  errorReason = null,
} = {}) {
  const safeVersion = sanitizeProductVersion(productVersion);
  const safeSurface = surface === 'full-screen' ? 'full-screen' : 'inline-audio';
  const transport = classifyTransportCategory({ surface: safeSurface, url, route });
  const failureCode = classifyFailureCode(errorReason);
  const lines = [
    `product_version=${safeVersion}`,
    `surface=${safeSurface}`,
    `transport=${transport}`,
  ];
  if (failureCode) lines.push(`failure_code=${failureCode}`);
  return lines.join('\n');
}
