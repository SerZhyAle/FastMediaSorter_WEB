import { commandButton, element } from './components.js';
import { fill, formatSize, formatTime, messageBlock, section } from './account-parts.js';

// "Clipboard on the server" (feature matrix rows 16-19): what the server holds, the three actions, the
// paste box a refused read opens, the progress of a transfer, and the received value with its "Copy" and
// "Save". Drawn from app/clipboard-session.js; DOM only. The read of the system clipboard and its write
// start inside the person's click, so the handlers are called synchronously from the events.

function stateLine(info, strings, language) {
  if (!info) return null;
  if (info.empty) return strings.clipboardStateEmpty;
  const values = { device: info.sourceDeviceName || '-', time: formatTime(info.storedAt, language) };
  if (!info.kind) return fill(strings.clipboardStateSealed, values);
  const size = formatSize(info.size, language);
  const what = info.kind === 'text'
    ? fill(strings.clipboardWhatText, { size })
    : fill(info.kind === 'image' ? strings.clipboardWhatImage : strings.clipboardWhatFile, { name: info.name, size });
  return fill(strings.clipboardStateLine, { ...values, what });
}

function progressView(state, strings, language) {
  if (!state.busy) return null;
  const label = state.busy === 'send' ? strings.clipboardSending : strings.clipboardGetting;
  const progress = state.progress;
  return element('div', { class: 'clipboard-progress', role: 'status' }, [
    element('p', { id: 'clipboard-progress-label', text: label }),
    progress && progress.total > 0 ? element('progress', { max: progress.total, value: progress.done, 'aria-labelledby': 'clipboard-progress-label' }) : null,
    progress && progress.total > 0
      ? element('p', { class: 'explanation', text: fill(strings.clipboardProgress, { done: formatSize(progress.done, language), total: formatSize(progress.total, language) }) })
      : null,
  ]);
}

function receivedView(received, { strings, language, canCopyPicture, handlers }) {
  const size = formatSize(received.size, language);
  const description = received.kind === 'text'
    ? fill(strings.clipboardReceivedText, { size })
    : fill(received.kind === 'image' ? strings.clipboardReceivedImage : strings.clipboardReceivedFile, { name: received.name, size });
  const actions = [];
  const notes = [];
  if (received.kind === 'text' && !received.tooLarge) {
    actions.push(commandButton({ id: 'clipboard.copy', label: strings.clipboardCopy, rank: 'primary', onActivate: handlers.copy }));
  } else if (received.kind === 'image') {
    const reasonId = canCopyPicture ? null : 'clipboard-copy-reason';
    actions.push(commandButton({
      id: 'clipboard.copy',
      label: strings.clipboardCopy,
      rank: 'primary',
      attributes: canCopyPicture ? {} : { 'aria-disabled': 'true', 'aria-describedby': reasonId },
      onActivate: handlers.copy,
    }));
    if (!canCopyPicture) notes.push(element('p', { class: 'explanation', id: reasonId, text: strings.clipboardNoPictureWrite }));
  }
  if (received.tooLarge) notes.push(element('p', { class: 'explanation', text: strings.clipboardTooLarge }));
  actions.push(commandButton({
    id: 'clipboard.save',
    label: received.kind === 'text' ? strings.clipboardSaveText : strings.clipboardSave,
    rank: received.kind === 'file' || received.tooLarge ? 'primary' : 'ordinary',
    onActivate: handlers.save,
  }));
  actions.push(commandButton({ id: 'clipboard.discard', label: strings.clipboardDiscard, rank: 'secondary', onActivate: handlers.discard }));
  return element('div', { class: 'clipboard-received', id: 'clipboard-received', 'aria-labelledby': 'clipboard-received-title' }, [
    element('h3', { id: 'clipboard-received-title', text: strings.clipboardReceivedTitle }),
    element('p', { text: description }),
    ...notes,
    element('div', { class: 'command-row' }, actions),
  ]);
}

function pasteView(strings, handlers) {
  const box = element('textarea', { id: 'clipboard-paste', class: 'text-field clipboard-paste', rows: 3, 'aria-describedby': 'clipboard-paste-hint' });
  box.addEventListener('paste', (event) => {
    event.preventDefault();
    const data = event.clipboardData;
    handlers.paste({ text: data?.getData('text/plain') ?? '', files: [...(data?.files ?? [])] });
  });
  return element('div', { class: 'local-field clipboard-paste-field' }, [
    element('label', { for: 'clipboard-paste', text: strings.clipboardPasteLabel }),
    box,
    element('p', { class: 'explanation', id: 'clipboard-paste-hint', text: strings.clipboardPasteHint }),
    element('div', { class: 'command-row' }, [
      commandButton({ id: 'clipboard.closePaste', label: strings.clipboardPasteClose, rank: 'secondary', onActivate: handlers.closePaste }),
    ]),
  ]);
}

