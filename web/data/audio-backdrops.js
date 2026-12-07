// OPFS store (with in-memory fallback) for downloadable and local looping video backdrops
// used by the audio screen (matrix row 158, F158).

import { log } from './log.js';

const opfsDirName = 'fms-web-audio-backdrops';

export function createBackdropStore({ storage = globalThis.navigator?.storage } = {}) {
  const memory = new Map();
  let dirPromise = null;

  async function getDir() {
    if (!storage || typeof storage.getDirectory !== 'function') return null;
    if (!dirPromise) {
      dirPromise = storage.getDirectory()
        .then((root) => root.getDirectoryHandle(opfsDirName, { create: true }))
        .catch((error) => {
          log.info(`OPFS backdrop dir unavailable, using memory (${error && error.name})`);
          return null;
        });
    }
    return dirPromise;
  }

  return {
    async list() {
      const dir = await getDir();
      if (!dir) return [...memory.values()].map(({ id, name, size }) => ({ id, name, size }));
      const items = [];
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind !== 'file') continue;
        const file = await handle.getFile();
        items.push({ id: name, name, size: file.size });
      }
      return items.sort((a, b) => a.name.localeCompare(b.name));
    },

    async saveFile(file) {
      if (!file || !file.name) throw new Error('Invalid backdrop file');
      const safeName = file.name.replace(/[^a-zA-Z0-9._-]/gu, '_');
      const dir = await getDir();
      if (!dir) {
        memory.set(safeName, { id: safeName, name: safeName, size: file.size, blob: file });
        return { id: safeName, name: safeName, size: file.size };
      }
      const handle = await dir.getFileHandle(safeName, { create: true });
      const writable = await handle.createWritable();
      await writable.write(file);
      await writable.close();
      return { id: safeName, name: safeName, size: file.size };
    },

    async saveFromUrl(rawUrl, { fetchImpl = globalThis.fetch, allowOnline = false } = {}) {
      if (!allowOnline) return { ok: false, reason: 'opt-in-required' };
      let parsed;
      try {
        parsed = new URL(String(rawUrl || '').trim());
      } catch {
        return { ok: false, reason: 'invalid-url' };
      }
      if (parsed.protocol !== 'https:') return { ok: false, reason: 'https-required' };
      if (typeof fetchImpl !== 'function') return { ok: false, reason: 'fetch-unavailable' };
      try {
        const res = await fetchImpl(parsed.href);
        if (!res.ok) return { ok: false, reason: 'fetch-failed' };
        const blob = await res.blob();
        const leaf = parsed.pathname.split('/').pop() || 'backdrop.mp4';
        const name = /\.(?:mp4|webm|mov)$/iu.test(leaf) ? leaf : `${leaf}.mp4`;
        const file = new File([blob], name, { type: blob.type || 'video/mp4' });
        const saved = await this.saveFile(file);
        return { ok: true, item: saved };
      } catch (error) {
        log.info(`backdrop download failed (${error && error.name})`);
        return { ok: false, reason: 'fetch-failed' };
      }
    },

    async getObjectUrl(id) {
      if (!id) return null;
      const dir = await getDir();
      if (!dir) {
        const entry = memory.get(id);
        return entry ? URL.createObjectURL(entry.blob) : null;
      }
      try {
        const handle = await dir.getFileHandle(id);
        const file = await handle.getFile();
        return URL.createObjectURL(file);
      } catch (error) {
        log.info(`backdrop missing (${error && error.name})`);
        return null;
      }
    },

    async remove(id) {
      if (!id) return;
      const dir = await getDir();
      if (!dir) {
        memory.delete(id);
        return;
      }
      try {
        await dir.removeEntry(id);
      } catch (error) {
        log.info(`backdrop delete skipped (${error && error.name})`);
      }
    },
  };
}
