import { decodeFrame, encodeFrame, envelope, FrameError, frameLimitAuthenticated, frameLimitOpen } from './exchange-frame.js';
import { log } from './log.js';

// The device's streams to its exchange server on the WebSocket opening (WEB-BINDING
// `websocket-binding`; DEVICE-EXCHANGE 7.2-7.4, items AQ, AT, AU, AV). One stream: a first envelope
// (`register`, `enroll` or `hello`), its answer, then the control stream - keepalive, one answered request
// at a time (`list`, `clipboard-info`, `password-change`, `account-delete`), pushes (`changed`) handed to
// onMessage, `subscribe`, `revoke` and `bye`. The data streams of the clipboard are data-stream.js.
//
// Nothing secret is kept here: the password, the invitation and the token go into the one frame that
// carries them. Logs name the envelope type, never a member (items AN and AZ).

export const subprotocol = 'fms-exchange-v2';
export const keepaliveProposal = 120;
const tlsFailedCode = 1015;

export function accountSocketUrl(place) {
  return `wss://${place.host}/v2/ws`;
}

export class StreamEnded extends Error {
  constructor(reason) {
    super(`account stream ended (${reason})`);
    this.name = 'StreamEnded';
    this.reason = reason;
  }
}

function ordered(type, members, order) {
  const body = {};
  for (const key of order) {
    if (members[key] !== undefined) body[key] = members[key];
  }
  return envelope(type, body);
}

// The member order of the producer's transcripts (fmsw-224, fmsw-234): an absent member is left out.
const deviceOrder = ['deviceId', 'deviceName', 'product', 'productVersion', 'platform', 'roles', 'capabilities', 'receiver', 'keepaliveSeconds', 'e2eKey'];

export function enrollEnvelope(members) {
  return ordered('enroll', members, ['login', 'password', 'pairingCode', ...deviceOrder]);
}

// `register` carries the contract's member names `invitation` or `invitationPassword` (item AQ,
// WEB-BINDING device-product 3), exactly one of them.
export function registerEnvelope(members) {
  return ordered('register', members, ['invitation', 'invitationPassword', 'login', 'password', ...deviceOrder]);
}

export function helloEnvelope(members) {
  return ordered('hello', members, ['deviceId', 'deviceToken', 'productVersion', 'keepaliveSeconds']);
}

export function passwordChangeEnvelope(members) {
  return ordered('password-change', members, ['oldPassword', 'newPassword']);
}

export function accountDeleteEnvelope(members) {
  return ordered('account-delete', members, ['password']);
}

export function revokeEnvelope(members) {
  return ordered('revoke', members, ['deviceId']);
}

// DEVICE-EXCHANGE 5.3, 7.4: ask for a one-time pairing code (`pairing-code` answer).
export function pairingRequestEnvelope() {
  return envelope('pairing-request');
}

// The directory and the clipboard (7.4, items BW and BY, item DN): members in the transcripts' order.
export function listEnvelope() {
  return envelope('list');
}

export function subscribeEnvelope() {
  return envelope('subscribe');
}

export function clipboardInfoEnvelope() {
  return envelope('clipboard-info');
}

export function clipboardPutEnvelope(members) {
  return ordered('clipboard-put', members, ['kind', 'size', 'mimeType', 'name', 'sealed']);
}

export function clipboardGetEnvelope(members = {}) {
  return ordered('clipboard-get', members, ['clipId']);
}

export function commandRequestEnvelope(members) {
  return ordered('command-request', members, ['toDeviceId', 'requestId', 'box']);
}

export function commandResultEnvelope(members) {
  return ordered('command-result', members, ['toDeviceId', 'requestId', 'box']);
}

export function scheduleRequestEnvelope(members) {
  return ordered('schedule-request', members, ['toDeviceId', 'requestId', 'box']);
}

export function scheduleResultEnvelope(members) {
  return ordered('schedule-result', members, ['toDeviceId', 'requestId', 'box']);
}

// Sealed ticket channel sender frames (DEVICE-EXCHANGE 1.20/1.21 items GK and GR).
export function ticketPutEnvelope(members) {
  return ordered('ticket-put', members, ['packetId', 'size', 'box']);
}

export function ticketStateEnvelope(members) {
  return ordered('ticket-state', members, ['packetIds']);
}

export function ticketProjectsGetEnvelope() {
  return envelope('ticket-projects-get');
}

// Broadcasts and casts (7.4, 7.6, 7.8, items DT, DV, DX, HR): `broadcast` is the record, `verifiers` the
// listener pairs - `[]` exactly when the person chose no password.
export function broadcastStartEnvelope(members) {
  return ordered('broadcast-start', members, ['broadcast', 'maxListeners', 'keyframeHint', 'verifiers']);
}

export function broadcastUpdateEnvelope(members) {
  return ordered('broadcast-update', members, ['broadcast', 'maxListeners', 'keyframeHint', 'verifiers']);
}

