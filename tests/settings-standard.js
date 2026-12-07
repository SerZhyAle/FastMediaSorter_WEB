// Browser release-tier smoke page for FMSWEB-0096 (matrix row 151 / F151; DEVICE-EXCHANGE 1.28).
// Replays settings-standard-v2 vectors in browser WebCrypto and tests the real #/exchange UI over a fake WebSocket server.

import { decodeFrame, encodeFrame } from '../web/data/exchange-frame.js';
import { fromBase64Url, toBase64Url } from '../web/data/e2e/bytes.js';
import { getAccountStrings } from '../web/app/account-strings.js';
import { settingsStandardHonestText } from '../web/app/account-messages.js';
import { openSettingsStandard } from '../web/app/settings-standard.js';

const smokeClock = 'real';
const declaredChecks = 8;
const results = document.getElementById('results');
const frame = document.getElementById('page');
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
  for (let tries = 0; tries < 200; tries += 1) {
    const value = probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function loadPage(hash) {
  return new Promise((resolve) => {
    frame.addEventListener('load', () => resolve(frame.contentWindow), { once: true });
    frame.src = `../web/index.html${hash}`;
  });
}

function fromHex(text) {
  return Uint8Array.from(text.match(/../g), (pair) => parseInt(pair, 16));
}

async function importVectorDevice(dev) {
  const publicKey = fromBase64Url(dev.e2eKey.kem);
  const privateKey = await crypto.subtle.importKey(
    'jwk',
    {
      kty: 'EC',
      crv: 'P-256',
      ext: false,
      key_ops: ['deriveBits'],
      x: toBase64Url(publicKey.subarray(1, 33)),
      y: toBase64Url(publicKey.subarray(33)),
      d: toBase64Url(fromHex(dev.privateKey)),
    },
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits'],
  );
  return { deviceId: dev.deviceId, publicKey, privateKey, e2eKey: dev.e2eKey };
}

function serverSocket(log, answer) {
  return class ServerSocket {
    constructor(url, protocol) {
      this.url = url;
      this.protocol = protocol;
      this.readyState = 0;
      this.listeners = {};
      this.sent = [];
      log.push(this);
      setTimeout(() => {
        this.readyState = 1;
        this.emit('open');
      }, 0);
    }

    addEventListener(type, handler) {
      (this.listeners[type] ??= []).push(handler);
    }

    emit(type, event = {}) {
      for (const handler of this.listeners[type] ?? []) handler(event);
    }

    send(bytes) {
      const message = decodeFrame(new Uint8Array(bytes));
      this.sent.push(message);
      const replies = answer(message) ?? [];
      setTimeout(() => {
        for (const reply of replies) {
          const body = encodeFrame(reply, 262144);
          this.emit('message', { data: body.buffer });
        }
      }, 0);
    }

    close() {
      if (this.readyState >= 2) return;
      this.readyState = 3;
      this.emit('close', { code: 1000 });
    }
  };
}

function clearStorage() {
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith('fms-web.')) localStorage.removeItem(key);
  }
}

