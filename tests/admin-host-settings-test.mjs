// Fast Node verification suite for FMSWEB-0089 (matrix row 38 / F038):
// replays the adopted admin-websocket transcript through admin-replay.js, tests status/policy.status/
// policy.set, operatorStatement (DEVICE-EXCHANGE 7.9 / item DE), locale & help parity, and exercises
// createAdminView / admin-host-view.js over a minimal DOM stub.

import { readFile } from 'node:fs/promises';
import { runReplay, fakeSocketClass } from './admin-replay.js';
import { createAdminSession } from '../web/app/admin-session.js';
import { operatorStatement } from '../web/app/admin-messages.js';
import { honestText } from '../web/app/account-messages.js';
import { getAdminStrings, missingAdminKeys } from '../web/app/admin-strings.js';
import { helpEntries } from '../web/app/help.js';
import { missingHelpTexts } from '../web/app/help-text.js';
import { localeCodes } from '../web/app/strings.js';
import { decodeFrame, encodeFrame } from '../web/data/exchange-frame.js';
import { originPort } from '../web/ui/admin-host-view.js';
import { createAdminView } from '../web/ui/admin-view.js';

let passed = 0;
let failed = 0;

async function check(name, run) {
  try {
    await run();
    passed += 1;
    console.log(`ok ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}: ${error && error.message ? error.message : error}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  assert(actual === expected, `${message} (got ${actual}, expected ${expected})`);
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// Minimal DOM stub sufficient for ui/components.js, ui/admin-view.js and ui/admin-host-view.js.
function installDomStub() {
  class StubElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.attributes = new Map();
      this.dataset = {};
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this._text = '';
      this.value = '';
      this.checked = false;
      this.type = '';
      this.id = '';
      this.className = '';
      this.focused = false;
      this.style = { setProperty() {} };
      this.classList = {
        add: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) set.add(n);
          this.className = [...set].join(' ');
        },
        contains: (n) => this.className.split(/\s+/).includes(n),
      };
    }

    setAttribute(name, val) {
      const text = String(val);
      this.attributes.set(name, text);
      if (name === 'id') this.id = text;
      else if (name === 'class') this.className = text;
      else if (name === 'type') this.type = text;
      else if (name === 'value') this.value = text;
      else if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[key] = text;
      }
    }

    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }

    hasAttribute(name) {
      return this.attributes.has(name);
    }

    append(...nodes) {
      for (const node of nodes) {
        if (!node) continue;
        if (node.parentNode) node.remove();
        node.parentNode = this;
        this.children.push(node);
      }
    }

    replaceChildren(...nodes) {
      for (const child of this.children) child.parentNode = null;
      this.children = [];
      this.append(...nodes);
    }

    replaceWith(node) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) {
        node.parentNode = this.parentNode;
        this.parentNode.children[idx] = node;
        this.parentNode = null;
      }
    }

    replaceChild(newNode, oldNode) {
      const idx = this.children.indexOf(oldNode);
      if (idx >= 0) {
        if (newNode.parentNode) newNode.remove();
        newNode.parentNode = this;
        oldNode.parentNode = null;
        this.children[idx] = newNode;
      }
      return oldNode;
    }

    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }

    set textContent(val) {
      this._text = String(val ?? '');
      this.children = [];
    }

    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join('');
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }

    dispatch(type, event = {}) {
      const ev = {
        target: this,
        defaultPrevented: false,
        stopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopImmediatePropagation() { this.stopped = true; },
        ...event,
      };
      for (const fn of this.listeners.get(type) ?? []) {
        fn(ev);
        if (ev.stopped) break;
      }
      return ev;
    }

    click() {
      this.dispatch('click');
    }

    focus() {
      this.focused = true;
      globalThis.document.activeElement = this;
    }

    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }

    matches(selector) {
      if (selector.startsWith('#')) return this.id === selector.slice(1).replace(/\\/g, '');
      if (selector.startsWith('.')) return this.className.split(/\s+/).includes(selector.slice(1));
      const attrMatch = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(selector);
      if (attrMatch) {
        const [, attr, val] = attrMatch;
        if (!this.attributes.has(attr)) return false;
        return val === undefined ? true : this.attributes.get(attr) === val;
      }
      if (selector === 'input[id]') return this.tagName === 'INPUT' && Boolean(this.id);
      if (selector === 'input[type="radio"]:checked') return this.tagName === 'INPUT' && this.type === 'radio' && this.checked;
      if (selector === 'dialog[open]') return this.tagName === 'DIALOG' && this.hasAttribute('open');
      return this.tagName.toLowerCase() === selector.toLowerCase();
    }

    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }

    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (child.matches(selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }
  }

  globalThis.CSS = { escape: (s) => String(s) };
  globalThis.document = {
    activeElement: null,
    createElement: (tag) => new StubElement(tag),
    createElementNS: (_ns, tag) => new StubElement(tag),
  };
}

const vector = JSON.parse(await readFile(new URL('./vectors/admin-websocket.json', import.meta.url), 'utf8'));
await runReplay({ vector, check });

await check('originPort parses IPv4, hostname, default 443 and IPv6 literals', () => {
  assertEqual(originPort('exchange.example.net:22022'), '22022', 'hostname:port');
  assertEqual(originPort('192.168.1.5:8443'), '8443', 'ipv4:port');
  assertEqual(originPort('exchange.example.net'), '443', 'default port');
  assertEqual(originPort('[2001:db8::1]:22022'), '22022', 'ipv6:port');
  assertEqual(originPort('[::1]'), '443', 'ipv6 default port');
});

await check('operatorStatement renders verbatim item DE when sealed and 7.9 points when unsealed in EN/RU/UK', () => {
  for (const lang of ['en', 'ru', 'uk']) {
    const expectedHonest = honestText(lang);
    const sealed = operatorStatement({ sealed: true, logRetentionDays: 31 }, lang);
    assertEqual(sealed.sealed, true, `${lang} sealed flag`);
    assertEqual(sealed.paragraphs.length, 2, `${lang} sealed paragraphs`);
    assertEqual(sealed.paragraphs[0], expectedHonest.honest, `${lang} item DE verbatim`);
    assertEqual(sealed.paragraphs[1], expectedHonest.servedPage, `${lang} page-served verbatim`);
    assert(sealed.retention.includes('31'), `${lang} retention 31`);

    const unsealed = operatorStatement({ sealed: false, logRetentionDays: 0 }, lang);
    assertEqual(unsealed.sealed, false, `${lang} unsealed flag`);
    assertEqual(unsealed.paragraphs.length, 8, `${lang} 7 points + page-served`);
    assertEqual(unsealed.paragraphs[7], expectedHonest.servedPage, `${lang} unsealed page-served verbatim`);
    assert(unsealed.retention.length > 10 && !unsealed.retention.includes('{days}'), `${lang} default retention`);
  }
});

await check('setPolicy sends only supplied fields, converts clipboard MiB to bytes, and distinguishes persisted vs transient', async () => {
  const sockets = [];
  const Socket = fakeSocketClass(sockets);
  const seen = [];
  let nextPersisted = true;
  let forceBadLimit = false;
  const defaults = { devices: 64, resources: 256, broadcasts: 16, broadcastsPerDevice: 4, clipboardBytes: 5368709120 };
  const policyState = { maxAccounts: 10, accounts: 1, defaults: { ...defaults }, persisted: true };
  const statusState = {
    accounts: 1, maxAccounts: 10, devices: 2, online: 1, resources: 3, broadcasts: 1,
    tombstones: 2, clipboards: 1, clipboardBytes: 2048, version: '1.25.0',
    keepAwakeActive: true, keepAwake: true, logRetentionDays: 31, sealed: false,
  };
  const session = createAdminSession({ url: 'wss://exchange.example.net:22022/v2/ws', Socket });

  const serve = async () => {
    const socket = sockets.at(-1);
    let handled = 0;
    for (let i = 0; i < 400 && socket.readyState === 1; i += 1) {
      while (handled < socket.sent.length) {
        const msg = decodeFrame(socket.sent[handled]);
        handled += 1;
        seen.push(msg);
        if (msg.type === 'admin-auth') {
          socket.deliver(encodeFrame({ schemaVersion: 2, type: 'admin-auth-ok', token: 'tok', expiresSeconds: 900 }));
        } else if (msg.type === 'admin-request') {
          if (msg.op === 'status') socket.deliver(encodeFrame({ schemaVersion: 2, type: 'admin-reply', id: msg.id, ok: true, data: { ...statusState } }));
          else if (msg.op === 'policy.status') socket.deliver(encodeFrame({ schemaVersion: 2, type: 'admin-reply', id: msg.id, ok: true, data: { ...policyState, defaults: { ...policyState.defaults } } }));
          else if (msg.op === 'policy.set') {
            if (forceBadLimit) {
              socket.deliver(encodeFrame({ schemaVersion: 2, type: 'admin-reply', id: msg.id, ok: false, code: 'bad-limit', error: 'out of range' }));
            } else {
              if (Number.isFinite(msg.maxAccounts)) {
                policyState.maxAccounts = msg.maxAccounts;
                statusState.maxAccounts = msg.maxAccounts;
              }
              if (msg.limits?.devicesPerAccount !== undefined) policyState.defaults.devices = msg.limits.devicesPerAccount;
              if (msg.limits?.clipboardMaxBytes !== undefined) policyState.defaults.clipboardBytes = msg.limits.clipboardMaxBytes;
              policyState.persisted = nextPersisted;
              socket.deliver(encodeFrame({ schemaVersion: 2, type: 'admin-reply', id: msg.id, ok: true, data: { ...policyState, defaults: { ...policyState.defaults } } }));
            }
          } else if (msg.op === 'account.list') socket.deliver(encodeFrame({ schemaVersion: 2, type: 'admin-reply', id: msg.id, ok: true, data: [] }));
          else if (msg.op === 'invitation.list') socket.deliver(encodeFrame({ schemaVersion: 2, type: 'admin-reply', id: msg.id, ok: true, data: [] }));
          else if (msg.op === 'shared_invitation.status') socket.deliver(encodeFrame({ schemaVersion: 2, type: 'admin-reply', id: msg.id, ok: true, data: { enabled: false } }));
        }
      }
      await tick();
    }
  };

  const p = session.signIn('AdminSecretPass1');
  sockets[0].open();
  serve();
  await p;

  const beforeEmpty = seen.length;
  await session.setPolicy({});
  assertEqual(seen.length, beforeEmpty, 'empty setPolicy sends nothing');

  nextPersisted = true;
  await session.setPolicy({ limits: { devicesPerAccount: 32, clipboardMaxBytes: 128 } });
  const req1 = seen.filter((m) => m.op === 'policy.set')[0];
  assertEqual(req1.maxAccounts, undefined, 'omits maxAccounts when not given');
  assertEqual(req1.limits.devicesPerAccount, 32, 'devicesPerAccount');
  assertEqual(req1.limits.clipboardMaxBytes, 128 * 1024 * 1024, 'clipboard converted from MiB to bytes');
  assertEqual(session.state.notice?.key, 'adminPolicySaved', 'persisted notice');
  assertEqual(session.state.policy.persisted, true, 'persisted flag');

  nextPersisted = false;
  await session.setPolicy({ maxAccounts: 12 });
  const req2 = seen.filter((m) => m.op === 'policy.set')[1];
  assertEqual(req2.maxAccounts, 12, 'maxAccounts sent');
  assertEqual(req2.limits, undefined, 'limits omitted');
  assertEqual(session.state.notice?.key, 'adminPolicySavedTransient', 'transient notice');
  assertEqual(session.state.serverStatus.maxAccounts, 12, 'status refreshed after policy.set');

  forceBadLimit = true;
  await session.setPolicy({ maxAccounts: 0 });
  assertEqual(session.state.notice?.kind, 'reply', 'reply error notice');
  assertEqual(session.state.notice?.code, 'bad-limit', 'bad-limit code');
  assert(!seen.some((m) => m.op === 'host.settings'), 'host.settings never sent');
  session.signOut();
});

await check('locale and help parity: zero missing admin keys and zero missing help texts', () => {
  const missingAdmin = missingAdminKeys();
  assertEqual(missingAdmin.length, 0, `missing admin keys: ${missingAdmin.join(', ')}`);
  const ids = helpEntries.map((entry) => entry.id);
  for (const id of ['admin.limits', 'admin.host', 'admin.statement']) {
    assert(ids.includes(id), `help entry ${id} registered`);
  }
  const missingHelp = missingHelpTexts(ids, localeCodes);
  assertEqual(missingHelp.length, 0, `missing help texts: ${missingHelp.join(', ')}`);
});

await check('admin-view renders exact section order, live status, policy form, disabled host controls and dynamic statement', () => {
  installDomStub();
  const savedPayloads = [];
  const state = {
    phase: 'ready',
    message: null,
    notice: null,
    busy: false,
    expiresSeconds: 900,
    oneTime: null,
    serverStatus: {
      accounts: 2, maxAccounts: 10, devices: 4, online: 3, resources: 5, broadcasts: 1,
      tombstones: 2, clipboards: 1, clipboardBytes: 4096, version: '1.25.0',
      keepAwakeActive: true, keepAwake: true, logRetentionDays: 31, sealed: false,
    },
    policy: {
      maxAccounts: 10,
      accounts: 2,
      defaults: { devices: 64, resources: 256, broadcasts: 16, broadcastsPerDevice: 4, clipboardBytes: 5368709120 },
      persisted: false,
    },
    accounts: [],
    invitations: [],
    shared: { enabled: false },
    details: null,
  };
  const session = {
    state,
    signOut() {},
    refresh() {},
    setPolicy(payload) { savedPayloads.push(payload); },
  };
  const en = getAdminStrings('en');
  const format = { date: (t) => String(t), size: (n) => `${n} B` };
  const view = createAdminView({ session, strings: en, host: 'exchange.example.net:22022', language: 'en', format, copyText: async () => true });

  const sectionIds = view.root.children.map((node) => node.id);
  assertEqual(
    sectionIds.join(','),
    'admin-session,admin-notice,admin-accounts,admin-invitations,admin-shared,admin-limits,admin-host,admin-statement',
    'section order matches FMS_A + row 38',
  );

  const statusGrid = view.root.querySelector('#admin-server-status');
  assert(statusGrid, 'status grid rendered');
  assert(statusGrid.textContent.includes('2 of 10'), 'accounts count');
  assert(statusGrid.textContent.includes('4, online: 3'), 'devices online');
  assert(statusGrid.textContent.includes('tombstones: 2'), 'tombstones shown');
  assert(statusGrid.textContent.includes('1 (4096 B)'), 'clipboard size');
  assert(statusGrid.textContent.includes('1.25.0'), 'version shown');
  assert(statusGrid.textContent.includes(en.adminStatusKeepAwakeActive), 'keep-awake active');
  assert(statusGrid.textContent.includes('31 days'), 'log retention');

  const limitsSection = view.root.querySelector('#admin-limits');
  assert(limitsSection.querySelector('.admin-policy-note')?.textContent === en.adminPolicyNotPersisted, 'transient note rendered');
  const maxInput = view.root.querySelector('#admin-policy-maxAccounts');
  maxInput.value = 'bad';
  view.root.querySelector('#admin-policy-form').dispatch('submit');
  assertEqual(savedPayloads.length, 0, 'invalid input blocked');
  assert(view.root.querySelector('.field-error'), 'validation error shown');

  view.root.querySelector('#admin-policy-maxAccounts').value = '8';
  view.root.querySelector('#admin-policy-form').dispatch('submit');
  assertEqual(savedPayloads.length, 1, 'policy saved');
  assertEqual(JSON.stringify(savedPayloads[0]), '{"maxAccounts":8}', 'minimal changed payload');

  const hostSection = view.root.querySelector('#admin-host');
  assert(hostSection.textContent.includes('exchange.example.net:22022'), 'host address shown');
  assert(hostSection.textContent.includes('22022'), 'origin port shown');
  assert(hostSection.textContent.includes(en.adminHostCertificateNote), 'certificate renewal browser note');
  const hostButtons = ['admin.hostAddress', 'admin.hostPort', 'admin.hostConnectionString', 'admin.hostKeepAwake', 'admin.hostLogRetention', 'admin.hostRenewCert'];
  for (const id of hostButtons) {
    const button = hostSection.querySelector(`[data-command="${id}"]`);
    assert(button, `${id} rendered`);
    assertEqual(button.getAttribute('aria-disabled'), 'true', `${id} disabled`);
    const reason = button.closest('.unavailable')?.querySelector('.unavailable-reason')?.textContent ?? '';
    assert(reason.includes('Fast Media Sorter & Sharing for Windows'), `${id} names Share Manager`);
    button.click();
  }
  assertEqual(savedPayloads.length, 1, 'disabled host buttons trigger no request');

  const unsealedText = view.root.querySelector('#admin-statement').textContent;
  assert(unsealedText.includes('plain RTSP or HTTP'), 'unsealed 7.9 statement rendered');
  assert(unsealedText.includes('This page is served by the exchange server itself'), 'page-served sentence rendered');

  state.serverStatus.sealed = true;
  view.update();
  const sealedText = view.root.querySelector('#admin-statement').textContent;
  assert(sealedText.includes(honestText('en').honest), 'sealed item DE honest text rendered verbatim');
  assert(!sealedText.includes('plain RTSP or HTTP'), 'unsealed text replaced when sealed');

  const jargonPattern = /\b(hosts?|hostnames?|ports?|certificates?|fingerprints?)\b|\bTLS\b/i;
  const hostText = view.root.querySelector('#admin-host').textContent;
  const statementOutsideUnit = sealedText.replace(honestText('en').honest, '');
  assert(!jargonPattern.test(hostText), `host settings text free of hard-tier jargon: ${hostText}`);
  assert(!jargonPattern.test(statementOutsideUnit), `sealed operator statement free of hard-tier jargon: ${statementOutsideUnit}`);
});

const verdict = failed === 0 ? `ADMIN-HOST-SETTINGS: PASS (${passed} checks)` : `ADMIN-HOST-SETTINGS: FAIL (${failed} failed, ${passed} passed)`;
console.log(verdict);
if (failed > 0) process.exit(1);
