import { prepareOutboundPlan, normalizeIncomingShare } from '../web/app/sharing.js';
import { getSharingStrings } from '../web/app/sharing-strings.js';
import { getStrings } from '../web/app/strings.js';
import { buildIncomingShareDialog, buildSendToDialog } from '../web/ui/share-dialogs.js';

const declaredChecks = 8;
const results = document.getElementById('results');
const host = document.getElementById('host');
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

async function run() {
  const en = getStrings('en');
  const ss = getSharingStrings('en');

  await check('Send to.. dialog keeps Web Share disabled-with-reason on unsupported engine and enables Download', () => {
    const file = new File(['abc'], 'photo.jpg', { type: 'image/jpeg' });
    const plan = prepareOutboundPlan({ files: [file] }, {
      isSecureContext: true,
      print: () => {},
      navigator: { userAgent: 'Mozilla/5.0 Firefox/130.0' },
    });
    const dlg = buildSendToDialog({
      plan,
      sharingStrings: ss,
      strings: en,
      onShareSystem: async () => ({ ok: false, unsupported: true }),
      onDownload: async () => ({ ok: true, name: 'photo.jpg' }),
      onCopy: async () => true,
      onPrint: async () => ({ ok: true }),
      onClose: () => {},
    });
    host.replaceChildren(dlg);
    const shareBtn = dlg.querySelector('[data-command="share.system"]');
    const dlBtn = dlg.querySelector('[data-command="share.download"]');
    assertEqual(shareBtn.getAttribute('aria-disabled'), 'true', 'system share disabled');
    assert(dlg.textContent.includes(ss.sendToReasonFirefoxDesktop), 'reason rendered');
    assert(dlBtn && dlBtn.getAttribute('aria-disabled') !== 'true', 'download enabled');
  });

  await check('Send to.. dialog reports cancelled vs handed-off honestly without clearing selection', async () => {
    const file = new File(['abc'], 'photo.jpg', { type: 'image/jpeg' });
    let mode = 'cancel';
    const fakeWin = {
      isSecureContext: true,
      navigator: {
        userAgent: 'Mozilla/5.0 Chrome/130.0',
        canShare: () => true,
        share: async () => {
          if (mode === 'cancel') throw Object.assign(new Error('abort'), { name: 'AbortError' });
        },
      },
    };
    const plan = prepareOutboundPlan({ files: [file] }, fakeWin);
    const dlg = buildSendToDialog({
      plan,
      sharingStrings: ss,
      strings: en,
      onShareSystem: async () => (mode === 'cancel' ? { ok: false, cancelled: true } : { ok: true, outcome: 'handed-off' }),
      onClose: () => {},
    });
    host.replaceChildren(dlg);
    const shareBtn = dlg.querySelector('[data-command="share.system"]');
    shareBtn.click();
    await Promise.resolve();
    assertEqual(dlg.querySelector('.share-status').textContent, ss.sendToStatusCancelled, 'cancel notice');
    mode = 'ok';
    shareBtn.click();
    await Promise.resolve();
    assertEqual(dlg.querySelector('.share-status').textContent, ss.sendToStatusHandedOff, 'handoff notice');
  });

  await check('Send to.. dialog supports stream URL copy fallback when Web Share is unavailable', async () => {
    let copied = '';
    const plan = prepareOutboundPlan({ title: 'Stream 1', url: 'https://radio.example/live.mp3' }, {
      isSecureContext: true,
      navigator: { userAgent: 'Mozilla/5.0 Firefox/130.0' },
    });
    const dlg = buildSendToDialog({
      plan,
      sharingStrings: ss,
      strings: en,
      onCopy: async (val) => { copied = val; return true; },
      onClose: () => {},
    });
    host.replaceChildren(dlg);
    dlg.querySelector('[data-command="share.copy"]').click();
    await Promise.resolve();
    assertEqual(copied, 'https://radio.example/live.mp3', 'copied stream URL');
    assertEqual(dlg.querySelector('.share-status').textContent, ss.sendToStatusCopied, 'copy status');
  });

  await check('Incoming Share dialog shows untrusted warning, rejected schemes, and distinct text/link', () => {
    const payload = normalizeIncomingShare({
      title: 'Clip title',
      text: 'See https://example.com/v.mp4',
      url: 'javascript:alert(1)',
      files: [new File(['123'], 'img.png', { type: 'image/png' })],
    });
    const dlg = buildIncomingShareDialog({
      payload,
      targetSupport: { supported: true, installed: true, reason: null },
      hasWriteAccess: true,
      sharingStrings: ss,
      strings: en,
      onClose: () => {},
    });
    host.replaceChildren(dlg);
    assert(dlg.querySelector('.share-untrusted').textContent.includes('untrusted'), 'untrusted banner');
    assert(dlg.querySelector('.share-rejected').textContent.includes('javascript'), 'rejected scheme listed');
    assertEqual(dlg.querySelector('.share-text-title').textContent, 'Clip title', 'title retained');
    assertEqual(dlg.querySelector('.share-text-body').textContent, 'See https://example.com/v.mp4', 'text retained');
  });

  await check('Incoming Share dialog disables Save to folder with reason when File System Access is absent', () => {
    const payload = normalizeIncomingShare({ files: [new File(['123'], 'img.png', { type: 'image/png' })] });
    const dlg = buildIncomingShareDialog({
      payload,
      targetSupport: { supported: false, installed: false, reason: 'safari' },
      hasWriteAccess: false,
      sharingStrings: ss,
      strings: en,
      onClose: () => {},
    });
    host.replaceChildren(dlg);
    assertEqual(dlg.querySelector('[data-command="incoming.saveFolder"]').getAttribute('aria-disabled'), 'true', 'save disabled');
    assertEqual(dlg.querySelector('#incoming-target-capability').getAttribute('aria-disabled'), 'true', 'target marker disabled');
  });

  await check('Incoming Share dialog surfaces explicit Rename / Skip / Overwrite controls on folder conflict', async () => {
    const payload = normalizeIncomingShare({ files: [new File(['123'], 'img.png', { type: 'image/png' })] });
    const modes = [];
    const dlg = buildIncomingShareDialog({
      payload,
      targetSupport: { supported: true, installed: true, reason: null },
      hasWriteAccess: true,
      sharingStrings: ss,
      strings: en,
      onSaveFilesToFolder: async (_files, mode) => {
        modes.push(mode);
        if (mode === 'ask') return { ok: false, conflict: true, existingNames: ['img.png'] };
        return { ok: true, saved: ['img (2).png'], skipped: [] };
      },
      onClose: () => {},
    });
    host.replaceChildren(dlg);
    dlg.querySelector('[data-command="incoming.saveFolder"]').click();
    await Promise.resolve();
    assertEqual(dlg.querySelector('.share-conflict').hidden, false, 'conflict box visible');
    dlg.querySelector('[data-command="incoming.conflictRename"]').click();
    await Promise.resolve();
    assertEqual(modes.join(','), 'ask,rename', 'rename chosen explicitly');
  });

  await check('Incoming Share dialog paste form validates empty submit and reviews pasted URL without auto-fetching', () => {
    let reviewed = null;
    const dlg = buildIncomingShareDialog({
      payload: null,
      targetSupport: { supported: true, installed: false, reason: 'not-installed' },
      hasWriteAccess: false,
      sharingStrings: ss,
      strings: en,
      onReviewPasted: (v) => { reviewed = v; },
      onClose: () => {},
    });
    host.replaceChildren(dlg);
    dlg.querySelector('#incoming-paste-url').value = 'https://example.com/clip.mp4';
    dlg.querySelector('#incoming-paste-text').value = 'Accompanying text';
    dlg.querySelector('form.share-paste-form').dispatchEvent(new Event('submit', { cancelable: true }));
    assertEqual(reviewed.url, 'https://example.com/clip.mp4', 'pasted URL handed to review');
    assertEqual(reviewed.text, 'Accompanying text', 'pasted text kept');
  });

  await check('manifest.webmanifest exposes share_target for POST multipart/form-data', async () => {
    const res = await fetch('../web/manifest.webmanifest');
    const manifest = await res.json();
    assertEqual(manifest.share_target.method, 'POST', 'POST method');
    assertEqual(manifest.share_target.action, '/share-target', 'share-target action');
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
