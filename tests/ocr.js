// Release-tier browser smoke page for OCR and translation (OCR-OVERLAY 1.5; F109-F112).
// Runs in the browser what the Node replay (tests/ocr-test.mjs) cannot: canvas rasters and plates, the
// IndexedDB pack store, the vendored Tesseract and Bergamot workers, the viewer's T key and the live #/ocr
// surface. Nothing is downloaded from a pack host: the profile is fresh and the store gets a local pack.

import { describeOverlay, paintRasterOverlay } from '../web/app/ocr-overlay.js';
import { makeOcrRaster } from '../web/app/ocr-session.js';
import { getOcrStrings } from '../web/app/ocr-strings.js';
import { createOcrPackStore, ocrPacks } from '../web/data/ocr-packs.js';
import { createViewerOcr } from '../web/ui/viewer-ocr.js';

const declaredChecks = 11;
const smokeClock = 'real'; // IndexedDB, workers and frame rebuilds need the real clock.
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

async function waitFor(predicate, label, seconds = 10) {
  const deadline = performance.now() + seconds * 1000;
  for (;;) {
    if (predicate()) return;
    if (performance.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const frame = document.getElementById('page');

function loadPage(hash) {
  return new Promise((resolve) => {
    frame.addEventListener('load', () => resolve(frame.contentWindow), { once: true });
    frame.src = `../web/index.html${hash}`;
  });
}

function navigate(win, hash) {
  return new Promise((resolve) => {
    win.addEventListener('hashchange', () => resolve(), { once: true });
    win.location.hash = hash;
  });
}

const paper = [240, 230, 200];
const ink = [30, 30, 120];

function paint(context, color, x, y, width, height) {
  context.fillStyle = `rgb(${color.join(' ')})`; // fixed-colour: test fixture pixels
  context.fillRect(x, y, width, height);
}

// A 240 x 120 picture: paper with one 160 x 30 line of ink strokes at (20, 20).
function linePicture() {
  const canvas = document.createElement('canvas');
  canvas.width = 240;
  canvas.height = 120;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  paint(context, paper, 0, 0, 240, 120);
  for (let x = 20; x < 180; x += 4) paint(context, ink, x, 20, 2, 30);
  return canvas;
}

const lineBox = { x: 20, y: 20, width: 160, height: 30 };

// Opens a vendored worker, posts one message and settles on the answer `isAnswer` accepts.
function workerCall(url, message, isAnswer, seconds = 40) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(url);
    const finish = (settle, value) => {
      clearTimeout(timer);
      worker.terminate();
      settle(value);
    };
    const timer = setTimeout(() => finish(reject, new Error(`no answer in ${seconds} s`)), seconds * 1000);
    worker.addEventListener('error', (event) => {
      event.preventDefault();
      finish(reject, new Error(event.message || 'worker error'));
    });
    worker.addEventListener('message', ({ data }) => {
      const verdict = isAnswer(data);
      if (verdict instanceof Error) finish(reject, verdict);
      else if (verdict) finish(resolve, data);
    });
    worker.postMessage(message);
  });
}

