import { log } from '../data/log.js';
import { makeOcrRaster } from './ocr-session.js';

// OCR-OVERLAY rule 13 constant table of the plates. Every row is `policy` (amendment 1.2): chosen for the
// reason given, not measured here.
const fitPolicy = Object.freeze({
  floor: 9, // policy: smallest type the shrink ladder reaches before the plate is released to grow (rule 9)
  step: 1, // policy: one pixel per rung bounds the ladder by the starting size
  leading: 1.25, // policy: line height of wrapped plate text
  padding: 2, // policy: plate padding around the line box (rule 7)
  ring: 3, // policy: ring width outside the box, clear of antialiased glyph edges (rule 8)
  votes: 4, // policy: fewest ring samples that may decide paper and orientation (rule 8)
  samples: 96, // policy: sample budget per ring and per box
  contrast: 4.5, // policy: WCAG AA text contrast as the ink floor (rule 8)
});
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

function colorMedian(colors) {
  return [0, 1, 2].map((channel) => median(colors.map((pixel) => pixel[channel])));
}

function luminance(color) {
  return color.map((value) => value / 255).map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    .reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
}

// Rule 8: paper from the median of a ring outside the box, ink from the median of the box samples
// farthest from it, and a contrast floor that replaces a failing ink.
function sampledColors(context, box) {
  const { width, height } = context.canvas;
  const { ring, samples, contrast, votes } = fitPolicy;
  const left = Math.max(0, Math.floor(box.x) - ring);
  const top = Math.max(0, Math.floor(box.y) - ring);
  const right = Math.min(width, Math.ceil(box.x + box.width) + ring);
  const bottom = Math.min(height, Math.ceil(box.y + box.height) + ring);
  const w = right - left;
  const h = bottom - top;
  if (w <= 0 || h <= 0) return null;
  const data = context.getImageData(left, top, w, h).data;
  const outside = [];
  const inside = [];
  function sample(x, y, destination) {
    const offset = (y * w + x) * 4;
    if (data[offset + 3] < 128) return;
    destination.push([data[offset], data[offset + 1], data[offset + 2]]);
  }
  const stride = Math.max(1, Math.floor(Math.max(w, h) / samples));
  for (let x = 0; x < w; x += stride) { sample(x, 0, outside); sample(x, h - 1, outside); }
  for (let y = 1; y < h - 1; y += stride) { sample(0, y, outside); sample(w - 1, y, outside); }
  const innerStride = Math.max(1, Math.floor(Math.sqrt(w * h / samples)));
  for (let y = 0; y < h; y += innerStride) {
    for (let x = 0; x < w; x += innerStride) {
      if (x + left >= box.x && x + left < box.x + box.width && y + top >= box.y && y + top < box.y + box.height) sample(x, y, inside);
    }
  }
  if (outside.length < votes || inside.length === 0) return null;
  const paper = colorMedian(outside);
  const background = luminance(paper);
  const rank = inside.sort((a, b) => Math.abs(luminance(b) - background) - Math.abs(luminance(a) - background));
  let ink = colorMedian(rank.slice(0, Math.max(1, Math.ceil(rank.length / 4))));
  const foreground = luminance(ink);
  if ((Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05) < contrast) {
    ink = background > 0.179 ? [0, 0, 0] : [255, 255, 255];
  }
  return { paper, ink };
}

function wrapText(text, measure, width) {
  const lines = [];
  let current = '';
  for (const token of text.split(/\s+/u)) {
    if (measure(current ? `${current} ${token}` : token) <= width) {
      current = current ? `${current} ${token}` : token;
      continue;
    }
    if (current) lines.push(current);
    current = '';
    for (const character of token) {
      if (current && measure(current + character) > width) { lines.push(current); current = ''; }
      current += character;
    }
  }
  if (current) lines.push(current);
  return lines;
}

