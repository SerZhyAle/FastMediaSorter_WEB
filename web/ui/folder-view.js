import { commandButton, element, markUnavailable } from './components.js';
import { fill, formatSize, messageBlock, section } from './account-parts.js';

// The folder section of the exchange screen (FMSWEB-0018, matrix rows 27-30): one folder resource
// of another device, opened from the device list, browsed like a folder - enter, go back up,
// download, upload (by picker or drop), copy, move/rename, delete. Delete and move ask first and
// the question names the file and the device; there is no "do not ask again". DOM only: every
// operation is a method of app/folder-session.js.

function folderPathLine(path) {
  return path.length === 0 ? '/' : `/${path.join('/')}`;
}

// A modal confirmation naming the file and the device; Escape and Cancel keep everything.
export function folderConfirm(root, { text, confirmLabel, strings, onConfirm, onClose }) {
  const dialog = element('dialog', { class: 'account-dialog', 'aria-labelledby': 'folder-dialog-text' });
  const confirm = commandButton({ id: 'folder.confirm', label: confirmLabel, rank: 'destructive' });
  const cancel = commandButton({ id: 'folder.cancel', label: strings.folderCancel, rank: 'secondary', onActivate: () => dialog.close() });
  confirm.addEventListener('click', () => {
    dialog.close();
    onConfirm();
  });
  dialog.append(
    element('p', { id: 'folder-dialog-text', text }),
    element('div', { class: 'command-row account-actions' }, [cancel, confirm]),
  );
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (!root.querySelector('dialog[open]')) onClose?.();
  });
  root.append(dialog);
  dialog.showModal();
  cancel.focus();
}

// A modal question with one text answer (a destination path/name, a new folder's name).
export function folderPrompt(root, { label, value = '', submitLabel, strings, onSubmit, onClose }) {
  const dialog = element('dialog', { class: 'account-dialog', 'aria-labelledby': 'folder-prompt-label' });
  const field = element('input', { id: 'folder-prompt-input', type: 'text', class: 'text-field', value, autocomplete: 'off', spellcheck: 'false' });
  const submit = commandButton({ id: 'folder.promptSubmit', label: submitLabel, rank: 'primary', attributes: { type: 'submit' } });
  const cancel = commandButton({ id: 'folder.promptCancel', label: strings.folderCancel, rank: 'secondary', onActivate: () => dialog.close() });
  const form = element('form', { class: 'account-form', novalidate: true }, [
    element('label', { for: 'folder-prompt-input', id: 'folder-prompt-label', text: label }),
    field,
    element('div', { class: 'command-row account-actions' }, [cancel, submit]),
  ]);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const answer = field.value.trim();
    dialog.close();
    if (answer) onSubmit(answer);
  });
  dialog.append(form);
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (!root.querySelector('dialog[open]')) onClose?.();
  });
  root.append(dialog);
  dialog.showModal();
  field.focus();
  field.select();
}

function entryItem(entry, { state, strings, language, format, onEnter, onDownload, onCopy, onMove, onDelete }) {
  const id = `folder.entry.${entry.name}`;
  const item = element('li', { class: `folder-entry${entry.isDir ? ' folder-dir' : ' folder-file'}`, 'data-entry-name': entry.name }, [
    element('span', { class: 'folder-entry-name', text: entry.name }),
    entry.isDir ? null : element('span', { class: 'folder-entry-size', text: format(entry.size, language) }),
    element('span', { class: 'command-row folder-entry-commands' }, [
      entry.isDir
        ? commandButton({ id: `${id}.open`, label: fill(strings.folderOpenDir, { name: entry.name }), rank: 'secondary', onActivate: () => onEnter(entry) })
        : commandButton({ id: `${id}.download`, label: fill(strings.folderDownload, { name: entry.name }), rank: 'secondary', onActivate: () => onDownload(entry) }),
      commandButton({ id: `${id}.copy`, label: fill(strings.folderCopy, { name: entry.name }), rank: 'secondary', onActivate: () => onCopy(entry) }),
      commandButton({ id: `${id}.move`, label: fill(strings.folderMove, { name: entry.name }), rank: 'secondary', onActivate: () => onMove(entry) }),
      commandButton({ id: `${id}.delete`, label: fill(strings.folderDelete, { name: entry.name }), rank: 'destructive', onActivate: () => onDelete(entry) }),
    ]),
  ]);
  if (state.busy) {
    item.querySelectorAll('button').forEach((button) => button.setAttribute('aria-disabled', 'true'));
  }
  return item;
}

function busyTextKey(busy) {
  if (busy === 'download') return 'folderDownloading';
  if (busy === 'upload') return 'folderUploading';
  if (busy === 'opening') return 'folderOpening';
  return 'folderWorking';
}

