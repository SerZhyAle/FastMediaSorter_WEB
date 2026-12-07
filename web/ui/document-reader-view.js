import { createEpubReader, EPUB_FONTS, EPUB_THEMES } from '../app/epub-reader.js';
import { createHtmlReader } from '../app/html-reader.js';
import { createPdfReader, PDF_COLOUR_MODES, PDF_SCROLL_MODES } from '../app/pdf-reader.js';
import { createReadAloud } from '../app/read-aloud.js';
import {
  canPrint,
  createTextReader,
  parseMarkdownBlocks,
  searchText,
  TEXT_ENCODINGS,
  tokenizeSyntaxLine,
} from '../app/text-reader.js';
import { log } from '../data/log.js';
import { commandButton, element, glyph, markUnavailable } from './components.js';

// Unified document reader surface (F084 PDF, F085 EPUB, F086 Read aloud, F087 Text/Markdown,
// F155 HTML, F156 Syntax/Large/Binary text, and F110 PDF/EPUB translation overlay host).

const ALLOWED_EPUB_TAGS = new Set([
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'DIV', 'SPAN', 'STRONG', 'EM', 'B', 'I', 'U', 'S',
  'CODE', 'PRE', 'BLOCKQUOTE', 'UL', 'OL', 'LI', 'A', 'IMG', 'BR', 'HR', 'TABLE', 'THEAD',
  'TBODY', 'TR', 'TH', 'TD', 'SECTION', 'ARTICLE',
]);

function fill(text, values) {
  return String(text || '').replace(/\{(\w+)\}/gu, (m, k) => String(values[k] ?? m));
}

function appendSafeEpubNodes(target, html) {
  if (typeof globalThis.DOMParser !== 'function') {
    target.textContent = String(html || '').replace(/<[^>]+>/gu, ' ');
    return;
  }
  const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
  const root = doc.body?.firstElementChild;
  if (!root) return;

  function cloneSafe(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      return document.createTextNode(node.textContent ?? '');
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return null;
    const tag = node.tagName.toUpperCase();
    if (!ALLOWED_EPUB_TAGS.has(tag)) {
      const span = document.createElement('span');
      for (const child of node.childNodes) {
        const cloned = cloneSafe(child);
        if (cloned) span.append(cloned);
      }
      return span;
    }
    const out = document.createElement(tag.toLowerCase());
    if (tag === 'IMG') {
      const src = node.getAttribute('src') || '';
      if (src.startsWith('blob:') || src.startsWith('data:image/')) {
        out.setAttribute('src', src);
      }
      out.setAttribute('alt', node.getAttribute('alt') || '');
      return out;
    }
    if (tag === 'A') {
      const href = node.getAttribute('href') || '';
      if (href.startsWith('#')) out.setAttribute('href', href);
    }
    for (const child of node.childNodes) {
      const cloned = cloneSafe(child);
      if (cloned) out.append(cloned);
    }
    return out;
  }

  for (const child of root.childNodes) {
    const cloned = cloneSafe(child);
    if (cloned) target.append(cloned);
  }
}

function renderMarkdownView(container, text, fontSizePx) {
  const blocks = parseMarkdownBlocks(text);
  const article = element('article', { class: 'reader-markdown-body' });
  article.style.fontSize = `${fontSizePx}px`;
  for (const block of blocks) {
    if (block.kind === 'blank') continue;
    if (block.kind === 'heading') {
      const tag = `h${Math.min(6, Math.max(1, block.level))}`;
      article.append(element(tag, { text: block.text }));
    } else if (block.kind === 'code') {
      article.append(element('pre', { class: 'reader-md-code' }, [element('code', { text: block.text })]));
    } else if (block.kind === 'quote') {
      article.append(element('blockquote', { text: block.text }));
    } else if (block.kind === 'listItem') {
      article.append(element('p', { class: 'reader-md-list-item', text: `- ${block.text}` }));
    } else {
      article.append(element('p', { text: block.text }));
    }
  }
  container.replaceChildren(article);
}

function renderSyntaxTextView(container, text, { ext, lineNumbers, syntaxEnabled, fontSizePx, activeMatchText }) {
  const lines = String(text ?? '').replace(/\r\n?/gu, '\n').split('\n');
  const pre = element('div', { class: 'reader-text-lines', tabindex: '0' });
  pre.style.fontSize = `${fontSizePx}px`;
  const maxLines = Math.min(lines.length, 4000);
  const frag = document.createDocumentFragment();
  for (let i = 0; i < maxLines; i += 1) {
    const lineText = lines[i];
    const row = element('div', { class: 'reader-text-line' });
    if (lineNumbers) {
      row.append(element('span', { class: 'reader-line-num', 'aria-hidden': 'true', text: String(i + 1) }));
    }
    const content = element('span', { class: 'reader-line-code' });
    if (syntaxEnabled) {
      for (const tok of tokenizeSyntaxLine(lineText, ext)) {
        if (tok.kind === 'plain') content.append(document.createTextNode(tok.text));
        else content.append(element('span', { class: `tok-${tok.kind}`, text: tok.text }));
      }
    } else {
      content.textContent = lineText || ' ';
    }
    if (activeMatchText && lineText.toLowerCase().includes(activeMatchText.toLowerCase())) {
      row.classList.add('is-match-line');
    }
    row.append(content);
    frag.append(row);
  }
  pre.append(frag);
  container.replaceChildren(pre);
}

