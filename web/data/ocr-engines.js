const recognitionWorker = new URL('../vendor/tesseract/worker.min.js', import.meta.url);
const recognitionCore = new URL('../vendor/tesseract/tesseract-core-lstm.wasm.js', import.meta.url);
const translationWorker = new URL('../vendor/bergamot/worker/translator-worker.js', import.meta.url);

export function hasOcrRuntime() {
  return typeof Worker === 'function' && typeof WebAssembly === 'object';
}

async function runWorker(url, signal, run) {
  signal?.throwIfAborted();
  const worker = new Worker(url);
  let pending = null;
  let sequence = 0;
  let failure = null;
  const stop = (error) => pending?.reject(error);
  const abort = () => stop(signal.reason);
  const fail = () => {
    failure = new Error('ocrEngine');
    stop(failure);
  };
  signal?.addEventListener('abort', abort);
  worker.addEventListener('error', (event) => { event.preventDefault(); fail(); });
  worker.addEventListener('messageerror', fail);
  worker.addEventListener('message', ({ data }) => {
    if (!pending || (data.id ?? data.jobId) !== pending.id || data.status === 'progress') return;
    if (data.error || data.status === 'reject') stop(new Error('ocrEngine'));
    else pending.resolve(data.result ?? data.data);
  });
  const request = async (message) => {
    signal?.throwIfAborted();
    if (failure) throw failure;
    const timer = setTimeout(fail, 120000);
    try {
      return await new Promise((resolve, reject) => {
        const id = ++sequence;
        pending = { id, resolve, reject };
        worker.postMessage(message(id));
      });
    } finally {
      clearTimeout(timer);
      pending = null;
    }
  };
  try {
    return await run(request);
  } finally {
    pending = null;
    signal?.removeEventListener('abort', abort);
    worker.terminate();
  }
}

// Several packs run as one Tesseract language set (`eng+rus`), so an automatic run reads each script
// with a model that knows it.
export async function recognizeRaster(image, packs, store, signal) {
  const langs = await Promise.all(packs.map(async (pack) => ({ code: pack.code, data: new Uint8Array((await store.open(pack)).model) })));
  const bytes = new Uint8Array(await image.arrayBuffer());
  return runWorker(recognitionWorker, signal, async (request) => {
    const call = (action, payload) => request((jobId) => ({ jobId, workerId: 'ocr', action, payload }));
    await call('load', { options: { lstmOnly: true, corePath: recognitionCore.href, logging: false } });
    await call('loadLanguage', { langs, options: { cacheMethod: 'none', gzip: false, lstmOnly: true } });
    await call('initialize', { langs: langs.map(({ code }) => code).join('+'), oem: 1 });
    return call('recognize', { image: bytes, options: {}, output: { blocks: true, text: true } });
  });
}

export async function translateLines(texts, packs, store, signal) {
  if (packs.length === 0 || texts.length === 0) return texts;
  const models = packs.map(({ from, to }) => ({ from, to }));
  return runWorker(translationWorker, signal, async (request) => {
    const call = (name, ...args) => request((id) => ({ id, name, args }));
    await call('initialize', { useNativeIntGemm: false });
    for (const [index, pack] of packs.entries()) {
      const { model, shortlist, vocab } = await store.open(pack);
      await call('loadTranslationModel', models[index], { model, shortlist, vocabs: [vocab] });
    }
    const response = await call('translate', {
      models,
      texts: texts.map((text) => ({ text, html: false, qualityScores: false })),
    });
    return response.map(({ target }) => target.text);
  });
}
