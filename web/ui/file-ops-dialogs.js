import { buildBatchRenamePlan } from '../app/file-ops.js';
import { commandButton, element, markUnavailable } from './components.js';

// Accessible dialogs for rename, batch rename, new folder, app trash, file tools (duplicate finder,
// delete by size, ZIP create & password extraction), and destructive confirmation (Cancel first).

function fill(text, values) {
  return String(text || '').replace(/\{(\w+)\}/gu, (match, name) => String(values[name] ?? match));
}

export function buildConfirmActionDialog({ title, hint, confirmLabel, strings, onConfirm, onCancel }) {
  const cancelBtn = commandButton({ id: 'confirm.cancel', label: strings.cancel, rank: 'secondary', onActivate: onCancel });
  const okBtn = commandButton({ id: 'confirm.action', label: confirmLabel, rank: 'danger', onActivate: onConfirm });
  const dialog = element('section', {
    class: 'confirm-dialog',
    role: 'alertdialog',
    'aria-modal': 'true',
    'aria-label': title,
  }, [
    element('h3', { class: 'block-heading', text: title }),
    hint ? element('p', { class: 'explanation', text: hint }) : null,
    element('div', { class: 'command-row' }, [cancelBtn, okBtn]),
  ]);
  dialog.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
  });
  return dialog;
}

export function buildRenameDialog({ currentName, strings, onSubmit, onCancel }) {
  const input = element('input', {
    id: 'rename-file-input',
    class: 'text-field',
    type: 'text',
    value: currentName,
    autocomplete: 'off',
  });
  const form = element('form', { class: 'file-ops-dialog', role: 'dialog', 'aria-label': strings.renameFile }, [
    element('label', { for: 'rename-file-input', text: strings.renamePromptLabel }),
    input,
    element('div', { class: 'command-row' }, [
      commandButton({ id: 'rename.cancel', label: strings.cancel, rank: 'secondary', onActivate: onCancel }),
      commandButton({ id: 'rename.apply', label: strings.renameApply, rank: 'primary', attributes: { type: 'submit' } }),
    ]),
  ]);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    onSubmit(input.value);
  });
  form.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
  });
  return form;
}

export function buildNewFolderDialog({ strings, onSubmit, onCancel }) {
  const input = element('input', {
    id: 'new-folder-input',
    class: 'text-field',
    type: 'text',
    autocomplete: 'off',
  });
  const form = element('form', { class: 'file-ops-dialog', role: 'dialog', 'aria-label': strings.newFolder }, [
    element('label', { for: 'new-folder-input', text: strings.newFolderLabel }),
    input,
    element('div', { class: 'command-row' }, [
      commandButton({ id: 'mkdir.cancel', label: strings.cancel, rank: 'secondary', onActivate: onCancel }),
      commandButton({ id: 'mkdir.create', label: strings.newFolderCreate, rank: 'primary', attributes: { type: 'submit' } }),
    ]),
  ]);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    onSubmit(input.value);
  });
  form.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
  });
  return form;
}

