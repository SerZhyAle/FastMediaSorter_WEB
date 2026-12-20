// Page shell test (ticket S0028). Static ES module: checks the shared modules directly, then the
// real page in a same-origin frame. A PASS requires every declared check to have executed.

import { missingKeys, getStrings, languageNames } from '../web/app/strings.js';
import { normalizePreferences, resolveTheme, preferredLanguage } from '../web/app/preferences.js';
import { PORTFOLIO_LOCALES, SHIPPED_LOCALES, isRtlLanguage } from '../web/app/locale-runtime.js';
import { buildFrame, updateCachedCopy } from '../web/ui/shell.js';
import { settingsDestinations, surfaceById } from '../web/app/surfaces.js';
import { booleanRow, commandButton, dataList, dialogPanel, exchangeMark, glyph, markUnavailable, markUnavailableGroup, noticeBar, openNativeDialog, settingRow, topicGroup } from '../web/ui/components.js';

const declaredChecks = 28;
const smokeClock = 'real'; // Edge needs the DevTools observation path.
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

const frame = document.getElementById('page');

function loadPage(hash) {
  return new Promise((resolve) => {
    frame.addEventListener('load', () => resolve(frame.contentWindow), { once: true });
    frame.src = `../web/index.html${hash}`;
  });
}

function navigate(win, hash) {
  return new Promise((resolve) => {
    win.addEventListener('hashchange', () => resolve(), { once: true });
    win.location.hash = hash;
  });
}

