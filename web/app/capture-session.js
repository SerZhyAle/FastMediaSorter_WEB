import {
  captureCapabilities,
  copyPngToClipboard,
  listVideoDevices,
  openCameraStream,
  openDisplayStream,
  openMicrophoneStream,
  requestGpsFix,
  stopMediaStream,
} from '../data/capture-devices.js';
import {
  createOrdinalAllocator,
  formatCaptureName,
  handoffCaptureViaDownload,
  insertPngTimeChunk,
  saveCaptureViaPicker,
} from '../data/capture-output.js';
import { saveBytes } from '../data/file-download.js';
import {
  GPS_DEFAULT_POLICY,
  buildExifWithGps,
  injectExifIntoJpeg,
} from '../data/image-codecs.js';
import { log } from '../data/log.js';
import {
  detectContainerFormat,
  stampMp4CreationTime,
  validateRecordingBytes,
} from '../data/mp4-inspector.js';
import { computePhotoCropRect } from './capture-geometry.js';
import { loadCaptureSettings, saveCaptureSettings } from './capture-settings.js';

// Application session for Capture (matrix rows 104-107, 161; CAPTURE-OUTPUT 0.13):
// manages camera preview/photo/video, voice note, screenshot, screen recording,
// strict MP4/M4A verification, incremental recovery staging, and save/download hand-off.

function defaultEncodeCanvas(canvas, mime, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('canvas-encode-failed'));
        return;
      }
      blob.arrayBuffer().then((buf) => resolve(new Uint8Array(buf)), reject);
    }, mime, quality);
  });
}

function defaultDrawStillFrame({ videoElement, rect, mime, quality }) {
  const doc = globalThis.document;
  if (!doc || !videoElement || !(videoElement.videoWidth > 0 && videoElement.videoHeight > 0)) {
    throw new Error('no-video-frame');
  }
  const canvas = doc.createElement('canvas');
  canvas.width = rect.width;
  canvas.height = rect.height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(videoElement, rect.left, rect.top, rect.width, rect.height, 0, 0, rect.width, rect.height);
  return defaultEncodeCanvas(canvas, mime, quality);
}

function recordingRequirementFor(kind, withAudio) {
  if (kind === 'audio') return { field: 'audioOnly', mimeField: 'audioOnlyMime', ext: '.m4a', mime: 'audio/mp4' };
  if (withAudio) return { field: 'videoWithAudio', mimeField: 'videoWithAudioMime', ext: '.mp4', mime: 'video/mp4' };
  return { field: 'videoOnly', mimeField: 'videoOnlyMime', ext: '.mp4', mime: 'video/mp4' };
}

