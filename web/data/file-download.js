// Hands bytes to the browser as a download into the person's own downloads folder, or saves
// directly when the File System Access save picker is available. Nothing leaves this device.

const revokeAfterMs = 30000;

export function saveBytes(filename, bytes, type = 'application/octet-stream') {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  // The download starts after the click returns; revoking at once cancels it in some engines.
  setTimeout(() => URL.revokeObjectURL(url), revokeAfterMs);
}

export function canUseSavePicker(win = globalThis.window) {
  return typeof win?.showSaveFilePicker === 'function';
}

export async function saveTextWithPicker(filename, text, { mime = 'application/json', win = globalThis.window } = {}) {
  if (canUseSavePicker(win)) {
    try {
      const handle = await win.showSaveFilePicker({
        suggestedName: filename,
        types: [{ description: 'JSON', accept: { [mime]: ['.json'] } }],
      });
      const writable = await handle.createWritable();
      await writable.write(text);
      await writable.close();
      return { ok: true, mode: 'picker', name: handle.name || filename };
    } catch (error) {
      if (error && error.name === 'AbortError') return { ok: false, cancelled: true };
      return { ok: false, cancelled: false, error: error?.name || 'Error' };
    }
  }
  const bytes = new TextEncoder().encode(text);
  saveBytes(filename, bytes, mime);
  return { ok: true, mode: 'download', name: filename };
}
