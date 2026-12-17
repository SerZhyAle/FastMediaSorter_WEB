import {
  commandRequestEnvelope,
  commandResultEnvelope,
  createAccountStream,
  enrollEnvelope,
  listEnvelope,
} from '../web/data/account-stream.js';
import { decodeFrame, encodeFrame } from '../web/data/exchange-frame.js';
import { toBase64Url } from '../web/data/e2e/bytes.js';
import { boxContext, commandMaxPayloadBytes, OpenFailure, openBox, sealBox } from '../web/data/e2e/sealed-box.js';
import { createDirectoryModel, createDirectorySession } from '../web/app/directory.js';
import { accountMessage, commandMessage, commandMessageIds } from '../web/app/account-messages.js';
import {
  commandTimeoutMs,
  createRemoteControlSession,
  effectivePowerWaitSeconds,
  needsControllerConfirmation,
} from '../web/app/remote-control-session.js';
import { fakeSocketClass } from './account-replay.js';

export const replayChecks = 16;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  assert(actual === expected, `${message} (got ${actual}, expected ${expected})`);
}

async function assertRejects(promise, message) {
  try {
    await promise;
  } catch {
    return;
  }
  throw new Error(message);
}

async function makeDevice(deviceId) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return {
    deviceId,
    self: { deviceId, privateKey: pair.privateKey, publicKey },
    kem: toBase64Url(publicKey),
    e2eKey: { v: 1, kem: toBase64Url(publicKey) },
  };
}

function makeFakeControl({
  selfDevice,
  features = ['sealed', 'command'],
  accountKind = 'member',
  posted = [],
}) {
  return {
    request: async () => null,
    post(message) {
      posted.push(message);
      return true;
    },
    self() {
      return selfDevice.self;
    },
    welcome() {
      return { account: 'owner', accountKind, features, keepaliveSeconds: 120, publicEndpoint: '', serverVersion: '1.0' };
    },
    accountKind() {
      return accountKind;
    },
  };
}

