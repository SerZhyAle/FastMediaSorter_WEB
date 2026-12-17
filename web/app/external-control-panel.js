// Pure controller-panel logic for REMOTE-CONTROL 0.24 (README rules 7, 14, 30; WINDOW.md C1-C3).
// Zero DOM dependencies: shared by external-control-view.js and remote-control-session.js.

export const GROUP_ORDER = Object.freeze([
  'g-sound',
  'g-screen',
  'g-power',
  'g-find',
  'program',
  'g-broadcasts',
  'g-shares',
  'g-schedule',
  'g-terminal',
]);

export const OMITTED_VERBS = new Set([
  'commands',
  'version',
  'status',
  'exchange status',
  'device status',
  'device volume-get',
  'device brightness-get',
]);

export const LOCAL_ONLY_ARGS = new Set([
  'json',
  'result',
  'developer',
  'output-file',
  'result-file',
]);

export const ROW_ACTION_VERBS = new Set([
  'broadcast stop',
  'share remove',
  'schedule run',
  'schedule remove',
]);

export const LIST_VERB_ACTIONS = Object.freeze({
  'broadcast list': Object.freeze(['broadcast stop']),
  'share list': Object.freeze(['share remove']),
  'schedule list': Object.freeze(['schedule run', 'schedule remove']),
});

const SPECIAL_NO_FORM_VERBS = new Set([
  'device media-control',
  'device volume-set',
  'device brightness-set',
  'device flashlight',
  'device dnd-set',
  'device ask-cancel',
  ...ROW_ACTION_VERBS,
]);

const FORCE_FORM_VERBS = new Set([
  'device keep-awake',
  'device notify',
  'device ask',
  'share add',
  'schedule add',
  'device exec',
]);

const GROUP_HEADING_KEYS = Object.freeze({
  'g-sound': 'externalControlGroupSound',
  'g-screen': 'externalControlGroupScreen',
  'g-power': 'externalControlGroupPower',
  'g-find': 'externalControlGroupFind',
  'g-broadcasts': 'externalControlGroupBroadcasts',
  'g-shares': 'externalControlGroupShares',
  'g-schedule': 'externalControlGroupSchedule',
  'g-terminal': 'externalControlGroupTerminal',
});

const STANDARD_VERB_GROUPS = Object.freeze({
  'device media-control': 'g-sound',
  'device volume-set': 'g-sound',
  'device brightness-set': 'g-screen',
  'device screen-off': 'g-screen',
  'device keep-awake': 'g-screen',
  'device flashlight': 'g-screen',
  'device power-cancel': 'g-power',
  'device lock': 'g-power',
  'device sleep': 'g-power',
  'device hibernate': 'g-power',
  'device restart': 'g-power',
  'device shutdown': 'g-power',
  'device ring': 'g-find',
  'device notify': 'g-find',
  'device ask': 'g-find',
  'device ask-cancel': 'g-find',
  'device screenshot': 'g-find',
  'device dnd-set': 'g-find',
  show: 'program',
  quit: 'program',
  'resource list': 'program',
  'broadcast list': 'g-broadcasts',
  'broadcast stop': 'g-broadcasts',
  'share list': 'g-shares',
  'share add': 'g-shares',
  'share remove': 'g-shares',
  'schedule list': 'g-schedule',
  'schedule history': 'g-schedule',
  'schedule add': 'g-schedule',
  'schedule run': 'g-schedule',
  'schedule remove': 'g-schedule',
  'device exec': 'g-terminal',
});

