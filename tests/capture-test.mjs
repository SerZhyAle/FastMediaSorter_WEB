import assert from 'node:assert/strict';

import { computePhotoCropRect } from '../web/app/capture-geometry.js';
import { createCaptureSession } from '../web/app/capture-session.js';
import { defaultCaptureSettings, normalizeCaptureSettings } from '../web/app/capture-settings.js';
import { getCaptureStrings, missingCaptureKeys } from '../web/app/capture-strings.js';
import { helpEntries } from '../web/app/help.js';
import { missingHelpTexts } from '../web/app/help-text.js';
import { defaultLocalSettings, normalizeLocalSettings } from '../web/app/local-settings.js';
import { surfaces } from '../web/app/surfaces.js';
import { copyVideoFrameToClipboard, grabVideoFrame } from '../web/app/video-frame-capture.js';
import { captureCapabilities } from '../web/data/capture-devices.js';
import {
  CAPTURE_KINDS,
  createOrdinalAllocator,
  formatCaptureName,
  formatMediaTimecodeLabel,
  formatVideoFrameName,
  insertPngTimeChunk,
  readPngTimeChunk,
} from '../web/data/capture-output.js';
import { createCaptureRecoveryStore } from '../web/data/capture-recovery-store.js';
import {
  GPS_DEFAULT_POLICY,
  buildExifWithGps,
  hasGpsIfd,
  injectExifIntoJpeg,
  stripGpsFromExifTiff,
  validateGpsFix,
} from '../web/data/image-codecs.js';
import { parseImageMetadata } from '../web/data/media-metadata.js';
import {
  compareMvhdCreationTime,
  dateToMacEpochSec,
  detectContainerFormat,
  inspectIsoBmff,
  parseRule3FilenameTimestamp,
  probeRecordingCapabilities,
  stampMp4CreationTime,
  validateRecordingBytes,
} from '../web/data/mp4-inspector.js';

let passed = 0;

async function check(name, fn) {
  await fn();
  passed += 1;
}

function makeMinimalPng() {
  const bytes = new Uint8Array(8 + 25 + 12);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(8, 13, false);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  dv.setUint32(16, 4, false);
  dv.setUint32(20, 4, false);
  bytes[24] = 8;
  bytes[25] = 2;
  dv.setUint32(33, 12, false);
  bytes.set([0x49, 0x45, 0x4e, 0x44], 37); // IEND
  return bytes;
}

function makeMinimalJpeg() {
  return new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    0xff, 0xd9, // EOI
  ]);
}

