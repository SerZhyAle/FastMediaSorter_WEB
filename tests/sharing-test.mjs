import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

import { shareTargetSupport } from '../web/data/browser-facts.js';
import { consumeInboxShare, parseIncomingShareLocation, SHARE_INBOX_CACHE, SHARE_INBOX_PREFIX } from '../web/data/share-target.js';
import { canSharePayload, invokeWebShare, probeWebShareSupport, saveFilesToDirectory } from '../web/data/web-share.js';
import { helpEntries } from '../web/app/help.js';
import { missingHelpTexts } from '../web/app/help-text.js';
import {
  describeShareTargetCapability,
  MANIFEST_SHARE_ACCEPT,
  normalizeIncomingShare,
  prepareOutboundPlan,
  SHARE_LIMITS,
} from '../web/app/sharing.js';
import { getSharingStrings, missingSharingKeys } from '../web/app/sharing-strings.js';
import { localeCodes } from '../web/app/strings.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
}

function makeFile(name, content = 'abc', type = 'image/jpeg') {
  return new File([content], name, { type });
}

await test('SYSTEM-SHARING rule 3 & 5: manifest share_target matches declared MANIFEST_SHARE_ACCEPT', async () => {
  const manifest = JSON.parse(await fs.readFile(path.resolve('web/manifest.webmanifest'), 'utf8'));
  assert.ok(manifest.share_target, 'share_target present');
  assert.equal(manifest.share_target.action, '/share-target');
  assert.equal(manifest.share_target.method, 'POST');
  assert.equal(manifest.share_target.enctype, 'multipart/form-data');
  assert.equal(manifest.share_target.params.title, 'title');
  assert.equal(manifest.share_target.params.text, 'text');
  assert.equal(manifest.share_target.params.url, 'url');
  assert.equal(manifest.share_target.params.files[0].name, 'media');
  assert.deepEqual(manifest.share_target.params.files[0].accept, [...MANIFEST_SHARE_ACCEPT]);
});

await test('SYSTEM-SHARING & cached-copy invariants: sw.js preserves all cached-copy guards and handles POST /share-target', async () => {
  const sw = await fs.readFile(path.resolve('web/sw.js'), 'utf8');
  const count = (needle) => sw.split(needle).length - 1;
  assert.equal(count("'__FMS_BUILD__'"), 1);
  assert.equal(count('__FMS_ASSETS__'), 1);
  assert.equal(count('skipWaiting'), 1);
  assert.equal(count('clients.claim'), 0);
  assert.ok(sw.includes('if (!kept.has(path)) return;'));
  assert.ok(sw.includes("cache: 'reload'") && !sw.includes('addAll'));
  assert.equal(/indexedDB|localStorage|Authorization|credentials/.test(sw), false, 'no forbidden tokens in sw.js');
  assert.ok(sw.includes('fms-share-inbox-v1'));
  assert.ok(sw.includes("request.method === 'POST'"));
  assert.ok(sw.includes('share-target'));
});

