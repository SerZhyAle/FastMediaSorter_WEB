import { saveBytes } from '../data/file-download.js';
import { log } from '../data/log.js';
import { exportExtendedM3u8, fetchPlaylistUrl, parseUserPlaylist } from '../data/playlist-parser.js';
import { assembleStreamToMp4, buildSafeMp4Filename, saveAssembledMp4 } from '../data/stream-mp4-assembler.js';
import { fetchStreamCatalog } from '../data/streams-catalog.js';
import { createStreamsStore } from '../data/streams-store.js';
import { syncPinnedStreams } from './quick-launch.js';
import { createRadioPlayer } from './stream-radio-player.js';
import { createVideoStreamPlayer } from './stream-video-player.js';
import { computeStreamFacets, filterAndSortStreams, visibleStreamSources } from './streams-filter.js';
import {
  buildFailureReport,
  classifyFailureCode,
  classifyTransportCategory,
  failureMessageKey,
  resolveChannelOwnership,
} from './streams-failure.js';

// Application session for the Internet Streams screen (F098, F099, F100, F102, F103) and STREAM-BANK rule 16.

export function createStreamsSession({
  store = createStreamsStore(),
  fetchImpl = globalThis.fetch,
  win = globalThis.window,
  getGlobalLanguage = () => 'en',
  productVersion = 'dev',
  copyText = null,
  timers = null,
  audioFactory = null,
  makeSink = null,
  scope = null,
  onChange = () => {},
} = {}) {
  let sources = [];
  let hiddenCatalog = {};
  let atlas = null;
  let atlasBitmap = null;
  let catalogMeta = null;
  let displayMode = 'LIST';
  let pageLimit = 50;
  let openPanel = null; // 'import-url' | 'manual' | 'save-mp4' | 'export-m3u' | 'hidden-catalog' | null
  let editingManualId = null;
  let refreshing = false;
  let refreshAbort = null;
  let saveAbort = null;
  let statusNotice = null;
  let pendingFocusChannelId = null;
  let failureDialog = null;
  let activePlayChannel = null;
  let lastRadioPhase = 'stopped';
  let lastVideoPhase = 'idle';
  let saveState = {
    busy: false,
    url: '',
    preferredHeight: 0,
    phase: 'idle',
    completed: 0,
    total: 0,
    bytes: 0,
    indeterminate: false,
    outcome: null,
    filename: '',
    reason: null,
    qualityNote: null,
  };
  let filter = {
    query: '',
    category: '',
    topic: '',
    language: '',
    country: '',
    mediaKind: 'ALL',
    pinnedOnly: false,
    sort: 'NAME',
  };

  let radioState = { phase: 'stopped', channelId: null, stationTitle: '', nowPlaying: null, icyState: 'none', autoplayBlocked: false, errorReason: null, retryable: false };
  let videoState = { phase: 'idle', channelId: null, title: '', route: 'none', degraded: false, degradedReason: null, variants: [], currentVariant: null, audioTracks: [], selectedAudioLang: null, subtitleTracks: [], selectedSubtitleLang: null, subtitlesEnabled: false, errorReason: null, retryable: false };

  function openFailureFromPlayer(surface, next) {
    const channel = sources.find((row) => row.id === next.channelId)
      || (activePlayChannel && activePlayChannel.id === next.channelId ? activePlayChannel : null);
    const ownership = resolveChannelOwnership(channel);
    const url = channel?.url || next.url || '';
    const route = next.route || 'none';
    const channelTitle = channel?.title || next.stationTitle || next.title || '';
    failureDialog = {
      surface,
      channelId: next.channelId ?? channel?.id ?? null,
      channelTitle,
      ownership,
      retryable: Boolean(next.retryable),
      errorReason: next.errorReason ?? null,
      failureCode: classifyFailureCode(next.errorReason),
      messageKey: failureMessageKey(next.errorReason),
      transportCategory: classifyTransportCategory({ surface, url, route }),
      reportText: buildFailureReport({
        productVersion,
        surface,
        url,
        route,
        errorReason: next.errorReason,
      }),
      confirmingDelete: false,
      copyStatus: null,
    };
  }

  const radioPlayer = createRadioPlayer({
    fetchImpl,
    pageProtocol: win?.location?.protocol || 'https:',
    ...(timers ? { timers } : {}),
    ...(audioFactory ? { audioFactory } : {}),
    ...(makeSink ? { makeSink } : {}),
    ...(scope ? { scope } : {}),
    onChange: (next) => {
      const enteredFailed = next.phase === 'failed' && lastRadioPhase !== 'failed';
      lastRadioPhase = next.phase;
      radioState = next;
      if (enteredFailed) openFailureFromPlayer('inline-audio', next);
      emit();
    },
  });

  const videoPlayer = createVideoStreamPlayer({
    fetchImpl,
    store,
    pageProtocol: win?.location?.protocol || 'https:',
    getGlobalLanguage,
    ...(timers ? { timers } : {}),
    ...(makeSink ? { makeSink } : {}),
    ...(scope ? { scope } : {}),
    onChange: (next) => {
      const enteredFailed = next.phase === 'failed' && lastVideoPhase !== 'failed';
      lastVideoPhase = next.phase;
      videoState = next;
      if (enteredFailed) openFailureFromPlayer('full-screen', next);
      emit();
    },
  });

  function emit() {
    onChange(snapshot());
  }

  async function decodeAtlasBitmap(nextAtlas) {
    atlasBitmap?.close?.();
    atlasBitmap = null;
    if (!nextAtlas?.bytes || typeof globalThis.createImageBitmap !== 'function') return;
    try {
      const bmp = await globalThis.createImageBitmap(new Blob([nextAtlas.bytes], { type: 'image/png' }));
      atlasBitmap = bmp;
      atlas = { ...nextAtlas, width: bmp.width, height: bmp.height };
    } catch (error) {
      log.info(`atlas bitmap decode skipped (${error && error.name})`);
    }
  }

  function snapshot() {
    const visibleSources = visibleStreamSources(sources, hiddenCatalog);
    const facets = computeStreamFacets(visibleSources);
    const filtered = filterAndSortStreams(visibleSources, filter);
    const visible = filtered.slice(0, pageLimit);
    const hiddenList = Object.values(hiddenCatalog)
      .sort((a, b) => (b.hiddenAt || 0) - (a.hiddenAt || 0) || (a.title || '').localeCompare(b.title || ''));
    return {
      sources,
      visibleSources,
      filtered,
      visible,
      hasMore: filtered.length > visible.length,
      facets,
      filter: { ...filter },
      displayMode,
      openPanel,
      editingManualId,
      refreshing,
      catalogMeta,
      atlas,
      atlasBitmap,
      hiddenCatalog: hiddenList,
      hiddenCatalogCount: hiddenList.length,
      failureDialog: failureDialog ? { ...failureDialog } : null,
      radio: radioState,
      video: videoState,
      save: { ...saveState },
      statusNotice,
    };
  }

  async function reloadFromStore() {
    const loaded = await store.loadAll();
    sources = loaded.sources;
    hiddenCatalog = loaded.hiddenCatalog && typeof loaded.hiddenCatalog === 'object' ? { ...loaded.hiddenCatalog } : {};
    catalogMeta = loaded.catalogMeta;
    atlas = loaded.atlas;
    syncPinnedStreams(visibleStreamSources(sources, hiddenCatalog));
    if (pendingFocusChannelId) {
      const target = sources.find((row) => row.id === pendingFocusChannelId);
      pendingFocusChannelId = null;
      if (target) filter = { ...filter, query: target.title || '' };
    }
    await decodeAtlasBitmap(atlas);
    emit();
  }

  return Object.freeze({
    get state() {
      return snapshot();
    },

    attachVideoElement(el) {
      videoPlayer.attachVideo(el);
    },

    async init() {
      await reloadFromStore();
    },

    setFilter(patch) {
      filter = { ...filter, ...patch };
      pageLimit = 50;
      emit();
    },

    showMore() {
      pageLimit += 50;
      emit();
    },

    setDisplayMode(mode) {
      displayMode = mode === 'GRID' ? 'GRID' : 'LIST';
      emit();
    },

    togglePanel(name, prefill = {}) {
      if (openPanel === name && !prefill.forceOpen) {
        openPanel = null;
        editingManualId = null;
      } else {
        openPanel = name;
        if (name !== 'manual') editingManualId = null;
        if (name === 'save-mp4' && prefill.url !== undefined) {
          saveState = { ...saveState, url: prefill.url, outcome: null, reason: null, qualityNote: null };
        }
      }
      emit();
    },

    startEditManual(channel) {
      if (!channel || channel.sourceOrigin !== 'MANUAL') return;
      editingManualId = channel.id;
      openPanel = 'manual';
      emit();
    },

    async refreshCatalog() {
      if (refreshing) return;
      refreshing = true;
      refreshAbort = new AbortController();
      statusNotice = null;
      emit();
      try {
        const result = await fetchStreamCatalog({ fetchImpl, signal: refreshAbort.signal });
        if (!result.ok) {
          if (result.reason !== 'aborted') {
            statusNotice = { kind: 'catalog-failed', reason: result.reason };
          }
          return;
        }
        let width = 0;
        let height = 0;
        if (result.atlasBytes && typeof globalThis.createImageBitmap === 'function') {
          try {
            const bmp = await globalThis.createImageBitmap(new Blob([result.atlasBytes], { type: 'image/png' }));
            width = bmp.width;
            height = bmp.height;
            bmp.close?.();
          } catch (error) {
            log.info(`catalog atlas dimensions skipped (${error && error.name})`);
          }
        }
        const merge = await store.mergeCatalog(result.entries, {
          atlasBytes: result.atlasBytes,
          atlasWidth: width,
          atlasHeight: height,
          atlasDroppedReason: result.atlasDroppedReason,
        });
        await reloadFromStore();
        statusNotice = {
          kind: 'catalog-updated',
          added: merge.added,
          updated: merge.updated,
          removed: merge.removed,
          atlasDropped: Boolean(result.atlasDroppedReason),
        };
      } finally {
        refreshing = false;
        refreshAbort = null;
        emit();
      }
    },

    cancelCatalogRefresh() {
      refreshAbort?.abort();
    },

    async importPlaylistFile(file) {
      if (!file) return;
      const bytes = new Uint8Array(await file.arrayBuffer());
      const parsed = parseUserPlaylist({ bytes, filename: file.name || '' });
      if (parsed.status !== 'Ok') {
        statusNotice = { kind: 'import-failed', status: parsed.status };
        emit();
        return;
      }
      const res = await store.importPlaylistEntries(parsed.entries);
      await reloadFromStore();
      statusNotice = {
        kind: 'import-ok',
        added: res.added,
        duplicate: res.duplicate,
        skipped: parsed.skipped,
        ignoredHeaders: parsed.ignoredHeaders || 0,
      };
      emit();
    },

    async importPlaylistUrl(url) {
      const parsed = await fetchPlaylistUrl({
        url,
        fetchImpl,
        pageProtocol: win?.location?.protocol || 'https:',
      });
      if (parsed.status !== 'Ok') {
        statusNotice = { kind: 'import-failed', status: parsed.status };
        emit();
        return false;
      }
      const res = await store.importPlaylistEntries(parsed.entries);
      await reloadFromStore();
      openPanel = null;
      statusNotice = {
        kind: 'import-ok',
        added: res.added,
        duplicate: res.duplicate,
        skipped: parsed.skipped,
        ignoredHeaders: parsed.ignoredHeaders || 0,
      };
      emit();
      return true;
    },

    exportPlaylist({ includeCustomHeaders = false } = {}) {
      const text = exportExtendedM3u8(sources, { includeCustomHeaders: Boolean(includeCustomHeaders) });
      saveBytes('streams-playlist.m3u8', new TextEncoder().encode(text), 'audio/x-mpegurl');
      if (openPanel === 'export-m3u') {
        openPanel = null;
        emit();
      }
    },

    async saveManualChannel({ title, url, mediaKind }) {
      const res = editingManualId
        ? await store.updateManual(editingManualId, { title, url, mediaKind })
        : await store.addManual({ title, url, mediaKind });
      if (!res.ok) {
        statusNotice = { kind: 'manual-failed', reason: res.reason };
        emit();
        return false;
      }
      editingManualId = null;
      openPanel = null;
      await reloadFromStore();
      return true;
    },

    async deleteChannel(id) {
      const res = await store.removeUserChannel(id);
      if (!res.ok) return false;
      if (radioState.channelId === id) radioPlayer.stop();
      if (videoState.channelId === id) videoPlayer.stop();
      if (failureDialog?.channelId === id) failureDialog = null;
      await reloadFromStore();
      return true;
    },

    async hideCatalogChannel(id) {
      const res = await store.hideCatalogChannel(id);
      if (!res.ok) return res;
      if (radioState.channelId === id) radioPlayer.stop();
      if (videoState.channelId === id) videoPlayer.stop();
      if (failureDialog?.channelId === id) failureDialog = null;
      await reloadFromStore();
      return res;
    },

    async unhideCatalogChannel(url) {
      const res = await store.unhideCatalogChannel(url);
      await reloadFromStore();
      return res;
    },

    async resetHiddenCatalogChannels() {
      const res = await store.resetHiddenCatalogChannels();
      if (openPanel === 'hidden-catalog') openPanel = null;
      await reloadFromStore();
      return res;
    },

    keepFailedChannel() {
      if (!failureDialog) return;
      failureDialog = null;
      emit();
    },

    retryFailedChannel() {
      if (!failureDialog || !failureDialog.retryable) return false;
      const surface = failureDialog.surface;
      failureDialog = null;
      if (surface === 'inline-audio') radioPlayer.retry();
      else videoPlayer.retry();
      return true;
    },

    async copyFailureReport() {
      if (!failureDialog) return { ok: false, text: '' };
      const text = failureDialog.reportText;
      let ok = false;
      if (typeof copyText === 'function') {
        ok = Boolean(await copyText(text));
      } else if (typeof win?.navigator?.clipboard?.writeText === 'function') {
        try {
          await win.navigator.clipboard.writeText(text);
          ok = true;
        } catch (error) {
          log.info(`streams failure report copy refused (${error && error.name})`);
          ok = false;
        }
      }
      failureDialog = { ...failureDialog, copyStatus: ok ? 'copied' : 'failed' };
      emit();
      return { ok, text };
    },

    async hideFailedChannel() {
      if (!failureDialog || failureDialog.ownership !== 'catalog') {
        return { ok: false, reason: 'not-catalog' };
      }
      const id = failureDialog.channelId;
      const res = await store.hideCatalogChannel(id);
      if (!res.ok) return res;
      if (radioState.channelId === id) radioPlayer.stop();
      if (videoState.channelId === id) videoPlayer.stop();
      failureDialog = null;
      await reloadFromStore();
      return res;
    },

    requestDeleteFailedChannel() {
      if (!failureDialog || failureDialog.ownership !== 'user') return false;
      failureDialog = { ...failureDialog, confirmingDelete: true };
      emit();
      return true;
    },

    cancelDeleteFailedChannel() {
      if (!failureDialog || !failureDialog.confirmingDelete) return false;
      failureDialog = { ...failureDialog, confirmingDelete: false };
      emit();
      return true;
    },

    async confirmDeleteFailedChannel() {
      if (!failureDialog || failureDialog.ownership !== 'user' || !failureDialog.confirmingDelete) {
        return { ok: false, reason: 'confirmation-required' };
      }
      const id = failureDialog.channelId;
      const res = await store.removeUserChannel(id);
      if (!res.ok) return res;
      if (radioState.channelId === id) radioPlayer.stop();
      if (videoState.channelId === id) videoPlayer.stop();
      failureDialog = null;
      await reloadFromStore();
      return res;
    },

    async togglePin(id) {
      const target = sources.find((row) => row.id === id);
      if (!target) return;
      if (target.pinned) await store.unpin(id);
      else await store.pinToTop(id);
      await reloadFromStore();
    },

    async movePinned(id, delta) {
      const pinned = filterAndSortStreams(visibleStreamSources(sources, hiddenCatalog), { pinnedOnly: true }).map((r) => r.id);
      const idx = pinned.indexOf(id);
      const nextIdx = idx + delta;
      if (idx < 0 || nextIdx < 0 || nextIdx >= pinned.length) return;
      const reordered = [...pinned];
      const [moved] = reordered.splice(idx, 1);
      reordered.splice(nextIdx, 0, moved);
      await store.reorderPinned(reordered);
      await reloadFromStore();
    },

    playChannel(id) {
      const channel = sources.find((row) => row.id === id);
      if (!channel) return;
      failureDialog = null;
      activePlayChannel = channel;
      if (channel.mediaKind === 'RTSP' || /^rtsp:\/\//iu.test(channel.url)) {
        radioPlayer.stop();
        videoPlayer.stop();
        statusNotice = { kind: 'rtsp-unsupported' };
        emit();
        return;
      }
      statusNotice = null;
      if (channel.mediaKind === 'AUDIO') {
        videoPlayer.stop();
        if (radioState.channelId === channel.id && (radioState.phase === 'playing' || radioState.phase === 'connecting')) {
          radioPlayer.stop();
        } else {
          radioPlayer.play(channel);
        }
        return;
      }
      radioPlayer.stop();
      videoPlayer.play(channel);
    },

    stopPlayback() {
      failureDialog = null;
      activePlayChannel = null;
      radioPlayer.stop();
      videoPlayer.stop();
    },

    focusChannel(channelId) {
      const id = typeof channelId === 'string' ? channelId.trim() : '';
      if (!id) return;
      const target = sources.find((row) => row.id === id);
      if (!target) {
        pendingFocusChannelId = id;
        return;
      }
      filter = { ...filter, query: target.title || '' };
      emit();
    },

    retryRadio() {
      failureDialog = null;
      radioPlayer.retry();
    },

    resumeRadioAfterGesture() {
      radioPlayer.resumeAfterGesture();
    },

    retryVideo() {
      failureDialog = null;
      videoPlayer.retry();
    },

    playAdjacentVideo(delta) {
      const videos = filterAndSortStreams(visibleStreamSources(sources, hiddenCatalog), filter).filter((row) => row.mediaKind === 'VIDEO');
      if (videos.length === 0) return;
      const idx = videos.findIndex((row) => row.id === videoState.channelId);
      const next = idx < 0
        ? videos[0]
        : videos[(idx + delta + videos.length) % videos.length];
      if (next) {
        failureDialog = null;
        activePlayChannel = next;
        videoPlayer.play(next);
      }
    },

    selectVideoQuality(height) {
      return videoPlayer.setQualityCapHeight(height);
    },

    selectVideoAudio(lang) {
      return videoPlayer.setAudioLanguage(lang);
    },

    selectVideoSubtitle(lang, enabled) {
      return videoPlayer.setSubtitlePreference(lang, enabled);
    },

    async startSaveMp4({ url, preferredHeight = 0 }) {
      if (saveState.busy) return;
      saveAbort = new AbortController();
      saveState = {
        busy: true,
        url,
        preferredHeight: Number(preferredHeight) || 0,
        phase: 'probing',
        completed: 0,
        total: 0,
        bytes: 0,
        indeterminate: true,
        outcome: null,
        filename: '',
        reason: null,
        qualityNote: null,
      };
      emit();

      try {
        const assembled = await assembleStreamToMp4({
          url,
          preferredHeight: Number(preferredHeight) || null,
          fetchImpl,
          signal: saveAbort.signal,
          pageProtocol: win?.location?.protocol || 'https:',
          onProgress: (p) => {
            saveState = { ...saveState, ...p };
            emit();
          },
        });
        if (!assembled.ok) {
          saveState = {
            ...saveState,
            busy: false,
            phase: 'failed',
            outcome: assembled.reason === 'aborted' ? 'cancelled' : 'failed',
            reason: assembled.reason,
          };
          emit();
          return;
        }
        const filename = buildSafeMp4Filename();
        const saved = await saveAssembledMp4({ bytes: assembled.bytes, filename, win });
        if (!saved.ok) {
          saveState = {
            ...saveState,
            busy: false,
            phase: saved.cancelled ? 'cancelled' : 'failed',
            outcome: saved.cancelled ? 'cancelled' : 'failed',
            reason: saved.reason,
          };
          emit();
          return;
        }
        saveState = {
          ...saveState,
          busy: false,
          phase: 'done',
          outcome: saved.outcome,
          filename: saved.filename,
          reason: null,
          qualityNote: assembled.qualityNote,
        };
        emit();
      } finally {
        saveAbort = null;
      }
    },

    cancelSaveMp4() {
      saveAbort?.abort();
    },

    dispose() {
      refreshAbort?.abort();
      saveAbort?.abort();
      radioPlayer.stop();
      videoPlayer.stop();
      atlasBitmap?.close?.();
      atlasBitmap = null;
    },
  });
}
