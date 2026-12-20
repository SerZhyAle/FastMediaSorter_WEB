import { saveBytes } from '../data/file-download.js';
import { log } from '../data/log.js';
import { getCompareStrings } from '../app/compare-strings.js';
import { getLocalFilterStrings } from '../app/local-filter-strings.js';
import { countActiveMetaFilters, hasAnyActiveFilter } from '../app/metadata-filter.js';
import { commandButton, element, glyph, markUnavailable, markUnavailableGroup } from './components.js';
import { arrangeCommands, LOCAL_OPS_COMMAND_GROUPS } from './command-groups.js';
import {
  attachManualReorder,
  buildEmptyFiltersNotice,
  buildMetaFiltersPanel,
  hasReorderDragType,
  syncMetaFiltersPanel,
} from './local-filters-panel.js';
import {
  buildBatchRenameDialog,
  buildConfirmActionDialog,
  buildFileToolsPanel,
  buildNewFolderDialog,
  buildTrashPanel,
} from './file-ops-dialogs.js';
import {
  buildBatchBar,
  buildConfirmDeleteDialog,
  buildLocalOptionsPanel,
  buildRecentPanel,
  computeSwipeState,
  downloadFilesList,
  rectsIntersect,
} from './local-panels.js';
import { createCompareView } from './compare-view.js';
import { createTextEditorSession } from '../app/text-editor.js';
import { getSecureStrings } from '../app/secure-strings.js';
import { getSharingStrings } from '../app/sharing-strings.js';
import { normalizeIncomingShare, prepareOutboundPlan } from '../app/sharing.js';
import { savedSourceForFragment } from '../app/surfaces.js';
import { buildIncomingShareDialog, buildSendToDialog } from './share-dialogs.js';
import { createViewerPane } from './viewer-pane.js';
import { buildOpenUrlDialog } from './open-url-dialog.js';
import { openImageEditorModal } from './image-editor-view.js';
import { createTextEditorView } from './text-editor-view.js';
import {
  buildFdSecOpenDialog,
  buildFdSecPackUnpackDialog,
  buildSourcePinManageDialog,
  buildSourcePinUnlockDialog,
} from './secure-dialogs.js';

// The local surface: open controls, recent folders, launch banner, batch bar, collapsible local
// options, listing choices, folder path, folder list (with multi-select, rubber-band and row
// swipe) and the viewer side by side on one work screen.

const badgeKeys = Object.freeze({ VIDEO: 'badgeVideo', AUDIO: 'badgeAudio' });
const kindLabels = Object.freeze({ image: 'kindImage', video: 'kindVideo', audio: 'kindAudio', other: 'kindOther' });
const listKeys = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);

function fill(text, values) {
  return text.replace(/\{(\w+)\}/gu, (match, name) => String(values[name] ?? match));
}

function isEditable(node) {
  return node instanceof HTMLElement && (node.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(node.tagName));
}

function isActivatable(node) {
  return node instanceof HTMLElement && ['BUTTON', 'A', 'VIDEO', 'AUDIO', 'SUMMARY'].includes(node.tagName);
}

