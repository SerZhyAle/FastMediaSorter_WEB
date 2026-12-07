import { insertPngTimeChunk } from '../data/capture-output.js';
import {
  buildMinimalExifTiff,
  encodeBmp,
  encodeTiff,
  injectExifIntoJpeg,
  injectExifIntoPng,
  injectExifIntoWebp,
  mimeForImageFormat,
  sanitizeExifTiff,
} from '../data/image-codecs.js';

// Image editor state, geometry, colour/filter transforms, drawing stroke replay, and multi-format
// export (matrix rows 92, 93, 94, 95, and 96 blank canvas). Host-free: renders onto caller canvases.

export const DRAW_COLORS = Object.freeze([
  '#000000', // fixed-colour: canvas drawing palette
  '#ffffff', // fixed-colour: canvas drawing palette
  '#e53935', // fixed-colour: canvas drawing palette
  '#fb8c00', // fixed-colour: canvas drawing palette
  '#fdd835', // fixed-colour: canvas drawing palette
  '#43a047', // fixed-colour: canvas drawing palette
  '#1e88e5', // fixed-colour: canvas drawing palette
  '#8e24aa', // fixed-colour: canvas drawing palette
]);

export const IMAGE_FILTERS = Object.freeze(['none', 'grayscale', 'sepia', 'negative']);
export const DRAW_TOOLS = Object.freeze(['brush', 'rect', 'ellipse', 'text', 'eraser']);

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

export function defaultAdjustments() {
  return { brightness: 0, contrast: 0, saturation: 0, filter: 'none' };
}

export function clampCropRect(rect) {
  if (!rect) return null;
  const minSize = 0.02;
  let x = Math.max(0, Math.min(1 - minSize, Number(rect.x) || 0));
  let y = Math.max(0, Math.min(1 - minSize, Number(rect.y) || 0));
  let w = Math.max(minSize, Math.min(1 - x, Number(rect.w) || 1));
  let h = Math.max(minSize, Math.min(1 - y, Number(rect.h) || 1));
  return { x, y, w, h };
}

// Updates a normalized [0..1] crop rectangle from one of 8 handles or 'move'.
export function resizeCropHandle(rect, handle, dx, dy) {
  const base = clampCropRect(rect ?? { x: 0, y: 0, w: 1, h: 1 });
  const minSize = 0.02;
  let left = base.x;
  let top = base.y;
  let right = base.x + base.w;
  let bottom = base.y + base.h;

  if (handle === 'move') {
    const nx = Math.max(0, Math.min(1 - base.w, left + dx));
    const ny = Math.max(0, Math.min(1 - base.h, top + dy));
    return { x: nx, y: ny, w: base.w, h: base.h };
  }
  if (handle.includes('w')) left = Math.max(0, Math.min(right - minSize, left + dx));
  if (handle.includes('e')) right = Math.min(1, Math.max(left + minSize, right + dx));
  if (handle.includes('n')) top = Math.max(0, Math.min(bottom - minSize, top + dy));
  if (handle.includes('s')) bottom = Math.min(1, Math.max(top + minSize, bottom + dy));
  return { x: left, y: top, w: right - left, h: bottom - top };
}

