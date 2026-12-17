import { clipboardGetEnvelope, clipboardInfoEnvelope, clipboardPutEnvelope } from '../data/account-stream.js';
import { createSegmentOpener, createSegmentSealer, deriveValueKey, sealedSizeOf } from '../data/e2e/clipboard-segments.js';
import { boxContext, openBox, sealBox } from '../data/e2e/sealed-box.js';
import { createSha256 } from '../data/e2e/sha256.js';
import { utf8 } from '../data/e2e/bytes.js';
import { createFileSink, createMemorySink, freeStorage } from '../data/clipboard-sink.js';
import { canWritePng, readSystemClipboard, writeSystemPng, writeSystemText } from '../data/system-clipboard.js';
import { saveBytes } from '../data/file-download.js';
import { log } from '../data/log.js';

// The clipboard on the server for this browser (DEVICE-EXCHANGE section 22 items BU-CD, item DN, item EL;
// WEB-BINDING clipboard): send one value - this device's clipboard, a pasted value or one file - sealed for
// the devices of the account, and get the value back, its sealed and clear size and SHA-256 checked before
// anything is offered. Nothing goes in clear: a server without `sealed` gets no value (item DP).
//
// Never logged: the content, a name, a `sha256` or a `clipId` (item CC).

export const sliceSize = 1048576;
export const memoryLimit = 16 * 1048576;
const guardSlack = 1048576;
const kinds = new Set(['text', 'image', 'file']);

const extensions = Object.freeze({
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'text/plain': '.txt',
  'application/pdf': '.pdf',
});

// Item CB, the first bullet: CRLF and a lone CR become LF.
export function normalizeLineEnds(text) {
  return String(text).replace(/\r\n?/g, '\n');
}

function trimUtf8(text, limit) {
  let chars = Array.from(text);
  while (chars.length > 0 && utf8(chars.join('')).length > limit) chars = chars.slice(0, -1);
  return chars.join('');
}

// Item BW: at most 255 bytes of UTF-8, no `/`, `\` or control character, never `.` or `..`.
export function wireName(name) {
  const base = String(name ?? '').split(/[\\/]/).pop().replace(/\p{Cc}/gu, '_');
  return base === '.' || base === '..' ? '' : trimUtf8(base, 255);
}

