import { log } from './log.js';

const databaseName = 'fms-web-slideshow-music';
let opening;

function database() {
  if (!globalThis.indexedDB) return Promise.resolve(null);
  opening ??= new Promise((resolve) => {
    let settled = false;
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('selection');
    request.onsuccess = () => { if (settled) request.result.close(); else { settled = true; resolve(request.result); } };
    request.onerror = () => { log.warn('music folder storage is unavailable'); settled = true; resolve(null); };
    request.onblocked = () => { log.warn('music folder storage is blocked'); settled = true; resolve(null); };
  });
  return opening;
}

async function operation(mode, action) {
  try {
    const db = await database();
    if (!db) return null;
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction('selection', mode);
      const request = action(transaction.objectStore('selection'));
      transaction.oncomplete = () => resolve(mode === 'readonly' ? request.result ?? null : true);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } catch (error) {
    log.warn(`music folder storage failed (${error && error.name})`);
    return null;
  }
}

export const loadMusicFolder = () => operation('readonly', (store) => store.get('folder'));
export const saveMusicFolder = (handle) => operation('readwrite', (store) => handle ? store.put(handle, 'folder') : store.delete('folder'));
