// Direct replay for OCR and translation (F109-F112; OCR-OVERLAY 1.5, CAPTURE-OUTPUT 0.13 text kinds).
// Run: node tests/ocr-test.mjs - pure functions, the pack store over an in-memory IndexedDB, the session
// over stub engines and the worker adapters over a stub Worker. Browser behaviour is tests/ocr.html.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { helpEntries } from '../web/app/help.js';
import { missingHelpTexts } from '../web/app/help-text.js';
import { describeOverlay, layoutPlates } from '../web/app/ocr-overlay.js';
import {
  clampOcrCrop, createOcrSession, judgeOcrRun, ocrErrorKey, ocrPolicy, ocrRecordLine, readOcrLines, resolveOcrScript,
} from '../web/app/ocr-session.js';
import { getOcrStrings } from '../web/app/ocr-strings.js';
import { surfaceForRoute } from '../web/app/surfaces.js';
import { CAPTURE_KINDS, createOrdinalAllocator, encodeRecognitionCapture, formatCaptureName } from '../web/data/capture-output.js';
import { log } from '../web/data/log.js';
import { recognizeRaster, translateLines } from '../web/data/ocr-engines.js';
import { createOcrPackStore, ocrPacks, packArtifactUrl, translationDirectionsUsing, translationPacks } from '../web/data/ocr-packs.js';

console.info = () => {};
let passed = 0;

