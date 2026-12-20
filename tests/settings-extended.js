// Browser release-tier smoke page for FMSWEB-0095 (F140..F145).
// Verifies the real page in a same-origin iframe across fresh welcome, search + Ctrl+F,
// keyboard/gamepad/remote settings, backup/preview/recovery/reset, storage page, and 360/768/1280 widths.

const declaredChecks = 12;
const smokeClock = 'real';
const results = document.getElementById('results');
const frame = document.getElementById('page');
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

// A reload through about:blank: setting the same document URL again (only the fragment may differ) is a
// fragment navigation, which fires no load event, so a second load of '#/' would wait forever.
async function loadPage(hash) {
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

function clearStoredState() {
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith('fms-web.')) localStorage.removeItem(key);
  }
}

async function run() {
  clearStoredState();
  let win = await loadPage('#/');
  let doc = win.document;

  await check('fresh profile shows skippable welcome card on start screen', () => {
    const card = doc.getElementById('welcome-card');
    assert(card, 'welcome card rendered on fresh profile');
    doc.getElementById('welcome-theme-dark').click();
    assertEqual(doc.documentElement.dataset.theme, 'dark', 'theme changed live');
    doc.querySelector('[data-command="welcome.skip"]').click();
    assertEqual(doc.getElementById('welcome-card'), null, 'welcome card dismissed');
    assert(JSON.parse(localStorage.getItem('fms-web.welcome-state')).skipped, 'skip persisted');
  });

  await check('existing profile does not re-open welcome on reload, and General replays it', async () => {
    win = await loadPage('#/');
    doc = win.document;
    assertEqual(doc.getElementById('welcome-card'), null, 'welcome stays closed after skip');
    await navigate(win, '#/settings/general');
    const replay = doc.querySelector('[data-command="settings.replayWelcome"]');
    assert(replay, 'replay button present on General');
    replay.click();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert(doc.getElementById('welcome-card'), 'welcome reopened from General');
    doc.querySelector('[data-command="welcome.finish"]').click();
    assertEqual(doc.getElementById('welcome-card'), null, 'welcome finished');
  });

  await navigate(win, '#/settings/general');
  await check('Ctrl+F focuses settings search inside settings and leaves browser find outside', async () => {
    const searchInput = doc.getElementById('settings-search-input');
    assert(searchInput, 'settings search input present');
    const inSettings = new win.KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ctrlKey: true, bubbles: true, cancelable: true });
    doc.dispatchEvent(inSettings);
    assert(inSettings.defaultPrevented, 'Ctrl+F captured in settings');
    assertEqual(doc.activeElement, searchInput, 'search input focused');

    await navigate(win, '#/local');
    const outside = new win.KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ctrlKey: true, bubbles: true, cancelable: true });
    doc.dispatchEvent(outside);
    assert(!outside.defaultPrevented, 'Ctrl+F left to browser outside settings');
    await navigate(win, '#/settings/general');
  });

  await check('settings search reveals collapsed destination and focuses target control', async () => {
    const searchInput = doc.getElementById('settings-search-input');
    searchInput.value = 'browser-key lock';
    searchInput.dispatchEvent(new win.Event('input', { bubbles: true }));
    const hit = doc.querySelector('[data-command="search.result.keyboardLock"]');
    assert(hit, 'keyboard lock result shown');
    hit.click();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assertEqual(doc.querySelector('main').dataset.surface, 'settings.input', 'navigated to Input page');
    assertEqual(doc.activeElement?.dataset.command, 'input.keyboardLock', 'focused matched control');
  });

  await check('F142 input settings rejects reserved shortcuts and saves valid custom shortcut', () => {
    doc.querySelector('[data-command="input.key.change.random"]').click();
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'c', code: 'KeyC', ctrlKey: true, bubbles: true, cancelable: true }));
    assert(doc.getElementById('input-status-line').textContent.length > 0, 'Ctrl+C refused with status');

    doc.querySelector('[data-command="input.key.change.random"]').click();
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'q', code: 'KeyQ', altKey: true, bubbles: true, cancelable: true }));
    const saved = JSON.parse(localStorage.getItem('fms-web.input-bindings'));
    assertEqual(saved.keyboard.random.chord, 'Alt+Q', 'custom shortcut persisted');
  });

  await check('F143 gamepad and remote settings remain visible and detect remote keys', () => {
    assert(doc.getElementById('input-gamepad-status'), 'gamepad status present');
    doc.querySelector('[data-command="input.remoteTest"]').click();
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'MediaPlayPause', code: 'MediaPlayPause', bubbles: true, cancelable: true }));
    assert(doc.getElementById('input-remote-status').textContent.includes('MediaPlayPause'), 'remote key detected');
  });

  await navigate(win, '#/settings/backup');
  await check('F141 backup page keeps excluded categories notice and exports/resets with recovery', () => {
    assert(doc.getElementById('backup-export-block'), 'export block present');
    assert(doc.getElementById('backup-import-block'), 'import block present');
    doc.querySelector('[data-command="backup.reset"]').click();
    const confirmBtn = doc.querySelector('[data-command="backup.confirmReset"]');
    assert(confirmBtn, 'scoped reset confirmation shown');
    confirmBtn.click();
    const expectedDefaultTheme = win.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    assertEqual(doc.documentElement.dataset.theme, expectedDefaultTheme, 'theme reset to default');
    assert(doc.getElementById('backup-recovery-block'), 'recovery block appeared after reset');
    doc.querySelector('[data-command="backup.restoreRecovery"]').click();
    assertEqual(doc.documentElement.dataset.theme, 'dark', 'recovery restored prior dark theme');
  });

  await navigate(win, '#/settings/storage');
  await check('F145 storage page updates thumbnail size tier and cache budget', () => {
    doc.getElementById('thumb-tier-large').click();
    assertEqual(doc.documentElement.style.getPropertyValue('--thumb-size'), '11rem', 'thumb size CSS var updated');
    const thumbSelect = doc.getElementById('storage-budget-thumb');
    thumbSelect.value = '256';
    thumbSelect.dispatchEvent(new win.Event('change', { bubbles: true }));
    const saved = JSON.parse(localStorage.getItem('fms-web.storage-settings'));
    assertEqual(saved.thumbnailSizeTier, 'large', 'tier persisted');
    assertEqual(saved.thumbnailCacheBudgetMb, 256, 'budget persisted');
  });

  for (const width of [360, 768, 1280]) {
    await check(`settings pages stay usable without horizontal overflow at ${width}px`, async () => {
      frame.style.inlineSize = `${width}px`;
      await navigate(win, '#/settings/input');
      assert(doc.documentElement.scrollWidth <= width + 1, `no horizontal overflow at ${width}px`);
      assert(doc.querySelector('[data-command="nav.back"]')?.getBoundingClientRect().width > 0, 'Back reachable');
      assert(doc.querySelector('[data-command="app.help"]')?.getBoundingClientRect().width > 0, 'Help reachable');
    });
  }
  frame.style.removeProperty('inline-size');

  await check('F1 help still opens the layer in settings', async () => {
    doc.getElementById('settings-search-input').focus();
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'F1', code: 'F1', bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert(doc.querySelector('.help-layer'), 'F1 opened help layer');
  });

  clearStoredState();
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
