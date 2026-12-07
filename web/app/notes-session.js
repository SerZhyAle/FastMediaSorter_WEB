import {
  encodeNewTextCapture,
  formatCaptureName,
  handoffCaptureViaDownload,
  saveCaptureViaPicker,
} from '../data/capture-output.js';
import { ensureWritable } from '../data/local-move.js';
import { log } from '../data/log.js';

// Notes manager session (matrix row 160, F160; CAPTURE-OUTPUT 0.9 rule 9 + 0.11 Part A rule 3):
// lists notes newest-first with caption + one-line excerpt from the first two non-blank lines,
// filters on caption and body, creates notes in browser-private storage (immediately visible),
// supports optional connected folder in-place edits, share, export, and confirmed delete.

export const NOTE_PREVIEW_MAX_CHARS = 200;

function filenameStem(fileName) {
  const clean = String(fileName || '');
  const dot = clean.lastIndexOf('.');
  return dot > 0 ? clean.slice(0, dot) : clean;
}

export function extractNotePreview(content, fileName = '', { maxChars = NOTE_PREVIEW_MAX_CHARS } = {}) {
  const lines = String(content ?? '').replace(/\r\n/gu, '\n').replace(/\r/gu, '\n').split('\n');
  const nonBlank = [];
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    nonBlank.push(trimmed.slice(0, maxChars));
    if (nonBlank.length >= 2) break;
  }
  const fallback = filenameStem(fileName).slice(0, maxChars);
  return {
    caption: nonBlank[0] ?? fallback,
    excerpt: nonBlank[1] ?? '',
  };
}

