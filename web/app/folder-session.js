import { envelope } from '../data/exchange-frame.js';
import { boxContext, openBox } from '../data/e2e/sealed-box.js';
import { readSftpDescriptor } from '../data/sftp-descriptor.js';
import { createSftpClient, hasWasmSupport } from '../data/sftp-client.js';
import { createFileSink } from '../data/clipboard-sink.js';
import { saveBytes } from '../data/file-download.js';
import { log } from '../data/log.js';

// The folder consumer of FMSWEB-0018 (feature matrix rows 27-30): one folder resource of another
// device of the account, browsed through the exchange tunnel (DEVICE-EXCHANGE 7.5). The sealed
// access box of the record is opened once (item DI), the SSH host key is checked inside the wasm
// client against the opened descriptor's fingerprint only, and a protected root proves its PIN by
// SSH keyboard-interactive, the one method, with the answers of the SHARE-SESSION 1.2 amendment.
//
// Failure classes follow SHARE-SESSION O2: a transport failure reconnects transparently within a
// bounded retry (O1, O3 - one endpoint here, the tunnel, so no race), an auth refusal stops and
// asks, a host-key mismatch ends `sealed-failed` and never reconnects, an SFTP status is an
// ordinary result. An idle tunnel is closed by the page at the contract's ten minutes (item L).
//
// Never logged: the descriptor's password, the PIN, any answer of the challenge (item AI).

export const idleTunnelMs = 10 * 60 * 1000;
const chunkSize = 262144;
const reconnectAttempts = 2;
const pumpPauseMs = 15;
const idleCheckMs = 30 * 1000;
const maxCopyDepth = 32;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function joinPath(parts) {
  const joined = parts.filter((part) => part && part !== '.' && part !== '..').join('/');
  return joined || '.';
}

// A wire name on the tunnel: the base name only, the forms item BW refuses are sent nowhere.
export function wireName(name) {
  const base = String(name ?? '').split(/[\\/]/).pop().replace(/\p{Cc}/gu, '_');
  return base === '.' || base === '..' || base === '' ? '' : base;
}

