// The cached copy of FastMediaSorter for Web: the application files of one build, kept in the browser so
// the page opens without a network. The packaging step (tools/build-release-bundle.ps1) writes the build
// and the file list into the two constants below; the unpackaged tree never registers this worker.
//
// It keeps only the files its build names. An exchange request, a token or a credential never passes
// through it: those travel on the WebSocket, which no worker sees, and every other request goes straight
// to the network. A newer build installs beside the running one and waits; it takes over only when the
// page asks for it (message `activate`), so a tab that is open is never changed under the person's hands.

const build = '__FMS_BUILD__';
const assets = __FMS_ASSETS__;
const prefix = 'fms-web-';
const cacheName = `${prefix}${build}`;

const scope = self.registration.scope;
const kept = new Set(assets.map((path) => new URL(path, scope).pathname));
const entryPath = new URL('index.html', scope).pathname;
const rootPath = new URL('./', scope).pathname;
const shareInboxCache = 'fms-share-inbox-v1';
const shareTargetPath = new URL('share-target', scope).pathname;
const maxShareFiles = 50;
const maxShareTotalBytes = 256 * 1024 * 1024;
const maxShareTextChars = 16384;
const maxShareUrlChars = 4096;

function shareRedirect(query) {
  return Response.redirect(new URL(`#/local?${query}`, scope).href, 303);
}

async function handleShareTargetPost(request) {
  try {
    const formData = await request.formData();
    const rejected = [];
    const readText = (key, limit) => {
      const raw = formData.get(key);
      if (typeof raw !== 'string') return '';
      if (raw.length > limit) {
        rejected.push({ kind: key, reason: 'oversized', value: raw.slice(0, 80) });
        return raw.slice(0, limit);
      }
      return raw;
    };
    const title = readText('title', maxShareTextChars);
    const text = readText('text', maxShareTextChars);
    const url = readText('url', maxShareUrlChars);

    const rawFiles = formData.getAll('media').filter((item) => item && typeof item.arrayBuffer === 'function');
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const prefix = `/_share-inbox/${encodeURIComponent(id)}/`;
    const cache = await caches.open(shareInboxCache);
    const storedFiles = [];
    let totalBytes = 0;

    for (let i = 0; i < rawFiles.length; i += 1) {
      const file = rawFiles[i];
      const name = typeof file.name === 'string' && file.name ? file.name : `shared-${i}`;
      const size = typeof file.size === 'number' ? file.size : 0;
      if (storedFiles.length >= maxShareFiles) {
        rejected.push({ kind: 'file', name, reason: 'too-many-files' });
        continue;
      }
      if (totalBytes + size > maxShareTotalBytes) {
        rejected.push({ kind: 'file', name, reason: 'oversized' });
        continue;
      }
      totalBytes += size;
      const index = storedFiles.length;
      storedFiles.push({ index, name, type: file.type || 'application/octet-stream', size });
      await cache.put(
        new Request(`${prefix}file-${index}`),
        new Response(file, { headers: { 'Content-Type': file.type || 'application/octet-stream' } }),
      );
    }

    const meta = { title, text, url, files: storedFiles, rejected, receivedAt: Date.now() };
    await cache.put(
      new Request(`${prefix}meta.json`),
      new Response(JSON.stringify(meta), { headers: { 'Content-Type': 'application/json' } }),
    );
    return shareRedirect(`share=${encodeURIComponent(id)}`);
  } catch {
    return shareRedirect('share-error=malformed');
  }
}

// All or nothing: a build that cannot be kept in full is not installed, and the page says so. Every file is
// fetched past the browser's HTTP cache, so a host that sends validators or freshness headers can never hand
// the new build the files of the old one, and one at a time, so a server that limits connections per
// address is not asked for the whole build at once.
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    for (const path of assets) {
      const response = await fetch(new Request(path, { cache: 'reload' }));
      if (!response.ok) throw new Error(`${path} answered ${response.status}`);
      await cache.put(path, response);
    }
  })());
});

// The caches of older builds go when this one takes over, and not before: until then the running page
// still reads its own.
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((names) => Promise.all(
    names.filter((name) => name.startsWith(prefix) && name !== cacheName).map((name) => caches.delete(name)),
  )));
});

self.addEventListener('message', (event) => {
  const message = event.data;
  if (message?.type === 'build') event.ports[0]?.postMessage({ build });
  else if (message?.type === 'activate') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method === 'POST') {
    if (url.origin === self.location.origin && url.pathname === shareTargetPath) {
      event.respondWith(handleShareTargetPost(request));
    }
    return;
  }
  if (request.method !== 'GET') return;
  if (url.origin !== self.location.origin) return;
  const path = url.pathname === rootPath ? entryPath : url.pathname;
  if (!kept.has(path)) return;
  event.respondWith(
    caches.open(cacheName)
      .then((cache) => cache.match(path, { ignoreSearch: true }))
      .then((hit) => hit ?? fetch(request)),
  );
});
