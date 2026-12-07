import { prepareOutboundPlan } from '../app/sharing.js';
import { resolveFaviconRect } from '../data/streams-catalog.js';
import { commandButton, element } from './components.js';
import { buildSendToDialog } from './share-dialogs.js';

// Internet Streams UI view (F098, F099, F100, F102, F103): DOM only, full keyboard control,
// visible text state badges, disabled-with-reason unsupported controls, and 360/768/1280 layout.

function fmt(template, values = {}) {
  return String(template ?? '').replace(/\{(\w+)\}/g, (_, k) => (k in values ? String(values[k]) : ''));
}

function errorText(s, reason) {
  if (!reason) return '';
  if (reason === 'timeout') return s.streamsErrorTimeout;
  if (reason === 'mixed-content') return s.streamsErrorMixedContent;
  if (reason === 'encrypted-stream') return s.streamsErrorEncrypted;
  if (reason === 'unbounded-live-stream') return s.streamsErrorUnbounded;
  if (reason === 'dash-unsupported') return s.streamsErrorDash;
  if (reason === 'rtsp-unsupported') return s.streamsRtspUnsupported;
  return reason;
}

function phaseLabel(s, phase) {
  if (phase === 'connecting') return s.streamsStateConnecting;
  if (phase === 'playing') return s.streamsStatePlaying;
  if (phase === 'reconnecting') return s.streamsStateReconnecting;
  if (phase === 'failed') return s.streamsStateFailed;
  return s.streamsStateStopped;
}

function syncSelectOptions(selectEl, items, selectedValue, allLabel) {
  const current = [...selectEl.options].map((o) => o.value);
  const next = ['', ...items];
  const same = current.length === next.length && current.every((v, i) => v === next[i]);
  if (!same) {
    selectEl.replaceChildren(
      element('option', { value: '', text: allLabel }),
      ...items.map((val) => element('option', { value: val, text: val })),
    );
  }
  selectEl.value = next.includes(selectedValue) ? selectedValue : '';
}

function makeFaviconNode(channel, atlas, atlasBitmap) {
  if (!atlasBitmap || channel.faviconIndex === null || channel.faviconIndex === undefined) {
    return null;
  }
  const rect = resolveFaviconRect(channel.faviconIndex, atlas?.width || atlasBitmap.width, atlas?.height || atlasBitmap.height);
  if (!rect) return null;
  const canvas = element('canvas', { class: 'streams-favicon', width: 32, height: 32, 'aria-hidden': 'true' });
  const ctx = canvas.getContext?.('2d');
  if (ctx) {
    ctx.drawImage(atlasBitmap, rect.x, rect.y, rect.width, rect.height, 0, 0, 32, 32);
  }
  return canvas;
}

