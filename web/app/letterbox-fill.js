// Pure math for LETTERBOX-BARS 0.4 and LETTERBOX-HALO 0.2.
// Every constant lives once under a comment naming its rule; rounding is IEEE half-to-even.

// --- LETTERBOX-BARS section 2 & host conditions ------------------------------------------------
export const ASPECT_DECIMALS = 2;      // rule 1
export const EDGE_INSET = 1;           // rule 3 (when displayed size >= 3 px)
export const EDGE_OVERLAP = 2;         // rule 5
export const SEAM_BAND = 2;            // rule 7
export const SAMPLE_STEP = 100;        // rule 4
export const TRIM_PERCENT = 7;         // rule 4
export const DEVIATION_PERCENT = 4;    // rule 4
export const SMOOTH_FACTOR = 0.0006;   // rule 6
export const FAST_SLIDESHOW_MS = 5000; // section 2 host conditions
export const THROTTLE_MS = 50;         // section 2 host conditions

// --- LETTERBOX-HALO section 3 ------------------------------------------------------------------
export const FALLOFF_GAMMA = 1.4;      // rule 2
export const BLEND_STOPS = 12;         // rule 2
export const DURATION_SLOW_MS = 350.0; // rule 5
export const FRAME_INTERVAL_MS = 15;   // rule 6

export function roundEven(value) {
  if (!Number.isFinite(value)) return 0;
  const sign = value < 0 ? -1 : 1;
  const abs = Math.abs(value);
  const floor = Math.floor(abs);
  const frac = abs - floor;
  if (frac === 0.5) {
    return sign * (floor % 2 === 0 ? floor : floor + 1);
  }
  return sign * Math.round(abs);
}

function roundEvenDecimals(value, decimals) {
  const factor = 10 ** decimals;
  return roundEven(value * factor) / factor;
}

// LETTERBOX-BARS rule 1: null when no bars, else 'pillarbox' or 'letterbox'.
export function getBarsAxis(imageW, imageH, surfaceW, surfaceH) {
  if (imageW <= 1 || imageH <= 1 || surfaceW <= 2 || surfaceH <= 2) return null;
  const imageAspect = imageW / imageH;
  const surfaceAspect = surfaceW / surfaceH;
  if (roundEvenDecimals(imageAspect, ASPECT_DECIMALS) === roundEvenDecimals(surfaceAspect, ASPECT_DECIMALS)) {
    return null;
  }
  return imageAspect < surfaceAspect ? 'pillarbox' : 'letterbox';
}

// LETTERBOX-BARS rule 2: [left, top, width, height].
export function getImageRect(imageW, imageH, surfaceW, surfaceH) {
  if (imageW <= 0 || imageH <= 0 || surfaceW <= 0 || surfaceH <= 0) return [0, 0, 0, 0];
  const scale = Math.min(surfaceW / imageW, surfaceH / imageH);
  const w = Math.max(1, Math.min(surfaceW, roundEven(imageW * scale)));
  const h = Math.max(1, Math.min(surfaceH, roundEven(imageH * scale)));
  const left = Math.floor((surfaceW - w) / 2);
  const top = Math.floor((surfaceH - h) / 2);
  return [left, top, w, h];
}

// LETTERBOX-BARS rule 3: displayed column (or row) sampled for near or far edge.
export function getEdgeIndex(displayedSize, farEdge) {
  const inset = displayedSize >= 3 ? EDGE_INSET : 0;
  return farEdge ? displayedSize - 1 - inset : inset;
}

// LETTERBOX-BARS rule 3: displayed row feeding surface row y (or column for letterbox).
export function getEdgeSourceIndex(surfaceIndex, imageOffset, displayedSize) {
  return Math.max(0, Math.min(surfaceIndex - imageOffset, displayedSize - 1));
}