function box(type, ...payloads) {
  const totalPayload = payloads.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(8 + totalPayload);
  new DataView(out.buffer).setUint32(0, out.byteLength, false);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  let off = 8;
  for (const p of payloads) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function fullBox(type, version, flags, body) {
  const head = new Uint8Array([version & 0xff, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]);
  return box(type, head, body);
}

function makeIsoBmff({ brand = 'isom', codecs = ['avc1', 'mp4a'], creationSec = 3800000000, mvhdVersion = 0 } = {}) {
  const ftyp = box('ftyp', new TextEncoder().encode(brand.padEnd(4, ' ')), new Uint8Array([0, 0, 2, 0]));
  const mvhdBody = new Uint8Array(mvhdVersion === 1 ? 108 : 96);
  const dv = new DataView(mvhdBody.buffer);
  if (mvhdVersion === 1) {
    const hi = Math.floor(creationSec / 4294967296) >>> 0;
    const lo = (creationSec - hi * 4294967296) >>> 0;
    dv.setUint32(0, hi, false);
    dv.setUint32(4, lo, false);
    dv.setUint32(8, hi, false);
    dv.setUint32(12, lo, false);
  } else {
    dv.setUint32(0, creationSec >>> 0, false);
    dv.setUint32(4, creationSec >>> 0, false);
  }
  const mvhd = fullBox('mvhd', mvhdVersion, 0, mvhdBody);
  const entries = codecs.map((c) => box(c, new Uint8Array(8)));
  const stsdHeader = new Uint8Array(4);
  new DataView(stsdHeader.buffer).setUint32(0, entries.length, false);
  const stsd = fullBox('stsd', 0, 0, Uint8Array.from([...stsdHeader, ...entries.flatMap((e) => [...e])]));
  const trak = box('trak', box('mdia', box('minf', box('stbl', stsd))));
  const moov = box('moov', mvhd, trak);
  const mdat = box('mdat', new Uint8Array([1, 2, 3, 4]));
  const total = ftyp.byteLength + moov.byteLength + mdat.byteLength;
  const out = new Uint8Array(total);
  out.set(ftyp, 0);
  out.set(moov, ftyp.byteLength);
  out.set(mdat, ftyp.byteLength + moov.byteLength);
  return out;
}

await check('1. CAPTURE-OUTPUT 0.12 kinds, ASCII digits, F108 timecode framing & ordinal allocator', async () => {
  assert.equal(CAPTURE_KINDS.photo.prefix, 'photo');
  assert.equal(CAPTURE_KINDS.video.prefix, 'video');
  assert.equal(CAPTURE_KINDS.audio.prefix, 'audio');
  assert.equal(CAPTURE_KINDS.screenshot.prefix, 'screenshot');
  assert.equal(CAPTURE_KINDS.screen_video.prefix, 'screen_video');
  assert.equal(CAPTURE_KINDS.video_frame.prefix, 'video_frame');

  const dt = new Date(2026, 11, 2, 14, 30, 15);
  assert.equal(formatCaptureName({ kind: 'photo', date: dt }), 'photo_261202_143015.jpg');
  assert.equal(formatCaptureName({ kind: 'video', date: dt }), 'video_261202_143015.mp4');
  assert.equal(formatCaptureName({ kind: 'audio', date: dt, userTyped: 'Voice:Note/1' }), 'Voice_Note_1.m4a');
  assert.equal(formatCaptureName({ kind: 'screenshot', date: dt }), 'screenshot_261202_143015.png');
  assert.equal(formatCaptureName({ kind: 'screen_video', date: dt }), 'screen_video_261202_143015.mp4');

  assert.equal(formatMediaTimecodeLabel(83.9), '00_01_23');
  assert.equal(formatMediaTimecodeLabel(-1), '');
  assert.equal(formatVideoFrameName({ date: dt, timecodeSeconds: 83, includeTimecode: true, ext: '.jpg' }), 'video_frame_261202_143015_00_01_23.jpg');
  assert.equal(formatVideoFrameName({ date: dt, timecodeSeconds: 83, includeTimecode: false, ext: '.png' }), 'video_frame_261202_143015.png');

  const alloc = createOrdinalAllocator({ locks: null });
  const a1 = await alloc.allocate('photo_261202_143015.jpg');
  const a2 = await alloc.allocate('photo_261202_143015.jpg');
  assert.equal(a1.name, 'photo_261202_143015.jpg');
  assert.equal(a2.name, 'photo_261202_143015 (2).jpg');
});

await check('2. F104 camera crop geometry & F161 opt-in EXIF GPS encoding and privacy', () => {
  const crop169 = computePhotoCropRect({ sourceWidth: 1200, sourceHeight: 900, aspect: '16:9', zoom: 1 });
  assert.equal(crop169.width, 1200);
  assert.equal(crop169.height, 675);
  const cropZoom = computePhotoCropRect({ sourceWidth: 1000, sourceHeight: 1000, aspect: '1:1', zoom: 2 });
  assert.equal(cropZoom.width, 500);
  assert.equal(cropZoom.height, 500);
  assert.equal(cropZoom.left, 250);

  assert.equal(defaultCaptureSettings.geotagEnabled, false);
  assert.equal(normalizeCaptureSettings({}).geotagEnabled, false);

  const nowMs = 1700000000000;
  assert.equal(validateGpsFix({ latitude: 46.4825, longitude: 30.7233, accuracy: 25, timestamp: nowMs - 5000 }, GPS_DEFAULT_POLICY, nowMs).ok, true);
  assert.equal(validateGpsFix({ latitude: 46.4825, longitude: 30.7233, accuracy: 25, timestamp: nowMs - 90000 }, GPS_DEFAULT_POLICY, nowMs).reason, 'stale');
  assert.equal(validateGpsFix({ latitude: 46.4825, longitude: 30.7233, accuracy: 800, timestamp: nowMs }, GPS_DEFAULT_POLICY, nowMs).reason, 'inaccurate');

  const dt = new Date(2026, 11, 2, 9, 5, 7);
  const jpgNoGps = injectExifIntoJpeg(makeMinimalJpeg(), buildExifWithGps({ date: dt, gps: null }));
  assert.equal(hasGpsIfd(jpgNoGps), false);
  assert.equal(parseImageMetadata(jpgNoGps).exif.dateTaken, '2026:12:02 09:05:07');

  const jpgWithGps = injectExifIntoJpeg(makeMinimalJpeg(), buildExifWithGps({
    date: dt,
    gps: { latitude: 46.4825, longitude: -30.7233, altitude: 42.5, timestamp: Date.UTC(2026, 11, 2, 9, 5, 7) },
  }));
  assert.equal(hasGpsIfd(jpgWithGps), true);
  const parsedGps = parseImageMetadata(jpgWithGps);
  assert.ok(Math.abs(parsedGps.exif.gps.lat - 46.4825) < 0.001);
  assert.ok(Math.abs(parsedGps.exif.gps.lon - (-30.7233)) < 0.001);

  const stripped = injectExifIntoJpeg(jpgWithGps, stripGpsFromExifTiff(buildExifWithGps({
    date: dt,
    gps: { latitude: 46.4825, longitude: -30.7233 },
  })));
  assert.equal(hasGpsIfd(stripped), false);
});

await check('3. F105/F107 strict ISO-BMFF capability gating, mvhd stamping & byte validation', () => {
  const unsupportedWin = { MediaRecorder: { isTypeSupported: (m) => m.includes('webm') } };
  const capsBad = probeRecordingCapabilities(unsupportedWin);
  assert.equal(capsBad.videoWithAudio, false);
  assert.equal(capsBad.videoOnly, false);
  assert.equal(capsBad.audioOnly, false);

  const webmBytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x00]);
  assert.equal(detectContainerFormat(webmBytes).container, 'webm');
  assert.equal(validateRecordingBytes(webmBytes, { kind: 'video' }).ok, false);

  const captureDate = new Date(2026, 11, 2, 12, 0, 0);
  const rawMp4 = makeIsoBmff({ brand: 'isom', codecs: ['avc1', 'mp4a'], creationSec: 100 });
  const stampedMp4 = stampMp4CreationTime(rawMp4, captureDate);
  const info = inspectIsoBmff(stampedMp4);
  assert.equal(info.mvhdCreationSec1904, dateToMacEpochSec(captureDate));

  const validFull = validateRecordingBytes(stampedMp4, { kind: 'video', expectAudio: true, captureDate });
  assert.equal(validFull.ok, true);
  assert.equal(validFull.audioPresent, true);
  assert.equal(validFull.audioAbsent, false);

  const silentMp4 = stampMp4CreationTime(makeIsoBmff({ brand: 'isom', codecs: ['avc1'], creationSec: 100 }), captureDate);
  const validSilent = validateRecordingBytes(silentMp4, { kind: 'screen_video', expectAudio: true, captureDate });
  assert.equal(validSilent.ok, true);
  assert.equal(validSilent.audioPresent, false);
  assert.equal(validSilent.audioAbsent, true);

  const badM4a = stampMp4CreationTime(makeIsoBmff({ brand: 'M4A ', codecs: ['avc1'], creationSec: 100 }), captureDate);
  assert.equal(validateRecordingBytes(badM4a, { kind: 'audio', expectAudio: true, captureDate }).ok, false);

  const validM4a = stampMp4CreationTime(makeIsoBmff({ brand: 'M4A ', codecs: ['mp4a'], creationSec: 100 }), captureDate);
  assert.equal(validateRecordingBytes(validM4a, { kind: 'audio', expectAudio: true, captureDate }).ok, true);
});

