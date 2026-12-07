// The cached copy of this page: registers the worker (`sw.js`, built by tools/build-release-bundle.ps1) and
// reports what the browser did with it, as plain events. Nothing here touches IndexedDB, a stored value, an
// account or an exchange request: the worker keeps application files only.
//
// Events passed to `onEvent`:
//   { type: 'refused', reason }   reason: 'unsupported' | 'insecure' | 'untrusted' | 'failed'
//   { type: 'saving' }            the first copy is being kept
//   { type: 'saved' }             this build is kept and no newer one is waiting
//   { type: 'update', version }   a newer build is installed and waiting for the person's go-ahead
//                                 (version is null when the worker did not tell)
//
// A newer build never replaces the running one by itself; `apply()` is the person's go-ahead.

import { log } from './log.js';

const workerUrl = 'sw.js';
const askTimeoutMs = 3000;

// Asks a worker for its build over a private channel; null when it does not answer in time.
function buildOf(worker) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(null), askTimeoutMs);
    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      resolve(typeof event.data?.build === 'string' ? event.data.build : null);
    };
    worker.postMessage({ type: 'build' }, [channel.port2]);
  });
}

// A browser that does not trust the server's certificate refuses the worker script itself and rejects with a
// SecurityError (measured in Chrome and Edge on a self-signed certificate); any other failure is 'failed'.
function refusalReason(error) {
  return error?.name === 'SecurityError' ? 'untrusted' : 'failed';
}

export function startAppCache({ win = window, onEvent }) {
  const container = win.navigator.serviceWorker;
  if (!container) {
    onEvent({ type: 'refused', reason: 'unsupported' });
    return null;
  }
  if (win.isSecureContext !== true) {
    onEvent({ type: 'refused', reason: 'insecure' });
    return null;
  }

  let registration = null;
  let requested = false;

  const announce = async (worker) => onEvent({ type: 'update', version: await buildOf(worker) });

  // A worker that is installing either finishes the first copy, becomes a waiting update, or fails. It is an
  // update when a build is already active, whether or not this tab is under its control: the tab of the
  // first visit is not, and must still hear of the next build.
  const follow = (worker) => {
    const hadActive = Boolean(registration?.active);
    worker.addEventListener('statechange', () => {
      if (worker.state === 'installed') {
        if (hadActive) announce(worker);
        else onEvent({ type: 'saved' });
      } else if (worker.state === 'redundant' && !hadActive) {
        onEvent({ type: 'refused', reason: 'failed' });
      }
    });
  };

  // A tab that did not ask for the change is now older than the build in charge: it offers the update too,
  // and its go-ahead then only reloads it. The tab that asked reloads when the new build is active.
  container.addEventListener('controllerchange', () => {
    if (!requested && container.controller) announce(container.controller);
  });

  container.register(workerUrl).then((made) => {
    registration = made;
    made.addEventListener('updatefound', () => {
      if (made.installing) follow(made.installing);
    });
    if (made.waiting) announce(made.waiting);
    else if (made.installing) {
      onEvent({ type: 'saving' });
      follow(made.installing);
    } else if (made.active) onEvent({ type: 'saved' });
  }).catch((error) => {
    log.info(`cached copy not kept (${error && error.name})`);
    onEvent({ type: 'refused', reason: refusalReason(error) });
  });

  // A page left open for days still hears of a newer build when the person comes back to it.
  win.document.addEventListener('visibilitychange', () => {
    if (win.document.visibilityState !== 'visible' || !registration) return;
    registration.update().catch((error) => log.info(`update check failed (${error && error.name})`));
  });

  return {
    apply() {
      const waiting = registration?.waiting;
      if (!waiting) {
        win.location.reload();
        return;
      }
      requested = true;
      // Reloaded once the new build has finished taking over (its old caches are gone), not before.
      waiting.addEventListener('statechange', () => {
        if (waiting.state === 'activated') win.location.reload();
      });
      waiting.postMessage({ type: 'activate' });
    },
  };
}