export function broadcastEndEnvelope(members) {
  return ordered('broadcast-end', members, ['broadcastId']);
}

// The first envelope of an upload data stream (7.6).
export function uploadEnvelope(members) {
  return ordered('upload', members, ['broadcastId', 'contentType']);
}

export function castEnvelope(members) {
  return ordered('cast', members, ['broadcastId', 'receiverDeviceId']);
}

export function castAnswerEnvelope(members) {
  return ordered('cast-answer', members, ['broadcastId', 'accepted', 'reason']);
}

export function castStopEnvelope(members) {
  return ordered('cast-stop', members, ['broadcastId', 'receiverDeviceId']);
}

// Application settings standard (DEVICE-EXCHANGE section 35 items EO, section 52 item GZ).
export function settingsSaveStandardEnvelope(members) {
  return ordered('settings_save_standard', members, ['appId', 'formatVersion', 'settingsPayload', 'timestamp']);
}

export function settingsGetStandardEnvelope(members) {
  return ordered('settings_get_standard', members, ['appId']);
}

export function readWelcome(message) {
  return Object.freeze({
    account: typeof message.account === 'string' ? message.account : '',
    accountKind: message.accountKind === 'guest' ? 'guest' : 'member',
    publicEndpoint: typeof message.publicEndpoint === 'string' ? message.publicEndpoint : '',
    keepaliveSeconds: Number.isFinite(message.keepaliveSeconds) ? message.keepaliveSeconds : null,
    features: Object.freeze(Array.isArray(message.features) ? message.features.filter((item) => typeof item === 'string') : []),
    serverVersion: typeof message.serverVersion === 'string' ? message.serverVersion : '',
    ticketBytes: Number.isSafeInteger(message.ticketBytes) && message.ticketBytes > 0 ? message.ticketBytes : null,
    ticketsPerAccount: Number.isSafeInteger(message.ticketsPerAccount) && message.ticketsPerAccount > 0 ? message.ticketsPerAccount : null,
    ticketBytesPerAccount: Number.isSafeInteger(message.ticketBytesPerAccount) && message.ticketBytesPerAccount > 0 ? message.ticketBytesPerAccount : null,
  });
}