await test('SYSTEM-SHARING rules 1 & 2 (F121): outbound plans, mixed payload disclosure, cancel vs handoff, and engine fallbacks', async () => {
  const jpg = makeFile('photo.jpg', 'img1', 'image/jpeg');
  const png = makeFile('clip.png', 'img2', 'image/png');
  const mp4 = makeFile('video.mp4', 'vid', 'video/mp4');

  const geckoDesktopWin = {
    isSecureContext: true,
    print: () => {},
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:130.0) Gecko/20100101 Firefox/130.0' },
  };
  const geckoSupport = probeWebShareSupport(geckoDesktopWin);
  assert.equal(geckoSupport.reason, 'firefox-desktop');
  const singlePlan = prepareOutboundPlan({ files: [jpg] }, geckoDesktopWin);
  assert.equal(singlePlan.kind, 'single-file');
  assert.equal(singlePlan.webShare.available, false);
  assert.equal(singlePlan.webShare.reason, 'firefox-desktop');
  assert.equal(singlePlan.download.mode, 'single');
  assert.equal(singlePlan.print.available, true);

  const multiPlan = prepareOutboundPlan({ files: [jpg, png], remoteUrls: [{ name: 'stream', url: 'https://example.com/a.mp4' }] }, geckoDesktopWin);
  assert.equal(multiPlan.kind, 'multi-file');
  assert.equal(multiPlan.mixed, true);
  assert.deepEqual(multiPlan.skippedNames, ['https://example.com/a.mp4'] .map(() => 'stream'));
  assert.equal(multiPlan.download.mode, 'zip');
  assert.equal(multiPlan.print.available, false);
  assert.equal(multiPlan.print.reason, 'multiple-files');

  const videoPlan = prepareOutboundPlan({ files: [mp4] }, geckoDesktopWin);
  assert.equal(videoPlan.print.available, false);
  assert.equal(videoPlan.print.reason, 'unprintable-type');

  const streamWin = {
    isSecureContext: true,
    navigator: {
      userAgent: 'Mozilla/5.0 Chrome/130.0.0.0',
      canShare: (p) => Boolean(p?.url || p?.text || (p?.files && p.files.length <= 2)),
      share: async (p) => {
        if (p.url === 'https://cancel.example/') throw Object.assign(new Error('abort'), { name: 'AbortError' });
        if (p.url === 'https://reject.example/') throw Object.assign(new Error('bad'), { name: 'NotAllowedError' });
      },
    },
  };
  const streamPlan = prepareOutboundPlan({ title: 'Radio', url: 'https://radio.example/live.mp3' }, streamWin);
  assert.equal(streamPlan.kind, 'url');
  assert.equal(streamPlan.webShare.available, true);
  assert.equal(streamPlan.copy.available, true);
  assert.equal(streamPlan.download.available, false);

  const handedOff = await invokeWebShare({ title: 'Radio', url: 'https://radio.example/live.mp3' }, streamWin);
  assert.deepEqual(handedOff, { ok: true, outcome: 'handed-off' });
  const cancelled = await invokeWebShare({ url: 'https://cancel.example/' }, streamWin);
  assert.deepEqual(cancelled, { ok: false, outcome: 'cancelled', cancelled: true });
  const rejected = await invokeWebShare({ url: 'https://reject.example/' }, streamWin);
  assert.deepEqual(rejected, { ok: false, outcome: 'rejected', reason: 'NotAllowedError' });

  const firefoxAndroidWin = {
    isSecureContext: true,
    navigator: {
      userAgent: 'Mozilla/5.0 (Android 14; Mobile; rv:130.0) Gecko/130.0 Firefox/130.0',
      share: async () => {},
      canShare: (p) => !(p?.files && p.files.length > 0),
    },
  };
  assert.equal(canSharePayload({ files: [jpg] }, firefoxAndroidWin).allowed, false);
  const ffAndroidPlan = prepareOutboundPlan({ files: [jpg] }, firefoxAndroidWin);
  assert.equal(ffAndroidPlan.webShare.available, false);
  assert.equal(ffAndroidPlan.webShare.reason, 'firefox-android-no-files');
});

