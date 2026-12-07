// Fast Node verification suite for FMSWEB-0098 (matrix rows 92-97 and 160; register F092-F097,
// F160; CAPTURE-OUTPUT 0.12 including 0.9, 0.10, and 0.11 Part A): verifies capture naming/sanitization,
// PNG tIME & JPEG EXIF timestamps, BOM/EOL preservation, picker/download draft retention, BMP/TIFF/EXIF
// round-trips, image transforms/filters/draw undo/redo, text/Markdown find/replace/recovery, pure-JS
// GIF LZW decode + H.264 MP4 mux & safe replacement, Notes manager, and locale/help parity.

import assert from 'node:assert/strict';

import {
  createOrdinalAllocator,
  decodeTextPreservingFormat,
  encodeNewTextCapture,
  encodeTextPreservingFormat,
  formatCaptureName,
  handoffCaptureViaDownload,
  hasAtomicFolderPublish,
  inPlaceSaveText,
  insertPngTimeChunk,
  readPngTimeChunk,
  sanitizeUserFilename,
  saveCaptureViaPicker,
} from '../web/data/capture-output.js';
import {
  buildMinimalExifTiff,
  derivedImageName,
  encodeBmp,
  encodeTiff,
  extractDonorExifTiff,
  injectExifIntoJpeg,
  injectExifIntoPng,
  injectExifIntoWebp,
  inspectImageReplaceability,
  isMultiPageTiff,
  sanitizeExifTiff,
  tempImageSiblingName,
  writeImageToDirectory,
} from '../web/data/image-codecs.js';
import {
  computeAnimationCfrSchedule,
  decodeGifFrames,
  detectAnimatedImage,
  evenVideoDimensions,
  mp4TempName,
  muxH264ToMp4,
  replaceAnimationWithMp4,
  selectFreeMp4TargetName,
  verifyMp4Output,
} from '../web/data/animation-mp4.js';
import { parseImageMetadata, parseMediaMetadata, parseTiffExif } from '../web/data/media-metadata.js';
import { createEditorDraftStore } from '../web/data/editor-draft-store.js';
import { createNotesStore } from '../web/data/notes-store.js';
import {
  applyColorAdjustments,
  createImageEditorState,
  resizeCropHandle,
} from '../web/app/image-editor.js';
import {
  createTextEditorSession,
  findTextMatches,
  parseMarkdownBlocks,
} from '../web/app/text-editor.js';
import { createNotesSession, extractNotePreview } from '../web/app/notes-session.js';
import { missingEditorKeys } from '../web/app/editor-strings.js';
import { localeCodes, missingKeys } from '../web/app/strings.js';
import { helpEntries } from '../web/app/help.js';
import { missingHelpTexts } from '../web/app/help-text.js';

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

function makeMemDir(name) {
  const files = new Map();
  return {
    kind: 'directory',
    name,
    _files: files,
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
          return {
            name: fname,
            size: rec.data.byteLength,
            lastModified: rec.lastModified,
            async arrayBuffer() { return rec.data.slice().buffer; },
          };
        },
        async createWritable() {
          const chunks = [];
          return {
            async write(chunk) {
              chunks.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
            },
            async close() {
              const total = chunks.reduce((s, c) => s + c.byteLength, 0);
              const out = new Uint8Array(total);
              let off = 0;
              for (const c of chunks) { out.set(c, off); off += c.byteLength; }
              files.set(fname, { data: out, lastModified: Date.now() });
            },
          };
        },
      };
    },
    async removeEntry(ename) {
      if (!files.has(ename)) throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
      files.delete(ename);
    },
    async *values() {
      for (const fname of files.keys()) yield await this.getFileHandle(fname, { create: false });
    },
  };
}

function makeMinimalPng() {
  // Valid 1x1 PNG (signature + IHDR + IDAT + IEND).
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00,
    0x1f, 0x15, 0xc4, 0x89,
    0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
    0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
    0x0d, 0x0a, 0x2d, 0xb4,
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);
}

function makeMinimalJpeg() {
  return new Uint8Array([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x02, 0x00, 0x03, 0x01, 0x11, 0x00,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    0xff, 0xd9,
  ]);
}

