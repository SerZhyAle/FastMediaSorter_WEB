import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Fast headless verification for FMSWEB-0119 (Sza.UiKit.Web 0.1.0 adoption across web/).

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function createMockDocument() {
  const doc = {
    activeElement: null,
    createElement(tag) {
      const attrs = new Map();
      const listeners = new Map();
      const styleMap = new Map();
      const children = [];
      let textValue = '';
      const classSet = new Set();
      function syncClassAttr() {
        if (classSet.size > 0) attrs.set('class', [...classSet].join(' '));
        else attrs.delete('class');
      }
      const el = {
        tagName: String(tag).toUpperCase(),
        children,
        parentNode: null,
        hidden: false,
        checked: false,
        disabled: false,
        selected: false,
        value: '',
        type: '',
        id: '',
        dataset: {},
        style: {
          setProperty(k, v) { styleMap.set(k, String(v)); },
          getPropertyValue(k) { return styleMap.get(k) ?? ''; },
          removeProperty(k) { styleMap.delete(k); },
        },
        classList: {
          add(...names) {
            for (const n of names) if (n) classSet.add(n);
            syncClassAttr();
          },
          remove(...names) {
            for (const n of names) classSet.delete(n);
            syncClassAttr();
          },
          toggle(name, force) {
            if (force === undefined) {
              if (classSet.has(name)) classSet.delete(name);
              else classSet.add(name);
            } else if (force) classSet.add(name);
            else classSet.delete(name);
            syncClassAttr();
          },
          contains(name) { return classSet.has(name); },
        },
        setAttribute(k, v) {
          const str = String(v);
          attrs.set(k, str);
          if (k === 'id') el.id = str;
          else if (k === 'type') el.type = str;
          else if (k === 'value') el.value = str;
          else if (k === 'hidden') el.hidden = true;
          else if (k === 'disabled') el.disabled = true;
          else if (k === 'class') {
            classSet.clear();
            for (const part of str.split(/\s+/).filter(Boolean)) classSet.add(part);
          } else if (k.startsWith('data-')) {
            const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            el.dataset[camel] = str;
          }
        },
        getAttribute(k) {
          if (k === 'class') return classSet.size > 0 ? [...classSet].join(' ') : null;
          return attrs.has(k) ? attrs.get(k) : null;
        },
        hasAttribute(k) { return attrs.has(k); },
        removeAttribute(k) {
          attrs.delete(k);
          if (k === 'hidden') el.hidden = false;
          if (k === 'disabled') el.disabled = false;
        },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        dispatchEvent(ev) {
          const event = {
            type: ev.type,
            key: ev.key,
            target: ev.target ?? el,
            currentTarget: el,
            preventDefault() {},
            stopPropagation() {},
            stopImmediatePropagation() {},
          };
          for (const fn of listeners.get(ev.type) ?? []) fn(event);
          return true;
        },
        click() {
          if (el.tagName === 'INPUT' && el.type === 'checkbox') {
            el.checked = !el.checked;
            el.dispatchEvent({ type: 'change' });
          } else {
            el.dispatchEvent({ type: 'click' });
          }
        },
        focus() { doc.activeElement = el; },
        select() {},
        showModal() { attrs.set('open', ''); },
        close() {
          attrs.delete('open');
          el.dispatchEvent({ type: 'close' });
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
        replaceChildren(...nodes) {
          children.splice(0);
          el.append(...nodes);
        },
        replaceChild(next, prev) {
          const idx = children.indexOf(prev);
          if (idx >= 0) {
            prev.parentNode = null;
            next.parentNode = el;
            children[idx] = next;
          }
        },
        remove() {
          if (el.parentNode && Array.isArray(el.parentNode.children)) {
            const idx = el.parentNode.children.indexOf(el);
            if (idx >= 0) el.parentNode.children.splice(idx, 1);
          }
          el.parentNode = null;
        },
        get textContent() {
          if (children.length === 0) return textValue;
          return children.map((c) => c.textContent ?? '').join('');
        },
        set textContent(v) {
          children.splice(0);
          textValue = String(v ?? '');
        },
        querySelector(sel) { return el.querySelectorAll(sel)[0] ?? null; },
        querySelectorAll(sel) {
          const hits = [];
          const match = (node) => {
            if (!node || !node.classList) return false;
            if (sel === 'dialog[open]') return node.tagName === 'DIALOG' && node.hasAttribute('open');
            if (sel === 'dialog form') return node.tagName === 'FORM' && node.parentNode?.tagName === 'DIALOG';
            if (sel.startsWith('#')) return node.id === sel.slice(1);
            if (sel.startsWith('.')) return sel.slice(1).split('.').every((c) => node.classList.contains(c));
            if (/^[a-z0-9-]+\./i.test(sel)) {
              const [tagName, ...classes] = sel.split('.');
              return node.tagName === tagName.toUpperCase() && classes.every((c) => node.classList.contains(c));
            }
            const attr = /^\[([a-z-]+)="([^"]+)"\]$/.exec(sel);
            if (attr) return node.getAttribute(attr[1]) === attr[2];
            if (/^\[([a-z-]+)\]$/.test(sel)) return node.hasAttribute(sel.slice(1, -1));
            if (/^[a-z0-9-]+$/i.test(sel)) return node.tagName === sel.toUpperCase();
            return false;
          };
          const walk = (node) => {
            for (const child of node.children ?? []) {
              if (match(child)) hits.push(child);
              walk(child);
            }
          };
          walk(el);
          return hits;
        },
      };
      return el;
    },
    createTextNode(text) {
      return { textContent: String(text ?? ''), children: [] };
    },
  };
  return doc;
}