async function sha256(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function run() {
  await check('OCR strings have the same keys in EN, RU and UK', () => {
    const english = Object.keys(getOcrStrings('en')).sort().join(' ');
    for (const language of ['ru', 'uk']) {
      assertEqual(Object.keys(getOcrStrings(language)).sort().join(' '), english, `${language} keys`);
    }
  });

  await check('a raster keeps the displayed pixels with one transform back to them', async () => {
    const source = document.createElement('canvas');
    source.width = 200;
    source.height = 100;
    const context = source.getContext('2d');
    paint(context, paper, 0, 0, 100, 100);
    paint(context, ink, 100, 0, 100, 100);
    const raster = await makeOcrRaster(source, { x: 50, y: 0, width: 50, height: 100 });
    assertEqual(`${raster.canvas.width}x${raster.canvas.height}`, '100x100', 'cropped raster');
    assertEqual(`${raster.source.width}x${raster.source.height}`, '200x100', 'source size');
    assertEqual(raster.image.type, 'image/png', 'raster image');
    const corner = raster.toDisplay.transformPoint(new DOMPoint(100, 100));
    assertEqual(`${corner.x},${corner.y}`, '200,100', 'transform back to the picture');
    const pixel = raster.canvas.getContext('2d').getImageData(10, 10, 1, 1).data;
    assertEqual([...pixel.slice(0, 3)].join(','), ink.join(','), 'cropped pixels');
    const file = await new Promise((resolve) => source.toBlob(resolve, 'image/png'));
    const whole = await makeOcrRaster(file);
    assertEqual(`${whole.canvas.width}x${whole.canvas.height}`, '200x100', 'a file is read at its own size');
  });

  await check('plates take the picture\'s own paper and ink on a canvas the size of the raster', () => {
    const picture = linePicture();
    const raster = { canvas: picture, source: { width: 240, height: 120 }, toDisplay: new DOMMatrix().scale(2) };
    const result = { lines: [{ box: lineBox, wordHeights: [24, 26, 24], confidence: 88 }], translations: ['Hello'] };
    const overlay = document.createElement('canvas');
    const layout = paintRasterOverlay(overlay, raster, result);
    assertEqual(`${overlay.width}x${overlay.height}`, '240x120', 'overlay canvas');
    const { plate } = layout[0];
    assert(plate, 'plate laid out');
    assertEqual(plate.paper.join(','), paper.join(','), 'paper sampled outside the line');
    assertEqual(plate.ink.join(','), ink.join(','), 'ink sampled inside the line');
    const painted = overlay.getContext('2d').getImageData(plate.x, plate.y, plate.width, plate.height).data;
    assertEqual([...painted.slice(0, 3)].join(','), paper.join(','), 'plate painted in paper');
    let inked = 0;
    for (let i = 0; i < painted.length; i += 4) if (painted[i] < 128) inked += 1;
    assert(inked > 0, 'text painted in ink');
    const described = describeOverlay(raster, result, layout);
    assertEqual(JSON.stringify(described.blocks[0].box), '{"x":40,"y":40,"width":320,"height":60}', 'display-space box');
    assert(!JSON.stringify(described).includes('Hello'), 'diagnostics keep the text out');
  });

  await check('the pack store verifies, keeps and removes a pack in this browser\'s IndexedDB', async () => {
    const good = new TextEncoder().encode('smoke pack model bytes');
    const pack = {
      id: 'smoke-pack', type: 'ocr', language: 'en', code: 'eng', revision: '1', engine: 'tesseract/7', license: 'Apache-2.0',
      artifacts: [{ role: 'model', name: 'smoke.traineddata', url: 'https://packs.invalid/smoke.traineddata', size: good.byteLength, sha256: await sha256(good) }],
    };
    let body = good;
    const store = createOcrPackStore({ fetchPack: async () => new Response(body) });
    assert(store.available, 'IndexedDB and SubtleCrypto present');
    await store.remove(pack);
    assertEqual(await store.status(pack), 'available', 'starts available');
    await store.install(pack);
    assertEqual(await store.status(pack), 'ready', 'ready after a verified download');
    assertEqual(new TextDecoder().decode((await store.open(pack)).model), 'smoke pack model bytes', 'stored bytes');
    const update = { ...pack, revision: '2' };
    body = new TextEncoder().encode('smoke pack model bytez');
    let refused = '';
    try {
      await store.install(update);
    } catch (error) {
      refused = error.message;
    }
    assertEqual(refused, 'ocrIntegrity', 'a corrupt update is refused');
    assertEqual(await store.status(update), 'update', 'the prior revision stays usable');
    await store.install(update, { importFiles: [new File([good], 'opaque-host-name.bin')] });
    assertEqual(await store.status(update), 'ready', 'an imported file is matched by size and digest');
    await store.remove(update);
    assertEqual(await store.status(update), 'available', 'removed');
  });

  await check('the vendored Tesseract worker loads its core in this browser', async () => {
    const corePath = new URL('../web/vendor/tesseract/tesseract-core-lstm.wasm.js', import.meta.url).href;
    const answer = await workerCall(
      new URL('../web/vendor/tesseract/worker.min.js', import.meta.url),
      { jobId: 'smoke-load', workerId: 'smoke', action: 'load', payload: { options: { lstmOnly: true, corePath, logging: false } } },
      (data) => {
        if (data?.jobId !== 'smoke-load' || data.status === 'progress') return false;
        return data.status === 'resolve' || new Error(`load ${data.status}: ${data.data}`);
      },
    );
    assertEqual(answer.data?.loaded, true, 'core loaded');
  });

  await check('the vendored Bergamot worker initializes in this browser', async () => {
    const answer = await workerCall(
      new URL('../web/vendor/bergamot/worker/translator-worker.js', import.meta.url),
      { id: 1, name: 'initialize', args: [{ useNativeIntGemm: false }] },
      (data) => {
        if (data?.id !== 1) return false;
        return !data.error || new Error(`initialize: ${data.error.message ?? data.error.name}`);
      },
    );
    assert(!answer.error, 'initialized');
  });

  await check('T translates the picture, then hides and shows the translation; a turned picture clears it', async () => {
    const strings = getOcrStrings('en');
    const image = new Image();
    image.alt = '';
    image.src = linePicture().toDataURL('image/png');
    await image.decode();
    const line = { text: 'Bonjour', box: lineBox, wordHeights: [24, 26, 24], confidence: 90 };
    const calls = [];
    const session = {
      available: true, languages: ['en', 'ru', 'uk'], from: 'auto', to: 'uk', autoViewer: false,
      async recognize(raster, language) {
        calls.push(`recognize ${raster.canvas.width}x${raster.canvas.height} ${language}`);
        const size = { width: raster.canvas.width, height: raster.canvas.height };
        return { lines: [line], discarded: [], text: line.text, source: 'assumed', verdict: 'en', language: 'en', image: size };
      },
      async translate(result, target) {
        calls.push(`translate ${result.language}>${target}`);
        return { ...result, target, translations: ['Привіт'], translated: 'Привіт' };
      },
    };
    const viewer = createViewerOcr(session, strings);
    const stage = document.createElement('div');
    stage.append(image);
    host.append(stage, viewer.region);
    const status = viewer.region.querySelector('[role="status"]');
    const transcript = viewer.region.querySelector('.ocr-transcript');
    const press = (shiftKey = false) => viewer.handleKey(new KeyboardEvent('keydown', { code: 'KeyT', key: shiftKey ? 'T' : 't', shiftKey }));
    try {
      viewer.attach(image, stage);
      viewer.align(image, { rotated: false, stereo: false });
      const canvas = stage.querySelector('canvas.ocr-overlay');
      assert(press(), 'T is handled');
      await waitFor(() => canvas && !canvas.hidden, 'overlay painted');
      assertEqual(calls.join(' | '), 'recognize 240x120 auto | translate en>uk', 'recognize, then translate');
      assertEqual(`${canvas.width}x${canvas.height}`, '240x120', 'overlay matches the raster');
      const cards = [...transcript.querySelectorAll('h3')].map((heading) => heading.textContent).join(' | ');
      assertEqual(cards, `${strings.ocrTranslation} | ${strings.ocrOriginal}`, 'transcript cards');
      assert(press(), 'second T is handled');
      assert(canvas.hidden && transcript.hidden, 'second T hides the translation');
      assertEqual(status.textContent, strings.ocrOverlayHidden, 'hiding is announced');
      press();
      assert(!canvas.hidden && !transcript.hidden, 'third T shows it again');
      viewer.align(image, { rotated: true, stereo: false });
      assert(canvas.hidden && transcript.hidden, 'a turned picture clears the overlay');
      assert(viewer.buttons.every((button) => button.disabled), 'controls disabled while turned');
      assertEqual(status.textContent, strings.ocrImageMode, 'the reason is shown');
      assert(!press(), 'T is not taken while turned');
    } finally {
      stage.remove();
      viewer.region.remove();
    }
  });

  const win = await loadPage('#/ocr');
  const doc = win.document;
  await waitFor(() => doc.querySelector('main[data-surface="ocr"] #ocr-packs'), '#/ocr mounted', 20).catch(() => {});
  const appStrings = getOcrStrings(doc.documentElement.lang || 'en');

  await check('#/ocr labels every field and keeps Apply disabled until a picture is chosen', () => {
    assert(doc.querySelector('main[data-surface="ocr"]'), 'ocr surface mounted');
    const picker = doc.getElementById('ocr-image');
    assert(picker?.type === 'file' && picker.closest('label'), 'labelled image picker');
    const crop = doc.getElementById('ocr-crop');
    assertEqual(crop?.querySelector('legend')?.textContent, appStrings.ocrCrop, 'crop legend');
    const bounds = [...crop.querySelectorAll('input[type="number"]')];
    assertEqual(bounds.length, 4, 'crop bounds');
    assert(bounds.every((input) => input.closest('label')?.textContent.trim()), 'every bound labelled');
    const source = doc.getElementById('ocr-source');
    const target = doc.getElementById('ocr-target');
    assertEqual([...source.options].map(({ value }) => value).join(' '), 'auto en ru uk', 'recognition languages');
    assertEqual([...target.options].map(({ value }) => value).join(' '), 'en ru uk', 'translation languages');
    assert(source.closest('label') && target.closest('label'), 'language fields labelled');
    assert(doc.querySelector('[data-command="ocr.apply"]')?.disabled, 'Apply waits for a picture');
  });

  await check('each language pack states its status, host, size and licence in words', async () => {
    const packRows = () => [...doc.querySelectorAll('#ocr-packs .ocr-pack')];
    assertEqual(packRows().length, ocrPacks.length, 'one row per pack');
    const states = new Set(['ocrStateAvailable', 'ocrStateDownloading', 'ocrStateReady', 'ocrStateUpdate', 'ocrStateUnavailable'].map((key) => appStrings[key]));
    await waitFor(() => packRows().every((row) => states.has(row.querySelector('[role="status"]').textContent)), 'pack states shown');
    const rows = packRows();
    rows.forEach((row, index) => {
      const pack = ocrPacks[index];
      const title = row.querySelector('strong').textContent;
      const source = row.querySelector('.ocr-pack-source').textContent;
      assert(source.startsWith(new URL(pack.artifacts[0].url).origin) && source.includes('MB') && source.includes(pack.license), `${pack.id} source line`);
      const labels = [...row.querySelectorAll('button')].map((button) => button.getAttribute('aria-label') ?? '');
      assert(labels.length >= 4 && labels.every((label) => label.endsWith(`: ${title}`)), `${pack.id} actions name the pack`);
    });
    assertEqual(rows[0].querySelector('[role="status"]').textContent, appStrings.ocrStateAvailable, 'a fresh profile has no packs');
    assert(rows[0].querySelector('[data-command="ocr.removePack"]').disabled, 'nothing to remove');
  });

  await check('a chosen picture enables Apply, and reading without packs names the fix', async () => {
    const picker = doc.getElementById('ocr-image');
    const png = await new Promise((resolve) => linePicture().toBlob(resolve, 'image/png'));
    const transfer = new win.DataTransfer();
    transfer.items.add(new win.File([png], 'smoke.png', { type: 'image/png' }));
    picker.files = transfer.files;
    picker.dispatchEvent(new win.Event('change'));
    const apply = () => doc.querySelector('[data-command="ocr.apply"]');
    assert(!doc.querySelector('.ocr-crop-preview').hidden, 'preview shown');
    assert(!apply().disabled, 'Apply enabled');
    apply().click();
    await waitFor(() => doc.getElementById('ocr-status')?.textContent === appStrings.ocrMissingPack, 'missing-pack message');
    await waitFor(() => !apply().disabled, 'Apply ready again');
  });

  await navigate(win, '#/ocr?packs');
  await check('the #/ocr?packs link from Settings and notices focuses the language packs', async () => {
    await waitFor(() => doc.activeElement?.id === 'ocr-packs', 'language packs focused');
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
