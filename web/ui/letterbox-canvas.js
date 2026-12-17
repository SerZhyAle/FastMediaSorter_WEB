import {
  FRAME_INTERVAL_MS,
  THROTTLE_MS,
  getBarBands,
  getBarMode,
  getBarsAxis,
  getEdgeIndex,
  getEdgeSourceIndex,
  getFrameMode,
  getHaloAlphaRow,
  getHaloDurationMs,
  getHaloEase,
  getImageRect,
  getSmoothRadius,
  getSmoothedColors,
  getSteppedIndices,
  getTrimmedMeanColor,
  getUnderlayOpacity,
  halosAllowedForSlideshow,
} from '../app/letterbox-fill.js';
import { log } from '../data/log.js';
import { element } from './components.js';

// Canvas renderer for LETTERBOX-BARS 0.4 and LETTERBOX-HALO 0.2 (matrix row 53, F053).
// Draws behind the fitted photo inside `.viewer-stage`. Failure in any step clears or skips the
// bars without ever removing or breaking the image (LETTERBOX-BARS rule 10, LETTERBOX-HALO rule 10).

function parseBackgroundRgb(stage) {
  try {
    const raw = getComputedStyle(stage).backgroundColor;
    const match = /\((\d+),\s*(\d+),\s*(\d+)/u.exec(raw);
    if (match) return [Number(match[1]), Number(match[2]), Number(match[3])];
  } catch (error) {
    log.info(`stage background color could not be read (${error && error.name})`);
  }
  return [0, 0, 0];
}

function makeCanvas(width, height) {
  const node = document.createElement('canvas');
  node.width = Math.max(1, width);
  node.height = Math.max(1, height);
  return node;
}

function rgbCss([r, g, b]) {
  // fixed-colour: LETTERBOX-BARS/HALO canvas pixel fill from computed edge RGB
  return `rgb(${r}, ${g}, ${b})`;
}

// LETTERBOX-BARS rule 3: resample displayed image with 1 px mirrored border so outer edge does not
// darken against background B.
function sampleDisplayedImage(img, w, h) {
  const padded = makeCanvas(w + 2, h + 2);
  const pctx = padded.getContext('2d', { willReadFrequently: true });
  pctx.drawImage(img, 1, 1, w, h);
  pctx.drawImage(padded, 1, 1, 1, h, 0, 1, 1, h);
  pctx.drawImage(padded, w, 1, 1, h, w + 1, 1, 1, h);
  pctx.drawImage(padded, 0, 1, w + 2, 1, 0, 0, w + 2, 1);
  pctx.drawImage(padded, 0, h, w + 2, 1, 0, h + 1, w + 2, 1);
  pctx.drawImage(img, 1, 1, w, h);
  return pctx.getImageData(1, 1, w, h);
}

function readEdgeColor(data, w, h, x, y) {
  const cx = Math.max(0, Math.min(w - 1, x));
  const cy = Math.max(0, Math.min(h - 1, y));
  const off = (cy * w + cx) * 4;
  return [data[off], data[off + 1], data[off + 2]];
}

function buildEdgeLists(imageData, axis, rect, surfaceW, surfaceH) {
  const [left, top, w, h] = rect;
  const { data } = imageData;
  if (axis === 'pillarbox') {
    const nearIdx = getEdgeIndex(w, false);
    const farIdx = getEdgeIndex(w, true);
    const near = new Array(surfaceH);
    const far = new Array(surfaceH);
    for (let y = 0; y < surfaceH; y += 1) {
      const sy = getEdgeSourceIndex(y, top, h);
      near[y] = readEdgeColor(data, w, h, nearIdx, sy);
      far[y] = readEdgeColor(data, w, h, farIdx, sy);
    }
    return { near, far };
  }
  const nearIdx = getEdgeIndex(h, false);
  const farIdx = getEdgeIndex(h, true);
  const near = new Array(surfaceW);
  const far = new Array(surfaceW);
  for (let x = 0; x < surfaceW; x += 1) {
    const sx = getEdgeSourceIndex(x, left, w);
    near[x] = readEdgeColor(data, w, h, sx, nearIdx);
    far[x] = readEdgeColor(data, w, h, sx, farIdx);
  }
  return { near, far };
}

function resolveBandColors(edgeList, modeOverride = null) {
  const indices = getSteppedIndices(edgeList.length);
  const sampled = indices.map((idx) => edgeList[idx]);
  const mode = modeOverride ?? getBarMode(sampled);
  if (mode === 'uniform') {
    return { mode, uniformColor: getTrimmedMeanColor(sampled), smoothed: null };
  }
  const radius = getSmoothRadius(edgeList.length);
  return { mode, uniformColor: null, smoothed: getSmoothedColors(edgeList, radius) };
}

function paintBarsCanvas(barsCanvas, axis, rect, edgeLists, surfaceW, surfaceH, bg) {
  const ctx = barsCanvas.getContext('2d');
  ctx.fillStyle = rgbCss(bg);
  ctx.fillRect(0, 0, surfaceW, surfaceH);

  const nearOwnMode = getBarMode(getSteppedIndices(edgeLists.near.length).map((idx) => edgeLists.near[idx]));
  const farOwnMode = getBarMode(getSteppedIndices(edgeLists.far.length).map((idx) => edgeLists.far[idx]));
  const frameMode = getFrameMode(nearOwnMode, farOwnMode);
  const nearResolved = resolveBandColors(edgeLists.near, frameMode);
  const farResolved = resolveBandColors(edgeLists.far, frameMode);
  const pillar = axis === 'pillarbox';
  const [left, top, w, h] = rect;
  const bands = pillar ? getBarBands(surfaceW, left, w) : getBarBands(surfaceH, top, h);
  const crossLen = pillar ? surfaceH : surfaceW;

  const fillBand = (band, resolved, rawEdge) => {
    const [start, len] = band;
    if (len <= 0) return;
    if (resolved && resolved.mode === 'uniform') {
      ctx.fillStyle = rgbCss(resolved.uniformColor);
      if (pillar) ctx.fillRect(start, 0, len, crossLen);
      else ctx.fillRect(0, start, crossLen, len);
      return;
    }
    const source = resolved ? resolved.smoothed : rawEdge;
    for (let i = 0; i < crossLen; i += 1) {
      ctx.fillStyle = rgbCss(source[Math.min(i, source.length - 1)]);
      if (pillar) ctx.fillRect(start, i, len, 1);
      else ctx.fillRect(i, start, 1, len);
    }
  };

  fillBand(bands.nearBar, nearResolved, edgeLists.near);
  fillBand(bands.farBar, farResolved, edgeLists.far);
  fillBand(bands.nearSeam, null, edgeLists.near);
  fillBand(bands.farSeam, null, edgeLists.far);
}

// LETTERBOX-HALO rules 2 & 3: draw barsCanvas onto outCanvas and composite background fade on top.
function renderHaloFrame(outCanvas, barsCanvas, axis, rect, bg, eased, underlayCanvas, underlayAlpha) {
  const surfaceW = outCanvas.width;
  const surfaceH = outCanvas.height;
  const ctx = outCanvas.getContext('2d');
  ctx.clearRect(0, 0, surfaceW, surfaceH);
  ctx.drawImage(barsCanvas, 0, 0);

  const [left, top, w, h] = rect;
  const pillar = axis === 'pillarbox';
  const nearLen = pillar ? left : top;
  const farStart = pillar ? left + w : top + h;
  const farLen = (pillar ? surfaceW : surfaceH) - farStart;
  const [br, bgc, bb] = bg;

  const paintHaloBar = (length, dir) => {
    if (length <= 0) return;
    const alphas = getHaloAlphaRow(length, eased);
    for (let k = 0; k < length; k += 1) {
      const a = alphas[k] / 255;
      if (a <= 0) continue;
      // fixed-colour: LETTERBOX-HALO straight source-over background fade stop
      ctx.fillStyle = `rgba(${br}, ${bgc}, ${bb}, ${a})`;
      if (pillar) {
        const x = dir < 0 ? left - 1 - k : farStart + k;
        ctx.fillRect(x, 0, 1, surfaceH);
      } else {
        const y = dir < 0 ? top - 1 - k : farStart + k;
        ctx.fillRect(0, y, surfaceW, 1);
      }
    }
  };

  paintHaloBar(nearLen, -1);
  paintHaloBar(farLen, 1);

  if (underlayCanvas && underlayAlpha > 0) {
    ctx.save();
    ctx.globalAlpha = underlayAlpha;
    ctx.drawImage(underlayCanvas, 0, 0);
    ctx.restore();
  }
}

export function createLetterboxCanvas({ getSettings, isZoomed, isFastSlideshow }) {
  const canvas = element('canvas', { class: 'viewer-letterbox', 'aria-hidden': 'true' });
  let rafId = null;
  let throttleTimer = null;
  let lastDrawTime = 0;
  let animatePending = false;
  let lastArgs = null;
  let previousRestCanvas = null;
  let disposed = false;

  function stopAnimation() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function clear() {
    stopAnimation();
    if (throttleTimer !== null) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
    animatePending = false;
    previousRestCanvas = null;
    canvas.hidden = true;
    const ctx = canvas.getContext('2d');
    if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  function isReducedMotion() {
    return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function snapshotCurrentFrame() {
    if (canvas.hidden || canvas.width <= 0 || canvas.height <= 0) return null;
    const snap = makeCanvas(canvas.width, canvas.height);
    snap.getContext('2d').drawImage(canvas, 0, 0);
    return snap;
  }

  function runDraw({ stage, image, rotation = 0, animate = false }) {
    if (disposed || !stage || !stage.isConnected) return;
    stopAnimation();
    const settings = getSettings();
    if (!settings?.perspectiveBars || !image || !image.naturalWidth || !image.naturalHeight) {
      clear();
      return;
    }
    if (isZoomed() || isFastSlideshow() || (rotation % 2) !== 0) {
      clear();
      return;
    }
    const surfaceW = Math.round(stage.clientWidth);
    const surfaceH = Math.round(stage.clientHeight);
    const axis = getBarsAxis(image.naturalWidth, image.naturalHeight, surfaceW, surfaceH);
    if (!axis) {
      clear();
      return;
    }
    try {
      const rect = getImageRect(image.naturalWidth, image.naturalHeight, surfaceW, surfaceH);
      const [, , w, h] = rect;
      const bg = parseBackgroundRgb(stage);
      const displayed = sampleDisplayedImage(image, w, h);
      const edgeLists = buildEdgeLists(displayed, axis, rect, surfaceW, surfaceH);
      const barsCanvas = makeCanvas(surfaceW, surfaceH);
      paintBarsCanvas(barsCanvas, axis, rect, edgeLists, surfaceW, surfaceH, bg);

      const priorSnap = animate && settings.perspectiveHalo && settings.perspectiveAnimated && !isReducedMotion()
        ? (previousRestCanvas && previousRestCanvas.width === surfaceW && previousRestCanvas.height === surfaceH
          ? previousRestCanvas
          : snapshotCurrentFrame())
        : null;

      canvas.width = surfaceW;
      canvas.height = surfaceH;
      canvas.hidden = false;

      if (!settings.perspectiveHalo) {
        canvas.getContext('2d').drawImage(barsCanvas, 0, 0);
        previousRestCanvas = snapshotCurrentFrame();
        return;
      }

      const drawAtRest = () => {
        renderHaloFrame(canvas, barsCanvas, axis, rect, bg, 1, null, 0);
        previousRestCanvas = snapshotCurrentFrame();
      };

      if (!animate || !settings.perspectiveAnimated || isReducedMotion()) {
        drawAtRest();
        return;
      }

      const durationMs = getHaloDurationMs(settings.perspectiveSpeed);
      const startTime = performance.now();
      let lastTick = -Infinity;

      const stepFrame = (now) => {
        if (disposed) return;
        const elapsed = now - startTime;
        const p = Math.max(0, Math.min(1, elapsed / durationMs));
        if (p >= 1) {
          rafId = null;
          drawAtRest();
          return;
        }
        if (now - lastTick >= FRAME_INTERVAL_MS || lastTick < 0) {
          lastTick = now;
          const eased = getHaloEase(p);
          const underlayAlpha = priorSnap ? getUnderlayOpacity(eased) : 0;
          renderHaloFrame(canvas, barsCanvas, axis, rect, bg, eased, priorSnap, underlayAlpha);
        }
        rafId = requestAnimationFrame(stepFrame);
      };

      renderHaloFrame(canvas, barsCanvas, axis, rect, bg, 0, priorSnap, priorSnap ? 1 : 0);
      rafId = requestAnimationFrame(stepFrame);
    } catch (error) {
      log.warn(`letterbox bars skipped (${error && (error.name || error.message)})`);
      clear();
    }
  }

  function schedule(args) {
    if (disposed) return;
    lastArgs = args;
    if (args.animate) animatePending = true;
    const now = performance.now();
    const elapsed = now - lastDrawTime;
    if (elapsed >= THROTTLE_MS && throttleTimer === null) {
      lastDrawTime = now;
      const nextAnimate = animatePending;
      animatePending = false;
      runDraw({ ...args, animate: nextAnimate });
      return;
    }
    if (throttleTimer === null) {
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        lastDrawTime = performance.now();
        const nextAnimate = animatePending;
        animatePending = false;
        if (lastArgs) runDraw({ ...lastArgs, animate: nextAnimate });
      }, Math.max(0, THROTTLE_MS - elapsed));
    }
  }

  return {
    node: canvas,
    schedule,
    clear,
    halosAllowed: halosAllowedForSlideshow,
    dispose() {
      disposed = true;
      clear();
    },
  };
}
