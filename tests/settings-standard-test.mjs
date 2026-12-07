// Fast Node verification suite for FMSWEB-0096 (matrix row 151; register F151; DEVICE-EXCHANGE 1.28 section 52):
// verifies SHA-256 of settings-standard-v2 vectors against PROVENANCE.txt, replays rung 1 vectors 00..08,
// exercises all item HC conformance cases (15..24), same-product recipient selection, interrupted operations,
// EN/RU/UK strings/messages/honest text/help parity, and headless DOM save/read group dialogs.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applySettingsStandardGroups,
  buildClearSettingsPayload,
  createSettingsStandardSession,
  MAX_CLEAR_PAYLOAD_BYTES,
  MAX_SEALED_PAYLOAD_BYTES,
  openSettingsStandard,
  sealSettingsStandard,
  SETTINGS_APP_ID,
  SETTINGS_GROUPS,
  SETTINGS_PRODUCT,
} from '../web/app/settings-standard.js';
import { createDirectoryModel, createDirectorySession } from '../web/app/directory.js';
import { accountMessage, settingsStandardHonestText } from '../web/app/account-messages.js';
import { getAccountStrings, missingAccountKeys } from '../web/app/account-strings.js';
import { helpEntries } from '../web/app/help.js';
import { missingHelpTexts } from '../web/app/help-text.js';
import { createAccountView } from '../web/ui/account-view.js';
import { boxContext, sealBox } from '../web/data/e2e/sealed-box.js';
import { fromBase64Url, toBase64Url, utf8 } from '../web/data/e2e/bytes.js';
import { settingsGetStandardEnvelope, settingsSaveStandardEnvelope } from '../web/data/account-stream.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vecDir = path.join(rootDir, 'tests/vectors/settings-standard-v2');

let passed = 0;
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
  } catch (error) {
    failures.push(`${name}: ${error?.stack || error?.message || error}`);
  }
}

async function loadJson(file) {
  return JSON.parse(await fs.readFile(path.join(vecDir, file), 'utf8'));
}

function fromHex(hex) {
  return Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16));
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

function makeMemStore(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, structuredClone(v)]));
  return {
    map,
    readValue(key, fallback) {
      return map.has(key) ? structuredClone(map.get(key)) : fallback;
    },
    writeValue(key, value) {
      map.set(key, structuredClone(value));
      return true;
    },
    removeValue(key) {
      map.delete(key);
      return true;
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
          if (sel === 'input[type="checkbox"]') return node.tagName === 'INPUT' && node.type === 'checkbox';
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
    };
    return el;
  }
  const doc = {
    activeElement: null,
    createElement: createNode,
    createElementNS: (_ns, tag) => createNode(tag),
  };
  return doc;
}

await check('Provenance SHA-256 matches all 9 vector files in tests/vectors/settings-standard-v2/', async () => {
  const provenance = await fs.readFile(path.join(vecDir, 'PROVENANCE.txt'), 'utf8');
  const entries = [...provenance.matchAll(/^([0-9a-f]{64})\s{2}(\S+)$/gm)];
  assert.equal(entries.length, 9, 'expected 9 SHA-256 lines in PROVENANCE.txt');
  for (const [, expectedHash, filename] of entries) {
    const bytes = await fs.readFile(path.join(vecDir, filename));
    const actualHash = crypto.createHash('sha256').update(bytes).digest('hex');
    assert.equal(actualHash, expectedHash, `SHA-256 mismatch for ${filename}`);
  }
});

const devicesVec = await loadJson('00-test-devices.json');
const saveVec = await loadJson('01-save-standard-sealed-request.json');
const savedRespVec = await loadJson('02-save-standard-response.json');
const getVec = await loadJson('03-get-standard-request.json');
const payloadRespVec = await loadJson('04-get-standard-sealed-payload-response.json');
const refusedV1Vec = await loadJson('05-refused-web-plaintext-incompatible.json');
const refusedInvalidVec = await loadJson('06-refused-sealed-invalid-payload.json');
const exclusionManifest = await loadJson('07-web-exclusion-manifest.json');
const expectedClearVec = await loadJson('08-clear-payload-expected.json');

