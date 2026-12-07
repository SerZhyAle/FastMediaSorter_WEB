import { buildYoutubeMusicUrl, cleanTrackTitle, findActiveLyricIndex } from '../app/audio-extras.js';
import { audioBackdrops, lyricsFontSizes, wavePalettes } from '../app/local-settings.js';
import { searchCoverArt, searchLyrics } from '../data/audio-online.js';
import { findFolderCover, readAudioTags } from '../data/audio-tags.js';
import { log } from '../data/log.js';
import { parseLrc } from '../data/subtitles.js';
import { commandButton, element } from './components.js';

// Music file screen (matrix rows 75 and 158, F075 and F158):
// embedded or folder cover art, tags, WAVE-PARTICLES 0.16 backdrop, pastel equalizer bars,
// OPFS looping video backdrop, synced/plain lyrics, opt-in online cover/lyrics, YouTube Music hand-off.

function isReducedMotion() {
  return Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
}

function isLightTheme() {
  return document.documentElement.getAttribute('data-theme') === 'light';
}

export function createAudioScreen({
  entry,
  media,
  siblingEntries = [],
  settings,
  onUpdateSettings,
  strings,
  audioProcessor = null,
  backdropStore = null,
}) {
  const root = element('div', { class: 'audio-screen', hidden: true });
  const backdropHost = element('div', { class: 'audio-backdrop-host', 'aria-hidden': 'true' });
  const coverImg = element('img', { class: 'audio-cover', alt: '', hidden: true });
  const coverFallback = element('div', { class: 'audio-cover-fallback', 'aria-hidden': 'true', text: '♫' });
  const titleEl = element('h3', { class: 'audio-title', text: cleanTrackTitle(entry.name) || entry.name });
  const metaList = element('dl', { class: 'audio-meta' });
  const statusEl = element('p', { class: 'audio-status', role: 'status', hidden: true });
  const lyricsPanel = element('div', { class: 'audio-lyrics-overlay', hidden: true });

  let tags = { title: '', artist: '', album: '', year: '', genre: '', lyrics: '', picture: null };
  let syncedLyrics = [];
  let plainLyrics = '';
  let lyricsOpen = false;
  let coverObjectUrl = null;
  let videoBackdropUrl = null;
  let waveInstance = null;
  let eqRaf = 0;
  let disposed = false;
  let activeBackdropMode = null;
  let activeWavePalette = null;
  let activeVideoId = null;

  const backdropSelect = element('select', {
    id: 'audio-backdrop-select',
    class: 'select-field',
    'data-command': 'player.audioBackdrop',
    'aria-label': strings.audioBackdrop,
  });
  const backdropLabels = {
    'wave-particles': strings.backdropWaveParticles,
    'equalizer-bars': strings.backdropEqualizerBars,
    'video-backdrop': strings.backdropVideo,
    none: strings.backdropNone,
  };
  for (const mode of audioBackdrops) {
    backdropSelect.append(element('option', { value: mode, text: backdropLabels[mode] || mode }));
  }
  backdropSelect.value = settings.audioBackdrop;
  backdropSelect.addEventListener('change', () => onUpdateSettings({ audioBackdrop: backdropSelect.value }));

  const paletteSelect = element('select', {
    id: 'audio-wave-palette',
    class: 'select-field',
    'aria-label': strings.wavePalette,
  });
  const paletteLabels = {
    DYNAMIC: strings.paletteDynamic,
    GREEN: strings.paletteGreen,
    PINK: strings.palettePink,
    BLUE: strings.paletteBlue,
  };
  for (const key of wavePalettes) {
    paletteSelect.append(element('option', { value: key, text: paletteLabels[key] || key }));
  }
  paletteSelect.value = settings.wavePalette;
  paletteSelect.addEventListener('change', () => onUpdateSettings({ wavePalette: paletteSelect.value }));

  const lyricsBtn = commandButton({
    id: 'player.lyrics',
    label: strings.audioLyrics,
    onActivate: () => {
      lyricsOpen = !lyricsOpen;
      renderLyrics();
    },
  });
  const findCoverBtn = commandButton({
    id: 'audio.searchCover',
    label: strings.audioSearchCover,
    onActivate: () => runCoverSearch(),
  });
  const findLyricsBtn = commandButton({
    id: 'audio.searchLyrics',
    label: strings.audioSearchLyrics,
    onActivate: () => runLyricsSearch(),
  });
  const ytLink = element('a', {
    class: 'command command-ordinary',
    'data-command': 'player.youtubeMusic',
    href: buildYoutubeMusicUrl({ artist: tags.artist, title: tags.title, filename: entry.name }),
    target: '_blank',
    rel: 'noopener noreferrer',
    text: strings.audioYoutubeMusic,
  });

  const videoImportInput = element('input', { type: 'file', accept: 'video/mp4,video/webm,video/quicktime', hidden: true });
  videoImportInput.addEventListener('change', async () => {
    const file = videoImportInput.files?.[0];
    videoImportInput.value = '';
    if (!file || !backdropStore) return;
    try {
      const saved = await backdropStore.saveFile(file);
      onUpdateSettings({ audioBackdrop: 'video-backdrop', activeVideoBackdropId: saved.id });
    } catch (error) {
      log.warn(`video backdrop import failed (${error && error.name})`);
    }
  });
  const importBackdropBtn = commandButton({
    id: 'audio.importBackdrop',
    label: strings.backdropImportVideo,
    onActivate: () => videoImportInput.click(),
  });

  const card = element('div', { class: 'audio-card' }, [
    element('div', { class: 'audio-cover-wrap' }, [coverImg, coverFallback]),
    element('div', { class: 'audio-info' }, [
      titleEl,
      metaList,
      element('div', { class: 'command-row audio-actions' }, [
        backdropSelect,
        paletteSelect,
        lyricsBtn,
        findCoverBtn,
        findLyricsBtn,
        ytLink,
        importBackdropBtn,
        videoImportInput,
      ]),
      statusEl,
    ]),
  ]);

  root.append(backdropHost, card, lyricsPanel);

  function setStatus(text) {
    statusEl.textContent = text || '';
    statusEl.hidden = !text;
  }

  function showCoverUrl(url, revokePrevious = false) {
    if (coverObjectUrl && revokePrevious) {
      URL.revokeObjectURL(coverObjectUrl);
      coverObjectUrl = null;
    }
    if (!url) {
      coverImg.hidden = true;
      coverFallback.hidden = false;
      return;
    }
    coverImg.src = url;
    coverImg.hidden = false;
    coverFallback.hidden = true;
  }

  function renderMeta() {
    titleEl.textContent = tags.title || cleanTrackTitle(entry.name) || entry.name;
    ytLink.href = buildYoutubeMusicUrl({ artist: tags.artist, title: tags.title, filename: entry.name });
    const rows = [
      [strings.audioTagArtist, tags.artist],
      [strings.audioTagAlbum, tags.album],
      [strings.audioTagYear, tags.year],
      [strings.audioTagGenre, tags.genre],
    ].filter(([, val]) => Boolean(val));
    metaList.replaceChildren(...rows.flatMap(([k, v]) => [
      element('dt', { text: k }),
      element('dd', { text: v }),
    ]));
  }

  function renderLyrics() {
    lyricsPanel.hidden = !lyricsOpen;
    lyricsPanel.className = `audio-lyrics-overlay is-size-${settings.lyricsFontSize || 'medium'}`;
    if (!lyricsOpen) return;
    if (syncedLyrics.length > 0) {
      const activeIdx = findActiveLyricIndex(syncedLyrics, media.currentTime || 0);
      lyricsPanel.replaceChildren(...syncedLyrics.map((line, idx) => element('p', {
        class: `audio-lyric-line${idx === activeIdx ? ' is-active' : ''}`,
        text: line.text,
      })));
      const activeNode = lyricsPanel.querySelector('.is-active');
      activeNode?.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    if (plainLyrics) {
      lyricsPanel.replaceChildren(element('pre', { class: 'audio-lyric-plain', text: plainLyrics }));
      return;
    }
    lyricsPanel.replaceChildren(element('p', { class: 'audio-lyric-plain', text: strings.audioOnlineNotFound }));
  }

  async function runCoverSearch() {
    if (!settings.allowOnlineAudioLookup) {
      setStatus(strings.audioOnlineNeedOptIn);
      return;
    }
    setStatus('..');
    const res = await searchCoverArt({ artist: tags.artist, title: tags.title, album: tags.album, filename: entry.name }, { allowOnline: true });
    if (disposed) return;
    if (res.ok && res.url) {
      showCoverUrl(res.url, true);
      setStatus(res.source);
    } else {
      setStatus(strings.audioOnlineNotFound);
    }
  }

  async function runLyricsSearch() {
    if (!settings.allowOnlineAudioLookup) {
      setStatus(strings.audioOnlineNeedOptIn);
      return;
    }
    setStatus('..');
    const res = await searchLyrics({ artist: tags.artist, title: tags.title, filename: entry.name }, { allowOnline: true });
    if (disposed) return;
    if (res.ok) {
      syncedLyrics = res.synced ? parseLrc(res.synced) : [];
      plainLyrics = res.plain || '';
      lyricsOpen = true;
      renderLyrics();
      setStatus(res.source);
    } else {
      setStatus(strings.audioOnlineNotFound);
    }
  }

  function stopBackdrop() {
    if (waveInstance) {
      waveInstance.stop();
      waveInstance = null;
    }
    if (eqRaf) {
      cancelAnimationFrame(eqRaf);
      eqRaf = 0;
    }
    if (videoBackdropUrl) {
      URL.revokeObjectURL(videoBackdropUrl);
      videoBackdropUrl = null;
    }
    backdropHost.replaceChildren();
  }

  function startEqualizerBars(canvas) {
    const ctx = canvas.getContext('2d');
    const barCount = 20;
    let phase = 0;
    const drawEq = () => {
      if (disposed) return;
      const w = canvas.clientWidth || 640;
      const h = canvas.clientHeight || 360;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.clearRect(0, 0, w, h);
      const levels = audioProcessor?.getFrequencyLevels?.(barCount);
      const barW = Math.max(4, (w / barCount) * 0.65);
      const gap = w / barCount;
      for (let i = 0; i < barCount; i += 1) {
        const wave = 0.28 + 0.22 * Math.sin(phase + i * 0.45);
        const live = levels ? levels[i] : 0;
        const amp = Math.max(0.08, Math.min(0.92, live > 0.02 ? live : wave));
        const bh = amp * h * 0.68;
        const hue = (i * 14 + phase * 18) % 360;
        // fixed-colour: pastel animated equalizer bars over self-painting dark/light audio canvas
        ctx.fillStyle = `hsla(${hue.toFixed(0)}, 68%, ${isLightTheme() ? 45 : 70}%, 0.42)`;
        ctx.fillRect(i * gap + (gap - barW) / 2, h - bh, barW, bh);
      }
      if (!isReducedMotion()) {
        phase += 0.035;
        eqRaf = requestAnimationFrame(drawEq);
      }
    };
    drawEq();
  }

  async function syncBackdrop() {
    if (disposed || root.hidden) return;
    const mode = settings.audioBackdrop || 'wave-particles';
    const palette = settings.wavePalette || 'DYNAMIC';
    const vidId = settings.activeVideoBackdropId || '';
    if (mode === activeBackdropMode && (mode !== 'wave-particles' || palette === activeWavePalette) && (mode !== 'video-backdrop' || vidId === activeVideoId)) {
      return;
    }
    activeBackdropMode = mode;
    activeWavePalette = palette;
    activeVideoId = vidId;
    stopBackdrop();

    if (mode === 'none') return;

    if (mode === 'wave-particles' && typeof globalThis.WaveParticles?.create === 'function') {
      const canvas = element('canvas', { class: 'audio-backdrop-canvas' });
      backdropHost.append(canvas);
      waveInstance = globalThis.WaveParticles.create(canvas, {
        palette,
        isLight: isLightTheme,
        reducedMotion: isReducedMotion,
      });
      waveInstance.start();
      return;
    }

    if (mode === 'equalizer-bars' || mode === 'wave-particles') {
      const canvas = element('canvas', { class: 'audio-backdrop-canvas' });
      backdropHost.append(canvas);
      startEqualizerBars(canvas);
      return;
    }

    if (mode === 'video-backdrop' && backdropStore) {
      let targetId = vidId;
      if (!targetId) {
        const items = await backdropStore.list();
        targetId = items[0]?.id || '';
      }
      if (!targetId || disposed) return;
      const url = await backdropStore.getObjectUrl(targetId);
      if (!url || disposed) {
        if (url) URL.revokeObjectURL(url);
        return;
      }
      videoBackdropUrl = url;
      const vid = element('video', { class: 'audio-backdrop-video', src: url, loop: true, muted: true, autoplay: true, playsinline: true });
      backdropHost.append(vid);
      Promise.resolve(vid.play()).catch((error) => log.info(`backdrop video play skipped (${error && error.name})`));
    }
  }

  async function loadMetadata() {
    if (entry.file) {
      tags = await readAudioTags(entry.file);
      if (disposed) return;
      if (tags.lyrics) {
        const lrc = parseLrc(tags.lyrics);
        if (lrc.length > 0) syncedLyrics = lrc;
        else plainLyrics = tags.lyrics;
      }
      if (tags.picture?.bytes) {
        const blob = new Blob([tags.picture.bytes], { type: tags.picture.mime || 'image/jpeg' });
        coverObjectUrl = URL.createObjectURL(blob);
        showCoverUrl(coverObjectUrl, false);
      } else {
        const folderCover = findFolderCover(siblingEntries);
        if (folderCover?.file) {
          coverObjectUrl = URL.createObjectURL(folderCover.file);
          showCoverUrl(coverObjectUrl, false);
        }
      }
    }
    const baseStem = String(entry.name || '').replace(/\.[^.]+$/u, '').toLowerCase();
    const lrcEntry = siblingEntries.find((item) => !item.isFolder && item.name.toLowerCase() === `${baseStem}.lrc`);
    if (lrcEntry?.file) {
      const txt = await lrcEntry.file.text();
      if (!disposed) {
        const lrc = parseLrc(txt);
        if (lrc.length > 0) syncedLyrics = lrc;
        else plainLyrics = txt;
      }
    }
    if (!disposed) renderMeta();
  }

  const onVisibility = () => {
    if (!waveInstance) return;
    if (document.hidden) waveInstance.pause();
    else waveInstance.resume();
  };
  document.addEventListener('visibilitychange', onVisibility);

  const onTimeUpdate = () => { if (lyricsOpen && syncedLyrics.length > 0) renderLyrics(); };
  media.addEventListener('timeupdate', onTimeUpdate);

  loadMetadata();

  return {
    node: root,
    getMetadata: () => ({ ...tags, coverUrl: coverObjectUrl }),
    setVisible(visible) {
      root.hidden = !visible;
      if (visible) syncBackdrop();
      else stopBackdrop();
    },
    updateSettings(nextSettings) {
      settings = nextSettings;
      backdropSelect.value = settings.audioBackdrop;
      paletteSelect.value = settings.wavePalette;
      if (!root.hidden) syncBackdrop();
      if (lyricsOpen) renderLyrics();
    },
    dispose() {
      disposed = true;
      stopBackdrop();
      document.removeEventListener('visibilitychange', onVisibility);
      media.removeEventListener('timeupdate', onTimeUpdate);
      if (coverObjectUrl) {
        URL.revokeObjectURL(coverObjectUrl);
        coverObjectUrl = null;
      }
    },
  };
}
