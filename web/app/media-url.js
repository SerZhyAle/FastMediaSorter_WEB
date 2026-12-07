// Open URL validation and classification (matrix row 78, F078; FMS_Win Main_Form.OpenUrl.vb).
// Never persists entered URLs (they may contain tokens or credentials).

export const nativeOnlySchemes = Object.freeze(['smb', 'sftp', 'ftp', 'nfs', 'rtsp', 'rtsps']);

export function classifyMediaUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) return { ok: false, reason: 'empty', scheme: '' };
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/u.exec(text);
  if (!schemeMatch) return { ok: false, reason: 'invalid', scheme: '' };
  const scheme = schemeMatch[1].toLowerCase();
  if (nativeOnlySchemes.includes(scheme)) {
    return { ok: false, reason: 'native-protocol', scheme };
  }
  if (scheme !== 'http' && scheme !== 'https') {
    return { ok: false, reason: 'unsupported-scheme', scheme };
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return { ok: false, reason: 'invalid', scheme };
  }
  if (!parsed.hostname) return { ok: false, reason: 'invalid', scheme };
  const leaf = parsed.pathname.split('/').filter(Boolean).pop() || parsed.hostname;
  let displayName = leaf;
  try {
    displayName = decodeURIComponent(leaf);
  } catch {
    displayName = leaf;
  }
  return { ok: true, url: parsed.href, displayName, scheme };
}