const webA = await importVectorDevice(devicesVec.devices.find((d) => d.deviceId === 'dev-web-a'));
const webB = await importVectorDevice(devicesVec.devices.find((d) => d.deviceId === 'dev-web-b'));
const webNew = await importVectorDevice(devicesVec.devices.find((d) => d.deviceId === 'dev-web-new'));
const webTampered = await importVectorDevice(devicesVec.devices.find((d) => d.deviceId === 'dev-web-tampered'));

await check('Case 15: vectors 01 and 04 open identically on dev-web-a and dev-web-b matching 08-clear-payload-expected', async () => {
  assert.equal(saveVec.appId, SETTINGS_APP_ID);
  assert.equal(saveVec.formatVersion, 2);
  assert.equal(savedRespVec.type, 'settings_saved');
  assert.equal(getVec.type, 'settings_get_standard');
  assert.equal(refusedV1Vec.reason, 'version-incompatible');
  assert.equal(refusedInvalidVec.reason, 'invalid-payload');

  for (const recipient of [webA, webB]) {
    const res = await openSettingsStandard({
      appId: payloadRespVec.appId,
      formatVersion: payloadRespVec.formatVersion,
      settingsPayload: payloadRespVec.settingsPayload,
      self: recipient,
      senderTrustStatus: (from, fromKey) => (
        from === webA.deviceId && toBase64Url(fromKey) === webA.e2eKey.kem ? 'trusted' : 'unknown'
      ),
    });
    assert.equal(res.ok, true, `${recipient.deviceId} must open vector 04`);
    assert.deepEqual(res.clearPayload, expectedClearVec.clearPayload);
  }
});

await check('Case 16 & 17: formatVersion 1 plaintext rejected on read; oversized, malformed, empty/41-key boxes refused', async () => {
  const v1Read = await openSettingsStandard({
    appId: 'fms_web',
    formatVersion: 1,
    settingsPayload: JSON.stringify({ version: 1, groups: { preferences: { theme: 'dark' } } }),
    self: webA,
    senderTrustStatus: () => 'trusted',
  });
  assert.equal(v1Read.ok, false);
  assert.equal(v1Read.code, 'sealed-failed');

  const v3Read = await openSettingsStandard({
    appId: 'fms_web',
    formatVersion: 3,
    settingsPayload: payloadRespVec.settingsPayload,
    self: webA,
    senderTrustStatus: () => 'trusted',
  });
  assert.equal(v3Read.ok, false);
  assert.equal(v3Read.code, 'format-unsupported');

  const clearTooBig = { version: 1, groups: { preferences: { blob: 'a'.repeat(MAX_CLEAR_PAYLOAD_BYTES) } } };
  const sealOver = await sealSettingsStandard({ clearPayload: clearTooBig, sender: webA, recipients: [webA] });
  assert.equal(sealOver.ok, false);
  assert.equal(sealOver.reason, 'clear-payload-too-large');

  const outerTooBig = 'x'.repeat(MAX_SEALED_PAYLOAD_BYTES + 1);
  const openOver = await openSettingsStandard({
    appId: 'fms_web',
    formatVersion: 2,
    settingsPayload: outerTooBig,
    self: webA,
    senderTrustStatus: () => 'trusted',
  });
  assert.equal(openOver.ok, false);
  assert.equal(openOver.code, 'sealed-failed');

  const parsedOuter = JSON.parse(payloadRespVec.settingsPayload);
  const emptyKeys = { version: 2, sealed: { ...parsedOuter.sealed, keys: [] } };
  const openEmptyKeys = await openSettingsStandard({
    appId: 'fms_web',
    formatVersion: 2,
    settingsPayload: JSON.stringify(emptyKeys),
    self: webA,
    senderTrustStatus: () => 'trusted',
  });
  assert.equal(openEmptyKeys.ok, false);

  const tooManyKeys = {
    version: 2,
    sealed: { ...parsedOuter.sealed, keys: Array.from({ length: 41 }, () => parsedOuter.sealed.keys[0]) },
  };
  const openManyKeys = await openSettingsStandard({
    appId: 'fms_web',
    formatVersion: 2,
    settingsPayload: JSON.stringify(tooManyKeys),
    self: webA,
    senderTrustStatus: () => 'trusted',
  });
  assert.equal(openManyKeys.ok, false);
});

