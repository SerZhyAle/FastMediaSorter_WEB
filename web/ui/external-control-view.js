import { commandButton, element, openNativeDialog, topicGroup } from './components.js';
import { fill, formatTime, section } from './account-parts.js';
import { stepAdvice } from './check-steps.js';
import { accountMessage, commandMessage, commandMessageIds } from '../app/account-messages.js';
import { commandTimeoutMs, needsControllerConfirmation } from '../app/remote-control-session.js';
import {
  argLabel,
  buildPanelModel,
  confirmClassLabel,
  confirmTitle,
  extractDeviceLevels,
  extractListRows,
  filterVisibleArgs,
  formatDeviceStateLine,
  LIST_VERB_ACTIONS,
  rowActionArgs,
  splitVerbArgs,
  targetProgramDisplayName,
  verbCaption,
} from '../app/external-control-panel.js';

// External control controller view (REMOTE-CONTROL 0.24 rules 7, 14, 18, 25, 30; WINDOW.md sections 3, 4 C1-C3).
// Renders C1 (device picker + auto-filled state line, unreachable last), C2 (one-press intent
// groups, sliders, inline `..` argument forms with More, list row actions, per-group answers,
// high-risk confirm, conditional device power-cancel and device ask-cancel, closed not-allowed-there
// group), and C3 (Sent commands, collapsed when the window opens).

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
  'no-reply': 'externalControlOutcomeNoReply',
  'ask-withdrawn': 'externalControlOutcomeAskWithdrawn',
});

const riskClassKeys = Object.freeze({
  safe: 'externalControlClassSafe',
  'reads-user-data': 'externalControlClassReads',
  'writes-user-data': 'externalControlClassWrites',
  'leaves-machine': 'externalControlClassLeaves',
  'device-power': 'externalControlClassDevicePower',
  'runs-code': 'externalControlClassRunsCode',
});

const transportStringKeys = Object.freeze({
  server: 'externalControlTransportServer',
  'via-gd': 'externalControlTransportViaGd',
});

const knownItemGeReasons = new Set(commandMessageIds);
const focusRefreshMinIntervalMs = 2000;

export function verbSummary(verb, strings, options = {}) {
  return verbCaption(verb, strings, options);
}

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

export function transportLabel(target, strings) {
  const key = transportStringKeys[target?.transport ?? 'server'];
  return (key && strings[key]) || strings.externalControlTransportServer;
}

// REMOTE-CONTROL rule 24 (W9): a device reached over the Drive channel never shows an instant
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
  const keepDirectSummary = (entry.verb === 'device media-control' || entry.verb === 'device volume-set')
    && typeof entry.summary === 'string'
    && entry.summary.trim() !== '';
  const summary = keepDirectSummary
    ? entry.summary
    : verbSummary({ name: entry.verb, summary: entry.summary }, strings);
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
  const specs = filterVisibleArgs(verb);
  const parsed = {};
  const errors = new Map();
  const isAsk = (typeof verb === 'string' ? verb : verb?.name) === 'device ask';

  for (const arg of specs) {
    if (!arg || typeof arg.name !== 'string' || !arg.name) continue;
    const hasRaw = rawValues && Object.hasOwn(rawValues, arg.name);
    const raw = hasRaw ? rawValues[arg.name] : initialArgValue(arg);

    if (arg.kind === 'bool') {
      parsed[arg.name] = Boolean(raw);
      continue;
    }

    if (arg.kind === 'array' || (isAsk && arg.name === 'options')) {
      const items = Array.isArray(raw)
        ? raw.map((item) => String(item ?? '').trim()).filter(Boolean)
        : String(raw ?? '').split(/[\r\n,]+/).map((item) => item.trim()).filter(Boolean);
      if (items.length === 0) {
        if (arg.required) errors.set(arg.name, strings.externalControlArgRequired);
        continue;
      }
      if (isAsk && arg.name === 'options') {
        const validCount = items.length >= 2 && items.length <= 4;
        const validLengths = items.every((item) => item.length >= 1 && item.length <= 40);
        const allDistinct = new Set(items).size === items.length;
        if (!validCount || !validLengths || !allDistinct) {
          errors.set(arg.name, strings.externalControlArgInvalidOptions);
          continue;
        }
      }
      parsed[arg.name] = items;
      continue;
    }

    const text = typeof raw === 'string' ? raw : raw === undefined || raw === null ? '' : String(raw);
    if (isAsk && arg.name === 'question') {
      const trimmedQuestion = text.trim();
      if (trimmedQuestion === '') {
        if (arg.required) errors.set(arg.name, strings.externalControlArgRequired);
        continue;
      }
      if (trimmedQuestion.length > 200) {
        errors.set(arg.name, strings.externalControlArgInvalidAskQuestion);
        continue;
      }
      parsed[arg.name] = trimmedQuestion;
      continue;
    }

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
      const intVal = Number.parseInt(trimmed, 10);
      if (isAsk && arg.name === 'timeout-seconds' && (intVal < 10 || intVal > 3600)) {
        errors.set(arg.name, strings.externalControlArgInvalidAskTimeout);
        continue;
      }
      parsed[arg.name] = intVal;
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

export function presenceText(target, strings, language) {
  if (target.presence === 'online') return strings.externalControlOnline;
  const time = formatTime(target.lastSeen, language);
  if (!time) return strings.externalControlOffline;
  const template = target.commandCapable === false
    ? (strings.externalControlLastSeen || strings.externalControlOfflineSince)
    : strings.externalControlOfflineSince;
  return fill(template, { time });
}

function programText(target, strings) {
  const name = targetProgramDisplayName(target);
  if (!name) return '';
  if (target.program?.watch && strings.devicesProgramWatch) {
    return fill(strings.devicesProgramWatch, { name });
  }
  return strings.devicesProgram ? fill(strings.devicesProgram, { name }) : name;
}

function safeId(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '_');
}