// state: the folder session's state object; handlers wrap the session's methods and the view's
// confirmations.
export function folderSection({ state, strings, language, format = { size: formatSize }, handlers }) {
  if (!state.resource) return null;
  const children = [];
  const message = messageBlock(state.message, strings, language);
  if (message) children.push(message);
  if (state.notice) children.push(element('p', { role: 'status', text: fill(strings[state.notice.key] ?? '', state.notice.values) }));

  if (state.phase === 'pin') {
    const form = element('form', { class: 'account-form', id: 'folder-pin-form', novalidate: true }, [
      element('p', { text: fill(strings.folderPinIntro, { name: state.resource.name, device: state.resource.deviceName }) }),
      element('div', { class: 'local-field account-field' }, [
        element('label', { for: 'folder-pin', text: strings.folderPinLabel }),
        element('input', { id: 'folder-pin', type: 'password', class: 'text-field', autocomplete: 'off', inputmode: 'numeric' }),
        element('p', { class: 'explanation', text: strings.folderPinHint }),
      ]),
      element('div', { class: 'command-row' }, [
        commandButton({ id: 'folder.pinOpen', label: strings.folderOpenAction, rank: 'primary', attributes: { type: 'submit' } }),
        commandButton({ id: 'folder.pinCancel', label: strings.folderCancel, rank: 'secondary', onActivate: () => handlers.cancelPin() }),
      ]),
    ]);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const field = form.querySelector('#folder-pin');
      const pin = field.value;
      field.value = '';
      handlers.submitPin(pin);
    });
    children.push(form);
    return section('account-folders', strings.folderTitle, children);
  }

  children.push(element('p', { class: 'explanation', text: fill(strings.folderOf, { name: state.resource.name, device: state.resource.deviceName }) }));

  if (state.phase === 'opening' || state.busy) {
    const line = state.progress
      ? fill(strings.folderProgress, { done: format.size(state.progress.done, language), total: format.size(state.progress.total, language) })
      : strings[busyTextKey(state.busy ?? 'opening')];
    children.push(element('p', { role: 'status', text: line }));
  }

  if (state.phase === 'idle' || state.phase === 'failed') {
    children.push(element('div', { class: 'command-row folder-commands' }, [
      handlers.reopen ? commandButton({ id: 'folder.reopen', label: strings.folderReopen, rank: 'primary', onActivate: () => handlers.reopen() }) : null,
      commandButton({ id: 'folder.close', label: strings.folderClose, rank: 'secondary', onActivate: () => handlers.close() }),
    ]));
    return section('account-folders', strings.folderTitle, children);
  }

  if (state.phase === 'open') {
    const busyAttr = state.busy ? 'true' : null;
    const path = element('p', { class: 'folder-path' }, [
      element('span', { class: 'account-caption', text: `${strings.folderPath}: ` }),
      element('code', { text: folderPathLine(state.path) }),
    ]);
    const upload = element('input', { id: 'folder-upload-input', type: 'file', multiple: true, hidden: true, 'aria-label': strings.folderUpload });
    upload.addEventListener('change', () => {
      const files = [...upload.files];
      upload.value = '';
      if (files.length > 0 && !state.busy) handlers.upload(files);
    });
    const commands = element('div', { class: 'command-row folder-commands' }, [
      state.path.length > 0
        ? commandButton({ id: 'folder.up', label: strings.folderUp, rank: 'secondary', attributes: { 'aria-disabled': busyAttr }, onActivate: () => !state.busy && handlers.goUp() })
        : null,
      commandButton({ id: 'folder.refresh', label: strings.folderRefresh, rank: 'secondary', attributes: { 'aria-disabled': busyAttr }, onActivate: () => !state.busy && handlers.refresh() }),
      commandButton({ id: 'folder.newFolder', label: strings.folderNewFolder, rank: 'secondary', attributes: { 'aria-disabled': busyAttr }, onActivate: () => !state.busy && handlers.mkdir() }),
      commandButton({ id: 'folder.upload', label: strings.folderUpload, rank: 'secondary', attributes: { 'aria-disabled': busyAttr }, onActivate: () => !state.busy && upload.click() }),
      commandButton({ id: 'folder.close', label: strings.folderClose, rank: 'secondary', onActivate: () => handlers.close() }),
      upload,
    ]);
    const list = state.listing
      ? element('p', { role: 'status', text: strings.folderListing })
      : state.entries.length === 0
        ? element('p', { role: 'status', text: strings.folderEmpty })
        : element('ul', { class: 'folder-list' }, state.entries.map((entry) => entryItem(entry, {
          state,
          strings,
          language,
          format: format.size,
          onEnter: (item) => !state.busy && handlers.enter(item),
          onDownload: (item) => !state.busy && handlers.download(item),
          onCopy: (item) => !state.busy && handlers.copy(item),
          onMove: (item) => !state.busy && handlers.move(item),
          onDelete: (item) => !state.busy && handlers.delete(item),
        })));
    children.push(path, commands, element('p', { class: 'explanation', text: strings.folderDropHint }), list);
    const root = section('account-folders', strings.folderTitle, children);
    root.addEventListener('dragover', (event) => {
      if ([...(event.dataTransfer?.types ?? [])].includes('Files')) {
        event.preventDefault();
        root.classList.add('is-drop-target');
      }
    });
    root.addEventListener('dragleave', () => {
      root.classList.remove('is-drop-target');
    });
    root.addEventListener('drop', (event) => {
      root.classList.remove('is-drop-target');
      const files = [...(event.dataTransfer?.files ?? [])];
      if (files.length === 0) return;
      event.preventDefault();
      if (!state.busy) handlers.upload(files);
    });
    return root;
  }

  return section('account-folders', strings.folderTitle, children);
}

// The Open button of one folder row of the device list, with its one-line reason when the folder
// cannot be opened right now (criterion 8's visible and disabled with reason).
export function folderOpenButton(folder, device, { strings, onOpen, wasmSupported = typeof globalThis.WebAssembly?.instantiate === 'function' }) {
  const button = commandButton({
    id: `folder.open.${folder.resourceId}`,
    label: fill(strings.devicesFolderOpen, { name: folder.name }),
    rank: 'secondary',
    onActivate: () => onOpen(folder.resourceId),
  });
  if (!wasmSupported) {
    return markUnavailable(button, strings.devicesFolderNoWasm);
  }
  if (!folder.supported || folder.unknownProtection) {
    return markUnavailable(button, strings.folderNoSupport);
  }
  if (device.presence !== 'online') {
    return markUnavailable(button, strings.devicesFolderOffline);
  }
  return button;
}