await test('SYSTEM-SHARING rule 4 (F122): untrusted inbound normalization, scheme refusal, distinct text/url, limits', () => {
  const accepted = normalizeIncomingShare({
    title: 'Shared clip',
    text: 'Watch this https://cdn.example/clip.mp4',
    url: '',
    files: [makeFile('pic.jpg', '123', 'image/jpeg')],
  });
  assert.equal(accepted.title, 'Shared clip');
  assert.equal(accepted.text, 'Watch this https://cdn.example/clip.mp4');
  assert.equal(accepted.link.url, 'https://cdn.example/clip.mp4');
  assert.equal(accepted.files.length, 1);
  assert.equal(accepted.rejected.length, 0);

  const badInputs = normalizeIncomingShare({
    title: 'Danger',
    text: 'Check note',
    url: 'javascript:alert(1)',
    files: [
      makeFile('../evil.jpg', 'bad', 'image/jpeg'),
      makeFile('tool.exe', 'bin', 'application/octet-stream'),
    ],
  });
  assert.equal(badInputs.link, null);
  assert.equal(badInputs.text, 'Check note');
  assert.equal(badInputs.files.length, 0);
  assert.equal(badInputs.rejected.length, 3);
  assert.equal(badInputs.rejected[0].reason, 'unsupported-scheme');
  assert.equal(badInputs.rejected[1].reason, 'invalid-name');
  assert.equal(badInputs.rejected[2].reason, 'unsupported-type');

  const nativeProtocol = normalizeIncomingShare({ url: 'rtsp://cam.example/live' });
  assert.equal(nativeProtocol.link, null);
  assert.equal(nativeProtocol.rejected[0].reason, 'native-protocol');

  const tooLongUrl = normalizeIncomingShare({ url: `https://example.com/${'a'.repeat(SHARE_LIMITS.maxUrlChars + 10)}` });
  assert.equal(tooLongUrl.rejected[0].reason, 'oversized');

  const manyFiles = Array.from({ length: SHARE_LIMITS.maxFiles + 2 }, (_, i) => makeFile(`f${i}.jpg`, 'x', 'image/jpeg'));
  const countLimited = normalizeIncomingShare({ files: manyFiles });
  assert.equal(countLimited.files.length, SHARE_LIMITS.maxFiles);
  assert.equal(countLimited.rejected.length, 2);
  assert.equal(countLimited.rejected[0].reason, 'too-many-files');
});

await test('SYSTEM-SHARING rule 3 (F122): BCD 8.1.11 shareTargetSupport and install hint gating', () => {
  const chromeTab = {
    isSecureContext: true,
    matchMedia: () => ({ matches: false }),
    navigator: { userAgent: 'Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36' },
  };
  const chromePwa = {
    isSecureContext: true,
    matchMedia: () => ({ matches: true }),
    navigator: { userAgent: 'Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36' },
  };
  const safari = {
    isSecureContext: true,
    matchMedia: () => ({ matches: false }),
    navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15' },
  };
  const firefox = {
    isSecureContext: true,
    matchMedia: () => ({ matches: false }),
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:130.0) Gecko/20100101 Firefox/130.0' },
  };

  const tabCap = describeShareTargetCapability(shareTargetSupport(chromeTab));
  assert.equal(tabCap.statusKey, 'not-installed');
  assert.equal(tabCap.showInstallHint, true);

  const pwaCap = describeShareTargetCapability(shareTargetSupport(chromePwa));
  assert.equal(pwaCap.statusKey, 'installed');
  assert.equal(pwaCap.showInstallHint, false);

  const safariCap = describeShareTargetCapability(shareTargetSupport(safari));
  assert.equal(safariCap.statusKey, 'safari');
  assert.equal(safariCap.showInstallHint, false);

  const ffCap = describeShareTargetCapability(shareTargetSupport(firefox));
  assert.equal(ffCap.statusKey, 'firefox');
  assert.equal(ffCap.showInstallHint, false);
});

await test('F122 inbox: parseIncomingShareLocation and consumeInboxShare read & clean Cache Storage', async () => {
  assert.deepEqual(parseIncomingShareLocation({ hash: '#/local?share=abc-1' }), { kind: 'inbox', id: 'abc-1' });
  assert.deepEqual(parseIncomingShareLocation({ hash: '#/local?share-error=malformed' }), { kind: 'error', reason: 'malformed' });
  assert.deepEqual(parseIncomingShareLocation({ hash: '#/local?share-url=https%3A%2F%2Fexample.com' }), {
    kind: 'query',
    title: '',
    text: '',
    url: 'https://example.com',
  });
  assert.equal(parseIncomingShareLocation({ hash: '#/local?source=k1' }), null);

  const store = new Map();
  const base = 'https://app.example';
  const id = 'item-1';
  const staleId = 'stale-0';
  store.set(`${base}${SHARE_INBOX_PREFIX}${id}/meta.json`, new Response(JSON.stringify({
    title: 'T',
    text: 'Body',
    url: 'https://example.com/a.mp4',
    files: [{ index: 0, name: 'photo.jpg', type: 'image/jpeg' }],
    rejected: [],
    receivedAt: 100000,
  })));
  store.set(`${base}${SHARE_INBOX_PREFIX}${id}/file-0`, new Response('jpegdata', { headers: { 'Content-Type': 'image/jpeg' } }));
  store.set(`${base}${SHARE_INBOX_PREFIX}${staleId}/meta.json`, new Response(JSON.stringify({ receivedAt: 1 })));

  const fakeCaches = {
    async open(name) {
      assert.equal(name, SHARE_INBOX_CACHE);
      return {
        async match(req) {
          const key = typeof req === 'string' ? `${base}${req}` : req.url;
          return store.get(key) ?? null;
        },
        async keys() {
          return [...store.keys()].map((url) => ({ url }));
        },
        async delete(req) {
          const url = typeof req === 'string' ? `${base}${req}` : req.url;
          return store.delete(url);
        },
      };
    },
  };

  const consumed = await consumeInboxShare(id, { cachesObj: fakeCaches, now: () => 2_000_000 });
  assert.equal(consumed.title, 'T');
  assert.equal(consumed.url, 'https://example.com/a.mp4');
  assert.equal(consumed.files.length, 1);
  assert.equal(consumed.files[0].name, 'photo.jpg');
  assert.equal(store.size, 0, 'both consumed and expired inbox keys deleted');
});

