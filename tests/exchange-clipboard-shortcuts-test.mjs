// Fast Node verification suite for FMSWEB-0087 (matrix row 20; register F020):
// runs the full exchange-replay (21 checks) suite plus unit and headless DOM checks for
// manifest.webmanifest shortcuts, fragment routing, engine support detection, EN/RU/UK strings,
// help text, and disabled-with-reason rendering on unsupported floor engines.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runReplay as runExchangeReplay, replayChecks as exchangeReplayChecks } from './exchange-replay.js';
import { clipboardShortcutForFragment } from '../web/app/surfaces.js';
import { clipboardShortcutSupport } from '../web/data/browser-facts.js';
import { clipboardSection } from '../web/ui/clipboard-view.js';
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
      setAttribute(name, val) {
        const str = String(val);
        attrs.set(name, str);
        if (name === 'id') el.id = str;
        if (name === 'class') el.className = str;
        if (name.startsWith('data-')) el.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = str;
      },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
      hasAttribute(name) { return attrs.has(name); },
      removeAttribute(name) { attrs.delete(name); },
      append(...nodes) {
        for (const node of nodes) {
          if (node === null || node === undefined) continue;
          const child = typeof node === 'string' ? { nodeType: 3, textContent: node, parentNode: el } : node;
          child.parentNode = el;
          children.push(child);
        }
      },
      replaceChildren(...nodes) {
        children.length = 0;
        el.append(...nodes);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatchEvent(ev) {
        for (const fn of listeners.get(ev.type) ?? []) fn(ev);
      },
      click() { el.dispatchEvent({ type: 'click', preventDefault() {}, currentTarget: el, target: el }); },
      focus() {},
      querySelector(sel) { return el.querySelectorAll(sel)[0] ?? null; },
      querySelectorAll(sel) {
        const out = [];
        const match = (n) => {
          if (n.nodeType !== 1) return false;
          if (sel.startsWith('#')) return n.getAttribute('id') === sel.slice(1);
          const attr = /^\[([^=\]]+)="([^"]*)"\]$/.exec(sel);
          if (attr) return n.getAttribute(attr[1]) === attr[2];
          return n.tagName === sel.toUpperCase();
        };
        const walk = (n) => {
          for (const c of n.children ?? []) {
            if (match(c)) out.push(c);
            walk(c);
          }
        };
        walk(el);
        return out;
      },
      get textContent() {
        return textValue + children.map((c) => c.textContent ?? '').join('');
      },
      set textContent(v) {
        textValue = String(v);
        children.length = 0;
      },
    };
    return el;
  }
  const doc = {
    createElement: (tag) => createNode(tag),
    createElementNS: (_ns, tag) => createNode(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    activeElement: null,
  };
  globalThis.document = doc;
  return doc;
}

const checks = [];
function check(name, fn) {
  checks.push({ name, fn });
}

check('manifest.webmanifest declares Send and Get clipboard shortcuts with valid icons', () => {
  const manifest = JSON.parse(readFileSync(resolve(rootDir, 'web/manifest.webmanifest'), 'utf8'));
  assert.equal(Array.isArray(manifest.shortcuts), true);
  assert.ok(manifest.shortcuts.length >= 2);
  assert.equal(manifest.shortcuts[0].url, '/#/clipboard-send');
  assert.equal(manifest.shortcuts[1].url, '/#/clipboard-get');
  for (const shortcut of manifest.shortcuts) {
    assert.ok(shortcut.name.length > 0, 'shortcut name');
    assert.ok(shortcut.short_name.length > 0, 'shortcut short_name');
    assert.ok(Array.isArray(shortcut.icons) && shortcut.icons.length > 0, 'shortcut icons');
    for (const icon of shortcut.icons) {
      assert.equal(existsSync(resolve(rootDir, 'web', icon.src)), true, `icon exists: ${icon.src}`);
    }
  }
});

check('clipboardShortcutForFragment resolves send and get routes and ignores other hashes', () => {
  assert.equal(clipboardShortcutForFragment('#/clipboard-send'), 'send');
  assert.equal(clipboardShortcutForFragment('#clipboard-send'), 'send');
  assert.equal(clipboardShortcutForFragment('#/clipboard-get'), 'get');
  assert.equal(clipboardShortcutForFragment('#clipboard-get'), 'get');
  assert.equal(clipboardShortcutForFragment('#admin'), null);
  assert.equal(clipboardShortcutForFragment('#/exchange'), null);
  assert.equal(clipboardShortcutForFragment(''), null);
});

