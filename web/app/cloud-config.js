import { readValue, removeValue, writeValue } from '../data/local-store.js';

// Origin-scoped public OAuth client configuration for F120 (CLOUD-SOURCES 0.1 rule 7).
// Owner decision 2026-12-03: localhost:8000 carries the registered development clients; any other
// operator origin stays disabled with a reason unless HTTPS and public client IDs are configured.

export const CLOUD_PROVIDERS = Object.freeze(['google-drive', 'dropbox', 'onedrive']);
export const DEV_ORIGIN = 'http://localhost:8000';
const HOST_CONFIG_KEY = 'cloud-host-config';

export const DEV_REGISTRATIONS = Object.freeze({
  'google-drive': Object.freeze({
    clientId: '764216752430-ntmkpgknsiu7bi7ql7bbjfni9kcj83b0.apps.googleusercontent.com',
    apiKey: 'AIzaSyC9YvLIj-t8aoKS-tvlfWNA0GtfHe7lZIU',
    appId: '764216752430',
    redirectUri: '',
  }),
  dropbox: Object.freeze({
    clientId: 'dpy64e70kqobr6x',
    redirectUri: 'http://localhost:8000/cloud-callback.html',
  }),
  onedrive: Object.freeze({
    clientId: '2c1626b8-65b2-48bd-a1b6-64588f1344e3',
    redirectUri: 'http://localhost:8000/cloud-callback.html',
  }),
});

export function sanitizePublicHostConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const gd = input['google-drive'] && typeof input['google-drive'] === 'object' ? input['google-drive'] : {};
  const db = input.dropbox && typeof input.dropbox === 'object' ? input.dropbox : {};
  const od = input.onedrive && typeof input.onedrive === 'object' ? input.onedrive : {};
  return {
    'google-drive': {
      clientId: String(gd.clientId || '').trim(),
      apiKey: String(gd.apiKey || '').trim(),
      appId: String(gd.appId || '').trim(),
    },
    dropbox: {
      clientId: String(db.clientId || '').trim(),
    },
    onedrive: {
      clientId: String(od.clientId || '').trim(),
    },
  };
}

export function loadHostCloudConfig({ doc = globalThis.document, readFn = readValue } = {}) {
  let metaConfig = {};
  const meta = doc?.querySelector?.('meta[name="fms-cloud-config"]')?.getAttribute?.('content');
  if (meta) {
    try {
      metaConfig = JSON.parse(meta);
    } catch {
      metaConfig = {};
    }
  }
  const stored = readFn(HOST_CONFIG_KEY, {});
  const base = sanitizePublicHostConfig(metaConfig);
  const local = sanitizePublicHostConfig(stored);
  return {
    'google-drive': {
      clientId: local['google-drive'].clientId || base['google-drive'].clientId,
      apiKey: local['google-drive'].apiKey || base['google-drive'].apiKey,
      appId: local['google-drive'].appId || base['google-drive'].appId,
    },
    dropbox: {
      clientId: local.dropbox.clientId || base.dropbox.clientId,
    },
    onedrive: {
      clientId: local.onedrive.clientId || base.onedrive.clientId,
    },
  };
}

export function saveHostCloudConfig(config, writeFn = writeValue) {
  const clean = sanitizePublicHostConfig(config);
  writeFn(HOST_CONFIG_KEY, clean);
  return clean;
}

export function clearHostCloudConfig(removeFn = removeValue) {
  return removeFn(HOST_CONFIG_KEY);
}

export function resolveProviderConfig({
  provider,
  origin = globalThis.location?.origin || '',
  hostConfig = null,
} = {}) {
  const cleanHost = sanitizePublicHostConfig(hostConfig);
  if (origin === DEV_ORIGIN) {
    const dev = DEV_REGISTRATIONS[provider];
    const override = cleanHost[provider] || {};
    if (provider === 'google-drive') {
      return {
        enabled: true,
        isDevOrigin: true,
        clientId: override.clientId || dev.clientId,
        apiKey: override.apiKey || dev.apiKey,
        appId: override.appId || dev.appId,
        redirectUri: '',
      };
    }
    return {
      enabled: true,
      isDevOrigin: true,
      clientId: override.clientId || dev.clientId,
      redirectUri: dev.redirectUri,
    };
  }

  if (!String(origin).startsWith('https://')) {
    return {
      enabled: false,
      isDevOrigin: false,
      reasonKey: 'cloudDisabledNonHttps',
    };
  }

  const entry = cleanHost[provider];
  if (provider === 'google-drive') {
    if (!entry?.clientId || !entry?.apiKey || !entry?.appId) {
      return { enabled: false, isDevOrigin: false, reasonKey: 'cloudDisabledNoHostConfig' };
    }
    return {
      enabled: true,
      isDevOrigin: false,
      clientId: entry.clientId,
      apiKey: entry.apiKey,
      appId: entry.appId,
      redirectUri: '',
    };
  }

  if (!entry?.clientId) {
    return { enabled: false, isDevOrigin: false, reasonKey: 'cloudDisabledNoHostConfig' };
  }
  return {
    enabled: true,
    isDevOrigin: false,
    clientId: entry.clientId,
    redirectUri: `${origin}/cloud-callback.html`,
  };
}