function makeMinimalWebp() {
  // RIFF WEBP with VP8X (2x2) + dummy VP8 payload
  const out = new Uint8Array(30);
  out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  new DataView(out.buffer).setUint32(4, 22, true);
  out.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  out.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
  new DataView(out.buffer).setUint32(16, 10, true);
  out[24] = 1; // width - 1
  out[27] = 1; // height - 1
  return out;
}

function makeTwoFrameGif() {
  // Minimal valid 2-frame 1x1 GIF89a with GCE transparency + LZW data.
  return new Uint8Array([
    // Header + LSD (1x1, GCT 2 colours: red, blue)
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,
    0xff, 0x00, 0x00, 0x00, 0x00, 0xff,
    // Frame 1 GCE (delay 50ms, transparent index 1)
    0x21, 0xf9, 0x04, 0x05, 0x05, 0x00, 0x01, 0x00,
    // Image Descriptor 1 (1x1) + LZW min=2, 2 bytes: [0x04, 0x01] -> clear(4), pixel(0), eoi(5)
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0x02, 0x02, 0x44, 0x01, 0x00,
    // Frame 2 GCE (delay 100ms, opaque index 1)
    0x21, 0xf9, 0x04, 0x04, 0x0a, 0x00, 0x00, 0x00,
    // Image Descriptor 2 (1x1) + LZW pixel 1 (0x4c = clear(4) + 1(1<<3) + eoi(5<<6)... -> 0x4c, 0x01)
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0x02, 0x02, 0x4c, 0x01, 0x00,
    0x3b,
  ]);
}

await check('CAPTURE-OUTPUT 0.12 naming, sanitization, ASCII digits and atomic boundary', async () => {
  assert.equal(hasAtomicFolderPublish(), false);
  const fixedDate = new Date(2026, 11, 2, 14, 5, 9);
  assert.equal(formatCaptureName({ kind: 'text', date: fixedDate }), 'text_261202_140509.txt');
  assert.equal(formatCaptureName({ kind: 'drawing', ext: '.jpeg', date: fixedDate, label: 'My:Photo/1*', ordinal: 2 }), 'drawing_261202_140509_My_Photo_1_ (2).jpg');
  assert.equal(sanitizeUserFilename('  report.txt  ', '.txt'), 'report.txt');
  assert.equal(sanitizeUserFilename('bad\\name?.jpg', '.jpg'), 'bad_name_.jpg');
  assert.equal(sanitizeUserFilename('   ...  ', '.txt'), null);
  const longTyped = sanitizeUserFilename('я'.repeat(200), '.txt');
  assert.ok(new TextEncoder().encode(longTyped).byteLength <= 255);

  const alloc = createOrdinalAllocator();
  const res = await Promise.all([
    alloc.allocate('text_261202_140509.txt'),
    alloc.allocate('text_261202_140509.txt'),
    alloc.allocate('text_261202_140509.txt'),
  ]);
  assert.deepEqual(res.map((r) => r.name), [
    'text_261202_140509.txt',
    'text_261202_140509 (2).txt',
    'text_261202_140509 (3).txt',
  ]);
});

