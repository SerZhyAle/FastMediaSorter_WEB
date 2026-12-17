// Fast Node verification suite for FMSWEB-0149 (Animated image playback controls and frame export):
// verifies GIF/APNG/WebP detection and head sniffing, pure-JS incremental GIF and APNG decoding,
// bounded LRU frame cache eviction, Safari animated-WebP unsupported fallback, playback speed/pause/
// step/scrub state machine, keyboard shortcuts, PNG single-frame save, cancellable ZIP all-frame
// export verified with vendored fflate unzipSync, and EN/RU/UK locale + help parity.

import assert from 'node:assert/strict';
import { unzipSync } from '../web/vendor/fflate/browser.js';
import { crc32 } from '../web/data/capture-output.js';
import {
  buildApngFramePng,
  createBoundedFrameCache,
  encodeRgbaToPng,
  exportAllFramesToZip,
  framePngFilename,
  framesZipFilename,
  inspectAnimatedImage,
  openAnimationDecoder,
  parseApngIndex,
  parseGifIndex,
  parseWebpIndex,
  sniffAnimationHead,
} from '../web/data/animation-frames.js';
import {
  computeFrameDelayMs,
  createAnimationPlayer,
  DEFAULT_SPEED,
  SPEED_OPTIONS,
} from '../web/app/animation-player.js';
import { animationCommand } from '../web/app/viewer-keys.js';
import { getPlayerStrings, missingPlayerKeys } from '../web/app/player-strings.js';
import { helpEntries } from '../web/app/help.js';
import { missingHelpTexts } from '../web/app/help-text.js';
import { localeCodes } from '../web/app/strings.js';

