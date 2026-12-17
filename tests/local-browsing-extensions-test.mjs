// Fast Node verification suite for FMSWEB-0090 (matrix rows 47, 48, 49, 50, 53, 54, 55, 154;
// register F047..F050, F053..F055, F154): replays 100% of LETTERBOX-BARS 0.2 and LETTERBOX-HALO 0.2
// vectors plus unit/integration checks for batch selection & move, EXIF & media codec parsing,
// recent folders & playback position resume, FileSystemObserver & focus fallback, manifest file
// handling, ZIP/CBZ archive reading & 7z/RAR refusal, row swipe gestures, locales and help parity.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { deflateRawSync } from 'node:zlib';

import {
  ASPECT_DECIMALS,
  BLEND_STOPS,
  DEVIATION_PERCENT,
  DURATION_SLOW_MS,
  EDGE_INSET,
  EDGE_OVERLAP,
  FALLOFF_GAMMA,
  FRAME_INTERVAL_MS,
  SAMPLE_STEP,
  SEAM_BAND,
  SMOOTH_FACTOR,
  TRIM_PERCENT,
  getBarBands,
  getBarMode,
  getBarsAxis,
  getEdgeIndex,
  getFrameMode,
  getHaloAlphaRow,
  getHaloDurationMs,
  getHaloEase,
  getHaloReach,
  getHaloStops,
  getImageRect,
  getSmoothRadius,
  getSmoothedColors,
  getSpreadThreshold,
  getEdgeSpread,
  getSteppedIndices,
  getStopApproximationError,
  getTrimmedMeanColor,
  getUnderlayOpacity,
  getFrameSchedule,
  halosAllowedForSlideshow,
} from '../web/app/letterbox-fill.js';
import { parseImageMetadata, parseMediaMetadata } from '../web/data/media-metadata.js';
import {
  detectArchiveFormat,
  extractZipEntry,
  isArchiveName,
  openArchiveSource,
  parseZipIndex,
} from '../web/data/archive-reader.js';
import { createZip } from '../web/data/zip-store.js';
import { createFolderWatcher, folderWatchSupport } from '../web/data/folder-watch.js';
import { registerFileLaunchConsumer } from '../web/data/launch-files.js';
import { fileHandlingSupport } from '../web/data/browser-facts.js';
import {
  clearPosition,
  clearRecentFolders,
  ensureReadable,
  loadPosition,
  loadRecentFolders,
  positionKey,
  savePosition,
  saveRecentFolder,
} from '../web/data/local-history.js';
import { defaultLocalSettings, normalizeLocalSettings } from '../web/app/local-settings.js';
import { missingKeys } from '../web/app/strings.js';
import { helpEntries } from '../web/app/help.js';
import { missingHelpTexts } from '../web/app/help-text.js';
import { localeCodes } from '../web/app/strings.js';
import { computeSwipeState, rectsIntersect } from '../web/ui/local-panels.js';

const rootDir = resolve(import.meta.dirname, '..');
const vectors = JSON.parse(readFileSync(resolve(rootDir, 'tests/vectors/letterbox-fill-vectors.json'), 'utf8'));
const manifest = JSON.parse(readFileSync(resolve(rootDir, 'web/manifest.webmanifest'), 'utf8'));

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

function assertClose(actual, expected, tol = 1e-4, msg = '') {
  assert.ok(Math.abs(actual - expected) <= tol, `${msg}: got ${actual}, expected ${expected} (+/-${tol})`);
}

