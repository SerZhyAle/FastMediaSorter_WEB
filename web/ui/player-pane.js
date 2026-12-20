import { nextTrackIndex, pickPreferredTrackIndex } from '../app/player-tracks.js';
import { containerOf, createPlayerControl, formatTime, seekSteps, volumeStep } from '../app/media-player.js';
import { createSleepTimer } from '../app/sleep-timer.js';
import {
  clearStereoOverride,
  detectStereoProjection,
  loadStereoOverrides,
  resolveEffectiveStereo,
  saveStereoOverride,
} from '../app/stereo-projection.js';
import { classifyPlayerPointerGesture, clampBrightnessDim } from '../app/touch-zones.js';
import { copyVideoFrameToClipboard, grabVideoFrame } from '../app/video-frame-capture.js';
import { createAudioProcessor } from '../data/audio-processor.js';
import { handoffCaptureViaDownload, saveCapabilities, saveCaptureViaPicker } from '../data/capture-output.js';
import { saveBytes } from '../data/file-download.js';
import { log } from '../data/log.js';
import { createMediaSessionBridge } from '../data/media-session.js';
import { findSidecarTracks, readMediaTracks } from '../data/media-tracks.js';
import { createMidiMediaAdapter, isMidiFileName } from '../data/midi-player.js';
import { activeCuesAt, parseSubtitles } from '../data/subtitles.js';
import { probeWebXrSupport } from '../data/webxr-session.js';
import { getToolsStrings } from '../app/tools-strings.js';
import { createAudioScreen } from './audio-screen.js';
import { commandButton, element, markUnavailable, setCommandGlyph } from './components.js';
import { createDimClockOverlay } from './dim-clock-overlay.js';
import { buildPlayerExtrasPanel } from './player-panels.js';
import { createStereoWebGl } from './stereo-webgl.js';
import { createVrCinemaSession } from './vr-cinema.js';

// The player of the viewer: video/audio/MIDI playback, audio & subtitle tracks, playback order,
// sleep timer, 3x3 touch zones, PiP, WAVE-PARTICLES audio screen, MediaSession, black screen,
// wake lock, mono/stereo balance, video hue/brightness, WebGL 3D/360/VR180 and WebXR cinema.

const failureKeys = Object.freeze({ unsupported: 'cannotPlayFormat', decode: 'cannotDecode', unreadable: 'fileUnreadable', aborted: 'playbackAborted' });

function fill(text, values) {
  return text.replace(/\{(\w+)\}/gu, (match, name) => String(values[name] ?? match));
}

function rateText(rate) {
  return String(Math.round(rate * 100) / 100);
}

