import { commandButton, dialogPanel, element, glyph, markUnavailable } from './components.js';

// Keyboard-accessible dialogs for .fd-sec container operations (F113, F114) and
// local source PIN unlock / management (F115).

function fill(text, values = {}) {
  return String(text || '').replace(/\{(\w+)\}/gu, (match, name) => String(values[name] ?? match));
}

function attachEscape(dialog, onClose) {
  dialog.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose?.();
    }
  });
}

export function buildFdSecOpenDialog({
  file,
  fdsec,
  strings,
  secureStrings,
  formatSize,
  onOpened,
  onCancel,
}) {
  let busy = false;
  let errorText = '';

  const pwdInput = element('input', {
    id: 'fdsec-open-password',
    type: 'password',
    class: 'text-field uk-input uk-password',
    autocomplete: 'off',
  });
  const useInTabCheck = element('input', {
    id: 'fdsec-use-in-tab',
    type: 'checkbox',
    class: 'boolean-check uk-checkbox',
  });
  const rememberCheck = element('input', {
    id: 'fdsec-remember-device',
    type: 'checkbox',
    class: 'boolean-check uk-checkbox',
    disabled: true,
    'aria-disabled': 'true',
  });
  const rememberBtn = markUnavailable(
    commandButton({
      id: 'fdsec.rememberDevice',
      label: secureStrings.fdsecRememberDeviceLabel,
      rank: 'secondary',
    }),
    secureStrings.fdsecRememberDeviceUnavailable,
  );
  const statusLine = element('p', { class: 'local-note field-error', role: 'alert', hidden: true });
  const noticeLine = element('p', { class: 'local-note', role: 'status', hidden: true });

  const openBtn = commandButton({
    id: 'fdsec.openSubmit',
    label: secureStrings.fdsecOpenAction,
    glyphMeaning: 'action.unsecure',
    rank: 'primary',
    attributes: { type: 'submit' },
  });
  const tabBtn = fdsec.hasTabPassword() ? commandButton({
    id: 'fdsec.openWithTab',
    label: secureStrings.fdsecTryTabPasswordAction,
    glyphMeaning: 'status.locked--off',
    rank: 'secondary',
    onActivate: () => runOpen({ useSavedTabPassword: true }),
  }) : null;
  const forgetBtn = fdsec.hasTabPassword() ? commandButton({
    id: 'fdsec.forgetTabInDialog',
    label: secureStrings.forgetTabPasswordButton,
    rank: 'secondary',
    onActivate: () => {
      fdsec.forgetTabPassword();
      tabBtn?.remove();
      forgetBtn?.remove();
      noticeLine.textContent = secureStrings.fdsecTabPasswordCleared;
      noticeLine.hidden = false;
    },
  }) : null;
  const cancelBtn = commandButton({
    id: 'fdsec.openCancel',
    label: strings.cancel,
    rank: 'secondary',
    onActivate: () => {
      if (busy) fdsec.cancelOperation();
      onCancel?.();
    },
  });

  function syncState() {
    statusLine.textContent = errorText;
    statusLine.hidden = !errorText;
    openBtn.disabled = busy;
    if (tabBtn) tabBtn.disabled = busy;
    noticeLine.hidden = !fdsec.state.tabPasswordNotice && !busy;
    if (busy) noticeLine.textContent = secureStrings.fdsecWorkingNote;
    else if (fdsec.state.tabPasswordNotice) {
      noticeLine.textContent = secureStrings[fdsec.state.tabPasswordNotice] ?? '';
    }
  }

  async function runOpen({ useSavedTabPassword = false } = {}) {
    if (busy || !file) return;
    busy = true;
    errorText = '';
    syncState();
    const res = await fdsec.openForViewing({
      file,
      password: pwdInput.value,
      useSavedTabPassword,
      optInTabPassword: !useSavedTabPassword && useInTabCheck.checked,
    });
    busy = false;
    pwdInput.value = '';
    if (res.outcome === 'ok') {
      onOpened?.(res);
      return;
    }
    if (res.tabPasswordForgotten) {
      tabBtn?.remove();
      forgetBtn?.remove();
    }
    errorText = res.errorKey === 'fdsecActivePreviewBlocked'
      ? fill(secureStrings.fdsecActivePreviewBlocked, { name: res.name || '' })
      : (secureStrings[res.errorKey] ?? secureStrings.fdsecOutcomeFailed);
    syncState();
    pwdInput.focus();
  }

  const form = dialogPanel({
    tag: 'form',
    className: 'confirm-dialog secure-dialog',
    role: 'dialog',
    ariaModal: 'true',
    ariaLabel: secureStrings.fdsecOpenTitle,
    width: 'medium',
    body: [
      element('h3', { class: 'block-heading' }, [
        glyph('content.secret-file'),
        element('span', { text: secureStrings.fdsecOpenTitle }),
      ]),
      element('p', { class: 'explanation', text: secureStrings.fdsecOpenHint }),
      element('p', {
        class: 'local-note',
        text: file
          ? fill(secureStrings.fdsecChosenFileLabel, { name: file.name, size: formatSize(file.size) })
          : secureStrings.fdsecNoFileChosen,
      }),
      element('div', { class: 'local-field' }, [
        element('label', { for: 'fdsec-open-password', text: secureStrings.fdsecPasswordLabel }),
        pwdInput,
      ]),
      element('div', { class: 'secure-option-block' }, [
        element('label', { class: 'choice-option', for: 'fdsec-use-in-tab' }, [
          useInTabCheck,
          element('span', { text: secureStrings.fdsecUseInTabLabel }),
        ]),
        element('p', { class: 'explanation', text: secureStrings.fdsecUseInTabWarning }),
      ]),
      element('div', { class: 'secure-option-block' }, [
        element('label', { class: 'choice-option', for: 'fdsec-remember-device' }, [
          rememberCheck,
          element('span', { text: secureStrings.fdsecRememberDeviceLabel }),
        ]),
        rememberBtn,
      ]),
      noticeLine,
      statusLine,
    ],
    answers: [openBtn, tabBtn, forgetBtn, cancelBtn],
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    runOpen({ useSavedTabPassword: false });
  });
  attachEscape(form, () => {
    if (busy) fdsec.cancelOperation();
    onCancel?.();
  });
  syncState();
  return form;
}

