import { log } from './log.js';

// This device's own clipboard, read and written inside a user action (DEVICE-EXCHANGE item CB, WEB-BINDING
// clipboard 1). Reading takes one PNG item as a picture, else its text; a refusal by the browser (the
// permission prompt declined, or no API) is reported so the page can offer its paste box instead.

function api(nav) {
  return nav?.clipboard ?? null;
}

// { ok: true, kind: 'text', text } | { ok: true, kind: 'image', blob } | { ok: false, reason }
// where reason is 'refused', 'several', 'unsupported' or 'unavailable'.
export async function readSystemClipboard(nav = globalThis.navigator) {
  const clipboard = api(nav);
  if (!clipboard) return { ok: false, reason: 'unavailable' };
  if (typeof clipboard.read === 'function') {
    try {
      const items = await clipboard.read();
      if (items.length > 1) return { ok: false, reason: 'several' };
      if (items.length === 0) return { ok: true, kind: 'text', text: '' };
      const [item] = items;
      if (item.types.includes('image/png')) return { ok: true, kind: 'image', blob: await item.getType('image/png') };
      if (item.types.includes('text/plain')) return { ok: true, kind: 'text', text: await (await item.getType('text/plain')).text() };
      return { ok: false, reason: 'unsupported' };
    } catch (error) {
      if (error && error.name === 'NotAllowedError') {
        log.info('clipboard read was not allowed');
        return { ok: false, reason: 'refused' };
      }
      log.info(`clipboard read() failed, trying readText() (${error && error.name})`);
    }
  }
  if (typeof clipboard.readText !== 'function') return { ok: false, reason: 'unavailable' };
  try {
    return { ok: true, kind: 'text', text: await clipboard.readText() };
  } catch (error) {
    log.info(`clipboard readText() was not allowed (${error && error.name})`);
    return { ok: false, reason: 'refused' };
  }
}

export async function writeSystemText(text, nav = globalThis.navigator) {
  const clipboard = api(nav);
  if (typeof clipboard?.writeText !== 'function') return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch (error) {
    log.info(`clipboard writeText() was refused (${error && error.name})`);
    return false;
  }
}

export async function writeSystemPng(blob, nav = globalThis.navigator, Item = globalThis.ClipboardItem) {
  const clipboard = api(nav);
  if (typeof clipboard?.write !== 'function' || typeof Item !== 'function') return false;
  try {
    await clipboard.write([new Item({ 'image/png': blob })]);
    return true;
  } catch (error) {
    log.info(`clipboard write() of a picture was refused (${error && error.name})`);
    return false;
  }
}

// Whether this engine can put a picture on the clipboard at all.
export function canWritePng(nav = globalThis.navigator, Item = globalThis.ClipboardItem) {
  return typeof api(nav)?.write === 'function' && typeof Item === 'function';
}
