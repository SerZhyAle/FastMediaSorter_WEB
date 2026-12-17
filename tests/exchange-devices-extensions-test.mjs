// Fast Node verification suite for FMSWEB-0086 (matrix rows 12, 13, 14; register F012, F013, F014):
// runs the full account-replay (16 checks) and exchange-replay (21 checks) suites plus headless DOM
// checks for pairing code, Pass the server on (string, link, QR, Copy/Share/Save, disabled-with-reason
// when Web Share or publicEndpoint is unavailable), and auto-attach / attached folders in EN, RU and UK.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runReplay as runAccountReplay, replayChecks as accountReplayChecks } from './account-replay.js';
import { runReplay as runExchangeReplay, replayChecks as exchangeReplayChecks } from './exchange-replay.js';
import { createAccountView } from '../web/ui/account-view.js';
import { getAccountStrings, missingAccountKeys } from '../web/app/account-strings.js';
import { helpEntries } from '../web/app/help.js';
import { missingHelpTexts } from '../web/app/help-text.js';

const rootDir = resolve(import.meta.dirname, '..');

function loadJson(relativePath) {
  return JSON.parse(readFileSync(resolve(rootDir, relativePath), 'utf8'));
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

const results = [];
let failures = 0;

async function check(name, run) {
  try {
    await run();
    results.push(`ok ${name}`);
  } catch (error) {
    failures += 1;
    results.push(`FAIL ${name}: ${error?.message ?? error}`);
  }
}

await runAccountReplay({
  check,
  vectors: {
    connectionStrings: loadJson('tests/vectors/connection-string-v1.json'),
    invitationStrings: loadJson('tests/vectors/fmsw-224-connection-string-v1.json'),
    frames: loadJson('tests/vectors/account-frames.json'),
  },
});

await runExchangeReplay({
  check,
  vectors: {
    directory: loadJson('tests/vectors/directory-frames.json'),
    clipboard: loadJson('tests/vectors/clipboard-frames.json'),
    e2e: loadJson('tests/vectors/e2e-v1.json'),
  },
});

const prevDocument = globalThis.document;
const prevCss = globalThis.CSS;
globalThis.CSS = { escape: (s) => String(s) };

try {
  await check('UI: pairing code, Pass the server on (QR + disabled Web Share), and auto-attach render cleanly in EN/RU/UK', async () => {
    assert.deepEqual(missingAccountKeys(), [], 'no missing account string keys');
    assert.deepEqual(missingHelpTexts(helpEntries.map((entry) => entry.id), ['en', 'ru', 'uk']), [], 'no missing help texts');
    for (const language of ['en', 'ru', 'uk']) {
      globalThis.document = makeDom();
      const strings = getAccountStrings(language);
      let issued = 0;
      let autoAttachToggled = null;
      let attachedId = null;
      let detachedId = null;
      const copied = [];

      const session = {
        state: {
          phase: 'online',
          entry: { login: 'alice', deviceName: 'Browser', accountKind: 'member' },
          welcome: { publicEndpoint: 'exchange.example.net:22022', features: ['directory', 'pairing', 'clipboard'] },
          pairingCode: null,
          message: null,
          notice: null,
          busy: false,
          storageKept: true,
        },
        pairingAvailability: () => ({ available: true, reason: '' }),
        issuePairingCode: async () => {
          issued += 1;
          session.state.pairingCode = { code: 'QJJ9023F', expiresAt: '2026-12-01T18:10:00Z' };
          view.update();
          return true;
        },
        dismissPairingCode: () => {
          session.state.pairingCode = null;
          view.update();
        },
        handOnServer: () => ({
          ok: true,
          x: 'exchange.example.net:22022',
          text: 'FMSEXCH1:x=exchange.example.net%3A22022',
          link: 'https://exchange.example.net:22022/#FMSEXCH1:x=exchange.example.net%3A22022',
        }),
      };

      const directory = {
        state: {
          phase: 'ready',
          autoAttach: false,
          attached: [
            { resourceId: 'res-1', deviceId: 'peer-1', deviceName: 'Phone', name: 'Photos', kind: 'sftp-share', supported: true, locked: false, unknownProtection: false, status: 'available' },
            { resourceId: 'res-gone', deviceId: 'peer-1', deviceName: 'Phone', name: 'Old Share', kind: 'sftp-share', supported: true, locked: false, unknownProtection: false, status: 'unpublished' },
          ],
          devices: [
            { deviceId: 'self-1', deviceName: 'Browser', program: { name: 'FastMediaSorter for Web', watch: false }, self: true, presence: 'online', lastSeen: '', state: null, resources: [], broadcasts: [] },
            {
              deviceId: 'peer-1',
              deviceName: 'Phone',
              program: { name: 'Fast Media Sorter & Organizer', watch: false },
              self: false,
              presence: 'online',
              lastSeen: '',
              state: null,
              resources: [
                { resourceId: 'res-2', name: 'Videos', kind: 'sftp-share', supported: true, locked: false, unknownProtection: false },
                { resourceId: 'res-pin', name: 'Vault', kind: 'sftp-share', supported: true, locked: true, unknownProtection: false },
              ],
              broadcasts: [],
            },
          ],
          message: null,
          notice: null,
        },
        setAutoAttach: (enabled) => { autoAttachToggled = enabled; directory.state.autoAttach = enabled; view.update(); },
        attach: (id) => { attachedId = id; },
        detach: (id) => { detachedId = id; },
        isAttached: (id) => id === 'res-1',
        revoke: () => {},
      };

      const view = createAccountView({
        session,
        directory,
        clipboard: { state: { phase: 'empty', busy: null, message: null, notice: null, received: null, pasteOpen: false, offered: true, guest: false }, canCopyPicture: () => false },
        broadcast: { state: { phase: 'idle' }, availability: () => ({ playable: false, reason: 'mode' }) },
        broadcastMedia: document.createElement('video'),
        folder: { state: { phase: 'idle', resource: null } },
        strings,
        host: 'exchange.example.net:22022',
        language,
        copyText: async (text) => { copied.push(text); return true; },
        shareText: async () => ({ ok: false, unsupported: true }),
        canShare: false,
      });

      // 1. Issue pairing code panel
      const issueBtn = view.root.querySelector('[data-command="account.issuePairingCode"]');
      assert.ok(issueBtn, `${language}: issue pairing code button rendered`);
      issueBtn.click();
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(issued, 1, `${language}: issuePairingCode called`);
      const codeNode = view.root.querySelector('#account-pairing-code');
      assert.equal(codeNode?.textContent, 'QJJ9023F', `${language}: pairing code shown`);
      view.root.querySelector('[data-command="account.copyPairingCode"]').click();
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(copied.at(-1), 'QJJ9023F', `${language}: pairing code copied`);
      view.root.querySelector('[data-command="account.dismissPairingCode"]').click();
      assert.equal(view.root.querySelector('#account-pairing-panel'), null, `${language}: pairing panel dismissed`);

      // 2. Pass the server on panel: string, link, QR SVG, Copy, Share disabled-with-reason
      const shareToggle = view.root.querySelector('[data-command="account.shareServer"]');
      assert.ok(shareToggle, `${language}: share server button rendered`);
      shareToggle.click();
      const sharePanel = view.root.querySelector('#account-share-panel');
      assert.ok(sharePanel, `${language}: share server panel opened`);
      assert.equal(sharePanel.querySelector('#account-share-string')?.textContent, 'FMSEXCH1:x=exchange.example.net%3A22022');
      assert.ok(sharePanel.querySelector('svg'), `${language}: QR SVG rendered`);
      const nativeShare = sharePanel.querySelector('[data-command="account.shareServerNative"]');
      assert.equal(nativeShare?.getAttribute('aria-disabled'), 'true', `${language}: Web Share visible and disabled when unsupported`);
      const reasonId = nativeShare.getAttribute('aria-describedby');
      assert.equal(sharePanel.querySelector(`#${reasonId}`)?.textContent, strings.accountShareNoWebShare, `${language}: Web Share disabled reason`);

      // 3. Auto-attach checkbox + attached folders + PIN-protected attach disabled-with-reason
      const autoBox = view.root.querySelector('#devices-auto-attach-input');
      assert.equal(autoBox?.checked, false, `${language}: auto-attach off by default`);
      autoBox.click();
      assert.equal(autoAttachToggled, true, `${language}: auto-attach toggled on`);
      assert.ok(view.root.querySelector('#account-attached-folders'), `${language}: attached folders list rendered`);
      assert.ok(view.root.querySelector('#account-attached-folders').textContent.includes(strings.devicesAttachedUnpublished), `${language}: unpublished status in words`);
      const pinAttach = view.root.querySelector('[data-command="device.attach.res-pin"]');
      assert.equal(pinAttach?.getAttribute('aria-disabled'), 'true', `${language}: PIN folder attach disabled with reason`);
      view.root.querySelector('[data-command="device.attach.res-2"]').click();
      assert.equal(attachedId, 'res-2', `${language}: manual attach invoked`);
      view.root.querySelector('[data-command="attached.detach.res-1"]').click();
      assert.equal(detachedId, 'res-1', `${language}: manual detach invoked`);
    }
  });

  await check('UI: pairing and pass-the-server buttons stay visible and disabled with one-line reasons when server lacks feature or publicEndpoint', async () => {
    globalThis.document = makeDom();
    const strings = getAccountStrings('en');
    const session = {
      state: {
        phase: 'online',
        entry: { login: 'alice', deviceName: 'Browser', accountKind: 'member' },
        welcome: { publicEndpoint: '', features: ['directory'] },
        pairingCode: null,
        message: null,
        notice: null,
        busy: false,
        storageKept: true,
      },
      pairingAvailability: () => ({ available: false, reason: 'not-offered' }),
      handOnServer: () => ({ ok: false, reason: 'no-public-endpoint' }),
    };
    const directory = {
      state: { phase: 'ready', autoAttach: false, attached: [], devices: [], message: null, notice: null },
      setAutoAttach: () => {},
      attach: () => {},
      detach: () => {},
      isAttached: () => false,
      revoke: () => {},
    };
    const view = createAccountView({
      session,
      directory,
      clipboard: { state: { phase: 'empty', busy: null, message: null, notice: null, received: null, pasteOpen: false, offered: false, guest: false }, canCopyPicture: () => false },
      broadcast: { state: { phase: 'idle' }, availability: () => ({ playable: false, reason: 'mode' }) },
      broadcastMedia: document.createElement('video'),
      folder: { state: { phase: 'idle', resource: null } },
      strings,
      host: 'localhost:22022',
      language: 'en',
      canShare: false,
    });
    const pairingBtn = view.root.querySelector('[data-command="account.issuePairingCode"]');
    assert.equal(pairingBtn?.getAttribute('aria-disabled'), 'true', 'pairing button visible and disabled');
    assert.equal(view.root.querySelector(`#${pairingBtn.getAttribute('aria-describedby')}`)?.textContent, strings.accountPairingNotOffered);
    const shareBtn = view.root.querySelector('[data-command="account.shareServer"]');
    assert.equal(shareBtn?.getAttribute('aria-disabled'), 'true', 'share server button visible and disabled');
    assert.equal(view.root.querySelector(`#${shareBtn.getAttribute('aria-describedby')}`)?.textContent, strings.accountShareUnavailable);
  });

  await check('UI: intake check code keeps one plain sentence in front and moves hex code into collapsed details (EN/RU/UK)', async () => {
    const sampleHex = 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';
    for (const language of ['en', 'ru', 'uk']) {
      globalThis.document = makeDom();
      const strings = getAccountStrings(language);
      const session = {
        state: {
          phase: 'none',
          form: 'sign-in',
          proposedLogin: '',
          deviceName: 'Browser',
          entry: null,
          intake: { fpHex: sampleHex, otherServer: false },
          message: null,
          notice: null,
          busy: false,
        },
        readString: () => {},
        showForm: () => {},
      };
      const view = createAccountView({
        session,
        directory: { state: { phase: 'idle', devices: [], attached: [], autoAttach: false } },
        clipboard: { state: { phase: 'empty', busy: null, message: null, notice: null, received: null, pasteOpen: false, offered: false, guest: false }, canCopyPicture: () => false },
        broadcast: { state: { phase: 'idle' }, availability: () => ({ playable: false, reason: 'mode' }) },
        broadcastMedia: document.createElement('video'),
        folder: { state: { phase: 'idle', resource: null } },
        strings,
        host: 'exchange.example.net:22022',
        language,
        canShare: false,
      });
      const intakeSection = view.root.querySelector('#account-intake');
      assert.ok(intakeSection, `${language}: intake section rendered`);
      const details = intakeSection.querySelector('.account-fingerprint');
      assert.ok(details, `${language}: check code wrapped in .account-fingerprint`);
      assert.equal(details.tagName, 'DETAILS', `${language}: check code uses <details>`);
      assert.ok(details.classList.contains('account-message-details'), `${language}: uses details styling class`);
      assert.equal(details.getAttribute('open'), null, `${language}: details collapsed by default`);
      assert.equal(details.querySelector('summary')?.textContent, strings.accountFingerprint, `${language}: summary text`);
      assert.equal(details.querySelector('code')?.textContent, sampleHex, `${language}: hex value inside details`);
      const frontHint = [...intakeSection.children].find((node) => node.tagName === 'P' && node.textContent === strings.accountFingerprintHint);
      assert.ok(frontHint, `${language}: plain sentence rendered in front outside details`);
    }
  });
} finally {
  globalThis.document = prevDocument;
  globalThis.CSS = prevCss;
}

const total = accountReplayChecks + exchangeReplayChecks + 3;
for (const line of results) console.log(line);
if (failures > 0 || results.length !== total) {
  console.error(`EXCHANGE-EXTENSIONS: FAIL (${failures} failed, ${results.length} of ${total} executed)`);
  process.exit(1);
}
console.log(`EXCHANGE-EXTENSIONS: PASS (${results.length} checks)`);
