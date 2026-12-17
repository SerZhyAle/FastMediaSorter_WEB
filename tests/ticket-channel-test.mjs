import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { replayChecks, runReplay } from './ticket-channel-replay.js';

function makeDom() {
  const doc = {
    activeElement: null,
    createTextNode(text) {
      return { nodeType: 3, textContent: String(text ?? ''), parentNode: null };
    },
    createElement(tag) {
      const attrs = new Map();
      const listeners = new Map();
      const children = [];
      const styleMap = new Map();
      const el = {
        nodeType: 1,
        tagName: String(tag).toUpperCase(),
        children,
        parentNode: null,
        ownerDocument: doc,
        dataset: {},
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
          else if (name === 'selected') el.selected = true;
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
          if (name === 'selected') el.selected = false;
        },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        dispatchEvent(event) {
          const ev = event ?? { type: '' };
          if (!ev.currentTarget) ev.currentTarget = el;
          for (const fn of listeners.get(ev.type) ?? []) fn(ev);
          return true;
        },
        click() {
          if (el.tagName === 'BUTTON' && el.getAttribute('type') === 'submit' && el.parentNode) {
            let p = el.parentNode;
            while (p && p.tagName !== 'FORM') p = p.parentNode;
            if (p) {
              p.dispatchEvent({ type: 'submit', currentTarget: p, preventDefault() {} });
              return;
            }
          }
          el.dispatchEvent({ type: 'click', currentTarget: el, preventDefault() {} });
        },
        focus() { doc.activeElement = el; },
        append(...nodes) {
          for (const n of nodes) {
            if (n === null || n === undefined) continue;
            const node = typeof n === 'string' ? doc.createTextNode(n) : n;
            node.parentNode = el;
            children.push(node);
          }
        },
        replaceChildren(...nodes) {
          children.length = 0;
          el.append(...nodes);
        },
        closest(selector) {
          let cur = el;
          while (cur) {
            if (matches(cur, selector)) return cur;
            cur = cur.parentNode;
          }
          return null;
        },
        contains(other) {
          let cur = other;
          while (cur) {
            if (cur === el) return true;
            cur = cur.parentNode;
          }
          return false;
        },
        querySelector(selector) {
          return findAll(el, selector)[0] ?? null;
        },
        querySelectorAll(selector) {
          return findAll(el, selector);
        },
        get textContent() {
          if (el._text !== undefined) return el._text;
          return children.map((c) => c.textContent).join('');
        },
        set textContent(v) {
          el._text = String(v ?? '');
          children.length = 0;
        },
      };
      return el;
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };

  function matches(el, selector) {
    if (!el || el.nodeType !== 1) return false;
    for (const part of selector.split(',').map((s) => s.trim())) {
      if (part.startsWith('#')) {
        if (el.id === part.slice(1)) return true;
      } else if (part.startsWith('.')) {
        if (el.classList.contains(part.slice(1))) return true;
      } else if (part.startsWith('[') && part.endsWith(']')) {
        const eq = part.indexOf('=');
        if (eq > 0) {
          const attr = part.slice(1, eq);
          const val = part.slice(eq + 1, -1).replace(/^"|"$/g, '');
          if (el.getAttribute(attr) === val) return true;
        } else if (el.getAttribute(part.slice(1, -1)) !== null) {
          return true;
        }
      } else {
        const tag = part.split(/[#.\[]/)[0].toUpperCase();
        if (tag && el.tagName !== tag) continue;
        const idMatch = part.match(/#([A-Za-z0-9_-]+)/);
        if (idMatch && el.id !== idMatch[1]) continue;
        const clsMatches = [...part.matchAll(/\.([A-Za-z0-9_-]+)/g)].map((m) => m[1]);
        if (clsMatches.every((c) => el.classList.contains(c))) return true;
      }
    }
    return false;
  }

  function findAll(root, selector, out = []) {
    for (const child of root.children ?? []) {
      if (child.nodeType !== 1) continue;
      if (matches(child, selector)) out.push(child);
      findAll(child, selector, out);
    }
    return out;
  }

  return doc;
}

const dom = makeDom();
globalThis.document = dom;
globalThis.CSS = { escape: (v) => String(v) };

const rootDir = resolve('.');
const loadJson = async (rel) => JSON.parse(readFileSync(resolve(rootDir, rel), 'utf8'));
const loadBytes = async (rel) => new Uint8Array(readFileSync(resolve(rootDir, rel)));

const { getStrings } = await import('../web/app/strings.js');
const { getAccountStrings } = await import('../web/app/account-strings.js');
const { getTicketStrings } = await import('../web/app/ticket-strings.js');
const { helpEntries } = await import('../web/app/help.js');
const { helpText, missingHelpTexts } = await import('../web/app/help-text.js');
const { createTicketUiState, ticketSection } = await import('../web/ui/ticket-view.js');
const { createAccountView } = await import('../web/ui/account-view.js');

const checks = [];
async function check(name, fn) {
  await fn();
  checks.push(name);
}

await runReplay(check, { loadJson, loadBytes });
assert.equal(checks.length, replayChecks, 'all replay checks ran');

await check('ticket-strings.js and help cover account.tickets across EN/RU/UK', () => {
  assert.ok(helpEntries.some((e) => e.id === 'account.tickets' && e.selector === '#account-tickets'));
  const ids = helpEntries.map((e) => e.id);
  assert.deepEqual(missingHelpTexts(ids, ['en', 'ru', 'uk']), []);
  for (const lang of ['en', 'ru', 'uk']) {
    assert.ok(helpText(lang, 'account.tickets').length > 0);
    assert.ok(getTicketStrings(lang).ticketTitle.length > 0);
  }
});

await check('ticketSection hides when ungated, shows project select or fallback, and renders item GN + verdicts in EN/RU/UK', () => {
  const uiState = createTicketUiState();
  const baseStrings = { ...getStrings('en'), ...getAccountStrings('en') };
  const tStrings = getTicketStrings('en');

  assert.equal(ticketSection({
    state: { supported: false, hasInboxRole: true },
    strings: baseStrings,
    ticketStrings: tStrings,
    language: 'en',
    host: 'exchange.test:443',
    uiState,
    handlers: {},
  }), null, 'hidden when feature unsupported');

  assert.equal(ticketSection({
    state: { supported: true, hasInboxRole: false },
    strings: baseStrings,
    ticketStrings: tStrings,
    language: 'en',
    host: 'exchange.test:443',
    uiState,
    handlers: {},
  }), null, 'hidden when no ticket-inbox device exists');

  const withSelect = ticketSection({
    state: {
      supported: true,
      hasInboxRole: true,
      receivers: [{ deviceId: 'pc-1', deviceName: 'Office PC' }],
      untrustedInbox: [],
      projects: [{ key: 'fms-a', name: 'FastMediaSorter Android' }],
      projectsLoaded: true,
      projectsLoading: false,
      busy: null,
      progress: null,
      pendingRetry: null,
      sent: [{
        packetId: 'p1',
        storedAt: '2026-12-12T05:00:00Z',
        project: 'fms-a',
        projectName: 'FastMediaSorter Android',
        previewText: 'Crash report',
        fileCount: 1,
        stage: 'answered',
        verdict: {
          kind: 'filed',
          resolvedTickets: [{ raw: 'fms-a:S0099', projectKey: 'fms-a', projectName: 'FastMediaSorter Android', ticketKey: 'S0099' }],
          verdict: 'filed',
          at: '2026-12-12T05:01:00Z',
        },
      }],
      message: { kind: 'ticket', id: 'no-receiver' },
      notice: null,
    },
    strings: baseStrings,
    ticketStrings: tStrings,
    language: 'en',
    host: 'exchange.test:443',
    uiState,
    handlers: {},
  });
  assert.ok(withSelect.querySelector('#ticket-project'), 'project select rendered');
  assert.ok(withSelect.textContent.includes('FastMediaSorter Android: S0099'), 'filed verdict displays project name and ticket key');
  assert.ok(withSelect.textContent.includes('Turn on receiving tickets in the program on the computer.'), 'item GN no-receiver rendered');

  for (const lang of ['ru', 'uk']) {
    const localized = ticketSection({
      state: {
        supported: true,
        hasInboxRole: true,
        receivers: [{ deviceId: 'pc-1', deviceName: 'Office PC' }],
        untrustedInbox: [],
        projects: [],
        projectsLoaded: true,
        projectsLoading: false,
        busy: null,
        progress: null,
        pendingRetry: { packetId: 'p2' },
        sent: [{
          packetId: 'p2',
          storedAt: '',
          project: '',
          projectName: '',
          previewText: 'Expired packet',
          fileCount: 0,
          stage: 'answered',
          verdict: { kind: 'refused', error: 'PacketExpired', detail: 'expired' },
        }],
        message: { kind: 'ticket', id: 'capacity' },
        notice: null,
      },
      strings: { ...getStrings(lang), ...getAccountStrings(lang) },
      ticketStrings: getTicketStrings(lang),
      language: lang,
      host: 'exchange.test:443',
      uiState,
      handlers: {},
    });
    assert.ok(localized.querySelector('#ticket-project-key'), `${lang}: free-text fallback rendered`);
    assert.ok(localized.querySelector('[data-command="ticket.retry"]'), `${lang}: retry button rendered`);
    assert.ok(localized.textContent.includes(getTicketStrings(lang).ticketRefusalPacketExpired), `${lang}: PacketExpired text rendered`);
  }
});

await check('account-view.js mounts #account-tickets inside #/exchange and keeps draft across rebuilds', () => {
  const session = {
    state: {
      phase: 'online',
      entry: { login: 'alice', deviceName: 'Web', accountKind: 'member' },
      welcome: { features: ['sealed', 'tickets'] },
      busy: false,
      message: null,
      notice: null,
      pairingCode: null,
    },
    pairingAvailability: () => ({ available: false, reason: 'offline' }),
    handOnServer: () => ({ ok: false, reason: 'offline' }),
  };
  const directory = { state: { phase: 'ready', devices: [], attached: [] } };
  const clipboard = { state: { availability: 'ok', info: { empty: true } }, canCopyPicture: () => false };
  const broadcast = { state: { phase: 'idle' }, availability: () => ({ playable: false }) };
  const folder = { state: { phase: 'idle' } };
  const ticket = {
    state: {
      supported: true,
      hasInboxRole: true,
      receivers: [{ deviceId: 'pc-1', deviceName: 'Office PC' }],
      untrustedInbox: [],
      projects: [],
      projectsLoaded: true,
      projectsLoading: false,
      busy: null,
      progress: null,
      pendingRetry: null,
      sent: [],
      message: null,
      notice: null,
    },
  };

  const view = createAccountView({
    session,
    directory,
    clipboard,
    ticket,
    ticketStrings: getTicketStrings('en'),
    broadcast,
    broadcastMedia: dom.createElement('div'),
    folder,
    strings: { ...getStrings('en'), ...getAccountStrings('en') },
    host: 'exchange.test:443',
    language: 'en',
  });

  const sectionNode = view.root.querySelector('#account-tickets');
  assert.ok(sectionNode, '#account-tickets mounted in account view');
  const textarea = sectionNode.querySelector('#ticket-text');
  textarea.value = 'Draft ticket text';
  textarea.dispatchEvent({ type: 'input', currentTarget: textarea });
  view.update();
  assert.equal(view.root.querySelector('#ticket-text').value, 'Draft ticket text', 'draft preserved across view rebuild');
});

console.log(`TICKET-CHANNEL-TEST: PASS (${checks.length} checks)`);
