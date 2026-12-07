import {
  describeShareTargetCapability,
  MANIFEST_SHARE_ACCEPT,
  SHARE_LIMITS,
} from '../app/sharing.js';
import { commandButton, element, markUnavailable } from './components.js';

// Dialog builders for F121 ("Send to..") and F122 (Web Share Target incoming review),
// implementing SYSTEM-SHARING 0.2 rules 1-5 with honest per-engine fallbacks.

function fill(text, values = {}) {
  return String(text ?? '').replace(/\{(\w+)\}/gu, (match, name) => String(values[name] ?? match));
}

export function webShareReasonText(reason, ss) {
  switch (reason) {
    case 'insecure-context': return ss.sendToReasonInsecure;
    case 'firefox-desktop': return ss.sendToReasonFirefoxDesktop;
    case 'firefox-android-no-files': return ss.sendToReasonFirefoxAndroidFiles;
    case 'no-file-share': return ss.sendToReasonNoFileShare;
    case 'payload-unsupported-files': return ss.sendToReasonPayloadFiles;
    case 'payload-unsupported': return ss.sendToReasonPayload;
    case 'no-share-api':
    default:
      return ss.sendToReasonNoApi;
  }
}

export function printReasonText(reason, ss) {
  switch (reason) {
    case 'multiple-files': return ss.sendToPrintMultipleReason;
    case 'unprintable-type': return ss.sendToPrintTypeReason;
    case 'no-print': return ss.sendToPrintNoApiReason;
    case 'no-printable-file':
    default:
      return ss.sendToPrintNoFileReason;
  }
}

export function rejectedItemText(item, ss, formatSize) {
  if (!item) return ss.incomingRejectedMalformed;
  if (item.kind === 'url') {
    if (item.reason === 'native-protocol') return fill(ss.incomingRejectedUrlNative, { scheme: item.scheme || '', value: item.value || '' });
    if (item.reason === 'unsupported-scheme') return fill(ss.incomingRejectedUrlScheme, { scheme: item.scheme || '', value: item.value || '' });
    if (item.reason === 'oversized') return fill(ss.incomingRejectedUrlOversized, { max: SHARE_LIMITS.maxUrlChars, value: item.value || '' });
    return fill(ss.incomingRejectedUrlInvalid, { value: item.value || '' });
  }
  if (item.kind === 'file') {
    if (item.reason === 'invalid-name') return fill(ss.incomingRejectedFileName, { name: item.name || '' });
    if (item.reason === 'too-many-files') return fill(ss.incomingRejectedFileCount, { max: SHARE_LIMITS.maxFiles, name: item.name || '' });
    if (item.reason === 'oversized') {
      return fill(ss.incomingRejectedFileSize, { max: formatSize(SHARE_LIMITS.maxTotalBytes), name: item.name || '' });
    }
    return fill(ss.incomingRejectedFileType, { name: item.name || '' });
  }
  if (item.kind === 'text' || item.kind === 'title') {
    return fill(ss.incomingRejectedTextSize, { max: SHARE_LIMITS.maxTextChars });
  }
  return ss.incomingRejectedMalformed;
}

