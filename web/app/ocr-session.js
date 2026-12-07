import { encodeRecognitionCapture, formatCaptureName, handoffCaptureViaDownload, saveCaptureViaPicker, saveCapabilities } from '../data/capture-output.js';
import { log } from '../data/log.js';
import { hasOcrRuntime, recognizeRaster, translateLines } from '../data/ocr-engines.js';
import { ocrPacks, translationPacks } from '../data/ocr-packs.js';

const recognitionPacks = ocrPacks.filter(({ type }) => type === 'ocr');
export const ocrLanguages = recognitionPacks.map(({ language }) => language);

// OCR-OVERLAY rule 13 constant table of the recognition gates. Every row is `policy` (amendment 1.2):
// chosen for the reason given, not measured here.
export const ocrPolicy = Object.freeze({
  // policy: the 0..100 line confidence gate the contract asks for wherever Tesseract runs (section 5).
  minimumConfidence: 40,
  // policy: fewer letters carry no script verdict.
  minimumScriptLetters: 3,
  // policy: the share FMS_A's OcrLanguageGuard uses, so both products judge a script alike.
  minimumScriptFraction: 0.75,
  // policy: FMS_A's OcrLanguageGuard refusal floor (letters and digits read) and share for an automatic run.
  refusalSigns: 40,
  refusalFraction: 0.75,
});
const { minimumConfidence, minimumScriptLetters, minimumScriptFraction, refusalSigns, refusalFraction } = ocrPolicy;
// policy: bounds worker and canvas memory on phones; the raster's transform keeps the way back (rule 2).
const workingPixels = 4000000;

const signCount = (text) => (text.match(/[\p{L}\p{N}]/gu) ?? []).length;

// Rules 5 and 12: line boxes only, and one predicate that both drops a line and records why.
export function readOcrLines(data) {
  const lines = [];
  const discarded = [];
  for (const block of data.blocks ?? []) {
    for (const paragraph of block.paragraphs ?? []) {
      for (const line of paragraph.lines ?? []) {
        const { confidence, bbox } = line;
        const text = line.text.trim();
        const box = { x: bbox.x0, y: bbox.y0, width: bbox.x1 - bbox.x0, height: bbox.y1 - bbox.y0 };
        const wordHeights = (line.words ?? []).map(({ bbox: word }) => word.y1 - word.y0).filter((height) => height > 0);
        const entry = { text, box, confidence, wordHeights };
        if (!text || confidence < minimumConfidence || !wordHeights.length || box.width <= 0 || box.height <= 0) {
          const reason = !text ? 'blank' : confidence < minimumConfidence ? 'confidence' : 'geometry';
          discarded.push({ ...entry, reason });
        } else {
          lines.push(entry);
        }
      }
    }
  }
  return { lines, discarded };
}

export function resolveOcrScript(text) {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length < minimumScriptLetters) return null;
  const fraction = (pattern) => letters.filter((letter) => pattern.test(letter)).length / letters.length;
  if (fraction(/\p{Script=Latin}/u) >= minimumScriptFraction) return 'en';
  if (fraction(/\p{Script=Cyrillic}/u) < minimumScriptFraction) return null;
  const ukrainian = /[іїєґ]/iu.test(text);
  const russian = /[ыэъё]/iu.test(text);
  if (ukrainian === russian) return null;
  return ukrainian ? 'uk' : 'ru';
}

// Rule 10 with amendments 1.3 and 1.4: an automatic run names a language only on recorded evidence - the
// script verdict of a run whose model set reads that script, and a discard record that did not refuse
// most of what was read. Without both the language stays unresolved and nothing is translated.
export function judgeOcrRun({ lines, discarded }, candidates) {
  const text = lines.map((line) => line.text).join('\n');
  const verdict = resolveOcrScript(text);
  const refused = discarded.reduce((sum, line) => sum + signCount(line.text), 0);
  const read = signCount(text) + refused;
  const mostlyRefused = read >= refusalSigns && refused / read >= refusalFraction;
  return { verdict, mostlyRefused, language: verdict && !mostlyRefused && candidates.includes(verdict) ? verdict : null };
}