async function waitFor(probe, what) {
  for (let tries = 0; tries < 100; tries += 1) {
    const value = probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function run() {
  await check('every string exists in EN, RU and UK', () => {
    const missing = missingKeys();
    assert(missing.length === 0, `missing: ${missing.join(', ')}`);
  });

  await check('unknown saved preferences fall back to safe values', () => {
    const values = normalizePreferences({ language: 'xx', theme: 'neon', size: 0.5, inputProfile: 'pen' }, false);
    assertEqual(JSON.stringify(values), '{"language":"en","theme":"system","inputProfile":"touch","size":1,"enableFeedback":false}', 'fallback');
  });

  await check('system theme follows the device, explicit themes do not', () => {
    assertEqual(resolveTheme('system', true), 'dark', 'system on dark');
    assertEqual(resolveTheme('system', false), 'light', 'system on light');
    assertEqual(resolveTheme('light', true), 'light', 'explicit light');
  });

  await check('the first shipped browser language is chosen', () => {
    assertEqual(preferredLanguage(['xx-YY', 'uk-UA', 'en']), 'uk', 'language');
    assertEqual(preferredLanguage(['de-DE', 'uk-UA', 'en']), 'de', 'german language');
  });

  await check('all 13 portfolio languages are shipped, auto-detected, and normalized safely', () => {
    assertEqual(SHIPPED_LOCALES.length, 13, '13 shipped locales');
    assertEqual(
      JSON.stringify(SHIPPED_LOCALES),
      JSON.stringify(PORTFOLIO_LOCALES.map((item) => item.code)),
      'shipped matches portfolio order',
    );
    for (const { code, nativeName, rtl } of PORTFOLIO_LOCALES) {
      assertEqual(languageNames[code], nativeName, `${code} native name`);
      assertEqual(isRtlLanguage(code), rtl, `${code} RTL flag`);
      assertEqual(normalizePreferences({ language: code }).language, code, `${code} normalized`);
    }
    const tags = ['en-US', 'ru-RU', 'uk-UA', 'de-DE', 'it-IT', 'es-ES', 'fr-FR', 'pt-BR', 'ar-EG', 'hi-IN', 'bn-BD', 'ur-PK', 'zh-Hans'];
    for (const tag of tags) {
      const expected = tag.split('-')[0];
      assertEqual(preferredLanguage(['xx-YY', tag, 'en']), expected, `auto-detect ${tag}`);
    }
    assertEqual(preferredLanguage(['xx-YY', 'zz-AA']), 'en', 'unknown browser tags fall back to en');
    assertEqual(normalizePreferences({ language: 'xx' }).language, 'en', 'unknown saved language falls back to en');
  });

  const host = document.getElementById('components');

  await check('a compact command retains its name and shows its caption in the touch profile', () => {
    const button = commandButton({ id: 'app.settings', label: 'Settings', glyphMeaning: 'app.settings', iconOnly: true });
    assertEqual(button.getAttribute('aria-label'), 'Settings', 'accessible name');
    assertEqual(button.getAttribute('title'), 'Settings', 'tooltip');
    const before = document.documentElement.dataset.inputProfile;
    document.documentElement.dataset.inputProfile = 'touch';
    host.append(button);
    try {
      const caption = button.querySelector('.command-caption');
      assertEqual(caption.textContent, 'Settings', 'visible caption text');
      assert(caption.getBoundingClientRect().width > 0, 'touch caption takes space');
      document.documentElement.dataset.inputProfile = 'pointer';
      const coarse = matchMedia('(any-pointer: coarse)').matches;
      assertEqual(caption.getBoundingClientRect().width > 0, coarse, 'pointer profile respects coarse hardware');
    } finally {
      button.remove();
      if (before === undefined) delete document.documentElement.dataset.inputProfile;
      else document.documentElement.dataset.inputProfile = before;
    }
  });

  await check('a familiar command drops its visible caption only on a narrow pointer layout', async () => {
    const view = document.createElement('iframe');
    view.style.width = '400px';
    const sheets = ['../web/styles/palette.css', '../web/styles/shell.css']
      .map((path) => `<link rel="stylesheet" href="${new URL(path, import.meta.url).href}">`).join('');
    const loaded = new Promise((resolve) => view.addEventListener('load', resolve, { once: true }));
    view.srcdoc = `<!doctype html><html data-input-profile="pointer">${sheets}<body></body></html>`;
    host.append(view);
    try {
      await loaded;
      const root = view.contentDocument.documentElement;
      const button = commandButton({ id: 'test.next', label: 'Next file', glyphMeaning: 'media.next', compact: true });
      view.contentDocument.body.append(button);
      const caption = button.querySelector('.command-caption');
      const shown = () => caption.getBoundingClientRect().width > 1;
      const coarse = view.contentWindow.matchMedia('(any-pointer: coarse)').matches;
      assertEqual(shown(), coarse, 'narrow pointer layout');
      assertEqual(button.textContent, 'Next file', 'caption stays in the control');
      assertEqual(button.getAttribute('title'), 'Next file', 'tooltip');
      root.dataset.inputProfile = 'touch';
      assert(shown(), 'touch profile shows the caption');
      root.dataset.inputProfile = 'pointer';
      view.style.width = '1000px';
      assert(shown(), 'wide layout shows the caption');
      const bare = commandButton({ id: 'test.bare', label: 'Bare', compact: true });
      assert(!bare.classList.contains('command-compact'), 'no glyph, no compact form');
    } finally {
      view.remove();
    }
  });

  await check('a boolean option toggles once from its heading, never from help or explanation', () => {
    let changes = 0;
    let helps = 0;
    const row = booleanRow({
      id: 'test-option', label: 'Option', explanation: 'What it does.', helpLabel: 'Help',
      onChange: () => { changes += 1; }, onHelp: () => { helps += 1; },
    });
    host.append(row);
    const checkbox = row.querySelector('input[type="checkbox"]');
    row.querySelector('label').click();
    assertEqual(checkbox.checked, true, 'label click checks');
    assertEqual(changes, 1, 'one change per click');
    row.querySelector('.explanation').click();
    row.querySelector('[data-command="test-option.help"]').click();
    assertEqual(checkbox.checked, true, 'help and explanation leave the value');
    assertEqual(helps, 1, 'help opened once');
    row.remove();
  });

  await check('a topic group header toggles its body out of layout and focus', () => {
    const group = topicGroup({ id: 'test-group', title: 'Topic', expanded: false, body: [commandButton({ id: 'inner', label: 'Inner' })] });
    host.append(group);
    const header = group.querySelector('.group-header');
    const body = group.querySelector('.group-body');
    assertEqual(body.hidden, true, 'starts collapsed');
    assertEqual(body.getBoundingClientRect().height, 0, 'collapsed body takes no space');
    header.click();
    assertEqual(header.getAttribute('aria-expanded'), 'true', 'expanded state');
    assertEqual(body.hidden, false, 'body shown');
    group.querySelector('[data-command="inner"]').click();
    assertEqual(header.getAttribute('aria-expanded'), 'true', 'body click does not toggle');
    group.remove();
  });

  await check('an unavailable function stays visible, inert and says why', () => {
    let runs = 0;
    const button = commandButton({ id: 'test.move', label: 'Move', onActivate: () => { runs += 1; } });
    host.append(button);
    const wrapper = markUnavailable(button, 'Moving needs folder access this browser does not give.');
    button.click();
    assertEqual(runs, 0, 'handler did not run');
    assertEqual(button.getAttribute('aria-disabled'), 'true', 'disabled state');
    const reason = wrapper.querySelector('.unavailable-reason');
    assert(reason && reason.textContent.length > 0, 'reason line present');
    assert(button.getAttribute('aria-describedby').includes(reason.id), 'reason announced with the control');
    assert(button.getBoundingClientRect().width > 0, 'control still visible');
    wrapper.remove();
  });

  await check('four disabled neighbours share one reason element and keep their row', () => {
    const row = document.createElement('div');
    row.className = 'command-row';
    let runs = 0;
    const buttons = ['dest', 'rename', 'trash', 'undo'].map((name) => commandButton({ id: `test.${name}`, label: name, onActivate: () => { runs += 1; } }));
    row.append(...buttons);
    host.append(row);
    const topBefore = buttons.map((b) => Math.round(b.getBoundingClientRect().top));
    const line = markUnavailableGroup(buttons, 'Moving needs folder access this browser does not give.');
    row.append(line);
    assertEqual(row.querySelectorAll('.unavailable-reason').length, 1, 'one reason element for four buttons');
    assertEqual(row.querySelectorAll('.unavailable').length, 0, 'no wrapper around any button');
    for (const button of buttons) {
      assertEqual(button.parentNode, row, 'button keeps its place in the row');
      assertEqual(button.getAttribute('aria-disabled'), 'true', 'disabled state');
      assert(button.getAttribute('aria-describedby').split(' ').includes(line.id), 'points at the shared line');
      assert(button.getAttribute('title').includes('folder access'), 'tooltip carries the reason');
      button.click();
    }
    assertEqual(runs, 0, 'no handler ran');
    assertEqual(buttons.map((b) => Math.round(b.getBoundingClientRect().top)).join(), topBefore.join(), 'row did not break');
    assertEqual(markUnavailableGroup([], 'x'), null, 'no controls, no line');
    row.remove();
  });

  await check('a cache notification preserves the current page, draft and focus', () => {
    const strings = getStrings('en');
    const update = { text: 'A newer version is ready.', updateReady: true };
    const idle = { text: 'The current version is saved.', updateReady: false };
    const actions = { applyUpdate() {} };
    const page = document.createElement('div');
    page.append(...buildFrame({
      surface: surfaceById('settings.about'), destinations: settingsDestinations,
      preferences: { language: 'en' }, cachedCopy: idle,
    }, strings, actions));
    const main = page.querySelector('main');
    const input = document.createElement('input');
    input.value = 'Unsaved draft';
    main.append(input);
    host.append(page);
    try {
      input.focus();
      const about = page.querySelector('[data-command="about.update"]');
      updateCachedCopy(page, update, strings, actions);
      assertEqual(page.querySelector('main'), main, 'current page is retained');
      assertEqual(document.activeElement, input, 'focus remains on the draft');
      assertEqual(input.value, 'Unsaved draft', 'draft is retained');
      assertEqual(page.querySelector('.app-status-text').textContent, update.text, 'notice is shown');
      assertEqual(about.getAttribute('aria-disabled'), null, 'About update is available');
      updateCachedCopy(page, idle, strings, actions);
      assertEqual(page.querySelector('.app-status'), null, 'notice is removed');
      assertEqual(about.getAttribute('aria-disabled'), 'true', 'About update is unavailable again');
      assertEqual(document.activeElement, input, 'removing the notice preserves unrelated focus');
    } finally {
      page.remove();
    }
  });

  await check('the exchange mark picks its drawing by the resolved size and is never below 16 px', () => {
    const flat = exchangeMark({ size: 24, scale: 1, label: 'Exchange server' });
    assertEqual(flat.dataset.markDrawing, 'flat', '24 px is flat');
    assert(flat.querySelector('img').src.endsWith('/vendor/exchange-mark/svg/exchange-mark-small.svg'), 'flat file');
    assertEqual(flat.getAttribute('role'), 'img', 'image-only mark is an image');
    assertEqual(flat.getAttribute('aria-label'), 'Exchange server', 'accessible name is the term');
    assertEqual(flat.querySelector('img').getAttribute('alt'), '', 'inner picture not announced twice');
    const faceted = exchangeMark({ size: 24, scale: 1.5 });
    assertEqual(faceted.dataset.markDrawing, 'faceted', '36 px is faceted');
    assert(faceted.querySelector('img').src.endsWith('/vendor/exchange-mark/svg/exchange-mark.svg'), 'faceted file');
    assertEqual(faceted.getAttribute('aria-hidden'), 'true', 'unlabelled mark is decoration');
    assertEqual(exchangeMark({ size: 12 }).querySelector('img').getAttribute('width'), '16', 'floor of 16 px');
  });

  localStorage.removeItem('fms-web.preferences');
  localStorage.removeItem('fms-web.last-screen');
  localStorage.removeItem('fms-web.welcome-state');
  let win = await loadPage('#/');
  let doc = win.document;

  await check('the start screen offers the work entries', () => {
    const routes = [...doc.querySelectorAll('.entries a.entry')].map((entry) => entry.getAttribute('href'));
    assertEqual(routes.join(' '), '#/local #/exchange #/broadcasts #/notes #/capture #/ocr #/streams #/tools #/cloud', 'entries in order');
    assert(doc.querySelector('[data-command="app.settings"]'), 'settings button in header');
  });

  await check('the welcome wizard lists all 13 languages by native name', () => {
    const card = doc.getElementById('welcome-card');
    assert(card, 'welcome card shown on fresh profile');
    for (const { code, nativeName } of PORTFOLIO_LOCALES) {
      const radio = doc.getElementById(`welcome-language-${code}`);
      const label = doc.querySelector(`label[for="welcome-language-${code}"]`);
      assert(radio, `welcome language ${code} input`);
      assert(label, `welcome language ${code} label`);
      assertEqual(label.getAttribute('lang'), code, `welcome ${code} lang attr`);
      assertEqual(label.querySelector('span')?.textContent, nativeName, `welcome ${code} native name`);
    }
  });

  await navigate(win, '#/exchange');
  await check('the exchange account shows the server mark and the page uses the product icons', () => {
    const mark = doc.querySelector('.app-header .exchange-mark');
    assert(mark, 'mark in the header');
    assertEqual(mark.getAttribute('aria-label'), getStrings('en').exchangeServer, 'accessible name');
    const icons = [...doc.querySelectorAll('link[rel="icon"]')].map((link) => link.getAttribute('href'));
    assertEqual(icons.join(' '), 'assets/identity/favicon.ico assets/identity/favicon-dark.ico assets/identity/favicon.svg', 'favicon links');
    assertEqual(doc.querySelector('link[rel="apple-touch-icon"]').getAttribute('href'), 'assets/identity/apple-touch-icon.png', 'touch icon');
    assertEqual(doc.querySelector('link[rel="mask-icon"]').getAttribute('href'), 'assets/identity/pinned-tab.svg', 'pinned-tab mask');
  });

  await navigate(win, '#/local');
  await check('opening a work screen remembers it for the next open', () => {
    assertEqual(doc.querySelector('main').dataset.surface, 'local', 'work screen shown');
    assertEqual(JSON.parse(localStorage.getItem('fms-web.last-screen')), 'local', 'last screen stored');
  });

  doc.querySelector('[data-command="app.settings"]').click();
  await new Promise((resolve) => win.addEventListener('hashchange', resolve, { once: true }));
  await check('settings open on the first page with the current destination marked', () => {
    const current = doc.querySelectorAll('.rail-item[aria-current="page"]');
    assertEqual(current.length, 1, 'one current destination');
    assertEqual(current[0].dataset.surface, 'settings.general', 'first page');
    const railItems = doc.querySelectorAll('.rail-item');
    assertEqual(railItems.length, 7, 'General, Input, Backup, Storage, Diagnostics, External control action, and About');
    assertEqual(railItems[1].dataset.surface, 'settings.input', 'Input page');
    assertEqual(railItems[2].dataset.surface, 'settings.backup', 'Backup page');
    assertEqual(railItems[3].dataset.surface, 'settings.storage', 'Storage page');
    assertEqual(railItems[4].dataset.surface, 'settings.diagnostics', 'Diagnostics page');
    assertEqual(railItems[5].tagName, 'BUTTON', 'External control is an action button');
    assertEqual(railItems[5].dataset.command, 'settings.externalControl', 'External control action id');
    assertEqual(railItems[5].getAttribute('aria-current'), null, 'action row never selected');
    assert(railItems[5].querySelector('.glyph[data-glyph="nav.go-to"]'), 'uniform rail glyph nav.go-to');
    assertEqual(railItems[6].dataset.surface, 'settings.about', 'About last');
    assertEqual(doc.querySelector('#settings-rail input[type="checkbox"]'), null, 'no target toggle in Settings');
    const legends = [...doc.querySelectorAll('.choice-legend')];
    assertEqual(legends.length, 4, 'four named settings choices');
    assert(legends.every(legend => legend.textContent && !legend.querySelector('.glyph')), 'one legend treatment');
  });

  await check('switching the language changes every string live', () => {
    const before = doc.getElementById('page-title').textContent;
    doc.getElementById('language-uk').click();
    assertEqual(doc.documentElement.lang, 'uk', 'document language');
    assertEqual(doc.getElementById('page-title').textContent, getStrings('uk').settings, 'title translated');
    assert(before !== doc.getElementById('page-title').textContent, 'title changed');
    const english = Object.values(getStrings('en'));
    const leftovers = [...doc.querySelectorAll('#app *')]
      .filter((node) => node.children.length === 0 && english.includes(node.textContent) && !getStrings('uk').appName.includes(node.textContent));
    assertEqual(leftovers.length, 0, `English left: ${leftovers.map((node) => node.textContent).join(' | ')}`);
    assert(doc.getElementById('language-uk').checked, 'choice kept');
  });

  await check('Settings > General lists all 13 native names and switches live to on-demand LTR (de) and RTL (ar, ur) packs', async () => {
    for (const { code, nativeName } of PORTFOLIO_LOCALES) {
      const radio = doc.getElementById(`language-${code}`);
      const label = doc.querySelector(`label[for="language-${code}"]`);
      assert(radio, `settings language ${code} input`);
      assert(label, `settings language ${code} label`);
      assertEqual(label.getAttribute('lang'), code, `settings ${code} lang attr`);
      assertEqual(label.querySelector('span')?.textContent, nativeName, `settings ${code} native name`);
    }

    doc.getElementById('language-de').click();
    await waitFor(() => doc.documentElement.lang === 'de' && doc.getElementById('page-title')?.textContent === 'Einstellungen', 'de pack load');
    assertEqual(doc.documentElement.dir, 'ltr', 'de dir');
    assertEqual(JSON.parse(localStorage.getItem('fms-web.preferences')).language, 'de', 'de stored');
    assert(doc.getElementById('language-de').checked, 'de checked');
    assertEqual(win.SzaUiKit?.strings?.de?.['Закрыть'], 'Schließen', 'de uikit string');

    doc.getElementById('language-ar').click();
    await waitFor(() => doc.documentElement.lang === 'ar' && doc.getElementById('page-title')?.textContent === 'الإعدادات', 'ar pack load');
    assertEqual(doc.documentElement.dir, 'rtl', 'ar dir');
    assertEqual(JSON.parse(localStorage.getItem('fms-web.preferences')).language, 'ar', 'ar stored');
    assert(doc.getElementById('language-ar').checked, 'ar checked');
    assertEqual(win.SzaUiKit?.strings?.ar?.['Закрыть'], 'إغلاق', 'ar uikit string');

    doc.getElementById('language-ur').click();
    await waitFor(() => doc.documentElement.lang === 'ur' && doc.getElementById('page-title')?.textContent === 'ترتیبات', 'ur pack load');
    assertEqual(doc.documentElement.dir, 'rtl', 'ur dir');
    assertEqual(JSON.parse(localStorage.getItem('fms-web.preferences')).language, 'ur', 'ur stored');
    assert(doc.getElementById('language-ur').checked, 'ur checked');

    doc.getElementById('language-uk').click();
    await waitFor(() => doc.documentElement.lang === 'uk' && doc.documentElement.dir === 'ltr', 'restore uk');
  });

  await check('an explicit theme applies at once and persists', () => {
    doc.getElementById('theme-dark').click();
    assertEqual(doc.documentElement.dataset.theme, 'dark', 'dark applied');
    assertEqual(JSON.parse(localStorage.getItem('fms-web.preferences')).theme, 'dark', 'stored');
    doc.getElementById('theme-system').click();
    const systemDark = win.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    assertEqual(doc.documentElement.dataset.theme, systemDark, 'system follows the device');
  });

  // UI-SIZING section 2 rule 4: the declared compact floor is measured before compact reaches anyone.
  await check('the compact size keeps the declared smallest targets on both profiles without overlap', () => {
    const floors = { pointer: 28, touch: 42 };
    const markerFloors = { pointer: 28, touch: 44 };
    const startProfile = doc.documentElement.dataset.inputProfile;
    const name = (node) => node.dataset.command || node.dataset.surface || node.textContent.trim();
    try {
      doc.getElementById('size-0.875').click();
      assertEqual(doc.documentElement.style.getPropertyValue('--ui-scale'), '0.875', 'compact scale applied');
      for (const profile of ['pointer', 'touch']) {
        doc.getElementById(`input-profile-${profile}`).click();
        assertEqual(doc.documentElement.dataset.inputProfile, profile, `${profile} profile applied`);
        const targets = [...doc.querySelectorAll('.command, .rail-item, .choice-option')]
          .filter((node) => node.getClientRects().length > 0);
        assert(targets.length >= 10, `${profile}: ${targets.length} targets measured`);
        const rects = targets.map((node) => node.getBoundingClientRect());
        rects.forEach((rect, index) => {
          assert(rect.width >= floors[profile] && rect.height >= floors[profile],
            `${profile}: ${name(targets[index])} is ${rect.width}x${rect.height}`);
        });
        for (let a = 0; a < targets.length; a += 1) {
          for (let b = a + 1; b < targets.length; b += 1) {
            if (targets[a].contains(targets[b]) || targets[b].contains(targets[a])) continue;
            const across = Math.min(rects[a].right, rects[b].right) - Math.max(rects[a].left, rects[b].left);
            const down = Math.min(rects[a].bottom, rects[b].bottom) - Math.max(rects[a].top, rects[b].top);
            assert(across <= 0.5 || down <= 0.5, `${profile}: ${name(targets[a])} overlaps ${name(targets[b])}`);
          }
        }
        const marker = doc.createElement('button');
        marker.className = 'help-pin';
        marker.textContent = '1';
        doc.body.append(marker);
        const box = marker.getBoundingClientRect();
        marker.remove();
        assert(box.width >= markerFloors[profile] && box.height >= markerFloors[profile],
          `${profile}: help marker is ${box.width}x${box.height}`);
      }
    } finally {
      doc.getElementById('size-1').click();
      doc.getElementById(`input-profile-${startProfile}`).click();
    }
  });

  await navigate(win, '#/settings/about');
  await check('About presents the official resource index in the active language', () => {
    const resources = doc.querySelectorAll('.about-resources a');
    assertEqual(resources.length, 7, 'seven links');
    assertEqual(doc.getElementById('about-resources').textContent, getStrings('uk').aboutResources, 'localized index heading');
    assertEqual(doc.getElementById('resource-guide').href, 'https://serzhyale.github.io/FastMediaSorter_WEB/uk/guide.html', 'localized guide');
    assertEqual(doc.getElementById('resource-releases').href, 'https://github.com/SerZhyAle/FastMediaSorter_WEB/releases', 'release index');
    assert(doc.querySelector('[data-command="about.diagnostic"]'), 'separate diagnostic export');
    assert(doc.querySelector('[data-command="about.update"]'), 'separate cached-copy update');
  });

  await check('About shows the author block with Latin name and site above licence and resource lists', () => {
    const heading = doc.getElementById('about-author');
    assert(heading, 'author heading present');
    assertEqual(heading.textContent, getStrings('uk').author, 'localized author heading');
    const name = doc.querySelector('.about-author-name');
    assert(name, 'author name element present');
    assertEqual(name.textContent, 'Serhii Zhyhunenko', 'Latin author name in Ukrainian locale');
    const site = doc.getElementById('about-author-site');
    assert(site, 'author site link present');
    assertEqual(site.textContent, 'https://sza.od.ua', 'author site readable as text');
    assertEqual(site.getAttribute('href'), 'https://sza.od.ua', 'author site href');
    const order = [...doc.querySelectorAll('#about-description, .about-block > h3')].map((el) => el.id);
    assert(order.indexOf('about-description') < order.indexOf('about-author'), 'author after description');
    assert(order.indexOf('about-author') < order.indexOf('about-version'), 'author before version');
    assert(order.indexOf('about-version') < order.indexOf('about-license'), 'version before license');
    assert(order.indexOf('about-license') < order.indexOf('about-resources'), 'license before resources');
    for (const lang of ['en', 'ru', 'uk']) {
      const s = getStrings(lang);
      const wrap = document.createElement('div');
      wrap.append(...buildFrame({
        surface: surfaceById('settings.about'), destinations: settingsDestinations,
        preferences: { language: lang },
      }, s, {}));
      assertEqual(wrap.querySelector('#about-author').textContent, s.author, `${lang} author heading`);
      assertEqual(wrap.querySelector('.about-author-name').textContent, 'Serhii Zhyhunenko', `${lang} Latin name`);
      assertEqual(wrap.querySelector('#about-author-site').getAttribute('href'), 'https://sza.od.ua', `${lang} site href`);
    }
  });

  await check('returning to a settings destination restores its reading position', async () => {
    frame.style.blockSize = '240px';
    try {
      win.scrollTo(0, 160);
      const scrolled = win.scrollY;
      assert(scrolled > 0, 'About scrolls at the test height');
      await navigate(win, '#/settings/general');
      assertEqual(win.scrollY, 0, 'the other destination starts at its own position');
      await navigate(win, '#/settings/about');
      assert(Math.abs(win.scrollY - scrolled) <= 1, 'About position restored');
    } finally {
      frame.style.removeProperty('block-size');
    }
  });

  const back = new Promise((resolve) => win.addEventListener('hashchange', resolve, { once: true }));
  doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await back;
  await check('Escape returns from settings to the work screen it was opened from', () => {
    assertEqual(win.location.hash, '#/local', 'returned');
    assertEqual(doc.querySelector('main').dataset.surface, 'local', 'work screen shown');
  });

  await check('Sza.UiKit.Web custom elements, UK strings, and bridged --uk-* tokens work on the live page', () => {
    assert(win.customElements.get('sza-copy'), 'sza-copy defined');
    assert(win.customElements.get('sza-menu'), 'sza-menu defined');
    assert(win.customElements.get('sza-dialog'), 'sza-dialog defined');
    assertEqual(win.SzaUiKit?.strings?.uk?.['Копировать'], 'Копіювати', 'Ukrainian kit string registered');
    const style = win.getComputedStyle(doc.documentElement);
    assert(style.getPropertyValue('--uk-surface-window').trim().length > 0, '--uk-surface-window resolved');
    assert(style.getPropertyValue('--uk-scale').trim().length > 0, '--uk-scale resolved');
  });

  await check('Sza.UiKit.Web shared primitives render with .uk-* classes and kit glyph masks', () => {
    const icon = glyph('app.help');
    assert(icon.classList.contains('gi') && icon.classList.contains('gi-app-help'), 'kit glyph classes applied');
    const notice = noticeBar({ tone: 'info', text: 'Kit notice' });
    const row = settingRow({ id: 'smoke-row', label: 'Setting', control: document.createElement('input') });
    const list = dataList({ columns: [{ label: 'Name' }], rows: [{ selected: true, cells: ['Row'] }] });
    const panel = dialogPanel({ title: 'Panel', body: [notice, row, list], answers: [commandButton({ id: 'smoke.ok', label: 'OK' })] });
    host.append(panel);
    try {
      assert(panel.classList.contains('uk-dialog') && panel.querySelector('.uk-notice') && panel.querySelector('.uk-row') && panel.querySelector('table.uk-list'), 'kit classes rendered');
      const dlgHandle = openNativeDialog({ root: host, title: 'Native', body: [], answers: [commandButton({ id: 'smoke.close', label: 'Close' })] });
      assert(host.querySelector('dialog.uk-dialog[open]'), 'openNativeDialog opened');
      dlgHandle.close();
      assertEqual(host.querySelector('dialog.uk-dialog[open]'), null, 'openNativeDialog closed');
    } finally {
      panel.remove();
    }
  });

  localStorage.removeItem('fms-web.preferences');
  localStorage.removeItem('fms-web.last-screen');
  localStorage.removeItem('fms-web.welcome-state');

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
