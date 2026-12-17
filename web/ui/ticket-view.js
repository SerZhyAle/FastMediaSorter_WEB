import { commandButton, element, noticeBar } from './components.js';
import { fill, formatSize, formatTime, messageBlock, section } from './account-parts.js';
import { accountMessage, ticketMessage } from '../app/account-messages.js';
import { inferAttachmentRole } from '../app/ticket-packet.js';

// Browser sender UI for the sealed TICKET channel (DEVICE-EXCHANGE 1.20/1.21/1.23/1.32).
// Mounted inside #/exchange as #account-tickets; hidden when the server does not advertise
// `tickets` + `sealed` or when no device in the account directory declares `ticket-inbox` (item GI).

const roleLabelKeys = Object.freeze({
  text: 'ticketRoleText',
  voice: 'ticketRoleVoice',
  screenshot: 'ticketRoleScreenshot',
  log: 'ticketRoleLog',
  other: 'ticketRoleOther',
});

const refusalKeyByError = Object.freeze({
  PacketExpired: 'ticketRefusalPacketExpired',
  TextInvalid: 'ticketRefusalTextInvalid',
  PacketTooLarge: 'ticketRefusalPacketTooLarge',
  TooManyFiles: 'ticketRefusalTooManyFiles',
  ProjectKeyInvalid: 'ticketRefusalProjectKeyInvalid',
  DedupHit: 'ticketRefusalDedupHit',
  DuplicateActiveRecord: 'ticketRefusalDuplicateActiveRecord',
  CaptureFailed: 'ticketRefusalCaptureFailed',
  RetryCeiling: 'ticketRefusalRetryCeiling',
});

export function createTicketUiState() {
  return {
    text: '',
    projectKey: '',
    files: [],
  };
}

function ticketNoticeBlock(shown, strings, ticketStrings, language, host) {
  if (!shown) return null;
  if (shown.kind === 'ticket') {
    const words = ticketMessage(shown.id, language, { host });
    return noticeBar({
      className: 'account-message',
      tone: 'warning',
      glyphMeaning: 'status.warning',
      role: 'alert',
      children: [
        element('p', { class: 'account-message-what', text: words.what }),
        words.code ? element('details', { class: 'account-message-details' }, [
          element('summary', { text: strings.accountDetails }),
          element('code', { dir: 'ltr', class: 'ltr-token', text: words.code }),
        ]) : null,
      ],
    });
  }
  if (shown.kind === 'row') {
    return messageBlock(shown, strings, language, { host, command: 'ticket.nextStep' });
  }
  const text = fill(ticketStrings[shown.key] ?? shown.key, shown.values);
  return noticeBar({
    className: 'account-message',
    tone: 'warning',
    glyphMeaning: 'status.warning',
    role: 'alert',
    children: [element('p', { class: 'account-message-what', text })],
  });
}

function stageLabel(stage, ticketStrings) {
  if (stage === 'answered') return ticketStrings.ticketStageAnswered;
  if (stage === 'received') return ticketStrings.ticketStageReceived;
  return ticketStrings.ticketStageStored;
}

function verdictNode(entry, strings, ticketStrings, language) {
  const verdict = entry.verdict;
  if (!verdict) return null;
  if (verdict.kind === 'sealed-failed') {
    return element('p', { class: 'ticket-verdict ticket-verdict-refused', text: accountMessage('sealed-failed', language).what });
  }
  if (verdict.kind === 'filed') {
    const labels = verdict.resolvedTickets.map((item) => (
      item.projectName && item.projectName !== item.ticketKey
        ? `${item.projectName}: ${item.ticketKey}`
        : item.ticketKey
    ));
    const headline = labels.length > 0
      ? fill(ticketStrings.ticketFiledVerdict, { tickets: labels.join(', ') })
      : ticketStrings.ticketFiledDefault;
    const at = verdict.at ? formatTime(verdict.at, language) : '';
    return element('div', { class: 'ticket-verdict ticket-verdict-filed' }, [
      element('p', { class: 'ticket-verdict-title', text: headline }),
      verdict.verdict ? element('p', { class: 'explanation', text: verdict.verdict }) : null,
      at ? element('p', { class: 'explanation', text: fill(ticketStrings.ticketVerdictTime, { time: at }) }) : null,
    ]);
  }
  if (verdict.kind === 'refused') {
    const key = refusalKeyByError[verdict.error] ?? 'ticketRefusalGeneric';
    const message = ticketStrings[key] ?? ticketStrings.ticketRefusalGeneric;
    return element('div', { class: 'ticket-verdict ticket-verdict-refused' }, [
      element('p', { class: 'ticket-verdict-title', text: ticketStrings.ticketRefusedVerdict }),
      element('p', { class: 'explanation', text: message }),
      (verdict.error || verdict.detail) ? element('details', { class: 'account-message-details' }, [
        element('summary', { text: ticketStrings.ticketRefusalDetails ?? strings.accountDetails }),
        element('code', { dir: 'ltr', class: 'ltr-token', text: verdict.detail ? `${verdict.error}: ${verdict.detail}` : verdict.error }),
      ]) : null,
    ]);
  }
  return null;
}