// Rule 12 record, also for an image that produced nothing. The person's text stays in memory with the
// result; the log line keeps the gate, the confidence and the box, as FMS_A's does (section 8).
export function ocrRecordLine(result) {
  const gates = result.discarded.slice(0, 24).map(({ reason, confidence, box }) => (
    `${reason}:${Math.round(confidence)}@${Math.round(box.x)},${Math.round(box.y)},${Math.round(box.width)}x${Math.round(box.height)}`));
  const more = result.discarded.length > gates.length ? ` +${result.discarded.length - gates.length}` : '';
  return `ocr record: image=${result.image.width}x${result.image.height} source=${result.source} verdict=${result.verdict ?? 'none'}`
    + ` language=${result.language ?? 'unresolved'} kept=${result.lines.length} dropped=${result.discarded.length}`
    + (gates.length ? ` [${gates.join(' ')}${more}]` : '');
}

// The message key a view shows for a failed step; null for a cancelled one.
export function ocrErrorKey(error, fallback = 'ocrEngine') {
  if (error?.name === 'AbortError') return null;
  if (error?.name === 'QuotaExceededError') return 'ocrQuota';
  if (['SecurityError', 'EncodingError', 'InvalidStateError', 'NotReadableError'].includes(error?.name)) return 'ocrImage';
  if (typeof error?.message === 'string' && /^ocr[A-Z]\w*$/u.test(error.message)) return error.message;
  return fallback;
}

export function clampOcrCrop({ x = 0, y = 0, width = 100, height = 100 } = {}) {
  const clamp = (value, min, max) => Math.min(max, Math.max(min, Number(value) || 0));
  const left = clamp(x, 0, 99);
  const top = clamp(y, 0, 99);
  return { x: left, y: top, width: clamp(width, 1, 100 - left), height: clamp(height, 1, 100 - top) };
}

// Rules 1 and 2: the displayed pixels, EXIF orientation applied, with the one transform back to them.
export async function makeOcrRaster(source, crop) {
  const element = source instanceof Blob ? await createImageBitmap(source, { imageOrientation: 'from-image' }) : source;
  try {
    const width = element.naturalWidth || element.width;
    const height = element.naturalHeight || element.height;
    if (!width || !height) throw new Error('ocrImage');
    const area = clampOcrCrop(crop);
    const x = Math.floor(width * area.x / 100);
    const y = Math.floor(height * area.y / 100);
    const w = Math.max(1, Math.round(width * area.width / 100));
    const h = Math.max(1, Math.round(height * area.height / 100));
    const scale = Math.min(1, Math.sqrt(workingPixels / (w * h)));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(w * scale));
    canvas.height = Math.max(1, Math.floor(h * scale));
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('ocrImage');
    context.drawImage(element, x, y, w, h, 0, 0, canvas.width, canvas.height);
    const image = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!image) throw new Error('ocrImage');
    return { canvas, image, source: { width, height }, toDisplay: new DOMMatrix().translate(x, y).scale(w / canvas.width, h / canvas.height) };
  } finally {
    if (source instanceof Blob) element.close();
  }
}

