// Fast Node suite for FMSWEB-0148: cross-browser local QR decoding (vendored jsQR), Exchange QR
// and .fmsexch file intake, camera scan session lifecycle, manifest file_handlers + launchQueue
// routing, Exchange/Broadcasts DOM controls & OS file-association states, and EN/RU/UK/help parity.
// Run: node tests/qr-intake-test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createAccountSession } from '../web/app/account-session.js';
import { getAccountStrings } from '../web/app/account-strings.js';
import { createBroadcastImport } from '../web/app/broadcast-import.js';
import { helpEntries } from '../web/app/help.js';
import { missingHelpTexts } from '../web/app/help-text.js';
import { classifyLaunchedFiles, routeLaunchedFiles } from '../web/app/launch-router.js';
import { createQrScanSession, extractExchangeConnectionString, validateExchangeQrValues } from '../web/app/qr-scanner.js';
import { getQrStrings, missingQrKeys } from '../web/app/qr-strings.js';
import { localeCodes } from '../web/app/strings.js';
import { encodeBarcode } from '../web/data/broadcast/descriptor-codec.js';
import { fileHandlingSupport } from '../web/data/browser-facts.js';
import { qrCode } from '../web/data/qr-code.js';
import { createQrReader, decodeQrImageData } from '../web/data/qr-decoder.js';
import { createAccountView } from '../web/ui/account-view.js';
import { createBroadcastsView } from '../web/ui/broadcasts-view.js';

const rootDir = resolve(import.meta.dirname, '..');

let checks = 0;
async function check(name, run) {
  try {
    await run();
    checks += 1;
  } catch (error) {
    console.log(`QR-INTAKE: FAIL - ${name}: ${error && error.message}`);
    process.exit(1);
  }
}

function renderQrRgba(text, { scale = 4, quiet = 4, invert = false } = {}) {
  const qr = qrCode(text);
  assert.ok(qr, 'QR matrix encoded');
  const width = (qr.size + quiet * 2) * scale;
  const data = new Uint8ClampedArray(width * width * 4);
  for (let y = 0; y < width; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const mx = Math.floor(x / scale) - quiet;
      const my = Math.floor(y / scale) - quiet;
      const isModule = mx >= 0 && my >= 0 && mx < qr.size && my < qr.size && qr.modules[my][mx];
      const dark = invert ? !isModule : isModule;
      const tone = dark ? 0 : 255;
      const idx = (y * width + x) * 4;
      data[idx] = tone;
      data[idx + 1] = tone;
      data[idx + 2] = tone;
      data[idx + 3] = 255;
    }
  }
  return { data, width, height: width };
}

function makeFile(textOrBytes, name = 'test.fmsexch', sizeOverride = null) {
  const bytes = textOrBytes instanceof Uint8Array ? textOrBytes : new TextEncoder().encode(textOrBytes);
  return {
    name,
    size: sizeOverride ?? bytes.length,
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
  };
}