export function createStreamsView({
  session,
  getStrings,
  formatSize = (n) => `${n} B`,
  navigatorObj = globalThis.navigator,
  sharingStrings = null,
  onShareSystem = null,
  copyText = null,
} = {}) {
  const s0 = getStrings();
  const root = element('section', { class: 'streams-surface', id: 'streams-view' });

  const fileInput = element('input', {
    type: 'file',
    id: 'streams-file-input',
    accept: '.m3u,.m3u8,.sza-playlist.json,audio/x-mpegurl,application/vnd.apple.mpegurl',
    hidden: true,
  });
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (file) session.importPlaylistFile(file);
  });

  const btnRefresh = commandButton({
    id: 'streams.refreshCatalog',
    label: s0.streamsRefreshCatalog,
    glyphMeaning: 'action.import',
    rank: 'primary',
    onActivate: () => {
      if (session.state.refreshing) session.cancelCatalogRefresh();
      else session.refreshCatalog();
    },
  });
  const btnImportFile = commandButton({
    id: 'streams.importFile',
    label: s0.streamsImportFile,
    glyphMeaning: 'action.choose-file',
    onActivate: () => fileInput.click(),
  });
  const btnImportUrl = commandButton({
    id: 'streams.toggleImportUrl',
    label: s0.streamsImportUrlBtn,
    glyphMeaning: 'action.import',
    onActivate: () => session.togglePanel('import-url'),
  });
  const btnAddManual = commandButton({
    id: 'streams.toggleAddManual',
    label: s0.streamsAddManualBtn,
    glyphMeaning: 'action.choose-file',
    onActivate: () => session.togglePanel('manual'),
  });
  const btnExportM3u = commandButton({
    id: 'streams.exportM3u',
    label: s0.streamsExportM3u,
    glyphMeaning: 'action.export',
    onActivate: () => session.exportPlaylist(),
  });
  const btnSaveMp4 = commandButton({
    id: 'streams.toggleSaveMp4',
    label: s0.streamsSaveMp4Btn,
    glyphMeaning: 'action.export',
    onActivate: () => session.togglePanel('save-mp4'),
  });
  const btnDisplayMode = commandButton({
    id: 'streams.toggleDisplayMode',
    label: s0.streamsViewGrid,
    glyphMeaning: 'nav.menu',
    onActivate: () => session.setDisplayMode(session.state.displayMode === 'LIST' ? 'GRID' : 'LIST'),
  });

  const toolbar = element('div', { class: 'streams-toolbar', id: 'streams-toolbar' }, [
    btnRefresh,
    btnImportFile,
    btnImportUrl,
    btnAddManual,
    btnExportM3u,
    btnSaveMp4,
    btnDisplayMode,
    fileInput,
  ]);

  const noticeBox = element('div', { class: 'streams-notice', id: 'streams-notice', role: 'status', hidden: true });
  const panelsBox = element('div', { class: 'streams-panels', id: 'streams-panels', hidden: true });

  const searchInput = element('input', {
    type: 'search',
    id: 'streams-search',
    class: 'local-input',
    placeholder: s0.streamsSearchPlaceholder,
  });
  searchInput.addEventListener('input', () => session.setFilter({ query: searchInput.value }));

  const categorySelect = element('select', { id: 'streams-category', class: 'local-select' });
  categorySelect.addEventListener('change', () => session.setFilter({ category: categorySelect.value }));

  const topicSelect = element('select', { id: 'streams-topic', class: 'local-select' });
  topicSelect.addEventListener('change', () => session.setFilter({ topic: topicSelect.value }));

  const languageSelect = element('select', { id: 'streams-language', class: 'local-select' });
  languageSelect.addEventListener('change', () => session.setFilter({ language: languageSelect.value }));

  const countrySelect = element('select', { id: 'streams-country', class: 'local-select' });
  countrySelect.addEventListener('change', () => session.setFilter({ country: countrySelect.value }));

  const kindSelect = element('select', { id: 'streams-kind', class: 'local-select' }, [
    element('option', { value: 'ALL', text: s0.streamsKindAll }),
    element('option', { value: 'AUDIO', text: s0.streamsKindAudio }),
    element('option', { value: 'VIDEO', text: s0.streamsKindVideo }),
    element('option', { value: 'RTSP', text: s0.streamsKindRtsp }),
  ]);
  kindSelect.addEventListener('change', () => session.setFilter({ mediaKind: kindSelect.value }));

  const pinnedCheck = element('input', { type: 'checkbox', id: 'streams-pinned-only', class: 'boolean-check' });
  pinnedCheck.addEventListener('change', () => session.setFilter({ pinnedOnly: pinnedCheck.checked }));

  const sortSelect = element('select', { id: 'streams-sort', class: 'local-select' }, [
    element('option', { value: 'NAME', text: s0.streamsSortName }),
    element('option', { value: 'CATEGORY', text: s0.streamsSortCategory }),
    element('option', { value: 'RECENT', text: s0.streamsSortRecent }),
  ]);
  sortSelect.addEventListener('change', () => session.setFilter({ sort: sortSelect.value }));

  const filtersBar = element('div', { class: 'streams-filters', id: 'streams-filters' }, [
    element('div', { class: 'local-field' }, [element('label', { for: 'streams-search', text: s0.streamsSearchLabel }), searchInput]),
    element('div', { class: 'local-field' }, [element('label', { for: 'streams-category', text: s0.streamsCategoryLabel }), categorySelect]),
    element('div', { class: 'local-field' }, [element('label', { for: 'streams-topic', text: s0.streamsTopicLabel }), topicSelect]),
    element('div', { class: 'local-field' }, [element('label', { for: 'streams-language', text: s0.streamsLanguageLabel }), languageSelect]),
    element('div', { class: 'local-field' }, [element('label', { for: 'streams-country', text: s0.streamsCountryLabel }), countrySelect]),
    element('div', { class: 'local-field' }, [element('label', { for: 'streams-kind', text: s0.streamsKindLabel }), kindSelect]),
    element('label', { class: 'streams-check-label', for: 'streams-pinned-only' }, [pinnedCheck, element('span', { text: s0.streamsPinnedOnly })]),
    element('div', { class: 'local-field' }, [element('label', { for: 'streams-sort', text: s0.streamsSortLabel }), sortSelect]),
  ]);

  const radioBar = element('div', { class: 'streams-radio-bar', id: 'streams-radio-bar', hidden: true });

  const videoEl = element('video', { class: 'streams-video-el', id: 'streams-video-element', controls: true, playsinline: true });
  session.attachVideoElement(videoEl);
  const videoHeader = element('div', { class: 'streams-video-header' });
  const videoControls = element('div', { class: 'streams-video-controls' });
  const videoPanel = element('div', { class: 'streams-video-panel', id: 'streams-video-panel', hidden: true }, [
    videoHeader,
    videoEl,
    videoControls,
  ]);

  const countLine = element('p', { class: 'streams-count', id: 'streams-count' });
  const shareHost = element('div', { class: 'streams-share-host', id: 'streams-share-host', hidden: true });
  const listHost = element('div', { class: 'streams-list', id: 'streams-list' });

  root.append(toolbar, noticeBox, panelsBox, filtersBar, radioBar, videoPanel, shareHost, countLine, listHost);

  function closeShareDialog() {
    shareHost.hidden = true;
    shareHost.replaceChildren();
  }

  function openChannelShare(channel) {
    if (!sharingStrings) return;
    const plan = prepareOutboundPlan({
      title: channel.title,
      url: channel.url,
      text: channel.title,
    }, globalThis.window);
    const s = getStrings();
    const dlg = buildSendToDialog({
      plan,
      sharingStrings,
      strings: s,
      formatSize,
      onShareSystem: (payload) => (typeof onShareSystem === 'function' ? onShareSystem(payload) : { ok: false, unsupported: true, reason: 'no-share-api' }),
      onDownload: () => ({ ok: false }),
      onCopy: (value) => (typeof copyText === 'function' ? copyText(value) : false),
      onPrint: () => ({ ok: false, reason: 'no-printable-file' }),
      onClose: closeShareDialog,
    });
    shareHost.hidden = false;
    shareHost.replaceChildren(dlg);
    dlg.querySelector('button')?.focus();
  }

  let lastPanelSignature = '';

  function renderNotice(st, s) {
    const n = st.statusNotice;
    if (!n) {
      noticeBox.hidden = true;
      noticeBox.textContent = '';
      return;
    }
    noticeBox.hidden = false;
    if (n.kind === 'catalog-updated') {
      const base = fmt(s.streamsCatalogSummary, n);
      noticeBox.textContent = n.atlasDropped ? `${base} ${s.streamsAtlasDropped}` : base;
    } else if (n.kind === 'catalog-failed') {
      noticeBox.textContent = fmt(s.streamsCatalogFailed, { reason: errorText(s, n.reason) });
    } else if (n.kind === 'import-ok') {
      noticeBox.textContent = fmt(s.streamsImportOk, n);
    } else if (n.kind === 'import-failed') {
      if (n.status === 'HlsManifest') noticeBox.textContent = s.streamsImportHlsRejected;
      else if (n.status === 'JsonCarrierUnread') noticeBox.textContent = s.streamsImportJsonRejected;
      else if (n.status === 'MediaStreamRefused') noticeBox.textContent = s.streamsImportMediaRejected;
      else if (n.status === 'TooLarge') noticeBox.textContent = s.streamsImportTooLarge;
      else noticeBox.textContent = fmt(s.streamsImportFailed, { reason: errorText(s, n.status) });
    } else if (n.kind === 'rtsp-unsupported') {
      noticeBox.textContent = s.streamsRtspUnsupported;
    } else {
      noticeBox.textContent = errorText(s, n.reason || n.kind);
    }
  }

  function renderPanels(st, s) {
    if (!st.openPanel) {
      panelsBox.hidden = true;
      panelsBox.replaceChildren();
      lastPanelSignature = '';
      return;
    }
    const sig = `${st.openPanel}|${st.editingManualId || ''}|${st.save.busy}|${st.save.phase}|${st.save.completed}|${st.save.outcome || ''}|${st.save.reason || ''}`;
    if (sig === lastPanelSignature && panelsBox.childElementCount > 0) return;
    lastPanelSignature = sig;
    panelsBox.hidden = false;

    if (st.openPanel === 'import-url') {
      const urlInput = element('input', { type: 'url', id: 'streams-import-url-input', class: 'local-input', placeholder: 'https://example.com/playlist.m3u8' });
      const submitBtn = element('button', { type: 'submit', class: 'command command-primary', text: s.streamsImportUrlSubmit });
      const cancelBtn = element('button', { type: 'button', class: 'command', text: s.streamsManualCancel, onclick: () => session.togglePanel(null) });
      const form = element('form', {
        class: 'streams-panel-card',
        id: 'streams-import-url-panel',
        onsubmit: (e) => {
          e.preventDefault();
          session.importPlaylistUrl(urlInput.value);
        },
      }, [
        element('div', { class: 'local-field' }, [element('label', { for: 'streams-import-url-input', text: s.streamsImportUrlLabel }), urlInput]),
        element('div', { class: 'streams-panel-actions' }, [submitBtn, cancelBtn]),
      ]);
      panelsBox.replaceChildren(form);
      return;
    }

    if (st.openPanel === 'manual') {
      const editing = st.editingManualId ? st.sources.find((r) => r.id === st.editingManualId) : null;
      const titleInput = element('input', { type: 'text', id: 'streams-manual-title', class: 'local-input', value: editing?.title || '' });
      const urlInput = element('input', { type: 'url', id: 'streams-manual-url', class: 'local-input', value: editing?.url || '' });
      const kindIn = element('select', { id: 'streams-manual-kind', class: 'local-select' }, [
        element('option', { value: '', text: s.streamsManualKindAuto }),
        element('option', { value: 'AUDIO', text: s.streamsKindAudio }),
        element('option', { value: 'VIDEO', text: s.streamsKindVideo }),
        element('option', { value: 'RTSP', text: s.streamsKindRtsp }),
      ]);
      if (editing?.mediaKind) kindIn.value = editing.mediaKind;
      const form = element('form', {
        class: 'streams-panel-card',
        id: 'streams-manual-panel',
        onsubmit: (e) => {
          e.preventDefault();
          session.saveManualChannel({ title: titleInput.value, url: urlInput.value, mediaKind: kindIn.value });
        },
      }, [
        editing ? element('h3', { class: 'streams-panel-heading', text: s.streamsManualEditTitle }) : null,
        element('div', { class: 'local-field' }, [element('label', { for: 'streams-manual-title', text: s.streamsManualTitleLabel }), titleInput]),
        element('div', { class: 'local-field' }, [element('label', { for: 'streams-manual-url', text: s.streamsManualUrlLabel }), urlInput]),
        element('div', { class: 'local-field' }, [element('label', { for: 'streams-manual-kind', text: s.streamsManualKindLabel }), kindIn]),
        element('div', { class: 'streams-panel-actions' }, [
          element('button', { type: 'submit', class: 'command command-primary', text: s.streamsManualSave }),
          element('button', { type: 'button', class: 'command', text: s.streamsManualCancel, onclick: () => session.togglePanel(null) }),
        ]),
      ]);
      panelsBox.replaceChildren(form);
      return;
    }

    if (st.openPanel === 'save-mp4') {
      const urlInput = element('input', { type: 'url', id: 'streams-save-url', class: 'local-input', value: st.save.url || '' });
      const qualitySel = element('select', { id: 'streams-save-quality', class: 'local-select' }, [
        element('option', { value: '0', text: s.streamsSaveQualityBest }),
        element('option', { value: '720', text: s.streamsSaveQuality720 }),
        element('option', { value: '480', text: s.streamsSaveQuality480 }),
      ]);
      qualitySel.value = String(st.save.preferredHeight || 0);
      const canClip = typeof navigatorObj?.clipboard?.readText === 'function';
      const pasteBtn = element('button', {
        type: 'button',
        class: 'command',
        id: 'streams-save-paste',
        text: s.streamsPasteClipboard,
        disabled: !canClip,
        title: canClip ? s.streamsPasteClipboard : s.streamsClipboardUnavailable,
        onclick: async () => {
          if (!canClip) return;
          try {
            const clip = await navigatorObj.clipboard.readText();
            if (clip) urlInput.value = clip.trim();
          } catch {
            pasteBtn.disabled = true;
            pasteBtn.title = s.streamsClipboardUnavailable;
          }
        },
      });

      let statusLine = '';
      if (st.save.busy) {
        statusLine = st.save.indeterminate
          ? s.streamsSaveProbing
          : fmt(s.streamsSaveProgress, { completed: st.save.completed, total: st.save.total, size: formatSize(st.save.bytes) });
      } else if (st.save.outcome === 'saved-picker') {
        statusLine = fmt(s.streamsSaveOkPicker, { name: st.save.filename });
      } else if (st.save.outcome === 'download-handoff') {
        statusLine = fmt(s.streamsSaveOkDownload, { name: st.save.filename });
      } else if (st.save.outcome === 'cancelled') {
        statusLine = s.streamsSaveCancelled;
      } else if (st.save.outcome === 'failed') {
        statusLine = fmt(s.streamsSaveFailed, { reason: errorText(s, st.save.reason) });
      }

      const panel = element('form', {
        class: 'streams-panel-card',
        id: 'streams-save-mp4-panel',
        onsubmit: (e) => {
          e.preventDefault();
          session.startSaveMp4({ url: urlInput.value, preferredHeight: Number(qualitySel.value) });
        },
      }, [
        element('div', { class: 'local-field' }, [element('label', { for: 'streams-save-url', text: s.streamsSaveUrlLabel }), urlInput]),
        !canClip ? element('p', { class: 'streams-hint', text: s.streamsClipboardUnavailable }) : null,
        element('div', { class: 'local-field' }, [element('label', { for: 'streams-save-quality', text: s.streamsSaveQualityLabel }), qualitySel]),
        statusLine ? element('p', { class: 'streams-save-status', role: 'status', text: statusLine }) : null,
        element('div', { class: 'streams-panel-actions' }, [
          pasteBtn,
          element('button', { type: 'submit', class: 'command command-primary', id: 'streams-save-start', text: s.streamsSaveStart, disabled: st.save.busy }),
          st.save.busy ? element('button', { type: 'button', class: 'command', id: 'streams-save-cancel', text: s.streamsSaveCancel, onclick: () => session.cancelSaveMp4() }) : null,
          element('button', { type: 'button', class: 'command', text: s.streamsManualCancel, onclick: () => session.togglePanel(null) }),
        ]),
      ]);
      panelsBox.replaceChildren(panel);
    }
  }

  function renderRadio(st, s) {
    const r = st.radio;
    if (!r.channelId && r.phase === 'stopped') {
      radioBar.hidden = true;
      radioBar.replaceChildren();
      return;
    }
    radioBar.hidden = false;
    const statusText = r.errorReason
      ? `${phaseLabel(s, r.phase)}: ${errorText(s, r.errorReason)}`
      : phaseLabel(s, r.phase);
    const trackLine = r.nowPlaying
      ? `${s.streamsIcyLiveLabel}: ${r.nowPlaying}`
      : (r.icyState === 'unavailable' ? s.streamsIcyUnavailable : '');
    radioBar.replaceChildren(
      element('div', { class: 'streams-player-meta' }, [
        element('strong', { text: r.stationTitle }),
        element('span', { class: 'streams-state-badge', text: statusText }),
        trackLine ? element('span', { class: 'streams-track-title', text: trackLine }) : null,
      ]),
      element('div', { class: 'streams-player-actions' }, [
        r.autoplayBlocked ? element('button', { type: 'button', class: 'command command-primary', text: s.streamsResumeAudio, onclick: () => session.resumeRadioAfterGesture() }) : null,
        r.phase === 'failed' && r.retryable ? element('button', { type: 'button', class: 'command', text: s.streamsRetry, onclick: () => session.retryRadio() }) : null,
        element('button', { type: 'button', class: 'command', text: s.streamsStop, onclick: () => session.stopPlayback() }),
      ]),
    );
  }

  function renderVideo(st, s) {
    const v = st.video;
    if (!v.channelId && v.phase === 'idle') {
      videoPanel.hidden = true;
      videoHeader.replaceChildren();
      videoControls.replaceChildren();
      return;
    }
    videoPanel.hidden = false;
    const statusText = v.errorReason
      ? `${phaseLabel(s, v.phase)}: ${errorText(s, v.errorReason)}`
      : phaseLabel(s, v.phase);
    videoHeader.replaceChildren(
      element('strong', { text: v.title }),
      element('span', { class: 'streams-state-badge', text: statusText }),
      v.degraded ? element('span', { class: 'streams-hint', text: s.streamsNativeDegraded }) : null,
    );

    const disableSelectors = v.degraded || v.route === 'native' || v.route === 'progressive';
    const qSel = element('select', { id: 'streams-video-quality', class: 'local-select', disabled: disableSelectors || v.variants.length === 0 }, [
      element('option', { value: '0', text: s.streamsQualityAuto }),
      ...v.variants.map((vr) => element('option', { value: String(vr.height || 0), text: vr.height ? `${vr.height}p` : `${Math.round(vr.bandwidth / 1000)} kbps` })),
    ]);
    qSel.value = String(v.qualityCap?.maxHeight || 0);
    qSel.addEventListener('change', () => session.selectVideoQuality(Number(qSel.value)));

    const aSel = element('select', { id: 'streams-video-audio', class: 'local-select', disabled: disableSelectors || v.audioTracks.length === 0 }, [
      ...v.audioTracks.map((tr) => element('option', { value: tr.language || tr.name, text: tr.name || tr.language })),
    ]);
    if (v.selectedAudioLang) aSel.value = v.selectedAudioLang;
    aSel.addEventListener('change', () => session.selectVideoAudio(aSel.value));

    const subSel = element('select', { id: 'streams-video-subtitle', class: 'local-select', disabled: disableSelectors || v.subtitleTracks.length === 0 }, [
      element('option', { value: '', text: s.streamsSubtitlesOff }),
      ...v.subtitleTracks.map((tr) => element('option', { value: tr.language || tr.name, text: tr.name || tr.language })),
    ]);
    subSel.value = v.subtitlesEnabled ? (v.selectedSubtitleLang || '') : '';
    subSel.addEventListener('change', () => session.selectVideoSubtitle(subSel.value, Boolean(subSel.value)));

    videoControls.replaceChildren(
      element('button', { type: 'button', class: 'command', text: s.streamsPrevVideo, onclick: () => session.playAdjacentVideo(-1) }),
      element('button', { type: 'button', class: 'command', text: s.streamsNextVideo, onclick: () => session.playAdjacentVideo(1) }),
      v.phase === 'failed' && v.retryable ? element('button', { type: 'button', class: 'command', text: s.streamsRetry, onclick: () => session.retryVideo() }) : null,
      element('button', { type: 'button', class: 'command', text: s.streamsStop, onclick: () => session.stopPlayback() }),
      element('div', { class: 'local-field' }, [element('label', { for: 'streams-video-quality', text: s.streamsVideoQualityLabel }), qSel]),
      element('div', { class: 'local-field' }, [element('label', { for: 'streams-video-audio', text: s.streamsVideoAudioLabel }), aSel]),
      element('div', { class: 'local-field' }, [element('label', { for: 'streams-video-subtitle', text: s.streamsVideoSubtitleLabel }), subSel]),
    );
  }

  function renderList(st, s) {
    listHost.className = `streams-list ${st.displayMode === 'GRID' ? 'is-grid' : 'is-list'}`;
    countLine.textContent = fmt(s.streamsCountSummary, { shown: st.visible.length, total: st.filtered.length });

    if (st.sources.length === 0) {
      listHost.replaceChildren(element('p', { class: 'streams-empty', text: s.streamsCatalogEmpty }));
      return;
    }
    if (st.filtered.length === 0) {
      listHost.replaceChildren(element('p', { class: 'streams-empty', text: s.streamsNoMatches }));
      return;
    }

    const nodes = st.visible.map((ch) => {
      const isPlaying = st.radio.channelId === ch.id || st.video.channelId === ch.id;
      const isRtsp = ch.mediaKind === 'RTSP' || /^rtsp:\/\//iu.test(ch.url);
      const isAudio = ch.mediaKind === 'AUDIO';
      const saveDisabled = isRtsp || isAudio;
      const saveReason = isRtsp ? s.streamsSaveDisabledRtsp : (isAudio ? s.streamsSaveDisabledAudio : '');
      const originLabel = ch.sourceOrigin === 'MANUAL'
        ? s.streamsOriginManual
        : (ch.sourceOrigin === 'IMPORTED' ? s.streamsOriginImported : s.streamsOriginCatalog);
      const metaParts = [ch.mediaKind, originLabel, ch.category, ch.topic, ch.language, ch.country].filter(Boolean);
      const fav = makeFaviconNode(ch, st.atlas, st.atlasBitmap);

      return element('article', { class: `streams-card${ch.pinned ? ' is-pinned' : ''}`, 'data-channel-id': ch.id }, [
        element('div', { class: 'streams-card-head' }, [
          fav,
          element('div', { class: 'streams-card-title-wrap' }, [
            element('h3', { class: 'streams-card-title', text: ch.title }),
            element('p', { class: 'streams-card-meta', text: metaParts.join(' - ') }),
          ]),
          ch.pinned ? element('span', { class: 'streams-badge', text: s.streamsPinnedBadge }) : null,
          ch.access === 'geo' ? element('span', { class: 'streams-badge', text: s.streamsGeoBadge }) : null,
        ]),
        isRtsp ? element('p', { class: 'streams-hint', text: s.streamsRtspUnsupported }) : null,
        element('div', { class: 'streams-card-actions' }, [
          element('button', {
            type: 'button',
            class: 'command command-primary',
            text: isPlaying ? s.streamsStop : s.streamsPlay,
            disabled: isRtsp,
            title: isRtsp ? s.streamsRtspUnsupported : (isPlaying ? s.streamsStop : s.streamsPlay),
            onclick: () => (isPlaying ? session.stopPlayback() : session.playChannel(ch.id)),
          }),
          element('button', {
            type: 'button',
            class: 'command',
            text: ch.pinned ? s.streamsUnpin : s.streamsPin,
            onclick: () => session.togglePin(ch.id),
          }),
          ch.pinned ? element('button', { type: 'button', class: 'command', text: s.streamsMoveUp, onclick: () => session.movePinned(ch.id, -1) }) : null,
          ch.pinned ? element('button', { type: 'button', class: 'command', text: s.streamsMoveDown, onclick: () => session.movePinned(ch.id, 1) }) : null,
          element('button', {
            type: 'button',
            class: 'command',
            text: s.streamsSaveMp4Btn,
            disabled: saveDisabled,
            title: saveDisabled ? saveReason : s.streamsSaveMp4Btn,
            onclick: () => session.togglePanel('save-mp4', { url: ch.url, forceOpen: true }),
          }),
          sharingStrings ? element('button', {
            type: 'button',
            class: 'command',
            'data-command': 'streams.sendTo',
            text: sharingStrings.sendToAction,
            onclick: () => openChannelShare(ch),
          }) : null,
          ch.sourceOrigin === 'MANUAL' ? element('button', { type: 'button', class: 'command', text: s.streamsEdit, onclick: () => session.startEditManual(ch) }) : null,
          element('button', { type: 'button', class: 'command', text: s.streamsDelete, onclick: () => session.deleteChannel(ch.id) }),
        ]),
      ]);
    });

    if (st.hasMore) {
      nodes.push(element('button', { type: 'button', class: 'command', id: 'streams-show-more', text: s.streamsShowMore, onclick: () => session.showMore() }));
    }
    listHost.replaceChildren(...nodes);
  }

  function update() {
    const st = session.state;
    const s = getStrings();
    const refreshCap = btnRefresh.querySelector('.command-caption');
    if (refreshCap) refreshCap.textContent = st.refreshing ? s.streamsCancelRefresh : s.streamsRefreshCatalog;
    const modeCap = btnDisplayMode.querySelector('.command-caption');
    if (modeCap) modeCap.textContent = st.displayMode === 'LIST' ? s.streamsViewGrid : s.streamsViewList;

    syncSelectOptions(categorySelect, st.facets.categories, st.filter.category, s.streamsAllOption);
    syncSelectOptions(topicSelect, st.facets.topics, st.filter.topic, s.streamsAllOption);
    syncSelectOptions(languageSelect, st.facets.languages, st.filter.language, s.streamsAllOption);
    syncSelectOptions(countrySelect, st.facets.countries, st.filter.country, s.streamsAllOption);
    kindSelect.value = st.filter.mediaKind;
    pinnedCheck.checked = st.filter.pinnedOnly;
    sortSelect.value = st.filter.sort;
    if (searchInput.value !== st.filter.query) searchInput.value = st.filter.query;

    renderNotice(st, s);
    renderPanels(st, s);
    renderRadio(st, s);
    renderVideo(st, s);
    renderList(st, s);
  }

  update();

  return Object.freeze({
    root,
    update,
    dispose() {
      // Nothing extra beyond session lifecycle owned by main.js.
    },
  });
}
