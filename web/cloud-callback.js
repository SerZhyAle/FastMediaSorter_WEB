// OAuth 2.0 PKCE callback page for Dropbox and OneDrive.
// Strips query parameters immediately from browser history and passes the one-time code to the opener.

const CHANNEL_NAME = 'fms-web-cloud-oauth';

function finishCallback() {
  const params = new URLSearchParams(globalThis.location?.search || '');
  const payload = {
    type: 'fms-cloud-oauth-callback',
    state: params.get('state') || '',
    code: params.get('code') || '',
    error: params.get('error') || '',
    errorDescription: params.get('error_description') || '',
  };

  if (typeof globalThis.history?.replaceState === 'function' && globalThis.location?.pathname) {
    globalThis.history.replaceState(null, '', globalThis.location.pathname);
  }

  let delivered = false;
  try {
    if (globalThis.opener && typeof globalThis.opener.postMessage === 'function') {
      globalThis.opener.postMessage(payload, globalThis.location.origin);
      delivered = true;
    }
  } catch {
    delivered = false;
  }

  if (typeof globalThis.BroadcastChannel === 'function') {
    const channel = new globalThis.BroadcastChannel(CHANNEL_NAME);
    channel.postMessage(payload);
    channel.close();
    delivered = true;
  }

  const statusNode = globalThis.document?.getElementById('callback-status');
  if (statusNode) {
    if (payload.error) {
      statusNode.textContent = 'Authorization was cancelled or refused. You may close this window.';
    } else if (delivered) {
      statusNode.textContent = 'Authorization received. You may close this window.';
    } else {
      statusNode.textContent = 'No active application window found. Return to FastMediaSorter for Web and retry.';
    }
  }

  if (delivered && typeof globalThis.close === 'function') {
    globalThis.setTimeout(() => {
      try {
        globalThis.close();
      } catch {
        // Ignore browser refusal to close non-scripted tabs.
      }
    }, 150);
  }
}

finishCallback();