function makeDom() {
  function createNode(tag) {
    const attrs = new Map();
    const listeners = new Map();
    const children = [];
    const styleMap = new Map();
    let textValue = '';
    const el = {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      children,
      parentNode: null,
      ownerDocument: doc,
      dataset: {},
      checked: false,
      hidden: false,
      value: '',
      files: [],
      style: {
        setProperty(k, v) { styleMap.set(k, String(v)); },
        getPropertyValue(k) { return styleMap.get(k) ?? ''; },
      },
      classList: {
        add(...cls) {
          const cur = new Set(String(attrs.get('class') ?? '').split(/\s+/).filter(Boolean));
          for (const c of cls) cur.add(c);
          attrs.set('class', [...cur].join(' '));
        },
        remove(...cls) {
          const cur = new Set(String(attrs.get('class') ?? '').split(/\s+/).filter(Boolean));
          for (const c of cls) cur.delete(c);
          attrs.set('class', [...cur].join(' '));
        },
        contains(c) {
          return String(attrs.get('class') ?? '').split(/\s+/).filter(Boolean).includes(c);
        },
      },
      setAttribute(name, value) {
        const val = String(value);
        attrs.set(name, val);
        if (name === 'id') el.id = val;
        else if (name === 'type') el.type = val;
        else if (name === 'value') el.value = val;
        else if (name === 'hidden') el.hidden = true;
        else if (name.startsWith('data-')) {
          const key = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          el.dataset[key] = val;
        }
      },
      getAttribute(name) {
        return attrs.has(name) ? attrs.get(name) : null;
      },
      removeAttribute(name) {
        attrs.delete(name);
        if (name === 'hidden') el.hidden = false;
      },
      addEventListener(type, fn, capture = false) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push({ fn, capture: Boolean(capture) });
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (!list) return;
        listeners.set(type, list.filter((entry) => entry.fn !== fn));
      },
      dispatchEvent(event) {
        const ev = {
          type: event?.type ?? '',
          currentTarget: el,
          defaultPrevented: false,
          stoppedImmediate: false,
          preventDefault() { this.defaultPrevented = true; },
          stopImmediatePropagation() { this.stoppedImmediate = true; },
          ...event,
        };
        const entries = listeners.get(ev.type) ?? [];
        const ordered = [...entries.filter((e) => e.capture), ...entries.filter((e) => !e.capture)];
        for (const entry of ordered) {
          if (ev.stoppedImmediate) break;
          entry.fn(ev);
        }
        return !ev.defaultPrevented;
      },
      click() {
        if (el.tagName === 'INPUT' && el.type === 'checkbox') {
          el.checked = !el.checked;
          el.dispatchEvent({ type: 'change' });
          return;
        }
        el.dispatchEvent({ type: 'click' });
      },
      focus() { doc.activeElement = el; },
      showModal() { el.setAttribute('open', ''); el.open = true; },
      close() {
        el.removeAttribute('open');
        el.open = false;
        el.dispatchEvent({ type: 'close' });
      },
      remove() {
        if (el.parentNode && Array.isArray(el.parentNode.children)) {
          const idx = el.parentNode.children.indexOf(el);
          if (idx >= 0) el.parentNode.children.splice(idx, 1);
          el.parentNode = null;
        }
      },
      append(...nodes) {
        for (const n of nodes) {
          if (n === null || n === undefined || n === false) continue;
          if (n.parentNode && Array.isArray(n.parentNode.children)) {
            const idx = n.parentNode.children.indexOf(n);
            if (idx >= 0) n.parentNode.children.splice(idx, 1);
          }
          n.parentNode = el;
          children.push(n);
        }
      },
      replaceChild(next, prev) {
        const idx = children.indexOf(prev);
        if (idx >= 0) {
          prev.parentNode = null;
          next.parentNode = el;
          children[idx] = next;
        }
      },
      replaceChildren(...nodes) {
        for (const child of children.splice(0)) child.parentNode = null;
        el.append(...nodes);
      },
      contains(target) {
        if (target === el) return true;
        return children.some((child) => child.contains?.(target));
      },
      get textContent() {
        if (children.length === 0) return textValue;
        return children.map((c) => c.textContent ?? '').join('');
      },
      set textContent(v) {
        children.splice(0);
        textValue = String(v ?? '');
      },
      querySelector(sel) {
        return el.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll(sel) {
        const hits = [];
        const match = (node) => {
          if (sel === 'dialog[open]') return node.tagName === 'DIALOG' && node.getAttribute('open') !== null;
          if (sel === 'input[id]') return node.tagName === 'INPUT' && Boolean(node.id);
          if (sel.startsWith('#')) return node.id === sel.slice(1);
          if (sel.startsWith('.')) return node.classList.contains(sel.slice(1));
          const attrMatch = /^\[([a-z-]+)="([^"]+)"\]$/.exec(sel);
          if (attrMatch) return node.getAttribute(attrMatch[1]) === attrMatch[2];
          if (/^[a-z]+$/i.test(sel)) return node.tagName === sel.toUpperCase();
          return false;
        };
        const walk = (node) => {
          for (const child of node.children) {
            if (match(child)) hits.push(child);
            walk(child);
          }
        };
        walk(el);
        return hits;
      },
      closest(sel) {
        let cur = el;
        while (cur) {
          if (sel.startsWith('.') && cur.classList.contains(sel.slice(1))) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
    };
    return el;
  }
  const docListeners = new Map();
  const doc = {
    activeElement: null,
    hidden: false,
    body: null,
    createElement(tag) { return createNode(tag); },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (list) docListeners.set(type, list.filter((item) => item !== fn));
    },
  };
  doc.body = createNode('body');
  return doc;
}

