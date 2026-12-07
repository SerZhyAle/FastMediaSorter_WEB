import { log } from './log.js';

// Where a received clipboard value is written while it arrives (WEB-BINDING clipboard 1, normative
// resolution 7): a temporary file in the Origin Private File System, so a large value never sits in the
// page's memory, or memory parts where the engine has no writable file there. Nothing is placed until the
// caller finished the checks of item BY; a failed check aborts the writable and deletes the file.

const folderName = 'fms-web-clipboard';

function storageOf(nav) {
  return nav?.storage ?? null;
}

// Free bytes of this origin's quota, or null where the browser does not say. The estimate is the
// browser's own and may be rounded.
export async function freeStorage(nav = globalThis.navigator) {
  const storage = storageOf(nav);
  if (typeof storage?.estimate !== 'function') return null;
  try {
    const { quota, usage } = await storage.estimate();
    if (!Number.isFinite(quota) || !Number.isFinite(usage)) return null;
    return Math.max(0, quota - usage);
  } catch (error) {
    log.info(`storage estimate is not available (${error && error.name})`);
    return null;
  }
}

export function createMemorySink() {
  let parts = [];
  return {
    kind: 'memory',
    async write(bytes) {
      parts.push(bytes);
    },
    async finish(type) {
      const blob = new Blob(parts, { type });
      parts = [];
      return blob;
    },
    async abort() {
      parts = [];
    },
    async discard() {
      parts = [];
    },
  };
}

async function folder(nav) {
  const storage = storageOf(nav);
  if (typeof storage?.getDirectory !== 'function') return null;
  try {
    const root = await storage.getDirectory();
    return await root.getDirectoryHandle(folderName, { create: true });
  } catch (error) {
    log.info(`private file system is not available (${error && error.name})`);
    return null;
  }
}

async function removeQuietly(directory, name) {
  try {
    await directory.removeEntry(name);
  } catch (error) {
    log.info(`temporary clipboard file was not removed (${error && error.name})`);
  }
}

// A sink for a value that may be large: a temporary private file, else memory.
export async function createFileSink(nav = globalThis.navigator) {
  const directory = await folder(nav);
  if (!directory) return createMemorySink();
  const name = `value-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  let handle;
  let writable;
  try {
    handle = await directory.getFileHandle(name, { create: true });
    if (typeof handle.createWritable !== 'function') {
      await removeQuietly(directory, name);
      return createMemorySink();
    }
    writable = await handle.createWritable();
  } catch (error) {
    log.info(`temporary clipboard file could not be opened (${error && error.name})`);
    await removeQuietly(directory, name);
    return createMemorySink();
  }
  return {
    kind: 'file',
    async write(bytes) {
      await writable.write(bytes);
    },
    // The finished file, backed by the disk; `type` is applied to the Blob handed out.
    async finish(type) {
      await writable.close();
      const file = await handle.getFile();
      return type && file.type !== type ? new Blob([file], { type }) : file;
    },
    async abort() {
      try {
        await writable.abort();
      } catch (error) {
        log.info(`temporary clipboard file was already closed (${error && error.name})`);
      }
      await removeQuietly(directory, name);
    },
    async discard() {
      await removeQuietly(directory, name);
    },
  };
}

// Temporary files a previous page left (a closed tab mid-transfer, a saved value the page no longer shows).
export async function clearClipboardFiles(nav = globalThis.navigator) {
  const storage = storageOf(nav);
  if (typeof storage?.getDirectory !== 'function') return;
  try {
    const root = await storage.getDirectory();
    await root.removeEntry(folderName, { recursive: true });
  } catch (error) {
    if (error && error.name === 'NotFoundError') return;
    log.info(`temporary clipboard files were not cleared (${error && error.name})`);
  }
}