function verbKey(verbName) {
  return String(verbName ?? '').trim().replace(/\s+/g, '-');
}

function waitingKey(target) {
  return target?.transport === 'via-gd' ? 'waiting-gd' : 'waiting';
}

const confirmClassDataKeys = Object.freeze({
  'writes-user-data': 'class-writes-user-data',
  'leaves-machine': 'send-class-leaves-machine',
  'device-power': 'send-class-device-power',
  'runs-code': 'send-class-runs-code',
});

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
  const sliderDrafts = new Map();
  const pendingGroups = new Map();
  const loadedTargets = new Set();
  const queriedVolumeTargets = new Set();
  let openForm = null;
  let notAllowedExpanded = false;
  let historyExpanded = false;
  let pendingRender = false;
  let isUpdating = false;
  let activeDialog = null;
  let lastFocusRefreshAt = 0;

  function draftKey(deviceId, verbName) {
    return `${deviceId}::${verbName}`;
  }

  function groupKey(deviceId, groupId) {
    return `group:${deviceId}::${groupId}`;
  }

  function getDraft(deviceId, verb) {
    const key = draftKey(deviceId, verb.name);
    let draft = argDrafts.get(key);
    if (!draft) {
      draft = {};
      for (const arg of filterVisibleArgs(verb)) {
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
    const argMap = new Map((Array.isArray(verb?.args) ? verb.args : []).map((a) => [a.name, a]));
    return entries.map(([name, val]) => {
      const spec = argMap.get(name);
      const label = spec ? argLabel(spec, strings) : name;
      return `${label}: ${Array.isArray(val) ? val.join(', ') : String(val)}`;
    }).join(', ');
  }

  async function executeVerb(target, verb, parsedArgs, { actionLabel, groupId } = {}) {
    const gKey = groupKey(target.deviceId, groupId);
    const label = actionLabel || verbCaption(verb, strings, { targetProgramName: targetProgramDisplayName(target) });
    const pendingToken = Symbol('pending');
    pendingGroups.set(gKey, { token: pendingToken, verbName: verb.name, label });
    update();
    const outcome = await session.sendCommand(target.deviceId, verb.name, parsedArgs, {
      timeoutMs: commandTimeoutMs(verb, { args: parsedArgs, transport: target.transport }),
      summary: label,
      risk: verb.risk || 'safe',
    });
    if (pendingGroups.get(gKey)?.token === pendingToken) {
      pendingGroups.delete(gKey);
    }
    const isList = Boolean(LIST_VERB_ACTIONS[verb.name]);
    if (!(verb.name === 'device ask-cancel' && outcome.ok && answers.get(gKey)?.verbName === 'device ask')) {
      answers.set(gKey, { verbName: verb.name, label, isList, outcome });
    }
    if ((outcome.ok || outcome.reason === 'ask-withdrawn') && openForm?.deviceId === target.deviceId && openForm?.verbName === verb.name) {
      openForm = null;
    }
    if (!outcome.ok && outcome.reason === 'not-permitted') {
      session.loadCommands(target.deviceId, { force: true, lang: language });
    }
    update();
    return outcome;
  }

  function openConfirmDialog(target, verb, parsedArgs, { actionLabel, groupId, returnToNode }) {
    let closeDialog = () => {};
    const argSummary = summarizeArgs(verb, parsedArgs);
    const deviceName = target.deviceName || target.deviceId;
    const restartCaution = verb.name === 'device restart' && verb.remote?.returns === 'after-sign-in'
      ? element('p', { class: 'explanation', 'data-key': 'send-restart-after-sign-in', text: strings.externalControlSendRestartAfterSignIn })
      : null;

    const cancel = commandButton({
      id: 'external-control.confirm.cancel',
      label: strings.cancel,
      rank: 'secondary',
      attributes: { 'data-key': 'cancel' },
      onActivate: () => closeDialog(),
    });
    const confirm = commandButton({
      id: 'external-control.confirm.send',
      label: strings.externalControlSend,
      rank: 'primary',
      attributes: { 'data-key': 'send' },
      onActivate: () => {
        closeDialog();
        executeVerb(target, verb, parsedArgs, { actionLabel, groupId });
      },
    });
    const handle = openNativeDialog({
      root,
      className: 'account-dialog external-control-confirm',
      title: confirmTitle(actionLabel, deviceName, strings),
      titleId: 'external-control-confirm-title',
      width: 'narrow',
      initialFocus: cancel,
      onClose: () => {
        if (activeDialog === handle.dialog) activeDialog = null;
        returnToNode?.focus();
        flushPendingUpdate();
      },
      body: [
        argSummary ? element('p', { class: 'explanation', text: argSummary }) : null,
        element('p', { 'data-key': confirmClassDataKeys[verb.risk] ?? 'class-writes-user-data', text: confirmClassLabel(verb.risk, strings) }),
        restartCaution,
      ],
      answers: [cancel, confirm],
    });
    handle.dialog.querySelector('#external-control-confirm-title')?.setAttribute('data-key', 'send-title-named');
    activeDialog = handle.dialog;
    closeDialog = handle.close;
  }

  function sendWithArgs(target, verb, parsedArgs, { actionLabel, groupId, returnToNode }) {
    if (needsControllerConfirmation(verb)) {
      openConfirmDialog(target, verb, parsedArgs, { actionLabel, groupId, returnToNode });
      return;
    }
    executeVerb(target, verb, parsedArgs, { actionLabel, groupId });
  }

  function triggerFormSend(target, verb, actionLabel, groupId, returnToNode) {
    const key = draftKey(target.deviceId, verb.name);
    const draft = getDraft(target.deviceId, verb);
    const parsed = parseVerbArgs(verb, draft, strings);
    if (!parsed.ok) {
      argErrors.set(key, parsed.errors);
      update();
      return;
    }
    argErrors.delete(key);
    sendWithArgs(target, verb, parsed.args, { actionLabel, groupId, returnToNode });
  }

  function triggerDirectSend(target, verb, actionLabel, groupId, returnToNode, fixedArgs = {}) {
    sendWithArgs(target, verb, fixedArgs, { actionLabel, groupId, returnToNode });
  }

  function ensureTargetLoaded(target, { forceState = false } = {}) {
    if (!target || !target.reachable) return;
    if (!loadedTargets.has(target.deviceId) || forceState) {
      loadedTargets.add(target.deviceId);
      if (typeof session.queryStateLine === 'function') {
        session.queryStateLine(target.deviceId);
      } else if (!target.loadingStatus && target.statusOutcome === null) {
        session.queryStatus(target.deviceId);
      }
      session.loadCommands(target.deviceId, { lang: language });
    }
    if (
      Array.isArray(target.commands)
      && typeof session.queryVolume === 'function'
      && !queriedVolumeTargets.has(target.deviceId)
      && target.commands.some((v) => v.name === 'device volume-get' && v.remote?.access !== 'no-access')
    ) {
      queriedVolumeTargets.add(target.deviceId);
      session.queryVolume(target.deviceId);
    }
  }

  function selectTarget(target) {
    openForm = null;
    session.selectDevice(target.deviceId);
    ensureTargetLoaded(target);
  }

  function renderDevicesSection(targets, selected) {
    const children = [];
    if (account?.control?.accountKind?.() === 'guest') {
      children.push(element('p', { class: 'explanation', role: 'status', text: accountMessage('not-permitted', language, host).what }));
    }
    if (targets.length === 0) {
      children.push(element('p', { class: 'explanation', role: 'status', 'data-key': 'c1-empty', text: strings.externalControlC1Empty }));
    } else {
      const hasReachable = targets.some((t) => t.reachable);
      const options = [];
      if (!selected) {
        options.push(element('option', {
          value: '',
          disabled: true,
          selected: true,
          text: hasReachable ? strings.externalControlPickDevice : strings.externalControlNoReachableDevices,
        }));
      }
      for (let idx = 0; idx < targets.length; idx += 1) {
        const target = targets[idx];
        const optionText = [
          target.deviceName || target.deviceId,
          [programText(target, strings), presenceText(target, strings, language), transportLabel(target, strings)]
            .filter(Boolean)
            .join(', '),
        ].filter(Boolean).join(' - ');
        const opt = element('option', {
          value: target.deviceId,
          disabled: !target.reachable,
          'data-key': `device.${idx + 1}`,
          text: optionText,
        });
        if (selected && target.deviceId === selected.deviceId) opt.selected = true;
        options.push(opt);
      }
      const picker = element('select', {
        id: 'ec-device-picker',
        class: 'ec-picker',
        'aria-label': strings.externalControlPickerLabel,
      }, options);
      picker.value = selected?.deviceId ?? '';
      picker.addEventListener('change', () => {
        const chosen = targets.find((t) => t.deviceId === picker.value && t.reachable);
        if (chosen) selectTarget(chosen);
      });
      children.push(picker);

      if (selected) {
        const isWaiting = Boolean(selected.loadingStateLine || selected.loadingStatus);
        const stateText = isWaiting
          ? waitingText(selected, strings)
          : selected.state
            ? accountMessage(selected.state, language, host).what
            : formatDeviceStateLine(selected, strings);
        if (stateText) {
          children.push(element('p', {
            class: 'ec-state',
            role: 'status',
            'data-key': isWaiting ? waitingKey(selected) : null,
            text: stateText,
          }));
        }
      } else if (!hasReachable) {
        children.push(element('p', { class: 'ec-state', role: 'status', text: strings.externalControlNoReachableDevices }));
      }
    }
    const sec = section('external-control-devices', strings.externalControlC1, children);
    sec.querySelector('h2')?.setAttribute('data-key', 'c1');
    return sec;
  }

  function renderArgControl(deviceId, verb, arg, draft, errors) {
    const fieldId = `ec-arg-${safeId(deviceId)}-${safeId(verb.name)}-${safeId(arg.name)}`;
    const errorText = errors?.get(arg.name) ?? '';
    const errorId = errorText ? `${fieldId}-error` : null;
    const descId = arg.description ? `${fieldId}-desc` : null;
    const describedBy = [descId, errorId].filter(Boolean).join(' ') || null;
    const caption = argLabel(arg, strings);
    const argDataKey = `arg.${verbKey(verb.name)}.${arg.name}`;

    if (arg.kind === 'bool') {
      const input = element('input', {
        type: 'checkbox',
        id: fieldId,
        class: 'boolean-check uk-checkbox',
        'aria-describedby': describedBy,
        'data-key': argDataKey,
      });
      input.checked = Boolean(draft[arg.name]);
      input.addEventListener('change', () => {
        draft[arg.name] = input.checked;
      });
      return element('div', { class: 'ec-field ec-field-bool' }, [
        element('label', { class: 'external-control-bool', for: fieldId }, [
          input,
          element('span', { text: caption }),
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
        'data-key': argDataKey,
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
        'data-key': argDataKey,
      });
      control.addEventListener('input', () => {
        draft[arg.name] = control.value;
      });
    }

    return element('div', { class: 'ec-field' }, [
      element('label', { for: fieldId, text: caption }),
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

  function renderMediaControls(target, verb, groupId) {
    const actionArg = Array.isArray(verb.args) ? verb.args.find((a) => a?.name === 'action') : null;
    const allowedValues = Array.isArray(actionArg?.values) && actionArg.values.length > 0
      ? actionArg.values
      : ['previous', 'play-pause', 'next', 'stop'];
    const labels = {
      previous: strings.externalControlVerbMediaPrevious,
      'play-pause': strings.externalControlVerbMediaPause,
      next: strings.externalControlVerbMediaNext,
      stop: strings.externalControlVerbMediaStop,
    };
    return allowedValues.map((action) => {
      const label = labels[action] ?? action;
      return commandButton({
        id: `externalControl.send.${target.deviceId}.device media-control.${action}`,
        label,
        attributes: { 'data-verb': 'device media-control', 'data-action': action, 'data-key': `do.device-media-control.${action}` },
        onActivate: (event) => triggerDirectSend(target, verb, label, groupId, event.currentTarget, { action }),
      });
    });
  }

  function renderSliderControl(target, verb, label, initialValue, groupId) {
    const key = draftKey(target.deviceId, verb.name);
    const val = sliderDrafts.has(key) ? sliderDrafts.get(key) : (initialValue ?? 50);
    const sliderId = `ec-slider-${safeId(target.deviceId)}-${safeId(verb.name)}`;
    const out = element('output', { for: sliderId, text: fill(strings.externalControlPercent, { n: Math.round(val) }) });
    const range = element('input', {
      type: 'range',
      id: sliderId,
      dir: 'ltr',
      min: '0',
      max: '100',
      value: String(Math.round(val)),
      'aria-label': label,
      'data-verb': verb.name,
      'data-key': `do.${verbKey(verb.name)}`,
    });
    range.value = String(Math.round(val));
    range.addEventListener('input', () => {
      const next = Number(range.value);
      sliderDrafts.set(key, next);
      out.textContent = fill(strings.externalControlPercent, { n: Math.round(next) });
    });
    range.addEventListener('change', () => {
      const next = Math.round(Number(range.value));
      sliderDrafts.set(key, next);
      triggerDirectSend(target, verb, `${label} ${next} %`, groupId, range, { level: next });
    });
    return element('div', { class: 'ec-slider' }, [
      element('span', { class: 'ec-slider-label', text: label }),
      range,
      out,
    ]);
  }

  function renderVolumeControls(target, verb, levels, groupId) {
    const mutePressed = levels.muted === true;
    const muteBtn = commandButton({
      id: `externalControl.send.${target.deviceId}.device volume-set.mute`,
      label: strings.externalControlVerbMute,
      attributes: {
        'data-verb': 'device volume-set',
        'data-key': 'do.device-volume-set.mute',
        'aria-pressed': mutePressed ? 'true' : 'false',
      },
      onActivate: (event) => triggerDirectSend(
        target,
        verb,
        strings.externalControlVerbMute,
        groupId,
        event.currentTarget,
        { mute: !mutePressed },
      ),
    });
    return [muteBtn, renderSliderControl(target, verb, strings.externalControlVerbVolume, levels.volume, groupId)];
  }

  function renderGroupControls(target, group, levels) {
    const controls = [];
    for (const item of group.items) {
      const verb = item.verb;
      if (verb.name === 'device media-control') {
        controls.push(...renderMediaControls(target, verb, group.id));
        continue;
      }
      if (verb.name === 'device volume-set') {
        controls.push(...renderVolumeControls(target, verb, levels, group.id));
        continue;
      }
      if (verb.name === 'device brightness-set') {
        controls.push(renderSliderControl(target, verb, item.label, levels.brightness, group.id));
        continue;
      }
      if (verb.name === 'device flashlight' || verb.name === 'device dnd-set') {
        const active = verb.name === 'device flashlight' ? levels.flashlight : levels.dnd;
        controls.push(commandButton({
          id: `externalControl.send.${target.deviceId}.${verb.name}`,
          label: item.label,
          attributes: {
            'data-verb': verb.name,
            'data-key': `do.${verbKey(verb.name)}`,
            ...(active !== null ? { 'aria-pressed': active ? 'true' : 'false' } : {}),
          },
          onActivate: (event) => triggerDirectSend(
            target,
            verb,
            item.label,
            group.id,
            event.currentTarget,
            { enabled: !Boolean(active) },
          ),
        }));
        continue;
      }
      if (verb.name === 'device ask-cancel') {
        controls.push(commandButton({
          id: `externalControl.send.${target.deviceId}.${verb.name}`,
          label: item.label,
          rank: 'primary',
          attributes: { 'data-verb': verb.name, 'data-key': `do.${verbKey(verb.name)}` },
          onActivate: (event) => triggerDirectSend(
            target,
            verb,
            item.label,
            group.id,
            event.currentTarget,
            target.activeAskQuestionId ? { 'question-id': target.activeAskQuestionId } : {},
          ),
        }));
        continue;
      }
      if (item.needsForm) {
        const isOpen = openForm?.deviceId === target.deviceId && openForm?.verbName === verb.name;
        controls.push(commandButton({
          id: `externalControl.open.${target.deviceId}.${verb.name}`,
          label: `${item.label}..`,
          attributes: {
            'data-verb': verb.name,
            'data-key': `do.${verbKey(verb.name)}`,
            'aria-expanded': isOpen ? 'true' : 'false',
          },
          onActivate: () => {
            if (isOpen) {
              openForm = null;
              update();
              return;
            }
            openForm = { deviceId: target.deviceId, verbName: verb.name, showMore: false };
            update();
            const firstInput = root.querySelector('.ec-fields input, .ec-fields select');
            firstInput?.focus();
          },
        }));
        continue;
      }
      controls.push(commandButton({
        id: `externalControl.send.${target.deviceId}.${verb.name}`,
        label: item.label,
        rank: verb.name === 'device power-cancel' ? 'primary' : 'ordinary',
        attributes: { 'data-verb': verb.name, 'data-key': `do.${verbKey(verb.name)}` },
        onActivate: (event) => triggerDirectSend(target, verb, item.label, group.id, event.currentTarget, {}),
      }));
    }
    return controls;
  }

  function renderInlineForm(target, group) {
    if (!openForm || openForm.deviceId !== target.deviceId) return null;
    const item = group.items.find((entry) => entry.verb.name === openForm.verbName && entry.needsForm);
    if (!item) return null;
    const verb = item.verb;
    const key = draftKey(target.deviceId, verb.name);
    const draft = getDraft(target.deviceId, verb);
    const errors = argErrors.get(key);
    const { primary, optional } = splitVerbArgs(verb);
    const visibleArgs = openForm.showMore ? [...primary, ...optional] : primary;

    const fieldNodes = visibleArgs.map((arg) => renderArgControl(target.deviceId, verb, arg, draft, errors));
    const submitBtn = commandButton({
      id: `externalControl.send.${target.deviceId}.${verb.name}`,
      label: strings.externalControlSend,
      rank: 'primary',
      attributes: { type: 'submit', 'data-key': 'send' },
    });
    const moreBtn = optional.length > 0
      ? commandButton({
        id: `externalControl.more.${target.deviceId}.${verb.name}`,
        label: strings.externalControlMore,
        rank: 'secondary',
        attributes: { 'aria-expanded': openForm.showMore ? 'true' : 'false', 'data-key': 'more' },
        onActivate: () => {
          openForm = { ...openForm, showMore: !openForm.showMore };
          update();
        },
      })
      : null;

    const form = element('form', { class: 'ec-fields', 'data-verb': verb.name }, [
      element('div', { class: 'ec-fields-grid' }, fieldNodes),
      element('div', { class: 'ec-field-acts' }, [moreBtn, submitBtn]),
    ]);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      triggerFormSend(target, verb, item.label, group.id, submitBtn);
    });
    return form;
  }

  function renderListAnswer(target, groupAnswer, rowActions, groupId) {
    const answerKey = `answer.${verbKey(groupAnswer.verbName)}`;
    const rows = extractListRows(groupAnswer.outcome.data);
    if (rows.length === 0) {
      return element('p', { class: 'ec-ans', 'data-key': answerKey, text: strings.externalControlListEmpty });
    }
    const actionNames = LIST_VERB_ACTIONS[groupAnswer.verbName] ?? [];
    return element('div', { class: 'ec-list', 'data-key': answerKey }, rows.map((row, idx) => {
      const rowButtons = [];
      for (const actionName of actionNames) {
        const actionEntry = rowActions.get(actionName);
        if (!actionEntry) continue;
        rowButtons.push(commandButton({
          id: `externalControl.send.${target.deviceId}.${actionName}.${idx + 1}`,
          label: actionEntry.label,
          attributes: {
            'data-verb': actionName,
            'data-row-index': String(idx + 1),
            'data-key': `do.${verbKey(actionName)}.${idx + 1}`,
          },
          onActivate: (event) => triggerDirectSend(
            target,
            actionEntry.verb,
            `${actionEntry.label} - ${row.label}`,
            groupId,
            event.currentTarget,
            rowActionArgs(actionEntry.verb, row),
          ),
        }));
      }
      return element('div', { class: 'ec-list-row' }, [
        element('span', { class: 'ec-list-label', text: row.label }),
        rowButtons.length > 0 ? element('div', { class: 'ec-list-acts' }, rowButtons) : null,
      ]);
    }));
  }

  function renderGroupAnswer(target, group, rowActions) {
    const gKey = groupKey(target.deviceId, group.id);
    const pending = pendingGroups.get(gKey);
    if (pending) {
      return element('p', { class: 'ec-ans ec-ans-wait', 'data-key': waitingKey(target), text: `${pending.label}: ${waitingText(target, strings)}` });
    }
    const groupAnswer = answers.get(gKey) ?? null;
    if (!groupAnswer) return null;
    const answerKey = `answer.${verbKey(groupAnswer.verbName)}`;
    if (!groupAnswer.outcome.ok) {
      if (groupAnswer.outcome.reason === 'no-reply' || groupAnswer.outcome.reason === 'ask-withdrawn') {
        return element('div', { class: 'ec-ans', 'data-key': answerKey }, [
          element('p', { text: `${groupAnswer.label}: ${outcomeLabel({ outcome: groupAnswer.outcome.reason, status: groupAnswer.outcome.status }, strings)}` }),
        ]);
      }
      const refusal = commandRefusalBlock(
        groupAnswer.outcome,
        strings,
        language,
        host,
        `externalControl.answer.${safeId(target.deviceId)}.${safeId(groupAnswer.verbName)}`,
      );
      refusal?.setAttribute('data-key', answerKey);
      return refusal;
    }
    if (groupAnswer.isList) {
      return renderListAnswer(target, groupAnswer, rowActions, group.id);
    }
    const dataList = groupAnswer.outcome.data ? renderDataObject(groupAnswer.outcome.data) : null;
    return element('div', { class: 'ec-ans', 'data-key': answerKey }, [
      element('p', { text: `${groupAnswer.label}: ${outcomeLabel({ outcome: groupAnswer.outcome.status, status: groupAnswer.outcome.status }, strings)}` }),
      dataList,
      groupAnswer.outcome.truncated ? element('p', { class: 'explanation', text: strings.externalControlTruncated }) : null,
    ]);
  }

  function renderCommandsSection(targets, selected) {
    const heading = selected
      ? `${selected.deviceName || selected.deviceId} - ${strings.externalControlC2}`
      : strings.externalControlC2;
    const children = [];

    if (!selected) {
      const hasReachable = targets.some((t) => t.reachable);
      children.push(element('p', {
        class: 'explanation',
        text: hasReachable ? strings.externalControlPickDevice : strings.externalControlNoReachableDevices,
      }));
    } else if (selected.loadingCommands && !Array.isArray(selected.commands)) {
      children.push(element('p', { class: 'explanation', role: 'status', 'data-key': waitingKey(selected), text: waitingText(selected, strings) }));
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
        const panel = buildPanelModel(selected.commands, {
          strings,
          targetProgramName: targetProgramDisplayName(selected),
          powerCountdownActive: selected.powerCountdownActive,
          askPendingActive: Boolean(selected.askPendingActive),
        });
        if (panel.groups.length === 0 && panel.disallowed.length === 0) {
          children.push(element('p', { class: 'explanation', text: strings.externalControlNoCommands }));
        } else {
          const levels = extractDeviceLevels(selected);
          const groupNodes = panel.groups.map((group) => {
            const titleId = `ec-group-title-${safeId(group.id)}`;
            const formNode = renderInlineForm(selected, group);
            const answerNode = renderGroupAnswer(selected, group, panel.rowActions);
            const underNodes = [formNode, answerNode].filter(Boolean);
            return element('div', {
              class: 'ec-group',
              'data-group': group.id,
              role: 'group',
              'aria-labelledby': titleId,
            }, [
              element('h3', { id: titleId, class: 'ec-group-title', 'data-key': group.id.startsWith('g-') ? group.id : null, text: group.title }),
              element('div', { class: 'ec-acts' }, renderGroupControls(selected, group, levels)),
              element('div', { class: 'ec-under', role: 'status', 'aria-live': 'polite' }, underNodes),
            ]);
          });
          children.push(element('div', { class: 'ec-panel' }, groupNodes));

          if (panel.disallowed.length > 0) {
            const notAllowedGroup = topicGroup({
              id: 'external-control-not-allowed',
              title: fill(strings.externalControlNotAllowedThere, { n: panel.disallowed.length }),
              expanded: notAllowedExpanded,
              onToggle: (next) => { notAllowedExpanded = next; },
              body: [
                element('div', { class: 'ec-acts ec-not-allowed-acts' }, panel.disallowed.map((item) => element('button', {
                  type: 'button',
                  class: 'command uk-btn',
                  disabled: true,
                  'data-verb': item.verb.name,
                  'data-key': `do.${verbKey(item.verb.name)}`,
                  text: item.needsForm ? `${item.label}..` : item.label,
                }))),
              ],
            });
            notAllowedGroup.querySelector('.group-header')?.setAttribute('data-key', 'not-allowed-there');
            children.push(notAllowedGroup);
          }
        }
      }
    }

    const sec = section('external-control-commands', heading, children);
    sec.querySelector('h2')?.setAttribute('data-key', 'c2');
    return sec;
  }

  function renderHistorySection(history) {
    const bodyId = 'external-control-history-body';
    const bodyChildren = [];
    if (!Array.isArray(history) || history.length === 0) {
      bodyChildren.push(element('p', { class: 'explanation', role: 'status', 'data-key': 'c3-empty', text: strings.externalControlC3Empty }));
    } else {
      bodyChildren.push(element('ol', { class: 'external-control-history' }, history.map((entry) => element('li', {
        class: 'external-control-history-item',
        'data-request-id': entry.requestId,
        text: formatHistoryLine(entry, strings, language),
      }))));
    }

    const header = element('button', {
      type: 'button',
      class: 'group-header uk-group-head',
      'aria-expanded': historyExpanded ? 'true' : 'false',
      'aria-controls': bodyId,
    }, [
      element('span', { class: 'group-marker uk-tri', 'aria-hidden': 'true' }),
      element('span', { class: 'group-caption uk-group-title', text: strings.externalControlC3 }),
    ]);
    const body = element('div', { id: bodyId, class: 'group-body uk-group-body', hidden: !historyExpanded }, bodyChildren);
    const historySection = element('section', {
      class: 'account-section topic-group uk-group',
      id: 'external-control-history',
      'aria-labelledby': 'external-control-history-title',
      'data-open': historyExpanded ? '' : null,
    }, [
      element('h2', { class: 'group-heading', id: 'external-control-history-title', 'data-key': 'c3' }, [header]),
      body,
    ]);
    header.addEventListener('click', () => {
      historyExpanded = header.getAttribute('aria-expanded') !== 'true';
      header.setAttribute('aria-expanded', historyExpanded ? 'true' : 'false');
      body.hidden = !historyExpanded;
      if (historyExpanded) historySection.setAttribute('data-open', '');
      else historySection.removeAttribute('data-open');
    });
    return historySection;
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
        // Number and range inputs do not support setSelectionRange in Chromium.
      }
    }
  }

  function refreshActiveCommands() {
    const doc = root.ownerDocument;
    if (doc?.hidden) return;
    const nowMs = Date.now();
    if (nowMs - lastFocusRefreshAt < focusRefreshMinIntervalMs) return;
    const targets = session.state?.targets ?? [];
    const selectedId = session.state?.selectedDeviceId ?? null;
    const selected = targets.find((item) => item.deviceId === selectedId && item.reachable) ?? null;
    if (!selected) return;
    lastFocusRefreshAt = nowMs;
    session.loadCommands(selected.deviceId, { force: true, lang: language });
  }

  const docRef = root.ownerDocument;
  const winRef = docRef?.defaultView ?? null;
  const onFocusOrVisible = () => refreshActiveCommands();
  if (winRef?.addEventListener) winRef.addEventListener('focus', onFocusOrVisible);
  if (docRef?.addEventListener) docRef.addEventListener('visibilitychange', onFocusOrVisible);

  function update() {
    if (isUpdating) return;
    if (hasOpenDialog()) {
      pendingRender = true;
      return;
    }
    isUpdating = true;
    try {
      const marker = focusMarker(root.ownerDocument?.activeElement ?? null);
      let targets = session.state?.targets ?? [];
      let selectedId = session.state?.selectedDeviceId ?? null;
      let selected = targets.find((item) => item.deviceId === selectedId && item.reachable) ?? null;
      if (!selected && typeof session.pickDefaultDevice === 'function' && targets.some((t) => t.reachable)) {
        session.pickDefaultDevice();
        targets = session.state?.targets ?? [];
        selectedId = session.state?.selectedDeviceId ?? null;
        selected = targets.find((item) => item.deviceId === selectedId && item.reachable) ?? null;
      }
      const history = session.state?.history ?? [];

      root.replaceChildren(
        renderDevicesSection(targets, selected),
        renderCommandsSection(targets, selected),
        renderHistorySection(history),
      );
      restoreFocus(marker);
      ensureTargetLoaded(selected);
    } finally {
      isUpdating = false;
    }
  }

  function dispose() {
    if (winRef?.removeEventListener) winRef.removeEventListener('focus', onFocusOrVisible);
    if (docRef?.removeEventListener) docRef.removeEventListener('visibilitychange', onFocusOrVisible);
  }

  update();
  return Object.freeze({ root, update, hasOpenDialog, dispose });
}
