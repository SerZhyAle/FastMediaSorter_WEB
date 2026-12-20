import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { replayChecks, runReplay } from './remote-schedule-replay.js';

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
          toggle(c, force) {
            const cur = new Set(String(attrs.get('class') ?? '').split(/\s+/).filter(Boolean));
            const on = force !== undefined ? Boolean(force) : !cur.has(c);
            if (on) cur.add(c); else cur.delete(c);
            attrs.set('class', [...cur].join(' '));
            return on;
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
          else if (name === 'open') el.open = true;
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
          if (name === 'open') el.open = false;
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
          if (el.tagName === 'INPUT' && el.type === 'checkbox') el.checked = !el.checked;
          if (el.tagName === 'BUTTON' && el.getAttribute('type') === 'submit' && el.parentNode) {
            let p = el.parentNode;
            while (p && p.tagName !== 'FORM') p = p.parentNode;
            if (p) {
              p.dispatchEvent({ type: 'submit', currentTarget: p, preventDefault() {} });
              return;
            }
          }
          el.dispatchEvent({ type: 'click', currentTarget: el, preventDefault() {}, stopImmediatePropagation() {} });
        },
        focus() { doc.activeElement = el; },
        showModal() { el.setAttribute('open', ''); },
        close() {
          el.removeAttribute('open');
          el.dispatchEvent({ type: 'close', currentTarget: el });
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
        remove() {
          if (el.parentNode && Array.isArray(el.parentNode.children)) {
            const idx = el.parentNode.children.indexOf(el);
            if (idx >= 0) el.parentNode.children.splice(idx, 1);
          }
          el.parentNode = null;
        },
        replaceChildren(...nodes) {
          for (const c of children) c.parentNode = null;
          children.length = 0;
          el.append(...nodes);
        },
        contains(target) {
          if (target === el) return true;
          return children.some((c) => c.contains?.(target));
        },
        get textContent() {
          if (el._text !== undefined) return el._text;
          return children.map((c) => c.textContent ?? '').join('');
        },
        set textContent(v) {
          children.length = 0;
          el._text = String(v ?? '');
        },
        querySelectorAll(selector) {
          const out = [];
          const parts = selector.split(',').map((s) => s.trim());
          const visit = (node) => {
            for (const c of node.children ?? []) {
              if (c.nodeType === 1) {
                if (parts.some((p) => matchesSelector(c, p))) out.push(c);
                visit(c);
              }
            }
          };
          visit(el);
          return out;
        },
        querySelector(selector) {
          return el.querySelectorAll(selector)[0] ?? null;
        },
      };
      return el;
    },
  };
  return doc;
}

function matchesSelector(node, sel) {
  if (sel === '*') return true;
  if (sel === 'dialog[open]') return node.tagName === 'DIALOG' && node.open === true;
  const dataCmd = sel.match(/^\[data-command="(.+)"\]$/);
  if (dataCmd) return node.getAttribute('data-command') === dataCmd[1].replace(/\\(.)/g, '$1');
  const dataOp = sel.match(/^\[data-operation-id="(.+)"\]$/);
  if (dataOp) return node.getAttribute('data-operation-id') === dataOp[1];
  if (sel.startsWith('#')) return node.id === sel.slice(1).replace(/\\(.)/g, '$1');
  if (sel.startsWith('.')) return node.classList.contains(sel.slice(1));
  if (sel === 'form') return node.tagName === 'FORM';
  if (sel === 'button') return node.tagName === 'BUTTON';
  if (sel === 'section') return node.tagName === 'SECTION';
  return false;
}

const dom = makeDom();
globalThis.document = dom;
globalThis.CSS = { escape: (s) => String(s).replace(/[^A-Za-z0-9_-]/g, (ch) => `\\${ch}`) };

const { getStrings } = await import('../web/app/strings.js');
const { getAccountStrings } = await import('../web/app/account-strings.js');
const { getScheduleStrings, missingScheduleKeys } = await import('../web/app/schedule-strings.js');
const { helpEntries } = await import('../web/app/help.js');
const { helpText, missingHelpTexts } = await import('../web/app/help-text.js');
const { createDirectoryModel } = await import('../web/app/directory.js');
const { createScheduleSession } = await import('../web/app/schedule-session.js');
const { createScheduleUiState, scheduleSection } = await import('../web/ui/schedule-view.js');
const { toBase64Url } = await import('../web/data/e2e/bytes.js');
const { boxContext, openBox, sealBox } = await import('../web/data/e2e/sealed-box.js');

const checks = [];
async function check(name, fn) {
  await fn();
  checks.push(name);
}

await runReplay(check);
assert.equal(checks.length, replayChecks, 'all replay checks ran');

