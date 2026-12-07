// The surface registry: every screen of the page with its route, its title string and its help
// topic (CONTEXT-HELP). The router reads it for titles; the help of S0031 resolves topics from it.

export const surfaces = Object.freeze([
  Object.freeze({ id: 'start', route: '#/', kind: 'work', titleKey: 'startTitle', helpTopic: 'start' }),
  Object.freeze({ id: 'local', route: '#/local', kind: 'work', titleKey: 'localFiles', helpTopic: 'local-files' }),
  Object.freeze({ id: 'exchange', route: '#/exchange', kind: 'work', titleKey: 'exchangeAccount', helpTopic: 'exchange-account' }),
  Object.freeze({ id: 'broadcasts', route: '#/broadcasts', kind: 'work', titleKey: 'broadcastsTitle', helpTopic: 'broadcasts', glyph: 'source.exchange-server' }),
  Object.freeze({ id: 'admin', route: '#/admin', kind: 'work', titleKey: 'serverAdministration', helpTopic: 'server-administration' }),
  Object.freeze({ id: 'external-control', route: '#/external-control', kind: 'work', titleKey: 'externalControl', helpTopic: 'external-control' }),
  Object.freeze({ id: 'notes', route: '#/notes', kind: 'work', titleKey: 'notesTitle', helpTopic: 'notes' }),
  Object.freeze({ id: 'capture', route: '#/capture', kind: 'work', titleKey: 'captureTitle', helpTopic: 'capture' }),
  Object.freeze({ id: 'ocr', route: '#/ocr', kind: 'work', titleKey: 'ocrTitle', helpTopic: 'ocr', glyph: 'feature.camera-ocr' }),
  Object.freeze({ id: 'streams', route: '#/streams', kind: 'work', titleKey: 'streamsTitle', helpTopic: 'streams' }),
  Object.freeze({ id: 'tools', route: '#/tools', kind: 'work', titleKey: 'toolsTitle', helpTopic: 'tools', glyph: 'app.shortcuts' }),
  Object.freeze({ id: 'cloud', route: '#/cloud', kind: 'work', titleKey: 'cloudTitle', helpTopic: 'cloud', glyph: 'source.cloud' }),
  Object.freeze({ id: 'settings.general', route: '#/settings/general', kind: 'settings', titleKey: 'general', helpTopic: 'settings-general', glyph: 'app.settings' }),
  Object.freeze({ id: 'settings.input', route: '#/settings/input', kind: 'settings', titleKey: 'inputSettings', helpTopic: 'settings-input', glyph: 'app.shortcuts' }),
  Object.freeze({ id: 'settings.backup', route: '#/settings/backup', kind: 'settings', titleKey: 'backupRestore', helpTopic: 'settings-backup', glyph: 'action.export' }),
  Object.freeze({ id: 'settings.storage', route: '#/settings/storage', kind: 'settings', titleKey: 'storageSettings', helpTopic: 'settings-storage', glyph: 'system.storage' }),
  Object.freeze({ id: 'settings.diagnostics', route: '#/settings/diagnostics', kind: 'settings', titleKey: 'diagnosticsSettings', helpTopic: 'settings-diagnostics', glyph: 'app.info' }),
  Object.freeze({ id: 'settings.about', route: '#/settings/about', kind: 'settings', titleKey: 'about', helpTopic: 'settings-about', glyph: 'app.info' }),
]);

export const settingsDestinations = Object.freeze(surfaces.filter((surface) => surface.kind === 'settings'));

export function surfaceForRoute(hash) {
  const raw = hash === '' || hash === '#' ? '#/' : hash;
  const route = raw.split('?')[0];
  return surfaces.find((surface) => surface.route === route) ?? null;
}

export function savedSourceForFragment(hash) {
  const raw = String(hash || '');
  if (!raw.startsWith('#/local?')) return null;
  const params = new URLSearchParams(raw.slice('#/local?'.length));
  const key = params.get('source');
  return key ? String(key) : null;
}

export function streamTargetForFragment(hash) {
  const raw = String(hash || '');
  if (!raw.startsWith('#/streams?')) return null;
  const params = new URLSearchParams(raw.slice('#/streams?'.length));
  const channel = params.get('channel')?.trim();
  if (!channel || /^(https?|javascript|data):/iu.test(channel)) return null;
  return channel.slice(0, 128);
}

export function toolTargetForFragment(hash) {
  const raw = String(hash || '');
  if (!raw.startsWith('#/tools?')) return null;
  const params = new URLSearchParams(raw.slice('#/tools?'.length));
  const tool = params.get('tool')?.trim();
  return tool ? tool.slice(0, 48) : null;
}

// The administration link of REMOTE-ADMIN `administration-link`: `https://<x>/#admin` opens the operator
// sign-in. The fragment sits on this page's own address, so `<x>` is always the origin the page came from.
// Returns the route that replaces the link's fragment, or null for any other fragment.
export function entryRouteForFragment(hash) {
  return hash === '#admin' ? surfaceById('admin').route : null;
}

export function clipboardShortcutForFragment(hash) {
  if (hash === '#/clipboard-send' || hash === '#clipboard-send') return 'send';
  if (hash === '#/clipboard-get' || hash === '#clipboard-get') return 'get';
  return null;
}

export function surfaceById(id) {
  return surfaces.find((surface) => surface.id === id) ?? null;
}
