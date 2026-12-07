import { classify, isExcluded } from './media-kind.js';
import { listMatchingFiles, sourceFromDirectoryHandle } from '../data/local-files.js';
import { loadMusicFolder, saveMusicFolder } from '../data/slideshow-music-store.js';

// One audio element and one object URL are owned by a slideshow run.
export function createSlideshowMusic({ onChange, makeAudio = () => new Audio(), urls = URL, random = Math.random }) {
  const state = { source: null, status: 'none', track: '', persistent: false, pickerFailed: false };
  let audio = null;
  let url = null;
  let entries = [];
  let current = null;
  let failed = new Set();
  let active = false;
  let eligible = false;
  let generation = 0;
  let blocked = false;
  let permissionNeeded = false;
  let selectionVersion = 0;
  let saving = Promise.resolve();

  function remember(handle) {
    saving = saving.then(() => saveMusicFolder(handle));
    return saving;
  }

  async function restore() {
    const version = selectionVersion;
    const handle = await loadMusicFolder();
    if (!handle || version !== selectionVersion) return;
    state.source = sourceFromDirectoryHandle(handle);
    state.persistent = true;
    try {
      const granted = typeof handle.queryPermission !== 'function' || await handle.queryPermission({ mode: 'read' }) === 'granted';
      if (version !== selectionVersion) return;
      if (!granted) { permissionNeeded = true; notify('permission'); return; }
      notify('selected');
      if (active) void load();
    } catch (error) {
      if (version === selectionVersion) { permissionNeeded = true; notify('permission'); }
    }
  }

  function notify(status, track = '') {
    state.status = status;
    state.track = track;
    onChange();
  }

  function releaseTrack() {
    if (audio) {
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      audio = null;
    }
    if (url) urls.revokeObjectURL(url);
    url = null;
  }

  function stopRun() {
    generation += 1;
    releaseTrack();
    entries = [];
    current = null;
    failed = new Set();
    blocked = false;
    notify(permissionNeeded ? 'permission' : state.source ? 'selected' : 'none');
  }

  async function playCurrent(token) {
    const player = audio;
    try {
      await player.play();
      if (token !== generation || player !== audio) return;
      if (!active || !eligible) { player.pause(); return; }
      blocked = false;
      notify('playing', current.name.replace(/\.[^.]+$/u, ''));
    } catch (error) {
      if (token !== generation || player !== audio) return;
      if (!active || !eligible || error?.name === 'AbortError') return;
      if (error?.name === 'NotAllowedError') {
        blocked = true;
        notify('gesture');
      } else {
        failCurrent(token);
      }
    }
  }

  function failCurrent(token) {
    if (token !== generation || !current) return;
    failed.add(current);
    advance();
  }

  function advance() {
    generation += 1;
    const token = generation;
    releaseTrack();
    const available = entries.filter((entry) => !failed.has(entry));
    if (!available.length) { notify('failed'); return; }
    const alternatives = available.filter((entry) => entry !== current);
    const pool = alternatives.length ? alternatives : available;
    current = pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))];
    if (!active || !eligible) { notify('paused'); return; }
    try {
      audio = makeAudio();
      url = urls.createObjectURL(current.file);
      audio.src = url;
      audio.onended = () => { if (token === generation) advance(); };
      audio.onerror = () => failCurrent(token);
      void playCurrent(token);
    } catch (error) {
      queueMicrotask(() => failCurrent(token));
    }
  }

  async function load() {
    const token = ++generation;
    notify('loading');
    try {
      const matches = (name) => !isExcluded(name) && classify(name) === 'AUDIO';
      const listed = state.source.handle ? await listMatchingFiles(state.source.handle, matches) : await state.source.list([]);
      if (token !== generation || !active) return;
      entries = listed.filter((entry) => !entry.isFolder && matches(entry.name));
      if (!entries.length) { notify('empty'); return; }
      if (eligible) advance();
      else notify('paused');
    } catch (error) {
      if (token === generation) notify('unavailable');
    }
  }

  void restore();
  return {
    state,
    select(source) {
      if (!source) return;
      const version = ++selectionVersion;
      stopRun();
      state.source = source;
      permissionNeeded = false;
      state.pickerFailed = false;
      state.persistent = false;
      notify('selected');
      void remember(source.handle ?? null).then((saved) => {
        if (version !== selectionVersion || !source.handle) return;
        state.persistent = !!saved;
        onChange();
      });
      if (active) void load();
    },
    clear() {
      selectionVersion += 1;
      state.source = null;
      state.persistent = false;
      state.pickerFailed = false;
      permissionNeeded = false;
      void remember(null);
      stopRun();
    },
    sourceUnavailable() { state.pickerFailed = true; onChange(); },
    start() {
      active = true;
      if (state.source && !permissionNeeded) void load();
    },
    stop() {
      active = false;
      eligible = false;
      stopRun();
    },
    setEligible(value) {
      eligible = value;
      if (!active || !state.source) return;
      if (!value) {
        audio?.pause();
        if (audio) notify(blocked ? 'gesture' : 'paused');
      } else if (audio && !blocked) {
        void playCurrent(generation);
      } else if (!audio && entries.length && state.status !== 'failed') {
        advance();
      }
    },
    skip() { if (active && eligible && entries.length) advance(); },
    resume() {
      if (!active || !eligible || !audio) return;
      blocked = false;
      void playCurrent(generation);
    },
    async reconnect() {
      const source = state.source;
      const version = selectionVersion;
      try {
        const granted = await source.handle.requestPermission({ mode: 'read' });
        if (version !== selectionVersion) return;
        if (granted !== 'granted') { notify('permission'); return; }
        permissionNeeded = false;
        notify('selected');
        if (active) void load();
      } catch (error) {
        if (version === selectionVersion) notify('permission');
      }
    },
  };
}
