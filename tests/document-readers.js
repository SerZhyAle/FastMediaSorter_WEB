import { zipSync, unzipSync } from '../web/vendor/fflate/browser.js';
import { createDecodeCache } from '../web/data/decode-cache.js';
import { decodeJxlImage, isJxlBytes, isJxlName } from '../web/data/image-codecs.js';
import { createPdfReader } from '../web/app/pdf-reader.js';
import { createEpubReader } from '../web/app/epub-reader.js';
import { createTextReader, detectBinaryBytes, escapeControlCharacters, searchText, tokenizeSyntaxLine } from '../web/app/text-reader.js';
import { createHtmlReader, resolveSafeLocalPath, sanitizeHtmlForSandbox } from '../web/app/html-reader.js';
import { createReadAloud, listLocalVoices } from '../web/app/read-aloud.js';
import { getReaderStrings } from '../web/app/reader-strings.js';
import { helpEntries } from '../web/app/help.js';
import { missingHelpTexts } from '../web/app/help-text.js';
import { createViewerOcr } from '../web/ui/viewer-ocr.js';
import { createOcrSession } from '../web/app/ocr-session.js';
import { getOcrStrings } from '../web/app/ocr-strings.js';

const declaredChecks = 9;
const smokeClock = 'real';

const results = document.getElementById('results');
const stage = document.getElementById('stage');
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

