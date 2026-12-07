// Exchange account gate (ticket FMSWEB-0012). Static ES module: the corpus replay of
// tests/account-replay.js, then the real page in a same-origin frame with a fake exchange server behind
// its WebSocket. A PASS requires every declared check to have executed.

import { runReplay, replayChecks } from './account-replay.js';
import { decodeFrame, encodeFrame } from '../web/data/exchange-frame.js';
import { getAccountStrings, missingAccountKeys } from '../web/app/account-strings.js';
import { accountMessage, honestText } from '../web/app/account-messages.js';
import { loadDeviceKeys } from '../web/data/device-key-store.js';

// The device key lives in IndexedDB, which the virtual clock of the --dump-dom run never waits for.
const smokeClock = 'real';
// 16 replay checks (tests/account-replay.js) and 10 page checks.
const declaredChecks = 26;
const pageChecks = 10;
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
  for (let tries = 0; tries < 200; tries += 1) {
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

function navigate(win, hash) {
  if (win.location.hash === hash) return Promise.resolve();
  return new Promise((resolve) => {
    win.addEventListener('hashchange', () => resolve(), { once: true });
    win.location.hash = hash;
  });
}

const envelope = (type, members = {}) => ({ schemaVersion: 2, type, ...members });

// A fake exchange server behind the page's WebSocket: `answer(message)` returns the envelopes to send
// back; 'close' closes the stream. `unreachable()` true closes a socket before it opens, as a browser
// reports a stopped server or a wrong port (code 1006).
function serverSocket(log, answer, unreachable = () => false) {
  return class ServerSocket {
    constructor(url, protocol) {
      this.url = url;
      this.protocol = protocol;
      this.readyState = 0;
      this.listeners = {};
      this.sent = [];
      this.closedWith = null;
      log.push(this);
      const refused = unreachable();
      setTimeout(() => {
        if (refused) {
          this.readyState = 3;
          this.closedWith = 1006;
          this.emit('close', { code: 1006 });
          return;
        }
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
          if (reply === 'close') {
            this.close(1000);
          } else {
            const body = encodeFrame(reply, 262144);
            this.emit('message', { data: body.buffer });
          }
        }
      }, 0);
    }

    close(code = 1005) {
      if (this.readyState >= 2) return;
      this.readyState = 3;
      this.closedWith = code;
      this.emit('close', { code });
    }
  };
}

const secrets = {
  password: 'Passw0rdTest',
  newPassword: 'Vector-new-pw-2',
  invitation: 'a3gPp-pvQPdQN7qwDDVbyQ',
  token: 'YmEvY5H1r_faKt5O4KRuKBAlzsLKqXmIKiaqKUUBOCs',
  rotated: 'ujMEu4ekGr79YVv07c0oLQ_VRvHxU_bz8VlNg2tlqKY',
  code: 'QJJ9023F',
};

function accountServer(state) {
  return (message) => {
    const welcome = { account: 'carol', accountKind: 'member', publicEndpoint: state.x, keepaliveSeconds: 120, features: ['directory', 'pairing'], serverVersion: 'fake' };
    if (message.type === 'register') {
      if (state.refuseNext) {
        const reason = state.refuseNext;
        state.refuseNext = null;
        return [envelope('refused', { reason }), 'close'];
      }
      return [envelope('enrolled', { deviceToken: secrets.token, ...welcome })];
    }
    if (message.type === 'enroll') return [envelope('enrolled', { deviceToken: secrets.token, ...welcome })];
    if (message.type === 'hello') return [envelope('welcome', welcome)];
    // The page lists the directory as soon as it is online (DEVICE-EXCHANGE 7.4), and account requests
    // queue behind the one in flight (item EF), so an unanswered `list` would hold every later request.
    if (message.type === 'list') return [envelope('directory', { revision: 1, devices: [], resources: [], broadcasts: [] })];
    if (message.type === 'password-change') return [envelope('password-changed', { deviceToken: secrets.rotated })];
    if (message.type === 'account-delete') return [envelope('account-deleted'), 'close'];
    return [];
  };
}

