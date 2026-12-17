import {
  createAccountStream,
  enrollEnvelope,
  listEnvelope,
  scheduleRequestEnvelope,
  scheduleResultEnvelope,
} from '../web/data/account-stream.js';
import { decodeFrame, encodeFrame } from '../web/data/exchange-frame.js';
import { toBase64Url } from '../web/data/e2e/bytes.js';
import { boxContext, OpenFailure, openBox, scheduleMaxPayloadBytes, sealBox } from '../web/data/e2e/sealed-box.js';
import { capabilities as accountCapabilities } from '../web/app/account-session.js';
import { createDirectoryModel } from '../web/app/directory.js';
import { accountMessage, scheduleMessage, scheduleMessageIds } from '../web/app/account-messages.js';
import {
  buildScheduleDefinition,
  checkReadOnlyPlace,
  createScheduleSession,
  normalizeRelativePath,
} from '../web/app/schedule-session.js';
import { fakeSocketClass } from './account-replay.js';

export const replayChecks = 10;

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
  features = ['sealed', 'schedule'],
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
  await check('sealed-box: schedule:<requestId> and schedule-result:<requestId> round-trip and enforce limits', async () => {
    const reqDev = await makeDevice('req-1');
    const ansDev = await makeDevice('ans-1');
    const third = await makeDevice('other-1');
    const trustsReq = (from, key) => from === reqDev.deviceId && toBase64Url(key) === reqDev.kem;
    const trustsAns = (from, key) => from === ansDev.deviceId && toBase64Url(key) === ansDev.kem;

    const reqPayload = { v: 1, verb: 'list' };
    const { box: reqBox } = await sealBox({
      payload: reqPayload,
      context: boxContext.schedule('sched-1'),
      sender: reqDev.self,
      recipients: [{ deviceId: ansDev.deviceId, publicKey: ansDev.self.publicKey }],
    });
    const openedReq = await openBox({ box: reqBox, context: boxContext.schedule('sched-1'), self: ansDev.self, trusts: trustsReq });
    assert(openedReq.ok && openedReq.payload.verb === 'list', 'request box opened');

    const movedReqId = await openBox({ box: reqBox, context: boxContext.schedule('sched-2'), self: ansDev.self, trusts: trustsReq });
    assert(!movedReqId.ok && movedReqId.reason === OpenFailure.BAD_TAG, 'moved requestId refused');

    const movedKind = await openBox({ box: reqBox, context: boxContext.scheduleResult('sched-1'), self: ansDev.self, trusts: trustsReq });
    assert(!movedKind.ok && movedKind.reason === OpenFailure.BAD_TAG, 'moved context refused');

    const ansPayload = { v: 1, outcome: 'ok', operations: [], truncated: false };
    const { box: ansBox } = await sealBox({
      payload: ansPayload,
      context: boxContext.scheduleResult('sched-1'),
      sender: ansDev.self,
      recipients: [{ deviceId: reqDev.deviceId, publicKey: reqDev.self.publicKey }],
    });
    const openedAns = await openBox({ box: ansBox, context: boxContext.scheduleResult('sched-1'), self: reqDev.self, trusts: trustsAns });
    assert(openedAns.ok && openedAns.payload.outcome === 'ok', 'answer box opened');

    await assertRejects(
      sealBox({
        payload: reqPayload,
        context: boxContext.schedule('sched-multi'),
        sender: reqDev.self,
        recipients: [
          { deviceId: ansDev.deviceId, publicKey: ansDev.self.publicKey },
          { deviceId: third.deviceId, publicKey: third.self.publicKey },
        ],
      }),
      'schedule box with 2 recipients refused',
    );

    await assertRejects(
      sealBox({
        payload: { v: 1, blob: 'a'.repeat(scheduleMaxPayloadBytes) },
        context: boxContext.schedule('sched-big'),
        sender: reqDev.self,
        recipients: [{ deviceId: ansDev.deviceId, publicKey: ansDev.self.publicKey }],
      }),
      'schedule payload > 65536 bytes refused',
    );
  });

  await check('account-stream: schedule-request and schedule-result frames encode/decode and coexist with item EF', async () => {
    const sockets = [];
    const pushes = [];
    const stream = createAccountStream({
      url: 'wss://example.test/v2/ws',
      Socket: fakeSocketClass(sockets),
      onMessage: (msg) => pushes.push(msg),
    });
    const openPromise = stream.open(enrollEnvelope({
      login: 'owner',
      password: 'pw',
      deviceId: 'r1',
      deviceName: 'web',
      product: 'fms-web',
      productVersion: '1',
      platform: 'web',
      roles: [],
      capabilities: ['e2e-v1'],
      keepaliveSeconds: 120,
      e2eKey: { v: 1, kem: 'k' },
    }));
    const sock = sockets[0];
    sock.open();
    sock.deliver(encodeFrame({
      schemaVersion: 2,
      type: 'enrolled',
      deviceToken: 'tok',
      account: 'owner',
      accountKind: 'member',
      keepaliveSeconds: 120,
      features: ['sealed', 'schedule'],
    }, 262144));
    const opened = await openPromise;
    assertEqual(opened.kind, 'enrolled', 'enrolled');

    const reqFrame = scheduleRequestEnvelope({ toDeviceId: 't1', requestId: 's-1', box: { v: 1 } });
    const resFrame = scheduleResultEnvelope({ toDeviceId: 'r1', requestId: 's-1', box: { v: 1 } });
    assertEqual(JSON.stringify(decodeFrame(encodeFrame(reqFrame, 262144))), JSON.stringify(reqFrame), 'schedule-request roundtrip');
    assertEqual(JSON.stringify(decodeFrame(encodeFrame(resFrame, 262144))), JSON.stringify(resFrame), 'schedule-result roundtrip');

    const listPromise = stream.request(listEnvelope(), 'directory');
    assert(stream.post(reqFrame), 'schedule-request posted while list is pending');
    sock.deliver(encodeFrame({ schemaVersion: 2, type: 'schedule-result', fromDeviceId: 't1', requestId: 's-1', reason: 'unavailable' }, 262144));
    await tick();
    assertEqual(pushes.length, 1, 'schedule-result delivered via onMessage while list awaits');
    assertEqual(pushes[0].requestId, 's-1', 'requestId preserved');

    sock.deliver(encodeFrame({ schemaVersion: 2, type: 'directory', revision: 1, devices: [], resources: [], broadcasts: [] }, 262144));
    const listRes = await listPromise;
    assertEqual(listRes.kind, 'answer', 'pending list resolved');
    stream.close();
  });

  await check('directory & account-session: tracks scheduleCapable while web never declares schedule-v1', async () => {
    assert(!accountCapabilities.includes('schedule-v1'), 'browser never declares schedule-v1');
    const self = await makeDevice('self');
    const target = await makeDevice('tgt');
    const noSched = await makeDevice('nosched');
    const noKey = await makeDevice('nokey');
    const changed = await makeDevice('chg');

    const model = createDirectoryModel({ selfId: self.deviceId, selfKey: self.self.publicKey });
    model.applyDirectory({
      revision: 1,
      devices: [
        { deviceId: self.deviceId, deviceName: 'Web', product: 'fms-web', presence: 'online', capabilities: ['e2e-v1'], e2eKey: self.e2eKey },
        { deviceId: target.deviceId, deviceName: 'Win', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'schedule-v1'], e2eKey: target.e2eKey },
        { deviceId: noSched.deviceId, deviceName: 'Phone', product: 'fms-android', presence: 'online', capabilities: ['e2e-v1'], e2eKey: noSched.e2eKey },
        { deviceId: noKey.deviceId, deviceName: 'Legacy', product: 'fms-windows', presence: 'online', capabilities: ['schedule-v1'] },
        { deviceId: changed.deviceId, deviceName: 'PC2', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'schedule-v1'], e2eKey: changed.e2eKey },
      ],
    });
    const replaced = await makeDevice('chg-new');
    model.applyChanged({
      revision: 2,
      upserts: { devices: [{ deviceId: changed.deviceId, deviceName: 'PC2', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'schedule-v1'], e2eKey: replaced.e2eKey }] },
    });

    const list = model.devices();
    assertEqual(list.find((d) => d.deviceId === target.deviceId).scheduleCapable, true, 'target scheduleCapable');
    assertEqual(list.find((d) => d.deviceId === noSched.deviceId).scheduleCapable, false, 'device without capability false');
    assertEqual(model.deviceMeta(noKey.deviceId).state, 'e2e-missing', 'e2e-missing state');
    assertEqual(model.deviceMeta(changed.deviceId).state, 'key-changed', 'key-changed state');
  });

  await check('account-messages: scheduleMessage matches DEVICE-EXCHANGE item FU in EN/RU/UK and handles guest/unknown', () => {
    assertEqual(scheduleMessageIds.length, 8, 'eight item FU schedule rows');
    for (const lang of ['en', 'ru', 'uk']) {
      for (const id of scheduleMessageIds) {
        const msg = scheduleMessage(id, lang);
        assert(msg.what.length > 0, `${lang}.${id} non-empty`);
        assertEqual(msg.code, id, `${lang}.${id} code`);
      }
    }
    const unavailEn = scheduleMessage('unavailable', 'en');
    assert(unavailEn.what.includes('only while it is online'), 'item FU unavailable EN');
    assert(unavailEn.advice.length > 0, 'unavailable includes pc-asleep advice');

    const guestMsg = scheduleMessage('not-permitted', 'en', { source: 'server' });
    assertEqual(guestMsg.what, accountMessage('not-permitted', 'en').what, 'server clear not-permitted uses guest row');

    const targetPermRu = scheduleMessage('not-permitted', 'ru', { source: 'target' });
    assert(targetPermRu.what.includes('не принимает расписания'), 'target not-permitted RU verbatim');

    const pinUk = scheduleMessage('pin-required', 'uk', { source: 'target', member: 'definition.source' });
    assert(pinUk.what.includes('PIN-кодом, якого немає в іншого пристрою'), 'pin-required UK verbatim');
    assertEqual(pinUk.member, 'definition.source', 'member retained for field highlight');

    const unknown = scheduleMessage('future-reason', 'en', { source: 'target' });
    assertEqual(unknown.what, accountMessage('refused', 'en').what, 'unknown reason falls back to 7.10 refusal');
  });

  await check('schedule-session: feature gating refuses when schedule or sealed is missing or account is guest', async () => {
    const req = await makeDevice('req');
    const tgt = await makeDevice('tgt');
    const dir = makeDirectoryFor(req, [
      { deviceId: tgt.deviceId, deviceName: 'Win', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'schedule-v1'], e2eKey: tgt.e2eKey },
    ]);

    const postedNoFeat = [];
    const noSched = createScheduleSession({
      account: makeFakeControl({ selfDevice: req, features: ['sealed'], posted: postedNoFeat }),
      directory: dir,
    });
    noSched.online();
    assertEqual(noSched.state.supported, false, 'unsupported without schedule feature');
    const r1 = await noSched.loadSchedules(tgt.deviceId);
    assertEqual(r1.reason, 'unsupported', 'refused unsupported');
    assertEqual(postedNoFeat.length, 0, 'zero frames sent when unsupported');

    const postedNoSealed = [];
    const noSealed = createScheduleSession({
      account: makeFakeControl({ selfDevice: req, features: ['schedule'], posted: postedNoSealed }),
      directory: dir,
    });
    noSealed.online();
    assertEqual(noSealed.state.supported, false, 'unsupported without sealed feature');
    assertEqual((await noSealed.loadPlaces(tgt.deviceId)).reason, 'unsupported', 'refused without sealed');
    assertEqual(postedNoSealed.length, 0, 'zero frames sent without sealed');

    const postedGuest = [];
    const guest = createScheduleSession({
      account: makeFakeControl({ selfDevice: req, features: ['sealed', 'schedule'], accountKind: 'guest', posted: postedGuest }),
      directory: dir,
    });
    guest.online();
    assertEqual(guest.state.supported, false, 'guest unsupported');
    assertEqual((await guest.loadSchedules(tgt.deviceId)).reason, 'not-permitted', 'guest refused not-permitted');
    assertEqual(postedGuest.length, 0, 'zero frames sent for guest');
  });

  await check('schedule-session: refuses e2e-missing, key-changed, non-schedule-v1 and unknown devices before sending', async () => {
    const req = await makeDevice('req');
    const noKey = await makeDevice('nokey');
    const noCap = await makeDevice('nocap');
    const chg1 = await makeDevice('chg');
    const chg2 = await makeDevice('chg2');

    const model = createDirectoryModel({ selfId: req.deviceId, selfKey: req.self.publicKey });
    model.applyDirectory({
      revision: 1,
      devices: [
        { deviceId: noKey.deviceId, deviceName: 'NoKey', product: 'fms-windows', presence: 'online', capabilities: ['schedule-v1'] },
        { deviceId: noCap.deviceId, deviceName: 'NoCap', product: 'fms-wear', presence: 'online', capabilities: ['e2e-v1'], e2eKey: noCap.e2eKey },
        { deviceId: chg1.deviceId, deviceName: 'Chg', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'schedule-v1'], e2eKey: chg1.e2eKey },
      ],
    });
    model.applyChanged({
      revision: 2,
      upserts: { devices: [{ deviceId: chg1.deviceId, deviceName: 'Chg', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'schedule-v1'], e2eKey: chg2.e2eKey }] },
    });

    const posted = [];
    const session = createScheduleSession({
      account: makeFakeControl({ selfDevice: req, posted }),
      directory: {
        state: { devices: model.devices() },
        trusts: (id, key) => model.trusts(id, key),
        recipientOf: (id) => model.recipientOf(id),
        deviceMeta: (id) => model.deviceMeta(id),
      },
    });
    session.online();

    assertEqual((await session.loadPlaces(noKey.deviceId)).reason, 'e2e-missing', 'e2e-missing');
    assertEqual((await session.loadPlaces(chg1.deviceId)).reason, 'key-changed', 'key-changed');
    assertEqual((await session.loadPlaces(noCap.deviceId)).reason, 'unsupported', 'missing schedule-v1');
    assertEqual((await session.loadPlaces('missing-id')).reason, 'unavailable', 'unknown device');
    assertEqual(posted.length, 0, 'zero frames sent on pre-send guards');
  });

  await check('schedule-session: handles server clear refusals, spoofed box.from, ambiguous frames, and bad schema', async () => {
    const req = await makeDevice('req');
    const tgt = await makeDevice('tgt');
    const evil = await makeDevice('evil');
    const dir = makeDirectoryFor(req, [
      { deviceId: tgt.deviceId, deviceName: 'Win', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'schedule-v1'], e2eKey: tgt.e2eKey },
      { deviceId: evil.deviceId, deviceName: 'Evil', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1'], e2eKey: evil.e2eKey },
    ]);
    const posted = [];
    const session = createScheduleSession({
      account: makeFakeControl({ selfDevice: req, posted }),
      directory: dir,
    });
    session.online();

    for (const reason of ['not-permitted', 'unavailable', 'unsupported']) {
      const expected = posted.length + 1;
      const p = session.loadSchedules(tgt.deviceId);
      const sent = await waitPosted(posted, expected);
      await session.message({ schemaVersion: 2, type: 'schedule-result', fromDeviceId: tgt.deviceId, requestId: sent.requestId, reason });
      const res = await p;
      assertEqual(res.ok, false, `clear ${reason} failed`);
      assertEqual(res.source, 'server', `clear ${reason} source`);
      assertEqual(res.reason, reason, `clear ${reason} reason`);
    }

    const p1 = session.loadSchedules(tgt.deviceId);
    const s1 = await waitPosted(posted, 4);
    const { box: spoofedBox } = await sealBox({
      payload: { v: 1, outcome: 'ok', operations: [], truncated: false },
      context: boxContext.scheduleResult(s1.requestId),
      sender: evil.self,
      recipients: [{ deviceId: req.deviceId, publicKey: req.self.publicKey }],
    });
    await session.message({ schemaVersion: 2, type: 'schedule-result', fromDeviceId: tgt.deviceId, requestId: s1.requestId, box: spoofedBox });
    assertEqual((await p1).reason, 'sealed-failed', 'spoofed box.from yields sealed-failed');

    const p2 = session.loadSchedules(tgt.deviceId);
    const s2 = await waitPosted(posted, 5);
    await session.message({ schemaVersion: 2, type: 'schedule-result', fromDeviceId: tgt.deviceId, requestId: s2.requestId, box: spoofedBox, reason: 'unavailable' });
    assertEqual((await p2).reason, 'sealed-failed', 'ambiguous box + reason yields sealed-failed');

    const p3 = session.loadSchedules(tgt.deviceId);
    const s3 = await waitPosted(posted, 6);
    const { box: badSchemaBox } = await sealBox({
      payload: { v: 2, outcome: 'ok' },
      context: boxContext.scheduleResult(s3.requestId),
      sender: tgt.self,
      recipients: [{ deviceId: req.deviceId, publicKey: req.self.publicKey }],
    });
    await session.message({ schemaVersion: 2, type: 'schedule-result', fromDeviceId: tgt.deviceId, requestId: s3.requestId, box: badSchemaBox });
    assertEqual((await p3).reason, 'invalid-payload', 'v != 1 payload rejected');
  });

  await check('schedule-session: executes all six verbs (places, list, save, delete, run, history) over sealed frames', async () => {
    const req = await makeDevice('req');
    const tgt = await makeDevice('tgt');
    const dir = makeDirectoryFor(req, [
      { deviceId: tgt.deviceId, deviceName: 'Office PC', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'schedule-v1'], e2eKey: tgt.e2eKey },
    ]);
    const posted = [];
    const session = createScheduleSession({
      account: makeFakeControl({ selfDevice: req, posted }),
      directory: dir,
    });
    session.online();

    async function replyNext(index, responsePayload) {
      const frame = await waitPosted(posted, index + 1);
      const opened = await openBox({
        box: frame.box,
        context: boxContext.schedule(frame.requestId),
        self: tgt.self,
        trusts: (id, key) => id === req.deviceId && toBase64Url(key) === req.kem,
      });
      assert(opened.ok, 'target opened request box');
      const { box } = await sealBox({
        payload: { v: 1, ...responsePayload },
        context: boxContext.scheduleResult(frame.requestId),
        sender: tgt.self,
        recipients: [{ deviceId: req.deviceId, publicKey: req.self.publicKey }],
      });
      await session.message({ schemaVersion: 2, type: 'schedule-result', fromDeviceId: tgt.deviceId, requestId: frame.requestId, box });
      return opened.payload;
    }

    const pPlaces = session.loadPlaces(tgt.deviceId);
    const reqPlaces = await replyNext(0, {
      outcome: 'ok',
      places: [
        { deviceId: tgt.deviceId, resourceId: 'res-src', name: 'Camera', readOnly: true },
        { deviceId: tgt.deviceId, resourceId: 'res-dst', name: 'Archive', readOnly: false },
      ],
      truncated: true,
    });
    assertEqual(reqPlaces.verb, 'places', 'places verb');
    assertEqual((await pPlaces).ok, true, 'places ok');
    assertEqual(session.state.targets[0].places.length, 2, '2 places cached');
    assertEqual(session.state.targets[0].placesTruncated, true, 'places truncated kept');

    const pList = session.loadSchedules(tgt.deviceId);
    await replyNext(1, {
      outcome: 'ok',
      operations: [{
        operationId: 'op-local',
        definition: {
          name: 'Local backup',
          enabled: true,
          action: 'backup',
          source: { kind: 'local', label: 'D:\\Photos' },
          destination: { deviceId: tgt.deviceId, resourceId: 'res-dst', path: 'backups' },
          at: { hour: 3, minute: 0 },
          intervalMinutes: 60,
          keepCount: 5,
          sealed: true,
        },
        state: {
          lastRunAt: '2026-12-11T03:00:00Z',
          lastSuccessAt: '2026-12-11T03:00:05Z',
          nextRunAt: '2026-12-12T03:00:00Z',
          lastOutcome: 'ok',
          lastFileCount: 12,
          lastFailedCount: 0,
          running: false,
          halt: 'none',
        },
      }],
      truncated: false,
    });
    assertEqual((await pList).ok, true, 'list ok');
    assertEqual(session.state.targets[0].operations[0].definition.sealed, true, 'sealed read-only visible');

    const createdDef = {
      name: 'Nightly copy',
      enabled: true,
      action: 'copy',
      source: { deviceId: tgt.deviceId, resourceId: 'res-src', path: 'inbox' },
      destination: { deviceId: tgt.deviceId, resourceId: 'res-dst', path: 'sorted' },
      at: { hour: 2, minute: 30 },
      intervalMinutes: 60,
      fileTypes: ['images'],
      timeFilter: 'since-last-run',
      conflict: 'skip',
    };
    const pCreate = session.saveSchedule(tgt.deviceId, { definition: createdDef });
    const reqCreate = await replyNext(2, {
      outcome: 'ok',
      operationId: 'op-new',
      operation: { operationId: 'op-new', definition: createdDef, state: { halt: 'none', running: false, lastOutcome: 'none', lastFileCount: 0, lastFailedCount: 0 } },
    });
    assertEqual(reqCreate.verb, 'save', 'create verb');
    assertEqual(reqCreate.operationId, undefined, 'create omits operationId');
    assertEqual((await pCreate).ok, true, 'create ok');
    assertEqual(session.state.targets[0].operations.length, 2, 'new operation added');

    const pPause = session.saveSchedule(tgt.deviceId, { operationId: 'op-local', definition: { enabled: false } });
    const reqPause = await replyNext(3, {
      outcome: 'ok',
      operationId: 'op-local',
      operation: { operationId: 'op-local', definition: { ...session.state.targets[0].operations[0].definition, enabled: false }, state: { halt: 'none' } },
    });
    assertEqual(reqPause.operationId, 'op-local', 'partial save carries operationId');
    assertEqual(JSON.stringify(reqPause.definition), '{"enabled":false}', 'partial save carries only enabled');
    assertEqual((await pPause).ok, true, 'pause ok');

    const pRun = session.runSchedule(tgt.deviceId, 'op-new');
    const reqRun = await replyNext(4, { outcome: 'ok', started: false });
    assertEqual(reqRun.verb, 'run', 'run verb');
    assertEqual((await pRun).ok, true, 'run ok');
    assertEqual(session.state.targets[0].notice.key, 'scheduleAlreadyRunning', 'started:false recorded');

    const pHist = session.loadHistory(tgt.deviceId, 'op-new', { limit: 999 });
    const reqHist = await replyNext(5, {
      outcome: 'ok',
      runs: [{ startedAt: '2026-12-12T02:30:00Z', finishedAt: '2026-12-12T02:30:04Z', trigger: 'run-now', outcome: 'ok', files: 4, failed: 0 }],
      truncated: false,
    });
    assertEqual(reqHist.verb, 'history', 'history verb');
    assertEqual(reqHist.limit, 50, 'history limit clamped to 50');
    assertEqual((await pHist).ok, true, 'history ok');
    assertEqual(session.state.targets[0].historyByOperation['op-new'].runs.length, 1, 'history stored');

    const pDel = session.deleteSchedule(tgt.deviceId, 'op-new');
    const reqDel = await replyNext(6, { outcome: 'ok' });
    assertEqual(reqDel.verb, 'delete', 'delete verb');
    assertEqual((await pDel).ok, true, 'delete ok');
    assertEqual(session.state.targets[0].operations.length, 1, 'deleted operation removed');
  });

  await check('schedule-session: records target refusals with member, 90s timeout, and offline timeout', async () => {
    const req = await makeDevice('req');
    const tgt = await makeDevice('tgt');
    const dir = makeDirectoryFor(req, [
      { deviceId: tgt.deviceId, deviceName: 'Office PC', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'schedule-v1'], e2eKey: tgt.e2eKey },
    ]);
    const timers = [];
    const posted = [];
    const session = createScheduleSession({
      account: makeFakeControl({ selfDevice: req, posted }),
      directory: dir,
      setTimer: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length;
      },
      clearTimer: () => {},
    });
    session.online();

    const pRefused = session.saveSchedule(tgt.deviceId, { definition: { action: 'copy' } });
    const s1 = await waitPosted(posted, 1);
    assertEqual(timers[0].ms, 90000, 'default requester timeout is 90s');
    const { box } = await sealBox({
      payload: { v: 1, outcome: 'refused', reason: 'pin-required', member: 'definition.source' },
      context: boxContext.scheduleResult(s1.requestId),
      sender: tgt.self,
      recipients: [{ deviceId: req.deviceId, publicKey: req.self.publicKey }],
    });
    await session.message({ schemaVersion: 2, type: 'schedule-result', fromDeviceId: tgt.deviceId, requestId: s1.requestId, box });
    const rRefused = await pRefused;
    assertEqual(rRefused.ok, false, 'target refusal ok=false');
    assertEqual(rRefused.reason, 'pin-required', 'reason preserved');
    assertEqual(rRefused.member, 'definition.source', 'member preserved');

    const pTimeout = session.loadSchedules(tgt.deviceId);
    await waitPosted(posted, 2);
    timers[1].fn();
    assertEqual((await pTimeout).reason, 'timeout', '90s timer settles timeout');

    const pOffline = session.loadPlaces(tgt.deviceId);
    await waitPosted(posted, 3);
    session.offline();
    assertEqual((await pOffline).reason, 'timeout', 'offline settles pending as timeout');
  });

  await check('buildScheduleDefinition, normalizeRelativePath, and checkReadOnlyPlace enforce item FS/FT', () => {
    assertEqual(normalizeRelativePath('').path, '', 'empty path ok');
    assertEqual(normalizeRelativePath('photos/2026').path, 'photos/2026', 'nested relative path ok');
    assert(!normalizeRelativePath('/abs').ok, 'leading slash refused');
    assert(!normalizeRelativePath('../up').ok, '.. segment refused');
    assert(!normalizeRelativePath('a/./b').ok, '. segment refused');

    const locA = { deviceId: 'd1', resourceId: 'r1', path: 'in' };
    const locB = { deviceId: 'd1', resourceId: 'r2', path: 'out' };

    const deleteWithDest = buildScheduleDefinition({ action: 'delete', source: locA, destination: locB, at: { hour: 1, minute: 0 }, intervalMinutes: 15 });
    assert(!deleteWithDest.ok, 'delete with destination refused');

    const badInterval = buildScheduleDefinition({ action: 'delete', source: locA, at: { hour: 1, minute: 0 }, intervalMinutes: 10 });
    assert(!badInterval.ok && badInterval.member === 'definition.intervalMinutes', 'interval < 15 refused');

    const sealedAttempt = buildScheduleDefinition({ action: 'backup', source: locA, destination: locB, at: { hour: 1, minute: 0 }, intervalMinutes: 15, keepCount: 3, sealed: true });
    assert(!sealedAttempt.ok && sealedAttempt.reason === 'unsupported', 'sending sealed refused');

    const backupDef = buildScheduleDefinition({
      action: 'backup',
      source: locA,
      destination: locB,
      at: { hour: 4, minute: 15 },
      intervalMinutes: 1440,
      keepCount: 7,
      fileTypes: ['images'],
      conditions: { nameMask: '*.jpg' },
    });
    assert(backupDef.ok, 'backup valid');
    assertEqual('fileTypes' in backupDef.definition, false, 'backup omits fileTypes');
    assertEqual('conditions' in backupDef.definition, false, 'backup omits conditions');
    assertEqual(backupDef.definition.keepCount, 7, 'backup keeps keepCount');

    const places = [
      { deviceId: 'd1', resourceId: 'r1', name: 'Src', readOnly: true },
      { deviceId: 'd1', resourceId: 'r2', name: 'Dst', readOnly: false },
    ];
    assertEqual(checkReadOnlyPlace({ action: 'copy', source: locA, destination: locB }, places).ok, true, 'copy from readOnly source allowed');
    assertEqual(checkReadOnlyPlace({ action: 'move', source: locA, destination: locB }, places).member, 'definition.source', 'move from readOnly source refused');
    assertEqual(checkReadOnlyPlace({ action: 'copy', source: locB, destination: locA }, places).member, 'definition.destination', 'copy to readOnly destination refused');
    assertEqual(checkReadOnlyPlace({ action: 'archive', source: locA, destination: locB, deleteOriginalsAfterVerify: true }, places).member, 'definition.source', 'archive+deleteOriginals from readOnly source refused');
  });
}
