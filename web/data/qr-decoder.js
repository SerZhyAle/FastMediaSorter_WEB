import { log } from './log.js';

// Cross-browser QR decoding: prefers native BarcodeDetector when available and falls back to the
// vendored local jsQR decoder so scanning works in Windows/Linux Chromium, Firefox and Safari.
// Zero network calls, zero eval, never logs decoded payloads (may carry invitations or group keys).

let loadingPromise = null;

function loadScriptOnce(src) {
  return new Promise((resolve, reject) => {
    const existing = [...document.querySelectorAll('script[data-jsqr-vendor]')].find((node) => node.src === src);
    if (existing) {
      if (existing.dataset.loaded === '1' || typeof globalThis.jsQR === 'function') {
        resolve();
        return;
      }
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('failed to load vendored jsQR')), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = src;
    script.async = false;
    script.dataset.jsqrVendor = '1';
    script.addEventListener('load', () => {
      script.dataset.loaded = '1';
      resolve();
    }, { once: true });
    script.addEventListener('error', () => reject(new Error('failed to load vendored jsQR')), { once: true });
    document.head.append(script);
  });
}

async function resolveJsQr() {
  if (typeof globalThis.jsQR === 'function') return globalThis.jsQR;
  if (typeof document !== 'undefined' && document.head) {
    const url = new URL('../vendor/jsqr/jsQR.js', import.meta.url).href;
    await loadScriptOnce(url);
    if (typeof globalThis.jsQR === 'function') return globalThis.jsQR;
    throw new Error('vendored jsQR did not register in browser');
  }
  if (typeof process !== 'undefined' && process.versions?.node) {
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    const loaded = require('../vendor/jsqr/jsQR.js');
    if (typeof loaded === 'function') return loaded;
    if (typeof loaded?.default === 'function') return loaded.default;
  }
  throw new Error('vendored jsQR runtime is unavailable');
}

export async function loadJsQr() {
  if (typeof globalThis.jsQR === 'function') return globalThis.jsQR;
  if (!loadingPromise) {
    loadingPromise = resolveJsQr().catch((error) => {
      loadingPromise = null;
      log.warn(`vendored qr decoder failed to load (${error && error.name})`);
      throw error;
    });
  }
  return loadingPromise;
}

function isImageDataLike(source) {
  return Boolean(
    source
    && Number(source.width) > 0
    && Number(source.height) > 0
    && source.data
    && (source.data instanceof Uint8ClampedArray || ArrayBuffer.isView(source.data))
    && source.data.length >= Number(source.width) * Number(source.height) * 4,
  );
}

function sourceDimensions(source) {
  if (!source || typeof source !== 'object') return { width: 0, height: 0 };
  const width = Number(source.videoWidth || source.naturalWidth || source.width || 0);
  const height = Number(source.videoHeight || source.naturalHeight || source.height || 0);
  return {
    width: Number.isFinite(width) && width > 0 ? Math.floor(width) : 0,
    height: Number.isFinite(height) && height > 0 ? Math.floor(height) : 0,
  };
}

export function extractCanvasImageData(source, { maxDimension = 1280, doc = globalThis.document, Offscreen = globalThis.OffscreenCanvas } = {}) {
  if (isImageDataLike(source)) {
    return { data: source.data, width: Number(source.width), height: Number(source.height) };
  }
  const { width: naturalW, height: naturalH } = sourceDimensions(source);
  if (naturalW <= 0 || naturalH <= 0) return null;
  const longest = Math.max(naturalW, naturalH);
  const scale = maxDimension > 0 && longest > maxDimension ? maxDimension / longest : 1;
  const width = Math.max(1, Math.round(naturalW * scale));
  const height = Math.max(1, Math.round(naturalH * scale));
  let canvas = null;
  if (typeof doc?.createElement === 'function') {
    canvas = doc.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
  } else if (typeof Offscreen === 'function') {
    canvas = new Offscreen(width, height);
  }
  if (!canvas || typeof canvas.getContext !== 'function') return null;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx || typeof ctx.drawImage !== 'function' || typeof ctx.getImageData !== 'function') return null;
  ctx.drawImage(source, 0, 0, width, height);
  return ctx.getImageData(0, 0, width, height);
}

export async function decodeQrImageData(imageData, { loadDecoder = loadJsQr } = {}) {
  if (!isImageDataLike(imageData)) return { ok: false, reason: 'scan-failed' };
  if (typeof loadDecoder !== 'function') return { ok: false, reason: 'no-barcode-detector' };
  let decoder;
  try {
    decoder = await loadDecoder();
  } catch (error) {
    log.info(`qr decoder unavailable (${error && error.name})`);
    return { ok: false, reason: 'scan-failed' };
  }
  if (typeof decoder !== 'function') return { ok: false, reason: 'scan-failed' };
  try {
    const result = decoder(imageData.data, Number(imageData.width), Number(imageData.height), { inversionAttempts: 'attemptBoth' });
    if (result && typeof result.data === 'string' && result.data.length > 0) {
      return { ok: true, values: [result.data] };
    }
    return { ok: false, reason: 'no-code' };
  } catch (error) {
    log.info(`qr decode failed (${error && error.name})`);
    return { ok: false, reason: 'scan-failed' };
  }
}

