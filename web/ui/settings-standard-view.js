import { commandButton, element, markUnavailable } from './components.js';
import { fill, formatTime, messageBlock, section } from './account-parts.js';
import { accountMessage, settingsStandardHonestText } from '../app/account-messages.js';
import { SETTINGS_GROUPS } from '../app/settings-standard.js';

// "Settings standard on the server" (matrix row 151 / F151; DEVICE-EXCHANGE 1.28 section 52):
// explicit Save as STANDARD and Read STANDARD actions with keyboard-accessible group selection,
// verbatim item HB honest disclosure, exclusions notice, and disabled-with-reason gating.

function openGroupDialog({ mode, root, strings, onConfirm, onDialogClose }) {
  const isSave = mode === 'save';
  const titleId = 'settings-standard-dialog-title';
  const descId = 'settings-standard-dialog-desc';
  const hintId = 'settings-standard-dialog-hint';
  const dialog = element('dialog', {
    class: 'account-dialog settings-standard-dialog',
    'aria-labelledby': titleId,
    'aria-describedby': descId,
  });

  const checkboxes = [];
  const groupRows = SETTINGS_GROUPS.map((group) => {
    const inputId = `settings-standard-group-${group.id}`;
    const descNodeId = `${inputId}-desc`;
    const input = element('input', {
      type: 'checkbox',
      id: inputId,
      value: group.id,
      class: 'boolean-check',
      'aria-describedby': descNodeId,
    });
    input.checked = true;
    checkboxes.push(input);
    return element('div', { class: 'settings-standard-group-row' }, [
      element('label', { for: inputId, class: 'settings-standard-group-label' }, [
        input,
        element('span', { class: 'settings-standard-group-title', text: strings[group.labelKey] }),
      ]),
      element('p', { id: descNodeId, class: 'explanation settings-standard-group-desc', text: strings[group.descKey] }),
    ]);
  });

  const hintNode = element('p', { id: hintId, class: 'explanation', role: 'status', text: '' });
  const confirmBtn = commandButton({
    id: 'settingsStandard.confirm',
    label: isSave ? strings.settingsStandardSaveConfirmAction : strings.settingsStandardReadConfirmAction,
    rank: isSave ? 'destructive' : 'primary',
    onActivate: () => {
      const selected = checkboxes.filter((box) => box.checked).map((box) => box.value);
      if (selected.length === 0) return;
      closeDialog();
      onConfirm(selected);
    },
  });

  function syncSelection() {
    const count = checkboxes.filter((box) => box.checked).length;
    if (count === 0) {
      confirmBtn.setAttribute('aria-disabled', 'true');
      confirmBtn.classList.add('is-unavailable');
      hintNode.textContent = strings.settingsStandardNoGroupsSelected;
    } else {
      confirmBtn.removeAttribute('aria-disabled');
      confirmBtn.classList.remove('is-unavailable');
      hintNode.textContent = '';
    }
  }

  for (const box of checkboxes) {
    box.addEventListener('change', syncSelection);
  }

  const cancelBtn = commandButton({
    id: 'settingsStandard.cancel',
    label: strings.accountCancel,
    rank: 'secondary',
    onActivate: () => closeDialog(),
  });

  function closeDialog() {
    if (typeof dialog.close === 'function') {
      if (dialog.open) dialog.close();
      dialog.remove?.();
    } else {
      dialog.removeAttribute('open');
      dialog.remove?.();
      onDialogClose?.();
    }
  }

  dialog.addEventListener('close', () => {
    dialog.remove?.();
    onDialogClose?.();
  });

  dialog.append(
    element('h3', { id: titleId, text: isSave ? strings.settingsStandardSaveDialogTitle : strings.settingsStandardReadDialogTitle }),
    element('p', { id: descId, text: isSave ? strings.settingsStandardSaveConfirmText : strings.settingsStandardReadConfirmText }),
    element('div', { class: 'command-row' }, [
      commandButton({
        id: 'settingsStandard.selectAll',
        label: strings.settingsStandardSelectAll,
        rank: 'secondary',
        onActivate: () => {
          for (const box of checkboxes) box.checked = true;
          syncSelection();
        },
      }),
      commandButton({
        id: 'settingsStandard.selectNone',
        label: strings.settingsStandardSelectNone,
        rank: 'secondary',
        onActivate: () => {
          for (const box of checkboxes) box.checked = false;
          syncSelection();
        },
      }),
    ]),
    element('fieldset', { class: 'settings-standard-groups' }, [
      element('legend', { text: strings.settingsStandardGroupsLegend }),
      ...groupRows,
    ]),
    hintNode,
    element('div', { class: 'command-row account-actions' }, [cancelBtn, confirmBtn]),
  );

  root.append(dialog);
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  cancelBtn.focus();
}

