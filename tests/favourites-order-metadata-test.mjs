// Fast Node verification suite for FMSWEB-0150 (local favourites, shuffle & manual sort order,
// on-demand EXIF metadata filtering, active-filter empty state, KeyH shortcut, and EN/RU/UK parity).

import assert from 'node:assert/strict';
import { unzipSync } from '../web/vendor/fflate/browser.js';
import { arrange, moveNameByDelta, prepareEntries, reorderNameRelative, shuffleNames, sortKeys } from '../web/app/browse.js';
import { createFileOps } from '../web/app/file-ops.js';
import { helpEntries } from '../web/app/help.js';
import { missingHelpTexts } from '../web/app/help-text.js';
import { CONFIGURABLE_ACTIONS, defaultInputBindings, findConflict } from '../web/app/input-bindings.js';
import { createLocalBrowser } from '../web/app/local-browser.js';
import { getLocalFilterStrings, missingLocalFilterKeys } from '../web/app/local-filter-strings.js';
import {
  BYTES_PER_MB,
  classifyOrientation,
  countActiveMetaFilters,
  describeActiveFilters,
  effectiveDimensions,
  formatCameraModel,
  hasAnyActiveFilter,
  matchesMetaFilters,
  scanFolderMetadata,
  UNKNOWN_CAMERA,
} from '../web/app/metadata-filter.js';
import { getSettingsStrings } from '../web/app/settings-strings.js';
import { createSlideshow } from '../web/app/slideshow.js';
import { getStrings, localeCodes } from '../web/app/strings.js';
import { viewerCommand } from '../web/app/viewer-keys.js';
import { createCurationStore, folderCurationKey } from '../web/data/local-curation-store.js';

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

function makeMemoryStorage() {
  const map = new Map();
  return {
    read: (key, fallback) => (map.has(key) ? JSON.parse(map.get(key)) : fallback),
    write: (key, val) => { map.set(key, JSON.stringify(val)); return true; },
  };
}