let passed = 0;
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok ${name}`);
  } catch (error) {
    failures.push(`${name}: ${error?.stack || error?.message || error}`);
  }
}

function writeU32be(arr, off, val) {
  arr[off] = (val >>> 24) & 0xff;
  arr[off + 1] = (val >>> 16) & 0xff;
  arr[off + 2] = (val >>> 8) & 0xff;
  arr[off + 3] = val & 0xff;
}

function pngChunk(type, payload) {
  const out = new Uint8Array(12 + payload.byteLength);
  writeU32be(out, 0, payload.byteLength);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  writeU32be(out, 8 + payload.byteLength, crc32(out, 4, 8 + payload.byteLength));
  return out;
}

function concatBytes(parts) {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
}

function makeThreeFrameGif() {
  // 1x1 GIF89a with 4-colour GCT: 0=red, 1=green, 2=blue, 3=white; delays 80ms, 120ms, 100ms.
  // LZW minCodeSize=2 => clear=4, eoi=5:
  //   pixel 0: clear(4) + 0 + eoi(5) -> bits 100 | 000<<3 | 101<<6 = 0b101_000_100 = 0x144 -> [0x44, 0x01]
  //   pixel 1: clear(4) + 1 + eoi(5) -> bits 100 | 001<<3 | 101<<6 = 0b101_001_100 = 0x14c -> [0x4c, 0x01]
  //   pixel 2: clear(4) + 2 + eoi(5) -> bits 100 | 010<<3 | 101<<6 = 0b101_010_100 = 0x154 -> [0x54, 0x01]
  return new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x81, 0x00, 0x00,
    255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255,
    // Frame 0: delay 8*10=80ms, disposal 0, pixel 0 (red)
    0x21, 0xf9, 0x04, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0x02, 0x02, 0x44, 0x01, 0x00,
    // Frame 1: delay 12*10=120ms, disposal 2 (clear to bg), pixel 1 (green)
    0x21, 0xf9, 0x04, 0x08, 0x0c, 0x00, 0x00, 0x00,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0x02, 0x02, 0x4c, 0x01, 0x00,
    // Frame 2: delay 10*10=100ms, disposal 0, pixel 2 (blue)
    0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0x02, 0x02, 0x54, 0x01, 0x00,
    0x3b,
  ]);
}

function makeSingleFrameGif() {
  return new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,
    255, 0, 0, 0, 0, 255,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0x02, 0x02, 0x44, 0x01, 0x00,
    0x3b,
  ]);
}

function makeStillPng() {
  return encodeRgbaToPng(new Uint8ClampedArray([255, 0, 0, 255]), 1, 1);
}

function makeFctlPayload(seq, w, h, x, y, delayNum, delayDen, disposeOp, blendOp) {
  const b = new Uint8Array(26);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, seq, false);
  dv.setUint32(4, w, false);
  dv.setUint32(8, h, false);
  dv.setUint32(12, x, false);
  dv.setUint32(16, y, false);
  dv.setUint16(20, delayNum, false);
  dv.setUint16(22, delayDen, false);
  b[24] = disposeOp;
  b[25] = blendOp;
  return b;
}

function makeTwoFrameApng({ skipDefaultIdat = false } = {}) {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  writeU32be(ihdr, 0, 2);
  writeU32be(ihdr, 4, 2);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const actl = new Uint8Array(8);
  writeU32be(actl, 0, 2); // 2 frames
  writeU32be(actl, 4, 0); // infinite loop

  const fakePayload0 = new Uint8Array([0x78, 0x01, 0x01, 0x01, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x00, 0x01]);
  const fakePayload1 = new Uint8Array([0x78, 0x01, 0x01, 0x01, 0x00, 0xfe, 0xff, 0x01, 0x00, 0x00, 0x00, 0x02]);
  const fdatWithSeq = (seq, body) => {
    const out = new Uint8Array(4 + body.byteLength);
    writeU32be(out, 0, seq);
    out.set(body, 4);
    return out;
  };

  if (skipDefaultIdat) {
    return concatBytes([
      sig,
      pngChunk('IHDR', ihdr),
      pngChunk('acTL', actl),
      pngChunk('IDAT', new Uint8Array([1, 2, 3])), // static default image before first fcTL
      pngChunk('fcTL', makeFctlPayload(0, 2, 2, 0, 0, 60, 1000, 1, 0)),
      pngChunk('fdAT', fdatWithSeq(1, fakePayload0)),
      pngChunk('fcTL', makeFctlPayload(2, 1, 1, 1, 1, 150, 1000, 0, 1)),
      pngChunk('fdAT', fdatWithSeq(3, fakePayload1)),
      pngChunk('IEND', new Uint8Array(0)),
    ]);
  }
  return concatBytes([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('acTL', actl),
    pngChunk('fcTL', makeFctlPayload(0, 2, 2, 0, 0, 5, 100, 0, 0)),
    pngChunk('IDAT', fakePayload0),
    pngChunk('fcTL', makeFctlPayload(1, 2, 2, 0, 0, 10, 100, 0, 1)),
    pngChunk('fdAT', fdatWithSeq(2, fakePayload1)),
    pngChunk('IEND', new Uint8Array(0)),
  ]);
}

function makeAnimatedWebp(frameDurationsMs = [60, 140]) {
  const chunks = [];
  const vp8x = new Uint8Array(10);
  vp8x[0] = 0x02 | 0x10; // anim + alpha
  vp8x[4] = 3; // width = 4
  vp8x[7] = 3; // height = 4
  const wrapChunk = (tag, body) => {
    const pad = body.byteLength % 2;
    const out = new Uint8Array(8 + body.byteLength + pad);
    for (let i = 0; i < 4; i += 1) out[i] = tag.charCodeAt(i);
    new DataView(out.buffer).setUint32(4, body.byteLength, true);
    out.set(body, 8);
    return out;
  };
  chunks.push(wrapChunk('VP8X', vp8x));
  for (const dur of frameDurationsMs) {
    const anmf = new Uint8Array(16);
    anmf[12] = dur & 0xff;
    anmf[13] = (dur >> 8) & 0xff;
    anmf[14] = (dur >> 16) & 0xff;
    chunks.push(wrapChunk('ANMF', anmf));
  }
  const body = concatBytes(chunks);
  const riff = new Uint8Array(12 + body.byteLength);
  riff.set([0x52, 0x49, 0x46, 0x46], 0);
  new DataView(riff.buffer).setUint32(4, 4 + body.byteLength, true);
  riff.set([0x57, 0x45, 0x42, 0x50], 8);
  riff.set(body, 12);
  return riff;
}

function makeStillWebp() {
  const out = new Uint8Array(30);
  out.set([0x52, 0x49, 0x46, 0x46], 0);
  new DataView(out.buffer).setUint32(4, 22, true);
  out.set([0x57, 0x45, 0x42, 0x50], 8);
  out.set([0x56, 0x50, 0x38, 0x58], 12);
  new DataView(out.buffer).setUint32(16, 10, true);
  out[20] = 0x00; // no animation flag
  return out;
}

await check('detects multi-frame GIF, APNG and animated WebP while rejecting single-frame stills', () => {
  assert.equal(sniffAnimationHead(makeStillPng()).maybeAnimated, false);
  assert.equal(sniffAnimationHead(makeSingleFrameGif()).maybeAnimated, false);
  assert.equal(sniffAnimationHead(makeStillWebp()).maybeAnimated, false);
  assert.equal(inspectAnimatedImage(makeStillPng(), 'still.png').animated, false);
  assert.equal(inspectAnimatedImage(makeSingleFrameGif(), 'one.gif').animated, false);
  assert.equal(inspectAnimatedImage(makeStillWebp(), 'still.webp').animated, false);

  const gif = inspectAnimatedImage(makeThreeFrameGif(), 'loop.gif');
  assert.equal(gif.animated, true);
  assert.equal(gif.format, 'gif');
  assert.equal(gif.frameCount, 3);
  assert.deepEqual(gif.durationsMs, [80, 120, 100]);

  const apng = inspectAnimatedImage(makeTwoFrameApng(), 'sticker.png');
  assert.equal(apng.animated, true);
  assert.equal(apng.format, 'apng');
  assert.equal(apng.frameCount, 2);
  assert.deepEqual(apng.durationsMs, [50, 100]);

  const webp = inspectAnimatedImage(makeAnimatedWebp([60, 140]), 'clip.webp');
  assert.equal(webp.animated, true);
  assert.equal(webp.format, 'webp');
  assert.equal(webp.frameCount, 2);
  assert.deepEqual(webp.durationsMs, [60, 140]);
  assert.equal(webp.width, 4);
  assert.equal(webp.height, 4);

  // Truncated GIF head whose trailer is past the head slice stays maybeAnimated=true
  const gifFull = makeThreeFrameGif();
  const gifPrefix = gifFull.subarray(0, 32);
  const headVerdict = sniffAnimationHead(gifPrefix, gifFull.length);
  assert.equal(headVerdict.maybeAnimated, true);
  assert.equal(headVerdict.definite, false);
});

await check('pure-JS GIF incremental decoder produces accurate RGBA frames and bounds cache memory', async () => {
  const gifBytes = makeThreeFrameGif();
  const idx = parseGifIndex(gifBytes);
  assert.equal(idx.frameCount, 3);

  // Budget of 8 bytes fits only 1 cached entry (each 1x1 entry stores rendered + postDisposal = 8 bytes).
  const dec = await openAnimationDecoder({
    bytes: gifBytes,
    name: 'loop.gif',
    maxCacheBytes: 8,
    win: {},
  });
  assert.equal(dec.supported, true);
  assert.equal(dec.backend, 'gif-js');
  const f0 = await dec.getFrame(0);
  assert.deepEqual([...f0.rgba], [255, 0, 0, 255]);
  const f1 = await dec.getFrame(1);
  assert.deepEqual([...f1.rgba], [0, 255, 0, 255]);
  assert.equal(dec.cacheStats().entries, 1);
  const f2 = await dec.getFrame(2);
  assert.deepEqual([...f2.rgba], [0, 0, 255, 255]);
  assert.equal(dec.cacheStats().entries, 1);
  // Stepping back from evicted state recomposites cleanly from frame 0.
  const f0Again = await dec.getFrame(0);
  assert.deepEqual([...f0Again.rgba], [255, 0, 0, 255]);
  dec.close();
});

await check('pure-JS APNG parser synthesizes standalone PNG frames and handles default IDAT + disposal/blend', async () => {
  const apngBytes = makeTwoFrameApng({ skipDefaultIdat: true });
  const parsed = parseApngIndex(apngBytes);
  assert.equal(parsed.isApng, true);
  assert.equal(parsed.frameCount, 2);
  assert.deepEqual(parsed.durationsMs, [60, 150]);

  const frame0Png = buildApngFramePng(parsed, 0);
  assert.equal(frame0Png[0], 0x89);
  assert.equal(String.fromCharCode(...frame0Png.slice(12, 16)), 'IHDR');
  const frame1Png = buildApngFramePng(parsed, 1);
  const dv1 = new DataView(frame1Png.buffer, frame1Png.byteOffset, frame1Png.byteLength);
  assert.equal(dv1.getUint32(16, false), 1); // sub-rect width 1
  assert.equal(dv1.getUint32(20, false), 1); // sub-rect height 1

  const dec = await openAnimationDecoder({
    bytes: apngBytes,
    name: 'sticker.png',
    win: {},
    decodePngFrame: async (_pngBytes, frameMeta, idx) => {
      if (idx === 0) {
        // 2x2 opaque red; disposeOp=1 clears to transparent after frame 0.
        const buf = new Uint8ClampedArray(2 * 2 * 4);
        for (let i = 0; i < 4; i += 1) { buf[i * 4] = 200; buf[i * 4 + 3] = 255; }
        return buf;
      }
      assert.equal(frameMeta.xOffset, 1);
      assert.equal(frameMeta.yOffset, 1);
      return new Uint8ClampedArray([0, 100, 250, 255]);
    },
  });
  assert.equal(dec.supported, true);
  assert.equal(dec.backend, 'apng-js');
  const f0 = await dec.getFrame(0);
  assert.equal(f0.rgba[0], 200);
  const f1 = await dec.getFrame(1);
  // Top-left (0,0) cleared by frame 0 disposeOp=1; bottom-right (1,1) painted blue by frame 1.
  assert.equal(f1.rgba[3], 0);
  assert.deepEqual([...f1.rgba.slice(12, 16)], [0, 100, 250, 255]);
  dec.close();
});

await check('animated WebP uses ImageDecoder with LRU bitmap eviction and reports unsupported on Safari', async () => {
  const webpBytes = makeAnimatedWebp([60, 140, 80]);
  // Safari-like browser without ImageDecoder
  const safariDec = await openAnimationDecoder({ bytes: webpBytes, name: 'clip.webp', win: {} });
  assert.equal(safariDec.animated, true);
  assert.equal(safariDec.supported, false);
  assert.equal(safariDec.reason, 'webp-decode-unavailable');

  // Browser with ImageDecoder supporting image/webp
  let closedBitmaps = 0;
  let decoderClosed = false;
  class FakeImageDecoder {
    static async isTypeSupported(mime) { return mime === 'image/webp'; }
    constructor() {
      this.tracks = { ready: Promise.resolve(), selectedTrack: { frameCount: 3 } };
    }
    async decode({ frameIndex }) {
      return {
        image: {
          displayWidth: 2,
          displayHeight: 2,
          duration: (frameIndex + 1) * 50_000,
          close() {},
        },
      };
    }
    close() { decoderClosed = true; }
  }
  const fakeWin = {
    ImageDecoder: FakeImageDecoder,
    async createImageBitmap() {
      return { close() { closedBitmaps += 1; } };
    },
  };
  // Budget 16 bytes fits exactly 1 2x2 RGBA bitmap.
  const chromeDec = await openAnimationDecoder({ bytes: webpBytes, name: 'clip.webp', maxCacheBytes: 16, win: fakeWin });
  assert.equal(chromeDec.supported, true);
  assert.equal(chromeDec.backend, 'image-decoder');
  await chromeDec.getFrame(0);
  await chromeDec.getFrame(1);
  assert.equal(closedBitmaps, 1);
  chromeDec.close();
  assert.equal(closedBitmaps, 2);
  assert.equal(decoderClosed, true);
});

await check('bounded frame cache evicts least recently used entries cleanly', () => {
  const evicted = [];
  const cache = createBoundedFrameCache({ maxBytes: 20, onEvict: (k) => evicted.push(k) });
  cache.set(0, 'a', 10);
  cache.set(1, 'b', 10);
  assert.equal(cache.get(0), 'a'); // touch 0 so 1 becomes oldest
  cache.set(2, 'c', 10);
  assert.deepEqual(evicted, [1]);
  assert.equal(cache.has(0), true);
  assert.equal(cache.has(2), true);
  cache.clear();
  assert.equal(cache.stats().entries, 0);
});

await check('playback controller handles play/pause, speed scaling (0.25x..4x), stepping, scrubbing and unsupported state', async () => {
  assert.deepEqual([...SPEED_OPTIONS], [0.25, 0.5, 1, 2, 4]);
  assert.equal(DEFAULT_SPEED, 1);
  assert.equal(computeFrameDelayMs(100, 0.25), 400);
  assert.equal(computeFrameDelayMs(100, 2), 50);
  assert.equal(computeFrameDelayMs(100, 4), 25);

  const timers = [];
  let nextId = 1;
  const scheduledDelays = [];
  const scheduleTimer = (fn, ms) => {
    const id = nextId++;
    scheduledDelays.push(ms);
    timers.push({ id, fn, ms, cleared: false });
    return id;
  };
  const clearTimer = (id) => {
    const t = timers.find((item) => item.id === id);
    if (t) t.cleared = true;
  };
  const fireLatestTimer = async () => {
    const active = [...timers].reverse().find((t) => !t.cleared);
    assert.ok(active, 'expected an active timer');
    active.cleared = true;
    active.fn();
    await new Promise((r) => setTimeout(r, 0));
  };

  const renderedFrames = [];
  const player = createAnimationPlayer({
    onFrame: (f) => renderedFrames.push(f.index),
    scheduleTimer,
    clearTimer,
    win: {},
  });

  const loaded = await player.load({ bytes: makeThreeFrameGif(), name: 'photo.gif' });
  assert.equal(loaded.ok, true);
  assert.equal(player.snapshot().status, 'ready');
  assert.equal(player.snapshot().playing, true);
  assert.equal(player.snapshot().speed, 1);
  assert.equal(scheduledDelays.at(-1), 80); // frame 0 delay at 1x

  // Speed 0.25x -> 80 / 0.25 = 320ms
  player.setSpeed(0.25);
  assert.equal(player.snapshot().speed, 0.25);
  assert.equal(scheduledDelays.at(-1), 320);

  // Speed 2x -> 80 / 2 = 40ms, fire timer advances to frame 1 (120ms / 2 = 60ms)
  player.setSpeed(2);
  assert.equal(scheduledDelays.at(-1), 40);
  await fireLatestTimer();
  assert.equal(player.snapshot().currentFrame, 1);
  assert.equal(scheduledDelays.at(-1), 60);

  // Pause freezes exact frame
  player.pause();
  assert.equal(player.snapshot().playing, false);
  assert.equal(timers.every((t) => t.cleared), true);

  // Step forward & step back move 1 frame at a time while staying paused
  await player.stepForward();
  assert.equal(player.snapshot().currentFrame, 2);
  assert.equal(player.snapshot().playing, false);
  await player.stepForward(); // wraps 2 -> 0
  assert.equal(player.snapshot().currentFrame, 0);
  await player.stepBack(); // wraps 0 -> 2
  assert.equal(player.snapshot().currentFrame, 2);

  // Scrubbing to frame 1
  await player.seekTo(1);
  assert.equal(player.snapshot().currentFrame, 1);

  // Loading animated WebP on Safari-like win transitions to unsupported state
  const webpRes = await player.load({ bytes: makeAnimatedWebp([60, 140]), name: 'anim.webp' });
  assert.equal(webpRes.unsupported, true);
  assert.equal(player.snapshot().status, 'unsupported');
  assert.equal(player.snapshot().unsupportedReason, 'webp-decode-unavailable');

  player.dispose();
});

await check('keyboard commands map Space, Comma and Period without modifiers', () => {
  assert.equal(animationCommand({ key: ' ', code: 'Space' }), 'animPlayPause');
  assert.equal(animationCommand({ key: ',', code: 'Comma' }), 'animStepBack');
  assert.equal(animationCommand({ key: '.', code: 'Period' }), 'animStepForward');
  assert.equal(animationCommand({ key: ' ', code: 'Space', shiftKey: true }), null);
  assert.equal(animationCommand({ key: ',', code: 'Comma', ctrlKey: true }), null);
  assert.equal(animationCommand({ key: 'Escape', code: 'Escape' }), null);
  assert.equal(animationCommand({ key: 'ArrowRight', code: 'ArrowRight' }), null);
});

await check('single-frame PNG save and cancellable ZIP all-frame export produce valid PNGs and ZIP archives', async () => {
  assert.equal(framePngFilename('photo.gif', 11, 48), 'photo_frame_0012.png');
  assert.equal(framesZipFilename('photo.gif'), 'photo_frames.zip');

  const downloads = [];
  const player = createAnimationPlayer({
    scheduleTimer: () => 1,
    clearTimer: () => {},
    savePickerFn: async () => ({ ok: false, unsupported: true }),
    saveBytesFn: (name, bytes, mime) => downloads.push({ name, bytes, mime }),
    win: {},
  });

  await player.load({ bytes: makeThreeFrameGif(), name: 'photo.gif' });
  await player.stepForward(); // move to frame index 1 (frame 2 of 3)
  const single = await player.saveCurrentFrame();
  assert.equal(single.ok, true);
  assert.equal(single.name, 'photo_frame_0002.png');
  assert.equal(downloads[0].mime, 'image/png');
  assert.deepEqual([...downloads[0].bytes.slice(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(player.snapshot().notice.key, 'animFrameSaved');

  // Export all 3 frames to ZIP and unpack with vendored fflate unzipSync
  const progressEvents = [];
  const dec = await openAnimationDecoder({ bytes: makeThreeFrameGif(), name: 'photo.gif', win: {} });
  const zipRes = await exportAllFramesToZip({
    decoder: dec,
    originalName: 'photo.gif',
    onProgress: (p) => progressEvents.push(p),
    yieldBetweenFrames: false,
  });
  assert.equal(zipRes.ok, true);
  assert.equal(zipRes.filename, 'photo_frames.zip');
  assert.equal(progressEvents.length, 3);
  const unpacked = unzipSync(zipRes.zipBytes);
  assert.deepEqual(Object.keys(unpacked).sort(), [
    'photo_frame_0001.png',
    'photo_frame_0002.png',
    'photo_frame_0003.png',
  ]);
  for (const data of Object.values(unpacked)) {
    assert.deepEqual([...data.slice(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  }

  // Cancellation aborts export cleanly without saving a ZIP
  const abortController = new AbortController();
  const cancelledRes = await exportAllFramesToZip({
    decoder: dec,
    originalName: 'photo.gif',
    signal: abortController.signal,
    onProgress: ({ done }) => {
      if (done === 1) abortController.abort();
    },
    yieldBetweenFrames: false,
  });
  assert.equal(cancelledRes.ok, false);
  assert.equal(cancelledRes.cancelled, true);

  dec.close();
  player.dispose();
});

await check('EN, RU and UK animation strings and help entries have full parity', () => {
  assert.deepEqual(missingPlayerKeys(), []);
  for (const lang of ['en', 'ru', 'uk']) {
    const dict = getPlayerStrings(lang);
    assert.ok(dict.animWebpUnsupported.includes('Chrome'));
    assert.ok(dict.animWebpUnsupported.includes('Edge'));
    assert.ok(dict.animWebpUnsupported.includes('Firefox'));
  }
  const entryIds = helpEntries.map((e) => e.id);
  for (const id of ['anim.scrub', 'anim.playPause', 'anim.stepBack', 'anim.stepForward', 'anim.speed', 'anim.saveFrame', 'anim.exportAll', 'anim.exportCancel']) {
    assert.ok(entryIds.includes(id), `missing help entry ${id}`);
  }
  assert.deepEqual(missingHelpTexts(entryIds, localeCodes), []);
});

if (failures.length > 0) {
  for (const f of failures) console.error(`FAIL ${f}`);
  console.error(`ANIMATION-CONTROLS: FAIL (${failures.length} failed, ${passed} passed)`);
  process.exit(1);
}
console.log(`ANIMATION-CONTROLS: PASS (${passed} checks)`);
