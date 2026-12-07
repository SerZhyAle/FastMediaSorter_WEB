import { copyPngToClipboard } from '../data/capture-devices.js';
import {
  formatVideoFrameName,
  insertPngTimeChunk,
} from '../data/capture-output.js';
import { buildMinimalExifTiff, injectExifIntoJpeg } from '../data/image-codecs.js';

// Matrix row 108 (F108) & CAPTURE-OUTPUT 0.12 Part B:
// Grabs the current video frame as JPG (85% default) with EXIF DateTimeOriginal or lossless PNG
// with local wall-clock tIME chunk, named with mandatory wall-clock stamp + optional sanitized
// media timecode label; clipboard copy writes PNG without creating a file.

function defaultRenderVideoToCanvas(video, format, quality) {
  const doc = globalThis.document;
  if (!doc || !video || !video.videoWidth || !video.videoHeight) {
    throw new Error('no-video-frame');
  }
  const canvas = doc.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  const mime = format === 'png' ? 'image/png' : 'image/jpeg';
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('frame-encode-failed'));
        return;
      }
      blob.arrayBuffer().then((buf) => resolve(new Uint8Array(buf)), reject);
    }, mime, format === 'png' ? undefined : quality);
  });
}

export async function grabVideoFrame({
  video,
  format = 'jpg',
  includeTimecode = true,
  captureDate = new Date(),
  allocator = null,
  renderCanvasFn = null,
} = {}) {
  if (!video || !(video.videoWidth > 0 && video.videoHeight > 0)) {
    return { ok: false, reason: 'no-video' };
  }
  const normalizedFmt = format === 'png' ? 'png' : 'jpg';
  const ext = normalizedFmt === 'png' ? '.png' : '.jpg';
  const mime = normalizedFmt === 'png' ? 'image/png' : 'image/jpeg';
  const when = captureDate instanceof Date ? captureDate : new Date(captureDate);
  const timecodeSeconds = Number.isFinite(video.currentTime) ? video.currentTime : null;

  let rawBytes;
  try {
    const encoder = renderCanvasFn ?? defaultRenderVideoToCanvas;
    rawBytes = await encoder(video, normalizedFmt, 0.85);
  } catch (error) {
    return { ok: false, reason: error?.message || 'encode-failed' };
  }

  let finalBytes;
  if (normalizedFmt === 'png') {
    finalBytes = insertPngTimeChunk(rawBytes, when);
  } else {
    finalBytes = injectExifIntoJpeg(rawBytes, buildMinimalExifTiff(when));
  }

  const baseName = formatVideoFrameName({
    date: when,
    timecodeSeconds,
    includeTimecode,
    ext,
    ordinal: 1,
  });
  const allocated = allocator ? await allocator.allocate(baseName) : { name: baseName, ordinal: 1 };
  return {
    ok: true,
    kind: 'video_frame',
    format: normalizedFmt,
    ext,
    mime,
    filename: allocated.name,
    bytes: finalBytes,
    captureDate: when,
    timecodeSeconds,
  };
}

// CAPTURE-OUTPUT 0.12 Part B item 3: clipboard-only copy creates no file under rule 1.
export async function copyVideoFrameToClipboard({
  video,
  win = globalThis.window,
  renderCanvasFn = null,
} = {}) {
  if (!video || !(video.videoWidth > 0 && video.videoHeight > 0)) {
    return { ok: false, reason: 'no-video', fileCreated: false };
  }
  let pngBytes;
  try {
    const encoder = renderCanvasFn ?? defaultRenderVideoToCanvas;
    pngBytes = await encoder(video, 'png', 1);
  } catch (error) {
    return { ok: false, reason: error?.message || 'encode-failed', fileCreated: false };
  }
  const copied = await copyPngToClipboard(pngBytes, win);
  if (!copied.ok) {
    return { ok: false, reason: copied.reason, fileCreated: false };
  }
  return { ok: true, copied: true, fileCreated: false };
}