function makeDirectoryFor(selfDevice, deviceRecords) {
  const model = createDirectoryModel({ selfId: selfDevice.deviceId, selfKey: selfDevice.self.publicKey });
  model.applyDirectory({ revision: 1, devices: deviceRecords, resources: [], broadcasts: [] });
  return {
    state: { devices: model.devices() },
    trusts: (id, key) => model.trusts(id, key),
    recipientOf: (id) => model.recipientOf(id),
    deviceMeta: (id) => model.deviceMeta(id),
    model,
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function waitPosted(posted, count) {
  for (let i = 0; i < 100; i += 1) {
    if (posted.length >= count) return posted[count - 1];
    await tick();
  }
  throw new Error(`timed out waiting for posted frame #${count}`);
}

export async function runReplay(check) {
  await check('sealed-box: command:<requestId> and command-result:<requestId> round-trip and enforce limits', async () => {
    const controller = await makeDevice('ctrl-1');
    const target = await makeDevice('tgt-1');
    const third = await makeDevice('other-1');
    const trustsCtrl = (from, key) => from === controller.deviceId && toBase64Url(key) === controller.kem;
    const trustsTarget = (from, key) => from === target.deviceId && toBase64Url(key) === target.kem;

    const reqPayload = { v: 1, verb: 'status', args: {}, issuedAt: '2026-12-01T10:00:00Z', ttlSeconds: 120 };
    const { box: reqBox } = await sealBox({
      payload: reqPayload,
      context: boxContext.command('req-1'),
      sender: controller.self,
      recipients: [{ deviceId: target.deviceId, publicKey: target.self.publicKey }],
    });
    const openedReq = await openBox({ box: reqBox, context: boxContext.command('req-1'), self: target.self, trusts: trustsCtrl });
    assert(openedReq.ok && openedReq.payload.verb === 'status', 'request box opened');

    const movedReqId = await openBox({ box: reqBox, context: boxContext.command('req-2'), self: target.self, trusts: trustsCtrl });
    assert(!movedReqId.ok && movedReqId.reason === OpenFailure.BAD_TAG, 'moved requestId refused');

    const movedKind = await openBox({ box: reqBox, context: boxContext.commandResult('req-1'), self: target.self, trusts: trustsCtrl });
    assert(!movedKind.ok && movedKind.reason === OpenFailure.BAD_TAG, 'moved context refused');

    const ansPayload = { v: 1, status: 'done', exit: 0, data: { ready: true }, truncated: false };
    const { box: ansBox } = await sealBox({
      payload: ansPayload,
      context: boxContext.commandResult('req-1'),
      sender: target.self,
      recipients: [{ deviceId: controller.deviceId, publicKey: controller.self.publicKey }],
    });
    const openedAns = await openBox({ box: ansBox, context: boxContext.commandResult('req-1'), self: controller.self, trusts: trustsTarget });
    assert(openedAns.ok && openedAns.payload.data.ready === true, 'answer box opened');

    await assertRejects(
      sealBox({
        payload: reqPayload,
        context: boxContext.command('req-multi'),
        sender: controller.self,
        recipients: [
          { deviceId: target.deviceId, publicKey: target.self.publicKey },
          { deviceId: third.deviceId, publicKey: third.self.publicKey },
        ],
      }),
      'command box with 2 recipients refused',
    );

    await assertRejects(
      sealBox({
        payload: { v: 1, blob: 'a'.repeat(commandMaxPayloadBytes) },
        context: boxContext.command('req-big'),
        sender: controller.self,
        recipients: [{ deviceId: target.deviceId, publicKey: target.self.publicKey }],
      }),
      'command payload > 65536 bytes refused',
    );
  });

  await check('account-stream: command-request and command-result frames encode/decode and coexist with item EF', async () => {
    const sockets = [];
    const pushes = [];
    const stream = createAccountStream({
      url: 'wss://example.test/v2/ws',
      Socket: fakeSocketClass(sockets),
      onMessage: (msg) => pushes.push(msg),
    });
    const openPromise = stream.open(enrollEnvelope({ login: 'owner', password: 'pw', deviceId: 'c1', deviceName: 'ctrl', product: 'fms-web', productVersion: '1', platform: 'web', roles: [], capabilities: ['e2e-v1'], keepaliveSeconds: 120, e2eKey: { v: 1, kem: 'k' } }));
    const sock = sockets[0];
    sock.open();
    sock.deliver(encodeFrame({ schemaVersion: 2, type: 'enrolled', deviceToken: 'tok', account: 'owner', accountKind: 'member', keepaliveSeconds: 120, features: ['sealed', 'command'] }, 262144));
    const opened = await openPromise;
    assertEqual(opened.kind, 'enrolled', 'enrolled');

    const reqFrame = commandRequestEnvelope({ toDeviceId: 't1', requestId: 'r-1', box: { v: 1 } });
    const resFrame = commandResultEnvelope({ toDeviceId: 'c1', requestId: 'r-1', box: { v: 1 } });
    assertEqual(JSON.stringify(decodeFrame(encodeFrame(reqFrame, 262144))), JSON.stringify(reqFrame), 'command-request roundtrip');
    assertEqual(JSON.stringify(decodeFrame(encodeFrame(resFrame, 262144))), JSON.stringify(resFrame), 'command-result roundtrip');

    const listPromise = stream.request(listEnvelope(), 'directory');
    assert(stream.post(reqFrame), 'command-request posted while list is pending');
    sock.deliver(encodeFrame({ schemaVersion: 2, type: 'command-result', fromDeviceId: 't1', requestId: 'r-1', reason: 'unavailable' }, 262144));
    await tick();
    assertEqual(pushes.length, 1, 'command-result delivered via onMessage while list awaits');
    assertEqual(pushes[0].requestId, 'r-1', 'requestId preserved');

    sock.deliver(encodeFrame({ schemaVersion: 2, type: 'directory', revision: 1, devices: [], resources: [], broadcasts: [] }, 262144));
    const listRes = await listPromise;
    assertEqual(listRes.kind, 'answer', 'pending list still resolved cleanly');
    stream.close();
  });

  await check('directory: exposes commandCapable, recipientOf, deviceMeta and enforces key/e2e state', async () => {
    const self = await makeDevice('self');
    const target = await makeDevice('tgt');
    const noCmd = await makeDevice('nocmd');
    const noKey = await makeDevice('nokey');
    const changed = await makeDevice('chg');

    const model = createDirectoryModel({ selfId: self.deviceId, selfKey: self.self.publicKey });
    model.applyDirectory({
      revision: 1,
      devices: [
        { deviceId: self.deviceId, deviceName: 'Web', product: 'fms-web', presence: 'online', capabilities: ['e2e-v1'], e2eKey: self.e2eKey },
        { deviceId: target.deviceId, deviceName: 'Win', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'command-v1'], e2eKey: target.e2eKey },
        { deviceId: noCmd.deviceId, deviceName: 'Watch', product: 'fms-wear', presence: 'online', capabilities: ['e2e-v1'], e2eKey: noCmd.e2eKey },
        { deviceId: noKey.deviceId, deviceName: 'Legacy', product: 'fms-windows', presence: 'online', capabilities: ['command-v1'] },
        { deviceId: changed.deviceId, deviceName: 'Phone', product: 'fms-android', presence: 'online', capabilities: ['e2e-v1', 'command-v1'], e2eKey: changed.e2eKey },
      ],
    });
    const replaced = await makeDevice('chg-new');
    model.applyChanged({
      revision: 2,
      upserts: { devices: [{ deviceId: changed.deviceId, deviceName: 'Phone', product: 'fms-android', presence: 'online', capabilities: ['e2e-v1', 'command-v1'], e2eKey: replaced.e2eKey }] },
    });

    const list = model.devices();
    assertEqual(list.find((d) => d.deviceId === target.deviceId).commandCapable, true, 'target commandCapable');
    assertEqual(list.find((d) => d.deviceId === noCmd.deviceId).commandCapable, false, 'watch not commandCapable');
    assert(model.recipientOf(target.deviceId) !== null, 'trusted recipient returned');
    assertEqual(model.recipientOf(noKey.deviceId), null, 'e2e-missing has no recipient');
    assertEqual(model.recipientOf(changed.deviceId), null, 'key-changed has no recipient');
    assertEqual(model.deviceMeta(changed.deviceId).state, 'key-changed', 'deviceMeta reports key-changed');
  });

  await check('account-messages: commandMessage matches DEVICE-EXCHANGE item GE in EN/RU/UK and falls back safely', () => {
    assertEqual(commandMessageIds.length, 6, 'six item GE command rows');
    for (const lang of ['en', 'ru', 'uk']) {
      for (const id of commandMessageIds) {
        const msg = commandMessage(id, lang);
        assert(msg.what.length > 0, `${lang}.${id} non-empty`);
        assertEqual(msg.code, id, `${lang}.${id} code`);
      }
    }
    const unavailEn = commandMessage('unavailable', 'en');
    assert(unavailEn.what.includes('running and online'), 'item GE unavailable text');
    assert(unavailEn.advice.length > 0, 'unavailable includes pc-asleep advice');

    const guestMsg = commandMessage('not-permitted', 'en', { source: 'server', status: 'refused' });
    assertEqual(guestMsg.what, accountMessage('not-permitted', 'en').what, 'server clear not-permitted uses guest row');

    const targetPerm = commandMessage('not-permitted', 'uk', { source: 'target' });
    assert(targetPerm.what.includes('налаштуваннях тієї програми'), 'target not-permitted UK verbatim');

    const unknown = commandMessage('unknown-verb', 'en', { source: 'target', status: 'refused' });
    assertEqual(unknown.what, accountMessage('refused', 'en').what, 'unknown APP-COMMANDS token uses generic 7.10 refusal');
    assertEqual(unknown.status, 'refused', 'carries answer status');
  });

  await check('remote-control-session: feature gating refuses when command or sealed is missing or account is guest', async () => {
    const ctrl = await makeDevice('ctrl');
    const tgt = await makeDevice('tgt');
    const dir = makeDirectoryFor(ctrl, [
      { deviceId: tgt.deviceId, deviceName: 'Target', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'command-v1'], e2eKey: tgt.e2eKey },
    ]);

    const postedNoCmd = [];
    const noCmdSession = createRemoteControlSession({
      account: makeFakeControl({ selfDevice: ctrl, features: ['sealed'], posted: postedNoCmd }),
      directory: dir,
    });
    noCmdSession.online();
    assertEqual(noCmdSession.state.supported, false, 'unsupported without command feature');
    const r1 = await noCmdSession.sendCommand(tgt.deviceId, 'status');
    assertEqual(r1.reason, 'unsupported', 'refused unsupported');
    assertEqual(postedNoCmd.length, 0, 'no frame sent when unsupported');

    const postedGuest = [];
    const guestSession = createRemoteControlSession({
      account: makeFakeControl({ selfDevice: ctrl, features: ['sealed', 'command'], accountKind: 'guest', posted: postedGuest }),
      directory: dir,
    });
    guestSession.online();
    assertEqual(guestSession.state.supported, false, 'guest unsupported');
    const r2 = await guestSession.sendCommand(tgt.deviceId, 'status');
    assertEqual(r2.reason, 'not-permitted', 'guest refused not-permitted');
    assertEqual(postedGuest.length, 0, 'guest sends no frame');
  });

  await check('remote-control-session: refuses e2e-missing, key-changed, non-command-v1 and unknown devices before sending', async () => {
    const ctrl = await makeDevice('ctrl');
    const noKey = await makeDevice('nokey');
    const noCmd = await makeDevice('nocmd');
    const chg1 = await makeDevice('chg');
    const chg2 = await makeDevice('chg2');

    const model = createDirectoryModel({ selfId: ctrl.deviceId, selfKey: ctrl.self.publicKey });
    model.applyDirectory({
      revision: 1,
      devices: [
        { deviceId: noKey.deviceId, deviceName: 'NoKey', product: 'fms-windows', presence: 'online', capabilities: ['command-v1'] },
        { deviceId: noCmd.deviceId, deviceName: 'NoCmd', product: 'fms-wear', presence: 'online', capabilities: ['e2e-v1'], e2eKey: noCmd.e2eKey },
        { deviceId: chg1.deviceId, deviceName: 'Chg', product: 'fms-android', presence: 'online', capabilities: ['e2e-v1', 'command-v1'], e2eKey: chg1.e2eKey },
      ],
    });
    model.applyChanged({
      revision: 2,
      upserts: { devices: [{ deviceId: chg1.deviceId, deviceName: 'Chg', product: 'fms-android', presence: 'online', capabilities: ['e2e-v1', 'command-v1'], e2eKey: chg2.e2eKey }] },
    });

    const posted = [];
    const session = createRemoteControlSession({
      account: makeFakeControl({ selfDevice: ctrl, posted }),
      directory: {
        state: { devices: model.devices() },
        trusts: (id, key) => model.trusts(id, key),
        recipientOf: (id) => model.recipientOf(id),
        deviceMeta: (id) => model.deviceMeta(id),
      },
    });
    session.online();

    assertEqual((await session.sendCommand(noKey.deviceId, 'status')).reason, 'e2e-missing', 'e2e-missing');
    assertEqual((await session.sendCommand(chg1.deviceId, 'status')).reason, 'key-changed', 'key-changed');
    assertEqual((await session.sendCommand(noCmd.deviceId, 'status')).reason, 'unsupported', 'missing command-v1');
    assertEqual((await session.sendCommand('missing-id', 'status')).reason, 'unavailable', 'unknown device');
    assertEqual(posted.length, 0, 'zero frames sent on pre-send guards');
  });

  await check('remote-control-session: handles server clear refusals and records C3 history', async () => {
    const ctrl = await makeDevice('ctrl');
    const tgt = await makeDevice('tgt');
    const dir = makeDirectoryFor(ctrl, [
      { deviceId: tgt.deviceId, deviceName: 'Target', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'command-v1'], e2eKey: tgt.e2eKey },
    ]);
    const posted = [];
    const session = createRemoteControlSession({
      account: makeFakeControl({ selfDevice: ctrl, posted }),
      directory: dir,
      now: () => 1700000000000,
    });
    session.online();

    for (const reason of ['not-permitted', 'unavailable', 'unsupported']) {
      const expected = posted.length + 1;
      const p = session.sendCommand(tgt.deviceId, 'status');
      const sent = await waitPosted(posted, expected);
      await session.message({ schemaVersion: 2, type: 'command-result', fromDeviceId: tgt.deviceId, requestId: sent.requestId, reason });
      const res = await p;
      assertEqual(res.ok, false, `clear ${reason} not ok`);
      assertEqual(res.source, 'server', `clear ${reason} source`);
      assertEqual(res.reason, reason, `clear ${reason} reason`);
    }
    assertEqual(session.state.history.length, 3, 'all 3 requests recorded in C3');
  });

  await check('remote-control-session: opens sealed answers, enforces outcomes, and omits raw answer.message', async () => {
    const ctrl = await makeDevice('ctrl');
    const tgt = await makeDevice('tgt');
    const dir = makeDirectoryFor(ctrl, [
      { deviceId: tgt.deviceId, deviceName: 'Target', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'command-v1'], e2eKey: tgt.e2eKey },
    ]);
    const posted = [];
    const session = createRemoteControlSession({
      account: makeFakeControl({ selfDevice: ctrl, posted }),
      directory: dir,
    });
    session.online();

    const cases = [
      { payload: { v: 1, status: 'done', exit: 0, message: 'SECRET RAW TEXT', data: { ok: true }, truncated: false }, expectOk: true, expectOutcome: 'done' },
      { payload: { v: 1, status: 'accepted', exit: 0, message: 'queued', truncated: false }, expectOk: true, expectOutcome: 'accepted' },
      { payload: { v: 1, status: 'refused', exit: 12, reason: 'not-permitted', message: 'internal', truncated: false }, expectOk: false, expectOutcome: 'not-permitted' },
      { payload: { v: 1, status: 'refused', exit: 16, reason: 'declined', message: 'internal', truncated: false }, expectOk: false, expectOutcome: 'declined' },
      { payload: { v: 1, status: 'refused', exit: 2, reason: 'expired', message: 'internal', truncated: false }, expectOk: false, expectOutcome: 'expired' },
      { payload: { v: 1, status: 'refused', exit: 10, reason: 'unknown-verb', message: 'internal', truncated: false }, expectOk: false, expectOutcome: 'unknown-verb' },
      { payload: { v: 1, status: 'refused', exit: 10, reason: 'bad-argument', message: 'internal', truncated: false }, expectOk: false, expectOutcome: 'bad-argument' },
      { payload: { v: 1, status: 'refused', exit: 16, reason: 'power-cancelled', message: 'cancelled', truncated: false }, expectOk: false, expectOutcome: 'power-cancelled' },
    ];

    try {
      for (const c of cases) {
        const expected = posted.length + 1;
        const p = session.sendCommand(tgt.deviceId, 'ping');
        const sent = await waitPosted(posted, expected);
        const { box } = await sealBox({
          payload: c.payload,
          context: boxContext.commandResult(sent.requestId),
          sender: tgt.self,
          recipients: [{ deviceId: ctrl.deviceId, publicKey: ctrl.self.publicKey }],
        });
        await session.message({ schemaVersion: 2, type: 'command-result', fromDeviceId: tgt.deviceId, requestId: sent.requestId, box });
        const res = await p;
        assertEqual(res.ok, c.expectOk, `status ${c.payload.status}/${c.payload.reason}`);
        assert(!('message' in res), 'raw answer.message omitted from controller result');
        assertEqual(session.state.history[0].outcome, c.expectOutcome, `history outcome ${c.expectOutcome}`);
      }
    } finally {
      session.offline();
    }
  });

  await check('remote-control-session: rejects spoofed fromDeviceId vs box.from, ambiguous frames, and bad schema', async () => {
    const ctrl = await makeDevice('ctrl');
    const tgt = await makeDevice('tgt');
    const evil = await makeDevice('evil');
    const dir = makeDirectoryFor(ctrl, [
      { deviceId: tgt.deviceId, deviceName: 'Target', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'command-v1'], e2eKey: tgt.e2eKey },
      { deviceId: evil.deviceId, deviceName: 'Evil', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1'], e2eKey: evil.e2eKey },
    ]);
    const posted = [];
    const session = createRemoteControlSession({
      account: makeFakeControl({ selfDevice: ctrl, posted }),
      directory: dir,
    });
    session.online();

    try {
      const p1 = session.sendCommand(tgt.deviceId, 'status');
      const s1 = await waitPosted(posted, 1);
      const { box: spoofedBox } = await sealBox({
        payload: { v: 1, status: 'done', exit: 0 },
        context: boxContext.commandResult(s1.requestId),
        sender: evil.self,
        recipients: [{ deviceId: ctrl.deviceId, publicKey: ctrl.self.publicKey }],
      });
      await session.message({ schemaVersion: 2, type: 'command-result', fromDeviceId: tgt.deviceId, requestId: s1.requestId, box: spoofedBox });
      const r1 = await p1;
      assertEqual(r1.reason, 'sealed-failed', 'box.from mismatch yields sealed-failed');

      const p2 = session.sendCommand(tgt.deviceId, 'status');
      const s2 = await waitPosted(posted, 2);
      await session.message({ schemaVersion: 2, type: 'command-result', fromDeviceId: tgt.deviceId, requestId: s2.requestId, box: spoofedBox, reason: 'unavailable' });
      const r2 = await p2;
      assertEqual(r2.reason, 'sealed-failed', 'both box and reason rejected');

      const p3 = session.sendCommand(tgt.deviceId, 'status');
      const s3 = await waitPosted(posted, 3);
      const { box: badSchemaBox } = await sealBox({
        payload: { v: 2, status: 'done', exit: 0 },
        context: boxContext.commandResult(s3.requestId),
        sender: tgt.self,
        recipients: [{ deviceId: ctrl.deviceId, publicKey: ctrl.self.publicKey }],
      });
      await session.message({ schemaVersion: 2, type: 'command-result', fromDeviceId: tgt.deviceId, requestId: s3.requestId, box: badSchemaBox });
      const r3 = await p3;
      assertEqual(r3.reason, 'schema', 'v > 1 payload yields schema refusal');
    } finally {
      session.offline();
    }
  });

  await check('remote-control-session: timeout settles failed exit 2 and offline settles pending commands', async () => {
    const ctrl = await makeDevice('ctrl');
    const tgt = await makeDevice('tgt');
    const dir = makeDirectoryFor(ctrl, [
      { deviceId: tgt.deviceId, deviceName: 'Target', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'command-v1'], e2eKey: tgt.e2eKey },
    ]);
    const timers = [];
    const posted = [];
    const session = createRemoteControlSession({
      account: makeFakeControl({ selfDevice: ctrl, posted }),
      directory: dir,
      setTimer: (fn) => {
        timers.push(fn);
        return timers.length;
      },
      clearTimer: () => {},
    });
    session.online();

    const pTimeout = session.sendCommand(tgt.deviceId, 'status', {}, { timeoutMs: 5000 });
    await waitPosted(posted, 1);
    assertEqual(timers.length, 1, 'timer armed');
    timers[0]();
    const resTimeout = await pTimeout;
    assertEqual(resTimeout.status, 'failed', 'timeout status failed');
    assertEqual(resTimeout.exit, 2, 'timeout exit 2');
    assertEqual(resTimeout.reason, 'timeout', 'timeout reason');

    const pOffline = session.sendCommand(tgt.deviceId, 'status');
    await waitPosted(posted, 2);
    const pPowerOffline = session.sendCommand(tgt.deviceId, 'device sleep', { 'delay-seconds': 0 }, { risk: 'device-power' });
    await waitPosted(posted, 3);
    session.offline();
    const resOffline = await pOffline;
    const resPowerOffline = await pPowerOffline;
    assertEqual(resOffline.status, 'failed', 'offline settles pending as failed');
    assertEqual(resOffline.exit, 2, 'offline settles pending with exit 2');
    assertEqual(resOffline.reason, 'timeout', 'offline settles pending as timeout');
    assertEqual(resPowerOffline.status, 'failed', 'offline settles pending power verb as failed');
    assertEqual(resPowerOffline.exit, 2, 'offline settles pending power verb with exit 2');
    assertEqual(resPowerOffline.reason, 'timeout', 'offline settles pending power verb as timeout');
    assertEqual(session.state.history[0].outcome, 'timeout', 'C3 records timeout on disconnect');
  });

  await check('remote-control-session: caches commands by (deviceId, cliVersion) and invalidates when cliVersion changes', async () => {
    const ctrl = await makeDevice('ctrl');
    const tgt = await makeDevice('tgt');
    const dir = makeDirectoryFor(ctrl, [
      { deviceId: tgt.deviceId, deviceName: 'Target', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'command-v1'], e2eKey: tgt.e2eKey },
    ]);
    const posted = [];
    const session = createRemoteControlSession({
      account: makeFakeControl({ selfDevice: ctrl, posted }),
      directory: dir,
    });
    session.online();

    async function answerNext(expectedCount, data) {
      const sent = await waitPosted(posted, expectedCount);
      const { box } = await sealBox({
        payload: { v: 1, status: 'done', exit: 0, data, truncated: false },
        context: boxContext.commandResult(sent.requestId),
        sender: tgt.self,
        recipients: [{ deviceId: ctrl.deviceId, publicKey: ctrl.self.publicKey }],
      });
      await session.message({ schemaVersion: 2, type: 'command-result', fromDeviceId: tgt.deviceId, requestId: sent.requestId, box });
    }

    try {
      const pCmd1 = session.loadCommands(tgt.deviceId);
      await answerNext(1, {
        cliVersion: '1.0',
        commands: [
          { name: 'status', summary: 'State', risk: 'safe', args: [], remote: { confirm: 'grant' } },
          { name: 'local-only', summary: 'Local', risk: 'safe', args: [] },
        ],
      });
      const res1 = await pCmd1;
      assertEqual(res1.cached, false, 'first loadCommands hits wire');
      assertEqual(res1.commands.length, 1, 'filters out non-remote verbs');
      assertEqual(posted.length, 1, '1 request sent');

      const res2 = await session.loadCommands(tgt.deviceId);
      assertEqual(res2.cached, true, 'second loadCommands returns cached manifest');
      assertEqual(posted.length, 1, 'no extra frame sent on cache hit');

      const pStatus = session.queryStatus(tgt.deviceId);
      await answerNext(2, { ready: true, cliVersion: '1.1' });
      await pStatus;

      const pCmd2 = session.loadCommands(tgt.deviceId);
      await answerNext(3, {
        cliVersion: '1.1',
        commands: [
          { name: 'status', summary: 'State', risk: 'safe', args: [], remote: { confirm: 'grant' } },
          { name: 'quit', summary: 'Quit', risk: 'safe', args: [], remote: { confirm: 'grant' } },
        ],
      });
      const res3 = await pCmd2;
      assertEqual(res3.cached, false, 'cliVersion change invalidates cache');
      assertEqual(res3.commands.length, 2, 'updated manifest loaded');
    } finally {
      session.offline();
    }
  });

  await check('remote-control-session: confirmation rule, timeout calculation and newest-first C3 history', async () => {
    assertEqual(needsControllerConfirmation({ risk: 'safe' }), false, 'safe needs no controller confirm');
    assertEqual(needsControllerConfirmation({ risk: 'reads-user-data' }), false, 'reads-user-data needs no controller confirm');
    assertEqual(needsControllerConfirmation({ risk: 'writes-user-data' }), true, 'writes-user-data asks first');
    assertEqual(needsControllerConfirmation({ risk: 'leaves-machine' }), true, 'leaves-machine asks first');
    assertEqual(needsControllerConfirmation({ risk: 'device-power' }), true, 'device-power asks first');
    assertEqual(needsControllerConfirmation({ risk: 'runs-code' }), true, 'runs-code asks first');
    assertEqual(effectivePowerWaitSeconds({}), 15, 'power wait floor defaults to 15s');
    assertEqual(effectivePowerWaitSeconds({ 'delay-seconds': 0 }), 15, 'power wait 0s enforces 15s floor');
    assertEqual(effectivePowerWaitSeconds({ 'delay-seconds': 120 }), 120, 'power wait honors delay-seconds');
    assertEqual(effectivePowerWaitSeconds({ 'delay-seconds': 900 }), 600, 'power wait clamped to 600s');
    assertEqual(commandTimeoutMs({}), 90000, 'default timeout 30s + 60s');
    assertEqual(commandTimeoutMs({ timeoutMs: 700000 }), 660000, 'clamped to 600s + 60s');
    assertEqual(commandTimeoutMs({ risk: 'device-power' }, { args: { 'delay-seconds': 0 } }), 105000, 'power 0s budget 15+60+30s');
    assertEqual(commandTimeoutMs({ risk: 'device-power' }, { args: { 'delay-seconds': 600 } }), 690000, 'power 600s budget 600+60+30s');
    assertEqual(commandTimeoutMs({ name: 'device shutdown' }, { args: { 'delay-seconds': 600 } }), 690000, 'device shutdown budget 690s');
    assertEqual(commandTimeoutMs({ risk: 'safe' }, { transport: 'via-gd', ttlSeconds: 120 }), 1020000, 'Drive budget ttl+900s');
    assertEqual(commandTimeoutMs({ risk: 'device-power' }, { args: { 'delay-seconds': 600 }, transport: 'via-gd', ttlSeconds: 120 }), 1620000, 'Drive power budget ttl+900+600s');

    const ctrl = await makeDevice('ctrl');
    const tgt = await makeDevice('tgt');
    const dir = makeDirectoryFor(ctrl, [
      { deviceId: tgt.deviceId, deviceName: 'Target', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'command-v1'], e2eKey: tgt.e2eKey },
    ]);
    const posted = [];
    let t = 1000;
    const session = createRemoteControlSession({
      account: makeFakeControl({ selfDevice: ctrl, posted }),
      directory: dir,
      now: () => {
        t += 100;
        return t;
      },
    });
    session.online();

    const pFirst = session.sendCommand(tgt.deviceId, 'first');
    await waitPosted(posted, 1);
    const pSecond = session.sendCommand(tgt.deviceId, 'second');
    await waitPosted(posted, 2);
    assertEqual(session.state.history[0].verb, 'second', 'newest request is first in C3 history');
    assertEqual(session.state.history[1].verb, 'first', 'older request is second in C3 history');
    session.offline();
    await Promise.all([pFirst, pSecond]);
  });

  await check('remote-control-session: gates commands --lang on target manifest and caches by (deviceId, cliVersion, lang)', async () => {
    const ctrl = await makeDevice('ctrl-lang');
    const tgt = await makeDevice('tgt-lang');
    const dir = makeDirectoryFor(ctrl, [
      { deviceId: tgt.deviceId, deviceName: 'Target', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'command-v1'], e2eKey: tgt.e2eKey },
    ]);
    const posted = [];
    const session = createRemoteControlSession({
      account: makeFakeControl({ selfDevice: ctrl, posted }),
      directory: dir,
      readLastDevice: () => null,
      writeLastDevice: () => {},
    });
    session.online();

    async function answerWith(index, data) {
      const sent = await waitPosted(posted, index);
      const opened = await openBox({
        box: sent.box,
        context: boxContext.command(sent.requestId),
        self: tgt.self,
        trusts: (id, key) => id === ctrl.deviceId && toBase64Url(key) === ctrl.kem,
      });
      const { box } = await sealBox({
        payload: { v: 1, status: 'done', exit: 0, data, truncated: false },
        context: boxContext.commandResult(sent.requestId),
        sender: tgt.self,
        recipients: [{ deviceId: ctrl.deviceId, publicKey: ctrl.self.publicKey }],
      });
      await session.message({ schemaVersion: 2, type: 'command-result', fromDeviceId: tgt.deviceId, requestId: sent.requestId, box });
      return opened.payload;
    }

    try {
      const pNoLang = session.loadCommands(tgt.deviceId, { lang: 'uk' });
      const req1 = await answerWith(1, {
        cliVersion: '2.0',
        commands: [{ name: 'commands', args: [], remote: { confirm: 'grant' } }],
      });
      const resNoLang = await pNoLang;
      assertEqual(req1.verb, 'commands', 'first call queries commands');
      assertEqual(Object.keys(req1.args).length, 0, 'no --lang sent before probing');
      assertEqual(posted.length, 1, 'does not send --lang when target omits lang arg');
      assertEqual(resNoLang.cached, false, 'uncached first load');

      const resNoLangHit = await session.loadCommands(tgt.deviceId, { lang: 'ru' });
      assertEqual(resNoLangHit.cached, true, 'cached when target lacks lang arg');
      assertEqual(posted.length, 1, 'no extra frame when target lacks lang arg');

      const pWithLang = session.loadCommands(tgt.deviceId, { force: true, lang: 'uk' });
      await answerWith(2, {
        cliVersion: '2.0',
        commands: [{ name: 'commands', args: [{ name: 'lang', kind: 'string' }], remote: { confirm: 'grant' } }],
      });
      const reqLangUk = await answerWith(3, {
        cliVersion: '2.0',
        commands: [
          { name: 'commands', args: [{ name: 'lang', kind: 'string' }], remote: { confirm: 'grant' } },
          { name: 'custom', summary: 'UK summary', risk: 'safe', args: [], remote: { confirm: 'grant', title: 'UK title' } },
        ],
      });
      const resUk = await pWithLang;
      assertEqual(reqLangUk.args.lang, 'uk', 'sends commands --lang uk once lang arg is seen');
      assertEqual(resUk.lang, 'uk', 'records cached language uk');

      const resUkHit = await session.loadCommands(tgt.deviceId, { lang: 'uk' });
      assertEqual(resUkHit.cached, true, 'cache hits for same (deviceId, cliVersion, lang)');
      assertEqual(posted.length, 3, 'no extra wire call on uk cache hit');

      const pRu = session.loadCommands(tgt.deviceId, { lang: 'ru' });
      const reqLangRu = await answerWith(4, {
        cliVersion: '2.0',
        commands: [
          { name: 'commands', args: [{ name: 'lang', kind: 'string' }], remote: { confirm: 'grant' } },
          { name: 'custom', summary: 'RU summary', risk: 'safe', args: [], remote: { confirm: 'grant', title: 'RU title' } },
        ],
      });
      const resRu = await pRu;
      assertEqual(reqLangRu.args.lang, 'ru', 'language change triggers commands --lang ru');
      assertEqual(resRu.lang, 'ru', 'records cached language ru');
    } finally {
      session.offline();
    }
  });

  await check('remote-control-session: queryStateLine asks status, exchange status, device status and omits refused parts', async () => {
    const ctrl = await makeDevice('ctrl-state');
    const tgt = await makeDevice('tgt-state');
    const dir = makeDirectoryFor(ctrl, [
      { deviceId: tgt.deviceId, deviceName: 'Target', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'command-v1'], e2eKey: tgt.e2eKey },
    ]);
    const posted = [];
    const session = createRemoteControlSession({
      account: makeFakeControl({ selfDevice: ctrl, posted }),
      directory: dir,
      readLastDevice: () => null,
      writeLastDevice: () => {},
    });
    session.online();

    const pState = session.queryStateLine(tgt.deviceId);
    for (let i = 1; i <= 3; i += 1) {
      const sent = await waitPosted(posted, i);
      const opened = await openBox({
        box: sent.box,
        context: boxContext.command(sent.requestId),
        self: tgt.self,
        trusts: (id, key) => id === ctrl.deviceId && toBase64Url(key) === ctrl.kem,
      });
      const verb = opened.payload.verb;
      const payload = verb === 'status'
        ? { v: 1, status: 'done', exit: 0, data: { listening: true, cliVersion: '2.1' }, truncated: false }
        : verb === 'exchange status'
          ? { v: 1, status: 'refused', exit: 12, reason: 'not-permitted', truncated: false }
          : { v: 1, status: 'done', exit: 0, data: { battery: 80, screenOn: true, volume: 40 }, truncated: false };
      const { box } = await sealBox({
        payload,
        context: boxContext.commandResult(sent.requestId),
        sender: tgt.self,
        recipients: [{ deviceId: ctrl.deviceId, publicKey: ctrl.self.publicKey }],
      });
      await session.message({ schemaVersion: 2, type: 'command-result', fromDeviceId: tgt.deviceId, requestId: sent.requestId, box });
    }
    await pState;
    const target = session.state.targets.find((t) => t.deviceId === tgt.deviceId);
    assertEqual(target.statusData.listening, true, 'statusData populated');
    assertEqual(target.exchangeStatusData, null, 'refused exchange status omitted');
    assertEqual(target.deviceStatusData.battery, 80, 'deviceStatusData populated');
    assertEqual(target.cliVersion, '2.1', 'cliVersion updated from statusData');
    session.offline();
  });

  await check('remote-control-session: sorts unreachable targets last and restores remembered pick', () => {
    const ctrl = { deviceId: 'ctrl', self: { deviceId: 'ctrl', privateKey: null, publicKey: new Uint8Array(65) } };
    const dir = {
      state: {
        devices: [
          { deviceId: 'off-1', deviceName: 'Tablet', product: 'fms-android', presence: 'offline', commandCapable: true, state: null },
          { deviceId: 'on-1', deviceName: 'PC 1', product: 'fms-windows', presence: 'online', commandCapable: true, state: null },
          { deviceId: 'key-1', deviceName: 'Changed', product: 'cyrflip', presence: 'online', commandCapable: true, state: 'key-changed' },
          { deviceId: 'on-2', deviceName: 'PC 2', product: 'streams-windows', presence: 'online', commandCapable: true, state: null },
        ],
      },
      trusts: () => true,
      recipientOf: () => null,
      deviceMeta: () => null,
    };
    let saved = null;
    const session = createRemoteControlSession({
      account: makeFakeControl({ selfDevice: ctrl }),
      directory: dir,
      readLastDevice: () => 'on-2',
      writeLastDevice: (id) => { saved = id; },
    });
    session.online();
    assertEqual(session.state.targets.map((t) => t.deviceId).join(','), 'on-1,on-2,off-1,key-1', 'reachable targets sorted before offline/key-changed');
    assertEqual(session.pickDefaultDevice(), 'on-2', 'restores remembered reachable device');
    session.selectDevice('on-1');
    assertEqual(saved, 'on-1', 'persists selected device');
  });

  await check('remote-control-session: tracks powerCountdownActive while device-power countdown verb is in flight', async () => {
    const ctrl = await makeDevice('ctrl-pwr');
    const tgt = await makeDevice('tgt-pwr');
    const dir = makeDirectoryFor(ctrl, [
      { deviceId: tgt.deviceId, deviceName: 'Target', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'command-v1'], e2eKey: tgt.e2eKey },
    ]);
    const posted = [];
    const session = createRemoteControlSession({
      account: makeFakeControl({ selfDevice: ctrl, posted }),
      directory: dir,
      readLastDevice: () => null,
      writeLastDevice: () => {},
    });
    session.online();
    assertEqual(session.state.targets[0].powerCountdownActive, false, 'no power countdown initially');

    const pSleep = session.sendCommand(tgt.deviceId, 'device sleep', { 'delay-seconds': 0 }, { risk: 'device-power' });
    const sent = await waitPosted(posted, 1);
    assertEqual(session.state.targets[0].powerCountdownActive, true, 'powerCountdownActive true while device sleep is pending');

    const { box } = await sealBox({
      payload: { v: 1, status: 'refused', exit: 16, reason: 'power-cancelled', truncated: false },
      context: boxContext.commandResult(sent.requestId),
      sender: tgt.self,
      recipients: [{ deviceId: ctrl.deviceId, publicKey: ctrl.self.publicKey }],
    });
    await session.message({ schemaVersion: 2, type: 'command-result', fromDeviceId: tgt.deviceId, requestId: sent.requestId, box });
    await pSleep;
    assertEqual(session.state.targets[0].powerCountdownActive, false, 'powerCountdownActive clears on settle');
    session.offline();
  });
}
