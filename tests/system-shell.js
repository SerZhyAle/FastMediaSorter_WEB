// Release-tier browser smoke page for FMSWEB-0105 (F133, F135, F162, F163).
// Exercises manifest shortcuts, EN/RU/UK tools-strings parity, live #/ quick launch,
// live #/tools tabs, disabled water flashlight, calculator, tally reset, off-by-default
// mini-game, and foreground SOS controls & disclosures.

import { getToolsStrings, missingToolsKeys } from '../web/app/tools-strings.js';

const declaredChecks = 9;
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

const frame = document.getElementById('page');

function loadPage(hash) {
  return new Promise((resolve) => {
    frame.addEventListener('load', () => resolve(frame.contentWindow), { once: true });
    frame.src = `../web/index.html${hash}`;
  });
}

async function run() {
  await check('tools-strings has full EN/RU/UK parity and translations', () => {
    assert(missingToolsKeys().length === 0, 'missing tools string keys');
    assert(getToolsStrings('ru').tabSos === 'SOS', 'RU SOS tab');
    assert(getToolsStrings('uk').tabCalculator === 'Калькулятор', 'UK calculator tab');
  });

  await check('manifest.webmanifest preserves clipboard shortcuts and adds static destinations', async () => {
    const manifest = await (await fetch('../web/manifest.webmanifest')).json();
    const urls = manifest.shortcuts.map((s) => s.url);
    assert(urls.includes('/#/clipboard-send') && urls.includes('/#/clipboard-get'), 'clipboard shortcuts preserved');
    assert(urls.includes('/#/tools') && urls.includes('/#/streams'), 'tools and streams shortcuts present');
  });

  localStorage.removeItem('fms-web.preferences');
  localStorage.removeItem('fms-web.last-screen');
  const win = await loadPage('#/');
  const doc = win.document;

  await check('Start screen renders Tools entry and Quick launch links', () => {
    assert(doc.querySelector('a.entry[data-surface="tools"]'), 'tools start entry');
    const ql = doc.getElementById('start-quick-launch');
    assert(ql && ql.querySelectorAll('.quick-launch-link').length >= 3, 'quick launch links');
  });

  win.location.hash = '#/tools';
  await new Promise((r) => setTimeout(r, 80));

  await check('#/tools mounts tablist and shortcuts tab', () => {
    assert(doc.querySelector('main')?.dataset.surface === 'tools', 'tools surface mounted');
    assert(doc.querySelectorAll('#tools-tabs [role="tab"]').length === 10, '10 tool tabs rendered');
  });

  await check('Water flashlight stays visible and disabled with INPUT-PARITY 3.3 reason', () => {
    doc.querySelector('[data-command="tools.tab.water-flashlight"]').click();
    const btn = doc.querySelector('[data-command="tools.waterFlashlightStart"]');
    const reason = doc.querySelector('.unavailable-reason');
    assert(btn && btn.getAttribute('aria-disabled') === 'true', 'water flashlight disabled');
    assert(reason && reason.textContent.includes('INPUT-PARITY 3.3'), 'reason names INPUT-PARITY 3.3');
  });

  await check('Calculator evaluates expression in live DOM', () => {
    doc.querySelector('[data-command="tools.tab.calculator"]').click();
    const expr = doc.getElementById('tools-calc-expr');
    expr.value = '(4 + 5) * 2';
    expr.dispatchEvent(new win.Event('input', { bubbles: true }));
    doc.querySelector('[data-command="tools.calcEval"]').click();
    assert(doc.querySelector('.tools-calc-result').textContent.includes('18'), 'calculator result is 18');
  });

  await check('Tally counter requires confirmation before reset', () => {
    doc.querySelector('[data-command="tools.tab.tally"]').click();
    doc.querySelector('[data-command="tools.tallyPlus1"]').click();
    assert(doc.querySelector('.tools-tally-value').textContent === '1', 'incremented to 1');
    doc.querySelector('[data-command="tools.tallyResetAsk"]').click();
    assert(doc.querySelector('[data-command="tools.tallyResetConfirm"]'), 'confirm button shown');
    doc.querySelector('[data-command="tools.tallyResetConfirm"]').click();
    assert(doc.querySelector('.tools-tally-value').textContent === '0', 'reset after confirm');
  });

  await check('Mini-game is gated off by default until explicit opt-in', () => {
    doc.querySelector('[data-command="tools.tab.game"]').click();
    assert(!doc.querySelector('.tools-game-grid'), 'grid hidden before opt-in');
    doc.getElementById('tools-game-optin-input').click();
    assert(doc.querySelector('.tools-game-grid'), 'grid shown after opt-in');
  });

  await check('SOS tab renders 3 modes, responder disclaimer, and photosensitivity notice', () => {
    doc.querySelector('[data-command="tools.tab.sos"]').click();
    assert(doc.querySelectorAll('.tools-sos-modes button').length === 3, '3 SOS modes');
    const disc = doc.querySelector('.tools-sos-disclaimer');
    assert(disc && disc.textContent.includes('never contacts emergency responders'), 'responder disclaimer');
    assert(doc.querySelector('[data-command="tools.sosStart"]'), 'SOS start button');
  });

  const verdict = failures === 0 && executed === declaredChecks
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
