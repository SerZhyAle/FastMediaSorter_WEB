import { choiceGroup, commandButton, element, markUnavailable } from './components.js';
import { fill, formatTime, section } from './account-parts.js';
import { qrPicture } from './qr-svg.js';
import { openQrScannerDialog } from './qr-scanner-dialog.js';
import { getQrStrings } from '../app/qr-strings.js';
import { sourceModes, sources } from '../data/broadcast/encoders.js';
import { fileHandlingSupport } from '../data/browser-facts.js';
import { saveBytes } from '../data/file-download.js';
import { log } from '../data/log.js';

// The broadcast sections of "My broadcasts" (feature matrix rows 24-26, 152-153): broadcasting from this
// browser, prepared links, opening a broadcast by link, file or code picture, and casting to the account's own
// devices. DOM only: every operation is a method of app/broadcast-producer.js, broadcast-prepare.js,
// broadcast-import.js or broadcast-cast.js. Typed values live in the view's form state, so a rebuild never loses
// them; a link password is copied, never shown (DEVICE-EXCHANGE security floor).

const modeKeys = Object.freeze({ AUDIO_ONLY: 'broadcasterModeAudio', VIDEO_AUDIO: 'broadcasterModeVideoAudio', VIDEO_ONLY: 'broadcasterModeVideo' });
const sourceKeys = Object.freeze({ mic: 'broadcasterSourceMic', camera: 'broadcasterSourceCamera', screen: 'broadcasterSourceScreen', file: 'broadcasterSourceFile' });
const passwordChoices = Object.freeze(['generated', 'own', 'none']);
const choiceKeys = Object.freeze({ generated: 'broadcasterPasswordGenerated', own: 'broadcasterPasswordOwn', none: 'broadcasterPasswordNone' });
const castLines = Object.freeze({
  pending: 'broadcasterCastPending',
  accepted: 'broadcasterCastAccepted',
  declined: 'broadcasterCastDeclined',
  timeout: 'broadcasterCastTimeout',
  unavailable: 'broadcasterCastUnavailable',
  unsupported: 'broadcasterCastUnsupported',
  stopped: 'broadcasterCastStopped',
});
const sending = new Set(['announcing', 'uploading', 'on-server', 'stopping']);
const defaultDays = 7;
const maxDays = 30;
const maxTitle = 128;
const maxOwnPassword = 64;

// One string per reason id of the four app modules; an id this page has no words for is the server's own.
export function reasonText(strings, reason) {
  const id = String(reason ?? 'unknown');
  const key = `broadcasterReason${id.split('-').map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join('')}`;
  return typeof strings[key] === 'string' ? strings[key] : fill(strings.broadcasterReasonServer, { reason: id });
}

export function createBroadcasterState() {
  return {
    live: { source: 'mic', mode: 'AUDIO_ONLY', title: '', choice: 'generated', own: '' },
    change: { choice: 'generated', own: '' },
    prep: { source: 'camera', mode: 'VIDEO_AUDIO', title: '', days: String(defaultDays), choice: 'generated', own: '' },
    importText: '',
    file: null,
    availability: null,
    availabilityFor: null,
    scan: null,
    activeScanner: null,
    handOff: null,
    handOffPending: null,
    notices: {},
  };
}

async function copyText(text) {
  try {
    if (typeof globalThis.navigator?.clipboard?.writeText !== 'function') return false;
    await globalThis.navigator.clipboard.writeText(text);
    return true;
  } catch (error) {
    log.info(`clipboard write refused (${error && error.name})`);
    return false;
  }
}

function canShare() {
  return typeof globalThis.navigator?.share === 'function';
}

async function shareText({ title, text }) {
  try {
    await globalThis.navigator.share({ title, text });
    return { ok: true };
  } catch (error) {
    if (error && error.name === 'AbortError') return { ok: false, cancelled: true };
    log.info(`web share refused (${error && error.name})`);
    return { ok: false };
  }
}

function timeText(value, language) {
  const iso = typeof value === 'number' && Number.isFinite(value) ? new Date(value).toISOString() : value;
  return formatTime(iso, language);
}

