// Replays and exercises the remote folder consumer of FMSWEB-0018 (DEVICE-EXCHANGE 7.5, item AG,
// item DI, SHARE-SESSION O1-O3 and 1.2): sealedAccess verification, sftp-client normalization,
// host-key pinning, keyboard-interactive PIN proof, streaming download via showSaveFilePicker and
// fallback sink, chunked upload with partial cleanup, recursive copy, move/rename with root-escape
// guards, transparent reconnect preserving host-key failures, idle close and tab-unload leave().
// Plain ES module with no DOM: tests/folder.js runs it in a browser page, and `node tests/folder-replay.js`
// runs the same 14 checks directly.

import { boxContext, sealBox } from '../web/data/e2e/sealed-box.js';
import { toBase64Url } from '../web/data/e2e/bytes.js';
import { createMemorySink } from '../web/data/clipboard-sink.js';
import { createSftpClient, hasWasmSupport, SftpFailure } from '../web/data/sftp-client.js';
import { readSftpDescriptor } from '../web/data/sftp-descriptor.js';
import { createDirectoryModel } from '../web/app/directory.js';
import { createFolderSession, idleTunnelMs, resolveRemotePath, wireName } from '../web/app/folder-session.js';
import { log } from '../web/data/log.js';

export const replayChecks = 16;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  assert(actual === expected, `${message} (got ${actual}, expected ${expected})`);
}

async function freshKeys() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  return { privateKey: pair.privateKey, publicKey: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)) };
}

function fakeTunnelStream({ connectAnswer = () => ({ kind: 'frame', message: { type: 'connected' } }) } = {}) {
  const stream = {
    sentFrames: [],
    written: [],
    endedBytes: false,
    closed: false,
    sendFrame(message) {
      stream.sentFrames.push(message);
      return true;
    },
    async readFrame() {
      return connectAnswer();
    },
    async readBytes() {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return null;
    },
    async writeBytes(bytes) {
      stream.written.push(bytes.slice());
      return !stream.closed;
    },
    endBytes() {
      stream.endedBytes = true;
      return true;
    },
    close() {
      stream.closed = true;
    },
  };
  return stream;
}

