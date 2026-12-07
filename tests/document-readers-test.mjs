import assert from 'node:assert/strict';
import { zipSync, unzipSync } from '../web/vendor/fflate/browser.js';
import { createDecodeCache } from '../web/data/decode-cache.js';
import { decodeJxlImage, isJxlBytes, isJxlName } from '../web/data/image-codecs.js';
import { createPdfReader } from '../web/app/pdf-reader.js';
import { createEpubReader, sanitizeEpubHtml } from '../web/app/epub-reader.js';
import {
  createTextReader,
  decodeBytesWithEncoding,
  detectBinaryBytes,
  escapeControlCharacters,
  parseMarkdownBlocks,
  searchText,
  tokenizeSyntaxLine,
} from '../web/app/text-reader.js';
import {
  classifyHtmlHref,
  createHtmlReader,
  resolveSafeLocalPath,
  sanitizeHtmlForSandbox,
} from '../web/app/html-reader.js';
import { createReadAloud, listLocalVoices } from '../web/app/read-aloud.js';

function createMemoryStore() {
  const map = new Map();
  return {
    readValue(key, fallback) {
      return map.has(key) ? map.get(key) : fallback;
    },
    writeValue(key, value) {
      map.set(key, value);
      return true;
    },
  };
}

function createMemoryOpfsStorage() {
  const dirs = new Map();
  return {
    async getDirectory() {
      return {
        async getDirectoryHandle(name, { create = false } = {}) {
          if (!dirs.has(name) && !create) throw Object.assign(new Error('NotFound'), { name: 'NotFoundError' });
          if (!dirs.has(name)) dirs.set(name, new Map());
          const files = dirs.get(name);
          return {
            async getFileHandle(fName, { create: fCreate = false } = {}) {
              if (!files.has(fName)) {
                if (!fCreate) throw Object.assign(new Error('NotFound'), { name: 'NotFoundError' });
                files.set(fName, new Uint8Array(0));
              }
              return {
                async getFile() {
                  const data = files.get(fName);
                  return {
                    size: data.byteLength,
                    async arrayBuffer() { return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength); },
                    async text() { return new TextDecoder().decode(data); },
                  };
                },
                async createWritable() {
                  let buf = new Uint8Array(0);
                  return {
                    async write(chunk) {
                      buf = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : new Uint8Array(chunk);
                    },
                    async close() { files.set(fName, buf); },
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
}

function makeMockCanvas(w = 600, h = 800) {
  const ops = [];
  return {
    width: w,
    height: h,
    ops,
    getContext() {
      return {
        font: '16px serif',
        fillStyle: '',
        textBaseline: 'top',
        measureText(text) { return { width: String(text).length * 8 }; },
        fillRect(x, y, rw, rh) { ops.push({ op: 'rect', x, y, rw, rh }); },
        fillText(text, x, y) { ops.push({ op: 'text', text, x, y }); },
      };
    },
    toBlob(cb, mime) {
      cb({
        type: mime,
        async arrayBuffer() { return new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer; },
      });
    },
  };
}

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok ${name}`);
}

await check('JXL detection, native-first, decode-cache reuse, and WASM fallback', async () => {
  assert.equal(isJxlName('photo.JXL'), true);
  assert.equal(isJxlName('photo.jpg'), false);
  const codestream = new Uint8Array([0xff, 0x0a, 0x01, 0x02]);
  const container = new Uint8Array([0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a, 0x01]);
  assert.equal(isJxlBytes(codestream), true);
  assert.equal(isJxlBytes(container), true);
  assert.equal(isJxlBytes(new Uint8Array([0x89, 0x50])), false);

  let wasmCalls = 0;
  const nativeHit = await decodeJxlImage(codestream, {
    nativeDecode: async () => ({ width: 4, height: 4 }),
    wasmDecode: async () => { wasmCalls += 1; return new Uint8Array([1]); },
  });
  assert.equal(nativeHit.ok, true);
  assert.equal(nativeHit.mode, 'native');
  assert.equal(wasmCalls, 0);

  const storage = createMemoryOpfsStorage();
  const cache = createDecodeCache({ storage, getBudgetMb: () => 4 });
  const firstFallback = await decodeJxlImage(codestream, {
    nativeDecode: async () => null,
    wasmDecode: async () => {
      wasmCalls += 1;
      return { pngBytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), width: 2, height: 2 };
    },
    decodeCache: cache,
    budgetMb: 4,
  });
  assert.equal(firstFallback.ok, true);
  assert.equal(firstFallback.mode, 'wasm');
  assert.equal(wasmCalls, 1);

  const cachedHit = await decodeJxlImage(codestream, {
    nativeDecode: async () => null,
    wasmDecode: async () => { wasmCalls += 1; return new Uint8Array([9]); },
    decodeCache: cache,
    budgetMb: 4,
  });
  assert.equal(cachedHit.ok, true);
  assert.equal(cachedHit.mode, 'cache');
  assert.equal(wasmCalls, 1);

  const failed = await decodeJxlImage(codestream, {
    nativeDecode: async () => null,
    wasmDecode: async () => { throw new Error('corrupt'); },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'imageDecodeUnavailable');
});

await check('EPUB reader parses real fflate ZIP, strips scripts, searches across chapters, and rasterizes', async () => {
  const enc = new TextEncoder();
  const epubBytes = zipSync({
    'META-INF/container.xml': enc.encode(
      '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ),
    'OEBPS/content.opf': enc.encode(
      '<package><metadata><dc:title>Sample Book</dc:title></metadata><manifest>' +
      '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>' +
      '<item id="c1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>' +
      '<item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>' +
      '</manifest><spine toc="ncx"><itemref idref="c1"/><itemref idref="c2"/></spine></package>',
    ),
    'OEBPS/toc.ncx': enc.encode(
      '<ncx><navMap><navPoint><navLabel><text>Intro</text></navLabel><content src="text/ch1.xhtml"/></navPoint>' +
      '<navPoint><navLabel><text>Finale</text></navLabel><content src="text/ch2.xhtml"/></navPoint></navMap></ncx>',
    ),
    'OEBPS/text/ch1.xhtml': enc.encode(
      '<html><body><h1>Intro</h1><p onclick="evil()">Alpha beacon line.</p><script>alert(1)</script></body></html>',
    ),
    'OEBPS/text/ch2.xhtml': enc.encode(
      '<html><body><h1>Finale</h1><p>Second chapter has Beacon word too.</p></body></html>',
    ),
  });

  const store = createMemoryStore();
  const reader = await createEpubReader({ bytes: epubBytes, fileName: 'book.epub', unzip: unzipSync, store });
  assert.equal(reader.status, 'ready');
  assert.equal(reader.title, 'Sample Book');
  assert.equal(reader.chapterCount, 2);
  assert.equal(reader.chapters[0].title, 'Intro');
  assert.equal(reader.chapters[1].title, 'Finale');
  assert.equal(reader.chapters[0].safeHtml.includes('<script'), false);
  assert.equal(reader.chapters[0].safeHtml.includes('onclick'), false);

  const hits = reader.search('beacon');
  assert.equal(hits.length, 2);
  assert.equal(hits[0].chapterIndex, 0);
  assert.equal(hits[1].chapterIndex, 1);
  reader.nextMatch();
  assert.equal(reader.currentChapter, 1);

  reader.theme = 'sepia';
  reader.fontFamily = 'sans';
  reader.fontSizePx = 20;
  const canvas = makeMockCanvas(720, 600);
  const painted = reader.renderChapterToCanvas(canvas);
  assert.equal(painted.chapterIndex, 1);
  assert.ok(canvas.ops.some((op) => op.op === 'text' && op.text.includes('Finale')));
  assert.equal(sanitizeEpubHtml('<a href="javascript:alert(1)">x</a>').includes('javascript:'), false);
  reader.dispose();
});

await check('PDF reader handles password challenge, last-page restore, links, search, and JPG export', async () => {
  const store = createMemoryStore();
  const savedFiles = [];
  const fakeRef = { num: 2 };
  const fakePdfjs = {
    PasswordResponses: { NEED_PASSWORD: 1, INCORRECT_PASSWORD: 2 },
    getDocument(params) {
      return {
        promise: (async () => {
          if (!params.password) throw Object.assign(new Error('Need pw'), { name: 'PasswordException', code: 1 });
          if (params.password !== 'secret') throw Object.assign(new Error('Wrong pw'), { name: 'PasswordException', code: 2 });
          return {
            numPages: 2,
            async getPage(num) {
              return {
                getViewport({ scale }) {
                  return {
                    width: 400 * scale,
                    height: 600 * scale,
                    convertToViewportRectangle: (r) => r,
                  };
                },
                render() { return { promise: Promise.resolve() }; },
                async getTextContent() {
                  return { items: [{ str: num === 1 ? 'Page one hello' : 'Page two world hello' }] };
                },
                async getAnnotations() {
                  return num === 1
                    ? [
                        { subtype: 'Link', dest: [fakeRef], rect: [0, 0, 10, 10] },
                        { subtype: 'Link', url: 'https://example.org/doc', rect: [10, 10, 20, 20] },
                      ]
                    : [];
                },
              };
            },
            async getPageIndex(ref) { return ref === fakeRef ? 1 : 0; },
            async destroy() {},
          };
        })(),
      };
    },
  };

  const locked = await createPdfReader({
    bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
    fileName: 'manual.pdf',
    fileSize: 4,
    pdfjsLib: fakePdfjs,
    store,
    saveFile: (name, bytes) => savedFiles.push({ name, bytes }),
  });
  assert.equal(locked.status, 'password');
  const bad = await locked.submitPassword('nope');
  assert.equal(bad.status, 'password');
  assert.equal(bad.wrongPassword, true);
  const ok = await locked.submitPassword('secret');
  assert.equal(ok.status, 'ready');
  assert.equal(locked.pageCount, 2);

  const canvas = makeMockCanvas();
  const rendered = await locked.renderPage(1, canvas);
  assert.equal(rendered.links.length, 2);
  assert.equal(rendered.links[0].targetPage, 2);
  assert.equal(rendered.links[1].externalUrl, 'https://example.org/doc');

  const hits = await locked.search('hello');
  assert.equal(hits.length, 2);
  locked.nextMatch();
  assert.equal(locked.currentPage, 2);

  const exp = await locked.exportPageAsJpg(canvas, 2);
  assert.equal(exp.ok, true);
  assert.equal(savedFiles[0].name, 'manual-page-2.jpg');
  await locked.dispose();

  // Reopen restores last page = 2
  const reopened = await createPdfReader({
    bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
    fileName: 'manual.pdf',
    fileSize: 4,
    pdfjsLib: fakePdfjs,
    store,
  });
  await reopened.submitPassword('secret');
  assert.equal(reopened.currentPage, 2);
  await reopened.dispose();
});

await check('Text reader handles binary detection, escaping, encodings, syntax, regex, and boundary chunks', async () => {
  assert.equal(detectBinaryBytes(new Uint8Array([0x41, 0x00, 0x42])), true);
  assert.equal(detectBinaryBytes(new Uint8Array([0xff, 0xfe, 0x41, 0x00])), false);
  assert.equal(escapeControlCharacters('A\x00B\x07\nC'), 'A\\x00B\\x07\nC');

  const refused = await createTextReader({
    bytes: new Uint8Array([0x41, 0x00, 0x42]),
    fileName: 'blob.bin',
    allowBinary: false,
  });
  assert.equal(refused.status, 'binary-refused');

  const binAllowed = await createTextReader({
    bytes: new Uint8Array([0x41, 0x00, 0x42]),
    fileName: 'blob.bin',
    allowBinary: true,
  });
  assert.equal(binAllowed.status, 'ready');
  assert.equal(binAllowed.text, 'A\\x00B');

  // Windows-1251 "Привет"
  const win1251 = new Uint8Array([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]);
  assert.equal(decodeBytesWithEncoding(win1251, 'windows-1251').text, 'Привет');
  assert.equal(decodeBytesWithEncoding(new Uint8Array([0xff, 0xfe]), 'utf-8').hadDecodeErrors, true);

  const tokens = tokenizeSyntaxLine('const x = "hi"; // note', 'js');
  assert.ok(tokens.some((t) => t.kind === 'keyword' && t.text === 'const'));
  assert.ok(tokens.some((t) => t.kind === 'string' && t.text === '"hi"'));
  assert.ok(tokens.some((t) => t.kind === 'comment'));

  const md = parseMarkdownBlocks('# Title\n- item\n```\ncode\n```');
  assert.equal(md[0].kind, 'heading');
  assert.equal(md[1].kind, 'listItem');
  assert.equal(md[2].kind, 'code');

  assert.equal(searchText('cat catalog', 'cat', { wholeWord: true }).matches.length, 1);
  assert.equal(searchText('abc', '[unclosed', { regex: true }).ok, false);

  // Boundary spanning search across 256-byte chunk boundary
  const prefix = 'a'.repeat(253);
  const full = `${prefix}TOKEN_BOUNDARY_${'b'.repeat(200)}`;
  const reader = await createTextReader({
    bytes: new TextEncoder().encode(full),
    fileName: 'large.log',
    chunkBytes: 256,
    overlapBytes: 64,
  });
  assert.equal(reader.chunkCount, 2);
  const boundarySearch = await reader.searchAcrossChunks('TOKEN_BOUNDARY', { wholeWord: false });
  assert.equal(boundarySearch.ok, true);
  assert.equal(boundarySearch.matches.length, 1);
  assert.equal(boundarySearch.matches[0].chunkIndex, 0);
});

await check('HTML reader isolates scripts, prevents path escape, and supports history and search', async () => {
  assert.equal(classifyHtmlHref('https://example.com').kind, 'external');
  assert.equal(classifyHtmlHref('javascript:alert(1)').kind, 'blocked');
  assert.deepEqual(resolveSafeLocalPath(['sub'], '../about.html'), ['about.html']);
  assert.equal(resolveSafeLocalPath(['sub'], '../../escape.html'), null);
  assert.equal(resolveSafeLocalPath([], '/etc/passwd'), null);

  const sanitized = sanitizeHtmlForSandbox(
    '<html><head><meta http-equiv="refresh" content="0;url=https://evil"></head>' +
    '<body onload="x()"><script>bad()</script><img src="pic.png"><a href="next.html">Next</a><a href="https://ext.org">Ext</a></body></html>',
  );
  assert.equal(sanitized.safeHtml.includes('<script'), false);
  assert.equal(sanitized.safeHtml.includes('onload='), false);
  assert.equal(sanitized.safeHtml.includes('http-equiv="refresh"'), false);
  assert.ok(sanitized.safeHtml.includes('Content-Security-Policy'));
  assert.deepEqual(sanitized.missingResources, ['pic.png']);
  assert.deepEqual(sanitized.externalLinks, ['https://ext.org']);

  const reader = await createHtmlReader({
    fileName: 'index.html',
    initialHtml: '<h1>Home</h1><p>Hello needle world</p>',
    hasFolderGrant: true,
    resolveLocalFile: async (segments) => {
      if (segments.join('/') === 'page2.html') {
        return { text: '<h1>Page 2</h1><p>Second page</p>' };
      }
      return null;
    },
  });
  assert.equal(reader.search('needle').length, 1);
  const nav = await reader.openLocal('page2.html');
  assert.equal(nav.ok, true);
  assert.equal(reader.canBack, true);
  reader.back();
  assert.equal(reader.current.fileName, 'index.html');
  assert.equal(reader.canForward, true);
  reader.forward();
  assert.equal(reader.current.fileName, 'page2.html');
  const escaped = await reader.openLocal('../outside.html');
  assert.equal(escaped.ok, false);
  assert.equal(escaped.reason, 'outside-grant');
  reader.dispose();
});

await check('Read aloud selects strictly localService voices and exposes disabled reason when absent', async () => {
  const remoteOnlySynth = {
    getVoices() {
      return [{ name: 'Cloud', voiceURI: 'cloud', lang: 'en-US', localService: false }];
    },
    speak() {},
    cancel() {},
  };
  assert.equal(listLocalVoices(remoteOnlySynth).length, 0);
  const unavailable = createReadAloud({
    synth: remoteOnlySynth,
    Utterance: class {},
  });
  assert.equal(unavailable.getState().available, false);
  assert.equal(unavailable.getState().reasonKey, 'readAloudUnavailable');
  assert.equal(unavailable.speak('Hello').ok, false);

  const spoken = [];
  let cancelled = 0;
  class FakeUtterance {
    constructor(text) { this.text = text; }
  }
  const localSynth = {
    getVoices() {
      return [
        { name: 'Cloud', voiceURI: 'cloud', lang: 'en-US', localService: false },
        { name: 'Local EN', voiceURI: 'local-en', lang: 'en-US', localService: true },
      ];
    },
    speak(utt) {
      spoken.push(utt);
      utt.onend?.();
    },
    cancel() { cancelled += 1; },
  };
  const ready = createReadAloud({ synth: localSynth, Utterance: FakeUtterance, language: 'en' });
  assert.equal(ready.getState().available, true);
  assert.equal(ready.getState().selectedVoiceUri, 'local-en');
  const res = ready.speak('First sentence. Second sentence.');
  assert.equal(res.ok, true);
  assert.equal(spoken[0].voice.voiceURI, 'local-en');
  ready.dispose();
  assert.ok(cancelled >= 1);
});

console.log(`DOCUMENT-READERS: PASS (${passed} checks)`);