const STANDARD_VERB_CAPTION_KEYS = Object.freeze({
  'device volume-set': 'externalControlVerbVolume',
  'device brightness-set': 'externalControlVerbBrightness',
  'device screen-off': 'externalControlVerbScreenOff',
  'device keep-awake': 'externalControlVerbKeepAwake',
  'device flashlight': 'externalControlVerbFlashlight',
  'device power-cancel': 'externalControlVerbPowerCancel',
  'device lock': 'externalControlVerbLock',
  'device sleep': 'externalControlVerbSleep',
  'device hibernate': 'externalControlVerbHibernate',
  'device restart': 'externalControlVerbRestart',
  'device shutdown': 'externalControlVerbShutdown',
  'device ring': 'externalControlVerbRing',
  'device notify': 'externalControlVerbNotify',
  'device ask': 'externalControlVerbAsk',
  'device ask-cancel': 'externalControlVerbAskCancel',
  'device screenshot': 'externalControlVerbScreenshot',
  'device dnd-set': 'externalControlVerbDndSet',
  show: 'externalControlVerbShow',
  quit: 'externalControlVerbQuit',
  'broadcast list': 'externalControlVerbListShow',
  'share list': 'externalControlVerbListShow',
  'schedule list': 'externalControlVerbListShow',
  'broadcast stop': 'externalControlVerbBroadcastStop',
  'share add': 'externalControlVerbShareAdd',
  'share remove': 'externalControlVerbShareRemove',
  'schedule history': 'externalControlVerbScheduleHistory',
  'schedule add': 'externalControlVerbScheduleAdd',
  'schedule run': 'externalControlVerbScheduleRun',
  'schedule remove': 'externalControlVerbScheduleRemove',
  'resource list': 'externalControlVerbResourceList',
  'device exec': 'externalControlVerbExec',
});

const STANDARD_FIELD_KEYS = Object.freeze({
  title: 'externalControlFieldTitle',
  text: 'externalControlFieldText',
  minutes: 'externalControlFieldMinutes',
  seconds: 'externalControlFieldSeconds',
  'delay-seconds': 'externalControlFieldDelaySeconds',
  folder: 'externalControlFieldFolder',
  for: 'externalControlFieldFor',
  command: 'externalControlFieldCommand',
  question: 'externalControlFieldQuestion',
  options: 'externalControlFieldOptions',
  'timeout-seconds': 'externalControlFieldTimeoutSeconds',
});

const CONTROLLER_CONFIRM_CLASS_KEYS = Object.freeze({
  'writes-user-data': 'externalControlClassWrites',
  'leaves-machine': 'externalControlSendClassLeaves',
  'device-power': 'externalControlSendClassDevicePower',
  'runs-code': 'externalControlSendClassRunsCode',
});

function fillTemplate(text, values = {}) {
  return String(text ?? '').replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));
}