await check('CAPTURE-OUTPUT 0.12 PNG tIME, UTF-8/UTF-16 BOM/EOL, picker & download hand-off', async () => {
  const dt = new Date(2026, 11, 2, 18, 30, 45);
  const pngWithTime = insertPngTimeChunk(makeMinimalPng(), dt);
  const parsedTime = readPngTimeChunk(pngWithTime);
  assert.deepEqual(parsedTime, { year: 2026, month: 12, day: 2, hour: 18, minute: 30, second: 45 });

  // New text: UTF-8 without BOM, LF
  const newBytes = encodeNewTextCapture('line1\r\nline2\rline3');
  assert.deepEqual([...newBytes.slice(0, 3)], [0x6c, 0x69, 0x6e]);
  assert.equal(new TextDecoder().decode(newBytes), 'line1\nline2\nline3');

  // Existing UTF-8 BOM + CRLF preservation
  const origBytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('a\r\nb\r\n')]);
  const decoded = decodeTextPreservingFormat(origBytes);
  assert.equal(decoded.format.bom, true);
  assert.equal(decoded.format.eol, '\r\n');
  const reencoded = encodeTextPreservingFormat('a\nc', decoded.format);
  assert.deepEqual([...reencoded.slice(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.equal(new TextDecoder().decode(reencoded.slice(3)), 'a\r\nc');

  // In-place save preserves encoding
  const dir = makeMemDir('TxtDir');
  dir._files.set('note.md', { data: origBytes, lastModified: 1000 });
  const fh = await dir.getFileHandle('note.md', { create: false });
  const inPlace = await inPlaceSaveText({ fileHandle: fh, text: 'x\ny', originalFormat: decoded.format });
  assert.equal(inPlace.ok, true);
  assert.deepEqual([...dir._files.get('note.md').data.slice(0, 3)], [0xef, 0xbb, 0xbf]);

  // Picker cancel / permission denial preserves draft
  const draftStore = createEditorDraftStore({ idbFactory: null });
  const session = createTextEditorSession({
    content: 'unsaved capture',
    isNewCapture: true,
    draftId: 'cap-1',
    draftStore,
    allocator: createOrdinalAllocator(),
  });
  const cancelRes = await session.saveViaPicker({
    win: { showSaveFilePicker: async () => { throw Object.assign(new Error('cancel'), { name: 'AbortError' }); } },
  });
  assert.equal(cancelRes.cancelled, true);
  assert.ok((await draftStore.loadDraft('cap-1'))?.content === 'unsaved capture');

  // Disclosed download hand-off keeps draft until confirmed
  const downloaded = [];
  const dlRes = await session.saveViaDownload({
    saveBytesFn: (name, bytes) => downloaded.push({ name, bytes }),
  });
  assert.equal(dlRes.mode, 'download');
  assert.equal(downloaded.length, 1);
  assert.ok(session.snapshot().pendingDownload);
  assert.ok(await draftStore.loadDraft('cap-1'));
  await session.confirmDownloadArrival();
  assert.equal(session.snapshot().pendingDownload, null);
  assert.equal(await draftStore.loadDraft('cap-1'), null);
  session.dispose();
});

await check('F092-F095 image editor transforms, pixel filters, drawing undo/redo, BMP/TIFF & EXIF', async () => {
  // F092 crop handles & derived naming
  const moved = resizeCropHandle({ x: 0.2, y: 0.2, w: 0.4, h: 0.4 }, 'se', 0.1, 0.2);
  assert.ok(Math.abs(moved.w - 0.5) < 1e-6 && Math.abs(moved.h - 0.6) < 1e-6);
  const cropName = derivedImageName('vacation.jpg', 'crop', 'png', new Date(2026, 11, 2, 9, 8));
  assert.equal(cropName, 'vacation_crop-261202-0908.png');

  // F093 filters
  const px = new Uint8ClampedArray([100, 150, 200, 255]);
  const neg = applyColorAdjustments(px, 1, 1, { filter: 'negative' });
  assert.deepEqual([...neg], [155, 105, 55, 255]);
  const gray = applyColorAdjustments(px, 1, 1, { filter: 'grayscale' });
  assert.equal(gray[0], gray[1]);
  assert.equal(gray[1], gray[2]);

  // F094 state undo/redo & clean/dirty tracking
  const st = createImageEditorState({ width: 800, height: 600, fileName: 'pic.jpg' });
  assert.equal(st.snapshot().dirty, false);
  st.rotate(90);
  assert.equal(st.snapshot().dirty, true);
  assert.deepEqual(st.outputDimensions(), { width: 600, height: 800 });
  st.addStroke({ tool: 'brush', points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.5 }], color: '#000000', thickness: 4 });
  st.addStroke({ tool: 'rect', x1: 0.1, y1: 0.1, x2: 0.3, y2: 0.3, color: '#e53935', thickness: 2 });
  assert.equal(st.snapshot().strokes.length, 2);
  st.markSaved();
  assert.equal(st.snapshot().dirty, false);
  st.undo();
  assert.equal(st.snapshot().strokes.length, 1);
  assert.equal(st.snapshot().dirty, true);
  st.redo();
  assert.equal(st.snapshot().strokes.length, 2);
  assert.equal(st.snapshot().dirty, false);

  // F095 pre-open replaceability & multi-frame detection
  assert.equal(inspectImageReplaceability({ fileName: 'anim.gif', canWriteDirectory: true }).reason, 'FormatNotWritable');
  assert.equal(inspectImageReplaceability({ fileName: 'icon.ico', canWriteDirectory: true }).reason, 'FormatNotWritable');
  assert.equal(inspectImageReplaceability({ fileName: 'vec.wmf', canWriteDirectory: true }).reason, 'FormatNotWritable');
  assert.equal(inspectImageReplaceability({ fileName: 'pic.png', canWriteDirectory: true, insideArchive: true }).reason, 'InsideArchive');
  assert.equal(inspectImageReplaceability({ fileName: 'pic.webp', canWriteDirectory: true, webpSupported: false }).reason, 'WebpEncodeUnsupported');
  assert.equal(inspectImageReplaceability({ fileName: 'pic.jpg', canWriteDirectory: true }).allowed, true);
  const animWebp = makeMinimalWebp();
  animWebp[20] |= 0x02;
  assert.equal(inspectImageReplaceability({ fileName: 'anim.webp', bytes: animWebp, canWriteDirectory: true }).reason, 'MultiFrame');
  // 2-page TIFF stub (IFD0 with 0 entries + non-zero nextIfdOffset pointing to IFD1)
  const multiTiff = new Uint8Array(24);
  multiTiff.set([0x49, 0x49, 42, 0, 8, 0, 0, 0], 0);
  new DataView(multiTiff.buffer).setUint16(8, 0, true);
  new DataView(multiTiff.buffer).setUint32(10, 16, true);
  assert.equal(isMultiPageTiff(multiTiff), true);
  assert.equal(inspectImageReplaceability({ fileName: 'scan.tiff', bytes: multiTiff, canWriteDirectory: true }).reason, 'MultiFrame');

  // F095 BMP & TIFF encoding + EXIF preservation (Orientation removed when upright, PixelX/YDimension written)
  const bmp = encodeBmp(new Uint8ClampedArray([10, 20, 30, 255, 40, 50, 60, 128]), 2, 1);
  assert.equal(bmp[0], 0x42);
  assert.equal(bmp[1], 0x4d);

  const donorWithOrientation = new Uint8Array([
    0x49, 0x49, 42, 0, 8, 0, 0, 0,
    2, 0,
    0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0,
    0x32, 0x01, 2, 0, 20, 0, 0, 0, 38, 0, 0, 0,
    0, 0, 0, 0,
    ...new TextEncoder().encode('2026:12:02 12:34:56\0'),
  ]);
  const sanitizedUpright = sanitizeExifTiff(donorWithOrientation, { orientationPolicy: 'PixelsAreUpright', width: 640, height: 480 });
  const tiff = encodeTiff(new Uint8ClampedArray([1, 2, 3, 255]), 640, 480, { exifTiffBytes: sanitizedUpright });
  const tiffExif = parseTiffExif(tiff, 0);
  assert.equal(tiffExif.orientation, null);
  assert.equal(tiffExif.pixelXDimension, 640);
  assert.equal(tiffExif.pixelYDimension, 480);
  assert.equal(tiffExif.dateTaken, '2026:12:02 12:34:56');

  const sanitizedRaw = sanitizeExifTiff(donorWithOrientation, { orientationPolicy: 'PixelsAreRaw', width: 640, height: 480 });
  assert.equal(parseTiffExif(sanitizedRaw, 0).orientation, 6);
  assert.equal(sanitizeExifTiff(new Uint8Array([1, 2, 3])), null);

  const jpgExif = injectExifIntoJpeg(makeMinimalJpeg(), sanitizedUpright);
  const jpgParsed = parseImageMetadata(jpgExif);
  assert.equal(jpgParsed.exif.orientation, null);
  assert.equal(jpgParsed.exif.pixelXDimension, 640);
  assert.equal(jpgParsed.exif.pixelYDimension, 480);
  const pngExif = injectExifIntoPng(makeMinimalPng(), sanitizedUpright);
  assert.equal(parseImageMetadata(pngExif).exif.dateTaken, '2026:12:02 12:34:56');
  const webpExif = injectExifIntoWebp(makeMinimalWebp(), sanitizedUpright);
  assert.equal(parseImageMetadata(webpExif).exif.dateTaken, '2026:12:02 12:34:56');
  assert.ok(extractDonorExifTiff(jpgExif));

  // Safe copy write avoids overwrite
  const imgDir = makeMemDir('Images');
  imgDir._files.set('pic_edit-261202-0908.png', { data: new Uint8Array([1, 2, 3]), lastModified: 1 });
  const wRes = await writeImageToDirectory({ directory: imgDir, filename: 'pic_edit-261202-0908.png', bytes: pngExif, overwrite: false });
  assert.equal(wRes.ok, true);
  assert.equal(wRes.name, 'pic_edit-261202-0908 (2).png');

  // Temp-before-swap overwrite via .fms-tmp-<id>.<ext> + .fms-bak recovery
  assert.equal(tempImageSiblingName('photo.jpg', 'abc'), 'photo.fms-tmp-abc.jpg');
  const swapFiles = new Map([['photo.png', new Uint8Array([9, 9, 9])]]);
  const swapOps = [];
  const moveDir = {
    async getFileHandle(fname, { create = false } = {}) {
      if (!swapFiles.has(fname)) {
        if (!create) throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
        swapFiles.set(fname, new Uint8Array(0));
      }
      return {
        name: fname,
        async getFile() {
          const buf = swapFiles.get(fname);
          return { size: buf.byteLength, arrayBuffer: async () => buf.slice().buffer };
        },
        async createWritable() {
          const chunks = [];
          return {
            async write(c) { chunks.push(c); },
            async close() {
              const total = chunks.reduce((s, c) => s + c.byteLength, 0);
              const out = new Uint8Array(total);
              let o = 0;
              for (const c of chunks) { out.set(c, o); o += c.byteLength; }
              swapFiles.set(fname, out);
              swapOps.push(`write:${fname}`);
            },
          };
        },
        async move(nextName) {
          swapOps.push(`move:${fname}->${nextName}`);
          const data = swapFiles.get(fname);
          swapFiles.delete(fname);
          swapFiles.set(nextName, data);
        },
      };
    },
    async removeEntry(ename) {
      swapOps.push(`rm:${ename}`);
      swapFiles.delete(ename);
    },
  };
  const owRes = await writeImageToDirectory({ directory: moveDir, filename: 'photo.png', bytes: pngExif, overwrite: true });
  assert.equal(owRes.ok, true);
  assert.equal(owRes.swappedViaTemp, true);
  assert.ok(swapOps.some((op) => op.startsWith('write:photo.fms-tmp-')));
  assert.ok(swapOps.some((op) => op.includes('.fms-bak-')));
  assert.equal(swapFiles.size, 1);
  assert.deepEqual(swapFiles.get('photo.png'), pngExif);
});