await check('Case 20, 21, 22: settings-not-addressed, wrong context, tampered ct, and key-changed leave local store untouched', async () => {
  // Case 20: dev-web-new not in box.keys -> settings-not-addressed
  const unaddressed = await openSettingsStandard({
    appId: payloadRespVec.appId,
    formatVersion: payloadRespVec.formatVersion,
    settingsPayload: payloadRespVec.settingsPayload,
    self: webNew,
    senderTrustStatus: () => 'trusted',
  });
  assert.equal(unaddressed.ok, false);
  assert.equal(unaddressed.code, expectedClearVec.negativeChecks.unaddressedDevice.expectedState);

  // Case 21a: wrong context settings:fms_win -> sealed-failed
  const wrongCtxBox = await sealBox({
    payload: expectedClearVec.clearPayload,
    context: boxContext.settings('fms_win'),
    sender: webA,
    recipients: [webA],
  });
  const wrongCtx = await openSettingsStandard({
    appId: 'fms_web',
    formatVersion: 2,
    settingsPayload: JSON.stringify({ version: 2, sealed: wrongCtxBox.box }),
    self: webA,
    senderTrustStatus: () => 'trusted',
  });
  assert.equal(wrongCtx.ok, false);
  assert.equal(wrongCtx.code, expectedClearVec.negativeChecks.wrongContext.expectedState);

  // Case 21b: 1-byte tampered ct -> sealed-failed
  const tamperedOuter = JSON.parse(payloadRespVec.settingsPayload);
  const ctChars = tamperedOuter.settingsPayload ? [] : [...tamperedOuter.sealed.ct];
  ctChars[0] = ctChars[0] === 'A' ? 'B' : 'A';
  tamperedOuter.sealed.ct = ctChars.join('');
  const tamperedRes = await openSettingsStandard({
    appId: 'fms_web',
    formatVersion: 2,
    settingsPayload: JSON.stringify(tamperedOuter),
    self: webA,
    senderTrustStatus: () => 'trusted',
  });
  assert.equal(tamperedRes.ok, false);
  assert.equal(tamperedRes.code, expectedClearVec.negativeChecks.tamperedCiphertext.expectedState);

  // Case 22: mismatched TOFU key -> key-changed; unknown sender -> sealed-failed
  const trustMap = new Map([[webA.deviceId, webTampered.e2eKey.kem]]);
  const dirModel = createDirectoryModel({ selfId: webB.deviceId, selfKey: webB.publicKey, trust: trustMap });
  const keyChangedRes = await openSettingsStandard({
    appId: payloadRespVec.appId,
    formatVersion: payloadRespVec.formatVersion,
    settingsPayload: payloadRespVec.settingsPayload,
    self: webB,
    senderTrustStatus: (from, fromKey) => dirModel.senderTrustStatus(from, fromKey),
  });
  assert.equal(keyChangedRes.ok, false);
  assert.equal(keyChangedRes.code, expectedClearVec.negativeChecks.mismatchedFromKey.expectedState);

  const unknownSenderRes = await openSettingsStandard({
    appId: payloadRespVec.appId,
    formatVersion: payloadRespVec.formatVersion,
    settingsPayload: payloadRespVec.settingsPayload,
    self: webB,
    senderTrustStatus: () => 'unknown',
  });
  assert.equal(unknownSenderRes.ok, false);
  assert.equal(unknownSenderRes.code, 'sealed-failed');
});

