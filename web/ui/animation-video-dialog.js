import {
  convertAnimationToMp4,
  mp4ReplacementName,
  probeAnimationToMp4Support,
  replaceAnimationWithMp4,
  selectFreeMp4TargetName,
} from '../data/animation-mp4.js';
import { saveCaptureViaPicker, handoffCaptureViaDownload } from '../data/capture-output.js';
import { saveBytes } from '../data/file-download.js';
import { commandButton, element } from './components.js';

// Animated WebP / APNG / GIF -> H.264 MP4 replacement dialog (matrix row 97, F097): prompts for
// alpha flattening when transparency is detected, requires explicit replacement confirmation,
// verifies non-empty H.264 MP4 output before deleting the original, or downloads safely when
// folder write access is absent.

function fill(text, values) {
  return String(text ?? '').replace(/\{(\w+)\}/gu, (match, name) => String(values[name] ?? match));
}

function parseHexRgb(hex) {
  const m = /^#([0-9a-f]{6})$/iu.exec(String(hex || ''));
  if (!m) return [0, 0, 0];
  return [
    parseInt(m[1].slice(0, 2), 16),
    parseInt(m[1].slice(2, 4), 16),
    parseInt(m[1].slice(4, 6), 16),
  ];
}

export function openAnimationVideoDialog({
  host,
  file,
  detection,
  sourceDirectory = null,
  strings = null,
  editorStrings,
  allocator = null,
  onReplaced = null,
  onClose = null,
}) {
  const es = editorStrings;
  const canReplaceOriginal = Boolean(sourceDirectory && typeof sourceDirectory.getFileHandle === 'function');
  // fixed-colour: default alpha flattening matte colour
  let bgHex = '#000000';
  let busy = false;
  let plannedTargetName = mp4ReplacementName(file?.name || 'animation');

  const statusLine = element('p', { class: 'editor-note-banner', role: 'status', hidden: true });
  const confirmNote = canReplaceOriginal
    ? element('p', {
        class: 'explanation',
        text: fill(es.videoConfirmReplaceDetailed, { original: file?.name || '', target: plannedTargetName }),
      })
    : null;
  // fixed-colour: alpha flattening background colour input
  const colorInput = element('input', { id: 'video-bg-color', type: 'color', value: '#000000' });
  colorInput.addEventListener('input', () => { bgHex = colorInput.value; });

  const startBtn = commandButton({
    id: 'videoConvert.start',
    label: canReplaceOriginal ? es.videoConvertStart : es.videoConvertSaveCopy,
    rank: canReplaceOriginal ? 'danger' : 'primary',
    onActivate: runConversion,
  });
  const closeBtn = commandButton({
    id: 'videoConvert.close',
    label: strings?.cancel || es.closeEditor,
    rank: 'secondary',
    onActivate: () => {
      backdrop.remove();
      onClose?.();
    },
  });

  if (canReplaceOriginal && file?.name) {
    selectFreeMp4TargetName(sourceDirectory, file.name)
      .then((freeName) => {
        if (!freeName || !confirmNote || !confirmNote.isConnected) return;
        plannedTargetName = freeName;
        confirmNote.textContent = fill(es.videoConfirmReplaceDetailed, { original: file.name, target: plannedTargetName });
      })
      .catch(() => {
        // Keep initial target name preview if directory probe fails.
      });
  }

  async function runConversion() {
    if (busy || !file) return;
    busy = true;
    startBtn.disabled = true;
    try {
      const support = await probeAnimationToMp4Support();
      if (!support.supported) {
        statusLine.textContent = es.videoUnsupportedReason;
        statusLine.hidden = false;
        return;
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const res = await convertAnimationToMp4({
        bytes,
        mime: file.type || (detection.format === 'gif' ? 'image/gif' : detection.format === 'apng' ? 'image/png' : 'image/webp'),
        backgroundColor: parseHexRgb(bgHex),
        onProgress: ({ done, total }) => {
          statusLine.textContent = fill(es.videoConverting, { done, total });
          statusLine.hidden = false;
        },
      });
      if (canReplaceOriginal) {
        const rep = await replaceAnimationWithMp4({
          sourceDirectory,
          originalName: file.name,
          targetName: plannedTargetName,
          mp4Bytes: res.mp4Bytes,
          expectedFrameCount: res.expectedFrameCount,
          expectedDurationSec: res.expectedDurationSec,
          fps: res.fps,
          confirmedDeleteOriginal: true,
        });
        if (rep.ok && rep.outcome === 'replaced') {
          statusLine.textContent = fill(es.videoReplaced, { original: file.name, target: rep.targetName });
          statusLine.hidden = false;
          onReplaced?.(rep);
        } else if (rep.ok && rep.outcome === 'encoded-unverified') {
          statusLine.textContent = fill(es.videoEncodedUnverified, { original: file.name, target: rep.targetName });
          statusLine.hidden = false;
          onReplaced?.(rep);
        } else if (rep.outcome === 'delete-original-failed') {
          statusLine.textContent = fill(es.videoDeleteOriginalFailed, { original: file.name, target: rep.targetName });
          statusLine.hidden = false;
          onReplaced?.(rep);
        } else if (rep.outcome === 'verification-failed') {
          statusLine.textContent = fill(es.videoVerificationFailed, { original: file.name });
          statusLine.hidden = false;
        } else {
          statusLine.textContent = es.videoFailed;
          statusLine.hidden = false;
        }
        return;
      }

      const targetName = mp4ReplacementName(file.name);
      const picked = await saveCaptureViaPicker({
        bytes: res.mp4Bytes,
        suggestedName: targetName,
        mime: 'video/mp4',
        ext: '.mp4',
        description: 'MP4 Video',
      });
      if (picked.ok) {
        statusLine.textContent = fill(es.videoSavedPicker, { name: picked.name });
        statusLine.hidden = false;
        return;
      }
      if (!picked.cancelled) {
        const dl = await handoffCaptureViaDownload({
          bytes: res.mp4Bytes,
          suggestedName: targetName,
          mime: 'video/mp4',
          allocator,
          saveBytesFn: saveBytes,
        });
        statusLine.textContent = fill(es.videoSavedPicker, { name: dl.suggestedName });
        statusLine.hidden = false;
      }
    } catch {
      statusLine.textContent = es.videoFailed;
      statusLine.hidden = false;
    } finally {
      busy = false;
      startBtn.disabled = false;
    }
  }

  const dialog = element('div', {
    class: 'editor-modal uk-dialog',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': es.videoConvertTitle,
    'data-width': 'medium',
  }, [
    element('div', { class: 'editor-header uk-dialog-caption' }, [
      element('h2', { class: 'editor-title uk-dialog-title', text: es.videoConvertTitle }),
      closeBtn,
    ]),
    element('div', { class: 'uk-dialog-body' }, [
      detection.hasAlpha ? element('p', { class: 'editor-note-banner', text: es.videoAlphaWarning }) : null,
      detection.hasAlpha ? element('div', { class: 'local-field' }, [element('label', { for: 'video-bg-color', text: es.videoBgLabel }), colorInput]) : null,
      confirmNote,
      statusLine,
    ]),
    element('div', { class: 'command-row uk-answer-row' }, [closeBtn, startBtn]),
  ]);

  const backdrop = element('div', { class: 'editor-modal-backdrop uk-dialog-overlay', 'data-open': '' }, [dialog]);
  dialog.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      backdrop.remove();
      onClose?.();
    }
  });
  host.append(backdrop);
  closeBtn.focus();

  return {
    close() {
      backdrop.remove();
      onClose?.();
    },
  };
}
