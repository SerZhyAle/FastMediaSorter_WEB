const tesseract = 'https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/4.1.0/';
const mozilla = 'https://firefox-settings-attachments.cdn.mozilla.net/main-workspace/translations-models/';

function artifact(role, name, url, size, sha256) {
  return Object.freeze({ role, name, url, size, sha256 });
}

function recognition(language, code, size, sha256) {
  const name = `${code}.traineddata`;
  return Object.freeze({
    id: `ocr-${language}`, type: 'ocr', language, code, revision: '4.1.0', engine: 'tesseract/7', license: 'Apache-2.0',
    artifacts: Object.freeze([artifact('model', name, `${tesseract}${name}`, size, sha256)]),
  });
}

function translation(from, to, revision, files) {
  const pair = from + to;
  const names = [`model.${pair}.intgemm.alphas.bin`, `lex.50.50.${pair}.s2t.bin`, `vocab.${pair}.spm`];
  return Object.freeze({
    id: `mt-${from}-${to}`, type: 'translation', from, to, revision, engine: 'bergamot/0.4.9', license: 'MPL-2.0',
    artifacts: Object.freeze(files.map(([path, size, hash], i) => artifact(['model', 'shortlist', 'vocab'][i], names[i], mozilla + path, size, hash))),
  });
}

export const ocrPacks = Object.freeze([
  recognition('en', 'eng', 4113088, '7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2'),
  recognition('ru', 'rus', 3861738, 'e16e5e036cce1d9ec2b00063cf8b54472625b9e14d893a169e2b0dedeb4df225'),
  recognition('uk', 'ukr', 3825102, 'd59e53e2bded32f4445f124b4b00240fcac7e8044c003ab822ccb94f0b3db59b'),
  translation('en', 'ru', '1.0a2', [
    ['0ed2208e-01d5-4251-9fcd-5ad2167ba456.bin', 17141051, '01db60f75a54ef39c617cbdfdd78759a6a216576efa9a9088da8a6433d90af77'],
    ['0a9c0bc3-19a7-4b0a-9f9c-f8494a0e59f9.bin', 2768468, '3587f93c10c1d457f874c2ba7ff4d5e2686fdaf7f3fd179cfefeacab3c6990b9'],
    ['d410fe5f-3f5d-4af6-9841-ca55beab47f7.spm', 904455, '56ee63e14e8cb926c394242adc3ed7cc602644c3d33058cff2ce2959d52a6258'],
  ]),
  translation('ru', 'en', '1.1', [
    ['466ccac8-f8c7-4fee-81ee-477a1f817f1c.bin', 17141051, 'b1d85c13cfbb05e1d326dd6f0fb5ef270a2011b547450260f96567a93f446c94'],
    ['fe5156a8-ab98-4597-84c5-f1248eda4770.bin', 4483844, 'f654693577505fd38b1f3d220cdd4ffffbb45afb900a60cf751f0724eadc74e0'],
    ['40916383-0537-4869-992a-6606ee0cfb97.spm', 905257, '93bdc941b16e523695c319f74778bca9fd8b75a25ad75020cdc98aef74cdc0fc'],
  ]),
  translation('en', 'uk', '1.0a2', [
    ['5352b083-db81-4fc7-8066-cf4b3fe8678a.bin', 17141051, '66d2bc90cf1079743afb8c71e95182007c884c8f8a511685c1d47edda4a3e8af'],
    ['697cb1b3-b441-442c-b4f1-b792587f0c1a.bin', 2822044, '8f63978540e82a2cae89101cab9a35e7ea0abd3de1fe234b2f769ed378b894f9'],
    ['c5f06e9d-8215-44af-817c-fe2d94b402ae.spm', 885736, '330fe40da410c7a41fcbf6aa98a2e619600b235b278c186c0f04c8ad1c2fbb7d'],
  ]),
  translation('uk', 'en', '1.1', [
    ['31e03e41-af47-4de2-9420-f6fd206e0114.bin', 17141051, '2e7b8bc9d2569d8b4ae244e964cdc343a0aa3735cc83ecb664be84a37cb45f48'],
    ['3e01a41b-9384-4bfc-98b9-031df4f9ee5e.bin', 3914120, '32b5e0df493671a223cb5cb32430181cbb7fe6b5562c91dbc3d35410d37e5ff6'],
    ['3155c3f0-b486-40f3-bfdd-1b3b734cc171.spm', 886410, '8b51480dfc4ca2d7a08d2bfdaa9e57353ca97e6cf3d5f9aba4c0179d3665bfc0'],
  ]),
]);

export function translationPacks(from, to) {
  if (from === to) return [];
  const route = from === 'en' || to === 'en' ? [[from, to]] : [[from, 'en'], ['en', to]];
  const packs = route.map(([source, target]) => ocrPacks.find((pack) => pack.from === source && pack.to === target));
  return packs.every(Boolean) ? packs : null;
}