// Opening outcomes: { kind: 'enrolled', deviceToken, welcome } | { kind: 'welcome', welcome }
// | { kind: 'refused', reason } | { kind: 'unanswered' } | { kind: 'unreachable' } | { kind: 'cancelled' }.
// onEnd(reason) is called once when an open control stream ends without close(): `reason` is the
// `refused.reason` the server sent before closing, or 'closed'.
export function createAccountStream({
  url,
  Socket = globalThis.WebSocket,
  onEnd = () => {},
  onMessage = () => {},
  startTimer = (run, ms) => setInterval(run, ms),
  stopTimer = (timer) => clearInterval(timer),
}) {
  let socket = null;
  let phase = 'idle';
  let opened = false;
  let settleOpen = null;
  let pending = null;
  const waiting = [];
  let timer = null;
  let lastRefusal = null;

  function send(message) {
    socket.send(encodeFrame(message, phase === 'ready' ? frameLimitAuthenticated : frameLimitOpen));
  }

  // Item EF: one answered request awaits at a time, so a `refused` is always the answer of the request
  // in flight; the next one is written only when that answer arrived.
  function sendNext() {
    if (pending || waiting.length === 0 || phase !== 'ready' || socket.readyState !== 1) return;
    pending = waiting.shift();
    send(pending.message);
    log.info(`account stream: ${pending.message.type} sent`);
  }

  function settle(outcome) {
    const done = settleOpen;
    settleOpen = null;
    if (done) done(outcome);
  }

  function stopKeepalive() {
    if (timer !== null) stopTimer(timer);
    timer = null;
  }

  function startKeepalive(seconds) {
    const interval = Math.min(120, Math.max(10, Number.isFinite(seconds) ? seconds : keepaliveProposal));
    timer = startTimer(() => {
      if (phase === 'ready' && socket.readyState === 1) send(envelope('keepalive'));
    }, interval * 1000);
  }

  function end(reason, notify) {
    if (phase === 'ended') return;
    const wasReady = phase === 'ready';
    phase = 'ended';
    stopKeepalive();
    if (socket && socket.readyState <= 1) socket.close(1000);
    for (const request of [pending, ...waiting.splice(0)]) request?.reject(new StreamEnded(reason));
    pending = null;
    if (wasReady && notify) onEnd(reason);
  }

  function onOpening(message) {
    if (message.type === 'enrolled' && typeof message.deviceToken === 'string' && message.deviceToken) {
      phase = 'ready';
      // DEVICE-EXCHANGE 1.34 item HP: send the first envelope immediately after enrolled/welcome.
      if (socket.readyState === 1) send(envelope('keepalive'));
      startKeepalive(message.keepaliveSeconds);
      settle({ kind: 'enrolled', deviceToken: message.deviceToken, welcome: readWelcome(message) });
    } else if (message.type === 'welcome') {
      phase = 'ready';
      if (socket.readyState === 1) send(envelope('keepalive'));
      startKeepalive(message.keepaliveSeconds);
      settle({ kind: 'welcome', welcome: readWelcome(message) });
    } else if (message.type === 'refused') {
      log.info(`account stream refused at opening (${String(message.reason)})`);
      phase = 'ended';
      if (socket.readyState <= 1) socket.close(1000);
      settle({ kind: 'refused', reason: String(message.reason ?? '') });
    }
  }

  function onReady(message) {
    if (message.type === 'keepalive') return;
    if (message.type === 'session-replaced') {
      lastRefusal = 'session-replaced';
      log.info('account stream: session-replaced received');
      return;
    }
    // A removed or signed-out device ends the session whatever is in flight (item EF).
    const endsSession = message.type === 'refused' && (message.reason === 'device-revoked' || message.reason === 'signed-out');
    if (pending && !endsSession && (message.type === pending.answer || message.type === 'refused')) {
      const { resolve } = pending;
      pending = null;
      if (message.type === 'refused') {
        log.info(`account request refused (${String(message.reason)})`);
        resolve({ kind: 'refused', reason: String(message.reason ?? '') });
      } else {
        resolve({ kind: 'answer', message });
      }
      sendNext();
      return;
    }
    if (message.type === 'refused') {
      lastRefusal = String(message.reason ?? '');
      log.info(`account stream refused by the server (${lastRefusal})`);
      return;
    }
    onMessage(message);
  }

  function onSocketMessage(event) {
    let message;
    try {
      message = decodeFrame(event.data, phase === 'ready' ? frameLimitAuthenticated : frameLimitOpen);
    } catch (error) {
      if (!(error instanceof FrameError)) throw error;
      log.warn(`account stream: unreadable frame from the server (${error.message})`);
      if (socket.readyState <= 1) socket.close(1002);
      if (phase === 'opening') {
        phase = 'ended';
        settle({ kind: 'unanswered' });
      } else {
        end('closed', true);
      }
      return;
    }
    if (phase === 'opening') onOpening(message);
    else if (phase === 'ready') onReady(message);
  }

  // A stream that never opened names no cause, so it is `unreachable`, except where the engine tells a TLS
  // failure apart with close code 1015 (Firefox): that is `tls-failed` (WEB-BINDING failure-mapping 1).
  function onClose(event) {
    if (phase === 'opening') {
      phase = 'ended';
      if (!opened && typeof event?.failureKind === 'string' && event.failureKind) {
        settle({
          kind: event.failureKind,
          ...(event.actualFp ? { expectedFp: event.expectedFp ?? '', actualFp: event.actualFp } : {}),
        });
        return;
      }
      settle({ kind: opened ? 'unanswered' : (event?.code === tlsFailedCode ? 'tls-failed' : 'unreachable') });
      return;
    }
    end(lastRefusal ?? 'closed', true);
  }

  return Object.freeze({
    get phase() {
      return phase;
    },

    get busy() {
      return pending !== null || waiting.length > 0;
    },

    // Opens the stream and sends `first` once it is open; resolves with the opening outcome.
    open(first) {
      if (phase !== 'idle') return Promise.reject(new Error('the account stream was already used'));
      phase = 'opening';
      return new Promise((resolve) => {
        settleOpen = resolve;
        try {
          socket = new Socket(url, subprotocol);
        } catch (error) {
          log.warn(`account stream could not be opened (${error && error.name})`);
          phase = 'ended';
          settle({ kind: 'unreachable' });
          return;
        }
        socket.binaryType = 'arraybuffer';
        socket.addEventListener('open', () => {
          opened = true;
          send(first);
          log.info(`account stream: ${first.type} sent`);
        });
        socket.addEventListener('message', onSocketMessage);
        socket.addEventListener('close', onClose);
      });
    },

    // An answered request, queued behind the one in flight: resolves { kind: 'answer', message } or
    // { kind: 'refused', reason }; rejects with StreamEnded when the stream ends first.
    request(message, answer) {
      if (phase !== 'ready') return Promise.reject(new StreamEnded('closed'));
      return new Promise((resolve, reject) => {
        waiting.push({ message, answer, resolve, reject });
        sendNext();
      });
    },

    // An envelope with no answer (`revoke`); returns whether it was written.
    post(message) {
      if (phase !== 'ready' || socket.readyState !== 1) return false;
      send(message);
      log.info(`account stream: ${message.type} sent`);
      return true;
    },

    // Leaving on purpose: `bye` when asked (the page going away), else a plain close (item AB closes
    // without `bye`). onEnd is not called.
    close({ bye = false } = {}) {
      if (phase === 'opening') {
        phase = 'ended';
        if (socket && socket.readyState <= 1) socket.close(1000);
        settle({ kind: 'cancelled' });
        return;
      }
      if (bye && phase === 'ready' && socket.readyState === 1) send(envelope('bye'));
      end('closed', false);
    },
  });
}
