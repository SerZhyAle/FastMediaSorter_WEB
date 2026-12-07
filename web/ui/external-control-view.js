import { commandButton, element } from './components.js';
import { fill, formatTime, section } from './account-parts.js';
import { stepAdvice } from './check-steps.js';
import { accountMessage, commandMessage, commandMessageIds } from '../app/account-messages.js';
import { commandTimeoutMs, needsControllerConfirmation } from '../app/remote-control-session.js';

// External control controller view (REMOTE-CONTROL rule 18, WINDOW.md sections C1-C3).
// Renders C1 (Devices you can control), C2 (<deviceName> - Commands), and C3 (Sent commands) in a
// single <= 48rem column with typed args[], rule 14 confirmation,
// DEVICE-EXCHANGE item GE localized command refusals, the transport that reaches each device
// (rule 24, W9), and newest-first sent-command history.

const outcomeStringKeys = Object.freeze({
  done: 'externalControlOutcomeDone',
  accepted: 'externalControlOutcomeAccepted',
  busy: 'externalControlOutcomeBusy',
  failed: 'externalControlOutcomeFailed',
  'not-permitted': 'externalControlOutcomeNotPermitted',
  declined: 'externalControlOutcomeDeclined',
  expired: 'externalControlOutcomeExpired',
  'unknown-verb': 'externalControlOutcomeUnknownVerb',
  'bad-argument': 'externalControlOutcomeBadArgument',
  'sealed-failed': 'externalControlOutcomeSealedFailed',
  timeout: 'externalControlOutcomeTimeout',
  'power-cancelled': 'externalControlOutcomePowerCancelled',
});

const riskClassKeys = Object.freeze({
  safe: 'externalControlClassSafe',
  'reads-user-data': 'externalControlClassReads',
  'writes-user-data': 'externalControlClassWrites',
  'leaves-machine': 'externalControlClassLeaves',
  'device-power': 'externalControlClassDevicePower',
  'runs-code': 'externalControlClassRunsCode',
});

const knownItemGeReasons = new Set(commandMessageIds);

export function outcomeLabel(entry, strings) {
  if (!entry) return strings.externalControlOutcomeFailed;
  if (entry.waiting || entry.outcome === 'waiting') return strings.externalControlWaiting;
  const key = outcomeStringKeys[entry.outcome];
  if (key && strings[key]) return strings[key];
  const statusKey = outcomeStringKeys[entry.status];
  if (statusKey && strings[statusKey]) return strings[statusKey];
  return entry.status || strings.externalControlOutcomeFailed;
}

export function riskClassLabel(risk, strings) {
  const key = riskClassKeys[risk];
  return (key && strings[key]) || strings.externalControlClassSafe;
}

const transportStringKeys = Object.freeze({
  server: 'externalControlTransportServer',
  'via-gd': 'externalControlTransportViaGd',
});

export function transportLabel(target, strings) {
  const key = transportStringKeys[target?.transport ?? 'server'];
  return (key && strings[key]) || strings.externalControlTransportServer;
}

// REMOTE-CONTROL 0.11 rule 24 (W9): a device reached over the Drive channel never shows an instant
// wait - its waiting line names the transport and the delay of the target's polling.
export function waitingText(target, strings) {
  if (target?.transport === 'via-gd' && strings.externalControlWaitingGd) {
    return fill(strings.externalControlWaitingGd, { n: target.gdDelayMinutes ?? 15 });
  }
  return strings.externalControlWaiting;
}

export function formatStatusSummary(data) {
  if (!data || typeof data !== 'object') return '';
  const parts = [];
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined || value === null || value === '') continue;
    parts.push(typeof value === 'object' ? `${key}: ${JSON.stringify(value)}` : `${key}: ${String(value)}`);
  }
  return parts.join(', ');
}

function formatLocalClock(epochMs, language) {
  if (!Number.isFinite(epochMs)) return '';
  return new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'short' }).format(new Date(epochMs));
}