function humanizeToken(raw) {
  const cleaned = String(raw ?? '').replace(/^--+/, '').replace(/[-_]+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

export function targetProgramDisplayName(target) {
  if (!target) return '';
  return typeof target.program === 'string' ? target.program : (target.program?.name ?? '');
}

export function isTargetReachable(target) {
  return Boolean(target && target.presence === 'online' && !target.state);
}

export function sortTargets(targets) {
  if (!Array.isArray(targets)) return [];
  const reachable = [];
  const unreachable = [];
  for (const target of targets) {
    if (isTargetReachable(target)) reachable.push(target);
    else unreachable.push(target);
  }
  return [...reachable, ...unreachable];
}

export function filterVisibleArgs(verb) {
  const verbName = typeof verb === 'string' ? verb : (verb?.name ?? '');
  const args = Array.isArray(verb?.args) ? verb.args : [];
  return args.filter((arg) => {
    if (!arg || typeof arg.name !== 'string' || !arg.name.trim()) return false;
    const normalized = arg.name.trim().replace(/^--+/, '');
    if (verbName === 'device ask' && normalized === 'question-id') return false;
    return !LOCAL_ONLY_ARGS.has(normalized);
  });
}

export function argLabel(arg, strings) {
  const rawTitle = typeof arg?.title === 'string' ? arg.title.trim().replace(/^--+/, '') : '';
  if (rawTitle) return rawTitle;
  const rawName = typeof arg?.name === 'string' ? arg.name.trim().replace(/^--+/, '') : '';
  const fieldKey = STANDARD_FIELD_KEYS[rawName];
  if (fieldKey && strings?.[fieldKey]) return strings[fieldKey];
  return humanizeToken(rawName);
}

export function splitVerbArgs(verb) {
  const visible = filterVisibleArgs(verb);
  const name = typeof verb === 'string' ? verb : (verb?.name ?? '');
  if (name === 'device keep-awake') {
    const primary = visible.filter((arg) => arg.name === 'minutes' || arg.required === true);
    const primaryNames = new Set(primary.map((arg) => arg.name));
    const optional = visible.filter((arg) => !primaryNames.has(arg.name));
    return { primary, optional };
  }
  const hasExplicitRequired = visible.some((arg) => arg.required === true);
  if (!hasExplicitRequired && name === 'device notify') {
    const primaryNames = new Set(['title', 'text']);
    const primary = visible.filter((arg) => primaryNames.has(arg.name));
    const optional = visible.filter((arg) => !primaryNames.has(arg.name));
    if (primary.length > 0) return { primary, optional };
  }
  if (!hasExplicitRequired && name === 'device ask') {
    const primaryNames = new Set(['question', 'options']);
    const primary = visible.filter((arg) => primaryNames.has(arg.name));
    const optional = visible.filter((arg) => !primaryNames.has(arg.name));
    if (primary.length > 0) return { primary, optional };
  }
  if (!hasExplicitRequired && FORCE_FORM_VERBS.has(name)) {
    return { primary: visible, optional: [] };
  }
  return {
    primary: visible.filter((arg) => arg.required === true),
    optional: visible.filter((arg) => arg.required !== true),
  };
}

export function verbNeedsForm(verb) {
  const name = typeof verb === 'string' ? verb : (verb?.name ?? '');
  if (SPECIAL_NO_FORM_VERBS.has(name)) return false;
  const visible = filterVisibleArgs(verb);
  if (visible.length === 0) return false;
  if (FORCE_FORM_VERBS.has(name)) return true;
  return visible.some((arg) => arg.required === true);
}

export function firstSentenceOneLine(text) {
  const collapsed = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const match = collapsed.match(/^(.+?[.!?])(?:\s|$)/);
  let sentence = match ? match[1] : collapsed;
  if (sentence.endsWith('.') && !sentence.endsWith('..')) {
    sentence = sentence.slice(0, -1).trim();
  }
  if (sentence.length > 80) {
    return `${sentence.slice(0, 78).trimEnd()}..`;
  }
  return sentence;
}

export function sanitizeControllerSelfName(caption, targetProgramName = '') {
  const text = String(caption ?? '').trim();
  if (!text) return '';
  const replacement = targetProgramName ? String(targetProgramName).trim() : '';
  return text
    .replace(/\bFastMediaSorter\s+for\s+Web\b/gi, replacement)
    .replace(/\bFastMediaSorter_WEB\b/gi, replacement)
    .replace(/\bFMS_Web\b/gi, replacement)
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function verbCaptionInfo(verb, strings, { targetProgramName = '' } = {}) {
  const name = typeof verb === 'string' ? verb : (verb?.name ?? '');
  if (name === 'device media-control') {
    const label = [
      strings?.externalControlVerbMediaPrevious ?? 'Previous',
      strings?.externalControlVerbMediaPause ?? 'Pause',
      strings?.externalControlVerbMediaNext ?? 'Next',
      strings?.externalControlVerbMediaStop ?? 'Stop',
    ].join(', ');
    return { label, isFallback: false };
  }
  const stdKey = STANDARD_VERB_CAPTION_KEYS[name];
  if (stdKey && strings?.[stdKey]) {
    return { label: strings[stdKey], isFallback: false };
  }
  const remoteTitle = typeof verb === 'object' ? verb?.remote?.title : '';
  if (typeof remoteTitle === 'string' && remoteTitle.trim()) {
    const cleaned = sanitizeControllerSelfName(remoteTitle, targetProgramName);
    if (cleaned) return { label: cleaned, isFallback: false };
  }
  const summary = typeof verb === 'object' ? verb?.summary : '';
  if (typeof summary === 'string' && summary.trim()) {
    const line = sanitizeControllerSelfName(firstSentenceOneLine(summary), targetProgramName);
    if (line) return { label: line, isFallback: true };
  }
  return { label: humanizeToken(name) || name, isFallback: true };
}

export function verbCaption(verb, strings, options = {}) {
  return verbCaptionInfo(verb, strings, options).label;
}

export function groupOfVerb(verb) {
  const name = typeof verb === 'string' ? verb : (verb?.name ?? '');
  return STANDARD_VERB_GROUPS[name] ?? 'program';
}

export function groupTitle(groupId, strings, targetProgramName = '') {
  if (groupId === 'program') {
    return sanitizeControllerSelfName(targetProgramName, '') || targetProgramName || '';
  }
  const key = GROUP_HEADING_KEYS[groupId];
  return (key && strings?.[key]) || groupId;
}

export function buildPanelModel(commands, {
  strings,
  targetProgramName = '',
  powerCountdownActive = false,
  askPendingActive = false,
} = {}) {
  const list = Array.isArray(commands) ? commands : [];
  const buckets = new Map(GROUP_ORDER.map((id) => [id, []]));
  const disallowed = [];
  const rowActions = new Map();

  for (const verb of list) {
    if (!verb || typeof verb.name !== 'string') continue;
    const name = verb.name;
    if (OMITTED_VERBS.has(name)) continue;
    if (name === 'device power-cancel' && !powerCountdownActive) continue;
    if (name === 'device ask-cancel' && !askPendingActive) continue;

    const info = verbCaptionInfo(verb, strings, { targetProgramName });
    const needsForm = verbNeedsForm(verb);
    if (verb.remote?.access === 'no-access') {
      disallowed.push({ verb, label: info.label, needsForm });
      continue;
    }

    if (ROW_ACTION_VERBS.has(name)) {
      rowActions.set(name, { verb, label: info.label, isListAction: true });
      continue;
    }

    const groupId = groupOfVerb(verb);
    const entry = {
      verb,
      label: info.label,
      isFallback: info.isFallback,
      needsForm,
    };
    const bucket = buckets.get(groupId);
    if (name === 'device power-cancel') bucket.unshift(entry);
    else bucket.push(entry);
  }

  const programBucket = buckets.get('program');
  if (programBucket.length > 1) {
    const primaryItems = programBucket.filter((item) => !item.isFallback);
    const fallbackItems = programBucket.filter((item) => item.isFallback);
    buckets.set('program', [...primaryItems, ...fallbackItems]);
  }

  const groups = [];
  for (const id of GROUP_ORDER) {
    const items = buckets.get(id);
    if (!items || items.length === 0) continue;
    groups.push({
      id,
      title: groupTitle(id, strings, targetProgramName),
      items,
    });
  }

  return Object.freeze({ groups, disallowed, rowActions });
}

function firstFiniteNumber(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

export function extractDeviceLevels(target) {
  const vol = target?.volumeData ?? {};
  const dev = target?.deviceStatusData ?? {};
  const volume = firstFiniteNumber(vol.level, vol.volume, vol.masterVolume, dev.volume, dev.masterVolume);
  const muted = typeof vol.muted === 'boolean' ? vol.muted : (typeof dev.muted === 'boolean' ? dev.muted : null);
  const brightness = firstFiniteNumber(dev.brightness, dev.brightnessLevel);
  const flashlight = typeof dev.flashlight === 'boolean' ? dev.flashlight : null;
  const dnd = typeof dev.dnd === 'boolean' ? dev.dnd : (typeof dev.doNotDisturb === 'boolean' ? dev.doNotDisturb : null);
  return Object.freeze({ volume, muted, brightness, flashlight, dnd });
}

// REMOTE-CONTROL 0.23 rule 29 / WINDOW.md 0.23 C1: `server` is "<host>:<port>", and the
// state line names only the host - the text before the port, without IPv6 brackets.
export function exchangeServerHost(server) {
  if (typeof server !== 'string') return '';
  const value = server.trim();
  if (!value) return '';
  const bracket = value.match(/^\[([^\]]+)\]/);
  if (bracket) return bracket[1];
  const lastColon = value.lastIndexOf(':');
  if (lastColon > 0 && value.indexOf(':') === lastColon && /^\d+$/.test(value.slice(lastColon + 1))) {
    return value.slice(0, lastColon);
  }
  return value;
}

export function formatDeviceStateLine(target, strings) {
  if (!target) return '';
  const statusData = target.statusData && typeof target.statusData === 'object' ? target.statusData : null;
  const exData = target.exchangeStatusData && typeof target.exchangeStatusData === 'object' ? target.exchangeStatusData : null;
  const devData = target.deviceStatusData && typeof target.deviceStatusData === 'object' ? target.deviceStatusData : null;
  if (!statusData && !exData && !devData) return '';

  const parts = [];
  const handled = new Set(['cliVersion']);

  if (statusData) {
    if (statusData.listening === true || statusData.ready === true) {
      parts.push(strings.externalControlStateRunning);
      handled.add('listening');
      handled.add('ready');
    }
    for (const [k, v] of Object.entries(statusData)) {
      if (handled.has(k) || v === undefined || v === null || v === '') continue;
      parts.push(typeof v === 'object' ? `${k}: ${JSON.stringify(v)}` : `${k}: ${String(v)}`);
    }
  }

  if (exData) {
    // REMOTE-CONTROL 0.23 / WINDOW.md 0.23 C1: the exchange server is named only while
    // `connected` is true, through `connected-to` with the host alone; a `connected`
    // the answer does not carry leaves the exchange server out of the line entirely.
    const server = typeof exData.server === 'string' ? exData.server : '';
    if (exData.connected === true) {
      const host = exchangeServerHost(server);
      if (host) {
        const text = fillTemplate(strings.externalControlStateConnectedTo, { server: host });
        // A line that begins with `connected-to` writes its first letter as a capital (C1).
        parts.push(parts.length === 0 ? text.charAt(0).toUpperCase() + text.slice(1) : text);
      } else {
        parts.push(strings.externalControlStateConnected);
      }
    } else if (exData.connected === false) {
      parts.push(strings.externalControlStateDisconnected);
    }
  }

  if (devData) {
    const battery = firstFiniteNumber(devData.battery, devData.batteryPercent);
    if (battery !== null) {
      let batText = fillTemplate(strings.externalControlStateBattery, { n: Math.round(battery) });
      if (devData.charging === true) batText += ` (${strings.externalControlStateCharging})`;
      parts.push(batText);
    }
    if (typeof devData.screenOn === 'boolean') {
      parts.push(devData.screenOn ? strings.externalControlStateScreenOn : strings.externalControlStateScreenOff);
    }
    const vol = firstFiniteNumber(devData.volume, devData.masterVolume);
    if (vol !== null) {
      parts.push(fillTemplate(strings.externalControlStateVolume, { n: Math.round(vol) }));
    }
    if (devData.muted === true) {
      parts.push(strings.externalControlStateMuted);
    }
    const brightness = firstFiniteNumber(devData.brightness, devData.brightnessLevel);
    if (brightness !== null) {
      parts.push(fillTemplate(strings.externalControlStateBrightness, { n: Math.round(brightness) }));
    }
  }

  return parts.filter(Boolean).join(', ');
}

export function extractListRows(data) {
  if (!data || typeof data !== 'object') return [];
  let rawItems = null;
  if (Array.isArray(data)) {
    rawItems = data;
  } else {
    for (const key of ['broadcasts', 'shares', 'schedules', 'resources', 'items', 'list']) {
      if (Array.isArray(data[key])) {
        rawItems = data[key];
        break;
      }
    }
    if (!rawItems) {
      for (const value of Object.values(data)) {
        if (Array.isArray(value)) {
          rawItems = value;
          break;
        }
      }
    }
  }
  if (!rawItems) return [];

  return rawItems.map((item, idx) => {
    if (typeof item === 'string' || typeof item === 'number') {
      const text = String(item);
      return { id: text, label: text, raw: item };
    }
    if (item && typeof item === 'object') {
      const id = item.id ?? item.name ?? item.folder ?? item.scheduleId ?? item.broadcastId ?? String(idx + 1);
      const label = item.title ?? item.name ?? item.folder ?? item.label ?? item.description ?? String(id);
      return { id: String(id), label: String(label), raw: item };
    }
    return { id: String(idx + 1), label: String(item ?? ''), raw: item };
  });
}

export function rowActionArgs(actionVerb, row) {
  const args = Array.isArray(actionVerb?.args) ? actionVerb.args : [];
  const preferredNames = ['id', 'name', 'broadcastId', 'shareId', 'scheduleId', 'folder'];
  for (const preferred of preferredNames) {
    if (args.some((arg) => arg?.name === preferred)) {
      return { [preferred]: row.id };
    }
  }
  const firstRequired = args.find((arg) => arg?.required && arg.name);
  if (firstRequired) return { [firstRequired.name]: row.id };
  const firstAny = args.find((arg) => arg?.name);
  if (firstAny) return { [firstAny.name]: row.id };
  return { id: row.id };
}

export function confirmTitle(actionLabel, deviceName, strings) {
  if (strings?.externalControlSendTitleNamed) {
    return fillTemplate(strings.externalControlSendTitleNamed, {
      action: actionLabel,
      deviceName,
    });
  }
  return strings?.externalControlSendTitle ?? `${actionLabel}: ${deviceName}?`;
}

export function confirmClassLabel(risk, strings) {
  const key = CONTROLLER_CONFIRM_CLASS_KEYS[risk];
  return (key && strings?.[key]) || strings?.externalControlClassSafe || '';
}