const checks = [];
async function check(name, fn) {
  await fn();
  checks.push(name);
}

await check('vendored Sza.UiKit.Web 0.1.0 files, VERSION.json stamp, and THIRD-PARTY-NOTICES match', () => {
  const expectedFiles = [
    'tokens.css',
    'glyphs.css',
    'sza-uikit.css',
    'sza-uikit.js',
    'sza-uikit.mjs',
    'VERSION.json',
    'LICENSE.txt',
    'README.md',
    'COVERAGE.md',
  ];
  const vendorDir = path.join(repoRoot, 'web', 'vendor', 'sza-uikit');
  const upstreamDir = 'P:/WINDOWS/FastMediaSorter_Lite/src/UiKitWeb';
  const hasUpstream = fs.existsSync(upstreamDir);
  for (const name of expectedFiles) {
    const dest = path.join(vendorDir, name);
    assert.ok(fs.existsSync(dest), `missing vendored file: ${name}`);
    if (hasUpstream) {
      const src = path.join(upstreamDir, name);
      const h1 = crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex');
      const h2 = crypto.createHash('sha256').update(fs.readFileSync(dest)).digest('hex');
      assert.equal(h2, h1, `SHA-256 mismatch for ${name}`);
    }
  }
  const versionMeta = JSON.parse(fs.readFileSync(path.join(vendorDir, 'VERSION.json'), 'utf8'));
  assert.equal(versionMeta.library, 'Sza.UiKit.Web');
  assert.equal(versionMeta.version, '0.1.0');
  assert.equal(versionMeta.tokenSource, 'Sza.UiKit 0.3.0');
  const notices = fs.readFileSync(path.join(repoRoot, 'web', 'THIRD-PARTY-NOTICES.txt'), 'utf8');
  assert.ok(notices.includes('Sza.UiKit.Web 0.1.0'), 'THIRD-PARTY-NOTICES names Sza.UiKit.Web 0.1.0');
});