await check('4. F108 video frame grab (JPG EXIF + PNG tIME) & clipboard-only no-file rule', async () => {
  assert.equal(defaultLocalSettings.videoFrameFormat, 'jpg');
  assert.equal(defaultLocalSettings.videoFrameIncludeTimecode, true);
  assert.equal(normalizeLocalSettings({ videoFrameFormat: 'png', videoFrameIncludeTimecode: false }).videoFrameFormat, 'png');

  const dt = new Date(2026, 11, 2, 18, 10, 5);
  const mockVideo = { videoWidth: 640, videoHeight: 360, currentTime: 125 };
  const alloc = createOrdinalAllocator({ locks: null });

  const jpgRes = await grabVideoFrame({
    video: mockVideo,
    format: 'jpg',
    includeTimecode: true,
    captureDate: dt,
    allocator: alloc,
    renderCanvasFn: async () => makeMinimalJpeg(),
  });
  assert.equal(jpgRes.ok, true);
  assert.equal(jpgRes.filename, 'video_frame_261202_181005_00_02_05.jpg');
  assert.equal(parseImageMetadata(jpgRes.bytes).exif.dateTaken, '2026:12:02 18:10:05');

  const pngRes = await grabVideoFrame({
    video: mockVideo,
    format: 'png',
    includeTimecode: false,
    captureDate: dt,
    allocator: alloc,
    renderCanvasFn: async () => makeMinimalPng(),
  });
  assert.equal(pngRes.ok, true);
  assert.equal(pngRes.filename, 'video_frame_261202_181005.png');
  const chunk = readPngTimeChunk(pngRes.bytes);
  assert.equal(chunk.hour, 18);
  assert.equal(chunk.second, 5);

  let wroteClipboard = false;
  const clipWin = {
    ClipboardItem: class ClipboardItemMock { constructor(items) { this.items = items; } },
    Blob: globalThis.Blob,
    navigator: {
      clipboard: {
        async write(items) {
          wroteClipboard = items.length === 1;
        },
      },
    },
  };
  const clipRes = await copyVideoFrameToClipboard({
    video: mockVideo,
    win: clipWin,
    renderCanvasFn: async () => makeMinimalPng(),
  });
  assert.equal(clipRes.ok, true);
  assert.equal(clipRes.fileCreated, false);
  assert.equal(wroteClipboard, true);
});