export function ticketSection({
  state,
  strings,
  ticketStrings,
  language,
  host,
  uiState,
  handlers,
}) {
  if (!state?.supported || !state.hasInboxRole) return null;

  const busy = Boolean(state.busy);
  const receiversList = state.receivers ?? [];
  const untrustedList = state.untrustedInbox ?? [];

  const receiverNames = receiversList.map((dev) => dev.deviceName).join(', ');
  const receiverRow = receiversList.length > 0
    ? element('p', { class: 'explanation', id: 'ticket-receivers' }, [
      element('span', { class: 'account-caption', text: `${ticketStrings.ticketReceiversLabel}: ` }),
      element('strong', { text: receiverNames }),
    ])
    : (untrustedList.length > 0
      ? messageBlock({ kind: 'row', id: untrustedList[0].state }, strings, language, { host, command: 'ticket.receiverStep' })
      : null);

  const feedbackChildren = [];
  const msgNode = ticketNoticeBlock(state.message, strings, ticketStrings, language, host);
  if (msgNode) feedbackChildren.push(msgNode);
  if (!msgNode && state.notice) {
    feedbackChildren.push(noticeBar({
      className: 'account-notice',
      tone: 'ok',
      glyphMeaning: 'status.ok',
      role: 'status',
      children: [element('p', { text: fill(ticketStrings[state.notice.key] ?? state.notice.key, state.notice.values) })],
    }));
  }
  if (state.busy === 'send') {
    const progressText = state.progress && state.progress.total > 0
      ? fill(ticketStrings.ticketProgress, {
        done: formatSize(state.progress.done, language),
        total: formatSize(state.progress.total, language),
      })
      : ticketStrings.ticketSending;
    feedbackChildren.push(element('p', { class: 'explanation', id: 'ticket-progress', text: progressText }));
  }

  const projects = state.projects ?? [];
  let projectField;
  if (projects.length > 0) {
    const select = element('select', { id: 'ticket-project', class: 'text-field uk-select' }, [
      element('option', { value: '', text: ticketStrings.ticketProjectAuto }),
      ...projects.map((p) => element('option', {
        value: p.key,
        text: p.name !== p.key ? `${p.name} (${p.key})` : p.key,
        selected: uiState.projectKey === p.key ? 'selected' : null,
      })),
    ]);
    select.value = projects.some((p) => p.key === uiState.projectKey) ? uiState.projectKey : '';
    select.addEventListener('change', () => {
      uiState.projectKey = select.value;
    });
    projectField = element('div', { class: 'local-field account-field' }, [
      element('label', { for: 'ticket-project', text: ticketStrings.ticketProjectLabel }),
      select,
    ]);
  } else {
    const input = element('input', {
      id: 'ticket-project-key',
      type: 'text',
      class: 'text-field uk-input',
      autocomplete: 'off',
      spellcheck: 'false',
      autocapitalize: 'off',
      value: uiState.projectKey,
      'aria-describedby': 'ticket-project-key-hint',
    });
    input.addEventListener('input', () => {
      uiState.projectKey = input.value;
    });
    projectField = element('div', { class: 'local-field account-field' }, [
      element('label', { for: 'ticket-project-key', text: ticketStrings.ticketProjectKeyLabel }),
      input,
      element('p', { class: 'explanation', id: 'ticket-project-key-hint', text: ticketStrings.ticketProjectKeyHint }),
    ]);
  }

  const textArea = element('textarea', {
    id: 'ticket-text',
    class: 'text-field uk-textarea ticket-textarea',
    rows: '4',
    'aria-describedby': 'ticket-text-hint',
  });
  textArea.value = uiState.text;
  textArea.addEventListener('input', () => {
    uiState.text = textArea.value;
  });

  const fileInput = element('input', {
    id: 'ticket-files',
    type: 'file',
    class: 'ticket-file-input',
    multiple: true,
    'aria-describedby': 'ticket-files-hint',
  });
  fileInput.addEventListener('change', () => {
    const picked = [...(fileInput.files ?? [])];
    if (picked.length > 0) {
      uiState.files = [...uiState.files, ...picked];
      fileInput.value = '';
      handlers.redraw?.();
    }
  });

  const totalAttachmentBytes = uiState.files.reduce((sum, file) => sum + (Number(file?.size) || 0), 0);
  const filesListNode = uiState.files.length > 0
    ? element('div', { class: 'ticket-files-wrap' }, [
      element('p', {
        class: 'explanation',
        text: fill(ticketStrings.ticketAttachmentsSummary, {
          count: uiState.files.length,
          size: formatSize(totalAttachmentBytes, language),
        }),
      }),
      element('ul', { class: 'ticket-files-list', id: 'ticket-files-list' }, uiState.files.map((file, index) => {
        const role = file?.role ?? inferAttachmentRole({ name: file?.name, mimeType: file?.type });
        const roleText = ticketStrings[roleLabelKeys[role] ?? 'ticketRoleOther'];
        return element('li', { class: 'ticket-file-row' }, [
          element('span', { class: 'ticket-file-name' }, [
            element('bdi', { dir: 'ltr', text: file?.name || 'file' }),
            document.createTextNode(` (${roleText}, ${formatSize(file?.size ?? 0, language)})`),
          ]),
          commandButton({
            id: `ticket.removeFile.${index}`,
            label: ticketStrings.ticketRemoveFile,
            rank: 'secondary',
            onActivate: () => {
              uiState.files = uiState.files.filter((_, i) => i !== index);
              handlers.redraw?.();
            },
          }),
        ]);
      })),
    ])
    : null;

  const form = element('form', { class: 'account-form ticket-form', id: 'ticket-compose-form', novalidate: true }, [
    projectField,
    element('div', { class: 'command-row' }, [
      commandButton({
        id: 'ticket.refreshProjects',
        label: state.projectsLoading ? ticketStrings.ticketLoadingProjects : ticketStrings.ticketRefreshProjects,
        rank: 'secondary',
        attributes: { 'aria-disabled': state.projectsLoading || busy ? 'true' : null },
        onActivate: () => {
          if (!state.projectsLoading && !busy) handlers.refreshProjects?.();
        },
      }),
    ]),
    element('div', { class: 'local-field account-field' }, [
      element('label', { for: 'ticket-text', text: ticketStrings.ticketTextLabel }),
      textArea,
      element('p', { class: 'explanation', id: 'ticket-text-hint', text: ticketStrings.ticketTextHint }),
    ]),
    element('div', { class: 'local-field account-field' }, [
      element('label', { for: 'ticket-files', text: ticketStrings.ticketFilesLabel }),
      fileInput,
      element('p', { class: 'explanation', id: 'ticket-files-hint', text: ticketStrings.ticketFilesHint }),
    ]),
    filesListNode,
    element('div', { class: 'command-row' }, [
      commandButton({
        id: 'ticket.send',
        label: ticketStrings.ticketSend,
        rank: 'primary',
        attributes: { type: 'submit', 'aria-disabled': busy ? 'true' : null },
      }),
      state.pendingRetry ? commandButton({
        id: 'ticket.retry',
        label: ticketStrings.ticketRetry,
        rank: 'secondary',
        attributes: { 'aria-disabled': busy ? 'true' : null },
        onActivate: () => {
          if (!busy) handlers.retry?.();
        },
      }) : null,
      state.pendingRetry ? commandButton({
        id: 'ticket.clearRetry',
        label: ticketStrings.ticketClearRetry,
        rank: 'secondary',
        attributes: { 'aria-disabled': busy ? 'true' : null },
        onActivate: () => {
          if (!busy) handlers.clearRetry?.();
        },
      }) : null,
      state.sent?.length > 0 ? commandButton({
        id: 'ticket.checkStates',
        label: ticketStrings.ticketCheckStates,
        rank: 'secondary',
        attributes: { 'aria-disabled': busy ? 'true' : null },
        onActivate: () => {
          if (!busy) handlers.checkStates?.();
        },
      }) : null,
    ]),
  ]);

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (busy) return;
    Promise.resolve(handlers.send?.({
      text: uiState.text,
      project: uiState.projectKey,
      files: uiState.files,
    })).then((ok) => {
      if (ok) {
        uiState.text = '';
        uiState.files = [];
        handlers.redraw?.();
      }
    });
  });

  const sentBlock = state.sent?.length > 0
    ? element('div', { class: 'ticket-sent-wrap' }, [
      element('h3', { class: 'ticket-sent-heading', text: ticketStrings.ticketSentListTitle }),
      element('ul', { class: 'ticket-sent-list', id: 'ticket-sent-list' }, state.sent.map((entry) => {
        const metaParts = [];
        if (entry.projectName) metaParts.push(entry.projectName);
        if (entry.fileCount > 0) metaParts.push(`${entry.fileCount} file(s)`);
        const sentTime = entry.storedAt ? formatTime(entry.storedAt, language) : '';
        if (sentTime) metaParts.push(sentTime);
        return element('li', { class: 'ticket-sent-card', 'data-packet-id': entry.packetId }, [
          element('div', { class: 'ticket-sent-head' }, [
            element('strong', { class: 'ticket-sent-preview', text: entry.previewText || entry.packetId.slice(0, 8) }),
            element('span', { class: 'ticket-sent-stage', text: stageLabel(entry.stage, ticketStrings) }),
          ]),
          metaParts.length > 0 ? element('p', { class: 'explanation', text: metaParts.join(' - ') }) : null,
          verdictNode(entry, strings, ticketStrings, language),
        ]);
      })),
    ])
    : null;

  return section('account-tickets', ticketStrings.ticketTitle, [
    element('p', { class: 'explanation', text: ticketStrings.ticketIntro }),
    receiverRow,
    ...feedbackChildren,
    form,
    sentBlock,
  ]);
}
