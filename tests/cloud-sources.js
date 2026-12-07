// Release-tier browser smoke page for FMSWEB-0103 (F120, CLOUD-SOURCES 0.1).
// Exercises origin gating, saved-source dedup, MIME-first classification, redaction,
// EN/RU/UK locale parity, and live #/cloud DOM controls without loading Google scripts on boot.

import { DEV_ORIGIN, resolveProviderConfig } from '../web/app/cloud-config.js';
import { addSavedCloudSource, classifyCloudItem } from '../web/app/cloud-sources.js';
import { missingCloudKeys } from '../web/app/cloud-strings.js';
import { redactText } from '../web/data/redact.js';

const declaredChecks = 5;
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
  await check('cloud-strings has full EN/RU/UK parity', () => {
    assert(missingCloudKeys(['en', 'ru', 'uk']).length === 0, 'missing cloud string keys');
  });

  await check('origin gating and MIME-first classification work in browser', () => {
    assert(resolveProviderConfig({ provider: 'google-drive', origin: DEV_ORIGIN }).enabled, 'localhost enabled');
    assert(!resolveProviderConfig({ provider: 'dropbox', origin: 'https://host.example' }).enabled, 'unconfigured host disabled');
    assert(classifyCloudItem('clip', 'video/mp4') === 'VIDEO', 'MIME-first classification');
    assert(classifyCloudItem('photo.jpg', 'application/octet-stream') === 'IMAGE', 'extension fallback');
  });

  await check('saved source dedup and OAuth secret redaction work in browser', () => {
    const first = addSavedCloudSource([], { provider: 'onedrive', accountId: 'u1', folderIdOrPath: 'root', label: 'Root' });
    assert(first.ok, 'first source added');
    const dup = addSavedCloudSource(first.sources, { provider: 'onedrive', accountId: 'u1', folderIdOrPath: 'root', label: 'Dup' });
    assert(!dup.ok && dup.reason === 'duplicate', 'duplicate tuple rejected');
    const cleaned = redactText('https://localhost:8000/cloud-callback.html?code=secret123&code_verifier=ver456');
    assert(!cleaned.includes('secret123') && !cleaned.includes('ver456'), 'code and verifier redacted');
  });

  const win = await loadPage('#/cloud');
  const doc = win.document;

  await check('#/cloud renders all provider cards, host settings, saved sources, and browser section', async () => {
    await new Promise((r) => setTimeout(r, 80));
    assert(doc.getElementById('cloud-view'), 'cloud-view mounted');
    assert(doc.getElementById('cloud-providers'), 'providers section rendered');
    assert(doc.querySelectorAll('.cloud-card').length === 3, 'three provider cards rendered');
    assert(doc.querySelector('[data-group="cloud-host-settings"]'), 'host settings group rendered');
    assert(doc.getElementById('cloud-sources'), 'saved sources section rendered');
    assert(doc.getElementById('cloud-browser'), 'browser section rendered');
  });

  await check('Google Picker scripts are NOT loaded before an explicit Google Drive action', () => {
    const scripts = [...doc.querySelectorAll('script')].map((s) => s.src || '');
    assert(!scripts.some((src) => src.includes('apis.google.com') || src.includes('accounts.google.com')),
      'Google Picker scripts stayed unloaded at boot');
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