await check('5. Recovery store chunk staging, quota fallback & leftover assembly', async () => {
  const store = createCaptureRecoveryStore({ idbFactory: null });
  await store.createSession({ id: 'rec-1', kind: 'audio', filename: 'audio_261202_100000.m4a' });
  await store.appendChunk('rec-1', new Uint8Array([1, 2, 3]));
  await store.appendChunk('rec-1', new Uint8Array([4, 5]));
  const joined = await store.assembleSessionBytes('rec-1');
  assert.deepEqual([...joined], [1, 2, 3, 4, 5]);
  const list = await store.listSessions();
  assert.equal(list.length, 1);
  assert.equal(list[0].byteLength, 5);
  await store.deleteSession('rec-1');
  assert.equal((await store.listSessions()).length, 0);
});

await check('6. Capture session photo GPS failure, audio-less video & encoder-error recovery', async () => {
  const store = createCaptureRecoveryStore({ idbFactory: null });
  const fakeWin = {
    MediaRecorder: class FakeMediaRecorder {
      static isTypeSupported(m) {
        return m.includes('avc1') || m.includes('mp4a');
      }
      constructor(stream, opts) {
        this.stream = stream;
        this.mimeType = opts?.mimeType || '';
        this.state = 'inactive';
      }
      start() {
        this.state = 'recording';
        this.ondataavailable?.({ data: { size: 4, arrayBuffer: async () => new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]).buffer } });
      }
      stop() {
        this.state = 'inactive';
        this.onstop?.();
      }
    },
    navigator: {
      mediaDevices: {
        async getUserMedia() {
          return {
            getTracks: () => [{ stop() {} }],
            getAudioTracks: () => [],
          };
        },
        async getDisplayMedia() {
          return {
            getTracks: () => [{ stop() {} }],
            getAudioTracks: () => [],
          };
        },
      },
      geolocation: {
        getCurrentPosition(_ok, err) { err({ code: 1 }); },
      },
    },
  };

  const session = createCaptureSession({
    recoveryStore: store,
    win: fakeWin,
    now: () => new Date(2026, 11, 2, 15, 0, 0),
    renderFrameFn: async ({ mime }) => (mime === 'image/png' ? makeMinimalPng() : makeMinimalJpeg()),
  });
  await session.init();
  session.updateSettings({ geotagEnabled: true });

  const photoRes = await session.capturePhoto({ videoWidth: 640, videoHeight: 480 });
  assert.equal(photoRes.ok, true);
  assert.equal(photoRes.artifact.gpsStatus, 'skipped:denied');
  assert.equal(hasGpsIfd(photoRes.artifact.bytes), false);

  const recStart = await session.startRecording({ kind: 'screen_video' });
  assert.equal(recStart.ok, true);
  const recStop = await session.stopRecording();
  assert.equal(recStop.ok, false);
  assert.equal(recStop.recovered, true);
  assert.equal(recStop.artifact.complete, false);
  assert.equal(recStop.artifact.detectedFormat, 'webm');
  assert.ok(recStop.artifact.filename.includes('_incomplete.webm'));
  session.dispose();
});