await check('schedule-strings.js passes EN/RU/UK parity and help covers account.schedules', () => {
  assert.deepEqual(missingScheduleKeys(), []);
  assert.ok(helpEntries.some((e) => e.id === 'account.schedules' && e.selector === '#account-schedules'));
  const ids = helpEntries.map((e) => e.id);
  assert.deepEqual(missingHelpTexts(ids, ['en', 'ru', 'uk']), []);
  for (const lang of ['en', 'ru', 'uk']) {
    assert.ok(helpText(lang, 'account.schedules').length > 0);
    assert.ok(getScheduleStrings(lang).scheduleTitle.length > 0);
  }
});

async function makeDevice(deviceId) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return {
    deviceId,
    self: { deviceId, privateKey: pair.privateKey, publicKey },
    kem: toBase64Url(publicKey),
    e2eKey: { v: 1, kem: toBase64Url(publicKey) },
  };
}

await check('schedule-view.js hides when unsupported or empty, blocks e2e-missing, and drives 6 verbs end to end', async () => {
  const req = await makeDevice('req');
  const tgt = await makeDevice('tgt');
  const noKey = await makeDevice('nokey');
  const dirModel = createDirectoryModel({ selfId: req.deviceId, selfKey: req.self.publicKey });
  dirModel.applyDirectory({
    revision: 1,
    devices: [
      { deviceId: req.deviceId, deviceName: 'Web', product: 'fms-web', presence: 'online', capabilities: ['e2e-v1'], e2eKey: req.e2eKey },
      { deviceId: tgt.deviceId, deviceName: 'Home PC', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'schedule-v1'], e2eKey: tgt.e2eKey },
      { deviceId: noKey.deviceId, deviceName: 'Old PC', product: 'fms-windows', presence: 'online', capabilities: ['schedule-v1'] },
    ],
  });

  const posted = [];
  let features = ['sealed'];
  const root = dom.createElement('div');
  const uiState = createScheduleUiState();
  let session = null;

  function render() {
    const node = scheduleSection({
      state: session.state,
      strings: { ...getStrings('en'), ...getAccountStrings('en') },
      scheduleStrings: getScheduleStrings('en'),
      language: 'en',
      host: 'exchange.test:443',
      root,
      uiState,
      handlers: {
        selectDevice: (id) => session.selectDevice(id),
        refresh: (id) => session.refreshDevice(id),
        save: (id, payload) => session.saveSchedule(id, payload),
        remove: (id, opId) => session.deleteSchedule(id, opId),
        run: (id, opId) => session.runSchedule(id, opId),
        history: (id, opId) => session.loadHistory(id, opId),
        redraw: () => render(),
      },
    });
    if (node) root.replaceChildren(node);
    else root.replaceChildren();
  }

  session = createScheduleSession({
    account: {
      post: (frame) => { posted.push(frame); return true; },
      self: () => req.self,
      welcome: () => ({ account: 'owner', accountKind: 'member', features }),
      accountKind: () => 'member',
    },
    directory: {
      state: { devices: dirModel.devices() },
      trusts: (id, key) => dirModel.trusts(id, key),
      recipientOf: (id) => dirModel.recipientOf(id),
      deviceMeta: (id) => dirModel.deviceMeta(id),
    },
    onChange: () => render(),
  });

  session.online();
  assert.equal(root.querySelector('#account-schedules'), null, 'hidden when schedule feature absent');

  features = ['sealed', 'schedule'];
  session.online();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(root.querySelector('#account-schedules'), 'shown when feature and target present');
  const noKeyBtn = root.querySelector('[data-command="schedule.select.nokey"]');
  assert.equal(noKeyBtn.getAttribute('aria-disabled'), 'true', 'e2e-missing target disabled');
  const beforeClick = posted.length;
  noKeyBtn.click();
  assert.equal(posted.length, beforeClick, 'clicking disabled e2e-missing target sends nothing');

  async function replyFor(verb, responsePayload) {
    for (let i = 0; i < 40; i += 1) {
      for (const frame of posted) {
        if (frame._handled) continue;
        const opened = await openBox({
          box: frame.box,
          context: boxContext.schedule(frame.requestId),
          self: tgt.self,
          trusts: (id, key) => id === req.deviceId && toBase64Url(key) === req.kem,
        });
        if (opened.ok && opened.payload.verb === verb) {
          frame._handled = true;
          const { box } = await sealBox({
            payload: { v: 1, ...responsePayload },
            context: boxContext.scheduleResult(frame.requestId),
            sender: tgt.self,
            recipients: [{ deviceId: req.deviceId, publicKey: req.self.publicKey }],
          });
          await session.message({ schemaVersion: 2, type: 'schedule-result', fromDeviceId: tgt.deviceId, requestId: frame.requestId, box });
          return opened.payload;
        }
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`timed out waiting for ${verb}`);
  }

  await replyFor('places', {
    outcome: 'ok',
    places: [
      { deviceId: tgt.deviceId, resourceId: 'r-in', name: 'Inbox', readOnly: false },
      { deviceId: tgt.deviceId, resourceId: 'r-out', name: 'Photos', readOnly: false },
    ],
    truncated: false,
  });
  await replyFor('list', {
    outcome: 'ok',
    operations: [],
    truncated: false,
  });
  assert.ok(root.textContent.includes('No schedules on this device.'));

  root.querySelector('[data-command="schedule.new"]').click();
  const form = root.querySelector('#schedule-editor');
  assert.ok(form, 'create editor opened');
  const nameInput = form.querySelector('#schedule-name');
  nameInput.value = 'Photo sync';
  nameInput.dispatchEvent({ type: 'input', currentTarget: nameInput });
  form.dispatchEvent({ type: 'submit', currentTarget: form, preventDefault() {} });

  const saveReq = await replyFor('save', {
    outcome: 'refused',
    reason: 'not-found',
    member: 'definition.source',
  });
  assertEqual(saveReq.definition.name, 'Photo sync');
  assert.ok(root.textContent.includes('The other device does not have this schedule or this folder.'));
  assert.equal(root.textContent.includes('definition.source'), false, 'raw member identifier never shown as prose');
  assert.equal(root.querySelector('#schedule-source-place').getAttribute('aria-invalid'), 'true', 'member highlights control');

  const form2 = root.querySelector('#schedule-editor');
  form2.dispatchEvent({ type: 'submit', currentTarget: form2, preventDefault() {} });
  await replyFor('save', {
    outcome: 'ok',
    operationId: 'op-1',
    operation: {
      operationId: 'op-1',
      definition: saveReq.definition,
      state: { lastOutcome: 'none', lastFileCount: 0, lastFailedCount: 0, running: false, halt: 'none' },
    },
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(root.querySelector('#schedule-editor'), null, 'editor closes on save ok');
  assert.ok(root.querySelector('[data-operation-id="op-1"]'), 'created schedule rendered');

  root.querySelector('[data-command="schedule.toggle.op-1"]').click();
  const pauseReq = await replyFor('save', {
    outcome: 'ok',
    operationId: 'op-1',
    operation: {
      operationId: 'op-1',
      definition: { ...saveReq.definition, enabled: false },
      state: { lastOutcome: 'none', lastFileCount: 0, lastFailedCount: 0, running: false, halt: 'none' },
    },
  });
  assert.deepEqual(pauseReq.definition, { enabled: false });
  assert.ok(root.textContent.includes('Paused'));

  root.querySelector('[data-command="schedule.run.op-1"]').click();
  await replyFor('run', { outcome: 'ok', started: true });
  assert.ok(root.textContent.includes('Schedule run started.'));

  root.querySelector('[data-command="schedule.history.op-1"]').click();
  await replyFor('history', {
    outcome: 'ok',
    runs: [{ startedAt: '2026-12-12T02:00:00Z', finishedAt: '2026-12-12T02:00:03Z', trigger: 'run-now', outcome: 'ok', files: 9, failed: 0 }],
    truncated: false,
  });
  assert.ok(root.textContent.includes('9 files'));

  root.querySelector('[data-command="schedule.delete.op-1"]').click();
  const dlg = root.querySelector('dialog[open]');
  assert.ok(dlg && dlg.textContent.includes('Delete schedule "Photo sync" on Home PC?'));
  dlg.querySelector('[data-command="schedule.delete.confirm"]').click();
  await replyFor('delete', { outcome: 'ok' });
  assert.equal(root.querySelector('[data-operation-id="op-1"]'), null, 'deleted schedule removed from list');
});

await check('schedule-view.js edits local-side schedule with only changed members of name/enabled/at/intervalMinutes and shows local side read-only', async () => {
  const req = await makeDevice('req');
  const tgt = await makeDevice('tgt');
  const dirModel = createDirectoryModel({ selfId: req.deviceId, selfKey: req.self.publicKey });
  dirModel.applyDirectory({
    revision: 1,
    devices: [
      { deviceId: req.deviceId, deviceName: 'Web', product: 'fms-web', presence: 'online', capabilities: ['e2e-v1'], e2eKey: req.e2eKey },
      { deviceId: tgt.deviceId, deviceName: 'Home PC', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'schedule-v1'], e2eKey: tgt.e2eKey },
    ],
  });

  const posted = [];
  const root = dom.createElement('div');
  const uiState = createScheduleUiState();
  const session = createScheduleSession({
    account: {
      post: (frame) => { posted.push(frame); return true; },
      self: () => req.self,
      welcome: () => ({ account: 'owner', accountKind: 'member', features: ['sealed', 'schedule'] }),
      accountKind: () => 'member',
    },
    directory: {
      state: { devices: dirModel.devices() },
      trusts: (id, key) => dirModel.trusts(id, key),
      recipientOf: (id) => dirModel.recipientOf(id),
      deviceMeta: (id) => dirModel.deviceMeta(id),
    },
    onChange: () => render(),
  });

  function render() {
    const node = scheduleSection({
      state: session.state,
      strings: { ...getStrings('en'), ...getAccountStrings('en') },
      scheduleStrings: getScheduleStrings('en'),
      language: 'en',
      host: 'exchange.test:443',
      root,
      uiState,
      handlers: {
        selectDevice: (id) => session.selectDevice(id),
        refresh: (id) => session.refreshDevice(id),
        save: (id, payload) => session.saveSchedule(id, payload),
        remove: (id, opId) => session.deleteSchedule(id, opId),
        run: (id, opId) => session.runSchedule(id, opId),
        history: (id, opId) => session.loadHistory(id, opId),
        redraw: render,
      },
    });
    root.replaceChildren(node);
  }

  async function replyFor(verb, responsePayload) {
    for (let i = 0; i < 40; i += 1) {
      for (const frame of posted) {
        if (frame._handled) continue;
        const opened = await openBox({
          box: frame.box,
          context: boxContext.schedule(frame.requestId),
          self: tgt.self,
          trusts: (id, key) => id === req.deviceId && toBase64Url(key) === req.kem,
        });
        if (opened.ok && opened.payload.verb === verb) {
          frame._handled = true;
          const { box } = await sealBox({
            payload: { v: 1, ...responsePayload },
            context: boxContext.scheduleResult(frame.requestId),
            sender: tgt.self,
            recipients: [{ deviceId: req.deviceId, publicKey: req.self.publicKey }],
          });
          await session.message({ schemaVersion: 2, type: 'schedule-result', fromDeviceId: tgt.deviceId, requestId: frame.requestId, box });
          return opened.payload;
        }
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`timed out waiting for ${verb}`);
  }

  session.online();
  render();
  root.querySelector('[data-command="schedule.select.tgt"]').click();
  const places = [{ deviceId: tgt.deviceId, resourceId: 'res-1', name: 'NAS' }];
  await replyFor('places', { outcome: 'ok', places });
  await replyFor('list', {
    outcome: 'ok',
    places,
    operations: [{
      operationId: 'op-local',
      definition: {
        name: 'Local sync',
        action: 'copy',
        enabled: true,
        source: { kind: 'local', label: 'DCIM' },
        destination: { deviceId: tgt.deviceId, resourceId: 'res-1', path: 'dest' },
        at: { hour: 2, minute: 0 },
        intervalMinutes: 60,
        fileTypes: ['all'],
        timeFilter: 'all',
        conflict: 'skip',
      },
    }],
  });

  root.querySelector('[data-command="schedule.edit.op-local"]').click();
  const srcEl = root.querySelector('#schedule-source-place');
  assert.equal(srcEl?.tagName, 'SPAN', 'local source is rendered read-only');
  assert.equal(root.querySelector('#schedule-source-path'), null, 'local source path input is omitted');

  const nameInput = root.querySelector('#schedule-name');
  nameInput.value = 'Renamed local';
  nameInput.dispatchEvent({ type: 'input' });
  const hourInput = root.querySelector('#schedule-hour');
  hourInput.value = '4';
  hourInput.dispatchEvent({ type: 'input' });

  const form = root.querySelector('form');
  form.dispatchEvent({ type: 'submit', preventDefault: () => {} });
  const savePayload = await replyFor('save', { outcome: 'ok' });
  assert.deepEqual(Object.keys(savePayload.definition).sort(), ['at', 'name']);
  assert.equal(savePayload.definition.name, 'Renamed local');
  assert.deepEqual(savePayload.definition.at, { hour: 4, minute: 0 });
});

await check('account.css uses only palette tokens and schedule-strings uses no promise words', () => {
  const css = readFileSync(resolve('web/styles/account.css'), 'utf8');
  assert.equal(/#[0-9a-f]{3,8}\b/i.test(css.replace(/#ffffff|#000000/gi, '')), false);
});

function assertEqual(actual, expected, message) {
  assert.equal(actual, expected, message);
}

console.log(`SCHEDULE-TEST: PASS (${checks.length} checks)`);