function typeInto(doc, id, text) {
  const field = doc.getElementById(id);
  assert(field, `field ${id}`);
  field.value = text;
}

function storedEntry(win) {
  const raw = win.localStorage.getItem('fms-web.exchange-entry');
  return raw ? JSON.parse(raw) : null;
}

async function run() {
  if (replayChecks + pageChecks !== declaredChecks) throw new Error('declared count out of step with the checks');
  const read = async (name) => (await fetch(`vectors/${name}`)).json();
  const vectors = {
    connectionStrings: await read('connection-string-v1.json'),
    invitationStrings: await read('fmsw-224-connection-string-v1.json'),
    frames: await read('account-frames.json'),
  };
  await runReplay({ vectors, check });

  await check('account strings: every key in EN, RU and UK', () => {
    const missing = missingAccountKeys();
    assert(missing.length === 0, missing.join(', '));
  });

  for (const key of ['fms-web.preferences', 'fms-web.last-screen', 'fms-web.exchange-entry']) localStorage.removeItem(key);
  const x = `${location.hostname}:${location.port || '80'}`;
  const server = { x, refuseNext: 'invitation-invalid' };
  const link = `#FMSEXCH1:x=${encodeURIComponent(x)}&u=carol&i=${secrets.invitation}`;
  const win = await freshPage(link);
  const doc = win.document;
  const captured = [];
  for (const method of ['debug', 'info', 'warn', 'error', 'log']) {
    const original = win.console[method].bind(win.console);
    win.console[method] = (...parts) => {
      captured.push(parts.map(String).join(' '));
      original(...parts);
    };
  }
  const sockets = [];
  win.WebSocket = serverSocket(sockets, accountServer(server), () => {
    const refused = server.unreachableNext === true;
    server.unreachableNext = false;
    return refused;
  });
  const en = getAccountStrings('en');

  await check('an invitation link opens Create account with the invitation filled, the login editable, the destination first, no connection', async () => {
    await waitFor(() => doc.getElementById('account-register'), 'the registration form');
    assertEqual(win.location.hash, '#/exchange', 'the link fragment left the address bar');
    assert(doc.querySelector('#account-register .account-invitation').textContent.includes(en.accountInvitationFilled), 'invitation filled');
    assert(!doc.body.textContent.includes(secrets.invitation), 'the code is not drawn');
    const login = doc.getElementById('account-login');
    assertEqual(login.value, 'carol', 'login from u');
    assert(!login.readOnly && !login.disabled, 'login editable');
    const destination = doc.getElementById('account-destination');
    assert(destination.textContent.includes(x), 'host:port shown');
    const password = doc.getElementById('account-password');
    assert(destination.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING, 'destination before the password');
    assertEqual(sockets.length, 0, 'reading the string opened no socket');
  });

  await check('the honest text of item DE and the served-page sentence stand verbatim before the first password field', () => {
    const honest = doc.getElementById('account-honest');
    const texts = honestText('en');
    const paragraphs = [...honest.querySelectorAll('p')].map((node) => node.textContent);
    assert(paragraphs.includes(texts.honest), 'item DE verbatim');
    assert(paragraphs.includes(texts.servedPage), 'served-page sentence verbatim');
    assert(honest.compareDocumentPosition(doc.getElementById('account-password')) & Node.DOCUMENT_POSITION_FOLLOWING, 'before the password');
  });

  await check('a refusal shows what happened then what to try, word for word, the code only in details, in EN and RU', async () => {
    typeInto(doc, 'account-password', secrets.password);
    typeInto(doc, 'account-password-again', secrets.password);
    doc.querySelector('[data-command="account.register"]').click();
    const what = await waitFor(() => doc.querySelector('.account-message-what'), 'the refusal');
    const words = accountMessage('invitation-invalid', 'en');
    assertEqual(what.textContent, words.what, 'what happened');
    assertEqual(doc.querySelector('.account-message-advice').textContent, words.advice, 'what to try');
    assertEqual(doc.querySelector('.account-message-details code').textContent, 'invitation-invalid', 'code on the details line');
    assert(!what.textContent.includes('invitation-invalid'), 'the code is not the headline');
    assertEqual(sockets[0].sent[0].invitation, secrets.invitation, 'the contract member invitation');
    assertEqual(doc.getElementById('account-password').value, '', 'the password field was emptied');
    await navigate(win, '#/settings/general');
    doc.getElementById('language-ru').click();
    await navigate(win, '#/exchange');
    const ru = await waitFor(() => doc.querySelector('.account-message-what'), 'the refusal in Russian');
    assertEqual(ru.textContent, accountMessage('invitation-invalid', 'ru').what, 'Russian words');
    await navigate(win, '#/settings/general');
    doc.getElementById('language-en').click();
    await navigate(win, '#/exchange');
  });

  await check('an unreachable server shows what happened, the first step, Next step through the steps of the own network, the code only in details', async () => {
    await waitFor(() => doc.getElementById('account-register'), 'the form again');
    if (doc.querySelector('[data-command="account.otherInvitation"]')) doc.querySelector('[data-command="account.otherInvitation"]').click();
    await waitFor(() => doc.getElementById('account-invitation-code'), 'the invitation code field');
    typeInto(doc, 'account-invitation-code', secrets.invitation);
    typeInto(doc, 'account-login', 'carol');
    typeInto(doc, 'account-password', secrets.password);
    typeInto(doc, 'account-password-again', secrets.password);
    server.unreachableNext = true;
    doc.querySelector('[data-command="account.register"]').click();
    const next = await waitFor(() => doc.querySelector('[data-command="account.nextStep"]'), 'the Next step button');
    const words = accountMessage('unreachable', 'en', x);
    assertEqual(words.steps.length, 13, 'a page of 127.0.0.1 walks the steps of the own network');
    const what = doc.querySelector('.account-message-what');
    assertEqual(what.textContent, words.what, 'what happened');
    const step = doc.getElementById('account.nextStep-text');
    assertEqual(step.textContent, words.steps[0], 'the first step');
    assertEqual(next.textContent, en.accountNextStep, 'the label');
    next.click();
    assertEqual(step.textContent, words.steps[1], 'Next step shows the next step');
    for (let index = 2; index < words.steps.length; index += 1) doc.querySelector('[data-command="account.nextStep"]').click();
    assertEqual(step.textContent, words.steps.at(-1), 'the walk ends at the last step');
    assertEqual(doc.querySelector('[data-command="account.nextStep"]'), null, 'no Next step after the last');
    assertEqual(doc.querySelector('.account-message-details code').textContent, 'unreachable', 'code on the details line');
    assert(!what.textContent.includes('unreachable'), 'the code is not the headline');
  });

  let deviceId = null;
  await check('registration sends register with e2eKey, shows the account, keeps the key non-extractable and the token only sealed', async () => {
    await waitFor(() => doc.getElementById('account-register'), 'the form again');
    if (doc.querySelector('[data-command="account.otherInvitation"]')) doc.querySelector('[data-command="account.otherInvitation"]').click();
    await waitFor(() => doc.getElementById('account-invitation-code'), 'the invitation code field');
    typeInto(doc, 'account-invitation-code', secrets.invitation);
    typeInto(doc, 'account-login', 'carol');
    typeInto(doc, 'account-password', secrets.password);
    typeInto(doc, 'account-password-again', secrets.password);
    doc.querySelector('[data-command="account.register"]').click();
    await waitFor(() => doc.getElementById('account-status'), 'the signed-in account');
    const sent = sockets.at(-1).sent[0];
    assertEqual(sent.type, 'register', 'register');
    assertEqual(sent.product, 'fms-web', 'product');
    assert(sent.e2eKey && sent.e2eKey.v === 1 && sent.e2eKey.kem.length === 87, 'e2eKey of 65 bytes');
    const entry = storedEntry(win);
    assert(entry && entry.login === 'carol', 'entry kept');
    deviceId = entry.deviceId;
    assertEqual(deviceId, sent.deviceId, 'entry device');
    assert(!JSON.stringify(entry).includes(secrets.token), 'no token in clear in local storage');
    const keys = await loadDeviceKeys(deviceId);
    assert(keys, 'device key kept in IndexedDB');
    assertEqual(keys.privateKey.extractable, false, 'private key non-extractable');
    assert(doc.getElementById('account-status').textContent.includes('carol'), 'login shown');
  });

  await check('changing the password sends password-change and keeps the rotated token sealed', async () => {
    const before = storedEntry(win).token.ct;
    typeInto(doc, 'account-old-password', secrets.password);
    typeInto(doc, 'account-new-password', secrets.newPassword);
    typeInto(doc, 'account-new-password-again', secrets.newPassword);
    doc.querySelector('[data-command="account.changePassword"]').click();
    await waitFor(() => doc.getElementById('account-notice').textContent.includes(en.accountPasswordChanged), 'the notice');
    const sent = sockets.at(-1).sent.find((message) => message.type === 'password-change');
    assertEqual(sent.oldPassword, secrets.password, 'old password sent');
    assert(storedEntry(win).token.ct !== before, 'a new sealed token');
    assert(!win.localStorage.getItem('fms-web.exchange-entry').includes(secrets.rotated), 'rotated token not in clear');
  });

  await check('deleting lists what the server erases and that its log stays, asks the password, then forgets entry, token and key', async () => {
    const section = doc.getElementById('account-delete');
    assert(section.textContent.includes(en.accountDeleteIntro), 'what the server erases');
    assert(section.textContent.includes(en.accountDeleteLog), 'the log is not rewritten');
    typeInto(doc, 'account-delete-password', secrets.newPassword);
    doc.querySelector('[data-command="account.delete"]').click();
    const confirm = await waitFor(() => doc.querySelector('dialog[open] [data-command="account.confirm"]'), 'the confirmation');
    confirm.click();
    await waitFor(() => doc.getElementById('account-signin'), 'the forms again');
    assertEqual(sockets.at(-1).sent.find((message) => message.type === 'account-delete').password, secrets.newPassword, 'password sent');
    assertEqual(storedEntry(win), null, 'entry forgotten');
    assertEqual(await loadDeviceKeys(deviceId), null, 'key forgotten');
  });

  await check('a one-time code signs in; sign-out revokes this browser without bye and forgets it', async () => {
    doc.getElementById('account-secret-code').click();
    await waitFor(() => doc.getElementById('account-code'), 'the code field');
    typeInto(doc, 'account-login', 'carol');
    typeInto(doc, 'account-code', secrets.code.toLowerCase());
    doc.querySelector('[data-command="account.signIn"]').click();
    await waitFor(() => doc.getElementById('account-status'), 'signed in');
    const stream = sockets.at(-1);
    assertEqual(stream.sent[0].pairingCode, secrets.code, 'pairingCode sent');
    const own = storedEntry(win).deviceId;
    doc.querySelector('[data-command="account.signOut"]').click();
    const remove = await waitFor(() => doc.querySelector('dialog[open] [data-command="account.confirm"]'), 'the sign-out choice');
    assert(doc.querySelector('dialog[open]').textContent.includes(en.accountSignOutText), 'the choice explained');
    remove.click();
    await waitFor(() => doc.getElementById('account-signin'), 'signed out');
    const revoke = stream.sent.find((message) => message.type === 'revoke');
    assert(revoke && revoke.deviceId === own, 'revoke of its own device');
    assert(!stream.sent.some((message) => message.type === 'bye'), 'no bye');
    assertEqual(stream.closedWith, 1000, 'stream closed');
    assertEqual(storedEntry(win), null, 'entry forgotten');
    assertEqual(await loadDeviceKeys(own), null, 'key forgotten');
  });

  await check('no password, token, code or invitation in the console, the storage or the page', () => {
    const places = [captured.join('\n'), JSON.stringify({ ...win.localStorage }), doc.documentElement.outerHTML];
    for (const secret of Object.values(secrets)) {
      for (const place of places) assert(!place.includes(secret), `found ${secret.slice(0, 4)}..`);
    }
    assert(captured.some((line) => line.includes('account stream')), 'the console was captured');
  });

  for (const key of ['fms-web.preferences', 'fms-web.last-screen', 'fms-web.exchange-entry']) localStorage.removeItem(key);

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
