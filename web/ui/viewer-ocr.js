import { overlayRasterPage } from '../app/ocr-overlay.js';
import { commandButton, element } from './components.js';
import { ocrLanguageControls, ocrMessage } from './ocr-view.js';

const card = (title, text) => element('section', { class: 'ocr-card' }, [element('h3', { text: title }), element('pre', { text })]);

function isRasterReady(source) {
  if (!source) return false;
  if (source.tagName === 'CANVAS') return source.width > 0 && source.height > 0;
  return Boolean(source.complete && source.naturalWidth > 0);
}

// The image and document viewer's recognition and translation overlay (F109, F110). T translates
// the raster or, once it is translated, shows and hides the translation; Shift+T switches automatic
// translation (FMS_Win keys).
export function createViewerOcr(session, strings) {
  const canvas = element('canvas', { class: 'viewer-image ocr-overlay', hidden: true, 'aria-hidden': 'true' });
  const status = element('p', { id: 'viewer-ocr-notice', role: 'status' });
  const transcript = element('div', { class: 'ocr-transcript', hidden: true });
  const region = element('section', { class: 'ocr-viewer-controls', 'aria-label': strings.ocrTitle, hidden: true });
  let attached = null;
  let controller = null;
  let shown = null;
  let unsupported = true;

  const extract = commandButton({ id: 'viewer.ocr', label: strings.ocrExtract, glyphMeaning: 'action.extract-text', onActivate: () => run(false) });
  const translate = commandButton({ id: 'viewer.translate', label: strings.ocrTranslate, glyphMeaning: 'action.translate', onActivate: () => run(true) });
  const auto = commandButton({ id: 'viewer.ocrAuto', label: strings.ocrAutoViewer, glyphMeaning: 'action.translate', attributes: { 'aria-pressed': String(session.autoViewer) }, onActivate: toggleAuto });
  for (const control of [extract, translate, auto]) control.setAttribute('aria-describedby', 'viewer-ocr-notice');
  region.append(ocrLanguageControls(session, strings, 'viewer-ocr', () => {
    clear();
    if (session.autoViewer) run(true);
  }), status, element('a', { href: '#/ocr?packs', text: strings.ocrPacks }), transcript);

  function clear() {
    controller?.abort();
    controller = null;
    shown = null;
    canvas.hidden = true;
    canvas.width = 0;
    transcript.hidden = true;
    transcript.replaceChildren();
    status.textContent = '';
  }

  function showTranscript(result) {
    transcript.replaceChildren(...[
      result.translated ? card(strings.ocrTranslation, result.translated) : null,
      card(strings.ocrOriginal, result.text),
    ].filter(Boolean));
    transcript.hidden = false;
  }

  function setVisible(visible) {
    shown.visible = visible;
    canvas.hidden = !visible || !shown.painted;
    transcript.hidden = !visible;
    status.textContent = visible ? strings.ocrOverlayShown : strings.ocrOverlayHidden;
  }

  function toggleAuto() {
    session.autoViewer = !session.autoViewer;
    auto.setAttribute('aria-pressed', String(session.autoViewer));
    status.textContent = session.autoViewer ? strings.ocrAutoOn : strings.ocrAutoOff;
    if (session.autoViewer && !shown?.translated) run(true);
  }

  async function run(withTranslation) {
    if (unsupported || controller || !isRasterReady(attached)) return;
    const image = attached;
    clear();
    const operation = new AbortController();
    controller = operation;
    status.textContent = strings.ocrBusy;
    try {
      const { result, layout } = await overlayRasterPage({
        session,
        source: image,
        canvas,
        translate: withTranslation,
        signal: operation.signal,
        onRecognized: (recognized) => { if (recognized.text) showTranscript(recognized); },
      });
      if (!result.text) {
        status.textContent = strings.ocrNone;
        return;
      }
      shown = { painted: layout.some(({ plate }) => plate), translated: Boolean(result.translated), visible: true };
      showTranscript(result);
      canvas.hidden = !shown.painted;
      status.textContent = layout.some(({ omitted }) => omitted === 'overflow') ? strings.ocrPlatesOmitted : '';
    } catch (error) {
      if (!operation.signal.aborted) status.textContent = ocrMessage(error, strings);
    } finally {
      if (controller === operation) controller = null;
    }
  }

  function attach(image, stage) {
    if (attached !== image) clear();
    attached = image;
    region.hidden = !image;
    if (!image) return;
    if (stage) stage.append(canvas);
    if (image.tagName === 'CANVAS') {
      align(image, { rotated: false, stereo: false });
      return;
    }
    const loaded = () => { if (attached === image && session.autoViewer) run(true); };
    if (image.complete) queueMicrotask(loaded);
    else image.addEventListener('load', loaded, { once: true });
  }

  function notifyRasterUpdated() {
    if (!attached) return;
    clear();
    if (attached.tagName === 'CANVAS') {
      align(attached, { rotated: false, stereo: false });
    }
  }

  // Rules 3 and 4: the canvas takes the picture's own size and transform, so a plate follows zoom and
  // pan to the pixel; a turned or stereo-cropped picture clears the overlay instead.
  function align(image, { rotated = false, stereo = false } = {}) {
    const blocked = rotated || stereo;
    const disabled = !session.available || !image || blocked;
    const modeChanged = unsupported !== disabled;
    unsupported = disabled;
    for (const control of [extract, translate, auto]) control.disabled = disabled;
    if (disabled) {
      clear();
      status.textContent = blocked ? strings.ocrImageMode : strings.ocrUnavailable;
      return;
    }
    if (image.tagName === 'CANVAS') {
      canvas.style.width = image.style.width || '100%';
      canvas.style.height = image.style.height || 'auto';
      canvas.style.transform = image.style.transform || '';
    } else {
      canvas.style.width = image.style.width;
      canvas.style.height = image.style.height;
      canvas.style.transform = image.style.transform;
    }
    if (modeChanged || image.tagName === 'CANVAS') {
      status.textContent = '';
      if (session.autoViewer && isRasterReady(image)) queueMicrotask(() => run(true));
    }
  }

  return {
    canvas,
    buttons: [extract, translate, auto],
    region,
    attach,
    align,
    notifyRasterUpdated,
    handleKey(event) {
      if (!attached || unsupported || event.code !== 'KeyT' || event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return false;
      if (!event.repeat) {
        if (event.shiftKey) toggleAuto();
        else if (shown?.translated && !controller) setVisible(!shown.visible);
        else run(true);
      }
      return true;
    },
    clear,
  };
}
