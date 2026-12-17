import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checks = [];

function check(name, fn) {
  fn();
  checks.push(name);
}

function readUtf8(relPath) {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
}

check('all 15 web/styles/*.css files exist and contain no unintended physical horizontal rules', () => {
  const stylesDir = path.join(repoRoot, 'web/styles');
  const cssFiles = fs.readdirSync(stylesDir).filter((name) => name.endsWith('.css')).sort();
  assert.equal(cssFiles.length, 15, `expected 15 CSS files, got ${cssFiles.length}`);

  const physicalHorizontalPattern = /\b(text-align\s*:\s*(left|right)|margin-left|margin-right|padding-left|padding-right|border-left|border-right|float\s*:\s*(left|right))\b/;
  for (const file of cssFiles) {
    const content = fs.readFileSync(path.join(stylesDir, file), 'utf8');
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.trim().startsWith('/*')) continue;
      assert.equal(
        physicalHorizontalPattern.test(line),
        false,
        `unexpected physical horizontal CSS in web/styles/${file}:${i + 1}: ${line.trim()}`,
      );
    }
    if (file === 'local.css') {
      assert.equal(/inset-inline-start\s*:\s*50%/.test(content), false, 'local.css must not mix inset-inline-start: 50% with translateX(-50%)');
    }
  }
});

check('editor.css and local.css document intentional physical geometry explicitly', () => {
  const editorCss = readUtf8('web/styles/editor.css');
  assert.ok(editorCss.includes('Physical sides on purpose: crop handles'));
  const localCss = readUtf8('web/styles/local.css');
  assert.ok(localCss.includes('Physical sides on purpose: the transform\'s translate(-50%, -50%)'));
  assert.ok(localCss.includes('Physical sides on purpose: horizontal row swipe'));
  assert.ok(localCss.includes('Physical left on purpose: translateX(-50%)'));
  assert.ok(localCss.includes('[dir=\'rtl\'] .is-grid .local-item-row.is-drag-over-before'));
  assert.ok(localCss.includes('[dir=\'rtl\'] .is-grid .local-item-row.is-drag-over-after'));
});

check('shell.css mirrors all 7 directional glyphs, defines bidi isolation, and fixes RTL drawer open specificity', () => {
  const shellCss = readUtf8('web/styles/shell.css');
  const expectedGlyphs = ['nav.back', 'nav.forward', 'nav.go-to', 'nav.exit', 'nav.open-external', 'action.undo', 'action.redo'];
  for (const glyphId of expectedGlyphs) {
    assert.ok(shellCss.includes(`[dir='rtl'] .glyph[data-glyph='${glyphId}']`), `missing RTL mirror for ${glyphId}`);
  }
  assert.ok(shellCss.includes("bdi[dir='ltr'],"));
  assert.ok(shellCss.includes('.ltr-token {'));
  assert.ok(shellCss.includes('unicode-bidi: isolate;'));
  assert.ok(shellCss.includes("[dir='rtl'] .settings-rail.uk-rail.is-open,"));
  assert.ok(shellCss.includes("[dir='rtl'] .settings-rail.is-open { transform: none; visibility: visible; }"));
  assert.ok(shellCss.includes("[dir='rtl'] .group-header[aria-expanded='true'] .group-marker { clip-path: polygon(0 0, 100% 0, 50% 100%); transform: none; }"));
});

check('local.css keeps media and animation seek bars and readouts LTR', () => {
  const localCss = readUtf8('web/styles/local.css');
  assert.ok(localCss.includes('.player-seek-row .player-range,'));
  assert.ok(localCss.includes('.player-time,'));
  assert.ok(localCss.includes('.player-loop { direction: ltr; unicode-bidi: isolate; }'));
  assert.ok(localCss.includes('.anim-scrub-row,'));
  assert.ok(localCss.includes('.anim-scrub-row .anim-range,'));
  assert.ok(localCss.includes('.anim-counter { direction: ltr; unicode-bidi: isolate; }'));
});

check('web/ui/ components isolate LTR tokens, seek bars stay LTR, and RTL grid/swipe navigation adapts', () => {
  assert.ok(readUtf8('web/ui/components.js').includes('export function ltrToken('));

  const playerPane = readUtf8('web/ui/player-pane.js');
  assert.ok(playerPane.includes("id: 'player-seek', class: 'player-range', dir: 'ltr'"));
  assert.ok(playerPane.includes("class: 'player-time', dir: 'ltr'"));
  assert.ok(playerPane.includes("class: 'player-loop', dir: 'ltr'"));
  assert.ok(playerPane.includes("id: 'player-volume', class: 'player-range player-volume', dir: 'ltr'"));

  const animBar = readUtf8('web/ui/animation-bar.js');
  assert.ok(animBar.includes("dir: 'ltr',\n    min: '1'"));
  assert.ok(animBar.includes("class: 'anim-counter', dir: 'ltr'"));
  assert.ok(animBar.includes("class: 'anim-scrub-row', dir: 'ltr'"));

  const localView = readUtf8('web/ui/local-view.js');
  assert.ok(localView.includes("element('bdi', { class: 'item-name', dir: 'ltr', text: entry.name })"));
  assert.ok(localView.includes("const rtl = state.mode === 'grid' && document.documentElement.dir === 'rtl';"));

  const viewerPane = readUtf8('web/ui/viewer-pane.js');
  assert.ok(viewerPane.includes("element('bdi', { class: 'viewer-name', dir: 'ltr', text: entry.name })"));
  assert.ok(viewerPane.includes("const rtl = document.documentElement.dir === 'rtl';"));

  const accountView = readUtf8('web/ui/account-view.js');
  assert.ok(accountView.includes("id: 'account-string', label: strings.accountString, hint: strings.accountStringHint, dir: 'ltr'"));
  assert.ok(accountView.includes("id: 'account-share-string', class: 'account-wrap ltr-token', dir: 'ltr'"));
  assert.ok(accountView.includes("code', { dir: 'ltr', class: 'ltr-token', text: intake.fpHex }"));

  const diagAbout = readUtf8('web/ui/diagnostics-about.js');
  assert.ok(diagAbout.includes("class: 'diag-code-preview', dir: 'ltr'"));

  const diagPage = readUtf8('web/ui/diagnostics-page.js');
  assert.ok(diagPage.includes("element('bdi', { class: 'sysinfo-field-value', dir: 'ltr'"));
});

check('tests/rtl-layout.html, tests/rtl-layout.js, and tests/smoke.ps1 Release tier match contract', () => {
  const html = readUtf8('tests/rtl-layout.html');
  assert.ok(html.includes('src="./rtl-layout.js"'));
  assert.ok(html.includes('id="results"'));

  const js = readUtf8('tests/rtl-layout.js');
  const declaredMatch = js.match(/^const declaredChecks = (\d+);/m);
  assert.ok(declaredMatch, 'declaredChecks missing');
  const declared = Number(declaredMatch[1]);
  const checkCalls = js.match(/\bawait check\(/g)?.length ?? 0;
  assert.equal(checkCalls, declared, `check count ${checkCalls} !== declaredChecks ${declared}`);
  assert.ok(/^const smokeClock = 'real';/m.test(js), 'smokeClock = real missing');

  const smokePs1 = readUtf8('tests/smoke.ps1');
  assert.ok(smokePs1.includes("'tests/rtl-layout.html'"), 'tests/rtl-layout.html missing from smoke.ps1 Release tier');
});

console.log(`RTL-LAYOUT: PASS (${checks.length} checks)`);