export function formatHistoryLine(entry, strings, language) {
  const time = formatLocalClock(entry.sentAt, language);
  const device = entry.deviceName || entry.deviceId;
  const summary = entry.summary || entry.verb;
  const outcome = outcomeLabel(entry, strings);
  return `${time ? `${time} ` : ''}${device} - ${summary}: ${outcome}`;
}

function initialArgValue(arg) {
  if (arg.kind === 'bool') return Boolean(arg.default);
  if (arg.default !== undefined && arg.default !== null) return String(arg.default);
  if (arg.kind === 'enum' && Array.isArray(arg.values) && arg.values.length > 0 && arg.required) {
    return String(arg.values[0]);
  }
  return '';
}

export function parseVerbArgs(verb, rawValues, strings) {
  const specs = Array.isArray(verb?.args) ? verb.args : [];
  const parsed = {};
  const errors = new Map();

  for (const arg of specs) {
    if (!arg || typeof arg.name !== 'string' || !arg.name) continue;
    const hasRaw = rawValues && Object.hasOwn(rawValues, arg.name);
    const raw = hasRaw ? rawValues[arg.name] : initialArgValue(arg);

    if (arg.kind === 'bool') {
      parsed[arg.name] = Boolean(raw);
      continue;
    }

    const text = typeof raw === 'string' ? raw : raw === undefined || raw === null ? '' : String(raw);
    if (text === '') {
      if (arg.required) errors.set(arg.name, strings.externalControlArgRequired);
      continue;
    }

    if (arg.kind === 'int') {
      const trimmed = text.trim();
      if (!/^-?\d+$/.test(trimmed)) {
        errors.set(arg.name, strings.externalControlArgInvalidInt);
        continue;
      }
      parsed[arg.name] = Number.parseInt(trimmed, 10);
      continue;
    }

    parsed[arg.name] = text;
  }

  return Object.freeze({ ok: errors.size === 0, args: parsed, errors });
}

export function commandRefusalBlock(outcome, strings, language, host, commandId) {
  if (!outcome) return null;
  const msg = commandMessage(outcome.reason, language, {
    source: outcome.source,
    status: outcome.status,
    host,
  });
  const isItemGeOrGuest = knownItemGeReasons.has(outcome.reason)
    || (outcome.source === 'server' && outcome.reason === 'not-permitted');
  const statusWord = !isItemGeOrGuest && msg.status
    ? outcomeLabel({ outcome: null, status: msg.status }, strings)
    : '';
  const whatText = statusWord ? `${msg.what} (${statusWord})` : msg.what;
  const codeText = msg.status && !isItemGeOrGuest ? `${msg.code} (${msg.status})` : msg.code;

  return element('div', { class: 'account-message', role: 'alert' }, [
    element('p', { class: 'account-message-what', text: whatText }),
    stepAdvice({
      message: outcome,
      steps: msg.steps,
      className: 'account-message-advice',
      command: commandId,
      nextLabel: strings.accountNextStep,
    }),
    codeText ? element('details', { class: 'account-message-details' }, [
      element('summary', { text: strings.accountDetails }),
      element('code', { text: codeText }),
    ]) : null,
  ]);
}

function presenceText(target, strings, language) {
  if (target.presence === 'online') return strings.externalControlOnline;
  const time = formatTime(target.lastSeen, language);
  return time ? fill(strings.externalControlOfflineSince, { time }) : strings.externalControlOffline;
}

function programText(target, strings) {
  const name = typeof target.program === 'string' ? target.program : (target.program?.name ?? '');
  if (!name) return '';
  const template = target.program?.watch ? strings.devicesProgramWatch : strings.devicesProgram;
  return fill(template, { name });
}

function safeId(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '_');
}

