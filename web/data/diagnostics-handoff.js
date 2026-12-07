import { saveBytes } from './file-download.js';
import { log } from './log.js';

// Browser handoff primitives for diagnostic reports, system info, usage stats, and feedback.
// Zero background network calls: every handoff runs only from explicit user action.

export const SUPPORT_EMAIL = 'sza@ukr.net';
const MAX_MAILTO_BODY_CHARS = 1600;

export function canShareFiles(nav = globalThis.navigator) {
  if (typeof nav?.share !== 'function' || typeof nav?.canShare !== 'function') return false;
  try {
    const probe = typeof File === 'function'
      ? new File(['probe'], 'probe.txt', { type: 'text/plain' })
      : { name: 'probe.txt', type: 'text/plain', size: 5 };
    return Boolean(nav.canShare({ files: [probe] }));
  } catch (error) {
    log.info(`file share capability check failed (${error && error.name})`);
    return false;
  }
}

export function canShareTextPayload(nav = globalThis.navigator) {
  if (typeof nav?.share !== 'function') return false;
  if (typeof nav?.canShare === 'function') {
    try {
      return Boolean(nav.canShare({ text: 'FastMediaSorter for Web' }));
    } catch (error) {
      log.info(`text share capability check failed (${error && error.name})`);
      return false;
    }
  }
  return true;
}

export async function shareFilesHandoff({ files = [], title = '', text = '', nav = globalThis.navigator } = {}) {
  if (!Array.isArray(files) || files.length === 0) return { ok: false, unsupported: true };
  if (typeof nav?.share !== 'function' || typeof nav?.canShare !== 'function') {
    return { ok: false, unsupported: true };
  }
  try {
    if (!nav.canShare({ files })) return { ok: false, unsupported: true };
    const payload = { files };
    if (title) payload.title = title;
    if (text) payload.text = text;
    await nav.share(payload);
    return { ok: true, mode: 'share' };
  } catch (error) {
    if (error && error.name === 'AbortError') return { ok: false, cancelled: true };
    log.info(`file share handoff failed (${error && error.name})`);
    return { ok: false, error: error?.name || 'Error' };
  }
}

export async function shareTextHandoff({ title = '', text = '', nav = globalThis.navigator } = {}) {
  if (typeof nav?.share !== 'function') return { ok: false, unsupported: true };
  try {
    const payload = { text };
    if (title) payload.title = title;
    await nav.share(payload);
    return { ok: true, mode: 'share' };
  } catch (error) {
    if (error && error.name === 'AbortError') return { ok: false, cancelled: true };
    log.info(`text share handoff failed (${error && error.name})`);
    return { ok: false, error: error?.name || 'Error' };
  }
}

export function buildMailtoUrl({ to = SUPPORT_EMAIL, subject = '', body = '' } = {}) {
  const safeBody = String(body ?? '').slice(0, MAX_MAILTO_BODY_CHARS);
  const params = [];
  if (subject) params.push(`subject=${encodeURIComponent(String(subject))}`);
  if (safeBody) params.push(`body=${encodeURIComponent(safeBody)}`);
  return `mailto:${to}${params.length ? `?${params.join('&')}` : ''}`;
}

export function openMailto(url, doc = globalThis.document) {
  if (!doc?.createElement || !doc?.body) return false;
  const link = doc.createElement('a');
  link.href = url;
  link.hidden = true;
  doc.body.append(link);
  link.click();
  link.remove();
  return true;
}

export async function copyTextToClipboard(text, nav = globalThis.navigator) {
  if (typeof nav?.clipboard?.writeText !== 'function') {
    return { ok: false, unsupported: true, refused: false };
  }
  try {
    await nav.clipboard.writeText(String(text ?? ''));
    return { ok: true, unsupported: false, refused: false };
  } catch (error) {
    log.info(`clipboard write refused (${error && error.name})`);
    return { ok: false, unsupported: false, refused: true, error: error?.name || 'Error' };
  }
}

function extensionForImageMime(mime) {
  const lower = String(mime ?? '').toLowerCase();
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg';
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('gif')) return 'gif';
  return 'png';
}

export async function readClipboardImage(nav = globalThis.navigator, now = () => new Date()) {
  if (typeof nav?.clipboard?.read !== 'function') {
    return { ok: false, reason: 'unsupported' };
  }
  try {
    const items = await nav.clipboard.read();
    for (const item of items) {
      const imageType = (item.types ?? []).find((t) => t.startsWith('image/'));
      if (!imageType) continue;
      const blob = await item.getType(imageType);
      const ext = extensionForImageMime(imageType);
      const stamp = now().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const name = `pasted-image-${stamp}.${ext}`;
      const file = typeof File === 'function'
        ? new File([blob], name, { type: imageType })
        : Object.assign(blob, { name });
      return { ok: true, file };
    }
    return { ok: false, reason: 'no-image' };
  } catch (error) {
    log.info(`clipboard image read failed (${error && error.name})`);
    if (error && (error.name === 'NotAllowedError' || error.name === 'SecurityError')) {
      return { ok: false, reason: 'permission-denied' };
    }
    return { ok: false, reason: 'failed' };
  }
}

export async function saveTextReport(
  filename,
  text,
  { mime = 'text/plain;charset=utf-8', win = globalThis.window } = {},
) {
  if (typeof win?.showSaveFilePicker === 'function') {
    try {
      const handle = await win.showSaveFilePicker({
        suggestedName: filename,
        types: [{ description: 'Text report', accept: { 'text/plain': ['.txt'] } }],
      });
      const writable = await handle.createWritable();
      await writable.write(text);
      await writable.close();
      return { ok: true, mode: 'picker', name: handle.name || filename };
    } catch (error) {
      if (error && error.name === 'AbortError') return { ok: false, cancelled: true };
      log.info(`text report save picker fell back (${error && error.name})`);
    }
  }
  const bytes = new TextEncoder().encode(String(text ?? ''));
  saveBytes(filename, bytes, mime);
  return { ok: true, mode: 'download', name: filename };
}
