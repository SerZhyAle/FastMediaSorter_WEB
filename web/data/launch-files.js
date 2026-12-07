import { log } from './log.js';

// Registers the PWA LaunchQueue consumer (matrix row 54, F054) when the browser provides
// window.launchQueue. Resolves launched file handles into File objects and forwards them once.

export function registerFileLaunchConsumer(onFiles, win = globalThis.window) {
  const queue = win?.launchQueue;
  if (!queue || typeof queue.setConsumer !== 'function') return false;
  queue.setConsumer(async (launchParams) => {
    const handles = [...(launchParams?.files ?? [])];
    if (handles.length === 0) return;
    const files = [];
    for (const handle of handles) {
      if (!handle || typeof handle.getFile !== 'function') continue;
      try {
        files.push(await handle.getFile());
      } catch (error) {
        log.warn(`launched file could not be read (${error && error.name})`);
      }
    }
    if (files.length > 0) onFiles({ files, handles });
  });
  return true;
}