function shortcutsView(shortcutInfo, strings, handlers) {
  const info = shortcutInfo ?? { supported: true, standalone: false, reason: null, canInstall: false };
  const children = [element('h3', { text: strings.clipboardShortcutsTitle })];
  if (info.standalone) {
    children.push(element('p', { class: 'explanation', id: 'clipboard-shortcuts-status', text: strings.clipboardShortcutsStandalone }));
    return element('div', { class: 'clipboard-shortcuts', id: 'clipboard-shortcuts' }, children);
  }
  const canInstall = Boolean(info.supported && info.canInstall && typeof handlers.installApp === 'function');
  let reasonKey = 'clipboardShortcutsMenu';
  if (!info.supported) {
    reasonKey = info.reason === 'firefox'
      ? 'clipboardShortcutsNoFirefox'
      : (info.reason === 'ios-safari' ? 'clipboardShortcutsNoIosSafari' : 'clipboardShortcutsNoOldSafari');
  } else if (canInstall) {
    reasonKey = 'clipboardShortcutsPrompt';
  }
  const reasonId = 'clipboard-shortcuts-reason';
  children.push(
    element('div', { class: 'command-row' }, [
      commandButton({
        id: 'clipboard.installApp',
        label: strings.clipboardInstallApp,
        rank: canInstall ? 'primary' : 'ordinary',
        attributes: canInstall ? { 'aria-describedby': reasonId } : { 'aria-disabled': 'true', 'aria-describedby': reasonId },
        onActivate: () => { if (canInstall) handlers.installApp(); },
      }),
    ]),
    element('p', { class: 'explanation', id: reasonId, text: strings[reasonKey] }),
  );
  return element('div', { class: 'clipboard-shortcuts', id: 'clipboard-shortcuts' }, children);
}

export function clipboardSection({ state, strings, language, host, canCopyPicture, shortcutInfo, handlers }) {
  const children = [];
  if (state.availability !== 'ok') {
    if (state.availability === 'server-no-e2e') children.push(messageBlock({ kind: 'row', id: 'server-no-e2e' }, strings, language));
    else {
      const key = { guest: 'clipboardGuest', 'not-offered': 'clipboardNotOffered' }[state.availability] ?? 'clipboardNotConnected';
      children.push(element('p', { class: 'explanation', text: strings[key] }));
    }
    return section('account-clipboard', strings.clipboardTitle, children);
  }
  const line = stateLine(state.info, strings, language);
  if (line) children.push(element('p', { id: 'clipboard-state', text: line }));
  const message = messageBlock(state.message, strings, language, { host, command: 'clipboard.nextStep' });
  if (message) children.push(message);
  else if (state.notice) {
    const values = { ...state.notice.values };
    if ('storedAt' in values) values.time = formatTime(values.storedAt, language);
    children.push(element('p', { role: 'status', text: fill(strings[state.notice.key], values) }));
  }
  const progress = progressView(state, strings, language);
  if (progress) children.push(progress);
  const busy = state.busy ? 'true' : null;
  const file = element('input', { type: 'file', id: 'clipboard-file', hidden: true, 'aria-label': strings.clipboardSendFile });
  file.addEventListener('change', () => {
    const picked = [...file.files];
    file.value = '';
    if (picked.length > 0) handlers.sendFiles(picked);
  });
  children.push(element('div', { class: 'command-row' }, [
    commandButton({ id: 'clipboard.send', label: strings.clipboardSend, rank: 'primary', attributes: { 'aria-disabled': busy }, onActivate: handlers.send }),
    commandButton({ id: 'clipboard.sendFile', label: strings.clipboardSendFile, attributes: { 'aria-disabled': busy }, onActivate: () => file.click() }),
    commandButton({ id: 'clipboard.get', label: strings.clipboardGet, attributes: { 'aria-disabled': busy }, onActivate: handlers.get }),
    file,
  ]));
  children.push(element('p', { class: 'explanation', text: strings.clipboardDropHint }));
  if (state.pasteOpen) children.push(pasteView(strings, handlers));
  if (state.received) children.push(receivedView(state.received, { strings, language, canCopyPicture, handlers }));
  children.push(shortcutsView(shortcutInfo, strings, handlers));
  const root = section('account-clipboard', strings.clipboardTitle, children);
  root.addEventListener('dragover', (event) => {
    if ([...(event.dataTransfer?.types ?? [])].includes('Files')) event.preventDefault();
  });
  root.addEventListener('drop', (event) => {
    const files = [...(event.dataTransfer?.files ?? [])];
    if (files.length === 0) return;
    event.preventDefault();
    if (!state.busy) handlers.sendFiles(files);
  });
  return root;
}
