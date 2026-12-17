import { createQrScanSession } from '../app/qr-scanner.js';
import { log } from '../data/log.js';
import { commandButton, element, openNativeDialog } from './components.js';

function statusTextFor(state, strings, invalidMessage) {
  if (state.status === 'starting') return strings.qrStatusStarting;
  if (state.status === 'scanning') {
    if (state.reason === 'newer-major') return strings.qrNewerMajorCode;
    if (state.reason === 'invalid-code') return invalidMessage;
    return strings.qrStatusScanning;
  }
  if (state.status === 'error') {
    if (state.reason === 'denied') return strings.qrCameraDenied;
    if (state.reason === 'no-device') return strings.qrCameraMissing;
    if (state.reason === 'busy') return strings.qrCameraBusy;
    if (state.reason === 'unsupported') return strings.qrCameraUnsupported;
    if (state.reason === 'no-code') return strings.qrNoCodeInImage;
    if (state.reason === 'image-read-failed') return strings.qrImageReadFailed;
    if (state.reason === 'newer-major') return strings.qrNewerMajorCode;
    if (state.reason === 'invalid-code') return invalidMessage;
    return strings.qrCameraFailed;
  }
  return '';
}

export function openQrScannerDialog({
  root,
  title,
  hint,
  strings,
  invalidMessage = strings.qrInvalidExchangeCode,
  reader,
  openCamera,
  stopStream,
  onCandidate,
  onClose = () => {},
}) {
  const doc = root?.ownerDocument ?? globalThis.document;
  const win = doc?.defaultView ?? globalThis.window;

  const video = element('video', {
    id: 'qr-scanner-video',
    class: 'qr-scanner-video',
    autoplay: true,
    muted: true,
    playsinline: true,
  });
  const frame = element('div', { class: 'qr-scanner-frame', 'aria-hidden': 'true' });
  const stage = element('div', { class: 'qr-scanner-stage' }, [video, frame]);
  const statusNode = element('p', {
    id: 'qr-scanner-status',
    class: 'explanation qr-scanner-status',
    role: 'status',
    text: strings.qrStatusStarting,
  });
  const fileInput = element('input', {
    id: 'qr-scanner-image-input',
    type: 'file',
    accept: 'image/*',
    hidden: true,
  });

  let closeDialog = () => {};
  let session = null;
  let cleaned = false;

  const onVisibilityChange = () => {
    if (doc?.hidden) closeDialog();
  };
  const onPageHide = () => {
    closeDialog();
  };

  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    doc?.removeEventListener?.('visibilitychange', onVisibilityChange);
    win?.removeEventListener?.('pagehide', onPageHide);
    session?.stop();
  }

  function renderState(nextState) {
    const showStage = nextState.status === 'scanning' || (nextState.status === 'starting' && nextState.streamActive);
    stage.hidden = !showStage;
    const isError = nextState.status === 'error' || (nextState.status === 'scanning' && Boolean(nextState.reason));
    statusNode.setAttribute('role', isError ? 'alert' : 'status');
    statusNode.textContent = statusTextFor(nextState, strings, invalidMessage);
  }

  const chooseImageButton = commandButton({
    id: 'qr.chooseImage',
    label: strings.qrChooseImage,
    onActivate: () => fileInput.click(),
  });
  const cancelButton = commandButton({
    id: 'qr.cancel',
    label: strings.qrCancel,
    rank: 'secondary',
    onActivate: () => closeDialog(),
  });

  session = createQrScanSession({
    ...(reader ? { reader } : {}),
    ...(openCamera ? { openCamera } : {}),
    ...(stopStream ? { stopStream } : {}),
    onCandidate: async (values) => {
      const verdict = await onCandidate(values);
      if (verdict?.accepted) {
        cleanup();
        closeDialog();
        return { accepted: true };
      }
      return verdict ?? { accepted: false, reason: 'invalid-code' };
    },
    onStateChange: renderState,
  });

  fileInput.addEventListener('change', () => {
    const picked = fileInput.files?.[0] ?? null;
    fileInput.value = '';
    if (picked) {
      Promise.resolve(session.scanImageFile(picked)).catch((error) => log.info(`qr image scan aborted (${error && error.name})`));
    }
  });

  const handle = openNativeDialog({
    root,
    className: 'qr-scanner-dialog',
    title,
    titleId: 'qr-scanner-dialog-title',
    width: 'medium',
    initialFocus: chooseImageButton,
    onClose: () => {
      cleanup();
      onClose();
    },
    body: [
      element('p', { class: 'explanation', text: hint }),
      stage,
      statusNode,
      fileInput,
    ],
    answers: [chooseImageButton, cancelButton],
  });
  closeDialog = handle.close;

  doc?.addEventListener?.('visibilitychange', onVisibilityChange);
  win?.addEventListener?.('pagehide', onPageHide);
  Promise.resolve(session.start(video)).catch((error) => log.info(`qr scanner start aborted (${error && error.name})`));

  return Object.freeze({
    dialog: handle.dialog,
    session,
    close: () => {
      cleanup();
      closeDialog();
    },
  });
}