// In-memory SFTP filesystem + bridge conforming to tools/sftp-wasm/main.go return shapes:
// JSON strings for control operations, Uint8Array for successful readChunk, JSON string on error.
function createFakeSftpBridge(initialFiles = {}, hooks = {}) {
  const dirs = new Set(['demo']);
  const files = new Map();
  for (const [path, data] of Object.entries(initialFiles)) {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join('/'));
    files.set(path, data instanceof Uint8Array ? data.slice() : new TextEncoder().encode(String(data)));
  }

  let nextHandle = 1;
  const openHandles = new Map();
  const state = { openConfigs: [], closedCount: 0, failNextList: null, failNextRead: null, failNextWrite: null, failNextOpen: null };

  const normalize = (path) => {
    if (!path || path === '.') return 'demo';
    return path.startsWith('demo/') || path === 'demo' ? path : `demo/${path}`;
  };

  function makeBridge() {
    return {
      open(configJSON) {
        const config = JSON.parse(configJSON);
        state.openConfigs.push(config);
        if (state.failNextOpen) {
          const failure = state.failNextOpen;
          state.failNextOpen = null;
          return Promise.resolve(JSON.stringify({ ok: false, code: failure.code, message: failure.message ?? failure.code }));
        }
        if (hooks.hostKeyFingerprint && config.hostKeyFingerprint !== hooks.hostKeyFingerprint) {
          return Promise.resolve(JSON.stringify({ ok: false, code: 'hostkey', message: 'host key mismatch' }));
        }
        if (config.keyboardInteractive) {
          if (config.answers?.[2] !== (hooks.pin ?? '1234')) {
            return Promise.resolve(JSON.stringify({ ok: false, code: 'auth', message: 'wrong pin' }));
          }
        } else if (hooks.password && config.password !== hooks.password) {
          return Promise.resolve(JSON.stringify({ ok: false, code: 'auth', message: 'wrong password' }));
        }
        return Promise.resolve(JSON.stringify({ ok: true }));
      },
      feed() {},
      transportClosed() {},
      takeOutgoing() { return null; },
      list(rawPath) {
        if (state.failNextList) {
          const failure = state.failNextList;
          state.failNextList = null;
          return Promise.resolve(JSON.stringify({ ok: false, code: failure.code, message: failure.message ?? failure.code }));
        }
        const dir = normalize(rawPath);
        if (!dirs.has(dir)) return Promise.resolve(JSON.stringify({ ok: false, code: 'sftp', message: 'not found' }));
        const entries = [];
        const seen = new Set();
        const prefix = `${dir}/`;
        for (const d of dirs) {
          if (!d.startsWith(prefix)) continue;
          const rest = d.slice(prefix.length);
          if (!rest.includes('/') && !seen.has(rest)) {
            seen.add(rest);
            entries.push({ name: rest, isDir: true, size: 0, modTime: 1700000000000 });
          }
        }
        for (const [f, data] of files) {
          if (!f.startsWith(prefix)) continue;
          const rest = f.slice(prefix.length);
          if (!rest.includes('/') && !seen.has(rest)) {
            seen.add(rest);
            entries.push({ name: rest, isDir: false, size: data.length, modTime: 1700000000000 });
          }
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        return Promise.resolve(JSON.stringify({ ok: true, entries }));
      },
      openRead(rawPath) {
        const p = normalize(rawPath);
        const data = files.get(p);
        if (!data) return Promise.resolve(JSON.stringify({ ok: false, code: 'sftp', message: 'no such file' }));
        const handle = nextHandle++;
        openHandles.set(handle, { kind: 'read', path: p, data });
        return Promise.resolve(JSON.stringify({ ok: true, handle, size: data.length }));
      },
      readChunk(handle, offset, length) {
        if (state.failNextRead) {
          const failure = state.failNextRead;
          state.failNextRead = null;
          return Promise.resolve(JSON.stringify({ ok: false, code: failure.code, message: failure.message ?? failure.code }));
        }
        const entry = openHandles.get(handle);
        if (!entry || entry.kind !== 'read') {
          return Promise.resolve(JSON.stringify({ ok: false, code: 'args', message: 'bad handle' }));
        }
        if (hooks.truncateRead && offset > 0) return Promise.resolve(new Uint8Array(0));
        return Promise.resolve(entry.data.slice(offset, Math.min(entry.data.length, offset + length)));
      },
      openWrite(rawPath) {
        const p = normalize(rawPath);
        const handle = nextHandle++;
        openHandles.set(handle, { kind: 'write', path: p, chunks: [] });
        files.set(p, new Uint8Array(0));
        return Promise.resolve(JSON.stringify({ ok: true, handle }));
      },
      writeChunk(handle, offset, bytes) {
        if (state.failNextWrite) {
          const failure = state.failNextWrite;
          state.failNextWrite = null;
          return Promise.resolve(JSON.stringify({ ok: false, code: failure.code, message: failure.message ?? failure.code }));
        }
        const entry = openHandles.get(handle);
        if (!entry || entry.kind !== 'write') {
          return Promise.resolve(JSON.stringify({ ok: false, code: 'args', message: 'bad handle' }));
        }
        entry.chunks.push({ offset, bytes: new Uint8Array(bytes) });
        const total = entry.chunks.reduce((max, item) => Math.max(max, item.offset + item.bytes.length), 0);
        const merged = new Uint8Array(total);
        for (const item of entry.chunks) merged.set(item.bytes, item.offset);
        files.set(entry.path, merged);
        return Promise.resolve(JSON.stringify({ ok: true }));
      },
      closeHandle(handle) {
        openHandles.delete(handle);
        return Promise.resolve(JSON.stringify({ ok: true }));
      },
      rename(fromRaw, toRaw) {
        const from = normalize(fromRaw);
        const to = normalize(toRaw);
        if (files.has(from)) {
          files.set(to, files.get(from));
          files.delete(from);
          return Promise.resolve(JSON.stringify({ ok: true }));
        }
        if (dirs.has(from)) {
          const oldPrefix = `${from}/`;
          for (const d of [...dirs]) {
            if (d === from || d.startsWith(oldPrefix)) {
              dirs.delete(d);
              dirs.add(to + d.slice(from.length));
            }
          }
          for (const [k, v] of [...files]) {
            if (k.startsWith(oldPrefix)) {
              files.delete(k);
              files.set(to + k.slice(from.length), v);
            }
          }
          return Promise.resolve(JSON.stringify({ ok: true }));
        }
        return Promise.resolve(JSON.stringify({ ok: false, code: 'sftp', message: 'no such file' }));
      },
      mkdir(rawPath) {
        const p = normalize(rawPath);
        if (dirs.has(p)) return Promise.resolve(JSON.stringify({ ok: false, code: 'sftp', message: 'already exists' }));
        dirs.add(p);
        return Promise.resolve(JSON.stringify({ ok: true }));
      },
      remove(rawPath) {
        const p = normalize(rawPath);
        if (!files.delete(p)) return Promise.resolve(JSON.stringify({ ok: false, code: 'sftp', message: 'no such file' }));
        return Promise.resolve(JSON.stringify({ ok: true }));
      },
      removeDir(rawPath) {
        const p = normalize(rawPath);
        if (!dirs.has(p)) return Promise.resolve(JSON.stringify({ ok: false, code: 'sftp', message: 'no such dir' }));
        const prefix = `${p}/`;
        if ([...files.keys()].some((k) => k.startsWith(prefix)) || [...dirs].some((d) => d.startsWith(prefix))) {
          return Promise.resolve(JSON.stringify({ ok: false, code: 'sftp', message: 'directory not empty' }));
        }
        dirs.delete(p);
        return Promise.resolve(JSON.stringify({ ok: true }));
      },
      close() {
        state.closedCount += 1;
        return Promise.resolve(JSON.stringify({ ok: true }));
      },
    };
  }

  return {
    state,
    files,
    dirs,
    SftpClient: () => createSftpClient({ load: () => makeBridge() }),
  };
}

