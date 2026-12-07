// Media Session bridge (matrix row 76, F076) for OS notification and lock-screen
// playback controls while the browser tab is alive.

import { log } from './log.js';

export function isMediaSessionSupported(navigatorObject = globalThis.navigator) {
  return Boolean(navigatorObject && 'mediaSession' in navigatorObject && navigatorObject.mediaSession);
}

export function createMediaSessionBridge({ navigatorObject = globalThis.navigator, handlers = {} } = {}) {
  const session = isMediaSessionSupported(navigatorObject) ? navigatorObject.mediaSession : null;
  const actions = ['play', 'pause', 'seekbackward', 'seekforward', 'seekto', 'previoustrack', 'nexttrack', 'stop'];

  if (session && typeof session.setActionHandler === 'function') {
    for (const action of actions) {
      if (typeof handlers[action] !== 'function') continue;
      try {
        session.setActionHandler(action, handlers[action]);
      } catch (error) {
        log.info(`mediaSession action ${action} unsupported (${error && error.name})`);
      }
    }
  }

  return {
    supported: Boolean(session),
    setMetadata({ title = '', artist = '', album = '', artwork = [] } = {}) {
      if (!session) return;
      try {
        if (typeof globalThis.MediaMetadata === 'function') {
          session.metadata = new globalThis.MediaMetadata({ title, artist, album, artwork });
        } else {
          session.metadata = { title, artist, album, artwork };
        }
      } catch (error) {
        log.info(`mediaSession metadata failed (${error && error.name})`);
      }
    },
    setPlaybackState(state) {
      if (!session) return;
      try {
        session.playbackState = state;
      } catch (error) {
        log.info(`mediaSession playbackState failed (${error && error.name})`);
      }
    },
    setPositionState({ duration, playbackRate = 1, position = 0 } = {}) {
      if (!session || typeof session.setPositionState !== 'function') return;
      if (!Number.isFinite(duration) || duration <= 0) return;
      const clampedPos = Math.min(duration, Math.max(0, Number.isFinite(position) ? position : 0));
      const rate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;
      try {
        session.setPositionState({ duration, playbackRate: rate, position: clampedPos });
      } catch (error) {
        log.info(`mediaSession setPositionState failed (${error && error.name})`);
      }
    },
    dispose() {
      if (!session) return;
      try {
        session.playbackState = 'none';
        session.metadata = null;
        if (typeof session.setActionHandler === 'function') {
          for (const action of actions) {
            try {
              session.setActionHandler(action, null);
            } catch (error) {
              log.info(`mediaSession clear ${action} failed (${error && error.name})`);
            }
          }
        }
      } catch (error) {
        log.info(`mediaSession dispose failed (${error && error.name})`);
      }
    },
  };
}
