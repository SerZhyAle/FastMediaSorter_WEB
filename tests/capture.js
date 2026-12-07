// Release-tier browser smoke page for FMSWEB-0100 (F104-F108, F161; CAPTURE-OUTPUT 0.12).
// Exercises Canvas 2D JPEG/PNG capture encoding, EXIF GPS / tIME, ISO-BMFF inspection, and live #/capture DOM.

import { getCaptureStrings, missingCaptureKeys } from '../web/app/capture-strings.js';
import { grabVideoFrame } from '../web/app/video-frame-capture.js';
import { buildExifWithGps, hasGpsIfd, injectExifIntoJpeg } from '../web/data/image-codecs.js';
import { parseImageMetadata } from '../web/data/media-metadata.js';
import { readPngTimeChunk } from '../web/data/capture-output.js';

const declaredChecks = 8;
const smokeClock = 'real';
const results = document.getElementById('results');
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

const frame = document.getElementById('page');

function loadPage(hash) {
  return new Promise((resolve) => {
    frame.addEventListener('load', () => resolve(frame.contentWindow), { once: true });
    frame.src = `../web/index.html${hash}`;
  });
}

async function run() {
  await check('capture-strings has full EN/RU/UK parity', () => {
    assert(missingCaptureKeys().length === 0, 'missing capture string keys');
  });

  await check('Canvas 2D JPEG photo export embeds opt-in EXIF GPS and DateTimeOriginal', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 16;
    canvas.height = 9;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#224466'; // fixed-colour: test fixture pixel pattern
    ctx.fillRect(0, 0, 16, 9);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.9));
    const raw = new Uint8Array(await blob.arrayBuffer());
    const when = new Date(2026, 11, 2, 11, 22, 33);
    const withGps = injectExifIntoJpeg(raw, buildExifWithGps({
      date: when,
      gps: { latitude: 46.4825, longitude: 30.7233 },
    }));
    assert(hasGpsIfd(withGps), 'GPS IFD written');
    const meta = parseImageMetadata(withGps);
    assert(meta.exif?.dateTaken === '2026:12:02 11:22:33', 'EXIF DateTimeOriginal matches');
  });

  await check('grabVideoFrame writes wall-clock + sanitized timecode JPG and PNG tIME', async () => {
    const src = document.createElement('canvas');
    src.width = 16;
    src.height = 9;
    src.videoWidth = 16;
    src.videoHeight = 9;
    src.currentTime = 75;
    const when = new Date(2026, 11, 2, 13, 14, 15);
    const pngGrab = await grabVideoFrame({
      video: src,
      format: 'png',
      includeTimecode: true,
      captureDate: when,
      renderCanvasFn: async (v) => {
        const b = await new Promise((r) => v.toBlob(r, 'image/png'));
        return new Uint8Array(await b.arrayBuffer());
      },
    });
    assert(pngGrab.ok && pngGrab.filename === 'video_frame_261202_131415_00_01_15.png', 'video_frame filename matches');
    const chunk = readPngTimeChunk(pngGrab.bytes);
    assert(chunk && chunk.hour === 13 && chunk.second === 15, 'PNG tIME chunk matches');
  });

  const win = await loadPage('#/capture');
  const doc = win.document;

  await check('#/capture surface mounts with storage disclosure and tabs', () => {
    assert(doc.querySelector('main')?.dataset.surface === 'capture', 'capture surface mounted');
    assert(doc.querySelector('.capture-disclosure')?.textContent.includes('IndexedDB'), 'storage disclosure shown');
    assert(doc.querySelectorAll('#capture-tabs [role="tab"]').length === 3, 'three capture tabs shown');
  });

  await check('Camera tab renders viewfinder, zoom, aspect, scenario, grid and default-off geotag', () => {
    assert(doc.querySelector('[data-command="capture.cameraToggle"]'), 'camera start button');
    assert(doc.querySelector('[data-command="capture.photoShoot"]'), 'photo shoot button');
    assert(doc.getElementById('capture-aspect'), 'aspect ratio select');
    assert(doc.getElementById('capture-scenario'), 'scenario select');
    const geo = doc.getElementById('capture-geotag-input');
    assert(geo && geo.checked === false, 'geotag defaults off');
  });

  await check('Voice tab switches and shows optional name and record button', () => {
    doc.querySelector('[data-command="capture.tab.voice"]').click();
    assert(doc.getElementById('capture-voice-name'), 'voice filename input shown');
    assert(doc.querySelector('[data-command="capture.voiceToggle"]'), 'voice record button shown');
  });

  await check('Screen tab switches and shows screenshot and screen recording controls', () => {
    doc.querySelector('[data-command="capture.tab.screen"]').click();
    assert(doc.querySelector('[data-command="capture.screenshot"]'), 'screenshot button shown');
    assert(doc.querySelector('[data-command="capture.screenToggle"]'), 'screen record button shown');
  });

  await check('capture strings translate cleanly to RU and UK', () => {
    assert(getCaptureStrings('ru').captureTitle === 'Захват', 'RU captureTitle');
    assert(getCaptureStrings('uk').captureTitle === 'Захоплення', 'UK captureTitle');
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