async function buildWorld({ protection = null, includeBox = true, producerOnline = true, kind = 'sftp-share', descriptorFp = 'SHA256:RightFingerprint00000000000000000000000000', recordFp = descriptorFp, bridgeOptions = {}, initialFiles = { 'demo/hello.txt': 'hello world', 'demo/sub/inner.bin': new Uint8Array([1, 2, 3, 4]) } } = {}) {
  const selfKeys = await freshKeys();
  const peerKeys = await freshKeys();
  const self = { deviceId: 'self-browser-00000001', ...selfKeys };
  const peerId = 'peer-desktop-00000001';
  const resourceId = 'res-folder-0000000001';

  const accessPayload = {
    type: 'sftp',
    username: 'sftp-shared-user',
    password: 'SecretSftpPassword',
    hostKeyFingerprint: descriptorFp,
    root: '/demo',
  };
  const sealedAccess = includeBox
    ? (await sealBox({
      payload: accessPayload,
      context: boxContext.access(resourceId),
      sender: { deviceId: peerId, ...peerKeys },
      recipients: [{ deviceId: self.deviceId, publicKey: self.publicKey }],
    })).box
    : undefined;

  const resourceRecord = {
    resourceId,
    deviceId: peerId,
    name: 'Camera roll',
    kind,
    hostKeyFingerprint: recordFp,
    ...(protection ? { protection } : {}),
    ...(sealedAccess ? { sealedAccess } : {}),
  };

  const model = createDirectoryModel({ selfId: self.deviceId, selfKey: self.publicKey });
  model.applyDirectory({
    revision: 1,
    devices: [
      { deviceId: self.deviceId, deviceName: 'Browser', product: 'fms-web', presence: 'online', capabilities: ['e2e-v1', 'pin-v1'], e2eKey: { v: 1, kem: toBase64Url(self.publicKey) } },
      { deviceId: peerId, deviceName: 'Workstation', product: 'fms-windows', presence: producerOnline ? 'online' : 'offline', capabilities: ['e2e-v1'], e2eKey: { v: 1, kem: toBase64Url(peerKeys.publicKey) } },
    ],
    resources: [resourceRecord],
    broadcasts: [],
  });

  const streams = [];
  const account = {
    self: () => self,
    async openDataStream() {
      const stream = fakeTunnelStream();
      streams.push(stream);
      return { kind: 'welcome', stream };
    },
  };
  const fake = createFakeSftpBridge(initialFiles, { hostKeyFingerprint: descriptorFp, password: accessPayload.password, ...bridgeOptions });
  const savedCalls = [];
  const deps = {
    SftpClient: fake.SftpClient,
    save: (name, blob, type) => savedCalls.push({ name, blob, type }),
    savePicker: null,
    FileSink: () => createMemorySink(),
    hasWasm: () => true,
    wait: () => new Promise((resolve) => setTimeout(resolve, 0)),
  };

  return { self, peerId, resourceId, model, account, streams, fake, savedCalls, deps };
}

