import {
  FdSecOutcome,
  isBlockedActiveOrExecutableName,
  MAX_BROWSER_CONTAINER_BYTES,
  openContainer,
  packContainer,
  screenContainerLength,
} from '../data/fdsec-codec.js';
import { log } from '../data/log.js';

// Browser-profile session for FDSEC-FORMAT 1.6 and FDSEC-BEHAVIOUR 1.11 sections 22 and 23:
// - Accepts one explicitly user-selected read-only File snapshot (no directories, no multi-file, no paths).
// - Pre-handoff byte verification before exposing a download URL; originals stay untouched.
// - Explicit download handoff ending at 'Download requested' (never 'Saved' or restored timestamps).
// - Optional in-memory tab-only viewing credential with explicit opt-in, forget, finite idle timeout,
//   clear on first refusal, reload, navigation, and bfcache restore; persistent remember stays disabled.

export const DEFAULT_TAB_PASSWORD_IDLE_MS = 15 * 60 * 1000;

function isSingleFileSnapshot(candidate) {
  if (!candidate || typeof candidate !== 'object') return false;
  if (Array.isArray(candidate)) return false;
  if (typeof candidate.length === 'number' && typeof candidate.item === 'function') return false;
  if (candidate.kind === 'directory' || typeof candidate.getDirectoryHandle === 'function') return false;
  if (typeof candidate.webkitRelativePath === 'string' && candidate.webkitRelativePath.includes('/')) return false;
  return typeof candidate.name === 'string' && typeof candidate.arrayBuffer === 'function';
}

function makeDownloadFile(bytes, name, type = 'application/octet-stream', lastModified = 0) {
  if (typeof File === 'function') {
    return new File([bytes], name, { type, lastModified });
  }
  return new Blob([bytes], { type });
}

function defaultTriggerDownload({ url, filename, doc = globalThis.document }) {
  if (!doc || !doc.body || !url) return false;
  const link = doc.createElement('a');
  link.href = url;
  link.download = filename;
  link.hidden = true;
  doc.body.append(link);
  link.click();
  link.remove();
  return true;
}