export function buildFdSecPackUnpackDialog({
  fdsec,
  strings,
  secureStrings,
  formatSize,
  initialMode = 'pack',
  initialFile = null,
  onClose,
}) {
  let mode = initialMode === 'unpack' ? 'unpack' : 'pack';
  let selectedFile = initialFile;
  let localError = '';

  const singleFileInput = element('input', {
    id: 'fdsec-single-file-input',
    type: 'file',
    hidden: true,
    'aria-label': secureStrings.fdsecChooseFile,
  });

  const dialog = element('section', {
    class: 'confirm-dialog secure-dialog uk-dialog',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': secureStrings.fdsecToolsTitle,
    'data-width': 'medium',
  });

  function renderBody() {
    const { phase, errorKey, prepared } = fdsec.state;
    const isWorking = phase === 'working';
    const isReady = phase === 'ready' || phase === 'requested';

    const packTabBtn = commandButton({
      id: 'fdsec.modePack',
      label: secureStrings.fdsecTabPack,
      glyphMeaning: 'action.secure',
      rank: mode === 'pack' ? 'primary' : 'secondary',
      attributes: { 'aria-pressed': String(mode === 'pack') },
      onActivate: () => {
        if (isWorking) return;
        mode = 'pack';
        localError = '';
        fdsec.clearPrepared();
        renderBody();
      },
    });
    const unpackTabBtn = commandButton({
      id: 'fdsec.modeUnpack',
      label: secureStrings.fdsecTabUnpack,
      glyphMeaning: 'action.unsecure',
      rank: mode === 'unpack' ? 'primary' : 'secondary',
      attributes: { 'aria-pressed': String(mode === 'unpack') },
      onActivate: () => {
        if (isWorking) return;
        mode = 'unpack';
        localError = '';
        fdsec.clearPrepared();
        renderBody();
      },
    });
    const chooseBtn = commandButton({
      id: 'fdsec.chooseSingleFile',
      label: secureStrings.fdsecChooseFile,
      glyphMeaning: 'action.choose-file',
      onActivate: () => singleFileInput.click(),
    });
    if (isWorking) chooseBtn.disabled = true;

    const fileLine = element('p', {
      class: 'local-note',
      text: selectedFile
        ? fill(secureStrings.fdsecChosenFileLabel, { name: selectedFile.name, size: formatSize(selectedFile.size) })
        : secureStrings.fdsecNoFileChosen,
    });

    const pwdInput = element('input', { id: 'fdsec-tool-pwd', type: 'password', class: 'text-field uk-input uk-password', autocomplete: 'off' });
    const pwdConfirmInput = mode === 'pack'
      ? element('input', { id: 'fdsec-tool-pwd-confirm', type: 'password', class: 'text-field uk-input uk-password', autocomplete: 'off' })
      : null;
    const obfCheck = mode === 'pack'
      ? element('input', { id: 'fdsec-obfuscation-confirm', type: 'checkbox', class: 'boolean-check uk-checkbox' })
      : null;
    const isExistingFdSec = Boolean(selectedFile && selectedFile.name.toLowerCase().endsWith('.fd-sec'));
    const repackCheck = mode === 'pack' && isExistingFdSec
      ? element('input', { id: 'fdsec-repack-confirm', type: 'checkbox', class: 'boolean-check uk-checkbox' })
      : null;
    const namelessCheck = mode === 'pack'
      ? element('input', { id: 'fdsec-nameless', type: 'checkbox', class: 'boolean-check uk-checkbox' })
      : null;

    const runBtn = commandButton({
      id: 'fdsec.runOp',
      label: mode === 'pack' ? secureStrings.fdsecPackAction : secureStrings.fdsecUnpackAction,
      glyphMeaning: mode === 'pack' ? 'action.secure' : 'action.unsecure',
      rank: 'primary',
      attributes: { type: 'submit' },
    });
    if (isWorking || !selectedFile) runBtn.disabled = true;

    const cancelOpBtn = isWorking ? commandButton({
      id: 'fdsec.cancelOp',
      label: secureStrings.fdsecCancelAction,
      rank: 'danger',
      onActivate: () => {
        fdsec.cancelOperation();
        renderBody();
      },
    }) : null;

    const closeBtn = commandButton({
      id: 'fdsec.closeTools',
      label: secureStrings.fdsecCloseDialog,
      rank: 'secondary',
      onActivate: () => {
        if (isWorking) fdsec.cancelOperation();
        fdsec.clearPrepared();
        onClose?.();
      },
    });

    const msgKey = localError || errorKey;
    const errorNode = msgKey
      ? element('p', { class: 'local-note field-error', role: 'alert', text: secureStrings[msgKey] ?? msgKey })
      : null;
    const workingNode = isWorking
      ? element('p', { class: 'local-note', role: 'status', text: secureStrings.fdsecWorkingNote })
      : null;

    let readyBlock = null;
    if (isReady && prepared) {
      const requested = phase === 'requested';
      const downloadBtn = commandButton({
        id: 'fdsec.downloadPrepared',
        label: requested ? secureStrings.fdsecRetryDownloadButton : secureStrings.fdsecDownloadButton,
        glyphMeaning: 'action.export',
        rank: 'primary',
        onActivate: () => {
          fdsec.requestDownload();
          renderBody();
        },
      });
      const clearPrepBtn = commandButton({
        id: 'fdsec.clearPrepared',
        label: secureStrings.fdsecClearPreparedButton,
        rank: 'secondary',
        onActivate: () => {
          fdsec.clearPrepared();
          renderBody();
        },
      });
      readyBlock = element('div', { class: 'secure-ready-box', role: 'status' }, [
        element('p', { class: 'local-note' }, [
          glyph(prepared.mode === 'pack' ? 'action.secure' : 'action.unsecure'),
          element('strong', { text: requested ? secureStrings.fdsecDownloadRequestedStatus : secureStrings.fdsecReadyStatus }),
        ]),
        element('p', {
          class: 'explanation',
          text: requested
            ? fill(secureStrings.fdsecDownloadRequestedNote, { name: prepared.filename })
            : fill(secureStrings.fdsecReadyDetails, { name: prepared.filename, size: formatSize(prepared.size) }),
        }),
        prepared.mode === 'unpack'
          ? element('p', { class: 'local-note', text: secureStrings.fdsecPlaintextWarning })
          : null,
        prepared.obfuscationOnly
          ? element('p', { class: 'local-note', text: secureStrings.fdsecObfuscationBadge })
          : null,
        prepared.executableBlocked
          ? element('p', { class: 'local-note field-error', text: secureStrings.fdsecExecutableDownloadWarning })
          : null,
        element('div', { class: 'command-row' }, [downloadBtn, clearPrepBtn]),
      ]);
    }

    const form = element('form', { class: 'secure-form' }, [
      element('div', { class: 'local-field' }, [
        element('label', { for: 'fdsec-tool-pwd', text: secureStrings.fdsecPasswordLabel }),
        pwdInput,
      ]),
      pwdConfirmInput ? element('div', { class: 'local-field' }, [
        element('label', { for: 'fdsec-tool-pwd-confirm', text: secureStrings.fdsecConfirmPasswordLabel }),
        pwdConfirmInput,
      ]) : null,
      obfCheck ? element('label', { class: 'choice-option', for: 'fdsec-obfuscation-confirm' }, [
        obfCheck,
        element('span', { text: secureStrings.fdsecObfuscationConfirmLabel }),
      ]) : null,
      repackCheck ? element('label', { class: 'choice-option', for: 'fdsec-repack-confirm' }, [
        repackCheck,
        element('span', { text: secureStrings.fdsecRepackConfirmLabel }),
      ]) : null,
      namelessCheck ? element('label', { class: 'choice-option', for: 'fdsec-nameless' }, [
        namelessCheck,
        element('span', { text: secureStrings.fdsecNamelessLabel }),
      ]) : null,
      element('div', { class: 'command-row' }, [runBtn, cancelOpBtn, closeBtn]),
    ]);

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!selectedFile) {
        localError = 'fdsecSingleFileRequired';
        renderBody();
        return;
      }
      localError = '';
      const pwd = pwdInput.value;
      const confirmPwd = pwdConfirmInput ? pwdConfirmInput.value : '';
      const confirmObf = Boolean(obfCheck?.checked);
      const confirmRepack = Boolean(repackCheck?.checked);
      const randomNameless = Boolean(namelessCheck?.checked);
      pwdInput.value = '';
      if (pwdConfirmInput) pwdConfirmInput.value = '';
      if (mode === 'pack') {
        await fdsec.packFile({
          file: selectedFile,
          password: pwd,
          confirmPassword: confirmPwd,
          confirmObfuscation: confirmObf,
          confirmRepack,
          randomNameless,
        });
      } else {
        await fdsec.unpackFile({ file: selectedFile, password: pwd });
      }
      renderBody();
    });

    dialog.replaceChildren(
      element('h3', { class: 'block-heading' }, [
        glyph('action.secure'),
        element('span', { text: secureStrings.fdsecToolsTitle }),
      ]),
      element('p', { class: 'explanation', text: secureStrings.fdsecToolsHint }),
      element('div', { class: 'command-row' }, [packTabBtn, unpackTabBtn, chooseBtn, singleFileInput]),
      fileLine,
      workingNode,
      errorNode,
      readyBlock,
      form,
    );
  }

  singleFileInput.addEventListener('change', () => {
    const files = singleFileInput.files;
    if (!files || files.length !== 1) {
      if (files && files.length > 1) localError = 'fdsecSingleFileRequired';
    } else {
      selectedFile = files[0];
      localError = '';
      fdsec.clearPrepared();
    }
    singleFileInput.value = '';
    renderBody();
  });

  attachEscape(dialog, () => {
    if (fdsec.state.phase === 'working') fdsec.cancelOperation();
    fdsec.clearPrepared();
    onClose?.();
  });

  renderBody();
  return dialog;
}