function extractHtmlLinks(rawHtml) {
  const locals = [];
  const externals = [];
  const seen = new Set();
  const regex = /<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/giu;
  let m;
  while ((m = regex.exec(String(rawHtml || ''))) !== null) {
    const href = (m[1] ?? m[2] ?? '').trim();
    const label = m[3].replace(/<[^>]+>/gu, '').trim() || href;
    if (!href || href.startsWith('#') || seen.has(href)) continue;
    seen.add(href);
    if (/^(https?:|mailto:)/iu.test(href)) externals.push({ href, label });
    else if (!/^(javascript|vbscript|data):/iu.test(href)) locals.push({ href, label });
  }
  return { locals, externals };
}

export function createDocumentReaderView({
  kind,
  entry,
  file = null,
  bytes = null,
  allowBinary = false,
  basePath = [],
  hasFolderGrant = false,
  resolveLocalFile = null,
  onPickGrantFolder = null,
  onEditText = null,
  onClose = null,
  onChooseAnother = null,
  copyText = null,
  ocr = null,
  strings,
  language = 'en',
}) {
  const root = element('section', {
    class: `doc-reader doc-reader-${kind}`,
    'aria-label': strings.readerLabel,
  });

  const statusLine = element('p', { class: 'viewer-note reader-status', role: 'status', text: strings.readerLoading });
  const navBar = element('div', { class: 'reader-primary-bar command-row', role: 'toolbar', 'aria-label': strings.readerLabel });
  const findBar = element('div', { class: 'reader-find-bar', hidden: true });
  const moreDetails = element('details', { class: 'reader-more' });
  const moreSummary = element('summary', { class: 'command command-ordinary', 'data-command': 'reader.more' }, [
    glyph('nav.more'),
    element('span', { class: 'command-caption', text: strings.readerMore }),
  ]);
  const moreBody = element('div', { class: 'reader-more-body command-row' });
  moreDetails.append(moreSummary, moreBody);

  const sidePanel = element('aside', { class: 'reader-side-panel', hidden: true });
  const bodyHost = element('div', { class: 'reader-body-host' });
  const actionArea = element('div', { class: 'reader-actions-area' });
  const workspace = element('div', { class: 'reader-workspace' }, [sidePanel, bodyHost]);

  root.append(navBar, findBar, moreDetails, statusLine, workspace, actionArea);

  const readAloud = (kind === 'pdf' || kind === 'epub' || kind === 'text')
    ? createReadAloud({ language, onStateChange: () => syncReadAloudControls() })
    : null;

  let session = null;
  let disposed = false;
  let findOpen = false;
  let sideOpen = false;
  let pendingExternalUrl = null;
  let pdfCanvas = null;
  let pdfTextLayer = null;
  let pdfRasterHost = null;
  let epubRasterCanvas = null;
  let epubRasterHost = null;
  let textSearchMatches = [];
  let textSearchIdx = -1;
  let findQuery = '';
  let findRegex = false;
  let findWholeWord = false;
  let findCase = false;

  const findInput = element('input', {
    type: 'search',
    class: 'text-field reader-find-input',
    placeholder: strings.readerFindPlaceholder,
    'aria-label': strings.readerFindPlaceholder,
  });
  const findStatus = element('span', { class: 'reader-find-status', role: 'status' });
  let readAloudBtn = null;
  let voiceSelect = null;

  function setStatus(text = '') {
    statusLine.textContent = text;
    statusLine.hidden = !text;
  }

  function syncReadAloudControls() {
    if (!readAloud || !readAloudBtn) return;
    const st = readAloud.getState();
    const caption = readAloudBtn.querySelector('.command-caption');
    if (caption) caption.textContent = st.speaking ? strings.readerReadAloudStop : strings.readerReadAloud;
    readAloudBtn.setAttribute('aria-pressed', String(st.speaking));
    if (!st.available) {
      markUnavailable(readAloudBtn, strings[st.reasonKey] ?? strings.readAloudUnavailable);
      if (voiceSelect) voiceSelect.hidden = true;
    } else {
      readAloudBtn.removeAttribute('aria-disabled');
      readAloudBtn.removeAttribute('title');
      if (voiceSelect) {
        voiceSelect.hidden = false;
        voiceSelect.replaceChildren(
          ...st.voices.map((v) => element('option', { value: v.voiceURI, text: `${v.name} (${v.lang})` })),
        );
        if (st.selectedVoiceUri) voiceSelect.value = st.selectedVoiceUri;
      }
    }
  }

  async function toggleReadAloud() {
    if (!readAloud || !session) return;
    const st = readAloud.getState();
    if (!st.available) {
      setStatus(strings.readAloudUnavailable);
      return;
    }
    if (st.speaking) {
      readAloud.stop();
      setStatus('');
      return;
    }
    let text = '';
    if (kind === 'pdf') text = await session.getPageText(session.currentPage);
    else if (kind === 'epub') text = session.getChapterText(session.currentChapter);
    else if (kind === 'text') text = session.text;
    const res = readAloud.speak(text);
    if (!res.ok) setStatus(strings[res.reasonKey] ?? strings.readAloudError);
    else setStatus(strings.readerReadAloudSpeaking);
  }

  function buildFindBar() {
    const regexCheck = element('input', { type: 'checkbox', id: 'reader-find-regex' });
    regexCheck.checked = findRegex;
    regexCheck.addEventListener('change', () => { findRegex = regexCheck.checked; });

    const wordCheck = element('input', { type: 'checkbox', id: 'reader-find-word' });
    wordCheck.checked = findWholeWord;
    wordCheck.addEventListener('change', () => { findWholeWord = wordCheck.checked; });

    const caseCheck = element('input', { type: 'checkbox', id: 'reader-find-case' });
    caseCheck.checked = findCase;
    caseCheck.addEventListener('change', () => { findCase = caseCheck.checked; });

    const runBtn = commandButton({
      id: 'reader.findRun',
      label: strings.readerFind,
      glyphMeaning: 'action.search',
      rank: 'primary',
      onActivate: () => runFind(),
    });
    const prevBtn = commandButton({
      id: 'reader.findPrev',
      label: strings.readerFindPrev,
      glyphMeaning: 'nav.page-up',
      onActivate: () => stepMatch(-1),
    });
    const nextBtn = commandButton({
      id: 'reader.findNext',
      label: strings.readerFindNext,
      glyphMeaning: 'nav.page-down',
      onActivate: () => stepMatch(1),
    });
    const closeBtn = commandButton({
      id: 'reader.findClose',
      label: strings.readerFindClose,
      glyphMeaning: 'nav.close',
      rank: 'secondary',
      onActivate: () => {
        findOpen = false;
        findBar.hidden = true;
      },
    });

    findInput.value = findQuery;
    findInput.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        runFind();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        findOpen = false;
        findBar.hidden = true;
      }
    };

    const extras = kind === 'text'
      ? [
          element('label', { class: 'reader-inline-check', for: 'reader-find-regex' }, [regexCheck, element('span', { text: strings.readerFindRegex })]),
          element('label', { class: 'reader-inline-check', for: 'reader-find-word' }, [wordCheck, element('span', { text: strings.readerFindWholeWord })]),
          element('label', { class: 'reader-inline-check', for: 'reader-find-case' }, [caseCheck, element('span', { text: strings.readerFindCase })]),
        ]
      : [];
    findBar.replaceChildren(findInput, ...extras, runBtn, prevBtn, nextBtn, findStatus, closeBtn);
  }

  async function runFind() {
    findQuery = findInput.value;
    if (!session || !findQuery.trim()) {
      findStatus.textContent = '';
      return;
    }
    if (kind === 'pdf') {
      const hits = await session.search(findQuery);
      findStatus.textContent = hits.length
        ? fill(strings.readerFindCount, { current: session.matchIndex + 1, total: hits.length })
        : strings.readerFindEmpty;
      if (hits.length) await renderPdfContent();
      return;
    }
    if (kind === 'epub') {
      const hits = session.search(findQuery);
      findStatus.textContent = hits.length
        ? fill(strings.readerFindCount, { current: session.matchIndex + 1, total: hits.length })
        : strings.readerFindEmpty;
      if (hits.length) renderEpubContent();
      return;
    }
    if (kind === 'html') {
      const hits = session.search(findQuery);
      findStatus.textContent = hits.length
        ? fill(strings.readerFindCount, { current: session.matchIndex + 1, total: hits.length })
        : strings.readerFindEmpty;
      return;
    }
    if (kind === 'text') {
      const res = session.chunkCount > 1
        ? await session.searchAcrossChunks(findQuery, { regex: findRegex, wholeWord: findWholeWord, caseSensitive: findCase })
        : searchText(session.text, findQuery, { regex: findRegex, wholeWord: findWholeWord, caseSensitive: findCase });
      if (!res.ok) {
        findStatus.textContent = strings.readerFindInvalidRegex;
        textSearchMatches = [];
        textSearchIdx = -1;
        return;
      }
      textSearchMatches = res.matches;
      textSearchIdx = res.matches.length ? 0 : -1;
      findStatus.textContent = res.matches.length
        ? fill(strings.readerFindCount, { current: 1, total: res.matches.length })
        : strings.readerFindEmpty;
      if (res.matches.length && res.matches[0].chunkIndex !== undefined && res.matches[0].chunkIndex !== session.chunkIndex) {
        await session.readChunk(res.matches[0].chunkIndex);
      }
      renderTextContent();
    }
  }

  async function stepMatch(delta) {
    if (!session) return;
    if (kind === 'pdf') {
      const hit = delta > 0 ? session.nextMatch() : session.prevMatch();
      if (!hit) return;
      findStatus.textContent = fill(strings.readerFindCount, { current: session.matchIndex + 1, total: session.matches.length });
      await renderPdfContent();
    } else if (kind === 'epub') {
      const hit = delta > 0 ? session.nextMatch() : session.prevMatch();
      if (!hit) return;
      findStatus.textContent = fill(strings.readerFindCount, { current: session.matchIndex + 1, total: session.matches.length });
      renderEpubContent();
    } else if (kind === 'html') {
      const hit = delta > 0 ? session.nextMatch() : session.prevMatch();
      if (!hit) return;
      findStatus.textContent = fill(strings.readerFindCount, { current: session.matchIndex + 1, total: session.matches.length });
    } else if (kind === 'text' && textSearchMatches.length > 0) {
      textSearchIdx = (textSearchIdx + delta + textSearchMatches.length) % textSearchMatches.length;
      const hit = textSearchMatches[textSearchIdx];
      findStatus.textContent = fill(strings.readerFindCount, { current: textSearchIdx + 1, total: textSearchMatches.length });
      if (hit.chunkIndex !== undefined && hit.chunkIndex !== session.chunkIndex) {
        await session.readChunk(hit.chunkIndex);
      }
      renderTextContent();
    }
  }

  function openFind() {
    findOpen = true;
    buildFindBar();
    findBar.hidden = false;
    findInput.focus();
    findInput.select();
  }

  function renderCorruptState() {
    setStatus('');
    navBar.replaceChildren(
      commandButton({ id: 'reader.close', label: strings.readerClose, glyphMeaning: 'nav.close', rank: 'secondary', onActivate: () => onClose?.() }),
    );
    moreDetails.hidden = true;
    const card = element('div', { class: 'reader-message-card' }, [
      element('p', { class: 'field-error', role: 'alert', text: strings.readerCorrupt }),
      onChooseAnother ? commandButton({
        id: 'reader.chooseAnother',
        label: strings.readerChooseAnother,
        glyphMeaning: 'action.choose-file',
        rank: 'primary',
        onActivate: () => onChooseAnother(),
      }) : null,
    ]);
    bodyHost.replaceChildren(card);
  }

  function buildPrimaryNav(onPrev, onNext, extraLeading = []) {
    navBar.replaceChildren(
      commandButton({ id: 'reader.prev', label: strings.readerPrev, glyphMeaning: 'nav.page-up', onActivate: onPrev }),
      commandButton({ id: 'reader.next', label: strings.readerNext, glyphMeaning: 'nav.page-down', onActivate: onNext }),
      ...extraLeading,
      commandButton({ id: 'reader.find', label: strings.readerFind, glyphMeaning: 'action.search', onActivate: openFind }),
      commandButton({ id: 'reader.close', label: strings.readerClose, glyphMeaning: 'nav.close', rank: 'secondary', onActivate: () => onClose?.() }),
    );
  }

  function buildReadAloudControls() {
    readAloudBtn = commandButton({
      id: 'reader.readAloud',
      label: strings.readerReadAloud,
      glyphMeaning: 'action.read-aloud',
      onActivate: toggleReadAloud,
    });
    voiceSelect = element('select', { class: 'select-field reader-voice-select', 'aria-label': strings.readerReadAloudVoice });
    voiceSelect.addEventListener('change', () => readAloud?.setVoice(voiceSelect.value));
    syncReadAloudControls();
    return [readAloudBtn, voiceSelect];
  }

  // --- PDF ---
  async function renderPdfContent() {
    if (!session || disposed) return;
    if (session.status === 'password') {
      const pwInput = element('input', {
        type: 'password',
        id: 'reader-pdf-password',
        class: 'text-field',
        placeholder: strings.readerPasswordPlaceholder,
        'aria-label': strings.readerPasswordPlaceholder,
      });
      const form = element('form', { class: 'reader-password-form' }, [
        element('p', { text: strings.readerPasswordPrompt }),
        session.wrongPassword ? element('p', { class: 'field-error', role: 'alert', text: strings.readerPasswordWrong }) : null,
        pwInput,
        commandButton({ id: 'reader.pdfUnlock', label: strings.readerPasswordSubmit, rank: 'primary', attributes: { type: 'submit' } }),
      ]);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const res = await session.submitPassword(pwInput.value);
        if (res.status === 'ready') await initPdfUi();
        else await renderPdfContent();
      });
      bodyHost.replaceChildren(form);
      pwInput.focus();
      return;
    }

    setStatus(fill(strings.readerPageOf, { page: session.currentPage, total: session.pageCount }));
    if (session.scrollMode === 'continuous') {
      ocr?.attach(null);
      const stack = element('div', { class: `reader-pdf-continuous reader-colour-${session.colourMode}` });
      const limit = Math.min(session.pageCount, 30);
      for (let p = 1; p <= limit; p += 1) {
        const pageCanvas = element('canvas', { class: 'reader-pdf-canvas' });
        const box = element('div', { class: 'reader-pdf-page-box' }, [pageCanvas]);
        stack.append(box);
        await session.renderPage(p, pageCanvas);
      }
      bodyHost.replaceChildren(stack);
      return;
    }

    pdfCanvas = element('canvas', { class: 'reader-pdf-canvas' });
    pdfTextLayer = element('div', { class: 'reader-pdf-text-layer' });
    pdfRasterHost = element('div', { class: `reader-raster-host reader-colour-${session.colourMode}` }, [pdfCanvas, pdfTextLayer]);
    bodyHost.replaceChildren(pdfRasterHost);
    const rendered = await session.renderPage(session.currentPage, pdfCanvas);
    if (rendered) {
      for (const item of rendered.textItems) {
        if (!item?.str) continue;
        pdfTextLayer.append(element('span', { class: 'reader-pdf-text-span', text: `${item.str} ` }));
      }
      if (rendered.links.length > 0) {
        const linkRow = element('div', { class: 'reader-links-strip' });
        for (const link of rendered.links) {
          if (link.targetPage) {
            linkRow.append(commandButton({
              id: `reader.pdfLink.${link.targetPage}`,
              label: fill(strings.readerPageOf, { page: link.targetPage, total: session.pageCount }),
              rank: 'secondary',
              onActivate: async () => {
                readAloud?.stop();
                session.goToPage(link.targetPage);
                await renderPdfContent();
              },
            }));
          } else if (link.externalUrl) {
            linkRow.append(commandButton({
              id: 'reader.openExternal',
              label: link.externalUrl,
              glyphMeaning: 'nav.open-external',
              rank: 'secondary',
              onActivate: () => promptExternalLink(link.externalUrl),
            }));
          }
        }
        actionArea.replaceChildren(linkRow);
      } else {
        actionArea.replaceChildren();
      }
      ocr?.attach(pdfCanvas, pdfRasterHost);
      ocr?.notifyRasterUpdated?.();
    }
  }

  async function renderPdfThumbnails() {
    if (!sideOpen || !session || session.status !== 'ready') {
      sidePanel.hidden = true;
      sidePanel.replaceChildren();
      return;
    }
    sidePanel.hidden = false;
    const list = element('div', { class: 'reader-thumb-list' });
    const count = Math.min(session.pageCount, 40);
    for (let p = 1; p <= count; p += 1) {
      const thumbCanvas = element('canvas', { class: 'reader-thumb-canvas' });
      const btn = element('button', {
        type: 'button',
        class: `reader-thumb-item${p === session.currentPage ? ' is-active' : ''}`,
        'aria-current': p === session.currentPage ? 'page' : null,
      }, [thumbCanvas, element('span', { text: String(p) })]);
      btn.addEventListener('click', async () => {
        readAloud?.stop();
        session.goToPage(p);
        await renderPdfContent();
      });
      list.append(btn);
      await session.renderThumbnail(p, thumbCanvas);
    }
    sidePanel.replaceChildren(list);
  }

  async function initPdfUi() {
    if (session.status === 'password') {
      setStatus(strings.readerPasswordPrompt);
      buildPrimaryNav(() => {}, () => {});
      moreDetails.hidden = true;
      await renderPdfContent();
      return;
    }
    moreDetails.hidden = false;
    buildPrimaryNav(
      async () => { readAloud?.stop(); session.prevPage(); await renderPdfContent(); },
      async () => { readAloud?.stop(); session.nextPage(); await renderPdfContent(); },
    );
    const colourSelect = element('select', { class: 'select-field', 'data-command': 'reader.colourMode', 'aria-label': strings.readerColourMode }, [
      ...PDF_COLOUR_MODES.map((m) => element('option', {
        value: m,
        text: strings[`readerColour${m[0].toUpperCase()}${m.slice(1)}`] ?? m,
      })),
    ]);
    colourSelect.value = session.colourMode;
    colourSelect.addEventListener('change', async () => {
      session.colourMode = colourSelect.value;
      await renderPdfContent();
    });

    const scrollBtn = commandButton({
      id: 'reader.scrollMode',
      label: strings.readerScrollContinuous,
      onActivate: async () => {
        session.scrollMode = session.scrollMode === 'single' ? 'continuous' : 'single';
        scrollBtn.setAttribute('aria-pressed', String(session.scrollMode === 'continuous'));
        await renderPdfContent();
      },
      attributes: { 'aria-pressed': String(session.scrollMode === 'continuous') },
    });

    const tocBtn = commandButton({
      id: 'reader.toc',
      label: strings.readerThumbnails,
      glyphMeaning: 'nav.contents',
      onActivate: async () => {
        sideOpen = !sideOpen;
        tocBtn.setAttribute('aria-pressed', String(sideOpen));
        await renderPdfThumbnails();
      },
      attributes: { 'aria-pressed': String(sideOpen) },
    });

    const exportBtn = commandButton({
      id: 'reader.exportJpg',
      label: strings.readerExportJpg,
      glyphMeaning: 'action.export',
      onActivate: async () => {
        if (!pdfCanvas) return;
        const res = await session.exportPageAsJpg(pdfCanvas, session.currentPage);
        if (res.ok) setStatus(strings.readerExportedJpg);
      },
    });

    moreBody.replaceChildren(
      tocBtn,
      scrollBtn,
      colourSelect,
      exportBtn,
      ...buildReadAloudControls(),
      ...(ocr?.buttons ?? []),
    );
    await renderPdfContent();
  }

  // --- EPUB ---
  function renderEpubChapters() {
    if (!sideOpen || !session) {
      sidePanel.hidden = true;
      sidePanel.replaceChildren();
      return;
    }
    sidePanel.hidden = false;
    const list = element('div', { class: 'reader-toc-list' });
    for (const ch of session.chapters) {
      const btn = element('button', {
        type: 'button',
        class: `reader-toc-item${ch.index === session.currentChapter ? ' is-active' : ''}`,
        text: ch.title,
      });
      btn.addEventListener('click', () => {
        readAloud?.stop();
        session.goToChapter(ch.index);
        renderEpubContent();
        renderEpubChapters();
      });
      list.append(btn);
    }
    sidePanel.replaceChildren(list);
  }

  function renderEpubContent() {
    if (!session || disposed) return;
    const ch = session.chapterAt(session.currentChapter);
    if (!ch) return;
    setStatus(fill(strings.readerChapterOf, { chapter: session.currentChapter + 1, total: session.chapterCount }));
    const article = element('article', {
      class: `reader-epub-chapter reader-epub-theme-${session.theme} reader-epub-font-${session.fontFamily}`,
    });
    article.style.fontSize = `${session.fontSizePx}px`;
    article.style.lineHeight = String(session.lineSpacing);
    article.style.padding = `${session.marginEm}em`;
    appendSafeEpubNodes(article, ch.safeHtml);

    epubRasterCanvas = element('canvas', { class: 'reader-epub-raster-canvas' });
    epubRasterHost = element('div', { class: 'reader-raster-host reader-epub-raster-host' }, [epubRasterCanvas]);
    session.renderChapterToCanvas(epubRasterCanvas);
    bodyHost.replaceChildren(article, epubRasterHost);
    ocr?.attach(epubRasterCanvas, epubRasterHost);
    ocr?.notifyRasterUpdated?.();
  }

  function initEpubUi() {
    moreDetails.hidden = false;
    buildPrimaryNav(
      () => { readAloud?.stop(); session.prevChapter(); renderEpubContent(); renderEpubChapters(); },
      () => { readAloud?.stop(); session.nextChapter(); renderEpubContent(); renderEpubChapters(); },
    );

    const tocBtn = commandButton({
      id: 'reader.toc',
      label: strings.readerToc,
      glyphMeaning: 'nav.contents',
      onActivate: () => {
        sideOpen = !sideOpen;
        tocBtn.setAttribute('aria-pressed', String(sideOpen));
        renderEpubChapters();
      },
      attributes: { 'aria-pressed': String(sideOpen) },
    });

    const fontSelect = element('select', { class: 'select-field', 'aria-label': strings.readerFontFamily }, [
      ...EPUB_FONTS.map((f) => element('option', { value: f, text: strings[`readerFont${f[0].toUpperCase()}${f.slice(1)}`] ?? f })),
    ]);
    fontSelect.value = session.fontFamily;
    fontSelect.addEventListener('change', () => { session.fontFamily = fontSelect.value; renderEpubContent(); });

    const themeSelect = element('select', { class: 'select-field', 'aria-label': strings.readerTheme }, [
      ...EPUB_THEMES.map((t) => element('option', { value: t, text: strings[`readerTheme${t[0].toUpperCase()}${t.slice(1)}`] ?? t })),
    ]);
    themeSelect.value = session.theme;
    themeSelect.addEventListener('change', () => { session.theme = themeSelect.value; renderEpubContent(); });

    const smallerBtn = commandButton({
      id: 'reader.fontSmaller',
      label: strings.readerFontSmaller,
      glyphMeaning: 'action.text-smaller',
      onActivate: () => { session.fontSizePx -= 2; renderEpubContent(); },
    });
    const largerBtn = commandButton({
      id: 'reader.fontLarger',
      label: strings.readerFontLarger,
      glyphMeaning: 'action.text-larger',
      onActivate: () => { session.fontSizePx += 2; renderEpubContent(); },
    });

    const spacingSelect = element('select', { class: 'select-field', 'aria-label': strings.readerSpacing }, [
      ...[1.3, 1.6, 1.9].map((v) => element('option', { value: String(v), text: `${strings.readerSpacing}: ${v}` })),
    ]);
    spacingSelect.value = String(session.lineSpacing);
    spacingSelect.addEventListener('change', () => { session.lineSpacing = Number(spacingSelect.value); renderEpubContent(); });

    const marginSelect = element('select', { class: 'select-field', 'aria-label': strings.readerMargins }, [
      ...[0.8, 1.5, 2.5].map((v) => element('option', { value: String(v), text: `${strings.readerMargins}: ${v}` })),
    ]);
    marginSelect.value = String(session.marginEm);
    marginSelect.addEventListener('change', () => { session.marginEm = Number(marginSelect.value); renderEpubContent(); });

    moreBody.replaceChildren(
      tocBtn,
      fontSelect,
      themeSelect,
      smallerBtn,
      largerBtn,
      spacingSelect,
      marginSelect,
      ...buildReadAloudControls(),
      ...(ocr?.buttons ?? []),
    );
    renderEpubContent();
  }

  // --- Text / Markdown / Syntax ---
  function renderTextContent() {
    if (!session || disposed) return;
    const notes = [];
    if (session.isBinary) notes.push(strings.readerBinaryBadge);
    if (session.hadDecodeErrors) notes.push(strings.readerEncodingWarning);
    if (session.chunkCount > 1) notes.push(fill(strings.readerChunkOf, { part: session.chunkIndex + 1, total: session.chunkCount }));
    setStatus(notes.join(' | '));

    const activeMatchText = textSearchIdx >= 0 && textSearchMatches[textSearchIdx]
      ? textSearchMatches[textSearchIdx].text
      : '';
    if (session.isMarkdown && !session.syntaxEnabled) {
      renderMarkdownView(bodyHost, session.text, session.fontSizePx);
    } else {
      renderSyntaxTextView(bodyHost, session.text, {
        ext: session.ext,
        lineNumbers: session.lineNumbers,
        syntaxEnabled: session.syntaxEnabled,
        fontSizePx: session.fontSizePx,
        activeMatchText,
      });
    }
  }

  function initTextUi() {
    moreDetails.hidden = false;
    buildPrimaryNav(
      async () => {
        if (session.chunkCount > 1) { readAloud?.stop(); await session.prevChunk(); renderTextContent(); }
      },
      async () => {
        if (session.chunkCount > 1) { readAloud?.stop(); await session.nextChunk(); renderTextContent(); }
      },
    );

    const encSelect = element('select', { class: 'select-field', 'data-command': 'reader.encoding', 'aria-label': strings.readerEncoding }, [
      ...TEXT_ENCODINGS.map((enc) => element('option', { value: enc, text: enc.toUpperCase() })),
    ]);
    encSelect.value = session.encoding;
    encSelect.addEventListener('change', async () => {
      await session.setEncoding(encSelect.value);
      renderTextContent();
    });

    const lineNumBtn = commandButton({
      id: 'reader.lineNumbers',
      label: strings.readerLineNumbers,
      onActivate: () => {
        session.lineNumbers = !session.lineNumbers;
        lineNumBtn.setAttribute('aria-pressed', String(session.lineNumbers));
        renderTextContent();
      },
      attributes: { 'aria-pressed': String(session.lineNumbers) },
    });

    const syntaxBtn = commandButton({
      id: 'reader.syntax',
      label: strings.readerSyntaxColours,
      glyphMeaning: 'action.text-settings',
      onActivate: () => {
        session.syntaxEnabled = !session.syntaxEnabled;
        syntaxBtn.setAttribute('aria-pressed', String(session.syntaxEnabled));
        renderTextContent();
      },
      attributes: { 'aria-pressed': String(session.syntaxEnabled) },
    });

    const smallerBtn = commandButton({
      id: 'reader.fontSmaller',
      label: strings.readerFontSmaller,
      glyphMeaning: 'action.text-smaller',
      onActivate: () => { session.fontSizePx -= 2; renderTextContent(); },
    });
    const largerBtn = commandButton({
      id: 'reader.fontLarger',
      label: strings.readerFontLarger,
      glyphMeaning: 'action.text-larger',
      onActivate: () => { session.fontSizePx += 2; renderTextContent(); },
    });

    const copyBtn = commandButton({
      id: 'reader.copy',
      label: strings.readerCopySelection,
      glyphMeaning: 'action.copy',
      onActivate: async () => {
        const selected = globalThis.getSelection?.()?.toString?.() || '';
        const payload = selected || session.text;
        const ok = copyText ? await copyText(payload) : false;
        setStatus(ok ? strings.readerCopied : strings.readerCopyUnavailable);
      },
    });

    let printBtn = commandButton({
      id: 'reader.print',
      label: strings.readerPrint,
      glyphMeaning: 'action.print',
      onActivate: () => {
        if (!canPrint()) { setStatus(strings.printUnavailable); return; }
        globalThis.window.print();
      },
    });
    if (!canPrint()) printBtn = markUnavailable(printBtn, strings.printUnavailable);

    const editBtn = typeof onEditText === 'function' && ['txt', 'md'].includes(session.ext) && !session.isBinary
      ? commandButton({
          id: 'viewer.editText',
          label: strings.readerEditText,
          glyphMeaning: 'action.edit',
          onActivate: () => onEditText(),
        })
      : null;

    moreBody.replaceChildren(
      encSelect,
      lineNumBtn,
      syntaxBtn,
      smallerBtn,
      largerBtn,
      copyBtn,
      printBtn,
      editBtn,
      ...buildReadAloudControls(),
    );
    renderTextContent();
  }

  // --- HTML ---
  function promptExternalLink(url) {
    pendingExternalUrl = url;
    actionArea.replaceChildren(
      element('div', { class: 'reader-confirm-banner', role: 'alertdialog', 'aria-label': url }, [
        element('p', { text: fill(strings.readerHtmlExternalPrompt, { url }) }),
        commandButton({
          id: 'reader.externalConfirm',
          label: strings.readerHtmlExternalConfirm,
          glyphMeaning: 'nav.open-external',
          rank: 'primary',
          onActivate: () => {
            globalThis.open?.(pendingExternalUrl, '_blank', 'noopener,noreferrer');
            pendingExternalUrl = null;
            actionArea.replaceChildren();
          },
        }),
        commandButton({
          id: 'reader.externalCancel',
          label: strings.readerHtmlExternalCancel,
          rank: 'secondary',
          onActivate: () => {
            pendingExternalUrl = null;
            actionArea.replaceChildren();
          },
        }),
      ]),
    );
  }

  function renderHtmlContent() {
    if (!session || disposed) return;
    const current = session.current;
    if (!current) return;
    const notes = [strings.readerHtmlSandboxNote];
    if (!session.hasFolderGrant && current.missingResources.length > 0) {
      notes.push(strings.readerHtmlGrantNotice);
    }
    setStatus(notes.join(' | '));
    const frame = element('iframe', {
      class: 'reader-html-frame',
      sandbox: '',
      title: current.title || current.fileName,
    });
    frame.srcdoc = current.safeHtml;
    bodyHost.replaceChildren(frame);

    const extraActions = [];
    if (!session.hasFolderGrant && current.missingResources.length > 0 && typeof onPickGrantFolder === 'function') {
      extraActions.push(commandButton({
        id: 'reader.grantFolder',
        label: strings.readerHtmlGrantAction,
        glyphMeaning: 'action.choose-folder',
        rank: 'primary',
        onActivate: async () => {
          const nextResolver = await onPickGrantFolder();
          if (nextResolver) {
            await session.grantFolder(nextResolver);
            renderHtmlContent();
          }
        },
      }));
    }

    const links = extractHtmlLinks(current.rawHtml);
    if (links.locals.length > 0 || links.externals.length > 0) {
      const strip = element('div', { class: 'reader-links-strip' });
      for (const link of links.locals) {
        strip.append(commandButton({
          id: `reader.htmlLocal.${link.label}`,
          label: link.label,
          rank: 'secondary',
          onActivate: async () => {
            const res = await session.openLocal(link.href);
            if (res.ok) renderHtmlContent();
            else if (res.reason === 'no-grant') setStatus(strings.readerHtmlGrantNotice);
          },
        }));
      }
      for (const ext of links.externals) {
        strip.append(commandButton({
          id: `reader.htmlExt.${ext.label}`,
          label: ext.label,
          glyphMeaning: 'nav.open-external',
          rank: 'secondary',
          onActivate: () => promptExternalLink(ext.href),
        }));
      }
      extraActions.push(strip);
    }
    actionArea.replaceChildren(...extraActions);
  }

  function initHtmlUi() {
    moreDetails.hidden = false;
    const backBtn = commandButton({
      id: 'reader.back',
      label: strings.readerHtmlBack,
      glyphMeaning: 'nav.back',
      onActivate: () => {
        if (session.back()) renderHtmlContent();
      },
    });
    const fwdBtn = commandButton({
      id: 'reader.forward',
      label: strings.readerHtmlForward,
      glyphMeaning: 'nav.forward',
      onActivate: () => {
        if (session.forward()) renderHtmlContent();
      },
    });
    buildPrimaryNav(
      () => { if (session.back()) renderHtmlContent(); },
      () => { if (session.forward()) renderHtmlContent(); },
      [backBtn, fwdBtn],
    );

    const presBtn = commandButton({
      id: 'reader.presentation',
      label: strings.readerHtmlPresentation,
      onActivate: () => {
        session.presentationMode = !session.presentationMode;
        root.classList.toggle('is-presentation', session.presentationMode);
        presBtn.setAttribute('aria-pressed', String(session.presentationMode));
      },
      attributes: { 'aria-pressed': 'false' },
    });
    moreBody.replaceChildren(presBtn);
    renderHtmlContent();
  }

  async function boot() {
    try {
      const rawBytes = bytes ?? (file ? new Uint8Array(await file.arrayBuffer()) : new Uint8Array(0));
      if (disposed) return;
      if (kind === 'pdf') {
        session = await createPdfReader({ bytes: rawBytes, fileName: entry.name, fileSize: entry.size ?? rawBytes.byteLength });
        if (disposed) { await session?.dispose?.(); return; }
        if (session.status === 'error') { renderCorruptState(); return; }
        await initPdfUi();
      } else if (kind === 'epub') {
        session = await createEpubReader({ bytes: rawBytes, fileName: entry.name, fileSize: entry.size ?? rawBytes.byteLength });
        if (disposed) { session?.dispose?.(); return; }
        if (session.status === 'error') { renderCorruptState(); return; }
        initEpubUi();
      } else if (kind === 'text') {
        session = await createTextReader({ file, bytes: rawBytes, fileName: entry.name, allowBinary });
        if (disposed) return;
        if (session.status !== 'ready') { renderCorruptState(); return; }
        initTextUi();
      } else if (kind === 'html') {
        const htmlText = new TextDecoder('utf-8', { fatal: false }).decode(rawBytes);
        session = await createHtmlReader({
          fileName: entry.name,
          initialHtml: htmlText,
          basePath,
          hasFolderGrant,
          resolveLocalFile,
        });
        if (disposed) { session?.dispose?.(); return; }
        initHtmlUi();
      }
    } catch (error) {
      log.warn(`document reader load failed (${error && (error.name || error.message)})`);
      if (!disposed) renderCorruptState();
    }
  }

  boot();

  return {
    root,
    openFind,
    stepBack() {
      if (pendingExternalUrl) {
        pendingExternalUrl = null;
        actionArea.replaceChildren();
        return true;
      }
      if (findOpen) {
        findOpen = false;
        findBar.hidden = true;
        return true;
      }
      if (sideOpen) {
        sideOpen = false;
        sidePanel.hidden = true;
        return true;
      }
      if (session?.presentationMode) {
        session.presentationMode = false;
        root.classList.remove('is-presentation');
        return true;
      }
      return false;
    },
    handleKey(command) {
      if (!session) return false;
      if (command === 'find') { openFind(); return true; }
      if (command === 'closePanel') return this.stepBack();
      if (command === 'readerPrev') {
        if (kind === 'pdf') { readAloud?.stop(); session.prevPage(); renderPdfContent(); return true; }
        if (kind === 'epub') { readAloud?.stop(); session.prevChapter(); renderEpubContent(); return true; }
      }
      if (command === 'readerNext') {
        if (kind === 'pdf') { readAloud?.stop(); session.nextPage(); renderPdfContent(); return true; }
        if (kind === 'epub') { readAloud?.stop(); session.nextChapter(); renderEpubContent(); return true; }
      }
      if (command === 'htmlBack' && kind === 'html') {
        if (session.back()) { renderHtmlContent(); return true; }
      }
      if (command === 'htmlForward' && kind === 'html') {
        if (session.forward()) { renderHtmlContent(); return true; }
      }
      return false;
    },
    dispose() {
      disposed = true;
      readAloud?.dispose();
      ocr?.attach(null);
      session?.dispose?.();
      session = null;
    },
  };
}