// Item CB "Saving a received file": the base name only, with a character a file system refuses replaced.
export function savedName(name) {
  return wireName(name).replace(/[<>:"|?*]/g, '_').replace(/^\s+|[\s.]+$/g, '');
}

// Item EL: a value with no name is `clipboard-<yyyyMMdd-HHmmss><ext>` from `storedAt` in UTC.
export function receivedName({ kind, name, mimeType, storedAt }, now = new Date()) {
  const kept = kind === 'text' ? '' : savedName(name);
  if (kept) return kept;
  const parsed = Date.parse(storedAt ?? '');
  const time = Number.isFinite(parsed) ? new Date(parsed) : now;
  const two = (value) => String(value).padStart(2, '0');
  const stamp = `${time.getUTCFullYear()}${two(time.getUTCMonth() + 1)}${two(time.getUTCDate())}-${two(time.getUTCHours())}${two(time.getUTCMinutes())}${two(time.getUTCSeconds())}`;
  const extension = kind === 'text' ? '.txt' : (extensions[mimeType] ?? '');
  return `clipboard-${stamp}${extension}`;
}

// A value to send as slices: { size, slices() } over text bytes or a Blob read 1 MiB at a time.
function sourceOf(value) {
  if (value.kind === 'text') {
    const bytes = utf8(normalizeLineEnds(value.text));
    return { size: bytes.length, async *slices() { for (let at = 0; at < bytes.length; at += sliceSize) yield bytes.subarray(at, at + sliceSize); } };
  }
  const blob = value.blob;
  return {
    size: blob.size,
    async *slices() {
      for (let at = 0; at < blob.size; at += sliceSize) yield new Uint8Array(await blob.slice(at, at + sliceSize).arrayBuffer());
    },
  };
}

function payloadOf(value, size, sha256) {
  const payload = { kind: value.kind };
  if (value.kind !== 'text') payload.mimeType = value.mimeType || 'application/octet-stream';
  const name = value.kind === 'text' ? '' : wireName(value.name);
  if (name) payload.name = name;
  payload.size = size;
  payload.sha256 = sha256;
  return payload;
}

function validPayload(payload, sealedSize) {
  return kinds.has(payload.kind) && Number.isSafeInteger(payload.size) && payload.size >= 1
    && sealedSizeOf(payload.size) === sealedSize && typeof payload.sha256 === 'string' && /^[0-9a-f]{64}$/.test(payload.sha256);
}

// account: { welcome(), accountKind(), self(), request(message, answer), openDataStream() } of the account
// session; directory: { recipients(), trusts(deviceId, key) } of the directory session.
export function createClipboardSession({ account, directory, onChange = () => {}, dependencies = {} }) {
  const use = {
    readClipboard: readSystemClipboard,
    writeText: writeSystemText,
    writePng: writeSystemPng,
    canWritePng,
    freeStorage,
    createFileSink,
    createMemorySink,
    save: saveBytes,
    ...dependencies,
  };

  const state = {
    availability: 'offline',
    info: null,
    busy: null,
    progress: null,
    received: null,
    message: null,
    notice: null,
    pasteOpen: false,
  };

  function changed() {
    onChange(state);
  }

  function row(id) {
    state.message = { kind: 'row', id };
  }

  function local(key, values = {}) {
    state.message = { kind: 'local', key, values };
  }

  // Items AO, BV and DP: the actions exist only for a member account on a server listing both features.
  function availability() {
    const welcome = account.welcome();
    if (!welcome) return 'offline';
    if (account.accountKind() === 'guest') return 'guest';
    if (!welcome.features.includes('clipboard')) return 'not-offered';
    if (!welcome.features.includes('sealed')) return 'server-no-e2e';
    return 'ok';
  }

  function refuse() {
    const now = availability();
    state.availability = now;
    if (now === 'ok') return false;
    if (now === 'server-no-e2e') row('server-no-e2e');
    else local(now === 'guest' ? 'clipboardGuest' : now === 'not-offered' ? 'clipboardNotOffered' : 'clipboardNotConnected');
    return true;
  }

  async function openValueBox(box) {
    const self = account.self();
    if (!self) return { ok: false };
    return openBox({ box, context: boxContext.clipboard, self, trusts: (from, fromKey) => directory.trusts(from, fromKey) });
  }

  async function readInfo() {
    const reply = await account.request(clipboardInfoEnvelope(), 'clipboard-state');
    if (!reply) return null;
    if (reply.kind === 'refused') {
      row(reply.reason);
      return null;
    }
    const value = reply.message.value;
    if (!value || typeof value !== 'object') {
      state.info = Object.freeze({ empty: true });
      return { empty: true };
    }
    let payload = null;
    if (value.kind === 'sealed') {
      const opened = await openValueBox(value.sealed);
      if (opened.ok && validPayload(opened.payload, value.size)) payload = opened.payload;
    }
    state.info = Object.freeze({
      empty: false,
      storedAt: typeof value.storedAt === 'string' ? value.storedAt : '',
      sourceDeviceName: typeof value.sourceDeviceName === 'string' ? value.sourceDeviceName : '',
      kind: payload?.kind ?? null,
      name: payload ? receivedName({ ...payload, storedAt: value.storedAt }) : '',
      size: payload?.size ?? null,
    });
    return { empty: false, value, payload };
  }

  async function act(kind, work) {
    if (state.busy) return false;
    state.busy = kind;
    state.message = null;
    state.notice = null;
    try {
      return await work();
    } finally {
      state.busy = null;
      state.progress = null;
      changed();
    }
  }

  // The view is rebuilt on each change, so progress is reported once per slice, not per message.
  let reported = 0;
  function step(done) {
    const total = state.progress?.total ?? 0;
    state.progress = { done, total };
    if (done - reported < sliceSize && done < total) return;
    reported = done;
    changed();
  }

  async function openStream() {
    const opened = await account.openDataStream();
    if (opened.kind === 'welcome') return opened.stream;
    if (opened.kind === 'refused') row(opened.reason);
    else if (opened.kind === 'not-connected') local('clipboardNotConnected');
    else row(opened.kind);
    return null;
  }

  async function sendValue(value) {
    if (refuse()) return false;
    const self = account.self();
    const recipients = directory.recipients();
    if (!self) {
      local('clipboardNotConnected');
      return false;
    }
    const dirReady = directory.state?.phase === 'ready' && Array.isArray(directory.state?.devices);
    if (dirReady && directory.state.devices.length > 0 && directory.state.devices.every((device) => device.self)) {
      row('no-other-device');
      return false;
    }
    if (recipients.length === 0) {
      if (dirReady) row(directory.state.devices.some((device) => !device.self) ? 'e2e-missing' : 'no-other-device');
      else local('clipboardNotConnected');
      return false;
    }
    const source = sourceOf(value);
    if (source.size === 0) {
      local(value.kind === 'file' ? 'clipboardFileEmpty' : 'clipboardLocalEmpty');
      return false;
    }
    state.progress = { done: 0, total: source.size };
    reported = 0;
    changed();
    let stream = null;
    try {
      const hasher = createSha256();
      for await (const slice of source.slices()) hasher.update(slice);
      const payload = payloadOf(value, source.size, hasher.hex());
      const { box, contentKey } = await sealBox({ payload, context: boxContext.clipboard, sender: self, recipients });
      const valueKey = await deriveValueKey(contentKey);
      stream = await openStream();
      if (!stream) return false;
      stream.sendFrame(clipboardPutEnvelope({ kind: 'sealed', size: sealedSizeOf(source.size), sealed: box }));
      const ready = await stream.readFrame();
      if (ready.kind !== 'frame' || ready.message.type !== 'clipboard-ready') {
        if (ready.kind === 'frame' && ready.message.type === 'refused') {
          row(ready.message.reason === 'limit-reached' ? 'limit-reached-clipboard' : String(ready.message.reason ?? ''));
        } else {
          local('clipboardBroken');
        }
        return false;
      }
      const sealer = createSegmentSealer(valueKey, source.size);
      let done = 0;
      for await (const slice of source.slices()) {
        for (const segment of await sealer.push(slice)) {
          if (!await stream.writeBytes(segment)) {
            local('clipboardBroken');
            return false;
          }
        }
        done += slice.length;
        step(done);
      }
      stream.endBytes();
      const stored = await stream.readFrame();
      if (stored.kind !== 'frame' || stored.message.type !== 'clipboard-stored') {
        if (stored.kind === 'frame' && stored.message.type === 'refused') row(String(stored.message.reason ?? ''));
        else local('clipboardBroken');
        return false;
      }
      log.info(`clipboard sent (${payload.kind}, ${source.size} bytes, ${recipients.length} recipients)`);
      state.notice = { key: 'clipboardSent' };
      stream.close();
      stream = null;
      await readInfo();
      return true;
    } catch (error) {
      if (!(error instanceof DOMException) && !(error instanceof TypeError)) throw error;
      log.warn(`clipboard value could not be read for sending (${error.name})`);
      local('clipboardNotSent');
      return false;
    } finally {
      stream?.close();
    }
  }

  // Receives the bytes of a value whose box is already open, checking everything before it is kept.
  async function receive(value, payload, contentKey, sink) {
    const stream = await openStream();
    if (!stream) return null;
    try {
      stream.sendFrame(clipboardGetEnvelope({ clipId: value.clipId }));
      const head = await stream.readFrame();
      if (head.kind !== 'frame' || head.message.type !== 'clipboard-value') {
        if (head.kind === 'frame' && head.message.type === 'clipboard-empty') state.notice = { key: 'clipboardServerEmpty' };
        else if (head.kind === 'frame' && head.message.type === 'refused') row(String(head.message.reason ?? ''));
        else local('clipboardBroken');
        return null;
      }
      const members = head.message;
      if (members.clipId !== value.clipId || members.size !== value.size || members.sha256 !== value.sha256) {
        row('unavailable');
        return null;
      }
      const opener = createSegmentOpener(await deriveValueKey(contentKey), value.size);
      const sealedHash = createSha256();
      const clearHash = createSha256();
      let received = 0;
      for (;;) {
        const bytes = await stream.readBytes();
        if (bytes === null) break;
        received += bytes.length;
        if (received > value.size) break;
        sealedHash.update(bytes);
        const segments = await opener.push(bytes);
        if (segments === null) {
          row('sealed-failed');
          return null;
        }
        for (const segment of segments) {
          clearHash.update(segment);
          await sink.write(segment);
        }
        step(received);
      }
      // Item BY: the sealed count and hash, then item DN: every segment and the clear count and hash.
      if (received !== value.size || sealedHash.hex() !== value.sha256) {
        local('clipboardDamaged');
        return null;
      }
      if (!opener.complete || clearHash.size !== payload.size || clearHash.hex() !== payload.sha256) {
        row('sealed-failed');
        return null;
      }
      return sink.finish(payload.kind === 'text' ? 'text/plain' : (payload.mimeType || 'application/octet-stream'));
    } finally {
      stream.close();
    }
  }

  async function getValue() {
    if (refuse()) return false;
    const info = await readInfo();
    if (!info) {
      if (!state.message) local('clipboardNotConnected');
      return false;
    }
    if (info.empty) {
      state.notice = { key: 'clipboardServerEmpty' };
      return false;
    }
    const { value } = info;
    // Item DP: a clear value came from a device without the capability and is never placed.
    if (value.kind !== 'sealed') {
      row('e2e-missing-peer');
      return false;
    }
    const opened = await openValueBox(value.sealed);
    if (!opened.ok || !validPayload(opened.payload, value.size)) {
      row('sealed-failed');
      return false;
    }
    const payload = opened.payload;
    const large = payload.kind === 'file' || payload.size > memoryLimit;
    if (large) {
      const free = await use.freeStorage();
      if (free !== null && free < payload.size + guardSlack + Math.ceil(payload.size / 100)) {
        row('clipboard-storage-insufficient');
        return false;
      }
    }
    discardReceived();
    state.progress = { done: 0, total: value.size };
    reported = 0;
    changed();
    const sink = large ? await use.createFileSink() : use.createMemorySink();
    let blob = null;
    try {
      blob = await receive(value, payload, opened.contentKey, sink);
    } catch (error) {
      if (!(error instanceof DOMException)) throw error;
      log.warn(`received clipboard value could not be written (${error.name})`);
      row('clipboard-storage-insufficient');
    }
    if (!blob) {
      await sink.abort();
      return false;
    }
    const text = payload.kind === 'text' && !large ? await blob.text() : null;
    state.received = Object.freeze({
      kind: payload.kind,
      name: receivedName({ ...payload, storedAt: value.storedAt }),
      mimeType: payload.kind === 'text' ? 'text/plain' : (payload.mimeType || 'application/octet-stream'),
      size: payload.size,
      storedAt: typeof value.storedAt === 'string' ? value.storedAt : '',
      sourceDeviceName: typeof value.sourceDeviceName === 'string' ? value.sourceDeviceName : '',
      text,
      tooLarge: payload.kind === 'text' && large,
      blob,
      sink,
    });
    log.info(`clipboard received (${payload.kind}, ${payload.size} bytes)`);
    state.notice = { key: 'clipboardReceived', values: { device: state.received.sourceDeviceName, storedAt: state.received.storedAt } };
    return true;
  }

  function discardReceived() {
    const held = state.received;
    state.received = null;
    if (held?.sink?.discard) {
      held.sink.discard().catch((error) => log.info(`received clipboard file was not removed (${error && error.name})`));
    }
  }

  return Object.freeze({
    state,

    // The control stream answered: what the actions may offer, and what the server holds now.
    async online() {
      state.availability = availability();
      state.info = null;
      changed();
      if (state.availability === 'ok') {
        await readInfo();
        changed();
      }
    },

    offline() {
      state.availability = 'offline';
      state.info = null;
      state.pasteOpen = false;
    },

    // "Send the clipboard to the server": the read starts inside the person's click (item CB).
    sendSystemClipboard() {
      const reading = refuse() || state.busy ? null : use.readClipboard();
      return act('send', async () => {
        if (!reading) {
          refuse();
          return false;
        }
        const read = await reading;
        if (!read.ok) {
          if (read.reason === 'several') local('clipboardSeveral');
          else if (read.reason === 'unsupported') local('clipboardUnsupported');
          else {
            row('clipboard-read-refused');
            state.pasteOpen = true;
          }
          return false;
        }
        if (read.kind === 'image') return sendValue({ kind: 'image', blob: read.blob, mimeType: 'image/png' });
        return sendValue({ kind: 'text', text: read.text });
      });
    },

    // A paste into the page's box: one file (a PNG pasted from a screenshot is a picture), else the text.
    sendPasted({ text = '', files = [] }) {
      return act('send', async () => {
        if (files.length > 1) {
          local('clipboardSeveral');
          return false;
        }
        if (files.length === 1) {
          const [file] = files;
          const picture = file.type === 'image/png';
          return sendValue({ kind: picture ? 'image' : 'file', blob: file, mimeType: file.type, name: file.name });
        }
        return sendValue({ kind: 'text', text });
      });
    },

    // "Send a file to the server": exactly one file from the picker or a drop (item BU).
    sendFiles(files) {
      return act('send', async () => {
        const list = [...(files ?? [])];
        if (list.length !== 1) {
          local(list.length > 1 ? 'clipboardSeveralFiles' : 'clipboardUnsupported');
          return false;
        }
        const [file] = list;
        return sendValue({ kind: 'file', blob: file, mimeType: file.type, name: file.name });
      });
    },

    get() {
      return act('get', getValue);
    },

    // Places the received text or picture on this device's clipboard; called inside the person's click.
    copyReceived() {
      const held = state.received;
      if (!held || held.tooLarge || held.kind === 'file') return Promise.resolve(false);
      const writing = held.kind === 'text' ? use.writeText(held.text) : use.writePng(held.blob);
      return Promise.resolve(writing).then((ok) => {
        state.message = null;
        state.notice = ok ? { key: 'clipboardCopied' } : null;
        if (!ok) local(held.kind === 'text' ? 'clipboardCopyRefused' : 'clipboardCopyPictureRefused');
        changed();
        return ok;
      });
    },

    saveReceived() {
      const held = state.received;
      if (!held) return false;
      use.save(held.name, held.blob, held.mimeType);
      return true;
    },

    discardReceived() {
      discardReceived();
      state.notice = null;
      changed();
    },

    canCopyPicture() {
      return use.canWritePng();
    },

    closePaste() {
      state.pasteOpen = false;
      changed();
    },

    dismiss() {
      state.message = null;
      state.notice = null;
      changed();
    },
  });
}