// Pure RGBA pixel adjustments for F093: brightness (-100..100), contrast (-100..100),
// saturation (-100..100), and grayscale / sepia / negative filters.
export function applyColorAdjustments(rgba, width, height, adjustments) {
  const { brightness = 0, contrast = 0, saturation = 0, filter = 'none' } = adjustments ?? {};
  const len = width * height * 4;
  const out = new Uint8ClampedArray(len);
  const brightShift = (brightness / 100) * 255;
  const cVal = contrast * 2.55;
  const cFactor = (259 * (cVal + 255)) / (255 * (259 - cVal));
  const satFactor = 1 + saturation / 100;

  for (let i = 0; i < len; i += 4) {
    let r = rgba[i];
    let g = rgba[i + 1];
    let b = rgba[i + 2];

    if (brightness !== 0) {
      r += brightShift;
      g += brightShift;
      b += brightShift;
    }
    if (contrast !== 0) {
      r = cFactor * (r - 128) + 128;
      g = cFactor * (g - 128) + 128;
      b = cFactor * (b - 128) + 128;
    }
    if (saturation !== 0) {
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      r = luma + (r - luma) * satFactor;
      g = luma + (g - luma) * satFactor;
      b = luma + (b - luma) * satFactor;
    }

    r = clampByte(r);
    g = clampByte(g);
    b = clampByte(b);

    if (filter === 'grayscale') {
      const lum = clampByte(0.299 * r + 0.587 * g + 0.114 * b);
      r = lum; g = lum; b = lum;
    } else if (filter === 'sepia') {
      const sr = clampByte(0.393 * r + 0.769 * g + 0.189 * b);
      const sg = clampByte(0.349 * r + 0.686 * g + 0.168 * b);
      const sb = clampByte(0.272 * r + 0.534 * g + 0.131 * b);
      r = sr; g = sg; b = sb;
    } else if (filter === 'negative') {
      r = 255 - r;
      g = 255 - g;
      b = 255 - b;
    }

    out[i] = r;
    out[i + 1] = g;
    out[i + 2] = b;
    out[i + 3] = rgba[i + 3];
  }
  return out;
}

function cloneSnapshot(snap) {
  return {
    version: snap.version,
    rotation: snap.rotation,
    flipH: snap.flipH,
    flipV: snap.flipV,
    crop: snap.crop ? { ...snap.crop } : null,
    activeCrop: snap.activeCrop ? { ...snap.activeCrop } : null,
    adjustments: { ...snap.adjustments },
    strokes: snap.strokes.map((s) => ({
      ...s,
      points: s.points ? s.points.map((p) => ({ ...p })) : undefined,
    })),
  };
}

export function createImageEditorState({
  width,
  height,
  fileName = '',
  donorExifTiff = null,
  isBlankCanvas = false,
  onChange = null,
} = {}) {
  let nextVersion = 0;
  let savedVersion = 0;
  let current = {
    version: 0,
    rotation: 0,
    flipH: false,
    flipV: false,
    crop: null,
    activeCrop: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 },
    adjustments: defaultAdjustments(),
    strokes: [],
  };
  const undoStack = [];
  const redoStack = [];

  function pushUndo() {
    undoStack.push(cloneSnapshot(current));
    if (undoStack.length > 60) undoStack.shift();
    redoStack.length = 0;
    nextVersion += 1;
    current.version = nextVersion;
  }

  function notify() {
    onChange?.(api.snapshot());
  }

  const api = {
    meta: { width, height, fileName, donorExifTiff, isBlankCanvas },
    snapshot() {
      return {
        ...cloneSnapshot(current),
        canUndo: undoStack.length > 0,
        canRedo: redoStack.length > 0,
        dirty: current.version !== savedVersion,
        outputDimensions: api.outputDimensions(),
      };
    },
    markSaved() {
      savedVersion = current.version;
      notify();
    },
    outputDimensions() {
      const turned = Math.abs(current.rotation % 180) === 90;
      const rw = turned ? height : width;
      const rh = turned ? width : height;
      if (!current.crop) return { width: rw, height: rh };
      return {
        width: Math.max(1, Math.round(rw * current.crop.w)),
        height: Math.max(1, Math.round(rh * current.crop.h)),
      };
    },
    canUndo() { return undoStack.length > 0; },
    canRedo() { return redoStack.length > 0; },
    rotate(deltaDeg) {
      pushUndo();
      current.rotation = ((current.rotation + deltaDeg) % 360 + 360) % 360;
      notify();
    },
    flipHorizontal() {
      pushUndo();
      current.flipH = !current.flipH;
      notify();
    },
    flipVertical() {
      pushUndo();
      current.flipV = !current.flipV;
      notify();
    },
    setActiveCrop(rect) {
      current.activeCrop = clampCropRect(rect);
      notify();
    },
    applyCrop(rect = current.activeCrop) {
      pushUndo();
      const next = clampCropRect(rect);
      if (current.crop && next) {
        current.crop = clampCropRect({
          x: current.crop.x + next.x * current.crop.w,
          y: current.crop.y + next.y * current.crop.h,
          w: current.crop.w * next.w,
          h: current.crop.h * next.h,
        });
      } else {
        current.crop = next;
      }
      current.activeCrop = { x: 0, y: 0, w: 1, h: 1 };
      notify();
    },
    clearCrop() {
      if (!current.crop) return;
      pushUndo();
      current.crop = null;
      current.activeCrop = { x: 0.1, y: 0.1, w: 0.8, h: 0.8 };
      notify();
    },
    setAdjustments(patch, recordUndo = true) {
      if (recordUndo) pushUndo();
      current.adjustments = { ...current.adjustments, ...patch };
      notify();
    },
    resetAdjustments() {
      pushUndo();
      current.adjustments = defaultAdjustments();
      notify();
    },
    addStroke(stroke) {
      pushUndo();
      current.strokes.push({
        ...stroke,
        points: stroke.points ? stroke.points.map((p) => ({ ...p })) : undefined,
      });
      notify();
    },
    undo() {
      if (undoStack.length === 0) return false;
      redoStack.push(cloneSnapshot(current));
      current = undoStack.pop();
      notify();
      return true;
    },
    redo() {
      if (redoStack.length === 0) return false;
      undoStack.push(cloneSnapshot(current));
      current = redoStack.pop();
      notify();
      return true;
    },
  };
  return api;
}