function notify(view, key, text) {
  view.state.notices[key] = text || null;
  view.update();
}

function noticeLine(view, key) {
  const text = view.state.notices[key];
  return text ? element('p', { class: 'explanation broadcaster-notice', role: 'status', text }) : null;
}

function row(commands) {
  return element('div', { class: 'command-row' }, commands);
}

function preventSubmit(event) {
  event.preventDefault();
}

function fieldBlock({ id, label, hint, control }) {
  const hintId = hint ? `${id}-hint` : null;
  if (hintId) control.setAttribute('aria-describedby', hintId);
  return element('div', { class: 'local-field account-field' }, [
    element('label', { for: id, text: label }),
    control,
    hint ? element('p', { class: 'explanation', id: hintId, text: hint }) : null,
  ]);
}

function textInput({ id, label, hint, value, type = 'text', maxlength, attributes = {}, onInput }) {
  const input = element('input', { id, type, class: 'text-field', autocomplete: 'off', maxlength, ...attributes });
  input.value = value ?? '';
  input.addEventListener('input', () => onInput(input.value));
  return fieldBlock({ id, label, hint, control: input });
}

function selectInput({ id, label, options, value, onPick }) {
  const select = element('select', { id, class: 'text-field' }, options.map((option) => element('option', { value: option.value, text: option.label })));
  select.value = value;
  select.addEventListener('change', () => onPick(select.value));
  return fieldBlock({ id, label, control: select });
}

function fileInput({ id, label, accept, capture, onPick }) {
  const input = element('input', { id, type: 'file', class: 'file-field', accept, capture });
  input.addEventListener('change', () => {
    const picked = input.files?.[0] ?? null;
    input.value = '';
    if (picked) onPick(picked);
  });
  return fieldBlock({ id, label, control: input });
}

function sourceOptions(strings) {
  return sources.map((source) => ({ value: source, label: strings[sourceKeys[source]] }));
}

function modeOptions(source, strings) {
  return (sourceModes[source] ?? []).map((mode) => ({ value: mode, label: strings[modeKeys[mode]] }));
}

function pickSource(form, source) {
  form.source = source;
  const modes = sourceModes[source] ?? [];
  if (!modes.includes(form.mode)) form.mode = modes[0] ?? form.mode;
}

function sourceAndMode({ prefix, strings, form, view }) {
  return [
    selectInput({ id: `${prefix}-source`, label: strings.broadcasterSource, options: sourceOptions(strings), value: form.source, onPick: (value) => { pickSource(form, value); view.update(); } }),
    selectInput({ id: `${prefix}-mode`, label: strings.broadcasterMode, options: modeOptions(form.source, strings), value: form.mode, onPick: (value) => { form.mode = value; view.update(); } }),
  ];
}

function passwordChoice({ id, strings, form, view }) {
  return [
    choiceGroup({
      id,
      legend: strings.broadcasterPassword,
      options: passwordChoices.map((value) => ({ value, label: strings[choiceKeys[value]] })),
      value: form.choice,
      onChange: (value) => { form.choice = value; view.update(); },
    }),
    form.choice === 'own'
      ? textInput({ id: `${id}-own`, label: strings.broadcasterOwnPassword, hint: strings.broadcasterOwnPasswordHint, type: 'password', value: form.own, maxlength: maxOwnPassword, onInput: (value) => { form.own = value; } })
      : null,
  ];
}