async function check(name, fn) {
  await fn();
  passed += 1;
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function fakeIndexedDB({ failPut = null } = {}) {
  const stores = new Map();
  let version = 0;
  function request(run, tx) {
    const req = {};
    queueMicrotask(() => {
      try {
        req.result = run();
        queueMicrotask(() => tx.oncomplete?.());
      } catch (error) {
        tx.error = error;
        queueMicrotask(() => tx.onabort?.());
      }
    });
    return req;
  }
  const db = {
    onversionchange: null,
    createObjectStore(name) { stores.set(name, new Map()); },
    transaction(name) {
      const map = stores.get(name);
      const tx = { oncomplete: null, onabort: null, error: null };
      tx.objectStore = () => ({
        get: (key) => request(() => map.get(key), tx),
        put: (record) => request(() => {
          if (failPut) throw failPut;
          map.set(record.id, record);
          return record.id;
        }, tx),
        delete: (key) => request(() => map.delete(key), tx),
      });
      return tx;
    },
  };
  return {
    stores,
    open(name, wanted) {
      const req = {};
      queueMicrotask(() => {
        req.result = db;
        if (wanted > version) {
          version = wanted;
          req.onupgradeneeded?.();
        }
        req.onsuccess?.();
      });
      return req;
    },
  };
}

function fakePack(id, files) {
  return {
    id, type: 'ocr', language: 'en', code: 'eng', revision: '2', engine: 'tesseract/7', license: 'Apache-2.0',
    artifacts: files.map(([role, name, bytes]) => ({ role, name, url: `https://packs.example/${name}`, size: bytes.byteLength, sha256: sha256(bytes) })),
  };
}

function engineData(lines) {
  return {
    blocks: [{
      paragraphs: [{
        lines: lines.map(({ text, confidence = 90, box = [10, 10, 110, 30], words = [16, 18, 16] }) => ({
          text: `${text}\n`,
          confidence,
          bbox: { x0: box[0], y0: box[1], x1: box[2], y1: box[3] },
          words: words.map((height) => ({ bbox: { x0: 0, y0: 0, x1: 4, y1: height } })),
        })),
      }],
    }],
  };
}

await check('1. Pack catalog: explicit tags and engine codes, pinned artifacts, pivots and the same-origin override', () => {
  const recognition = ocrPacks.filter(({ type }) => type === 'ocr');
  assert.deepEqual(recognition.map(({ language, code }) => `${language}:${code}`), ['en:eng', 'ru:rus', 'uk:ukr']);
  const directions = ocrPacks.filter(({ type }) => type === 'translation').map(({ from, to }) => `${from}-${to}`);
  assert.deepEqual(directions, ['en-ru', 'ru-en', 'en-uk', 'uk-en']);
  const hosts = new Set();
  for (const pack of ocrPacks) {
    assert.ok(pack.revision && pack.engine && pack.license, `${pack.id} provenance`);
    assert.deepEqual(pack.artifacts.map(({ role }) => role), pack.type === 'ocr' ? ['model'] : ['model', 'shortlist', 'vocab']);
    for (const artifact of pack.artifacts) {
      assert.match(artifact.sha256, /^[0-9a-f]{64}$/u);
      assert.ok(Number.isInteger(artifact.size) && artifact.size > 0);
      hosts.add(new URL(artifact.url).origin);
    }
  }
  assert.deepEqual([...hosts].sort(), ['https://firefox-settings-attachments.cdn.mozilla.net', 'https://raw.githubusercontent.com']);
  assert.deepEqual(translationPacks('ru', 'uk').map(({ id }) => id), ['mt-ru-en', 'mt-en-uk']);
  assert.deepEqual(translationPacks('uk', 'ru').map(({ id }) => id), ['mt-uk-en', 'mt-en-ru']);
  assert.deepEqual(translationPacks('en', 'en'), []);
  const enUk = ocrPacks.find(({ id }) => id === 'mt-en-uk');
  assert.deepEqual(translationDirectionsUsing(enUk), [['en', 'uk'], ['ru', 'uk']]);
  assert.deepEqual(translationDirectionsUsing(ocrPacks[0]), []);
  const origin = 'https://fms.example';
  assert.equal(packArtifactUrl(enUk, enUk.artifacts[2], '/packs', origin), 'https://fms.example/packs/mt-en-uk/vocab.enuk.spm');
  assert.equal(packArtifactUrl(enUk, enUk.artifacts[0], '', origin), enUk.artifacts[0].url);
  assert.throws(() => packArtifactUrl(enUk, enUk.artifacts[0], 'https://other.example/packs', origin), { message: 'ocrMirror' });
  assert.throws(() => packArtifactUrl(enUk, enUk.artifacts[0], 'https://user:pw@fms.example/packs', origin), { message: 'ocrMirror' });
});

await check('2. Pack store: verified staging, shared install, failed update keeps the prior revision, cancel, import and removal', async () => {
  const good = new TextEncoder().encode('model bytes v2');
  const pack = fakePack('ocr-test', [['model', 'test.traineddata', good]]);
  const calls = [];
  let body = good;
  const fetchPack = async (url, options) => {
    calls.push({ url, options });
    return new Response(body);
  };
  const indexedDB = fakeIndexedDB();
  const store = createOcrPackStore({ indexedDB, fetchPack, locks: null });
  assert.equal(await store.status(pack), 'available');
  await assert.rejects(store.open(pack), { message: 'ocrMissingPack' });
  const first = store.install(pack);
  assert.equal(store.install(pack), first, 'concurrent requests share one install');
  assert.equal(await store.status(pack), 'downloading');
  await first;
  assert.equal(calls.length, 1);
  const { signal, ...options } = calls[0].options;
  assert.ok(signal instanceof AbortSignal, 'a download can be cancelled');
  assert.deepEqual(options, { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' }, 'no cookie, referrer or redirect');
  assert.equal(calls[0].url, 'https://packs.example/test.traineddata');
  assert.equal(await store.status(pack), 'ready');
  assert.equal(new TextDecoder().decode((await store.open(pack)).model), 'model bytes v2');

  const update = { ...pack, revision: '3' };
  assert.equal(await store.status(update), 'update');
  body = new TextEncoder().encode('model bytes v3');
  await assert.rejects(store.install(update), { message: 'ocrIntegrity' }, 'a corrupt update is rejected');
  assert.equal(await store.status(update), 'update', 'the prior usable revision stays');
  assert.equal(new TextDecoder().decode((await store.open(update)).model), 'model bytes v2');
  body = new TextEncoder().encode('model bytes v2 and more');
  await assert.rejects(store.install(update), { message: 'ocrIntegrity' }, 'an oversize body is rejected');

  const slow = fakePack('ocr-slow', [['model', 'slow.traineddata', good]]);
  const hanging = createOcrPackStore({
    indexedDB,
    locks: null,
    fetchPack: async (url, { signal }) => new Response(new ReadableStream({
      start(controller) { signal.addEventListener('abort', () => controller.error(signal.reason)); },
    })),
  });
  const pending = hanging.install(slow);
  await tick();
  hanging.cancel(slow);
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(await hanging.status(slow), 'available');

  const missingHost = createOcrPackStore({ indexedDB, locks: null, fetchPack: async () => new Response(null, { status: 404 }) });
  await assert.rejects(missingHost.install(slow), { message: 'ocrNetwork' });

  const imported = fakePack('ocr-import', [['model', 'eng.traineddata', good]]);
  await store.install(imported, { importFiles: [new File([good], '5352b083-opaque.bin')] });
  assert.equal(await store.status(imported), 'ready', 'an opaque host file name is matched by size and digest');
  await assert.rejects(store.install(imported, { importFiles: [new File([body], 'eng.traineddata')] }), { message: 'ocrIntegrity' });

  await store.remove(pack);
  assert.equal(await store.status(pack), 'available');
  assert.equal(await store.status(imported), 'ready', 'removal leaves other packs');

  const full = createOcrPackStore({
    indexedDB: fakeIndexedDB({ failPut: new DOMException('full', 'QuotaExceededError') }),
    fetchPack: async () => new Response(good),
    locks: null,
  });
  await assert.rejects(full.install(slow), { name: 'QuotaExceededError' });
  assert.equal(await full.status(slow), 'available');
});

await check('3. Recognition gates, script verdict, rule 10 evidence and the text-free rule 12 record', () => {
  const read = readOcrLines(engineData([
    { text: 'Keep this line' },
    { text: '   ' },
    { text: 'faint', confidence: ocrPolicy.minimumConfidence - 1 },
    { text: 'no words', words: [] },
  ]));
  assert.deepEqual(read.lines.map(({ text }) => text), ['Keep this line']);
  assert.deepEqual(read.lines[0].box, { x: 10, y: 10, width: 100, height: 20 });
  assert.deepEqual(read.discarded.map(({ reason }) => reason), ['blank', 'confidence', 'geometry']);
  assert.equal(resolveOcrScript('Hello world'), 'en');
  assert.equal(resolveOcrScript('Съешь же ещё этих мягких булок'), 'ru');
  assert.equal(resolveOcrScript('Їжак і ґанок'), 'uk');
  assert.equal(resolveOcrScript('Привет мама'), null, 'Cyrillic without a distinguishing letter stays unresolved');
  assert.equal(resolveOcrScript('Hi'), null);
  assert.equal(resolveOcrScript('Hello Привет мир друг'), null, 'mixed scripts stay unresolved');
  const lines = (text) => [{ text }];
  assert.equal(judgeOcrRun({ lines: lines('Съешь ещё'), discarded: [] }, ['en', 'ru', 'uk']).language, 'ru');
  assert.equal(judgeOcrRun({ lines: lines('Съешь ещё'), discarded: [] }, ['en']).language, null, 'a verdict outside the run stays unresolved');
  const refused = judgeOcrRun({ lines: lines('Bce xopo'), discarded: [{ text: 'x'.repeat(60) }] }, ['en']);
  assert.equal(refused.mostlyRefused, true);
  assert.equal(refused.language, null);
  const record = ocrRecordLine({ ...read, source: 'assumed', verdict: 'en', language: 'en', image: { width: 640, height: 480 } });
  assert.match(record, /^ocr record: image=640x480 source=assumed verdict=en language=en kept=1 dropped=3 \[blank:90@10,10,100x20 confidence:39@/u);
  assert.ok(!record.includes('Keep this line') && !record.includes('faint'), 'the record keeps the text out');
  const empty = ocrRecordLine({ lines: [], discarded: [], source: 'chosen', verdict: null, language: 'en', image: { width: 1, height: 1 } });
  assert.equal(empty, 'ocr record: image=1x1 source=chosen verdict=none language=en kept=0 dropped=0');
  assert.deepEqual(clampOcrCrop({ x: 120, y: -5, width: 50, height: 0 }), { x: 99, y: 0, width: 1, height: 1 });
  assert.equal(ocrErrorKey(new DOMException('stop', 'AbortError')), null);
  assert.equal(ocrErrorKey(new DOMException('full', 'QuotaExceededError')), 'ocrQuota');
  assert.equal(ocrErrorKey(new DOMException('tainted', 'SecurityError')), 'ocrImage');
  assert.equal(ocrErrorKey(new Error('ocrIntegrity')), 'ocrIntegrity');
  assert.equal(ocrErrorKey(new TypeError('fetch failed'), 'ocrNetwork'), 'ocrNetwork');
});

await check('4. Session: one automatic run over every installed pack, refusals, pivot translation, jobs and saving', async () => {
  const installed = new Set(['ocr-en', 'ocr-ru', 'ocr-uk', 'mt-ru-en', 'mt-en-uk']);
  const store = { available: true, status: async (pack) => (installed.has(pack.id) ? 'ready' : 'available') };
  const calls = [];
  let scene = [{ text: 'Съешь ещё этих мягких булок' }];
  const engines = {
    async recognizeRaster(image, packs) {
      calls.push(packs.map(({ code }) => code).join('+'));
      return engineData(scene);
    },
    async translateLines(texts, packs) {
      calls.push(packs.map(({ id }) => id).join('>'));
      return texts.map((text) => `T:${text}`);
    },
  };
  const recovery = { listSessions: async () => [
    { id: 'a', kind: 'translation', status: 'pending-download' },
    { id: 'b', kind: 'photo', status: 'pending-download' },
    { id: 'c', kind: 'ocr_text', status: 'incomplete' },
  ] };
  const session = createOcrSession({ store, recoveryStore: recovery, allocator: createOrdinalAllocator({ locks: null }), language: 'uk', engines, runtime: true });
  assert.equal(session.available, true);
  assert.equal(session.from, 'auto');
  assert.equal(session.to, 'uk');
  const raster = { image: new Blob(['png']), canvas: { width: 320, height: 200 } };
  const result = await session.recognize(raster, 'auto');
  assert.equal(calls.shift(), 'eng+rus+ukr');
  assert.deepEqual([result.source, result.verdict, result.language], ['assumed', 'ru', 'ru']);
  assert.ok(log.recent().lines.at(-1).includes('ocr record: image=320x200 source=assumed verdict=ru language=ru kept=1 dropped=0'));
  const translated = await session.translate(result, 'uk');
  assert.equal(calls.shift(), 'mt-ru-en>mt-en-uk');
  assert.equal(translated.translated, 'T:Съешь ещё этих мягких булок');
  await assert.rejects(session.translate(result, 'ru'), { message: 'ocrUnsupportedPair' });
  await assert.rejects(session.translate({ ...result, language: null }, 'uk'), { message: 'ocrChooseLanguage' });
  await assert.rejects(session.translate({ ...result, source: 'chosen', language: 'uk' }, 'en'), { message: 'ocrChooseLanguage' });
  installed.delete('mt-en-uk');
  await assert.rejects(session.translate(result, 'uk'), (error) => error.message === 'ocrMissingPack' && error.packId === 'mt-en-uk');
  installed.delete('ocr-ru');
  await assert.rejects(session.recognize(raster, 'ru'), (error) => error.message === 'ocrMissingPack' && error.packId === 'ocr-ru');
  scene = [{ text: 'Hello there' }];
  const chosen = await session.recognize(raster, 'en');
  assert.equal(calls.shift(), 'eng');
  assert.deepEqual([chosen.source, chosen.language], ['chosen', 'en']);
  installed.clear();
  await assert.rejects(session.recognize(raster, 'auto'), (error) => error.message === 'ocrMissingPack' && error.packId === null);

  let started = 0;
  const job = session.run((signal) => new Promise((resolve, reject) => {
    started += 1;
    signal.addEventListener('abort', () => reject(signal.reason));
  }));
  assert.equal(session.run(() => 'second'), job, 'one job at a time');
  assert.equal(session.pending(), job);
  await tick();
  session.cancel();
  await assert.rejects(job, { name: 'AbortError' });
  assert.equal(started, 1);
  assert.equal(session.pending(), null);
  session.result = translated;
  session.crop = { x: 10, y: 10, width: 50, height: 50 };
  session.open(new Blob(['next']));
  assert.deepEqual([session.result, session.crop], [null, clampOcrCrop()]);

  assert.deepEqual(await session.save(translated, 'TXT', false), { ok: false, unsupported: true });
  await assert.rejects(session.save(translated, 'TXT', true), { message: 'ocrSaveUnavailable' });
  assert.deepEqual((await session.downloads()).map(({ id }) => id), ['a']);
});

await check('5. Plate geometry: sampled paper and ink, contrast floor, bounded ladder, release, omission and display-space diagnostics', () => {
  const paper = [240, 230, 200];
  const ink = [30, 30, 120];
  const box = { x: 20, y: 10, width: 100, height: 20 };
  const inside = (x, y, b) => x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height;
  const scene = (color) => ({
    canvas: { width: 200, height: 100 },
    getImageData(left, top, w, h) {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const px = left + x;
          const py = top + y;
          const lettered = (inside(px, py, box) || inside(px, py, { x: 20, y: 80, width: 100, height: 16 })) && px % 4 < 2;
          data.set([...(lettered ? color : paper), 255], (y * w + x) * 4);
        }
      }
      return { data };
    },
  });
  const measuring = {
    font: '10px sans-serif',
    measureText(text) { return { width: text.length * Number.parseFloat(this.font) * 0.5 }; },
  };
  const line = { box, wordHeights: [16, 18, 16], confidence: 91.24 };
  const bottom = { box: { x: 20, y: 80, width: 100, height: 16 }, wordHeights: [14], confidence: 80 };
  const long = 'one two three four five six seven eight nine ten';
  const layout = layoutPlates(scene(ink), [line, line, bottom, line], ['Hi', long, long, ' '], measuring);
  assert.deepEqual(layout[0].plate, { x: 18, y: 8, width: 104, height: 24, size: 16, wrapped: ['Hi'], paper, ink });
  assert.equal(layout[1].plate.size, 9, 'the ladder stops at its floor');
  assert.deepEqual([layout[1].plate.x, layout[1].plate.y], [18, 8], 'the anchor stays');
  assert.ok(layout[1].plate.height > 24, 'the released plate grows');
  assert.equal(layout[1].plate.wrapped.join(' '), long, 'nothing is clipped');
  assert.deepEqual(layout[2], { box: bottom.box, omitted: 'overflow' });
  assert.deepEqual(layout[3], { box, omitted: 'empty' });
  const faint = layoutPlates(scene([225, 215, 190]), [line], ['Hi'], measuring);
  assert.deepEqual(faint[0].plate.ink, [0, 0, 0], 'a failing ink takes the contrast floor');
  const raster = { source: { width: 400, height: 200 }, toDisplay: { a: 2, b: 0, c: 0, d: 2, e: 10, f: 20 } };
  const described = describeOverlay(raster, { lines: [line, line, bottom, line] }, layout);
  assert.deepEqual(described.image, { width: 400, height: 200 });
  assert.deepEqual(described.blocks[0], {
    id: 'b-001', confidence: 91.2, box: { x: 50, y: 40, width: 200, height: 40 }, readingOrder: 1,
    plate: { x: 46, y: 36, width: 208, height: 48 }, size: 32, paper, ink,
  });
  assert.equal(described.blocks[2].omitted, 'overflow');
  const json = JSON.stringify(described);
  assert.ok(!json.includes('Hi') && !json.includes('three') && !json.includes('"text"'), 'diagnostics keep the text out');
});

await check('6. Worker adapters: Tesseract job protocol with installed bytes, Bergamot pivot models, failure and cancel', async () => {
  const workers = [];
  class StubWorker {
    // The behaviour of the next worker: answer, 'fail' (a worker error event), 'reject' (an engine
    // rejection) or 'hang' (no answer).
    static next = 'answer';

    constructor(url) {
      this.url = String(url);
      this.mode = StubWorker.next;
      StubWorker.next = 'answer';
      this.listeners = { message: [], error: [], messageerror: [] };
      this.posted = [];
      this.terminated = false;
      workers.push(this);
    }

    addEventListener(type, listener) { this.listeners[type].push(listener); }

    emit(type, payload) { for (const listener of this.listeners[type]) listener(payload); }

    terminate() { this.terminated = true; }

    postMessage(message) {
      this.posted.push(message);
      queueMicrotask(() => {
        if (this.mode === 'fail') {
          this.emit('error', { preventDefault() {} });
          return;
        }
        if (this.mode === 'reject') {
          this.emit('message', { data: { jobId: message.jobId, status: 'reject', data: 'engine refused' } });
          return;
        }
        if (this.mode === 'hang') return;
        if ('jobId' in message) {
          this.emit('message', { data: { jobId: message.jobId, status: 'progress', data: { progress: 0.5 } } });
          const data = message.action === 'recognize' ? engineData([{ text: 'Hello' }]) : { ok: true };
          this.emit('message', { data: { jobId: message.jobId, status: 'resolve', action: message.action, data } });
        } else {
          const result = message.name === 'translate' ? message.args[0].texts.map(({ text }) => ({ target: { text: `[${text}]` } })) : null;
          this.emit('message', { data: { id: message.id, result } });
        }
      });
    }
  }
  globalThis.Worker = StubWorker;
  const bytes = (text) => new TextEncoder().encode(text).buffer;
  const store = {
    async open(pack) {
      return pack.type === 'ocr' ? { model: bytes(`${pack.code}-model`) } : { model: bytes('m'), shortlist: bytes('s'), vocab: bytes('v') };
    },
  };
  const [eng, rus] = ocrPacks;
  const data = await recognizeRaster(new Blob([new Uint8Array([137, 80, 78, 71])]), [eng, rus], store);
  assert.equal(data.blocks[0].paragraphs[0].lines[0].text, 'Hello\n');
  const tesseract = workers.shift();
  assert.match(tesseract.url, /\/web\/vendor\/tesseract\/worker\.min\.js$/u);
  assert.deepEqual(tesseract.posted.map(({ action }) => action), ['load', 'loadLanguage', 'initialize', 'recognize']);
  assert.match(tesseract.posted[0].payload.options.corePath, /\/web\/vendor\/tesseract\/tesseract-core-lstm\.wasm\.js$/u);
  assert.deepEqual(tesseract.posted[1].payload.langs.map(({ code, data: model }) => `${code}:${new TextDecoder().decode(model)}`), ['eng:eng-model', 'rus:rus-model']);
  assert.equal(tesseract.posted[1].payload.options.cacheMethod, 'none', 'no network or cache lookup for models');
  assert.equal(tesseract.posted[2].payload.langs, 'eng+rus');
  assert.deepEqual([...tesseract.posted[3].payload.image], [137, 80, 78, 71]);
  assert.equal(tesseract.terminated, true);

  const pivot = translationPacks('ru', 'uk');
  assert.deepEqual(await translateLines(['Привет', 'мир'], pivot, store), ['[Привет]', '[мир]']);
  const bergamot = workers.shift();
  assert.match(bergamot.url, /\/web\/vendor\/bergamot\/worker\/translator-worker\.js$/u);
  assert.deepEqual(bergamot.posted.map(({ name }) => name), ['initialize', 'loadTranslationModel', 'loadTranslationModel', 'translate']);
  assert.deepEqual(bergamot.posted[1].args[0], { from: 'ru', to: 'en' });
  assert.deepEqual(Object.keys(bergamot.posted[1].args[1]), ['model', 'shortlist', 'vocabs']);
  assert.deepEqual(bergamot.posted[3].args[0].models, [{ from: 'ru', to: 'en' }, { from: 'en', to: 'uk' }]);
  assert.equal(bergamot.terminated, true);

  for (const mode of ['fail', 'reject']) {
    StubWorker.next = mode;
    await assert.rejects(recognizeRaster(new Blob(['x']), [eng], store), { message: 'ocrEngine' }, mode);
    assert.equal(workers.shift().terminated, true, `${mode} ends the worker`);
  }
  StubWorker.next = 'hang';
  const controller = new AbortController();
  const cancelled = translateLines(['a'], pivot, store, controller.signal);
  await tick();
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  const hung = workers.shift();
  assert.deepEqual(hung.posted.map(({ name }) => name), ['initialize'], 'cancel lands while the engine is busy');
  assert.equal(hung.terminated, true);
  await assert.rejects(translateLines(['a'], pivot, store, controller.signal), { name: 'AbortError' });
  assert.equal(workers.length, 0, 'an already cancelled job starts no worker');
  delete globalThis.Worker;
});

await check('7. Text exports: ocr_text and translation kinds, names, UTF-8 without BOM, LF and the two markers', () => {
  const plain = encodeRecognitionCapture('first\r\nsecond');
  assert.equal(plain.kind, 'ocr_text');
  assert.deepEqual([...plain.bytes.slice(0, 3)], [...new TextEncoder().encode('fir')], 'no byte order mark');
  assert.equal(new TextDecoder().decode(plain.bytes), 'first\nsecond');
  const both = encodeRecognitionCapture('original', 'перевод');
  assert.equal(both.kind, 'translation');
  assert.equal(new TextDecoder().decode(both.bytes), '=== TRANSLATION ===\nперевод\n\n=== ORIGINAL ===\noriginal');
  const date = new Date(2026, 11, 4, 9, 5, 7);
  assert.equal(formatCaptureName({ kind: 'ocr_text', date }), 'ocr_text_261204_090507.txt');
  assert.equal(formatCaptureName({ kind: 'translation', date, ordinal: 2 }), 'translation_261204_090507 (2).txt');
  assert.equal(CAPTURE_KINDS.translation.role, 'documents');
});

await check('8. Surface, help map, help texts and EN/RU/UK strings', () => {
  const surface = surfaceForRoute('#/ocr?packs');
  assert.deepEqual([surface.id, surface.titleKey, surface.helpTopic], ['ocr', 'ocrTitle', 'ocr']);
  const map = JSON.parse(readFileSync(new URL('../web/help/help-map.json', import.meta.url), 'utf8'));
  assert.ok(map.surfaces.some(({ id, help }) => id === 'ocr' && help === 'ocr'));
  const ids = helpEntries.map(({ id }) => id);
  const ocrIds = ['start.ocr', 'settings.ocrPacks', 'viewer.ocr', 'viewer.translate', 'viewer.ocrAuto', 'capture.translate', 'ocr.input', 'ocr.crop', 'ocr.apply', 'ocr.packs', 'ocr.save'];
  for (const id of ocrIds) assert.ok(ids.includes(id), id);
  const languages = ['en', 'ru', 'uk'];
  const ours = new Set(languages.flatMap((code) => ocrIds.flatMap((id) => [`${code}.${id}`, `${code}.${id} (no entry)`])));
  assert.deepEqual(missingHelpTexts(ids, languages).filter((item) => ours.has(item)), []);
  const english = Object.keys(getOcrStrings('en')).sort();
  for (const language of ['ru', 'uk']) {
    const strings = getOcrStrings(language);
    assert.notEqual(strings, getOcrStrings('en'), `${language} has its own dictionary`);
    assert.deepEqual(Object.keys(strings).sort(), english, `${language} keys`);
    assert.ok(Object.values(strings).every((text) => typeof text === 'string' && text.trim()), `${language} texts`);
  }
});

console.log(`OCR: PASS (${passed} checks)`);