export function settingsStandardSection({ state, strings, language, host, root, handlers }) {
  const children = [
    element('p', { class: 'explanation', id: 'settings-standard-honest', text: settingsStandardHonestText(language) }),
    element('p', { class: 'explanation', text: strings.settingsStandardExclusionsNote }),
  ];

  const savedFormatted = state.lastSavedAt ? formatTime(state.lastSavedAt, language) : '';
  const readFormatted = state.lastReadAt ? formatTime(state.lastReadAt, language) : '';
  if (savedFormatted) {
    children.push(element('p', { class: 'explanation settings-standard-meta', text: fill(strings.settingsStandardLastSaved, { time: savedFormatted }) }));
  }
  if (readFormatted) {
    children.push(element('p', { class: 'explanation settings-standard-meta', text: fill(strings.settingsStandardLastRead, { time: readFormatted }) }));
  }

  const noticeBlock = messageBlock(state.message, strings, language, { host, command: 'settingsStandard.nextStep' });
  if (noticeBlock) {
    children.push(noticeBlock);
  } else if (state.notice) {
    children.push(element('p', { role: 'status', id: 'settings-standard-status', text: fill(strings[state.notice.key], state.notice.values) }));
  } else if (state.busy) {
    children.push(element('p', { role: 'status', id: 'settings-standard-status', text: state.busy === 'save' ? strings.settingsStandardSaving : strings.settingsStandardReading }));
  }

  const busyAttr = state.busy ? 'true' : null;
  const saveButton = commandButton({
    id: 'settingsStandard.save',
    label: strings.settingsStandardSaveAction,
    rank: 'primary',
    attributes: { 'aria-disabled': busyAttr },
    onActivate: () => {
      if (state.busy || state.availability !== 'ok') return;
      openGroupDialog({ mode: 'save', root, strings, onConfirm: handlers.save, onDialogClose: handlers.onDialogClose });
    },
  });
  const readButton = commandButton({
    id: 'settingsStandard.read',
    label: strings.settingsStandardReadAction,
    rank: 'ordinary',
    attributes: { 'aria-disabled': busyAttr },
    onActivate: () => {
      if (state.busy || state.availability !== 'ok') return;
      openGroupDialog({ mode: 'read', root, strings, onConfirm: handlers.read, onDialogClose: handlers.onDialogClose });
    },
  });

  if (state.availability !== 'ok') {
    let reason;
    if (state.availability === 'server-no-e2e') {
      const noE2eBlock = messageBlock({ kind: 'row', id: 'server-no-e2e' }, strings, language);
      if (!noticeBlock) children.push(noE2eBlock);
      reason = accountMessage('server-no-e2e', language).what;
    } else {
      const reasonKey = {
        guest: 'settingsStandardGuest',
        'not-offered': 'settingsStandardNotOffered',
      }[state.availability] ?? 'settingsStandardOffline';
      reason = strings[reasonKey];
    }
    children.push(element('div', { class: 'command-row' }, [
      markUnavailable(saveButton, reason),
      markUnavailable(readButton, reason),
    ]));
  } else {
    children.push(element('div', { class: 'command-row' }, [saveButton, readButton]));
  }

  return section('account-settings-standard', strings.settingsStandardTitle, children);
}