export function buildSourcePinUnlockDialog({
  gate,
  strings,
  secureStrings,
  onSubmit,
  onCancel,
}) {
  const unavailable = gate.status === 'verifier-unavailable';
  const pinInput = unavailable ? null : element('input', {
    id: 'source-pin-unlock-input',
    type: 'password',
    inputmode: 'numeric',
    class: 'text-field',
    autocomplete: 'off',
  });
  const errorLine = element('p', { class: 'local-note field-error', role: 'alert', hidden: !unavailable });
  if (unavailable) {
    errorLine.textContent = fill(secureStrings.pinUnavailableNote, { name: gate.label });
  }

  const unlockBtn = unavailable ? null : commandButton({
    id: 'pin.unlockSubmit',
    label: secureStrings.pinUnlockAction,
    glyphMeaning: 'status.locked--off',
    rank: 'primary',
    attributes: { type: 'submit' },
  });
  const cancelBtn = commandButton({
    id: 'pin.unlockCancel',
    label: strings.cancel,
    rank: 'secondary',
    onActivate: () => onCancel?.(),
  });

  const form = dialogPanel({
    tag: 'form',
    className: 'confirm-dialog secure-dialog',
    role: 'dialog',
    ariaModal: 'true',
    ariaLabel: secureStrings.pinUnlockTitle,
    width: 'narrow',
    body: [
      element('h3', { class: 'block-heading' }, [
        glyph('status.locked'),
        element('span', { text: secureStrings.pinUnlockTitle }),
      ]),
      element('p', { class: 'explanation', text: fill(secureStrings.pinUnlockPrompt, { name: gate.label }) }),
      element('p', { class: 'explanation', text: secureStrings.pinLocalLimitNote }),
      pinInput ? element('div', { class: 'local-field' }, [
        element('label', { for: 'source-pin-unlock-input', text: secureStrings.pinInputLabel }),
        pinInput,
      ]) : null,
      errorLine,
    ],
    answers: [unlockBtn, cancelBtn],
  });

  if (!unavailable && pinInput) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const val = pinInput.value;
      pinInput.value = '';
      const res = await onSubmit(val);
      if (!res?.ok) {
        errorLine.textContent = res?.reason === 'verifier-unavailable'
          ? fill(secureStrings.pinUnavailableNote, { name: gate.label })
          : secureStrings.pinWrongError;
        errorLine.hidden = false;
        pinInput.focus();
      }
    });
  }
  attachEscape(form, () => onCancel?.());
  return form;
}