export function createCaptureSession({
  recoveryStore,
  allocator = null,
  win = globalThis.window,
  now = () => new Date(),
  onChange = () => {},
  renderFrameFn = null,
} = {}) {
  const ordAllocator = allocator ?? createOrdinalAllocator();
  let settings = loadCaptureSettings();
  let capabilities = captureCapabilities(win);
  let activeTab = 'camera'; // 'camera' | 'voice' | 'screen'
  let videoDevices = [];
  let previewStream = null;
  let recordingState = null; // { id, kind, startDate, elapsedMs, timer, recorder, stream, ownsStream, mimeType, expectAudio, stopPromise }
  let latestArtifact = null; // { id, kind, filename, mime, ext, bytes, size, audioAbsent, noticeKey, gpsStatus, pendingConfirmation, complete }
  let recoveryList = [];
  let lastStatus = null; // { code, params }
  let busy = false;
  let disposed = false;

  function emit() {
    if (!disposed) onChange(api.snapshot());
  }

  function setStatus(code, params = {}) {
    lastStatus = code ? { code, params } : null;
  }

  async function refreshRecoveryList() {
    if (!recoveryStore) {
      recoveryList = [];
      return;
    }
    const all = await recoveryStore.listSessions();
    recoveryList = all.filter((item) => item.status !== 'confirmed');
  }

  function updateSettings(patch) {
    settings = saveCaptureSettings({ ...settings, ...patch });
    emit();
    return settings;
  }

  async function init() {
    capabilities = captureCapabilities(win);
    await refreshRecoveryList();
    emit();
  }

  async function refreshDevices() {
    videoDevices = await listVideoDevices(win);
    if (!settings.deviceId && videoDevices.length > 0) {
      settings = saveCaptureSettings({ ...settings, deviceId: videoDevices[0].deviceId });
    }
    emit();
    return videoDevices;
  }

  async function startCamera() {
    capabilities = captureCapabilities(win);
    if (!capabilities.camera) {
      setStatus('cameraUnavailable');
      emit();
      return { ok: false, reason: 'unsupported' };
    }
    stopCamera();
    const res = await openCameraStream({
      deviceId: settings.deviceId,
      facingMode: settings.facingMode,
      audio: settings.cameraAudioEnabled,
      win,
    });
    if (!res.ok) {
      setStatus(`cameraError:${res.reason}`);
      emit();
      return res;
    }
    previewStream = res.stream;
    await refreshDevices();
    setStatus('cameraReady');
    emit();
    return { ok: true, stream: previewStream };
  }

  function stopCamera() {
    if (previewStream) {
      stopMediaStream(previewStream);
      previewStream = null;
      emit();
    }
  }

  async function selectLens(deviceId) {
    updateSettings({ deviceId });
    if (previewStream) return startCamera();
    return { ok: true };
  }

  async function capturePhoto(videoElement) {
    if (busy || recordingState) return { ok: false, reason: 'busy' };
    if (!videoElement || !(videoElement.videoWidth > 0 && videoElement.videoHeight > 0)) {
      setStatus('cameraNotStarted');
      emit();
      return { ok: false, reason: 'no-video' };
    }
    busy = true;
    emit();
    try {
      const startDate = now();
      const rect = computePhotoCropRect({
        sourceWidth: videoElement.videoWidth,
        sourceHeight: videoElement.videoHeight,
        aspect: settings.aspectRatio,
        zoom: settings.zoom,
      });

      const encoder = renderFrameFn ?? defaultDrawStillFrame;
      const rawJpeg = await encoder({ videoElement, rect, mime: 'image/jpeg', quality: 0.92 });

      let gps = null;
      let gpsStatus = 'disabled';
      if (settings.geotagEnabled) {
        const gpsRes = await requestGpsFix({ policy: GPS_DEFAULT_POLICY, win, now: () => now().getTime() });
        if (gpsRes.ok) {
          gps = gpsRes.fix;
          gpsStatus = 'attached';
        } else {
          gpsStatus = `skipped:${gpsRes.reason}`;
        }
      }

      const exifTiff = buildExifWithGps({ date: startDate, gps });
      const finalBytes = injectExifIntoJpeg(rawJpeg, exifTiff);
      const baseName = formatCaptureName({ kind: 'photo', ext: '.jpg', date: startDate });
      const allocated = await ordAllocator.allocate(baseName);
      const id = `photo-${startDate.getTime()}-${allocated.ordinal}`;

      latestArtifact = {
        id,
        kind: 'photo',
        filename: allocated.name,
        mime: 'image/jpeg',
        ext: '.jpg',
        bytes: finalBytes,
        size: finalBytes.byteLength,
        captureDate: startDate,
        audioAbsent: false,
        gpsStatus,
        scenario: settings.scenario,
        complete: true,
        pendingConfirmation: false,
      };
      setStatus(gpsStatus.startsWith('skipped:') ? 'photoCapturedNoGps' : 'photoCaptured', {
        name: allocated.name,
        gpsReason: gpsStatus.replace('skipped:', ''),
      });
      return { ok: true, artifact: latestArtifact };
    } catch (error) {
      log.warn(`photo capture failed (${error && error.message})`);
      setStatus('captureFailed');
      return { ok: false, reason: error?.message || 'failed' };
    } finally {
      busy = false;
      emit();
    }
  }

  async function captureScreenshot(videoElement = null) {
    if (busy || recordingState) return { ok: false, reason: 'busy' };
    capabilities = captureCapabilities(win);
    if (!capabilities.screenCapture && !videoElement) {
      setStatus('screenUnavailable');
      emit();
      return { ok: false, reason: 'unsupported' };
    }
    busy = true;
    emit();
    let ownedStream = null;
    let tempVideo = null;
    try {
      const startDate = now();
      let sourceVideo = videoElement;
      if (!sourceVideo) {
        const opened = await openDisplayStream({ withAudio: false, win });
        if (!opened.ok) {
          setStatus(`screenError:${opened.reason}`);
          return opened;
        }
        ownedStream = opened.stream;
        const doc = win?.document ?? globalThis.document;
        tempVideo = doc.createElement('video');
        tempVideo.muted = true;
        tempVideo.playsInline = true;
        tempVideo.srcObject = ownedStream;
        await tempVideo.play();
        if (!(tempVideo.videoWidth > 0 && tempVideo.videoHeight > 0)) {
          await new Promise((resolve) => {
            tempVideo.onloadedmetadata = resolve;
            setTimeout(resolve, 500);
          });
        }
        sourceVideo = tempVideo;
      }

      const rect = { left: 0, top: 0, width: sourceVideo.videoWidth, height: sourceVideo.videoHeight };
      const encoder = renderFrameFn ?? defaultDrawStillFrame;
      const rawPng = await encoder({ videoElement: sourceVideo, rect, mime: 'image/png', quality: 1 });
      const finalBytes = insertPngTimeChunk(rawPng, startDate);
      const baseName = formatCaptureName({ kind: 'screenshot', ext: '.png', date: startDate });
      const allocated = await ordAllocator.allocate(baseName);
      const id = `screenshot-${startDate.getTime()}-${allocated.ordinal}`;

      latestArtifact = {
        id,
        kind: 'screenshot',
        filename: allocated.name,
        mime: 'image/png',
        ext: '.png',
        bytes: finalBytes,
        size: finalBytes.byteLength,
        captureDate: startDate,
        audioAbsent: false,
        gpsStatus: 'none',
        complete: true,
        pendingConfirmation: false,
      };
      setStatus('screenshotCaptured', { name: allocated.name });
      return { ok: true, artifact: latestArtifact };
    } catch (error) {
      log.warn(`screenshot capture failed (${error && error.message})`);
      setStatus('captureFailed');
      return { ok: false, reason: error?.message || 'failed' };
    } finally {
      if (tempVideo) {
        tempVideo.pause?.();
        tempVideo.srcObject = null;
      }
      if (ownedStream) stopMediaStream(ownedStream);
      busy = false;
      emit();
    }
  }

  async function finalizeRecording({ sessionRecord, rawBytes, failedReason = null }) {
    const { id, kind, startDate, filename, expectAudio } = sessionRecord;
    if (!rawBytes || rawBytes.byteLength === 0) {
      if (recoveryStore) await recoveryStore.deleteSession(id);
      await refreshRecoveryList();
      setStatus(failedReason ? `recordingFailed:${failedReason}` : 'recordingEmpty');
      emit();
      return { ok: false, reason: failedReason || 'empty' };
    }

    const detected = detectContainerFormat(rawBytes);
    const stamped = (detected.container === 'mp4' || detected.container === 'm4a')
      ? stampMp4CreationTime(rawBytes, startDate)
      : rawBytes;

    const validation = !failedReason
      ? validateRecordingBytes(stamped, { kind, expectAudio, captureDate: startDate, filename })
      : { ok: false, reason: failedReason, detectedFormat: detected.container, audioPresent: false, audioAbsent: true };

    if (!validation.ok) {
      // CAPTURE-OUTPUT 0.12 Part A item 5: retain partial bytes as recovery artifact labelled with
      // actual verified format + incompleteness; never save/label non-compliant bytes as finished .mp4/.m4a.
      const recoveryName = `${filename.replace(/\.[^.]+$/u, '')}_incomplete${detected.ext}`;
      if (recoveryStore) {
        await recoveryStore.updateSession(id, {
          status: 'incomplete',
          detectedFormat: detected.container,
          recoveryName,
          recoveryMime: detected.mime,
          failureReason: validation.reason,
          byteLength: stamped.byteLength,
          bytesFallback: stamped,
        });
      }
      await refreshRecoveryList();
      latestArtifact = {
        id,
        kind,
        filename: recoveryName,
        mime: detected.mime,
        ext: detected.ext,
        bytes: stamped,
        size: stamped.byteLength,
        captureDate: startDate,
        audioAbsent: true,
        complete: false,
        detectedFormat: detected.container,
        failureReason: validation.reason,
        pendingConfirmation: false,
      };
      setStatus('recordingIncompleteRecovery', {
        format: detected.container.toUpperCase(),
        reason: validation.reason,
      });
      emit();
      return { ok: false, recovered: true, reason: validation.reason, artifact: latestArtifact };
    }

    if (recoveryStore) {
      await recoveryStore.updateSession(id, {
        status: 'ready',
        detectedFormat: validation.detectedFormat,
        audioAbsent: validation.audioAbsent,
        byteLength: stamped.byteLength,
        bytesFallback: stamped,
      });
    }
    await refreshRecoveryList();
    latestArtifact = {
      id,
      kind,
      filename,
      mime: kind === 'audio' ? 'audio/mp4' : 'video/mp4',
      ext: kind === 'audio' ? '.m4a' : '.mp4',
      bytes: stamped,
      size: stamped.byteLength,
      captureDate: startDate,
      audioAbsent: validation.audioAbsent,
      complete: true,
      detectedFormat: validation.detectedFormat,
      pendingConfirmation: false,
    };
    setStatus(validation.audioAbsent ? 'recordingReadyAudioAbsent' : 'recordingReady', { name: filename });
    emit();
    return { ok: true, artifact: latestArtifact };
  }

  async function startRecording({ kind = 'video', userTypedName = '' } = {}) {
    if (recordingState || busy) return { ok: false, reason: 'busy' };
    capabilities = captureCapabilities(win);
    const recCaps = capabilities.recording;
    const withAudio = kind === 'audio'
      ? true
      : (kind === 'video' ? settings.cameraAudioEnabled : settings.screenAudioEnabled);
    const req = recordingRequirementFor(kind, withAudio);

    if (!recCaps.supported || (!recCaps[req.field] && !(kind !== 'audio' && recCaps.videoOnly))) {
      setStatus('encoderUnavailable', { kind });
      emit();
      return { ok: false, reason: 'encoder-unavailable' };
    }

    let stream = null;
    let ownsStream = false;
    if (kind === 'video') {
      if (!previewStream) {
        const opened = await startCamera();
        if (!opened.ok) return opened;
      }
      stream = previewStream;
    } else if (kind === 'audio') {
      const opened = await openMicrophoneStream({ win });
      if (!opened.ok) {
        setStatus(`micError:${opened.reason}`);
        emit();
        return opened;
      }
      stream = opened.stream;
      ownsStream = true;
    } else {
      const opened = await openDisplayStream({ withAudio: settings.screenAudioEnabled, win });
      if (!opened.ok) {
        setStatus(`screenError:${opened.reason}`);
        emit();
        return opened;
      }
      stream = opened.stream;
      ownsStream = true;
    }

    const hasAudioTrack = (stream.getAudioTracks?.() ?? []).length > 0;
    const effectiveMime = (hasAudioTrack && recCaps[req.mimeField])
      ? recCaps[req.mimeField]
      : (kind === 'audio' ? recCaps.audioOnlyMime : recCaps.videoOnlyMime);
    if (!effectiveMime) {
      if (ownsStream) stopMediaStream(stream);
      setStatus('encoderUnavailable', { kind });
      emit();
      return { ok: false, reason: 'encoder-unavailable' };
    }

    const startDate = now();
    const baseName = formatCaptureName({
      kind,
      ext: req.ext,
      date: startDate,
      userTyped: kind === 'audio' ? userTypedName : '',
    });
    const allocated = await ordAllocator.allocate(baseName);
    const sessionId = `${kind}-${startDate.getTime()}-${allocated.ordinal}`;
    const sessionMeta = {
      id: sessionId,
      kind,
      filename: allocated.name,
      mime: req.mime,
      ext: req.ext,
      startDate,
      expectAudio: hasAudioTrack,
      status: 'recording',
    };
    const created = recoveryStore ? await recoveryStore.createSession(sessionMeta) : { ok: true, quotaExceeded: false };
    if (created.quotaExceeded) setStatus('storageQuotaWarning');

    const MediaRecorderCtor = win.MediaRecorder;
    const chunksInMemory = [];
    let recorder;
    try {
      recorder = new MediaRecorderCtor(stream, { mimeType: effectiveMime });
    } catch (error) {
      if (ownsStream) stopMediaStream(stream);
      if (recoveryStore) await recoveryStore.deleteSession(sessionId);
      setStatus('encoderUnavailable', { kind });
      emit();
      return { ok: false, reason: error?.name || 'recorder-init-failed' };
    }

    let failedReason = null;
    let pendingWrites = Promise.resolve();
    const stopPromise = new Promise((resolve) => {
      recorder.ondataavailable = (event) => {
        if (!event?.data || event.data.size === 0) return;
        const partPromise = Promise.resolve(event.data.arrayBuffer()).then(async (buf) => {
          const u8 = new Uint8Array(buf);
          chunksInMemory.push(u8);
          if (recoveryStore) {
            const appended = await recoveryStore.appendChunk(sessionId, u8);
            if (appended.quotaExceeded) {
              setStatus('storageQuotaWarning');
              emit();
            }
          }
        });
        pendingWrites = pendingWrites.then(() => partPromise, () => partPromise);
      };
      recorder.onerror = (event) => {
        failedReason = event?.error?.name || 'encoder-error';
        if (recorder.state === 'recording') {
          try {
            recorder.stop();
          } catch (err) {
            log.info(`recorder stop after error failed (${err && err.name})`);
          }
        }
      };
      recorder.onstop = async () => {
        await pendingWrites;
        const storedBytes = recoveryStore ? await recoveryStore.assembleSessionBytes(sessionId) : new Uint8Array(0);
        const totalBytes = storedBytes.byteLength > 0
          ? storedBytes
          : chunksInMemory.reduce((acc, part) => {
            const next = new Uint8Array(acc.byteLength + part.byteLength);
            next.set(acc, 0);
            next.set(part, acc.byteLength);
            return next;
          }, new Uint8Array(0));
        if (recordingState?.timer) clearInterval(recordingState.timer);
        if (ownsStream) stopMediaStream(stream);
        recordingState = null;
        const result = await finalizeRecording({ sessionRecord: sessionMeta, rawBytes: totalBytes, failedReason });
        resolve(result);
      };
    });

    for (const track of stream.getTracks?.() ?? []) {
      track.addEventListener?.('ended', () => {
        if (recordingState?.id === sessionId && recorder.state === 'recording') {
          failedReason = 'track-ended';
          try {
            recorder.stop();
          } catch (err) {
            log.info(`recorder stop on track ended failed (${err && err.name})`);
          }
        }
      });
    }

    const timer = setInterval(() => {
      if (recordingState?.id === sessionId) {
        recordingState.elapsedMs = Math.max(0, now().getTime() - startDate.getTime());
        emit();
      }
    }, 500);

    recordingState = {
      id: sessionId,
      kind,
      startDate,
      elapsedMs: 0,
      timer,
      recorder,
      stream,
      ownsStream,
      stopPromise,
    };

    recorder.start(1000);
    setStatus('recordingActive', { kind });
    emit();
    return { ok: true, id: sessionId };
  }

  async function stopRecording() {
    if (!recordingState) return { ok: false, reason: 'not-recording' };
    const active = recordingState;
    try {
      if (active.recorder.state === 'recording') active.recorder.stop();
    } catch (error) {
      log.warn(`stop recording failed (${error && error.name})`);
    }
    return active.stopPromise;
  }

  async function saveArtifactViaPicker(target = latestArtifact) {
    if (!target?.bytes) return { ok: false, reason: 'no-artifact' };
    if (target.complete === false) {
      setStatus('recoveryExportOnly');
      emit();
      return { ok: false, reason: 'incomplete-artifact' };
    }
    const res = await saveCaptureViaPicker({
      bytes: target.bytes,
      suggestedName: target.filename,
      mime: target.mime,
      ext: target.ext,
      description: target.kind,
      win,
    });
    if (res.ok) {
      if (recoveryStore && target.id) await recoveryStore.deleteSession(target.id);
      if (latestArtifact?.id === target.id) latestArtifact = { ...latestArtifact, pendingConfirmation: false };
      await refreshRecoveryList();
      setStatus('savedPicker', { name: res.name });
    } else if (res.cancelled) {
      setStatus('saveCancelled');
    } else if (res.denied) {
      setStatus('saveDenied');
    } else if (res.unsupported) {
      setStatus('pickerUnsupported');
    } else {
      setStatus('saveFailed');
    }
    emit();
    return res;
  }

  async function handoffArtifactViaDownload(target = latestArtifact) {
    if (!target?.bytes) return { ok: false, reason: 'no-artifact' };
    if (recoveryStore && target.id) {
      const exists = await recoveryStore.getSession(target.id);
      if (!exists) {
        await recoveryStore.createSession({
          id: target.id,
          kind: target.kind,
          filename: target.filename,
          mime: target.mime,
          ext: target.ext,
          status: target.complete === false ? 'incomplete' : 'pending-download',
          detectedFormat: target.detectedFormat || target.ext.replace('.', ''),
          byteLength: target.bytes.byteLength,
          bytesFallback: target.bytes,
        });
      } else {
        await recoveryStore.updateSession(target.id, {
          status: target.complete === false ? 'incomplete' : 'pending-download',
          bytesFallback: target.bytes,
        });
      }
    }
    const res = await handoffCaptureViaDownload({
      bytes: target.bytes,
      suggestedName: target.filename,
      mime: target.mime,
      allocator: null,
      saveBytesFn: saveBytes,
    });
    if (latestArtifact?.id === target.id) {
      latestArtifact = { ...latestArtifact, pendingConfirmation: true };
    }
    await refreshRecoveryList();
    setStatus('downloadHandedOff', { name: res.suggestedName });
    emit();
    return res;
  }

  async function confirmDownloadArrival(sessionId = latestArtifact?.id) {
    if (!sessionId) return true;
    if (recoveryStore) await recoveryStore.deleteSession(sessionId);
    if (latestArtifact?.id === sessionId) {
      latestArtifact = { ...latestArtifact, pendingConfirmation: false };
    }
    await refreshRecoveryList();
    setStatus('downloadConfirmed');
    emit();
    return true;
  }

  async function exportRecoveryCopy(sessionId) {
    const rec = await recoveryStore?.getSession(sessionId);
    if (!rec) return { ok: false, reason: 'not-found' };
    let bytes = rec.bytesFallback;
    if (!bytes || bytes.byteLength === 0) {
      bytes = await recoveryStore.assembleSessionBytes(sessionId);
    }
    if (!bytes || bytes.byteLength === 0) return { ok: false, reason: 'empty' };
    const name = rec.recoveryName || rec.filename;
    const mime = rec.recoveryMime || rec.mime || 'application/octet-stream';
    saveBytes(name, bytes, mime);
    setStatus('recoveryExported', { name });
    emit();
    return { ok: true, name, bytes };
  }

  async function discardRecovery(sessionId) {
    if (!sessionId) return true;
    if (recoveryStore) await recoveryStore.deleteSession(sessionId);
    if (latestArtifact?.id === sessionId) latestArtifact = null;
    await refreshRecoveryList();
    setStatus('recoveryDiscarded');
    emit();
    return true;
  }

  async function copyScreenshotToClipboard(target = latestArtifact) {
    if (!target?.bytes || target.ext !== '.png') return { ok: false, reason: 'not-png' };
    const res = await copyPngToClipboard(target.bytes, win);
    setStatus(res.ok ? 'screenshotCopied' : `clipboardFailed:${res.reason}`);
    emit();
    return res;
  }

  function setTab(tab) {
    if (tab === 'camera' || tab === 'voice' || tab === 'screen') {
      activeTab = tab;
      emit();
    }
  }

  function dispose() {
    disposed = true;
    if (recordingState?.timer) clearInterval(recordingState.timer);
    if (recordingState?.recorder?.state === 'recording') {
      try {
        recordingState.recorder.onstop = null;
        recordingState.recorder.stop();
      } catch (err) {
        log.info(`recorder dispose failed (${err && err.name})`);
      }
    }
    if (recordingState?.ownsStream) stopMediaStream(recordingState.stream);
    recordingState = null;
    stopCamera();
  }

  const api = {
    init,
    setTab,
    updateSettings,
    refreshDevices,
    startCamera,
    stopCamera,
    selectLens,
    capturePhoto,
    captureScreenshot,
    startRecording,
    stopRecording,
    saveArtifactViaPicker,
    handoffArtifactViaDownload,
    confirmDownloadArrival,
    exportRecoveryCopy,
    discardRecovery,
    copyScreenshotToClipboard,
    dispose,
    snapshot() {
      return {
        activeTab,
        settings: { ...settings },
        capabilities,
        videoDevices: [...videoDevices],
        cameraActive: Boolean(previewStream),
        previewStream,
        recording: recordingState
          ? { id: recordingState.id, kind: recordingState.kind, elapsedMs: recordingState.elapsedMs }
          : null,
        latestArtifact,
        recoveryList: [...recoveryList],
        lastStatus,
        busy,
      };
    },
  };

  return api;
}