async function run() {
  const readVec = async (name) => (await fetch(`vectors/settings-standard-v2/${name}`)).json();
  const [devicesVec, payloadRespVec, expectedClearVec] = await Promise.all([
    readVec('00-test-devices.json'),
    readVec('04-get-standard-sealed-payload-response.json'),
    readVec('08-clear-payload-expected.json'),
  ]);

  await check('WebCrypto opens settings-standard-v2 payload on dev-web-a and dev-web-b and rejects dev-web-new', async () => {
    const devA = await importVectorDevice(devicesVec.devices[0]);
    const devB = await importVectorDevice(devicesVec.devices[1]);
    const devNew = await importVectorDevice(devicesVec.devices[2]);
    for (const dev of [devA, devB]) {
      const opened = await openSettingsStandard({
        appId: payloadRespVec.appId,
        formatVersion: payloadRespVec.formatVersion,
        settingsPayload: payloadRespVec.settingsPayload,
        self: dev,
        senderTrustStatus: (from, fromKey) => (
          from === devA.deviceId && toBase64Url(fromKey) === devA.e2eKey.kem ? 'trusted' : 'unknown'
        ),
      });
      assert(opened.ok, `${dev.deviceId} opened`);
      assertEqual(JSON.stringify(opened.clearPayload), JSON.stringify(expectedClearVec.clearPayload), 'clear payload');
    }
    const denied = await openSettingsStandard({
      appId: payloadRespVec.appId,
      formatVersion: payloadRespVec.formatVersion,
      settingsPayload: payloadRespVec.settingsPayload,
      self: devNew,
      senderTrustStatus: () => 'trusted',
    });
    assertEqual(denied.code, 'settings-not-addressed', 'unaddressed device');
  });

  clearStorage();
  const x = `${location.hostname}:${location.port || '80'}`;
  let features = ['directory', 'sealed', 'settings', 'settings-sealed'];
  let storedRecord = null;
  let selfDevice = null;

  const win = await loadPage('#/exchange');
  const doc = win.document;
  const sockets = [];
  win.WebSocket = serverSocket(sockets, (message) => {
    const welcome = {
      account: 'alice',
      accountKind: 'member',
      publicEndpoint: x,
      keepaliveSeconds: 120,
      features,
      serverVersion: 'fake',
    };
    if (message.type === 'enroll') {
      selfDevice = {
        deviceId: message.deviceId,
        deviceName: message.deviceName,
        product: message.product,
        capabilities: message.capabilities,
        e2eKey: message.e2eKey,
        presence: 'online',
      };
      return [{ schemaVersion: 2, type: 'enrolled', deviceToken: 'tok-settings-std-test-00000000000000000000', ...welcome }];
    }
    if (message.type === 'hello') return [{ schemaVersion: 2, type: 'welcome', ...welcome }];
    if (message.type === 'list') return [{ schemaVersion: 2, type: 'directory', revision: 1, devices: selfDevice ? [selfDevice] : [], resources: [], broadcasts: [] }];
    if (message.type === 'settings_save_standard') {
      storedRecord = { appId: message.appId, formatVersion: message.formatVersion, settingsPayload: message.settingsPayload, updatedAt: '2026-12-02T01:00:00Z' };
      return [{ schemaVersion: 2, type: 'settings_saved', appId: message.appId, version: 1, updatedAt: storedRecord.updatedAt }];
    }
    if (message.type === 'settings_get_standard') {
      if (!storedRecord) return [{ schemaVersion: 2, type: 'refused', reason: 'not-found' }];
      return [{ schemaVersion: 2, type: 'settings_standard_payload', ...storedRecord }];
    }
    return [];
  });

  await check('signing in shows Settings standard section with verbatim honest disclosure and zero frames sent on connect', async () => {
    await waitFor(() => doc.getElementById('account-signin'), 'sign-in form');
    doc.getElementById('account-login').value = 'alice';
    doc.getElementById('account-password').value = 'Passw0rdTest';
    doc.querySelector('[data-command="account.signIn"]').click();
    const section = await waitFor(() => doc.getElementById('account-settings-standard'), 'settings standard section');
    assert(section.textContent.includes(settingsStandardHonestText('en')), 'verbatim honest disclosure');
    const sentTypes = sockets.flatMap((s) => s.sent.map((m) => m.type));
    assert(!sentTypes.includes('settings_get_standard'), 'no get on connect');
    assert(!sentTypes.includes('settings_save_standard'), 'no save on connect');
  });

  await check('Save as STANDARD opens group dialog, confirms, and sends sealed formatVersion 2 payload', async () => {
    doc.querySelector('[data-command="settingsStandard.save"]').click();
    const dlg = await waitFor(() => doc.querySelector('dialog.settings-standard-dialog[open]'), 'save dialog');
    const confirmBtn = dlg.querySelector('[data-command="settingsStandard.confirm"]');
    confirmBtn.click();
    // The same status line first says "Saving.." while the save is in flight; wait for the saved words.
    const savedWords = getAccountStrings('en').settingsStandardSaved.split('{')[0];
    const status = await waitFor(() => {
      const el = doc.getElementById('settings-standard-status');
      return el && el.textContent.includes(savedWords) ? el : null;
    }, 'saved status');
    assert(status.textContent.includes('1'), 'version 1 reported');
    assert(storedRecord && storedRecord.formatVersion === 2, 'formatVersion 2 sent');
    assert(!storedRecord.settingsPayload.includes('"language"'), 'payload is sealed');
  });

  await check('Read STANDARD applies ticked groups while preserving unticked local state', async () => {
    localStorage.setItem('fms-web.slideshow-interval', JSON.stringify(25));
    doc.querySelector('[data-command="settingsStandard.read"]').click();
    const dlg = await waitFor(() => doc.querySelector('dialog.settings-standard-dialog[open]'), 'read dialog');
    const slideBox = dlg.querySelector('#settings-standard-group-slideshow');
    slideBox.click();
    dlg.querySelector('[data-command="settingsStandard.confirm"]').click();
    const status = await waitFor(() => {
      const el = doc.getElementById('settings-standard-status');
      return el && el.textContent.includes(getAccountStrings('en').settingsStandardReadDone.split('{')[0]) ? el : null;
    }, 'read status');
    assert(status, 'read notice shown');
    assertEqual(JSON.parse(localStorage.getItem('fms-web.slideshow-interval')), 25, 'unticked slideshow preserved');
  });

  await check('F1 context help covers account.settingsStandard', async () => {
    const saveBtn = doc.querySelector('[data-command="settingsStandard.save"]');
    saveBtn.focus();
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'F1', code: 'F1', bubbles: true, cancelable: true }));
    const layer = await waitFor(() => doc.querySelector('.help-layer'), 'help layer');
    assert(layer.querySelector('[data-entry="account.settingsStandard"]'), 'help entry present');
    // The key goes where a real press goes: the focused mark inside the layer, which takes Escape first.
    assert(layer.contains(doc.activeElement), 'focus inside the help layer');
    doc.activeElement.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
    await waitFor(() => !doc.querySelector('.help-layer'), 'help layer closed');
  });

  for (const width of [360, 768, 1280]) {
    await check(`settings standard section fits ${width}px without horizontal overflow`, () => {
      frame.style.inlineSize = `${width}px`;
      assert(doc.documentElement.scrollWidth <= width + 1, `no horizontal overflow at ${width}px`);
    });
  }
  frame.style.removeProperty('inline-size');

  clearStorage();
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
