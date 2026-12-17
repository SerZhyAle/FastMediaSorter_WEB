// Replays the adopted account corpus of DEVICE-EXCHANGE (vectors/connection-string-v1.json,
// vectors/fmsw-224/connection-string-v1.json and the transcripts registration, password and pace of
// vectors/fmsw-224/frames-v2.json, copied under tests/vectors/) through the page's own reader, codec and
// stream, byte for byte, and drives the account session over a fake server. Plain ES module with no DOM:
// tests/account.js runs it in a browser page, and a direct call under Node runs the same checks.

import { fingerprintHex, readConnectionFile, readConnectionString, writeConnectionString, connectionStringFromFragment } from '../web/data/connection-string.js';
import { decodeFrame, encodeFrame } from '../web/data/exchange-frame.js';
import {
  accountDeleteEnvelope,
  createAccountStream,
  enrollEnvelope,
  helloEnvelope,
  passwordChangeEnvelope,
  registerEnvelope,
} from '../web/data/account-stream.js';
import { createAccountSession, declaredRoles } from '../web/app/account-session.js';
import { accountMessage, accountMessageIds, honestText } from '../web/app/account-messages.js';
import { log } from '../web/data/log.js';

export const replayChecks = 16;

function hex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(text) {
  const bytes = new Uint8Array(text.length / 2);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  assert(actual === expected, `${message} (got ${actual}, expected ${expected})`);
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// A WebSocket stand-in: records what the page sends, lets the test deliver frames and closes.
export function fakeSocketClass(registry) {
  return class FakeSocket {
    constructor(url, protocol) {
      this.url = url;
      this.protocol = protocol;
      this.readyState = 0;
      this.sent = [];
      this.closedWith = null;
      this.listeners = {};
      registry.push(this);
    }

    addEventListener(type, handler) {
      (this.listeners[type] ??= []).push(handler);
    }

    emit(type, event = {}) {
      for (const handler of this.listeners[type] ?? []) handler(event);
    }

    open() {
      this.readyState = 1;
      this.emit('open');
    }

    deliver(bytes) {
      this.emit('message', { data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
    }

    send(bytes) {
      this.sent.push(new Uint8Array(bytes));
    }

    close(code = 1005) {
      if (this.readyState >= 2) return;
      this.closedWith = code;
      this.readyState = 3;
      this.emit('close', { code });
    }

    drop() {
      if (this.readyState >= 2) return;
      this.readyState = 3;
      this.emit('close', { code: 1006 });
    }
  };
}

// The transcripts name the invitation members `invitationCode` and `sharedPassword`; the contract's
// names, which the page sends and the server reads too, are `invitation` and `invitationPassword`.
function contractSpelling(message) {
  if (message.type !== 'register') return message;
  const renamed = {};
  for (const [key, value] of Object.entries(message)) {
    renamed[key === 'invitationCode' ? 'invitation' : key === 'sharedPassword' ? 'invitationPassword' : key] = value;
  }
  return renamed;
}

const builders = Object.freeze({
  register: registerEnvelope,
  enroll: enrollEnvelope,
  hello: helloEnvelope,
  'password-change': passwordChangeEnvelope,
  'account-delete': accountDeleteEnvelope,
});

// The page's own builder for a transcript's client frame, fed the frame's member values.
function rebuild(message) {
  const { schemaVersion, type, ...members } = message;
  const build = builders[type];
  return build ? build(members) : { schemaVersion, type, ...members };
}

function caseBytes(item) {
  if (item.inputHex !== undefined) return fromHex(item.inputHex);
  return new TextEncoder().encode(item.input ?? '');
}

function replayCase(item) {
  const bytes = caseBytes(item);
  const result = item.kind === 'file' ? readConnectionFile(bytes) : readConnectionString(new TextDecoder().decode(bytes));
  if (item.verdict === 'refused') {
    assert(!result.ok, `${item.name}: accepted`);
    assertEqual(result.reason, item.reason, `${item.name}: reason`);
    assertEqual(result.looks, item.looks, `${item.name}: looks`);
    return;
  }
  assert(result.ok, `${item.name}: refused ${result.reason}`);
  assertEqual(result.canonical, item.canonical, `${item.name}: canonical`);
  assertEqual(JSON.stringify(Object.keys(result.fields).sort()), JSON.stringify(Object.keys(item.fields).sort()), `${item.name}: field set`);
  for (const [key, value] of Object.entries(item.fields)) assertEqual(result.fields[key], value, `${item.name}: ${key}`);
  assertEqual(writeConnectionString(item.fields), item.canonical, `${item.name}: writer`);
}

function streamSteps(transcript, id) {
  return transcript.steps.filter((step) => step.stream === id);
}

// Delivers the server steps that follow `from` up to the next client step; returns the index reached.
async function deliverServer(socket, steps, from) {
  let index = from;
  while (index < steps.length && steps[index].direction === 'server->client') {
    if (steps[index].closed) socket.drop();
    else socket.deliver(fromHex(steps[index].hex));
    await tick();
    index += 1;
  }
  return index;
}

function memoryStore() {
  const kept = { entry: null };
  return {
    kept,
    loadEntry(host) {
      return kept.entry && kept.entry.host === host ? { ...kept.entry, hasToken: Boolean(kept.entry.sealed) } : null;
    },
    async saveEntry(entry, keys, token) {
      kept.entry = { host: entry.host, login: entry.login, deviceId: entry.deviceId, deviceName: entry.deviceName, accountKind: entry.accountKind, sealed: token ? `sealed(${token.length})` : null };
      kept.token = token ?? null;
      return true;
    },
    async loadToken(entry) {
      return kept.entry && kept.entry.deviceId === entry.deviceId && kept.entry.sealed ? kept.token : null;
    },
    forgetEntry() {
      kept.entry = null;
      kept.token = null;
      return true;
    },
    async keepStorage() {
      return false;
    },
  };
}

function memoryKeys() {
  const held = new Map();
  return {
    held,
    async create(deviceId) {
      if (held.has(deviceId)) return { ok: false, reason: 'exists' };
      const publicKey = new Uint8Array(65).fill(7);
      publicKey[0] = 4;
      const keys = { deviceId, publicKey };
      held.set(deviceId, keys);
      return { ok: true, keys };
    },
    async load(deviceId) {
      return held.get(deviceId) ?? null;
    },
    async forget(deviceId) {
      held.delete(deviceId);
      return true;
    },
  };
}

const host = 'exchange.example.net:22022';

// A fake exchange server: `answer(message)` returns the envelopes to send back (then 'close' closes).
function harness(answer) {
  const sockets = [];
  const Base = fakeSocketClass(sockets);
  const received = [];
  class ServerSocket extends Base {
    constructor(url, protocol) {
      super(url, protocol);
      setTimeout(() => this.open(), 0);
    }

    send(bytes) {
      super.send(bytes);
      const message = decodeFrame(bytes);
      received.push(message);
      setTimeout(() => {
        for (const reply of answer(message, this) ?? []) {
          if (reply === 'close') this.close(1000);
          else this.deliver(encodeFrame(reply, 262144));
        }
      }, 0);
    }
  }
  const store = memoryStore();
  const keys = memoryKeys();
  let ids = 0;
  const session = createAccountSession({
    host,
    url: `wss://${host}/v2/ws`,
    Socket: ServerSocket,
    productVersion: 'test',
    deviceName: 'Test browser',
    store,
    keys,
    makeDeviceId: () => `device-id-number-${String(ids += 1).padStart(5, '0')}`.slice(0, 22),
    timers: { start: () => 0, stop: () => {} },
  });
  return { session, sockets, received, store, keys };
}

const welcome = (extra = {}) => ({ schemaVersion: 2, account: 'carol', accountKind: 'member', publicEndpoint: host, keepaliveSeconds: 120, features: ['directory', 'pairing'], serverVersion: 'fake', ...extra });

export async function runReplay({ vectors, check }) {
  const { connectionStrings, invitationStrings, frames } = vectors;

  await check('the vector copies are the adopted corpus (104 and 117 cases, three transcripts, source hash)', () => {
    assertEqual(connectionStrings.cases.length, 104, 'connection-string-v1 cases');
    assertEqual(invitationStrings.cases.length, 117, 'fmsw-224 connection-string cases');
    assertEqual(frames.sourceSha256, 'f5c6ae0db7dd47454467184c5df3378104e35bfe09609acfd37f703e833541d8', 'frames-v2 source hash');
    assertEqual(frames.transcripts.map((t) => t.name).join(','), 'registration,password,pace', 'transcripts');
  });

  await check('connection string: every case of vectors/connection-string-v1.json', () => {
    for (const item of connectionStrings.cases) replayCase(item);
  });

  await check('connection string: every case of vectors/fmsw-224/connection-string-v1.json (the i cases of item AR)', () => {
    for (const item of invitationStrings.cases) replayCase(item);
    assert(invitationStrings.cases.some((item) => item.fields?.i), 'an invitation case was read');
  });

  await check('connection string: a bidirectional control in n is refused, fp shows in hex, the link fragment is read', () => {
    assertEqual(readConnectionString('FMSEXCH1:x=exchange.example.org%3A22022&n=a%E2%80%AEb').reason, 'bad-n', 'U+202E');
    assert(readConnectionString('FMSEXCH1:x=exchange.example.org%3A22022&n=a%E2%80%8Db').ok, 'U+200D kept');
    const hexed = fingerprintHex('SHA256:Ul2rC03A44auS8B7ibLjJaAApHooIx/4R+SSgDTXUtY');
    assert(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(hexed), `hex form ${hexed}`);
    assertEqual(hexed.slice(0, 8), '52:5D:AB', 'first bytes');
    assertEqual(connectionStringFromFragment('#FMSEXCH1:x=a.example%3A1'), 'FMSEXCH1:x=a.example%3A1', 'fragment');
    assertEqual(connectionStringFromFragment('#/exchange'), null, 'route fragment');
  });

  await check('frames: every client frame of registration, password and pace re-encodes to its bytes; every server frame decodes', () => {
    let count = 0;
    for (const transcript of frames.transcripts) {
      for (const step of transcript.steps) {
        if (!step.hex) continue;
        const message = decodeFrame(fromHex(step.hex));
        assertEqual(JSON.stringify(message), JSON.stringify(JSON.parse(step.json)), `${transcript.name} ${step.stream} decodes`);
        if (step.direction === 'client->server') {
          const page = rebuild(contractSpelling(message));
          if (message.type === 'register') {
            assertEqual(JSON.stringify(page), JSON.stringify(contractSpelling(message)), `${step.stream} register in the contract spelling`);
            assert('invitation' in page || 'invitationPassword' in page, `${step.stream} sends a contract member name`);
          } else {
            assertEqual(hex(encodeFrame(page, 262144)), step.hex, `${transcript.name} ${step.stream} ${message.type} bytes`);
          }
        }
        count += 1;
      }
    }
    assertEqual(count, 58, 'frames replayed');
  });

  await check('stream: the registration transcript - refusals close, member and guest enrol, keepalive', async () => {
    const transcript = frames.transcripts.find((t) => t.name === 'registration');
    for (const id of ['unknown-code', 'login-taken', 'weak-password', 'member', 'code-used', 'guest', 'shared-password', 'over-cap', 'after-cap-raised']) {
      const steps = streamSteps(transcript, id);
      const sockets = [];
      let beat = null;
      const stream = createAccountStream({ url: `wss://${host}/v2/ws`, Socket: fakeSocketClass(sockets), startTimer: (run) => { beat = run; return 1; }, stopTimer: () => {} });
      const first = contractSpelling(JSON.parse(steps[0].json));
      const outcomePromise = stream.open(rebuild(first));
      sockets[0].open();
      assertEqual(JSON.stringify(decodeFrame(sockets[0].sent[0])), JSON.stringify(first), `${id}: register sent`);
      const next = await deliverServer(sockets[0], steps, 1);
      const outcome = await outcomePromise;
      const answer = JSON.parse(steps[1].json);
      if (answer.type === 'refused') {
        assertEqual(outcome.kind, 'refused', `${id}: outcome`);
        assertEqual(outcome.reason, answer.reason, `${id}: reason`);
      } else {
        assertEqual(outcome.kind, 'enrolled', `${id}: outcome`);
        assertEqual(outcome.deviceToken, answer.deviceToken, `${id}: token`);
        assertEqual(outcome.welcome.accountKind, answer.accountKind, `${id}: kind`);
        if (steps[next]?.json && JSON.parse(steps[next].json).type === 'keepalive') {
          assertEqual(hex(sockets[0].sent[1]), steps[next].hex, `${id}: immediate keepalive bytes (item HP)`);
          beat();
          assertEqual(hex(sockets[0].sent[2]), steps[next].hex, `${id}: periodic keepalive bytes`);
        }
        stream.close();
      }
    }
  });

  await check('stream: the password transcript - wrong old password, policy, change, signed-out, delete', async () => {
    const transcript = frames.transcripts.find((t) => t.name === 'password');
    const steps = streamSteps(transcript, 'a-enroll');
    const sockets = [];
    const stream = createAccountStream({ url: `wss://${host}/v2/ws`, Socket: fakeSocketClass(sockets), startTimer: () => 1, stopTimer: () => {} });
    const opening = stream.open(rebuild(JSON.parse(steps[0].json)));
    sockets[0].open();
    assertEqual(hex(sockets[0].sent[0]), steps[0].hex, 'enroll bytes');
    sockets[0].deliver(fromHex(steps[1].hex));
    assertEqual((await opening).kind, 'enrolled', 'enrolled');
    const requests = steps.filter((step) => step.direction === 'client->server' && /password-change|account-delete/.test(step.json));
    const answers = steps.filter((step) => step.direction === 'server->client' && step.json && /refused|password-changed|account-deleted/.test(step.json));
    assertEqual(requests.length, 5, 'requests');
    for (let index = 0; index < requests.length; index += 1) {
      const message = JSON.parse(requests[index].json);
      const sentBefore = sockets[0].sent.length;
      const reply = stream.request(rebuild(message), message.type === 'password-change' ? 'password-changed' : 'account-deleted');
      assertEqual(hex(sockets[0].sent[sentBefore]), requests[index].hex, `${message.type} bytes`);
      sockets[0].deliver(fromHex(answers[index].hex));
      const outcome = await reply;
      const expected = JSON.parse(answers[index].json);
      if (expected.type === 'refused') assertEqual(outcome.reason, expected.reason, `${message.type} refusal`);
      else assertEqual(outcome.message.type, expected.type, `${message.type} answer`);
    }
    sockets[0].drop();
    assertEqual(stream.phase, 'ended', 'closed after account-deleted');
    const signedOut = streamSteps(transcript, 'b-signed-out');
    const other = [];
    const hello = createAccountStream({ url: `wss://${host}/v2/ws`, Socket: fakeSocketClass(other) });
    const helloOutcome = hello.open(rebuild(JSON.parse(signedOut[0].json)));
    other[0].open();
    assertEqual(hex(other[0].sent[0]), signedOut[0].hex, 'hello bytes');
    await deliverServer(other[0], signedOut, 1);
    assertEqual((await helloOutcome).reason, 'signed-out', 'signed-out answer');
  });

  await check('stream: the pace transcript - two wrong passwords, a rate-limited third, then the right one', async () => {
    const transcript = frames.transcripts.find((t) => t.name === 'pace');
    const reasons = [];
    for (const id of ['first', 'second', 'third', 'right-password']) {
      const steps = streamSteps(transcript, id);
      const sockets = [];
      const stream = createAccountStream({ url: `wss://${host}/v2/ws`, Socket: fakeSocketClass(sockets), startTimer: () => 1, stopTimer: () => {} });
      const opening = stream.open(rebuild(JSON.parse(steps[0].json)));
      sockets[0].open();
      assertEqual(hex(sockets[0].sent[0]), steps[0].hex, `${id}: enroll bytes`);
      await deliverServer(sockets[0], steps, 1);
      const outcome = await opening;
      reasons.push(outcome.kind === 'refused' ? outcome.reason : outcome.kind);
      stream.close();
    }
    assertEqual(reasons.join(','), 'bad-credentials,bad-credentials,rate-limited,enrolled', 'answers');
  });

  await check('session: an invitation string fills registration and never connects; another server is not used', async () => {
    const { session, sockets } = harness(() => []);
    assert(session.readString('FMSEXCH1:x=exchange.example.net%3A22022&u=carol&i=a3gPp-pvQPdQN7qwDDVbyQ'), 'read');
    assertEqual(session.state.form, 'register', 'register form');
    assertEqual(session.state.intake.invitation, true, 'invitation filled');
    assertEqual(session.state.proposedLogin, 'carol', 'login from u');
    assert(!JSON.stringify(session.state).includes('a3gPp-pvQPdQN7qwDDVbyQ'), 'the invitation is not in the state');
    assert(!session.readString('FMSEXCH1:x=other.example%3A22022&i=a3gPp-pvQPdQN7qwDDVbyQ'), 'other server');
    assertEqual(session.state.intake.otherServer, true, 'other server flagged');
    assert(session.state.intake.link.startsWith('https://other.example:22022/#FMSEXCH1:'), 'link to that server');
    assert(!session.readString('FMSEXCH2:x=a.example%3A1'), 'newer major');
    assertEqual(session.state.message.id, 'format-unsupported', 'format-unsupported row');
    session.readString('FMSSFTP2:AbCdEf');
    assertEqual(session.state.message.key, 'accountLooksShareCode', 'share code');
    await tick();
    assertEqual(sockets.length, 0, 'no socket opened by reading');
  });

  await check('session: register sends the contract members, keeps the token sealed and goes online', async () => {
    const { session, received, store, keys } = harness((message) => (message.type === 'register'
      ? [{ type: 'enrolled', deviceToken: 'TOKEN-registered-0000000000000000000000000', ...welcome() }]
      : []));
    session.readString('FMSEXCH1:x=exchange.example.net%3A22022&i=a3gPp-pvQPdQN7qwDDVbyQ');
    assert(await session.register({ login: 'carol', password: 'Passw0rdTest', deviceName: 'My browser' }), 'registered');
    const sent = received[0];
    assertEqual(sent.type, 'register', 'type');
    assertEqual(sent.invitation, 'a3gPp-pvQPdQN7qwDDVbyQ', 'invitation member');
    assert(!('invitationCode' in sent), 'no transcript spelling');
    assertEqual(sent.product, 'fms-web', 'product');
    assertEqual(sent.platform, 'web', 'platform');
    // The clipboard and the folder consumer always come first; `receiver` and `broadcaster` follow where
    // this engine plays and encodes a mode (item GX 1), never `resource-producer`.
    assertEqual(JSON.stringify(sent.roles.slice(0, 2)), '["clipboard","resource-consumer"]', 'the clipboard and folder-consumer roles (WEB-BINDING device-product 2; FMSWEB-0018)');
    assertEqual(JSON.stringify(sent.roles), JSON.stringify((await declaredRoles()).roles), 'the roles this engine declares (item GX 1)');
    assert(!sent.roles.includes('resource-producer'), 'never resource-producer (item GX 1)');
    assertEqual(JSON.stringify(sent.capabilities), '["e2e-v1","pin-v1"]', 'capabilities (the pin-v1 of item AG, FMSWEB-0018)');
    assertEqual(sent.e2eKey.v, 1, 'e2eKey');
    assertEqual(sent.keepaliveSeconds, 120, 'keepalive proposal');
    assertEqual(sent.deviceName, 'My browser', 'device name');
    assertEqual(session.state.phase, 'online', 'online');
    assertEqual(session.state.storageKept, false, 'storage persistence read');
    assertEqual(store.kept.entry.login, 'carol', 'entry kept');
    assert(keys.held.has(store.kept.entry.deviceId), 'key kept for the entry');
    assert(!JSON.stringify(session.state).includes('TOKEN-registered'), 'no token in the state');
    assertEqual(session.state.intake, null, 'invitation dropped');
  });

  await check('session: refusals show their rows; a one-time code has its own; id-collision retries once', async () => {
    const answers = ['login-taken', 'bad-credentials'];
    const { session, keys } = harness(() => [{ type: 'refused', reason: answers.shift() ?? 'rate-limited' }, 'close']);
    await session.register({ login: 'alice', password: 'Passw0rdTest', invitationPassword: 'Shared-vector-pw-1' });
    assertEqual(session.state.message.id, 'login-taken', 'login-taken row');
    assertEqual(keys.held.size, 0, 'the unregistered key was dropped');
    await session.signIn({ login: 'alice', pairingCode: 'qjj9023f' });
    assertEqual(session.state.message.id, 'bad-credentials-code', 'one-time code row');
    await session.signIn({ login: 'alice', password: 'Wrongpass1' });
    assertEqual(session.state.message.id, 'rate-limited', 'rate-limited, not retried');
    let collisions = 0;
    const retry = harness((message) => {
      if (message.type !== 'enroll') return [];
      collisions += 1;
      return collisions === 1 ? [{ type: 'refused', reason: 'id-collision' }, 'close'] : [{ type: 'enrolled', deviceToken: 'TOKEN-after-collision-000000000000000000', ...welcome() }];
    });
    assert(await retry.session.signIn({ login: 'carol', password: 'Passw0rdTest' }), 'signed in after one collision');
    assertEqual(retry.received[0].deviceId === retry.received[1].deviceId, false, 'a fresh deviceId');
  });

  await check('session: password change rotates the token, sign-out revokes itself without bye, delete forgets everything', async () => {
    const { session, received, store, keys, sockets } = harness((message) => {
      if (message.type === 'enroll') return [{ type: 'enrolled', deviceToken: 'TOKEN-first-00000000000000000000000000000', ...welcome() }];
      if (message.type === 'password-change') return message.oldPassword === 'Passw0rdTest' ? [{ type: 'password-changed', deviceToken: 'TOKEN-rotated-000000000000000000000000000' }] : [{ type: 'refused', reason: 'bad-credentials' }];
      if (message.type === 'account-delete') return message.password === 'Vector-new-pw-2' ? [{ type: 'account-deleted' }, 'close'] : [{ type: 'refused', reason: 'bad-credentials' }];
      if (message.type === 'hello') return [{ type: 'welcome', ...welcome() }];
      return [];
    });
    await session.signIn({ login: 'carol', password: 'Passw0rdTest' });
    await session.changePassword('Wrongpass1', 'Vector-new-pw-2');
    assertEqual(session.state.message.id, 'bad-credentials', 'wrong old password');
    assert(await session.changePassword('Passw0rdTest', 'Vector-new-pw-2'), 'changed');
    assertEqual(store.kept.token, 'TOKEN-rotated-000000000000000000000000000', 'rotated token kept');
    await session.deleteAccount('Wrongpass1');
    assertEqual(session.state.phase, 'online', 'still signed in after a wrong password');
    const deviceId = store.kept.entry.deviceId;
    assert(await session.deleteAccount('Vector-new-pw-2'), 'deleted');
    assertEqual(store.kept.entry, null, 'entry forgotten');
    assert(!keys.held.has(deviceId), 'key forgotten');
    assertEqual(session.state.phase, 'none', 'forms again');
    await session.signIn({ login: 'carol', password: 'Passw0rdTest' });
    const own = store.kept.entry.deviceId;
    const before = received.length;
    await session.signOut();
    const revoke = received.slice(before).find((message) => message.type === 'revoke');
    assert(revoke && revoke.deviceId === own, 'revoke of its own deviceId');
    assert(!received.slice(before).some((message) => message.type === 'bye'), 'no bye on sign-out');
    assertEqual(sockets.at(-1).closedWith, 1000, 'stream closed');
    assertEqual(store.kept.entry, null, 'entry forgotten after sign-out');
    assertEqual(session.state.notice.key, 'accountSignedOut', 'signed-out notice');
  });

  await check('session: a kept entry says hello; signed-out keeps the device, device-revoked forgets it', async () => {
    const replies = ['welcome', 'signed-out', 'device-revoked'];
    const { session, store, keys, received } = harness((message) => {
      if (message.type === 'enroll') return [{ type: 'enrolled', deviceToken: 'TOKEN-kept-0000000000000000000000000000000', ...welcome() }];
      if (message.type !== 'hello') return [];
      const reply = replies.shift();
      return reply === 'welcome' ? [{ type: 'welcome', ...welcome({ accountKind: 'guest' }) }] : [{ type: 'refused', reason: reply }, 'close'];
    });
    await session.signIn({ login: 'carol', password: 'Passw0rdTest' });
    session.leave();
    assertEqual(received.at(-1)?.type, 'bye', 'bye when the page goes away');
    await session.resume();
    assertEqual(received.at(-2)?.type, 'hello', 'hello with the kept token');
    assertEqual(received.at(-2)?.deviceToken, 'TOKEN-kept-0000000000000000000000000000000', 'token from the store');
    assertEqual(received.at(-1)?.type, 'keepalive', 'immediate keepalive sent right after welcome (item HP)');
    assertEqual(session.state.entry.accountKind, 'guest', 'kind from welcome');
    session.leave();
    await session.resume();
    assertEqual(session.state.phase, 'signed-out', 'signed-out');
    assertEqual(session.state.message.id, 'signed-out', 'signed-out row');
    assert(store.kept.entry && !store.kept.entry.sealed, 'entry kept without its token');
    const deviceId = store.kept.entry.deviceId;
    assert(keys.held.has(deviceId), 'key kept');
    store.kept.entry.sealed = 'sealed';
    store.kept.token = 'TOKEN-kept-0000000000000000000000000000000';
    session.state.phase = 'offline';
    await session.resume();
    assertEqual(session.state.message.id, 'device-revoked', 'device-revoked row');
    assertEqual(store.kept.entry, null, 'entry forgotten');
    assert(!keys.held.has(deviceId), 'key forgotten');
    assertEqual(session.state.proposedLogin, 'carol', 'login offered again');
  });

  await check('messages: every row and the honest text in EN, RU and UK; an unknown reason is the generic refusal', () => {
    for (const id of accountMessageIds) {
      const texts = ['en', 'ru', 'uk'].map((language) => accountMessage(id, language));
      for (const text of texts) assert(text.what.trim() !== '', `${id}: text`);
      assert(new Set(texts.map((text) => text.what)).size === 3, `${id}: three languages`);
    }
    assertEqual(accountMessage('bad-credentials-code', 'en').code, 'bad-credentials', 'code of the one-time row');
    assertEqual(accountMessage('login-taken', 'en').advice, '', 'own advice');
    assert(accountMessage('rate-limited', 'uk').advice.startsWith('Зачекайте'), 'step text');
    const unknown = accountMessage('some-new-reason', 'ru');
    assertEqual(unknown.code, 'some-new-reason', 'code kept on the details line');
    assertEqual(unknown.what, 'Сервер отказал в этом.', 'generic refusal');
    assert(honestText('en').honest.startsWith('The exchange server connects your devices'), 'item DE');
    assert(honestText('uk').servedPage.startsWith('Цю сторінку віддає сам сервер обміну'), 'served page sentence');
    // DEVICE-EXCHANGE 1.34 item HQ: certificate-not-named, no-other-device, and updated step 13 invitation text.
    assertEqual(accountMessage('certificate-not-named', 'en').what, 'This is not the server the connection was made for.', 'certificate-not-named en');
    assertEqual(accountMessage('certificate-not-named', 'ru').what, 'Это не тот сервер, для которого сделано это подключение.', 'certificate-not-named ru');
    assertEqual(accountMessage('certificate-not-named', 'uk').what, 'Це не той сервер, для якого створено це підключення.', 'certificate-not-named uk');
    assertEqual(accountMessage('certificate-not-named', 'en').steps.length, 1, 'certificate-not-named step');
    assertEqual(accountMessage('certificate-not-named', 'en').advice, 'Check the invitation or ask for a new one: this one may be wrong, already used or withdrawn.', 'step 13 invitation en');
    assertEqual(accountMessage('certificate-not-named', 'ru').advice, 'Проверьте приглашение или попросите новое: это может быть неверным, уже использованным или отозванным.', 'step 13 invitation ru');
    assertEqual(accountMessage('certificate-not-named', 'uk').advice, 'Перевірте запрошення або попросіть нове: це може бути неправильним, уже використаним або відкликаним.', 'step 13 invitation uk');
    assertEqual(accountMessage('no-other-device', 'en').what, 'You have no other device in this account yet. Sign in to it on another device first.', 'no-other-device en');
    assertEqual(accountMessage('no-other-device', 'ru').what, 'В этом аккаунте пока нет других ваших устройств. Сначала войдите в него на другом устройстве.', 'no-other-device ru');
    assertEqual(accountMessage('no-other-device', 'uk').what, 'У цьому акаунті ще немає інших ваших пристроїв. Спочатку увійдіть у нього на іншому пристрої.', 'no-other-device uk');
    assertEqual(accountMessage('no-other-device', 'en').steps.length, 0, 'no-other-device has no step');
  });

  await check('connection diagnosis: a failure with no wire reason walks the applicable steps of item CY; 1015 is tls-failed', async () => {
    const own = accountMessage('unreachable', 'en', '192.168.1.5:22022');
    assertEqual(own.steps.length, 13, 'own network: every step but the two of the internet');
    assertEqual(own.steps[0], own.advice, 'the walk starts at the row step');
    assert(own.steps[1].startsWith('Check the address'), 'address-lan follows on the own network');
    const outside = accountMessage('unreachable', 'ru', 'exchange.example.org:443');
    assertEqual(outside.steps.length, 12, 'from outside: every step but the three of the own network');
    assert(outside.steps.some((text) => text.startsWith('В настройках роутера пробросьте')), 'port-forward from outside');
    assert(outside.steps.some((text) => text.startsWith('Если вы этого не ждали')), 'the walk reaches the certificate step');
    assertEqual(accountMessage('tls-failed', 'uk', 'exchange.example.org:443').steps.length, 7, 'tls-failed walks from device-clock');
    assertEqual(accountMessage('unanswered', 'en', '192.168.1.5:22022').steps.length, 1, 'unanswered starts at the last step');
    assertEqual(accountMessage('bad-credentials', 'en', '192.168.1.5:22022').steps.length, 1, 'a wire reason offers its one step');
    assertEqual(accountMessage('login-taken', 'en').steps.length, 0, 'a row with its own advice offers none');
    for (const [code, kind] of [[1015, 'tls-failed'], [1006, 'unreachable']]) {
      const failing = class {
        constructor() {
          this.readyState = 0;
          this.listeners = {};
          setTimeout(() => {
            this.readyState = 3;
            for (const handler of this.listeners.close ?? []) handler({ code });
          }, 0);
        }

        addEventListener(type, handler) {
          (this.listeners[type] ??= []).push(handler);
        }
      };
      const outcome = await createAccountStream({ url: 'wss://example.org/x', Socket: failing }).open(helloEnvelope({ deviceToken: 't', deviceId: 'd' }));
      assertEqual(outcome.kind, kind, `close ${code} before opening`);
    }
  });

  await check('no password, token or invitation reached the log', () => {
    const lines = log.recent().lines.join('\n');
    for (const secret of ['Passw0rdTest', 'Vector-new-pw-2', 'Wrongpass1', 'Shared-vector-pw-1', 'TOKEN-', 'a3gPp-pvQPdQN7qwDDVbyQ', 'QJJ9023F', 'qjj9023f']) {
      assert(!lines.includes(secret), `the log holds ${secret}`);
    }
    assert(lines.includes('account stream'), 'the account lines were written');
  });
}