// Every translation direction that needs this pack, the English pivot routes included (1.5 Part A item 6).
export function translationDirectionsUsing(pack) {
  if (pack.type !== 'translation') return [];
  const languages = ocrPacks.filter(({ type }) => type === 'ocr').map(({ language }) => language);
  return languages.flatMap((from) => languages.filter((to) => to !== from).map((to) => [from, to]))
    .filter(([from, to]) => translationPacks(from, to)?.includes(pack));
}

export function packArtifactUrl(pack, file, mirror = '', origin = globalThis.location?.origin) {
  if (!mirror) return file.url;
  const base = new URL(mirror.endsWith('/') ? mirror : `${mirror}/`, origin);
  if (base.origin !== origin || base.username || base.password || base.search || base.hash) throw new RangeError('ocrMirror');
  return new URL(`${pack.id}/${file.name}`, base).href;
}

async function matchesArtifact(blob, file) {
  if (!(blob instanceof Blob) || blob.size !== file.size) return false;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('') === file.sha256;
}

async function downloadArtifact(response, size) {
  if (!response.ok || !response.body) throw new Error('ocrNetwork');
  const reader = response.body.getReader();
  const bytes = new Uint8Array(size);
  let written = 0;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      if (written + chunk.value.byteLength > size) throw new Error('ocrIntegrity');
      bytes.set(chunk.value, written);
      written += chunk.value.byteLength;
    }
    if (written !== size) throw new Error('ocrIntegrity');
    return new Blob([bytes]);
  } finally {
    await Promise.allSettled([reader.cancel()]);
    reader.releaseLock();
  }
}

export function createOcrPackStore({ indexedDB = globalThis.indexedDB, fetchPack = globalThis.fetch, locks = globalThis.navigator?.locks } = {}) {
  const installing = new Map();
  let opening;

  function database() {
    opening ??= new Promise((resolve, reject) => {
      const request = indexedDB.open('fms-web-ocr-packs', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('packs', { keyPath: 'id' });
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); opening = null; };
        resolve(db);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('ocrStorage'));
    }).catch((error) => { opening = null; throw error; });
    return opening;
  }

  async function transaction(mode, action) {
    const db = await database();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('packs', mode);
      const request = action(tx.objectStore('packs'));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error ?? new Error('ocrStorage'));
    });
  }

  function serialized(pack, action) {
    return locks ? locks.request(`fms-ocr-pack-${pack.id}`, action) : action();
  }

  async function stored(pack) {
    const record = await transaction('readonly', (store) => store.get(pack.id));
    if (record?.engine !== pack.engine || !Array.isArray(record.files) || record.files.length !== pack.artifacts.length) return null;
    if (record.files.some(({ blob, size, role }, i) => !(blob instanceof Blob) || blob.size !== size || role !== pack.artifacts[i].role)) return null;
    return record;
  }

  async function installFiles(pack, { importFiles, mirror, signal }, fromUserFiles) {
    const files = [];
    for (const artifact of pack.artifacts) {
      signal.throwIfAborted();
      let blob;
      if (fromUserFiles) {
        // Files saved from the artifact host keep its opaque names, so the exact size also selects one;
        // the digest below decides either way.
        const files = Array.from(importFiles);
        blob = files.find((file) => file.name === artifact.name) ?? files.find((file) => file.size === artifact.size);
      } else {
        const url = packArtifactUrl(pack, artifact, mirror);
        const response = await fetchPack(url, { signal, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' });
        blob = await downloadArtifact(response, artifact.size);
      }
      if (!await matchesArtifact(blob, artifact)) throw new Error('ocrIntegrity');
      files.push({ role: artifact.role, size: artifact.size, blob });
    }
    signal.throwIfAborted();
    await transaction('readwrite', (store) => store.put({ id: pack.id, revision: pack.revision, engine: pack.engine, files }));
  }

  return {
    available: Boolean(indexedDB && globalThis.crypto?.subtle),
    async status(pack) {
      if (installing.has(pack.id)) return 'downloading';
      const record = await stored(pack);
      if (!record) return 'available';
      return record.revision === pack.revision ? 'ready' : 'update';
    },
    async open(pack) {
      const record = await stored(pack);
      if (!record) throw new Error('ocrMissingPack');
      return Object.fromEntries(await Promise.all(record.files.map(async ({ role, blob }) => [role, await blob.arrayBuffer()])));
    },
    install(pack, { importFiles, mirror = '' } = {}) {
      const current = installing.get(pack.id);
      if (current) return current.pending;
      const controller = new AbortController();
      const pending = serialized(pack, async () => {
        const previous = await stored(pack);
        if (previous?.revision !== pack.revision || importFiles) {
          await installFiles(pack, { importFiles, mirror, signal: controller.signal }, Boolean(importFiles));
        }
      }).finally(() => installing.delete(pack.id));
      installing.set(pack.id, { controller, pending });
      return pending;
    },
    cancel(pack) {
      installing.get(pack.id)?.controller.abort();
    },
    async remove(pack) {
      const current = installing.get(pack.id);
      if (current) {
        current.controller.abort();
        await Promise.allSettled([current.pending]);
      }
      await serialized(pack, () => transaction('readwrite', (store) => store.delete(pack.id)));
    },
  };
}