await check('Case 23: all 18 mandatory exclusions absent before sealing and ignored if injected; partial groups preserve local keys', () => {
  const poisonStore = makeMemStore({
    preferences: { language: 'ru', theme: 'dark', inputProfile: 'touch', size: 1.25 },
    'slideshow-interval': 8,
  });
  for (const excl of exclusionManifest.mandatoryLocalExclusions) {
    poisonStore.writeValue(excl, 'SECRET-POISON');
  }
  const built = buildClearSettingsPayload({
    selectedGroups: exclusionManifest.exchangeableSettingGroups,
    store: poisonStore,
  });
  assert.equal(built.ok, true);
  assert.deepEqual(Object.keys(built.payload.groups), exclusionManifest.exchangeableSettingGroups);
  const serialized = JSON.stringify(built.payload);
  for (const excl of exclusionManifest.mandatoryLocalExclusions) {
    assert.equal(serialized.includes(`"${excl}"`), false, `excluded key ${excl} leaked into clear payload`);
  }
  assert.equal(serialized.includes('SECRET-POISON'), false);

  // Inject exclusions inside an inbound opened payload and tick only preferences + slideshow
  const injected = {
    version: 1,
    groups: {
      deviceKey: { private_key: 'evil' },
      preferences: {
        language: 'uk',
        passwords: 'hack',
        deviceKey: 'hack',
        unknownSetting: 42,
      },
      slideshow: { interval: 15, folderHandles: 'hack' },
      'local-view': { mode: 'list' },
    },
  };
  const applied = applySettingsStandardGroups({
    clearPayload: injected,
    selectedGroups: ['preferences', 'slideshow'],
    store: poisonStore,
  });
  assert.deepEqual(applied.appliedGroups, ['preferences', 'slideshow']);
  assert.ok(applied.ignoredExclusions >= 4);
  assert.equal(poisonStore.readValue('preferences', {}).language, 'uk');
  // Absent keys in incoming preferences preserve local values
  assert.equal(poisonStore.readValue('preferences', {}).theme, 'dark');
  assert.equal(poisonStore.readValue('preferences', {}).size, 1.25);
  assert.equal(poisonStore.readValue('slideshow-interval', 0), 15);
  // Unticked local-view was not written
  assert.equal(poisonStore.map.has('local-view'), false);
  // Excluded keys untouched
  assert.equal(poisonStore.readValue('deviceKey', ''), 'SECRET-POISON');
});

await check('Item GZ: recipientsForProduct filters to fms-web only, excludes untrusted/missing e2e, keeps self, caps at 40', () => {
  const dir = createDirectoryModel({ selfId: webA.deviceId, selfKey: webA.publicKey });
  const peerDevices = [
    {
      deviceId: 'win-peer',
      product: 'fms-windows',
      capabilities: ['e2e-v1'],
      e2eKey: webNew.e2eKey,
      presence: 'online',
    },
    {
      deviceId: 'web-no-e2e',
      product: SETTINGS_PRODUCT,
      capabilities: [],
      presence: 'online',
    },
  ];
  for (let i = 0; i < 45; i += 1) {
    peerDevices.push({
      deviceId: `peer-web-${String(i).padStart(2, '0')}`,
      product: SETTINGS_PRODUCT,
      capabilities: ['e2e-v1'],
      e2eKey: webB.e2eKey,
      presence: i === 44 ? 'online' : 'offline',
      lastSeen: `2026-12-01T00:${String(i).padStart(2, '0')}:00Z`,
    });
  }
  dir.applyDirectory({ revision: 1, devices: peerDevices, resources: [], broadcasts: [] });
  // Change key for peer-web-43 to trigger key-changed exclusion
  dir.applyChanged({
    revision: 2,
    upserts: {
      devices: [{
        deviceId: 'peer-web-43',
        product: SETTINGS_PRODUCT,
        capabilities: ['e2e-v1'],
        e2eKey: webTampered.e2eKey,
        presence: 'online',
      }],
    },
  });
  const recipients = dir.recipientsForProduct(SETTINGS_PRODUCT);
  assert.equal(recipients.length, 40);
  assert.equal(recipients[0].deviceId, webA.deviceId, 'self always included first');
  assert.ok(!recipients.some((r) => r.deviceId === 'win-peer'), 'non-fms-web excluded');
  assert.ok(!recipients.some((r) => r.deviceId === 'web-no-e2e'), 'e2e-missing excluded');
  assert.ok(!recipients.some((r) => r.deviceId === 'peer-web-43'), 'key-changed excluded');
  assert.ok(recipients.some((r) => r.deviceId === 'peer-web-44'), 'most recent online web peer included');
});