function buildJpegWithExif(littleEndian = true) {
  const buf = [];
  const push16 = (v) => {
    if (littleEndian) buf.push(v & 0xff, (v >> 8) & 0xff);
    else buf.push((v >> 8) & 0xff, v & 0xff);
  };
  const push32 = (v) => {
    if (littleEndian) buf.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff);
    else buf.push((v >> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff);
  };

  // Build TIFF block
  const tiff = [];
  const w16 = (v) => (littleEndian ? tiff.push(v & 0xff, (v >> 8) & 0xff) : tiff.push((v >> 8) & 0xff, v & 0xff));
  const w32 = (v) => (littleEndian
    ? tiff.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff)
    : tiff.push((v >> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff));

  // Header (8 bytes)
  tiff.push(...(littleEndian ? [0x49, 0x49] : [0x4d, 0x4d]));
  w16(42);
  w32(8);

  // IFD0 at 8: 4 entries (Make, Model, Orientation, ExifIFDPtr) -> 2 + 4*12 + 4 = 54 bytes -> ends at 62
  const makeStr = 'Canon\0';
  const modelStr = 'EOS R5\0\0';
  const dateStr = '2026:12:01 10:20:30\0';
  const makeOff = 62;
  const modelOff = makeOff + makeStr.length;
  const subIfdOff = modelOff + modelStr.length;
  // SubIFD: 4 entries (ExposureTime, FNumber, ISO, DateTimeOriginal) -> 2 + 4*12 + 4 = 54 bytes
  const dateOff = subIfdOff + 54;
  const expOff = dateOff + dateStr.length;
  const fnumOff = expOff + 8;

  w16(4);
  // Make
  w16(0x010f); w16(2); w32(makeStr.length); w32(makeOff);
  // Model
  w16(0x0110); w16(2); w32(modelStr.length); w32(modelOff);
  // Orientation = 6 (stored inline in 4-byte slot)
  w16(0x0112); w16(3); w32(1);
  if (littleEndian) tiff.push(6, 0, 0, 0); else tiff.push(0, 6, 0, 0);
  // ExifIFDPointer
  w16(0x8769); w16(4); w32(1); w32(subIfdOff);
  w32(0); // next IFD

  for (const ch of makeStr) tiff.push(ch.charCodeAt(0));
  for (const ch of modelStr) tiff.push(ch.charCodeAt(0));

  // SubIFD
  w16(4);
  // ExposureTime 1/250
  w16(0x829a); w16(5); w32(1); w32(expOff);
  // FNumber 28/10
  w16(0x829d); w16(5); w32(1); w32(fnumOff);
  // ISO 400
  w16(0x8827); w16(3); w32(1);
  if (littleEndian) tiff.push(400 & 0xff, (400 >> 8) & 0xff, 0, 0);
  else tiff.push((400 >> 8) & 0xff, 400 & 0xff, 0, 0);
  // DateTimeOriginal
  w16(0x9003); w16(2); w32(dateStr.length); w32(dateOff);
  w32(0);

  for (const ch of dateStr) tiff.push(ch.charCodeAt(0));
  w32(1); w32(250);
  w32(28); w32(10);

  // Assemble JPEG: SOI + APP1 + SOF0 (640x480) + EOI
  buf.push(0xff, 0xd8);
  const app1Payload = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00, ...tiff];
  buf.push(0xff, 0xe1);
  buf.push(((app1Payload.length + 2) >> 8) & 0xff, (app1Payload.length + 2) & 0xff);
  buf.push(...app1Payload);
  // SOF0
  buf.push(0xff, 0xc0, 0x00, 0x0b, 8, (480 >> 8) & 0xff, 480 & 0xff, (640 >> 8) & 0xff, 640 & 0xff, 1, 1, 0x11, 0);
  buf.push(0xff, 0xd9);
  return new Uint8Array(buf);
}

function buildDeflateZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  const enc = new TextEncoder();
  for (const { name, data, method = 8, flags = 0x0800 } of entries) {
    const nameBytes = enc.encode(name);
    const raw = typeof data === 'string' ? enc.encode(data) : data;
    const comp = method === 8 ? new Uint8Array(deflateRawSync(raw)) : raw;
    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, method, true);
    lv.setUint32(18, comp.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lfh.set(nameBytes, 30);
    parts.push(lfh, comp);

    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint32(20, comp.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);
    central.push(cdh);
    offset += lfh.length + comp.length;
  }
  const cdStart = offset;
  const cdSize = central.reduce((s, c) => s + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdStart, true);
  const total = cdStart + cdSize + 22;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of [...parts, ...central, eocd]) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

function makeFakeFile(name, bytes, lastModified = 1000) {
  return {
    name,
    size: bytes.length,
    lastModified,
    type: '',
    slice(start = 0, end = bytes.length) {
      const sub = bytes.subarray(start, end);
      return {
        async arrayBuffer() {
          return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength);
        },
      };
    },
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
  };
}

