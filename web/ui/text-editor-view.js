import { parseMarkdownBlocks } from '../app/text-editor.js';
import { saveCapabilities } from '../data/capture-output.js';
import { saveBytes } from '../data/file-download.js';
import { commandButton, element, markUnavailable } from './components.js';

// Inline TXT / Markdown editor view (matrix row 96, F096): undo/redo, live find/replace,
// safe DOM-rendered Markdown preview, 5 s auto-save status & recovery banner, confirmed
// in-place save, single-file save picker, and disclosed browser download hand-off.

function fill(text, values) {
  return String(text ?? '').replace(/\{(\w+)\}/gu, (match, name) => String(values[name] ?? match));
}

function renderInlineNodes(inlines) {
  return inlines.map((tok) => {
    if (tok.type === 'code') return element('code', { text: tok.text });
    if (tok.type === 'strong') return element('strong', { text: tok.text });
    if (tok.type === 'em') return element('em', { text: tok.text });
    if (tok.type === 'link') return element('a', { href: tok.href, target: '_blank', rel: 'noopener noreferrer', text: tok.text });
    return document.createTextNode(tok.text);
  });
}

function renderMarkdownDom(container, markdown) {
  const blocks = parseMarkdownBlocks(markdown);
  const nodes = blocks.map((b) => {
    if (b.type === 'heading') return element(`h${Math.min(6, Math.max(1, b.level))}`, {}, renderInlineNodes(b.inlines));
    if (b.type === 'code') return element('pre', {}, [element('code', { text: b.text })]);
    if (b.type === 'hr') return element('hr');
    if (b.type === 'blockquote') return element('blockquote', {}, renderInlineNodes(b.inlines));
    if (b.type === 'list') {
      return element(b.ordered ? 'ol' : 'ul', {}, b.items.map((item) => element('li', {}, renderInlineNodes(item))));
    }
    return element('p', {}, renderInlineNodes(b.inlines));
  });
  container.replaceChildren(...nodes);
}