function makeFakeFile(name, bytes, lastModified = 1000, sizeOverride = null) {
  const buf = bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(String(bytes));
  return {
    name,
    size: sizeOverride ?? buf.length,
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

function buildJpegWithExif({ width = 640, height = 480, orientation = 1, make = 'Canon', model = 'EOS R5' } = {}) {
  const tiff = [];
  const w16 = (v) => tiff.push(v & 0xff, (v >> 8) & 0xff);
  const w32 = (v) => tiff.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff);
  tiff.push(0x49, 0x49);
  w16(42);
  w32(8);

  const makeStr = `${make}\0`;
  const modelStr = `${model}\0`;
  const makeOff = 8 + 2 + 3 * 12 + 4;
  const modelOff = makeOff + makeStr.length;

  w16(3);
  w16(0x010f); w16(2); w32(makeStr.length); w32(makeOff);
  w16(0x0110); w16(2); w32(modelStr.length); w32(modelOff);
  w16(0x0112); w16(3); w32(1); tiff.push(orientation & 0xff, 0, 0, 0);
  w32(0);

  for (const ch of makeStr) tiff.push(ch.charCodeAt(0));
  for (const ch of modelStr) tiff.push(ch.charCodeAt(0));

  const buf = [0xff, 0xd8];
  const app1 = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00, ...tiff];
  buf.push(0xff, 0xe1, ((app1.length + 2) >> 8) & 0xff, (app1.length + 2) & 0xff, ...app1);
  buf.push(0xff, 0xc0, 0x00, 0x0b, 8, (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff, 1, 1, 0x11, 0);
  buf.push(0xff, 0xd9);
  return new Uint8Array(buf);
}

function buildPngHeader(width, height) {
  const png = new Uint8Array(33);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const pv = new DataView(png.buffer);
  pv.setUint32(8, 13, false);
  png.set([0x49, 0x48, 0x44, 0x52], 12);
  pv.setUint32(16, width, false);
  pv.setUint32(20, height, false);
  return png;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

await check('curation store persists favourites and manual order across read-only folder re-picks and renames', () => {
  const mem = makeMemoryStorage();
  const storeA = createCurationStore({ read: mem.read, write: mem.write, maxFolders: 5 });
  const key = folderCurationKey('Vacation', ['Day 1']);
  assert.equal(key, 'Vacation/Day 1');

  assert.equal(storeA.toggleFavourite(key, 'a.jpg'), true);
  assert.equal(storeA.toggleFavourite(key, 'c.jpg'), true);
  assert.equal(storeA.toggleFavourite(key, 'a.jpg'), false);
  storeA.setManualOrder(key, ['c.jpg', 'a.jpg', 'b.jpg']);

  // Reload in a fresh store instance (simulates read-only folder re-picked on another visit)
  const storeB = createCurationStore({ read: mem.read, write: mem.write });
  const loaded = storeB.getFolder(folderCurationKey('Vacation', ['Day 1']));
  assert.deepEqual([...loaded.favourites], ['c.jpg']);
  assert.deepEqual(loaded.manualOrder, ['c.jpg', 'a.jpg', 'b.jpg']);

  storeB.renameFile(key, 'c.jpg', 'c_best.jpg');
  assert.equal(storeB.isFavourite(key, 'c_best.jpg'), true);
  assert.deepEqual(storeB.getManualOrder(key), ['c_best.jpg', 'a.jpg', 'b.jpg']);

  storeB.removeFile(key, 'c_best.jpg');
  assert.equal(storeB.isFavourite(key, 'c_best.jpg'), false);
  assert.deepEqual(storeB.getManualOrder(key), ['a.jpg', 'b.jpg']);
});

await check('browse.js sortKeys, shuffleNames, manual reorder helpers, and arrange filtering work', () => {
  assert.deepEqual(sortKeys, ['name', 'date', 'size', 'shuffle', 'manual']);
  const entries = prepareEntries([
    { name: 'a.jpg', isFolder: false, size: 500, lastModified: 1000 },
    { name: 'b.jpg', isFolder: false, size: 2 * BYTES_PER_MB, lastModified: 2000 },
    { name: 'c.jpg', isFolder: false, size: 15 * BYTES_PER_MB, lastModified: 3000 },
  ]);

  const favOnly = arrange(entries, {
    favourites: new Set(['c.jpg', 'a.jpg']),
    favouritesOnly: true,
    sortKey: 'name',
  });
  assert.deepEqual(favOnly.files.map((f) => f.name), ['a.jpg', 'c.jpg']);

  const manual = arrange(entries, {
    sortKey: 'manual',
    descending: true, // ignored in manual mode
    manualOrder: ['c.jpg', 'a.jpg'],
  });
  assert.deepEqual(manual.files.map((f) => f.name), ['c.jpg', 'a.jpg', 'b.jpg']);

  const moved = moveNameByDelta(['c.jpg', 'a.jpg', 'b.jpg'], ['c.jpg', 'b.jpg'], 'b.jpg', -1);
  assert.deepEqual(moved, ['b.jpg', 'a.jpg', 'c.jpg']);

  const dragged = reorderNameRelative(['a.jpg', 'b.jpg', 'c.jpg'], 'c.jpg', 'a.jpg', 'before');
  assert.deepEqual(dragged, ['c.jpg', 'a.jpg', 'b.jpg']);

  const shuffled = shuffleNames(['a.jpg', 'b.jpg', 'c.jpg'], () => 0.1, ['b.jpg', 'c.jpg', 'a.jpg']);
  assert.equal(shuffled.length, 3);
  assert.notDeepEqual(shuffled, ['b.jpg', 'c.jpg', 'a.jpg']);
});

await check('favourites-only integrates with slideshow, selection, and ZIP creation', async () => {
  const mem = makeMemoryStorage();
  const curation = createCurationStore({ read: mem.read, write: mem.write });
  const browser = createLocalBrowser({
    locale: () => 'en',
    onChange: () => {},
    curationStore: curation,
  });

  const fileA = makeFakeFile('a.jpg', 'AAA', 1000);
  const fileB = makeFakeFile('b.jpg', 'BBB', 2000);
  const fileC = makeFakeFile('c.jpg', 'CCC', 3000);

  browser.open({
    label: 'Trip',
    writable: false,
    async list() {
      return [
        { name: 'a.jpg', isFolder: false, size: 3, lastModified: 1000, file: fileA },
        { name: 'b.jpg', isFolder: false, size: 3, lastModified: 2000, file: fileB },
        { name: 'c.jpg', isFolder: false, size: 3, lastModified: 3000, file: fileC },
      ];
    },
  });
  await tick();

  assert.equal(browser.toggleFavourite(browser.state.files[0]), true); // a.jpg
  assert.equal(browser.toggleFavourite(browser.state.files[2]), true); // c.jpg
  assert.equal(browser.favouriteCount(), 2);

  browser.setFavouritesOnly(true);
  assert.deepEqual(browser.state.files.map((f) => f.name), ['a.jpg', 'c.jpg']);

  const wakeLock = { status: 'off', onChange() {}, acquire() {}, release() {} };
  const slideshow = createSlideshow({ browser, wakeLock, onChange: () => {} });
  browser.openFile(0);
  slideshow.start({ random: false });
  assert.equal(browser.current().name, 'a.jpg');
  browser.navigate('next');
  assert.equal(browser.current().name, 'c.jpg');
  browser.navigate('next');
  assert.equal(browser.current().name, 'a.jpg');

  // Batch selection + ZIP packaging uses the filtered favourites-only list
  browser.selectAll();
  assert.deepEqual(browser.selectedEntries().map((f) => f.name), ['a.jpg', 'c.jpg']);

  let savedZip = null;
  globalThis.URL.createObjectURL = () => 'blob:zip-test';
  globalThis.URL.revokeObjectURL = () => {};
  const origDoc = globalThis.document;
  globalThis.document = {
    createElement() {
      return {
        click() {},
        remove() {},
        set href(_) {},
        set download(v) { savedZip = v; },
      };
    },
    body: { append() {} },
  };
  try {
    const fileOps = createFileOps({
      browser,
      trash: { async listItems() { return []; } },
      undoStore: { async loadSteps() { return []; }, async pushStep() {} },
      onChange: () => {},
    });
    const res = await fileOps.createZipArchive(browser.selectedEntries(), { archiveName: 'favs.zip', saveToFolder: false });
    assert.equal(res.outcome, 'downloaded');
    assert.equal(savedZip, 'favs.zip');
    const unzipped = unzipSync(res.bytes);
    assert.deepEqual(Object.keys(unzipped).sort(), ['a.jpg', 'c.jpg']);
  } finally {
    globalThis.document = origDoc;
    slideshow.dispose();
  }
});

await check('manual order and shuffle work end-to-end and survive reopening the folder', async () => {
  const mem = makeMemoryStorage();
  const curation = createCurationStore({ read: mem.read, write: mem.write });
  const browser = createLocalBrowser({
    locale: () => 'en',
    onChange: () => {},
    curationStore: curation,
    random: () => 0.1,
  });

  const makeSource = () => ({
    label: 'Slides',
    writable: false,
    async list() {
      return [
        { name: '01.jpg', isFolder: false, size: 10, lastModified: 1000, file: makeFakeFile('01.jpg', '1') },
        { name: '02.jpg', isFolder: false, size: 10, lastModified: 2000, file: makeFakeFile('02.jpg', '2') },
        { name: '03.jpg', isFolder: false, size: 10, lastModified: 3000, file: makeFakeFile('03.jpg', '3') },
      ];
    },
  });

  browser.open(makeSource());
  await tick();

  browser.setSort('manual');
  assert.deepEqual(browser.state.files.map((f) => f.name), ['01.jpg', '02.jpg', '03.jpg']);
  browser.moveFileOrder('03.jpg', -1);
  assert.deepEqual(browser.state.files.map((f) => f.name), ['01.jpg', '03.jpg', '02.jpg']);
  browser.reorderFileTo('02.jpg', '01.jpg', 'before');
  assert.deepEqual(browser.state.files.map((f) => f.name), ['02.jpg', '01.jpg', '03.jpg']);

  // Reopen the folder in a brand-new browser instance sharing persisted storage
  const browser2 = createLocalBrowser({
    locale: () => 'en',
    onChange: () => {},
    curationStore: createCurationStore({ read: mem.read, write: mem.write }),
  });
  browser2.open(makeSource());
  await tick();
  browser2.setSort('manual');
  assert.deepEqual(browser2.state.files.map((f) => f.name), ['02.jpg', '01.jpg', '03.jpg']);

  // Shuffle randomizes without renaming files; Reshuffle updates order
  browser2.setSort('shuffle');
  const firstShuffle = browser2.state.files.map((f) => f.name);
  assert.deepEqual([...firstShuffle].sort(), ['01.jpg', '02.jpg', '03.jpg']);
  browser2.reshuffle();
  const secondShuffle = browser2.state.files.map((f) => f.name);
  assert.deepEqual([...secondShuffle].sort(), ['01.jpg', '02.jpg', '03.jpg']);
  assert.notDeepEqual(secondShuffle, firstShuffle);
});

await check('metadata filters cover date range, size bands, orientation with EXIF rotation, and camera model', () => {
  const rotated = { width: 640, height: 480, exif: { orientation: 6, make: 'Canon', model: 'Canon EOS R5' } };
  assert.deepEqual(effectiveDimensions(rotated), { width: 480, height: 640 });
  assert.equal(classifyOrientation(rotated), 'portrait');
  assert.equal(formatCameraModel(rotated.exif), 'Canon EOS R5');
  assert.equal(formatCameraModel({ make: 'Sony', model: 'ILCE-7M4' }), 'Sony ILCE-7M4');

  const d1 = new Date(2026, 11, 10, 12, 0, 0).getTime();
  const d2 = new Date(2026, 11, 12, 12, 0, 0).getTime();
  const smallEntry = { name: 'small.jpg', size: 500 * 1024, lastModified: d1 };
  const medEntry = { name: 'med.jpg', size: 5 * BYTES_PER_MB, lastModified: d2 };
  const bigEntry = { name: 'big.mp4', size: 150 * BYTES_PER_MB, lastModified: d2 };

  assert.equal(matchesMetaFilters(smallEntry, { dateFrom: '2026-12-11', dateTo: '2026-12-13' }), false);
  assert.equal(matchesMetaFilters(medEntry, { dateFrom: '2026-12-11', dateTo: '2026-12-13' }), true);
  assert.equal(matchesMetaFilters(smallEntry, { sizeBand: 'under1mb' }), true);
  assert.equal(matchesMetaFilters(medEntry, { sizeBand: '1to10mb' }), true);
  assert.equal(matchesMetaFilters(bigEntry, { sizeBand: 'over100mb' }), true);
  assert.equal(matchesMetaFilters(medEntry, { sizeBand: 'custom', minSizeMb: '4', maxSizeMb: '6' }), true);
  assert.equal(matchesMetaFilters(medEntry, { sizeBand: 'custom', minSizeMb: '6', maxSizeMb: '10' }), false);

  const canonMeta = { orientation: 'portrait', camera: 'Canon EOS R5' };
  const unknownMeta = { orientation: 'landscape', camera: null };
  assert.equal(matchesMetaFilters(smallEntry, { orientation: 'portrait', camera: 'Canon EOS R5' }, canonMeta), true);
  assert.equal(matchesMetaFilters(medEntry, { camera: 'Canon EOS R5' }, unknownMeta), false);
  assert.equal(matchesMetaFilters(medEntry, { camera: 'Canon EOS R5' }, null), false);
  assert.equal(matchesMetaFilters(medEntry, { camera: UNKNOWN_CAMERA }, unknownMeta), true);
  assert.equal(matchesMetaFilters(smallEntry, { camera: UNKNOWN_CAMERA }, canonMeta), false);
});

await check('on-demand metadata scanner stays idle until opened, reports progress, cancels cleanly, and resumes', async () => {
  let readCalls = 0;
  const imgA = makeFakeFile('a.jpg', buildJpegWithExif({ width: 640, height: 480, orientation: 6, make: 'Canon', model: 'EOS R5' }), 1000);
  const imgB = makeFakeFile('b.png', buildPngHeader(1200, 800), 2000);
  const imgC = makeFakeFile('c.png', buildPngHeader(500, 500), 3000);

  const browser = createLocalBrowser({
    locale: () => 'en',
    onChange: () => {},
    curationStore: createCurationStore(makeMemoryStorage()),
    readMetadata: async (file, opts) => {
      readCalls += 1;
      const { readFileMetadata } = await import('../web/data/media-metadata.js');
      return readFileMetadata(file, opts);
    },
  });

  browser.open({
    label: 'Photos',
    writable: false,
    async list() {
      return [
        { name: 'a.jpg', isFolder: false, size: imgA.size, lastModified: 1000, file: imgA },
        { name: 'b.png', isFolder: false, size: imgB.size, lastModified: 2000, file: imgB },
        { name: 'c.png', isFolder: false, size: imgC.size, lastModified: 3000, file: imgC },
      ];
    },
  });
  await tick();
  assert.equal(readCalls, 0, 'opening folder must not scan headers eagerly');

  browser.setMetaPanelOpen(true);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(readCalls, 3);
  assert.equal(browser.state.metaScan.completed, true);
  assert.deepEqual(browser.state.cameraOptions, ['Canon EOS R5']);

  browser.setMetaFilters({ orientation: 'portrait' });
  assert.deepEqual(browser.state.files.map((f) => f.name), ['a.jpg']);

  browser.setMetaFilters({ orientation: 'square' });
  assert.deepEqual(browser.state.files.map((f) => f.name), ['c.png']);

  browser.setMetaFilters({ orientation: 'any', camera: 'Canon EOS R5' });
  assert.deepEqual(browser.state.files.map((f) => f.name), ['a.jpg']);

  browser.setMetaFilters({ camera: UNKNOWN_CAMERA });
  assert.deepEqual(browser.state.files.map((f) => f.name), ['b.png', 'c.png']);

  // Empty state + clearAllFilters
  browser.setMetaFilters({ sizeBand: 'over100mb' });
  assert.equal(browser.state.files.length, 0);
  assert.equal(hasAnyActiveFilter(browser.state), true);
  assert.equal(countActiveMetaFilters(browser.state.metaFilters), 2);
  const desc = describeActiveFilters(browser.state, { ...getStrings('en'), ...getLocalFilterStrings('en') });
  assert.ok(desc.some((line) => line.includes('Over 100 MB')));
  assert.ok(desc.some((line) => line.includes('Unknown camera')));

  browser.clearAllFilters();
  assert.equal(browser.state.files.length, 3);

  // Direct scanFolderMetadata cancellation & resume test
  const cache = new Map();
  const ac = new AbortController();
  const progressEvents = [];
  const entries = prepareEntries([
    { name: 'a.jpg', isFolder: false, size: imgA.size, lastModified: 1000, file: imgA },
    { name: 'b.png', isFolder: false, size: imgB.size, lastModified: 2000, file: imgB },
  ]);
  const cancelRes = await scanFolderMetadata({
    entries,
    cache,
    signal: ac.signal,
    yieldBatch: 1,
    onProgress: (st) => {
      progressEvents.push(st);
      if (st.done === 1 && !ac.signal.aborted) ac.abort();
    },
  });
  assert.equal(cancelRes.cancelled, true);
  assert.equal(cache.size, 1);
  const resumeRes = await scanFolderMetadata({ entries, cache, yieldBatch: 1 });
  assert.equal(resumeRes.completed, true);
  assert.equal(resumeRes.done, 2);
  assert.equal(cache.size, 2);
});

await check('KeyH shortcut binds toggleFavourite with zero conflicts and full EN/RU/UK parity holds', () => {
  assert.equal(viewerCommand({ key: 'h', code: 'KeyH', shiftKey: false, ctrlKey: false, altKey: false, metaKey: false }), 'toggleFavourite');
  assert.equal(viewerCommand({ key: 'р', code: 'KeyH', shiftKey: false, ctrlKey: false, altKey: false, metaKey: false }), 'toggleFavourite');
  assert.ok(CONFIGURABLE_ACTIONS.some((a) => a.id === 'toggleFavourite' && a.defaultChord === 'H'));
  assert.equal(findConflict('toggleFavourite', 'H', defaultInputBindings()), null);

  assert.deepEqual(missingLocalFilterKeys(), []);
  for (const lang of localeCodes) {
    assert.ok(getSettingsStrings(lang).inputActToggleFavourite, `missing inputActToggleFavourite in ${lang}`);
  }
  const ids = helpEntries.map((e) => e.id);
  for (const id of ['local.reshuffle', 'local.favouritesOnly', 'local.moreFilters', 'local.metaFilters', 'viewer.toggleFavourite']) {
    assert.ok(ids.includes(id), `missing help entry ${id}`);
  }
  assert.deepEqual(missingHelpTexts(ids, localeCodes), []);
});

if (failures.length > 0) {
  for (const f of failures) console.error(`FAIL ${f}`);
  console.error(`FAVOURITES-ORDER-METADATA: FAIL (${failures.length} failed, ${passed} passed)`);
  process.exit(1);
}
console.log(`FAVOURITES-ORDER-METADATA: PASS (${passed} checks)`);
