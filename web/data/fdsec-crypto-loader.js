import { chacha20, xchacha20poly1305 } from '../vendor/fdsec-crypto/chacha.js';
import { log } from './log.js';

// Loads vendored FDSEC primitives across classic Workers (importScripts), browser DOM (<script>),
// and Node.js tests (createRequire). Zero remote loads, zero eval.

let loadingPromise = null;

function loadScriptOnce(src) {
  return new Promise((resolve, reject) => {
    const existing = [...document.querySelectorAll('script[data-fdsec-vendor]')].find((node) => node.src === src);
    if (existing) {
      if (existing.dataset.loaded === '1') {
        resolve();
        return;
      }
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error(`failed to load ${src}`)), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = src;
    script.async = false;
    script.dataset.fdsecVendor = '1';
    script.addEventListener('load', () => {
      script.dataset.loaded = '1';
      resolve();
    }, { once: true });
    script.addEventListener('error', () => reject(new Error(`failed to load ${src}`)), { once: true });
    document.head.append(script);
  });
}

async function ensureHashWasm() {
  if (globalThis.hashwasm?.argon2id && globalThis.hashwasm?.blake2b && globalThis.hashwasm?.createBLAKE2b) {
    return globalThis.hashwasm;
  }
  if (typeof document !== 'undefined' && document.head) {
    const argonUrl = new URL('../vendor/fdsec-crypto/argon2.umd.min.js', import.meta.url).href;
    const blakeUrl = new URL('../vendor/fdsec-crypto/blake2b.umd.min.js', import.meta.url).href;
    await loadScriptOnce(argonUrl);
    await loadScriptOnce(blakeUrl);
    if (globalThis.hashwasm?.argon2id && globalThis.hashwasm?.blake2b && globalThis.hashwasm?.createBLAKE2b) {
      return globalThis.hashwasm;
    }
    throw new Error('vendored hashwasm did not register in browser');
  }
  if (typeof process !== 'undefined' && process.versions?.node) {
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    const argonMod = require('../vendor/fdsec-crypto/argon2.umd.min.js');
    const blakeMod = require('../vendor/fdsec-crypto/blake2b.umd.min.js');
    return {
      argon2id: argonMod.argon2id,
      blake2b: blakeMod.blake2b,
      createBLAKE2b: blakeMod.createBLAKE2b,
    };
  }
  throw new Error('hashwasm runtime is unavailable');
}

export async function loadFdSecPrimitives() {
  if (!loadingPromise) {
    loadingPromise = ensureHashWasm().catch((error) => {
      loadingPromise = null;
      log.warn(`fdsec crypto primitives failed to load (${error && error.name})`);
      throw error;
    });
  }
  const hw = await loadingPromise;
  return {
    argon2id: hw.argon2id,
    blake2b: hw.blake2b,
    createBLAKE2b: hw.createBLAKE2b,
    chacha20,
    xchacha20poly1305,
  };
}
