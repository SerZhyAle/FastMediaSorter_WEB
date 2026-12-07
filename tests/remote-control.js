import { getStrings, missingKeys } from '../web/app/strings.js';
import { getAccountStrings } from '../web/app/account-strings.js';
import { stepText } from '../web/app/check-ladder.js';
import { surfaceById, surfaceForRoute } from '../web/app/surfaces.js';
import { helpEntries, resolveHelp } from '../web/app/help.js';
import { helpText, missingHelpTexts } from '../web/app/help-text.js';
import { createDirectoryModel } from '../web/app/directory.js';
import { createRemoteControlSession } from '../web/app/remote-control-session.js';
import { toBase64Url } from '../web/data/e2e/bytes.js';
import { boxContext, openBox, sealBox } from '../web/data/e2e/sealed-box.js';
import { log } from '../web/data/log.js';
import { createExternalControlView, formatHistoryLine, outcomeLabel } from '../web/ui/external-control-view.js';

const declaredChecks = 10;
const smokeClock = 'real';
const results = document.getElementById('results');
const frame = document.getElementById('page');
const mount = document.getElementById('mount');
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

function loadPage(hash) {
  return new Promise((resolve) => {
    frame.addEventListener('load', () => resolve(frame.contentWindow), { once: true });
    frame.src = `../web/index.html${hash}`;
  });
}

function navigate(win, hash) {
  if (win.location.hash === hash) return Promise.resolve();
  return new Promise((resolve) => {
    win.addEventListener('hashchange', () => resolve(), { once: true });
    win.location.hash = hash;
  });
}

