// Operation-scoped Web Worker for FDSEC suite-1 Argon2id + XChaCha20-Poly1305.
// Terminating the worker aborts immediately and frees the 64 MiB Argon2id WASM heap.

/* global importScripts */

importScripts('../vendor/fdsec-crypto/argon2.umd.min.js', '../vendor/fdsec-crypto/blake2b.umd.min.js');

const codecPromise = import('./fdsec-codec.js');

globalThis.addEventListener('message', async (event) => {
  const { id, action, payload } = event.data || {};
  try {
    const codec = await codecPromise;
    if (action === 'open') {
      const result = await codec.openContainer(payload.bytes, payload.credential, {
        maxPlaintextBytes: payload.maxPlaintextBytes,
      });
      const transfer = result.bytes instanceof Uint8Array ? [result.bytes.buffer] : [];
      globalThis.postMessage({ id, ok: true, result }, transfer);
      return;
    }
    if (action === 'pack') {
      const result = await codec.packContainer({
        name: payload.name,
        bytes: payload.bytes,
        credential: payload.credential,
        lastModifiedMs: payload.lastModifiedMs,
        randomNameless: payload.randomNameless,
      });
      const transfer = result.bytes instanceof Uint8Array ? [result.bytes.buffer] : [];
      globalThis.postMessage({ id, ok: true, result }, transfer);
      return;
    }
    globalThis.postMessage({ id, ok: false, error: 'unknown-action' });
  } catch (error) {
    globalThis.postMessage({ id, ok: false, error: error?.name || 'WorkerError' });
  }
});