export function createExternalControlView({
  account,
  session,
  answers = new Map(),
  strings,
  host = '',
  language = 'en',
}) {
  const root = element('div', { class: 'external-control' });
  const argDrafts = new Map();
  const argErrors = new Map();
  const pendingVerbs = new Set();
  const queriedStatusTargets = new Set();
  let pendingRender = false;
  let activeDialog = null;

  function draftKey(deviceId, verbName) {
    return `${deviceId}::${verbName}`;
  }

  function getDraft(deviceId, verb) {
    const key = draftKey(deviceId, verb.name);
    let draft = argDrafts.get(key);
    if (!draft) {
      draft = {};
      for (const arg of Array.isArray(verb.args) ? verb.args : []) {
        if (arg?.name) draft[arg.name] = initialArgValue(arg);
      }
      argDrafts.set(key, draft);
    }
    return draft;
  }

  function hasOpenDialog() {
    return Boolean(activeDialog?.open || root.querySelector('dialog[open]'));
  }

  function flushPendingUpdate() {
    if (pendingRender && !hasOpenDialog()) {
      pendingRender = false;
      update();
    }
  }

  function summarizeArgs(verb, parsedArgs) {
    const entries = Object.entries(parsedArgs ?? {});
    if (entries.length === 0) return '';
    return entries.map(([name, val]) => `${name}=${String(val)}`).join(', ');
  }

  async function executeVerb(target, verb, parsedArgs) {
    const key = draftKey(target.deviceId, verb.name);
    pendingVerbs.add(key);
    update();
    const outcome = await session.sendCommand(target.deviceId, verb.name, parsedArgs, {
      timeoutMs: commandTimeoutMs(verb, { args: parsedArgs, transport: target.transport }),
      summary: verb.summary || verb.name,
      risk: verb.risk || 'safe',
    });
    pendingVerbs.delete(key);
    answers.set(key, outcome);
    update();
    return outcome;
  }

  function openConfirmDialog(target, verb, parsedArgs, returnToNode) {
    const dialog = element('dialog', {
      class: 'account-dialog external-control-confirm',
      'aria-labelledby': 'external-control-confirm-title',
    });
    const argSummary = summarizeArgs(verb, parsedArgs);
    const cancel = commandButton({
      id: 'external-control.confirm.cancel',
      label: strings.cancel,
      rank: 'secondary',
      onActivate: () => {
        dialog.close();
      },
    });
    const confirm = commandButton({
      id: 'external-control.confirm.send',
      label: strings.externalControlSend,
      rank: 'primary',
      onActivate: () => {
        dialog.close();
        executeVerb(target, verb, parsedArgs);
      },
    });

    dialog.append(
      element('h3', { id: 'external-control-confirm-title', text: strings.externalControlSendTitle }),
      element('p', { text: fill(strings.externalControlSendTarget, { device: target.deviceName || target.deviceId }) }),
      element('p', { text: verb.summary ? `${verb.summary} (${verb.name})` : verb.name }),
      argSummary ? element('p', { class: 'explanation', text: argSummary }) : null,
      element('p', { text: fill(strings.externalControlSendKind, { kind: riskClassLabel(verb.risk, strings) }) }),
      element('div', { class: 'command-row account-actions' }, [cancel, confirm]),
    );

    dialog.addEventListener('close', () => {
      if (activeDialog === dialog) activeDialog = null;
      dialog.remove();
      returnToNode?.focus();
      flushPendingUpdate();
    });

    activeDialog = dialog;
    root.append(dialog);
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    cancel.focus();
  }

  function triggerSend(target, verb, returnToNode) {
    const key = draftKey(target.deviceId, verb.name);
    const draft = getDraft(target.deviceId, verb);
    const parsed = parseVerbArgs(verb, draft, strings);
    if (!parsed.ok) {
      argErrors.set(key, parsed.errors);
      update();
      return;
    }
    argErrors.delete(key);
    if (needsControllerConfirmation(verb)) {
      openConfirmDialog(target, verb, parsed.args, returnToNode);
      return;
    }
    executeVerb(target, verb, parsed.args);
  }

  function selectTarget(target) {
    session.selectDevice(target.deviceId);
    if (target.presence === 'online' && !target.loadingStatus && target.statusOutcome === null) {
      queriedStatusTargets.add(target.deviceId);
      session.queryStatus(target.deviceId);
    }
    session.loadCommands(target.deviceId);
  }

  function ensureOnlineStatuses(targets) {
    for (const target of targets) {
      if (
        target.presence === 'online'
        && target.state === null
        && target.statusOutcome === null
        && !target.loadingStatus
        && !queriedStatusTargets.has(target.deviceId)
      ) {
        queriedStatusTargets.add(target.deviceId);
        session.queryStatus(target.deviceId);
      }
    }
  }

  function renderDeviceRow(target, selectedId) {
    const selected = target.deviceId === selectedId;
    const program = programText(target, strings);
    const presence = presenceText(target, strings, language);
    const metaParts = [program, presence, transportLabel(target, strings)].filter(Boolean).join(' - ');
    const statusLine = target.loadingStatus
      ? waitingText(target, strings)
      : target.statusData
        ? fill(strings.externalControlStatusPrefix, { summary: formatStatusSummary(target.statusData) })
        : '';

    const detail = [];
    if (target.state) {
      detail.push(element('p', { class: 'device-state', role: 'note', text: accountMessage(target.state, language, host).what }));
    } else if (statusLine) {
      detail.push(element('p', { class: 'explanation', text: statusLine }));
    } else if (target.statusOutcome && !target.statusOutcome.ok) {
      detail.push(commandRefusalBlock(
        target.statusOutcome,
        strings,
        language,
        host,
        `externalControl.status.${safeId(target.deviceId)}`,
      ));
    }

    return element('li', { class: 'external-control-device', 'data-device-id': target.deviceId }, [
      element('button', {
        type: 'button',
        class: 'external-control-device-btn',
        id: `ec-device-${safeId(target.deviceId)}`,
        'data-command': `externalControl.select.${target.deviceId}`,
        'aria-pressed': selected ? 'true' : 'false',
        onclick: () => selectTarget(target),
      }, [
        element('span', { class: 'external-control-device-name', text: target.deviceName || target.deviceId }),
        element('span', { class: 'external-control-device-meta', text: metaParts }),
      ]),
      detail.length > 0 ? element('div', { class: 'external-control-device-detail' }, detail) : null,
    ]);
  }

  function renderDevicesSection(targets, selectedId) {
    const children = [];
    if (account.control?.accountKind?.() === 'guest') {
      children.push(element('p', { class: 'explanation', role: 'status', text: accountMessage('not-permitted', language, host).what }));
    }
    if (targets.length === 0) {
      children.push(element('p', { class: 'explanation', role: 'status', text: strings.externalControlC1Empty }));
    } else {
      children.push(element('ul', { class: 'external-control-devices' }, targets.map((t) => renderDeviceRow(t, selectedId))));
    }
    return section('external-control-devices', strings.externalControlC1, children);
  }

  function renderArgControl(deviceId, verb, arg, draft, errors) {
    const fieldId = `ec-arg-${safeId(deviceId)}-${safeId(verb.name)}-${safeId(arg.name)}`;
    const errorText = errors?.get(arg.name) ?? '';
    const errorId = errorText ? `${fieldId}-error` : null;
    const descId = arg.description ? `${fieldId}-desc` : null;
    const describedBy = [descId, errorId].filter(Boolean).join(' ') || null;

    if (arg.kind === 'bool') {
      const input = element('input', {
        type: 'checkbox',
        id: fieldId,
        class: 'boolean-check',
        'aria-describedby': describedBy,
      });
      input.checked = Boolean(draft[arg.name]);
      input.addEventListener('change', () => {
        draft[arg.name] = input.checked;
      });
      return element('div', { class: 'external-control-field' }, [
        element('label', { class: 'external-control-bool', for: fieldId }, [
          input,
          element('span', { text: arg.name }),
        ]),
        arg.description ? element('p', { id: descId, class: 'explanation', text: arg.description }) : null,
        errorText ? element('p', { id: errorId, class: 'external-control-error', role: 'alert', text: errorText }) : null,
      ]);
    }

    let control;
    if (arg.kind === 'enum' && Array.isArray(arg.values)) {
      const options = [];
      if (!arg.required) {
        options.push(element('option', { value: '', text: '-' }));
      }
      for (const value of arg.values) {
        options.push(element('option', { value: String(value), text: String(value) }));
      }
      control = element('select', {
        id: fieldId,
        'aria-describedby': describedBy,
      }, options);
      control.value = draft[arg.name] ?? '';
      control.addEventListener('change', () => {
        draft[arg.name] = control.value;
      });
    } else {
      control = element('input', {
        type: arg.kind === 'int' ? 'number' : 'text',
        step: arg.kind === 'int' ? '1' : null,
        id: fieldId,
        value: draft[arg.name] ?? '',
        required: arg.required === true,
        'aria-describedby': describedBy,
      });
      control.addEventListener('input', () => {
        draft[arg.name] = control.value;
      });
    }

    return element('div', { class: 'external-control-field' }, [
      element('label', { for: fieldId, text: arg.name }),
      control,
      arg.description ? element('p', { id: descId, class: 'explanation', text: arg.description }) : null,
      errorText ? element('p', { id: errorId, class: 'external-control-error', role: 'alert', text: errorText }) : null,
    ]);
  }

  function renderDataObject(data) {
    const entries = Object.entries(data ?? {});
    if (entries.length === 0) return null;
    const rows = [];
    for (const [key, value] of entries) {
      rows.push(element('dt', { text: key }));
      rows.push(element('dd', { text: typeof value === 'object' ? JSON.stringify(value) : String(value) }));
    }
    return element('dl', { class: 'external-control-data' }, rows);
  }

  function renderVerbCard(target, verb) {
    const key = draftKey(target.deviceId, verb.name);
    const draft = getDraft(target.deviceId, verb);
    const errors = argErrors.get(key);
    const isPending = pendingVerbs.has(key);
    const answer = answers.get(key) ?? null;

    const sendBtn = commandButton({
      id: `externalControl.send.${target.deviceId}.${verb.name}`,
      label: isPending ? waitingText(target, strings) : strings.externalControlSend,
      rank: 'primary',
      attributes: isPending ? { 'aria-disabled': 'true' } : {},
      onActivate: (event) => {
        if (isPending) return;
        triggerSend(target, verb, event.currentTarget);
      },
    });

    const argsList = Array.isArray(verb.args) ? verb.args.filter((a) => a && typeof a.name === 'string') : [];
    const answerNodes = [];
    if (isPending) {
      answerNodes.push(element('p', { class: 'explanation', role: 'status', text: waitingText(target, strings) }));
    } else if (answer) {
      if (answer.ok) {
        const dataList = answer.data ? renderDataObject(answer.data) : null;
        answerNodes.push(element('div', { class: 'external-control-answer', role: 'status' }, [
          element('p', { text: outcomeLabel({ outcome: answer.status, status: answer.status }, strings) }),
          dataList,
          answer.truncated ? element('p', { class: 'explanation', text: strings.externalControlTruncated }) : null,
        ]));
      } else {
        answerNodes.push(commandRefusalBlock(
          answer,
          strings,
          language,
          host,
          `externalControl.answer.${safeId(target.deviceId)}.${safeId(verb.name)}`,
        ));
      }
    }

    return element('li', { class: 'external-control-verb', 'data-verb': verb.name }, [
      element('div', { class: 'external-control-verb-head' }, [
        element('h3', { class: 'external-control-verb-title' }, [
          element('span', { text: verb.summary || verb.name }),
          verb.summary && verb.summary !== verb.name
            ? element('span', { class: 'external-control-verb-name', text: ` (${verb.name})` })
            : null,
        ]),
        element('p', { class: 'external-control-risk', text: riskClassLabel(verb.risk, strings) }),
      ]),
      argsList.length > 0 ? element('div', { class: 'external-control-args' }, argsList.map((arg) => renderArgControl(target.deviceId, verb, arg, draft, errors))) : null,
      element('div', { class: 'command-row' }, [sendBtn]),
      ...answerNodes,
    ]);
  }

  function renderCommandsSection(selected) {
    const heading = selected
      ? `${selected.deviceName || selected.deviceId} - ${strings.externalControlC2}`
      : strings.externalControlC2;
    const children = [];

    if (!selected) {
      children.push(element('p', { class: 'explanation', text: strings.externalControlPickDevice }));
    } else if (selected.loadingCommands) {
      children.push(element('p', { class: 'explanation', role: 'status', text: waitingText(selected, strings) }));
    } else {
      if (selected.commandsOutcome && !selected.commandsOutcome.ok) {
        children.push(commandRefusalBlock(
          selected.commandsOutcome,
          strings,
          language,
          host,
          `externalControl.commands.${safeId(selected.deviceId)}`,
        ));
      }
      if (Array.isArray(selected.commands)) {
        if (selected.commands.length === 0) {
          children.push(element('p', { class: 'explanation', text: strings.externalControlNoCommands }));
        } else {
          children.push(element('ul', { class: 'external-control-verbs' }, selected.commands.map((verb) => renderVerbCard(selected, verb))));
        }
      }
    }

    return section('external-control-commands', heading, children);
  }

  function renderHistorySection(history) {
    const children = [];
    if (!Array.isArray(history) || history.length === 0) {
      children.push(element('p', { class: 'explanation', role: 'status', text: strings.externalControlC3Empty }));
    } else {
      children.push(element('ol', { class: 'external-control-history' }, history.map((entry) => element('li', {
        class: 'external-control-history-item',
        'data-request-id': entry.requestId,
        text: formatHistoryLine(entry, strings, language),
      }))));
    }
    return section('external-control-history', strings.externalControlC3, children);
  }

  function focusMarker(node) {
    if (!node || !root.contains(node)) return null;
    if (node.id) return { kind: 'id', value: node.id, start: node.selectionStart ?? null, end: node.selectionEnd ?? null };
    if (node.dataset?.command) return { kind: 'command', value: node.dataset.command, start: null, end: null };
    return null;
  }

  function restoreFocus(marker) {
    if (!marker) return;
    const selector = marker.kind === 'id'
      ? `#${CSS.escape(marker.value)}`
      : `[data-command="${CSS.escape(marker.value)}"]`;
    const target = root.querySelector(selector);
    if (!target) return;
    target.focus({ preventScroll: true });
    if (marker.start !== null && typeof target.setSelectionRange === 'function') {
      try {
        target.setSelectionRange(marker.start, marker.end ?? marker.start);
      } catch {
        // Number inputs do not support setSelectionRange in Chromium.
      }
    }
  }

  function update() {
    if (hasOpenDialog()) {
      pendingRender = true;
      return;
    }
    const marker = focusMarker(root.ownerDocument?.activeElement ?? null);
    const targets = session.state?.targets ?? [];
    const selectedId = session.state?.selectedDeviceId ?? null;
    const selected = targets.find((item) => item.deviceId === selectedId) ?? null;
    const history = session.state?.history ?? [];

    root.replaceChildren(
      renderDevicesSection(targets, selectedId),
      renderCommandsSection(selected),
      renderHistorySection(history),
    );
    restoreFocus(marker);
    ensureOnlineStatuses(targets);
  }

  update();
  return Object.freeze({ root, update, hasOpenDialog });
}