export function buildBatchRenameDialog({ entries, existingNames, strings, onApply, onCancel }) {
  const patternInput = element('input', { id: 'br-pattern', class: 'text-field', type: 'text', value: '{name}_{n:3}.{ext}' });
  const findInput = element('input', { id: 'br-find', class: 'text-field', type: 'text', value: '' });
  const replaceInput = element('input', { id: 'br-replace', class: 'text-field', type: 'text', value: '' });
  const startInput = element('input', { id: 'br-start', class: 'text-field', type: 'number', min: '0', value: '1' });
  const previewList = element('ul', { class: 'rename-preview', 'aria-label': strings.batchRenamePreview });

  function refreshPreview() {
    const plan = buildBatchRenamePlan(entries, {
      pattern: patternInput.value,
      find: findInput.value,
      replace: replaceInput.value,
      startNumber: Number(startInput.value) || 1,
      existingNames,
    });
    previewList.replaceChildren(...plan.slice(0, 40).map((row) => element('li', {
      class: row.status === 'clash' || row.status === 'invalid' ? 'rename-preview-row is-error' : 'rename-preview-row',
    }, [
      element('span', { text: `${row.oldName} -> ${row.newName}` }),
      row.status !== 'ok' && row.status !== 'unchanged' ? element('span', { text: `(${row.status})` }) : null,
    ])));
  }

  for (const inp of [patternInput, findInput, replaceInput, startInput]) {
    inp.addEventListener('input', refreshPreview);
  }
  refreshPreview();

  const form = element('form', { class: 'file-ops-dialog', role: 'dialog', 'aria-label': strings.batchRename }, [
    element('h3', { class: 'block-heading', text: strings.batchRename }),
    element('div', { class: 'local-field' }, [element('label', { for: 'br-pattern', text: strings.batchRenamePattern }), patternInput]),
    element('div', { class: 'local-field' }, [element('label', { for: 'br-find', text: strings.batchRenameFind }), findInput]),
    element('div', { class: 'local-field' }, [element('label', { for: 'br-replace', text: strings.batchRenameReplace }), replaceInput]),
    element('div', { class: 'local-field' }, [element('label', { for: 'br-start', text: strings.batchRenameStart }), startInput]),
    element('p', { class: 'local-note', text: strings.batchRenamePreview }),
    previewList,
    element('div', { class: 'command-row' }, [
      commandButton({ id: 'batchRename.cancel', label: strings.cancel, rank: 'secondary', onActivate: onCancel }),
      commandButton({ id: 'batchRename.apply', label: strings.batchRenameApply, rank: 'primary', attributes: { type: 'submit' } }),
    ]),
  ]);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    onApply({
      pattern: patternInput.value,
      find: findInput.value,
      replace: replaceInput.value,
      startNumber: Number(startInput.value) || 1,
    });
  });
  form.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
  });
  return form;
}

export function buildTrashPanel({ fileOps, strings, format, locale, onClose }) {
  const { trashItems, trashTotalBytes } = fileOps.state;
  const title = fill(strings.appTrashTitle, {
    count: trashItems.length,
    size: format.size(trashTotalBytes, locale()),
  });
  const list = element('ul', { class: 'file-ops-list' }, trashItems.map((item) => element('li', { class: 'file-ops-row' }, [
    element('span', { text: `${item.name} (${format.size(item.size, locale())}, ${item.folderLabel})` }),
    element('div', { class: 'command-row' }, [
      commandButton({
        id: `trash.restore.${item.id}`, label: strings.trashRestore, rank: 'primary',
        onActivate: () => fileOps.restoreTrashItem(item.id),
      }),
      commandButton({
        id: `trash.download.${item.id}`, label: strings.trashDownload, rank: 'secondary',
        onActivate: () => fileOps.downloadTrashItem(item.id),
      }),
      commandButton({
        id: `trash.purge.${item.id}`, label: strings.trashPurge, rank: 'danger',
        onActivate: () => fileOps.purgeTrashItem(item.id),
      }),
    ]),
  ])));
  const panel = element('section', { class: 'file-ops-dialog', role: 'dialog', 'aria-label': title }, [
    element('h3', { class: 'block-heading', text: title }),
    trashItems.length === 0 ? element('p', { class: 'local-note', text: strings.appTrashEmpty }) : list,
    element('div', { class: 'command-row' }, [
      commandButton({ id: 'trash.close', label: strings.cancel, rank: 'secondary', onActivate: onClose }),
      commandButton({ id: 'trash.cleanup', label: strings.trashCleanupNow, onActivate: () => fileOps.runTrashCleanup() }),
      trashItems.length > 0 ? commandButton({
        id: 'trash.empty', label: strings.trashEmptyAll, rank: 'danger',
        onActivate: () => fileOps.emptyTrash(),
      }) : null,
    ]),
  ]);
  panel.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  });
  return panel;
}

