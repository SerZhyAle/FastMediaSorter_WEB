import { barcodePrefix, maxFileBytes, readDescriptorFile, readDescriptorText, readLink } from '../data/broadcast/descriptor-codec.js';
import { canPlay } from '../data/broadcast/media-sink.js';
import { groupKeyLength } from '../data/broadcast/relay-records.js';
import { fromBase64Url } from '../data/e2e/bytes.js';
import { log } from '../data/log.js';
import { createQrReader } from '../data/qr-decoder.js';
import { authorityOf, readBroadcast } from './broadcast-endpoint.js';

// Broadcasts brought in from outside the directory (feature matrix row 24; LIVE-BROADCAST section 4, items
// S and AB; DEVICE-EXCHANGE item FO): a link, the barcode text, a `.fmsbcast` file, plain JSON or a barcode
// in a camera frame. The outward descriptor carries its group key in the RELAY endpoint's `seal.key`; only
// a sealed relay of the server this page is connected to plays, and a descriptor of another deployment stays
// listed with its reason. The list lives in memory only: no password is kept, nothing is stored. Nothing
// here logs a broadcast id, a URL, a key or a password.

export const importReasons = Object.freeze([
  'not-a-broadcast', 'too-large', 'unreadable', 'format-unsupported', 'no-relay', 'unsealed', 'other-server', 'mode',
  'no-key', 'expired', 'not-connected', 'server-no-e2e', 'cannot-play', 'no-barcode-detector', 'no-code', 'scan-failed',
]);
const relayPathPattern = /^\/v2\/b\/([^/]+)\/stream$/;
const linkSchemes = Object.freeze(['intent://', 'fmsbcast://']);
const maxTitle = 128;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// The RELAY endpoints of a descriptor with the broadcastId their path names, in descriptor order.
function relaysOf(descriptor) {
  const endpoints = Array.isArray(descriptor.endpoints) ? descriptor.endpoints : [descriptor];
  const found = [];
  for (const endpoint of endpoints) {
    if (!isPlainObject(endpoint) || typeof endpoint.url !== 'string') continue;
    if (typeof endpoint.transport !== 'string' || endpoint.transport.toUpperCase() !== 'RELAY') continue;
    let url;
    try {
      url = new URL(endpoint.url);
    } catch (error) {
      if (error instanceof TypeError) continue;
      throw error;
    }
    const match = relayPathPattern.exec(url.pathname);
    if (url.protocol !== 'https:' || !match) continue;
    let broadcastId;
    try {
      broadcastId = decodeURIComponent(match[1]);
    } catch (error) {
      if (error instanceof URIError) continue;
      throw error;
    }
    found.push(Object.freeze({ endpoint, broadcastId, authority: `${url.hostname.toLowerCase()}:${url.port || 443}` }));
  }
  return found;
}

function isLink(text) {
  const head = text.slice(0, 16).toLowerCase();
  return linkSchemes.some((scheme) => head.startsWith(scheme));
}

