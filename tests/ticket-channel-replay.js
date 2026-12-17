import { concat, equalBytes, fromBase64Url, fromUtf8, toBase64Url, utf8 } from '../web/data/e2e/bytes.js';
import { createSegmentOpener, deriveTicketValueKey, openValue, sealedSizeOf } from '../web/data/e2e/clipboard-segments.js';
import { boxContext, OpenFailure, openBox, sealBox } from '../web/data/e2e/sealed-box.js';
import { createSha256, sha256Hex } from '../web/data/e2e/sha256.js';
import { decodeFrame, encodeFrame } from '../web/data/exchange-frame.js';
import {
  roles as accountRoles,
  declaredRoles,
} from '../web/app/account-session.js';
import { accountMessage, ticketMessage, ticketMessageIds } from '../web/app/account-messages.js';
import { createDirectoryModel } from '../web/app/directory.js';
import {
  buildTicketManifest,
  parseTicketProjects,
  parseTicketVerdict,
  sanitizeTicketFileName,
  shortPacketHash,
  validProjectKey,
} from '../web/app/ticket-packet.js';
import { createTicketSession } from '../web/app/ticket-session.js';

export const replayChecks = 10;

const EXPECTED_MANIFEST_SHA256 = 'd24baab4374df3606f2afe0ec0403f5dec31d0b28ef5080a1c69da5f3f3d9d76';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  assert(actual === expected, `${message} (got ${actual}, expected ${expected})`);
}