export function createFdSecSession({
  onChange = () => {},
  idleMs = DEFAULT_TAB_PASSWORD_IDLE_MS,
  useWorker = typeof globalThis.Worker === 'function',
  workerUrl = null,
  codec = { openContainer, packContainer },
  createObjectUrl = (blob) => globalThis.URL.createObjectURL(blob),
  revokeObjectUrl = (url) => globalThis.URL.revokeObjectURL(url),
  triggerDownload = defaultTriggerDownload,
  setTimer = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimer = (id) => globalThis.clearTimeout(id),
} = {}) {
  // Tab-only viewing credential lives solely in this closure; never persisted, logged, or exported.
  let tabPassword = null;
  let tabTimer = null;
  let activeWorker = null;
  let activeAbort = null;
  let opSeq = 0;

  const state = {
    phase: 'idle', // 'idle' | 'working' | 'ready' | 'requested' | 'error'
    mode: null, // 'pack' | 'unpack' | null
    outcome: null,
    errorKey: null,
    prepared: null,
    hasTabPassword: false,
    tabPasswordNotice: null,
    deviceRememberSupported: false,
    deviceRememberReason: 'fdsecRememberDeviceUnavailable',
    viewerNotice: null,
  };

  function emit(part = 'fdsec') {
    onChange(part);
  }

  function clearTabTimer() {
    if (tabTimer !== null) {
      clearTimer(tabTimer);
      tabTimer = null;
    }
  }

  function armTabTimer() {
    clearTabTimer();
    if (tabPassword === null || !Number.isFinite(idleMs) || idleMs <= 0) return;
    tabTimer = setTimer(() => {
      tabTimer = null;
      if (tabPassword !== null) {
        tabPassword = null;
        state.hasTabPassword = false;
        state.tabPasswordNotice = 'fdsecTabPasswordExpired';
        emit();
      }
    }, idleMs);
  }

  function setTabPassword(secret) {
    tabPassword = String(secret);
    state.hasTabPassword = true;
    state.tabPasswordNotice = null;
    armTabTimer();
    emit();
  }

  function forgetTabPassword(noticeKey = null) {
    const had = tabPassword !== null;
    clearTabTimer();
    tabPassword = null;
    state.hasTabPassword = false;
    state.tabPasswordNotice = noticeKey;
    if (had || noticeKey) emit();
  }

  function revokePrepared() {
    if (state.prepared?.url) {
      try {
        revokeObjectUrl(state.prepared.url);
      } catch (error) {
        log.warn(`object URL revoke failed (${error && error.name})`);
      }
    }
    state.prepared = null;
  }

  function stopWorker() {
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    if (activeWorker) {
      try {
        activeWorker.terminate();
      } catch (error) {
        log.warn(`fdsec worker terminate failed (${error && error.name})`);
      }
      activeWorker = null;
    }
  }

  function runCodecOperation(action, payload) {
    const ticket = ++opSeq;
    stopWorker();
    if (useWorker && typeof globalThis.Worker === 'function') {
      const resolvedUrl = workerUrl ?? new URL('../data/fdsec-worker.js', import.meta.url);
      return new Promise((resolve, reject) => {
        let settled = false;
        const worker = new globalThis.Worker(resolvedUrl, { type: 'classic' });
        activeWorker = worker;
        const finish = (fn, value) => {
          if (settled) return;
          settled = true;
          if (activeWorker === worker) activeWorker = null;
          try {
            worker.terminate();
          } catch (error) {
            log.warn(`fdsec worker cleanup failed (${error && error.name})`);
          }
          fn(value);
        };
        worker.addEventListener('message', (event) => {
          const msg = event.data || {};
          if (msg.id !== ticket) return;
          if (msg.ok) finish(resolve, msg.result);
          else finish(reject, new Error(msg.error || 'WorkerError'));
        });
        worker.addEventListener('error', () => {
          finish(reject, new Error('WorkerError'));
        });
        const transfer = payload.bytes instanceof Uint8Array ? [payload.bytes.buffer] : [];
        worker.postMessage({ id: ticket, action, payload }, transfer);
      });
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    activeAbort = controller;
    if (action === 'open') {
      return codec.openContainer(payload.bytes, payload.credential, {
        maxPlaintextBytes: payload.maxPlaintextBytes,
        signal: controller?.signal ?? null,
      }).finally(() => {
        if (activeAbort === controller) activeAbort = null;
      });
    }
    return codec.packContainer({
      name: payload.name,
      bytes: payload.bytes,
      credential: payload.credential,
      lastModifiedMs: payload.lastModifiedMs,
      randomNameless: payload.randomNameless,
      signal: controller?.signal ?? null,
    }).finally(() => {
      if (activeAbort === controller) activeAbort = null;
    });
  }

  function mapOutcomeErrorKey(outcome) {
    if (outcome === FdSecOutcome.WRONG_CREDENTIAL_OR_TAMPER) return 'fdsecOutcomeWrongOrTamper';
    if (outcome === FdSecOutcome.DAMAGED) return 'fdsecOutcomeDamaged';
    if (outcome === FdSecOutcome.UNSUPPORTED) return 'fdsecOutcomeUnsupported';
    if (outcome === FdSecOutcome.LIMIT_EXCEEDED) return 'fdsecOutcomeLimitExceeded';
    if (outcome === FdSecOutcome.CANCELLED) return 'fdsecOutcomeCancelled';
    return 'fdsecOutcomeFailed';
  }

  return {
    state,
    maxBytes: MAX_BROWSER_CONTAINER_BYTES,
    hasTabPassword() {
      return tabPassword !== null;
    },
    forgetTabPassword(noticeKey = 'fdsecTabPasswordCleared') {
      forgetTabPassword(noticeKey);
    },
    clearPrepared() {
      revokePrepared();
      if (state.phase === 'ready' || state.phase === 'requested' || state.phase === 'error') {
        state.phase = 'idle';
        state.mode = null;
        state.outcome = null;
        state.errorKey = null;
        emit();
      }
    },
    cancelOperation() {
      const wasWorking = state.phase === 'working';
      opSeq += 1;
      stopWorker();
      revokePrepared();
      if (wasWorking) {
        state.phase = 'idle';
        state.outcome = FdSecOutcome.CANCELLED;
        state.errorKey = 'fdsecOutcomeCancelled';
        emit();
      }
    },
    screenFile(file) {
      if (!isSingleFileSnapshot(file)) return { ok: false, errorKey: 'fdsecSingleFileRequired' };
      if (file.size > MAX_BROWSER_CONTAINER_BYTES) return { ok: false, errorKey: 'fdsecOutcomeLimitExceeded' };
      return screenContainerLength(file.size);
    },
    async packFile({
      file,
      password = '',
      confirmPassword = '',
      confirmObfuscation = false,
      confirmRepack = false,
      randomNameless = false,
    } = {}) {
      if (!isSingleFileSnapshot(file)) {
        state.phase = 'error';
        state.mode = 'pack';
        state.errorKey = 'fdsecSingleFileRequired';
        emit();
        return { outcome: 'rejected', errorKey: state.errorKey };
      }
      const cred = String(password ?? '');
      const confirm = String(confirmPassword ?? '');
      if (cred !== confirm) {
        state.phase = 'error';
        state.mode = 'pack';
        state.errorKey = 'fdsecPasswordMismatch';
        emit();
        return { outcome: 'rejected', errorKey: state.errorKey };
      }
      if (cred.length === 0 && !confirmObfuscation) {
        state.phase = 'error';
        state.mode = 'pack';
        state.errorKey = 'fdsecEmptyPasswordConfirmRequired';
        emit();
        return { outcome: 'rejected', errorKey: state.errorKey };
      }
      if (file.name.toLowerCase().endsWith('.fd-sec') && !confirmRepack) {
        state.phase = 'error';
        state.mode = 'pack';
        state.errorKey = 'fdsecRepackConfirmRequired';
        emit();
        return { outcome: 'rejected', errorKey: state.errorKey };
      }
      if (Number(file.size) > MAX_BROWSER_CONTAINER_BYTES) {
        state.phase = 'error';
        state.mode = 'pack';
        state.outcome = FdSecOutcome.LIMIT_EXCEEDED;
        state.errorKey = 'fdsecOutcomeLimitExceeded';
        emit();
        return { outcome: FdSecOutcome.LIMIT_EXCEEDED, errorKey: state.errorKey };
      }

      const mySeq = opSeq + 1;
      revokePrepared();
      state.phase = 'working';
      state.mode = 'pack';
      state.outcome = null;
      state.errorKey = null;
      emit();

      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (mySeq !== opSeq + 1) return { outcome: FdSecOutcome.CANCELLED };
        const res = await runCodecOperation('pack', {
          name: file.name,
          bytes,
          credential: cred,
          lastModifiedMs: Number(file.lastModified || 0),
          randomNameless: Boolean(randomNameless),
        });
        if (opSeq !== mySeq) {
          if (res?.bytes instanceof Uint8Array) res.bytes.fill(0);
          return { outcome: FdSecOutcome.CANCELLED };
        }
        if (res.outcome !== FdSecOutcome.OK) {
          state.phase = 'error';
          state.outcome = res.outcome;
          state.errorKey = mapOutcomeErrorKey(res.outcome);
          emit();
          return { outcome: res.outcome, errorKey: state.errorKey };
        }
        const blob = new Blob([res.bytes], { type: 'application/octet-stream' });
        const url = createObjectUrl(blob);
        state.phase = 'ready';
        state.outcome = FdSecOutcome.OK;
        state.errorKey = null;
        state.prepared = {
          mode: 'pack',
          filename: res.suggestedFilename,
          sealedName: res.sealedName,
          size: res.size,
          inputSize: res.inputSize,
          inputDigestHex: res.inputDigestHex,
          containerDigestHex: res.containerDigestHex,
          obfuscationOnly: res.obfuscationOnly,
          executableBlocked: false,
          url,
          downloadCount: 0,
        };
        emit();
        return { outcome: FdSecOutcome.OK, prepared: state.prepared };
      } catch (error) {
        log.warn(`fdsec pack failed (${error && error.name})`);
        state.phase = 'error';
        state.outcome = FdSecOutcome.DAMAGED;
        state.errorKey = 'fdsecOutcomeFailed';
        emit();
        return { outcome: FdSecOutcome.DAMAGED, errorKey: state.errorKey };
      }
    },
    async unpackFile({ file, password = '' } = {}) {
      if (!isSingleFileSnapshot(file)) {
        state.phase = 'error';
        state.mode = 'unpack';
        state.errorKey = 'fdsecSingleFileRequired';
        emit();
        return { outcome: 'rejected', errorKey: state.errorKey };
      }
      if (Number(file.size) > MAX_BROWSER_CONTAINER_BYTES) {
        state.phase = 'error';
        state.mode = 'unpack';
        state.outcome = FdSecOutcome.LIMIT_EXCEEDED;
        state.errorKey = 'fdsecOutcomeLimitExceeded';
        emit();
        return { outcome: FdSecOutcome.LIMIT_EXCEEDED, errorKey: state.errorKey };
      }
      const screen = screenContainerLength(file.size);
      if (!screen.ok) {
        state.phase = 'error';
        state.mode = 'unpack';
        state.outcome = FdSecOutcome.DAMAGED;
        state.errorKey = 'fdsecOutcomeDamagedLength';
        emit();
        return { outcome: FdSecOutcome.DAMAGED, errorKey: state.errorKey };
      }

      const mySeq = opSeq + 1;
      revokePrepared();
      state.phase = 'working';
      state.mode = 'unpack';
      state.outcome = null;
      state.errorKey = null;
      emit();

      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (mySeq !== opSeq + 1) return { outcome: FdSecOutcome.CANCELLED };
        // Unpack ALWAYS uses the freshly supplied password, never the tab viewing password (§22.2).
        const res = await runCodecOperation('open', {
          bytes,
          credential: String(password ?? ''),
          maxPlaintextBytes: MAX_BROWSER_CONTAINER_BYTES,
        });
        if (opSeq !== mySeq) {
          if (res?.bytes instanceof Uint8Array) res.bytes.fill(0);
          return { outcome: FdSecOutcome.CANCELLED };
        }
        if (res.outcome !== FdSecOutcome.OK) {
          state.phase = 'error';
          state.outcome = res.outcome;
          state.errorKey = mapOutcomeErrorKey(res.outcome);
          emit();
          return { outcome: res.outcome, errorKey: state.errorKey };
        }
        const executableBlocked = isBlockedActiveOrExecutableName(res.name);
        const blob = new Blob([res.bytes], { type: 'application/octet-stream' });
        const url = createObjectUrl(blob);
        res.bytes.fill(0);
        state.phase = 'ready';
        state.outcome = FdSecOutcome.OK;
        state.errorKey = null;
        state.prepared = {
          mode: 'unpack',
          filename: res.name,
          size: res.size,
          digestHex: res.digestHex,
          obfuscationOnly: res.obfuscationOnly,
          executableBlocked,
          url,
          downloadCount: 0,
        };
        emit();
        return { outcome: FdSecOutcome.OK, prepared: state.prepared };
      } catch (error) {
        log.warn(`fdsec unpack failed (${error && error.name})`);
        state.phase = 'error';
        state.outcome = FdSecOutcome.DAMAGED;
        state.errorKey = 'fdsecOutcomeFailed';
        emit();
        return { outcome: FdSecOutcome.DAMAGED, errorKey: state.errorKey };
      }
    },
    requestDownload() {
      const prep = state.prepared;
      if (!prep || !prep.url || (state.phase !== 'ready' && state.phase !== 'requested')) {
        return { ok: false, errorKey: 'fdsecNoPreparedDownload' };
      }
      const triggered = triggerDownload({ url: prep.url, filename: prep.filename });
      if (!triggered) {
        state.errorKey = 'fdsecDownloadBlocked';
        emit();
        return { ok: false, errorKey: state.errorKey };
      }
      prep.downloadCount += 1;
      state.phase = 'requested';
      state.errorKey = null;
      emit();
      return { ok: true, filename: prep.filename, downloadCount: prep.downloadCount };
    },
    async openForViewing({
      file,
      password = '',
      useSavedTabPassword = false,
      optInTabPassword = false,
    } = {}) {
      if (!isSingleFileSnapshot(file)) {
        return { outcome: 'rejected', errorKey: 'fdsecSingleFileRequired' };
      }
      if (Number(file.size) > MAX_BROWSER_CONTAINER_BYTES) {
        return { outcome: FdSecOutcome.LIMIT_EXCEEDED, errorKey: 'fdsecOutcomeLimitExceeded' };
      }
      const screen = screenContainerLength(file.size);
      if (!screen.ok) {
        return { outcome: FdSecOutcome.DAMAGED, errorKey: 'fdsecOutcomeDamagedLength' };
      }
      const usedTab = Boolean(useSavedTabPassword && tabPassword !== null);
      if (useSavedTabPassword && tabPassword === null) {
        return { outcome: 'needs-password' };
      }
      const secret = usedTab ? tabPassword : String(password ?? '');
      const bytes = new Uint8Array(await file.arrayBuffer());
      const res = await runCodecOperation('open', {
        bytes,
        credential: secret,
        maxPlaintextBytes: MAX_BROWSER_CONTAINER_BYTES,
      });

      if (res.outcome !== FdSecOutcome.OK) {
        if (usedTab && res.outcome === FdSecOutcome.WRONG_CREDENTIAL_OR_TAMPER) {
          forgetTabPassword('fdsecTabPasswordForgotten');
          return {
            outcome: res.outcome,
            errorKey: mapOutcomeErrorKey(res.outcome),
            tabPasswordForgotten: true,
          };
        }
        return { outcome: res.outcome, errorKey: mapOutcomeErrorKey(res.outcome) };
      }

      if (isBlockedActiveOrExecutableName(res.name)) {
        res.bytes.fill(0);
        return {
          outcome: 'blocked-active-preview',
          errorKey: 'fdsecActivePreviewBlocked',
          name: res.name,
        };
      }

      if (usedTab) armTabTimer();
      else if (optInTabPassword) setTabPassword(secret);

      const decryptedFile = makeDownloadFile(
        res.bytes,
        res.name,
        'application/octet-stream',
        res.timestamps?.modifiedAt ?? 0,
      );
      res.bytes.fill(0);
      return {
        outcome: FdSecOutcome.OK,
        name: res.name,
        size: res.size,
        digestHex: res.digestHex,
        obfuscationOnly: res.obfuscationOnly,
        containerName: file.name,
        file: decryptedFile,
      };
    },
    onRouteLeave() {
      forgetTabPassword(null);
      stopWorker();
      revokePrepared();
      state.phase = 'idle';
      state.mode = null;
      state.outcome = null;
      state.errorKey = null;
    },
    onPageHide() {
      forgetTabPassword(null);
      stopWorker();
      revokePrepared();
      state.phase = 'idle';
      state.mode = null;
      state.outcome = null;
      state.errorKey = null;
    },
    onPageShow(persisted = false) {
      if (persisted) {
        forgetTabPassword(null);
        stopWorker();
        revokePrepared();
        state.phase = 'idle';
        state.mode = null;
        state.outcome = null;
        state.errorKey = null;
      }
    },
    dispose() {
      stopWorker();
      revokePrepared();
      forgetTabPassword(null);
    },
  };
}