await check('F096 Markdown safe AST, find/replace, and 5s auto-save recovery', async () => {
  const blocks = parseMarkdownBlocks('# Heading\n\nParagraph with **bold** and [bad](javascript:alert(1)) and [ok](https://example.com).\n\n- item 1\n- item 2');
  assert.equal(blocks[0].type, 'heading');
  assert.equal(blocks[1].type, 'paragraph');
  assert.equal(blocks[1].inlines.some((t) => t.type === 'link' && t.href.startsWith('javascript:')), false);
  assert.equal(blocks[1].inlines.some((t) => t.type === 'link' && t.href === 'https://example.com'), true);

  assert.equal(findTextMatches('Alpha alpha ALPHA', 'alpha', { caseSensitive: false }).length, 3);
  assert.equal(findTextMatches('Alpha alpha ALPHA', 'alpha', { caseSensitive: true }).length, 1);

  const draftStore = createEditorDraftStore({ idbFactory: null });
  await draftStore.saveDraft({ id: 'file:readme.md', content: 'recovered body' });
  const session = createTextEditorSession({
    fileName: 'readme.md',
    content: 'original body',
    draftStore,
  });
  const found = await session.checkRecoveryDraft();
  assert.ok(found);
  assert.equal(session.applyRecoveredDraft(), true);
  assert.equal(session.snapshot().content, 'recovered body');
  session.setFindQuery('body');
  session.setReplaceQuery('text');
  assert.equal(session.replaceAll(), 1);
  assert.equal(session.snapshot().content, 'recovered text');
  session.dispose();
});