// LETTERBOX-BARS rule 4: every SAMPLE_STEP-th entry from index 0, or last entry if empty.
export function getSteppedIndices(count) {
  const indices = [];
  for (let i = 0; i < count; i += SAMPLE_STEP) indices.push(i);
  if (indices.length === 0 && count > 0) indices.push(count - 1);
  return indices;
}

// LETTERBOX-BARS rule 4: sum over R, G, B of trimmed (max - min).
export function getEdgeSpread(colors) {
  const n = colors.length;
  if (n === 0) return 0;
  let spread = 0;
  for (let c = 0; c < 3; c += 1) {
    let values = colors.map((rgb) => rgb[c]).sort((a, b) => a - b);
    if (n > TRIM_PERCENT) {
      const trim = Math.floor((n * TRIM_PERCENT) / 100);
      values = values.slice(trim, n - trim);
    }
    spread += values[values.length - 1] - values[0];
  }
  return spread;
}

// LETTERBOX-BARS rule 4: 4% of 3 x 255 = 30.6.
export function getSpreadThreshold() {
  return (DEVIATION_PERCENT / 100) * 255 * 3;
}

// LETTERBOX-BARS rule 4: 'uniform' or 'perspective'.
export function getBarMode(sampledColors) {
  return getEdgeSpread(sampledColors) < getSpreadThreshold() ? 'uniform' : 'perspective';
}

// LETTERBOX-BARS 0.4 section 11 (rule 4): one mode per frame - perspective when either band is
// perspective, uniform only when both are uniform.
export function getFrameMode(nearMode, farMode) {
  return nearMode === 'perspective' || farMode === 'perspective' ? 'perspective' : 'uniform';
}

// LETTERBOX-BARS rule 5: per-channel trimmed mean, rounded half to even.
export function getTrimmedMeanColor(colors) {
  const n = colors.length;
  if (n === 0) return [0, 0, 0];
  const result = [0, 0, 0];
  for (let c = 0; c < 3; c += 1) {
    const values = colors.map((rgb) => rgb[c]).sort((a, b) => a - b);
    const trim = Math.min(Math.floor((n * TRIM_PERCENT) / 100), Math.max(0, Math.floor((n - 1) / 2)));
    const kept = values.slice(trim, n - trim);
    const sum = kept.reduce((acc, v) => acc + v, 0);
    result[c] = roundEven(sum / kept.length);
  }
  return result;
}

// LETTERBOX-BARS rule 6: box-filter radius.
export function getSmoothRadius(count) {
  return roundEven(count * SMOOTH_FACTOR) + 1;
}

// LETTERBOX-BARS rule 6: clipped window box filter with integer floor mean.
export function getSmoothedColors(colors, radius) {
  const n = colors.length;
  if (radius < 1 || n < 3) return colors.map((rgb) => [rgb[0], rgb[1], rgb[2]]);
  const out = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const a = Math.max(0, i - radius);
    const b = Math.min(n - 1, i + radius);
    let r = 0;
    let g = 0;
    let bl = 0;
    for (let j = a; j <= b; j += 1) {
      r += colors[j][0];
      g += colors[j][1];
      bl += colors[j][2];
    }
    const k = b - a + 1;
    out[i] = [Math.floor(r / k), Math.floor(g / k), Math.floor(bl / k)];
  }
  return out;
}

// LETTERBOX-BARS rules 5 & 7: painting segments [start, length].
export function getBarBands(surfaceSize, imageStart, imageLength) {
  const imageEnd = imageStart + imageLength;
  const nearBar = [0, Math.min(surfaceSize, imageStart + EDGE_OVERLAP)];
  const farStart = Math.max(0, imageEnd - EDGE_OVERLAP);
  const farBar = [farStart, surfaceSize - farStart];
  const nearSeamLen = Math.min(SEAM_BAND, imageStart);
  const farSeamLen = Math.min(SEAM_BAND, surfaceSize - imageEnd);
  return {
    nearBar,
    farBar,
    nearSeam: [imageStart - nearSeamLen, nearSeamLen],
    farSeam: [imageEnd, farSeamLen],
  };
}

