// Devices and clipboard gate (ticket FMSWEB-0013). Static ES module: the corpus replay of
// tests/exchange-replay.js, then the real page in a same-origin frame with a fake exchange server behind its
// WebSocket - the control stream, the directory and the clipboard's data streams with raw bytes. A PASS
// requires every declared check to have executed.

import { runReplay, replayChecks } from './exchange-replay.js';
import { decodeFrame, encodeFrame } from '../web/data/exchange-frame.js';
import { toBase64Url } from '../web/data/e2e/bytes.js';
import { getAccountStrings, missingAccountKeys } from '../web/app/account-strings.js';
import { accountMessage } from '../web/app/account-messages.js';
import { missingHelpTexts } from '../web/app/help-text.js';
import { helpEntries } from '../web/app/help.js';

// The device key lives in IndexedDB, which the virtual clock of the --dump-dom run never waits for.
const smokeClock = 'real';
// 21 replay checks (tests/exchange-replay.js) and 8 page checks.
const declaredChecks = 29;
const pageChecks = 8;
const results = document.getElementById('results');
const lines = [];
let failures = 0;
let executed = 0;

async function check(name, run) {
  executed += 1;
  try {
    await run();
    lines.push(`ok ${name}`);
  } catch (error) {
    failures += 1;
    lines.push(`FAIL ${name}: ${error && error.message ? error.message : error}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  assert(actual === expected, `${message} (got ${actual}, expected ${expected})`);
}

async function waitFor(probe, what) {
  for (let tries = 0; tries < 250; tries += 1) {
    const value = probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const frame = document.getElementById('page');

async function freshPage(hash) {
  await new Promise((resolve) => {
    frame.addEventListener('load', resolve, { once: true });
    frame.src = 'about:blank';
  });
  return new Promise((resolve) => {
    frame.addEventListener('load', () => resolve(frame.contentWindow), { once: true });
    frame.src = `../web/index.html${hash}`;
  });
}

const envelope = (type, members = {}) => ({ schemaVersion: 2, type, ...members });

const secrets = {
  password: 'Passw0rdTest',
  token: 'YmEvY5H1r_faKt5O4KRuKBAlzsLKqXmIKiaqKUUBOCs',
  content: 'The note that only the devices of the account read.',
};

async function sha256Hex(bytes) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// The exchange server behind the page: the control stream answers the account, directory and clipboard-info
// requests; a data stream takes a sealed put's raw bytes up to the empty end message, and answers a get with
// the members, the bytes and a close.
function exchangeServer(world) {
  return class ServerSocket {
    constructor(url, protocol) {
      this.url = url;
      this.protocol = protocol;
      this.readyState = 0;
      this.listeners = {};
      this.sent = [];
      this.raw = false;
      this.collected = [];
      world.sockets.push(this);
      setTimeout(() => {
        this.readyState = 1;
        this.emit('open');
      }, 0);
    }

    get bufferedAmount() {
      return 0;
    }

    addEventListener(type, handler) {
      (this.listeners[type] ??= []).push(handler);
    }

    emit(type, event = {}) {
      for (const handler of this.listeners[type] ?? []) handler(event);
    }

    deliver(bytes) {
      this.emit('message', { data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
    }

    send(bytes) {
      const data = new Uint8Array(bytes);
      if (this.raw) {
        if (data.length > 0) this.collected.push(data);
        else this.finishPut();
        return;
      }
      const message = decodeFrame(data);
      this.sent.push(message);
      world.frames.push(message);
      const replies = world.answer(message, this) ?? [];
      setTimeout(() => this.reply(replies), 0);
    }

    reply(replies) {
      for (const item of replies) {
        if (item === 'close') this.close(1000);
        else if (item instanceof Uint8Array) this.deliver(item);
        else this.deliver(encodeFrame(item, 262144));
      }
    }

    async finishPut() {
      this.raw = false;
      const all = new Uint8Array(this.collected.reduce((sum, part) => sum + part.length, 0));
      let at = 0;
      for (const part of this.collected) {
        all.set(part, at);
        at += part.length;
      }
      world.bytes = all;
      world.value = {
        clipId: 'i7er_7j5qbml0EVs4ab65A',
        size: all.length,
        sha256: await sha256Hex(all),
        storedAt: '2026-11-20T10:00:00Z',
        sourceDeviceId: world.selfId,
        sourceDeviceName: 'Test browser',
        kind: 'sealed',
        sealed: world.put.sealed,
      };
      this.reply([envelope('clipboard-stored', { clipId: world.value.clipId, sha256: world.value.sha256, storedAt: world.value.storedAt }), 'close']);
    }

    close(code = 1005) {
      if (this.readyState >= 2) return;
      this.readyState = 3;
      this.closedWith = code;
      this.emit('close', { code });
    }
  };
}

function world(phoneKey) {
  const state = { sockets: [], frames: [], kind: 'member', selfId: null, selfKem: null, control: null, put: null, value: null, bytes: null };
  const phone = 'phoneDeviceId000000000';
  const legacy = 'legacyDeviceId00000000';
  state.phone = phone;
  state.answer = (message, socket) => {
    const welcome = { account: 'carol', accountKind: state.kind, publicEndpoint: 'x', keepaliveSeconds: 120, features: ['directory', 'pairing', 'clipboard', 'sealed'], serverVersion: 'fake' };
    if (message.type === 'enroll') {
      state.selfId = message.deviceId;
      state.selfKem = message.e2eKey.kem;
      return [envelope('enrolled', { deviceToken: secrets.token, ...welcome })];
    }
    if (message.type === 'hello') return [envelope('welcome', welcome)];
    if (message.type === 'list') {
      state.control = socket;
      return [envelope('directory', {
        revision: 1,
        devices: [
          { deviceId: state.selfId, deviceName: 'Test browser', product: 'fms-web', presence: 'online', capabilities: ['e2e-v1'], e2eKey: { v: 1, kem: state.selfKem } },
          { deviceId: phone, deviceName: 'Phone', product: 'fms-android', presence: 'online', capabilities: ['e2e-v1'], e2eKey: { v: 1, kem: phoneKey } },
          { deviceId: legacy, deviceName: 'Old PC', product: 'fms-windows', presence: 'offline', lastSeen: '2026-10-07T12:00:00Z' },
        ],
        resources: [{ resourceId: 'resource00000000000001', deviceId: phone, kind: 'sftp-share', name: 'Camera roll', presence: 'online', access: { descriptor: 'FMSSFTP2:never-shown' } }],
        broadcasts: [{ broadcastId: 'broadcast0000000000001', deviceId: phone, title: 'Kitchen', mode: 'video' }],
      })];
    }
    if (message.type === 'clipboard-info') return [envelope('clipboard-state', state.value ? { value: state.value } : {})];
    if (message.type === 'clipboard-put') {
      state.put = message;
      socket.raw = true;
      return [envelope('clipboard-ready')];
    }
    if (message.type === 'clipboard-get') {
      if (!state.value) return [envelope('clipboard-empty'), 'close'];
      return [envelope('clipboard-value', state.value), state.bytes, 'close'];
    }
    return [];
  };
  return state;
}

function captureConsole(win, captured) {
  for (const method of ['debug', 'info', 'warn', 'error', 'log']) {
    const original = win.console[method].bind(win.console);
    win.console[method] = (...parts) => {
      captured.push(parts.map(String).join(' '));
      original(...parts);
    };
  }
}

async function signIn(win) {
  const doc = win.document;
  await waitFor(() => doc.getElementById('account-signin'), 'the sign-in form');
  doc.getElementById('account-login').value = 'carol';
  doc.getElementById('account-password').value = secrets.password;
  doc.querySelector('[data-command="account.signIn"]').click();
}

function deviceItem(doc, deviceId) {
  return doc.querySelector(`.device-item[data-device-id="${deviceId}"]`);
}

async function run() {
  if (replayChecks + pageChecks !== declaredChecks) throw new Error('declared count out of step with the checks');
  const read = async (name) => (await fetch(`vectors/${name}`)).json();
  const vectors = { directory: await read('directory-frames.json'), clipboard: await read('clipboard-frames.json'), e2e: await read('e2e-v1.json') };
  await runReplay({ vectors, check });

  await check('strings and help: every key in EN, RU and UK, the two new help entries included', () => {
    const missing = missingAccountKeys();
    assert(missing.length === 0, missing.join(', '));
    // missingHelpTexts takes every entry id: it also reports a text that no entry uses.
    const ids = helpEntries.map((entry) => entry.id);
    for (const id of ['account.devices', 'account.clipboard']) assert(ids.includes(id), `help entry ${id}`);
    const help = missingHelpTexts(ids, ['en', 'ru', 'uk']);
    assert(help.length === 0, help.join(', '));
  });

  const phonePair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const phoneKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', phonePair.publicKey)));
  for (const key of ['fms-web.preferences', 'fms-web.last-screen', 'fms-web.exchange-entry', 'fms-web.exchange-trust', 'fms-web.exchange-attachments']) localStorage.removeItem(key);
  const server = world(phoneKey);
  let win = await freshPage('#/exchange');
  let doc = win.document;
  const captured = [];
  captureConsole(win, captured);
  win.WebSocket = exchangeServer(server);
  const en = getAccountStrings('en');
  await signIn(win);

  await check('the device list: this browser first, presence in words, folders and broadcasts under their device, the states of item DR', async () => {
    await waitFor(() => doc.querySelectorAll('.device-item').length === 3, 'three devices');
    const first = doc.querySelector('.device-item');
    assertEqual(first.dataset.deviceId, server.selfId, 'this browser first');
    assert(first.querySelector('.device-self'), 'marked as this browser');
    assert(!first.querySelector('[data-command^="device.revoke."]'), 'this browser leaves by signing out');
    const phone = deviceItem(doc, server.phone);
    assert(phone.textContent.includes(en.devicesOnline), 'online in words');
    assert(phone.textContent.includes('Camera roll'), 'the folder under its device');
    assert(!doc.body.textContent.includes('never-shown'), 'access is never shown');
    const play = phone.querySelector('[data-command^="device.play."]');
    assertEqual(play.getAttribute('aria-disabled'), 'true', 'play visible and disabled');
    assertEqual(doc.getElementById(play.getAttribute('aria-describedby')).textContent, en.devicesPlayReason, 'with its reason');
    const legacy = deviceItem(doc, 'legacyDeviceId00000000');
    assertEqual(legacy.querySelector('.device-state').textContent, accountMessage('e2e-missing', 'en').what, 'e2e-missing row');
    assert(legacy.textContent.includes('Fast Media Sorter & Sharing for Windows'), 'program name of item CX');
  });

  await check('a changed push updates presence without a refresh', async () => {
    server.control.deliver(encodeFrame(envelope('changed', {
      revision: 2,
      upserts: { devices: [{ deviceId: server.phone, deviceName: 'Phone', product: 'fms-android', presence: 'offline', lastSeen: '2026-11-20T09:00:00Z', capabilities: ['e2e-v1'], e2eKey: { v: 1, kem: phoneKey } }] },
      removals: {},
    }), 262144));
    await waitFor(() => deviceItem(doc, server.phone)?.querySelector('.device-presence')?.textContent.startsWith('Offline, last seen'), 'offline with last seen');
  });

  await check('revoke asks, sends revoke for that device, and the removal takes it off the list', async () => {
    deviceItem(doc, server.phone).querySelector(`[data-command="device.revoke.${server.phone}"]`).click();
    const confirm = await waitFor(() => doc.querySelector('dialog[open] [data-command="account.confirm"]'), 'the confirmation');
    assert(doc.querySelector('dialog[open]').textContent.includes('Phone'), 'the dialog names the device');
    confirm.click();
    await waitFor(() => server.frames.some((m) => m.type === 'revoke' && m.deviceId === server.phone), 'the revoke frame');
    server.control.deliver(encodeFrame(envelope('changed', { revision: 3, upserts: {}, removals: { deviceIds: [server.phone], resourceIds: ['resource00000000000001'], broadcastIds: ['broadcast0000000000001'] } }), 262144));
    await waitFor(() => !deviceItem(doc, server.phone), 'the device gone');
  });

  await check('a dropped file is sent sealed: the put names no type and no name in clear, the server holds no clear byte', async () => {
    const section = await waitFor(() => doc.getElementById('account-clipboard'), 'the clipboard section');
    assert(doc.querySelector('[data-command="clipboard.send"]') && doc.querySelector('[data-command="clipboard.get"]'), 'actions offered to a member');
    const transfer = new win.DataTransfer();
    transfer.items.add(new win.File([secrets.content], 'note.txt', { type: 'text/plain' }));
    section.dispatchEvent(new win.DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
    await waitFor(() => server.value, 'the stored value');
    assertEqual(JSON.stringify(Object.keys(server.put)), '["schemaVersion","type","kind","size","sealed"]', 'put members');
    assert(server.put.sealed.keys.some((key) => key.to === server.selfId), 'sealed for this browser too');
    assert(!new TextDecoder().decode(server.bytes).includes('only the devices'), 'no clear byte on the server');
    await waitFor(() => doc.body.textContent.includes(en.clipboardSent), 'the sent notice');
  });

  await check('get brings the value back, checked, and offers to save it', async () => {
    doc.querySelector('[data-command="clipboard.get"]').click();
    const received = await waitFor(() => doc.getElementById('clipboard-received'), 'the received value');
    assert(received.textContent.includes('note.txt'), 'the name from the box');
    assert(received.querySelector('[data-command="clipboard.save"]'), 'save offered');
    assert(doc.getElementById('clipboard-state').textContent.includes('note.txt'), 'the state line names it');
  });

  await check('a guest account sees its devices and no clipboard action', async () => {
    for (const key of ['fms-web.exchange-entry', 'fms-web.exchange-trust', 'fms-web.exchange-attachments']) localStorage.removeItem(key);
    server.kind = 'guest';
    win = await freshPage('#/exchange');
    doc = win.document;
    captureConsole(win, captured);
    win.WebSocket = exchangeServer(server);
    await signIn(win);
    await waitFor(() => doc.querySelectorAll('.device-item').length > 0, 'the guest device list');
    const section = await waitFor(() => doc.getElementById('account-clipboard'), 'the clipboard section');
    assert(section.textContent.includes(en.clipboardGuest), 'the guest line');
    assert(!doc.querySelector('[data-command="clipboard.send"]'), 'no send action');
  });

  await check('no password, token or clipboard content in the console, the storage or the page', () => {
    const places = [captured.join('\n'), JSON.stringify({ ...win.localStorage }), doc.documentElement.outerHTML];
    for (const secret of Object.values(secrets)) {
      for (const place of places) assert(!place.includes(secret), `found ${secret.slice(0, 4)}..`);
    }
    assert(captured.some((line) => line.includes('clipboard sent')), 'the console was captured');
  });

  for (const key of ['fms-web.preferences', 'fms-web.last-screen', 'fms-web.exchange-entry', 'fms-web.exchange-trust', 'fms-web.exchange-attachments']) localStorage.removeItem(key);

  const counted = executed === declaredChecks;
  const verdict = failures === 0 && counted
    ? `SMOKE: PASS (${executed} checks)`
    : `SMOKE: FAIL (${failures} failed, ${executed} of ${declaredChecks} executed)`;
  results.textContent = [...lines, verdict].join('\n');
  if (verdict.startsWith('SMOKE: PASS')) console.info(verdict);
  else console.error(verdict);
}

run().catch((error) => {
  results.textContent = [...lines, `FAIL unhandled: ${error}`, 'SMOKE: FAIL'].join('\n');
  console.error(`SMOKE: FAIL (${error})`);
});