await check('Case 18 & 24 + Item ER: feature gating, round-trip session, interrupted read/save, and post-read independence', async () => {
  const sentRequests = [];
  const storeA = makeMemStore({
    preferences: { language: 'ru', theme: 'dark', inputProfile: 'pointer', size: 1.25 },
    'slideshow-interval': 12,
  });
  const storeB = makeMemStore({
    preferences: { language: 'en', theme: 'light', inputProfile: 'touch', size: 1 },
    'slideshow-interval': 5,
  });
  const metaA = makeMemStore();
  const metaB = makeMemStore();
  let serverRecord = null;
  let welcomeFeatures = ['directory', 'sealed', 'settings', 'settings-sealed'];
  let kind = 'member';
  let dropNext = false;

  const accountControl = (selfDev) => ({
    self: () => selfDev,
    identity: () => ({ host: 'ex.local:443', login: 'alice' }),
    welcome: () => ({ features: welcomeFeatures }),
    accountKind: () => kind,
    async request(msg, answer) {
      sentRequests.push(msg);
      if (dropNext) {
        dropNext = false;
        return null;
      }
      if (msg.type === 'list') {
        return {
          kind: 'answer',
          message: {
            type: 'directory',
            revision: 1,
            devices: [
              { deviceId: webA.deviceId, product: SETTINGS_PRODUCT, capabilities: ['e2e-v1'], e2eKey: webA.e2eKey, presence: 'online' },
              { deviceId: webB.deviceId, product: SETTINGS_PRODUCT, capabilities: ['e2e-v1'], e2eKey: webB.e2eKey, presence: 'online' },
            ],
            resources: [],
            broadcasts: [],
          },
        };
      }
      if (msg.type === 'settings_save_standard') {
        assert.equal(msg.appId, 'fms_web');
        assert.equal(msg.formatVersion, 2);
        const outer = JSON.parse(msg.settingsPayload);
        assert.equal(outer.version, 2);
        serverRecord = { appId: msg.appId, formatVersion: msg.formatVersion, settingsPayload: msg.settingsPayload, version: 1, updatedAt: '2026-12-02T01:00:00Z' };
        return { kind: 'answer', message: { type: 'settings_saved', appId: 'fms_web', version: 1, updatedAt: serverRecord.updatedAt } };
      }
      if (msg.type === 'settings_get_standard') {
        if (!serverRecord) return { kind: 'refused', reason: 'not-found' };
        return { kind: 'answer', message: { type: 'settings_standard_payload', ...serverRecord } };
      }
      throw new Error(`unexpected ${msg.type} (${answer})`);
    },
  });

  const dirCtrlB = { ...accountControl(webB), post: () => true };
  const dirB = createDirectorySession({
    control: dirCtrlB,
    store: { loadTrust: () => new Map([[webA.deviceId, webA.e2eKey.kem]]), saveTrust: () => {} },
    attachmentsStore: { load: () => ({ autoAttach: false, seen: [], attached: [] }), save: () => {} },
  });
  await dirB.online();
  sentRequests.length = 0;
  // Seed dirA directory with webB
  const dirModelA = createDirectoryModel({ selfId: webA.deviceId, selfKey: webA.publicKey });
  dirModelA.applyDirectory({
    revision: 1,
    devices: [
      { deviceId: webA.deviceId, product: SETTINGS_PRODUCT, capabilities: ['e2e-v1'], e2eKey: webA.e2eKey, presence: 'online' },
      { deviceId: webB.deviceId, product: SETTINGS_PRODUCT, capabilities: ['e2e-v1'], e2eKey: webB.e2eKey, presence: 'online' },
    ],
  });
  const dirShimA = { recipientsForProduct: (p) => dirModelA.recipientsForProduct(p), senderTrustStatus: (f, k) => dirModelA.senderTrustStatus(f, k) };

  const stdA = createSettingsStandardSession({
    account: accountControl(webA),
    directory: dirShimA,
    store: storeA,
    metaStore: { load: (h, l) => metaA.readValue(`${h}|${l}`, {}), save: (h, l, m) => metaA.writeValue(`${h}|${l}`, m) },
    now: () => '2026-12-02T01:00:00Z',
  });
  let appliedCount = 0;
  const stdB = createSettingsStandardSession({
    account: accountControl(webB),
    directory: dirB,
    store: storeB,
    metaStore: { load: (h, l) => metaB.readValue(`${h}|${l}`, {}), save: (h, l, m) => metaB.writeValue(`${h}|${l}`, m) },
    onApplied: () => { appliedCount += 1; },
    now: () => '2026-12-02T01:05:00Z',
  });

  // Case 18: missing settings-sealed sends 0 frames
  welcomeFeatures = ['directory', 'sealed', 'settings'];
  stdA.online();
  assert.equal(stdA.state.availability, 'not-offered');
  assert.equal(await stdA.save(['preferences']), false);
  assert.equal(sentRequests.length, 0);

  // Missing sealed -> server-no-e2e
  welcomeFeatures = ['directory', 'settings', 'settings-sealed'];
  stdA.online();
  assert.equal(stdA.state.availability, 'server-no-e2e');
  assert.equal(await stdA.read(['preferences']), false);
  assert.equal(sentRequests.length, 0);

  // Guest -> guest
  welcomeFeatures = ['directory', 'sealed', 'settings', 'settings-sealed'];
  kind = 'guest';
  stdA.online();
  assert.equal(stdA.state.availability, 'guest');
  assert.equal(await stdA.save(['preferences']), false);
  assert.equal(sentRequests.length, 0);

  // Full ok round trip A -> B
  kind = 'member';
  stdA.online();
  stdB.online();
  assert.equal(sentRequests.length, 0, 'online() sends zero frames (Case 24)');

  assert.equal(await stdA.save(['preferences', 'slideshow']), true);
  assert.equal(stdA.state.lastSavedAt, '2026-12-02T01:00:00Z');
  assert.equal(stdA.state.lastVersion, 1);

  // Interrupted read leaves B untouched
  dropNext = true;
  assert.equal(await stdB.read(['preferences']), false);
  assert.equal(stdB.state.message.id, 'unanswered');
  assert.equal(storeB.readValue('preferences', {}).language, 'en');
  assert.equal(appliedCount, 0);

  // Read preferences only (leaving slideshow untouched on B)
  assert.equal(await stdB.read(['preferences']), true);
  assert.equal(appliedCount, 1);
  assert.equal(storeB.readValue('preferences', {}).language, 'ru');
  assert.equal(storeB.readValue('preferences', {}).theme, 'dark');
  assert.equal(storeB.readValue('slideshow-interval', 0), 5, 'unticked slideshow unchanged');

  // Case 24: local edits after read send 0 frames
  const reqCountAfterRead = sentRequests.length;
  storeB.writeValue('preferences', { language: 'uk', theme: 'light', inputProfile: 'touch', size: 1 });
  assert.equal(sentRequests.length, reqCountAfterRead);

  // Envelope builders match spec
  assert.equal(settingsSaveStandardEnvelope({ appId: 'fms_web', formatVersion: 2, settingsPayload: '{}' }).type, 'settings_save_standard');
  assert.equal(settingsGetStandardEnvelope({ appId: 'fms_web' }).type, 'settings_get_standard');
});