await check('local jsQR decodes FMSEXCH1 and FMSBCAST1 QR matrices (normal, inverted, and blank)', async () => {
  const exch = 'FMSEXCH1:x=exchange.example.net%3A22022&u=alice&i=a3gPp-pvQPdQN7qwDDVbyQ';
  const exchDecoded = await decodeQrImageData(renderQrRgba(exch));
  assert.deepEqual(exchDecoded, { ok: true, values: [exch] });

  const exchInverted = await decodeQrImageData(renderQrRgba(exch, { invert: true }));
  assert.deepEqual(exchInverted, { ok: true, values: [exch] });

  const bcastUrl = 'https://relay.example:443/v2/b/qr-bcast-1/stream';
  const bcast = await encodeBarcode({
    schemaVersion: 1,
    mode: 'VIDEO_AUDIO',
    url: bcastUrl,
    isLive: true,
    endpoints: [{ transport: 'RELAY', url: bcastUrl, mode: 'VIDEO_AUDIO', seal: { v: 1, key: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' } }],
  });
  const bcastDecoded = await decodeQrImageData(renderQrRgba(bcast));
  assert.deepEqual(bcastDecoded, { ok: true, values: [bcast] });

  const blank = { data: new Uint8ClampedArray(80 * 80 * 4).fill(255), width: 80, height: 80 };
  assert.deepEqual(await decodeQrImageData(blank), { ok: false, reason: 'no-code' });
});

await check('createQrReader works with no BarcodeDetector and falls back from empty native BarcodeDetector to jsQR', async () => {
  const noNative = createQrReader({ scope: {} });
  assert.equal((await noNative.support()).available, true);
  assert.equal((await noNative.support()).native, false);

  class EmptyBarcodeDetector {
    static async getSupportedFormats() { return ['qr_code']; }
    async detect() { return []; }
  }
  const exch = 'FMSEXCH1:x=exchange.example.net%3A22022';
  const fallbackReader = createQrReader({
    scope: { BarcodeDetector: EmptyBarcodeDetector },
    extractImageData: () => renderQrRgba(exch),
  });
  assert.deepEqual(await fallbackReader.decodeSource({ width: 100, height: 100 }), { ok: true, values: [exch] });
});

await check('extractExchangeConnectionString and validateExchangeQrValues handle raw, URL fragment, newer-major, and invalid payloads', () => {
  const raw = 'FMSEXCH1:x=exchange.example.net%3A22022&u=alice&i=a3gPp-pvQPdQN7qwDDVbyQ';
  assert.equal(extractExchangeConnectionString(`  ${raw}  `), raw);
  assert.equal(extractExchangeConnectionString(`https://exchange.example.net:22022/#${raw}`), raw);
  assert.equal(extractExchangeConnectionString('https://example.com/other'), null);
  assert.equal(extractExchangeConnectionString('FMSBCAST1:abc'), null);

  assert.equal(validateExchangeQrValues(['hello', `https://exchange.example.net:22022/#${raw}`]).ok, true);
  assert.deepEqual(validateExchangeQrValues(['FMSEXCH2:x=exchange.example.net%3A22022']), { ok: false, reason: 'newer-major' });
  assert.deepEqual(validateExchangeQrValues(['not a connection string']), { ok: false, reason: 'invalid-code' });
});

await check('accountSession.readFile fills register/sign-in without connecting and leaves state untouched on invalid files', async () => {
  const host = 'exchange.example.net:22022';
  let socketsOpened = 0;
  const session = createAccountSession({
    host,
    url: `wss://${host}/ws`,
    Socket: class { constructor() { socketsOpened += 1; } },
    productVersion: '0.1.0',
    store: { loadEntry: () => null, saveEntry: async () => {}, loadToken: async () => null, forgetEntry: () => {}, keepStorage: async () => true },
  });

  const invite = 'FMSEXCH1:x=exchange.example.net%3A22022&u=alice&i=a3gPp-pvQPdQN7qwDDVbyQ';
  const okInvite = await session.readFile(makeFile(`\uFEFF${invite}\r\n`, 'invite.fmsexch'));
  assert.equal(okInvite, true);
  assert.equal(session.state.form, 'register');
  assert.equal(session.state.proposedLogin, 'alice');
  assert.equal(session.state.intake.invitation, true);
  assert.equal(socketsOpened, 0);

  // Oversized, multi-line, invalid UTF-8, and garbage files refuse without clearing prior intake/proposedLogin.
  assert.equal(await session.readFile(makeFile('x', 'big.fmsexch', 4097)), false);
  assert.equal(session.state.message.key, 'accountFileTooLarge');
  assert.equal(session.state.proposedLogin, 'alice');
  assert.equal(session.state.intake.invitation, true);

  assert.equal(await session.readFile(makeFile(`${invite}\n${invite}`, 'multi.fmsexch')), false);
  assert.equal(session.state.message.key, 'accountFileMultipleLines');
  assert.equal(session.state.intake.invitation, true);

  assert.equal(await session.readFile(makeFile(new Uint8Array([0xff, 0xfe]), 'bad.fmsexch')), false);
  assert.equal(session.state.message.key, 'accountFileInvalid');

  assert.equal(await session.readFile(makeFile('FMSEXCH1:x=other.example%3A22022', 'other.fmsexch')), false);
  assert.equal(session.state.intake.otherServer, true);

  assert.equal(await session.readFile(makeFile('FMSEXCH1:x=exchange.example.net%3A22022', 'server.fmsexch')), true);
  assert.equal(session.state.form, 'sign-in');
  assert.equal(session.state.intake.invitation, false);
});

await check('createQrScanSession handles camera lifecycle, denials, invalid codes, image fallback, and immediate track stop', async () => {
  // 1. Permission denied leaves no active stream and reports denied.
  const deniedSession = createQrScanSession({
    openCamera: async () => ({ ok: false, reason: 'denied' }),
    onCandidate: async () => ({ accepted: false }),
  });
  const deniedRes = await deniedSession.start({});
  assert.deepEqual(deniedRes, { ok: false, reason: 'denied' });
  assert.equal(deniedSession.state.status, 'error');
  assert.equal(deniedSession.state.streamActive, false);

  // 2. Live scan: invalid code keeps scanning; valid code stops stream immediately.
  let stopped = 0;
  let trackStopped = 0;
  const fakeStream = {
    getTracks: () => [{ stop() { trackStopped += 1; } }],
    getVideoTracks: () => [{ getCapabilities: () => ({ focusMode: ['continuous'] }), applyConstraints: async () => {} }],
  };
  let scheduledFn = null;
  let frameValues = ['not-fmsexch'];
  const video = { readyState: 2, videoWidth: 640, srcObject: null, play: async () => {} };
  const liveSession = createQrScanSession({
    reader: { decodeSource: async () => ({ ok: true, values: frameValues }), decodeFile: async () => ({ ok: false, reason: 'no-code' }) },
    openCamera: async () => ({ ok: true, stream: fakeStream }),
    stopStream: (s) => { stopped += 1; for (const t of s.getTracks()) t.stop(); },
    onCandidate: async (vals) => (vals[0].startsWith('FMSEXCH1:') ? { accepted: true } : { accepted: false, reason: 'invalid-code' }),
    schedule: (fn) => { scheduledFn = fn; return 1; },
    cancelSchedule: () => { scheduledFn = null; },
  });
  await liveSession.start(video);
  assert.equal(liveSession.state.status, 'scanning');
  assert.equal(liveSession.state.streamActive, true);
  await scheduledFn();
  assert.equal(liveSession.state.status, 'scanning');
  assert.equal(liveSession.state.reason, 'invalid-code');
  assert.equal(stopped, 0);

  frameValues = ['FMSEXCH1:x=exchange.example.net%3A22022'];
  await scheduledFn();
  assert.equal(liveSession.state.status, 'closed');
  assert.equal(liveSession.state.streamActive, false);
  assert.equal(stopped, 1);
  assert.equal(trackStopped, 1);
  assert.equal(video.srcObject, null);

  // 3. Image fallback stops active camera before decoding and reports no-code cleanly.
  let imgStopped = 0;
  const fallbackSession = createQrScanSession({
    reader: { decodeSource: async () => ({ ok: false, reason: 'no-code' }), decodeFile: async () => ({ ok: false, reason: 'no-code' }) },
    openCamera: async () => ({ ok: true, stream: fakeStream }),
    stopStream: () => { imgStopped += 1; },
    onCandidate: async () => ({ accepted: false }),
    schedule: () => 2,
    cancelSchedule: () => {},
  });
  await fallbackSession.start({ readyState: 2, videoWidth: 640, srcObject: null, play: async () => {} });
  const imgOutcome = await fallbackSession.scanImageFile({ name: 'blank.png' });
  assert.deepEqual(imgOutcome, { accepted: false, reason: 'no-code' });
  assert.equal(imgStopped, 1);
  assert.equal(fallbackSession.state.status, 'error');
});

await check('manifest file_handlers and routeLaunchedFiles route .fmsexch, .fmsbcast, and local media', async () => {
  const manifest = JSON.parse(readFileSync(resolve(rootDir, 'web/manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.file_handlers[0].action, '/#/local');
  assert.equal(manifest.file_handlers[1].action, '/#/exchange');
  assert.deepEqual(manifest.file_handlers[1].accept['application/x-fmsexch'], ['.fmsexch']);
  assert.equal(manifest.file_handlers[2].action, '/#/broadcasts');
  assert.deepEqual(manifest.file_handlers[2].accept['application/vnd.fms.bcast+json'], ['.fmsbcast']);

  const classified = classifyLaunchedFiles([{ name: 'PHOTO.JPG' }, { name: 'INVITE.FMSEXCH' }, { name: 'SHOW.FMSBCAST' }]);
  assert.equal(classified.exchange.length, 1);
  assert.equal(classified.broadcasts.length, 1);
  assert.equal(classified.local.length, 1);

  const calls = [];
  assert.equal(await routeLaunchedFiles({
    files: [{ name: 'server.fmsexch' }],
    openExchangeFile: async (f) => calls.push(['exch', f.name]),
    openBroadcastFile: async (f) => calls.push(['bcast', f.name]),
    openLocalFiles: async (list) => calls.push(['local', list.length]),
  }), 'exchange');
  assert.equal(await routeLaunchedFiles({
    files: [{ name: 'live.fmsbcast' }],
    openExchangeFile: async (f) => calls.push(['exch', f.name]),
    openBroadcastFile: async (f) => calls.push(['bcast', f.name]),
    openLocalFiles: async (list) => calls.push(['local', list.length]),
  }), 'broadcasts');
  assert.equal(await routeLaunchedFiles({
    files: [{ name: 'photo.jpg' }],
    openExchangeFile: async (f) => calls.push(['exch', f.name]),
    openBroadcastFile: async (f) => calls.push(['bcast', f.name]),
    openLocalFiles: async (list) => calls.push(['local', list.length]),
  }), 'local');
  assert.deepEqual(calls, [['exch', 'server.fmsexch'], ['bcast', 'live.fmsbcast'], ['local', 1]]);
});

await check('Exchange and Broadcasts views render QR/file intake controls and Safari/Firefox OS file-association notices', async () => {
  globalThis.document = makeDom();
  globalThis.CSS ??= { escape: (s) => String(s) };
  const safariFh = fileHandlingSupport({ navigator: { userAgent: 'Mozilla/5.0 Macintosh Safari/605.1' } });
  assert.equal(safariFh.supported, false);

  const strings = { ...getAccountStrings('en'), ...getQrStrings('en') };
  let readFileCalls = 0;
  const session = {
    state: { phase: 'none', form: 'sign-in', intake: null, proposedLogin: '', deviceName: 'Safari (macOS)', message: null, notice: null, busy: false },
    readString: () => true,
    readFile: async () => { readFileCalls += 1; return true; },
  };
  const accountView = createAccountView({
    session,
    directory: { state: { devices: [] } },
    clipboard: { state: {}, canCopyPicture: () => false },
    broadcast: { state: { phase: 'idle' }, availability: () => ({ playable: false }) },
    broadcastMedia: document.createElement('video'),
    folder: { state: { phase: 'idle' } },
    strings,
    host: 'exchange.example.net:22022',
    language: 'en',
    fileHandlingInfo: () => safariFh,
    openCamera: async () => ({ ok: false, reason: 'denied' }),
  });

  const scanBtn = accountView.root.querySelector('[data-command="account.scanQr"]');
  const fileBtn = accountView.root.querySelector('[data-command="account.openFile"]');
  const fhCap = accountView.root.querySelector('#account-fh-capability');
  assert.ok(scanBtn && scanBtn.textContent === strings.qrScanButton);
  assert.ok(fileBtn && fileBtn.textContent === strings.exchangeOpenFileButton);
  assert.equal(fileBtn.getAttribute('aria-disabled'), null, 'in-page .fmsexch picker stays enabled on Safari');
  assert.equal(fhCap?.getAttribute('aria-disabled'), 'true', 'OS file association marked unavailable on Safari');

  const exchPicker = accountView.root.querySelector('#account-fmsexch-file');
  exchPicker.files = [makeFile('FMSEXCH1:x=exchange.example.net%3A22022')];
  exchPicker.dispatchEvent({ type: 'change' });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(readFileCalls, 1);

  // Opening scanner dialog renders video stage + Choose image instead + Cancel, and closes cleanly on Cancel.
  scanBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  const dialog = accountView.root.querySelector('dialog[open]');
  assert.ok(dialog, 'QR scanner dialog opened');
  assert.ok(dialog.querySelector('[data-command="qr.chooseImage"]'));
  assert.ok(dialog.querySelector('#qr-scanner-status').textContent.includes(strings.qrCameraDenied));
  dialog.querySelector('[data-command="qr.cancel"]').click();
  assert.equal(accountView.root.querySelector('dialog[open]'), null);

  // Broadcasts view works without BarcodeDetector (Windows/Linux/Firefox/Safari).
  const bcastImport = createBroadcastImport({
    player: { playRecord() {} },
    account: { welcome: () => null },
    scope: {},
    canPlayKind: () => true,
  });
  const bcastView = createBroadcastsView({
    account: { state: { phase: 'none' } },
    directory: { state: { devices: [], listing: false } },
    broadcast: { state: { phase: 'idle' }, availability: () => ({ playable: false }) },
    broadcastMedia: document.createElement('video'),
    strings,
    language: 'en',
    imports: bcastImport,
    fileHandlingInfo: () => safariFh,
    onNavigateExchange: () => {},
  });
  await new Promise((r) => setTimeout(r, 0));
  const bcastScanBtn = bcastView.root.querySelector('#broadcaster-scan');
  const bcastImageBtn = bcastView.root.querySelector('[data-command="broadcaster.scanImage"]');
  const bcastFhCap = bcastView.root.querySelector('#broadcaster-fh-capability');
  assert.ok(bcastScanBtn && bcastScanBtn.getAttribute('aria-disabled') === null, 'Broadcast Scan QR active without BarcodeDetector');
  assert.ok(bcastImageBtn && bcastImageBtn.getAttribute('aria-disabled') === null, 'Broadcast Choose QR image active without BarcodeDetector');
  assert.equal(bcastFhCap?.getAttribute('aria-disabled'), 'true', 'OS .fmsbcast association marked unavailable on Safari');
});

await check('EN/RU/UK QR strings and help entries have full parity', () => {
  assert.deepEqual(missingQrKeys(), []);
  assert.deepEqual(missingHelpTexts(helpEntries.map((entry) => entry.id), localeCodes), []);
});

console.log(`QR-INTAKE: PASS (${checks} checks)`);