await check('F097 animation detection, pure-JS GIF decode, H.264 MP4 mux & safe replacement', async () => {
  // Rule 1: odd dimensions truncated (trunc(iw/2)*2) and CFR clamped 1..50 fps
  assert.deepEqual(evenVideoDimensions(101, 55), { width: 100, height: 54 });
  assert.deepEqual(evenVideoDimensions(1, 3), { width: 2, height: 2 });
  const fastSched = computeAnimationCfrSchedule([
    { rgba: new Uint8ClampedArray(4), durationUs: 10000 },
    { rgba: new Uint8ClampedArray(4), durationUs: 10000 },
  ]);
  assert.equal(fastSched.fps, 50);
  assert.equal(fastSched.frameDurationUs, 20000);
  const slowSched = computeAnimationCfrSchedule([
    { rgba: new Uint8ClampedArray(4), durationUs: 2500000 },
  ]);
  assert.equal(slowSched.fps, 1);
  assert.equal(slowSched.frameDurationUs, 1000000);

  const gifBytes = makeTwoFrameGif();
  const det = detectAnimatedImage(gifBytes, 'anim.gif');
  assert.equal(det.animated, true);
  assert.equal(det.format, 'gif');
  assert.equal(det.hasAlpha, true);
  assert.equal(det.frameCount, 2);

  const decoded = decodeGifFrames(gifBytes);
  assert.equal(decoded.width, 1);
  assert.equal(decoded.height, 1);
  assert.equal(decoded.frames.length, 2);
  assert.equal(decoded.frames[0].rgba[0], 255); // red pixel
  assert.equal(decoded.frames[1].rgba[2], 255); // blue pixel (index 1 opaque)

  // Build valid >= 1024 B H.264 Annex-B sample -> MP4 mux -> parseMediaMetadata verification
  const spsPpsIdr = new Uint8Array(1100);
  spsPpsIdr.set([
    0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xc0, 0x1f,
    0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80,
    0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21,
  ], 0);
  const mp4 = muxH264ToMp4({
    width: 320,
    height: 240,
    samples: [
      { data: spsPpsIdr, durationUs: 100000, isKey: true },
      { data: spsPpsIdr, durationUs: 100000, isKey: false },
    ],
  });
  const parsedMp4 = parseMediaMetadata(mp4);
  assert.equal(parsedMp4.container, 'MP4');
  assert.equal(parsedMp4.videoCodec, 'H.264');
  assert.equal(parsedMp4.frameCount, 2);
  assert.ok(Math.abs(parsedMp4.duration - 0.2) < 1e-4);
  // Verify ISO-BMFF avc1 VisualSampleEntry dimensions inside stsd.
  const stsdTag = [0x73, 0x74, 0x73, 0x64];
  const stsdIdx = mp4.findIndex((_, i) => stsdTag.every((b, k) => mp4[i + k] === b));
  assert.ok(stsdIdx > 0);
  const avc1Tag = [0x61, 0x76, 0x63, 0x31];
  const avc1Idx = mp4.findIndex((_, i) => i > stsdIdx && avc1Tag.every((b, k) => mp4[i + k] === b)) - 4;
  assert.ok(avc1Idx > stsdIdx);
  const dv = new DataView(mp4.buffer, mp4.byteOffset, mp4.byteLength);
  assert.equal(dv.getUint16(avc1Idx + 32, false), 320);
  assert.equal(dv.getUint16(avc1Idx + 34, false), 240);

  // Rule 2-3: temp naming, verification rules & atomic replacement
  assert.equal(mp4TempName('clip.gif'), 'clip.fms-tmp.mp4');
  assert.equal(verifyMp4Output({ bytes: new Uint8Array(200), expectedFrameCount: 2, expectedDurationSec: 0.2, fps: 10 }).reason, 'too-small');
  assert.equal(verifyMp4Output({ bytes: mp4, expectedFrameCount: 10, expectedDurationSec: 0.2, fps: 10 }).reason, 'frame-count-mismatch');
  assert.equal(verifyMp4Output({ bytes: mp4, expectedFrameCount: 2, expectedDurationSec: 2.0, fps: 10 }).reason, 'duration-mismatch');
  assert.equal(verifyMp4Output({ bytes: mp4 }).status, 'unverified');
  assert.equal(verifyMp4Output({ bytes: mp4, expectedFrameCount: 2, expectedDurationSec: 0.2, fps: 10 }).status, 'verified');

  const dir = makeMemDir('AnimDir');
  dir._files.set('clip.gif', { data: gifBytes, lastModified: 100 });
  assert.equal(await selectFreeMp4TargetName(dir, 'clip.gif'), 'clip.mp4');

  const badReplace = await replaceAnimationWithMp4({
    sourceDirectory: dir,
    originalName: 'clip.gif',
    mp4Bytes: new Uint8Array([1, 2, 3]),
    expectedFrameCount: 2,
    expectedDurationSec: 0.2,
    fps: 10,
  });
  assert.equal(badReplace.ok, false);
  assert.equal(badReplace.outcome, 'verification-failed');
  assert.ok(dir._files.has('clip.gif'));

  // EncodedUnverified keeps both MP4 and original
  const unvReplace = await replaceAnimationWithMp4({
    sourceDirectory: dir,
    originalName: 'clip.gif',
    mp4Bytes: mp4,
  });
  assert.equal(unvReplace.ok, true);
  assert.equal(unvReplace.outcome, 'encoded-unverified');
  assert.ok(dir._files.has('clip.gif'));
  assert.ok(dir._files.has('clip.mp4'));
  assert.equal(dir._files.has('clip.fms-tmp.mp4'), false);

  // Verified replacement chooses non-overwriting clip (2).mp4 and deletes original
  const okReplace = await replaceAnimationWithMp4({
    sourceDirectory: dir,
    originalName: 'clip.gif',
    mp4Bytes: mp4,
    expectedFrameCount: 2,
    expectedDurationSec: 0.2,
    fps: 10,
  });
  assert.equal(okReplace.ok, true);
  assert.equal(okReplace.outcome, 'replaced');
  assert.equal(okReplace.targetName, 'clip (2).mp4');
  assert.equal(dir._files.has('clip.gif'), false);
  assert.ok(dir._files.has('clip (2).mp4'));
  assert.equal(dir._files.has('clip.fms-tmp.mp4'), false);

  // Delete-original failure keeps verified MP4 intact
  dir._files.set('locked.gif', { data: gifBytes, lastModified: 100 });
  const failRmDir = {
    getFileHandle: dir.getFileHandle.bind(dir),
    async removeEntry(ename) {
      if (ename === 'locked.gif') throw new Error('locked');
      return dir.removeEntry(ename);
    },
  };
  const rmFail = await replaceAnimationWithMp4({
    sourceDirectory: failRmDir,
    originalName: 'locked.gif',
    mp4Bytes: mp4,
    expectedFrameCount: 2,
    expectedDurationSec: 0.2,
    fps: 10,
  });
  assert.equal(rmFail.ok, false);
  assert.equal(rmFail.outcome, 'delete-original-failed');
  assert.equal(rmFail.mp4Kept, true);
  assert.ok(dir._files.has('locked.mp4'));
  assert.ok(dir._files.has('locked.gif'));
});