await check('Locale, message rows, honest disclosure, and help parity across EN/RU/UK', () => {
  assert.deepEqual(missingAccountKeys(), []);
  assert.deepEqual(missingHelpTexts(helpEntries.map((e) => e.id), ['en', 'ru', 'uk']), []);
  for (const code of ['not-found', 'invalid-payload', 'app-id-mismatch', 'version-incompatible', 'settings-not-addressed']) {
    const msgs = ['en', 'ru', 'uk'].map((lang) => accountMessage(code, lang).what);
    assert.equal(new Set(msgs).size, 3, `${code} distinct in 3 languages`);
  }
  const hEn = settingsStandardHonestText('en');
  const hRu = settingsStandardHonestText('ru');
  const hUk = settingsStandardHonestText('uk');
  assert.ok(hEn.startsWith('Settings standards are encrypted on your device'));
  assert.ok(hRu.startsWith('Стандартные настройки шифруются на вашем устройстве'));
  assert.ok(hUk.startsWith('Стандартні налаштування шифруються на вашому пристрої'));
});

await check('Headless DOM: settings standard section, Save/Read group dialogs, and gated states render cleanly in EN/RU/UK', async () => {
  const prevDoc = globalThis.document;
  const prevCss = globalThis.CSS;
  globalThis.CSS = { escape: (s) => String(s) };
  try {
    for (const language of ['en', 'ru', 'uk']) {
      globalThis.document = makeDom();
      const strings = getAccountStrings(language);
      const savedCalls = [];
      const readCalls = [];
      const stdSession = {
        state: {
          availability: 'ok',
          busy: null,
          message: null,
          notice: null,
          lastSavedAt: '2026-12-02T01:00:00Z',
          lastReadAt: '',
          lastVersion: 1,
        },
        save: async (groups) => { savedCalls.push(groups); return true; },
        read: async (groups) => { readCalls.push(groups); return true; },
      };
      const view = createAccountView({
        session: {
          state: { phase: 'online', entry: { login: 'alice', deviceName: 'Browser', accountKind: 'member' }, welcome: { publicEndpoint: '', features: ['directory', 'sealed', 'settings', 'settings-sealed'] }, pairingCode: null, message: null, notice: null, busy: false, storageKept: true },
          pairingAvailability: () => ({ available: false, reason: 'not-offered' }),
          handOnServer: () => ({ ok: false, reason: 'no-public-endpoint' }),
        },
        directory: { state: { phase: 'ready', autoAttach: false, attached: [], devices: [], message: null, notice: null }, setAutoAttach: () => {}, attach: () => {}, detach: () => {}, isAttached: () => false, revoke: () => {} },
        clipboard: { state: { availability: 'ok', busy: null, message: null, notice: null, received: null, pasteOpen: false }, canCopyPicture: () => false },
        settingsStandard: stdSession,
        broadcast: { state: { phase: 'idle' }, availability: () => ({ playable: false, reason: 'mode' }) },
        broadcastMedia: document.createElement('video'),
        folder: { state: { phase: 'idle', resource: null } },
        strings,
        host: 'ex.local:443',
        language,
      });

      const section = view.root.querySelector('#account-settings-standard');
      assert.ok(section, `${language}: section rendered`);
      assert.ok(section.textContent.includes(settingsStandardHonestText(language)), `${language}: honest disclosure rendered`);

      // Open Save dialog, uncheck all -> confirm disabled, re-select -> confirm triggers save
      view.root.querySelector('[data-command="settingsStandard.save"]').click();
      const dlg = view.root.querySelector('dialog[open]');
      assert.ok(dlg, `${language}: save dialog opened`);
      const boxes = dlg.querySelectorAll('input[type="checkbox"]');
      assert.equal(boxes.length, SETTINGS_GROUPS.length);
      dlg.querySelector('[data-command="settingsStandard.selectNone"]').click();
      const confirmBtn = dlg.querySelector('[data-command="settingsStandard.confirm"]');
      assert.equal(confirmBtn.getAttribute('aria-disabled'), 'true');
      confirmBtn.click();
      assert.equal(savedCalls.length, 0);
      boxes[0].click();
      assert.equal(confirmBtn.getAttribute('aria-disabled'), null);
      confirmBtn.click();
      await new Promise((r) => setTimeout(r, 0));
      assert.deepEqual(savedCalls, [['preferences']]);

      // Gated state disables buttons with reason
      stdSession.state.availability = 'not-offered';
      view.update();
      const disabledSave = view.root.querySelector('[data-command="settingsStandard.save"]');
      assert.equal(disabledSave.getAttribute('aria-disabled'), 'true');
      const reasonId = disabledSave.getAttribute('aria-describedby');
      assert.equal(view.root.querySelector(`#${reasonId}`)?.textContent, strings.settingsStandardNotOffered);
    }
  } finally {
    globalThis.document = prevDoc;
    globalThis.CSS = prevCss;
  }
});

console.log(`SETTINGS-STANDARD: ${failures.length === 0 ? 'PASS' : 'FAIL'} (${passed} passed, ${failures.length} failed)`);
if (failures.length > 0) {
  for (const f of failures) console.error(f);
  process.exit(1);
}
