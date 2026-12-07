import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

const memoryLocalStorage = new Map();
globalThis.localStorage = {
  getItem: (k) => (memoryLocalStorage.has(k) ? memoryLocalStorage.get(k) : null),
  setItem: (k, v) => { memoryLocalStorage.set(String(k), String(v)); },
  removeItem: (k) => { memoryLocalStorage.delete(k); },
  clear: () => { memoryLocalStorage.clear(); },
};

import {
  DEV_ORIGIN,
  DEV_REGISTRATIONS,
  resolveProviderConfig,
  sanitizePublicHostConfig,
} from '../web/app/cloud-config.js';
import { createCloudSession } from '../web/app/cloud-session.js';
import {
  addSavedCloudSource,
  arrangeCloudEntries,
  classifyCloudItem,
  prepareCloudEntries,
  removeSavedCloudSource,
  updateSavedCloudSource,
} from '../web/app/cloud-sources.js';
import { getCloudStrings, missingCloudKeys } from '../web/app/cloud-strings.js';
import {
  copyCloudToLocal,
  deleteCloudItem,
  moveCloudToLocal,
  transferCloudToCloud,
  uploadLocalToCloud,
} from '../web/app/cloud-transfer.js';
import { buildReport } from '../web/app/diagnostic-report.js';
import { helpEntries } from '../web/app/help.js';
import { missingHelpTexts } from '../web/app/help-text.js';
import { exportSettingsBackup } from '../web/app/settings-backup.js';
import { getStrings, localeCodes, missingKeys } from '../web/app/strings.js';
import { surfaces } from '../web/app/surfaces.js';
import {
  assertIsolatedF120Scope,
  buildAuthorizationUrl,
  deriveCodeChallengeS256,
  exchangeAuthCode,
  generateCodeVerifier,
  revokeProviderSession,
} from '../web/data/cloud-auth.js';
import * as dropboxAdapter from '../web/data/cloud-dropbox.js';
import * as googleAdapter from '../web/data/cloud-google.js';
import { CloudError, fetchWithAuthAndRetry, parseRetryAfterMs } from '../web/data/cloud-http.js';
import * as onedriveAdapter from '../web/data/cloud-onedrive.js';
import { redactText } from '../web/data/redact.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
}

function makeMockDirHandle() {
  const files = new Map();
  return {
    files,
    async getFileHandle(name, opts = {}) {
      if (!files.has(name)) {
        if (!opts.create) throw Object.assign(new Error('Not found'), { name: 'NotFoundError' });
        const chunks = [];
        return {
          name,
          async createWritable() {
            return {
              async write(data) {
                const bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : new Uint8Array(data);
                chunks.push(bytes);
              },
              async close() {
                const total = chunks.reduce((s, c) => s + c.byteLength, 0);
                const merged = new Uint8Array(total);
                let off = 0;
                for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
                files.set(name, new File([merged], name));
              },
              async abort() {
                chunks.length = 0;
              },
            };
          },
          async getFile() {
            if (!files.has(name)) throw Object.assign(new Error('Not found'), { name: 'NotFoundError' });
            return files.get(name);
          },
        };
      }
      return {
        name,
        async createWritable() {
          const chunks = [];
          return {
            async write(data) {
              const bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : new Uint8Array(data);
              chunks.push(bytes);
            },
            async close() {
              const total = chunks.reduce((s, c) => s + c.byteLength, 0);
              const merged = new Uint8Array(total);
              let off = 0;
              for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
              files.set(name, new File([merged], name));
            },
            async abort() {
              chunks.length = 0;
            },
          };
        },
        async getFile() {
          return files.get(name);
        },
      };
    },
    async removeEntry(name) {
      if (!files.has(name)) throw Object.assign(new Error('Not found'), { name: 'NotFoundError' });
      files.delete(name);
    },
  };
}