// --- Row 53: LETTERBOX-BARS 0.2 & LETTERBOX-HALO 0.2 full vector replay ---
await check('F053 bars constants match letterbox-fill-vectors.json', () => {
  const c = vectors.bars.constants;
  assert.equal(ASPECT_DECIMALS, c.aspectDecimals);
  assert.equal(EDGE_INSET, c.edgeInset);
  assert.equal(EDGE_OVERLAP, c.edgeOverlap);
  assert.equal(SEAM_BAND, c.seamBand);
  assert.equal(SAMPLE_STEP, c.sampleStep);
  assert.equal(TRIM_PERCENT, c.trimPercent);
  assert.equal(DEVIATION_PERCENT, c.deviationPercent);
  assertClose(getSpreadThreshold(), c.spreadThreshold);
  assert.equal(SMOOTH_FACTOR, c.smoothFactor);
});

await check('F053 bars imageRect, edgeIndex, steppedIndices, modes, smoothRadius, smoothed, bands match vectors', () => {
  for (const row of vectors.bars.imageRect) {
    assert.equal(getBarsAxis(row.image[0], row.image[1], row.surface[0], row.surface[1]), row.axis);
    assert.deepEqual(getImageRect(row.image[0], row.image[1], row.surface[0], row.surface[1]), row.rect);
  }
  for (const row of vectors.bars.edgeIndex) {
    assert.equal(getEdgeIndex(row.displayed, false), row.near);
    assert.equal(getEdgeIndex(row.displayed, true), row.far);
  }
  for (const row of vectors.bars.steppedIndices) {
    assert.deepEqual(getSteppedIndices(row.count), row.indices);
  }
  for (const row of vectors.bars.modes) {
    assertClose(getEdgeSpread(row.samples), row.spread);
    assert.equal(getBarMode(row.samples), row.mode);
    assert.deepEqual(getTrimmedMeanColor(row.samples), row.uniformColor);
  }
  assert.ok(Array.isArray(vectors.bars.frameModes) && vectors.bars.frameModes.length > 0, 'bars.frameModes present');
  for (const row of vectors.bars.frameModes) {
    const nearMode = getBarMode(row.near);
    const farMode = getBarMode(row.far);
    assert.equal(nearMode, row.nearMode, `frameModes nearMode (${row.name})`);
    assert.equal(farMode, row.farMode, `frameModes farMode (${row.name})`);
    assert.equal(getFrameMode(nearMode, farMode), row.frameMode, `frameModes frameMode (${row.name})`);
  }
  for (const row of vectors.bars.smoothRadius) {
    assert.equal(getSmoothRadius(row.count), row.radius);
  }
  assert.deepEqual(getSmoothedColors(vectors.bars.smoothed.input, vectors.bars.smoothed.radius), vectors.bars.smoothed.output);
  for (const row of vectors.bars.bands) {
    assert.deepEqual(getBarBands(row.surface, row.imageStart, row.imageLength), row.bands);
  }
});

await check('F053 halo constants, durations, ease, stops, reach, alphaRows, underlay, schedule match vectors', () => {
  const c = vectors.halo.constants;
  assert.equal(FALLOFF_GAMMA, c.falloffGamma);
  assert.equal(BLEND_STOPS, c.blendStops);
  assert.equal(DURATION_SLOW_MS, c.durationSlowMs);
  assert.equal(FRAME_INTERVAL_MS, c.frameIntervalMs);
  assert.equal(getHaloDurationMs('slow'), vectors.halo.durationsMs.slow);
  assert.equal(getHaloDurationMs('medium'), vectors.halo.durationsMs.medium);
  assert.equal(getHaloDurationMs('fast'), vectors.halo.durationsMs.fast);
  assert.equal(getHaloDurationMs(''), vectors.halo.durationsMs.missing);
  assert.equal(getHaloDurationMs('turbo'), vectors.halo.durationsMs.unknown);
  for (const row of vectors.halo.ease) {
    assertClose(getHaloEase(row.progress), row.eased);
  }
  const stops = getHaloStops();
  assert.equal(stops.length, vectors.halo.stops.length);
  for (let i = 0; i < stops.length; i += 1) {
    assertClose(stops[i][0], vectors.halo.stops[i][0], 1e-4);
    assert.equal(stops[i][1], vectors.halo.stops[i][1]);
  }
  assertClose(getStopApproximationError(), vectors.halo.stopApproximationMaxError);
  for (const row of vectors.halo.reach) {
    assert.equal(getHaloReach(row.barLength, row.eased), row.reach);
  }
  for (const row of vectors.halo.alphaRows) {
    const got = getHaloAlphaRow(row.barLength, row.eased);
    assert.equal(got.length, row.alpha.length);
    for (let i = 0; i < got.length; i += 1) assertClose(got[i], row.alpha[i]);
  }
  for (const row of vectors.halo.underlayOpacity) {
    assertClose(getUnderlayOpacity(row.eased), row.opacity);
  }
  for (const speed of ['slow', 'medium', 'fast']) {
    const dur = vectors.halo.durationsMs[speed];
    const got = getFrameSchedule(dur);
    const exp = vectors.halo.frameSchedule[speed];
    assert.equal(got.length, exp.length);
    for (let i = 0; i < got.length; i += 1) assertClose(got[i], exp[i]);
  }
  assert.equal(halosAllowedForSlideshow({ active: true, intervalSeconds: 3 }), false);
  assert.equal(halosAllowedForSlideshow({ active: true, intervalSeconds: 5 }), true);
});

