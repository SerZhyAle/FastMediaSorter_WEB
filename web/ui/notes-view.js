import { createTextEditorSession } from '../app/text-editor.js';
import { saveCapabilities } from '../data/capture-output.js';
import { saveBytes } from '../data/file-download.js';
import { commandButton, element, markUnavailable } from './components.js';
import { buildConfirmActionDialog } from './file-ops-dialogs.js';
import { createTextEditorView } from './text-editor-view.js';

// Notes manager surface (#/notes, matrix row 160 / F160): newest-first note list with caption +
// one-line excerpt, live caption & body filter, one-tap creation, browser-private storage disclosure,
// optional Documents/Notes folder connection, share, export, confirmed delete, and inline editor.

function fill(text, values) {
  return String(text ?? '').replace(/\{(\w+)\}/gu, (match, name) => String(values[name] ?? match));
}

export function createNotesView({
  session,
  strings,
  editorStrings,
  locale,
  format,
  draftStore = null,
  allocator = null,
  shareFile = null,
  shareText = null,
}) {
  const es = editorStrings;
  const caps = saveCapabilities();
  let pendingDeleteNote = null;
  let pendingBatchDelete = false;
  let activeEditorView = null;
  let mountedNoteId = null;
  let mountedNoteHydrated = false;

  const filterInput = element('input', {
    id: 'notes-filter',
    type: 'search',
    class: 'text-field',
    placeholder: es.notesFilterPlaceholder,
    'aria-label': es.notesFilterLabel,
  });
  filterInput.addEventListener('input', () => session.setFilter(filterInput.value));

  const newBtn = commandButton({
    id: 'notes.new',
    label: es.notesNew,
    rank: 'primary',
    onActivate: () => session.createNote(),
  });

  const selectModeBtn = commandButton({
    id: 'notes.selectMode',
    label: es.notesSelectMode,
    rank: 'secondary',
    onActivate: () => {
      if (session.state.selectionMode) session.exitSelectionMode();
      else session.enterSelectionMode();
    },
  });

  const connectBtn = commandButton({
    id: 'notes.connectFolder',
    label: es.notesConnectFolder,
    onActivate: async () => {
      if (session.state.folderHandle) await session.disconnectFolder();
      else await session.connectFolder();
    },
  });
  const folderControl = caps.directoryPicker ? connectBtn : markUnavailable(connectBtn, es.notesFolderUnavailable);

  const selectedCountLabel = element('span', { class: 'explanation' });
  const selectAllBtn = commandButton({
    id: 'notes.selectAll',
    label: es.notesSelectAll,
    onActivate: () => session.selectAllVisible(),
  });
  const deleteSelectedBtn = commandButton({
    id: 'notes.deleteSelected',
    label: es.notesDeleteSelected,
    rank: 'danger',
    onActivate: () => {
      if (session.state.selectedIds.size === 0) return;
      pendingDeleteNote = null;
      pendingBatchDelete = true;
      drawConfirm();
    },
  });
  const exitSelectBtn = commandButton({
    id: 'notes.exitSelect',
    label: es.notesExitSelect,
    rank: 'secondary',
    onActivate: () => session.exitSelectionMode(),
  });
  const selectionBar = element('div', { class: 'notes-selection-bar', hidden: true }, [
    selectedCountLabel,
    selectAllBtn,
    deleteSelectedBtn,
    exitSelectBtn,
  ]);

  const disclosure = element('p', { class: 'editor-note-banner', text: es.notesPrivateDisclosure });
  const statusLine = element('p', { class: 'editor-note-banner', role: 'status', hidden: true });
  const confirmHost = element('div', { class: 'notes-confirm-host' });
  const listNode = element('ul', { class: 'notes-list uk-list-frame', 'aria-label': es.notesTitle });
  const editorHost = element('div', { class: 'notes-editor-host' });

  const root = element('div', { class: 'notes-surface' }, [
    disclosure,
    element('div', { class: 'notes-toolbar' }, [
      newBtn,
      selectModeBtn,
      folderControl,
      element('div', { class: 'local-field' }, [element('label', { for: 'notes-filter', text: es.notesFilterLabel }), filterInput]),
    ]),
    selectionBar,
    statusLine,
    confirmHost,
    element('div', { class: 'notes-layout' }, [listNode, editorHost]),
  ]);

  function drawConfirm() {
    if (pendingBatchDelete) {
      const count = session.state.selectedIds.size;
      if (count === 0) {
        pendingBatchDelete = false;
        confirmHost.replaceChildren();
        return;
      }
      const dlg = buildConfirmActionDialog({
        title: fill(es.notesConfirmBatchDeleteTitle, { count }),
        confirmLabel: es.notesConfirmBatchDeleteAction,
        strings,
        onCancel: () => {
          pendingBatchDelete = false;
          drawConfirm();
        },
        onConfirm: async () => {
          pendingBatchDelete = false;
          drawConfirm();
          await session.deleteSelectedNotes();
        },
      });
      confirmHost.replaceChildren(dlg);
      dlg.querySelector('[data-command="confirm.cancel"]')?.focus();
      return;
    }
    if (!pendingDeleteNote) {
      confirmHost.replaceChildren();
      return;
    }
    const target = pendingDeleteNote;
    const dlg = buildConfirmActionDialog({
      title: fill(es.notesConfirmDeleteTitle, { name: target.caption || target.name }),
      hint: target.name,
      confirmLabel: es.notesConfirmDeleteAction,
      strings,
      onCancel: () => {
        pendingDeleteNote = null;
        drawConfirm();
      },
      onConfirm: async () => {
        pendingDeleteNote = null;
        drawConfirm();
        await session.deleteNote(target.id);
      },
    });
    confirmHost.replaceChildren(dlg);
    dlg.querySelector('[data-command="confirm.cancel"]')?.focus();
  }

  function mountEditor(note) {
    if (!note) {
      if (activeEditorView) {
        activeEditorView.dispose();
        activeEditorView = null;
      }
      mountedNoteId = null;
      mountedNoteHydrated = false;
      editorHost.replaceChildren();
      return;
    }
    const isHydrated = !note.isPrefixOnly;
    if (mountedNoteId === note.id && mountedNoteHydrated === isHydrated && activeEditorView) return;
    if (activeEditorView) activeEditorView.dispose();
    mountedNoteId = note.id;
    mountedNoteHydrated = isHydrated;

    let textView = null;
    const textSession = createTextEditorSession({
      fileName: note.name,
      content: note.content ?? note.previewText ?? '',
      originalFormat: note.format || { encoding: 'utf-8', bom: false, eol: '\n' },
      isNewCapture: false,
      isMarkdown: note.name.toLowerCase().endsWith('.md'),
      fileHandle: note.handle ?? null,
      draftId: `note:${note.id}`,
      draftStore,
      allocator,
      onChange: (snap) => textView?.sync(snap),
    });
    textView = createTextEditorView({
      session: textSession,
      editorStrings: es,
      onSavePrivateNote: (text) => session.saveNoteContent(note.id, text),
      onClose: () => session.closeNote(),
    });
    activeEditorView = textView;
    editorHost.replaceChildren(textView.root);
  }

  function handleEscape() {
    if (pendingBatchDelete || pendingDeleteNote) {
      pendingBatchDelete = false;
      pendingDeleteNote = null;
      drawConfirm();
      return true;
    }
    if (session.state.selectionMode) {
      session.exitSelectionMode();
      selectModeBtn.focus();
      return true;
    }
    return false;
  }

  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && handleEscape()) {
      event.preventDefault();
      event.stopPropagation();
    }
  });

  function renderState() {
    const st = session.state;
    if (caps.directoryPicker) {
      connectBtn.querySelector('.command-caption').textContent = st.folderHandle ? es.notesDisconnectFolder : es.notesConnectFolder;
    }
    selectModeBtn.querySelector('.command-caption').textContent = st.selectionMode ? es.notesExitSelect : es.notesSelectMode;
    selectModeBtn.setAttribute('aria-pressed', String(Boolean(st.selectionMode)));
    selectionBar.hidden = !st.selectionMode;
    if (st.selectionMode) {
      selectedCountLabel.textContent = fill(es.notesSelectedCount, { count: st.selectedIds.size });
      deleteSelectedBtn.disabled = st.selectedIds.size === 0;
      selectAllBtn.disabled = st.filtered.length === 0;
    }
    if (filterInput.value !== st.filter) filterInput.value = st.filter;

    if (st.statusNotice?.kind === 'savedPrivate') statusLine.textContent = fill(es.notesSavedPrivate, { name: st.statusNotice.name });
    else if (st.statusNotice?.kind === 'savedInPlace') statusLine.textContent = fill(es.notesSavedInPlace, { name: st.statusNotice.name });
    else if (st.statusNotice?.kind === 'deleted') statusLine.textContent = fill(es.notesDeleted, { name: st.statusNotice.name });
    else if (st.statusNotice?.kind === 'deletedBatch') statusLine.textContent = fill(es.notesDeletedBatch, { count: st.statusNotice.count });
    else if (st.folderHandle) statusLine.textContent = fill(es.notesFolderConnected, { name: st.folderName });
    else statusLine.textContent = '';
    statusLine.hidden = statusLine.textContent === '';

    if (st.filtered.length === 0) {
      listNode.replaceChildren(element('li', { class: 'explanation', text: es.notesEmpty }));
    } else {
      listNode.replaceChildren(...st.filtered.map((note) => {
        const selected = st.selectionMode && st.selectedIds.has(note.id);
        const selectBox = st.selectionMode
          ? element('input', {
              type: 'checkbox',
              class: 'boolean-check',
              'aria-label': fill(es.notesSelectItemLabel, { name: note.caption || note.name }),
            })
          : null;
        if (selectBox) {
          selectBox.checked = selected;
          selectBox.addEventListener('change', () => session.toggleSelect(note.id));
        }
        const exportBtn = caps.savePicker
          ? commandButton({ id: 'notes.exportPicker', label: es.notesExportPicker, rank: 'secondary', onActivate: () => session.exportNote(note.id, { mode: 'picker' }) })
          : commandButton({ id: 'notes.exportDownload', label: es.notesExportDownload, rank: 'secondary', onActivate: () => session.exportNote(note.id, { mode: 'download', saveBytesFn: saveBytes }) });
        return element('li', { class: `notes-card${st.activeId === note.id ? ' is-active' : ''}${selected ? ' is-selected' : ''}` }, [
          element('div', { class: 'notes-card-header' }, [
            selectBox,
            element('p', { class: 'notes-card-caption', text: note.caption || note.name }),
          ]),
          note.excerpt ? element('p', { class: 'notes-card-excerpt', text: note.excerpt }) : null,
          element('p', { class: 'notes-card-meta', text: `${note.name} - ${format.date(note.lastModified, locale())}` }),
          element('div', { class: 'command-row' }, [
            commandButton({ id: 'notes.open', label: es.notesOpen, onActivate: () => session.openNote(note.id) }),
            commandButton({ id: 'notes.share', label: es.notesShare, rank: 'secondary', onActivate: () => session.shareNote(note.id, { shareFile, shareText }) }),
            exportBtn,
            commandButton({
              id: 'notes.delete',
              label: es.notesDelete,
              rank: 'secondary',
              onActivate: () => {
                pendingBatchDelete = false;
                pendingDeleteNote = note;
                drawConfirm();
              },
            }),
          ]),
        ]);
      }));
    }
    mountEditor(st.activeNote);
  }

  renderState();
  return {
    root,
    handleEscape,
    update: renderState,
    dispose() {
      if (activeEditorView) {
        activeEditorView.dispose();
        activeEditorView = null;
      }
    },
  };
}