export function buildFileToolsPanel({ browser, fileOps, strings, format, locale, onClose }) {
  const writable = fileOps.isWritableSource();
  const { duplicates, sizeScan, busy } = fileOps.state;

  // Section 1: Duplicate finder
  const dupRecursive = element('input', { type: 'checkbox', id: 'dup-recursive', class: 'boolean-check' });
  const dupEmpty = element('input', { type: 'checkbox', id: 'dup-empty', class: 'boolean-check' });
  const dupBtn = commandButton({
    id: 'tools.dupScan', label: strings.dupScanBtn, rank: 'primary',
    onActivate: () => fileOps.scanDuplicates({ recursive: dupRecursive.checked, includeEmpty: dupEmpty.checked }),
  });
  if (busy) dupBtn.setAttribute('aria-disabled', 'true');

  const dupNodes = [];
  if (duplicates && !duplicates.cancelled) {
    if (duplicates.groups.length === 0) {
      dupNodes.push(element('p', { class: 'local-note', text: strings.dupNone }));
    } else {
      dupNodes.push(element('p', {
        class: 'local-note',
        text: fill(strings.dupSummary, { groups: duplicates.groups.length, size: format.size(duplicates.stats.wastedBytes, locale()) }),
      }));
      const extraItems = duplicates.groups.flatMap((group) => group.items.slice(1));
      let trashDupBtn = commandButton({
        id: 'tools.dupTrashExtras', label: strings.dupDeleteAllExtras, rank: 'danger',
        onActivate: () => fileOps.deleteScannedItems(extraItems, { permanent: false }),
      });
      if (!writable) trashDupBtn = markUnavailable(trashDupBtn, strings.fileOpsUnavailable);
      dupNodes.push(trashDupBtn);
      dupNodes.push(element('div', { class: 'file-ops-list' }, duplicates.groups.slice(0, 20).map((group) => (
        element('div', { class: 'dup-group' }, [
          element('strong', { text: `${format.size(group.size, locale())} (${group.items.length})` }),
          ...group.items.map((item) => element('span', { text: item.path?.length ? `${item.path.join('/')}/${item.name}` : item.name })),
        ])
      ))));
    }
  }

  // Section 2: Delete by size
  const sizeMode = element('select', { id: 'size-mode', class: 'select-field' }, [
    element('option', { value: 'below', text: strings.sizeModeBelow }),
    element('option', { value: 'above', text: strings.sizeModeAbove }),
  ]);
  const sizeKb = element('input', { id: 'size-kb', class: 'text-field', type: 'number', min: '0', value: String(Math.round((sizeScan?.bytes ?? 102400) / 1024)) });
  if (sizeScan?.mode) sizeMode.value = sizeScan.mode;
  const sizeScanBtn = commandButton({
    id: 'tools.sizeScan', label: strings.sizeScanBtn,
    onActivate: () => fileOps.scanBySize({ mode: sizeMode.value, bytes: (Number(sizeKb.value) || 0) * 1024, recursive: dupRecursive.checked }),
  });
  const sizeResultNodes = [];
  if (sizeScan) {
    const total = sizeScan.matches.reduce((s, item) => s + Number(item.size || 0), 0);
    sizeResultNodes.push(element('p', {
      class: 'local-note',
      text: fill(strings.sizeMatchesCount, { count: sizeScan.matches.length, size: format.size(total, locale()) }),
    }));
    if (sizeScan.matches.length > 0) {
      let trashBtn = commandButton({
        id: 'tools.sizeTrash', label: strings.sizeTrashMatches,
        onActivate: () => fileOps.deleteScannedItems(sizeScan.matches, { permanent: false }),
      });
      let permBtn = commandButton({
        id: 'tools.sizePerm', label: strings.sizePermMatches, rank: 'danger',
        onActivate: () => fileOps.deleteScannedItems(sizeScan.matches, { permanent: true }),
      });
      if (!writable) {
        trashBtn = markUnavailable(trashBtn, strings.fileOpsUnavailable);
        permBtn = markUnavailable(permBtn, strings.fileOpsUnavailable);
      }
      sizeResultNodes.push(element('div', { class: 'command-row' }, [trashBtn, permBtn]));
    }
  }

  // Section 3: ZIP create & extract with password
  const selected = browser.selectedEntries();
  const zipNameInput = element('input', { id: 'zip-create-name', class: 'text-field', type: 'text', value: 'archive.zip' });
  const zipSaveFolder = element('input', { type: 'checkbox', id: 'zip-save-folder', class: 'boolean-check' });
  if (!writable) zipSaveFolder.disabled = true;
  const zipCreateBtn = commandButton({
    id: 'tools.zipCreate', label: strings.zipCreateBtn,
    onActivate: () => fileOps.createZipArchive(selected.length > 0 ? selected : browser.state.files, {
      archiveName: zipNameInput.value,
      saveToFolder: zipSaveFolder.checked,
      compress: true,
    }),
  });
  if (browser.state.files.length === 0) zipCreateBtn.setAttribute('aria-disabled', 'true');

  const zipFileInput = element('input', { id: 'zip-extract-file', type: 'file', accept: '.zip,.cbz' });
  const zipPassInput = element('input', { id: 'zip-extract-password', class: 'text-field', type: 'password', autocomplete: 'off' });
  const zipSubInput = element('input', { id: 'zip-extract-subfolder', class: 'text-field', type: 'text', autocomplete: 'off' });
  const zipExtractBtn = commandButton({
    id: 'tools.zipExtract', label: strings.zipExtractBtn, rank: 'primary',
    onActivate: () => {
      const file = zipFileInput.files?.[0];
      if (!file) return;
      fileOps.extractZipArchive(file, {
        password: zipPassInput.value,
        saveToFolder: writable,
        subfolder: zipSubInput.value,
      });
    },
  });

  const panel = element('section', { class: 'file-ops-dialog', role: 'dialog', 'aria-label': strings.fileTools }, [
    element('h3', { class: 'block-heading', text: strings.dupFinderTitle }),
    element('div', { class: 'command-row' }, [
      element('label', { class: 'choice-option', for: 'dup-recursive' }, [dupRecursive, element('span', { text: strings.dupRecursive })]),
      element('label', { class: 'choice-option', for: 'dup-empty' }, [dupEmpty, element('span', { text: strings.dupIncludeEmpty })]),
      dupBtn,
    ]),
    ...dupNodes,
    element('h3', { class: 'block-heading', text: strings.sizeFinderTitle }),
    element('div', { class: 'command-row' }, [
      element('div', { class: 'local-field' }, [element('label', { for: 'size-mode', text: strings.sizeFinderTitle }), sizeMode]),
      element('div', { class: 'local-field' }, [element('label', { for: 'size-kb', text: strings.sizeThresholdKb }), sizeKb]),
      sizeScanBtn,
    ]),
    ...sizeResultNodes,
    element('h3', { class: 'block-heading', text: strings.zipToolsTitle }),
    element('div', { class: 'command-row' }, [
      element('div', { class: 'local-field' }, [element('label', { for: 'zip-create-name', text: strings.zipArchiveName }), zipNameInput]),
      element('label', { class: 'choice-option', for: 'zip-save-folder' }, [zipSaveFolder, element('span', { text: strings.zipSaveToFolder })]),
      zipCreateBtn,
    ]),
    element('div', { class: 'command-row' }, [
      element('div', { class: 'local-field' }, [element('label', { for: 'zip-extract-file', text: strings.zipPickToExtract }), zipFileInput]),
      element('div', { class: 'local-field' }, [element('label', { for: 'zip-extract-password', text: strings.zipPasswordLabel }), zipPassInput]),
      element('div', { class: 'local-field' }, [element('label', { for: 'zip-extract-subfolder', text: strings.zipSubfolderLabel }), zipSubInput]),
      zipExtractBtn,
    ]),
    element('div', { class: 'command-row' }, [
      commandButton({ id: 'tools.close', label: strings.cancel, rank: 'secondary', onActivate: onClose }),
      busy ? commandButton({ id: 'tools.cancelWork', label: strings.cancel, rank: 'danger', onActivate: () => fileOps.cancelWork() }) : null,
    ]),
  ]);
  panel.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  });
  return panel;
}