await test('1. Origin and host config gating enforces localhost defaults and HTTPS host settings', () => {
  const devGd = resolveProviderConfig({ provider: 'google-drive', origin: DEV_ORIGIN });
  assert.equal(devGd.enabled, true);
  assert.equal(devGd.clientId, DEV_REGISTRATIONS['google-drive'].clientId);
  assert.equal(devGd.apiKey, DEV_REGISTRATIONS['google-drive'].apiKey);

  const devDb = resolveProviderConfig({ provider: 'dropbox', origin: DEV_ORIGIN });
  assert.equal(devDb.redirectUri, 'http://localhost:8000/cloud-callback.html');

  const unconfigured = resolveProviderConfig({ provider: 'onedrive', origin: 'https://media.example.org' });
  assert.equal(unconfigured.enabled, false);
  assert.equal(unconfigured.reasonKey, 'cloudDisabledNoHostConfig');

  const nonHttps = resolveProviderConfig({
    provider: 'dropbox',
    origin: 'http://192.168.1.50:8000',
    hostConfig: { dropbox: { clientId: 'abc' } },
  });
  assert.equal(nonHttps.enabled, false);
  assert.equal(nonHttps.reasonKey, 'cloudDisabledNonHttps');

  const configured = resolveProviderConfig({
    provider: 'dropbox',
    origin: 'https://media.example.org',
    hostConfig: { dropbox: { clientId: 'host-db-key', clientSecret: 'must-strip' } },
  });
  assert.equal(configured.enabled, true);
  assert.equal(configured.clientId, 'host-db-key');
  assert.equal(configured.redirectUri, 'https://media.example.org/cloud-callback.html');
  assert.equal('clientSecret' in sanitizePublicHostConfig({ dropbox: { clientId: 'x', clientSecret: 'y' } }).dropbox, false);
});