// Copy the link, Copy the password, Save the file and Share for one broadcast. `resolve` gives
// { ok, link, password, fileName, fileType, fileBytes } or { ok: false, reason }.
function handOutRow({ prefix, strings, view, notice, title, hasPassword, resolve }) {
  const act = (work) => async () => {
    const handed = await resolve();
    if (!handed?.ok) {
      notify(view, notice, fill(strings.broadcasterNotDone, { reason: reasonText(strings, handed?.reason) }));
      return;
    }
    notify(view, notice, await work(handed));
  };
  const copyPassword = commandButton({
    id: `${prefix}.copyPassword`,
    label: strings.broadcasterCopyPassword,
    onActivate: act(async (handed) => ((await copyText(handed.password ?? '')) ? strings.broadcasterPasswordCopied : strings.broadcasterCopyFailed)),
  });
  const share = commandButton({
    id: `${prefix}.share`,
    label: strings.broadcasterShare,
    onActivate: act(async (handed) => {
      const shared = await shareText({ title, text: handed.link });
      return shared.ok || shared.cancelled ? null : strings.broadcasterShareFailed;
    }),
  });
  const commands = row([
    commandButton({
      id: `${prefix}.copyLink`,
      label: strings.broadcasterCopyLink,
      rank: 'primary',
      onActivate: act(async (handed) => ((await copyText(handed.link)) ? strings.broadcasterLinkCopied : strings.broadcasterCopyFailed)),
    }),
    copyPassword,
    commandButton({
      id: `${prefix}.saveFile`,
      label: strings.broadcasterSaveFile,
      onActivate: act(async (handed) => {
        saveBytes(handed.fileName, handed.fileBytes, handed.fileType);
        return fill(strings.broadcasterSaved, { name: handed.fileName });
      }),
    }),
    share,
    commandButton({
      id: `${prefix}.showCode`,
      label: view.state.code?.prefix === prefix ? strings.broadcasterHideCode : strings.broadcasterShowCode,
      attributes: { 'aria-pressed': view.state.code?.prefix === prefix ? 'true' : 'false' },
      onActivate: async () => {
        if (view.state.code?.prefix === prefix) {
          view.state.code = null;
          view.update();
          return;
        }
        const handed = await resolve();
        if (!handed?.ok) {
          notify(view, notice, fill(strings.broadcasterNotDone, { reason: reasonText(strings, handed?.reason) }));
          return;
        }
        view.state.code = { prefix, text: handed.barcode };
        view.update();
      },
    }),
  ]);
  // The support-floor rule: a control this browser cannot run stays visible, disabled, with one line why.
  if (!hasPassword) markUnavailable(copyPassword, strings.broadcasterNoPassword);
  if (!canShare()) markUnavailable(share, strings.broadcasterNoShare);
  if (view.state.code?.prefix !== prefix) return commands;
  // The FMSBCAST1 barcode of LIVE-BROADCAST 11.4, for a phone camera to read.
  const picture = qrPicture(view.state.code.text, fill(strings.broadcasterCodeLabel, { title }), 'account-qr')
    ?? element('p', { text: strings.accountShareQrTooLong });
  return element('div', { class: 'broadcaster-handout' }, [commands, picture]);
}

function requestHandOff(producer, view) {
  const broadcastId = producer.state.broadcastId;
  if (view.state.handOffPending === broadcastId) return;
  view.state.handOffPending = broadcastId;
  const settle = (handed) => {
    view.state.handOffPending = null;
    if (producer.state.broadcastId !== broadcastId) return;
    view.state.handOff = { broadcastId, handed };
    view.update();
  };
  Promise.resolve(producer.handOff({ number: 1 })).then(settle, (error) => {
    log.warn(`broadcast hand-out not made (${error && error.name})`);
    settle(null);
  });
}

function liveHandOff({ producer, strings, view }) {
  const cached = view.state.handOff;
  if (!cached || cached.broadcastId !== producer.state.broadcastId) {
    requestHandOff(producer, view);
    return null;
  }
  const handed = cached.handed;
  if (!handed) return null;
  const link = element('input', { id: 'broadcaster-link', type: 'text', class: 'text-field', dir: 'ltr', readonly: true });
  link.value = handed.link;
  return element('div', { class: 'broadcaster-handoff', role: 'group', 'aria-labelledby': 'broadcaster-handoff-title' }, [
    element('h3', { class: 'broadcast-name', id: 'broadcaster-handoff-title', text: strings.broadcasterHandOff }),
    fieldBlock({ id: 'broadcaster-link', label: strings.broadcasterLink, control: link }),
    handOutRow({
      prefix: 'broadcaster.live',
      strings,
      view,
      notice: 'live',
      title: strings.broadcasterLiveTitle,
      hasPassword: producer.linkPassword() !== null,
      resolve: async () => ({ ok: true, link: handed.link, barcode: handed.barcode, password: producer.linkPassword(), fileName: handed.file.name, fileType: handed.file.type, fileBytes: handed.file.bytes }),
    }),
  ]);
}

