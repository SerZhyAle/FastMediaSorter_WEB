// Release-tier check of the real OCR and translation engines (F109-F112; OCR-OVERLAY 1.5 Part C: offline OCR and
// translation including a multi-model pair). It runs the vendored Tesseract.js 7 and Bergamot 0.4.9 workers through
// web/data/ocr-engines.js over the pinned pack bytes and the synthetic pictures of tests/vectors/ocr/, then applies the
// line gates and the rule 10 language verdict of web/app/ocr-session.js. tests/ocr-test.mjs covers the same adapters
// over a stub worker; tests/ocr.html runs the workers in a browser without packs.
//
// Node runs each browser worker script in a worker thread under a minimal WorkerGlobalScope (message events,
// importScripts beside the script, fetch of file: URLs). Nothing is downloaded: the pack files come from a folder,
// matched to web/data/ocr-packs.js by size and SHA-256 whatever their names (the host's opaque names or the catalog's).
//
// Run: node tests/ocr-engines-check.mjs --packs <folder holding the pinned pack files>
// Needs the recognition packs ocr-en, ocr-ru and ocr-uk and the translation packs mt-ru-en and mt-en-uk.
// Exit codes: 0 every check passed, 1 a check failed, 2 could not verify (no folder, a pinned file or a fixture missing,
// or the run passed its time limit).

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker as ThreadWorker } from 'node:worker_threads';

import { judgeOcrRun, readOcrLines, resolveOcrScript } from '../web/app/ocr-session.js';
import { recognizeRaster, translateLines } from '../web/data/ocr-engines.js';
import { ocrPacks, translationPacks } from '../web/data/ocr-packs.js';

const limitSeconds = 60;
const neededPacks = ['ocr-en', 'ocr-ru', 'ocr-uk', 'mt-ru-en', 'mt-en-uk'];

function cannotVerify(reason) {
  console.log(`OCR-ENGINES: CANNOT VERIFY - ${reason}`);
  process.exit(2);
}

const scope = `
const { parentPort, workerData } = require('node:worker_threads');
const { readFileSync } = require('node:fs');
const { readFile } = require('node:fs/promises');
const { dirname, join } = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const vm = require('node:vm');
const script = workerData.script;
const load = (path) => vm.runInThisContext(readFileSync(path, 'utf8'), { filename: path });
globalThis.require = require;
globalThis.self = globalThis;
globalThis.location = pathToFileURL(script);
globalThis.addEventListener = (type, listener) => {
  if (type === 'message') parentPort.on('message', (data) => listener({ data }));
};
globalThis.postMessage = (message) => parentPort.postMessage(message);
globalThis.importScripts = (...urls) => {
  for (const url of urls) load(String(url).startsWith('file:') ? fileURLToPath(url) : join(dirname(script), String(url)));
};
const networkFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (!String(url).startsWith('file:')) return networkFetch(url, options);
  return new Response(await readFile(fileURLToPath(url)), { headers: { 'Content-Type': 'application/wasm' } });
};
load(script);
`;

// The browser Worker interface ocr-engines.js uses, over a Node worker thread.
class ThreadedWorker {
  constructor(url) {
    this.listeners = { message: new Set(), error: new Set(), messageerror: new Set() };
    this.thread = new ThreadWorker(scope, { eval: true, workerData: { script: fileURLToPath(url) } });
    this.thread.on('message', (data) => this.emit('message', { data }));
    this.thread.on('messageerror', (error) => this.emit('messageerror', { data: error }));
    this.thread.on('error', (error) => {
      console.log(`worker error: ${error?.stack ?? error}`);
      this.emit('error', { message: String(error?.message ?? error), preventDefault() {} });
    });
  }

  emit(type, event) {
    for (const listener of this.listeners[type]) listener(event);
  }

  addEventListener(type, listener) {
    this.listeners[type].add(listener);
  }

  postMessage(message) {
    this.thread.postMessage(message);
  }

  terminate() {
    this.thread.terminate();
  }
}

