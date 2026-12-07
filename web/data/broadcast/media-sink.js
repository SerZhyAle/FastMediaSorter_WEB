import { log } from '../log.js';

// The page's media element fed by Media Source Extensions, or by ManagedMediaSource where the engine
// has no MediaSource (iPhone). One SourceBuffer per track; segments queue while one is appended. The
// object URL names the page's own media source and carries no media (DEVICE-EXCHANGE item FN).

export const probeCodecs = Object.freeze({
  audio: 'audio/mp4; codecs="mp4a.40.2"',
  video: 'video/mp4; codecs="avc1.42E01E"',
});

const maxQueued = 300;

export function mediaSourceClass(scope = globalThis) {
  return scope.MediaSource ?? scope.ManagedMediaSource ?? null;
}

// What this engine can play of a broadcast: 'audio' needs AAC-LC in fMP4, 'video' H.264 as well.
export function canPlay(kind, scope = globalThis) {
  const Source = mediaSourceClass(scope);
  if (!Source || typeof Source.isTypeSupported !== 'function') return false;
  if (!Source.isTypeSupported(probeCodecs.audio)) return false;
  return kind !== 'video' || Source.isTypeSupported(probeCodecs.video);
}

function createTrack(source, mime, onFailure) {
  const buffer = source.addSourceBuffer(mime);
  const queue = [];
  let current = mime;
  let quotaHits = 0;

  function pump() {
    if (buffer.updating || queue.length === 0 || source.readyState !== 'open') return;
    const job = queue[0];
    try {
      if (job.changeType) {
        buffer.changeType(job.changeType);
        job.changeType = null;
      }
      buffer.appendBuffer(job.bytes);
      queue.shift();
    } catch (error) {
      if (error && error.name === 'QuotaExceededError') {
        quotaHits += 1;
        log.warn(`broadcast buffer full, dropping what is behind the position (${quotaHits})`);
        return;
      }
      onFailure('append', error && error.name);
    }
  }

  buffer.addEventListener('updateend', pump);
  buffer.addEventListener('error', () => onFailure('decode', 'SourceBuffer error'));

  return Object.freeze({
    // The first init of a new track: queued at once, ahead of its fragments, and appended a microtask later,
    // once every track's SourceBuffer exists (the inits arrive together).
    start(bytes) {
      queue.push({ changeType: null, bytes });
      queueMicrotask(pump);
    },
    init(mime, bytes) {
      queue.push({ changeType: mime !== current && typeof buffer.changeType === 'function' ? mime : null, bytes });
      current = mime;
      pump();
    },
    append(bytes) {
      // A SourceBuffer that stopped taking segments is a failure, never an unbounded queue.
      if (queue.length >= maxQueued) {
        onFailure('append', `queue over ${maxQueued} segments`);
        return;
      }
      queue.push({ changeType: null, bytes });
      pump();
    },
    // Drops what lies more than half a second before `before`; a remove ends in `updateend`, which pumps.
    evict(before) {
      if (buffer.updating || buffer.buffered.length === 0) return;
      if (buffer.buffered.start(0) < before - 0.5) buffer.remove(0, before);
    },
    get queued() {
      return queue.length;
    },
    get quotaHits() {
      return quotaHits;
    },
  });
}

// media: the page's own <video> element. onFailure(kind, detail) for an append or decode failure.
// Returns { open() -> Promise<boolean>, init(track, mime, bytes) -> 'ok'|'unsupported', append(track, bytes),
// evict(before), close() }. The fragment's start and end, passed to append as well, are not needed here:
// the element's own buffered ranges tell the player where the media lies.
export function createMediaSink({ media, scope = globalThis, onFailure = () => {} }) {
  const Source = mediaSourceClass(scope);
  let source = null;
  let objectUrl = null;
  let closed = false;
  const tracks = new Map();

  return Object.freeze({
    get managed() {
      return Boolean(Source) && Source === scope.ManagedMediaSource && !scope.MediaSource;
    },

    // Attaches a new media source to the element. False when the engine offers none.
    open() {
      if (!Source) return Promise.resolve(false);
      source = new Source();
      if (Source === scope.ManagedMediaSource) media.disableRemotePlayback = true;
      media.playsInline = true;
      objectUrl = URL.createObjectURL(source);
      media.src = objectUrl;
      return new Promise((resolve) => {
        source.addEventListener('sourceopen', () => resolve(!closed), { once: true });
      });
    },

    init(track, mime, bytes) {
      const known = tracks.get(track);
      if (known) {
        known.init(mime, bytes);
        return 'ok';
      }
      if (!Source.isTypeSupported(mime)) return 'unsupported';
      const created = createTrack(source, mime, onFailure);
      tracks.set(track, created);
      created.start(bytes);
      return 'ok';
    },

    append(track, bytes) {
      tracks.get(track)?.append(bytes);
    },

    evict(before) {
      for (const track of tracks.values()) track.evict(before);
    },

    // Detaches the source; the element shows nothing until the next open.
    close() {
      closed = true;
      tracks.clear();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = null;
      source = null;
      media.removeAttribute('src');
      media.load();
    },
  });
}
