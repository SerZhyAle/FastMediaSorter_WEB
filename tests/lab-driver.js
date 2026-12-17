// App-frame driver for the UI/UX test lab (FMSWEB-0128).
// Drives FastMediaSorter for Web through the same DOM events a person uses (clicks, keydown,
// DataTransfer drops, localStorage seeding), with zero imports of app internals.

const STORAGE_KEYS = Object.freeze([
  'fms-web.preferences',
  'fms-web.local-view',
  'fms-web.local-settings',
  'fms-web.slideshow-interval',
  'fms-web.last-screen',
]);

let bootCounter = 0;

export function createLabDriver({ frame, onLog = () => {} }) {
  let currentWin = null;
  let currentDoc = null;

  function log(message) {
    onLog(message);
  }

  function seedStorage({
    theme = 'light',
    mode = 'list',
    kinds = ['image', 'video', 'audio', 'other'],
    sortKey = 'name',
    descending = false,
    localSettings = null,
  } = {}) {
    clearStorage();
    localStorage.setItem('fms-web.preferences', JSON.stringify({
      language: 'en',
      theme,
      inputProfile: 'pointer',
      size: 1,
    }));
    localStorage.setItem('fms-web.local-view', JSON.stringify({
      mode,
      sortKey,
      descending,
      kinds,
    }));
    if (localSettings && typeof localSettings === 'object') {
      localStorage.setItem('fms-web.local-settings', JSON.stringify(localSettings));
    }
  }

  function clearStorage() {
    for (const key of STORAGE_KEYS) localStorage.removeItem(key);
  }

  async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 20, label = 'condition' } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      const value = predicate();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    throw new Error(`Timed out after ${timeoutMs} ms waiting for ${label}`);
  }

  async function boot({
    width = 1200,
    height = 760,
    theme = 'light',
    mode = 'list',
    kinds = ['image', 'video', 'audio', 'other'],
    sortKey = 'name',
    descending = false,
    route = '#/local',
    localSettings = null,
  } = {}) {
    seedStorage({ theme, mode, kinds, sortKey, descending, localSettings });
    frame.style.inlineSize = `${width}px`;
    frame.style.blockSize = `${height}px`;
    bootCounter += 1;
    const url = `../web/index.html?lab=${bootCounter}${route}`;
    log(`boot ${width}x${height} theme=${theme} mode=${mode} -> ${route}`);
    const win = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out loading frame ${url}`)), 6000);
      frame.addEventListener('load', () => {
        clearTimeout(timer);
        resolve(frame.contentWindow);
      }, { once: true });
      frame.src = url;
    });
    currentWin = win;
    currentDoc = win.document;
    await waitFor(() => currentDoc.querySelector('.local'), { label: '.local surface' });
    return { win: currentWin, doc: currentDoc };
  }

  function requireFrame() {
    if (!currentWin || !currentDoc) throw new Error('Lab frame is not booted');
    return { win: currentWin, doc: currentDoc };
  }

  async function dropFiles(files) {
    const { win, doc } = requireFrame();
    const target = doc.querySelector('.local');
    if (!target) throw new Error('Cannot drop files: .local container not found');
    const transfer = new win.DataTransfer();
    for (const file of files) {
      const buf = await file.arrayBuffer();
      transfer.items.add(new win.File([buf], file.name, { type: file.type, lastModified: file.lastModified }));
    }
    log(`drop ${files.length} fixture files`);
    target.dispatchEvent(new win.DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
    await waitFor(() => doc.querySelectorAll('.local-item').length > 0, { label: 'dropped .local-item rows' });
    return [...doc.querySelectorAll('.local-item .item-name')].map((node) => node.textContent);
  }

  function click(selector) {
    const { doc } = requireFrame();
    const node = doc.querySelector(selector);
    if (!node) throw new Error(`Element not found for click: ${selector}`);
    log(`click ${selector}`);
    node.click();
    return node;
  }

  function pressKey(key, extra = {}, targetNode = null) {
    const { win, doc } = requireFrame();
    const target = targetNode ?? doc.body;
    const event = new win.KeyboardEvent('keydown', {
      key,
      code: extra.code ?? '',
      shiftKey: Boolean(extra.shiftKey),
      ctrlKey: Boolean(extra.ctrlKey),
      altKey: Boolean(extra.altKey),
      metaKey: Boolean(extra.metaKey),
      bubbles: true,
      cancelable: true,
    });
    log(`key ${extra.shiftKey ? 'Shift+' : ''}${extra.ctrlKey ? 'Ctrl+' : ''}${key}`);
    target.dispatchEvent(event);
    return event;
  }

  async function openItemByName(name) {
    const { doc } = requireFrame();
    const items = [...doc.querySelectorAll('.local-item[data-index]')];
    const match = items.find((item) => item.querySelector('.item-name')?.textContent === name);
    if (!match) throw new Error(`Item not found in list: ${name}`);
    log(`open item ${name}`);
    match.click();
    await waitFor(
      () => {
        const viewer = doc.querySelector('.local-viewer');
        return viewer && !viewer.hidden && doc.querySelector('.viewer-name')?.textContent === name;
      },
      { label: `viewer showing ${name}` },
    );
    return doc.querySelector('.local-viewer');
  }

  function probeState() {
    const { win, doc } = requireFrame();
    const viewer = doc.querySelector('.local-viewer');
    const image = doc.querySelector('.viewer-image');
    const list = doc.querySelector('.local-list');
    const overlay = doc.querySelector('.viewer-overlay');
    return {
      theme: doc.documentElement.dataset.theme || '',
      innerWidth: win.innerWidth,
      listMode: list?.classList.contains('is-grid') ? 'grid' : list?.classList.contains('is-list') ? 'list' : '',
      itemNames: [...doc.querySelectorAll('.local-item .item-name')].map((n) => n.textContent),
      viewerOpen: Boolean(viewer && !viewer.hidden),
      viewerName: doc.querySelector('.viewer-name')?.textContent || '',
      position: doc.querySelector('.viewer-position')?.textContent || '',
      imageTransform: image?.style.transform || '',
      stereoCropActive: Boolean(image?.classList.contains('is-stereo-crop')),
      overlayVisible: Boolean(overlay && !overlay.hidden),
      infoDialogOpen: Boolean(doc.querySelector('#viewer-info-dialog')),
      slideshowStatus: doc.querySelector('.slideshow-status')?.textContent || '',
      readerTextPresent: Boolean(doc.querySelector('.reader-text-lines')),
      readerMarkdownPresent: Boolean(doc.querySelector('.reader-markdown-body')),
      binaryConfirmOpen: Boolean(doc.querySelector('.reader-binary-confirm')),
      playerPresent: Boolean(doc.querySelector('.player-surface')),
    };
  }

  return {
    seedStorage,
    clearStorage,
    boot,
    waitFor,
    dropFiles,
    click,
    pressKey,
    openItemByName,
    probeState,
    get window() { return currentWin; },
    get document() { return currentDoc; },
  };
}
