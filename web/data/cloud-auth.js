import { CloudError, assertHttpsUrl } from './cloud-http.js';
import { log } from './log.js';

// Public-client OAuth 2.0 PKCE (Dropbox, OneDrive), Google Identity Services + Google Picker
// dynamic loader (owner exception 2026-12-03, FMSWEB-0103), strict F120/F127 scope isolation,
// and best-effort session revocation (CLOUD-SOURCES 0.1 rules 2, 6, 7).

export const GOOGLE_API_SCRIPT = 'https://apis.google.com/js/api.js';
export const GOOGLE_GSI_SCRIPT = 'https://accounts.google.com/gsi/client';
export const GOOGLE_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const DROPBOX_SCOPES = 'files.metadata.read files.content.read files.content.write account_info.read';
export const ONEDRIVE_SCOPES = 'Files.ReadWrite User.Read';

const CHANNEL_NAME = 'fms-web-cloud-oauth';

function base64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

// Strict F120 scope guard: F120 never shares drive.appdata (F127) or requests restricted full drive.
export function assertIsolatedF120Scope(scopeText) {
  const parts = String(scopeText ?? '').trim().split(/\s+/u).filter(Boolean);
  for (const scope of parts) {
    if (scope.includes('drive.appdata')) {
      throw new CloudError({
        kind: 'scope-violation',
        provider: 'google-drive',
        safeMessage: 'F120 cloud browsing cannot request drive.appdata scope.',
      });
    }
    if (scope === 'https://www.googleapis.com/auth/drive' || scope === 'https://www.googleapis.com/auth/drive.readonly') {
      throw new CloudError({
        kind: 'scope-violation',
        provider: 'google-drive',
        safeMessage: 'F120 Web requires non-sensitive drive.file scope with Google Picker.',
      });
    }
  }
  return parts.join(' ');
}

export function generateCodeVerifier(cryptoApi = globalThis.crypto) {
  const bytes = new Uint8Array(48);
  cryptoApi.getRandomValues(bytes);
  return base64Url(bytes);
}

export async function deriveCodeChallengeS256(verifier, cryptoApi = globalThis.crypto) {
  const encoded = new TextEncoder().encode(String(verifier));
  const digest = await cryptoApi.subtle.digest('SHA-256', encoded);
  return base64Url(new Uint8Array(digest));
}

export function generateStateNonce(cryptoApi = globalThis.crypto) {
  const bytes = new Uint8Array(24);
  cryptoApi.getRandomValues(bytes);
  return base64Url(bytes);
}

export function buildAuthorizationUrl({ provider, clientId, redirectUri, codeChallenge, state, scope }) {
  if (provider === 'dropbox') {
    const url = new URL('https://www.dropbox.com/oauth2/authorize');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('token_access_type', 'online');
    url.searchParams.set('state', state);
    url.searchParams.set('scope', scope || DROPBOX_SCOPES);
    return assertHttpsUrl(url.toString(), provider);
  }
  if (provider === 'onedrive') {
    const url = new URL('https://login.microsoftonline.com/common/oauth2/v2.0/authorize');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('scope', scope || ONEDRIVE_SCOPES);
    url.searchParams.set('prompt', 'select_account');
    url.searchParams.set('state', state);
    return assertHttpsUrl(url.toString(), provider);
  }
  throw new CloudError({ kind: 'unsupported-provider', provider, safeMessage: 'Unsupported OAuth redirect provider.' });
}

export async function exchangeAuthCode({
  provider,
  clientId,
  redirectUri,
  code,
  codeVerifier,
  fetchFn = globalThis.fetch,
  signal = null,
}) {
  const endpoint = provider === 'dropbox'
    ? 'https://api.dropboxapi.com/oauth2/token'
    : provider === 'onedrive'
      ? 'https://login.microsoftonline.com/common/oauth2/v2.0/token'
      : null;
  if (!endpoint) {
    throw new CloudError({ kind: 'unsupported-provider', provider, safeMessage: 'Unsupported token exchange provider.' });
  }
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: clientId,
    redirect_uri: redirectUri,
    code,
    code_verifier: codeVerifier,
  });
  let response;
  try {
    response = await fetchFn(assertHttpsUrl(endpoint, provider), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal,
    });
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new CloudError({ kind: 'cancelled', provider, safeMessage: 'Authorization cancelled.' });
    }
    throw new CloudError({ kind: 'network', provider, safeMessage: 'Authorization exchange network error.' });
  }
  if (!response.ok) {
    throw new CloudError({
      kind: response.status === 401 || response.status === 400 ? 'auth-failed' : 'network',
      status: response.status,
      provider,
      safeMessage: 'Authorization code exchange failed.',
    });
  }
  const data = await response.json();
  if (!data || !data.access_token) {
    throw new CloudError({ kind: 'auth-failed', provider, safeMessage: 'Provider returned no access token.' });
  }
  const expiresInSec = Number(data.expires_in) || 3600;
  return {
    accessToken: data.access_token,
    expiresAt: Date.now() + Math.max(60, expiresInSec - 30) * 1000,
    scope: typeof data.scope === 'string' ? data.scope : '',
    accountId: data.account_id || '',
  };
}

