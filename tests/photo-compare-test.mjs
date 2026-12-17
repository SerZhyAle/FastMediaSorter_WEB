// Fast Node verification suite for FMSWEB-0151 (strictly 2-photo comparison view, selection
// gating, Compare with next, synchronized & independent zoom/pan, Move/Trash/Undo culling,
// read-only browser floor, EXIF metadata formatting, and EN/RU/UK + help parity).

import assert from 'node:assert/strict';
import { createFileOps } from '../web/app/file-ops.js';
import { helpEntries } from '../web/app/help.js';
import { missingHelpTexts } from '../web/app/help-text.js';
import { createLocalBrowser } from '../web/app/local-browser.js';
import {
  computeEffectiveScale,
  computePixelPan,
  evaluateCompareSelection,
  findNextCompareImage,
  formatCompareCamera,
  formatCompareExposure,
  listRemainingCompareImages,
  MAX_COMPARE_SLOTS,
} from '../web/app/photo-compare.js';
import { createSorter } from '../web/app/sorting.js';
import { getCompareStrings, missingCompareKeys } from '../web/app/compare-strings.js';
import { localeCodes } from '../web/app/strings.js';
import { createAppTrash } from '../web/data/app-trash.js';
import { readFileMetadata } from '../web/data/media-metadata.js';
import { createUndoStore } from '../web/data/undo-store.js';

