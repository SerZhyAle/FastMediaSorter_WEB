import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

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
  const dataGlyph = sel.match(/^\.glyph\[data-glyph="(.+)"\]$/);
  if (dataGlyph) return node.classList.contains('glyph') && node.getAttribute('data-glyph') === dataGlyph[1];
  const dataCmd = sel.match(/^\[data-command="(.+)"\]$/);
  if (dataCmd) return node.getAttribute('data-command') === dataCmd[1].replace(/\\(.)/g, '$1');
  const dataVerb = sel.match(/^\[data-verb="(.+)"\]$/);
  if (dataVerb) return node.getAttribute('data-verb') === dataVerb[1];
  if (sel.startsWith('#')) return node.id === sel.slice(1).replace(/\\(.)/g, '$1');
  if (sel.startsWith('.')) return node.classList.contains(sel.slice(1));
  if (sel === 'button') return node.tagName === 'BUTTON';
  if (sel === 'section') return node.tagName === 'SECTION';
  if (sel === 'input[type="checkbox"]') return node.tagName === 'INPUT' && node.type === 'checkbox';
  return false;
}

const dom = makeDom();
globalThis.document = dom;
globalThis.CSS = { escape: (s) => String(s).replace(/[^A-Za-z0-9_-]/g, (ch) => `\\${ch}`) };

const { surfaces, surfaceById, surfaceForRoute } = await import('../web/app/surfaces.js');
const { getStrings, missingKeys } = await import('../web/app/strings.js');
const { getAccountStrings } = await import('../web/app/account-strings.js');
const { helpEntries, resolveHelp } = await import('../web/app/help.js');
const { helpText, missingHelpTexts } = await import('../web/app/help-text.js');
const { buildFrame } = await import('../web/ui/shell.js');
const { createDirectoryModel } = await import('../web/app/directory.js');
const { createRemoteControlSession } = await import('../web/app/remote-control-session.js');
const { toBase64Url } = await import('../web/data/e2e/bytes.js');
const { boxContext, openBox, sealBox } = await import('../web/data/e2e/sealed-box.js');
const {
  createExternalControlView,
  formatHistoryLine,
  outcomeLabel,
  parseVerbArgs,
  transportLabel,
  waitingText,
} = await import('../web/ui/external-control-view.js');

const checks = [];
async function check(name, fn) {
  await fn();
  checks.push(name);
}

await check('surface registry registers #/external-control as work surface', () => {
  const s = surfaceById('external-control');
  assert.ok(s);
  assert.equal(s.route, '#/external-control');
  assert.equal(s.kind, 'work');
  assert.equal(s.titleKey, 'externalControl');
  assert.equal(s.helpTopic, 'external-control');
  assert.equal(surfaceForRoute('#/external-control')?.id, 'external-control');
});

