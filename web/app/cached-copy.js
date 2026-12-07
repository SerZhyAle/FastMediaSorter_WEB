// What the page says about its cached copy: the state the worker's events lead to, and the line for each
// state. The browser calls are in data/app-cache.js; this module holds no browser object.

export const unpackagedState = Object.freeze({ phase: 'unpackaged', version: null });
export const savingState = Object.freeze({ phase: 'saving', version: null });

const textKeys = Object.freeze({
  unpackaged: 'cachedCopyUnpackaged',
  saving: 'cachedCopySaving',
  saved: 'cachedCopySaved',
  update: 'cachedCopyUpdate',
  unsupported: 'cachedCopyUnsupported',
  insecure: 'cachedCopyInsecure',
  untrusted: 'cachedCopyUntrusted',
  failed: 'cachedCopyFailed',
});

// An announced update stays announced until the person acts on it: a late 'saved' or a refusal from
// the same registration never hides it.
export function nextState(state, event) {
  if (event.type === 'update') return Object.freeze({ phase: 'update', version: event.version ?? null });
  if (state.phase === 'update') return state;
  if (event.type === 'refused') return Object.freeze({ phase: event.reason, version: null });
  if (event.type === 'saving') return savingState;
  return Object.freeze({ phase: 'saved', version: null });
}

export function updateReady(state) {
  return state.phase === 'update';
}

// The one line for a state, in the person's words; {version} is the build that waits.
export function cachedCopyText(state, strings) {
  const key = state.phase === 'update' && !state.version ? 'cachedCopyUpdateNoVersion' : textKeys[state.phase];
  return strings[key].replace('{version}', () => state.version ?? '');
}
