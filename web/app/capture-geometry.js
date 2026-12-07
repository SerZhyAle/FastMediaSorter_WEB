// Pure crop/zoom arithmetic for camera photo capture (F104), aligned with FMS_A
// CameraAspectSelection and CaptureCropGeometry without platform dependencies.

export const ASPECT_RATIOS = Object.freeze(['16:9', '4:3', '1:1', 'full']);
export const CAMERA_SCENARIOS = Object.freeze(['none', 'ocr-translate']);

const RATIO_NUMBERS = Object.freeze({
  '16:9': 16 / 9,
  '4:3': 4 / 3,
  '1:1': 1,
});

export function clampZoom(zoom) {
  const n = Number(zoom);
  if (!Number.isFinite(n)) return 1;
  return Math.min(4, Math.max(1, Math.round(n * 10) / 10));
}

export function computePhotoCropRect({ sourceWidth, sourceHeight, aspect = '16:9', zoom = 1 } = {}) {
  const w = Math.max(1, Math.floor(Number(sourceWidth) || 0));
  const h = Math.max(1, Math.floor(Number(sourceHeight) || 0));
  const factor = clampZoom(zoom);

  let cropW = w;
  let cropH = h;
  const targetRatio = RATIO_NUMBERS[aspect] ?? null;
  if (targetRatio) {
    const portrait = h > w;
    const desired = portrait ? 1 / targetRatio : targetRatio;
    const current = w / h;
    if (current > desired) {
      cropW = Math.max(1, Math.floor(h * desired));
    } else if (current < desired) {
      cropH = Math.max(1, Math.floor(w / desired));
    }
  }

  const zoomedW = Math.max(1, Math.floor(cropW / factor));
  const zoomedH = Math.max(1, Math.floor(cropH / factor));
  const left = Math.max(0, Math.floor((w - zoomedW) / 2));
  const top = Math.max(0, Math.floor((h - zoomedH) / 2));
  return Object.freeze({
    left,
    top,
    width: zoomedW,
    height: zoomedH,
  });
}