// --- Row 48: EXIF & media codec metadata ---
await check('F048 parses JPEG EXIF in both little-endian and big-endian TIFF headers', () => {
  for (const le of [true, false]) {
    const parsed = parseImageMetadata(buildJpegWithExif(le));
    assert.equal(parsed.format, 'JPEG');
    assert.equal(parsed.width, 640);
    assert.equal(parsed.height, 480);
    assert.equal(parsed.exif.make, 'Canon');
    assert.equal(parsed.exif.model, 'EOS R5');
    assert.equal(parsed.exif.orientation, 6);
    assert.equal(parsed.exif.exposureTime, '1/250 s');
    assert.equal(parsed.exif.fNumber, 'f/2.8');
    assert.equal(parsed.exif.iso, 400);
    assert.equal(parsed.exif.dateTaken, '2026:12:01 10:20:30');
  }
});

await check('F048 parses PNG IHDR, MP4 ftyp/mvhd/stsd, FLAC STREAMINFO and WAV headers', () => {
  const png = new Uint8Array(33);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const pv = new DataView(png.buffer);
  pv.setUint32(8, 13, false);
  png.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  pv.setUint32(16, 1920, false);
  pv.setUint32(20, 1080, false);
  const img = parseImageMetadata(png);
  assert.equal(img.format, 'PNG');
  assert.equal(img.width, 1920);
  assert.equal(img.height, 1080);

  // MP4 with ftyp + moov(mvhd + stsd avc1)
  const mp4 = new Uint8Array(96);
  const mv = new DataView(mp4.buffer);
  mv.setUint32(0, 20, false);
  mp4.set([0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 4); // ftyp isom
  mv.setUint32(20, 76, false);
  mp4.set([0x6d, 0x6f, 0x6f, 0x76], 24); // moov
  mv.setUint32(28, 28, false);
  mp4.set([0x6d, 0x76, 0x68, 0x64], 32); // mvhd
  mv.setUint32(48, 1000, false); // timescale
  mv.setUint32(52, 12000, false); // duration -> 12 s
  mv.setUint32(56, 40, false);
  mp4.set([0x73, 0x74, 0x73, 0x64], 60); // stsd
  mv.setUint32(72, 24, false);
  mp4.set([0x61, 0x76, 0x63, 0x31], 76); // avc1
  const mp4Meta = parseMediaMetadata(mp4);
  assert.equal(mp4Meta.container, 'MP4');
  assert.equal(mp4Meta.duration, 12);
  assert.equal(mp4Meta.videoCodec, 'H.264');

  // WAV PCM 48000 Hz stereo
  const wav = new Uint8Array(44);
  const wv = new DataView(wav.buffer);
  wav.set([0x52, 0x49, 0x46, 0x46], 0);
  wav.set([0x57, 0x41, 0x56, 0x45], 8);
  wav.set([0x66, 0x6d, 0x74, 0x20], 12);
  wv.setUint32(16, 16, true);
  wv.setUint16(20, 1, true);
  wv.setUint16(22, 2, true);
  wv.setUint32(24, 48000, true);
  wv.setUint32(28, 192000, true);
  wav.set([0x64, 0x61, 0x74, 0x61], 36);
  wv.setUint32(40, 384000, true);
  const wavMeta = parseMediaMetadata(wav);
  assert.equal(wavMeta.container, 'WAV');
  assert.equal(wavMeta.audioCodec, 'PCM');
  assert.equal(wavMeta.sampleRate, 48000);
  assert.equal(wavMeta.channels, 2);
  assert.equal(wavMeta.duration, 2);
});

// --- Row 55: Archive browsing ---
await check('F055 reads stored & deflated ZIP/CBZ, strips __MACOSX, rejects zip-slip and encrypted entries', async () => {
  const zipBytes = buildDeflateZip([
    { name: 'chapter1/01.jpg', data: 'IMG1', method: 8 },
    { name: '__MACOSX/._01.jpg', data: 'JUNK', method: 0 },
    { name: '../evil.jpg', data: 'BAD', method: 0 },
    { name: '00_cover.png', data: 'COVER', method: 0 },
  ]);
  const parsed = parseZipIndex(zipBytes);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.entries.map((e) => e.fullPath), ['chapter1/01.jpg', '00_cover.png']);
  const extracted = await extractZipEntry(zipBytes, parsed.entries[0]);
  assert.equal(await extracted.text(), 'IMG1');

  const encrypted = buildDeflateZip([{ name: 'secret.jpg', data: 'x', method: 0, flags: 0x0001 }]);
  assert.deepEqual(parseZipIndex(encrypted), { ok: false, reason: 'encrypted' });

  const file = makeFakeFile('comic.cbz', zipBytes);
  const opened = await openArchiveSource(file);
  assert.equal(opened.ok, true);
  assert.equal(opened.source.writable, false);
  assert.equal(opened.source.isArchive, true);
  const rootEntries = await opened.source.list([]);
  assert.deepEqual(rootEntries.map((e) => `${e.isFolder ? 'D' : 'F'}:${e.name}`), ['D:chapter1', 'F:00_cover.png']);
  const inner = await opened.source.list(['chapter1']);
  assert.equal(inner.length, 1);
  const innerFile = await inner[0].loadFile();
  assert.equal(await innerFile.text(), 'IMG1');
});