await check('strings.js passes parity and matches WINDOW.md 0.12 sections 1 and 6 verbatim', () => {
  assert.deepEqual(missingKeys(), []);
  assert.equal(getStrings('en').externalControl, 'External control');
  assert.equal(getStrings('ru').externalControl, 'Внешнее управление');
  assert.equal(getStrings('uk').externalControl, 'Зовнішнє керування');
  assert.equal(getStrings('ru').externalControlC1Empty, 'Пока ни одно устройство вашего аккаунта не принимает команды. На том устройстве откройте внешнее управление и включите приём команд.');
  assert.equal(getStrings('uk').externalControlC1Empty, 'Поки жоден пристрій вашого акаунта не приймає команди. На тому пристрої відкрийте зовнішнє керування й увімкніть приймання команд.');
  assert.equal(getStrings('en').externalControlWaiting, 'Waiting for the answer..');
  assert.equal(getStrings('ru').externalControlWaiting, 'Ждём ответа..');
  assert.equal(getStrings('uk').externalControlWaiting, 'Чекаємо на відповідь..');
  assert.equal(getStrings('ru').externalControlC3Empty, 'Команды ещё не отправлялись.');
  assert.equal(getStrings('uk').externalControlC3Empty, 'Команди ще не надсилалися.');
  assert.equal(getStrings('en').externalControlClassRunsCode, 'Commands that run your terminal text on this device');
  assert.equal(getStrings('ru').externalControlClassRunsCode, 'Команды, которые выполняют ваш текст терминала на этом устройстве');
  assert.equal(getStrings('uk').externalControlClassRunsCode, 'Команди, що виконують ваш текст терміналу на цьому пристрої');
  const en = getStrings('en');
  for (const [outcome, expected] of [
    ['done', 'done'],
    ['accepted', 'accepted'],
    ['busy', 'busy'],
    ['failed', 'failed'],
    ['not-permitted', 'not allowed'],
    ['declined', 'declined'],
    ['expired', 'too late'],
    ['unknown-verb', 'no such command'],
    ['bad-argument', 'wrong arguments'],
    ['sealed-failed', 'could not be opened'],
    ['timeout', 'no answer in time'],
    ['power-cancelled', 'cancelled on the device'],
  ]) {
    assert.equal(outcomeLabel({ outcome, status: 'failed' }, en), expected);
  }
  for (const [lang, server, viaGd, waitingGd, powerClass, powerCancelled] of [
    ['en', 'Exchange server', 'via GD', 'Waiting for the answer via GD, up to {n} min..', "Commands that control this device's power and screen", 'cancelled on the device'],
    ['ru', 'Сервер обмена', 'через GD', 'Ждём ответа через GD, до {n} мин..', 'Команды, которые управляют питанием и экраном этого устройства', 'отменено на устройстве'],
    ['uk', 'Сервер обміну', 'через GD', 'Чекаємо на відповідь через GD, до {n} хв..', 'Команди, що керують живленням і екраном цього пристрою', 'скасовано на пристрої'],
  ]) {
    const s = getStrings(lang);
    assert.equal(s.externalControlTransportServer, server);
    assert.equal(s.externalControlTransportViaGd, viaGd);
    assert.equal(s.externalControlWaitingGd, waitingGd);
    assert.equal(s.externalControlClassDevicePower, powerClass);
    assert.equal(s.externalControlOutcomePowerCancelled, powerCancelled);
  }
});

await check('transport label and Drive waiting seam render per WINDOW.md 0.11 (W9)', () => {
  const en = getStrings('en');
  const ru = getStrings('ru');
  assert.equal(transportLabel({ transport: 'server' }, en), 'Exchange server');
  assert.equal(transportLabel({ transport: 'via-gd' }, en), 'via GD');
  assert.equal(transportLabel({ transport: 'server' }, ru), 'Сервер обмена');
  assert.equal(transportLabel({}, en), 'Exchange server');
  assert.equal(waitingText({ transport: 'server' }, en), 'Waiting for the answer..');
  assert.equal(waitingText({ transport: 'via-gd', gdDelayMinutes: 15 }, en), 'Waiting for the answer via GD, up to 15 min..');
  assert.equal(waitingText({ transport: 'via-gd', gdDelayMinutes: 1 }, ru), 'Ждём ответа через GD, до 1 мин..');
});

await check('shell.js places Settings item H action before About without switch or selection', () => {
  const strings = getStrings('en');
  const frame = buildFrame({
    surface: surfaceById('settings.general'),
    destinations: surfaces.filter((s) => s.kind === 'settings'),
    preferences: { theme: 'system', language: 'en', inputProfile: 'pointer', size: 1 },
    languageNames: { en: 'English' },
    sizeOptions: [{ value: 1, key: 'ordinary' }],
    drawerOpen: false,
  }, strings, {
    openExternalControl() {},
    closeSettings() {},
    toggleDrawer() {},
    openHelp() {},
  });
  const root = dom.createElement('div');
  root.append(...frame);
  const railItems = root.querySelectorAll('.rail-item');
  assert.equal(railItems[0].dataset.surface, 'settings.general');
  const buttonIndex = railItems.findIndex((item) => item.dataset.command === 'settings.externalControl');
  assert.ok(buttonIndex > 0, 'Settings item H action row present in the rail');
  assert.equal(railItems[buttonIndex].tagName, 'BUTTON');
  assert.equal(railItems[buttonIndex].getAttribute('aria-current'), null);
  assert.ok(railItems[buttonIndex].querySelector('.glyph[data-glyph="nav.go-to"]'));
  assert.equal(railItems[buttonIndex + 1].dataset.surface, 'settings.about');
  const railChecks = railItems.flatMap((item) => item.querySelectorAll('input[type="checkbox"]'));
  assert.equal(railChecks.length, 0, 'the Settings external-control entry carries no switch or selection');

  let closed = false;
  const workFrame = buildFrame({
    surface: surfaceById('external-control'),
    destinations: [],
    preferences: { size: 1 },
  }, strings, {
    closeExternalControl() { closed = true; },
    openHelp() {},
  });
  const workRoot = dom.createElement('div');
  workRoot.append(...workFrame);
  assert.equal(workRoot.querySelector('#page-title').textContent, 'External control');
  assert.equal(workRoot.querySelector('[data-command="app.settings"]'), null);
  assert.ok(workRoot.querySelector('[data-command="app.help"]'));
  workRoot.querySelector('[data-command="nav.back"]').click();
  assert.equal(closed, true);
});

