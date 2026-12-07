// Cached copy gate (ticket S0020 phase 2). Static ES module: the state machine and its lines, the worker adapter
// against a fake container, the About block and the update notice drawn by the shell, then the worker file and
// the root manifest as served. A PASS requires every declared check to have executed.

import { cachedCopyText, nextState, savingState, unpackagedState, updateReady } from '../web/app/cached-copy.js';
import { getStrings, localeCodes } from '../web/app/strings.js';
import { settingsDestinations, surfaceById } from '../web/app/surfaces.js';
import { startAppCache } from '../web/data/app-cache.js';
import { buildFrame } from '../web/ui/shell.js';

const declaredChecks = 12;
// Read over DevTools on the real clock, so Edge reports it as Chrome does (CLAUDE.md section 5).
const smokeClock = 'real';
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

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

class FakeWorker extends EventTarget {
  constructor(build, state = 'installing') {
    super();
    this.build = build;
    this.state = state;
    this.posted = [];
  }

  postMessage(message, ports = []) {
    this.posted.push(message.type);
    if (message.type === 'build') ports[0].postMessage({ build: this.build });
  }

  setState(state) {
    this.state = state;
    this.dispatchEvent(new Event('statechange'));
  }
}

function fakeRegistration({ installing = null, waiting = null, active = null } = {}) {
  const registration = new EventTarget();
  return Object.assign(registration, { installing, waiting, active, update: async () => {} });
}

function fakeWindow({ secure = true, register, controller = null, container = undefined } = {}) {
  const serviceWorker = container === null ? undefined : (container ?? Object.assign(new EventTarget(), { controller, register }));
  const reloads = [];
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  return {
    navigator: { serviceWorker },
    isSecureContext: secure,
    document: doc,
    location: { reload: () => reloads.push('reload') },
    reloads,
    serviceWorker,
  };
}

function start(win) {
  const events = [];
  const handle = startAppCache({ win, onEvent: (event) => events.push(event) });
  return { events, handle };
}

const actions = new Proxy({}, { get: (target, name) => target[name] ?? (() => {}) });

function frameFor(language, { appVersion = null, cachedCopy }) {
  const strings = getStrings(language);
  const host = document.createElement('div');
  host.append(...buildFrame({
    surface: surfaceById('settings.about'),
    destinations: settingsDestinations,
    preferences: { theme: 'system', language, inputProfile: 'pointer', size: 1 },
    languageNames: { en: 'English', ru: 'Русский', uk: 'Українська' },
    sizeOptions: [],
    drawerOpen: false,
    diagnosticNote: '',
    appVersion,
    cachedCopy,
  }, strings, actions));
  return { host, strings };
}