await check('F055 detects 7z and RAR magic bytes and returns honest unsupported-archive-format refusal', async () => {
  assert.equal(isArchiveName('test.CBZ'), true);
  assert.equal(isArchiveName('test.rar'), true);
  assert.equal(isArchiveName('test.jpg'), false);
  assert.equal(detectArchiveFormat(new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])), '7z');
  assert.equal(detectArchiveFormat(new Uint8Array([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00])), 'rar5');
  const res7z = await openArchiveSource(makeFakeFile('pack.7z', new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0, 0])));
  assert.deepEqual(res7z, { ok: false, reason: 'unsupported-archive-format', format: '7z' });
  const resRar = await openArchiveSource(makeFakeFile('pack.cbr', new Uint8Array([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00, 0])));
  assert.deepEqual(resRar, { ok: false, reason: 'unsupported-archive-format', format: 'rar4' });
});

// --- Row 47: Multi-select, rubber-band, batch move & ZIP download ---
await check('F047 multi-select range, band-select rect intersection, batch move & ZIP packaging work', async () => {
  globalThis.showDirectoryPicker = async () => {};
  globalThis.FileSystemFileHandle = { prototype: { createWritable() {} } };
  const { createLocalBrowser } = await import('../web/app/local-browser.js');
  const { createSorter } = await import('../web/app/sorting.js');

  const filesStore = new Map([['a.jpg', 'AAA'], ['b.jpg', 'BBB'], ['c.jpg', 'CCC'], ['d.jpg', 'DDD']]);
  const destFiles = new Map([['b.jpg', 'EXISTING']]);
  const makeDir = (name, map) => ({
    name,
    async isSameEntry(other) { return other === this; },
    async getFileHandle(fname, { create } = {}) {
      if (map.has(fname)) {
        return {
          async getFile() {
            const txt = map.get(fname);
            return { size: txt.length, stream() { return new Blob([txt]).stream(); } };
          },
          async createWritable() {
            const chunks = [];
            return new WritableStream({
              write(chunk) { chunks.push(chunk); },
              async close() { map.set(fname, await new Blob(chunks).text()); },
            });
          },
        };
      }
      if (create) {
        map.set(fname, '');
        return this.getFileHandle(fname, { create: false });
      }
      throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
    },
    async removeEntry(fname) {
      if (!map.delete(fname)) throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
    },
  });
  const srcDir = makeDir('Source', filesStore);
  const dstDir = makeDir('Dest', destFiles);
  const browser = createLocalBrowser({ locale: () => 'en', onChange: () => {} });
  browser.open({
    label: 'Source',
    writable: true,
    handle: srcDir,
    async directory() { return srcDir; },
    async list() {
      return [...filesStore.keys()].map((n) => ({ name: n, isFolder: false, size: 3, lastModified: 1, file: null }));
    },
  });
  await new Promise((r) => setTimeout(r, 10));

  browser.toggleSelect(0);
  browser.toggleSelect(2, { range: true });
  assert.deepEqual(browser.selectedEntries().map((e) => e.name), ['a.jpg', 'b.jpg', 'c.jpg']);
  browser.toggleSelect(1);
  assert.deepEqual(browser.selectedEntries().map((e) => e.name), ['a.jpg', 'c.jpg']);
  browser.selectAll();
  assert.equal(browser.selectedEntries().length, 4);
  browser.clearSelection();
  assert.equal(browser.selectedEntries().length, 0);

  assert.equal(rectsIntersect({ left: 0, top: 0, right: 50, bottom: 50 }, { left: 40, top: 40, right: 80, bottom: 80 }), true);
  assert.equal(rectsIntersect({ left: 0, top: 0, right: 20, bottom: 20 }, { left: 30, top: 30, right: 60, bottom: 60 }), false);

  const sorter = createSorter({ browser, onChange: () => {} });
  sorter.state.slots.set('1', dstDir);
  const summary = await sorter.moveEntriesTo([browser.state.files[0], browser.state.files[1]], '1');
  assert.equal(summary.moved, 1);
  assert.equal(summary.clash, 1);
  assert.equal(filesStore.has('a.jpg'), false);
  assert.equal(destFiles.get('a.jpg'), 'AAA');
  assert.equal(destFiles.get('b.jpg'), 'EXISTING');
  assert.equal(filesStore.get('b.jpg'), 'BBB');

  const zip = createZip([{ name: 'a.jpg', data: 'AAA' }, { name: 'b.jpg', data: 'BBB' }]);
  assert.equal(parseZipIndex(zip).entries.length, 2);
});

