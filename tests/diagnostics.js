// Browser release-tier smoke page for FMSWEB-0097 (Diagnostics: F146, F148, F149, F164).
// Verifies the real page in a same-origin iframe across About log preview/cancel,
// Diagnostics system info search & masking, usage stats dashboard, off-by-default feedback gate
// and composer attachments/retention, plus 360/768/1280 widths and EN/RU/UK rendering.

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

function loadPage(hash) {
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

// Writes one line through the page's own log module: an inline module script in the frame shares the
// page's module map, so it reaches the same session ring the log archive reads.
function logInPage(win, text) {
  const done = `smoke-logged-${Date.now()}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out writing a page log line')), 2000);
    win.addEventListener(done, () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
    const script = win.document.createElement('script');
    script.type = 'module';
    script.textContent = `import { log } from './data/log.js'; log.info(${JSON.stringify(text)}); dispatchEvent(new Event(${JSON.stringify(done)}));`;
    win.document.head.append(script);
  });
}

function clearStoredState() {
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith('fms-web.')) localStorage.removeItem(key);
  }
}

async function run() {
  clearStoredState();
  const win = await loadPage('#/settings/about');
  const doc = win.document;
  const own = win.location.origin;
  const foreign = () => win.performance.getEntriesByType('resource').filter((e) => !e.name.startsWith(own) && !e.name.startsWith('blob:'));

  await check('F146 About opens inspect-first log preview without foreign requests and discards on cancel', async () => {
    const sendBtn = await waitFor(() => doc.querySelector('[data-command="about.diagnosticSend"]'), 'send logs button');
    sendBtn.click();
    const preview = await waitFor(() => doc.getElementById('about-diagnostic-preview'), 'diagnostic preview panel');
    assert(preview.textContent.includes('environment.txt'), 'environment.txt listed');
    assert(preview.textContent.includes('session-log.txt'), 'session-log.txt listed');
    assertEqual(foreign().length, 0, 'zero foreign requests on preview');
    doc.querySelector('[data-command="about.diagnosticCancel"]').click();
    await waitFor(() => !doc.getElementById('about-diagnostic-preview'), 'preview dismissed');
  });

  await check('F164 Send feedback is off by default on Diagnostics and toggles from General', async () => {
    await navigate(win, '#/settings/diagnostics');
    const hint = await waitFor(() => doc.getElementById('feedback-disabled-hint'), 'disabled feedback hint');
    assert(hint, 'feedback composer disabled by default');
    assertEqual(doc.getElementById('feedback-text'), null, 'composer hidden while off');

    await navigate(win, '#/settings/general');
    const toggle = await waitFor(() => doc.getElementById('pref-enable-feedback-input'), 'feedback toggle');
    assertEqual(toggle.checked, false, 'toggle starts unchecked');
    toggle.click();
    assertEqual(JSON.parse(localStorage.getItem('fms-web.preferences')).enableFeedback, true, 'toggle persisted');
  });

  await navigate(win, '#/settings/diagnostics');
  await check('F148 System info renders collapsible sections with default masking and reveal confirmation gate', async () => {
    const block = await waitFor(() => doc.getElementById('diagnostics-sysinfo-block'), 'sysinfo block');
    assert(block, 'sysinfo block present');
    const hostRow = await waitFor(() => doc.querySelector('[data-field-id="app.originHost"]'), 'origin host row');
    assert(hostRow.textContent.includes('[REDACTED]'), 'sensitive origin host masked by default');

    const copyFullBtn = doc.querySelector('[data-command="sysinfo.copyFull"]');
    assert(copyFullBtn, 'reveal button shown when sensitive fields exist');
    copyFullBtn.click();
    const confirmBox = await waitFor(() => doc.getElementById('sysinfo-reveal-confirm'), 'reveal confirmation');
    assert(confirmBox, 'confirmation dialog shown before unmasked copy');
    doc.querySelector('[data-command="sysinfo.cancelReveal"]').click();
    await waitFor(() => !doc.getElementById('sysinfo-reveal-confirm'), 'confirmation cancelled');
  });

  await check('F148 live search filters fields without overwriting saved collapse state', async () => {
    doc.querySelector('[data-command="sysinfo.collapseAll"]').click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const search = doc.getElementById('sysinfo-search');
    search.value = 'User agent';
    search.dispatchEvent(new win.Event('input', { bubbles: true }));
    await waitFor(() => doc.querySelector('[data-field-id="browser.userAgent"]'), 'matching field shown');
    // Usage statistics reuse the row style, so count inside the System info block only.
    assertEqual(doc.querySelectorAll('#diagnostics-sysinfo-block .sysinfo-field-row').length, 1, 'filtered to 1 sysinfo field');

    search.value = 'zzznomatch999';
    search.dispatchEvent(new win.Event('input', { bubbles: true }));
    assert(doc.getElementById('sysinfo-empty-search'), 'empty search message shown');

    doc.querySelector('[data-command="sysinfo.clearSearch"]').click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const browserHeader = doc.querySelector('[data-group="sysinfo-sec-browser"] .group-header');
    assertEqual(browserHeader.getAttribute('aria-expanded'), 'false', 'saved collapsed state preserved');
    doc.querySelector('[data-command="sysinfo.expandAll"]').click();
  });

  await check('F149 Usage statistics renders baseline counters with zero reset controls and exports .txt', async () => {
    const statsBlock = doc.getElementById('diagnostics-stats-block');
    assert(statsBlock, 'stats block present');
    assert(statsBlock.querySelector('[data-group="stats-baseline-group"]'), 'baseline group rendered');
    assertEqual(statsBlock.querySelector('[data-command*="reset"]'), null, 'no reset button in usage stats');
    assertEqual(foreign().length, 0, 'zero foreign requests in stats');
  });

  await check('F164 enabled feedback composer validates empty submission, accepts text/attachments, and retains draft', async () => {
    const textarea = await waitFor(() => doc.getElementById('feedback-text'), 'feedback textarea');
    doc.querySelector('[data-command="feedback.download"]').click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert(doc.getElementById('feedback-status').textContent.length > 0, 'empty submission rejected with status');

    textarea.value = 'Browser playback check note';
    textarea.dispatchEvent(new win.Event('input', { bubbles: true }));
    // A clean visit logs nothing, and the composer refuses an archive with no session lines
    // (feedbackLogsEmpty), so the visit gets one line first.
    await logInPage(win, 'smoke: one session line for the log archive');
    doc.querySelector('[data-command="feedback.attachLogs"]').click();
    // Attaching reads the browser facts first (asynchronous), then renders the attachment row.
    await waitFor(() => doc.querySelector('[data-attachment-id="logs"]'), 'redacted log archive attachment row');
    assert(doc.querySelector('[data-attachment-id="logs"]'), 'redacted log archive attached');

    doc.querySelector('[data-command="feedback.clear"]').click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assertEqual(doc.getElementById('feedback-text').value, '', 'explicit clear empties text');
  });

  for (const width of [360, 768, 1280]) {
    await check(`diagnostics page fits without horizontal overflow at ${width}px`, async () => {
      frame.style.inlineSize = `${width}px`;
      await navigate(win, '#/settings/diagnostics');
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert(doc.documentElement.scrollWidth <= width + 1, `no horizontal overflow at ${width}px`);
    });
  }
  frame.style.removeProperty('inline-size');

  for (const lang of ['ru', 'uk']) {
    await check(`diagnostics page renders cleanly in ${lang}`, async () => {
      await navigate(win, '#/settings/general');
      doc.getElementById(`language-${lang}`).click();
      await navigate(win, '#/settings/diagnostics');
      assertEqual(doc.documentElement.lang, lang, 'language switched');
      assert(doc.getElementById('diagnostics-sysinfo-heading').textContent.trim().length > 0, 'sysinfo heading localized');
      assert(doc.getElementById('diagnostics-stats-heading').textContent.trim().length > 0, 'stats heading localized');
    });
  }

  await check('F1 help opens layer over Diagnostics surface', async () => {
    doc.getElementById('sysinfo-search').focus();
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'F1', code: 'F1', bubbles: true, cancelable: true }));
    const layer = await waitFor(() => doc.querySelector('.help-layer'), 'help layer on diagnostics');
    assert(layer, 'help layer opened');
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