function drawStroke(ctx, stroke, w, h) {
  const size = Math.max(1, Number(stroke.thickness) || 4);
  ctx.save();
  ctx.lineWidth = size;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = stroke.color;
  ctx.fillStyle = stroke.color;
  if (stroke.tool === 'eraser') {
    ctx.globalCompositeOperation = 'destination-out';
    // fixed-colour: destination-out alpha mask colour
    ctx.strokeStyle = '#000000';
  }
  if (stroke.tool === 'brush' || stroke.tool === 'eraser') {
    const pts = stroke.points ?? [];
    if (pts.length > 0) {
      ctx.beginPath();
      ctx.moveTo(pts[0].x * w, pts[0].y * h);
      for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i].x * w, pts[i].y * h);
      if (pts.length === 1) ctx.lineTo(pts[0].x * w + 0.1, pts[0].y * h);
      ctx.stroke();
    }
  } else if (stroke.tool === 'rect') {
    const x1 = stroke.x1 * w;
    const y1 = stroke.y1 * h;
    ctx.strokeRect(x1, y1, (stroke.x2 - stroke.x1) * w, (stroke.y2 - stroke.y1) * h);
  } else if (stroke.tool === 'ellipse') {
    const cx = ((stroke.x1 + stroke.x2) / 2) * w;
    const cy = ((stroke.y1 + stroke.y2) / 2) * h;
    const rx = Math.abs(stroke.x2 - stroke.x1) * w / 2;
    const ry = Math.abs(stroke.y2 - stroke.y1) * h / 2;
    ctx.beginPath();
    ctx.ellipse(cx, cy, Math.max(1, rx), Math.max(1, ry), 0, 0, Math.PI * 2);
    ctx.stroke();
  } else if (stroke.tool === 'text' && stroke.text) {
    const fontSize = Math.max(12, size * 4);
    ctx.font = `${fontSize}px sans-serif`;
    ctx.textBaseline = 'top';
    ctx.fillText(stroke.text, stroke.x1 * w, stroke.y1 * h);
  }
  ctx.restore();
}