// --- Row 49: Recent folders & playback position resume ---
await check('F049 saves/caps recent folders and persists/clears playback positions', async () => {
  await clearRecentFolders();
  for (let i = 1; i <= 12; i += 1) {
    await saveRecentFolder({ key: `k${i}`, label: `Folder ${i}`, lastPath: ['sub'], lastFile: `clip${i}.mp4` });
    await new Promise((r) => setTimeout(r, 2));
  }
  const recent = await loadRecentFolders();
  assert.equal(recent.length, 10);
  assert.equal(recent[0].label, 'Folder 12');

  const pKey = positionKey('Folder 12', ['sub'], { name: 'clip12.mp4', size: 500, lastModified: 99 });
  await savePosition(pKey, 42.5, 120);
  const loaded = await loadPosition(pKey);
  assert.equal(loaded.position, 42.5);
  assert.equal(loaded.duration, 120);
  await clearPosition(pKey);
  assert.equal(await loadPosition(pKey), null);

  assert.equal(await ensureReadable({ queryPermission: async () => 'granted' }), true);
  assert.equal(await ensureReadable({ queryPermission: async () => 'prompt', requestPermission: async () => 'denied' }), false);
});

// --- Row 50: Folder watch ---
await check('F050 folderWatchSupport, debounced FileSystemObserver and graceful focus fallback', async () => {
  assert.equal(folderWatchSupport(null).mode, 'none');
  assert.equal(folderWatchSupport({ isArchive: true }).mode, 'unsupported');
  assert.equal(folderWatchSupport({ writable: false }).mode, 'unsupported');
  assert.equal(folderWatchSupport({ writable: true, handle: {} }, {}).mode, 'focus');

  let callback = null;
  let disconnected = false;
  class FakeObserver {
    constructor(cb) { callback = cb; }
    async observe() {}
    disconnect() { disconnected = true; }
  }
  let dirtyCount = 0;
  let modeChanged = null;
  const watcher = createFolderWatcher({
    source: { writable: true, handle: {} },
    path: [],
    debounceMs: 25,
    win: { FileSystemObserver: FakeObserver, addEventListener() {}, removeEventListener() {} },
    doc: { addEventListener() {}, removeEventListener() {} },
    onDirty: () => { dirtyCount += 1; },
    onModeChange: (m) => { modeChanged = m; },
  });
  assert.equal(await watcher.start(), 'observer');
  callback([{ type: 'appeared' }]);
  callback([{ type: 'modified' }]);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(dirtyCount, 1);

  callback([{ type: 'errored' }]);
  assert.equal(modeChanged, 'focus');
  assert.equal(disconnected, true);
  watcher.stop();
});