function changePasswordForm({ producer, strings, view }) {
  const form = view.state.change;
  const apply = commandButton({
    id: 'broadcaster.applyPassword',
    label: strings.broadcasterApply,
    onActivate: async () => {
      const ownPassword = form.choice === 'own' ? form.own : '';
      form.own = '';
      const result = await producer.changePassword({ choice: form.choice, ownPassword });
      if (result?.ok) view.state.handOff = null;
      notify(view, 'live', result?.ok ? strings.broadcasterPasswordChanged : fill(strings.broadcasterChangeFailed, { reason: reasonText(strings, result?.reason) }));
    },
  });
  return element('form', { class: 'account-form', id: 'broadcaster-change-form', novalidate: true, 'aria-labelledby': 'broadcaster-change-title', onsubmit: preventSubmit }, [
    element('h3', { class: 'broadcast-name', id: 'broadcaster-change-title', text: strings.broadcasterChangePassword }),
    ...passwordChoice({ id: 'broadcaster-new-password', strings, form, view }),
    row([apply]),
  ]);
}

async function startLive({ producer, strings, view }) {
  const form = view.state.live;
  if (form.source === 'file' && !view.state.file) {
    notify(view, 'live', strings.broadcasterChooseFile);
    return;
  }
  const ownPassword = form.choice === 'own' ? form.own : '';
  form.own = '';
  view.state.notices.live = null;
  view.state.handOff = null;
  await producer.start({
    source: form.source,
    mode: form.mode,
    file: form.source === 'file' ? view.state.file : null,
    title: form.title.trim(),
    passwordChoice: form.choice,
    ownPassword,
  });
  view.update();
}

function startForm({ producer, strings, view }) {
  const form = view.state.live;
  const known = view.state.availability;
  const reason = known ? (known.sources?.[form.source]?.modes?.[form.mode]?.reason ?? known.reason ?? null) : null;
  const start = commandButton({ id: 'broadcaster.start', label: strings.broadcasterStart, rank: 'primary', onActivate: () => startLive({ producer, strings, view }) });
  const commands = row([start]);
  if (reason) markUnavailable(start, reasonText(strings, reason));
  const isFile = form.source === 'file';
  return element('form', { class: 'account-form', id: 'broadcaster-start-form', novalidate: true, onsubmit: preventSubmit }, [
    ...sourceAndMode({ prefix: 'broadcaster', strings, form, view }),
    isFile ? fileInput({ id: 'broadcaster-file', label: strings.broadcasterFile, accept: 'audio/*,video/*', onPick: (picked) => { view.state.file = picked; view.update(); } }) : null,
    isFile && view.state.file ? element('p', { class: 'explanation', text: fill(strings.broadcasterFileChosen, { name: view.state.file.name }) }) : null,
    textInput({ id: 'broadcaster-title', label: strings.broadcasterTitleField, hint: strings.broadcasterTitleHint, value: form.title, maxlength: maxTitle, onInput: (value) => { form.title = value; } }),
    ...passwordChoice({ id: 'broadcaster-password', strings, form, view }),
    known ? null : element('p', { class: 'explanation', role: 'status', text: strings.broadcasterChecking }),
    producer.state.phase === 'failed'
      ? element('p', { class: 'broadcast-state', role: 'alert', text: fill(strings.broadcasterFailed, { reason: reasonText(strings, producer.state.failure) }) })
      : null,
    commands,
  ]);
}