async function run() {
  await check('every state has a line in every language, the version filled in', () => {
    const phases = ['unpackaged', 'saving', 'saved', 'update', 'unsupported', 'insecure', 'untrusted', 'failed'];
    for (const language of localeCodes) {
      const strings = getStrings(language);
      for (const phase of phases) {
        const text = cachedCopyText({ phase, version: '26.1121.1843' }, strings);
        assert(text.length > 0 && !text.includes('{version}'), `${language}/${phase} has no finished line`);
      }
    }
  });

  await check('an announced update stays announced until the person acts', () => {
    let state = nextState(savingState, { type: 'update', version: '26.1122.0900' });
    assert(updateReady(state), 'update announced');
    state = nextState(state, { type: 'saved' });
    state = nextState(state, { type: 'refused', reason: 'failed' });
    assertEqual(state.phase, 'update', 'a late saved or refusal does not hide it');
    assertEqual(nextState(unpackagedState, { type: 'saved' }).phase, 'saved', 'saved without an update');
  });

  await check('the update line names the build, or says a newer one is ready without it', () => {
    const en = getStrings('en');
    assert(cachedCopyText({ phase: 'update', version: '26.1122.0900' }, en).includes('26.1122.0900'), 'names the build');
    const bare = cachedCopyText({ phase: 'update', version: null }, en);
    assertEqual(bare, en.cachedCopyUpdateNoVersion, 'no build, no brackets');
  });

  await check('the adapter refuses with the reason when the browser cannot keep a copy', async () => {
    const unsupported = start(fakeWindow({ container: null }));
    assertEqual(unsupported.events[0].reason, 'unsupported', 'no service worker API');
    const insecure = start(fakeWindow({ secure: false, register: async () => fakeRegistration() }));
    assertEqual(insecure.events[0].reason, 'insecure', 'not a secure context');
    const certificate = start(fakeWindow({ register: async () => { throw Object.assign(new Error('certificate'), { name: 'SecurityError' }); } }));
    await tick();
    assertEqual(certificate.events[0].reason, 'untrusted', 'a refused certificate');
    const other = start(fakeWindow({ register: async () => { throw new TypeError('script failed'); } }));
    await tick();
    assertEqual(other.events[0].reason, 'failed', 'any other failure');
  });

  await check('a first install is saving, then saved; a failed first install says so', async () => {
    const worker = new FakeWorker('A');
    const first = start(fakeWindow({ register: async () => fakeRegistration({ installing: worker }) }));
    await tick();
    assertEqual(first.events[0].type, 'saving', 'saving first');
    worker.setState('installed');
    assertEqual(first.events[1].type, 'saved', 'then saved');
    const broken = new FakeWorker('A');
    const failed = start(fakeWindow({ register: async () => fakeRegistration({ installing: broken }) }));
    await tick();
    broken.setState('redundant');
    assertEqual(failed.events[1].reason, 'failed', 'redundant first worker');
    const kept = start(fakeWindow({ register: async () => fakeRegistration({ active: new FakeWorker('A', 'activated') }) }));
    await tick();
    assertEqual(kept.events[0].type, 'saved', 'a copy kept on an earlier visit');
  });

  await check('a waiting build is announced with its version and applied only on the go-ahead', async () => {
    const waiting = new FakeWorker('B', 'installed');
    const win = fakeWindow({ controller: new FakeWorker('A', 'activated'), register: async () => fakeRegistration({ waiting }) });
    const { events, handle } = start(win);
    await tick();
    assertEqual(events[0].type, 'update', 'announced');
    assertEqual(events[0].version, 'B', 'with the version the worker reported');
    assert(!waiting.posted.includes('activate') && win.reloads.length === 0, 'nothing happens before the go-ahead');
    handle.apply();
    assert(waiting.posted.includes('activate'), 'the waiting build is told to take over');
    assertEqual(win.reloads.length, 0, 'no reload until the new build is in charge');
    win.serviceWorker.dispatchEvent(new Event('controllerchange'));
    assertEqual(win.reloads.length, 0, 'taking control is not yet the end of the takeover');
    waiting.setState('activated');
    assertEqual(win.reloads.length, 1, 'one reload once the new build is active');
    assertEqual(events.filter((event) => event.type === 'update').length, 1, 'the tab that asked is not told again');
  });

  await check('the tab of the first visit, not under the worker, still hears of the next build', async () => {
    const next = new FakeWorker('B');
    const registration = fakeRegistration({ active: new FakeWorker('A', 'activated') });
    const win = fakeWindow({ controller: null, register: async () => registration });
    const { events } = start(win);
    await tick();
    registration.installing = next;
    registration.dispatchEvent(new Event('updatefound'));
    next.setState('installed');
    await tick();
    const update = events.find((event) => event.type === 'update');
    assert(update && update.version === 'B', 'announced with the version');
  });

  await check('a tab that did not ask learns of the build in charge, and its go-ahead only reloads it', async () => {
    const control = new FakeWorker('B', 'activated');
    const win = fakeWindow({ controller: control, register: async () => fakeRegistration({ active: control }) });
    const { events, handle } = start(win);
    await tick();
    win.serviceWorker.dispatchEvent(new Event('controllerchange'));
    await tick();
    const update = events.find((event) => event.type === 'update');
    assert(update && update.version === 'B', 'announced with the build in charge');
    handle.apply();
    assertEqual(win.reloads.length, 1, 'the go-ahead reloads');
    assert(!control.posted.includes('activate'), 'nothing was told to take over');
  });

  await check('About shows the stamp, the cached copy line and an unavailable update control, in every language', () => {
    for (const language of localeCodes) {
      const { host, strings } = frameFor(language, { appVersion: '26.1121.1843', cachedCopy: { text: getStrings(language).cachedCopyUntrusted, updateReady: false } });
      assertEqual(host.querySelector('[aria-labelledby="about-version"] p').textContent, '26.1121.1843', `${language} stamp`);
      assertEqual(host.querySelector('#about-version').textContent, strings.appVersion, `${language} heading`);
      const status = host.querySelector('#about-cached-copy-status');
      assertEqual(status.getAttribute('role'), 'status', `${language} live region`);
      assertEqual(status.textContent, strings.cachedCopyUntrusted, `${language} reason`);
      const button = host.querySelector('[data-command="about.update"]');
      assertEqual(button.getAttribute('aria-disabled'), 'true', `${language} unavailable`);
      assertEqual(button.getAttribute('aria-describedby'), 'about-cached-copy-status', `${language} reason is its description`);
      assertEqual(host.querySelector('.app-status'), null, `${language} no notice without an update`);
    }
    const bare = frameFor('en', { cachedCopy: { text: '', updateReady: false } });
    assertEqual(bare.host.querySelector('[aria-labelledby="about-version"] p').textContent, bare.strings.appVersionUnpackaged, 'unpackaged copy says so');
  });

  await check('a ready update shows the labelled notice under the header, and both buttons are the go-ahead', () => {
    for (const language of localeCodes) {
      const calls = [];
      const strings = getStrings(language);
      const text = cachedCopyText({ phase: 'update', version: '26.1122.0900' }, strings);
      const host = document.createElement('div');
      host.append(...buildFrame({
        surface: surfaceById('settings.about'),
        destinations: settingsDestinations,
        preferences: { theme: 'system', language, inputProfile: 'pointer', size: 1 },
        languageNames: {},
        sizeOptions: [],
        drawerOpen: false,
        diagnosticNote: '',
        appVersion: '26.1121.1843',
        cachedCopy: { text, updateReady: true },
      }, strings, { ...actions, applyUpdate: () => calls.push('apply') }));
      const notice = host.querySelector('.app-status');
      assert(notice && host.children[1] === notice && host.children[0].tagName === 'HEADER', `${language} notice under the header`);
      assertEqual(notice.getAttribute('aria-label'), strings.appStatusLabel, `${language} labelled`);
      assertEqual(notice.querySelector('.app-status-text').textContent, text, `${language} text`);
      notice.querySelector('[data-command="app.update"]').click();
      const about = host.querySelector('[data-command="about.update"]');
      assertEqual(about.getAttribute('aria-disabled'), null, `${language} About control available`);
      about.click();
      assertEqual(calls.length, 2, `${language} both buttons act`);
    }
  });

  await check('the worker file keeps what the packager and the page rely on', async () => {
    const source = await (await fetch('../web/sw.js')).text();
    const count = (needle) => source.split(needle).length - 1;
    assertEqual(count("'__FMS_BUILD__'"), 1, 'one build placeholder');
    assertEqual(count('__FMS_ASSETS__'), 1, 'one file-list placeholder');
    assertEqual(count('skipWaiting'), 1, 'takes over only on the message');
    assertEqual(count('clients.claim'), 0, 'never claims a tab by itself');
    assert(source.includes('if (!kept.has(path)) return;'), 'passes through what it does not keep');
    assert(source.includes("cache: 'reload'") && !source.includes('addAll'), 'keeps files fetched past the HTTP cache');
    assert(!/indexedDB|localStorage|Authorization|credentials/.test(source), 'touches no stored value or credential');
  });

  await check('the root manifest names the page at the server root with icons that exist', async () => {
    const url = new URL('../web/manifest.webmanifest', import.meta.url);
    const manifest = JSON.parse(await (await fetch(url)).text());
    assertEqual(manifest.id, '/', 'id');
    assertEqual(manifest.start_url, '/', 'start_url');
    assertEqual(manifest.scope, '/', 'scope');
    assertEqual(manifest.name, getStrings('en').appName, 'the public name');
    assert(Array.isArray(manifest.icons) && manifest.icons.length > 0, 'icons');
    for (const icon of manifest.icons) {
      const response = await fetch(new URL(icon.src, url));
      assert(response.ok, `icon ${icon.src} is served`);
    }
  });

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