export function createTextEditorView({
  session,
  editorStrings,
  onSavePrivateNote = null,
  onClose = null,
}) {
  const es = editorStrings;
  const caps = saveCapabilities();
  let previewMode = false;

  const statusLine = element('p', { class: 'editor-note-banner', role: 'status' });
  const recoveryBar = element('div', { class: 'command-row', hidden: true });
  const downloadBar = element('div', { class: 'command-row', hidden: true });

  const undoBtn = commandButton({ id: 'textEditor.undo', label: es.undoEdit, onActivate: () => session.undo() });
  const redoBtn = commandButton({ id: 'textEditor.redo', label: es.redoEdit, onActivate: () => session.redo() });
  const previewBtn = commandButton({
    id: 'textEditor.preview',
    label: es.previewMarkdown,
    onActivate: () => {
      previewMode = !previewMode;
      sync(session.snapshot());
    },
  });

  const findInput = element('input', {
    id: 'text-editor-find',
    type: 'search',
    class: 'text-field',
    placeholder: es.findPlaceholder,
    'aria-label': es.findPlaceholder,
  });
  findInput.addEventListener('input', () => session.setFindQuery(findInput.value));

  const replaceInput = element('input', {
    id: 'text-editor-replace',
    type: 'text',
    class: 'text-field',
    placeholder: es.replacePlaceholder,
    'aria-label': es.replacePlaceholder,
  });
  replaceInput.addEventListener('input', () => session.setReplaceQuery(replaceInput.value));

  const caseBox = element('input', { id: 'text-editor-case', type: 'checkbox', class: 'boolean-check' });
  caseBox.addEventListener('change', () => session.setCaseSensitive(caseBox.checked));

  const matchBadge = element('span', { class: 'explanation', text: es.noMatches });

  const textarea = element('textarea', {
    id: 'text-editor-body',
    class: 'text-editor-area',
    'aria-label': es.editText,
    spellcheck: 'true',
  });
  textarea.addEventListener('input', () => session.setText(textarea.value));

  const previewNode = element('div', { class: 'text-editor-preview', hidden: true });

  const nameInput = element('input', {
    id: 'text-editor-filename',
    type: 'text',
    class: 'text-field',
    placeholder: es.fileNameHint,
    'aria-label': es.fileNameLabel,
  });

  const saveInPlaceBtn = commandButton({
    id: 'textEditor.saveInPlace',
    label: es.saveInPlace,
    rank: 'primary',
    onActivate: async () => {
      if (onSavePrivateNote) await onSavePrivateNote(session.snapshot().content);
      else await session.saveInPlace();
    },
  });
  const snap0 = session.snapshot();
  const wrappedSaveBtn = (!onSavePrivateNote && !snap0.isNewCapture && !snap0.hasWritableHandle)
    ? markUnavailable(saveInPlaceBtn, es.editorReadOnlySaveUnavailable)
    : saveInPlaceBtn;

  let pickerBtn = commandButton({
    id: 'textEditor.savePicker',
    label: es.saveViaPicker,
    rank: snap0.isNewCapture ? 'primary' : 'ordinary',
    onActivate: () => session.saveViaPicker({ userTypedName: nameInput.value }),
  });
  if (!caps.savePicker) pickerBtn = markUnavailable(pickerBtn, es.editorPickerUnavailable);

  const downloadBtn = commandButton({
    id: 'textEditor.download',
    label: es.downloadHandOff,
    onActivate: () => session.saveViaDownload({ userTypedName: nameInput.value, saveBytesFn: saveBytes }),
  });

  const root = element('div', { class: 'text-editor' }, [
    element('div', { class: 'text-editor-toolbar' }, [
      undoBtn,
      redoBtn,
      snap0.isMarkdown ? previewBtn : null,
      onClose ? commandButton({ id: 'textEditor.close', label: es.closeEditor, rank: 'secondary', onActivate: onClose }) : null,
    ]),
    recoveryBar,
    element('div', { class: 'text-editor-findbar' }, [
      findInput,
      replaceInput,
      element('label', { class: 'choice-option', for: 'text-editor-case' }, [caseBox, element('span', { text: es.caseSensitiveLabel })]),
      commandButton({
        id: 'textEditor.findPrev',
        label: es.findPrev,
        onActivate: () => {
          const hit = session.findPrevious();
          if (hit) { textarea.focus(); textarea.setSelectionRange(hit.start, hit.end); }
        },
      }),
      commandButton({
        id: 'textEditor.findNext',
        label: es.findNext,
        onActivate: () => {
          const hit = session.findNext();
          if (hit) { textarea.focus(); textarea.setSelectionRange(hit.start, hit.end); }
        },
      }),
      commandButton({ id: 'textEditor.replaceOne', label: es.replaceOne, onActivate: () => session.replaceCurrent() }),
      commandButton({ id: 'textEditor.replaceAll', label: es.replaceAll, onActivate: () => session.replaceAll() }),
      matchBadge,
    ]),
    textarea,
    previewNode,
    snap0.isNewCapture ? element('div', { class: 'local-field' }, [element('label', { for: 'text-editor-filename', text: es.fileNameLabel }), nameInput]) : null,
    element('div', { class: 'text-editor-savebar' }, [
      (!snap0.isNewCapture || onSavePrivateNote) ? wrappedSaveBtn : null,
      pickerBtn,
      downloadBtn,
    ]),
    downloadBar,
    statusLine,
  ]);

  function sync(snap) {
    if (textarea.value !== snap.content) textarea.value = snap.content;
    undoBtn.disabled = !snap.canUndo;
    redoBtn.disabled = !snap.canRedo;
    previewBtn.textContent = previewMode ? es.rawText : es.previewMarkdown;
    textarea.hidden = previewMode;
    previewNode.hidden = !previewMode;
    if (previewMode) renderMarkdownDom(previewNode, snap.content);

    matchBadge.textContent = snap.matches.length > 0
      ? fill(es.matchCount, { current: snap.activeMatchIndex + 1, total: snap.matches.length })
      : es.noMatches;

    if (snap.recoveryDraft) {
      recoveryBar.hidden = false;
      recoveryBar.replaceChildren(
        element('span', { text: es.recoveryFound }),
        commandButton({ id: 'textEditor.restoreDraft', label: es.restoreDraft, rank: 'primary', onActivate: () => session.applyRecoveredDraft() }),
        commandButton({ id: 'textEditor.discardRecovered', label: es.discardDraft, rank: 'secondary', onActivate: () => session.discardRecoveryDraft() }),
      );
    } else {
      recoveryBar.hidden = true;
      recoveryBar.replaceChildren();
    }

    if (snap.pendingDownload) {
      downloadBar.hidden = false;
      downloadBar.replaceChildren(
        commandButton({ id: 'textEditor.confirmDownload', label: es.confirmDownloadArrival, rank: 'primary', onActivate: () => session.confirmDownloadArrival() }),
        commandButton({ id: 'textEditor.retryDownload', label: es.retryDownload, onActivate: () => session.saveViaDownload({ userTypedName: nameInput.value, saveBytesFn: saveBytes }) }),
        commandButton({ id: 'textEditor.discardDownload', label: es.discardDraft, rank: 'secondary', onActivate: () => session.discardPendingDownload() }),
      );
    } else {
      downloadBar.hidden = true;
      downloadBar.replaceChildren();
    }

    let statusText = '';
    if (snap.statusNotice?.kind === 'savedInPlace') statusText = fill(es.editorSavedOverOriginal, { name: snap.statusNotice.name });
    else if (snap.statusNotice?.kind === 'savedPicker') statusText = fill(es.editorSavedPicker, { name: snap.statusNotice.name });
    else if (snap.statusNotice?.kind === 'downloadHandedOff') statusText = fill(es.editorDownloadDisclosed, { name: snap.statusNotice.name });
    else if (snap.dirty) statusText = es.autoSavePending;
    else if (snap.lastAutoSavedAt) statusText = es.autoSaveSaved;
    statusLine.textContent = statusText;
    statusLine.hidden = statusText === '';
  }

  sync(snap0);
  session.checkRecoveryDraft();

  return {
    root,
    sync,
    dispose() {
      session.dispose();
    },
  };
}