function buildMinimalPdf(text) {
  const safe = String(text).replace(/[()\\]/gu, '');
  const stream = `BT /F1 18 Tf 40 720 Td (${safe}) Tj ET`;
  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 800] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj\n',
    '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n',
    `5 0 obj << /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(pdf.length);
    pdf += obj;
  }
  const xrefPos = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

async function run() {
  await check('decode cache respects budget 0 and evicts oldest entries', async () => {
    const dirs = new Map();
    const memStorage = {
      async getDirectory() {
        return {
          async getDirectoryHandle(name, { create = false } = {}) {
            if (!dirs.has(name) && !create) throw Object.assign(new Error('NF'), { name: 'NotFoundError' });
            if (!dirs.has(name)) dirs.set(name, new Map());
            const files = dirs.get(name);
            return {
              async getFileHandle(fName, { create: fc = false } = {}) {
                if (!files.has(fName)) {
                  if (!fc) throw Object.assign(new Error('NF'), { name: 'NotFoundError' });
                  files.set(fName, new Uint8Array(0));
                }
                return {
                  async getFile() {
                    const b = files.get(fName);
                    return { size: b.byteLength, async arrayBuffer() { return b.buffer.slice(0); }, async text() { return new TextDecoder().decode(b); } };
                  },
                  async createWritable() {
                    let next = new Uint8Array(0);
                    return {
                      async write(c) { next = typeof c === 'string' ? new TextEncoder().encode(c) : new Uint8Array(c); },
                      async close() { files.set(fName, next); },
                    };
                  },
                };
              },
              async removeEntry(fName) { files.delete(fName); },
            };
          },
        };
      },
    };
    const disabled = createDecodeCache({ storage: memStorage, getBudgetMb: () => 0 });
    const k0 = await disabled.makeKey(new Uint8Array([1, 2]), 'jxl', 's1');
    assert((await disabled.put(k0, new Uint8Array([3]))).reason === 'disabled', 'budget 0 disabled');

    let tick = 10;
    const capped = createDecodeCache({ storage: memStorage, getBudgetMb: () => 1, now: () => (tick += 5) });
    const block = new Uint8Array(450 * 1024).fill(1);
    await capped.put('a', block);
    await capped.put('b', block);
    await capped.put('c', block);
    assert((await capped.get('a')) === null, 'oldest entry evicted');
    assert((await capped.get('c')) !== null, 'newest entry retained');
  });

  await check('JXL fallback loads vendored jxl_wasm and reports unavailable on invalid input', async () => {
    assert(isJxlName('sample.jxl'), 'jxl extension');
    assert(isJxlBytes(new Uint8Array([0xff, 0x0a, 0x00])), 'jxl codestream signature');
    const invalid = await decodeJxlImage(new Uint8Array([0xff, 0x0a, 0x00, 0x00]), {
      nativeDecode: async () => null,
    });
    assert(!invalid.ok && invalid.reason === 'imageDecodeUnavailable', 'invalid JXL yields capability key');
  });

  await check('PDF.js vendored display layer opens, renders, searches, and exports JPG', async () => {
    const pdfBytes = buildMinimalPdf('SmokePdfToken');
    const reader = await createPdfReader({ bytes: pdfBytes, fileName: 'smoke.pdf' });
    assert(reader.status === 'ready', `pdf status ${reader.status}`);
    assert(reader.pageCount === 1, 'one page');
    const canvas = document.createElement('canvas');
    stage.append(canvas);
    const rendered = await reader.renderPage(1, canvas);
    assert(rendered && rendered.width > 0 && rendered.height > 0, 'rendered PDF page');
    const hits = await reader.search('SmokePdfToken');
    assert(hits.length === 1, 'found PDF text');
    const blobOk = await new Promise((resolve) => canvas.toBlob((b) => resolve(Boolean(b && b.size > 0)), 'image/jpeg', 0.9));
    assert(blobOk, 'JPEG export blob generated');
    await reader.dispose();
  });

  await check('EPUB reader opens fflate archive, strips scripts, searches chapters, and rasterizes', async () => {
    const enc = new TextEncoder();
    const epub = zipSync({
      'META-INF/container.xml': enc.encode('<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>'),
      'OEBPS/content.opf': enc.encode('<package><metadata><dc:title>SmokeBook</dc:title></metadata><manifest><item id="c1" href="ch1.xhtml"/></manifest><spine><itemref idref="c1"/></spine></package>'),
      'OEBPS/ch1.xhtml': enc.encode('<html><body><h1>Ch1</h1><p>SmokeEpubToken</p><script>x()</script></body></html>'),
    });
    const reader = await createEpubReader({ bytes: epub, fileName: 'smoke.epub', unzip: unzipSync });
    assert(reader.status === 'ready' && reader.chapterCount === 1, 'epub loaded');
    assert(!reader.chapters[0].safeHtml.includes('<script'), 'script stripped');
    assert(reader.search('SmokeEpubToken').length === 1, 'epub search matched');
    const canvas = document.createElement('canvas');
    stage.append(canvas);
    const painted = reader.renderChapterToCanvas(canvas);
    assert(painted && canvas.width > 0 && canvas.height > 0, 'chapter rasterized');
    reader.dispose();
  });

  await check('Text reader handles encoding, syntax tokens, regex, chunk boundaries, and binary opt-in', async () => {
    const binBytes = new Uint8Array([0x41, 0x00, 0x42]);
    assert(detectBinaryBytes(binBytes), 'binary detected');
    assert(escapeControlCharacters('A\x00B') === 'A\\x00B', 'control escaped');
    const refused = await createTextReader({ bytes: binBytes, fileName: 'x.bin', allowBinary: false });
    assert(refused.status === 'binary-refused', 'binary refused by default');
    const tokens = tokenizeSyntaxLine('const n = 42;', 'js');
    assert(tokens.some((t) => t.kind === 'keyword'), 'syntax tokens');
    assert(!searchText('abc', '[bad', { regex: true }).ok, 'invalid regex flagged');

    const chunked = await createTextReader({
      bytes: new TextEncoder().encode(`${'x'.repeat(252)}SPAN_HIT${'y'.repeat(120)}`),
      fileName: 'big.txt',
      chunkBytes: 256,
      overlapBytes: 64,
    });
    const span = await chunked.searchAcrossChunks('SPAN_HIT');
    assert(span.ok && span.matches.length === 1, 'chunk boundary hit preserved');
  });

  await check('HTML reader enforces sandbox CSP, rejects path traversal, and keeps navigation history', async () => {
    assert(resolveSafeLocalPath(['a'], '../../x.html') === null, 'traversal blocked');
    const clean = sanitizeHtmlForSandbox('<script>alert(1)</script><p>Hi</p>');
    assert(!clean.safeHtml.includes('<script') && clean.safeHtml.includes('Content-Security-Policy'), 'CSP enforced');
    const reader = await createHtmlReader({
      fileName: 'index.html',
      initialHtml: '<p>Index</p>',
      hasFolderGrant: true,
      resolveLocalFile: async (segs) => (segs.join('/') === 'two.html' ? { text: '<p>Two</p>' } : null),
    });
    assert((await reader.openLocal('two.html')).ok, 'navigated local');
    assert(reader.canBack && reader.back().fileName === 'index.html', 'history back');
    assert(reader.canForward && reader.forward().fileName === 'two.html', 'history forward');
    reader.dispose();
  });

  await check('Read aloud restricts to localService voices and exposes disabled reason', () => {
    const synth = { getVoices: () => [{ name: 'Remote', voiceURI: 'r', lang: 'en', localService: false }], speak() {}, cancel() {} };
    assert(listLocalVoices(synth).length === 0, 'remote voice excluded');
    const ra = createReadAloud({ synth, Utterance: class {} });
    assert(!ra.getState().available && ra.getState().reasonKey === 'readAloudUnavailable', 'disabled reason');
    ra.dispose();
  });

  await check('F110 viewer-ocr attaches cleanly to a reader raster canvas', () => {
    const ocrSession = createOcrSession({
      store: { available: false, status: async () => 'missing' },
      recoveryStore: null,
      allocator: null,
      runtime: false,
    });
    const viewerOcr = createViewerOcr(ocrSession, getOcrStrings('en'));
    const host = document.createElement('div');
    const raster = document.createElement('canvas');
    raster.width = 200;
    raster.height = 100;
    host.append(raster);
    stage.append(host);
    viewerOcr.attach(raster, host);
    viewerOcr.notifyRasterUpdated();
    assert(host.contains(viewerOcr.canvas), 'overlay canvas attached over raster canvas');
    viewerOcr.clear();
  });

  await check('EN/RU/UK capability strings and help parity hold', () => {
    for (const lang of ['en', 'ru', 'uk']) {
      const s = getReaderStrings(lang);
      assert(Boolean(s.imageDecodeUnavailable && s.readAloudUnavailable && s.decodeStorageUnavailable && s.printUnavailable), `${lang} capability strings`);
    }
    const missing = missingHelpTexts(helpEntries.map((e) => e.id), ['en', 'ru', 'uk']);
    assert(missing.length === 0, `help texts missing: ${missing.join(', ')}`);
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