await check('help-map.json, help.js, and help-text.js cover external-control and Settings action in EN/RU/UK', () => {
  const helpMap = JSON.parse(readFileSync(resolve('web/help/help-map.json'), 'utf8'));
  const resolved = resolveHelp(helpMap, 'external-control');
  assert.equal(resolved?.form, 'layer');
  assert.equal(resolved?.help, 'external-control');
  const ids = helpEntries.map((e) => e.id);
  for (const required of ['settings.externalControl', 'externalControl.devices', 'externalControl.commands', 'externalControl.history']) {
    assert.ok(ids.includes(required), `missing help entry ${required}`);
  }
  assert.deepEqual(missingHelpTexts(ids, ['en', 'ru', 'uk']), []);
  assert.ok(helpText('ru', 'externalControl.commands').length > 0);
});

await check('parseVerbArgs validates required strings, ints, bools, enums', () => {
  const en = getStrings('en');
  const verb = {
    name: 'edit',
    args: [
      { name: 'path', kind: 'path', required: true },
      { name: 'limit', kind: 'int', required: false, default: 5 },
      { name: 'dry', kind: 'bool', required: false, default: false },
      { name: 'mode', kind: 'enum', required: true, values: ['a', 'b'], default: 'a' },
    ],
  };
  const missing = parseVerbArgs(verb, { path: '', limit: 'abc' }, en);
  assert.equal(missing.ok, false);
  assert.equal(missing.errors.get('path'), en.externalControlArgRequired);
  assert.equal(missing.errors.get('limit'), en.externalControlArgInvalidInt);

  const good = parseVerbArgs(verb, { path: 'C:/tmp', limit: '12', dry: true, mode: 'b' }, en);
  assert.equal(good.ok, true);
  assert.deepEqual(good.args, { path: 'C:/tmp', limit: 12, dry: true, mode: 'b' });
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

await check('external-control-view drives C1-C3 end to end including confirmation, item GE, fallback, and no raw message', async () => {
  const ctrl = await makeDevice('ctrl');
  const tgt = await makeDevice('tgt');
  const dirModel = createDirectoryModel({ selfId: ctrl.deviceId, selfKey: ctrl.self.publicKey });
  dirModel.applyDirectory({
    revision: 1,
    devices: [
      { deviceId: ctrl.deviceId, deviceName: 'Web', product: 'fms-web', presence: 'online', capabilities: ['e2e-v1'], e2eKey: ctrl.e2eKey },
      { deviceId: tgt.deviceId, deviceName: 'Office PC', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'command-v1'], e2eKey: tgt.e2eKey },
    ],
  });
  const posted = [];
  let view = null;
  const session = createRemoteControlSession({
    account: {
      post: (frame) => { posted.push(frame); return true; },
      self: () => ctrl.self,
      welcome: () => ({ account: 'owner', accountKind: 'member', features: ['sealed', 'command'] }),
      accountKind: () => 'member',
    },
    directory: {
      state: { devices: dirModel.devices() },
      trusts: (id, key) => dirModel.trusts(id, key),
      recipientOf: (id) => dirModel.recipientOf(id),
      deviceMeta: (id) => dirModel.deviceMeta(id),
    },
    onChange: () => view?.update(),
    now: () => 1700000000000,
  });

  async function replyNext(index, payload) {
    for (let i = 0; i < 100 && !posted[index]; i += 1) await new Promise((r) => setTimeout(r, 5));
    const frameObj = posted[index];
    assert.ok(frameObj, `expected frame #${index}`);
    const opened = await openBox({
      box: frameObj.box,
      context: boxContext.command(frameObj.requestId),
      self: tgt.self,
      trusts: (id, key) => id === ctrl.deviceId && toBase64Url(key) === ctrl.kem,
    });
    assert.equal(opened.ok, true);
    const { box } = await sealBox({
      payload,
      context: boxContext.commandResult(frameObj.requestId),
      sender: tgt.self,
      recipients: [{ deviceId: ctrl.deviceId, publicKey: ctrl.self.publicKey }],
    });
    await session.message({ schemaVersion: 2, type: 'command-result', fromDeviceId: tgt.deviceId, requestId: frameObj.requestId, box });
    return opened.payload;
  }

  session.online();
  view = createExternalControlView({
    account: { control: { accountKind: () => 'member' } },
    session,
    strings: { ...getStrings('en'), ...getAccountStrings('en') },
    language: 'en',
  });

  await replyNext(0, { v: 1, status: 'done', exit: 0, data: { listening: true, cliVersion: '1.0' }, truncated: false });
  assert.deepEqual(view.root.querySelectorAll('section').map((s) => s.id), [
    'external-control-devices',
    'external-control-commands',
    'external-control-history',
  ]);
  const deviceRow = view.root.querySelector('[data-command="externalControl.select.tgt"]');
  assert.ok(deviceRow.textContent.includes('Exchange server'), 'C1 shows the transport that reaches the device (W9)');
  const forbidden = view.root.querySelectorAll('button').filter((b) => /^(Save|Apply|OK|Refresh)$/i.test(b.textContent.trim()));
  assert.equal(forbidden.length, 0);

  view.root.querySelector('[data-command="externalControl.select.tgt"]').click();
  await replyNext(1, {
    v: 1,
    status: 'done',
    exit: 0,
    data: {
      cliVersion: '1.0',
      commands: [
        { name: 'status', summary: 'State', risk: 'safe', args: [], remote: { confirm: 'grant' } },
        { name: 'send', summary: 'Send file', risk: 'leaves-machine', args: [{ name: 'name', kind: 'string', required: true }], remote: { confirm: 'grant' } },
        { name: 'device status', summary: 'Device state', risk: 'safe', args: [], remote: { confirm: 'grant' } },
        { name: 'device sleep', summary: 'Sleep', risk: 'device-power', args: [{ name: 'delay-seconds', kind: 'int', required: false, default: 0 }], remote: { confirm: 'grant' } },
        { name: 'device screenshot', summary: 'Take screenshot', risk: 'reads-user-data', args: [], remote: { confirm: 'grant' } },
        { name: 'device exec', summary: 'Run terminal command', risk: 'runs-code', args: [{ name: 'command', kind: 'string', required: true }], remote: { confirm: 'grant' } },
      ],
    },
    truncated: false,
  });

  view.root.querySelector('[data-command="externalControl.send.tgt.status"]').click();
  await replyNext(2, { v: 1, status: 'done', exit: 0, message: 'INTERNAL MESSAGE MUST NOT RENDER', data: { ok: true }, truncated: false });
  assert.equal(view.root.textContent.includes('INTERNAL MESSAGE MUST NOT RENDER'), false);

  const nameInput = view.root.querySelector('#ec-arg-tgt-send-name');
  nameInput.value = 'clip.png';
  nameInput.dispatchEvent({ type: 'input', currentTarget: nameInput });
  const beforeConfirm = posted.length;
  view.root.querySelector('[data-command="externalControl.send.tgt.send"]').click();
  const dialog = view.root.querySelector('dialog[open]');
  assert.ok(dialog && dialog.textContent.includes('Send this command?'));
  dialog.querySelector('[data-command="external-control.confirm.cancel"]').click();
  assert.equal(posted.length, beforeConfirm);

  view.root.querySelector('[data-command="externalControl.send.tgt.send"]').click();
  view.root.querySelector('dialog[open]').querySelector('[data-command="external-control.confirm.send"]').click();
  const sentLeaves = await replyNext(beforeConfirm, { v: 1, status: 'refused', exit: 10, reason: 'unknown-verb', message: 'DO NOT EXPOSE' });
  assert.equal(sentLeaves.args.name, 'clip.png');
  assert.equal(view.root.textContent.includes('The server refused this.'), true);
  assert.equal(view.root.textContent.includes('DO NOT EXPOSE'), false);

  const beforePower = posted.length;
  const powerSendBtn = view.root.querySelector('[data-command="externalControl.send.tgt.device sleep"]');
  powerSendBtn.click();
  const powerDialog = view.root.querySelector('dialog[open]');
  assert.ok(powerDialog, 'device-power opens controller-side confirmation dialog');
  assert.ok(powerDialog.textContent.includes('Send this command?'));
  assert.ok(powerDialog.textContent.includes("Commands that control this device's power and screen"));
  const cancelPower = powerDialog.querySelector('[data-command="external-control.confirm.cancel"]');
  assert.equal(powerDialog.ownerDocument.activeElement, cancelPower);
  cancelPower.click();
  assert.equal(posted.length, beforePower);

  powerSendBtn.click();
  view.root.querySelector('dialog[open]').querySelector('[data-command="external-control.confirm.send"]').click();
  const sentPower = await replyNext(beforePower, { v: 1, status: 'refused', exit: 16, reason: 'power-cancelled', message: 'CANCELLED ON DEVICE' });
  assert.equal(sentPower.verb, 'device sleep');
  assert.equal(sentPower.args['delay-seconds'], 0);
  assert.ok(view.root.textContent.includes("Commands that control this device's power and screen"), 'C2 offers the device verb with its class words');
  assert.equal(view.root.textContent.includes('CANCELLED ON DEVICE'), false);
  assert.equal(view.root.textContent.includes('The server refused this. (refused)'), true, 'power-cancelled shows the generic refusal with the status word');

  const historyItems = view.root.querySelectorAll('.external-control-history-item');
  assert.equal(historyItems.length, 3);
  assert.ok(historyItems[0].textContent.includes('Office PC - Sleep: cancelled on the device'));
  assert.ok(historyItems[1].textContent.includes('Office PC - Send file: no such command'));
  assert.ok(historyItems[2].textContent.includes('Office PC - State: done'));
  assert.ok(formatHistoryLine({ sentAt: 1700000000000, deviceName: 'PC', summary: 'Run', outcome: 'expired', status: 'refused' }, getStrings('ru'), 'ru').includes('слишком поздно'));
  assert.ok(formatHistoryLine({ sentAt: 1700000000000, deviceName: 'PC', summary: 'Спать', outcome: 'power-cancelled', status: 'refused' }, getStrings('ru'), 'ru').includes('отменено на устройстве'));

  const screenshotIndex = posted.length;
  const screenshot = view.root.querySelector('[data-verb="device screenshot"]');
  assert.ok(screenshot.textContent.includes('Commands that read your data'));
  screenshot.querySelector('[data-command="externalControl.send.tgt.device screenshot"]').click();
  assert.equal(view.root.querySelector('dialog[open]'), null);
  const capture = await replyNext(screenshotIndex, { v: 1, status: 'done', exit: 0, data: { path: 'example.png' }, truncated: false });
  assert.equal(capture.verb, 'device screenshot');
  assert.ok(view.root.textContent.includes('example.png'));

  const execIndex = posted.length;
  const terminal = view.root.querySelector('[data-verb="device exec"]');
  const classLabel = getStrings('en').externalControlClassRunsCode;
  assert.ok(terminal.textContent.includes(classLabel));
  const commandInput = terminal.querySelector('#ec-arg-tgt-device_exec-command');
  commandInput.value = 'inert fixture text';
  commandInput.dispatchEvent({ type: 'input', currentTarget: commandInput });
  const sendCommand = terminal.querySelector('[data-command="externalControl.send.tgt.device exec"]');
  sendCommand.click();
  const terminalDialog = view.root.querySelector('dialog[open]');
  assert.ok(terminalDialog.textContent.includes('Send this command?'));
  assert.ok(terminalDialog.textContent.includes(classLabel));
  const cancelCommand = terminalDialog.querySelector('[data-command="external-control.confirm.cancel"]');
  assert.equal(terminalDialog.ownerDocument.activeElement, cancelCommand);
  assert.equal(posted.length, execIndex);
  cancelCommand.click();
  assert.equal(posted.length, execIndex);

  sendCommand.click();
  view.root.querySelector('dialog[open]').querySelector('[data-command="external-control.confirm.send"]').click();
  const sentCommand = await replyNext(execIndex, { v: 1, status: 'done', exit: 0, data: { exit: 0, output: 'fixture response' }, truncated: false });
  assert.equal(posted.length, execIndex + 1);
  assert.equal(sentCommand.verb, 'device exec');
  assert.deepEqual(sentCommand.args, { command: 'inert fixture text' });
  assert.ok(view.root.textContent.includes('fixture response'));
});

console.log(`UI-TEST: PASS (${checks.length} checks)`);