export function buildSendToDialog({
  plan,
  sharingStrings: ss,
  strings,
  formatSize = (n) => `${n} B`,
  onShareSystem,
  onDownload,
  onCopy,
  onPrint,
  onClose,
}) {
  let summaryText = '';
  if (plan.kind === 'single-file') {
    summaryText = fill(ss.sendToSummarySingle, { name: plan.files[0].name, size: formatSize(plan.files[0].size) });
  } else if (plan.kind === 'multi-file') {
    summaryText = fill(ss.sendToSummaryMultiple, { count: plan.files.length, size: formatSize(plan.totalBytes) });
  } else if (plan.kind === 'url') {
    summaryText = fill(ss.sendToSummaryLink, { url: plan.url });
  } else {
    summaryText = fill(ss.sendToSummaryText, { length: plan.text.length });
  }

  const statusLine = element('p', { class: 'local-note share-status', role: 'status', hidden: true });
  const setStatus = (msg) => {
    statusLine.textContent = msg || '';
    statusLine.hidden = !msg;
  };

  let systemBtn = commandButton({
    id: 'share.system',
    label: ss.sendToSystemAction,
    glyphMeaning: 'action.export',
    rank: 'primary',
    onActivate: async () => {
      const res = await onShareSystem?.(plan.sharePayload);
      if (res?.ok) {
        setStatus(ss.sendToStatusHandedOff);
      } else if (res?.cancelled) {
        setStatus(ss.sendToStatusCancelled);
      } else if (res?.unsupported) {
        setStatus(webShareReasonText(res.reason || plan.webShare.reason, ss));
      } else {
        setStatus(fill(ss.sendToStatusRejected, { reason: res?.reason || 'error' }));
      }
    },
  });
  if (!plan.webShare.available) {
    systemBtn = markUnavailable(systemBtn, webShareReasonText(plan.webShare.reason, ss));
  }

  const downloadBtn = plan.download.available
    ? commandButton({
      id: 'share.download',
      label: plan.download.mode === 'zip' ? ss.sendToDownloadZip : ss.sendToDownloadSingle,
      glyphMeaning: 'action.export',
      onActivate: async () => {
        const res = await onDownload?.(plan);
        if (res?.ok && res.name) setStatus(fill(ss.sendToStatusDownloaded, { name: res.name }));
      },
    })
    : null;

  const copyBtn = plan.copy.available
    ? commandButton({
      id: 'share.copy',
      label: plan.url ? ss.sendToCopyLink : ss.sendToCopyText,
      glyphMeaning: 'action.copy',
      onActivate: async () => {
        const ok = await onCopy?.(plan.copy.value);
        setStatus(ok ? ss.sendToStatusCopied : ss.sendToStatusCopyFailed);
      },
    })
    : null;

  let printBtn = plan.download.available || plan.print.available
    ? commandButton({
      id: 'share.print',
      label: ss.sendToPrint,
      glyphMeaning: 'action.print',
      onActivate: async () => {
        const res = await onPrint?.(plan);
        if (res?.ok) setStatus(ss.sendToStatusPrinted);
      },
    })
    : null;
  if (printBtn && !plan.print.available) {
    printBtn = markUnavailable(printBtn, printReasonText(plan.print.reason, ss));
  }

  const closeBtn = commandButton({
    id: 'share.close',
    label: strings.close ?? ss.incomingClose,
    rank: 'secondary',
    onActivate: () => onClose?.(),
  });

  const dlg = element('section', {
    id: 'send-to-dialog',
    class: 'file-ops-dialog share-dialog',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': ss.sendToTitle,
  }, [
    element('h3', { class: 'block-heading', text: ss.sendToTitle }),
    element('p', { class: 'share-summary', text: summaryText }),
    plan.mixed
      ? element('p', { class: 'local-note', text: fill(ss.sendToMixedNotice, { names: plan.skippedNames.join(', ') }) })
      : null,
    element('p', { class: 'explanation', text: ss.sendToSystemHint }),
    element('div', { class: 'command-row' }, [systemBtn, downloadBtn, copyBtn, printBtn, closeBtn]),
    statusLine,
  ]);

  dlg.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose?.();
    }
  });

  return dlg;
}