// "Broadcast from this browser" (rows 26 and 153): the start form, then the DU status line, Stop, the hand-out
// and Change password while the broadcast runs.
export function liveSection({ producer, strings, view }) {
  const state = producer.state;
  const children = [];
  if (sending.has(state.phase)) {
    const lineKey = state.phase === 'stopping' ? 'broadcasterStopping' : (state.phase === 'on-server' ? 'broadcasterOnServer' : 'broadcasterAnnouncing');
    children.push(element('p', { class: 'broadcast-state', role: 'status', text: fill(strings[lineKey], { server: state.serverName }) }));
    children.push(row([commandButton({ id: 'broadcaster.stop', label: strings.broadcasterStop, rank: 'primary', onActivate: () => producer.stop() })]));
    if (state.phase === 'on-server') {
      children.push(liveHandOff({ producer, strings, view }));
      children.push(changePasswordForm({ producer, strings, view }));
    }
  } else {
    children.push(startForm({ producer, strings, view }));
  }
  children.push(noticeLine(view, 'live'));
  return section('broadcaster-live', strings.broadcasterLiveTitle, children);
}

function preparedItem({ item, index, prepared, producer, strings, language, view }) {
  const prefix = `broadcaster.prepared.${item.broadcastId}`;
  const headingId = `broadcaster-prepared-${item.broadcastId}-name`;
  const name = item.title || strings[modeKeys[item.mode]] || strings.broadcasterUntitled;
  const handOut = handOutRow({
    prefix,
    strings,
    view,
    notice: 'prepared',
    title: name,
    hasPassword: item.passwordChoice !== 'none',
    resolve: async () => {
      const handed = await prepared.handOff(item.broadcastId, { number: index + 1 });
      if (!handed?.ok) return handed;
      return { ok: true, link: handed.linkText, barcode: handed.barcodeText, password: handed.password ?? null, fileName: handed.fileName, fileType: handed.fileType, fileBytes: handed.fileBytes };
    },
  });
  const commands = [];
  let startNow = null;
  if (producer) {
    startNow = commandButton({
      id: `${prefix}.start`,
      label: strings.broadcasterStartNow,
      rank: 'primary',
      onActivate: async () => {
        if (item.sourceId === 'file' && !view.state.file) {
          pickSource(view.state.live, 'file');
          notify(view, 'prepared', strings.broadcasterChooseFile);
          return;
        }
        view.state.handOff = null;
        const result = await prepared.start({ producer, broadcastId: item.broadcastId, file: item.sourceId === 'file' ? view.state.file : null });
        notify(view, 'prepared', result?.ok ? null : fill(strings.broadcasterNotDone, { reason: reasonText(strings, result?.reason) }));
      },
    });
    commands.push(startNow);
  }
  commands.push(commandButton({
    id: `${prefix}.revoke`,
    label: strings.broadcasterRevoke,
    onActivate: async () => {
      const result = await prepared.revoke(item.broadcastId);
      notify(view, 'prepared', result?.ok ? strings.broadcasterRevoked : fill(strings.broadcasterNotDone, { reason: reasonText(strings, result?.reason) }));
    },
  }));
  const actions = row(commands);
  if (startNow && sending.has(producer.state.phase)) markUnavailable(startNow, reasonText(strings, 'busy'));
  return element('li', { class: 'device-item', 'aria-labelledby': headingId }, [
    element('h3', { class: 'device-name', id: headingId, text: name }),
    element('p', { class: 'explanation', text: fill(strings.broadcasterValidUntil, { time: timeText(item.until, language) }) }),
    handOut,
    actions,
  ]);
}