await test('SYSTEM-SHARING rule 4: saveFilesToDirectory prevents silent overwrite and supports rename/skip/overwrite', async () => {
  const written = new Map([['photo.jpg', 'old-bytes']]);
  const dir = {
    async getFileHandle(name, opts = {}) {
      if (!opts.create && !written.has(name)) {
        throw Object.assign(new Error('missing'), { name: 'NotFoundError' });
      }
      return {
        async createWritable() {
          let buf = '';
          return {
            async write(chunk) { buf = new TextDecoder().decode(chunk); },
            async close() { written.set(name, buf); },
            async abort() {},
          };
        },
      };
    },
    async getDirectoryHandle() {
      throw Object.assign(new Error('missing'), { name: 'NotFoundError' });
    },
  };

  const f1 = makeFile('photo.jpg', 'new-bytes', 'image/jpeg');
  const f2 = makeFile('fresh.jpg', 'fresh-bytes', 'image/jpeg');

  const askRes = await saveFilesToDirectory({ files: [f1, f2], directory: dir, conflictMode: 'ask' });
  assert.equal(askRes.ok, false);
  assert.equal(askRes.conflict, true);
  assert.deepEqual(askRes.existingNames, ['photo.jpg']);
  assert.equal(written.get('photo.jpg'), 'old-bytes');
  assert.equal(written.has('fresh.jpg'), false);

  const renameRes = await saveFilesToDirectory({ files: [f1], directory: dir, conflictMode: 'rename' });
  assert.equal(renameRes.ok, true);
  assert.deepEqual(renameRes.saved, ['photo (2).jpg']);
  assert.equal(written.get('photo.jpg'), 'old-bytes');
  assert.equal(written.get('photo (2).jpg'), 'new-bytes');

  const skipRes = await saveFilesToDirectory({ files: [f1, f2], directory: dir, conflictMode: 'skip' });
  assert.equal(skipRes.ok, true);
  assert.deepEqual(skipRes.skipped, ['photo.jpg']);
  assert.deepEqual(skipRes.saved, ['fresh.jpg']);

  const overwriteRes = await saveFilesToDirectory({ files: [f1], directory: dir, conflictMode: 'overwrite' });
  assert.equal(overwriteRes.ok, true);
  assert.deepEqual(overwriteRes.saved, ['photo.jpg']);
  assert.equal(written.get('photo.jpg'), 'new-bytes');
});

await test('Locales and help coverage include F121/F122 entries across EN/RU/UK', () => {
  assert.deepEqual(missingSharingKeys(), []);
  assert.equal(getSharingStrings('ru').sendToAction, 'Отправить..');
  assert.equal(getSharingStrings('uk').receiveSharedAction, 'Прийняти спільне..');
  const ids = helpEntries.map((e) => e.id);
  assert.ok(ids.includes('local.receiveShared'));
  assert.ok(ids.includes('viewer.sendTo'));
  assert.deepEqual(missingHelpTexts(ids, localeCodes), []);
});

console.log(`SHARING: PASS (${passed} checks)`);
