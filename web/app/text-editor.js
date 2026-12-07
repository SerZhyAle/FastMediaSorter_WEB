import {
  encodeNewTextCapture,
  encodeTextPreservingFormat,
  formatCaptureName,
  handoffCaptureViaDownload,
  inPlaceSaveText,
  saveCaptureViaPicker,
} from '../data/capture-output.js';

// Text and Markdown editor session (matrix row 96, F096; CAPTURE-OUTPUT 0.12 rules 3-14 &
// Amendment 0.10/0.11 Part A): undo/redo, live find/replace, 5 s auto-save drafts in private
// storage, safe Markdown AST parser (no innerHTML), confirmed in-place saves, picker & download.

function sanitizeLinkHref(raw) {
  const trimmed = String(raw || '').trim();
  if (/^(https?:|mailto:)/iu.test(trimmed)) return trimmed;
  return null;
}

export function parseInlineMarkdown(text) {
  const tokens = [];
  let rest = String(text ?? '');
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[([^\]]+)\]\(([^)]+)\))/u;
  while (rest.length > 0) {
    const m = pattern.exec(rest);
    if (!m) {
      tokens.push({ type: 'text', text: rest });
      break;
    }
    if (m.index > 0) tokens.push({ type: 'text', text: rest.slice(0, m.index) });
    const full = m[0];
    if (full.startsWith('`')) {
      tokens.push({ type: 'code', text: full.slice(1, -1) });
    } else if (full.startsWith('**')) {
      tokens.push({ type: 'strong', text: full.slice(2, -2) });
    } else if (full.startsWith('*')) {
      tokens.push({ type: 'em', text: full.slice(1, -1) });
    } else {
      const href = sanitizeLinkHref(m[3]);
      if (href) tokens.push({ type: 'link', text: m[2], href });
      else tokens.push({ type: 'text', text: m[2] });
    }
    rest = rest.slice(m.index + full.length);
  }
  return tokens;
}

// Pure Markdown block parser for safe DOM rendering without innerHTML.
export function parseMarkdownBlocks(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n/gu, '\n').replace(/\r/gu, '\n').split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') { i += 1; continue; }

    if (line.trimStart().startsWith('```')) {
      const lang = line.trimStart().slice(3).trim();
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].trimStart().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code', lang, text: codeLines.join('\n') });
      continue;
    }

    const heading = /^(#{1,6})\s+(.+)$/u.exec(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, inlines: parseInlineMarkdown(heading[2]) });
      i += 1;
      continue;
    }

    if (/^(\*{3,}|-{3,}|_{3,})\s*$/u.test(line.trim())) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    if (line.startsWith('>')) {
      const quoteLines = [];
      while (i < lines.length && lines[i].startsWith('>')) {
        quoteLines.push(lines[i].replace(/^>\s?/u, ''));
        i += 1;
      }
      blocks.push({ type: 'blockquote', inlines: parseInlineMarkdown(quoteLines.join(' ')) });
      continue;
    }

    if (/^[-*+]\s+/u.test(line)) {
      const items = [];
      while (i < lines.length && /^[-*+]\s+/u.test(lines[i])) {
        items.push(parseInlineMarkdown(lines[i].replace(/^[-*+]\s+/u, '')));
        i += 1;
      }
      blocks.push({ type: 'list', ordered: false, items });
      continue;
    }

    if (/^\d+\.\s+/u.test(line)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/u.test(lines[i])) {
        items.push(parseInlineMarkdown(lines[i].replace(/^\d+\.\s+/u, '')));
        i += 1;
      }
      blocks.push({ type: 'list', ordered: true, items });
      continue;
    }

    const paraLines = [];
    while (
      i < lines.length
      && lines[i].trim() !== ''
      && !/^(#{1,6}\s|```|>|[-*+]\s|\d+\.\s)/u.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push({ type: 'paragraph', inlines: parseInlineMarkdown(paraLines.join('\n')) });
  }
  return blocks;
}

export function findTextMatches(content, query, { caseSensitive = false } = {}) {
  const q = String(query ?? '');
  if (!q) return [];
  const haystack = caseSensitive ? content : content.toLowerCase();
  const needle = caseSensitive ? q : q.toLowerCase();
  const matches = [];
  let idx = 0;
  while (idx <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, idx);
    if (found < 0) break;
    matches.push({ start: found, end: found + q.length });
    idx = found + Math.max(1, needle.length);
  }
  return matches;
}