// "Prepared broadcasts" (row 152): a link made now for a broadcast started later.
export function preparedSection({ prepared, producer, strings, language, view }) {
  const form = view.state.prep;
  const prepare = commandButton({
    id: 'broadcaster.prepare',
    label: strings.broadcasterPrepare,
    rank: 'primary',
    onActivate: async () => {
      const ownPassword = form.choice === 'own' ? form.own : '';
      form.own = '';
      const typed = Number.parseInt(form.days, 10);
      const days = Number.isInteger(typed) ? Math.min(maxDays, Math.max(1, typed)) : defaultDays;
      const result = await prepared.create({ mode: form.mode, sourceId: form.source, title: form.title.trim(), days, passwordChoice: form.choice, ownPassword });
      if (result?.ok) form.title = '';
      notify(view, 'prepared', result?.ok ? strings.broadcasterPreparedMade : fill(strings.broadcasterPreparedFailed, { reason: reasonText(strings, result?.reason) }));
    },
  });
  const items = prepared.state.items ?? [];
  return section('broadcaster-prepared', strings.broadcasterPreparedTitle, [
    element('p', { class: 'explanation', text: strings.broadcasterPreparedHint }),
    element('form', { class: 'account-form', id: 'broadcaster-prepare-form', novalidate: true, onsubmit: preventSubmit }, [
      ...sourceAndMode({ prefix: 'broadcaster-prep', strings, form, view }),
      textInput({ id: 'broadcaster-prep-title', label: strings.broadcasterTitleField, hint: strings.broadcasterTitleHint, value: form.title, maxlength: maxTitle, onInput: (value) => { form.title = value; } }),
      textInput({ id: 'broadcaster-prep-days', label: strings.broadcasterDays, hint: strings.broadcasterDaysHint, type: 'number', value: form.days, attributes: { min: 1, max: maxDays, inputmode: 'numeric' }, onInput: (value) => { form.days = value; } }),
      ...passwordChoice({ id: 'broadcaster-prep-password', strings, form, view }),
      row([prepare]),
    ]),
    noticeLine(view, 'prepared'),
    items.length === 0
      ? element('p', { class: 'explanation', role: 'status', text: strings.broadcasterPreparedNone })
      : element('ul', { class: 'device-list uk-list-frame' }, items.map((item, index) => preparedItem({ item, index, prepared, producer, strings, language, view }))),
  ]);
}

async function scanPictureFile({ imports, picked, strings, view }) {
  view.state.notices.import = null;
  const result = await imports.scanFile(picked);
  if (result?.ok || result?.entry) {
    view.update();
    return;
  }
  const message = result?.reason === 'no-code'
    ? strings.qrNoCodeInImage
    : result?.reason === 'scan-failed' || result?.reason === 'no-barcode-detector'
      ? strings.qrImageReadFailed
      : strings.qrInvalidBroadcastCode;
  notify(view, 'import', message);
}

function importedItem({ entry, imports, strings, language, view }) {
  const prefix = `broadcaster.imported.${entry.id}`;
  const headingId = `broadcaster-imported-${entry.id}-name`;
  const gate = imports.availability(entry);
  const play = commandButton({
    id: `${prefix}.play`,
    label: strings.broadcasterPlay,
    rank: 'primary',
    onActivate: () => {
      const result = imports.play(entry);
      if (!result?.ok) notify(view, 'import', fill(strings.broadcasterNotDone, { reason: reasonText(strings, result?.reason) }));
    },
  });
  const actions = row([play, commandButton({ id: `${prefix}.remove`, label: strings.broadcasterRemove, onActivate: () => imports.remove(entry) })]);
  if (!gate.playable) markUnavailable(play, reasonText(strings, gate.reason));
  return element('li', { class: 'device-item', 'aria-labelledby': headingId }, [
    element('h3', { class: 'device-name', id: headingId, text: entry.title || strings.broadcasterUntitled }),
    element('p', { class: 'explanation', text: fill(strings.broadcasterServer, { server: entry.server }) }),
    entry.pendingUntil ? element('p', { class: 'explanation', text: fill(strings.broadcasterPending, { time: timeText(entry.pendingUntil, language) }) }) : null,
    entry.protected ? element('p', { class: 'explanation', text: strings.broadcasterProtected }) : null,
    actions,
  ]);
}

function lastImportLine(last, strings) {
  if (!last) return null;
  const text = last.ok
    ? strings.broadcasterImportAdded
    : fill(last.entryId ? strings.broadcasterImportListed : strings.broadcasterImportFailed, { reason: reasonText(strings, last.reason) });
  return element('p', { class: 'explanation', role: 'status', text });
}

