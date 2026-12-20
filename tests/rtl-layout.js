// RTL layout, directional mirroring, bidi isolation, and LTR media seek bar test (FMSWEB-0156).
// Static ES module: checks component DOM/CSS under dir="rtl", then renders live surfaces in 1024px and 360px iframes.

import { applyDocumentLocale, loadLocalePack } from '../web/app/locale-runtime.js';
import { getStrings } from '../web/app/strings.js';
import { getAccountStrings } from '../web/app/account-strings.js';
import { getSettingsStrings } from '../web/app/settings-strings.js';
import { getPlayerStrings } from '../web/app/player-strings.js';
import { element, glyph, ltrToken, topicGroup } from '../web/ui/components.js';
import { createAnimationBar } from '../web/ui/animation-bar.js';
import { createPlayerPane } from '../web/ui/player-pane.js';
import { createAccountView } from '../web/ui/account-view.js';
import { folderSection } from '../web/ui/folder-view.js';
import { diagnosticReviewPanel } from '../web/ui/diagnostics-about.js';
import { buildFileInfoDialog } from '../web/ui/file-info-dialog.js';

const declaredChecks = 12;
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

function loadPage(frame, hash) {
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
  for (let tries = 0; tries < 100; tries += 1) {
    const value = probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const host = document.getElementById('components');
const desktopFrame = document.getElementById('page');
const narrowFrame = document.getElementById('page-narrow');

async function run() {
  await check('applyDocumentLocale switches html.dir between rtl (ar, ur) and ltr (en)', () => {
    const mockDoc = { documentElement: { lang: '', dir: '' } };
    applyDocumentLocale(mockDoc, 'ar');
    assertEqual(mockDoc.documentElement.lang, 'ar', 'ar lang');
    assertEqual(mockDoc.documentElement.dir, 'rtl', 'ar dir');
    applyDocumentLocale(mockDoc, 'ur');
    assertEqual(mockDoc.documentElement.lang, 'ur', 'ur lang');
    assertEqual(mockDoc.documentElement.dir, 'rtl', 'ur dir');
    applyDocumentLocale(mockDoc, 'en');
    assertEqual(mockDoc.documentElement.lang, 'en', 'en lang');
    assertEqual(mockDoc.documentElement.dir, 'ltr', 'en dir');
  });

  await check('directional glyphs mirror via scaleX(-1) in RTL and stay unmirrored in LTR', () => {
    const meanings = ['nav.back', 'nav.forward', 'nav.go-to', 'nav.exit', 'nav.open-external', 'action.undo', 'action.redo'];
    const wrap = element('div', { dir: 'rtl' }, meanings.map((m) => glyph(m)));
    host.append(wrap);
    try {
      for (const node of wrap.querySelectorAll('.glyph')) {
        const tf = getComputedStyle(node).transform;
        assert(tf.startsWith('matrix(-1,'), `${node.dataset.glyph} mirrored in RTL (transform=${tf})`);
      }
      wrap.dir = 'ltr';
      for (const node of wrap.querySelectorAll('.glyph')) {
        const tf = getComputedStyle(node).transform;
        assert(tf === 'none' || tf.startsWith('matrix(1,'), `${node.dataset.glyph} unmirrored in LTR (transform=${tf})`);
      }
    } finally {
      wrap.remove();
    }
  });

  await check('topic group marker flips clip-path in RTL and rotates down when expanded', () => {
    const wrap = element('div', { dir: 'rtl' });
    const group = topicGroup({ id: 'rtl-group', title: 'Group', expanded: false, body: [element('p', { text: 'Body' })] });
    wrap.append(group);
    host.append(wrap);
    try {
      const marker = group.querySelector('.group-marker');
      const collapsedClip = getComputedStyle(marker).clipPath;
      assert(collapsedClip.includes('100% 0') || collapsedClip.includes('100% 0px'), `collapsed RTL clip-path: ${collapsedClip}`);
      group.querySelector('.group-header').click();
      const expandedClip = getComputedStyle(marker).clipPath;
      assert(expandedClip.includes('50% 100%'), `expanded RTL clip-path: ${expandedClip}`);
    } finally {
      wrap.remove();
    }
  });

  await check('player seek bar, time readouts, and animation scrubber stay dir="ltr" inside RTL', () => {
    const strings = { ...getStrings('en'), ...getPlayerStrings('en') };
    const wrap = element('div', { dir: 'rtl' });
    const player = createPlayerPane({
      entry: { name: 'clip_01.mp4', category: 'VIDEO', size: 100 },
      url: '',
      strings,
      chords: {},
      settings: {},
    });
    const anim = createAnimationBar({ strings });
    wrap.append(player.bar, anim.bar);
    host.append(wrap);
    try {
      const seek = wrap.querySelector('#player-seek');
      const time = wrap.querySelector('.player-time');
      const loop = wrap.querySelector('.player-loop');
      const animScrub = wrap.querySelector('#anim-frame-slider');
      const animCounter = wrap.querySelector('.anim-counter');
      for (const [label, node] of [['player-seek', seek], ['player-time', time], ['player-loop', loop], ['anim-frame-slider', animScrub], ['anim-counter', animCounter]]) {
        assert(node, `${label} present`);
        assertEqual(node.getAttribute('dir'), 'ltr', `${label} dir attribute`);
        assertEqual(getComputedStyle(node).direction, 'ltr', `${label} computed direction`);
      }
    } finally {
      player.dispose();
      wrap.remove();
    }
  });

  await check('technical LTR tokens (filenames, paths, URLs, FMSEXCH1, addresses, fingerprints, logs) isolate in RTL', () => {
    const strings = getStrings('en');
    const accStrings = getAccountStrings('en');
    const setStrings = getSettingsStrings('en');
    const wrap = element('div', { dir: 'rtl' });
    const tokenNode = ltrToken('FMSEXCH1:example.invalid:8443/invite');
    const accountNode = createAccountView({
      session: {
        state: {
          phase: 'none',
          form: 'signin',
          entry: {},
          intake: { fpHex: 'AA:BB:CC:DD:EE:FF', name: 'Server-01' },
          message: { kind: 'row', id: 'network-unreachable', detail: 'ECONNREFUSED 192.0.2.10:8443' },
        },
        readString: () => {},
        readFile: async () => {},
      },
      directory: { state: { connected: false, devices: [], attached: [] } },
      clipboard: { state: { availability: 'offline' } },
      broadcast: { state: { phase: 'idle' } },
      broadcastMedia: element('video'),
      folder: { state: { resource: null } },
      strings: accStrings,
      host: 'nas.local:8443',
      language: 'ar',
    });
    const folderNode = folderSection({
      state: {
        resource: { name: 'Photos', deviceName: 'NAS' },
        phase: 'open',
        path: ['2026', 'Odesa'],
        entries: [{ name: 'sunset_01.jpg', isDir: false, size: 2048 }],
      },
      strings: accStrings,
      language: 'ar',
      handlers: { close: () => {}, refresh: () => {}, mkdir: () => {}, upload: () => {} },
    });
    const diagNode = diagnosticReviewPanel({
      preview: {
        filename: 'diag.zip',
        byteLength: 512,
        exceedsMailCeiling: false,
        entries: [{ name: 'environment.txt', byteLength: 128, truncated: false, text: 'host=nas.local:8443' }],
      },
      capabilities: { shareFiles: false },
      settingsStrings: setStrings,
      actions: {},
    });
    const infoNode = buildFileInfoDialog({
      browser: { state: { infoLoading: false, infoData: { name: 'IMG_2026.JPG', size: 4096, mimeType: 'image/jpeg' } } },
      strings,
      locale: () => 'ar',
      format: { size: (n) => `${n} B`, date: () => '2026-12-14' },
      copyText: async () => true,
    });
    wrap.append(tokenNode, accountNode.root, folderNode, diagNode, infoNode);
    host.append(wrap);
    try {
      const checks = [
        ['ltrToken', tokenNode],
        ['account-destination strong', wrap.querySelector('#account-destination strong')],
        ['account-string input', wrap.querySelector('#account-string')],
        ['fingerprint code', wrap.querySelector('.account-fingerprint code')],
        ['message details code', wrap.querySelector('.account-message-details code')],
        ['folder-path code', wrap.querySelector('.folder-path code')],
        ['folder-entry-name', wrap.querySelector('.folder-entry-name')],
        ['diag-code-preview', wrap.querySelector('.diag-code-preview')],
        ['info-dialog filename', wrap.querySelector('.info-grid dd bdi')],
      ];
      for (const [label, node] of checks) {
        assert(node, `${label} present`);
        assertEqual(node.getAttribute('dir'), 'ltr', `${label} dir attribute`);
        assertEqual(getComputedStyle(node).direction, 'ltr', `${label} computed direction`);
      }
    } finally {
      wrap.remove();
    }
  });

  await check('reader.css uses logical text-align start/end in RTL', () => {
    const wrap = element('div', { dir: 'rtl', class: 'doc-reader' }, [
      element('button', { type: 'button', class: 'reader-thumb-item', text: 'Page 1' }),
      element('span', { class: 'reader-line-num', text: '42' }),
    ]);
    host.append(wrap);
    try {
      const thumbAlign = getComputedStyle(wrap.querySelector('.reader-thumb-item')).textAlign;
      const lineAlign = getComputedStyle(wrap.querySelector('.reader-line-num')).textAlign;
      assertEqual(thumbAlign, 'start', 'reader-thumb-item logical start');
      assertEqual(lineAlign, 'end', 'reader-line-num logical end');
    } finally {
      wrap.remove();
    }
  });

  await check('player-edge-hud stays horizontally centered inside RTL viewer stage', () => {
    const wrap = element('div', { dir: 'rtl', style: 'inline-size: 400px;' }, [
      element('div', { class: 'viewer-stage' }, [
        element('div', { class: 'player-edge-hud', text: '100%' }),
      ]),
    ]);
    host.append(wrap);
    try {
      const stageRect = wrap.querySelector('.viewer-stage').getBoundingClientRect();
      const hudRect = wrap.querySelector('.player-edge-hud').getBoundingClientRect();
      const stageCenter = stageRect.left + stageRect.width / 2;
      const hudCenter = hudRect.left + hudRect.width / 2;
      assert(Math.abs(stageCenter - hudCenter) <= 2, `HUD center ${hudCenter} vs stage center ${stageCenter}`);
    } finally {
      wrap.remove();
    }
  });

  const narrowWin = await loadPage(narrowFrame, '#/settings/general');
  const narrowDoc = narrowWin.document;
  narrowDoc.documentElement.lang = 'ar';
  narrowDoc.documentElement.dir = 'rtl';

  await check('narrow 360px settings rail slides off-screen right when closed and opens into viewport in RTL', () => {
    const rail = narrowDoc.getElementById('settings-rail');
    assert(rail, 'settings-rail present');
    assert(!rail.classList.contains('is-open'), 'rail starts closed');
    rail.style.transition = 'none';
    void rail.offsetWidth;
    const closedRect = rail.getBoundingClientRect();
    rail.style.removeProperty('transition');
    assert(closedRect.left >= narrowWin.innerWidth - 1, `closed RTL rail off-screen right (left=${closedRect.left}, vw=${narrowWin.innerWidth})`);
    narrowDoc.querySelector('[data-command="nav.menu"]').click();
    const openRail = narrowDoc.getElementById('settings-rail');
    assert(openRail.classList.contains('is-open'), 'rail opened');
    const openRect = openRail.getBoundingClientRect();
    assert(openRect.left >= 0 && openRect.right <= narrowWin.innerWidth + 1, `open RTL rail inside viewport (${openRect.left}..${openRect.right})`);
    assertEqual(narrowDoc.documentElement.scrollWidth <= narrowDoc.documentElement.clientWidth + 1, true, 'no horizontal overflow at 360px');
  });

  const win = await loadPage(desktopFrame, '#/');
  const doc = win.document;

  await check('live RTL desktop surfaces render without horizontal overflow across Start, Local, Exchange, Broadcasts, and Settings', async () => {
    const routes = ['#/', '#/local', '#/exchange', '#/broadcasts', '#/settings/general'];
    for (const route of routes) {
      await navigate(win, route);
      doc.documentElement.lang = 'ar';
      doc.documentElement.dir = 'rtl';
      await new Promise((r) => win.requestAnimationFrame(r));
      assertEqual(doc.documentElement.dir, 'rtl', `${route} dir=rtl`);
      const overflow = doc.documentElement.scrollWidth - doc.documentElement.clientWidth;
      assert(overflow <= 1, `${route} horizontal overflow ${overflow}px`);
    }
  });

  await check('RTL header reverses leading/trailing sides cleanly without overlapping buttons', async () => {
    await navigate(win, '#/settings/general');
    doc.documentElement.lang = 'ar';
    doc.documentElement.dir = 'rtl';
    await new Promise((r) => win.requestAnimationFrame(r));
    const back = doc.querySelector('[data-command="nav.back"]');
    const help = doc.querySelector('[data-command="app.help"]');
    assert(back && help, 'back and help buttons present');
    const backRect = back.getBoundingClientRect();
    const helpRect = help.getBoundingClientRect();
    assert(backRect.left > helpRect.right, `RTL header: back (${backRect.left}) is to the right of help (${helpRect.right})`);
  });

  await check('selecting Arabic and Urdu via Settings loads real packs, applies dir="rtl", and renders without overflow or clipped controls across Start, Local, Exchange, Broadcasts, and Settings', async () => {
    localStorage.removeItem('fms-web.preferences');
    localStorage.removeItem('fms-web.last-screen');
    localStorage.removeItem('fms-web.welcome-state');
    try {
      for (const [code, expectedTitle] of [['ar', 'الإعدادات'], ['ur', 'ترتیبات']]) {
        await navigate(win, '#/settings/general');
        doc.getElementById(`language-${code}`).click();
        await waitFor(
          () => doc.documentElement.lang === code
            && doc.documentElement.dir === 'rtl'
            && doc.getElementById('page-title')?.textContent === expectedTitle,
          `${code} RTL pack applied`,
        );
        assert(doc.getElementById(`language-${code}`).checked, `${code} radio checked`);
        assertEqual(win.getComputedStyle(doc.documentElement).direction, 'rtl', `${code} computed direction`);
        for (const route of ['#/', '#/local', '#/exchange', '#/broadcasts', '#/settings/general']) {
          await navigate(win, route);
          await new Promise((r) => win.requestAnimationFrame(r));
          assertEqual(doc.documentElement.lang, code, `${code} ${route} lang`);
          assertEqual(doc.documentElement.dir, 'rtl', `${code} ${route} dir`);
          const overflow = doc.documentElement.scrollWidth - doc.documentElement.clientWidth;
          assert(overflow <= 1, `${code} ${route} horizontal overflow ${overflow}px`);
          const help = doc.querySelector('[data-command="app.help"]');
          assert(help, `${code} ${route} help button`);
          const helpRect = help.getBoundingClientRect();
          assert(helpRect.left >= -1 && helpRect.right <= win.innerWidth + 1, `${code} ${route} help inside viewport`);
          const back = doc.querySelector('[data-command="nav.back"]');
          if (back) {
            const backRect = back.getBoundingClientRect();
            assert(backRect.left >= -1 && backRect.right <= win.innerWidth + 1, `${code} ${route} back inside viewport`);
            assert(backRect.left > helpRect.right, `${code} ${route} back (${backRect.left}) right of help (${helpRect.right})`);
          }
        }
      }
      await navigate(win, '#/settings/general');
      doc.getElementById('language-en').click();
      await waitFor(() => doc.documentElement.lang === 'en' && doc.documentElement.dir === 'ltr', 'restore en');
    } finally {
      localStorage.removeItem('fms-web.preferences');
      localStorage.removeItem('fms-web.last-screen');
      localStorage.removeItem('fms-web.welcome-state');
    }
  });

  await check('real Arabic and Urdu locale packs preserve LTR seek bars and readouts inside rendered RTL DOM', async () => {
    for (const code of ['ar', 'ur']) {
      const loaded = await loadLocalePack(code);
      assert(loaded.ok, `${code} pack loaded`);
      const strings = { ...getStrings(code), ...getPlayerStrings(code) };
      const wrap = element('div', { dir: 'rtl', lang: code });
      const player = createPlayerPane({
        entry: { name: 'clip_01.mp4', category: 'VIDEO', size: 100 },
        url: '',
        strings,
        chords: {},
        settings: {},
      });
      wrap.append(player.bar);
      host.append(wrap);
      try {
        for (const [label, node] of [
          ['player-seek', wrap.querySelector('#player-seek')],
          ['player-time', wrap.querySelector('.player-time')],
          ['player-loop', wrap.querySelector('.player-loop')],
        ]) {
          assert(node, `${code} ${label} present`);
          assertEqual(node.getAttribute('dir'), 'ltr', `${code} ${label} dir attr`);
          assertEqual(getComputedStyle(node).direction, 'ltr', `${code} ${label} computed direction`);
        }
        const playBtn = wrap.querySelector('[data-command="player.playPause"]');
        assert(playBtn, `${code} playPause button`);
        const playLabel = playBtn.getAttribute('aria-label') || playBtn.querySelector('.command-caption')?.textContent || playBtn.textContent || '';
        assert(/[\u0600-\u06FF]/.test(playLabel), `${code} playPause localized (${playLabel})`);
      } finally {
        player.dispose();
        wrap.remove();
      }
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