export function createOcrSession({ store, recoveryStore, allocator, language = 'en', engines = { recognizeRaster, translateLines }, runtime = hasOcrRuntime() }) {
  let job = null;

  function missingPack(pack) {
    return Object.assign(new Error('ocrMissingPack'), { packId: pack?.id ?? null });
  }

  async function ready(pack) {
    return ['ready', 'update'].includes(await store.status(pack));
  }

  async function recognize(raster, chosenLanguage, signal) {
    const chosen = recognitionPacks.find((pack) => pack.language === chosenLanguage) ?? null;
    let packs = [];
    if (chosen) {
      if (!await ready(chosen)) throw missingPack(chosen);
      packs = [chosen];
    } else {
      const states = await Promise.all(recognitionPacks.map(ready));
      packs = recognitionPacks.filter((pack, index) => states[index]);
      if (packs.length === 0) throw missingPack(null);
    }
    const read = readOcrLines(await engines.recognizeRaster(raster.image, packs, store, signal));
    const judged = judgeOcrRun(read, packs.map((pack) => pack.language));
    const result = {
      ...read,
      text: read.lines.map((line) => line.text).join('\n'),
      source: chosen ? 'chosen' : 'assumed',
      verdict: judged.verdict,
      language: chosen ? chosen.language : judged.language,
      image: { width: raster.canvas.width, height: raster.canvas.height },
    };
    log.info(ocrRecordLine(result));
    return result;
  }

  async function translate(result, target, signal) {
    // Rule 10: an unresolved automatic language, or a chosen one the script contradicts, gets no
    // translation and so no plates; the message names the fix.
    if (!result.language || (result.verdict && result.verdict !== result.language)) throw new Error('ocrChooseLanguage');
    if (result.language === target) throw new Error('ocrUnsupportedPair');
    const packs = translationPacks(result.language, target);
    if (!packs) throw new Error('ocrUnsupportedPair');
    for (const pack of packs) if (!await ready(pack)) throw missingPack(pack);
    const translations = await engines.translateLines(result.lines.map(({ text }) => text), packs, store, signal);
    return { ...result, target, translations, translated: translations.join('\n') };
  }

  function retryDownload(draft) {
    return handoffCaptureViaDownload({ bytes: draft.bytesFallback, suggestedName: draft.filename, mime: 'text/plain' });
  }

  return {
    store,
    available: runtime && store.available,
    languages: ocrLanguages,
    from: 'auto',
    to: ocrLanguages.includes(language) ? language : 'en',
    autoViewer: false,
    mirror: '',
    input: null,
    crop: clampOcrCrop(),
    result: null,
    // A new picture starts a new crop and drops the previous result.
    open(file) {
      job?.controller.abort();
      this.input = file;
      this.crop = clampOcrCrop();
      this.result = null;
    },
    recognize,
    translate,
    // One crop-and-read job at a time; it outlives a frame rebuild and ends when the surface is left.
    run(task) {
      if (job) return job.promise;
      const controller = new AbortController();
      const promise = Promise.resolve().then(() => task(controller.signal)).finally(() => {
        if (job?.controller === controller) job = null;
      });
      job = { controller, promise };
      return promise;
    },
    pending: () => job?.promise ?? null,
    cancel() {
      job?.controller.abort();
    },
    async save(result, description, download) {
      const { kind, bytes } = encodeRecognitionCapture(result.text, result.translated);
      const suggestedName = formatCaptureName({ kind, date: result.date });
      if (!download) return saveCaptureViaPicker({ bytes, suggestedName, mime: 'text/plain', description });
      if (!saveCapabilities().download) throw new Error('ocrSaveUnavailable');
      const { name: filename } = await allocator.allocate(suggestedName);
      const draft = { id: `ocr-${crypto.randomUUID()}`, kind, filename, status: 'pending-download', bytesFallback: bytes, byteLength: bytes.byteLength, mime: 'text/plain', ext: '.txt' };
      const staged = await recoveryStore.createSession(draft);
      if (!staged.persistent) await recoveryStore.deleteSession(draft.id);
      await retryDownload(draft);
      return { ok: true, mode: 'download', recoverable: staged.persistent };
    },
    async downloads() {
      return (await recoveryStore.listSessions()).filter(({ kind, status }) => ['ocr_text', 'translation'].includes(kind) && status === 'pending-download');
    },
    retryDownload,
    dismissDownload: (draft) => recoveryStore.deleteSession(draft.id),
  };
}