async function waitFor(probe, what) {
  for (let i = 0; i < 100; i += 1) {
    const value = probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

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

async function run() {
  localStorage.removeItem('fms-web.preferences');
  localStorage.removeItem('fms-web.last-screen');

  const win = await loadPage('#/local');
  const doc = win.document;

  await check('W1: Settings rail shows External control action before About without switch or selection', async () => {
    doc.querySelector('[data-command="app.settings"]').click();
    await waitFor(() => doc.querySelector('#settings-rail'), 'settings rail');
    const railItems = [...doc.querySelectorAll('#settings-rail .rail-item')];
    assertEqual(railItems[0].dataset.surface, 'settings.general', 'General first');
    const externalControlIndex = railItems.findIndex((item) => item.dataset.command === 'settings.externalControl');
    assertEqual(externalControlIndex, railItems.length - 2, 'External control directly precedes About');
    const externalControl = railItems[externalControlIndex];
    assertEqual(externalControl.tagName, 'BUTTON', 'External control is action button');
    assertEqual(externalControl.getAttribute('aria-current'), null, 'action row never selected');
    assert(externalControl.querySelector('.glyph[data-glyph="nav.go-to"]'), 'nav.go-to glyph');
    assertEqual(railItems.at(-1).dataset.surface, 'settings.about', 'About remains last');
    assertEqual(externalControl.querySelector('input[type="checkbox"]'), null, 'External control has no target toggle');

    await navigate(win, '#/settings/about');
    const draftInput = doc.createElement('input');
    draftInput.value = 'keep-me';
    doc.querySelector('#main').append(draftInput);
    doc.querySelector('[data-command="settings.externalControl"]').click();
    await waitFor(() => win.location.hash === '#/external-control', 'external-control route');
    // The hash changes at once; the page mounts the surface on the hashchange task that follows.
    await waitFor(() => doc.querySelector('main')?.dataset.surface === 'external-control', 'external-control surface');
    assertEqual(doc.querySelector('main').dataset.surface, 'external-control', 'external-control surface mounted');
  });

  await check('W3: External control work surface <= 48rem, Back/Escape/F1/?, no Save/Apply/OK/Refresh', async () => {
    const surface = surfaceById('external-control');
    assertEqual(surface.kind, 'work', 'work kind');
    assertEqual(surfaceForRoute('#/external-control')?.id, 'external-control', 'route registered');
    const main = doc.querySelector('#main');
    const container = main.querySelector('.external-control');
    assert(container, 'external-control container');
    const rootFont = Number.parseFloat(win.getComputedStyle(doc.documentElement).fontSize) || 16;
    const maxWidth = Number.parseFloat(win.getComputedStyle(container).maxInlineSize);
    assert(Number.isFinite(maxWidth) && maxWidth <= 48 * rootFont + 0.5, `maxInlineSize <= 48rem (got ${maxWidth})`);

    const title = doc.getElementById('page-title').textContent;
    assertEqual(title, getStrings('en').externalControl, 'header title');
    assert(doc.querySelector('[data-command="app.help"]'), '? help button');
    assert(doc.querySelector('[data-command="nav.back"]'), 'Back button');
    const forbidden = [...doc.querySelectorAll('button')].filter((b) => /^(Save|Apply|OK|Refresh)$/i.test(b.textContent.trim()));
    assertEqual(forbidden.length, 0, 'no Save/Apply/OK/Refresh buttons');

    doc.querySelector('[data-command="app.help"]').click();
    const layer = await waitFor(() => doc.querySelector('.help-layer'), 'help layer');
    assert(layer.querySelectorAll('.help-pin').length >= 3, 'help pins shown');
    // The key goes where a real press goes: the focused mark inside the layer, which takes Escape first.
    assert(layer.contains(doc.activeElement), 'focus inside the help layer');
    doc.activeElement.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitFor(() => !doc.querySelector('.help-layer'), 'help layer closed');
    assertEqual(win.location.hash, '#/external-control', 'stayed on external-control after closing help');

    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    // Wait for the mounted page too: the next Escape is judged by the surface on screen, not by the hash.
    await waitFor(() => win.location.hash === '#/settings/about' && doc.querySelector('main')?.dataset.surface === 'settings.about', 'returned to Settings About');
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitFor(() => win.location.hash === '#/local', 'Settings still returns to #/local');
  });

  await check('W4: C1-C3 order and exact EN/RU/UK WINDOW.md 0.9 section 6 strings', async () => {
    assertEqual(missingKeys().length, 0, 'locale parity');
    await navigate(win, '#/external-control');
    const headings = [...doc.querySelectorAll('.external-control section')].map((s) => s.id);
    assertEqual(headings.join(','), 'external-control-devices,external-control-commands,external-control-history', 'C1-C2-C3 order');
    assertEqual(getStrings('ru').externalControlC1Empty, 'Пока ни одно устройство вашего аккаунта не принимает команды. На том устройстве откройте внешнее управление и включите приём команд.', 'RU c1-empty');
    assertEqual(getStrings('uk').externalControlC1Empty, 'Поки жоден пристрій вашого акаунта не приймає команди. На тому пристрої відкрийте зовнішнє керування й увімкніть приймання команд.', 'UK c1-empty');
    assertEqual(getStrings('ru').externalControlC3Empty, 'Команды ещё не отправлялись.', 'RU c3-empty');
    assertEqual(getStrings('uk').externalControlC3Empty, 'Команди ще не надсилалися.', 'UK c3-empty');
    assertEqual(getStrings('en').externalControlWaiting, 'Waiting for the answer..', 'EN waiting');
  });

  const ctrl = await makeDevice('ctrl-ui');
  const tgt = await makeDevice('tgt-ui');
  const dirModel = createDirectoryModel({ selfId: ctrl.deviceId, selfKey: ctrl.self.publicKey });
  dirModel.applyDirectory({
    revision: 1,
    devices: [
      { deviceId: ctrl.deviceId, deviceName: 'Browser', product: 'fms-web', presence: 'online', capabilities: ['e2e-v1'], e2eKey: ctrl.e2eKey },
      { deviceId: tgt.deviceId, deviceName: 'Studio PC', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'command-v1'], e2eKey: tgt.e2eKey },
    ],
  });
  const posted = [];
  let view = null;
  const session = createRemoteControlSession({
    account: {
      post: (frame) => {
        posted.push(frame);
        return true;
      },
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

  async function replyNext(expectedIndex, payload) {
    const frameObj = await waitFor(() => posted[expectedIndex], `posted frame #${expectedIndex}`);
    const opened = await openBox({
      box: frameObj.box,
      context: boxContext.command(frameObj.requestId),
      self: tgt.self,
      trusts: (id, key) => id === ctrl.deviceId && toBase64Url(key) === ctrl.kem,
    });
    assert(opened.ok, 'target opened controller box');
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
  mount.replaceChildren(view.root);

  await check('W8 C1+C2: target listed, status queried, commands cached, typed args sent', async () => {
    await replyNext(0, { v: 1, status: 'done', exit: 0, data: { ready: true, cliVersion: '1.0' }, truncated: false });
    const deviceBtn = mount.querySelector('[data-command="externalControl.select.tgt-ui"]');
    assert(deviceBtn, 'target button rendered');
    assert(mount.textContent.includes('Fast Media Sorter & Sharing for Windows'), 'item CX program name');
    assert(mount.textContent.includes('ready: true'), 'status summary shown');

    deviceBtn.click();
    await replyNext(1, {
      v: 1,
      status: 'done',
      exit: 0,
      data: {
        cliVersion: '1.0',
        commands: [
          {
            name: 'note add',
            summary: 'Add note',
            risk: 'writes-user-data',
            args: [
              { name: 'text', kind: 'string', required: true, description: 'Note text' },
              { name: 'count', kind: 'int', required: false, default: 2 },
              { name: 'pin', kind: 'bool', required: false, default: true },
              { name: 'mode', kind: 'enum', required: true, values: ['fast', 'full'], default: 'fast' },
            ],
            remote: { confirm: 'grant' },
          },
          {
            name: 'ping',
            summary: 'Ping target',
            risk: 'safe',
            args: [],
            remote: { confirm: 'grant' },
          },
          {
            name: 'device sleep',
            summary: 'Sleep',
            risk: 'device-power',
            args: [{ name: 'delay-seconds', kind: 'int', required: false, default: 0 }],
            remote: { confirm: 'grant' },
          },
          {
            name: 'device exec',
            summary: 'Run terminal command',
            risk: 'runs-code',
            args: [{ name: 'command', kind: 'string', required: true }],
            remote: { confirm: 'grant' },
          },
        ],
      },
      truncated: false,
    });
    assert(mount.querySelector('[data-verb="ping"]'), 'safe verb rendered');
    mount.querySelector('[data-command="externalControl.send.tgt-ui.ping"]').click();
    const sentPing = await replyNext(2, { v: 1, status: 'done', exit: 0, message: 'DO NOT SHOW RAW', data: { pong: 'ok' }, truncated: false });
    assertEqual(sentPing.verb, 'ping', 'ping sent immediately');
    assert(!mount.textContent.includes('DO NOT SHOW RAW'), 'raw answer.message never rendered');
    // WINDOW.md C2: the answer's data is shown under the verb, one term and value per member.
    const data = await waitFor(() => mount.querySelector('[data-verb="ping"] .external-control-data'), 'answer data under the verb');
    assertEqual([...data.querySelectorAll('dt, dd')].map((node) => node.textContent).join('='), 'pong=ok', 'answer data rendered');
  });

  await check('W8 confirmation: writes-user-data asks Send this command?, Cancel skips dispatch, Confirm sends typed args', async () => {
    const textInput = mount.querySelector('#ec-arg-tgt-ui-note_add-text');
    textInput.value = 'hello';
    textInput.dispatchEvent(new Event('input', { bubbles: true }));
    const sendBtn = mount.querySelector('[data-command="externalControl.send.tgt-ui.note add"]');
    const beforeCount = posted.length;
    sendBtn.click();
    const dialog = await waitFor(() => mount.querySelector('dialog[open]'), 'confirmation dialog');
    assert(dialog.textContent.includes('Send this command?'), 'confirm title');
    assertEqual(document.activeElement.dataset.command, 'external-control.confirm.cancel', 'Cancel focused first');
    document.activeElement.click();
    await waitFor(() => !mount.querySelector('dialog[open]'), 'dialog closed on cancel');
    assertEqual(posted.length, beforeCount, 'cancel did not post command');

    sendBtn.click();
    const dialog2 = await waitFor(() => mount.querySelector('dialog[open]'), 'second confirm dialog');
    dialog2.querySelector('[data-command="external-control.confirm.send"]').click();
    const sentNote = await replyNext(beforeCount, { v: 1, status: 'done', exit: 0, data: { saved: true }, truncated: false });
    assertEqual(sentNote.args.text, 'hello', 'string arg');
    assertEqual(sentNote.args.count, 2, 'int arg parsed');
    assertEqual(sentNote.args.pin, true, 'bool arg');
    assertEqual(sentNote.args.mode, 'fast', 'enum arg');
  });

  await check('W8 refusals: item GE unavailable + pc-asleep, unknown token generic 7.10 refusal, no answer.message', async () => {
    const sendBtn = mount.querySelector('[data-command="externalControl.send.tgt-ui.ping"]');
    const idx = posted.length;
    sendBtn.click();
    await waitFor(() => posted[idx], 'ping frame for server unavailable');
    await session.message({ schemaVersion: 2, type: 'command-result', fromDeviceId: tgt.deviceId, requestId: posted[idx].requestId, reason: 'unavailable' });
    await waitFor(() => mount.textContent.includes('running and online'), 'item GE unavailable text');
    // Item GE row `unavailable` names the one step `pc-asleep`; a reason on the wire is not walked (item CY),
    // so the step is shown without a Next step button.
    const card = mount.querySelector('[data-verb="ping"]');
    assert(card.textContent.includes(stepText('pc-asleep', 'en')), 'pc-asleep step shown');
    assertEqual(card.querySelector('[data-command="externalControl.answer.tgt-ui.ping"]'), null, 'one step, no Next step button');

    const idx2 = posted.length;
    sendBtn.click();
    await replyNext(idx2, { v: 1, status: 'refused', exit: 10, reason: 'unknown-verb', message: 'SECRET SERVER MESSAGE' });
    await waitFor(() => mount.textContent.includes('The server refused this.'), 'generic 7.10 refusal');
    assert(!mount.textContent.includes('SECRET SERVER MESSAGE'), 'raw message hidden on refusal');
  });

  await check('W8 C3: newest-first Sent commands line shape and outcome words', () => {
    const items = [...mount.querySelectorAll('.external-control-history-item')].map((el) => el.textContent);
    assertEqual(items.length, 4, 'four history entries');
    assert(items[0].includes('Studio PC - Ping target: no such command'), `latest entry unknown-verb: ${items[0]}`);
    assert(items[1].includes('Studio PC - Ping target: failed'), `second entry unavailable/failed: ${items[1]}`);
    assert(items[2].includes('Studio PC - Add note: done'), `third entry Add note done: ${items[2]}`);
    assert(items[3].includes('Studio PC - Ping target: done'), `oldest entry Ping done: ${items[3]}`);

    const sampleLine = formatHistoryLine({
      sentAt: 1700000000000,
      deviceName: 'Desktop',
      summary: 'Status',
      waiting: false,
      outcome: 'timeout',
      status: 'failed',
    }, getStrings('en'), 'en');
    assert(sampleLine.includes('Desktop - Status: no answer in time'), 'C3 timeout wording');
    assertEqual(outcomeLabel({ outcome: 'unknown-custom', status: 'busy' }, getStrings('en')), 'busy', 'status fallback');
  });

  await check('C2 asks before sending a device-power command (W8 0.13)', async () => {
    const card = mount.querySelector('[data-verb="device sleep"]');
    const send = card.querySelector('[data-command="externalControl.send.tgt-ui.device sleep"]');
    const before = posted.length;
    send.click();
    const dialog = await waitFor(() => mount.querySelector('dialog[open]'), 'device-power confirmation');
    assert(dialog.textContent.includes(getStrings('en').externalControlClassDevicePower), 'device-power class is named');
    assertEqual(document.activeElement.dataset.command, 'external-control.confirm.cancel', 'Cancel focused first');
    document.activeElement.click();
    await waitFor(() => !mount.querySelector('dialog[open]'), 'device-power confirmation dismissed');
    assertEqual(posted.length, before, 'Cancel sends nothing');

    send.click();
    mount.querySelector('dialog[open] [data-command="external-control.confirm.send"]').click();
    const received = await replyNext(before, { v: 1, status: 'refused', exit: 16, reason: 'power-cancelled', message: 'cancelled' });
    assertEqual(posted.length, before + 1, 'Send posts one power request');
    assertEqual(received.verb, 'device sleep', 'power verb sent');
    assertEqual(received.args['delay-seconds'], 0, 'default delay preserved');
  });

  await check('C2 asks before sending the advertised terminal command', async () => {
    const card = mount.querySelector('[data-verb="device exec"]');
    const input = card.querySelector('input');
    input.value = 'inert fixture text';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const send = card.querySelector('[data-command="externalControl.send.tgt-ui.device exec"]');
    const before = posted.length;
    send.click();
    const dialog = await waitFor(() => mount.querySelector('dialog[open]'), 'terminal confirmation');
    assert(dialog.textContent.includes(getStrings('en').externalControlClassRunsCode), 'terminal class is named');
    assertEqual(document.activeElement.dataset.command, 'external-control.confirm.cancel', 'Cancel focused first');
    document.activeElement.click();
    await waitFor(() => !mount.querySelector('dialog[open]'), 'confirmation dismissed');
    assertEqual(posted.length, before, 'Cancel sends nothing');

    send.click();
    mount.querySelector('dialog[open] [data-command="external-control.confirm.send"]').click();
    const received = await replyNext(before, { v: 1, status: 'done', exit: 0, data: { exit: 0, output: 'fixture response' }, truncated: false });
    assertEqual(posted.length, before + 1, 'Send posts one request');
    assertEqual(received.verb, 'device exec', 'manifest verb sent');
    assertEqual(received.args.command, 'inert fixture text', 'argument preserved');
    assert(mount.textContent.includes('fixture response'), 'answer rendered');
  });

  await check('Context help: help-map.json, help.js, and help-text.js cover external-control in EN/RU/UK', async () => {
    const map = await (await fetch('../web/help/help-map.json')).json();
    const resolved = resolveHelp(map, 'external-control');
    assertEqual(resolved?.form, 'layer', 'external-control form layer');
    assertEqual(resolved?.help, 'external-control', 'external-control help topic');
    const missing = missingHelpTexts(helpEntries.map((e) => e.id), ['en', 'ru', 'uk']);
    assertEqual(missing.length, 0, `missing help texts: ${missing.join(', ')}`);
    assert(helpText('uk', 'settings.externalControl').length > 0, 'UK help text present');
  });

  mount.replaceChildren();
  localStorage.removeItem('fms-web.preferences');
  localStorage.removeItem('fms-web.last-screen');

  const counted = executed === declaredChecks;
  const verdict = failures === 0 && counted
    ? `SMOKE: PASS (${executed} checks)`
    : `SMOKE: FAIL (${failures} failed, ${executed} of ${declaredChecks} executed)`;
  results.textContent = [...lines, verdict].join('\n');
  if (failures === 0 && counted) log.info(verdict);
  else log.error(verdict);
}

run().catch((error) => {
  results.textContent = [...lines, `FAIL unhandled: ${error}`, 'SMOKE: FAIL'].join('\n');
  log.error(`SMOKE: FAIL (${error && error.message ? error.message : error})`);
});