// Renders rotation, flip, crop, colour adjustments, and annotation strokes onto targetCanvas.
export function renderEditorToCanvas(snap, sourceCanvas, targetCanvas, makeCanvas = null) {
  const sw = sourceCanvas.width;
  const sh = sourceCanvas.height;
  const turned = Math.abs(snap.rotation % 180) === 90;
  const rw = turned ? sh : sw;
  const rh = turned ? sw : sh;

  const createOffscreen = makeCanvas || ((w, h) => {
    const c = targetCanvas.ownerDocument.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  });

  const transformed = createOffscreen(rw, rh);
  const tCtx = transformed.getContext('2d');
  tCtx.save();
  tCtx.translate(rw / 2, rh / 2);
  tCtx.rotate((snap.rotation * Math.PI) / 180);
  tCtx.scale(snap.flipH ? -1 : 1, snap.flipV ? -1 : 1);
  tCtx.drawImage(sourceCanvas, -sw / 2, -sh / 2);
  tCtx.restore();

  const crop = snap.crop ?? { x: 0, y: 0, w: 1, h: 1 };
  const cx = Math.max(0, Math.round(crop.x * rw));
  const cy = Math.max(0, Math.round(crop.y * rh));
  const cw = Math.max(1, Math.min(rw - cx, Math.round(crop.w * rw)));
  const ch = Math.max(1, Math.min(rh - cy, Math.round(crop.h * rh)));

  targetCanvas.width = cw;
  targetCanvas.height = ch;
  const outCtx = targetCanvas.getContext('2d');
  outCtx.clearRect(0, 0, cw, ch);
  outCtx.drawImage(transformed, cx, cy, cw, ch, 0, 0, cw, ch);

  const adj = snap.adjustments;
  if (adj && (adj.brightness !== 0 || adj.contrast !== 0 || adj.saturation !== 0 || adj.filter !== 'none')) {
    const imgData = outCtx.getImageData(0, 0, cw, ch);
    const adjusted = applyColorAdjustments(imgData.data, cw, ch, adj);
    imgData.data.set(adjusted);
    outCtx.putImageData(imgData, 0, 0);
  }

  if (snap.strokes?.length > 0) {
    const drawLayer = createOffscreen(cw, ch);
    const dCtx = drawLayer.getContext('2d');
    for (const stroke of snap.strokes) drawStroke(dCtx, stroke, cw, ch);
    outCtx.drawImage(drawLayer, 0, 0);
  }
  return { width: cw, height: ch };
}

export async function exportEditedImage({
  canvas,
  format = 'png',
  quality = 0.92,
  keepExif = true,
  donorExifTiff = null,
  isBlankCanvas = false,
  captureDate = new Date(),
  canvasToBlob = null,
}) {
  const fmt = String(format).toLowerCase() === 'jpeg' ? 'jpg' : String(format).toLowerCase();
  const mime = mimeForImageFormat(fmt);
  const w = canvas.width;
  const h = canvas.height;

  let exifTiff = null;
  if (isBlankCanvas) {
    if (fmt === 'jpg') exifTiff = buildMinimalExifTiff(captureDate, { width: w, height: h });
  } else if (keepExif && donorExifTiff) {
    exifTiff = sanitizeExifTiff(donorExifTiff, { orientationPolicy: 'PixelsAreUpright', width: w, height: h });
  }

  if (fmt === 'bmp') {
    const rgba = canvas.getContext('2d').getImageData(0, 0, w, h).data;
    return { bytes: encodeBmp(rgba, w, h), mime, ext: 'bmp' };
  }
  if (fmt === 'tiff') {
    const rgba = canvas.getContext('2d').getImageData(0, 0, w, h).data;
    return { bytes: encodeTiff(rgba, w, h, { exifTiffBytes: exifTiff }), mime, ext: 'tiff' };
  }

  const toBlob = canvasToBlob || ((c, m, q) => new Promise((resolve, reject) => {
    if (typeof c.convertToBlob === 'function') {
      c.convertToBlob({ type: m, quality: q }).then(resolve, reject);
    } else {
      c.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('canvas-encode-failed'))), m, q);
    }
  }));

  const blob = await toBlob(canvas, mime, fmt === 'jpg' || fmt === 'webp' ? quality : undefined);
  let bytes = new Uint8Array(await blob.arrayBuffer());
  if (fmt === 'webp') {
    const isRiffWebp = bytes.length >= 12
      && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
      && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
    if (!isRiffWebp) throw new Error('webp-encode-unsupported');
  }
  if (fmt === 'png') {
    if (isBlankCanvas) bytes = insertPngTimeChunk(bytes, captureDate);
    if (exifTiff) bytes = injectExifIntoPng(bytes, exifTiff);
  } else if (fmt === 'jpg' && exifTiff) {
    bytes = injectExifIntoJpeg(bytes, exifTiff);
  } else if (fmt === 'webp' && exifTiff) {
    bytes = injectExifIntoWebp(bytes, exifTiff);
  }
  return { bytes, mime, ext: fmt };
}