export function createTextEditorSession({
  fileName = '',
  content = '',
  originalFormat = { encoding: 'utf-8', bom: false, eol: '\n' },
  isNewCapture = false,
  isMarkdown = false,
  fileHandle = null,
  draftId = null,
  draftStore = null,
  allocator = null,
  autoSaveMs = 5000,
  now = Date.now,
  onChange = null,
} = {}) {
  const initialContent = String(content ?? '');
  let currentText = initialContent;
  let savedBaseline = isNewCapture ? null : initialContent;
  const undoStack = [];
  const redoStack = [];
  let findQuery = '';
  let replaceQuery = '';
  let caseSensitive = false;
  let activeMatchIndex = -1;
  let autoSaveTimer = null;
  let lastAutoSavedAt = null;
  let pendingDownload = null;
  let statusNotice = null;
  let recoveryDraft = null;
  let disposed = false;

  const resolvedDraftId = draftId || (fileName ? `file:${fileName}` : `new-text:${now()}`);

  function matches() {
    return findTextMatches(currentText, findQuery, { caseSensitive });
  }

  function scheduleAutoSave() {
    if (!draftStore || disposed) return;
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(() => {
      autoSaveTimer = null;
      api.flushAutoSave();
    }, autoSaveMs);
  }

  function notify() {
    if (!disposed) onChange?.(api.snapshot());
  }

  const api = {
    snapshot() {
      const m = matches();
      return {
        fileName,
        content: currentText,
        originalFormat,
        isNewCapture,
        isMarkdown,
        hasWritableHandle: Boolean(fileHandle && typeof fileHandle.createWritable === 'function'),
        dirty: currentText !== savedBaseline,
        canUndo: undoStack.length > 0,
        canRedo: redoStack.length > 0,
        findQuery,
        replaceQuery,
        caseSensitive,
        matches: m,
        activeMatchIndex: m.length === 0 ? -1 : Math.max(0, Math.min(activeMatchIndex, m.length - 1)),
        lastAutoSavedAt,
        pendingDownload,
        statusNotice,
        recoveryDraft,
      };
    },
    setText(nextText, { recordUndo = true } = {}) {
      const normalized = String(nextText ?? '');
      if (normalized === currentText) return;
      if (recordUndo) {
        undoStack.push(currentText);
        if (undoStack.length > 200) undoStack.shift();
        redoStack.length = 0;
      }
      currentText = normalized;
      scheduleAutoSave();
      notify();
    },
    undo() {
      if (undoStack.length === 0) return false;
      redoStack.push(currentText);
      currentText = undoStack.pop();
      scheduleAutoSave();
      notify();
      return true;
    },
    redo() {
      if (redoStack.length === 0) return false;
      undoStack.push(currentText);
      currentText = redoStack.pop();
      scheduleAutoSave();
      notify();
      return true;
    },
    setFindQuery(q) {
      findQuery = String(q ?? '');
      const m = matches();
      activeMatchIndex = m.length > 0 ? 0 : -1;
      notify();
    },
    setReplaceQuery(q) {
      replaceQuery = String(q ?? '');
      notify();
    },
    setCaseSensitive(flag) {
      caseSensitive = Boolean(flag);
      const m = matches();
      activeMatchIndex = m.length > 0 ? 0 : -1;
      notify();
    },
    findNext() {
      const m = matches();
      if (m.length === 0) { activeMatchIndex = -1; notify(); return null; }
      activeMatchIndex = (activeMatchIndex + 1) % m.length;
      notify();
      return m[activeMatchIndex];
    },
    findPrevious() {
      const m = matches();
      if (m.length === 0) { activeMatchIndex = -1; notify(); return null; }
      activeMatchIndex = (activeMatchIndex - 1 + m.length) % m.length;
      notify();
      return m[activeMatchIndex];
    },
    replaceCurrent() {
      const m = matches();
      if (m.length === 0) return false;
      const idx = Math.max(0, Math.min(activeMatchIndex, m.length - 1));
      const hit = m[idx];
      const next = currentText.slice(0, hit.start) + replaceQuery + currentText.slice(hit.end);
      api.setText(next);
      return true;
    },
    replaceAll() {
      const m = matches();
      if (m.length === 0) return 0;
      let out = '';
      let cursor = 0;
      for (const hit of m) {
        out += currentText.slice(cursor, hit.start) + replaceQuery;
        cursor = hit.end;
      }
      out += currentText.slice(cursor);
      api.setText(out);
      return m.length;
    },
    async checkRecoveryDraft() {
      if (!draftStore) return null;
      const draft = await draftStore.loadDraft(resolvedDraftId);
      if (draft && typeof draft.content === 'string' && draft.content !== initialContent) {
        recoveryDraft = draft;
        notify();
        return draft;
      }
      return null;
    },
    applyRecoveredDraft() {
      if (!recoveryDraft) return false;
      const recovered = recoveryDraft.content;
      recoveryDraft = null;
      api.setText(recovered);
      return true;
    },
    async discardRecoveryDraft() {
      recoveryDraft = null;
      if (draftStore) await draftStore.deleteDraft(resolvedDraftId);
      notify();
    },
    async flushAutoSave() {
      if (!draftStore || disposed) return { ok: false };
      if (currentText === savedBaseline && !pendingDownload) return { ok: true, skipped: true };
      const res = await draftStore.saveDraft({
        id: resolvedDraftId,
        kind: 'text',
        fileName,
        content: currentText,
        originalFormat,
        isNewCapture,
      });
      if (res.ok) lastAutoSavedAt = res.record.updatedAt;
      notify();
      return res;
    },
    async saveInPlace() {
      if (!fileHandle) return { ok: false, unsupported: true };
      const res = await inPlaceSaveText({ fileHandle, text: currentText, originalFormat });
      if (res.ok) {
        savedBaseline = currentText;
        if (draftStore) await draftStore.deleteDraft(resolvedDraftId);
        statusNotice = { kind: 'savedInPlace', name: res.name || fileName };
      } else {
        statusNotice = { kind: 'saveFailed', reason: res.denied ? 'denied' : (res.error || 'failed') };
      }
      notify();
      return res;
    },
    async saveViaPicker({ userTypedName = '', win = globalThis.window } = {}) {
      const suggestedName = formatCaptureName({
        kind: 'text',
        ext: '.txt',
        date: new Date(now()),
        userTyped: userTypedName,
      });
      const bytes = isNewCapture
        ? encodeNewTextCapture(currentText)
        : encodeTextPreservingFormat(currentText, originalFormat);
      const res = await saveCaptureViaPicker({
        bytes,
        suggestedName,
        mime: 'text/plain',
        ext: '.txt',
        description: 'Text file',
        win,
      });
      if (res.ok) {
        savedBaseline = currentText;
        pendingDownload = null;
        if (draftStore) await draftStore.deleteDraft(resolvedDraftId);
        statusNotice = { kind: 'savedPicker', name: res.name };
      } else {
        await api.flushAutoSave();
        statusNotice = res.cancelled
          ? { kind: 'pickerCancelled' }
          : { kind: 'saveFailed', reason: res.denied ? 'denied' : (res.unsupported ? 'unsupported' : 'failed') };
      }
      notify();
      return res;
    },
    async saveViaDownload({ userTypedName = '', saveBytesFn } = {}) {
      const baseName = formatCaptureName({
        kind: 'text',
        ext: '.txt',
        date: new Date(now()),
        userTyped: userTypedName,
      });
      const bytes = isNewCapture
        ? encodeNewTextCapture(currentText)
        : encodeTextPreservingFormat(currentText, originalFormat);
      const persistRes = await api.flushAutoSave();
      const res = await handoffCaptureViaDownload({
        bytes,
        suggestedName: baseName,
        mime: 'text/plain',
        allocator,
        saveBytesFn,
      });
      pendingDownload = {
        suggestedName: res.suggestedName,
        draftPersisted: persistRes?.persistent === true,
      };
      statusNotice = { kind: 'downloadHandedOff', name: res.suggestedName, draftPersisted: persistRes?.persistent === true };
      notify();
      return { ...res, draftPersisted: persistRes?.persistent === true };
    },
    async confirmDownloadArrival() {
      pendingDownload = null;
      savedBaseline = currentText;
      if (draftStore) await draftStore.deleteDraft(resolvedDraftId);
      statusNotice = { kind: 'downloadConfirmed' };
      notify();
    },
    async discardPendingDownload() {
      pendingDownload = null;
      if (draftStore) await draftStore.deleteDraft(resolvedDraftId);
      statusNotice = { kind: 'draftDiscarded' };
      notify();
    },
    dispose() {
      disposed = true;
      if (autoSaveTimer) {
        clearTimeout(autoSaveTimer);
        autoSaveTimer = null;
      }
    },
  };
  return api;
}