await check('F160 Notes newest-first ordering, prefix read, cap, unreadable skip, selection & batch delete', async () => {
  const longLine = 'A'.repeat(250);
  assert.deepEqual(extractNotePreview(`\n  ${longLine} \n\n ${'B'.repeat(250)}\nThird`, 'fallback.txt'), {
    caption: 'A'.repeat(200),
    excerpt: 'B'.repeat(200),
  });
  assert.deepEqual(extractNotePreview('   \n  ', 'my_note.txt'), {
    caption: 'my_note',
    excerpt: '',
  });

  // Folder notes: bounded prefix read on large files + unreadable file skip
  const bigBody = `Big Header\nSecond line\n${'x'.repeat(10000)}needle_at_end`;
  const bigBytes = new TextEncoder().encode(bigBody);
  let sliceCalls = 0;
  let fullReadCalls = 0;
  const folderHandles = new Map([
    ['big.txt', {
      kind: 'file',
      name: 'big.txt',
      async getFile() {
        return {
          name: 'big.txt',
          size: bigBytes.byteLength,
          lastModified: 3000,
          slice(start, end) {
            sliceCalls += 1;
            const sub = bigBytes.slice(start, end);
            return { async arrayBuffer() { return sub.buffer; } };
          },
          async arrayBuffer() {
            fullReadCalls += 1;
            return bigBytes.slice().buffer;
          },
        };
      },
    }],
    ['broken.txt', {
      kind: 'file',
      name: 'broken.txt',
      async getFile() { throw Object.assign(new Error('unreadable'), { name: 'NotReadableError' }); },
    }],
  ]);
  const fakeNotesDir = {
    name: 'Notes',
    async getFileHandle(name) { return folderHandles.get(name); },
    async removeEntry(name) { folderHandles.delete(name); },
    async *values() {
      for (const h of folderHandles.values()) yield h;
    },
  };

  let tick = 1000;
  const store = createNotesStore({ idbFactory: null, now: () => tick });
  const folderList = await store.listFolderNotes(fakeNotesDir);
  assert.equal(folderList.length, 1);
  assert.equal(folderList[0].name, 'big.txt');
  assert.equal(folderList[0].isPrefixOnly, true);
  assert.equal(sliceCalls, 1);
  assert.equal(fullReadCalls, 0);

  const session = createNotesSession({
    store,
    allocator: createOrdinalAllocator(),
    now: () => tick,
  });
  await session.init();
  const n1 = await session.createNote();
  await session.saveNoteContent(n1.id, 'Shopping list\nMilk and bread');
  tick = 2000;
  const n2 = await session.createNote();
  await session.saveNoteContent(n2.id, 'Ideas\nBuild offline editor');
  await session.saveFolderNoteInPlace; // no-op reference check
  session.state.folderHandle = fakeNotesDir;
  await session.refresh();

  assert.equal(session.state.filtered[0].name, 'big.txt');
  assert.equal(session.state.filtered[1].caption, 'Ideas');
  assert.equal(session.state.filtered[2].caption, 'Shopping list');

  // Full-body search hydrates big.txt asynchronously
  session.setFilter('needle_at_end');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(session.state.filtered.length, 1);
  assert.equal(session.state.filtered[0].name, 'big.txt');
  assert.ok(fullReadCalls >= 1);

  // Selection mode, filter pruning & batch delete
  session.setFilter('');
  session.enterSelectionMode();
  session.selectAllVisible();
  assert.equal(session.state.selectedIds.size, 3);
  session.setFilter('Shopping');
  assert.equal(session.state.selectedIds.size, 1);
  assert.ok(session.state.selectedIds.has(n1.id));
  const batchRes = await session.deleteSelectedNotes();
  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.deleted, 1);
  assert.equal(session.state.selectionMode, false);
  assert.equal(session.state.notes.some((n) => n.id === n1.id), false);

  const exported = [];
  await session.exportNote(n2.id, { mode: 'download', saveBytesFn: (name, bytes) => exported.push({ name, bytes }) });
  assert.equal(exported.length, 1);
});

await check('Locales and CONTEXT-HELP parity for new editor & Notes surfaces', () => {
  assert.deepEqual(missingEditorKeys(), []);
  assert.deepEqual(missingKeys(), []);
  assert.deepEqual(missingHelpTexts(helpEntries.map((e) => e.id), localeCodes), []);
});

if (failures.length > 0) {
  console.error(`EDITING-NOTES: FAIL (${failures.length} failed, ${passed} passed)`);
  for (const f of failures) console.error('FAIL', f);
  process.exit(1);
}
console.log(`EDITING-NOTES: PASS (${passed} checks)`);