export function createLocalView({
  browser,
  sorter,
  slideshow,
  fileOps = null,
  wakeLock = null,
  backdropStore = null,
  strings,
  locale,
  format,
  viewerCommand,
  destinationSlot,
  destinationCopySlot = null,
  slots,
  chords,
  copyText,
  shareFile,
  fileHandlingInfo,
  editorStrings = null,
  readerStrings = null,
  getDecodeCacheBudgetMb = () => 0,
  captureStrings = null,
  ocrSession = null,
  ocrStrings = null,
  draftStore = null,
  allocator = null,
  onOpenNotes = null,
  onOpenCapture = null,
  localSecurity = null,
  secureStrings = null,
  sharingStrings = null,
  shareTargetInfo = null,
  onShareSystem = null,
  onPrint = null,
  onSaveIncomingToFolder = null,
  pendingIncomingShare = null,
  onConsumePendingIncoming = null,
}) {
  const { state } = browser;
  const s = { ...strings, ...getLocalFilterStrings(locale()) };
  strings = s;
  const compareStrings = getCompareStrings(locale());
  const secStr = secureStrings ?? getSecureStrings(locale());
  const shStr = sharingStrings ?? getSharingStrings(locale());
  const fdsec = localSecurity?.fdsec ?? null;
  const sourcePin = localSecurity?.sourcePin ?? null;
  let activeDialog = null; // null | 'mkdir' | 'batchRename' | 'trash' | 'tools' | 'openUrl' | 'secureTools' | { kind: 'fdsecOpen' | 'pinManage' | 'permDelete' | 'undoFolderCopy' | 'sendTo' | 'incomingShare' }
  let activeEditorModal = null;
  const viewer = createViewerPane({
    browser,
    sorter,
    slideshow,
    fileOps,
    wakeLock,
    backdropStore,
    slots,
    strings: s,
    compareStrings,
    editorStrings,
    readerStrings,
    getDecodeCacheBudgetMb,
    captureStrings,
    ocrSession,
    ocrStrings,
    draftStore,
    allocator,
    chords,
    locale,
    format,
    copyText,
    fdsec,
    secureStrings: secStr,
    onOpenSecureEntry: async (entry) => {
      const file = await browser.ensureEntryFile(entry);
      if (!file) return;
      activeDialog = { kind: 'fdsecOpen', file };
      drawDialog();
    },
    onForgetTabPassword: () => {
      fdsec?.forgetTabPassword();
      setNotice(secStr.fdsecTabPasswordCleared);
      drawOpsBar();
      viewer.update('all');
    },
    onRequestTrashCurrent: () => {
      const entry = browser.current();
      if (entry) fileOps?.trashEntries([entry]);
    },
    onCompareWithNext: (entry) => browser.compare?.openWithNext(entry),
    onSendCurrent: (entry) => openSendToForEntries([entry]),
    sharingStrings: shStr,
  });

  const folderInput = element('input', { type: 'file', multiple: true, hidden: true, 'aria-label': strings.openFolder });
  folderInput.webkitdirectory = true;
  const filesInput = element('input', { type: 'file', multiple: true, hidden: true, 'aria-label': strings.openFiles });
  const archiveInput = element('input', {
    type: 'file',
    accept: '.zip,.cbz,.7z,.rar,.cbr',
    hidden: true,
    'aria-label': strings.openArchive,
  });
  const secureFileInput = element('input', {
    type: 'file',
    accept: '.fd-sec,*/*',
    hidden: true,
    'aria-label': secStr.openSecureButton,
  });
  folderInput.addEventListener('change', () => {
    browser.openFileList(folderInput.files, strings.localFiles);
    folderInput.value = '';
  });
  filesInput.addEventListener('change', () => {
    browser.openFileList(filesInput.files, strings.localFiles);
    filesInput.value = '';
  });
  archiveInput.addEventListener('change', () => {
    if (archiveInput.files && archiveInput.files[0]) browser.openArchiveFile(archiveInput.files[0]);
    archiveInput.value = '';
  });
  secureFileInput.addEventListener('change', () => {
    const file = secureFileInput.files?.[0] ?? null;
    secureFileInput.value = '';
    if (!file) return;
    activeDialog = { kind: 'fdsecOpen', file };
    drawDialog();
  });

  const openFolderPicker = () => (browser.access.handlePicker ? browser.pickFolder() : folderInput.click());
  const folderButton = commandButton({
    id: 'local.openFolder', label: strings.openFolder, glyphMeaning: 'content.folder', rank: 'primary',
    onActivate: openFolderPicker,
  });
  const filesButton = commandButton({
    id: 'local.openFiles', label: strings.openFiles, glyphMeaning: 'action.choose-file',
    onActivate: () => filesInput.click(),
  });
  const archiveButton = commandButton({
    id: 'local.openArchive', label: strings.openArchive, glyphMeaning: 'action.choose-file',
    onActivate: () => archiveInput.click(),
  });
  const openSecureButton = fdsec ? commandButton({
    id: 'local.openSecure',
    label: secStr.openSecureButton,
    glyphMeaning: 'content.secret-file',
    onActivate: () => secureFileInput.click(),
  }) : null;
  const openUrlButton = commandButton({
    id: 'local.openUrl',
    label: strings.openUrl,
    glyphMeaning: 'action.import',
    onActivate: () => {
      activeDialog = 'openUrl';
      drawDialog();
    },
  });
  const receiveSharedButton = commandButton({
    id: 'local.receiveShared',
    label: shStr.receiveSharedAction,
    glyphMeaning: 'action.import',
    onActivate: () => openIncomingShare(null),
  });
  const openRow = element('div', { class: 'command-row local-open' }, [
    folderButton, filesButton, archiveButton, openSecureButton, openUrlButton, receiveSharedButton, folderInput, filesInput, archiveInput, secureFileInput,
  ]);
  if (!browser.access.handlePicker && !browser.access.folderInput) markUnavailable(folderButton, strings.folderPickUnavailable);

  const status = element('p', { class: 'local-status', role: 'status' });
  const readOnly = element('p', { class: 'local-note local-read-only', text: strings.readOnlyLine, hidden: true });
  const pickHint = element('p', { class: 'local-note', role: 'status', hidden: true });
  const actionNotice = element('p', { class: 'local-note', role: 'status', hidden: true });
  const launchBanner = element('div', { id: 'local-launch-banner', class: 'local-launch-banner', hidden: true });
  const recentHost = element('div', { class: 'local-recent-host' });
  const opsBarHost = element('div', { class: 'local-ops-host' });
  const optionsHost = element('div', { class: 'local-options-host' });
  const batchHost = element('div', { class: 'local-batch-host' });
  const confirmHost = element('div', { class: 'local-confirm-host' });
  const dialogHost = element('div', { class: 'local-dialog-host' });
  let pendingDeleteEntry = null;

  const sortSelect = element('select', { id: 'local-sort', class: 'select-field' }, [
    element('option', { value: 'name', text: strings.sortName }),
    element('option', { value: 'date', text: strings.sortDate }),
    element('option', { value: 'size', text: strings.sortSize }),
    element('option', { value: 'shuffle', text: strings.sortShuffle }),
    element('option', { value: 'manual', text: strings.sortManual }),
  ]);
  sortSelect.addEventListener('change', () => browser.setSort(sortSelect.value));
  const reshuffleBtn = commandButton({
    id: 'local.reshuffle',
    label: strings.reshuffleAction,
    glyphMeaning: 'media.random',
    rank: 'secondary',
    onActivate: () => browser.reshuffle(),
  });
  const reverse = element('input', { type: 'checkbox', id: 'local-reverse', class: 'boolean-check' });
  reverse.addEventListener('change', () => browser.setDescending(reverse.checked));
  const filter = element('input', { type: 'search', id: 'local-filter', class: 'text-field', autocomplete: 'off', spellcheck: 'false' });
  filter.addEventListener('input', () => browser.setFilter(filter.value));
  const favouritesCheck = element('input', { type: 'checkbox', id: 'local-favourites-only', class: 'boolean-check' });
  favouritesCheck.addEventListener('change', () => browser.setFavouritesOnly(favouritesCheck.checked));
  const favouritesCaption = element('span', { text: strings.favouritesOnly });
  const favouritesToggle = element('label', { class: 'choice-option local-favourites-toggle', for: 'local-favourites-only' }, [
    favouritesCheck,
    glyph('action.favorite'),
    favouritesCaption,
  ]);
  const moreFiltersBtn = commandButton({
    id: 'local.moreFilters',
    label: strings.moreFilters,
    glyphMeaning: 'action.filter',
    rank: 'secondary',
    attributes: { 'aria-expanded': 'false' },
    onActivate: () => browser.setMetaPanelOpen(!state.metaPanelOpen),
  });
  const metaHost = element('div', { class: 'local-meta-host' });
  const emptyHost = element('div', { class: 'local-empty-host' });
  const modeInputs = ['grid', 'list'].map((mode) => {
    const input = element('input', { type: 'radio', name: 'local-mode', id: `local-mode-${mode}`, value: mode });
    input.addEventListener('change', () => { if (input.checked) browser.setMode(mode); });
    return element('label', { class: 'choice-option', for: `local-mode-${mode}` }, [input, element('span', { text: mode === 'grid' ? strings.viewGrid : strings.viewList })]);
  });
  const kindInputs = Object.entries(kindLabels).map(([kind, key]) => {
    const input = element('input', { type: 'checkbox', id: `local-kind-${kind}`, class: 'boolean-check', 'data-kind': kind });
    input.addEventListener('change', () => browser.setKind(kind, input.checked));
    return element('label', { class: 'choice-option', for: `local-kind-${kind}` }, [input, element('span', { text: strings[key] })]);
  });

  const choices = element('div', { class: 'local-choices' }, [
    element('fieldset', { class: 'choice-group' }, [element('legend', { class: 'choice-legend', text: strings.viewLegend }), element('div', { class: 'choice-options' }, modeInputs)]),
    element('div', { class: 'local-field' }, [element('label', { for: 'local-sort', text: strings.sortBy }), sortSelect]),
    reshuffleBtn,
    element('label', { class: 'choice-option', for: 'local-reverse' }, [reverse, element('span', { text: strings.reverseOrder })]),
    element('div', { class: 'local-field' }, [element('label', { for: 'local-filter', text: strings.filterByName }), filter]),
    favouritesToggle,
    moreFiltersBtn,
    element('fieldset', { class: 'choice-group' }, [element('legend', { class: 'choice-legend', text: strings.kindsLegend }), element('div', { class: 'choice-options' }, kindInputs)]),
  ]);

  const path = element('nav', { class: 'local-path', 'aria-label': strings.pathLabel });
  const list = element('ul', { class: 'local-list', 'aria-label': strings.folderContents });
  const selectionBand = element('div', { class: 'selection-band', 'aria-hidden': 'true', hidden: true });
  const listWrap = element('div', { class: 'local-list-wrap' }, [list, selectionBand]);
  const listPane = element('div', { class: 'local-browse' }, [path, batchHost, listWrap]);
  const body = element('div', { class: 'local-body' }, [listPane, viewer.node]);
  const compareView = browser.compare ? createCompareView({
    browser, compare: browser.compare, sorter, fileOps, slots, strings: s, compareStrings, locale, format, destinationSlot,
  }) : null;
  const root = element('div', { class: 'local' }, [
    element('p', { class: 'explanation', text: strings.dropHint }),
    openRow, pickHint, launchBanner, recentHost, opsBarHost, optionsHost, readOnly, actionNotice, choices, metaHost, status, emptyHost, confirmHost, dialogHost, compareView?.node, body,
  ]);

  function setNotice(text) {
    actionNotice.textContent = text || '';
    actionNotice.hidden = !text;
  }

  async function downloadSelected(entries) {
    if (!entries || entries.length === 0) return;
    const files = [];
    for (const entry of entries) {
      const file = await browser.ensureEntryFile(entry);
      if (file) files.push(file);
    }
    await downloadFilesList(files, 'selected-files.zip');
  }

  async function openSendToForEntries(entries) {
    const list = Array.isArray(entries) ? entries.filter(Boolean) : [];
    if (list.length === 0) return;
    const files = [];
    const remoteUrls = [];
    const skippedNames = [];
    for (const entry of list) {
      if (entry.remoteUrl) {
        remoteUrls.push({ name: entry.name, url: entry.remoteUrl });
        continue;
      }
      const file = await browser.ensureEntryFile(entry);
      if (file) files.push(file);
      else skippedNames.push(entry.name);
    }
    if (files.length === 0 && remoteUrls.length === 0) {
      setNotice(fill(strings.sendCompleted, { name: list[0].name }));
      return;
    }
    const plan = prepareOutboundPlan({ files, remoteUrls, skippedNames }, globalThis.window);
    activeDialog = { kind: 'sendTo', plan };
    drawDialog();
  }

  function openIncomingShare(rawPayload) {
    const payload = rawPayload ? normalizeIncomingShare(rawPayload) : null;
    activeDialog = { kind: 'incomingShare', payload };
    drawDialog();
  }

  async function sendEntry(entry) {
    await openSendToForEntries([entry]);
  }

  function drawConfirm() {
    if (!pendingDeleteEntry) {
      confirmHost.replaceChildren();
      return;
    }
    const entry = pendingDeleteEntry;
    const dialog = buildConfirmDeleteDialog({
      entryName: entry.name,
      strings,
      onCancel: () => {
        pendingDeleteEntry = null;
        drawConfirm();
      },
      onConfirm: async () => {
        pendingDeleteEntry = null;
        drawConfirm();
        const outcome = await browser.deleteEntry(entry);
        if (outcome === 'unavailable' || outcome === 'denied') setNotice(strings.deleteUnavailable);
        else if (outcome === 'failed') setNotice(fill(strings.deleteFailed, { name: entry.name }));
      },
    });
    confirmHost.replaceChildren(dialog);
    dialog.querySelector('[data-command="confirm.cancel"]')?.focus();
  }

  function drawRecent() {
    recentHost.replaceChildren(buildRecentPanel({
      browser,
      strings,
      secureStrings: secStr,
      onPinGate: () => drawDialog(),
      onManagePin: sourcePin ? (item) => {
        activeDialog = { kind: 'pinManage', item };
        drawDialog();
      } : null,
      onNeedPick: ({ kind, item }) => {
        if (kind === 'denied') setNotice(fill(strings.recentPermissionDenied, { folder: item.label }));
        else openFolderPicker();
      },
    }));
  }

  function drawOptions() {
    const existing = optionsHost.querySelector('#local-options');
    const wasExpanded = existing?.querySelector('.group-header')?.getAttribute('aria-expanded') === 'true';
    const panel = buildLocalOptionsPanel({ browser, strings, fileHandlingInfo, shareTargetInfo, sharingStrings: shStr });
    if (wasExpanded) {
      const header = panel.querySelector('.group-header');
      const groupBody = panel.querySelector('.group-body');
      if (header && groupBody) {
        header.setAttribute('aria-expanded', 'true');
        groupBody.hidden = false;
      }
    }
    optionsHost.replaceChildren(panel);
  }

  function drawOpsBar() {
    const reason = sorter.unavailableReason();
    const hasSource = Boolean(state.source);
    const newFolderBtn = commandButton({
      id: 'local.newFolder',
      label: strings.newFolder,
      glyphMeaning: 'action.create-folder',
      onActivate: () => {
        activeDialog = 'mkdir';
        drawDialog();
      },
    });

    const undoCount = fileOps?.state.undoCount ?? 0;
    const undoLabel = undoCount > 0 ? fill(strings.undoCountLabel, { count: undoCount }) : strings.undoAction;
    const undoBtn = commandButton({
      id: 'local.undo',
      label: undoLabel,
      glyphMeaning: 'action.undo',
      onActivate: () => handleUndo(),
    });
    // New folder and Undo share the write-access reason: one status line after the bar, buttons stay in the row.
    let reasonLine = null;
    if (reason) reasonLine = markUnavailableGroup([newFolderBtn, undoBtn], strings[reason]);
    else if (!hasSource) reasonLine = markUnavailableGroup(newFolderBtn, strings.fileOpsUnavailable);
    if (!reason && undoCount === 0) undoBtn.setAttribute('aria-disabled', 'true');

    const trashCount = fileOps?.state.trashItems.length ?? 0;
    const trashBtn = commandButton({
      id: 'local.trash',
      label: trashCount > 0 ? `${strings.appTrash} (${trashCount})` : strings.appTrash,
      glyphMeaning: 'action.delete',
      onActivate: () => {
        activeDialog = activeDialog === 'trash' ? null : 'trash';
        drawDialog();
      },
    });
    const toolsBtn = commandButton({
      id: 'local.tools',
      label: strings.fileTools,
      glyphMeaning: 'nav.more',
      onActivate: () => {
        activeDialog = activeDialog === 'tools' ? null : 'tools';
        drawDialog();
      },
    });
    if (!hasSource) toolsBtn.setAttribute('aria-disabled', 'true');

    const newNoteBtn = editorStrings ? commandButton({
      id: 'local.newNote',
      label: editorStrings.newNote,
      glyphMeaning: 'action.create-note',
      onActivate: openNewTextNoteModal,
    }) : null;
    const newCanvasBtn = editorStrings ? commandButton({
      id: 'local.newCanvas',
      label: editorStrings.blankCanvas,
      glyphMeaning: 'feature.drawing',
      onActivate: () => {
        activeEditorModal = openImageEditorModal({
          host: root,
          isBlankCanvas: true,
          strings,
          editorStrings,
          allocator,
          draftStore,
          onClose: () => { activeEditorModal = null; },
        });
      },
    }) : null;
    const notesBtn = editorStrings ? commandButton({
      id: 'local.notes',
      label: editorStrings.openNotes,
      glyphMeaning: 'content.note',
      onActivate: () => {
        if (onOpenNotes) onOpenNotes();
        else location.hash = '#/notes';
      },
    }) : null;
    const captureBtn = captureStrings ? commandButton({
      id: 'local.capture',
      label: captureStrings.captureTitle,
      glyphMeaning: 'system.screen-record',
      onActivate: () => {
        if (onOpenCapture) onOpenCapture();
        else location.hash = '#/capture';
      },
    }) : null;

    const secureToolsBtn = fdsec ? commandButton({
      id: 'local.secureTools',
      label: secStr.secureToolsButton,
      glyphMeaning: 'action.secure',
      onActivate: () => {
        activeDialog = activeDialog === 'secureTools' ? null : 'secureTools';
        drawDialog();
      },
    }) : null;
    const forgetTabBtn = fdsec && fdsec.hasTabPassword() ? commandButton({
      id: 'local.forgetTabPassword',
      label: secStr.forgetTabPasswordButton,
      glyphMeaning: 'action.unsecure',
      rank: 'secondary',
      onActivate: () => {
        fdsec.forgetTabPassword();
        setNotice(secStr.fdsecTabPasswordCleared);
        drawOpsBar();
        if (browser.current()) viewer.update('all');
      },
    }) : null;

    opsBarHost.replaceChildren(element('div', { class: 'command-row local-ops-bar' }, arrangeCommands(LOCAL_OPS_COMMAND_GROUPS, {
      newFolder: newFolderBtn, tools: toolsBtn, secureTools: secureToolsBtn, forgetTabPassword: forgetTabBtn, newNote: newNoteBtn, newCanvas: newCanvasBtn, notes: notesBtn, capture: captureBtn, undo: undoBtn, trash: trashBtn }).concat(reasonLine ?? [])));
  }

  function openNewTextNoteModal() {
    if (!editorStrings) return;
    let textView = null;
    let backdrop = null;
    const close = () => {
      textView?.dispose();
      backdrop?.remove();
      activeEditorModal = null;
    };
    const textSession = createTextEditorSession({
      fileName: '',
      content: '',
      isNewCapture: true,
      isMarkdown: false,
      draftId: `local-new-note:${Date.now()}`,
      draftStore,
      allocator,
      onChange: (snap) => textView?.sync(snap),
    });
    textView = createTextEditorView({ session: textSession, editorStrings, onClose: close });
    const modal = element('div', {
      class: 'editor-modal uk-dialog',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': editorStrings.newNote,
    }, [
      element('h2', { class: 'editor-title uk-dialog-title', text: editorStrings.newNote }),
      textView.root,
    ]);
    backdrop = element('div', { class: 'editor-modal-backdrop uk-dialog-overlay', 'data-open': '' }, [modal]);
    modal.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { event.preventDefault(); close(); }
    });
    activeEditorModal = { close };
    root.append(backdrop);
    backdrop.querySelector('#text-editor-body')?.focus();
  }

  async function handleUndo() {
    if (!fileOps) return;
    const res = await fileOps.undoLast();
    if (res?.outcome === 'needs-confirm') {
      activeDialog = { kind: 'undoFolderCopy' };
      drawDialog();
    }
  }

  function drawDialog() {
    if (state.pinGate) {
      const dlg = buildSourcePinUnlockDialog({
        gate: state.pinGate,
        strings,
        secureStrings: secStr,
        onSubmit: async (pin) => browser.resolvePinGate(pin),
        onCancel: () => {
          browser.cancelPinGate();
          drawDialog();
        },
      });
      dialogHost.replaceChildren(dlg);
      dlg.querySelector('#source-pin-unlock-input')?.focus();
      return;
    }
    if (!activeDialog) {
      dialogHost.replaceChildren();
      return;
    }
    if (activeDialog === 'secureTools' && fdsec) {
      const dlg = buildFdSecPackUnpackDialog({
        fdsec,
        strings,
        secureStrings: secStr,
        formatSize: format.size,
        onClose: () => { activeDialog = null; drawDialog(); },
      });
      dialogHost.replaceChildren(dlg);
      dlg.querySelector('[data-command="fdsec.chooseSingleFile"]')?.focus();
      return;
    }
    if (activeDialog?.kind === 'fdsecOpen' && fdsec) {
      const dlg = buildFdSecOpenDialog({
        file: activeDialog.file,
        fdsec,
        strings,
        secureStrings: secStr,
        formatSize: format.size,
        onOpened: (res) => {
          activeDialog = null;
          drawDialog();
          drawOpsBar();
          browser.openDecryptedContainer(res);
        },
        onCancel: () => {
          activeDialog = null;
          drawDialog();
        },
      });
      dialogHost.replaceChildren(dlg);
      dlg.querySelector('#fdsec-open-password')?.focus();
      return;
    }
    if (activeDialog?.kind === 'pinManage' && sourcePin) {
      const item = activeDialog.item;
      Promise.resolve(sourcePin.isProtected(item.key, { markedProtected: Boolean(item.pinProtected) })).then((hasPin) => {
        if (activeDialog?.kind !== 'pinManage' || activeDialog.item !== item) return;
        const dlg = buildSourcePinManageDialog({
          item,
          hasPin,
          sourcePin,
          strings,
          secureStrings: secStr,
          onDone: (msg) => {
            activeDialog = null;
            drawDialog();
            setNotice(msg);
          },
          onCancel: () => {
            activeDialog = null;
            drawDialog();
          },
        });
        dialogHost.replaceChildren(dlg);
        dlg.querySelector('#source-pin-current, #source-pin-new')?.focus();
      });
      return;
    }
    if (activeDialog === 'openUrl') {
      const dlg = buildOpenUrlDialog({
        initialUrl: state.lastRemoteUrl || '',
        strings,
        onCancel: () => { activeDialog = null; drawDialog(); },
        onSubmit: (verdict) => {
          activeDialog = null;
          drawDialog();
          browser.openRemoteUrl(verdict);
        },
      });
      dialogHost.replaceChildren(dlg);
      dlg.querySelector('#open-url-input')?.focus();
      return;
    }
    if (activeDialog === 'mkdir') {
      const dlg = buildNewFolderDialog({
        strings,
        onCancel: () => { activeDialog = null; drawDialog(); },
        onSubmit: async (name) => {
          activeDialog = null;
          drawDialog();
          await fileOps?.createFolder(name);
        },
      });
      dialogHost.replaceChildren(dlg);
      dlg.querySelector('#new-folder-input')?.focus();
      return;
    }
    if (activeDialog === 'batchRename') {
      const entries = browser.selectedEntries();
      const dlg = buildBatchRenameDialog({
        entries,
        existingNames: state.entries.map((item) => item.name),
        strings,
        onCancel: () => { activeDialog = null; drawDialog(); },
        onApply: async (rule) => {
          activeDialog = null;
          drawDialog();
          await fileOps?.executeBatchRename(entries, rule);
        },
      });
      dialogHost.replaceChildren(dlg);
      dlg.querySelector('#br-pattern')?.focus();
      return;
    }
    if (activeDialog === 'trash' && fileOps) {
      dialogHost.replaceChildren(buildTrashPanel({
        fileOps,
        strings,
        format,
        locale,
        onClose: () => { activeDialog = null; drawDialog(); },
      }));
      return;
    }
    if (activeDialog === 'tools' && fileOps) {
      dialogHost.replaceChildren(buildFileToolsPanel({
        browser,
        fileOps,
        strings,
        format,
        locale,
        onClose: () => { activeDialog = null; drawDialog(); },
      }));
      return;
    }
    if (activeDialog?.kind === 'permDelete') {
      const entries = activeDialog.entries;
      const dlg = buildConfirmActionDialog({
        title: fill(strings.confirmPermDeleteTitle, { count: entries.length }),
        hint: strings.confirmPermDeleteHint,
        confirmLabel: strings.confirmPermDeleteAction,
        strings,
        onCancel: () => { activeDialog = null; drawDialog(); },
        onConfirm: async () => {
          activeDialog = null;
          drawDialog();
          await fileOps?.permanentDeleteEntries(entries);
        },
      });
      dialogHost.replaceChildren(dlg);
      dlg.querySelector('[data-command="confirm.cancel"]')?.focus();
      return;
    }
    if (activeDialog?.kind === 'undoFolderCopy') {
      const dlg = buildConfirmActionDialog({
        title: strings.undoFolderCopyTitle,
        hint: strings.undoFolderCopyHint,
        confirmLabel: strings.undoFolderCopyConfirm,
        strings,
        onCancel: () => { activeDialog = null; drawDialog(); },
        onConfirm: async () => {
          activeDialog = null;
          drawDialog();
          await fileOps?.undoLast({ confirmedFolderCopyDelete: true });
        },
      });
      dialogHost.replaceChildren(dlg);
      dlg.querySelector('[data-command="confirm.cancel"]')?.focus();
      return;
    }
    if (activeDialog?.kind === 'sendTo') {
      const dlg = buildSendToDialog({
        plan: activeDialog.plan,
        sharingStrings: shStr,
        strings,
        formatSize: (n) => format.size(n, locale()),
        onShareSystem: async (payload) => {
          if (typeof onShareSystem === 'function') return onShareSystem(payload);
          if (payload?.files?.length === 1 && typeof shareFile === 'function') {
            const res = await shareFile(payload.files[0]);
            if (res?.cancelled) return { ok: false, cancelled: true };
            if (res?.ok) return { ok: true, outcome: 'handed-off' };
          }
          return { ok: false, unsupported: true, reason: 'no-share-api' };
        },
        onDownload: (plan) => downloadFilesList(plan.files, 'selected-files.zip'),
        onCopy: (value) => (typeof copyText === 'function' ? copyText(value) : false),
        onPrint: () => (typeof onPrint === 'function' ? onPrint() : { ok: false, reason: 'no-print' }),
        onClose: () => { activeDialog = null; drawDialog(); },
      });
      dialogHost.replaceChildren(dlg);
      dlg.querySelector('button')?.focus();
      return;
    }
    if (activeDialog?.kind === 'incomingShare') {
      let targetDirHandle = activeDialog.targetDirHandle ?? null;
      const dlg = buildIncomingShareDialog({
        payload: activeDialog.payload,
        targetSupport: typeof shareTargetInfo === 'function' ? shareTargetInfo() : null,
        hasWriteAccess: Boolean(browser.access?.handlePicker),
        sharingStrings: shStr,
        strings,
        formatSize: (n) => format.size(n, locale()),
        onPickFiles: (files) => openIncomingShare({ files }),
        onReviewPasted: ({ title, url, text }) => openIncomingShare({ title, url, text }),
        onViewFiles: (files) => {
          activeDialog = null;
          drawDialog();
          browser.openFileList(files, strings.localFiles);
        },
        onSaveFilesToFolder: async (files, conflictMode) => {
          if (typeof globalThis.showDirectoryPicker !== 'function' || typeof onSaveIncomingToFolder !== 'function') {
            return { ok: false, reason: 'no-directory' };
          }
          if (!targetDirHandle || conflictMode === 'ask') {
            try {
              targetDirHandle = await globalThis.showDirectoryPicker({ id: 'fms-web-share-dest', mode: 'readwrite' });
              if (activeDialog?.kind === 'incomingShare') activeDialog.targetDirHandle = targetDirHandle;
            } catch (error) {
              if (error && error.name === 'AbortError') return { ok: false, cancelled: true };
              return { ok: false, reason: 'permission-denied' };
            }
          }
          return onSaveIncomingToFolder({ files, directory: targetDirHandle, conflictMode });
        },
        onDownloadFiles: (files) => downloadFilesList(files, 'shared-files.zip'),
        onOpenLinkViewer: (link) => {
          activeDialog = null;
          drawDialog();
          browser.openRemoteUrl({ ok: true, url: link.url, displayName: link.displayName, scheme: link.scheme });
        },
        onOpenLinkExternal: (url) => {
          globalThis.window?.open?.(url, '_blank', 'noopener,noreferrer');
        },
        onCopyLink: (url) => (typeof copyText === 'function' ? copyText(url) : false),
        onCopyText: (value) => (typeof copyText === 'function' ? copyText(value) : false),
        onSaveTextAsFile: ({ title, text }) => {
          const content = [title, text].filter(Boolean).join('\n\n');
          const bytes = new TextEncoder().encode(content);
          saveBytes('shared-note.txt', bytes, 'text/plain;charset=utf-8');
        },
        onClose: () => { activeDialog = null; drawDialog(); },
      });
      dialogHost.replaceChildren(dlg);
      dlg.querySelector('#incoming-paste-url, [data-command="incoming.viewFiles"], [data-command="incoming.openLinkViewer"], [data-command="incoming.close"]')?.focus();
    }
  }

  function drawBatch() {
    batchHost.replaceChildren(buildBatchBar({
      browser,
      sorter,
      strings,
      compareStrings,
      sharingStrings: shStr,
      slots,
      onCompareSelected: (entries, folders) => browser.compare?.openFromSelection(entries, folders),
      onDownloadSelected: downloadSelected,
      onSendSelected: (entries) => openSendToForEntries(entries),
      onBatchRename: () => {
        activeDialog = 'batchRename';
        drawDialog();
      },
      onTrashSelected: (entries) => fileOps?.trashEntries(entries),
      onPermDeleteSelected: (entries) => {
        if (!entries?.length) return;
        activeDialog = { kind: 'permDelete', entries };
        drawDialog();
      },
      onZipSelected: (entries) => fileOps?.createZipArchive(entries, {
        archiveName: 'selected-files.zip',
        saveToFolder: Boolean(fileOps?.isWritableSource()),
      }),
    }));
  }

  function drawLaunchBanner() {
    if (!state.launchedFromApp || !state.launchedFileName) {
      launchBanner.hidden = true;
      launchBanner.replaceChildren();
      return;
    }
    launchBanner.hidden = false;
    launchBanner.replaceChildren(
      element('p', { class: 'local-note', text: fill(strings.launchBanner, { name: state.launchedFileName }) }),
      commandButton({
        id: 'local.launchNeighbours',
        label: strings.launchPickNeighbours,
        glyphMeaning: 'content.folder',
        rank: 'primary',
        onActivate: openFolderPicker,
      }),
    );
  }

  function syncFavouritesToggle() {
    favouritesCheck.checked = Boolean(state.favouritesOnly);
    const favCount = browser.favouriteCount ? browser.favouriteCount() : 0;
    favouritesCaption.textContent = favCount > 0 ? fill(strings.favouritesCount, { count: favCount }) : strings.favouritesOnly;
  }

  function syncControls() {
    sortSelect.value = state.sortKey;
    const isOrderMode = state.sortKey === 'shuffle' || state.sortKey === 'manual';
    reverse.checked = state.descending;
    reverse.disabled = isOrderMode;
    reshuffleBtn.hidden = state.sortKey !== 'shuffle';
    if (filter.value !== state.filter) filter.value = state.filter;
    syncFavouritesToggle();
    const activeMeta = countActiveMetaFilters(state.metaFilters);
    const moreCaption = moreFiltersBtn.querySelector('.command-caption');
    if (moreCaption) moreCaption.textContent = activeMeta > 0 ? fill(strings.moreFiltersActive, { count: activeMeta }) : strings.moreFilters;
    moreFiltersBtn.setAttribute('aria-expanded', String(Boolean(state.metaPanelOpen)));
    if (state.source && state.metaPanelOpen) {
      if (metaHost.firstElementChild) syncMetaFiltersPanel(metaHost.firstElementChild, { browser, strings });
      else metaHost.replaceChildren(buildMetaFiltersPanel({ browser, strings }));
    } else {
      metaHost.replaceChildren();
    }
    for (const label of modeInputs) {
      const input = label.querySelector('input');
      input.checked = input.value === state.mode;
    }
    for (const label of kindInputs) {
      const input = label.querySelector('input');
      input.checked = state.kinds.includes(input.dataset.kind);
    }
    readOnly.hidden = !state.source || state.source.writable || state.source.isArchive;
    pickHint.textContent = state.pickDismissed ? strings.folderPickDismissed : '';
    pickHint.hidden = !state.pickDismissed;
    choices.hidden = !state.source;
    metaHost.hidden = !state.source || !state.metaPanelOpen;
    body.hidden = !state.source || Boolean(browser.compare?.state.open);
    let message = '';
    let showEmptyFilters = false;
    if (state.archiveNotice) {
      const { reason, format: fmt, name } = state.archiveNotice;
      if (reason === 'unsupported-archive-format') message = fill(strings.archiveUnsupportedFormat, { name, format: String(fmt || '').toUpperCase() });
      else if (reason === 'encrypted') message = fill(strings.archiveEncrypted, { name });
      else if (reason === 'empty') message = fill(strings.archiveEmpty, { name });
      else if (reason === 'entry-failed') message = fill(strings.archiveEntryFailed, { name });
      else message = fill(strings.archiveBroken, { name });
    } else if (state.loading) message = strings.loadingFolder;
    else if (state.failure) message = strings.unreadableFolder;
    else if (state.source && state.entries.length === 0) message = strings.emptyFolder;
    else if (state.source && state.files.length === 0 && state.entries.some((entry) => !entry.isFolder)) {
      if (hasAnyActiveFilter(state)) showEmptyFilters = true;
      else message = strings.nothingMatches;
    }
    status.textContent = message;
    status.hidden = message === '';
    if (showEmptyFilters) emptyHost.replaceChildren(buildEmptyFiltersNotice({ browser, strings }));
    else emptyHost.replaceChildren();
  }

  function drawPath() {
    if (!state.source) {
      path.replaceChildren();
      return;
    }
    const label = state.source.isArchive ? fill(strings.archiveReading, { name: state.source.label }) : state.source.label;
    const names = [label, ...state.path];
    const items = names.map((name, depth) => element('li', {}, [
      depth === names.length - 1
        ? element('bdi', { 'aria-current': 'location', dir: 'ltr', text: name })
        : commandButton({ id: `path.${depth}`, label: name, rank: 'secondary', attributes: { dir: 'ltr' }, onActivate: () => browser.goToDepth(depth) }),
    ]));
    if (state.source.isArchive) {
      items.push(element('li', {}, [
        commandButton({ id: 'local.leaveArchive', label: strings.leaveArchive, rank: 'secondary', onActivate: () => browser.leaveArchive() }),
      ]));
    }
    path.replaceChildren(element('ol', { class: 'path-list' }, items));
  }

  function badge(entry) {
    return element('span', { class: 'item-badge', text: strings[badgeKeys[entry.category] ?? 'badgeOther'] });
  }

  function attachRowSwipe(row, itemButton, reveal, entry) {
    let swipePointer = null;
    let startX = 0;
    let startY = 0;
    let moved = false;
    const actionNames = {
      delete: strings.swipeActionDelete,
      send: strings.swipeActionSend,
      info: strings.swipeActionInfo,
    };

    const actionFor = (direction) => (direction === 'left' ? state.settings.swipeLeft : state.settings.swipeRight);
    const canRun = (action) => {
      if (action === 'off') return false;
      if (action === 'delete') return Boolean(state.source?.writable && !state.source?.isArchive);
      return true;
    };
    const clearSwipe = () => {
      swipePointer = null;
      itemButton.style.transform = '';
      reveal.hidden = true;
      reveal.textContent = '';
      reveal.classList.remove('is-triggered');
    };

    row.addEventListener('pointerdown', (event) => {
      if (state.mode !== 'list') return;
      if (event.target instanceof HTMLElement && event.target.closest('.local-item-actions, .item-star-btn, .item-reorder-btn, input, select')) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      swipePointer = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      moved = false;
    });

    row.addEventListener('pointermove', (event) => {
      if (event.pointerId !== swipePointer) return;
      const swipe = computeSwipeState(event.clientX - startX, event.clientY - startY);
      if (!swipe.active) return;
      const action = actionFor(swipe.direction);
      if (!canRun(action)) {
        clearSwipe();
        return;
      }
      moved = true;
      const clamped = Math.max(-140, Math.min(140, swipe.distance));
      itemButton.style.transform = `translateX(${clamped}px)`;
      reveal.hidden = false;
      reveal.textContent = actionNames[action] ?? action;
      reveal.dataset.side = swipe.direction;
      reveal.classList.toggle('is-triggered', swipe.triggered);
    });

    const finish = (event) => {
      if (event.pointerId !== swipePointer) return;
      const swipe = computeSwipeState(event.clientX - startX, event.clientY - startY);
      const action = swipe.direction ? actionFor(swipe.direction) : 'off';
      const shouldRun = swipe.triggered && canRun(action);
      clearSwipe();
      if (moved) {
        itemButton.dataset.swiped = '1';
        setTimeout(() => { delete itemButton.dataset.swiped; }, 50);
      }
      if (!shouldRun) return;
      if (action === 'info') browser.openInfo(entry);
      else if (action === 'send') sendEntry(entry);
      else if (action === 'delete') {
        pendingDeleteEntry = entry;
        drawConfirm();
      }
    };

    row.addEventListener('pointerup', finish);
    row.addEventListener('pointercancel', clearSwipe);
  }

  function fileItem(entry, index) {
    const details = state.mode === 'list'
      ? element('span', { class: 'item-details', text: `${format.size(entry.size, locale())} - ${format.date(entry.lastModified, locale())}` })
      : null;
    let preview = badge(entry);
    if (state.mode === 'grid' && entry.category === 'IMAGE') {
      const src = browser.urlFor(entry);
      if (src) {
        preview = element('img', { class: 'item-thumb', alt: '', loading: 'lazy', decoding: 'async', src });
        preview.addEventListener('error', () => preview.replaceWith(badge(entry)), { once: true });
      } else if (typeof entry.loadFile === 'function') {
        const placeholder = badge(entry);
        preview = placeholder;
        browser.ensureEntryFile(entry).then(() => {
          const loadedUrl = browser.urlFor(entry);
          if (loadedUrl && placeholder.isConnected) {
            const img = element('img', { class: 'item-thumb', alt: '', loading: 'lazy', decoding: 'async', src: loadedUrl });
            placeholder.replaceWith(img);
          }
        }, () => { /* thumbnail stays badge on archive entry failure */ });
      }
    }
    const selected = browser.isSelected(entry);
    const checkbox = element('input', {
      type: 'checkbox',
      class: 'boolean-check local-item-check',
      'aria-label': fill(strings.selectItem, { name: entry.name }),
    });
    checkbox.checked = selected;
    checkbox.addEventListener('click', (event) => {
      event.stopPropagation();
      browser.toggleSelect(index, { range: event.shiftKey });
    });

    const itemButton = element('button', {
      type: 'button',
      class: 'local-item',
      'data-key': `file:${entry.name}`,
      'data-index': index,
      'aria-current': index === state.index ? 'true' : null,
    }, [preview, element('bdi', { class: 'item-name', dir: 'ltr', text: entry.name }), details]);

    itemButton.addEventListener('click', (event) => {
      if (itemButton.dataset.swiped === '1') return;
      if (event.shiftKey || event.ctrlKey || event.metaKey) {
        browser.toggleSelect(index, { range: event.shiftKey });
        return;
      }
      browser.openFile(index);
    });

    const starred = browser.isFavourite ? browser.isFavourite(entry) : false;
    const starLabel = fill(strings.starItemLabel, { name: entry.name });
    const starBtn = commandButton({
      id: 'local.toggleFavourite',
      label: starLabel,
      glyphMeaning: starred ? 'action.favorite' : 'action.favorite--off',
      iconOnly: true,
      rank: 'secondary',
      attributes: {
        class: `item-star-btn${starred ? ' is-starred' : ''}`,
        'aria-pressed': String(starred),
        'data-star-name': entry.name,
      },
      onActivate: (event) => {
        event.stopPropagation();
        browser.toggleFavourite?.(entry);
      },
    });
    const actions = element('div', { class: 'local-item-actions' }, [starBtn]);

    const reveal = element('span', { class: 'swipe-reveal', 'aria-hidden': 'true', hidden: true });
    const row = element('li', { class: `local-item-row${selected ? ' is-selected' : ''}`, 'data-name': entry.name }, [
      checkbox, itemButton, actions, reveal,
    ]);
    if (state.sortKey === 'manual') {
      actions.append(attachManualReorder({ row, entry, index, total: state.files.length, browser, strings }));
    }
    attachRowSwipe(row, itemButton, reveal, entry);
    return row;
  }

  function folderItem(entry) {
    const selected = browser.isFolderSelected ? browser.isFolderSelected(entry) : false;
    const checkbox = element('input', {
      type: 'checkbox',
      class: 'boolean-check local-folder-check',
      'aria-label': fill(strings.selectFolderItem, { name: entry.name }),
    });
    checkbox.checked = selected;
    checkbox.addEventListener('click', (event) => {
      event.stopPropagation();
      browser.toggleSelectFolder?.(entry.name);
    });
    const itemButton = element('button', { type: 'button', class: 'local-item is-folder', 'data-key': `folder:${entry.name}` }, [
      glyph('content.folder'),
      element('bdi', { class: 'item-name', dir: 'ltr', text: entry.name }),
    ]);
    itemButton.addEventListener('click', () => browser.enterFolder(entry.name));
    return element('li', { class: `local-folder-row${selected ? ' is-selected' : ''}`, 'data-folder-name': entry.name }, [
      checkbox, itemButton,
    ]);
  }

  function drawList() {
    list.className = `local-list is-${state.mode}`;
    list.replaceChildren(...state.folders.map(folderItem), ...state.files.map(fileItem));
  }

  function syncSelectionDom() {
    for (const row of list.querySelectorAll('.local-item-row')) {
      const name = row.dataset.name;
      const isSel = state.selected.has(name);
      row.classList.toggle('is-selected', isSel);
      const box = row.querySelector('.local-item-check');
      if (box) box.checked = isSel;
    }
    for (const row of list.querySelectorAll('.local-folder-row')) {
      const name = row.dataset.folderName;
      const isSel = state.selectedFolders?.has(name) ?? false;
      row.classList.toggle('is-selected', isSel);
      const box = row.querySelector('.local-folder-check');
      if (box) box.checked = isSel;
    }
    drawBatch();
  }

  function markCurrent() {
    for (const node of list.querySelectorAll('.local-item[data-index]')) {
      if (Number(node.dataset.index) === state.index) node.setAttribute('aria-current', 'true');
      else node.removeAttribute('aria-current');
    }
  }

  function focusCurrentInList() {
    const target = list.querySelector('.local-item[aria-current="true"]') ?? list.querySelector('.local-item');
    if (target) {
      target.focus();
      target.scrollIntoView({ block: 'nearest' });
    }
  }

  function syncStarButtons() {
    syncFavouritesToggle();
    for (const btn of list.querySelectorAll('.item-star-btn[data-star-name]')) {
      const name = btn.dataset.starName;
      const starred = state.favourites?.has(name) ?? false;
      btn.setAttribute('aria-pressed', String(starred));
      btn.classList.toggle('is-starred', starred);
      const oldGlyph = btn.querySelector('.glyph');
      if (oldGlyph) oldGlyph.replaceWith(glyph(starred ? 'action.favorite' : 'action.favorite--off'));
    }
  }

  function update(part = 'all') {
    if (['compare', 'compareTransform', 'compareFocus', 'compareMeta'].includes(part)) {
      body.hidden = !state.source || Boolean(browser.compare?.state.open);
      compareView?.update(part);
      return;
    }
    if (['transform', 'sorting', 'slideshow', 'countdown', 'replay', 'info', 'resume'].includes(part)) {
      viewer.update(part);
      if (part === 'sorting' && compareView?.isOpen()) compareView.update('compare');
      return;
    }
    if (part === 'favourites') {
      syncStarButtons();
      viewer.update('favourites');
      if (compareView?.isOpen()) compareView.update('compare');
      return;
    }
    if (part === 'metaPanel' || part === 'metaScan') {
      syncControls();
      return;
    }
    if (part === 'selection') {
      syncSelectionDom();
      return;
    }
    if (part === 'batch') {
      drawBatch();
      syncSelectionDom();
      return;
    }
    if (part === 'fileOps') {
      drawOpsBar();
      if (activeDialog === 'trash' || activeDialog === 'tools') drawDialog();
      const notice = fileOps?.state.notice;
      if (notice) setNotice(fill(strings[notice.key], notice.values));
      if (browser.current()) viewer.update('all');
      if (compareView?.isOpen()) compareView.update('compare');
      return;
    }
    if (part === 'recent') {
      drawRecent();
      return;
    }
    if (part === 'pinGate' || part === 'pin' || part === 'fdsec') {
      drawRecent();
      drawOpsBar();
      drawDialog();
      if (part === 'fdsec' && browser.current()) viewer.update('all');
      return;
    }
    if (part === 'watch') {
      drawOptions();
      return;
    }
    const focusedKey = list.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const focusedReorder = list.contains(document.activeElement) ? document.activeElement.dataset.reorderFocus : null;
    if (part === 'all') {
      syncControls();
      drawLaunchBanner();
      drawRecent();
      drawOpsBar();
      drawOptions();
      drawPath();
      drawBatch();
      drawList();
      if (compareView?.isOpen()) compareView.update('compare');
      if (focusedKey) list.querySelector(`[data-key="${CSS.escape(focusedKey)}"]`)?.focus();
      else if (focusedReorder) list.querySelector(`[data-reorder-focus="${CSS.escape(focusedReorder)}"]`)?.focus();
    } else {
      markCurrent();
    }
    list.querySelector('.local-item[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
    viewer.update(part);
  }

  // Rubber-band mouse drag selection over `.local-list`.
  let bandState = null;
  list.addEventListener('pointerdown', (event) => {
    if (event.pointerType !== 'mouse' || event.button !== 0 || state.files.length === 0) return;
    if (event.target instanceof HTMLElement && event.target.closest('button, input, a')) return;
    const hostRect = listWrap.getBoundingClientRect();
    bandState = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      hostRect,
      additive: event.shiftKey || event.ctrlKey || event.metaKey,
      baseline: new Set(state.selected),
    };
    list.setPointerCapture?.(event.pointerId);
  });
  list.addEventListener('pointermove', (event) => {
    if (!bandState || event.pointerId !== bandState.pointerId) return;
    const left = Math.min(bandState.startX, event.clientX);
    const top = Math.min(bandState.startY, event.clientY);
    const right = Math.max(bandState.startX, event.clientX);
    const bottom = Math.max(bandState.startY, event.clientY);
    if (right - left < 6 && bottom - top < 6) return;
    selectionBand.hidden = false;
    selectionBand.style.left = `${left - bandState.hostRect.left}px`;
    selectionBand.style.top = `${top - bandState.hostRect.top}px`;
    selectionBand.style.width = `${right - left}px`;
    selectionBand.style.height = `${bottom - top}px`;
    const bandRect = { left, top, right, bottom };
    const hitNames = bandState.additive ? new Set(bandState.baseline) : new Set();
    for (const row of list.querySelectorAll('.local-item-row')) {
      if (rectsIntersect(bandRect, row.getBoundingClientRect())) hitNames.add(row.dataset.name);
    }
    browser.setSelectionByNames([...hitNames], { additive: false });
  });
  const endBand = (event) => {
    if (!bandState || event.pointerId !== bandState.pointerId) return;
    bandState = null;
    selectionBand.hidden = true;
  };
  list.addEventListener('pointerup', endBand);
  list.addEventListener('pointercancel', endBand);

  // Arrow keys move between items of the list; Up and Down move by a row of the grid.
  function moveInList(event) {
    const items = [...list.querySelectorAll('.local-item')];
    const from = items.indexOf(document.activeElement);
    if (from < 0) return false;
    const top = items[0].offsetTop;
    const perRow = state.mode === 'grid' ? items.filter((item) => item.offsetTop === top).length : 1;
    const rtl = state.mode === 'grid' && document.documentElement.dir === 'rtl';
    const moves = { ArrowLeft: rtl ? 1 : -1, ArrowRight: rtl ? -1 : 1, ArrowUp: -perRow, ArrowDown: perRow };
    let to = from;
    if (event.key === 'Home') to = 0;
    else if (event.key === 'End') to = items.length - 1;
    else to = Math.min(items.length - 1, Math.max(0, from + moves[event.key]));
    items[to].focus();
    return true;
  }

  function focusedListEntry() {
    const row = document.activeElement instanceof HTMLElement ? document.activeElement.closest('.local-item-row') : null;
    const name = row?.dataset.name;
    return name ? state.files.find((item) => item.name === name) ?? null : null;
  }

  const runners = {
    next: () => browser.navigate('next'),
    previous: () => browser.navigate('previous'),
    first: () => browser.navigate('first'),
    last: () => browser.navigate('last'),
    back10: () => browser.navigate('back10'),
    forward10: () => browser.navigate('forward10'),
    back100: () => browser.navigate('back100'),
    forward100: () => browser.navigate('forward100'),
    random: () => browser.random(),
    jump: () => browser.openJump(),
    chooseFromList: focusCurrentInList,
    toggleGrid: () => browser.toggleMode(),
    toggleFavourite: () => {
      const targetEntry = browser.current() ?? focusedListEntry();
      if (targetEntry) browser.toggleFavourite?.(targetEntry);
    },
    zoomIn: () => browser.zoomIn(),
    zoomOut: () => browser.zoomOut(),
    fit: () => browser.fit(),
    actualSize: () => browser.actualSize(),
    rotateRight: () => browser.rotate(1),
    rotateLeft: () => browser.rotate(-1),
    fullscreen: () => viewer.toggleFullscreen(),
    slideshow: () => slideshow.start({ random: false }),
    randomSlideshow: () => slideshow.start({ random: true }),
    rename: () => viewer.openRename?.(),
    deleteTrash: () => {
      const entry = browser.current();
      if (entry) fileOps?.trashEntries([entry]);
    },
    deletePermanent: () => {
      const entry = browser.current();
      if (!entry) return;
      activeDialog = { kind: 'permDelete', entries: [entry] };
      drawDialog();
    },
    undo: () => handleUndo(),
    back: () => viewer.stepBack(),
  };
  const imageOnly = new Set(['zoomIn', 'zoomOut', 'fit', 'actualSize', 'rotateRight', 'rotateLeft']);
  const listOnly = new Set(['toggleGrid', 'chooseFromList', 'undo', 'toggleFavourite']);
  const spaceOwners = new Set(['BUTTON', 'A', 'SUMMARY']);

  function onKeyDown(event) {
    if (event.defaultPrevented || !state.source || !root.isConnected) return;
    const target = event.target;
    if (activeEditorModal || pendingDeleteEntry || activeDialog) return;
    if (compareView?.isOpen()) {
      compareView.handleKeyDown(event);
      return;
    }
    // A field or the go-to-number form owns its keys; only Esc leaves it.
    // The animation scrubber range slider still accepts Space/Comma/Period and Escape.
    const isAnimRange = target instanceof HTMLElement && target.id === 'anim-frame-slider';
    if ((isEditable(target) && !isAnimRange) || state.jump) return;
    if (viewer.handleAnimationKey?.(event, { inList: list.contains(target), target })) { event.preventDefault(); return; }
    if (isAnimRange && event.key !== 'Escape') return;
    if (viewer.handleOcrKey(event)) { event.preventDefault(); return; }
    if (viewer.isDocumentReader() && viewer.handleReaderKey(event)) { event.preventDefault(); return; }
    // A digit moves the open file to that destination (MEDIA-VIEWER rule 4); Shift+digit copies (F057).
    const slot = destinationSlot(event);
    if (slot !== null) {
      if (browser.current() === null) return;
      sorter.moveCurrentTo(slot);
      event.preventDefault();
      return;
    }
    const copySlot = typeof destinationCopySlot === 'function' ? destinationCopySlot(event) : null;
    if (copySlot !== null) {
      if (browser.current() === null) return;
      sorter.copyCurrentTo?.(copySlot);
      event.preventDefault();
      return;
    }
    if (list.contains(target) && listKeys.has(event.key) && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
      if (moveInList(event)) event.preventDefault();
      return;
    }
    const command = viewerCommand(event, { isPlayer: viewer.isPlayer() });
    if (!command) return;
    if (command === 'next' && event.key === ' ' && isActivatable(target)) return;
    // The player's commands; Space on a focused button stays that button's.
    if (!runners[command]) {
      if (event.key === ' ' && target instanceof HTMLElement && spaceOwners.has(target.tagName)) return;
      if (viewer.player()?.run(command)) event.preventDefault();
      return;
    }
    const open = browser.current() !== null;
    if (!open && !listOnly.has(command) && command !== 'back') return;
    if (imageOnly.has(command) && browser.current()?.category !== 'IMAGE') return;
    if (command === 'back' && !viewer.stepBack()) return;
    if (command !== 'back') runners[command]();
    event.preventDefault();
  }

  function onDragOver(event) {
    if (hasReorderDragType(event.dataTransfer)) return;
    if (![...(event.dataTransfer?.types ?? [])].includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    root.classList.add('is-drop-target');
  }

  function onDragLeave(event) {
    if (!root.contains(event.relatedTarget)) root.classList.remove('is-drop-target');
  }

  function onDrop(event) {
    if (hasReorderDragType(event.dataTransfer)) return;
    if (![...(event.dataTransfer?.types ?? [])].includes('Files')) return;
    event.preventDefault();
    root.classList.remove('is-drop-target');
    browser.openDrop(event.dataTransfer, strings.localFiles);
  }

  root.addEventListener('dragover', onDragOver);
  root.addEventListener('dragleave', onDragLeave);
  root.addEventListener('drop', onDrop);
  const onVisibility = () => slideshow.setHidden(document.hidden);
  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('visibilitychange', onVisibility);
  onVisibility();

  update('all');
  const directSourceKey = savedSourceForFragment(globalThis.location?.hash);
  if (directSourceKey) {
    browser.openSavedSourceByKey(directSourceKey);
  }
  if (pendingIncomingShare) {
    const incoming = pendingIncomingShare;
    onConsumePendingIncoming?.();
    openIncomingShare(incoming);
  }

  return {
    root,
    update,
    openIncomingShare,
    dispose() {
      activeEditorModal?.close();
      compareView?.dispose();
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('visibilitychange', onVisibility);
      viewer.dispose();
    },
  };
}