await check('7. Capability flags expose disabled floor reasons when APIs are absent', () => {
  const emptyCaps = captureCapabilities({});
  assert.equal(emptyCaps.camera, false);
  assert.equal(emptyCaps.screenCapture, false);
  assert.equal(emptyCaps.geolocation, false);
  assert.equal(emptyCaps.clipboardImage, false);
  assert.equal(emptyCaps.recording.supported, false);
});

await check('8. Capture locales, surfaces and help registry parity', () => {
  assert.equal(missingCaptureKeys().length, 0);
  const en = getCaptureStrings('en');
  const ru = getCaptureStrings('ru');
  const uk = getCaptureStrings('uk');
  assert.ok(en.captureTitle && ru.captureTitle && uk.captureTitle);

  assert.ok(surfaces.some((s) => s.id === 'capture' && s.route === '#/capture'));
  const entryIds = helpEntries.map((e) => e.id);
  for (const required of ['start.capture', 'local.capture', 'player.saveFrame', 'player.copyFrame', 'capture.tabs', 'capture.geotag']) {
    assert.ok(entryIds.includes(required), `missing help entry ${required}`);
  }
  assert.deepEqual(missingHelpTexts(entryIds, ['en', 'ru', 'uk']), []);
});

await check('9. CAPTURE-OUTPUT 0.13 rule 16 mvhd v0/v1 UTC epoch, NO-CARRIER=0, local-offset comparison & local-as-UTC defect', async () => {
  // Positive offset +02:00, v0 32-bit UTC instant vs rule 3 local wall-clock filename.
  const utcPos = new Date('2026-12-03T11:30:15.000Z');
  const stampedV0 = stampMp4CreationTime(makeIsoBmff({ creationSec: 0, mvhdVersion: 0 }), utcPos);
  const infoV0 = inspectIsoBmff(stampedV0);
  assert.equal(infoV0.mvhdVersion, 0);
  assert.equal(infoV0.mvhdCarrier, 'UTC');
  assert.equal(infoV0.mvhdCreationSec1904, dateToMacEpochSec(utcPos));
  const checkPos = validateRecordingBytes(stampedV0, {
    kind: 'video',
    filename: 'video_261203_133015.mp4',
    utcOffsetMinutes: 120,
  });
  assert.equal(checkPos.ok, true);
  assert.equal(checkPos.mvhdCheck.status, 'MATCH');
  assert.equal(checkPos.mvhdCheck.mvhdVersion, 0);
  assert.equal(checkPos.mvhdCheck.mvhdUtc, '2026-12-03T11:30:15.000Z');
  assert.equal(checkPos.mvhdCheck.mvhdLocal, '2026-12-03 13:30:15');
  assert.equal(checkPos.mvhdCheck.filenameTime, '2026-12-03 13:30:15');
  assert.equal(checkPos.mvhdCheck.deltaSec, 0);
  assert.equal(checkPos.mvhdCheck.localOffset, '+02:00');

  // Version 1 64-bit post-2040 timestamp crossing midnight (+02:00 -> next local day).
  const utc2050 = new Date('2050-06-15T22:30:15.000Z');
  const mac2050 = dateToMacEpochSec(utc2050);
  assert.ok(mac2050 > 0xffffffff, '64-bit Mac epoch seconds exceed 32-bit range after 2040');
  const stampedV1 = stampMp4CreationTime(makeIsoBmff({ creationSec: 0, mvhdVersion: 1 }), utc2050);
  const infoV1 = inspectIsoBmff(stampedV1);
  assert.equal(infoV1.mvhdVersion, 1);
  assert.equal(infoV1.mvhdCarrier, 'UTC');
  assert.equal(infoV1.mvhdCreationSec1904, mac2050);
  const checkV1 = validateRecordingBytes(stampedV1, {
    kind: 'screen_video',
    filename: 'screen_video_500616_003015.mp4',
    utcOffsetMinutes: 120,
  });
  assert.equal(checkV1.ok, true);
  assert.equal(checkV1.mvhdCheck.status, 'MATCH');
  assert.equal(checkV1.mvhdCheck.mvhdVersion, 1);
  assert.equal(checkV1.mvhdCheck.mvhdLocal, '2050-06-16 00:30:15');
  assert.equal(checkV1.mvhdCheck.deltaSec, 0);

  // Negative offset -05:00 crossing date boundary backward.
  const utcNeg = new Date('2026-12-03T02:15:00.000Z');
  const stampedM4a = stampMp4CreationTime(makeIsoBmff({ brand: 'M4A ', codecs: ['mp4a'], creationSec: 0 }), utcNeg);
  const checkNeg = validateRecordingBytes(stampedM4a, {
    kind: 'audio',
    filename: 'audio_261202_211500.m4a',
    utcOffsetMinutes: -300,
  });
  assert.equal(checkNeg.ok, true);
  assert.equal(checkNeg.mvhdCheck.deltaSec, 0);
  assert.equal(checkNeg.mvhdCheck.localOffset, '-05:00');
  assert.equal(checkNeg.mvhdCheck.mvhdLocal, '2026-12-02 21:15:00');

  // creation_time = 0 is NO-CARRIER (not 1904) on both v0 and v1.
  for (const ver of [0, 1]) {
    const unsetBytes = makeIsoBmff({ creationSec: 0, mvhdVersion: ver });
    const unsetInfo = inspectIsoBmff(unsetBytes);
    assert.equal(unsetInfo.mvhdVersion, ver);
    assert.equal(unsetInfo.mvhdCreationSec1904, 0);
    assert.equal(unsetInfo.mvhdCreationDate, null);
    assert.equal(unsetInfo.mvhdCarrier, 'NO-CARRIER');
    const unsetVal = validateRecordingBytes(unsetBytes, {
      kind: 'video',
      filename: 'video_261203_133015.mp4',
      utcOffsetMinutes: 120,
    });
    assert.equal(unsetVal.ok, false);
    assert.equal(unsetVal.reason, 'mvhd-no-carrier');
    assert.equal(unsetVal.mvhdCheck.status, 'NO-CARRIER');
    assert.equal(unsetVal.mvhdCheck.mvhdUtc, null);
  }

  // Local-as-UTC muxer defect surfaces delta equal to local UTC offset (+02:00 -> +7200 s, -05:00 -> -18000 s).
  const localAsUtcPos = makeIsoBmff({ creationSec: dateToMacEpochSec(new Date(Date.UTC(2026, 11, 3, 13, 30, 15))) });
  const defectPos = validateRecordingBytes(localAsUtcPos, {
    kind: 'video',
    filename: 'video_261203_133015.mp4',
    utcOffsetMinutes: 120,
  });
  assert.equal(defectPos.ok, false);
  assert.equal(defectPos.reason, 'mvhd-timestamp-mismatch');
  assert.equal(defectPos.mvhdCheck.status, 'MISMATCH');
  assert.equal(defectPos.mvhdCheck.deltaSec, 7200);
  assert.equal(defectPos.mvhdCheck.localOffset, '+02:00');
  assert.equal(defectPos.mvhdCheck.mvhdUtc, '2026-12-03T13:30:15.000Z');
  assert.equal(defectPos.mvhdCheck.mvhdLocal, '2026-12-03 15:30:15');
  assert.equal(defectPos.mvhdCheck.filenameTime, '2026-12-03 13:30:15');

  const localAsUtcNeg = makeIsoBmff({ creationSec: dateToMacEpochSec(new Date(Date.UTC(2026, 11, 2, 21, 15, 0))) });
  const defectNeg = compareMvhdCreationTime(inspectIsoBmff(localAsUtcNeg), {
    filename: 'audio_261202_211500.m4a',
    utcOffsetMinutes: -300,
  });
  assert.equal(defectNeg.ok, false);
  assert.equal(defectNeg.status, 'MISMATCH');
  assert.equal(defectNeg.deltaSec, -18000);
  assert.equal(defectNeg.localOffset, '-05:00');

  // User-typed filename has no rule 3 stamp and falls back cleanly to captureDate.
  assert.equal(parseRule3FilenameTimestamp('Voice_Note_1.m4a'), null);
  const typedCheck = validateRecordingBytes(stampedM4a, {
    kind: 'audio',
    filename: 'Voice_Note_1.m4a',
    captureDate: utcNeg,
    utcOffsetMinutes: -300,
  });
  assert.equal(typedCheck.ok, true);
  assert.equal(typedCheck.mvhdCheck.status, 'MATCH');
  assert.equal(typedCheck.mvhdCheck.filenameTime, null);
  assert.equal(typedCheck.mvhdCheck.deltaSec, 0);

  // End-to-end createCaptureSession stamps and validates mvhd UTC against capture startDate.
  const startDt = new Date(2026, 11, 3, 14, 25, 30);
  const rawMp4Payload = makeIsoBmff({ brand: 'isom', codecs: ['avc1', 'mp4a'], creationSec: 0 });
  const storeE2E = createCaptureRecoveryStore({ idbFactory: null });
  const okWin = {
    MediaRecorder: class OkMediaRecorder {
      static isTypeSupported(m) {
        return m.includes('avc1') || m.includes('mp4a');
      }
      constructor(stream, opts) {
        this.stream = stream;
        this.mimeType = opts?.mimeType || '';
        this.state = 'inactive';
      }
      start() {
        this.state = 'recording';
        this.ondataavailable?.({ data: { size: rawMp4Payload.byteLength, arrayBuffer: async () => rawMp4Payload.buffer.slice(0) } });
      }
      stop() {
        this.state = 'inactive';
        this.onstop?.();
      }
    },
    navigator: {
      mediaDevices: {
        async getUserMedia() {
          return {
            getTracks: () => [{ stop() {} }],
            getAudioTracks: () => [{ kind: 'audio' }],
          };
        },
      },
    },
  };
  const okSession = createCaptureSession({
    recoveryStore: storeE2E,
    win: okWin,
    now: () => startDt,
  });
  await okSession.init();
  const started = await okSession.startRecording({ kind: 'video' });
  assert.equal(started.ok, true);
  const stopped = await okSession.stopRecording();
  assert.equal(stopped.ok, true);
  assert.equal(stopped.artifact.complete, true);
  assert.equal(inspectIsoBmff(stopped.artifact.bytes).mvhdCreationSec1904, dateToMacEpochSec(startDt));
  okSession.dispose();
});

console.log(`CAPTURE: PASS (${passed} checks)`);