async function loadImageElement(file, scope) {
  const ImageCtor = scope?.Image;
  const urlApi = scope?.URL;
  if (typeof ImageCtor !== 'function' || typeof urlApi?.createObjectURL !== 'function') {
    throw new Error('image loader unavailable');
  }
  const objectUrl = urlApi.createObjectURL(file);
  const image = new ImageCtor();
  try {
    await new Promise((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('image decode failed'));
      image.src = objectUrl;
    });
    return { source: image, cleanup: () => urlApi.revokeObjectURL?.(objectUrl) };
  } catch (error) {
    urlApi.revokeObjectURL?.(objectUrl);
    throw error;
  }
}

async function loadDecodedImage(file, scope) {
  if (typeof scope?.createImageBitmap === 'function') {
    const bitmap = await scope.createImageBitmap(file);
    return { source: bitmap, cleanup: () => bitmap?.close?.() };
  }
  return loadImageElement(file, scope);
}

export function createQrReader({ scope = globalThis, loadDecoder = loadJsQr, extractImageData = extractCanvasImageData } = {}) {
  let detector = null;
  let checkedDetectorCtor = null;
  let nativeQrSupported = false;

  async function detectNativeSupport() {
    const Detector = scope?.BarcodeDetector;
    if (typeof Detector !== 'function') return false;
    if (checkedDetectorCtor === Detector) return nativeQrSupported;
    checkedDetectorCtor = Detector;
    try {
      const formats = typeof Detector.getSupportedFormats === 'function' ? await Detector.getSupportedFormats() : [];
      nativeQrSupported = Array.isArray(formats) && formats.includes('qr_code');
    } catch (error) {
      log.info(`barcode formats unknown (${error && error.name})`);
      nativeQrSupported = false;
    }
    return nativeQrSupported;
  }

  async function support() {
    const native = await detectNativeSupport();
    const local = typeof loadDecoder === 'function';
    const available = native || local;
    return Object.freeze({
      available,
      reason: available ? null : 'no-barcode-detector',
      native,
      local,
    });
  }

  async function decodeWithNative(source) {
    detector ??= new scope.BarcodeDetector({ formats: ['qr_code'] });
    const codes = await detector.detect(source);
    const values = (Array.isArray(codes) ? codes : [])
      .map((code) => code?.rawValue)
      .filter((value) => typeof value === 'string' && value.length > 0);
    return values;
  }

  async function decodeSource(source, { multiPass = false } = {}) {
    if (!source) return { ok: false, reason: 'scan-failed' };
    const native = !isImageDataLike(source) && await detectNativeSupport();
    let nativeFailed = false;
    if (native) {
      try {
        const values = await decodeWithNative(source);
        if (values.length > 0) return { ok: true, values };
      } catch (error) {
        log.info(`native barcode scan failed (${error && error.name})`);
        nativeFailed = true;
      }
    }
    if (typeof loadDecoder === 'function') {
      let imageData;
      try {
        imageData = extractImageData(source, { maxDimension: 1280 });
      } catch (error) {
        log.info(`qr image extract failed (${error && error.name})`);
        return { ok: false, reason: 'scan-failed' };
      }
      if (!imageData) return { ok: false, reason: 'scan-failed' };
      const first = await decodeQrImageData(imageData, { loadDecoder });
      if (first.ok) return first;
      if (multiPass && !isImageDataLike(source)) {
        const dims = sourceDimensions(source);
        if (Math.max(dims.width, dims.height) > 1280) {
          try {
            const hiRes = extractImageData(source, { maxDimension: 2400 });
            if (hiRes) {
              const second = await decodeQrImageData(hiRes, { loadDecoder });
              if (second.ok) return second;
            }
          } catch (error) {
            log.info(`qr hi-res extract failed (${error && error.name})`);
          }
        }
      }
      return first;
    }
    if (native) return { ok: false, reason: nativeFailed ? 'scan-failed' : 'no-code' };
    return { ok: false, reason: 'no-barcode-detector' };
  }

  async function decodeFile(file) {
    if (!file || typeof file !== 'object') return { ok: false, reason: 'scan-failed' };
    let loaded;
    try {
      loaded = await loadDecodedImage(file, scope);
    } catch (error) {
      log.info(`code picture not decoded (${error && error.name})`);
      return { ok: false, reason: 'scan-failed' };
    }
    try {
      return await decodeSource(loaded.source, { multiPass: true });
    } finally {
      loaded.cleanup?.();
    }
  }

  return Object.freeze({
    support,
    decodeSource,
    decodeFile,
  });
}

export async function decodeImageFile(file, options = {}) {
  return createQrReader(options).decodeFile(file);
}