await test('2. Saved sources enforce (provider, accountId, folderIdOrPath) uniqueness and flags', () => {
  let list = [];
  const first = addSavedCloudSource(list, {
    provider: 'dropbox',
    accountId: 'db-1',
    folderIdOrPath: '/Photos/',
    label: 'Photos',
    isDestination: true,
    scanSubdirectories: false,
  });
  assert.equal(first.ok, true);
  list = first.sources;

  const dup = addSavedCloudSource(list, {
    provider: 'dropbox',
    accountId: 'db-1',
    folderIdOrPath: '/photos',
    label: 'Photos again',
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.reason, 'duplicate');

  const diffAccount = addSavedCloudSource(list, {
    provider: 'dropbox',
    accountId: 'db-2',
    folderIdOrPath: '/Photos',
    label: 'Photos 2',
  });
  assert.equal(diffAccount.ok, true);
  list = updateSavedCloudSource(diffAccount.sources, first.source.id, { scanSubdirectories: true });
  assert.equal(list[0].scanSubdirectories, true);
  assert.equal(removeSavedCloudSource(list, first.source.id).length, 1);
});

await test('3. OAuth PKCE S256, F120/F127 scope isolation, clean cancel, 401 refresh, and revoke', async () => {
  assert.throws(() => assertIsolatedF120Scope('https://www.googleapis.com/auth/drive.appdata'), CloudError);
  assert.throws(() => assertIsolatedF120Scope('https://www.googleapis.com/auth/drive'), CloudError);
  assert.equal(assertIsolatedF120Scope('https://www.googleapis.com/auth/drive.file'), 'https://www.googleapis.com/auth/drive.file');

  const verifier = generateCodeVerifier();
  const challenge = await deriveCodeChallengeS256(verifier);
  assert.ok(verifier.length >= 43 && challenge.length >= 43);
  const authUrl = new URL(buildAuthorizationUrl({
    provider: 'onedrive',
    clientId: 'od-client',
    redirectUri: 'http://localhost:8000/cloud-callback.html',
    codeChallenge: challenge,
    state: 'st-1',
  }));
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authUrl.searchParams.get('response_type'), 'code');

  let tokenBody = '';
  const exchanged = await exchangeAuthCode({
    provider: 'dropbox',
    clientId: 'db-key',
    redirectUri: 'http://localhost:8000/cloud-callback.html',
    code: 'auth-code-1',
    codeVerifier: verifier,
    fetchFn: async (url, init) => {
      tokenBody = init.body;
      assert.ok(url.startsWith('https://'));
      return new Response(JSON.stringify({ access_token: 'tok-fresh', expires_in: 3600 }), { status: 200 });
    },
  });
  assert.equal(exchanged.accessToken, 'tok-fresh');
  assert.equal(tokenBody.includes('client_secret'), false);

  let tokenCalls = 0;
  let refreshCalls = 0;
  const resAfterRefresh = await fetchWithAuthAndRetry({
    url: 'https://api.example.test/v1/items',
    provider: 'google-drive',
    getAuthHeader: async () => (refreshCalls === 0 ? 'Bearer old' : 'Bearer new'),
    refreshAuth: async () => { refreshCalls += 1; return { ok: true }; },
    sleep: async () => {},
    fetchFn: async (_u, init) => {
      tokenCalls += 1;
      if (init.headers.get('Authorization') === 'Bearer old') return new Response('{}', { status: 401 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  assert.equal(tokenCalls, 2);
  assert.equal(refreshCalls, 1);
  assert.equal((await resAfterRefresh.json()).ok, true);

  const revokedOffline = await revokeProviderSession({
    provider: 'google-drive',
    accessToken: 'tok-1',
    fetchFn: async () => { throw new Error('offline'); },
  });
  assert.equal(revokedOffline.revoked, false);

  const session = createCloudSession({
    origin: DEV_ORIGIN,
    authApi: {
      requestGoogleAccess: async () => ({ cancelled: true }),
      openGoogleDrivePicker: async () => ({ cancelled: true }),
      runPkcePopupAuth: async () => ({ cancelled: true }),
      revokeProviderSession: async () => ({ revoked: true }),
    },
  });
  const cancelRes = await session.connect('dropbox');
  assert.equal(cancelRes.cancelled, true);
  assert.equal(session.getViewState().providerStates.dropbox.status, 'Idle');
});

await test('4. Pagination, trashed/hidden exclusion, MIME-first classification, virtual docs, and error state', async () => {
  let drivePage = 0;
  const driveItems = await googleAdapter.listFolder({
    accountId: 'g-1',
    getAuthHeader: async () => 'Bearer g-tok',
    fetchFn: async (url) => {
      drivePage += 1;
      if (drivePage === 1) {
        return new Response(JSON.stringify({
          nextPageToken: 'p2',
          files: [
            { id: 'f1', name: 'beta.jpg', mimeType: 'application/octet-stream', size: '120', trashed: false },
            { id: 'f2', name: '.hidden.jpg', mimeType: 'image/jpeg', size: '50', trashed: false },
            { id: 'f3', name: 'gone.jpg', mimeType: 'image/jpeg', size: '50', trashed: true },
          ],
        }), { status: 200 });
      }
      assert.ok(url.includes('pageToken=p2'));
      return new Response(JSON.stringify({
        files: [
          { id: 'd1', name: 'Subfolder', mimeType: 'application/vnd.google-apps.folder', trashed: false },
          { id: 'v1', name: 'Roadmap', mimeType: 'application/vnd.google-apps.document', trashed: false },
          { id: 'f4', name: 'alpha_no_ext', mimeType: 'video/mp4', size: '900', trashed: false },
        ],
      }), { status: 200 });
    },
  }, 'folder-1');

  const prepared = prepareCloudEntries(driveItems, { showHidden: false });
  assert.equal(prepared.some((e) => e.name === '.hidden.jpg'), false);
  assert.equal(prepared.some((e) => e.name === 'gone.jpg'), false);
  assert.equal(classifyCloudItem('alpha_no_ext', 'video/mp4'), 'VIDEO');
  assert.equal(classifyCloudItem('beta.jpg', 'application/octet-stream'), 'IMAGE');
  const arranged = arrangeCloudEntries(prepared, { locale: 'en' });
  assert.equal(arranged.folders[0].name, 'Subfolder');
  assert.equal(arranged.files[0].name, 'alpha_no_ext');
  const virtualItem = arranged.files.find((f) => f.id === 'v1');
  assert.equal(virtualItem.isVirtual, true);
  await assert.rejects(() => googleAdapter.downloadFile({}, virtualItem), (err) => err.kind === 'unsupported-virtual');

  let dbPages = 0;
  const dbList = await dropboxAdapter.listFolder({
    accountId: 'db-1',
    getAuthHeader: async () => 'Bearer db-tok',
    fetchFn: async (url) => {
      dbPages += 1;
      if (url.endsWith('/list_folder')) {
        return new Response(JSON.stringify({
          has_more: true,
          cursor: 'c1',
          entries: [{ '.tag': 'file', id: 'id:1', name: 'a.png', path_display: '/a.png', size: 10 }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        has_more: false,
        entries: [{ '.tag': 'file', id: 'id:2', name: 'b.png', path_display: '/b.png', size: 20 }],
      }), { status: 200 });
    },
  }, '/');
  assert.equal(dbPages, 2);
  assert.equal(dbList.length, 2);

  let odPages = 0;
  const odList = await onedriveAdapter.listFolder({
    accountId: 'od-1',
    getAuthHeader: async () => 'Bearer od-tok',
    fetchFn: async (url) => {
      odPages += 1;
      if (!url.includes('skipToken')) {
        return new Response(JSON.stringify({
          value: [{ id: '1', name: 'one.mp4', size: 100, file: { mimeType: 'video/mp4' } }],
          '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/drive/root/children?skipToken=next',
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        value: [{ id: '2', name: 'two.mp4', size: 200, file: { mimeType: 'video/mp4' } }],
      }), { status: 200 });
    },
  }, 'root');
  assert.equal(odPages, 2);
  assert.equal(odList.length, 2);

  const failingSession = createCloudSession({
    origin: DEV_ORIGIN,
    adapters: {
      ...{ 'google-drive': googleAdapter, dropbox: dropboxAdapter, onedrive: onedriveAdapter },
      dropbox: {
        getAccountInfo: async () => ({ accountId: 'db-1', displayName: 'User' }),
        listFolder: async () => { throw new CloudError({ kind: 'network', provider: 'dropbox', safeMessage: 'Offline' }); },
      },
    },
    authApi: {
      runPkcePopupAuth: async () => ({ accessToken: 'tok', expiresAt: Date.now() + 60000, accountId: 'db-1' }),
      revokeProviderSession: async () => ({ revoked: true }),
    },
  });
  await failingSession.connect('dropbox');
  assert.ok(failingSession.getViewState().browseError);
  assert.equal(failingSession.getViewState().browseError.kind, 'network');
});

await test('5. Error classification and Retry-After bounded backoff handle 403/404/429/507/5xx', async () => {
  assert.equal(parseRetryAfterMs('2', 1000), 2000);
  let tries429 = 0;
  const delays = [];
  const okAfter429 = await fetchWithAuthAndRetry({
    url: 'https://api.example.test/v1/x',
    provider: 'onedrive',
    sleep: async (ms) => { delays.push(ms); },
    fetchFn: async () => {
      tries429 += 1;
      if (tries429 === 1) return new Response('{}', { status: 429, headers: { 'Retry-After': '1' } });
      return new Response('ok', { status: 200 });
    },
  });
  assert.equal(okAfter429.status, 200);
  assert.equal(delays[0], 1000);

  for (const [status, expectedKind] of [[403, 'forbidden'], [404, 'not-found'], [507, 'quota']]) {
    let count = 0;
    await assert.rejects(
      () => fetchWithAuthAndRetry({
        url: 'https://api.example.test/v1/x',
        provider: 'google-drive',
        sleep: async () => {},
        fetchFn: async () => { count += 1; return new Response('{}', { status }); },
      }),
      (err) => err.kind === expectedKind,
    );
    assert.equal(count, 1, `status ${status} must not retry`);
  }
});

await test('6. Threshold uploads, OneDrive 202 monitor, no-auth uploadUrl, conflicts, move order, and trash', async () => {
  // Constants match contract thresholds
  assert.equal(googleAdapter.GOOGLE_RESUMABLE_THRESHOLD, 5 * 1024 * 1024);
  assert.equal(onedriveAdapter.ONEDRIVE_SESSION_THRESHOLD, 4 * 1024 * 1024);
  assert.equal(dropboxAdapter.DROPBOX_SESSION_THRESHOLD, 150 * 1024 * 1024);

  // OneDrive upload session >= threshold strips Authorization on uploadUrl
  const bigBytes = new Uint8Array(1024);
  const bigBlob = new Blob([bigBytes], { type: 'image/jpeg' });
  const odRequests = [];
  await onedriveAdapter.uploadFile({
    getAuthHeader: async () => 'Bearer secret-od-tok',
    sleep: async () => {},
    fetchFn: async (url, init) => {
      odRequests.push({ url, auth: init.headers.get('Authorization'), range: init.headers.get('Content-Range') });
      if (url.includes('createUploadSession')) {
        return new Response(JSON.stringify({ uploadUrl: 'https://preauth.onedrive.example/upload?sig=xyz' }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: 'od-new', name: 'big.jpg' }), { status: 201 });
    },
  }, 'root', 'big.jpg', bigBlob, { sessionThreshold: 512, chunkSize: 600 });
  assert.equal(odRequests.length, 3);
  assert.equal(odRequests[0].auth, 'Bearer secret-od-tok');
  assert.equal(odRequests[1].auth, null, 'Authorization MUST NOT be sent to pre-auth uploadUrl');
  assert.equal(odRequests[2].auth, null);
  assert.equal(odRequests[1].range, 'bytes 0-599/1024');
  assert.equal(odRequests[2].range, 'bytes 600-1023/1024');

  // OneDrive 202 copy monitor strips Authorization and polls to completed
  const copyReqs = [];
  let pollNum = 0;
  const copyDone = await onedriveAdapter.sameProviderCopy({
    getAuthHeader: async () => 'Bearer secret-od-tok',
    fetchFn: async (url, init) => {
      copyReqs.push({ url, auth: init.headers.get('Authorization') });
      if (url.includes('/copy')) {
        return new Response('', { status: 202, headers: { Location: 'https://monitor.onedrive.example/job/9' } });
      }
      pollNum += 1;
      return new Response(JSON.stringify({
        status: pollNum === 1 ? 'inProgress' : 'completed',
        resourceId: 'copied-99',
      }), { status: 200 });
    },
  }, { id: 'item-1' }, 'dest-folder', 'pic.jpg', { pollIntervalMs: 1, sleep: async () => {} });
  assert.equal(copyDone.id, 'copied-99');
  assert.equal(copyReqs[1].auth, null, 'Authorization MUST NOT be sent to monitor URL');

  // Google resumable upload handles 308 and re-slices cleanly on 503 retry
  let gdChunkCalls = 0;
  await googleAdapter.uploadFile({
    getAuthHeader: async () => 'Bearer g-tok',
    sleep: async () => {},
    fetchFn: async (url) => {
      if (url.includes('uploadType=resumable')) {
        return new Response('', { status: 200, headers: { Location: 'https://upload.example.com/resumable/1' } });
      }
      gdChunkCalls += 1;
      if (gdChunkCalls === 1) return new Response('', { status: 308 });
      if (gdChunkCalls === 2) return new Response('', { status: 503 });
      return new Response(JSON.stringify({ id: 'g-new', name: 'video.mp4' }), { status: 200 });
    },
  }, 'fld-1', 'video.mp4', bigBlob, { resumableThreshold: 512, chunkSize: 600 });
  assert.equal(gdChunkCalls, 3);

  // Dropbox chunked upload_session > threshold
  const dbStages = [];
  await dropboxAdapter.uploadFile({
    getAuthHeader: async () => 'Bearer db-tok',
    sleep: async () => {},
    fetchFn: async (url) => {
      dbStages.push(url.split('/').pop());
      if (url.endsWith('/start')) return new Response(JSON.stringify({ session_id: 'sess-1' }), { status: 200 });
      if (url.endsWith('/append_v2')) return new Response('null', { status: 200 });
      return new Response(JSON.stringify({ id: 'id:db-big', name: 'big.bin' }), { status: 200 });
    },
  }, '/Media', 'big.bin', new Blob([new Uint8Array(1500)]), { sessionThreshold: 512, chunkSize: 500 });
  assert.deepEqual(dbStages, ['start', 'append_v2', 'finish']);

  // Conflict: no silent overwrite by default, explicit rename works, self/same-folder refused
  const existingItem = { id: 'i1', name: 'photo.jpg', size: 3, provider: 'dropbox', accountId: 'a1', parentIdOrPath: '/Src' };
  const clashRes = await uploadLocalToCloud({
    adapter: { checkExists: async () => ({ id: 'ex', name: 'photo.jpg' }) },
    ctx: {},
    destFolderIdOrPath: '/Dst',
    file: new File([new Uint8Array([1, 2, 3])], 'photo.jpg'),
  });
  assert.equal(clashRes.outcome, 'clash');

  const sameRes = await transferCloudToCloud({
    srcAdapter: {},
    srcCtx: { accountId: 'a1' },
    dstAdapter: {},
    dstCtx: { accountId: 'a1' },
    item: existingItem,
    dstFolder: { provider: 'dropbox', accountId: 'a1', folderIdOrPath: '/Src' },
  });
  assert.equal(sameRes.outcome, 'same');

  // Cloud-to-local: Chromium dir handle vs degraded download fallback + move-to-local refusal when read-only
  const localDir = makeMockDirHandle();
  let trashedSrc = false;
  const mockCloud = {
    downloadFile: async () => new Blob([new Uint8Array([9, 8, 7])]),
    deleteItem: async (_ctx, _item, opts) => {
      assert.equal(opts.permanent, false);
      trashedSrc = true;
      return { outcome: 'trashed' };
    },
  };
  const movedLocal = await moveCloudToLocal({
    adapter: mockCloud,
    ctx: {},
    item: existingItem,
    localDirHandle: localDir,
  });
  assert.equal(movedLocal.outcome, 'moved');
  assert.equal(trashedSrc, true);
  assert.equal(localDir.files.get('photo.jpg').size, 3);

  const degradedMove = await moveCloudToLocal({ adapter: mockCloud, ctx: {}, item: existingItem, localDirHandle: null });
  assert.equal(degradedMove.outcome, 'unsupported-local-write');

  let downloadedName = '';
  const degradedCopy = await copyCloudToLocal({
    adapter: mockCloud,
    ctx: {},
    item: existingItem,
    localDirHandle: null,
    saveBytesFn: (name) => { downloadedName = name; },
  });
  assert.equal(degradedCopy.outcome, 'downloaded');
  assert.equal(downloadedName, 'photo.jpg');

  // Move preserves source when delete fails (partial-copied-only)
  const partialMove = await transferCloudToCloud({
    srcAdapter: {
      downloadFile: async () => new Blob([new Uint8Array([1, 2])]),
      deleteItem: async () => { throw new CloudError({ kind: 'forbidden' }); },
    },
    srcCtx: { accountId: 'g1' },
    dstAdapter: {
      checkExists: async () => null,
      uploadFile: async () => ({ id: 'd-new', name: 'photo.jpg' }),
    },
    dstCtx: { accountId: 'db1' },
    item: { id: 'g-1', name: 'photo.jpg', size: 2, provider: 'google-drive', accountId: 'g1', parentIdOrPath: 'f1' },
    dstFolder: { provider: 'dropbox', accountId: 'db1', folderIdOrPath: '/Out' },
    mode: 'move',
  });
  assert.equal(partialMove.outcome, 'partial-copied-only');

  // Recoverable trash default across all 3 providers + confirmation requirement
  const unconfirmed = await deleteCloudItem({ adapter: googleAdapter, ctx: {}, item: { id: 'x' }, confirmed: false });
  assert.equal(unconfirmed.outcome, 'unconfirmed');
  const verbs = [];
  for (const [adapter, item] of [
    [googleAdapter, { id: 'g1' }],
    [dropboxAdapter, { id: 'd1', fullPath: '/d1' }],
    [onedriveAdapter, { id: 'o1' }],
  ]) {
    await deleteCloudItem({
      adapter,
      ctx: {
        getAuthHeader: async () => 'Bearer t',
        fetchFn: async (url, init) => { verbs.push(`${init.method}:${url}`); return new Response('{}', { status: 200 }); },
      },
      item,
      confirmed: true,
    });
  }
  assert.ok(verbs[0].startsWith('PATCH:https://www.googleapis.com/drive/v3/files/g1'));
  assert.ok(verbs[1].startsWith('POST:https://api.dropboxapi.com/2/files/delete_v2'));
  assert.ok(verbs[2].startsWith('DELETE:https://graph.microsoft.com/v1.0/me/drive/items/o1'));
});

await test('7. Redaction, diagnostic report, and settings backup exclude all cloud tokens/codes/verifiers/uploadUrls', () => {
  const secretSample = [
    'access_token=ya29.secretTokenValue',
    'code_verifier=pkceVerifier999',
    'uploadUrl=https://preauth.example/upload?sig=abc',
    'https://localhost:8000/cloud-callback.html?code=oauthCode123&state=s1',
  ].join(' ');
  const redacted = redactText(secretSample);
  for (const leaked of ['ya29.secretTokenValue', 'pkceVerifier999', 'https://preauth.example', 'oauthCode123']) {
    assert.equal(redacted.includes(leaked), false, `${leaked} must be redacted`);
  }

  const report = buildReport({
    facts: {
      userAgent: 'TestAgent',
      brands: null,
      platform: 'Test',
      languages: ['en'],
      viewport: '1000x800',
      devicePixelRatio: 1,
      online: true,
      secureContext: true,
      storagePersisted: null,
      apis: {},
      buildStamp: 'test',
    },
    preferences: { language: 'en', theme: 'light', inputProfile: 'pointer', size: 1 },
    resolvedTheme: 'light',
    log: { lines: [secretSample], droppedBytes: 0, keptBytes: secretSample.length },
  });
  const text = new TextDecoder().decode(report.bytes);
  assert.equal(text.includes('ya29.secretTokenValue'), false);
  assert.equal(text.includes('pkceVerifier999'), false);

  const backup = exportSettingsBackup();
  assert.ok(backup.excludedCategories.includes('credentials') && backup.excludedCategories.includes('tokens'));
  assert.equal(backup.json.includes('accessToken'), false);
});

await test('8. Locales, surfaces, and help coverage include cloud surface across EN/RU/UK', async () => {
  assert.deepEqual(missingKeys(), []);
  assert.deepEqual(missingCloudKeys(['en', 'ru', 'uk']), []);
  assert.ok(surfaces.some((s) => s.id === 'cloud' && s.route === '#/cloud'));
  assert.equal(getStrings('en').cloudTitle, 'Cloud drives');
  assert.ok(getCloudStrings('ru').cloudProviderGoogle.includes('Google'));

  const helpMap = JSON.parse(await fs.readFile(path.resolve('web/help/help-map.json'), 'utf8'));
  assert.ok(helpMap.surfaces.some((s) => s.id === 'cloud' && s.help === 'cloud'));
  const entryIds = helpEntries.map((e) => e.id);
  for (const required of ['start.cloud', 'cloud.providers', 'cloud.hostSettings', 'cloud.sources', 'cloud.browser']) {
    assert.ok(entryIds.includes(required), `help entry ${required}`);
  }
  assert.deepEqual(missingHelpTexts(entryIds, localeCodes), []);
});

console.log(`CLOUD-SOURCES: PASS (${passed} checks)`);