export function buildIncomingShareDialog({
  payload = null,
  targetSupport = null,
  hasWriteAccess = false,
  sharingStrings: ss,
  strings,
  formatSize = (n) => `${n} B`,
  onPickFiles,
  onReviewPasted,
  onViewFiles,
  onSaveFilesToFolder,
  onDownloadFiles,
  onOpenLinkViewer,
  onOpenLinkExternal,
  onCopyLink,
  onCopyText,
  onSaveTextAsFile,
  onClose,
}) {
  const statusLine = element('p', { class: 'local-note share-status', role: 'status', hidden: true });
  const setStatus = (msg) => {
    statusLine.textContent = msg || '';
    statusLine.hidden = !msg;
  };

  const capability = describeShareTargetCapability(targetSupport);
  let targetNotice;
  if (capability.statusKey === 'installed') {
    targetNotice = element('p', { class: 'local-note', text: ss.incomingTargetInstalled });
  } else if (capability.showInstallHint) {
    targetNotice = element('p', { class: 'local-note', text: ss.incomingTargetInstallHint });
  } else {
    const reason = capability.statusKey === 'firefox'
      ? ss.incomingTargetFirefox
      : capability.statusKey === 'safari'
        ? ss.incomingTargetSafari
        : ss.incomingTargetInsecure;
    const marker = markUnavailable(
      element('button', { type: 'button', class: 'command command-secondary', id: 'incoming-target-capability', text: ss.incomingTargetLabel }),
      reason,
    );
    targetNotice = element('div', { class: 'local-fh-status' }, [marker]);
  }

  const fileInput = element('input', {
    type: 'file',
    multiple: true,
    accept: MANIFEST_SHARE_ACCEPT.join(','),
    hidden: true,
    'aria-label': ss.incomingPickFiles,
  });
  fileInput.addEventListener('change', () => {
    const files = [...(fileInput.files ?? [])];
    fileInput.value = '';
    if (files.length > 0) onPickFiles?.(files);
  });

  const pickBtn = commandButton({
    id: 'incoming.pickFiles',
    label: ss.incomingPickFiles,
    glyphMeaning: 'action.choose-file',
    onActivate: () => fileInput.click(),
  });

  const titleInput = element('input', { id: 'incoming-paste-title', type: 'text', class: 'text-field', autocomplete: 'off' });
  const urlInput = element('input', {
    id: 'incoming-paste-url',
    type: 'url',
    class: 'text-field',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: 'https://example.com/media.mp4',
  });
  const textInput = element('textarea', { id: 'incoming-paste-text', class: 'text-field', rows: 2 });
  const pasteError = element('p', { class: 'field-error', role: 'alert', hidden: true });

  const pasteForm = element('form', { class: 'share-paste-form' }, [
    element('h4', { class: 'block-heading', text: ss.incomingPasteHeading }),
    element('div', { class: 'local-field' }, [element('label', { for: 'incoming-paste-url', text: ss.incomingPasteUrlLabel }), urlInput]),
    element('div', { class: 'local-field' }, [element('label', { for: 'incoming-paste-text', text: ss.incomingPasteTextLabel }), textInput]),
    element('div', { class: 'local-field' }, [element('label', { for: 'incoming-paste-title', text: ss.incomingPasteTitleLabel }), titleInput]),
    pasteError,
    element('div', { class: 'command-row' }, [
      pickBtn,
      commandButton({ id: 'incoming.reviewPaste', label: ss.incomingReviewPaste, attributes: { type: 'submit' } }),
    ]),
    fileInput,
  ]);
  pasteForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!titleInput.value.trim() && !urlInput.value.trim() && !textInput.value.trim()) {
      pasteError.textContent = ss.incomingEmptyPaste;
      pasteError.hidden = false;
      urlInput.focus();
      return;
    }
    pasteError.hidden = true;
    onReviewPasted?.({ title: titleInput.value, url: urlInput.value, text: textInput.value });
  });

  const payloadChildren = [];
  const conflictHost = element('div', { class: 'share-conflict', hidden: true });

  if (payload) {
    payloadChildren.push(element('p', { class: 'local-note share-untrusted', text: ss.incomingUntrustedBanner }));

    if (payload.rejected && payload.rejected.length > 0) {
      payloadChildren.push(element('div', { class: 'share-rejected', role: 'alert' }, [
        element('h4', { class: 'block-heading', text: ss.incomingRejectedHeading }),
        element('ul', { class: 'share-items' }, payload.rejected.map((item) => (
          element('li', { text: rejectedItemText(item, ss, formatSize) })
        ))),
      ]));
    }

    if (payload.files && payload.files.length > 0) {
      const renderConflict = (names) => {
        conflictHost.hidden = false;
        const runMode = async (mode) => {
          const res = await onSaveFilesToFolder?.(payload.files, mode);
          if (res?.ok) {
            conflictHost.hidden = true;
            conflictHost.replaceChildren();
            setStatus(fill(ss.incomingSavedResult, { saved: res.saved.length, skipped: res.skipped.length }));
          } else if (res?.cancelled) {
            setStatus(ss.incomingSaveCancelled);
          } else if (res?.reason === 'permission-denied') {
            setStatus(ss.incomingSavePermissionDenied);
          }
        };
        conflictHost.replaceChildren(
          element('h4', { class: 'block-heading', text: ss.incomingConflictHeading }),
          element('p', { class: 'local-note', text: fill(ss.incomingConflictHint, { names: names.join(', ') }) }),
          element('div', { class: 'command-row' }, [
            commandButton({ id: 'incoming.conflictRename', label: ss.incomingConflictRename, rank: 'primary', onActivate: () => runMode('rename') }),
            commandButton({ id: 'incoming.conflictSkip', label: ss.incomingConflictSkip, onActivate: () => runMode('skip') }),
            commandButton({ id: 'incoming.conflictOverwrite', label: ss.incomingConflictOverwrite, rank: 'danger', onActivate: () => runMode('overwrite') }),
          ]),
        );
      };

      let saveFolderBtn = commandButton({
        id: 'incoming.saveFolder',
        label: ss.incomingSaveToFolder,
        glyphMeaning: 'content.folder',
        onActivate: async () => {
          const res = await onSaveFilesToFolder?.(payload.files, 'ask');
          if (res?.conflict) {
            renderConflict(res.existingNames);
          } else if (res?.ok) {
            conflictHost.hidden = true;
            conflictHost.replaceChildren();
            setStatus(fill(ss.incomingSavedResult, { saved: res.saved.length, skipped: res.skipped.length }));
          } else if (res?.cancelled) {
            setStatus(ss.incomingSaveCancelled);
          } else if (res?.reason === 'permission-denied') {
            setStatus(ss.incomingSavePermissionDenied);
          }
        },
      });
      if (!hasWriteAccess) {
        saveFolderBtn = markUnavailable(saveFolderBtn, ss.incomingSaveNoWriteAccess);
      }

      payloadChildren.push(element('div', { class: 'share-section' }, [
        element('h4', {
          class: 'block-heading',
          text: fill(ss.incomingFilesHeading, { count: payload.files.length, size: formatSize(payload.totalBytes) }),
        }),
        element('ul', { class: 'share-items' }, payload.files.map((file) => (
          element('li', { text: `${file.name} (${file.type || 'application/octet-stream'}, ${formatSize(file.size)})` })
        ))),
        element('div', { class: 'command-row' }, [
          commandButton({
            id: 'incoming.viewFiles',
            label: ss.incomingOpenInViewer,
            rank: 'primary',
            onActivate: () => onViewFiles?.(payload.files),
          }),
          saveFolderBtn,
          commandButton({
            id: 'incoming.downloadFiles',
            label: ss.incomingDownloadCopy,
            glyphMeaning: 'action.export',
            onActivate: () => onDownloadFiles?.(payload.files),
          }),
        ]),
        conflictHost,
      ]));
    }

    if (payload.link) {
      payloadChildren.push(element('div', { class: 'share-section share-link-box' }, [
        element('h4', { class: 'block-heading', text: ss.incomingLinkHeading }),
        element('p', { class: 'share-link-url', text: payload.link.url }),
        element('div', { class: 'command-row' }, [
          commandButton({
            id: 'incoming.openLinkViewer',
            label: ss.incomingOpenLinkViewer,
            rank: 'primary',
            onActivate: () => onOpenLinkViewer?.(payload.link),
          }),
          commandButton({
            id: 'incoming.openLinkExternal',
            label: ss.incomingOpenLinkExternal,
            glyphMeaning: 'nav.open-external',
            onActivate: () => onOpenLinkExternal?.(payload.link.url),
          }),
          commandButton({
            id: 'incoming.copyLink',
            label: ss.incomingCopyLink,
            glyphMeaning: 'action.copy',
            onActivate: async () => {
              const ok = await onCopyLink?.(payload.link.url);
              setStatus(ok ? ss.sendToStatusCopied : ss.sendToStatusCopyFailed);
            },
          }),
        ]),
      ]));
    }

    if (payload.title || payload.text) {
      payloadChildren.push(element('div', { class: 'share-section share-text-box' }, [
        element('h4', { class: 'block-heading', text: ss.incomingTextHeading }),
        payload.title ? element('p', { class: 'share-text-title', text: payload.title }) : null,
        payload.text ? element('p', { class: 'share-text-body', text: payload.text }) : null,
        element('div', { class: 'command-row' }, [
          commandButton({
            id: 'incoming.copyText',
            label: ss.incomingCopyText,
            glyphMeaning: 'action.copy',
            onActivate: async () => {
              const combined = [payload.title, payload.text].filter(Boolean).join('\n');
              const ok = await onCopyText?.(combined);
              setStatus(ok ? ss.sendToStatusCopied : ss.sendToStatusCopyFailed);
            },
          }),
          commandButton({
            id: 'incoming.saveText',
            label: ss.incomingSaveText,
            glyphMeaning: 'action.export',
            onActivate: () => onSaveTextAsFile?.({ title: payload.title, text: payload.text }),
          }),
        ]),
      ]));
    }
  }

  const closeBtn = commandButton({
    id: 'incoming.close',
    label: strings.close ?? ss.incomingClose,
    rank: 'secondary',
    onActivate: () => onClose?.(),
  });

  const dlg = element('section', {
    id: 'incoming-share-dialog',
    class: 'file-ops-dialog share-dialog',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': ss.incomingTitle,
  }, [
    element('h3', { class: 'block-heading', text: ss.incomingTitle }),
    targetNotice,
    ...payloadChildren,
    pasteForm,
    statusLine,
    element('div', { class: 'command-row' }, [closeBtn]),
  ]);

  dlg.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose?.();
    }
  });

  return dlg;
}
