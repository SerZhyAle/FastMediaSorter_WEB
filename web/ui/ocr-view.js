import { clampOcrCrop, makeOcrRaster, ocrErrorKey } from '../app/ocr-session.js';
import { saveCapabilities } from '../data/capture-output.js';
import { ocrPacks, packArtifactUrl, translationDirectionsUsing } from '../data/ocr-packs.js';
import { fill } from './account-parts.js';
import { commandButton, element, markUnavailable } from './components.js';

const packStateKeys = {
  available: 'ocrStateAvailable', downloading: 'ocrStateDownloading', ready: 'ocrStateReady',
  update: 'ocrStateUpdate', unavailable: 'ocrStateUnavailable',
};

const languageName = (strings, tag) => strings[`ocr${tag.toUpperCase()}`];
const button = (id, label, onActivate, glyphMeaning) => commandButton({ id, label, onActivate, glyphMeaning });
const field = (label, node) => element('label', { class: 'ocr-field' }, [element('span', { text: label }), node]);
const card = (title, text) => element('section', { class: 'ocr-card' }, [element('h3', { text: title }), element('pre', { text })]);

export function ocrPackTitle(strings, pack) {
  const arrow = globalThis.document?.documentElement?.dir === 'rtl' ? '←' : '→';
  return pack.type === 'ocr' ? languageName(strings, pack.language) : `${languageName(strings, pack.from)} ${arrow} ${languageName(strings, pack.to)}`;
}

// The line shown for a failed step: a missing pack is named, a cancelled step shows nothing.
export function ocrMessage(error, strings, fallback = 'ocrEngine') {
  const key = ocrErrorKey(error, fallback);
  if (!key) return '';
  const pack = key === 'ocrMissingPack' ? ocrPacks.find(({ id }) => id === error.packId) : null;
  if (pack) return fill(strings.ocrMissingNamed, { pack: ocrPackTitle(strings, pack) });
  return strings[key] ?? strings[fallback];
}

export function ocrLanguageControls(session, strings, prefix, onChange = () => {}) {
  const source = element('select', { id: `${prefix}-source` }, [
    element('option', { value: 'auto', text: strings.ocrAuto }),
    ...session.languages.map((tag) => element('option', { value: tag, text: languageName(strings, tag) })),
  ]);
  const target = element('select', { id: `${prefix}-target` }, session.languages.map((tag) => element('option', { value: tag, text: languageName(strings, tag) })));
  source.value = session.from;
  target.value = session.to;
  source.addEventListener('change', () => { session.from = source.value; onChange(); });
  target.addEventListener('change', () => { session.to = target.value; onChange(); });
  return element('div', { class: 'ocr-fields' }, [field(strings.ocrSource, source), field(strings.ocrTarget, target)]);
}

