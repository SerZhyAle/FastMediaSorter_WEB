import { readValue, writeValue } from '../data/local-store.js';
import { log } from '../data/log.js';

// EPUB reader session (F085, MEDIA-VIEWER 1.2 rule 8.5): vendored fflate 0.8.3 ZIP reading,
// spine and TOC chapter map, font/size/theme/spacing/margin options, cross-chapter search,
// sanitized chapter XHTML, and rasterization onto a canvas for F110 translation overlay.

const LAST_CHAPTER_KEY = 'reader-epub-last-chapter';
const MAX_ENTRIES = 2000;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;

export const EPUB_FONTS = Object.freeze(['serif', 'sans', 'mono']);
export const EPUB_THEMES = Object.freeze(['light', 'sepia', 'dark']);

const THEME_PALETTE = Object.freeze({
  light: Object.freeze({
    // fixed-colour: EPUB light theme paper surface for chapter rasterization.
    bg: '#ffffff',
    // fixed-colour: EPUB light theme ink for chapter rasterization.
    fg: '#17202c',
  }),
  sepia: Object.freeze({
    // fixed-colour: EPUB sepia theme paper surface for chapter rasterization.
    bg: '#f5ecd9',
    // fixed-colour: EPUB sepia theme ink for chapter rasterization.
    fg: '#3b2b1a',
  }),
  dark: Object.freeze({
    // fixed-colour: EPUB dark theme paper surface for chapter rasterization.
    bg: '#141a22',
    // fixed-colour: EPUB dark theme ink for chapter rasterization.
    fg: '#f3f6fa',
  }),
});

let cachedUnzip = null;

async function loadUnzip() {
  if (cachedUnzip) return cachedUnzip;
  const mod = await import('../vendor/fflate/browser.js');
  cachedUnzip = mod.unzipSync;
  return cachedUnzip;
}