export function createNotesSession({
  store,
  allocator = null,
  now = Date.now,
  onChange = null,
} = {}) {
  const state = {
    notes: [],
    filtered: [],
    filter: '',
    activeId: null,
    activeNote: null,
    selectionMode: false,
    selectedIds: new Set(),
    folderHandle: null,
    folderName: '',
    folderWritable: false,
    loading: false,
    statusNotice: null,
  };

  function pruneSelection() {
    if (state.selectedIds.size === 0) return;
    const visibleIds = new Set(state.filtered.map((item) => item.id));
    for (const id of [...state.selectedIds]) {
      if (!visibleIds.has(id)) state.selectedIds.delete(id);
    }
  }

  function applyFilter() {
    const q = state.filter.trim().toLowerCase();
    const sorted = [...state.notes].sort((a, b) => (b.lastModified - a.lastModified) || b.name.localeCompare(a.name));
    state.filtered = q
      ? sorted.filter((item) => {
          const body = String(item.content ?? item.previewText ?? '');
          return item.name.toLowerCase().includes(q)
            || String(item.caption ?? '').toLowerCase().includes(q)
            || String(item.excerpt ?? '').toLowerCase().includes(q)
            || body.toLowerCase().includes(q);
        })
      : sorted;
    state.notes = sorted;
    pruneSelection();
  }

  function notify() {
    onChange?.({
      ...state,
      notes: [...state.notes],
      filtered: [...state.filtered],
      selectedIds: new Set(state.selectedIds),
    });
  }

  async function hydrateNoteContent(note) {
    if (!note || !note.isPrefixOnly || note.storage !== 'folder' || typeof store.readFolderNoteFull !== 'function') {
      return note;
    }
    const res = await store.readFolderNoteFull(state.folderHandle, note.handle || note.name);
    if (!res.ok) return note;
    note.content = res.content;
    note.format = res.format;
    note.isPrefixOnly = false;
    const preview = extractNotePreview(res.content, note.name);
    note.caption = preview.caption;
    note.excerpt = preview.excerpt;
    return note;
  }

  async function hydratePrefixNotesForSearch() {
    const pending = state.notes.filter((n) => n.isPrefixOnly && n.storage === 'folder');
    if (pending.length === 0) return;
    await Promise.all(pending.map((n) => hydrateNoteContent(n)));
    applyFilter();
    notify();
  }

  return {
    state,
    async init() {
      const savedHandle = await store.loadFolderHandle();
      if (savedHandle) {
        state.folderHandle = savedHandle;
        state.folderName = savedHandle.name || '';
      }
      await this.refresh();
    },
    async refresh() {
      state.loading = true;
      notify();
      try {
        const privateNotes = await store.listPrivateNotes();
        let folderNotes = [];
        if (state.folderHandle) {
          try {
            const writable = await ensureWritable(state.folderHandle);
            state.folderWritable = writable;
            const fullBody = state.filter.trim().length > 0;
            folderNotes = await store.listFolderNotes(state.folderHandle, { fullBody });
          } catch (error) {
            log.warn(`notes folder refresh failed (${error && error.name})`);
            state.folderWritable = false;
          }
        }
        state.notes = [...privateNotes, ...folderNotes].map((n) => ({
          ...n,
          ...extractNotePreview(n.previewText ?? n.content, n.name),
        }));
        applyFilter();
        if (state.activeId) {
          state.activeNote = state.notes.find((n) => n.id === state.activeId) ?? null;
          if (!state.activeNote) state.activeId = null;
        }
      } finally {
        state.loading = false;
        notify();
      }
    },
    setFilter(query) {
      state.filter = String(query ?? '');
      applyFilter();
      notify();
      if (state.filter.trim().length > 0 && state.notes.some((n) => n.isPrefixOnly)) {
        hydratePrefixNotesForSearch().catch((error) => log.warn(`notes search hydration failed (${error && error.name})`));
      }
    },
    enterSelectionMode(initialId = null) {
      state.selectionMode = true;
      if (initialId && state.filtered.some((n) => n.id === initialId)) {
        state.selectedIds.add(initialId);
      }
      pruneSelection();
      notify();
    },
    exitSelectionMode() {
      state.selectionMode = false;
      state.selectedIds.clear();
      notify();
    },
    toggleSelect(id) {
      if (!state.selectionMode) state.selectionMode = true;
      if (state.selectedIds.has(id)) state.selectedIds.delete(id);
      else if (state.filtered.some((n) => n.id === id)) state.selectedIds.add(id);
      notify();
    },
    selectAllVisible() {
      state.selectionMode = true;
      for (const item of state.filtered) state.selectedIds.add(item.id);
      notify();
    },
    clearSelection() {
      state.selectedIds.clear();
      notify();
    },
    async createNote() {
      const existingNames = new Set(state.notes.map((n) => n.name.toLowerCase()));
      const baseName = formatCaptureName({ kind: 'text', ext: '.txt', date: new Date(now()) });
      const allocated = allocator
        ? await allocator.allocate(baseName, async (cand) => existingNames.has(cand.toLowerCase()))
        : { name: baseName, ordinal: 1 };
      const id = `private:${allocated.name}`;
      const res = await store.putPrivateNote({
        id,
        name: allocated.name,
        content: '',
        lastModified: now(),
      });
      if (!res.ok) {
        state.statusNotice = { kind: 'error', reason: res.error || 'failed' };
        notify();
        return null;
      }
      await this.refresh();
      this.openNote(id);
      return state.activeNote;
    },
    openNote(id) {
      state.activeId = id;
      state.activeNote = state.notes.find((n) => n.id === id) ?? null;
      notify();
      if (state.activeNote?.isPrefixOnly) {
        hydrateNoteContent(state.activeNote)
          .then(() => {
            if (state.activeId === id) notify();
          })
          .catch((error) => log.warn(`note full load failed (${error && error.name})`));
      }
      return state.activeNote;
    },
    closeNote() {
      state.activeId = null;
      state.activeNote = null;
      notify();
    },
    async saveNoteContent(id, content) {
      const note = state.notes.find((n) => n.id === id);
      if (!note) return { ok: false, error: 'missing' };
      if (note.storage === 'folder' && state.folderHandle) {
        const res = await store.saveFolderNoteInPlace(state.folderHandle, note.name, content, note.format);
        if (res.ok) {
          await this.refresh();
          state.statusNotice = { kind: 'savedInPlace', name: note.name };
          notify();
        }
        return res;
      }
      const res = await store.putPrivateNote({
        id: note.id,
        name: note.name,
        content,
        lastModified: now(),
      });
      if (res.ok) {
        await this.refresh();
        state.statusNotice = { kind: 'savedPrivate', name: note.name };
        notify();
      }
      return res;
    },
    async deleteNote(id) {
      const note = state.notes.find((n) => n.id === id);
      if (!note) return { ok: false };
      let ok = false;
      if (note.storage === 'folder' && state.folderHandle) {
        const res = await store.deleteFolderNote(state.folderHandle, note.name);
        ok = res.ok;
      } else {
        ok = await store.deletePrivateNote(note.id);
      }
      if (ok) {
        state.selectedIds.delete(id);
        if (state.activeId === id) {
          state.activeId = null;
          state.activeNote = null;
        }
        await this.refresh();
        state.statusNotice = { kind: 'deleted', name: note.name };
        notify();
      }
      return { ok };
    },
    async deleteSelectedNotes() {
      pruneSelection();
      const visibleIds = new Set(state.filtered.map((n) => n.id));
      const targets = [...state.selectedIds]
        .filter((id) => visibleIds.has(id))
        .map((id) => state.notes.find((n) => n.id === id))
        .filter(Boolean);
      let deleted = 0;
      let failed = 0;
      for (const note of targets) {
        let ok = false;
        if (note.storage === 'folder' && state.folderHandle) {
          const res = await store.deleteFolderNote(state.folderHandle, note.name);
          ok = res.ok;
        } else {
          ok = await store.deletePrivateNote(note.id);
        }
        if (ok) {
          deleted += 1;
          state.selectedIds.delete(note.id);
          if (state.activeId === note.id) {
            state.activeId = null;
            state.activeNote = null;
          }
        } else {
          failed += 1;
        }
      }
      state.selectionMode = false;
      state.selectedIds.clear();
      await this.refresh();
      if (deleted > 0) {
        state.statusNotice = { kind: 'deletedBatch', count: deleted };
        notify();
      }
      return { ok: failed === 0, deleted, failed };
    },
    async exportNote(id, { mode = 'picker', win = globalThis.window, saveBytesFn } = {}) {
      const note = state.notes.find((n) => n.id === id);
      if (!note) return { ok: false };
      await hydrateNoteContent(note);
      const bytes = encodeNewTextCapture(note.content ?? note.previewText ?? '');
      if (mode === 'picker') {
        const res = await saveCaptureViaPicker({
          bytes,
          suggestedName: note.name,
          mime: 'text/plain',
          ext: '.txt',
          description: 'Text note',
          win,
        });
        if (res.ok) state.statusNotice = { kind: 'exportedPicker', name: res.name };
        notify();
        return res;
      }
      const res = await handoffCaptureViaDownload({
        bytes,
        suggestedName: note.name,
        mime: 'text/plain',
        allocator,
        saveBytesFn,
      });
      state.statusNotice = { kind: 'exportedDownload', name: res.suggestedName };
      notify();
      return res;
    },
    async shareNote(id, { shareFile, shareText } = {}) {
      const note = state.notes.find((n) => n.id === id);
      if (!note) return { ok: false };
      await hydrateNoteContent(note);
      const body = note.content ?? note.previewText ?? '';
      if (typeof shareFile === 'function' && typeof File === 'function') {
        const file = new File([encodeNewTextCapture(body)], note.name, { type: 'text/plain' });
        return shareFile(file);
      }
      if (typeof shareText === 'function') {
        return shareText({ title: note.caption || note.name, text: body });
      }
      return { ok: false, unsupported: true };
    },
    async connectFolder(win = globalThis.window) {
      if (typeof win?.showDirectoryPicker !== 'function') {
        return { ok: false, unsupported: true };
      }
      try {
        const handle = await win.showDirectoryPicker({ id: 'fms-web-notes', mode: 'readwrite' });
        await store.saveFolderHandle(handle);
        state.folderHandle = handle;
        state.folderName = handle.name || '';
        state.folderWritable = true;
        await this.refresh();
        return { ok: true, name: state.folderName };
      } catch (error) {
        if (error?.name === 'AbortError') return { ok: false, cancelled: true };
        return { ok: false, error: error?.name || 'Error' };
      }
    },
    async disconnectFolder() {
      await store.clearFolderHandle();
      state.folderHandle = null;
      state.folderName = '';
      state.folderWritable = false;
      await this.refresh();
    },
  };
}