// The plate geometry, one entry per recognized line, in raster pixels. Rule 5: the type starts at the
// median word height. Rule 9: it shrinks by the bounded ladder; at the floor the plate is released and grows
// downward from the unmoved top-left anchor. The written UI rule: a plate that would leave the picture is
// omitted while its full text stays in the transcript beside the picture, and plates are painted in reading
// order, so a grown plate passes under the next one.
export function layoutPlates(source, lines, translations, measuringContext) {
  const { padding, floor, step, leading } = fitPolicy;
  return lines.map(({ box, wordHeights }, index) => {
    const text = translations[index]?.trim();
    if (!text) return { box, omitted: 'empty' };
    const palette = sampledColors(source, box);
    if (!palette) return { box, omitted: 'palette' };
    const x = Math.max(0, box.x - padding);
    const y = Math.max(0, box.y - padding);
    const width = Math.min(box.width + 2 * padding, source.canvas.width - x);
    let size = Math.max(floor, Math.round(median(wordHeights)));
    let wrapped;
    let height;
    for (;;) {
      measuringContext.font = `${size}px sans-serif`;
      wrapped = wrapText(text, (line) => measuringContext.measureText(line).width, width - 2 * padding);
      height = Math.max(box.height + 2 * padding, Math.ceil(wrapped.length * size * leading) + 2 * padding);
      if (height <= box.height + 2 * padding || size === floor) break;
      size = Math.max(floor, size - step);
    }
    if (y + height > source.canvas.height || wrapped.some((line) => measuringContext.measureText(line).width > width - 2 * padding)) {
      return { box, omitted: 'overflow' };
    }
    return { box, plate: { x, y, width, height, size, wrapped, ...palette } };
  });
}

// Rule 7: opaque rectangles in the picture's own colours, over a canvas the size of the raster. The host
// places that canvas over the raster's area with the transform it gives its picture (rules 3 and 4).
export function paintRasterOverlay(canvas, raster, result) {
  canvas.width = raster.canvas.width;
  canvas.height = raster.canvas.height;
  const context = canvas.getContext('2d');
  if (!context) return [];
  const layout = layoutPlates(raster.canvas.getContext('2d', { willReadFrequently: true }), result.lines, result.translations, context);
  for (const { plate } of layout) {
    if (!plate) continue;
    const { x, y, width, height, size, paper, ink, wrapped } = plate;
    // fixed-colour: paper sampled from the picture the canvas overlays.
    context.fillStyle = `rgb(${paper.join(' ')})`;
    context.fillRect(x, y, width, height);
    // fixed-colour: ink sampled from the picture the canvas overlays.
    context.fillStyle = `rgb(${ink.join(' ')})`;
    context.font = `${size}px sans-serif`;
    context.textBaseline = 'top';
    wrapped.forEach((line, row) => context.fillText(line, x + fitPolicy.padding, y + fitPolicy.padding + row * size * fitPolicy.leading));
  }
  return layout;
}

function mapBox(matrix, { x, y, width, height }) {
  const corners = [[x, y], [x + width, y], [x, y + height], [x + width, y + height]]
    .map(([px, py]) => [matrix.a * px + matrix.c * py + matrix.e, matrix.b * px + matrix.d * py + matrix.f]);
  const xs = corners.map(([px]) => px);
  const ys = corners.map(([, py]) => py);
  const round = (value) => Math.round(value * 10) / 10;
  return { x: round(Math.min(...xs)), y: round(Math.min(...ys)), width: round(Math.max(...xs) - Math.min(...xs)), height: round(Math.max(...ys) - Math.min(...ys)) };
}

// Rule 17 and section 7: the source boxes and the final plates in display space, recomputed from the layout
// the renderer painted. The recognized and translated text stays out (1.5 Part A item 8).
export function describeOverlay(raster, result, layout) {
  const { toDisplay } = raster;
  const scale = Math.hypot(toDisplay.a, toDisplay.b);
  return {
    image: { width: raster.source.width, height: raster.source.height },
    blocks: layout.map((entry, index) => ({
      id: `b-${String(index + 1).padStart(3, '0')}`,
      confidence: Math.round((result.lines[index]?.confidence ?? 0) * 10) / 10,
      box: mapBox(toDisplay, entry.box),
      readingOrder: index + 1,
      ...(entry.plate
        ? { plate: mapBox(toDisplay, entry.plate), size: Math.round(entry.plate.size * scale * 10) / 10, paper: entry.plate.paper, ink: entry.plate.ink }
        : { omitted: entry.omitted }),
    })),
  };
}

// The raster-page adapter: a host that shows a raster - the image viewer now, a PDF page or an EPUB
// chapter later - hands in the element it displays and a canvas it keeps over that element.
export async function overlayRasterPage({ session, source, canvas, translate, signal, onRecognized = () => {} }) {
  const raster = await makeOcrRaster(source);
  let result = await session.recognize(raster, session.from, signal);
  signal?.throwIfAborted();
  onRecognized(result);
  if (!translate || !result.text) return { raster, result, layout: [] };
  result = await session.translate(result, session.to, signal);
  signal?.throwIfAborted();
  const layout = paintRasterOverlay(canvas, raster, result);
  log.info(`ocr overlay ${JSON.stringify(describeOverlay(raster, result, layout))}`);
  return { raster, result, layout };
}