await check('HTML pages link kit stylesheets before palette.css and load sza-uikit.mjs', () => {
  const webPages = ['web/index.html', 'web/cloud-callback.html'];
  for (const rel of webPages) {
    const html = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    const tIdx = html.indexOf('vendor/sza-uikit/tokens.css');
    const gIdx = html.indexOf('vendor/sza-uikit/glyphs.css');
    const cIdx = html.indexOf('vendor/sza-uikit/sza-uikit.css');
    const pIdx = html.indexOf('styles/palette.css');
    assert.ok(tIdx >= 0 && gIdx > tIdx && cIdx > gIdx && pIdx > cIdx, `${rel} stylesheet order`);
  }
  const indexHtml = fs.readFileSync(path.join(repoRoot, 'web/index.html'), 'utf8');
  assert.ok(indexHtml.includes('vendor/sza-uikit/sza-uikit.mjs'), 'web/index.html loads sza-uikit.mjs');

  const testPages = ['tests/shell.html', 'tests/remote-control.html', 'tests/diagnostics.html', 'tests/settings-extended.html'];
  for (const rel of testPages) {
    const html = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    const tIdx = html.indexOf('../web/vendor/sza-uikit/tokens.css');
    const gIdx = html.indexOf('../web/vendor/sza-uikit/glyphs.css');
    const cIdx = html.indexOf('../web/vendor/sza-uikit/sza-uikit.css');
    const pIdx = html.indexOf('../web/styles/palette.css');
    assert.ok(tIdx >= 0 && gIdx > tIdx && cIdx > gIdx && pIdx > cIdx, `${rel} stylesheet order`);
  }
  const shellHtml = fs.readFileSync(path.join(repoRoot, 'tests/shell.html'), 'utf8');
  assert.ok(shellHtml.includes('../web/vendor/sza-uikit/sza-uikit.js'), 'tests/shell.html loads sza-uikit.js before shell.js');
});

await check('palette.css bridges semantic roles to --uk-*, target floors, and forced-colors', () => {
  const palette = fs.readFileSync(path.join(repoRoot, 'web/styles/palette.css'), 'utf8');
  for (const token of ['--uk-surface-window', '--uk-surface-raised', '--uk-accent', '--uk-danger', '--uk-scale: var(--ui-scale)']) {
    assert.ok(palette.includes(token), `palette.css bridges ${token}`);
  }
  assert.ok(palette.includes('--uk-m-control-height: var(--target);'), 'control floor preserved');
  assert.ok(palette.includes('--uk-m-row-height: var(--target);'), 'row floor preserved');
  const fcSection = palette.slice(palette.indexOf('@media (forced-colors: active)'));
  assert.ok(fcSection.includes('--uk-surface-window: Canvas;'), 'forced-colors maps --uk-surface-window');
  assert.ok(fcSection.includes('--uk-accent: Highlight;'), 'forced-colors maps --uk-accent');
});

const prevDoc = globalThis.document;
globalThis.document = createMockDocument();