// LETTERBOX-HALO rule 5: growth duration in ms; unknown/missing -> 'medium'.
export function getHaloDurationMs(speed) {
  const key = String(speed ?? '').trim().toLowerCase();
  if (key === 'slow') return DURATION_SLOW_MS;
  if (key === 'fast') return DURATION_SLOW_MS / 4;
  return DURATION_SLOW_MS / 2;
}

// LETTERBOX-HALO rule 4: quadratic ease-out.
export function getHaloEase(progress) {
  const p = Math.max(0, Math.min(1, progress));
  return 1 - (1 - p) * (1 - p);
}

// LETTERBOX-HALO rule 3: pixels of bar of length L covered by the ramp.
export function getHaloReach(barLength, eased) {
  return Math.floor(barLength * Math.max(0, Math.min(1, eased)));
}

// LETTERBOX-HALO rule 2: 12 stops at exact j/11.
const cachedHaloStops = (() => {
  const stops = [];
  for (let j = 0; j < BLEND_STOPS; j += 1) {
    const d = j / (BLEND_STOPS - 1);
    const a = Math.max(0, Math.min(255, roundEven(255 * (d ** FALLOFF_GAMMA))));
    stops.push([d, a]);
  }
  return stops;
})();

export function getHaloStops() {
  return cachedHaloStops.map(([d, a]) => [d, a]);
}

// LETTERBOX-HALO rule 2: straight-line interpolation between stops.
export function getHaloAlphaAt(distance) {
  const d = Math.max(0, Math.min(1, distance));
  const segment = Math.min(BLEND_STOPS - 2, Math.floor(d * (BLEND_STOPS - 1)));
  const [d0, a0] = cachedHaloStops[segment];
  const [d1, a1] = cachedHaloStops[segment + 1];
  return a0 + (a1 - a0) * ((d - d0) / (d1 - d0));
}

// LETTERBOX-HALO rules 2 & 3: background alpha (0..255) for each pixel k = 0..L-1 from photo edge.
export function getHaloAlphaRow(barLength, eased) {
  const reach = getHaloReach(barLength, eased);
  const row = new Array(barLength);
  for (let k = 0; k < barLength; k += 1) {
    row[k] = k >= reach ? 255 : Math.round(getHaloAlphaAt((k + 0.5) / reach) * 1e4) / 1e4;
  }
  return row;
}

// LETTERBOX-HALO rule 7: previous frame underlay opacity.
export function getUnderlayOpacity(eased) {
  return Math.max(0, Math.min(1, 1 - eased));
}

// LETTERBOX-HALO rule 6: ideal frame progress schedule.
export function getFrameSchedule(durationMs) {
  const out = [0];
  let t = 0;
  while (true) {
    t += FRAME_INTERVAL_MS;
    const p = t / durationMs;
    if (p >= 1) {
      out.push(1);
      break;
    }
    out.push(Math.round(p * 1e6) / 1e6);
  }
  return out;
}

// LETTERBOX-HALO rule 2 (informational): max gap between stop table and exact curve.
export function getStopApproximationError() {
  let worst = 0;
  for (let i = 0; i <= 10000; i += 1) {
    const d = i / 10000;
    const diff = Math.abs(getHaloAlphaAt(d) - 255 * (d ** FALLOFF_GAMMA));
    if (diff > worst) worst = diff;
  }
  return Math.round(worst * 1e4) / 1e4;
}

// LETTERBOX-BARS host condition: a fast slideshow (< 5000 ms) gets no bars.
export function halosAllowedForSlideshow(slideshowState) {
  if (!slideshowState || !slideshowState.active) return true;
  return (slideshowState.intervalMs ?? slideshowState.intervalSeconds * 1000 ?? FAST_SLIDESHOW_MS) >= FAST_SLIDESHOW_MS;
}