check('clipboardShortcutSupport classifies support-floor engines per BCD 8.1.11', () => {
  const winFor = (ua, standalone = false) => ({
    navigator: { userAgent: ua, standalone },
    matchMedia: (q) => ({ matches: q === '(display-mode: standalone)' && standalone }),
  });
  assert.deepEqual(clipboardShortcutSupport(winFor('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0 Safari/537.36')), {
    supported: true, standalone: false, reason: null,
  });
  assert.deepEqual(clipboardShortcutSupport(winFor('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0', true)), {
    supported: true, standalone: true, reason: null,
  });
  assert.deepEqual(clipboardShortcutSupport(winFor('Mozilla/5.0 (Linux; Android 14) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36')), {
    supported: true, standalone: false, reason: null,
  });
  assert.deepEqual(clipboardShortcutSupport(winFor('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15')), {
    supported: true, standalone: false, reason: null,
  });
  assert.deepEqual(clipboardShortcutSupport(winFor('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_2) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15')), {
    supported: false, standalone: false, reason: 'old-safari',
  });
  assert.deepEqual(clipboardShortcutSupport(winFor('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1')), {
    supported: false, standalone: false, reason: 'ios-safari',
  });
  assert.deepEqual(clipboardShortcutSupport(winFor('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0')), {
    supported: false, standalone: false, reason: 'firefox',
  });
});

check('UI renders #clipboard-shortcuts in EN/RU/UK with enabled install, standalone status, and disabled-with-reason states', () => {
  makeDom();
  assert.deepEqual(missingAccountKeys(), [], 'no missing account string keys');
  assert.deepEqual(missingHelpTexts(helpEntries.map((entry) => entry.id), ['en', 'ru', 'uk']), [], 'no missing help texts');

  const okState = { availability: 'ok', info: { empty: true }, message: null, notice: null, busy: null, progress: null, pasteOpen: false, received: null };
  for (const lang of ['en', 'ru', 'uk']) {
    const strings = getAccountStrings(lang);

    let installed = 0;
    const promptSection = clipboardSection({
      state: okState,
      strings,
      language: lang,
      host: 'exchange.example',
      canCopyPicture: true,
      shortcutInfo: { supported: true, standalone: false, reason: null, canInstall: true },
      handlers: { send() {}, sendFiles() {}, paste() {}, get() {}, copy() {}, save() {}, discard() {}, closePaste() {}, installApp() { installed += 1; } },
    });
    const promptBtn = promptSection.querySelector('[data-command="clipboard.installApp"]');
    assert.ok(promptBtn, `${lang}: install button present`);
    assert.equal(promptBtn.getAttribute('aria-disabled'), null, `${lang}: install button enabled when canInstall`);
    promptBtn.click();
    assert.equal(installed, 1, `${lang}: installApp handler invoked`);

    const standaloneSection = clipboardSection({
      state: okState,
      strings,
      language: lang,
      host: 'exchange.example',
      canCopyPicture: true,
      shortcutInfo: { supported: true, standalone: true, reason: null, canInstall: false },
      handlers: { send() {}, sendFiles() {}, paste() {}, get() {}, copy() {}, save() {}, discard() {}, closePaste() {} },
    });
    assert.ok(standaloneSection.querySelector('#clipboard-shortcuts-status'), `${lang}: standalone status rendered`);
    assert.equal(standaloneSection.querySelector('[data-command="clipboard.installApp"]'), null, `${lang}: no install button in standalone`);

    for (const [reason, key] of [
      ['firefox', 'clipboardShortcutsNoFirefox'],
      ['ios-safari', 'clipboardShortcutsNoIosSafari'],
      ['old-safari', 'clipboardShortcutsNoOldSafari'],
    ]) {
      const disabledSection = clipboardSection({
        state: okState,
        strings,
        language: lang,
        host: 'exchange.example',
        canCopyPicture: true,
        shortcutInfo: { supported: false, standalone: false, reason, canInstall: false },
        handlers: { send() {}, sendFiles() {}, paste() {}, get() {}, copy() {}, save() {}, discard() {}, closePaste() {} },
      });
      const btn = disabledSection.querySelector('[data-command="clipboard.installApp"]');
      assert.ok(btn, `${lang}/${reason}: disabled button visible`);
      assert.equal(btn.getAttribute('aria-disabled'), 'true', `${lang}/${reason}: aria-disabled=true`);
      assert.equal(btn.getAttribute('aria-describedby'), 'clipboard-shortcuts-reason', `${lang}/${reason}: aria-describedby`);
      assert.equal(disabledSection.querySelector('#clipboard-shortcuts-reason')?.textContent, strings[key], `${lang}/${reason}: reason text`);
    }
  }
});

let passed = 0;
let failed = 0;
async function runCheck(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}: ${error?.stack || error}`);
  }
}

await runExchangeReplay({
  check: runCheck,
  vectors: {
    directory: loadJson('tests/vectors/directory-frames.json'),
    clipboard: loadJson('tests/vectors/clipboard-frames.json'),
    e2e: loadJson('tests/vectors/e2e-v1.json'),
  },
});
for (const c of checks) {
  await runCheck(c.name, c.fn);
}
assert.equal(passed + failed, exchangeReplayChecks + checks.length, 'all checks executed');
if (failed > 0) {
  console.error(`CLIPBOARD-SHORTCUTS: FAIL (${passed} passed, ${failed} failed)`);
  process.exit(1);
}
console.log(`CLIPBOARD-SHORTCUTS: PASS (${passed} checks)`);
