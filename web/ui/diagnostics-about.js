import { commandButton, element, markUnavailable } from './components.js';

// Pre-send diagnostic review and handoff panel for Settings -> About (F146).

function fill(text, values) {
  return String(text ?? '').replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));
}

function formatBytesText(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function diagnosticReviewPanel({
  preview,
  statusText = '',
  capabilities,
  settingsStrings,
  actions,
}) {
  if (!preview) return null;

  const entryRows = (preview.entries ?? []).map((entry) => {
    const label = fill(settingsStrings.diagPreviewEntryRow, {
      name: entry.name,
      size: formatBytesText(entry.byteLength),
    });
    const text = entry.truncated ? `${label} - ${settingsStrings.diagPreviewTruncated}` : label;
    return element('li', {}, [element('span', { text })]);
  });

  const previewDisclosures = (preview.entries ?? []).map((entry) => {
    const summaryLabel = entry.name === 'environment.txt'
      ? settingsStrings.diagPreviewEnvLabel
      : settingsStrings.diagPreviewLogLabel;
    return element('details', { class: 'diag-preview-details' }, [
      element('summary', { class: 'diag-preview-summary', text: summaryLabel }),
      element('pre', { class: 'diag-code-preview', dir: 'ltr', text: entry.text }),
    ]);
  });

  const shareBtn = commandButton({
    id: 'about.diagnosticShare',
    label: settingsStrings.diagPreviewShareBtn,
    rank: 'primary',
    onActivate: actions.shareDiagnosticPreview,
  });
  const shareControl = capabilities?.shareFiles
    ? shareBtn
    : markUnavailable(shareBtn, settingsStrings.diagPreviewShareUnavailable);

  return element('section', {
    id: 'about-diagnostic-preview',
    class: 'diag-preview settings-section',
    'aria-labelledby': 'about-diagnostic-preview-title',
  }, [
    element('h4', {
      id: 'about-diagnostic-preview-title',
      class: 'block-heading',
      text: fill(settingsStrings.diagPreviewTitle, { name: preview.filename }),
    }),
    element('p', {
      text: fill(settingsStrings.diagPreviewSize, { size: formatBytesText(preview.byteLength) }),
    }),
    element('p', { class: 'explanation', text: settingsStrings.diagPreviewPrivacy }),
    preview.exceedsMailCeiling
      ? element('p', { class: 'settings-warning-box', text: settingsStrings.diagPreviewCeilingExceeded })
      : null,
    element('p', { class: 'diag-preview-subtitle', text: settingsStrings.diagPreviewEntries }),
    element('ul', { class: 'plain-list' }, entryRows),
    ...previewDisclosures,
    element('div', { class: 'command-row diag-preview-actions' }, [
      shareControl,
      commandButton({
        id: 'about.diagnosticDownload',
        label: settingsStrings.diagPreviewDownloadBtn,
        rank: 'secondary',
        onActivate: actions.downloadDiagnosticPreview,
      }),
      preview.exceedsMailCeiling ? null : commandButton({
        id: 'about.diagnosticMail',
        label: settingsStrings.diagPreviewMailBtn,
        rank: 'secondary',
        onActivate: actions.mailDiagnosticPreview,
      }),
      commandButton({
        id: 'about.diagnosticCancel',
        label: settingsStrings.diagPreviewCancelBtn,
        rank: 'secondary',
        onActivate: actions.cancelDiagnosticPreview,
      }),
    ]),
    element('p', {
      id: 'about-diagnostic-preview-status',
      class: 'settings-status-line',
      role: 'status',
      text: statusText,
    }),
  ]);
}
