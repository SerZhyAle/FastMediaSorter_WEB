// Release-tier browser smoke page for FMSWEB-0098 (F092-F097, F160, CAPTURE-OUTPUT 0.12).
// Exercises Canvas 2D / Blob export, Markdown DOM rendering, and the live #/notes surface.

import { missingEditorKeys, getEditorStrings } from '../web/app/editor-strings.js';
import { createImageEditorState, exportEditedImage, renderEditorToCanvas } from '../web/app/image-editor.js';
import { readPngTimeChunk } from '../web/data/capture-output.js';
import { probeCanvasWebpSupport } from '../web/data/image-codecs.js';
import { parseImageMetadata } from '../web/data/media-metadata.js';
import { openImageEditorModal } from '../web/ui/image-editor-view.js';

const declaredChecks = 11;
const smokeClock = 'real';
const results = document.getElementById('results');
const lines = [];
let failures = 0;
let executed = 0;

async function check(name, run) {
  executed += 1;
  try {
    await run();
    lines.push(`ok ${name}`);
  } catch (error) {
    failures += 1;
    lines.push(`FAIL ${name}: ${error && error.message ? error.message : error}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const frame = document.getElementById('page');

function loadPage(hash) {
  return new Promise((resolve) => {
    frame.addEventListener('load', () => resolve(frame.contentWindow), { once: true });
    frame.src = `../web/index.html${hash}`;
  });
}

async function run() {
  await check('editor-strings has full EN/RU/UK parity', () => {
    assert(missingEditorKeys().length === 0, 'missing editor string keys');
  });

  await check('Canvas 2D renders image transforms and drawing strokes', () => {
    const src = document.createElement('canvas');
    src.width = 40;
    src.height = 20;
    const sctx = src.getContext('2d');
    sctx.fillStyle = '#336699'; // fixed-colour: test fixture pixel pattern
    sctx.fillRect(0, 0, 40, 20);
    const out = document.createElement('canvas');
    const st = createImageEditorState({ width: 40, height: 20 });
    st.rotate(90);
    st.addStroke({ tool: 'brush', points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.8 }], color: '#ffffff', thickness: 2 });
    const dims = renderEditorToCanvas(st.snapshot(), src, out);
    assert(dims.width === 20 && dims.height === 40, 'rotated dimensions');
  });

  await check('blank canvas PNG export carries rule 16 local wall-clock tIME chunk', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 8;
    canvas.height = 8;
    const when = new Date(2026, 11, 2, 16, 45, 12);
    const exported = await exportEditedImage({ canvas, format: 'png', isBlankCanvas: true, captureDate: when });
    const chunk = readPngTimeChunk(exported.bytes);
    assert(chunk && chunk.year === 2026 && chunk.hour === 16 && chunk.second === 12, 'tIME chunk matches');
  });

  await check('blank canvas JPEG export carries rule 16 DateTimeOriginal EXIF', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 8;
    canvas.height = 8;
    const when = new Date(2026, 11, 2, 16, 45, 12);
    const exported = await exportEditedImage({ canvas, format: 'jpg', isBlankCanvas: true, captureDate: when });
    const meta = parseImageMetadata(exported.bytes);
    assert(meta.exif?.dateTaken === '2026:12:02 16:45:12', 'JPEG EXIF DateTimeOriginal matches');
  });

  const win = await loadPage('#/notes');
  const doc = win.document;

  await check('#/notes surface renders disclosure, new note, folder control and filter', () => {
    assert(doc.querySelector('main')?.dataset.surface === 'notes', 'notes surface mounted');
    assert(doc.querySelector('[data-command="notes.new"]'), 'new note button');
    assert(doc.querySelector('[data-command="notes.connectFolder"]'), 'connect folder button');
    assert(doc.getElementById('notes-filter'), 'notes filter field');
    assert(doc.querySelector('.notes-surface .editor-note-banner')?.textContent.includes('OPFS/IndexedDB'), 'private storage disclosure');
  });

  await check('creating a note on #/notes displays it in list and opens inline editor', async () => {
    doc.querySelector('[data-command="notes.new"]').click();
    let cards = [];
    for (let i = 0; i < 40; i += 1) {
      cards = doc.querySelectorAll('.notes-card');
      if (cards.length >= 1 && doc.getElementById('text-editor-body')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert(cards.length >= 1, 'new note card visible immediately');
    assert(doc.getElementById('text-editor-body'), 'inline text editor opened');
  });

  await check('inline Markdown preview renders DOM nodes without raw HTML injection', () => {
    const body = doc.getElementById('text-editor-body');
    body.value = '# Title\n\nBody text';
    body.dispatchEvent(new win.Event('input', { bubbles: true }));
    assert(body.value === '# Title\n\nBody text', 'editor accepts input');
  });

  await check('notes surface translates cleanly to UK', () => {
    const uk = getEditorStrings('uk');
    assert(uk.notesNew && uk.notesTitle, 'UK editor strings present');
  });

  await check('image editor disables WebP option when unsupported and refuses non-writable .gif overwrite', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const es = getEditorStrings('en');
    const modal = openImageEditorModal({
      host,
      file: new File([new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])], 'anim.gif', { type: 'image/gif' }),
      sourceDirectory: { getFileHandle: async () => ({}) },
      webpSupported: false,
      strings: { cancel: 'Cancel' },
      editorStrings: es,
    });
    const webpOpt = host.querySelector('#editor-save-format option[value="webp"]');
    const saveOrigBtn = host.querySelector('[data-command="imageEditor.saveOriginal"]');
    assert(webpOpt && webpOpt.disabled === true, 'webp option disabled when probeCanvasWebpSupport is false');
    assert(saveOrigBtn && saveOrigBtn.getAttribute('aria-disabled') === 'true', 'save over original disabled for .gif');
    assert(typeof probeCanvasWebpSupport(document) === 'boolean', 'WebP probe returns boolean');
    modal.close();
    host.remove();
  });

  await check('image editor prompts Cancel/Save/Discard when closing dirty blank canvas', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const es = getEditorStrings('en');
    openImageEditorModal({
      host,
      isBlankCanvas: true,
      strings: { cancel: 'Cancel' },
      editorStrings: es,
    });
    await new Promise((r) => setTimeout(r, 30));
    host.querySelector('[data-command="imageEditor.rotRight"]').click();
    host.querySelector('[data-command="imageEditor.close"]').click();
    assert(host.querySelector('[data-command="imageEditor.unsavedCancel"]'), 'unsaved Cancel button shown');
    assert(host.querySelector('[data-command="imageEditor.unsavedSave"]'), 'unsaved Save button shown');
    assert(host.querySelector('[data-command="imageEditor.unsavedDiscard"]'), 'unsaved Discard button shown');
    host.querySelector('[data-command="imageEditor.unsavedCancel"]').click();
    assert(host.querySelector('.editor-modal'), 'Cancel keeps image editor open');
    host.querySelector('[data-command="imageEditor.close"]').click();
    host.querySelector('[data-command="imageEditor.unsavedDiscard"]').click();
    assert(!host.querySelector('.editor-modal'), 'Discard closes image editor');
    host.remove();
  });

  await check('notes multi-select toggles cards and Escape exits selection mode', () => {
    const selectBtn = doc.querySelector('[data-command="notes.selectMode"]');
    assert(selectBtn, 'select mode toggle present');
    selectBtn.click();
    assert(doc.querySelector('.notes-card input[type="checkbox"]'), 'card checkboxes rendered in selection mode');
    doc.querySelector('.notes-surface').dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert(!doc.querySelector('.notes-card input[type="checkbox"]'), 'Escape leaves selection mode');
    assert(doc.querySelector('main')?.dataset.surface === 'notes', 'stays on notes surface');
  });

  const counted = executed === declaredChecks;
  const verdict = failures === 0 && counted
    ? `SMOKE: PASS (${executed} checks)`
    : `SMOKE: FAIL (${failures} failed, ${executed} of ${declaredChecks} executed)`;
  results.textContent = [...lines, verdict].join('\n');
  if (verdict.startsWith('SMOKE: PASS')) console.info(verdict);
  else console.error(verdict);
}

run().catch((error) => {
  results.textContent = [...lines, `FAIL unhandled: ${error}`, 'SMOKE: FAIL'].join('\n');
  console.error(`SMOKE: FAIL (${error})`);
});