function decodeXmlEntities(text) {
  return String(text || '')
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&#(\d+);/gu, (_, num) => String.fromCodePoint(Number(num)))
    .replace(/&#x([0-9a-fA-F]+);/gu, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&amp;/gu, '&');
}

function parseAttributes(attrText) {
  const attrs = {};
  const regex = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;
  let match;
  while ((match = regex.exec(attrText)) !== null) {
    attrs[match[1]] = decodeXmlEntities(match[2] ?? match[3] ?? '');
  }
  return attrs;
}

function normalizeZipPath(baseDir, relPath) {
  const clean = decodeURIComponent(String(relPath || '').split('#')[0].split('?')[0]);
  const combined = clean.startsWith('/') ? clean.slice(1) : (baseDir ? `${baseDir}/${clean}` : clean);
  const stack = [];
  for (const part of combined.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') stack.pop();
    else stack.push(part);
  }
  return stack.join('/');
}

function dirOf(path) {
  const slash = String(path || '').lastIndexOf('/');
  return slash >= 0 ? path.slice(0, slash) : '';
}

function findEntryCaseInsensitive(files, path) {
  if (files[path]) return { path, bytes: files[path] };
  const lower = path.toLowerCase();
  for (const key of Object.keys(files)) {
    if (key.toLowerCase() === lower) return { path: key, bytes: files[key] };
  }
  return null;
}

export function extractPlainTextFromHtml(html) {
  return decodeXmlEntities(
    String(html || '')
      .replace(/<script[\s\S]*?<\/script>/giu, ' ')
      .replace(/<style[\s\S]*?<\/style>/giu, ' ')
      .replace(/<\/(p|div|h[1-6]|li|blockquote|tr|section|article|br)\s*>/giu, '\n')
      .replace(/<br\s*\/?>/giu, '\n')
      .replace(/<[^>]+>/gu, ' '),
  )
    .replace(/[ \t]+/gu, ' ')
    .replace(/\n[ \t]+/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

export function sanitizeEpubHtml(html, { resolveImage = null } = {}) {
  let body = String(html || '');
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/iu.exec(body);
  if (bodyMatch) body = bodyMatch[1];
  body = body
    .replace(/<(script|iframe|object|embed|form|style|link|meta|base)\b[\s\S]*?<\/\1>/giu, '')
    .replace(/<(script|iframe|object|embed|meta|link|base)\b[^>]*\/?>/giu, '')
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu, '')
    .replace(/\s+(href|src)\s*=\s*(?:"\s*(?:javascript|vbscript|data:text\/html)[^"]*"|'\s*(?:javascript|vbscript|data:text\/html)[^']*')/giu, '');

  body = body.replace(/<img\b([^>]*)>/giu, (full, attrsText) => {
    const attrs = parseAttributes(attrsText);
    const src = attrs.src || '';
    if (/^(https?:)?\/\//iu.test(src)) return '';
    const resolved = typeof resolveImage === 'function' ? resolveImage(src) : src;
    if (!resolved) return '';
    const alt = String(attrs.alt || '').replace(/"/gu, '&quot;');
    return `<img src="${resolved}" alt="${alt}">`;
  });

  return body;
}

function parseOpf(opfXml, opfDir) {
  const titleMatch = /<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/iu.exec(opfXml);
  const title = titleMatch ? decodeXmlEntities(titleMatch[1].replace(/<[^>]+>/gu, '').trim()) : '';

  const manifest = new Map();
  let navHref = null;
  const itemRegex = /<item\b([^>]*?)\/?>/giu;
  let itemMatch;
  while ((itemMatch = itemRegex.exec(opfXml)) !== null) {
    const attrs = parseAttributes(itemMatch[1]);
    if (!attrs.id || !attrs.href) continue;
    const resolved = normalizeZipPath(opfDir, attrs.href);
    manifest.set(attrs.id, {
      id: attrs.id,
      href: resolved,
      mediaType: attrs['media-type'] || '',
      properties: attrs.properties || '',
    });
    if (String(attrs.properties || '').split(/\s+/u).includes('nav')) {
      navHref = resolved;
    }
  }

  const spineAttrs = parseAttributes((/<spine\b([^>]*)>/iu.exec(opfXml) || ['', ''])[1]);
  const ncxId = spineAttrs.toc || null;
  const ncxHref = ncxId && manifest.get(ncxId) ? manifest.get(ncxId).href : null;

  const spine = [];
  const itemrefRegex = /<itemref\b([^>]*?)\/?>/giu;
  let refMatch;
  while ((refMatch = itemrefRegex.exec(opfXml)) !== null) {
    const attrs = parseAttributes(refMatch[1]);
    if (attrs.linear === 'no') continue;
    const entry = manifest.get(attrs.idref);
    if (entry) spine.push(entry);
  }

  return { title, manifest, spine, navHref, ncxHref };
}

function parseNcxToc(ncxXml, ncxDir) {
  const titles = new Map();
  const navPointRegex = /<navPoint\b[\s\S]*?<navLabel\b[^>]*>[\s\S]*?<text\b[^>]*>([\s\S]*?)<\/text>[\s\S]*?<content\b([^>]*?)\/?>/giu;
  let match;
  while ((match = navPointRegex.exec(ncxXml)) !== null) {
    const label = decodeXmlEntities(match[1].replace(/<[^>]+>/gu, '').trim());
    const attrs = parseAttributes(match[2]);
    if (!attrs.src || !label) continue;
    const path = normalizeZipPath(ncxDir, attrs.src);
    if (!titles.has(path)) titles.set(path, label);
  }
  return titles;
}

function parseNavToc(navXml, navDir) {
  const titles = new Map();
  const tocBlock = /<nav\b[^>]*epub:type\s*=\s*["']toc["'][^>]*>([\s\S]*?)<\/nav>/iu.exec(navXml)?.[1] ?? navXml;
  const linkRegex = /<a\b([^>]*)>([\s\S]*?)<\/a>/giu;
  let match;
  while ((match = linkRegex.exec(tocBlock)) !== null) {
    const attrs = parseAttributes(match[1]);
    const label = decodeXmlEntities(match[2].replace(/<[^>]+>/gu, '').trim());
    if (!attrs.href || !label) continue;
    const path = normalizeZipPath(navDir, attrs.href);
    if (!titles.has(path)) titles.set(path, label);
  }
  return titles;
}

function wrapLines(ctx, text, maxWidth) {
  const lines = [];
  for (const para of String(text || '').split('\n')) {
    const trimmed = para.trim();
    if (!trimmed) {
      lines.push('');
      continue;
    }
    let current = '';
    for (const word of trimmed.split(/\s+/u)) {
      const candidate = current ? `${current} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxWidth) {
        current = candidate;
      } else {
        if (current) lines.push(current);
        current = word;
      }
    }
    if (current) lines.push(current);
  }
  return lines;
}

export async function createEpubReader({
  bytes,
  fileName = 'book.epub',
  fileSize = null,
  unzip = null,
  store = { readValue, writeValue },
} = {}) {
  const source = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  const size = fileSize ?? source.byteLength;
  const docId = `${fileName}:${size}`;
  const unzipFn = unzip ?? await loadUnzip();
  const decoder = new TextDecoder('utf-8', { fatal: false });

  let files;
  try {
    let entryCount = 0;
    let totalBytes = 0;
    files = unzipFn(source, {
      filter(info) {
        entryCount += 1;
        totalBytes += Number(info.originalSize) || 0;
        return entryCount <= MAX_ENTRIES && totalBytes <= MAX_TOTAL_BYTES;
      },
    });
  } catch (error) {
    log.warn(`EPUB unzip failed (${error && (error.name || error.message)})`);
    return { status: 'error', error: error?.message || 'EPUB unzip error' };
  }

  const containerEntry = findEntryCaseInsensitive(files, 'META-INF/container.xml');
  if (!containerEntry) {
    return { status: 'error', error: 'Missing META-INF/container.xml' };
  }
  const containerXml = decoder.decode(containerEntry.bytes);
  const rootFileAttrs = parseAttributes((/<rootfile\b([^>]*?)\/?>/iu.exec(containerXml) || ['', ''])[1]);
  const opfPath = rootFileAttrs['full-path'];
  const opfEntry = opfPath ? findEntryCaseInsensitive(files, opfPath) : null;
  if (!opfEntry) {
    return { status: 'error', error: 'Missing OPF package document' };
  }

  const opfDir = dirOf(opfEntry.path);
  const opf = parseOpf(decoder.decode(opfEntry.bytes), opfDir);
  if (opf.spine.length === 0) {
    return { status: 'error', error: 'EPUB spine is empty' };
  }

  let tocTitles = new Map();
  if (opf.navHref) {
    const navEntry = findEntryCaseInsensitive(files, opf.navHref);
    if (navEntry) tocTitles = parseNavToc(decoder.decode(navEntry.bytes), dirOf(navEntry.path));
  }
  if (tocTitles.size === 0 && opf.ncxHref) {
    const ncxEntry = findEntryCaseInsensitive(files, opf.ncxHref);
    if (ncxEntry) tocTitles = parseNcxToc(decoder.decode(ncxEntry.bytes), dirOf(ncxEntry.path));
  }

  const blobUrls = [];
  function resolveChapterImage(chapterPath, src) {
    if (!src) return null;
    if (src.startsWith('data:image/')) return src;
    const resolved = normalizeZipPath(dirOf(chapterPath), src);
    const hit = findEntryCaseInsensitive(files, resolved);
    if (!hit || typeof globalThis.URL?.createObjectURL !== 'function' || typeof globalThis.Blob !== 'function') {
      return null;
    }
    const ext = resolved.split('.').pop()?.toLowerCase() ?? 'png';
    const mime = ext === 'jpg' || ext === 'jpeg'
      ? 'image/jpeg'
      : ext === 'webp'
        ? 'image/webp'
        : ext === 'gif'
          ? 'image/gif'
          : ext === 'svg'
            ? 'image/svg+xml'
            : 'image/png';
    const url = URL.createObjectURL(new Blob([hit.bytes], { type: mime }));
    blobUrls.push(url);
    return url;
  }

  const chapters = [];
  for (let i = 0; i < opf.spine.length; i += 1) {
    const spineItem = opf.spine[i];
    const hit = findEntryCaseInsensitive(files, spineItem.href);
    if (!hit) continue;
    const rawHtml = decoder.decode(hit.bytes);
    const text = extractPlainTextFromHtml(rawHtml);
    const titleFromHtml = /<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(rawHtml)?.[1]?.trim();
    const title = tocTitles.get(hit.path) || (titleFromHtml ? decodeXmlEntities(titleFromHtml) : `Chapter ${chapters.length + 1}`);
    const safeHtml = sanitizeEpubHtml(rawHtml, {
      resolveImage: (src) => resolveChapterImage(hit.path, src),
    });
    chapters.push({
      index: chapters.length,
      id: spineItem.id,
      href: hit.path,
      title,
      text,
      safeHtml,
    });
  }

  if (chapters.length === 0) {
    return { status: 'error', error: 'No readable chapters in EPUB' };
  }

  const savedMap = store.readValue(LAST_CHAPTER_KEY, {});
  const savedIdx = Number(savedMap?.[docId] ?? 0);
  let currentChapter = Number.isInteger(savedIdx) && savedIdx >= 0 && savedIdx < chapters.length ? savedIdx : 0;
  let fontFamily = 'serif';
  let fontSizePx = 18;
  let theme = 'light';
  let lineSpacing = 1.6;
  let marginEm = 1.5;
  let matches = [];
  let matchIndex = -1;

  function persistChapter(idx) {
    const prev = store.readValue(LAST_CHAPTER_KEY, {});
    const next = prev && typeof prev === 'object' ? { ...prev } : {};
    next[docId] = idx;
    store.writeValue(LAST_CHAPTER_KEY, next);
  }

  function goToChapter(index) {
    const clamped = Math.min(chapters.length - 1, Math.max(0, Math.trunc(Number(index) || 0)));
    currentChapter = clamped;
    persistChapter(clamped);
    return currentChapter;
  }

  return {
    status: 'ready',
    title: opf.title || fileName,
    chapters,
    get chapterCount() { return chapters.length; },
    get currentChapter() { return currentChapter; },
    get fontFamily() { return fontFamily; },
    set fontFamily(next) { if (EPUB_FONTS.includes(next)) fontFamily = next; },
    get fontSizePx() { return fontSizePx; },
    set fontSizePx(next) {
      const n = Number(next);
      if (Number.isFinite(n)) fontSizePx = Math.min(32, Math.max(12, Math.round(n)));
    },
    get theme() { return theme; },
    set theme(next) { if (EPUB_THEMES.includes(next)) theme = next; },
    get lineSpacing() { return lineSpacing; },
    set lineSpacing(next) {
      const n = Number(next);
      if (Number.isFinite(n)) lineSpacing = Math.min(2.2, Math.max(1.2, n));
    },
    get marginEm() { return marginEm; },
    set marginEm(next) {
      const n = Number(next);
      if (Number.isFinite(n)) marginEm = Math.min(3, Math.max(0.5, n));
    },
    get matches() { return matches; },
    get matchIndex() { return matchIndex; },

    chapterAt(index = currentChapter) {
      return chapters[index] ?? null;
    },

    getChapterText(index = currentChapter) {
      return chapters[index]?.text ?? '';
    },

    goToChapter,
    nextChapter() { return goToChapter(currentChapter + 1); },
    prevChapter() { return goToChapter(currentChapter - 1); },

    search(query) {
      const needle = String(query ?? '').trim().toLowerCase();
      matches = [];
      matchIndex = -1;
      if (!needle) return matches;
      for (const ch of chapters) {
        const lower = ch.text.toLowerCase();
        let from = 0;
        while (from < lower.length) {
          const hit = lower.indexOf(needle, from);
          if (hit < 0) break;
          const start = Math.max(0, hit - 24);
          const end = Math.min(ch.text.length, hit + needle.length + 24);
          matches.push({
            chapterIndex: ch.index,
            chapterTitle: ch.title,
            offset: hit,
            snippet: ch.text.slice(start, end),
          });
          from = hit + Math.max(1, needle.length);
        }
      }
      if (matches.length > 0) {
        matchIndex = 0;
        goToChapter(matches[0].chapterIndex);
      }
      return matches;
    },

    nextMatch() {
      if (matches.length === 0) return null;
      matchIndex = (matchIndex + 1) % matches.length;
      const hit = matches[matchIndex];
      goToChapter(hit.chapterIndex);
      return hit;
    },

    prevMatch() {
      if (matches.length === 0) return null;
      matchIndex = (matchIndex - 1 + matches.length) % matches.length;
      const hit = matches[matchIndex];
      goToChapter(hit.chapterIndex);
      return hit;
    },

    renderChapterToCanvas(canvas, { width = 760, height = 960 } = {}) {
      if (!canvas) return null;
      const chapter = chapters[currentChapter];
      if (!chapter) return null;
      const palette = THEME_PALETTE[theme] ?? THEME_PALETTE.light;
      const marginPx = Math.round(fontSizePx * marginEm);
      const maxWidth = Math.max(160, width - marginPx * 2);
      const lineHeight = Math.round(fontSizePx * lineSpacing);
      const familyCss = fontFamily === 'mono' ? 'monospace' : fontFamily === 'sans' ? 'sans-serif' : 'serif';

      canvas.width = width;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.font = `${fontSizePx}px ${familyCss}`;
      const heading = chapter.title ? `${chapter.title}\n\n` : '';
      const lines = wrapLines(ctx, `${heading}${chapter.text}`, maxWidth);
      const neededHeight = Math.max(height, marginPx * 2 + lines.length * lineHeight);
      canvas.height = Math.min(4096, neededHeight);

      ctx.fillStyle = palette.bg;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = palette.fg;
      ctx.font = `${fontSizePx}px ${familyCss}`;
      ctx.textBaseline = 'top';
      let y = marginPx;
      for (const line of lines) {
        if (y + lineHeight > canvas.height - marginPx) break;
        if (line) ctx.fillText(line, marginPx, y);
        y += lineHeight;
      }
      return { width: canvas.width, height: canvas.height, chapterIndex: currentChapter };
    },

    dispose() {
      for (const url of blobUrls) {
        URL.revokeObjectURL(url);
      }
      blobUrls.length = 0;
    },
  };
}