async function waitFor(predicate, label = 'condition') {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function fromHex(text) {
  const bytes = new Uint8Array(text.length / 2);
  for (let i = 0; i < text.length; i += 2) {
    bytes[i / 2] = parseInt(text.slice(i, i + 2), 16);
  }
  return bytes;
}

async function importVectorPrivateKey(privateHex, publicKey) {
  return crypto.subtle.importKey('jwk', {
    kty: 'EC',
    crv: 'P-256',
    ext: false,
    key_ops: ['deriveBits'],
    x: toBase64Url(publicKey.subarray(1, 33)),
    y: toBase64Url(publicKey.subarray(33)),
    d: toBase64Url(fromHex(privateHex)),
  }, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
}

async function makeDevice(deviceId, deviceName = deviceId) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return {
    deviceId,
    deviceName,
    self: { deviceId, deviceName, privateKey: pair.privateKey, publicKey },
    kem: toBase64Url(publicKey),
    e2eKey: { v: 1, kem: toBase64Url(publicKey) },
  };
}

function makeFakeControl({
  selfDevice,
  features = ['sealed', 'tickets'],
  accountKind = 'member',
  ticketBytes = null,
  onRequest = async () => null,
  onOpenDataStream = async () => ({ kind: 'unreachable' }),
}) {
  return {
    request: onRequest,
    post: () => true,
    self: () => selfDevice.self,
    welcome: () => ({
      account: 'alice',
      accountKind,
      features,
      keepaliveSeconds: 120,
      publicEndpoint: 'exchange.test:443',
      serverVersion: 'test',
      ticketBytes,
    }),
    accountKind: () => accountKind,
    openDataStream: onOpenDataStream,
  };
}

function makeDirectoryFor(selfDevice, deviceRecords) {
  const model = createDirectoryModel({ selfId: selfDevice.deviceId, selfKey: selfDevice.self.publicKey });
  model.applyDirectory({ revision: 1, devices: deviceRecords, resources: [], broadcasts: [] });
  return {
    state: { devices: model.devices() },
    trusts: (id, key) => model.trusts(id, key),
    recipients: () => model.recipients(),
    ticketRecipients: () => model.ticketRecipients(),
    recipientOf: (id) => model.recipientOf(id),
    deviceMeta: (id) => model.deviceMeta(id),
    model,
  };
}

function createMemoryDataStream(handler) {
  const sentFrames = [];
  const writtenChunks = [];
  let bytesEnded = false;
  let closed = false;
  let stage = 'initial';
  let incomingQueue = [];

  return {
    sentFrames,
    get writtenBytes() {
      return concat(...writtenChunks);
    },
    get bytesEnded() {
      return bytesEnded;
    },
    get closed() {
      return closed;
    },
    sendFrame(message) {
      const encoded = encodeFrame(message);
      const decoded = decodeFrame(encoded);
      sentFrames.push(decoded);
      const reply = handler.onFrame?.(decoded, stage);
      if (reply) {
        if (Array.isArray(reply)) incomingQueue.push(...reply);
        else incomingQueue.push(reply);
      }
      return true;
    },
    async readFrame() {
      if (incomingQueue.length === 0) return { kind: 'closed' };
      const next = incomingQueue.shift();
      return { kind: 'frame', message: next };
    },
    async writeBytes(bytes) {
      writtenChunks.push(bytes.slice());
      return true;
    },
    endBytes() {
      bytesEnded = true;
      stage = 'after-bytes';
      const reply = handler.onEndBytes?.(concat(...writtenChunks));
      if (reply) incomingQueue.push(reply);
      return true;
    },
    close() {
      closed = true;
    },
  };
}

export async function runReplay(check, { loadJson, loadBytes }) {
  await check('ticket-packet-v1: manifest rebuild matches vector SHA-256 byte-for-byte', async () => {
    const vector = await loadJson('tests/vectors/ticket-packet-v1/vector.json');
    const rawManifest = await loadBytes('tests/vectors/ticket-packet-v1/ticket-vector-s0045-a/manifest.json');
    const parsedManifest = JSON.parse(fromUtf8(rawManifest));
    assertEqual(sha256Hex(rawManifest), EXPECTED_MANIFEST_SHA256, 'vendored manifest SHA-256');

    const files = [];
    for (const item of vector.files) {
      const bytes = await loadBytes(`tests/vectors/ticket-packet-v1/ticket-vector-s0045-a/${item.name}`);
      assertEqual(bytes.length, item.sizeBytes, `fixture size ${item.name}`);
      assertEqual(sha256Hex(bytes), item.sha256, `fixture sha256 ${item.name}`);
      files.push({
        name: item.name,
        size: bytes.length,
        sha256: item.sha256,
        mimeType: item.mimeType,
        role: item.role,
      });
    }

    const built = buildTicketManifest({
      packetId: parsedManifest.packetId,
      createdAtEpochMs: parsedManifest.createdAtEpochMs,
      senderDeviceName: parsedManifest.senderDeviceName,
      senderDeviceId: parsedManifest.senderDeviceId,
      targetDeviceName: parsedManifest.targetDeviceName,
      status: parsedManifest.status,
      ttlSeconds: parsedManifest.ttlSeconds,
      files,
      project: parsedManifest.project,
      text: parsedManifest.text,
    });
    assert(built.ok, `buildTicketManifest failed: ${built.error}`);
    assertEqual(built.manifestSha256, EXPECTED_MANIFEST_SHA256, 'rebuilt manifest SHA-256');
    assert(equalBytes(built.manifestBytes, rawManifest), 'rebuilt manifest bytes equal fixture byte-for-byte');
  });

  await check('tickets-v1.json: opens sealed boxes, segment key, and full payload bytes end-to-end', async () => {
    const e2e = await loadJson('tests/vectors/e2e-v1.json');
    const ticketsVec = await loadJson('tests/vectors/ticket-channel-2026-11-21/tickets-v1.json');
    const phoneVec = e2e.devices.find((d) => d.name === 'phone');
    const tabletVec = e2e.devices.find((d) => d.name === 'tablet');
    const phonePub = fromBase64Url(phoneVec.e2eKey.kem);
    const tabletPub = fromBase64Url(tabletVec.e2eKey.kem);
    const phonePriv = await importVectorPrivateKey(phoneVec.privateKey, phonePub);
    const tabletPriv = await importVectorPrivateKey(tabletVec.privateKey, tabletPub);

    const cases = new Map(ticketsVec.sealed.cases.map((c) => [c.name, c]));
    const pktCase = cases.get('tickets/packet');
    const senderSelf = { deviceId: pktCase.from.deviceId, privateKey: phonePriv, publicKey: phonePub };
    const receiverSelf = { deviceId: pktCase.to[0].deviceId, privateKey: tabletPriv, publicKey: tabletPub };
    const trustsPhone = (from, key) => from === senderSelf.deviceId && toBase64Url(key) === phoneVec.e2eKey.kem;
    const trustsTablet = (from, key) => from === receiverSelf.deviceId && toBase64Url(key) === tabletVec.e2eKey.kem;

    const openedPacket = await openBox({
      box: pktCase.box,
      context: boxContext.ticket(pktCase.payload.packetId),
      self: receiverSelf,
      trusts: trustsPhone,
    });
    assert(openedPacket.ok, `tickets/packet openBox failed: ${openedPacket.reason}`);
    assertEqual(openedPacket.payload.manifestSha256, EXPECTED_MANIFEST_SHA256, 'box payload manifestSha256');

    const transcript = ticketsVec.transcripts.find((t) => t.name === 'tickets');
    const getDataIndex = transcript.steps.findIndex((s) => s.stream === 'get-packet' && s.direction === 'server->client' && s.json?.includes('"ticket-data"'));
    assert(getDataIndex >= 0, 'get-packet ticket-data step present');
    const rawSealedHex = transcript.steps[getDataIndex + 1].hex;
    const sealedBytes = fromHex(rawSealedHex);
    assertEqual(sha256Hex(sealedBytes), pktCase.ticket.sealedSha256, 'sealed bytes SHA-256');

    const valueKey = await deriveTicketValueKey(openedPacket.contentKey);
    const clearBytes = await openValue(valueKey, sealedBytes);
    assert(clearBytes !== null, 'openValue decoded sealed segments');
    assertEqual(clearBytes.length, pktCase.ticket.clearSize, 'clear bytes size');
    assertEqual(sha256Hex(clearBytes), pktCase.ticket.clearSha256, 'clear bytes SHA-256');

    let offset = 0;
    for (const fileMeta of openedPacket.payload.files) {
      const slice = clearBytes.subarray(offset, offset + fileMeta.size);
      const expected = await loadBytes(`tests/vectors/ticket-packet-v1/ticket-vector-s0045-a/${fileMeta.name}`);
      assert(equalBytes(slice, expected), `decrypted file ${fileMeta.name} matches fixture`);
      offset += fileMeta.size;
    }
    const manifestSlice = clearBytes.subarray(offset, offset + openedPacket.payload.manifestSize);
    const expectedManifest = await loadBytes('tests/vectors/ticket-packet-v1/ticket-vector-s0045-a/manifest.json');
    assert(equalBytes(manifestSlice, expectedManifest), 'decrypted manifest matches fixture');

    const verdictCase = cases.get('tickets/verdict');
    const openedVerdict = await openBox({
      box: verdictCase.box,
      context: boxContext.ticketResult('ticket-vector-s0045-a'),
      self: senderSelf,
      trusts: trustsTablet,
    });
    assert(openedVerdict.ok, 'tickets/verdict opened');
    assertEqual(openedVerdict.payload.tickets[0], 'fms-a-0012', 'verdict ticket key');

    const projectsCase = cases.get('tickets/projects');
    const openedProjects = await openBox({
      box: projectsCase.box,
      context: boxContext.ticketProjects,
      self: senderSelf,
      trusts: trustsTablet,
    });
    assert(openedProjects.ok, 'tickets/projects opened');
    const parsedProjects = parseTicketProjects(openedProjects.payload);
    assertEqual(parsedProjects.length, 2, 'parsed 2 projects from vector');
    assertEqual(parsedProjects[0].key, 'fms-a', 'first project key');
  });

  await check('tickets-v1.json: all 5 negative cases fail cleanly with zero clear output', async () => {
    const e2e = await loadJson('tests/vectors/e2e-v1.json');
    const ticketsVec = await loadJson('tests/vectors/ticket-channel-2026-11-21/tickets-v1.json');
    const phoneVec = e2e.devices.find((d) => d.name === 'phone');
    const tabletVec = e2e.devices.find((d) => d.name === 'tablet');
    const phonePub = fromBase64Url(phoneVec.e2eKey.kem);
    const tabletPub = fromBase64Url(tabletVec.e2eKey.kem);
    const phonePriv = await importVectorPrivateKey(phoneVec.privateKey, phonePub);
    const tabletPriv = await importVectorPrivateKey(tabletVec.privateKey, tabletPub);

    const cases = new Map(ticketsVec.sealed.cases.map((c) => [c.name, c]));
    const pktCase = cases.get('tickets/packet');
    const senderSelf = { deviceId: pktCase.from.deviceId, privateKey: phonePriv, publicKey: phonePub };
    const receiverSelf = { deviceId: pktCase.to[0].deviceId, privateKey: tabletPriv, publicKey: tabletPub };
    const trustsPhone = (from, key) => from === senderSelf.deviceId && toBase64Url(key) === phoneVec.e2eKey.kem;
    const trustsTablet = (from, key) => from === receiverSelf.deviceId && toBase64Url(key) === tabletVec.e2eKey.kem;

    for (const neg of ticketsVec.negatives) {
      const targetCase = cases.get(neg.case);
      if (neg.flipSealedByteAt !== undefined) {
        const opened = await openBox({ box: targetCase.box, context: targetCase.context, self: receiverSelf, trusts: trustsPhone });
        assert(opened.ok, 'opened box for segment flip test');
        const transcript = ticketsVec.transcripts.find((t) => t.name === 'tickets');
        const idx = transcript.steps.findIndex((s) => s.stream === 'get-packet' && s.direction === 'server->client' && s.json?.includes('"ticket-data"'));
        const sealedBytes = fromHex(transcript.steps[idx + 1].hex);
        sealedBytes[neg.flipSealedByteAt] ^= 0xff;
        const valueKey = await deriveTicketValueKey(opened.contentKey);
        const clear = await openValue(valueKey, sealedBytes);
        assertEqual(clear, null, `${neg.name}: modified sealed byte rejected`);
      } else {
        const isSender = targetCase.to.some((t) => t.deviceId === senderSelf.deviceId);
        const res = await openBox({
          box: targetCase.box,
          context: neg.context,
          self: isSender ? senderSelf : receiverSelf,
          trusts: isSender ? trustsTablet : trustsPhone,
        });
        assert(!res.ok && res.reason === OpenFailure.BAD_TAG, `${neg.name}: cross-context rejected`);
      }
    }
  });

  await check('item HL voice-only packets & item FC manifest validation rules hold', () => {
    const voiceOnly = buildTicketManifest({
      packetId: 'voice01',
      createdAtEpochMs: 1794389400000,
      senderDeviceName: 'Web Browser',
      files: [{ name: 'note.webm', size: 120, sha256: 'a'.repeat(64), mimeType: 'audio/webm', role: 'voice' }],
      text: null,
    });
    assert(voiceOnly.ok, 'voice-only packet accepted without text');
    assert(!('text' in voiceOnly.manifest), 'text omitted on voice-only manifest');

    const audioMimeOnly = buildTicketManifest({
      packetId: 'voice02',
      createdAtEpochMs: 1794389400000,
      senderDeviceName: 'Web Browser',
      files: [{ name: 'clip.ogg', size: 64, sha256: 'b'.repeat(64), mimeType: 'audio/ogg' }],
    });
    assert(audioMimeOnly.ok, 'audio/* mimeType without role accepted');

    const empty = buildTicketManifest({
      packetId: 'empty01',
      createdAtEpochMs: 1794389400000,
      senderDeviceName: 'Web Browser',
      files: [],
      text: '   ',
    });
    assert(!empty.ok && empty.error === 'TextInvalid', 'blank text without voice rejected as TextInvalid');

    const imageOnly = buildTicketManifest({
      packetId: 'img01',
      createdAtEpochMs: 1794389400000,
      senderDeviceName: 'Web Browser',
      files: [{ name: 'shot.png', size: 10, sha256: 'c'.repeat(64), mimeType: 'image/png', role: 'screenshot' }],
    });
    assert(!imageOnly.ok && imageOnly.error === 'TextInvalid', 'image-only without text/voice rejected as TextInvalid');

    const tooMany = Array.from({ length: 51 }, (_, i) => ({
      name: `f${i}.txt`,
      size: 1,
      sha256: 'd'.repeat(64),
      mimeType: 'text/plain',
      role: 'other',
    }));
    const overFiles = buildTicketManifest({
      packetId: 'many01',
      createdAtEpochMs: 1794389400000,
      senderDeviceName: 'Web Browser',
      files: tooMany,
      text: 'too many files',
    });
    assert(!overFiles.ok && overFiles.error === 'TooManyFiles', '>50 files rejected');

    const overBytes = buildTicketManifest({
      packetId: 'big01',
      createdAtEpochMs: 1794389400000,
      senderDeviceName: 'Web Browser',
      files: [{ name: 'huge.bin', size: 209715201, sha256: 'e'.repeat(64), mimeType: 'application/octet-stream' }],
      text: 'too big',
    });
    assert(!overBytes.ok && overBytes.error === 'PacketTooLarge', '>200 MiB rejected');

    const badProject = buildTicketManifest({
      packetId: 'proj01',
      createdAtEpochMs: 1794389400000,
      senderDeviceName: 'Web Browser',
      files: [],
      project: 'Bad_Project',
      text: 'hello',
    });
    assert(!badProject.ok && badProject.error === 'ProjectKeyInvalid', 'invalid project key rejected');
    assert(validProjectKey('fms-web') && !validProjectKey('FMS_Web'), 'validProjectKey enforces item FC grammar');

    const used = new Set();
    assertEqual(sanitizeTicketFileName('dir/sub/manifest.json', used), 'manifest-attachment.json', 'manifest.json renamed safely');
    assertEqual(sanitizeTicketFileName('bad<file>:name?.txt', used), 'bad_file__name_.txt', 'unsafe chars replaced');
  });

  await check('directory tracks ticket-inbox role & account-session never declares ticket-inbox', async () => {
    assert(!accountRoles.includes('ticket-inbox'), 'static roles never include ticket-inbox');
    const declared = await declaredRoles({
      encoders: async () => ({ AUDIO_ONLY: { available: true } }),
      plays: () => true,
    });
    assert(!declared.roles.includes('ticket-inbox'), 'declaredRoles never includes ticket-inbox');

    const selfDev = await makeDevice('web-1', 'Web Browser');
    const inboxDev = await makeDevice('pc-1', 'Workstation');
    const plainDev = await makeDevice('phone-1', 'Phone');
    const untrustedInbox = await makeDevice('pc-2', 'Old PC');

    const dir = makeDirectoryFor(selfDev, [
      { deviceId: selfDev.deviceId, deviceName: selfDev.deviceName, product: 'fms-web', presence: 'online', roles: ['clipboard'], capabilities: ['e2e-v1'], e2eKey: selfDev.e2eKey },
      { deviceId: inboxDev.deviceId, deviceName: inboxDev.deviceName, product: 'fms-windows', presence: 'online', roles: ['resource-consumer', 'ticket-inbox'], capabilities: ['e2e-v1'], e2eKey: inboxDev.e2eKey },
      { deviceId: plainDev.deviceId, deviceName: plainDev.deviceName, product: 'fms-android', presence: 'online', roles: ['resource-consumer'], capabilities: ['e2e-v1'], e2eKey: plainDev.e2eKey },
      { deviceId: untrustedInbox.deviceId, deviceName: untrustedInbox.deviceName, product: 'fms-windows', presence: 'offline', roles: ['ticket-inbox'], capabilities: [] },
    ]);

    const recipients = dir.ticketRecipients();
    assertEqual(recipients.length, 1, 'only trusted ticket-inbox device selected');
    assertEqual(recipients[0].deviceId, inboxDev.deviceId, 'selected recipient is pc-1');
  });

  await check('end-to-end sender flow: projects fetch, sealed put, state poll, and verdict resolution', async () => {
    const sender = await makeDevice('web-sender', 'Web Sender');
    const receiver = await makeDevice('pc-inbox', 'Office PC');
    const dir = makeDirectoryFor(sender, [
      { deviceId: sender.deviceId, deviceName: sender.deviceName, product: 'fms-web', presence: 'online', roles: ['clipboard'], capabilities: ['e2e-v1'], e2eKey: sender.e2eKey },
      { deviceId: receiver.deviceId, deviceName: receiver.deviceName, product: 'fms-windows', presence: 'online', roles: ['ticket-inbox'], capabilities: ['e2e-v1'], e2eKey: receiver.e2eKey },
    ]);
    const trustsSender = (from, key) => from === sender.deviceId && toBase64Url(key) === sender.kem;

    const { box: projectsBox } = await sealBox({
      payload: {
        schemaVersion: 1,
        generatedAt: '2026-12-12T05:00:00Z',
        projects: [
          { key: 'fms-a', name: 'FastMediaSorter Android' },
          { key: 'fms-web', name: 'FastMediaSorter for Web' },
        ],
      },
      context: boxContext.ticketProjects,
      sender: receiver.self,
      recipients: [
        { deviceId: sender.deviceId, publicKey: sender.self.publicKey },
        { deviceId: receiver.deviceId, publicKey: receiver.self.publicKey },
      ],
    });

    let storedPut = null;
    const verdictPayload = {
      packetId: 'fixed-packet-01',
      tickets: ['fms-web:FMSWEB-0999'],
      verdict: 'filed',
      at: '2026-12-12T05:05:00Z',
    };
    const { box: verdictBox } = await sealBox({
      payload: verdictPayload,
      context: boxContext.ticketResult('fixed-packet-01'),
      sender: receiver.self,
      recipients: [{ deviceId: sender.deviceId, publicKey: sender.self.publicKey }],
    });

    const session = createTicketSession({
      account: makeFakeControl({
        selfDevice: sender,
        onRequest: async (msg, answer) => {
          if (msg.type === 'ticket-projects-get' && answer === 'ticket-projects') {
            return { kind: 'answer', message: { type: 'ticket-projects', schemaVersion: 2, box: projectsBox } };
          }
          if (msg.type === 'ticket-state' && answer === 'ticket-states') {
            return {
              kind: 'answer',
              message: {
                type: 'ticket-states',
                schemaVersion: 2,
                records: [{ packetId: 'fixed-packet-01', stage: 'answered', box: verdictBox }],
              },
            };
          }
          return null;
        },
        onOpenDataStream: async () => {
          const stream = createMemoryDataStream({
            onFrame(frame) {
              if (frame.type === 'ticket-put') {
                storedPut = frame;
                return { type: 'ticket-ready', schemaVersion: 2 };
              }
              return null;
            },
            onEndBytes() {
              return { type: 'ticket-stored', schemaVersion: 2, packetId: storedPut.packetId, storedAt: '2026-12-12T05:01:00Z' };
            },
          });
          return { kind: 'welcome', stream };
        },
      }),
      directory: dir,
      makePacketId: () => 'fixed-packet-01',
      now: () => 1797051660000,
    });

    session.online();
    await waitFor(() => session.state.projectsLoaded, 'projectsLoaded');
    assertEqual(session.state.projects.length, 2, 'projects fetched on online');
    assertEqual(session.state.projects[1].name, 'FastMediaSorter for Web', 'project name decoded');

    const sentOk = await session.sendTicket({
      text: 'Line one\r\nLine two',
      project: 'fms-web',
      files: [{ name: 'shot.png', type: 'image/png', bytes: Uint8Array.of(1, 2, 3, 4) }],
    });
    assert(sentOk, 'sendTicket succeeded');
    assert(storedPut !== null, 'ticket-put frame captured');
    assertEqual(storedPut.packetId, 'fixed-packet-01', 'packetId sent');

    // Receiver decrypts sender box and verifies manifest metadata; Check 7 below decrypts the full stream.
    const openedBox = await openBox({
      box: storedPut.box,
      context: boxContext.ticket('fixed-packet-01'),
      self: receiver.self,
      trusts: trustsSender,
    });
    assert(openedBox.ok, 'receiver opened sender ticket box');
    assertEqual(openedBox.payload.packetId, 'fixed-packet-01', 'box payload packetId');
    assertEqual(openedBox.payload.files.length, 1, 'box payload lists 1 file');
    const valKey = await deriveTicketValueKey(openedBox.contentKey);
    const opener = createSegmentOpener(valKey, storedPut.size);
    assert(opener !== null, 'segment opener accepts sealed size');

    const polled = await session.checkStates();
    assert(polled, 'checkStates succeeded');
    assertEqual(session.state.sent[0].stage, 'answered', 'stage updated to answered');
    assertEqual(session.state.sent[0].verdict.kind, 'filed', 'verdict kind filed');
    assertEqual(session.state.sent[0].verdict.resolvedTickets[0].projectName, 'FastMediaSorter for Web', 'resolved project name');
    assertEqual(session.state.sent[0].verdict.resolvedTickets[0].ticketKey, 'FMSWEB-0999', 'resolved ticket key');
  });

  await check('streamed sealed bytes open back to exact payload files and normalized manifest', async () => {
    const sender = await makeDevice('web-2', 'Web 2');
    const receiver = await makeDevice('pc-2', 'PC 2');
    const dir = makeDirectoryFor(sender, [
      { deviceId: receiver.deviceId, deviceName: receiver.deviceName, product: 'fms-windows', presence: 'online', roles: ['ticket-inbox'], capabilities: ['e2e-v1'], e2eKey: receiver.e2eKey },
    ]);
    const trustsSender = (from, key) => from === sender.deviceId && toBase64Url(key) === sender.kem;

    let capturedStream = null;
    let putFrame = null;
    const session = createTicketSession({
      account: makeFakeControl({
        selfDevice: sender,
        onRequest: async () => ({ kind: 'refused', reason: 'not-found' }),
        onOpenDataStream: async () => {
          capturedStream = createMemoryDataStream({
            onFrame(frame) {
              putFrame = frame;
              return { type: 'ticket-ready', schemaVersion: 2 };
            },
            onEndBytes() {
              return { type: 'ticket-stored', schemaVersion: 2, packetId: putFrame.packetId, storedAt: '2026-12-12T05:10:00Z' };
            },
          });
          return { kind: 'welcome', stream: capturedStream };
        },
      }),
      directory: dir,
      makePacketId: () => 'roundtrip-02',
      now: () => 1797052200000,
    });

    session.online();
    await waitFor(() => session.state.projectsLoaded, 'projectsLoaded');
    assert(session.state.projectsLoaded && session.state.projects.length === 0, 'not-found yields free-text fallback with no error');
    assertEqual(session.state.message, null, 'no error on ticket-projects not-found');

    const payloadBytes = utf8('audio-mock');
    const ok = await session.sendTicket({
      text: '',
      project: '',
      files: [{ name: 'voice.webm', type: 'audio/webm', bytes: payloadBytes }],
    });
    assert(ok, 'voice-only ticket sent with no project');
    assert(capturedStream.bytesEnded && capturedStream.closed, 'stream ended and closed');

    const openedBox = await openBox({
      box: putFrame.box,
      context: boxContext.ticket('roundtrip-02'),
      self: receiver.self,
      trusts: trustsSender,
    });
    assert(openedBox.ok, 'receiver opened box');
    const valueKey = await deriveTicketValueKey(openedBox.contentKey);
    const clear = await openValue(valueKey, capturedStream.writtenBytes);
    assert(clear !== null, 'receiver decrypted streamed bytes');

    const fileSlice = clear.subarray(0, openedBox.payload.files[0].size);
    assert(equalBytes(fileSlice, payloadBytes), 'attachment bytes round-tripped');
    const manifestSlice = clear.subarray(openedBox.payload.files[0].size);
    assertEqual(sha256Hex(manifestSlice), openedBox.payload.manifestSha256, 'manifest sha256 matches box');
    const parsedManifest = JSON.parse(fromUtf8(manifestSlice));
    assert(!('text' in parsedManifest) && !('project' in parsedManifest), 'voice-only untargeted manifest omits text and project');
    assert(shortPacketHash('roundtrip-02').length === 8, 'shortPacketHash is 8 hex chars');
  });

  await check('item GN refusals, duplicate delivered handling, capacity retry PacketId preservation, and local limit check', async () => {
    assertEqual(ticketMessageIds.length, 3, 'three item GN ticket refusal rows');
    for (const lang of ['en', 'ru', 'uk']) {
      for (const id of ticketMessageIds) {
        const msg = ticketMessage(id, lang);
        assert(msg.what.length > 0 && msg.code === id, `${lang}.${id} present`);
      }
      assertEqual(ticketMessage('not-permitted', lang).what, accountMessage('not-permitted', lang).what, `${lang} guest row`);
    }

    const sender = await makeDevice('web-3', 'Web 3');
    const receiver = await makeDevice('pc-3', 'PC 3');
    const dir = makeDirectoryFor(sender, [
      { deviceId: receiver.deviceId, deviceName: receiver.deviceName, product: 'fms-windows', presence: 'online', roles: ['ticket-inbox'], capabilities: ['e2e-v1'], e2eKey: receiver.e2eKey },
    ]);

    let mode = 'capacity';
    let seenPutIds = [];
    let nextIdCounter = 0;
    const session = createTicketSession({
      account: makeFakeControl({
        selfDevice: sender,
        ticketBytes: 5000,
        onRequest: async (msg) => {
          if (msg.type === 'ticket-projects-get') return { kind: 'refused', reason: 'not-found' };
          if (msg.type === 'ticket-state') return { kind: 'answer', message: { type: 'ticket-states', schemaVersion: 2, records: [{ packetId: msg.packetIds[0], stage: 'received' }] } };
          return null;
        },
        onOpenDataStream: async () => {
          const stream = createMemoryDataStream({
            onFrame(frame) {
              seenPutIds.push(frame.packetId);
              if (mode === 'capacity') return { type: 'refused', schemaVersion: 2, reason: 'capacity' };
              if (mode === 'duplicate') return { type: 'refused', schemaVersion: 2, reason: 'duplicate' };
              return { type: 'ticket-ready', schemaVersion: 2 };
            },
          });
          return { kind: 'welcome', stream };
        },
      }),
      directory: dir,
      makePacketId: () => `pkt-${++nextIdCounter}`,
    });

    session.online();
    await waitFor(() => session.state.projectsLoaded, 'projectsLoaded');

    // Local limit check refuses before opening a data stream.
    const bigBytes = new Uint8Array(6000);
    const overLimit = await session.sendTicket({ text: 'too big for server limit', files: [{ name: 'big.bin', type: 'application/octet-stream', bytes: bigBytes }] });
    assert(!overLimit && session.state.message?.id === 'limit-reached', 'local ticketBytes limit refuses without opening stream');
    assertEqual(seenPutIds.length, 0, 'no stream opened on local limit refusal');

    // Server capacity preserves staged packetId for retry.
    const capRes = await session.sendTicket({ text: 'retryable ticket' });
    assert(!capRes && session.state.message?.id === 'capacity', 'capacity refusal shown');
    assert(session.state.pendingRetry?.packetId === 'pkt-2' || session.state.pendingRetry?.packetId === 'pkt-1', 'pendingRetry preserved');
    const savedId = session.state.pendingRetry.packetId;

    // Retry reuses exact same packetId and handles duplicate as delivered.
    mode = 'duplicate';
    const dupRes = await session.retryPending();
    assert(dupRes, 'duplicate treated as delivered');
    assertEqual(seenPutIds[0], savedId, 'first attempt used savedId');
    assertEqual(seenPutIds[1], savedId, 'retry reused exact same packetId');
    assertEqual(session.state.pendingRetry, null, 'pendingRetry cleared after duplicate');
    assertEqual(session.state.notice?.key, 'ticketDuplicateDelivered', 'duplicate delivered notice shown');
    assertEqual(session.state.sent[0].duplicate, true, 'sent entry marked duplicate');
  });

  await check('item GS: ticket-state capacity splits batch in half recursively without error row', async () => {
    const sender = await makeDevice('web-4', 'Web 4');
    const receiver = await makeDevice('pc-4', 'PC 4');
    const dir = makeDirectoryFor(sender, [
      { deviceId: receiver.deviceId, deviceName: receiver.deviceName, product: 'fms-windows', presence: 'online', roles: ['ticket-inbox'], capabilities: ['e2e-v1'], e2eKey: receiver.e2eKey },
    ]);

    const queriedBatches = [];
    let counter = 0;
    const verdictByPacket = new Map();
    for (const id of ['p1', 'p2', 'p3', 'p4']) {
      const { box } = await sealBox({
        payload: { packetId: id, tickets: [`fms-a:${id.toUpperCase()}`], verdict: 'filed', at: '2026-12-12T05:30:00Z' },
        context: boxContext.ticketResult(id),
        sender: receiver.self,
        recipients: [{ deviceId: sender.deviceId, publicKey: sender.self.publicKey }],
      });
      verdictByPacket.set(id, box);
    }

    const session = createTicketSession({
      account: makeFakeControl({
        selfDevice: sender,
        onRequest: async (msg) => {
          if (msg.type === 'ticket-projects-get') return { kind: 'refused', reason: 'not-found' };
          if (msg.type === 'ticket-state') {
            queriedBatches.push([...msg.packetIds]);
            if (msg.packetIds.length > 2) return { kind: 'refused', reason: 'capacity' };
            return {
              kind: 'answer',
              message: {
                type: 'ticket-states',
                schemaVersion: 2,
                records: msg.packetIds.map((id) => ({ packetId: id, stage: 'answered', box: verdictByPacket.get(id) })),
              },
            };
          }
          return null;
        },
        onOpenDataStream: async () => {
          let currentId = '';
          const stream = createMemoryDataStream({
            onFrame(frame) {
              currentId = frame.packetId;
              return { type: 'ticket-ready', schemaVersion: 2 };
            },
            onEndBytes() {
              return { type: 'ticket-stored', schemaVersion: 2, packetId: currentId, storedAt: '2026-12-12T05:25:00Z' };
            },
          });
          return { kind: 'welcome', stream };
        },
      }),
      directory: dir,
      makePacketId: () => `p${++counter}`,
    });

    session.online();
    await waitFor(() => session.state.projectsLoaded, 'projectsLoaded');
    for (let i = 0; i < 4; i += 1) {
      assert(await session.sendTicket({ text: `ticket ${i}` }), `send ${i}`);
    }
    const ok = await session.checkStates();
    assert(ok, 'checkStates succeeded across split');
    assertEqual(session.state.message, null, 'no user-facing error on item GS capacity split');
    assertEqual(queriedBatches.length, 3, '4-id batch split into 4 -> 2 + 2');
    assert(session.state.sent.every((item) => item.stage === 'answered' && item.verdict?.kind === 'filed'), 'all 4 verdicts resolved');
  });

  await check('item GQ: PacketExpired refusal verdict parses cleanly and is final', async () => {
    const e2e = await loadJson('tests/vectors/e2e-v1.json');
    const ticketsVec = await loadJson('tests/vectors/ticket-channel-2026-11-21/tickets-v1.json');
    const phoneVec = e2e.devices.find((d) => d.name === 'phone');
    const tabletVec = e2e.devices.find((d) => d.name === 'tablet');
    const phonePub = fromBase64Url(phoneVec.e2eKey.kem);
    const phonePriv = await importVectorPrivateKey(phoneVec.privateKey, phonePub);

    const expCase = ticketsVec.sealed.cases.find((c) => c.name === 'tickets/verdict-expired');
    const opened = await openBox({
      box: expCase.box,
      context: boxContext.ticketResult('ticket-example-expired'),
      self: { deviceId: expCase.to[0].deviceId, privateKey: phonePriv, publicKey: phonePub },
      trusts: (from, key) => from === expCase.from.deviceId && toBase64Url(key) === tabletVec.e2eKey.kem,
    });
    assert(opened.ok, 'opened vector expired verdict box');
    const verdict = parseTicketVerdict(opened.payload, []);
    assertEqual(verdict.kind, 'refused', 'verdict kind refused');
    assertEqual(verdict.error, 'PacketExpired', 'error is PacketExpired');
    assert(verdict.detail.includes('2026-11-23T00:00:00Z'), 'detail preserved');
  });
}
