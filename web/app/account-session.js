import {
  accountDeleteEnvelope,
  createAccountStream,
  enrollEnvelope,
  helloEnvelope,
  keepaliveProposal,
  pairingRequestEnvelope,
  passwordChangeEnvelope,
  registerEnvelope,
  revokeEnvelope,
  StreamEnded,
} from '../data/account-stream.js';
import { deviceKeys, e2eKeyOf, forgetEntry, keepStorage, loadEntry, loadToken, newDeviceId, saveEntry } from '../data/account-store.js';
import { fingerprintHex, linkFor, maxFile, readConnectionFile, readConnectionString, serverHandOnString } from '../data/connection-string.js';
import { createDataStream } from '../data/data-stream.js';
import { encoderSupport } from '../data/broadcast/encoders.js';
import { canPlay } from '../data/broadcast/media-sink.js';
import { log } from '../data/log.js';

// This browser as one device of an exchange account (DEVICE-EXCHANGE section 5, items AQ, AT, AU, AV,
// AW, BN, DF; WEB-BINDING device-product): reading a connection string, registering by invitation,
// signing in by password or one-time code, the control stream, changing the password, signing out and
// deleting the account. The view reads `state` and calls the methods; every change goes to onChange.
//
// Never in `state`, never logged and never kept: a password, the device token, the invitation. The
// invitation read from a string lives in this closure until its `register` exchange (item AR); the
// token lives here while the stream is open and at rest only sealed (account-store.js).

export const product = 'fms-web';
export const platform = 'web';
// `pin-v1` is the capability to attach a protected resource (item AG); without it the server
// withholds the access of a protected folder from this device.
export const capabilities = Object.freeze(['e2e-v1', 'pin-v1']);
// WEB-BINDING device-product 2: only the roles a build ships - the clipboard and the folder consumer
// (section 3's `resource-consumer`) always; `receiver` for the modes this engine plays and `broadcaster`
// for the modes it encodes (item GX 1), both over `RELAY` only. Never `resource-producer` (item GX 1).
export const roles = Object.freeze(['clipboard', 'resource-consumer']);
const relayTransports = Object.freeze(['RELAY']);
const modeKinds = Object.freeze({ AUDIO_ONLY: 'audio', VIDEO_AUDIO: 'video', VIDEO_ONLY: 'video' });

// The roles and the `receiver` block of enroll/register (6.1, item E; the server keeps `receiver` as a
// top-level device member). A probe that throws declares nothing for its role, so enrolment still goes.
export async function declaredRoles({ encoders = encoderSupport, plays = canPlay } = {}) {
  let playable = [];
  let encodable = [];
  try {
    playable = Object.keys(modeKinds).filter((mode) => plays(modeKinds[mode]));
  } catch (error) {
    log.warn(`playable modes unknown (${error && error.name})`);
  }
  try {
    const support = await encoders();
    encodable = Object.keys(modeKinds).filter((mode) => support?.[mode]?.available === true);
  } catch (error) {
    log.warn(`encodable modes unknown (${error && error.name})`);
  }
  return {
    roles: [...roles, ...(playable.length > 0 ? ['receiver'] : []), ...(encodable.length > 0 ? ['broadcaster'] : [])],
    receiver: playable.length > 0 ? { modes: playable, transports: [...relayTransports] } : undefined,
    broadcasterModes: encodable,
  };
}
const maxDeviceName = 64;
const invitationPattern = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const normalBackoffMs = Object.freeze([1000, 2000, 4000, 8000, 16000, 30000]);
const slowBackoffMs = Object.freeze([60000, 120000, 300000]);
const maxStabilityWindowSec = 30;
const rapidDropThreshold = 5;

const defaultStore = Object.freeze({ loadEntry, saveEntry, loadToken, forgetEntry, keepStorage });

