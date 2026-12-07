import { log } from './log.js';

// The vendored SSH and SFTP client of FMSWEB-0018: vendor/sftp-wasm/wasm_exec.js plus
// vendor/sftp-wasm/sftp.wasm, loaded once on the first folder open of a session. The bridge is a
// byte pump only: the page feeds tunnel bytes in (`feed`) and drains the bytes SSH wants out
// (`takeOutgoing`); nothing here knows the exchange envelope. The failure classes are
// SHARE-SESSION O2's four reactions, and `args` for a request the client itself refuses.
//
// Never logged: any answer of the keyboard-interactive challenge (the PIN of a protected root,
// SHARE-SESSION 1.2) - it exists inside the wasm config string, which this module discards.

const scriptUrl = 'vendor/sftp-wasm/wasm_exec.js';
const wasmUrl = 'vendor/sftp-wasm/sftp.wasm';

export const SftpFailure = Object.freeze({
  TRANSPORT: 'transport',
  HOSTKEY: 'hostkey',
  AUTH: 'auth',
  SFTP: 'sftp',
  ARGS: 'args',
});

let bridge = null;
let loading = null;

export function hasWasmSupport(env = globalThis) {
  return typeof env?.WebAssembly?.instantiate === 'function';
}

// wasm_exec.js is a classic script (not a module), so it is added as a script element once; the
// stack decision of no build step keeps it vendored, never fetched from a CDN.
function loadBridge() {
  if (bridge) return Promise.resolve(bridge);
  loading ??= new Promise((resolve, reject) => {
    const fail = (error) => {
      loading = null;
      reject(error);
    };
    const script = document.createElement('script');
    script.src = scriptUrl;
    script.onload = async () => {
      try {
        const Go = globalThis.Go;
        if (typeof Go !== 'function') throw new Error('wasm_exec did not define Go');
        const go = new Go();
        const response = await fetch(wasmUrl);
        if (!response.ok) throw new Error(`sftp.wasm answered ${response.status}`);
        const contentType = response.headers?.get('content-type') ?? '';
        const { instance } = typeof WebAssembly.instantiateStreaming === 'function' && contentType.includes('application/wasm')
          ? await WebAssembly.instantiateStreaming(response, go.importObject)
          : await WebAssembly.instantiate(await response.arrayBuffer(), go.importObject);
        go.run(instance);
        if (!globalThis.fmsSftp) throw new Error('the wasm bridge did not register');
        bridge = globalThis.fmsSftp;
        resolve(bridge);
      } catch (error) {
        log.warn(`sftp client could not be loaded (${error && error.message})`);
        fail(error);
      }
    };
    script.onerror = () => {
      log.warn('sftp client script did not load');
      fail(new Error('wasm_exec did not load'));
    };
    document.head.append(script);
  });
  return loading;
}

async function parse(promise) {
  try {
    const value = await promise;
    return typeof value === 'string' ? JSON.parse(value) : value;
  } catch (error) {
    return { ok: false, code: SftpFailure.ARGS, message: String(error?.message ?? error) };
  }
}

// createSftpClient({ load }) - `load` resolves the wasm bridge; a test stands in for it.
export function createSftpClient({ load = loadBridge } = {}) {
  let ready = null;

  function bridgeOf() {
    ready ??= Promise.resolve().then(load);
    return ready;
  }

  return Object.freeze({
    // The one SSH session: { ok, code?, message? } (SHARE-SESSION O2 classes).
    async open(config) {
      return parse(bridgeOf().then((b) => b.open(JSON.stringify(config))));
    },

    // Tunnel bytes towards SSH; the socket's end.
    async feed(bytes) {
      try {
        (await bridgeOf()).feed(bytes);
      } catch {
        // The bridge is gone; the session's own errors carry the word.
      }
    },

    async transportClosed() {
      try {
        (await bridgeOf()).transportClosed();
      } catch {
        // Nothing left to end.
      }
    },

    // The bytes SSH wants written to the tunnel, or null while none waits.
    async takeOutgoing(max = 262144) {
      try {
        return (await bridgeOf()).takeOutgoing(max);
      } catch {
        return null;
      }
    },

    async list(path) {
      return parse(bridgeOf().then((b) => b.list(path)));
    },
    async openRead(path) {
      return parse(bridgeOf().then((b) => b.openRead(path)));
    },
    async readChunk(handle, offset, length) {
      try {
        const value = await (await bridgeOf()).readChunk(handle, offset, length);
        if (value instanceof Uint8Array) return { ok: true, bytes: value };
        if (ArrayBuffer.isView(value)) return { ok: true, bytes: new Uint8Array(value.buffer, value.byteOffset, value.byteLength) };
        if (typeof value === 'string') return JSON.parse(value);
        if (value && typeof value === 'object') return value;
        return { ok: false, code: SftpFailure.ARGS, message: 'unexpected chunk result' };
      } catch (error) {
        return { ok: false, code: SftpFailure.ARGS, message: String(error?.message ?? error) };
      }
    },
    async openWrite(path) {
      return parse(bridgeOf().then((b) => b.openWrite(path)));
    },
    async writeChunk(handle, offset, bytes) {
      return parse(bridgeOf().then((b) => b.writeChunk(handle, offset, bytes)));
    },
    async closeHandle(handle) {
      return parse(bridgeOf().then((b) => b.closeHandle(handle)));
    },
    async rename(from, to) {
      return parse(bridgeOf().then((b) => b.rename(from, to)));
    },
    async mkdir(path) {
      return parse(bridgeOf().then((b) => b.mkdir(path)));
    },
    async remove(path) {
      return parse(bridgeOf().then((b) => b.remove(path)));
    },
    async removeDir(path) {
      return parse(bridgeOf().then((b) => b.removeDir(path)));
    },
    async close() {
      try {
        return await parse(bridgeOf().then((b) => b.close()));
      } catch {
        return { ok: true };
      }
    },
  });
}