try {
  const components = await import('../web/ui/components.js');
  const { buildFrame } = await import('../web/ui/shell.js');
  const { getStrings } = await import('../web/app/strings.js');
  const { getSettingsStrings } = await import('../web/app/settings-strings.js');
  const { settingsDestinations, surfaceById } = await import('../web/app/surfaces.js');
  const { messageBlock } = await import('../web/ui/account-parts.js');
  const { inputSettingsPage } = await import('../web/ui/settings-input-page.js');
  const { buildConfirmActionDialog, buildRenameDialog, buildTrashPanel } = await import('../web/ui/file-ops-dialogs.js');
  const { buildOpenUrlDialog } = await import('../web/ui/open-url-dialog.js');
  const { buildFileInfoDialog } = await import('../web/ui/file-info-dialog.js');
  const { buildSourcePinUnlockDialog } = await import('../web/ui/secure-dialogs.js');
  const { buildSendToDialog } = await import('../web/ui/share-dialogs.js');
  const { getSecureStrings } = await import('../web/app/secure-strings.js');
  const { getSharingStrings } = await import('../web/app/sharing-strings.js');

  await check('components.js primitives carry Sza.UiKit.Web classes, glyphs, and custom elements', () => {
    const g = components.glyph('app.help');
    assert.ok(g.classList.contains('glyph') && g.classList.contains('gi') && g.classList.contains('gi-app-help'));
    assert.ok(g.style.getPropertyValue('--gi').includes('app.help.svg'));

    const dangerBtn = components.commandButton({
      id: 'test.del', label: 'Delete', rank: 'danger', iconOnly: true,
      attributes: { class: 'extra-flag', 'aria-pressed': 'true' },
    });
    assert.ok(dangerBtn.classList.contains('uk-btn') && dangerBtn.classList.contains('uk-btn-destructive'));
    assert.ok(dangerBtn.classList.contains('uk-btn-icon') && dangerBtn.classList.contains('uk-btn-toggle'));
    assert.ok(dangerBtn.classList.contains('extra-flag'));
    assert.equal(dangerBtn.getAttribute('data-uk-tip'), 'Delete');

    const boolRow = components.booleanRow({ id: 'opt', label: 'Opt', checked: true });
    assert.ok(boolRow.querySelector('.uk-checkbox') && boolRow.querySelector('.uk-check'));

    const choice = components.choiceGroup({ id: 'ch', legend: 'Choose', options: [{ value: 'a', label: 'A' }], value: 'a' });
    assert.ok(choice.classList.contains('uk-radio-set') && choice.querySelector('.uk-radio'));

    const group = components.topicGroup({ id: 'grp', title: 'Grp', expanded: false, body: [] });
    assert.ok(group.classList.contains('uk-group') && group.querySelector('.uk-group-head') && group.querySelector('.uk-tri'));
    assert.equal(group.hasAttribute('data-open'), false);
    group.querySelector('.group-header').click();
    assert.equal(group.hasAttribute('data-open'), true);

    const row = components.settingRow({
      id: 'row-1', label: 'Row', labelFor: 'inp-1',
      control: components.element('input', { id: 'inp-1', class: 'uk-input' }),
      hint: 'Hint', stateText: 'Bad', stateTone: 'error',
    });
    assert.ok(row.classList.contains('uk-row') && row.querySelector('.uk-row-state'));
    assert.equal(row.getAttribute('data-state'), 'error');

    const notice = components.noticeBar({ tone: 'success', text: 'Done' });
    assert.ok(notice.classList.contains('uk-notice') && notice.classList.contains('uk-notice-success'));

    const szaDlg = components.szaDialogOverlay({ title: 'Title', body: [], answers: [components.commandButton({ id: 'ok', label: 'OK' })] });
    assert.equal(szaDlg.tagName, 'SZA-DIALOG');
    assert.ok(szaDlg.classList.contains('uk-dialog-overlay') && szaDlg.querySelector('.uk-dialog'));

    const copy = components.copyBox({ value: 'abc' });
    assert.equal(copy.tagName, 'SZA-COPY');
    assert.ok(copy.classList.contains('uk-copy'));

    const menu = components.actionMenu({ id: 'm', label: 'More', items: [{ label: 'One', onActivate() {} }] });
    assert.equal(menu.tagName, 'SZA-MENU');
    assert.ok(menu.classList.contains('uk-menu') && menu.querySelector('.uk-menu-list'));

    const emptyList = components.dataList({ columns: [{ label: 'Name' }], rows: [], emptyText: 'Empty' });
    assert.ok(emptyList.classList.contains('uk-list-frame') && emptyList.querySelector('.uk-empty'));
    const fullList = components.dataList({ columns: [{ label: 'Name' }], rows: [{ selected: true, cells: ['Item'] }] });
    assert.ok(fullList.querySelector('table.uk-list') && fullList.querySelector('[data-selected]'));
  });

  await check('openNativeDialog and dialogPanel unify dialogs and Escape behavior', () => {
    const mount = globalThis.document.createElement('div');
    let submitted = false;
    let closedCount = 0;
    const cancel = components.commandButton({ id: 'dlg.cancel', label: 'Cancel', rank: 'secondary' });
    const ok = components.commandButton({ id: 'dlg.ok', label: 'OK', rank: 'primary', attributes: { type: 'submit' } });
    const handle = components.openNativeDialog({
      root: mount,
      title: 'Confirm',
      body: [components.element('p', { text: 'Proceed?' })],
      answers: [cancel, ok],
      onSubmit: (e) => { e.preventDefault(); submitted = true; },
      onClose: () => { closedCount += 1; },
    });
    const native = mount.querySelector('dialog[open]');
    assert.ok(native && native.classList.contains('uk-dialog'));
    assert.ok(native.querySelector('.uk-answer-row') && ok.classList.contains('uk-btn-answer'));
    assert.ok(mount.querySelector('dialog form'));
    mount.querySelector('dialog form').dispatchEvent({ type: 'submit' });
    assert.equal(submitted, true);
    handle.close();
    assert.equal(mount.querySelector('dialog[open]'), null);
    assert.equal(closedCount, 1);

    let escaped = false;
    const panel = components.dialogPanel({
      title: 'Panel', body: [], answers: [cancel], onEscape: () => { escaped = true; },
    });
    assert.ok(panel.classList.contains('uk-dialog') && panel.querySelector('.uk-dialog-caption'));
    panel.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(escaped, true);
  });

  await check('shell.js, account-parts.js, settings-input-page.js, and dialog builders use kit classes', () => {
    const strings = getStrings('en');
    const settingsStrings = getSettingsStrings('en');
    const wrap = globalThis.document.createElement('div');
    wrap.append(...buildFrame({
      surface: surfaceById('settings.general'),
      destinations: settingsDestinations,
      preferences: { language: 'en', theme: 'dark', inputProfile: 'pointer', size: 1 },
      languageNames: { en: 'English' },
      sizeOptions: [{ value: 1, key: 'ordinary' }],
      cachedCopy: { text: 'Update ready', updateReady: true },
    }, strings, {
      openHelp() {}, closeSettings() {}, toggleDrawer() {}, openExternalControl() {},
      applyUpdate() {}, setTheme() {}, setLanguage() {}, setInputProfile() {}, setSize() {},
      replayWelcome() {}, setEnableFeedback() {}, setSettingsSearchQuery() {}, revealSetting() {},
    }));
    assert.ok(wrap.querySelector('.app-header.uk-page-header'));
    assert.ok(wrap.querySelector('.app-status.uk-notice'));
    assert.ok(wrap.querySelector('.settings.uk-shell'));
    assert.ok(wrap.querySelector('.settings-rail.uk-rail'));
    assert.ok(wrap.querySelector('.settings-page.uk-page'));
    assert.ok(wrap.querySelector('.rail-item.uk-nav-row'));

    const msg = messageBlock({ kind: 'local', key: 'accountSignInTitle' }, strings, 'en');
    assert.ok(msg.classList.contains('account-message') && msg.classList.contains('uk-notice'));

    const inputNodes = inputSettingsPage({
      inputBindings: { keyboard: {}, gamepad: {}, remote: {} },
      settingsStrings,
      actions: {
        activateKeyboardLock() {}, setSettingsGroupExpanded() {}, resetAllInputBindings() {},
        startKeyCapture() {}, toggleKeyEnabled() {}, resetSingleKeyBinding() {},
        startPadCapture() {}, startRemoteCapture() {}, testRemoteDetection() {},
      },
    });
    const kbGroup = inputNodes[1];
    assert.ok(kbGroup.querySelector('.binding-list.uk-list-frame'));
    assert.ok(kbGroup.querySelector('.uk-keycaps') && kbGroup.querySelector('.uk-keycap'));

    const confirmDlg = buildConfirmActionDialog({ title: 'Delete', confirmLabel: 'Yes', strings, onConfirm() {}, onCancel() {} });
    const renameDlg = buildRenameDialog({ currentName: 'a.jpg', strings, onSubmit() {}, onCancel() {} });
    const trashDlg = buildTrashPanel({ fileOps: { state: { trashItems: [], trashTotalBytes: 0 } }, strings, format: { size: () => '0 B' }, locale: () => 'en', onClose() {} });
    const urlDlg = buildOpenUrlDialog({ strings, onSubmit() {}, onCancel() {} });
    const infoDlg = buildFileInfoDialog({ browser: { state: { infoLoading: false, infoData: { name: 'a.jpg' } }, closeInfo() {} }, strings, locale: () => 'en', format: { size: () => '1 B', date: () => 'now' } });
    const pinDlg = buildSourcePinUnlockDialog({ gate: { label: 'Folder', available: true }, onSubmit: async () => ({ ok: true }), strings, secureStrings: getSecureStrings('en') });
    const shareDlg = buildSendToDialog({
      plan: { kind: 'url', url: 'https://example.com', count: 1, totalBytes: 1, mixed: false, skippedNames: [], webShare: { available: false, reason: 'no-share-api' }, download: { available: true }, copy: { available: false }, print: { available: false, reason: 'unavailable' } },
      sharingStrings: getSharingStrings('en'),
      strings,
      formatSize: () => '1 B',
    });
    for (const dlg of [confirmDlg, renameDlg, trashDlg, urlDlg, infoDlg, pinDlg, shareDlg]) {
      assert.ok(dlg.classList.contains('uk-dialog'), 'dialog has .uk-dialog');
      assert.ok(dlg.querySelector('.uk-answer-row'), 'dialog has .uk-answer-row');
    }
  });
} finally {
  globalThis.document = prevDoc;
}

console.log(`UIKIT-ADOPTION: PASS (${checks.length} checks)`);