function languagePackView(session, strings) {
  const { store } = session;
  const mirror = element('input', { id: 'ocr-mirror', type: 'text', class: 'text-field', dir: 'ltr', value: session.mirror, autocomplete: 'off', spellcheck: 'false' });
  const refreshers = [];
  const section = element('section', { id: 'ocr-packs', class: 'ocr-card', tabindex: '-1', 'aria-labelledby': 'ocr-pack-title' }, [
    element('h2', { id: 'ocr-pack-title', text: strings.ocrPacks }),
    session.available ? null : element('p', { class: 'unavailable-reason', text: strings.ocrUnavailable }),
    element('p', { text: strings.ocrDisclosure }),
    element('p', { text: strings.ocrRemoval }),
    field(strings.ocrMirrorLabel, mirror),
  ]);

  function packRow(pack) {
    const title = ocrPackTitle(strings, pack);
    const bytes = pack.artifacts.reduce((sum, item) => sum + item.size, 0);
    const arrow = globalThis.document?.documentElement?.dir === 'rtl' ? '←' : '→';
    const directions = translationDirectionsUsing(pack).map(([from, to]) => `${languageName(strings, from)} ${arrow} ${languageName(strings, to)}`);
    const usage = fill(strings.ocrUsedFor, { list: pack.type === 'ocr' ? title : directions.join(', ') });
    const status = element('span', { role: 'status' });
    const notice = element('p', { role: 'status' });
    const source = element('p', { class: 'ocr-pack-source ltr-token', dir: 'ltr' });
    const file = element('input', { type: 'file', multiple: pack.artifacts.length > 1, hidden: true, 'aria-label': `${strings.ocrImport}: ${title}` });
    const download = button('ocr.downloadPack', strings.ocrDownload, () => perform(() => store.install(pack, { mirror: mirror.value.trim() }), 'ocrNetwork'));
    const cancel = button('ocr.cancelPack', strings.ocrCancel, () => store.cancel(pack));
    const importPack = button('ocr.importPack', strings.ocrImport, () => file.click());
    const confirmRemove = button('ocr.confirmRemove', strings.ocrRemoveConfirm, () => {
      confirmRow.hidden = true;
      perform(() => store.remove(pack), 'ocrStorage');
    });
    const keep = button('ocr.keepPack', strings.ocrKeep, () => {
      confirmRow.hidden = true;
      remove.focus();
    });
    const confirmRow = element('div', { class: 'ocr-confirm', hidden: true }, [
      element('p', { text: `${strings.ocrRemoval} ${usage}` }),
      element('div', { class: 'command-row' }, [confirmRemove, keep]),
    ]);
    const remove = button('ocr.removePack', strings.ocrRemove, () => {
      confirmRow.hidden = false;
      confirmRemove.focus();
    });
    for (const [control, label] of [[download, strings.ocrDownload], [cancel, strings.ocrCancel], [importPack, strings.ocrImport],
      [remove, strings.ocrRemove], [confirmRemove, strings.ocrRemoveConfirm], [keep, strings.ocrKeep]]) {
      control.setAttribute('aria-label', `${label}: ${title}`);
    }
    file.addEventListener('change', () => {
      const files = Array.from(file.files);
      file.value = '';
      if (files.length) perform(() => store.install(pack, { importFiles: files }), 'ocrIntegrity');
    });

    function updateSource() {
      try {
        const url = new URL(packArtifactUrl(pack, pack.artifacts[0], mirror.value.trim()));
        source.textContent = `${url.origin} · ${(bytes / 1000000).toFixed(1)} MB · ${pack.license}`;
        return true;
      } catch (error) {
        source.textContent = ocrMessage(error, strings, 'ocrMirror');
        return false;
      }
    }

    async function refresh() {
      let state = 'unavailable';
      if (session.available) {
        try {
          state = await store.status(pack);
        } catch (error) {
          notice.textContent = ocrMessage(error, strings, 'ocrStorage');
        }
      }
      const active = state === 'downloading';
      const installed = state === 'ready' || state === 'update';
      const validSource = updateSource();
      status.textContent = strings[packStateKeys[state]];
      download.disabled = active || state === 'ready' || state === 'unavailable' || !validSource;
      importPack.disabled = active || state === 'unavailable';
      cancel.disabled = !active;
      remove.disabled = !installed;
      if (!installed) confirmRow.hidden = true;
    }

    async function perform(action, fallback) {
      notice.textContent = '';
      const running = action();
      await refresh();
      try {
        await running;
      } catch (error) {
        const key = fallback === 'ocrNetwork' && navigator.onLine === false ? 'ocrOffline' : fallback;
        notice.textContent = ocrMessage(error, strings, key);
      } finally {
        await refresh();
      }
    }

    refreshers.push(refresh);
    return element('li', { class: 'ocr-pack' }, [element('strong', { text: title }), status, source,
      element('p', { class: 'ocr-pack-source ltr-token', dir: 'ltr', text: pack.artifacts.map(({ name }) => name).join(', ') }),
      element('div', { class: 'command-row' }, [download, cancel, importPack, remove]), confirmRow, file, notice]);
  }

  for (const [type, label] of [['ocr', strings.ocrRecognitionPacks], ['translation', strings.ocrTranslationPacks]]) {
    section.append(element('h3', { text: label }), element('ul', { class: 'ocr-pack-list uk-list-frame' }, ocrPacks.filter((pack) => pack.type === type).map(packRow)));
  }
  const refresh = () => Promise.all(refreshers.map((run) => run()));
  mirror.addEventListener('change', () => { session.mirror = mirror.value.trim(); refresh(); });
  refresh();
  return section;
}