export async function runReplay(check) {
  const createdSessions = [];
  const track = (session) => {
    createdSessions.push(session);
    return session;
  };
  const cleanupSessions = () => {
    while (createdSessions.length > 0) createdSessions.pop().leave();
  };
  const makeSession = (args) => track(createFolderSession(args));
  const runCheck = (name, fn) => check(name, async () => {
    try {
      await fn();
    } finally {
      cleanupSessions();
    }
  });

  await runCheck('sftp-client: readChunk normalizes Uint8Array, parses JSON error string and wraps rejections', async () => {
    const client = createSftpClient({
      load: () => ({
        open: () => Promise.resolve('{"ok":true}'),
        readChunk: (handle) => {
          if (handle === 1) return Promise.resolve(new Uint8Array([9, 8, 7]));
          if (handle === 2) return Promise.resolve('{"ok":false,"code":"transport","message":"eof"}');
          return Promise.reject(new Error('bridge exploded'));
        },
      }),
    });
    assertEqual((await client.open({})).ok, true, 'json string parsed');
    const okChunk = await client.readChunk(1, 0, 3);
    assertEqual(okChunk.ok, true, 'Uint8Array ok');
    assertEqual([...okChunk.bytes].join(), '9,8,7', 'bytes kept');
    const errChunk = await client.readChunk(2, 0, 3);
    assertEqual(errChunk.ok, false, 'error JSON ok=false');
    assertEqual(errChunk.code, SftpFailure.TRANSPORT, 'error code preserved');
    const rejChunk = await client.readChunk(3, 0, 3);
    assertEqual(rejChunk.code, SftpFailure.ARGS, 'rejection mapped to args');
    assertEqual(hasWasmSupport({ WebAssembly: { instantiate() {} } }), true, 'hasWasmSupport true');
    assertEqual(hasWasmSupport({}), false, 'hasWasmSupport false');
  });

  await runCheck('open, list, enter subfolder, go up and refresh over tunnel + sealedAccess', async () => {
    const w = await buildWorld();
    const session = makeSession({ account: w.account, directory: w.model, dependencies: w.deps });
    assert(await session.open(w.resourceId), 'opened');
    assertEqual(w.streams.length, 1, 'one tunnel opened');
    assertEqual(w.streams[0].sentFrames[0].type, 'connect', 'connect sent');
    assertEqual(w.streams[0].sentFrames[0].resourceId, w.resourceId, 'resourceId matches');
    assertEqual(session.state.phase, 'open', 'phase open');
    assertEqual(session.state.entries.map((e) => e.name).join(), 'hello.txt,sub', 'root listed');
    assert(await session.enter('sub'), 'entered sub');
    assertEqual(session.state.path.join('/'), 'sub', 'path updated');
    assertEqual(session.state.entries.map((e) => e.name).join(), 'inner.bin', 'sub listed');
    assert(await session.goUp(), 'went up');
    assertEqual(session.state.path.length, 0, 'back at root');
    assert(await session.refresh(), 'refreshed');
  });

  await runCheck('host-key mismatch, descriptor/record mismatch and missing sealedAccess refuse cleanly', async () => {
    const mismatch = await buildWorld({
      descriptorFp: 'SHA256:DescriptorFp00000000000000000000000000000',
      bridgeOptions: { hostKeyFingerprint: 'SHA256:ActualServerFp0000000000000000000000000000' },
    });
    const s1 = makeSession({ account: mismatch.account, directory: mismatch.model, dependencies: mismatch.deps });
    assertEqual(await s1.open(mismatch.resourceId), false, 'wrong host key refused');
    assertEqual(s1.state.phase, 'failed', 'phase failed');
    assertEqual(s1.state.message.id, 'sealed-failed', 'sealed-failed shown');
    assertEqual(mismatch.fake.state.openConfigs.length, 1, 'no retry on host-key mismatch');

    const recordDiff = await buildWorld({
      descriptorFp: 'SHA256:DescriptorFp00000000000000000000000000000',
      recordFp: 'SHA256:DifferentRecordFp0000000000000000000000000',
    });
    const s2 = makeSession({ account: recordDiff.account, directory: recordDiff.model, dependencies: recordDiff.deps });
    assertEqual(await s2.open(recordDiff.resourceId), false, 'record vs box fp mismatch refused');
    assertEqual(s2.state.message.id, 'sealed-failed', 'sealed-failed on record fp diff');

    const onlineMissingBox = await buildWorld({ includeBox: false, producerOnline: true });
    const s3 = makeSession({ account: onlineMissingBox.account, directory: onlineMissingBox.model, dependencies: onlineMissingBox.deps });
    assertEqual(await s3.open(onlineMissingBox.resourceId), false, 'online missing box refused');
    assertEqual(s3.state.message.id, 'sealed-failed', 'online missing sealedAccess shows sealed-failed (not unavailable)');

    const offlineMissingBox = await buildWorld({ includeBox: false, producerOnline: false });
    const s4 = makeSession({ account: offlineMissingBox.account, directory: offlineMissingBox.model, dependencies: offlineMissingBox.deps });
    assertEqual(await s4.open(offlineMissingBox.resourceId), false, 'offline missing box refused');
    assertEqual(s4.state.message.id, 'unavailable', 'offline missing sealedAccess shows unavailable');
  });

  await runCheck('unknown protection scheme and missing WebAssembly are refused before any tunnel', async () => {
    const unknownProt = await buildWorld({ protection: { scheme: 'pin-v9' } });
    assertEqual(unknownProt.model.devices().find((d) => d.deviceId === unknownProt.peerId).resources[0].unknownProtection, true, 'directory flags unknown protection');
    const s1 = makeSession({ account: unknownProt.account, directory: unknownProt.model, dependencies: unknownProt.deps });
    assertEqual(await s1.open(unknownProt.resourceId), false, 'unknown protection refused');
    assertEqual(s1.state.message.id, 'format-unsupported', 'format-unsupported message');
    assertEqual(unknownProt.streams.length, 0, 'no tunnel opened');

    const noWasm = await buildWorld();
    const s2 = makeSession({ account: noWasm.account, directory: noWasm.model, dependencies: { ...noWasm.deps, hasWasm: () => false } });
    assertEqual(await s2.open(noWasm.resourceId), false, 'missing wasm refused');
    assertEqual(s2.state.message.key, 'devicesFolderNoWasm', 'devicesFolderNoWasm shown');
    assertEqual(noWasm.streams.length, 0, 'no tunnel opened without wasm');
  });

  await runCheck('PIN-protected root: wrong PIN stays in pin phase, right PIN sends keyboard-interactive proof without logging', async () => {
    const w = await buildWorld({ protection: { scheme: 'pin-v1' }, bridgeOptions: { pin: '4821' } });
    const session = makeSession({ account: w.account, directory: w.model, dependencies: w.deps });
    assertEqual(await session.open(w.resourceId), false, 'waits for PIN');
    assertEqual(session.state.phase, 'pin', 'pin phase');
    assertEqual(await session.submitPin('0000'), false, 'wrong PIN refused');
    assertEqual(session.state.phase, 'pin', 'stays in pin phase so user can retry');
    assertEqual(session.state.message.key, 'folderPinWrong', 'wrong PIN message');
    assert(await session.submitPin('4821'), 'right PIN opens');
    assertEqual(session.state.phase, 'open', 'open after proof');
    const cfg = w.fake.state.openConfigs.at(-1);
    assertEqual(cfg.keyboardInteractive, true, 'keyboard-interactive used');
    assertEqual(JSON.stringify(cfg.answers), JSON.stringify(['demo', 'SecretSftpPassword', '4821']), 'SHARE-SESSION 1.2 order');
    const logs = log.recent().lines.join('\n');
    assert(!logs.includes('4821') && !logs.includes('SecretSftpPassword'), 'no PIN or password in log');
  });

  await runCheck('download streams into showSaveFilePicker when available and cancels cleanly on AbortError', async () => {
    const w = await buildWorld({ initialFiles: { 'demo/big.bin': new Uint8Array(300000).fill(65) } });
    const written = [];
    let closed = false;
    let pickerCalls = 0;
    const session = makeSession({
      account: w.account,
      directory: w.model,
      dependencies: {
        ...w.deps,
        savePicker: async ({ suggestedName }) => {
          pickerCalls += 1;
          assertEqual(suggestedName, 'big.bin', 'suggested name');
          return {
            async createWritable() {
              return {
                async write(chunk) { written.push(chunk.slice()); },
                async close() { closed = true; },
                async abort() {},
              };
            },
          };
        },
      },
    });
    await session.open(w.resourceId);
    assert(await session.download({ name: 'big.bin', isDir: false }), 'downloaded via picker');
    assertEqual(pickerCalls, 1, 'picker invoked');
    assertEqual(closed, true, 'writable closed');
    assertEqual(written.reduce((n, c) => n + c.length, 0), 300000, 'all 300000 bytes streamed');
    assertEqual(w.savedCalls.length, 0, 'fallback saveBytes not called');
    assertEqual(session.state.notice.key, 'folderSaved', 'saved notice');

    // AbortError must cancel quietly without opening the remote file or showing an error.
    const abortSession = makeSession({
      account: w.account,
      directory: w.model,
      dependencies: {
        ...w.deps,
        savePicker: async () => {
          const err = new Error('cancelled');
          err.name = 'AbortError';
          throw err;
        },
      },
    });
    await abortSession.open(w.resourceId);
    assertEqual(await abortSession.download({ name: 'big.bin', isDir: false }), false, 'abort returns false');
    assertEqual(abortSession.state.message, null, 'no error on user cancel');
  });

  await runCheck('download fallback uses sink + saveBytes and rejects truncated reads cleanly', async () => {
    const w = await buildWorld();
    const session = makeSession({ account: w.account, directory: w.model, dependencies: w.deps });
    await session.open(w.resourceId);
    assert(await session.download({ name: 'hello.txt', isDir: false }), 'downloaded via fallback');
    assertEqual(w.savedCalls.length, 1, 'saveBytes called');
    assertEqual(w.savedCalls[0].name, 'hello.txt', 'filename');
    assertEqual(await w.savedCalls[0].blob.text(), 'hello world', 'exact content');

    const broken = await buildWorld({
      initialFiles: { 'demo/cut.bin': new Uint8Array(300000).fill(7) },
      bridgeOptions: { truncateRead: true },
    });
    const s2 = makeSession({ account: broken.account, directory: broken.model, dependencies: broken.deps });
    await s2.open(broken.resourceId);
    assertEqual(await s2.download({ name: 'cut.bin', isDir: false }), false, 'truncated read fails');
    assertEqual(broken.savedCalls.length, 0, 'partial file never handed to saveBytes');
    assertEqual(s2.state.message.key, 'folderDisconnected', 'error shown');
  });

  await runCheck('upload writes chunks and cleans up partial remote file on mid-upload failure', async () => {
    const w = await buildWorld();
    const session = makeSession({ account: w.account, directory: w.model, dependencies: w.deps });
    await session.open(w.resourceId);
    const up = { name: 'photo.jpg', async arrayBuffer() { return new Uint8Array([10, 20, 30]).buffer; } };
    assert(await session.upload([up]), 'upload succeeded');
    assertEqual([...w.fake.files.get('demo/photo.jpg')].join(), '10,20,30', 'uploaded bytes');
    assertEqual(session.state.notice.key, 'folderUploaded', 'uploaded notice');

    w.fake.state.failNextWrite = { code: 'sftp', message: 'disk full' };
    const failFile = { name: 'partial.bin', async arrayBuffer() { return new Uint8Array([1, 2, 3]).buffer; } };
    assertEqual(await session.upload([failFile]), false, 'failed upload returns false');
    assertEqual(w.fake.files.has('demo/partial.bin'), false, 'partial file removed from remote');
    assertEqual(session.state.message.key, 'folderSftpRefused', 'SFTP error shown');
  });

  await runCheck('copy file copies chunks, deletes partial on error, and rejects self-copy or root escape', async () => {
    const w = await buildWorld();
    const session = makeSession({ account: w.account, directory: w.model, dependencies: w.deps });
    await session.open(w.resourceId);
    assert(await session.copy({ name: 'hello.txt', isDir: false }, 'sub/copy.txt'), 'copied to subfolder');
    assertEqual(new TextDecoder().decode(w.fake.files.get('demo/sub/copy.txt')), 'hello world', 'copied bytes match');
    assertEqual(session.state.notice.key, 'folderCopied', 'copied notice');

    assertEqual(await session.copy({ name: 'hello.txt', isDir: false }, 'hello.txt'), false, 'self-copy refused');
    assertEqual(session.state.message.key, 'folderInvalidPath', 'invalid path message');
    assertEqual(await session.copy({ name: 'hello.txt', isDir: false }, '../../escape.txt'), false, 'root escape refused');

    w.fake.state.failNextWrite = { code: 'sftp', message: 'quota' };
    assertEqual(await session.copy({ name: 'hello.txt', isDir: false }, 'broken-copy.txt'), false, 'mid-copy failure');
    assertEqual(w.fake.files.has('demo/broken-copy.txt'), false, 'partial copy deleted');
  });

  await runCheck('copy directory recursively copies subtree and refuses copying folder into itself', async () => {
    const w = await buildWorld();
    const session = makeSession({ account: w.account, directory: w.model, dependencies: w.deps });
    await session.open(w.resourceId);
    assert(await session.copy({ name: 'sub', isDir: true }, 'sub-copy'), 'copied dir');
    assertEqual(w.fake.dirs.has('demo/sub-copy'), true, 'target dir created');
    assertEqual([...w.fake.files.get('demo/sub-copy/inner.bin')].join(), '1,2,3,4', 'nested file copied');
    assertEqual(await session.copy({ name: 'sub', isDir: true }, 'sub/nested'), false, 'copy into self refused');
    assertEqual(session.state.message.key, 'folderInvalidPath', 'invalid path on cycle');
  });

  await runCheck('move supports rename and subfolder move and blocks root escape or moving into self', async () => {
    const w = await buildWorld();
    const session = makeSession({ account: w.account, directory: w.model, dependencies: w.deps });
    await session.open(w.resourceId);
    assert(await session.move({ name: 'hello.txt', isDir: false }, 'sub/moved.txt'), 'moved to subfolder');
    assertEqual(w.fake.files.has('demo/hello.txt'), false, 'source gone');
    assertEqual(new TextDecoder().decode(w.fake.files.get('demo/sub/moved.txt')), 'hello world', 'target present');
    assertEqual(session.state.notice.key, 'folderMoved', 'moved notice');
    assertEqual(session.state.notice.values.name, 'sub/moved.txt', 'notice names destination');

    assertEqual(await session.move({ name: 'sub', isDir: true }, 'sub/child'), false, 'move into self refused');
    assertEqual(await session.move({ name: 'sub', isDir: true }, '../../outside'), false, 'root escape refused');
    assertEqual(resolveRemotePath(['sub'], '../other/file.txt'), 'other/file.txt', 'resolveRemotePath relative');
    assertEqual(resolveRemotePath(['sub'], '../../escape'), null, 'resolveRemotePath blocks escape');
    assertEqual(wireName('../evil'), 'evil', 'wireName strips path');
  });

  await runCheck('mkdir, remove, removeDir and SFTP refusal class work without reconnecting', async () => {
    const w = await buildWorld();
    const session = makeSession({ account: w.account, directory: w.model, dependencies: w.deps });
    await session.open(w.resourceId);
    assert(await session.mkdir('empty-dir'), 'mkdir');
    assertEqual(w.fake.dirs.has('demo/empty-dir'), true, 'dir created');
    assertEqual(await session.removeDir({ name: 'sub', isDir: true }), false, 'non-empty removeDir refused');
    assertEqual(session.state.message.key, 'folderSftpRefused', 'SFTP error shown');
    assertEqual(w.streams.length, 1, 'never reconnected on SFTP status');
    assert(await session.removeDir({ name: 'empty-dir', isDir: true }), 'empty dir removed');
    assert(await session.remove({ name: 'hello.txt', isDir: false }), 'file removed');
    assertEqual(w.fake.files.has('demo/hello.txt'), false, 'deleted');
  });

  await runCheck('transparent reconnect recovers from transport failure and never masks host-key mismatch', async () => {
    const w = await buildWorld();
    const session = makeSession({ account: w.account, directory: w.model, dependencies: w.deps });
    await session.open(w.resourceId);
    w.fake.state.failNextList = { code: 'transport', message: 'eof' };
    assert(await session.refresh(), 'refresh recovered via transparent reconnect');
    assertEqual(w.streams.length, 2, 'second tunnel opened');
    assertEqual(w.streams[0].closed, true, 'first tunnel released before new one');

    // Host-key mismatch on reconnect must stop with sealed-failed, never folderDisconnected.
    w.fake.state.failNextList = { code: 'transport', message: 'eof' };
    w.fake.state.failNextOpen = { code: 'hostkey', message: 'changed key' };
    assertEqual(await session.refresh(), false, 'hostkey on reconnect fails');
    assertEqual(session.state.phase, 'failed', 'phase failed');
    assertEqual(session.state.message.id, 'sealed-failed', 'sealed-failed preserved on reconnect failure');
  });

  await runCheck('idle window closes tunnel keeping resource, close clears resource, leave closes synchronously', async () => {
    let now = 1000;
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const timers = [];
    globalThis.setInterval = (fn) => {
      const id = timers.length + 1;
      timers.push(fn);
      return id;
    };
    globalThis.clearInterval = () => {};
    try {
      const w = await buildWorld();
      const session = makeSession({
        account: w.account,
        directory: w.model,
        dependencies: { ...w.deps, now: () => now },
      });
      await session.open(w.resourceId);
      now += idleTunnelMs + 1;
      timers[0]();
      await new Promise((resolve) => setTimeout(resolve, 10));
      assertEqual(session.state.phase, 'idle', 'idle phase after timeout');
      assertEqual(session.state.notice.key, 'folderClosedIdle', 'idle notice shown');
      assert(session.state.resource !== null, 'resource kept so Reopen works');
      assertEqual(w.streams[0].closed, true, 'tunnel closed');

      await session.close();
      assertEqual(session.state.resource, null, 'explicit close clears resource');

      assert(await session.open(w.resourceId), 'reopened');
      const liveStream = w.streams[1];
      session.leave();
      assertEqual(liveStream.endedBytes, true, 'leave sent empty half-close message synchronously');
      assertEqual(liveStream.closed, true, 'leave closed tunnel synchronously');
      assertEqual(session.state.resource, null, 'leave cleared state');
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  });

  await runCheck('sftp-descriptor: ANYWHERE-ACCESS 1.1 amendment M and DEVICE-EXCHANGE 1.34 item HO empty host list rules', () => {
    const sid = 'a3gPp-pvQPdQN7qwDDVbyQ';
    const fp = 'SHA256%3ARightFingerprint00000000000000000000000000';
    const base = `p=2222&u=user1&pw=Secret1&fp=${fp}`;
    const v2Tunnel = readSftpDescriptor(`FMSSFTP2:h=&${base}&x=relay.example%3A443&sid=${sid}`);
    assertEqual(v2Tunnel.ok, true, 'FMSSFTP2 empty h with x+sid valid');
    assertEqual(v2Tunnel.hosts.length, 0, 'empty hosts array');
    assertEqual(v2Tunnel.x, 'relay.example:443', 'x decoded');
    assertEqual(v2Tunnel.sid, sid, 'sid kept');
    const v2Drv = readSftpDescriptor(`FMSSFTP2:h=&${base}&drv=1`);
    assertEqual(v2Drv.ok, true, 'FMSSFTP2 empty h with drv=1 valid');
    assertEqual(v2Drv.drv, true, 'drv flag');
    assertEqual(readSftpDescriptor(`FMSSFTP2:h=&${base}`).ok, false, 'phone code with empty h alone refused');
    assertEqual(readSftpDescriptor(`FMSSFTP1:h=&${base}`).ok, false, 'FMSSFTP1 phone code with empty h refused');
    assertEqual(readSftpDescriptor(`FMSSFTP2:h=&${base}`, { fromRecord: true }).ok, true, 'record descriptor FMSSFTP2 empty h alone valid (item HO)');
    assertEqual(readSftpDescriptor(`FMSSFTP1:h=&${base}`, { fromRecord: true }).ok, true, 'record descriptor FMSSFTP1 empty h alone valid (item HO)');
    assertEqual(readSftpDescriptor(`FMSSFTP2:h=,192.168.1.5&${base}&drv=1`).ok, false, 'empty element in host list refused');
    assertEqual(readSftpDescriptor(`FMSSFTP3:h=192.168.1.5&${base}`).reason, 'newer-major', 'FMSSFTP3 newer-major');
  });

  await runCheck('folder-session opens access.descriptor with empty h through tunnel and refuses clear access or key-only login', async () => {
    const selfKeys = await freshKeys();
    const peerKeys = await freshKeys();
    const self = { deviceId: 'self-browser-00000001', ...selfKeys };
    const peerId = 'peer-phone-0000000001';
    const fp = 'SHA256:RightFingerprint00000000000000000000000000';
    const encodeDesc = (pwPart) => `FMSSFTP2:h=&p=2222&u=sftp-shared-user${pwPart}&fp=${encodeURIComponent(fp)}`;

    const makeSealed = async (resourceId, descriptor) => (await sealBox({
      payload: { descriptor, root: '/demo' },
      context: boxContext.access(resourceId),
      sender: { deviceId: peerId, ...peerKeys },
      recipients: [{ deviceId: self.deviceId, publicKey: self.publicKey }],
    })).box;

    const rEmpty = 'res-empty-host-000001';
    const rKeyOnly = 'res-key-only-00000002';
    const rClear = 'res-clear-access-0003';
    const model = createDirectoryModel({ selfId: self.deviceId, selfKey: self.publicKey });
    model.applyDirectory({
      revision: 1,
      devices: [
        { deviceId: self.deviceId, deviceName: 'Browser', product: 'fms-web', presence: 'online', capabilities: ['e2e-v1', 'pin-v1'], e2eKey: { v: 1, kem: toBase64Url(self.publicKey) } },
        { deviceId: peerId, deviceName: 'Phone', product: 'fms-android', presence: 'online', capabilities: ['e2e-v1'], e2eKey: { v: 1, kem: toBase64Url(peerKeys.publicKey) } },
      ],
      resources: [
        { resourceId: rEmpty, deviceId: peerId, name: 'Phone photos', kind: 'sftp-share', hostKeyFingerprint: fp, sealedAccess: await makeSealed(rEmpty, encodeDesc('&pw=SecretSftpPassword')) },
        { resourceId: rKeyOnly, deviceId: peerId, name: 'Key only', kind: 'sftp-share', hostKeyFingerprint: fp, sealedAccess: await makeSealed(rKeyOnly, encodeDesc('')) },
        { resourceId: rClear, deviceId: peerId, name: 'Unsealed', kind: 'sftp-share', hostKeyFingerprint: fp, access: { descriptor: encodeDesc('&pw=SecretSftpPassword') } },
      ],
      broadcasts: [],
    });

    const devView = model.devices().find((d) => d.deviceId === peerId);
    assertEqual(devView.resources.length, 3, 'all three resources are listed (never skipped)');
    assertEqual(devView.resources.find((r) => r.resourceId === rClear).unsealed, true, 'clear-access resource marked unsealed');

    const fake = createFakeSftpBridge({ 'demo/photo.jpg': 'img' }, { hostKeyFingerprint: fp, password: 'SecretSftpPassword' });
    const session = makeSession({
      account: {
        self: () => self,
        openDataStream: async () => ({ kind: 'welcome', stream: fakeTunnelStream() }),
      },
      directory: model,
      dependencies: { SftpClient: fake.SftpClient, hasWasm: () => true, wait: () => Promise.resolve() },
    });

    assertEqual(await session.open(rEmpty), true, 'empty-host access.descriptor opened through tunnel');
    assertEqual(session.state.entries.map((e) => e.name).join(','), 'photo.jpg', 'listed folder contents');

    assertEqual(await session.open(rKeyOnly), false, 'key-only descriptor refused');
    assertEqual(session.state.message.key, 'folderNoPassword', 'plain key-only refusal');

    assertEqual(await session.open(rClear), false, 'unsealed access refused');
    assertEqual(session.state.message.id, 'e2e-missing-peer', 'e2e-missing-peer refusal');
  });
}

// Direct Node execution (`node tests/folder-replay.js`).
const isMain = typeof process !== 'undefined' && Array.isArray(process.argv) && process.argv[1]?.replace(/\\/g, '/').endsWith('tests/folder-replay.js');
if (isMain) {
  let executed = 0;
  let failures = 0;
  await runReplay(async (name, fn) => {
    executed += 1;
    try {
      await fn();
      console.log(`ok ${name}`);
    } catch (error) {
      failures += 1;
      console.error(`FAIL ${name}: ${error?.stack ?? error}`);
    }
  });
  const ok = failures === 0 && executed === replayChecks;
  console.log(`REPLAY: ${ok ? 'PASS' : 'FAIL'} (${executed} of ${replayChecks}, ${failures} failed)`);
  if (!ok) process.exit(1);
}
