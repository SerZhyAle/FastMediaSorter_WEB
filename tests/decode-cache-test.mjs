import assert from 'node:assert/strict';
import { createDecodeCache, DECODE_CACHE_DIR } from '../web/data/decode-cache.js';

function createMemoryOpfs({ failGetDir = false, failWrite = false } = {}) {
  const dirs = new Map();

  function makeDir(name) {
    if (!dirs.has(name)) dirs.set(name, new Map());
    const files = dirs.get(name);
    return {
      async getFileHandle(fileName, { create = false } = {}) {
        if (!files.has(fileName)) {
          if (!create) {
            const err = new Error(`Not found: ${fileName}`);
            err.name = 'NotFoundError';
            throw err;
          }
          files.set(fileName, new Uint8Array(0));
        }
        return {
          async getFile() {
            const bytes = files.get(fileName);
            return {
              size: bytes.byteLength,
              async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
              async text() { return new TextDecoder().decode(bytes); },
            };
          },
          async createWritable() {
            let next = new Uint8Array(0);
            return {
              async write(chunk) {
                if (failWrite) {
                  const err = new Error('Quota exceeded');
                  err.name = 'QuotaExceededError';
                  throw err;
                }
                next = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : new Uint8Array(chunk);
              },
              async close() {
                files.set(fileName, next);
              },
            };
          },
        };
      },
      async removeEntry(fileName) {
        if (!files.has(fileName)) {
          const err = new Error(`Not found: ${fileName}`);
          err.name = 'NotFoundError';
          throw err;
        }
        files.delete(fileName);
      },
      _files: files,
    };
  }

  return {
    dirs,
    storage: {
      async getDirectory() {
        if (failGetDir) throw Object.assign(new Error('SecurityError'), { name: 'SecurityError' });
        return {
          async getDirectoryHandle(dirName, { create = false } = {}) {
            if (!dirs.has(dirName) && !create) {
              const err = new Error(`Not found: ${dirName}`);
              err.name = 'NotFoundError';
              throw err;
            }
            return makeDir(dirName);
          },
        };
      },
    },
  };
}

let passed = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    passed += 1;
    console.log(`ok ${name}`);
  });
}

await check('budget 0 disables reads and writes without error', async () => {
  const mem = createMemoryOpfs();
  const cache = createDecodeCache({ storage: mem.storage, getBudgetMb: () => 0 });
  const key = await cache.makeKey(new Uint8Array([1, 2, 3]), 'jxl', 'still-v1');
  const putRes = await cache.put(key, new Uint8Array([9, 8, 7]), { mime: 'image/png' });
  assert.equal(putRes.stored, false);
  assert.equal(putRes.reason, 'disabled');
  assert.equal(await cache.get(key), null);
  assert.equal(mem.dirs.has(DECODE_CACHE_DIR), false);
});

await check('hit and miss distinguish content and decode settings', async () => {
  const mem = createMemoryOpfs();
  let clock = 1000;
  const cache = createDecodeCache({ storage: mem.storage, getBudgetMb: () => 1, now: () => ++clock });
  const k1 = await cache.makeKey(new Uint8Array([1, 2, 3]), 'jxl', 'still-v1');
  const k2 = await cache.makeKey(new Uint8Array([1, 2, 4]), 'jxl', 'still-v1');
  const k3 = await cache.makeKey(new Uint8Array([1, 2, 3]), 'jxl', 'still-v2');
  assert.notEqual(k1, k2);
  assert.notEqual(k1, k3);
  const putRes = await cache.put(k1, new Uint8Array([10, 20, 30, 40]), { mime: 'image/png', width: 2, height: 2 });
  assert.equal(putRes.stored, true);
  const hit = await cache.get(k1);
  assert.deepEqual([...hit.bytes], [10, 20, 30, 40]);
  assert.equal(hit.meta.width, 2);
  assert.equal(await cache.get(k2), null);
  assert.equal(await cache.get(k3), null);
});

await check('oldest entries evict first to respect budget', async () => {
  const mem = createMemoryOpfs();
  let clock = 100;
  // 1 MB = 1,048,576 bytes. Three 400 KB entries exceed 1 MB so the oldest must evict.
  const cache = createDecodeCache({ storage: mem.storage, getBudgetMb: () => 1, now: () => (clock += 10) });
  const payload = new Uint8Array(400 * 1024).fill(7);
  await cache.put('k-oldest', payload);
  await cache.put('k-second', payload);
  // Touch k-oldest so k-second becomes oldest
  await cache.get('k-oldest');
  await cache.put('k-third', payload);
  assert.notEqual(await cache.get('k-oldest'), null);
  assert.equal(await cache.get('k-second'), null);
  assert.notEqual(await cache.get('k-third'), null);
});

await check('oversized entry is skipped without throwing or evicting existing items', async () => {
  const mem = createMemoryOpfs();
  const cache = createDecodeCache({ storage: mem.storage, getBudgetMb: () => 1 });
  await cache.put('k-small', new Uint8Array([1, 2, 3]));
  const big = await cache.put('k-huge', new Uint8Array(1024 * 1024 + 1));
  assert.equal(big.stored, false);
  assert.equal(big.reason, 'oversized');
  assert.notEqual(await cache.get('k-small'), null);
});

await check('corrupt index and injected OPFS failures degrade cleanly to cache misses', async () => {
  const mem = createMemoryOpfs();
  const cache = createDecodeCache({ storage: mem.storage, getBudgetMb: () => 1 });
  await cache.put('k1', new Uint8Array([5, 6]));
  mem.dirs.get(DECODE_CACHE_DIR).set('index.json', new TextEncoder().encode('{broken-json'));
  assert.equal(await cache.get('k1'), null);

  const broken = createDecodeCache({ storage: createMemoryOpfs({ failGetDir: true }).storage, getBudgetMb: () => 1 });
  assert.equal(await broken.get('k1'), null);
  const writeFail = createDecodeCache({ storage: createMemoryOpfs({ failWrite: true }).storage, getBudgetMb: () => 1 });
  const res = await writeFail.put('k2', new Uint8Array([1, 2]));
  assert.equal(res.stored, false);
});

console.log(`DECODE-CACHE: PASS (${passed} checks)`);