export function createPlayerPane({
  entry,
  url,
  strings,
  captureStrings = null,
  chords,
  settings,
  siblingEntries = [],
  resume = null,
  wakeLock = null,
  backdropStore = null,
  allocator = null,
  draftStore = null,
  onUpdateSettings = () => {},
  onNavigate = () => {},
  onToggleOverlay = () => {},
  onTrackEnded = null,
}) {
  const isMidi = isMidiFileName(entry.name);
  const isRemote = Boolean(entry.remoteUrl);
  const video = element('video', {
    class: 'viewer-video',
    dir: 'ltr',
    playsinline: true,
    preload: 'metadata',
    src: isMidi ? null : (entry.remoteUrl || url),
    crossorigin: isRemote ? 'anonymous' : null,
    'aria-label': entry.name,
  });
  const midiAdapter = isMidi ? createMidiMediaAdapter({ bytes: null }) : null;
  const mediaEl = isMidi ? midiAdapter : video;

  const soundLine = element('p', { class: 'player-sound-only', text: strings.soundOnly, hidden: true });
  const message = element('p', { class: 'viewer-message player-message', role: 'status', hidden: true });
  const subtitleOverlay = element('div', { class: 'player-subtitles', hidden: true }, [
    element('span', { class: 'player-subtitles-box' }),
  ]);
  const subtitleBox = subtitleOverlay.querySelector('.player-subtitles-box');
  const edgeHud = element('div', { class: 'player-edge-hud', role: 'status', hidden: true });
  const brightnessScrim = element('div', { class: 'player-brightness-scrim', hidden: true });
  const blackScreen = element('div', { class: 'player-black-screen', role: 'dialog', 'aria-label': strings.blackScreen, tabindex: '-1', hidden: true }, [
    element('p', { text: strings.blackScreenExitHint }),
  ]);
  const playerLang = document.documentElement?.lang || 'en';
  const toolsStrings = getToolsStrings(playerLang);
  const dimClockOverlay = createDimClockOverlay({
    wakeLock,
    getBattery: typeof navigator?.getBattery === 'function' ? () => navigator.getBattery() : null,
    toolsStrings,
    getStatusMeta: () => ({
      title: entry.name,
      paused: mediaEl.paused || mediaEl.ended,
      sleepRemainingSec,
    }),
    getOptions: () => ({
      locale: document.documentElement?.lang || 'en',
      hour12: currentSettings.dimClockHour12 || 'auto',
      showSeconds: currentSettings.dimClockShowSeconds === true,
      showBattery: currentSettings.dimClockShowBattery !== false,
    }),
  });
  const surface = element('div', { class: 'player-surface' }, [
    video,
    soundLine,
    subtitleOverlay,
    edgeHud,
    message,
    brightnessScrim,
    blackScreen,
    dimClockOverlay.node,
  ]);

  let currentSettings = settings;
  let audioTracks = [];
  let activeAudioIndex = -1;
  let subtitleTracks = [];
  let activeSubtitleIndex = -1;
  let activeCues = [];
  let sidecarAudio = null;
  let sidecarAudioUrl = null;
  let extrasOpen = false;
  let blackScreenActive = false;
  let brightnessDim = 0;
  let vrSupport = { supported: false };
  let vrSession = null;
  let preFadeVolume = null;
  let sleepRemainingSec = 0;
  let corsRetried = false;
  let dragging = false;
  let backMarked = false;
  let failureShown = null;
  let resumeChecked = false;
  let lastSavedAt = 0;
  let disposed = false;

  const stereoWebGl = !isMidi ? createStereoWebGl({
    source: video,
    isVideo: true,
    onUnavailable: () => {},
  }) : null;
  if (stereoWebGl) surface.insertBefore(stereoWebGl.canvas, soundLine);

  const audioProcessor = !isMidi ? createAudioProcessor({ media: video }) : null;
  const audioScreen = createAudioScreen({
    entry,
    media: mediaEl,
    siblingEntries,
    settings: currentSettings,
    onUpdateSettings,
    strings,
    audioProcessor,
    backdropStore,
  });
  surface.insertBefore(audioScreen.node, subtitleOverlay);

  const control = createPlayerControl({
    media: mediaEl,
    onChange: (part) => (part === 'time' ? drawTime() : draw()),
  });
  if (isMidi && entry.file) {
    entry.file.arrayBuffer().then((buf) => {
      if (disposed) return;
      midiAdapter.loadBytes(new Uint8Array(buf));
      control.start();
      syncMediaSession();
      draw();
    }, (error) => log.warn(`MIDI buffer read failed (${error && error.name})`));
  }

  const sleepTimer = createSleepTimer({
    onTick: (rem) => {
      sleepRemainingSec = rem;
      drawExtrasButtons();
    },
    onFade: (factor) => {
      if (preFadeVolume === null) preFadeVolume = mediaEl.volume;
      mediaEl.volume = Math.max(0, Math.min(1, preFadeVolume * factor));
    },
    onExpire: () => {
      if (!mediaEl.paused) mediaEl.pause();
      if (preFadeVolume !== null) {
        mediaEl.volume = preFadeVolume;
        preFadeVolume = null;
      }
      draw();
    },
  });

  const mediaSession = createMediaSessionBridge({
    handlers: {
      play: () => control.start(),
      pause: () => mediaEl.pause(),
      seekbackward: (details) => control.seekBy(-(details?.seekOffset || seekSteps.medium)),
      seekforward: (details) => control.seekBy(details?.seekOffset || seekSteps.medium),
      seekto: (details) => { if (Number.isFinite(details?.seekTime)) control.seekTo(details.seekTime); },
      previoustrack: () => onNavigate('previous'),
      nexttrack: () => onNavigate('next'),
      stop: () => { mediaEl.pause(); control.seekTo(0); },
    },
  });

  function syncMediaSession() {
    const meta = audioScreen.getMetadata();
    const art = meta.coverUrl ? [{ src: meta.coverUrl }] : [];
    mediaSession.setMetadata({
      title: meta.title || entry.name,
      artist: meta.artist || '',
      album: meta.album || '',
      artwork: art,
    });
    mediaSession.setPlaybackState(mediaEl.paused ? 'paused' : 'playing');
  }

  function syncWakeLock() {
    if (!wakeLock) return;
    const shouldHold = currentSettings.keepScreenOnPlayback && !mediaEl.paused && !mediaEl.ended && !control.state.failure;
    if (shouldHold && document.visibilityState !== 'hidden') wakeLock.acquire();
    else wakeLock.release();
  }

  const onVisibility = () => {
    syncWakeLock();
    dimClockOverlay.onVisibilityChange(document.visibilityState === 'visible');
  };
  document.addEventListener('visibilitychange', onVisibility);

  // Resume playback position (row 49)
  if (resume && !isMidi) {
    const saveNow = () => {
      const pos = video.currentTime;
      const dur = video.duration;
      if (!Number.isFinite(pos) || pos <= 2) return;
      if (Number.isFinite(dur) && pos >= dur - 3) resume.clearPosition?.();
      else resume.savePosition?.(pos, dur);
    };
    video.addEventListener('loadedmetadata', () => {
      if (resumeChecked) return;
      resumeChecked = true;
      Promise.resolve(resume.loadPosition?.()).then((saved) => {
        if (!saved || saved.position <= 2) return;
        const dur = video.duration;
        if (Number.isFinite(dur) && saved.position >= dur - 3) return;
        control.seekTo(saved.position);
        resume.onResumed?.(saved.position);
      }, (error) => log.info(`saved playback position skipped (${error && error.name})`));
    });
    video.addEventListener('timeupdate', () => {
      const now = Date.now();
      if (now - lastSavedAt < 2000) return;
      lastSavedAt = now;
      saveNow();
    });
    video.addEventListener('pause', saveNow);
    video.addEventListener('ended', () => resume.clearPosition?.());
  }

  // Handle CORS retry on remote URL if anonymous failed
  if (isRemote) {
    video.addEventListener('error', () => {
      if (!corsRetried && video.crossOrigin === 'anonymous') {
        corsRetried = true;
        video.removeAttribute('crossorigin');
        video.src = entry.remoteUrl;
        video.load();
      }
    });
  }

  // Handle playback order on ended (Row 71)
  mediaEl.addEventListener('ended', () => {
    if (currentSettings.playbackOrder === 'repeat-one') {
      control.seekTo(0);
      control.start();
      return;
    }
    onTrackEnded?.(currentSettings.playbackOrder);
  });

  function stopSidecarAudio() {
    if (sidecarAudio) {
      sidecarAudio.pause();
      sidecarAudio.removeAttribute('src');
      sidecarAudio.load();
      sidecarAudio = null;
    }
    if (sidecarAudioUrl) {
      URL.revokeObjectURL(sidecarAudioUrl);
      sidecarAudioUrl = null;
    }
    video.muted = false;
  }

  async function selectAudioTrack(idx) {
    if (idx < 0 || idx >= audioTracks.length) return;
    const track = audioTracks[idx];
    if (track.supported === false) return;
    activeAudioIndex = idx;
    if (track.language) onUpdateSettings({ preferredAudioLang: track.language });
    stopSidecarAudio();
    if (track.source === 'native' && video.audioTracks) {
      for (let i = 0; i < video.audioTracks.length; i += 1) {
        video.audioTracks[i].enabled = i === track.nativeIndex;
      }
    } else if (track.source === 'sidecar' && track.entry?.file) {
      sidecarAudioUrl = URL.createObjectURL(track.entry.file);
      sidecarAudio = new Audio(sidecarAudioUrl);
      sidecarAudio.currentTime = video.currentTime || 0;
      sidecarAudio.playbackRate = video.playbackRate || 1;
      video.muted = true;
      if (!video.paused) Promise.resolve(sidecarAudio.play()).catch((error) => log.info(`sidecar audio play skipped (${error && error.name})`));
    }
    drawExtrasButtons();
    drawExtrasPanel();
  }

  async function selectSubtitleTrack(idx) {
    activeSubtitleIndex = idx;
    if (video.textTracks) {
      for (let i = 0; i < video.textTracks.length; i += 1) {
        video.textTracks[i].mode = 'disabled';
      }
    }
    if (idx < 0 || idx >= subtitleTracks.length) {
      activeCues = [];
      renderSubtitles();
      drawExtrasButtons();
      drawExtrasPanel();
      return;
    }
    const track = subtitleTracks[idx];
    if (track.language) onUpdateSettings({ preferredSubtitleLang: track.language });
    if (track.cues) {
      activeCues = track.cues;
    } else if (track.entry?.file) {
      const txt = await track.entry.file.text();
      if (disposed) return;
      track.cues = parseSubtitles(txt, track.entry.name);
      activeCues = track.cues;
    } else if (track.source === 'native' && video.textTracks?.[track.nativeIndex]) {
      video.textTracks[track.nativeIndex].mode = 'showing';
      activeCues = [];
    } else {
      activeCues = [];
    }
    renderSubtitles();
    drawExtrasButtons();
    drawExtrasPanel();
  }

  async function discoverTracks() {
    const sidecars = findSidecarTracks(entry.name, siblingEntries);
    const inspected = entry.file ? await readMediaTracks(entry.file, video) : { audioTracks: [], subtitleTracks: [] };
    if (disposed) return;
    const nativeAudio = video.audioTracks ? [...video.audioTracks].map((t, i) => ({
      id: t.id || `native:${i}`,
      language: t.language || '',
      codec: 'native',
      label: t.label || t.language || `Audio ${i + 1}`,
      source: 'native',
      nativeIndex: i,
      supported: true,
    })) : [];
    audioTracks = nativeAudio.length > 0 ? [...nativeAudio, ...sidecars.audio] : [...inspected.audioTracks, ...sidecars.audio];
    activeAudioIndex = pickPreferredTrackIndex(audioTracks, currentSettings.preferredAudioLang);

    const nativeSubs = video.textTracks ? [...video.textTracks].map((t, i) => ({
      id: `native-sub:${i}`,
      language: t.language || '',
      label: t.label || t.language || `Subtitle ${i + 1}`,
      source: 'native',
      nativeIndex: i,
    })) : [];
    subtitleTracks = [...nativeSubs, ...sidecars.subtitles, ...inspected.subtitleTracks];
    if (currentSettings.preferredSubtitleLang) {
      const subMatch = pickPreferredTrackIndex(subtitleTracks, currentSettings.preferredSubtitleLang);
      if (subMatch >= 0 && subtitleTracks[subMatch]?.language) await selectSubtitleTrack(subMatch);
    }
    drawExtrasButtons();
    if (extrasOpen) drawExtrasPanel();
  }

  function renderSubtitles() {
    if (activeCues.length === 0) {
      subtitleOverlay.hidden = true;
      subtitleBox.textContent = '';
      return;
    }
    const visible = activeCuesAt(activeCues, mediaEl.currentTime || 0);
    if (visible.length === 0) {
      subtitleOverlay.hidden = true;
      subtitleBox.textContent = '';
      return;
    }
    subtitleOverlay.hidden = false;
    subtitleOverlay.className = `player-subtitles sub-font-${currentSettings.subtitleFont} sub-size-${currentSettings.subtitleSize} sub-color-${currentSettings.subtitleColor}`;
    subtitleBox.textContent = visible.map((c) => c.text).join('\n');
  }

  // Keep sidecar audio, wake lock and MediaSession synced with media element
  for (const ev of ['play', 'pause', 'seeked', 'ratechange']) {
    mediaEl.addEventListener(ev, () => {
      syncWakeLock();
      syncMediaSession();
      if (!sidecarAudio) return;
      if (ev === 'play') {
        sidecarAudio.currentTime = mediaEl.currentTime;
        Promise.resolve(sidecarAudio.play()).catch((error) => log.info(`sidecar audio play skipped (${error && error.name})`));
      } else if (ev === 'pause') {
        sidecarAudio.pause();
      } else if (ev === 'seeked') {
        sidecarAudio.currentTime = mediaEl.currentTime;
      } else if (ev === 'ratechange') {
        sidecarAudio.playbackRate = mediaEl.playbackRate;
      }
    });
  }
  mediaEl.addEventListener('timeupdate', () => {
    renderSubtitles();
    mediaSession.setPositionState({ duration: mediaEl.duration, playbackRate: mediaEl.playbackRate, position: mediaEl.currentTime });
  });

  function applyVideoAppearance() {
    const hue = Number(currentSettings.videoHue) || 0;
    const bright = 100 + (Number(currentSettings.videoBrightness) || 0);
    const filterCss = hue === 0 && bright === 100 ? '' : `hue-rotate(${hue}deg) brightness(${bright}%)`;
    video.style.filter = filterCss;
    if (stereoWebGl) {
      stereoWebGl.canvas.style.filter = filterCss;
      const overrides = loadStereoOverrides();
      const detected = detectStereoProjection(entry.name, video.videoWidth || 0, video.videoHeight || 0);
      const eff = resolveEffectiveStereo({
        settingStereo: currentSettings.stereoMode,
        settingProjection: currentSettings.stereoProjection,
        override: overrides[entry.name] ?? null,
        detected,
      });
      const active = stereoWebGl.configure({
        stereo: eff.stereo,
        projection: eff.projection,
        eye: currentSettings.stereoEye,
        depth: currentSettings.vrDepth,
      });
      video.classList.toggle('is-webgl-hidden', active);
    }
    brightnessScrim.hidden = brightnessDim <= 0;
    brightnessScrim.style.opacity = String(clampBrightnessDim(brightnessDim));
  }

  function applyAudioEffects() {
    if (!audioProcessor) return;
    audioProcessor.setMono(currentSettings.audioMono);
    audioProcessor.setBalance(currentSettings.stereoBalanceValue);
  }

  // Touch zones, horizontal swipe, and left/right vertical edge bars (Row 72)
  let pointerState = null;
  let hudTimer = null;
  function showEdgeHud(text) {
    edgeHud.textContent = text;
    edgeHud.hidden = false;
    if (hudTimer) clearTimeout(hudTimer);
    hudTimer = setTimeout(() => { edgeHud.hidden = true; }, 900);
  }

  surface.addEventListener('pointerdown', (event) => {
    if (!currentSettings.touchZonesEnabled) return;
    if (event.target instanceof HTMLElement && event.target.closest('button, input, select, a, .audio-card, .audio-lyrics-overlay')) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const rect = surface.getBoundingClientRect();
    pointerState = {
      id: event.pointerId,
      startX: event.clientX - rect.left,
      startY: event.clientY - rect.top,
      lastY: event.clientY - rect.top,
      rect,
      moved: false,
    };
  });
  surface.addEventListener('pointermove', (event) => {
    if (!pointerState || event.pointerId !== pointerState.id) return;
    const curY = event.clientY - pointerState.rect.top;
    const curX = event.clientX - pointerState.rect.left;
    const gesture = classifyPlayerPointerGesture({
      startX: pointerState.startX,
      startY: pointerState.startY,
      endX: curX,
      endY: curY,
      stageWidth: pointerState.rect.width,
      stageHeight: pointerState.rect.height,
      moved: pointerState.moved,
    });
    if (gesture.kind === 'vertical') {
      pointerState.moved = true;
      const stepDelta = -(curY - pointerState.lastY) / Math.max(120, pointerState.rect.height);
      pointerState.lastY = curY;
      if (gesture.target === 'brightness') {
        brightnessDim = clampBrightnessDim(brightnessDim - stepDelta);
        applyVideoAppearance();
        showEdgeHud(`${Math.round((1 - brightnessDim) * 100)}%`);
      } else {
        control.volumeBy(stepDelta);
        showEdgeHud(`${Math.round(mediaEl.volume * 100)}%`);
      }
    }
  });
  surface.addEventListener('pointerup', (event) => {
    if (!pointerState || event.pointerId !== pointerState.id) return;
    const rect = pointerState.rect;
    const endX = event.clientX - rect.left;
    const endY = event.clientY - rect.top;
    const gesture = classifyPlayerPointerGesture({
      startX: pointerState.startX,
      startY: pointerState.startY,
      endX,
      endY,
      stageWidth: rect.width,
      stageHeight: rect.height,
      moved: pointerState.moved,
    });
    pointerState = null;
    if (gesture.kind === 'swipe') {
      onNavigate(gesture.action);
    } else if (gesture.kind === 'tap') {
      const action = currentSettings.touchZoneMap[gesture.zone];
      if (action && action !== 'none') runTouchAction(action);
    }
  });
  surface.addEventListener('pointercancel', () => { pointerState = null; });

  function runTouchAction(action) {
    if (action === 'playPause') control.togglePlay();
    else if (action === 'previous') onNavigate('previous');
    else if (action === 'next') onNavigate('next');
    else if (action === 'seekBack10') control.seekBy(-seekSteps.medium);
    else if (action === 'seekForward10') control.seekBy(seekSteps.medium);
    else if (action === 'mute') control.toggleMute();
    else if (action === 'toggleOverlay') onToggleOverlay();
    else if (action === 'toggleBlackScreen') toggleBlackScreen();
  }

  function toggleBlackScreen(forceState) {
    blackScreenActive = typeof forceState === 'boolean' ? forceState : !blackScreenActive;
    blackScreen.hidden = !blackScreenActive;
    if (blackScreenActive) blackScreen.focus();
  }
  blackScreen.addEventListener('dblclick', () => toggleBlackScreen(false));
  blackScreen.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' || event.code === 'KeyB') {
      event.preventDefault();
      event.stopPropagation();
      toggleBlackScreen(false);
    }
  });

  async function togglePip() {
    if (!document.pictureInPictureEnabled || video.disablePictureInPicture || isMidi) return;
    try {
      if (document.pictureInPictureElement === video) await document.exitPictureInPicture();
      else await video.requestPictureInPicture();
    } catch (error) {
      log.info(`Picture-in-Picture failed (${error && error.name})`);
    }
  }

  async function toggleVr() {
    if (!vrSupport.supported) return;
    if (vrSession?.isActive()) {
      await vrSession.stop();
      return;
    }
    vrSession = createVrCinemaSession({
      source: video,
      isVideo: true,
      title: entry.name,
      getPlayerState: () => ({
        currentTime: mediaEl.currentTime,
        paused: mediaEl.paused,
        playbackRate: mediaEl.playbackRate,
        volume: mediaEl.volume,
        muted: mediaEl.muted,
        stereoMode: currentSettings.stereoMode,
        vrDepth: currentSettings.vrDepth,
        vrFpsOverlay: currentSettings.vrFpsOverlay,
      }),
      applyPlayerState: (snap) => {
        control.seekTo(snap.currentTime);
        mediaEl.playbackRate = snap.playbackRate;
        mediaEl.volume = snap.volume;
        mediaEl.muted = snap.muted;
      },
      onTogglePlay: () => control.togglePlay(),
      onPrev: () => onNavigate('previous'),
      onNext: () => onNavigate('next'),
      onExit: () => drawExtrasButtons(),
      strings,
    });
    await vrSession.start().catch((error) => log.info(`WebXR start failed (${error && error.name})`));
    drawExtrasButtons();
  }

  function titled(label, command) {
    return chords[command] ? `${label} (${chords[command]})` : label;
  }

  // glyphMeaning is omitted on purpose for 1x (its caption is the value), the dim clock and the
  // extras disclosure.
  function button(command, label, onActivate, glyphMeaning, { compact = false, attributes = {} } = {}) {
    return commandButton({ id: `player.${command}`, label, glyphMeaning, onActivate, compact, attributes: { title: titled(label, command), ...attributes } });
  }

  function caption(node, label, command, glyphMeaning) {
    node.querySelector('.command-caption').textContent = label;
    node.title = titled(label, command);
    if (glyphMeaning) setCommandGlyph(node, glyphMeaning);
  }

  const runners = {
    playPause: () => control.togglePlay(),
    seekBack10: () => control.seekBy(-seekSteps.medium),
    seekForward10: () => control.seekBy(seekSteps.medium),
    seekBack3: () => control.seekBy(-seekSteps.short),
    seekForward3: () => control.seekBy(seekSteps.short),
    seekBack60: () => control.seekBy(-seekSteps.long),
    seekForward60: () => control.seekBy(seekSteps.long),
    slower: () => control.slower(),
    faster: () => control.faster(),
    normalSpeed: () => control.normalSpeed(),
    frameForward: () => control.frameStep(1),
    frameBack: () => control.frameStep(-1),
    abLoop: () => control.toggleLoop(),
    mute: () => control.toggleMute(),
    volumeUp: () => control.volumeBy(volumeStep),
    volumeDown: () => control.volumeBy(-volumeStep),
    cycleAudioTrack: () => {
      if (audioTracks.length > 0) selectAudioTrack(nextTrackIndex(audioTracks, activeAudioIndex));
    },
    cycleSubtitleTrack: () => {
      if (subtitleTracks.length > 0) selectSubtitleTrack(nextTrackIndex(subtitleTracks, activeSubtitleIndex, { allowOff: true }));
    },
    toggleBlackScreen: () => toggleBlackScreen(),
    togglePip: () => togglePip(),
  };

  const playButton = button('playPause', strings.play, runners.playPause, 'media.play', { compact: true });
  const backButton = button('seekBack10', strings.seekBack, runners.seekBack10, 'media.rewind', { compact: true });
  const forwardButton = button('seekForward10', strings.seekForward, runners.seekForward10, 'media.fast-forward', { compact: true });
  const seek = element('input', { type: 'range', id: 'player-seek', class: 'player-range', dir: 'ltr', min: '0', max: '0', step: 'any', value: '0' });
  seek.addEventListener('input', () => control.seekTo(Number(seek.value)));
  seek.addEventListener('pointerdown', () => { dragging = true; });
  for (const type of ['pointerup', 'pointercancel', 'change']) seek.addEventListener(type, () => { dragging = false; });
  const time = element('span', { class: 'player-time', dir: 'ltr', 'aria-hidden': 'true' });
  const slowerButton = button('slower', strings.slower, runners.slower, 'media.speed-down');
  const speedButton = button('normalSpeed', '1x', runners.normalSpeed);
  const fasterButton = button('faster', strings.faster, runners.faster, 'media.speed-up');
  const frameBackButton = button('frameBack', strings.frameBack, runners.frameBack, 'media.frame-back');
  const frameBackSlot = element('span', { class: 'player-frame-back' }, [frameBackButton]);
  const frameForwardButton = button('frameForward', strings.frameForward, runners.frameForward, 'media.frame-forward');
  const frameNotice = element('p', { class: 'local-note', role: 'status', hidden: true });
  const frameDraftActions = element('div', { class: 'command-row', hidden: true });
  let pendingFrameDraft = null;
  function showFrameStatus(text) {
    frameNotice.textContent = text || '';
    frameNotice.hidden = !text;
  }
  function drawFrameDraftActions() {
    if (!pendingFrameDraft || !captureStrings) {
      frameDraftActions.hidden = true;
      frameDraftActions.replaceChildren();
      return;
    }
    frameDraftActions.hidden = false;
    frameDraftActions.replaceChildren(
      commandButton({
        id: 'player.frameConfirm',
        label: captureStrings.captureConfirmDownload,
        rank: 'primary',
        onActivate: async () => {
          const id = pendingFrameDraft.id;
          pendingFrameDraft = null;
          if (draftStore) await draftStore.deleteDraft(id);
          drawFrameDraftActions();
          showFrameStatus(captureStrings.captureStatusDownloadConfirmed);
        },
      }),
      commandButton({
        id: 'player.frameRetry',
        label: captureStrings.captureRetryDownload,
        onActivate: () => {
          if (pendingFrameDraft) saveBytes(pendingFrameDraft.name, pendingFrameDraft.bytes, pendingFrameDraft.mime);
        },
      }),
      commandButton({
        id: 'player.frameDiscard',
        label: captureStrings.captureDiscard,
        rank: 'secondary',
        onActivate: async () => {
          const id = pendingFrameDraft.id;
          pendingFrameDraft = null;
          if (draftStore) await draftStore.deleteDraft(id);
          drawFrameDraftActions();
          showFrameStatus('');
        },
      }),
    );
  }
  async function handleSaveFrame() {
    const cs = captureStrings ?? {};
    if (isMidi || !(video.videoWidth > 0 && video.videoHeight > 0)) {
      showFrameStatus(cs.frameNoVideoNotice || strings.frameBackUnavailable);
      return;
    }
    const grabbed = await grabVideoFrame({
      video,
      format: currentSettings.videoFrameFormat || 'jpg',
      includeTimecode: currentSettings.videoFrameIncludeTimecode !== false,
      captureDate: new Date(),
      allocator,
    });
    if (!grabbed.ok) {
      showFrameStatus(cs.frameNoVideoNotice || strings.frameBackUnavailable);
      return;
    }
    const caps = saveCapabilities();
    if (caps.savePicker) {
      const saved = await saveCaptureViaPicker({
        bytes: grabbed.bytes,
        suggestedName: grabbed.filename,
        mime: grabbed.mime,
        ext: grabbed.ext,
        description: 'Video frame',
      });
      if (saved.ok) {
        showFrameStatus(fill(cs.frameSavedNotice || '{name}', { name: saved.name }));
        return;
      }
      if (saved.cancelled) {
        showFrameStatus(cs.captureStatusSaveCancelled || '');
        return;
      }
    }
    const draftId = `video-frame-${Date.now()}`;
    if (draftStore) {
      await draftStore.saveDraft({ id: draftId, kind: 'video_frame', filename: grabbed.filename, mime: grabbed.mime, bytes: grabbed.bytes });
    }
    const handed = await handoffCaptureViaDownload({
      bytes: grabbed.bytes,
      suggestedName: grabbed.filename,
      mime: grabbed.mime,
      allocator: null,
      saveBytesFn: saveBytes,
    });
    pendingFrameDraft = { id: draftId, name: handed.suggestedName, bytes: grabbed.bytes, mime: grabbed.mime };
    drawFrameDraftActions();
    showFrameStatus(fill(cs.frameDownloadNotice || '{name}', { name: handed.suggestedName }));
  }
  async function handleCopyFrame() {
    const cs = captureStrings ?? {};
    const res = await copyVideoFrameToClipboard({ video });
    if (res.ok) showFrameStatus(cs.frameCopiedNotice || '');
    else showFrameStatus(cs.frameCopyUnavailable || strings.frameBackUnavailable);
  }
  const saveFrameButton = captureStrings ? button('saveFrame', captureStrings.frameSaveBtn, handleSaveFrame, 'media.capture-frame') : null;
  let copyFrameButton = captureStrings ? button('copyFrame', captureStrings.frameCopyBtn, handleCopyFrame, 'action.copy') : null;
  if (copyFrameButton && (typeof navigator?.clipboard?.write !== 'function' || typeof globalThis.ClipboardItem !== 'function')) {
    copyFrameButton = markUnavailable(copyFrameButton, captureStrings.frameCopyUnavailable);
  }
  const frameGroup = element('div', { class: 'command-row player-group' }, [frameBackSlot, frameForwardButton, saveFrameButton, copyFrameButton]);
  const loopButton = button('abLoop', strings.loopStart, runners.abLoop, 'media.ab-loop');
  const loopLine = element('span', { class: 'player-loop', dir: 'ltr', hidden: true });
  const muteButton = button('mute', strings.mute, runners.mute, 'media.mute', { compact: true, attributes: { 'aria-pressed': 'false' } });
  const volume = element('input', { type: 'range', id: 'player-volume', class: 'player-range player-volume', dir: 'ltr', min: '0', max: '1', step: '0.05' });
  volume.addEventListener('input', () => control.setVolume(volume.value));

  const audioTrackBtn = button('audioTrack', strings.audioTrack, runners.cycleAudioTrack, 'media.audio-track');
  const subTrackBtn = button('subtitleTrack', strings.subtitleTrack, runners.cycleSubtitleTrack, 'media.subtitles');
  const orderGlyphs = { next: 'media.repeat-all', 'repeat-one': 'media.repeat-one', shuffle: 'media.random', stop: 'media.stop' };
  const orderBtn = button('playbackOrder', strings.orderNext, () => {
    const seq = ['next', 'repeat-one', 'shuffle', 'stop'];
    const idx = seq.indexOf(currentSettings.playbackOrder);
    onUpdateSettings({ playbackOrder: seq[(idx + 1) % seq.length] });
  }, orderGlyphs[currentSettings.playbackOrder] || 'media.repeat-all');
  const sleepBtn = button('sleepTimer', strings.sleepTimer, () => {
    if (sleepTimer.active()) sleepTimer.cancel();
    else sleepTimer.start(30, { fade: currentSettings.sleepFadeOut });
  }, 'media.sleep-timer');
  let pipBtn = button('pip', strings.pipToggle, runners.togglePip, 'media.picture-in-picture');
  if (isMidi || !document.pictureInPictureEnabled || video.disablePictureInPicture) {
    pipBtn = markUnavailable(pipBtn, strings.pipUnavailable);
  }
  const blackBtn = button('blackScreen', strings.blackScreen, runners.toggleBlackScreen, 'media.black-screen');
  const dimClockBtn = button('dimClock', toolsStrings.dimClockButton, () => {
    if (dimClockOverlay.isActive) dimClockOverlay.close();
    else dimClockOverlay.open();
  });
  let vrBtn = button('enterVr', strings.enterVr, toggleVr, 'media.play-vr');
  vrBtn = markUnavailable(vrBtn, strings.vrUnavailable);
  const extrasBtn = button('extras', strings.playerExtras, () => {
    extrasOpen = !extrasOpen;
    extrasHost.hidden = !extrasOpen;
    extrasBtn.setAttribute('aria-expanded', String(extrasOpen));
    if (extrasOpen) drawExtrasPanel();
  });
  extrasBtn.setAttribute('aria-expanded', 'false');
  const extrasHost = element('div', { class: 'player-extras-host', hidden: true });

  const bar = element('div', { class: 'player-controls', role: 'toolbar', 'aria-label': strings.playerControls }, [
    element('div', { class: 'player-seek-row' }, [
      element('label', { for: 'player-seek', text: strings.seekPosition }),
      seek,
      time,
    ]),
    element('div', { class: 'command-row player-buttons' }, [
      playButton, backButton, forwardButton,
      element('div', { class: 'command-row player-group' }, [slowerButton, speedButton, fasterButton]),
      frameGroup,
      element('div', { class: 'command-row player-group' }, [loopButton, loopLine]),
      element('div', { class: 'command-row player-group' }, [
        muteButton,
        element('label', { for: 'player-volume', text: strings.volume }),
        volume,
      ]),
      element('div', { class: 'command-row player-group' }, [
        audioTrackBtn, subTrackBtn, orderBtn, sleepBtn, pipBtn, blackBtn, dimClockBtn, vrBtn, extrasBtn,
      ]),
    ]),
    extrasHost,
    frameNotice,
    frameDraftActions,
  ]);

  function drawExtrasButtons() {
    const audioLabel = audioTracks.length > 0 ? fill(strings.audioTrackCount, { n: audioTracks.length }) : strings.audioTrack;
    caption(audioTrackBtn, audioLabel, 'cycleAudioTrack');
    const subLabel = activeSubtitleIndex >= 0 && subtitleTracks[activeSubtitleIndex]
      ? `${strings.subtitleTrack}: ${subtitleTracks[activeSubtitleIndex].language || subtitleTracks[activeSubtitleIndex].label}`
      : strings.subtitleTrack;
    caption(subTrackBtn, subLabel, 'cycleSubtitleTrack');
    const orderMap = { next: strings.orderNext, 'repeat-one': strings.orderRepeatOne, shuffle: strings.orderShuffle, stop: strings.orderStop };
    caption(orderBtn, orderMap[currentSettings.playbackOrder] || strings.orderNext, 'playbackOrder', orderGlyphs[currentSettings.playbackOrder] || 'media.repeat-all');
    sleepBtn.querySelector('.command-caption').textContent = sleepRemainingSec > 0
      ? fill(strings.sleepTimerRemaining, { time: formatTime(sleepRemainingSec) })
      : strings.sleepTimer;
  }

  function drawExtrasPanel() {
    if (!extrasOpen) return;
    const overrides = loadStereoOverrides();
    extrasHost.replaceChildren(buildPlayerExtrasPanel({
      strings,
      captureStrings,
      toolsStrings,
      settings: currentSettings,
      audioTracks,
      activeAudioIndex,
      canSwitchAudioNative: Boolean(video.audioTracks && video.audioTracks.length > 1),
      subtitleTracks,
      activeSubtitleIndex,
      webAudioSupported: Boolean(audioProcessor?.state.supported),
      wakeLockStatus: wakeLock?.status ?? 'unavailable',
      vrSupport,
      brightnessDim,
      hasFileOverride: Boolean(overrides[entry.name]),
      onSelectAudioTrack: selectAudioTrack,
      onSelectSubtitleTrack: selectSubtitleTrack,
      onLoadSubtitleFile: async (file) => {
        const txt = await file.text();
        if (disposed) return;
        const cues = parseSubtitles(txt, file.name);
        subtitleTracks.push({ id: `manual:${file.name}`, language: '', label: file.name, source: 'manual', cues });
        await selectSubtitleTrack(subtitleTracks.length - 1);
      },
      onUpdateSettings: (patch) => {
        currentSettings = { ...currentSettings, ...patch };
        onUpdateSettings(patch);
        applyAudioEffects();
        applyVideoAppearance();
        renderSubtitles();
        audioScreen.updateSettings(currentSettings);
        drawExtrasButtons();
      },
      onStartSleepTimer: (mins) => sleepTimer.start(mins, { fade: currentSettings.sleepFadeOut }),
      onCancelSleepTimer: () => sleepTimer.cancel(),
      onSetBrightnessDim: (val) => {
        brightnessDim = clampBrightnessDim(val);
        applyVideoAppearance();
      },
      onSaveStereoOverride: () => {
        saveStereoOverride(entry.name, { stereo: currentSettings.stereoMode, projection: currentSettings.stereoProjection });
        drawExtrasPanel();
      },
      onClearStereoOverride: () => {
        clearStereoOverride(entry.name);
        applyVideoAppearance();
        drawExtrasPanel();
      },
      onEnterVr: toggleVr,
    }));
  }

  function drawTime() {
    const duration = Number.isFinite(mediaEl.duration) ? mediaEl.duration : 0;
    const now = mediaEl.currentTime;
    const spoken = fill(strings.timeOf, { time: formatTime(now), duration: formatTime(mediaEl.duration) });
    seek.max = String(duration);
    if (!dragging) seek.value = String(now);
    seek.setAttribute('aria-valuetext', spoken);
    time.textContent = `${formatTime(now)} / ${formatTime(mediaEl.duration)}`;
  }

  function showFailure(kind) {
    if (failureShown === kind) return;
    failureShown = kind;
    surface.classList.add('is-failed');
    bar.hidden = true;
    if (isRemote) {
      message.textContent = fill(strings.openUrlCorsFailed, { url: entry.remoteUrl });
      message.hidden = false;
      return;
    }
    const say = (format) => {
      message.textContent = fill(strings[failureKeys[kind]], { name: entry.name, format: format ?? strings.formatUnknown });
      message.hidden = false;
    };
    say(null);
    containerOf(entry.file).then(say);
  }

  function draw() {
    const { state } = control;
    if (state.failure) {
      showFailure(state.failure);
      return;
    }
    message.hidden = !state.waiting;
    if (state.waiting) message.textContent = strings.pressPlay;
    const soundOnly = isMidi || state.soundOnly === true;
    surface.classList.toggle('is-sound-only', soundOnly);
    soundLine.hidden = !soundOnly || !audioScreen.node.hidden;
    audioScreen.setVisible(soundOnly);
    frameGroup.hidden = soundOnly;
    const paused = mediaEl.paused || mediaEl.ended;
    caption(playButton, paused ? strings.play : strings.pause, 'playPause', paused ? 'media.play' : 'media.pause');
    const rate = rateText(mediaEl.playbackRate);
    speedButton.querySelector('.command-caption').textContent = `${rate}x`;
    speedButton.setAttribute('aria-label', fill(strings.speedReset, { rate }));
    speedButton.title = titled(fill(strings.speedReset, { rate }), 'normalSpeed');
    const { a, b } = state.loop;
    caption(loopButton, a === null ? strings.loopStart : b === null ? strings.loopEnd : strings.loopClear, 'abLoop');
    loopLine.hidden = a === null;
    loopLine.textContent = a === null ? '' : b === null ? fill(strings.loopFrom, { a: formatTime(a) }) : fill(strings.loopRange, { a: formatTime(a), b: formatTime(b) });
    muteButton.setAttribute('aria-pressed', String(mediaEl.muted));
    volume.value = String(mediaEl.muted ? 0 : mediaEl.volume);
    if (!control.canStepBack() && !backMarked) {
      backMarked = true;
      const hadFocus = document.activeElement === frameBackButton;
      markUnavailable(frameBackButton, strings.frameBackUnavailable);
      if (hadFocus) frameBackButton.focus();
    }
    drawExtrasButtons();
    drawTime();
    dimClockOverlay.refreshMeta();
  }

  probeWebXrSupport().then((res) => {
    if (disposed) return;
    vrSupport = res;
    if (res.supported) {
      const replacement = button('enterVr', strings.enterVr, toggleVr, 'media.play-vr');
      vrBtn.replaceWith(replacement);
      vrBtn = replacement;
    }
    if (extrasOpen) drawExtrasPanel();
  });

  discoverTracks();
  applyAudioEffects();
  applyVideoAppearance();
  draw();
  if (!isMidi) control.start();

  return {
    surface,
    bar,
    get control() { return control; },
    isBlackScreenOpen: () => blackScreenActive,
    closeBlackScreen: () => toggleBlackScreen(false),
    updateSettings(nextSettings) {
      currentSettings = nextSettings;
      applyAudioEffects();
      applyVideoAppearance();
      renderSubtitles();
      audioScreen.updateSettings(currentSettings);
      dimClockOverlay.updateOptions();
      drawExtrasButtons();
      if (extrasOpen) drawExtrasPanel();
    },
    run(command) {
      const runner = runners[command];
      if (!runner) return false;
      runner();
      return true;
    },
    dispose() {
      disposed = true;
      if (hudTimer) clearTimeout(hudTimer);
      document.removeEventListener('visibilitychange', onVisibility);
      if (resume && !isMidi && !mediaEl.ended && Number.isFinite(mediaEl.currentTime) && mediaEl.currentTime > 2) {
        const dur = mediaEl.duration;
        if (!Number.isFinite(dur) || mediaEl.currentTime < dur - 3) resume.savePosition?.(mediaEl.currentTime, dur);
      }
      sleepTimer.dispose();
      mediaSession.dispose();
      stopSidecarAudio();
      audioScreen.dispose();
      audioProcessor?.dispose();
      stereoWebGl?.dispose();
      vrSession?.stop();
      dimClockOverlay.dispose();
      wakeLock?.release();
      control.dispose();
    },
  };
}