// The crop-and-read surface (F111) and the language packs (F112). Its picture, crop, result and running job
// live in the session, so a rebuilt frame shows them again.
export function createOcrView({ session, strings, focusPacks = false }) {
  const workspace = element('section', { class: 'ocr-workspace', 'aria-label': strings.ocrTitle });
  const output = element('div', { class: 'ocr-output' });
  const status = element('p', { id: 'ocr-status', role: 'status' });
  const recovery = element('ul', { class: 'ocr-pack-list uk-list-frame', 'aria-label': strings.ocrPending, hidden: true });
  const packs = languagePackView(session, strings);
  const picker = element('input', { id: 'ocr-image', type: 'file', accept: 'image/*' });
  const image = element('img', { alt: strings.ocrCrop });
  const frame = element('div', { class: 'ocr-crop-frame', 'aria-hidden': 'true' });
  const preview = element('div', { class: 'ocr-crop-preview', hidden: true }, [image, frame]);
  let url = null;
  let saving = false;
  let disposed = false;

  const inputs = Object.fromEntries([['x', strings.ocrLeft], ['y', strings.ocrTop], ['width', strings.ocrWidth], ['height', strings.ocrHeight]].map(([key, title]) => {
    const control = element('input', { type: 'number', min: key.length === 1 ? '0' : '1', max: '100', value: session.crop[key] });
    control.addEventListener('change', () => {
      session.crop = clampOcrCrop({ ...session.crop, [key]: control.value });
      updateCrop();
      resetResult();
    });
    return [key, { control, field: field(title, control) }];
  }));

  function updateCrop() {
    const { crop } = session;
    for (const [key, { control }] of Object.entries(inputs)) control.value = crop[key];
    frame.style.left = `${crop.x}%`;
    frame.style.top = `${crop.y}%`;
    frame.style.width = `${crop.width}%`;
    frame.style.height = `${crop.height}%`;
  }

  function setStatus(message) {
    status.textContent = message;
  }

  function idle() {
    apply.disabled = !session.input || !session.available || Boolean(session.pending());
    cancel.disabled = !session.pending();
  }

  function resetResult() {
    session.cancel();
    session.result = null;
    output.replaceChildren();
    idle();
    setStatus(session.available ? '' : strings.ocrUnavailable);
  }

  function showInput() {
    if (url) URL.revokeObjectURL(url);
    url = session.input ? URL.createObjectURL(session.input) : null;
    if (url) image.src = url;
    else image.removeAttribute('src');
    preview.hidden = !url;
    updateCrop();
  }

  function openFile(file) {
    session.open(file);
    showInput();
    resetResult();
  }

  async function showRecovery() {
    try {
      const drafts = await session.downloads();
      if (disposed) return;
      recovery.hidden = drafts.length === 0;
      recovery.replaceChildren(...drafts.map((draft) => {
        const actions = [
          button('ocr.retryDownload', strings.ocrRetry, () => retry(draft)),
          button('ocr.confirmDownload', strings.ocrConfirm, () => dismiss(draft)),
          button('ocr.discardDownload', strings.ocrDiscard, () => dismiss(draft)),
        ];
        for (const control of actions) control.setAttribute('aria-label', `${control.textContent}: ${draft.filename}`);
        return element('li', { class: 'ocr-pack' }, [element('strong', { text: draft.filename }), element('p', { text: strings.ocrPending }),
          element('div', { class: 'command-row' }, actions)]);
      }));
    } catch (error) {
      if (!disposed) setStatus(ocrMessage(error, strings, 'ocrStorage'));
    }
  }

  async function retry(draft) {
    try {
      await session.retryDownload(draft);
      setStatus(strings.ocrPending);
    } catch (error) {
      setStatus(ocrMessage(error, strings, 'ocrSaveFailed'));
    }
  }

  async function dismiss(draft) {
    try {
      if (!await session.dismissDownload(draft)) throw new Error('ocrStorage');
      await showRecovery();
    } catch (error) {
      setStatus(ocrMessage(error, strings, 'ocrStorage'));
    }
  }

  function showText() {
    const current = session.result;
    if (!current?.text) {
      output.replaceChildren();
      return;
    }
    let save = button('ocr.save', strings.ocrSave, () => saveText(false));
    if (!saveCapabilities().savePicker) save = markUnavailable(save, strings.ocrPickerUnavailable);
    let download = button('ocr.downloadText', strings.ocrDownloadText, () => saveText(true));
    if (!saveCapabilities().download) download = markUnavailable(download, strings.ocrSaveUnavailable);
    output.replaceChildren(...[
      current.translated ? card(strings.ocrTranslation, current.translated) : null,
      card(strings.ocrOriginal, current.text),
      element('div', { class: 'command-row' }, [
        button('ocr.translate', strings.ocrTranslate, () => run(true), 'action.translate'), save, download,
        button('ocr.next', strings.ocrNext, () => { openFile(null); picker.click(); }),
        element('a', { href: '#/capture', text: strings.ocrClose, onclick: () => session.open(null) }),
      ]),
    ].filter(Boolean));
  }

  async function saveText(download) {
    const current = session.result;
    if (!current || saving) return;
    saving = true;
    try {
      const result = await session.save(current, 'TXT', download);
      if (result.ok) setStatus(!download ? strings.ocrSaved : result.recoverable ? strings.ocrPending : strings.ocrNoRecovery);
      else if (!result.cancelled) setStatus(strings.ocrSaveFailed);
      await showRecovery();
    } catch (error) {
      setStatus(ocrMessage(error, strings, 'ocrSaveFailed'));
    } finally {
      saving = false;
    }
  }

  // Shows the running job's outcome in whichever frame is current when it ends.
  function follow() {
    const pending = session.pending();
    if (!pending) return;
    idle();
    setStatus(strings.ocrBusy);
    pending.then(() => {
      if (disposed) return;
      showText();
      setStatus(session.result?.text ? '' : strings.ocrNone);
    }, (error) => {
      if (disposed) return;
      showText();
      setStatus(ocrMessage(error, strings));
    }).finally(() => {
      if (!disposed) idle();
    });
  }

  function run(translate) {
    if (!session.input || session.pending()) return;
    const date = new Date();
    session.run(async (signal) => {
      let result = session.result;
      if (!translate || !result) {
        const raster = await makeOcrRaster(session.input, session.crop);
        result = { ...await session.recognize(raster, session.from, signal), date };
        signal.throwIfAborted();
        session.result = result;
      }
      if (translate && result.text) session.result = await session.translate(result, session.to, signal);
    });
    follow();
  }

  const apply = button('ocr.apply', strings.ocrApply, () => run(false), 'action.extract-text');
  const cancel = button('ocr.cancel', strings.ocrCancel, () => session.cancel());
  picker.addEventListener('change', () => {
    if (picker.files[0]) openFile(picker.files[0]);
    picker.value = '';
  });
  workspace.append(element('section', { class: 'ocr-card', id: 'ocr-input' }, [
    field(strings.ocrChooseImage, picker), element('a', { href: '#/capture', text: strings.ocrCapture }),
    element('div', { class: 'ocr-stage' }, [
      preview,
      element('div', { class: 'ocr-settings' }, [
        element('fieldset', { id: 'ocr-crop', class: 'ocr-fields' }, [element('legend', { text: strings.ocrCrop }), ...Object.values(inputs).map((input) => input.field),
          button('ocr.resetCrop', strings.ocrReset, () => { session.crop = clampOcrCrop(); updateCrop(); resetResult(); })]),
        ocrLanguageControls(session, strings, 'ocr', resetResult),
      ]),
    ]),
    element('div', { class: 'command-row' }, [apply, cancel, element('a', { href: '#ocr-packs', text: strings.ocrPacks, onclick: (event) => {
      event.preventDefault();
      packs.focus();
      packs.scrollIntoView({ block: 'start' });
    } })]),
    status, output, recovery,
  ]), packs);
  showInput();
  showText();
  idle();
  setStatus(session.available ? '' : strings.ocrUnavailable);
  follow();
  showRecovery();
  if (focusPacks) requestAnimationFrame(() => { if (!disposed) { packs.focus(); packs.scrollIntoView({ block: 'start' }); } });

  return {
    root: workspace,
    dispose() {
      disposed = true;
      if (url) URL.revokeObjectURL(url);
    },
  };
}