export function createAccountSession({
  host,
  url,
  Socket,
  productVersion,
  deviceName: proposedName = '',
  onChange = () => {},
  store = defaultStore,
  keys = deviceKeys,
  makeDeviceId = newDeviceId,
  timers = {},
  DataStream = createDataStream,
  now = () => Date.now(),
  random = () => Math.random(),
  scheduleOnce = (fn, ms) => setTimeout(fn, ms),
  cancelOnce = (id) => clearTimeout(id),
}) {
  let stream = null;
  let entry = null;
  let entryKeys = null;
  let token = null;
  let invitation = null;
  let connectedAt = null;
  let stabilityWindowMs = maxStabilityWindowSec * 1000;
  let normalIndex = 0;
  let slowIndex = 0;
  let slowMode = false;
  let shortDropCount = 0;
  let reconnectTimer = null;
  // The directory and the clipboard sessions: online(), offline(), message(push).
  const listeners = new Set();

  function emit(name, value) {
    for (const listener of listeners) {
      Promise.resolve(listener[name]?.(value)).catch((error) => log.error(`account listener ${name} failed (${error && error.name})`));
    }
  }

  const state = {
    phase: 'none',
    entry: null,
    welcome: null,
    form: 'sign-in',
    intake: null,
    proposedLogin: '',
    deviceName: String(proposedName).slice(0, maxDeviceName),
    message: null,
    notice: null,
    pairingCode: null,
    busy: false,
    storageKept: null,
  };

  function changed() {
    onChange(state);
  }

  function publicEntry() {
    state.entry = entry ? Object.freeze({ login: entry.login, deviceName: entry.deviceName, accountKind: entry.accountKind }) : null;
  }

  function row(id) {
    state.message = { kind: 'row', id };
  }

  function local(key, values = {}) {
    state.message = { kind: 'local', key, values };
  }

  async function device(deviceId, deviceKeysOfEntry, name) {
    const declared = await declaredRoles();
    return {
      deviceId,
      deviceName: name,
      product,
      productVersion,
      platform,
      roles: declared.roles,
      capabilities: [...capabilities],
      receiver: declared.receiver,
      keepaliveSeconds: keepaliveProposal,
      e2eKey: e2eKeyOf(deviceKeysOfEntry),
    };
  }

  function newStream() {
    const current = createAccountStream({
      url,
      Socket,
      startTimer: timers.start,
      stopTimer: timers.stop,
      onEnd: (reason) => {
        if (stream === current) streamEnded(reason).catch((error) => log.error(`account stream end failed (${error && error.name})`));
      },
      onMessage: (message) => {
        if (stream === current) emit('message', message);
      },
    });
    stream = current;
    return current;
  }

  function clearReconnectTimer() {
    if (reconnectTimer !== null) {
      cancelOnce(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function resetBackoff() {
    normalIndex = 0;
    slowIndex = 0;
    slowMode = false;
    shortDropCount = 0;
  }

  function recordConnected(welcome) {
    connectedAt = now();
    const accepted = Number.isFinite(welcome?.keepaliveSeconds) && welcome.keepaliveSeconds > 0
      ? welcome.keepaliveSeconds
      : maxStabilityWindowSec;
    stabilityWindowMs = Math.min(maxStabilityWindowSec, accepted) * 1000;
  }

  function nextBackoffDelayMs() {
    const base = slowMode
      ? slowBackoffMs[Math.min(slowIndex, slowBackoffMs.length - 1)]
      : normalBackoffMs[Math.min(normalIndex, normalBackoffMs.length - 1)];
    if (slowMode) slowIndex = Math.min(slowIndex + 1, slowBackoffMs.length - 1);
    else normalIndex = Math.min(normalIndex + 1, normalBackoffMs.length - 1);
    const jitterFactor = 0.85 + (0.3 * random());
    return Math.round(base * jitterFactor);
  }

  function scheduleReconnect() {
    clearReconnectTimer();
    if (!entry) return;
    const delayMs = nextBackoffDelayMs();
    reconnectTimer = scheduleOnce(() => {
      reconnectTimer = null;
      if (!entry || stream || state.busy || state.phase !== 'offline') return;
      connect().catch((error) => log.error(`account reconnect failed (${error && error.name})`));
    }, delayMs);
  }

  function dropStream() {
    clearReconnectTimer();
    connectedAt = null;
    const current = stream;
    stream = null;
    state.pairingCode = null;
    current?.close();
    emit('offline');
  }

  // A control stream that the server closed: another device changed the password, the server went
  // away, or the device was removed. A removal or a sign-out sent on the open stream ends the session at
  // once (item EF); otherwise the next `hello` says why.
  async function streamEnded(reason) {
    const livedMs = connectedAt !== null ? now() - connectedAt : 0;
    connectedAt = null;
    stream = null;
    state.welcome = null;
    state.pairingCode = null;
    state.busy = false;
    emit('offline');
    if (reason === 'device-revoked') {
      clearReconnectTimer();
      resetBackoff();
      state.proposedLogin = entry?.login ?? '';
      await forgetDevice();
      state.phase = 'none';
      state.form = 'sign-in';
      row('device-revoked');
    } else if (reason === 'signed-out' && entry) {
      clearReconnectTimer();
      resetBackoff();
      token = null;
      await store.saveEntry(entry, entryKeys, null);
      state.phase = 'signed-out';
      row('signed-out');
    } else {
      state.phase = 'offline';
      if (reason === 'session-replaced') {
        row('session-replaced');
        slowMode = true;
      } else {
        if (reason !== 'closed') row(reason);
        else local('accountDisconnected');
        if (livedMs >= stabilityWindowMs) {
          resetBackoff();
        } else {
          shortDropCount += 1;
          if (shortDropCount >= rapidDropThreshold) slowMode = true;
        }
      }
      scheduleReconnect();
    }
    changed();
  }

  async function forgetDevice() {
    const deviceId = entry?.deviceId;
    entry = null;
    entryKeys = null;
    token = null;
    state.pairingCode = null;
    store.forgetEntry();
    if (deviceId) await keys.forget(deviceId);
    publicEntry();
  }

  // The answer to a `hello`: online, or why not. The entry and its key stay unless the device was
  // removed (item I) - then this browser signs in again as a new device.
  async function helloAnswered(outcome) {
    if (outcome.kind === 'welcome') {
      state.phase = 'online';
      state.welcome = outcome.welcome;
      recordConnected(outcome.welcome);
      if (outcome.welcome.accountKind !== entry.accountKind) {
        entry = { ...entry, accountKind: outcome.welcome.accountKind };
        await store.saveEntry(entry, entryKeys, token);
        publicEntry();
      }
      return;
    }
    stream = null;
    if (outcome.kind === 'refused' && outcome.reason === 'device-revoked') {
      state.proposedLogin = entry.login;
      await forgetDevice();
      state.phase = 'none';
      state.form = 'sign-in';
      row('device-revoked');
      return;
    }
    if (outcome.kind === 'refused' && (outcome.reason === 'signed-out' || outcome.reason === 'bad-credentials')) {
      token = null;
      await store.saveEntry(entry, entryKeys, null);
      state.phase = 'signed-out';
      row(outcome.reason);
      return;
    }
    state.phase = 'offline';
    row(outcome.kind === 'refused' ? outcome.reason : outcome.kind);
  }

  async function connect() {
    state.phase = 'connecting';
    state.message = null;
    changed();
    entryKeys = await keys.load(entry.deviceId);
    if (!entryKeys) {
      // The browser lost the device key (site data cleared, storage capped): the device is lost, and its
      // old entry stays in the account's list until another device removes it (WEB-BINDING
      // device-key-and-token-store 2).
      state.proposedLogin = entry.login;
      await forgetDevice();
      state.phase = 'none';
      local('accountKeyLost');
      changed();
      return;
    }
    token = await store.loadToken(entry, entryKeys);
    if (!token) {
      state.phase = 'signed-out';
      changed();
      return;
    }
    const current = newStream();
    const outcome = await current.open(helloEnvelope({ deviceId: entry.deviceId, deviceToken: token, productVersion, keepaliveSeconds: keepaliveProposal }));
    if (stream !== current) return;
    await helloAnswered(outcome);
    changed();
    if (state.phase === 'online') emit('online');
  }

  // One enrolment exchange (`register` or `enroll`). A fresh deviceId gets fresh keys before the
  // envelope is sent (item DF); an `id-collision` answer to a fresh id regenerates it once (item AD).
  async function enrol({ build, login, name, reuse, codeUsed }) {
    let attempt = 0;
    for (;;) {
      let deviceId;
      let deviceKeysNow;
      if (reuse) {
        deviceId = entry.deviceId;
        deviceKeysNow = entryKeys ?? await keys.load(deviceId);
      }
      if (!deviceKeysNow) {
        reuse = false;
        deviceId = makeDeviceId();
        const made = await keys.create(deviceId);
        if (!made.ok) {
          local('accountKeyStoreUnavailable');
          return false;
        }
        deviceKeysNow = made.keys;
      }
      const members = await device(deviceId, deviceKeysNow, name);
      const current = newStream();
      const outcome = await current.open(build(members));
      if (stream !== current) return false;
      if (outcome.kind === 'enrolled') {
        token = outcome.deviceToken;
        entryKeys = deviceKeysNow;
        entry = {
          host,
          login: outcome.welcome.account || login,
          deviceId,
          deviceName: name,
          accountKind: outcome.welcome.accountKind,
        };
        await store.saveEntry(entry, entryKeys, token);
        publicEntry();
        state.phase = 'online';
        state.welcome = outcome.welcome;
        recordConnected(outcome.welcome);
        state.storageKept = await store.keepStorage();
        emit('online');
        return true;
      }
      stream = null;
      if (!reuse) await keys.forget(deviceId);
      if (outcome.kind === 'refused' && outcome.reason === 'id-collision' && !reuse && attempt === 0) {
        attempt += 1;
        continue;
      }
      if (outcome.kind === 'refused') row(outcome.reason === 'bad-credentials' && codeUsed ? 'bad-credentials-code' : outcome.reason);
      else row(outcome.kind);
      return false;
    }
  }

  async function act(work) {
    if (state.busy) return false;
    state.busy = true;
    state.message = null;
    state.notice = null;
    changed();
    try {
      return await work();
    } finally {
      state.busy = false;
      changed();
    }
  }

  function nameOf(typed) {
    const name = String(typed ?? '').trim().slice(0, maxDeviceName);
    return name || state.deviceName || product;
  }

  async function request(message, answer) {
    if (!stream || state.phase !== 'online') {
      local('accountNotConnected');
      return null;
    }
    try {
      return await stream.request(message, answer);
    } catch (error) {
      if (error instanceof StreamEnded) return null;
      throw error;
    }
  }

  function applyConnectionResult(result) {
    state.notice = null;
    if (!result.ok) {
      if (result.reason === 'file-too-long') local('accountFileTooLarge');
      else if (result.reason === 'file-lines') local('accountFileMultipleLines');
      else if (result.reason === 'bad-utf8') local('accountFileInvalid');
      else if (result.reason === 'newer-major') row('format-unsupported');
      else if (result.reason === 'not-a-string') local(result.looks === 'share-code' ? 'accountLooksShareCode' : result.looks === 'url' ? 'accountLooksUrl' : 'accountNotString');
      else local('accountStringDamaged', { code: result.reason });
      changed();
      return false;
    }
    const { fields } = result;
    state.message = null;
    if (fields.x !== host) {
      invitation = null;
      state.intake = Object.freeze({ x: fields.x, otherServer: true, link: linkFor(result.canonical, fields.x) });
      changed();
      return false;
    }
    invitation = fields.i ?? null;
    state.intake = Object.freeze({
      x: fields.x,
      otherServer: false,
      name: fields.n ?? '',
      fpHex: fingerprintHex(fields.fp),
      invitation: Boolean(fields.i),
    });
    if (fields.u) state.proposedLogin = fields.u;
    state.form = fields.i ? 'register' : 'sign-in';
    changed();
    return true;
  }

  return Object.freeze({
    state,

    // Opens the control stream of a kept entry with `hello`; with none, the forms are shown.
    async start() {
      clearReconnectTimer();
      resetBackoff();
      entry = store.loadEntry(host);
      publicEntry();
      if (!entry) {
        state.phase = 'none';
        changed();
        return;
      }
      await connect();
    },

    // The page shown again, or the person's "Connect again": a kept entry reconnects.
    async resume() {
      if (!entry || stream || state.busy || (state.phase !== 'offline' && state.phase !== 'connecting')) return;
      clearReconnectTimer();
      resetBackoff();
      await connect();
    },

    // The page going away: `bye`, then the stream closes (WEB-BINDING "Presence of a tab").
    leave() {
      clearReconnectTimer();
      connectedAt = null;
      const current = stream;
      stream = null;
      state.pairingCode = null;
      current?.close({ bye: true });
      if (current) emit('offline');
      if (state.phase === 'online' || state.phase === 'connecting') state.phase = 'offline';
    },

    // The directory and clipboard sessions follow the control stream: online(), offline(), message(push).
    attach(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    // The control stream as the other sessions use it: an answered request (null when not connected or the
    // stream ended), an envelope with no answer, and this device's keys while signed in. The token never
    // leaves this closure: a data stream is opened here.
    control: Object.freeze({
      async request(message, answer) {
        if (!stream || state.phase !== 'online') return null;
        try {
          return await stream.request(message, answer);
        } catch (error) {
          if (error instanceof StreamEnded) return null;
          throw error;
        }
      },
      post(message) {
        return Boolean(stream && state.phase === 'online' && stream.post(message));
      },
      self() {
        if (!entry || !entryKeys) return null;
        return Object.freeze({
          deviceId: entry.deviceId,
          deviceName: entry.deviceName,
          privateKey: entryKeys.privateKey,
          publicKey: entryKeys.publicKey,
        });
      },
      identity() {
        if (!entry) return null;
        return Object.freeze({ host: entry.host, login: entry.login });
      },
      welcome() {
        return state.phase === 'online' ? state.welcome : null;
      },
      accountKind() {
        return entry?.accountKind ?? null;
      },
      // A data stream opened with `hello` (items BW and BY): { kind: 'welcome', stream } or why not.
      async openDataStream() {
        if (!entry || !token || state.phase !== 'online') return { kind: 'not-connected' };
        const data = DataStream({ url, Socket });
        const outcome = await data.open(helloEnvelope({ deviceId: entry.deviceId, deviceToken: token, productVersion, keepaliveSeconds: keepaliveProposal }));
        return outcome.kind === 'welcome' ? { kind: 'welcome', stream: data, welcome: outcome.welcome } : outcome;
      },
    }),

    // Reading a string fills the form and stops: no connection (item BN). It is used only on the server
    // whose page is open (WEB-BINDING page-served-by-the-server 4).
    readString(text) {
      return applyConnectionResult(readConnectionString(String(text ?? '')));
    },

    async readFile(file) {
      state.notice = null;
      if (!file || typeof file.arrayBuffer !== 'function') {
        local('accountFileInvalid');
        changed();
        return false;
      }
      if (Number(file.size) > maxFile) {
        local('accountFileTooLarge');
        changed();
        return false;
      }
      let bytes;
      try {
        bytes = new Uint8Array(await file.arrayBuffer());
      } catch (error) {
        log.info(`connection file not read (${error && error.name})`);
        local('accountFileUnreadable');
        changed();
        return false;
      }
      return applyConnectionResult(readConnectionFile(bytes));
    },

    clearInvitation() {
      invitation = null;
      if (state.intake) state.intake = Object.freeze({ ...state.intake, invitation: false });
      changed();
    },

    showForm(form) {
      state.form = form === 'register' ? 'register' : 'sign-in';
      state.message = null;
      changed();
    },

    // `invitationCode` is a typed bare code and `invitationPassword` the shared invitation password; the
    // code read from a string comes first (item AQ: exactly one of `invitation`, `invitationPassword`).
    register({ login, password, invitationCode = '', invitationPassword = '', deviceName }) {
      return act(async () => {
        const code = invitation ?? invitationCode.trim();
        if (!login || !password) {
          row('empty-credential');
          return false;
        }
        if (!code && !invitationPassword) {
          row('invitation-invalid');
          return false;
        }
        if (code && !invitationPattern.test(code)) {
          row('invitation-invalid');
          return false;
        }
        if (entry) await forgetDevice();
        const members = code ? { invitation: code } : { invitationPassword };
        const done = await enrol({
          build: (dev) => registerEnvelope({ ...members, login, password, ...dev }),
          login,
          name: nameOf(deviceName),
          reuse: false,
          codeUsed: false,
        });
        if (done) {
          invitation = null;
          state.intake = null;
          state.notice = { kind: 'done', key: 'accountRegistered', values: { login: entry.login } };
        }
        return done;
      });
    },

    // Sign-in by password or by a one-time pairing code. A signed-out entry of the same login enrolls
    // its own deviceId again, which rotates the token and keeps the key (items AT and DF).
    signIn({ login, password = '', pairingCode = '', deviceName }) {
      return act(async () => {
        if (!login || (!password && !pairingCode)) {
          row('empty-credential');
          return false;
        }
        const reuse = Boolean(entry) && entry.login === login.toLowerCase();
        if (entry && !reuse) await forgetDevice();
        const secret = pairingCode ? { pairingCode: pairingCode.trim().toUpperCase() } : { password };
        const done = await enrol({
          build: (dev) => enrollEnvelope({ login, ...secret, ...dev }),
          login,
          name: reuse ? entry.deviceName : nameOf(deviceName),
          reuse,
          codeUsed: Boolean(pairingCode),
        });
        if (done) {
          state.intake = null;
          state.notice = { kind: 'done', key: 'accountSignedIn', values: { login: entry.login } };
        }
        return done;
      });
    },

    // Item AT: the old password, then the new one. This device keeps working with a new token; every
    // other device of the account is signed out.
    changePassword(oldPassword, newPassword) {
      return act(async () => {
        if (!oldPassword || !newPassword) {
          row('empty-credential');
          return false;
        }
        const reply = await request(passwordChangeEnvelope({ oldPassword, newPassword }), 'password-changed');
        if (!reply) return false;
        if (reply.kind === 'refused') {
          row(reply.reason);
          return false;
        }
        if (typeof reply.message.deviceToken === 'string' && reply.message.deviceToken) {
          token = reply.message.deviceToken;
          await store.saveEntry(entry, entryKeys, token);
        }
        state.notice = { kind: 'done', key: 'accountPasswordChanged' };
        return true;
      });
    },

    // Item AU: answered before the account goes; then the browser forgets the entry, the token and the key.
    deleteAccount(password) {
      return act(async () => {
        if (!password) {
          row('empty-credential');
          return false;
        }
        const login = entry?.login ?? '';
        const reply = await request(accountDeleteEnvelope({ password }), 'account-deleted');
        if (!reply) return false;
        if (reply.kind === 'refused') {
          row(reply.reason);
          return false;
        }
        dropStream();
        await forgetDevice();
        state.phase = 'none';
        state.welcome = null;
        state.form = 'sign-in';
        state.message = null;
        state.notice = { kind: 'done', key: 'accountDeleted', values: { login } };
        return true;
      });
    },

    // Item AV, item AB step for step: `revoke` of this device on the control stream (opened with `hello`
    // when none is open), a close without `bye`, then the entry, the token and the key are forgotten.
    // With the server unreachable the browser forgets locally and says the old device stays listed.
    signOut() {
      return act(async () => {
        const login = entry?.login ?? '';
        let revoked = false;
        if (entry && token && (!stream || state.phase !== 'online')) {
          const current = newStream();
          const outcome = await current.open(helloEnvelope({ deviceId: entry.deviceId, deviceToken: token, productVersion, keepaliveSeconds: keepaliveProposal }));
          if (outcome.kind !== 'welcome') stream = null;
        }
        if (stream && entry) revoked = stream.post(revokeEnvelope({ deviceId: entry.deviceId }));
        dropStream();
        await forgetDevice();
        state.phase = 'none';
        state.welcome = null;
        state.form = 'sign-in';
        state.proposedLogin = login;
        state.notice = { kind: 'done', key: revoked ? 'accountSignedOut' : 'accountForgotten', values: { login } };
        return true;
      });
    },

    // DEVICE-EXCHANGE 5.3, 7.2, 7.4: whether this session can ask the server for a one-time pairing code.
    pairingAvailability() {
      if (state.phase !== 'online' || !stream) return Object.freeze({ available: false, reason: 'offline' });
      if (!state.welcome?.features?.includes('pairing')) return Object.freeze({ available: false, reason: 'not-offered' });
      return Object.freeze({ available: true, reason: '' });
    },

    // DEVICE-EXCHANGE 5.3 and 7.4 (matrix row 12 / F012): ask the server for one single-use pairing code.
    // The code lives in memory only while online and is never persisted or logged.
    issuePairingCode() {
      return act(async () => {
        if (!stream || state.phase !== 'online') {
          local('accountNotConnected');
          return false;
        }
        if (!state.welcome?.features?.includes('pairing')) {
          local('accountPairingNotOffered');
          return false;
        }
        const reply = await request(pairingRequestEnvelope(), 'pairing-code');
        if (!reply) return false;
        if (reply.kind === 'refused') {
          state.pairingCode = null;
          row(reply.reason);
          return false;
        }
        const code = typeof reply.message?.code === 'string' ? reply.message.code.trim() : '';
        if (!code) {
          state.pairingCode = null;
          row('unanswered');
          return false;
        }
        const expiresAt = typeof reply.message?.expiresAt === 'string' ? reply.message.expiresAt : '';
        state.pairingCode = Object.freeze({ code, expiresAt });
        return true;
      });
    },

    dismissPairingCode() {
      state.pairingCode = null;
      changed();
    },

    // DEVICE-EXCHANGE 5.5 and item AE (matrix row 14 / F014): build the secret-free server connection
    // string and web link from `welcome.publicEndpoint` alone.
    handOnServer() {
      if (state.phase !== 'online') return Object.freeze({ ok: false, reason: 'offline' });
      return serverHandOnString(state.welcome?.publicEndpoint ?? '');
    },

    dismissMessage() {
      state.message = null;
      state.notice = null;
      changed();
    },
  });
}