// Pack bytes from a folder, keyed by the pinned SHA-256; only files of a pinned size are hashed.
function folderStore(folder) {
  const sizes = new Set(ocrPacks.flatMap(({ artifacts }) => artifacts.map(({ size }) => size)));
  const byDigest = new Map();
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    const stat = statSync(path);
    if (!stat.isFile() || !sizes.has(stat.size)) continue;
    const bytes = readFileSync(path);
    byDigest.set(createHash('sha256').update(bytes).digest('hex'), bytes);
  }
  for (const id of neededPacks) {
    const pack = ocrPacks.find((candidate) => candidate.id === id);
    const missing = pack.artifacts.find(({ sha256 }) => !byDigest.has(sha256));
    if (missing) cannotVerify(`${id} ${missing.name} (${missing.size} bytes, SHA-256 ${missing.sha256}) is not in ${folder}`);
  }
  return {
    async open(pack) {
      return Object.fromEntries(pack.artifacts.map(({ role, sha256 }) => {
        const bytes = byDigest.get(sha256);
        return [role, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)];
      }));
    },
  };
}

const at = process.argv.indexOf('--packs');
const folder = at > 0 ? process.argv[at + 1] : '';
if (!folder || !existsSync(folder) || !statSync(folder).isDirectory()) {
  cannotVerify('name the folder of the pinned pack files: node tests/ocr-engines-check.mjs --packs <folder>');
}
const fixture = (language) => {
  const path = fileURLToPath(new URL(`vectors/ocr/${language}.png`, import.meta.url));
  if (!existsSync(path)) cannotVerify(`fixture ${path} is missing; run py -3 tests/vectors/ocr/make-fixtures.py`);
  return new Blob([readFileSync(path)], { type: 'image/png' });
};
const pictures = { en: fixture('en'), ru: fixture('ru'), uk: fixture('uk') };
const store = folderStore(folder);
const pack = (id) => ocrPacks.find((candidate) => candidate.id === id);
setTimeout(() => cannotVerify(`no verdict within ${limitSeconds} s`), limitSeconds * 1000).unref();
globalThis.Worker = ThreadedWorker;

const results = [];
let failures = 0;

async function check(name, run) {
  try {
    results.push(`ok ${name}: ${await run()}`);
  } catch (error) {
    failures += 1;
    results.push(`FAIL ${name}: ${error?.message ?? error}`);
  }
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

const letters = (text) => (text.toLowerCase().match(/\p{L}/gu) ?? []).join('');

async function read(language, packIds) {
  const data = await recognizeRaster(pictures[language], packIds.map(pack), store);
  const lines = readOcrLines(data);
  return { ...lines, text: lines.lines.map(({ text }) => text).join('\n') };
}

let russian = null;

await check('1 English picture with the English pack', async () => {
  const result = await read('en', ['ocr-en']);
  expect(letters(result.text) === 'goodmorningfriends', `read "${result.text}"`);
  expect(result.lines.length === 1 && result.lines[0].wordHeights.length === 3, `${result.lines.length} lines kept`);
  return `"${result.text}", confidence ${Math.round(result.lines[0].confidence)}`;
});

await check('2 Russian picture, automatic over the three recognition packs', async () => {
  russian = await read('ru', ['ocr-en', 'ocr-ru', 'ocr-uk']);
  const judged = judgeOcrRun(russian, ['en', 'ru', 'uk']);
  expect(letters(russian.text) === 'мылюбимэтутихуюночь', `read "${russian.text}"`);
  expect(judged.language === 'ru', `verdict ${judged.verdict}, language ${judged.language}`);
  return `"${russian.text}", verdict ${judged.verdict}`;
});

await check('3 Ukrainian picture, automatic over the three recognition packs', async () => {
  const result = await read('uk', ['ocr-en', 'ocr-ru', 'ocr-uk']);
  const judged = judgeOcrRun(result, ['en', 'ru', 'uk']);
  expect(letters(result.text) === 'добрийранокїжакібілка', `read "${result.text}"`);
  expect(judged.language === 'uk', `verdict ${judged.verdict}, language ${judged.language}`);
  return `"${result.text}", verdict ${judged.verdict}`;
});

await check('4 Russian lines to Ukrainian through the English pivot', async () => {
  expect(russian?.lines.length, 'no Russian lines to translate');
  const route = translationPacks('ru', 'uk');
  expect(route.map(({ id }) => id).join(' ') === 'mt-ru-en mt-en-uk', 'pivot route');
  const [translated] = await translateLines(russian.lines.map(({ text }) => text), route, store);
  expect(typeof translated === 'string' && resolveOcrScript(translated) === 'uk', `translated "${translated}"`);
  return `"${translated}"`;
});

const verdict = failures === 0 ? `OCR-ENGINES: PASS (${results.length} checks)` : `OCR-ENGINES: FAIL (${failures} of ${results.length} failed)`;
console.log([...results, verdict].join('\n'));
process.exit(failures === 0 ? 0 : 1);