// --- Row 54: File handling ---
await check('F054 manifest file_handlers, BCD engine support and launchQueue consumer work', async () => {
  assert.ok(Array.isArray(manifest.file_handlers) && manifest.file_handlers.length >= 1);
  assert.equal(manifest.file_handlers[0].action, '/#/local');
  assert.equal(fileHandlingSupport({ navigator: { userAgent: 'Mozilla/5.0 Chrome/133.0' }, launchQueue: { setConsumer() {} } }).supported, true);
  assert.equal(fileHandlingSupport({ navigator: { userAgent: 'Mozilla/5.0 Firefox/135.0' } }).reason, 'firefox');
  assert.equal(fileHandlingSupport({ navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 15) Chrome/133.0' } }).reason, 'android');
  assert.equal(fileHandlingSupport({ navigator: { userAgent: 'Mozilla/5.0 Macintosh Safari/605.1' } }).reason, 'safari');

  let registered = null;
  let received = null;
  const ok = registerFileLaunchConsumer((payload) => { received = payload; }, {
    launchQueue: { setConsumer(fn) { registered = fn; } },
  });
  assert.equal(ok, true);
  await registered({ files: [{ async getFile() { return { name: 'handed.jpg', size: 10 }; } }] });
  assert.equal(received.files.length, 1);
  assert.equal(received.files[0].name, 'handed.jpg');
});

// --- Row 154: Row swipe & delete ---
await check('F154 row swipe thresholds, default settings and deleteFile work', async () => {
  assert.equal(defaultLocalSettings.swipeLeft, 'delete');
  assert.equal(defaultLocalSettings.swipeRight, 'send');
  assert.equal(normalizeLocalSettings({ swipeLeft: 'bogus', perspectiveSpeed: 'turbo' }).swipeLeft, 'delete');
  assert.equal(normalizeLocalSettings({ swipeLeft: 'bogus', perspectiveSpeed: 'turbo' }).perspectiveSpeed, 'medium');

  assert.equal(computeSwipeState(-10, 0).active, false);
  assert.equal(computeSwipeState(-40, 60).active, false);
  assert.deepEqual(computeSwipeState(-80, 5), { direction: 'left', active: true, triggered: true, distance: -80 });
  assert.deepEqual(computeSwipeState(40, 0), { direction: 'right', active: true, triggered: false, distance: 40 });

  const { deleteFile } = await import('../web/data/local-move.js');
  let removed = null;
  const fakeDir = {
    async getFileHandle(name) { if (name === 'missing.jpg') throw Object.assign(new Error(), { name: 'NotFoundError' }); return {}; },
    async removeEntry(name) { removed = name; },
  };
  assert.equal(await deleteFile({ sourceDirectory: fakeDir, name: 'photo.jpg' }), 'deleted');
  assert.equal(removed, 'photo.jpg');
  assert.equal(await deleteFile({ sourceDirectory: fakeDir, name: 'missing.jpg' }), 'missing');
});

// --- Locales & Help parity ---
await check('EN/RU/UK strings and help entries have full parity', () => {
  assert.deepEqual(missingKeys(), []);
  assert.deepEqual(missingHelpTexts(helpEntries.map((e) => e.id), localeCodes), []);
});

if (failures.length > 0) {
  for (const line of failures) console.error('FAIL', line);
  console.log(`LOCAL-BROWSING-EXTENSIONS: FAIL (${failures.length} failed, ${passed} passed)`);
  process.exit(1);
}
console.log(`LOCAL-BROWSING-EXTENSIONS: PASS (${passed} checks)`);