// player: createBroadcastSession (playRecord). account: the control object of account-session.js (welcome()).
// pageHost: location.host. scope: where BarcodeDetector and MediaSource are looked up.
export function createBroadcastImport({
  player,
  account,
  pageHost = '',
  scope = globalThis,
  qrReader = null,
  localDecoder = undefined,
  canPlayKind = (kind) => canPlay(kind, scope),
  now = () => Date.now(),
  onChange = () => {},
}) {
  const state = { entries: [], last: null };
  // entry id -> { entry, record, groupKeys }; groupKeys is null for an entry listed only (another server).
  const kept = new Map();
  const reader = qrReader ?? createQrReader({ scope, ...(localDecoder !== undefined ? { loadDecoder: localDecoder } : {}) });

  function publish() {
    state.entries = [...kept.values()].map((item) => item.entry);
    onChange(state);
  }

  function settle(result) {
    state.last = Object.freeze({ ok: result.ok, reason: result.ok ? null : result.reason, entryId: result.entry?.id ?? null });
    publish();
    return result;
  }

  function serverOf() {
    const publicEndpoint = account.welcome()?.publicEndpoint ?? '';
    return { publicEndpoint, own: new Set([authorityOf(publicEndpoint), authorityOf(pageHost)].filter(Boolean)) };
  }

  function expired(pendingUntil) {
    return Boolean(pendingUntil) && !(Date.parse(pendingUntil) > now());
  }

  function admit(read, via) {
    if (!read.ok) return settle({ ok: false, reason: read.reason === 'too-large' ? 'too-large' : 'not-a-broadcast' });
    const descriptor = read.descriptor;
    const { publicEndpoint, own } = serverOf();
    const relays = relaysOf(descriptor);
    const chosen = relays.find((item) => own.has(item.authority)) ?? relays[0] ?? null;
    const mode = typeof descriptor.mode === 'string' ? descriptor.mode : '';
    const title = typeof descriptor.title === 'string' ? descriptor.title.trim().slice(0, maxTitle) : '';
    const record = Object.freeze({ broadcastId: chosen ? chosen.broadcastId : '', mode, descriptor, ...(title ? { title } : {}) });
    const endpoint = readBroadcast({ record, publicEndpoint, pageHost });
    if (!endpoint.ok && endpoint.reason !== 'other-server') return settle({ ok: false, reason: endpoint.reason });
    let groupKeys = null;
    if (endpoint.ok) {
      const sealed = relays.find((item) => item.broadcastId === record.broadcastId && own.has(item.authority)
        && isPlainObject(item.endpoint.seal) && item.endpoint.seal.v === 1);
      const key = typeof sealed?.endpoint.seal.key === 'string' ? fromBase64Url(sealed.endpoint.seal.key) : null;
      if (!key || key.length !== groupKeyLength) return settle({ ok: false, reason: 'no-key' });
      if (expired(endpoint.pendingUntil)) return settle({ ok: false, reason: 'expired' });
      groupKeys = Object.freeze([key]);
    }
    const reason = endpoint.ok ? null : endpoint.reason;
    const entry = Object.freeze({
      id: record.broadcastId,
      title: typeof descriptor.title === 'string' ? descriptor.title.trim().slice(0, maxTitle) : '',
      mode: endpoint.ok ? endpoint.mode : mode,
      kind: endpoint.ok ? endpoint.kind : null,
      server: chosen.authority,
      protected: isPlainObject(descriptor.auth),
      pendingUntil: endpoint.ok ? endpoint.pendingUntil : null,
      via,
      reason,
    });
    // A second import of one broadcast replaces the first.
    kept.delete(entry.id);
    kept.set(entry.id, { entry, record, groupKeys });
    log.info(`broadcast imported (${via}${reason ? `, ${reason}` : ''})`);
    return settle(reason ? { ok: false, reason, entry } : { ok: true, entry });
  }

  // A link of the three forms, FMSBCAST1 text or plain JSON (LIVE-BROADCAST 11 section 4).
  async function importText(text, via = null) {
    if (typeof text !== 'string') return settle({ ok: false, reason: 'not-a-broadcast' });
    const trimmed = text.trim();
    if (isLink(trimmed)) return admit(await readLink(trimmed), via ?? 'link');
    return admit(await readDescriptorText(trimmed), via ?? (trimmed.startsWith(barcodePrefix) ? 'barcode' : 'text'));
  }

  // A `.fmsbcast` file: its content decides, at most 64 KiB is read.
  async function importFile(file) {
    if (!file || typeof file.arrayBuffer !== 'function') return settle({ ok: false, reason: 'not-a-broadcast' });
    if (Number(file.size) > maxFileBytes) return settle({ ok: false, reason: 'too-large' });
    let bytes;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch (error) {
      log.info(`broadcast file not read (${error && error.name})`);
      return settle({ ok: false, reason: 'unreadable' });
    }
    return admit(await readDescriptorFile(bytes), 'file');
  }

  async function scanSupport() {
    const support = await reader.support();
    return { available: support.available, reason: support.reason };
  }

  function pickBroadcastCandidate(values) {
    const list = Array.isArray(values) ? values.filter((value) => typeof value === 'string') : [];
    if (list.length === 0) return null;
    return list.find((value) => {
      const trimmed = value.trim();
      return trimmed.startsWith(barcodePrefix) || isLink(trimmed) || trimmed.startsWith('{');
    }) ?? list[0];
  }

  // Validates scanned QR payloads without disturbing state.last when a camera sees an unrelated code.
  async function scanValues(values) {
    const candidate = pickBroadcastCandidate(values);
    if (!candidate) return { ok: false, reason: 'no-code' };
    const trimmed = candidate.trim();
    const parsed = isLink(trimmed) ? await readLink(trimmed) : await readDescriptorText(trimmed);
    if (!parsed.ok) return { ok: false, reason: parsed.reason === 'too-large' ? 'too-large' : 'not-a-broadcast' };
    return importText(trimmed, 'scan');
  }

  // One image or video frame. 'no-code' means keep scanning; the list and status change only on a code.
  async function scanFrame(source) {
    const decoded = await reader.decodeSource(source, { multiPass: false });
    if (!decoded.ok) return { ok: false, reason: decoded.reason };
    const text = pickBroadcastCandidate(decoded.values);
    if (!text) return { ok: false, reason: 'no-code' };
    return importText(text, 'scan');
  }

  // One saved picture or screenshot file containing a QR code.
  async function scanFile(file) {
    const decoded = await reader.decodeFile(file);
    if (!decoded.ok) return { ok: false, reason: decoded.reason };
    return scanValues(decoded.values);
  }

  function itemOf(entry) {
    return kept.get(typeof entry === 'string' ? entry : entry?.id) ?? null;
  }

  // Whether an entry's Play can be pressed now, with the reason when it cannot (the view's words).
  function availability(entry) {
    const item = itemOf(entry);
    if (!item) return { playable: false, reason: 'not-a-broadcast' };
    if (item.entry.reason) return { playable: false, reason: item.entry.reason };
    const welcome = account.welcome();
    if (!welcome) return { playable: false, reason: 'not-connected' };
    if (!welcome.features?.includes('sealed')) return { playable: false, reason: 'server-no-e2e' };
    const endpoint = readBroadcast({ record: item.record, publicEndpoint: welcome.publicEndpoint ?? '', pageHost });
    if (!endpoint.ok) return { playable: false, reason: endpoint.reason };
    if (expired(endpoint.pendingUntil)) return { playable: false, reason: 'expired' };
    if (!canPlayKind(endpoint.kind)) return { playable: false, reason: 'cannot-play' };
    return { playable: true, reason: null };
  }

  // The player waits for a pending broadcast's start by itself (item S) and asks for a password the
  // descriptor's `auth` needs through its own password step.
  function play(entry) {
    const gate = availability(entry);
    if (!gate.playable) return { ok: false, reason: gate.reason };
    const item = itemOf(entry);
    player.playRecord({ record: item.record, groupKeys: item.groupKeys, deviceName: '' });
    return { ok: true };
  }

  return Object.freeze({
    state,
    importText,
    importFile,
    scanSupport,
    scanFrame,
    scanFile,
    scanValues,
    availability,
    play,
    remove(entry) {
      const item = itemOf(entry);
      if (!item) return false;
      kept.delete(item.entry.id);
      publish();
      return true;
    },
    clear() {
      kept.clear();
      state.last = null;
      publish();
    },
  });
}
