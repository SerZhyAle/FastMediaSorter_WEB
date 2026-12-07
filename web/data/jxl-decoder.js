import { log } from './log.js';

// Native-first JPEG XL still-image decoder with vendored jxl-rs WASM fallback and optional
// OPFS decode-cache integration (F082, F083, MEDIA-VIEWER 1.2 rules 8.2-8.3).

const JXL_CONTAINER_SIG = [0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a];

let wasmReadyPromise = null;
let wasmModule = null;

export function isJxlName(name) {
  return /\.jxl$/iu.test(String(name || ''));
}

export function isJxlBytes(bytes) {
  if (!bytes || bytes.length < 2) return false;
  if (bytes[0] === 0xff && bytes[1] === 0x0a) return true;
  if (bytes.length < JXL_CONTAINER_SIG.length) return false;
  return JXL_CONTAINER_SIG.every((value, idx) => bytes[idx] === value);
}

async function defaultNativeDecode(bytes) {
  if (typeof globalThis.createImageBitmap !== 'function' || typeof globalThis.Blob !== 'function') {
    return null;
  }
  try {
    const blob = new Blob([bytes], { type: 'image/jxl' });
    const bitmap = await createImageBitmap(blob);
    if (bitmap && bitmap.width > 0 && bitmap.height > 0) {
      return bitmap;
    }
    bitmap?.close?.();
    return null;
  } catch (error) {
    log.info(`native JXL decode unavailable (${error && error.name})`);
    return null;
  }
}

async function defaultWasmDecode(bytes) {
  if (!wasmModule) {
    if (!wasmReadyPromise) {
      wasmReadyPromise = (async () => {
        const mod = await import('../vendor/jxl/jxl_wasm.js');
        const wasmUrl = new URL('../vendor/jxl/jxl_wasm_bg.wasm', import.meta.url);
        await mod.default({ module_or_path: wasmUrl });
        wasmModule = mod;
        return mod;
      })();
    }
    await wasmReadyPromise;
  }
  const info = wasmModule.get_jxl_info(bytes);
  const meta = {
    width: info.width,
    height: info.height,
    numFrames: info.num_frames,
    hasAlpha: info.has_alpha,
  };
  info.free();
  const pngBytes = wasmModule.decode_jxl_to_png(bytes);
  return { pngBytes, mime: 'image/png', ...meta };
}

export async function decodeJxlImage(bytes, {
  nativeDecode = defaultNativeDecode,
  wasmDecode = defaultWasmDecode,
  decodeCache = null,
  budgetMb = 0,
} = {}) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  if (!isJxlBytes(input)) {
    return { ok: false, reason: 'imageDecodeUnavailable' };
  }

  try {
    const nativeResult = await nativeDecode(input);
    if (nativeResult) {
      return { ok: true, mode: 'native', result: nativeResult };
    }
  } catch (error) {
    log.info(`native JXL attempt fell back to WASM (${error && error.name})`);
  }

  const cacheAllowed = Boolean(decodeCache && Number(budgetMb) > 0);
  let cacheKey = null;
  if (cacheAllowed) {
    try {
      cacheKey = await decodeCache.makeKey(input, 'jxl', 'still-v1');
      const cached = await decodeCache.get(cacheKey);
      if (cached && cached.bytes && cached.bytes.byteLength > 0) {
        const mime = cached.meta?.mime || 'image/png';
        const blob = typeof globalThis.Blob === 'function' ? new Blob([cached.bytes], { type: mime }) : null;
        return { ok: true, mode: 'cache', bytes: cached.bytes, mime, blob, meta: cached.meta };
      }
    } catch (error) {
      log.info(`JXL decode cache read missed (${error && error.name})`);
    }
  }

  try {
    const decoded = await wasmDecode(input);
    const pngBytes = decoded?.pngBytes instanceof Uint8Array
      ? decoded.pngBytes
      : decoded instanceof Uint8Array
        ? decoded
        : null;
    if (!pngBytes || pngBytes.byteLength === 0) {
      return { ok: false, reason: 'imageDecodeUnavailable' };
    }
    const mime = decoded?.mime || 'image/png';
    if (cacheAllowed && cacheKey) {
      await decodeCache.put(cacheKey, pngBytes, {
        mime,
        width: decoded?.width ?? null,
        height: decoded?.height ?? null,
      }).catch((error) => log.info(`JXL decode cache write skipped (${error && error.name})`));
    }
    const blob = typeof globalThis.Blob === 'function' ? new Blob([pngBytes], { type: mime }) : null;
    return {
      ok: true,
      mode: 'wasm',
      bytes: pngBytes,
      mime,
      blob,
      width: decoded?.width ?? null,
      height: decoded?.height ?? null,
    };
  } catch (error) {
    log.warn(`JXL WASM decode failed (${error && (error.name || error.message)})`);
    return { ok: false, reason: 'imageDecodeUnavailable' };
  }
}