// "Open a broadcast by link" (row 24): a link or code text, a `.fmsbcast` file or a QR code via camera/picture.
export function importSection({
  imports,
  strings,
  language,
  view,
  root = null,
  fileHandlingInfo = () => fileHandlingSupport(globalThis.window),
  qrReader = null,
  openCamera = undefined,
  stopStream = undefined,
}) {
  const uiStrings = { ...getQrStrings(language), ...strings };
  const form = element('form', { class: 'account-form', id: 'broadcaster-import-form', novalidate: true }, [
    textInput({ id: 'broadcaster-import-text', label: uiStrings.broadcasterImportText, value: view.state.importText, onInput: (value) => { view.state.importText = value; } }),
    row([commandButton({ id: 'broadcaster.importOpen', label: uiStrings.broadcasterImportOpen, rank: 'primary', attributes: { type: 'submit' } })]),
  ]);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    view.state.notices.import = null;
    const result = await imports.importText(view.state.importText);
    if (result?.ok || result?.entry) view.state.importText = '';
    view.update();
  });
  const fileField = fileInput({
    id: 'broadcaster-import-file',
    label: uiStrings.broadcasterImportFile,
    accept: '.fmsbcast',
    onPick: async (picked) => {
      view.state.notices.import = null;
      await imports.importFile(picked);
      view.update();
    },
  });
  const imageInput = element('input', {
    id: 'broadcaster-scan-image-input',
    type: 'file',
    accept: 'image/*',
    hidden: true,
  });
  imageInput.addEventListener('change', () => {
    const picked = imageInput.files?.[0] ?? null;
    imageInput.value = '';
    if (picked) scanPictureFile({ imports, picked, strings: uiStrings, view });
  });
  const scanButton = commandButton({
    id: 'broadcaster.scanQr',
    label: uiStrings.qrScanButton,
    attributes: { id: 'broadcaster-scan' },
    onActivate: () => {
      const dialogRoot = root ?? view.root ?? globalThis.document?.body;
      view.state.activeScanner?.close();
      view.state.activeScanner = openQrScannerDialog({
        root: dialogRoot,
        title: uiStrings.qrDialogTitleBroadcast,
        hint: uiStrings.qrDialogHintBroadcast,
        strings: uiStrings,
        invalidMessage: uiStrings.qrInvalidBroadcastCode,
        reader: qrReader,
        openCamera,
        stopStream,
        onCandidate: async (values) => {
          const result = await imports.scanValues(values);
          if (result?.ok || result?.entry) {
            view.state.notices.import = null;
            return { accepted: true };
          }
          return { accepted: false, reason: 'invalid-code' };
        },
        onClose: () => {
          view.state.activeScanner = null;
          view.update();
        },
      });
    },
  });
  const chooseImageButton = commandButton({
    id: 'broadcaster.scanImage',
    label: uiStrings.broadcasterChooseQrImage,
    onActivate: () => imageInput.click(),
  });
  const support = view.state.scan;
  const scanControls = row([scanButton, chooseImageButton]);
  if (support && !support.available) {
    markUnavailable(scanButton, reasonText(uiStrings, support.reason));
    markUnavailable(chooseImageButton, reasonText(uiStrings, support.reason));
  }
  const fh = typeof fileHandlingInfo === 'function' ? fileHandlingInfo() : fileHandlingInfo;
  let fhNode = null;
  if (fh?.supported) {
    fhNode = element('p', { class: 'explanation', text: uiStrings.fileAssocBroadcastSupported });
  } else if (fh) {
    const fhMarker = commandButton({ id: 'broadcaster.fileAssoc', label: uiStrings.fileAssocBroadcastLabel, rank: 'secondary', attributes: { id: 'broadcaster-fh-capability' } });
    fhNode = markUnavailable(fhMarker, uiStrings.fileAssocBroadcastUnavailable);
  }
  const entries = imports.state.entries ?? [];
  return section('broadcaster-import', uiStrings.broadcasterImportTitle, [
    form,
    fileField,
    imageInput,
    scanControls,
    fhNode,
    lastImportLine(imports.state.last, uiStrings),
    noticeLine(view, 'import'),
    entries.length === 0 ? null : element('ul', { class: 'device-list uk-list-frame' }, entries.map((entry) => importedItem({ entry, imports, strings: uiStrings, language, view }))),
  ]);
}