// Resolves a relative or root-relative destination path inside the opened share root; returns null
// for an empty path, control characters, or any traversal that leaves the root.
export function resolveRemotePath(baseParts, input) {
  const raw = String(input ?? '').trim().replace(/\\/g, '/');
  if (!raw || /\p{Cc}/u.test(raw)) return null;
  const stack = raw.startsWith('/') ? [] : [...baseParts];
  for (const part of raw.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.length === 0 ? null : stack.join('/');
}

function isSameOrInside(sourcePath, targetPath) {
  return targetPath === sourcePath || targetPath.startsWith(`${sourcePath}/`);
}

function protectionKind(record) {
  if (record?.protection === undefined || record?.protection === null) return 'none';
  return record.protection?.scheme === 'pin-v1' ? 'pin-v1' : 'unknown';
}

// account: { self(), request(), openDataStream() } of the account session's control facade;
// directory: { resourceRecord(id), nameOf(id), trusts(from, fromKey), deviceOnline(id) } of the directory session.
export function createFolderSession({ account, directory, onChange = () => {}, dependencies = {} }) {
  const defaultSavePicker = typeof globalThis.showSaveFilePicker === 'function'
    ? (options) => globalThis.showSaveFilePicker(options)
    : null;
  const use = {
    SftpClient: createSftpClient,
    save: saveBytes,
    savePicker: defaultSavePicker,
    FileSink: createFileSink,
    hasWasm: () => hasWasmSupport(),
    now: () => Date.now(),
    wait: pause,
    ...dependencies,
  };

  const state = {
    phase: 'idle', // idle | pin | opening | open | failed
    resource: null, // { resourceId, name, deviceName, protected: boolean }
    path: [],
    entries: [],
    listing: false,
    busy: null,
    progress: null,
    message: null,
    notice: null,
  };

  // The live session: the wasm client, the tunnel stream, the opened descriptor and the PIN scope.
  let session = null;
  let generation = 0;

  function changed() {
    onChange(state);
  }

  function row(id, detail) {
    state.message = detail ? { kind: 'row', id, detail } : { kind: 'row', id };
  }

  function local(key, values = {}) {
    state.message = { kind: 'local', key, values };
  }

  function busy(name) {
    state.busy = name;
    state.message = null;
    changed();
  }

  function notePhase(phase) {
    state.phase = phase;
    changed();
  }

  function isDeviceOnline(deviceId) {
    if (typeof directory.deviceOnline === 'function') return Boolean(directory.deviceOnline(deviceId));
    return Boolean(directory.state?.devices?.some((device) => device.deviceId === deviceId && device.presence === 'online'));
  }

  // One failure class, one message (SHARE-SESSION O2): the host key ends `sealed-failed` and the
  // session is gone; auth asks again; transport is the wire; an SFTP status names the operation.
  function failMessage(outcome) {
    if (outcome.code === 'hostkey') row('sealed-failed');
    else if (outcome.code === 'auth') local('folderRefused');
    else if (outcome.code === 'transport') local('folderDisconnected');
    else if (outcome.code === 'local-write') local('folderSaveFailed');
    else local('folderSftpRefused', { code: String(outcome.code ?? 'sftp') });
  }

  async function openDescriptor(record, resourceId) {
    const self = account.self();
    if (!self) {
      local('folderNotConnected');
      return null;
    }
    const box = record.sealedAccess;
    if (!box || typeof box !== 'object') {
      // A clear `access` came from a peer without sealing capability (item DP), never opened here.
      if (record.access && typeof record.access === 'object') {
        row('e2e-missing-peer');
        return null;
      }
      // The server holds `access` and its box only while the producer is online (item DI, 7.9).
      row(isDeviceOnline(record.deviceId) ? 'sealed-failed' : 'unavailable');
      return null;
    }
    const opened = await openBox({
      box,
      context: boxContext.access(resourceId),
      self,
      trusts: (from, fromKey) => directory.trusts(from, fromKey),
    });
    if (!opened.ok) {
      row('sealed-failed');
      return null;
    }
    const raw = opened.payload;
    let payload = null;
    if (typeof raw?.descriptor === 'string') {
      // DEVICE-EXCHANGE 6.2 & 1.34 item HO: `access.descriptor` (`FMSSFTP1`/`FMSSFTP2`, empty `h=` allowed).
      const parsed = readSftpDescriptor(raw.descriptor, { fromRecord: true });
      if (!parsed.ok) {
        row('sealed-failed');
        return null;
      }
      if (parsed.password === null) {
        local('folderNoPassword');
        return null;
      }
      payload = {
        type: 'sftp',
        hosts: parsed.hosts,
        port: parsed.port,
        username: parsed.username,
        password: parsed.password,
        hostKeyFingerprint: parsed.hostKeyFingerprint,
        root: typeof raw.root === 'string' ? raw.root : (typeof record.root === 'string' ? record.root : '/'),
      };
    } else if (raw?.type === 'sftp' && typeof raw.username === 'string' && typeof raw.password === 'string'
      && typeof raw.hostKeyFingerprint === 'string' && typeof raw.root === 'string') {
      payload = raw;
    } else {
      row('sealed-failed');
      return null;
    }
    // Item DI: the record's own fingerprint is the identity; a record whose open fingerprint
    // differs is not attached and shows `sealed-failed`.
    if (typeof record.hostKeyFingerprint === 'string' && record.hostKeyFingerprint !== payload.hostKeyFingerprint) {
      row('sealed-failed');
      return null;
    }
    return payload;
  }

  // The tunnel of one session: the data stream, `connect`, then bytes both ways until either side
  // ends. Returns { ok: true, stream } or { ok: false, code } with the message already set.
  async function openTunnel(resourceId) {
    const opened = await account.openDataStream();
    if (opened.kind !== 'welcome') {
      if (opened.kind === 'refused') {
        row(String(opened.reason ?? 'unavailable'));
        return { ok: false, code: 'refused' };
      }
      if (opened.kind === 'not-connected') {
        local('folderNotConnected');
        return { ok: false, code: 'not-connected' };
      }
      row('unreachable');
      return { ok: false, code: 'transport' };
    }
    const stream = opened.stream;
    if (!stream.sendFrame(envelope('connect', { resourceId }))) {
      local('folderNotConnected');
      stream.close();
      return { ok: false, code: 'transport' };
    }
    const answer = await stream.readFrame();
    if (answer.kind !== 'frame' || answer.message.type !== 'connected') {
      if (answer.kind === 'frame' && answer.message.type === 'refused') {
        row(String(answer.message.reason ?? 'unavailable'));
        stream.close();
        return { ok: false, code: 'refused' };
      }
      local('folderUnreachableTunnel');
      stream.close();
      return { ok: false, code: 'transport' };
    }
    return { ok: true, stream };
  }

  function sshConfig(descriptor, record, pin) {
    const rootName = descriptor.root.replace(/^\/+/, '').replace(/\/+$/, '');
    return {
      hostKeyFingerprint: descriptor.hostKeyFingerprint,
      username: descriptor.username,
      password: descriptor.password,
      keyboardInteractive: protectionKind(record) === 'pin-v1',
      answers: [rootName, descriptor.password, pin],
      root: descriptor.root,
    };
  }

  // Opens the whole live session: tunnel, wasm client, SSH handshake with the pin of the opened
  // descriptor. The PIN never leaves this closure and the config string it rode in on.
  async function startSession(descriptor, record, resourceId, pin) {
    const tunnel = await openTunnel(resourceId);
    if (!tunnel.ok) return { ok: false, code: tunnel.code };
    const stream = tunnel.stream;
    const sftp = use.SftpClient();
    const mine = generation;
    let ended = false;
    const stopPumps = async () => {
      if (ended) return;
      ended = true;
      await sftp.transportClosed();
      stream.close();
    };
    void (async () => {
      try {
        for (;;) {
          const bytes = await stream.readBytes();
          if (bytes === null) break;
          await sftp.feed(bytes);
          if (mine !== generation) return;
        }
        if (mine === generation) await sftp.transportClosed();
      } catch (error) {
        log.info(`folder incoming pump ended (${error && error.name})`);
      }
    })();
    void (async () => {
      try {
        for (;;) {
          if (mine !== generation || stream.closed || ended) return;
          const outgoing = await sftp.takeOutgoing();
          if (outgoing && outgoing.length > 0) {
            if (!await stream.writeBytes(outgoing)) return;
          } else {
            await use.wait(pumpPauseMs);
          }
        }
      } catch (error) {
        log.info(`folder outgoing pump ended (${error && error.name})`);
      }
    })();
    const opened = await sftp.open(sshConfig(descriptor, record, pin));
    if (!opened.ok) {
      generation += 1;
      await stopPumps();
      if (opened.code === 'hostkey') {
        row('sealed-failed');
        return { ok: false, code: 'hostkey' };
      }
      if (opened.code === 'auth') {
        local(protectionKind(record) === 'pin-v1' ? 'folderPinWrong' : 'folderRefused');
        return { ok: false, code: 'auth' };
      }
      local('folderUnreachableTunnel');
      return { ok: false, code: 'transport' };
    }
    const live = {
      sftp,
      stream,
      descriptor,
      record,
      pin,
      lastActivity: use.now(),
      timer: setInterval(() => {
        if (use.now() - live.lastActivity > idleTunnelMs) {
          log.info('folder tunnel closed after the idle window');
          void shutdown('idle');
        }
      }, idleCheckMs),
    };
    return { ok: true, live };
  }

  async function releaseLive(live) {
    clearInterval(live.timer);
    try {
      await live.sftp.close();
    } catch (error) {
      log.info(`folder sftp close ended (${error && error.name})`);
    }
    if (live.stream && !live.stream.closed) {
      live.stream.endBytes();
      live.stream.close();
    }
  }

  async function shutdown(reason = 'reset') {
    generation += 1;
    const live = session;
    session = null;
    state.phase = 'idle';
    state.path = [];
    state.entries = [];
    state.listing = false;
    state.busy = null;
    state.progress = null;
    if (live) await releaseLive(live);
    if (reason === 'idle') {
      state.notice = { key: 'folderClosedIdle' };
      changed();
    } else if (reason === 'close') {
      state.resource = null;
      state.message = null;
      state.notice = null;
      changed();
    }
  }

  // Synchronous cleanup on tab unload (`pagehide`): closes the tunnel socket at once without
  // awaiting the wasm close promise so no open tunnel lingers after the tab goes away.
  function leave() {
    generation += 1;
    const live = session;
    session = null;
    state.phase = 'idle';
    state.path = [];
    state.entries = [];
    state.listing = false;
    state.busy = null;
    state.progress = null;
    state.resource = null;
    state.message = null;
    state.notice = null;
    if (live) {
      clearInterval(live.timer);
      if (live.stream && !live.stream.closed) {
        live.stream.endBytes();
        live.stream.close();
      }
      Promise.resolve(live.sftp.close()).catch((error) => log.info(`folder close on leave (${error && error.name})`));
    }
  }

  // Runs one operation, reconnecting transparently once inside the bounded retry when the wire
  // fails under it (SHARE-SESSION O1, O3). A host-key or auth failure never reconnects.
  async function runOp(work) {
    for (let attempt = 0; ; attempt += 1) {
      if (!session) return { ok: false, code: 'args' };
      session.lastActivity = use.now();
      let outcome;
      try {
        outcome = await work(session);
      } catch (error) {
        log.warn(`folder operation failed (${error && error.name})`);
        outcome = { ok: false, code: 'transport' };
      }
      if (outcome.ok || outcome.code !== 'transport' || attempt >= reconnectAttempts) return outcome;
      const live = session;
      session = null;
      generation += 1;
      await releaseLive(live);
      const again = await startSession(live.descriptor, live.record, live.resource.resourceId, live.pin);
      if (!again.ok) {
        await shutdown('reset');
        state.phase = 'failed';
        changed();
        return { ok: false, code: again.code };
      }
      session = again.live;
      session.resource = live.resource;
      state.notice = null;
    }
  }

  function currentPath(extra) {
    return extra === undefined ? joinPath(state.path) : joinPath([...state.path, extra]);
  }

  async function loadList() {
    state.listing = true;
    changed();
    const outcome = await runOp((live) => live.sftp.list(currentPath()));
    state.listing = false;
    if (!outcome.ok) {
      failMessage(outcome);
      changed();
      return false;
    }
    state.entries = outcome.entries;
    state.message = null;
    changed();
    return true;
  }

  // Opens one folder resource of the directory. A protected root asks for its PIN first (item AG);
  // the typed PIN lives for this folder session only and is never kept at rest by this release.
  async function open(resourceId, { pin = '' } = {}) {
    const record = directory.resourceRecord(resourceId);
    if (!record) {
      local('folderGone');
      changed();
      return false;
    }
    if (record.kind !== 'sftp-share') {
      local('folderNoSupport');
      changed();
      return false;
    }
    const protection = protectionKind(record);
    const resource = Object.freeze({
      resourceId,
      name: typeof record.name === 'string' && record.name ? record.name : resourceId,
      deviceName: directory.nameOf(record.deviceId) || record.deviceId,
      protected: protection !== 'none',
    });
    if (!use.hasWasm()) {
      await shutdown('reset');
      state.resource = resource;
      state.notice = null;
      local('devicesFolderNoWasm');
      state.phase = 'failed';
      changed();
      return false;
    }
    if (protection === 'unknown') {
      await shutdown('reset');
      state.resource = resource;
      state.notice = null;
      row('format-unsupported');
      state.phase = 'failed';
      changed();
      return false;
    }
    await shutdown('reset');
    state.notice = null;
    state.resource = resource;
    busy('opening');
    if (protection === 'pin-v1' && !pin) {
      state.busy = null;
      notePhase('pin');
      return false;
    }
    notePhase('opening');
    const descriptor = await openDescriptor(record, resourceId);
    if (!descriptor) {
      state.busy = null;
      state.phase = 'failed';
      changed();
      return false;
    }
    const started = await startSession(descriptor, record, resourceId, pin);
    if (!started.ok) {
      state.busy = null;
      state.phase = started.code === 'auth' && protection === 'pin-v1' ? 'pin' : 'failed';
      changed();
      return false;
    }
    session = started.live;
    session.resource = state.resource;
    state.path = [];
    state.phase = 'open';
    state.busy = null;
    state.message = null;
    if (protection === 'pin-v1') directory.markAttached?.(resourceId);
    changed();
    return loadList();
  }

  async function enter(name) {
    if (state.phase !== 'open') return false;
    state.path = [...state.path, name];
    changed();
    return loadList();
  }

  async function goUp() {
    if (state.phase !== 'open' || state.path.length === 0) return false;
    state.path = state.path.slice(0, -1);
    changed();
    return loadList();
  }

  function refresh() {
    if (state.phase !== 'open') return Promise.resolve(false);
    return loadList();
  }

  async function abortSaveTarget(writable, sink) {
    if (writable) {
      try {
        await writable.abort();
      } catch (error) {
        log.info(`save stream abort failed (${error && error.name})`);
      }
    }
    if (sink) await sink.abort();
  }

  // Row 28: one file, streamed through the tunnel; saved by showSaveFilePicker where available,
  // or streamed through a file sink into saveBytes elsewhere.
  async function download(entry) {
    if (state.phase !== 'open') return false;
    const name = wireName(entry?.name);
    if (!name) return false;
    let fileHandle = null;
    if (typeof use.savePicker === 'function') {
      try {
        fileHandle = await use.savePicker({ suggestedName: name });
      } catch (error) {
        if (error?.name === 'AbortError') return false;
        log.info(`save picker unavailable (${error && error.name})`);
      }
    }
    busy('download');
    const outcome = await runOp(async (live) => {
      const opened = await live.sftp.openRead(currentPath(name));
      if (!opened.ok) return opened;
      let writable = null;
      let sink = null;
      try {
        if (fileHandle) writable = await fileHandle.createWritable();
        else sink = await use.FileSink();
      } catch (error) {
        log.warn(`save destination could not be opened (${error && error.name})`);
        await live.sftp.closeHandle(opened.handle);
        return { ok: false, code: 'local-write' };
      }
      let done = 0;
      state.progress = { done: 0, total: opened.size };
      changed();
      while (done < opened.size) {
        const chunk = await live.sftp.readChunk(opened.handle, done, chunkSize);
        if (!chunk.ok) {
          await live.sftp.closeHandle(opened.handle);
          await abortSaveTarget(writable, sink);
          return chunk;
        }
        const bytes = chunk.bytes;
        if (!bytes || bytes.byteLength === 0) break;
        try {
          if (writable) await writable.write(bytes);
          else await sink.write(bytes);
        } catch (error) {
          log.warn(`save write failed (${error && error.name})`);
          await live.sftp.closeHandle(opened.handle);
          await abortSaveTarget(writable, sink);
          return { ok: false, code: 'local-write' };
        }
        done += bytes.byteLength;
        state.progress = { done, total: opened.size };
        changed();
      }
      await live.sftp.closeHandle(opened.handle);
      if (done !== opened.size) {
        await abortSaveTarget(writable, sink);
        return { ok: false, code: 'transport' };
      }
      try {
        if (writable) {
          await writable.close();
        } else {
          const blob = await sink.finish('application/octet-stream');
          use.save(name, blob, 'application/octet-stream');
          await sink.discard();
        }
      } catch (error) {
        log.warn(`save close failed (${error && error.name})`);
        await abortSaveTarget(writable, sink);
        return { ok: false, code: 'local-write' };
      }
      return { ok: true };
    });
    state.busy = null;
    state.progress = null;
    if (!outcome.ok) {
      failMessage(outcome);
      changed();
      return false;
    }
    state.notice = { key: 'folderSaved', values: { name } };
    changed();
    return true;
  }

  // Row 29: upload by the picked or dropped files, in order; cleans up a partial target on error.
  async function upload(files) {
    if (state.phase !== 'open' || !Array.isArray(files) || files.length === 0) return false;
    busy('upload');
    let sent = 0;
    for (const file of files) {
      const name = wireName(file.name);
      if (!name) continue;
      const bytes = new Uint8Array(await file.arrayBuffer());
      const targetPath = currentPath(name);
      const outcome = await runOp(async (live) => {
        const opened = await live.sftp.openWrite(targetPath);
        if (!opened.ok) return opened;
        state.progress = { done: 0, total: bytes.length };
        changed();
        let failed = null;
        for (let at = 0; at < bytes.length; at += chunkSize) {
          const slice = bytes.subarray(at, Math.min(bytes.length, at + chunkSize));
          const writeOutcome = await live.sftp.writeChunk(opened.handle, at, slice);
          if (!writeOutcome.ok) {
            failed = writeOutcome;
            break;
          }
          state.progress = { done: at + slice.length, total: bytes.length };
          changed();
        }
        const closeOutcome = await live.sftp.closeHandle(opened.handle);
        if (failed || !closeOutcome.ok) {
          await live.sftp.remove(targetPath);
          return failed ?? closeOutcome;
        }
        return { ok: true };
      });
      if (!outcome.ok) {
        state.busy = null;
        state.progress = null;
        failMessage(outcome);
        changed();
        return false;
      }
      sent += 1;
    }
    state.busy = null;
    state.progress = null;
    state.notice = { key: 'folderUploaded', values: { count: sent } };
    await loadList();
    return true;
  }

  async function copyFile(live, sourcePath, targetPath) {
    const readOpened = await live.sftp.openRead(sourcePath);
    if (!readOpened.ok) return readOpened;
    const writeOpened = await live.sftp.openWrite(targetPath);
    if (!writeOpened.ok) {
      await live.sftp.closeHandle(readOpened.handle);
      return writeOpened;
    }
    let offset = 0;
    let failed = null;
    while (offset < readOpened.size) {
      const chunk = await live.sftp.readChunk(readOpened.handle, offset, chunkSize);
      if (!chunk.ok) {
        failed = chunk;
        break;
      }
      const bytes = chunk.bytes;
      if (!bytes || bytes.byteLength === 0) break;
      const written = await live.sftp.writeChunk(writeOpened.handle, offset, bytes);
      if (!written.ok) {
        failed = written;
        break;
      }
      offset += bytes.byteLength;
    }
    await live.sftp.closeHandle(readOpened.handle);
    const closedWrite = await live.sftp.closeHandle(writeOpened.handle);
    if (!failed && offset !== readOpened.size) failed = { ok: false, code: 'transport' };
    if (failed || !closedWrite.ok) {
      await live.sftp.remove(targetPath);
      return failed ?? closedWrite;
    }
    return { ok: true };
  }

  async function copyDir(live, sourcePath, targetPath, depth = 0) {
    if (depth > maxCopyDepth) return { ok: false, code: 'args' };
    const made = await live.sftp.mkdir(targetPath);
    if (!made.ok) return made;
    const listed = await live.sftp.list(sourcePath);
    if (!listed.ok) return listed;
    for (const child of listed.entries) {
      const childName = wireName(child.name);
      if (!childName) continue;
      const childSource = `${sourcePath}/${childName}`;
      const childTarget = `${targetPath}/${childName}`;
      const childOutcome = child.isDir
        ? await copyDir(live, childSource, childTarget, depth + 1)
        : await copyFile(live, childSource, childTarget);
      if (!childOutcome.ok) return childOutcome;
    }
    return { ok: true };
  }

  async function mutate(action, work, notice) {
    busy(action);
    const outcome = await runOp(work);
    state.busy = null;
    if (!outcome.ok) {
      failMessage(outcome);
      changed();
      return false;
    }
    state.notice = notice;
    await loadList();
    return true;
  }

  function act(action, entry) {
    if (state.phase !== 'open') return Promise.resolve(false);
    const name = wireName(entry?.name);
    if (!name) return Promise.resolve(false);
    const path = currentPath(name);
    const noticeKey = action === 'mkdir' ? 'folderMade' : 'folderDeleted';
    return mutate(action, (live) => {
      if (action === 'remove') return live.sftp.remove(path);
      if (action === 'removeDir') return live.sftp.removeDir(path);
      if (action === 'mkdir') return live.sftp.mkdir(path);
      return Promise.resolve({ ok: false, code: 'args' });
    }, { key: noticeKey, values: { name } });
  }

  function move(entry, destination) {
    if (state.phase !== 'open') return Promise.resolve(false);
    const name = wireName(entry?.name);
    const source = name ? currentPath(name) : '';
    const target = resolveRemotePath(state.path, destination);
    if (!source || !target || isSameOrInside(source, target)) {
      local('folderInvalidPath');
      changed();
      return Promise.resolve(false);
    }
    return mutate('move', (live) => live.sftp.rename(source, target), { key: 'folderMoved', values: { name: target } });
  }

  function copy(entry, destination) {
    if (state.phase !== 'open') return Promise.resolve(false);
    const name = wireName(entry?.name);
    const source = name ? currentPath(name) : '';
    const target = resolveRemotePath(state.path, destination);
    if (!source || !target || isSameOrInside(source, target)) {
      local('folderInvalidPath');
      changed();
      return Promise.resolve(false);
    }
    return mutate('copy', (live) => (entry.isDir ? copyDir(live, source, target) : copyFile(live, source, target)), {
      key: 'folderCopied',
      values: { name: target },
    });
  }

  return Object.freeze({
    state,

    open(resourceId, options) {
      return open(resourceId, options);
    },

    submitPin(pin) {
      const target = state.resource;
      if (state.phase !== 'pin' || !target) return Promise.resolve(false);
      return open(target.resourceId, { pin: String(pin ?? '') });
    },

    cancelPin() {
      if (state.phase !== 'pin') return;
      state.phase = 'idle';
      state.resource = null;
      state.message = null;
      changed();
    },

    enter,
    goUp,
    refresh,
    download,
    upload,
    copy,
    move,
    rename(entry, newName) {
      return move(entry, newName);
    },
    remove(entry) {
      return act('remove', entry);
    },
    removeDir(entry) {
      return act('removeDir', entry);
    },
    mkdir(name) {
      return act('mkdir', { name });
    },

    close() {
      return shutdown('close');
    },

    leave,

    dismiss() {
      state.message = null;
      state.notice = null;
      changed();
    },
  });
}