let passed = 0;
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
  } catch (error) {
    failures.push(`${name}: ${error?.stack || error?.message || error}`);
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function makeMemDir(name) {
  const files = new Map();
  const dir = {
    kind: 'directory',
    name,
    _files: files,
    async isSameEntry(other) {
      return other === this;
    },
    async getFileHandle(fname, { create = false } = {}) {
      if (!files.has(fname)) {
        if (!create) throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
        files.set(fname, { data: new Uint8Array(0), lastModified: Date.now() });
      }
      return {
        kind: 'file',
        name: fname,
        async getFile() {
          const rec = files.get(fname);
          if (!rec) throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
          return makeFakeFile(fname, rec.data, rec.lastModified);
        },
        async createWritable() {
          let chunks = [];
          return {
            async write(chunk) {
              chunks.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
            },
            async close() {
              const total = chunks.reduce((n, c) => n + c.byteLength, 0);
              const joined = new Uint8Array(total);
              let at = 0;
              for (const c of chunks) { joined.set(c, at); at += c.byteLength; }
              files.set(fname, { data: joined, lastModified: Date.now() });
              chunks = [];
            },
          };
        },
      };
    },
    async removeEntry(fname) {
      if (!files.delete(fname)) throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
    },
    async *values() {
      for (const [fname, rec] of files.entries()) {
        yield {
          kind: 'file',
          name: fname,
          async getFile() {
            return makeFakeFile(fname, rec.data, rec.lastModified);
          },
        };
      }
    },
  };
  return dir;
}

function makeFakeFile(name, bytes, lastModified = 1000) {
  const buf = bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(String(bytes));
  return {
    name,
    size: buf.length,
    lastModified,
    type: 'image/jpeg',
    slice(start = 0, end = buf.length) {
      const sub = buf.subarray(start, end);
      return {
        async arrayBuffer() {
          return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength);
        },
      };
    },
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

function buildJpegWithFullExif({ width = 4000, height = 3000, make = 'Nikon', model = 'Nikon Z6', date = '2026:07:14 10:20:30', iso = 200 } = {}) {
  const tiff = [];
  const w16 = (v) => tiff.push(v & 0xff, (v >> 8) & 0xff);
  const w32 = (v) => tiff.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff);
  tiff.push(0x49, 0x49);
  w16(42);
  w32(8);

  const makeStr = `${make}\0`;
  const modelStr = `${model}\0`;
  const dateStr = `${date}\0`;

  const ifd0Offset = 8;
  const ifd0Size = 2 + 3 * 12 + 4;
  const subIfdOffset = ifd0Offset + ifd0Size;
  const subIfdSize = 2 + 5 * 12 + 4;
  let cursor = subIfdOffset + subIfdSize;

  const makeOff = cursor; cursor += makeStr.length;
  const modelOff = cursor; cursor += modelStr.length;
  const dateOff = cursor; cursor += dateStr.length;
  const expOff = cursor; cursor += 8;
  const fnumOff = cursor; cursor += 8;
  const focalOff = cursor; cursor += 8;

  // IFD0: Make (0x010f), Model (0x0110), ExifIFDPtr (0x8769)
  w16(3);
  w16(0x010f); w16(2); w32(makeStr.length); w32(makeOff);
  w16(0x0110); w16(2); w32(modelStr.length); w32(modelOff);
  w16(0x8769); w16(4); w32(1); w32(subIfdOffset);
  w32(0);

  // Exif sub-IFD: ExposureTime (0x829a), FNumber (0x829d), ISO (0x8827), DateTimeOriginal (0x9003), FocalLength (0x920a)
  w16(5);
  w16(0x829a); w16(5); w32(1); w32(expOff);
  w16(0x829d); w16(5); w32(1); w32(fnumOff);
  w16(0x8827); w16(3); w32(1); tiff.push(iso & 0xff, (iso >> 8) & 0xff, 0, 0);
  w16(0x9003); w16(2); w32(dateStr.length); w32(dateOff);
  w16(0x920a); w16(5); w32(1); w32(focalOff);
  w32(0);

  for (const ch of makeStr) tiff.push(ch.charCodeAt(0));
  for (const ch of modelStr) tiff.push(ch.charCodeAt(0));
  for (const ch of dateStr) tiff.push(ch.charCodeAt(0));
  w32(1); w32(250); // 1/250 s
  w32(28); w32(10); // f/2.8
  w32(50); w32(1);  // 50 mm

  const buf = [0xff, 0xd8];
  const app1 = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00, ...tiff];
  buf.push(0xff, 0xe1, ((app1.length + 2) >> 8) & 0xff, (app1.length + 2) & 0xff, ...app1);
  buf.push(0xff, 0xc0, 0x00, 0x0b, 8, (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff, 1, 1, 0x11, 0);
  buf.push(0xff, 0xd9);
  return new Uint8Array(buf);
}

async function openTestBrowser(items) {
  const browser = createLocalBrowser({ locale: () => 'en', onChange: () => {} });
  browser.open({
    label: 'Burst',
    writable: false,
    async list() { return items; },
  });
  await tick();
  return browser;
}

await check('selection gating enforces strictly 2 still images and ignores non-images with notice', () => {
  assert.equal(MAX_COMPARE_SLOTS, 2);
  const img1 = { name: 'a.jpg', category: 'IMAGE', isFolder: false };
  const img2 = { name: 'b.png', category: 'IMAGE', isFolder: false };
  const img3 = { name: 'c.webp', category: 'IMAGE', isFolder: false };
  const vid1 = { name: 'clip.mp4', category: 'VIDEO', isFolder: false };

  const onlyVideo = evaluateCompareSelection([vid1]);
  assert.equal(onlyVideo.canCompare, false);
  assert.equal(onlyVideo.reasonKey, 'compareOnlyImages');

  const single = evaluateCompareSelection([img1]);
  assert.equal(single.canCompare, false);
  assert.equal(single.reasonKey, 'compareNeedTwo');

  const three = evaluateCompareSelection([img1, img2, img3]);
  assert.equal(three.canCompare, false);
  assert.equal(three.reasonKey, 'compareMaxTwo');

  const exactTwo = evaluateCompareSelection([img1, img2]);
  assert.equal(exactTwo.canCompare, true);
  assert.equal(exactTwo.warningKey, null);

  const mixed = evaluateCompareSelection([img1, vid1, img2], ['Subfolder']);
  assert.equal(mixed.canCompare, true);
  assert.equal(mixed.images.length, 2);
  assert.equal(mixed.warningKey, 'compareIgnoringNonImages');
});

await check('openFromSelection and openWithNext handle 2-photo cap, wrapping, and single-photo folders', async () => {
  const browser = await openTestBrowser([
    { name: 'shot1.jpg', category: 'IMAGE', isFolder: false, size: 100, lastModified: 10, file: makeFakeFile('shot1.jpg', '1') },
    { name: 'movie.mp4', category: 'VIDEO', isFolder: false, size: 200, lastModified: 20, file: makeFakeFile('movie.mp4', 'v') },
    { name: 'shot2.jpg', category: 'IMAGE', isFolder: false, size: 150, lastModified: 30, file: makeFakeFile('shot2.jpg', '2') },
    { name: 'shot3.jpg', category: 'IMAGE', isFolder: false, size: 180, lastModified: 40, file: makeFakeFile('shot3.jpg', '3') },
  ]);

  const f = browser.state.files;
  const imgs = f.filter((item) => item.category === 'IMAGE');
  const bad = browser.compare.openFromSelection([imgs[0], imgs[1], imgs[2]]);
  assert.equal(bad.ok, false);
  assert.equal(bad.reasonKey, 'compareMaxTwo');

  const next = findNextCompareImage(f, imgs[0]);
  assert.equal(next?.name, 'shot2.jpg');

  const fromLast = browser.compare.openWithNext(imgs[2]);
  assert.equal(fromLast.ok, true);
  assert.equal(browser.compare.state.slots[0].entry.name, 'shot3.jpg');
  assert.equal(browser.compare.state.slots[1].entry.name, 'shot1.jpg');

  browser.compare.close();
  assert.equal(browser.compare.state.open, false);

  const singleBrowser = await openTestBrowser([
    { name: 'only.jpg', category: 'IMAGE', isFolder: false, size: 100, lastModified: 10, file: makeFakeFile('only.jpg', '1') },
  ]);
  const oneRes = singleBrowser.compare.openWithNext(singleBrowser.state.files[0]);
  assert.equal(oneRes.ok, false);
  assert.equal(oneRes.reasonKey, 'compareNoNextPhoto');
});

await check('synchronized zoom and pan align both panes; turning sync off decouples panes', async () => {
  const browser = await openTestBrowser([
    { name: 'hi.jpg', category: 'IMAGE', isFolder: false, size: 100, lastModified: 10, file: makeFakeFile('hi.jpg', '1') },
    { name: 'lo.jpg', category: 'IMAGE', isFolder: false, size: 100, lastModified: 20, file: makeFakeFile('lo.jpg', '2') },
  ]);

  browser.compare.openPair(browser.state.files[0], browser.state.files[1]);
  browser.compare.setStage(0, 800, 600);
  browser.compare.setStage(1, 800, 600);
  browser.compare.setNatural(0, 4000, 3000);
  browser.compare.setNatural(1, 2000, 1500);

  assert.equal(browser.compare.state.sync, true);
  assert.equal(computeEffectiveScale(browser.compare.state.slots[0]), 0.2);

  browser.compare.setZoomPreset('100');
  assert.equal(browser.compare.state.slots[0].transform.zoom, 1);
  assert.equal(browser.compare.state.slots[1].transform.zoom, 1);

  browser.compare.panBy(0, 400, -150);
  assert.ok(Math.abs(browser.compare.state.slots[0].transform.normX - 0.1) < 1e-9);
  assert.ok(Math.abs(browser.compare.state.slots[1].transform.normX - 0.1) < 1e-9);
  assert.ok(Math.abs(computePixelPan(browser.compare.state.slots[1]).x - 200) < 1e-9);

  browser.compare.setSync(false);
  browser.compare.setZoomPreset('200', 0);
  browser.compare.panBy(0, 200, 0);
  assert.equal(browser.compare.state.slots[0].transform.zoom, 2);
  assert.equal(browser.compare.state.slots[1].transform.zoom, 1);

  browser.compare.setActiveSlot(0);
  browser.compare.setSync(true);
  assert.equal(browser.compare.state.slots[1].transform.zoom, 2);
  assert.ok(Math.abs(browser.compare.state.slots[1].transform.normX - browser.compare.state.slots[0].transform.normX) < 1e-9);
});

await check('Move, Trash, Undo, Load next, and Return to normal view work end to end', async () => {
  const srcDir = makeMemDir('Source');
  const destDir = makeMemDir('Best');
  const trashDir = makeMemDir('AppTrash');
  const f1 = new Uint8Array([1, 2, 3, 4]);
  const f2 = new Uint8Array([5, 6, 7, 8]);
  const f3 = new Uint8Array([9, 10, 11, 12]);
  srcDir._files.set('p1.jpg', { data: f1, lastModified: 100 });
  srcDir._files.set('p2.jpg', { data: f2, lastModified: 200 });
  srcDir._files.set('p3.jpg', { data: f3, lastModified: 300 });

  const origPicker = globalThis.showDirectoryPicker;
  const origFileHandle = globalThis.FileSystemFileHandle;
  globalThis.showDirectoryPicker = async () => destDir;
  globalThis.FileSystemFileHandle = { prototype: { createWritable() {} } };

  try {
    const browser = createLocalBrowser({ locale: () => 'en', onChange: () => {} });
    const source = {
      label: 'Source',
      writable: true,
      handle: srcDir,
      async directory() { return srcDir; },
      async list() {
        const out = [];
        for await (const h of srcDir.values()) {
          const f = await h.getFile();
          out.push({ name: f.name, isFolder: false, size: f.size, lastModified: f.lastModified, file: f });
        }
        return out;
      },
    };
    browser.open(source);
    await tick();

    const trash = createAppTrash({
      readState: () => ({ items: [] }),
      writeState: () => {},
      readBlob: async () => null,
      writeBlob: async (id, bytes) => { trashDir._files.set(id, { data: bytes, lastModified: Date.now() }); },
      deleteBlob: async (id) => { trashDir._files.delete(id); },
    });
    const undoSteps = [];
    const undoStore = createUndoStore({
      read: () => undoSteps,
      write: (next) => { undoSteps.length = 0; undoSteps.push(...next); },
    });
    const fileOps = createFileOps({ browser, trash, undoStore, onChange: () => {} });
    const sorter = createSorter({ browser, fileOps, onChange: () => {} });
    sorter.state.slots.set('1', destDir);

    const [p1, p2] = browser.state.files;
    browser.compare.openPair(p1, p2);
    assert.equal(browser.compare.state.slots.length, 2);

    const moveRes = await sorter.moveEntriesTo([p1], '1');
    assert.equal(moveRes.moved, 1);
    assert.equal(destDir._files.has('p1.jpg'), true);
    assert.equal(srcDir._files.has('p1.jpg'), false);
    assert.equal(browser.compare.state.slots[0].entry, null);
    assert.equal(browser.compare.state.slots[1].entry.name, 'p2.jpg');
    assert.equal(fileOps.state.undoCount, 1);

    const remaining = listRemainingCompareImages(browser.state.files, browser.compare.state.slots);
    assert.deepEqual(remaining.map((e) => e.name), ['p3.jpg']);

    const loaded = browser.compare.loadNextIntoSlot(0);
    assert.equal(loaded?.name, 'p3.jpg');
    assert.equal(browser.compare.state.slots[0].entry.name, 'p3.jpg');

    const trashRes = await fileOps.trashEntries([browser.compare.state.slots[0].entry]);
    assert.equal(trashRes.trashed, 1);
    assert.equal(browser.compare.state.slots[0].entry, null);
    assert.equal(fileOps.state.undoCount, 2);

    browser.compare.close({ openRemainingInViewer: true });
    assert.equal(browser.compare.state.open, false);
    assert.equal(browser.current()?.name, 'p2.jpg');
  } finally {
    globalThis.showDirectoryPicker = origPicker;
    globalThis.FileSystemFileHandle = origFileHandle;
  }
});

await check('read-only browser reports unavailableReason while compare and zoom stay functional', async () => {
  const browser = await openTestBrowser([
    { name: 'ro1.jpg', category: 'IMAGE', isFolder: false, size: 100, lastModified: 10, file: makeFakeFile('ro1.jpg', '1') },
    { name: 'ro2.jpg', category: 'IMAGE', isFolder: false, size: 100, lastModified: 20, file: makeFakeFile('ro2.jpg', '2') },
  ]);
  const sorter = createSorter({ browser, onChange: () => {} });
  const reason = sorter.unavailableReason();
  assert.ok(reason === 'sortUnavailable' || reason === 'sortNeedsFolder');

  browser.compare.openPair(browser.state.files[0], browser.state.files[1]);
  browser.compare.setZoomPreset('200');
  assert.equal(browser.compare.state.slots[0].transform.zoom, 2);
  assert.equal(browser.compare.state.slots[1].transform.zoom, 2);
});

await check('EXIF metadata extraction and camera/exposure formatters work for compared photos', async () => {
  const jpeg = buildJpegWithFullExif({ width: 4000, height: 3000, make: 'Nikon', model: 'Nikon Z6', date: '2026:07:14 10:20:30', iso: 200 });
  const file = makeFakeFile('exif.jpg', jpeg, 1720952430000);
  const meta = await readFileMetadata(file, { category: 'IMAGE' });

  assert.equal(meta.width, 4000);
  assert.equal(meta.height, 3000);
  assert.equal(meta.exif?.dateTaken, '2026:07:14 10:20:30');
  assert.equal(formatCompareCamera(meta.exif), 'Nikon Z6');
  assert.equal(formatCompareExposure(meta.exif), '1/250 s | f/2.8 | ISO 200 | 50 mm');
});

await check('EN/RU/UK compare strings and help entries have full parity', () => {
  assert.deepEqual(missingCompareKeys(), []);
  for (const lang of localeCodes) {
    assert.ok(getCompareStrings(lang).compareAction);
  }
  const helpIds = helpEntries.map((entry) => entry.id);
  assert.ok(helpIds.includes('local.compare'));
  assert.ok(helpIds.includes('viewer.compareNext'));
  assert.deepEqual(missingHelpTexts(helpIds, localeCodes), []);
});

const total = passed + failures.length;
if (failures.length > 0) {
  console.error(`PHOTO-COMPARE: FAIL (${failures.length} of ${total} failed)`);
  for (const msg of failures) console.error(msg);
  process.exit(1);
}
console.log(`PHOTO-COMPARE: PASS (${passed} checks)`);