export async function revokeProviderSession({ provider, accessToken, fetchFn = globalThis.fetch }) {
  if (!accessToken) return { revoked: false };
  try {
    if (provider === 'google-drive') {
      const body = new URLSearchParams({ token: accessToken });
      const res = await fetchFn('https://oauth2.googleapis.com/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });
      return { revoked: res.ok };
    }
    if (provider === 'dropbox') {
      const res = await fetchFn('https://api.dropboxapi.com/2/auth/token/revoke', {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      return { revoked: res.ok };
    }
    return { revoked: false };
  } catch (error) {
    log.info(`${provider} offline sign-out skipped remote revoke (${error && error.name})`);
    return { revoked: false };
  }
}

function loadScriptOnce(url, doc) {
  const existing = [...doc.querySelectorAll('script')].find((node) => node.src === url);
  if (existing && existing.dataset.loaded === '1') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = existing || doc.createElement('script');
    script.async = true;
    script.defer = true;
    script.addEventListener('load', () => {
      script.dataset.loaded = '1';
      resolve();
    }, { once: true });
    script.addEventListener('error', () => {
      reject(new CloudError({ kind: 'network', provider: 'google-drive', safeMessage: 'Failed to load Google Picker script.' }));
    }, { once: true });
    if (!existing) {
      if (url === GOOGLE_API_SCRIPT) script.src = 'https://apis.google.com/js/api.js';
      else if (url === GOOGLE_GSI_SCRIPT) script.src = 'https://accounts.google.com/gsi/client';
      else {
        reject(new CloudError({ kind: 'insecure-url', provider: 'google-drive', safeMessage: 'Script URL is not allowlisted.' }));
        return;
      }
      doc.head.append(script);
    }
  });
}

let pickerLoadPromise = null;

// Loads the two owner-excepted Google scripts strictly on an explicit Google Drive action.
export function loadGooglePickerScripts({ doc = globalThis.document, win = globalThis.window } = {}) {
  if (!doc?.head) {
    return Promise.reject(new CloudError({ kind: 'unavailable', provider: 'google-drive', safeMessage: 'Document head unavailable.' }));
  }
  if (win?.gapi && win?.google?.accounts?.oauth2) return Promise.resolve();
  if (!pickerLoadPromise) {
    pickerLoadPromise = Promise.all([
      loadScriptOnce(GOOGLE_API_SCRIPT, doc),
      loadScriptOnce(GOOGLE_GSI_SCRIPT, doc),
    ]).catch((error) => {
      pickerLoadPromise = null;
      throw error;
    });
  }
  return pickerLoadPromise;
}

export async function requestGoogleAccess({
  clientId,
  prompt = 'select_account',
  win = globalThis.window,
  doc = globalThis.document,
} = {}) {
  const safeScope = assertIsolatedF120Scope(GOOGLE_DRIVE_SCOPE);
  await loadGooglePickerScripts({ doc, win });
  const oauth2 = win?.google?.accounts?.oauth2;
  if (!oauth2 || typeof oauth2.initTokenClient !== 'function') {
    throw new CloudError({ kind: 'unavailable', provider: 'google-drive', safeMessage: 'Google Identity Services unavailable.' });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const tokenClient = oauth2.initTokenClient({
      client_id: clientId,
      scope: safeScope,
      callback: (resp) => {
        if (settled) return;
        settled = true;
        if (resp?.error === 'access_denied' || resp?.error === 'popup_closed') {
          resolve({ cancelled: true });
          return;
        }
        if (resp?.error) {
          reject(new CloudError({ kind: 'auth-failed', provider: 'google-drive', safeMessage: 'Google authorization failed.' }));
          return;
        }
        if (!resp?.access_token) {
          resolve({ cancelled: true });
          return;
        }
        const expiresIn = Number(resp.expires_in) || 3500;
        resolve({
          cancelled: false,
          accessToken: resp.access_token,
          expiresAt: Date.now() + Math.max(60, expiresIn - 30) * 1000,
          scope: resp.scope || safeScope,
        });
      },
      error_callback: (err) => {
        if (settled) return;
        settled = true;
        if (err?.type === 'popup_closed' || err?.type === 'popup_failed_to_open') {
          resolve({ cancelled: true, popupBlocked: err?.type === 'popup_failed_to_open' });
          return;
        }
        reject(new CloudError({ kind: 'auth-failed', provider: 'google-drive', safeMessage: 'Google authorization cancelled or failed.' }));
      },
    });
    tokenClient.requestAccessToken({ prompt });
  });
}

