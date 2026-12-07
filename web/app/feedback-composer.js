import { createZip } from '../data/zip-store.js';

// Feedback composer state and bundling (F164).
// Supports free text, image attachments (picker, paste, camera), optional voice note, and optional
// redacted diagnostic log ZIP. Keeps the form populated after handoff until explicitly cleared.

export const MAX_FEEDBACK_IMAGES = 8;
export const MAX_FEEDBACK_ATTACHMENT_BYTES = 10 * 1024 * 1024;

function pad(value, width = 2) {
  return String(value).padStart(width, '0');
}

export function feedbackBundleFileName(now = new Date()) {
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `FastMediaSorterForWeb-feedback-${stamp}.zip`;
}

function makeAttachmentId(prefix, seq) {
  return `${prefix}-${seq}`;
}

function isImageFile(file) {
  if (!file) return false;
  const type = String(file.type ?? '').toLowerCase();
  if (type.startsWith('image/')) return true;
  const name = String(file.name ?? '').toLowerCase();
  return /\.(png|jpe?g|gif|webp|bmp|avif|svg)$/.test(name);
}

export function createFeedbackComposer({ now = () => new Date() } = {}) {
  let seq = 0;
  let state = {
    text: '',
    images: [],
    voiceNote: null,
    logArchive: null,
    logState: 'none',
    statusKey: '',
    statusParams: {},
  };

  function getState() {
    return {
      text: state.text,
      images: [...state.images],
      voiceNote: state.voiceNote,
      logArchive: state.logArchive,
      logState: state.logState,
      statusKey: state.statusKey,
      statusParams: { ...state.statusParams },
      canSubmit: state.text.trim().length > 0
        || state.images.length > 0
        || state.voiceNote !== null
        || state.logArchive !== null,
    };
  }

  return {
    getState,
    setText(value) {
      state.text = String(value ?? '');
      return getState();
    },
    setStatus(statusKey, statusParams = {}) {
      state.statusKey = statusKey || '';
      state.statusParams = statusParams || {};
      return getState();
    },
    addImageFiles(fileList) {
      const incoming = Array.from(fileList ?? []);
      const added = [];
      const rejected = [];
      for (const file of incoming) {
        if (!isImageFile(file)) {
          rejected.push({ name: file?.name || 'file', reason: 'not-image' });
          continue;
        }
        if (state.images.length >= MAX_FEEDBACK_IMAGES) {
          rejected.push({ name: file.name || 'image', reason: 'too-many' });
          continue;
        }
        if ((file.size ?? 0) > MAX_FEEDBACK_ATTACHMENT_BYTES) {
          rejected.push({ name: file.name || 'image', reason: 'too-large' });
          continue;
        }
        seq += 1;
        const item = {
          id: makeAttachmentId('img', seq),
          name: file.name || `image-${seq}.png`,
          size: file.size ?? 0,
          type: file.type || 'image/png',
          file,
        };
        state.images.push(item);
        added.push(item);
      }
      return { added, rejected, state: getState() };
    },
    removeImage(id) {
      state.images = state.images.filter((item) => item.id !== id);
      return getState();
    },
    setVoiceNote(file, durationMs = 0) {
      if (!file) return { ok: false, reason: 'missing' };
      if ((file.size ?? 0) > MAX_FEEDBACK_ATTACHMENT_BYTES) {
        return { ok: false, reason: 'too-large' };
      }
      seq += 1;
      state.voiceNote = {
        id: makeAttachmentId('voice', seq),
        name: file.name || `feedback-voice-${seq}.webm`,
        size: file.size ?? 0,
        type: file.type || 'audio/webm',
        durationMs: Math.max(0, Math.floor(Number(durationMs) || 0)),
        file,
      };
      return { ok: true, state: getState() };
    },
    removeVoiceNote() {
      state.voiceNote = null;
      return getState();
    },
    attachLogs({ buildPreview } = {}) {
      if (typeof buildPreview !== 'function') {
        state.logArchive = null;
        state.logState = 'failed';
        return { ok: false, reason: 'failed', state: getState() };
      }
      try {
        const preview = buildPreview();
        if (!preview || !preview.hasLogs) {
          state.logArchive = null;
          state.logState = 'empty';
          return { ok: false, reason: 'empty', state: getState() };
        }
        const FileCtor = globalThis.File;
        const blobOrFile = typeof FileCtor === 'function'
          ? new FileCtor([preview.bytes], preview.filename, { type: 'application/zip' })
          : { name: preview.filename, size: preview.byteLength, type: 'application/zip', bytes: preview.bytes };
        state.logArchive = {
          name: preview.filename,
          size: preview.byteLength,
          bytes: preview.bytes,
          file: blobOrFile,
        };
        state.logState = 'attached';
        return { ok: true, state: getState() };
      } catch {
        state.logArchive = null;
        state.logState = 'failed';
        return { ok: false, reason: 'failed', state: getState() };
      }
    },
    removeLogs() {
      state.logArchive = null;
      state.logState = 'none';
      return getState();
    },
    canSubmit() {
      return getState().canSubmit;
    },
    // Builds share files and a single downloadable ZIP bundle while retaining the form contents.
    async buildHandoffBundle({ now: customNow = now } = {}) {
      if (!this.canSubmit()) {
        return { ok: false, reason: 'empty-form' };
      }
      const when = customNow();
      const files = [];
      const zipEntries = [];
      const trimmed = state.text.trim();
      if (trimmed) {
        zipEntries.push({ name: 'feedback.txt', data: `${trimmed}\n` });
      }
      for (const img of state.images) {
        files.push(img.file);
        const bytes = img.file?.arrayBuffer
          ? new Uint8Array(await img.file.arrayBuffer())
          : new Uint8Array(0);
        zipEntries.push({ name: `images/${img.name}`, data: bytes });
      }
      if (state.voiceNote) {
        files.push(state.voiceNote.file);
        const bytes = state.voiceNote.file?.arrayBuffer
          ? new Uint8Array(await state.voiceNote.file.arrayBuffer())
          : new Uint8Array(0);
        zipEntries.push({ name: `voice/${state.voiceNote.name}`, data: bytes });
      }
      if (state.logArchive) {
        files.push(state.logArchive.file);
        zipEntries.push({ name: state.logArchive.name, data: state.logArchive.bytes });
      }
      const zipFilename = feedbackBundleFileName(when);
      const zipBytes = createZip(zipEntries, when);
      const attachmentNames = [
        ...state.images.map((i) => i.name),
        ...(state.voiceNote ? [state.voiceNote.name] : []),
        ...(state.logArchive ? [state.logArchive.name] : []),
      ];
      const mailBodyParts = [];
      if (trimmed) mailBodyParts.push(trimmed);
      if (attachmentNames.length > 0) {
        mailBodyParts.push(`Attachments (${attachmentNames.length}): ${attachmentNames.join(', ')}`);
      }
      return {
        ok: true,
        files,
        text: trimmed,
        zipFilename,
        zipBytes,
        mailSubject: 'FastMediaSorter for Web - Feedback',
        mailBody: mailBodyParts.join('\n\n'),
      };
    },
    clear() {
      state = {
        text: '',
        images: [],
        voiceNote: null,
        logArchive: null,
        logState: 'none',
        statusKey: '',
        statusParams: {},
      };
      return getState();
    },
  };
}