export function buildSourcePinManageDialog({
  item,
  hasPin,
  sourcePin,
  strings,
  secureStrings,
  onDone,
  onCancel,
}) {
  const currentInput = hasPin ? element('input', {
    id: 'source-pin-current',
    type: 'password',
    inputmode: 'numeric',
    class: 'text-field uk-input uk-password',
    autocomplete: 'off',
  }) : null;
  const newInput = element('input', {
    id: 'source-pin-new',
    type: 'password',
    inputmode: 'numeric',
    class: 'text-field uk-input uk-password',
    autocomplete: 'off',
  });
  const confirmInput = element('input', {
    id: 'source-pin-confirm',
    type: 'password',
    inputmode: 'numeric',
    class: 'text-field uk-input uk-password',
    autocomplete: 'off',
  });
  const errorLine = element('p', { class: 'local-note field-error', role: 'alert', hidden: true });

  function showReason(reason) {
    const map = {
      'wrong-pin': secureStrings.pinWrongError,
      'invalid-format': secureStrings.pinInvalidFormatError,
      mismatch: secureStrings.pinMismatchError,
      'verifier-unavailable': fill(secureStrings.pinUnavailableNote, { name: item.label }),
    };
    errorLine.textContent = map[reason] ?? secureStrings.pinWrongError;
    errorLine.hidden = false;
  }

  const saveBtn = commandButton({
    id: 'pin.manageSave',
    label: hasPin ? secureStrings.pinChangeAction : secureStrings.pinSetAction,
    glyphMeaning: 'status.locked',
    rank: 'primary',
    attributes: { type: 'submit' },
  });
  const removeBtn = hasPin ? commandButton({
    id: 'pin.manageRemove',
    label: secureStrings.pinRemoveAction,
    glyphMeaning: 'status.locked--off',
    rank: 'danger',
    onActivate: async () => {
      const current = currentInput.value;
      currentInput.value = '';
      newInput.value = '';
      confirmInput.value = '';
      const res = await sourcePin.removePin(item.key, current);
      if (!res.ok) {
        showReason(res.reason);
        currentInput.focus();
        return;
      }
      onDone?.(fill(secureStrings.pinRemovedNote, { name: item.label }));
    },
  }) : null;
  const cancelBtn = commandButton({
    id: 'pin.manageCancel',
    label: strings.cancel,
    rank: 'secondary',
    onActivate: () => onCancel?.(),
  });

  const form = dialogPanel({
    tag: 'form',
    className: 'confirm-dialog secure-dialog',
    role: 'dialog',
    ariaModal: 'true',
    ariaLabel: fill(secureStrings.pinManageTitle, { name: item.label }),
    width: 'narrow',
    body: [
      element('h3', { class: 'block-heading' }, [
        glyph(hasPin ? 'status.locked' : 'status.locked--off'),
        element('span', { text: fill(secureStrings.pinManageTitle, { name: item.label }) }),
      ]),
      element('p', { class: 'explanation', text: secureStrings.pinLocalLimitNote }),
      currentInput ? element('div', { class: 'local-field' }, [
        element('label', { for: 'source-pin-current', text: secureStrings.pinCurrentLabel }),
        currentInput,
      ]) : null,
      element('div', { class: 'local-field' }, [
        element('label', { for: 'source-pin-new', text: secureStrings.pinNewLabel }),
        newInput,
      ]),
      element('div', { class: 'local-field' }, [
        element('label', { for: 'source-pin-confirm', text: secureStrings.pinConfirmLabel }),
        confirmInput,
      ]),
      errorLine,
    ],
    answers: [saveBtn, removeBtn, cancelBtn],
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const cur = currentInput ? currentInput.value : '';
    const next = newInput.value;
    const conf = confirmInput.value;
    if (currentInput) currentInput.value = '';
    newInput.value = '';
    confirmInput.value = '';
    const res = hasPin
      ? await sourcePin.changePin(item.key, cur, next, conf)
      : await sourcePin.setPin(item.key, next, conf);
    if (!res.ok) {
      showReason(res.reason);
      (currentInput ?? newInput).focus();
      return;
    }
    onDone?.(fill(secureStrings.pinSavedNote, { name: item.label }));
  });
  attachEscape(form, () => onCancel?.());
  return form;
}
