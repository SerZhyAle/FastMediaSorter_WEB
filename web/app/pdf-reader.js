import { saveBytes } from '../data/file-download.js';
import { readValue, writeValue } from '../data/local-store.js';
import { log } from '../data/log.js';

// PDF reader session (F084, MEDIA-VIEWER 1.2 rule 8.4): vendored PDF.js 6.5.438 display layer
// with document scripting disabled, password prompt support, thumbnails, text layer items,
// search, colour modes, internal/external links, last-page persistence, and JPG page export.

const LAST_PAGE_KEY = 'reader-pdf-last-page';
const MAX_LAST_PAGE_ENTRIES = 100;

export const PDF_COLOUR_MODES = Object.freeze(['normal', 'sepia', 'dark', 'inverted']);
export const PDF_SCROLL_MODES = Object.freeze(['single', 'continuous']);

let cachedPdfjs = null;

async function loadPdfjs() {
  if (cachedPdfjs) return cachedPdfjs;
  const mod = await import('../vendor/pdfjs/pdf.mjs');
  if (mod.GlobalWorkerOptions && !mod.GlobalWorkerOptions.workerSrc) {
    mod.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.mjs', import.meta.url).href;
  }
  cachedPdfjs = mod;
  return mod;
}

function docIdentity(fileName, fileSize) {
  return `${String(fileName || 'document.pdf')}:${Number(fileSize) || 0}`;
}

function loadSavedPage(store, id) {
  const map = store.readValue(LAST_PAGE_KEY, {});
  const entry = map && typeof map === 'object' ? map[id] : null;
  const page = Number(entry?.page ?? entry);
  return Number.isInteger(page) && page >= 1 ? page : 1;
}

function saveLastPage(store, id, page) {
  const prev = store.readValue(LAST_PAGE_KEY, {});
  const next = prev && typeof prev === 'object' ? { ...prev } : {};
  next[id] = { page, updatedAt: Date.now() };
  const keys = Object.keys(next);
  if (keys.length > MAX_LAST_PAGE_ENTRIES) {
    keys.sort((a, b) => (Number(next[a]?.updatedAt) || 0) - (Number(next[b]?.updatedAt) || 0));
    while (keys.length > MAX_LAST_PAGE_ENTRIES) {
      const oldest = keys.shift();
      delete next[oldest];
    }
  }
  store.writeValue(LAST_PAGE_KEY, next);
}

function isExternalHref(url) {
  return typeof url === 'string' && /^(https?:|mailto:)/iu.test(url.trim());
}