function castTarget({ broadcastId, target, cast, strings, view, offered }) {
  const prefix = `broadcaster.cast.${broadcastId}.${target.deviceId}`;
  const name = target.deviceName || target.deviceId;
  const failed = (result) => (result?.ok ? null : fill(strings.broadcasterCastFailed, { reason: reasonText(strings, result?.reason) }));
  const play = commandButton({
    id: `${prefix}.play`,
    label: fill(strings.broadcasterCastPlayOn, { name }),
    onActivate: async () => notify(view, 'cast', failed(await cast.send(broadcastId, target.deviceId))),
  });
  const commands = [play];
  if (target.state === 'accepted') {
    commands.push(commandButton({
      id: `${prefix}.stop`,
      label: fill(strings.broadcasterCastStopOn, { name }),
      onActivate: () => notify(view, 'cast', failed(cast.stop(broadcastId, target.deviceId))),
    }));
  }
  const actions = row(commands);
  if (!offered.offered) markUnavailable(play, reasonText(strings, offered.reason));
  else if (!target.online) markUnavailable(play, fill(strings.broadcasterCastUnavailable, { name }));
  const lineKey = castLines[target.state];
  return element('li', { class: 'device-broadcast' }, [
    actions,
    lineKey ? element('p', { class: 'broadcast-state', role: 'status', text: fill(strings[lineKey], { name }) }) : null,
  ]);
}

function castGroup({ broadcastId, heading, cast, strings, view, offered }) {
  const headingId = `broadcaster-cast-${broadcastId}-name`;
  const targets = cast.targets(broadcastId);
  return element('div', { class: 'broadcaster-cast-group', role: 'group', 'aria-labelledby': headingId }, [
    element('h3', { class: 'broadcast-name', id: headingId, text: heading }),
    targets.length === 0
      ? element('p', { class: 'explanation', role: 'status', text: strings.broadcasterCastNone })
      : element('ul', { class: 'device-broadcasts' }, targets.map((target) => castTarget({ broadcastId, target, cast, strings, view, offered }))),
  ]);
}

// "Cast to my devices" (row 25, DEVICE-EXCHANGE item CX): each button names the device it plays on.
export function castSection({ cast, broadcast, producer, strings, view }) {
  const groups = [];
  const own = producer?.state?.phase === 'on-server' ? producer.state.broadcastId : null;
  const playing = broadcast?.state && broadcast.state.phase !== 'idle' ? broadcast.state.broadcastId : null;
  if (own) groups.push({ broadcastId: own, heading: strings.broadcasterLiveTitle });
  if (playing && playing !== own) groups.push({ broadcastId: playing, heading: fill(strings.broadcasterCastPlaying, { title: broadcast.state.title || strings.broadcasterUntitled }) });
  if (groups.length === 0) return null;
  const offered = cast.availability();
  return section('broadcaster-cast', strings.broadcasterCastTitle, [
    ...groups.map((group) => castGroup({ ...group, cast, strings, view, offered })),
    noticeLine(view, 'cast'),
  ]);
}

// The question another device of the account asks this page, and the offer this page could not take.
export function castOfferSection({ cast, strings }) {
  const { incoming, refused } = cast.state;
  if (!incoming && !refused) return null;
  const children = [];
  if (incoming) {
    children.push(element('p', { class: 'account-message-what', role: 'alert', text: fill(strings.broadcasterCastFrom, { name: incoming.fromName, title: incoming.title || strings.broadcasterUntitled }) }));
    children.push(row([
      commandButton({ id: 'broadcaster.castAccept', label: strings.broadcasterCastAccept, rank: 'primary', onActivate: () => cast.accept() }),
      commandButton({ id: 'broadcaster.castDecline', label: strings.broadcasterCastDecline, onActivate: () => cast.decline() }),
    ]));
  }
  if (refused) {
    children.push(element('p', {
      class: 'account-message-what',
      role: 'alert',
      text: fill(strings.broadcasterCastRefused, { name: refused.fromName, title: refused.title || strings.broadcasterUntitled, reason: reasonText(strings, refused.reason) }),
    }));
    children.push(row([commandButton({ id: 'broadcaster.castDismiss', label: strings.broadcasterDismiss, onActivate: () => cast.dismissRefused() })]));
  }
  return section('broadcaster-incoming', strings.broadcasterCastTitle, children);
}