export async function openGoogleDrivePicker({
  apiKey,
  appId,
  accessToken,
  win = globalThis.window,
  doc = globalThis.document,
} = {}) {
  await loadGooglePickerScripts({ doc, win });
  const gapi = win?.gapi;
  if (!gapi || typeof gapi.load !== 'function') {
    throw new CloudError({ kind: 'unavailable', provider: 'google-drive', safeMessage: 'Google Picker API unavailable.' });
  }
  await new Promise((resolve, reject) => {
    gapi.load('picker', {
      callback: resolve,
      onerror: () => reject(new CloudError({ kind: 'network', provider: 'google-drive', safeMessage: 'Google Picker failed to load.' })),
    });
  });
  const pickerApi = win?.google?.picker;
  if (!pickerApi?.PickerBuilder) {
    throw new CloudError({ kind: 'unavailable', provider: 'google-drive', safeMessage: 'Google Picker unavailable.' });
  }
  return new Promise((resolve) => {
    const view = new pickerApi.DocsView(pickerApi.ViewId.FOLDERS)
      .setIncludeFolders(true)
      .setSelectFolderEnabled(true);
    const picker = new pickerApi.PickerBuilder()
      .setAppId(appId)
      .setDeveloperKey(apiKey)
      .setOAuthToken(accessToken)
      .addView(view)
      .setCallback((data) => {
        if (data.action === pickerApi.Action.CANCEL) {
          resolve({ cancelled: true });
          return;
        }
        if (data.action === pickerApi.Action.PICKED) {
          const picked = data.docs?.[0];
          if (!picked?.id) {
            resolve({ cancelled: true });
            return;
          }
          resolve({
            cancelled: false,
            folderId: picked.id,
            name: picked.name || picked.id,
            mimeType: picked.mimeType || 'application/vnd.google-apps.folder',
          });
        }
      })
      .build();
    picker.setVisible(true);
  });
}

export async function runPkcePopupAuth({
  provider,
  clientId,
  redirectUri,
  scope,
  win = globalThis.window,
  cryptoApi = globalThis.crypto,
  fetchFn = globalThis.fetch,
  timeoutMs = 180000,
} = {}) {
  let codeVerifier = generateCodeVerifier(cryptoApi);
  const codeChallenge = await deriveCodeChallengeS256(codeVerifier, cryptoApi);
  const state = generateStateNonce(cryptoApi);
  const authUrl = buildAuthorizationUrl({ provider, clientId, redirectUri, codeChallenge, state, scope });

  const popup = win.open(authUrl, `fms_cloud_${provider}`, 'popup=yes,width=560,height=700');
  if (!popup) {
    codeVerifier = '';
    throw new CloudError({ kind: 'popup-blocked', provider, safeMessage: 'Browser blocked the authorization popup.' });
  }

  let callbackResult;
  try {
    callbackResult = await new Promise((resolve, reject) => {
      let settled = false;
      const channel = typeof win.BroadcastChannel === 'function' ? new win.BroadcastChannel(CHANNEL_NAME) : null;

      function cleanup() {
        win.removeEventListener('message', onMessage);
        if (channel) {
          channel.removeEventListener('message', onChannel);
          channel.close();
        }
        clearInterval(closedPoll);
        clearTimeout(timer);
      }

      function handlePayload(msg) {
        if (settled || !msg || msg.type !== 'fms-cloud-oauth-callback' || msg.state !== state) return;
        settled = true;
        cleanup();
        if (msg.error === 'access_denied') {
          resolve({ cancelled: true });
          return;
        }
        if (msg.error || !msg.code) {
          reject(new CloudError({ kind: 'auth-failed', provider, safeMessage: 'Provider refused authorization.' }));
          return;
        }
        resolve({ cancelled: false, code: msg.code });
      }

      function onMessage(event) {
        if (event.origin !== win.location.origin) return;
        handlePayload(event.data);
      }

      function onChannel(event) {
        handlePayload(event.data);
      }

      const closedPoll = setInterval(() => {
        if (!settled && popup.closed) {
          settled = true;
          cleanup();
          resolve({ cancelled: true });
        }
      }, 300);

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          popup.close();
        } catch {
          // Ignore popup close error.
        }
        reject(new CloudError({ kind: 'timeout', provider, safeMessage: 'Authorization timed out.' }));
      }, timeoutMs);

      win.addEventListener('message', onMessage);
      if (channel) channel.addEventListener('message', onChannel);
    });

    if (callbackResult.cancelled) {
      return { cancelled: true };
    }
    const tokens = await exchangeAuthCode({
      provider,
      clientId,
      redirectUri,
      code: callbackResult.code,
      codeVerifier,
      fetchFn,
    });
    return { cancelled: false, ...tokens };
  } finally {
    codeVerifier = '';
  }
}