export async function createPdfReader({
  bytes,
  fileName = 'document.pdf',
  fileSize = null,
  pdfjsLib = null,
  store = { readValue, writeValue },
  saveFile = saveBytes,
} = {}) {
  const source = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  const size = fileSize ?? source.byteLength;
  const id = docIdentity(fileName, size);
  const lib = pdfjsLib ?? await loadPdfjs();

  let doc = null;
  let pageCount = 0;
  let currentPage = 1;
  let scrollMode = 'single';
  let colourMode = 'normal';
  let scale = 1.25;
  let needsPassword = false;
  let wrongPassword = false;
  let matches = [];
  let matchIndex = -1;
  const pageTextCache = new Map();
  let disposed = false;

  async function openWithPassword(password) {
    const dataCopy = new Uint8Array(source);
    const params = {
      data: dataCopy,
      enableScripting: false,
      isEvalSupported: false,
      disableAutoFetch: true,
    };
    if (typeof password === 'string') params.password = password;
    const task = lib.getDocument(params);
    try {
      const loaded = await task.promise;
      doc = loaded;
      pageCount = Math.max(1, Number(doc.numPages) || 1);
      const saved = loadSavedPage(store, id);
      currentPage = Math.min(pageCount, Math.max(1, saved));
      needsPassword = false;
      wrongPassword = false;
      return { status: 'ready', pageCount, currentPage };
    } catch (error) {
      if (error?.name === 'PasswordException') {
        const incorrectCode = lib.PasswordResponses?.INCORRECT_PASSWORD ?? 2;
        needsPassword = true;
        wrongPassword = error.code === incorrectCode || (typeof password === 'string' && password.length > 0);
        return { status: 'password', wrongPassword };
      }
      log.warn(`PDF open failed (${error && (error.name || error.message)})`);
      return { status: 'error', error: error?.message || 'PDF load error' };
    }
  }

  const initial = await openWithPassword(undefined);

  async function extractPageText(pageNum) {
    if (pageTextCache.has(pageNum)) return pageTextCache.get(pageNum);
    if (!doc) return { text: '', items: [] };
    const page = await doc.getPage(pageNum);
    const content = await page.getTextContent();
    const items = Array.isArray(content?.items) ? content.items : [];
    const text = items.map((item) => item?.str ?? '').join(' ').replace(/\s+/gu, ' ').trim();
    const entry = { text, items };
    pageTextCache.set(pageNum, entry);
    return entry;
  }

  async function resolvePageLinks(page, viewport) {
    if (typeof page.getAnnotations !== 'function') return [];
    const annotations = await page.getAnnotations();
    const links = [];
    for (const ann of annotations ?? []) {
      if (ann?.subtype !== 'Link') continue;
      let targetPage = null;
      if (ann.dest) {
        try {
          const dest = typeof ann.dest === 'string' ? await doc.getDestination(ann.dest) : ann.dest;
          if (Array.isArray(dest) && dest[0]) {
            const idx = await doc.getPageIndex(dest[0]);
            if (Number.isInteger(idx)) targetPage = idx + 1;
          }
        } catch (error) {
          log.info(`PDF destination skipped (${error && error.name})`);
        }
      }
      const externalUrl = isExternalHref(ann.url) ? ann.url.trim() : null;
      if (targetPage === null && !externalUrl) continue;
      let rect = null;
      if (Array.isArray(ann.rect) && ann.rect.length === 4 && typeof viewport?.convertToViewportRectangle === 'function') {
        const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(ann.rect);
        rect = {
          left: Math.min(x1, x2),
          top: Math.min(y1, y2),
          width: Math.abs(x2 - x1),
          height: Math.abs(y2 - y1),
        };
      }
      links.push({ targetPage, externalUrl, rect });
    }
    return links;
  }

  function setPage(pageNum) {
    if (!doc) return currentPage;
    const clamped = Math.min(pageCount, Math.max(1, Math.trunc(Number(pageNum) || 1)));
    currentPage = clamped;
    saveLastPage(store, id, clamped);
    return currentPage;
  }

  return {
    get status() {
      if (needsPassword) return 'password';
      return doc ? 'ready' : initial.status;
    },
    get wrongPassword() { return wrongPassword; },
    get pageCount() { return pageCount; },
    get currentPage() { return currentPage; },
    get scrollMode() { return scrollMode; },
    set scrollMode(next) {
      if (PDF_SCROLL_MODES.includes(next)) scrollMode = next;
    },
    get colourMode() { return colourMode; },
    set colourMode(next) {
      if (PDF_COLOUR_MODES.includes(next)) colourMode = next;
    },
    get scale() { return scale; },
    set scale(next) {
      const value = Number(next);
      if (Number.isFinite(value) && value >= 0.5 && value <= 4) scale = value;
    },
    get matches() { return matches; },
    get matchIndex() { return matchIndex; },

    async submitPassword(password) {
      return openWithPassword(String(password ?? ''));
    },

    goToPage(pageNum) {
      return setPage(pageNum);
    },

    nextPage() {
      return setPage(currentPage + 1);
    },

    prevPage() {
      return setPage(currentPage - 1);
    },

    async getPageText(pageNum = currentPage) {
      const { text } = await extractPageText(pageNum);
      return text;
    },

    async renderPage(pageNum, canvas, { renderScale = scale } = {}) {
      if (!doc || disposed || !canvas) return null;
      const page = await doc.getPage(pageNum);
      const viewport = page.getViewport({ scale: renderScale });
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      const context = canvas.getContext('2d');
      if (!context) return null;
      await page.render({ canvasContext: context, viewport }).promise;
      const { items } = await extractPageText(pageNum);
      const links = await resolvePageLinks(page, viewport);
      return {
        page: pageNum,
        width: canvas.width,
        height: canvas.height,
        viewport,
        textItems: items,
        links,
      };
    },

    async renderThumbnail(pageNum, canvas, { maxWidth = 120 } = {}) {
      if (!doc || disposed || !canvas) return null;
      const page = await doc.getPage(pageNum);
      const base = page.getViewport({ scale: 1 });
      const thumbScale = base.width > 0 ? Math.min(0.5, maxWidth / base.width) : 0.2;
      const viewport = page.getViewport({ scale: thumbScale });
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      const context = canvas.getContext('2d');
      if (!context) return null;
      await page.render({ canvasContext: context, viewport }).promise;
      return { page: pageNum, width: canvas.width, height: canvas.height };
    },

    async search(query) {
      const needle = String(query ?? '').trim().toLowerCase();
      matches = [];
      matchIndex = -1;
      if (!doc || !needle) return matches;
      for (let p = 1; p <= pageCount; p += 1) {
        const { text } = await extractPageText(p);
        const lower = text.toLowerCase();
        let from = 0;
        while (from < lower.length) {
          const hit = lower.indexOf(needle, from);
          if (hit < 0) break;
          const start = Math.max(0, hit - 24);
          const end = Math.min(text.length, hit + needle.length + 24);
          matches.push({ page: p, offset: hit, snippet: text.slice(start, end) });
          from = hit + Math.max(1, needle.length);
        }
      }
      if (matches.length > 0) {
        matchIndex = 0;
        setPage(matches[0].page);
      }
      return matches;
    },

    nextMatch() {
      if (matches.length === 0) return null;
      matchIndex = (matchIndex + 1) % matches.length;
      const hit = matches[matchIndex];
      setPage(hit.page);
      return hit;
    },

    prevMatch() {
      if (matches.length === 0) return null;
      matchIndex = (matchIndex - 1 + matches.length) % matches.length;
      const hit = matches[matchIndex];
      setPage(hit.page);
      return hit;
    },

    async exportPageAsJpg(canvas, pageNum = currentPage) {
      if (!canvas || typeof canvas.toBlob !== 'function') {
        return { ok: false, reason: 'unavailable' };
      }
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
      if (!blob) return { ok: false, reason: 'encode-failed' };
      const jpgBytes = new Uint8Array(await blob.arrayBuffer());
      const dot = String(fileName).lastIndexOf('.');
      const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
      const outName = `${stem}-page-${pageNum}.jpg`;
      saveFile(outName, jpgBytes, 'image/jpeg');
      return { ok: true, fileName: outName, bytes: jpgBytes };
    },

    async dispose() {
      disposed = true;
      pageTextCache.clear();
      if (doc && typeof doc.destroy === 'function') {
        try {
          await doc.destroy();
        } catch (error) {
          log.info(`PDF dispose finished (${error && error.name})`);
        }
      }
      doc = null;
    },
  };
}
