import { ticketProjectsGetEnvelope, ticketPutEnvelope, ticketStateEnvelope } from '../data/account-stream.js';
import { createSegmentSealer, deriveTicketValueKey, sealedSizeOf } from '../data/e2e/clipboard-segments.js';
import { boxContext, openBox, sealBox } from '../data/e2e/sealed-box.js';
import { createSha256 } from '../data/e2e/sha256.js';
import { log } from '../data/log.js';
import {
  buildTicketManifest,
  DEFAULT_TICKET_BYTES,
  DEFAULT_TICKET_BYTES_PER_ACCOUNT,
  DEFAULT_TICKETS_PER_ACCOUNT,
  DEFAULT_TTL_SECONDS,
  hasWordsOrVoice,
  inferAttachmentRole,
  MAX_TICKET_FILES,
  MAX_TICKET_PAYLOAD_BYTES,
  newPacketId,
  parseTicketProjects,
  parseTicketVerdict,
  sanitizeTicketFileName,
  shortPacketHash,
  validProjectKey,
} from './ticket-packet.js';

// Browser sender session for the sealed TICKET channel (DEVICE-EXCHANGE 1.20/1.21/1.23/1.32,
// TICKET-CHANNEL-2026-11-23.md, items FC-FD, GI-GS, HL). Never declares role `ticket-inbox`.

export const ticketsFeature = 'tickets';
export const sealedFeature = 'sealed';
export const ticketSliceSize = 1048576;
export const maxStateBatchIds = 64;

function readLimits(welcome) {
  return Object.freeze({
    ticketBytes: Number.isSafeInteger(welcome?.ticketBytes) && welcome.ticketBytes > 0
      ? welcome.ticketBytes
      : DEFAULT_TICKET_BYTES,
    ticketsPerAccount: Number.isSafeInteger(welcome?.ticketsPerAccount) && welcome.ticketsPerAccount > 0
      ? welcome.ticketsPerAccount
      : DEFAULT_TICKETS_PER_ACCOUNT,
    ticketBytesPerAccount: Number.isSafeInteger(welcome?.ticketBytesPerAccount) && welcome.ticketBytesPerAccount > 0
      ? welcome.ticketBytesPerAccount
      : DEFAULT_TICKET_BYTES_PER_ACCOUNT,
  });
}

async function readAttachmentBytes(file) {
  if (file?.bytes instanceof Uint8Array) return file.bytes;
  if (typeof file?.arrayBuffer === 'function') return new Uint8Array(await file.arrayBuffer());
  return new Uint8Array(0);
}

function summarizePreview(text, files) {
  const trimmed = String(text ?? '').trim();
  if (trimmed) return trimmed.length > 120 ? `${trimmed.slice(0, 117)}..` : trimmed;
  if (Array.isArray(files) && files.length > 0) return files[0].name;
  return '';
}

export function createTicketSession({
  account,
  directory,
  onChange = () => {},
  makePacketId = newPacketId,
  now = () => Date.now(),
}) {
  const state = {
    supported: false,
    hasInboxRole: false,
    receivers: [],
    untrustedInbox: [],
    limits: readLimits(null),
    projects: [],
    projectsLoaded: false,
    projectsLoading: false,
    busy: null,
    progress: null,
    pendingRetry: null,
    sent: [],
    message: null,
    notice: null,
  };

  let projectsInFlight = false;
  let reported = 0;

  function changed() {
    onChange(state);
  }

  function setTicketRow(id) {
    state.message = { kind: 'ticket', id };
  }

  function setAccountRow(id) {
    state.message = { kind: 'row', id };
  }

  function setLocal(key, values = {}) {
    state.message = { kind: 'local', key, values };
  }

  function isSupported() {
    const welcome = account.welcome();
    if (!welcome || !Array.isArray(welcome.features)) return false;
    if (account.accountKind() === 'guest') return false;
    return welcome.features.includes(sealedFeature) && welcome.features.includes(ticketsFeature);
  }

  function syncReceivers() {
    const devices = Array.isArray(directory?.state?.devices) ? directory.state.devices : [];
    const inboxDevices = devices.filter((dev) => !dev.self && dev.ticketInbox === true);
    state.hasInboxRole = inboxDevices.length > 0;
    state.receivers = Object.freeze(inboxDevices.filter((dev) => dev.state === null));
    state.untrustedInbox = Object.freeze(inboxDevices.filter((dev) => dev.state !== null));
  }

  function stepProgress(done) {
    const total = state.progress?.total ?? 0;
    state.progress = { done, total };
    if (done - reported < ticketSliceSize && done < total) return;
    reported = done;
    changed();
  }

  function upsertSentEntry(entry) {
    const idx = state.sent.findIndex((item) => item.packetId === entry.packetId);
    const next = [...state.sent];
    if (idx >= 0) next[idx] = Object.freeze({ ...next[idx], ...entry });
    else next.unshift(Object.freeze(entry));
    state.sent = Object.freeze(next);
  }

  function projectNameFor(key) {
    if (!key) return '';
    return state.projects.find((item) => item.key === key)?.name ?? key;
  }

  async function fetchProjects({ announce = false } = {}) {
    if (projectsInFlight || !isSupported() || !state.hasInboxRole) return false;
    projectsInFlight = true;
    state.projectsLoading = true;
    if (announce) {
      state.message = null;
      state.notice = null;
    }
    changed();
    try {
      const reply = await account.request(ticketProjectsGetEnvelope(), 'ticket-projects');
      if (!reply) {
        if (announce) setLocal('ticketBroken');
        return false;
      }
      if (reply.kind === 'refused') {
        if (reply.reason === 'not-found') {
          state.projects = Object.freeze([]);
          state.projectsLoaded = true;
          if (announce) state.notice = { key: 'ticketProjectsFallback' };
          return true;
        }
        setTicketRow(reply.reason);
        return false;
      }
      const self = account.self();
      const box = reply.message?.box;
      if (!self || !box) {
        if (announce) setAccountRow('sealed-failed');
        return false;
      }
      const opened = await openBox({
        box,
        context: boxContext.ticketProjects,
        self,
        trusts: (from, fromKey) => directory.trusts(from, fromKey),
      });
      if (!opened.ok) {
        setAccountRow('sealed-failed');
        return false;
      }
      state.projects = parseTicketProjects(opened.payload);
      state.projectsLoaded = true;
      if (announce) state.notice = { key: 'ticketProjectsRefreshed', values: { count: state.projects.length } };
      return true;
    } finally {
      projectsInFlight = false;
      state.projectsLoading = false;
      changed();
    }
  }

  async function stagePacket({ text = '', project = '', files = [] }) {
    const self = account.self();
    if (!self) {
      setLocal('ticketBroken');
      return null;
    }
    const trimmedProject = String(project ?? '').trim();
    if (trimmedProject && !validProjectKey(trimmedProject)) {
      setLocal('ticketProjectKeyInvalid');
      return null;
    }
    const rawFiles = [...(files ?? [])];
    if (rawFiles.length > MAX_TICKET_FILES) {
      setLocal('ticketTooManyFiles');
      return null;
    }

    const usedNames = new Set();
    const manifestFiles = [];
    const payloadChunks = [];
    let totalClearPayloadBytes = 0;

    for (const file of rawFiles) {
      const bytes = await readAttachmentBytes(file);
      totalClearPayloadBytes += bytes.length;
      if (totalClearPayloadBytes > MAX_TICKET_PAYLOAD_BYTES) {
        setLocal('ticketTooLarge');
        return null;
      }
      const name = sanitizeTicketFileName(file?.name ?? 'attachment', usedNames);
      const mimeType = typeof file?.type === 'string' && file.type.trim()
        ? file.type.trim()
        : (typeof file?.mimeType === 'string' && file.mimeType.trim() ? file.mimeType.trim() : 'application/octet-stream');
      const role = file?.role ?? inferAttachmentRole({ name, mimeType });
      const hasher = createSha256();
      hasher.update(bytes);
      manifestFiles.push({
        name,
        size: bytes.length,
        sha256: hasher.hex(),
        mimeType,
        role,
      });
      payloadChunks.push(bytes);
    }

    const trimmedText = String(text ?? '').trim();
    const textValue = trimmedText ? String(text).replace(/\r\n?/g, '\n') : null;
    if (!hasWordsOrVoice({ text: textValue, files: manifestFiles })) {
      setLocal('ticketNeedWordsOrVoice');
      return null;
    }

    const packetId = makePacketId();
    const createdAtEpochMs = Math.floor(now());
    const target = state.receivers.length === 1 ? state.receivers[0] : null;
    const built = buildTicketManifest({
      packetId,
      createdAtEpochMs,
      senderDeviceName: self.deviceName || 'FastMediaSorter for Web',
      senderDeviceId: self.deviceId,
      targetDeviceName: target ? target.deviceName : null,
      targetDeviceId: target ? target.deviceId : null,
      status: 'PENDING',
      ttlSeconds: DEFAULT_TTL_SECONDS,
      files: manifestFiles,
      project: trimmedProject || null,
      text: textValue,
    });
    if (!built.ok) {
      if (built.error === 'TooManyFiles') setLocal('ticketTooManyFiles');
      else if (built.error === 'PacketTooLarge') setLocal('ticketTooLarge');
      else if (built.error === 'ProjectKeyInvalid') setLocal('ticketProjectKeyInvalid');
      else if (built.error === 'TextInvalid') setLocal('ticketNeedWordsOrVoice');
      else setLocal('ticketNotSent');
      return null;
    }

    const clearTotal = totalClearPayloadBytes + built.manifestSize;
    const sealedSize = sealedSizeOf(clearTotal);
    if (sealedSize > state.limits.ticketBytes) {
      setTicketRow('limit-reached');
      return null;
    }

    return {
      packetId,
      createdAtEpochMs,
      project: trimmedProject,
      previewText: summarizePreview(textValue, manifestFiles),
      fileCount: manifestFiles.length,
      boxPayload: built.boxPayload,
      chunks: [...payloadChunks, built.manifestBytes],
      clearTotal,
      sealedSize,
    };
  }

  async function transmitStaged(staged) {
    if (account.accountKind() === 'guest') {
      setTicketRow('not-permitted');
      return false;
    }
    if (!isSupported()) {
      setLocal('ticketNotOffered');
      return false;
    }
    const self = account.self();
    const recipients = directory.ticketRecipients?.() ?? [];
    if (!self || recipients.length === 0) {
      if (state.untrustedInbox.length > 0) setAccountRow(state.untrustedInbox[0].state);
      else setTicketRow('no-receiver');
      return false;
    }

    state.progress = { done: 0, total: staged.clearTotal };
    reported = 0;
    changed();

    let stream = null;
    try {
      const { box, contentKey } = await sealBox({
        payload: staged.boxPayload,
        context: boxContext.ticket(staged.packetId),
        sender: self,
        recipients,
      });
      const valueKey = await deriveTicketValueKey(contentKey);
      const opened = await account.openDataStream();
      if (opened.kind !== 'welcome') {
        if (opened.kind === 'refused') setTicketRow(opened.reason);
        else if (opened.kind === 'not-connected') setLocal('ticketBroken');
        else setAccountRow(opened.kind);
        if (opened.kind !== 'refused') state.pendingRetry = Object.freeze({ ...staged });
        return false;
      }
      stream = opened.stream;
      stream.sendFrame(ticketPutEnvelope({
        packetId: staged.packetId,
        size: staged.sealedSize,
        box,
      }));
      const ready = await stream.readFrame();
      if (ready.kind !== 'frame' || ready.message.type !== 'ticket-ready') {
        if (ready.kind === 'frame' && ready.message.type === 'refused') {
          const reason = String(ready.message.reason ?? '');
          if (reason === 'duplicate') {
            state.pendingRetry = null;
            upsertSentEntry({
              packetId: staged.packetId,
              createdAtEpochMs: staged.createdAtEpochMs,
              storedAt: '',
              project: staged.project,
              projectName: projectNameFor(staged.project),
              previewText: staged.previewText,
              fileCount: staged.fileCount,
              stage: 'received',
              duplicate: true,
              verdict: null,
            });
            state.notice = { key: 'ticketDuplicateDelivered' };
            stream.close();
            stream = null;
            await pollStates([staged.packetId]);
            return true;
          }
          if (reason === 'capacity') state.pendingRetry = Object.freeze({ ...staged });
          else state.pendingRetry = null;
          setTicketRow(reason);
        } else {
          state.pendingRetry = Object.freeze({ ...staged });
          setLocal('ticketBroken');
        }
        return false;
      }

      const sealer = createSegmentSealer(valueKey, staged.clearTotal);
      let done = 0;
      for (const chunk of staged.chunks) {
        for (let at = 0; at < chunk.length; at += ticketSliceSize) {
          const slice = chunk.subarray(at, Math.min(chunk.length, at + ticketSliceSize));
          for (const segment of await sealer.push(slice)) {
            if (!await stream.writeBytes(segment)) {
              state.pendingRetry = Object.freeze({ ...staged });
              setLocal('ticketBroken');
              return false;
            }
          }
          done += slice.length;
          stepProgress(done);
        }
      }
      stream.endBytes();

      const stored = await stream.readFrame();
      if (stored.kind !== 'frame' || stored.message.type !== 'ticket-stored') {
        if (stored.kind === 'frame' && stored.message.type === 'refused') {
          const reason = String(stored.message.reason ?? '');
          if (reason === 'duplicate') {
            state.pendingRetry = null;
            upsertSentEntry({
              packetId: staged.packetId,
              createdAtEpochMs: staged.createdAtEpochMs,
              storedAt: '',
              project: staged.project,
              projectName: projectNameFor(staged.project),
              previewText: staged.previewText,
              fileCount: staged.fileCount,
              stage: 'received',
              duplicate: true,
              verdict: null,
            });
            state.notice = { key: 'ticketDuplicateDelivered' };
            stream.close();
            stream = null;
            await pollStates([staged.packetId]);
            return true;
          }
          if (reason === 'capacity') state.pendingRetry = Object.freeze({ ...staged });
          else state.pendingRetry = null;
          setTicketRow(reason);
        } else {
          state.pendingRetry = Object.freeze({ ...staged });
          setLocal('ticketBroken');
        }
        return false;
      }

      const storedAt = typeof stored.message.storedAt === 'string' ? stored.message.storedAt : '';
      state.pendingRetry = null;
      upsertSentEntry({
        packetId: staged.packetId,
        createdAtEpochMs: staged.createdAtEpochMs,
        storedAt,
        project: staged.project,
        projectName: projectNameFor(staged.project),
        previewText: staged.previewText,
        fileCount: staged.fileCount,
        stage: 'stored',
        duplicate: false,
        verdict: null,
      });
      log.info(`ticket sent (${shortPacketHash(staged.packetId)}, ${staged.sealedSize} sealed bytes, ${recipients.length} recipients)`);
      state.notice = { key: 'ticketStored' };
      stream.close();
      stream = null;
      return true;
    } catch (error) {
      if (!(error instanceof DOMException) && !(error instanceof TypeError)) throw error;
      log.warn(`ticket packet could not be sent (${error.name})`);
      state.pendingRetry = Object.freeze({ ...staged });
      setLocal('ticketNotSent');
      return false;
    } finally {
      stream?.close();
    }
  }

  // Item GS: if `ticket-state` returns `capacity`, split the id batch in half and ask again
  // (down to one id) without showing item GN's `capacity` refusal to the user.
  async function queryBatch(batch) {
    if (batch.length === 0) return [];
    const reply = await account.request(ticketStateEnvelope({ packetIds: batch }), 'ticket-states');
    if (!reply) return null;
    if (reply.kind === 'refused') {
      if (reply.reason === 'capacity') {
        if (batch.length <= 1) return [];
        const mid = Math.ceil(batch.length / 2);
        const left = await queryBatch(batch.slice(0, mid));
        if (left === null) return null;
        const right = await queryBatch(batch.slice(mid));
        if (right === null) return null;
        return [...left, ...right];
      }
      if (reply.reason === 'not-found') return [];
      setTicketRow(reply.reason);
      return null;
    }
    return Array.isArray(reply.message?.records) ? reply.message.records : [];
  }

  async function pollStates(packetIds = null) {
    if (!isSupported()) return false;
    const ids = (Array.isArray(packetIds) ? packetIds : state.sent.map((item) => item.packetId))
      .filter((id) => typeof id === 'string' && id);
    if (ids.length === 0) return true;

    const allRecords = [];
    for (let at = 0; at < ids.length; at += maxStateBatchIds) {
      const chunk = ids.slice(at, at + maxStateBatchIds);
      const part = await queryBatch(chunk);
      if (part === null) return false;
      allRecords.push(...part);
    }

    const self = account.self();
    const updated = [...state.sent];
    let sealFailed = false;
    for (const record of allRecords) {
      if (!record || typeof record.packetId !== 'string') continue;
      const idx = updated.findIndex((item) => item.packetId === record.packetId);
      if (idx < 0) continue;
      const prev = updated[idx];
      const stage = typeof record.stage === 'string' ? record.stage : prev.stage;
      let verdict = prev.verdict;
      if (stage === 'answered' && record.box && self) {
        const opened = await openBox({
          box: record.box,
          context: boxContext.ticketResult(record.packetId),
          self,
          trusts: (from, fromKey) => directory.trusts(from, fromKey),
        });
        if (opened.ok) {
          verdict = parseTicketVerdict(opened.payload, state.projects);
        } else {
          verdict = Object.freeze({ kind: 'sealed-failed' });
          sealFailed = true;
        }
      }
      updated[idx] = Object.freeze({ ...prev, stage, verdict });
    }
    state.sent = Object.freeze(updated);
    if (sealFailed) setAccountRow('sealed-failed');
    return true;
  }

  async function runBusy(kind, work) {
    if (state.busy) return false;
    state.busy = kind;
    state.message = null;
    state.notice = null;
    changed();
    try {
      return await work();
    } finally {
      state.busy = null;
      state.progress = null;
      changed();
    }
  }

  return Object.freeze({
    state,

    online() {
      const welcome = account.welcome();
      state.supported = isSupported();
      state.limits = readLimits(welcome);
      syncReceivers();
      changed();
      if (state.supported && state.hasInboxRole && !state.projectsLoaded) {
        fetchProjects();
      }
    },

    offline() {
      state.supported = false;
      state.busy = null;
      state.progress = null;
      state.projectsLoading = false;
      changed();
    },

    reset() {
      state.supported = false;
      state.hasInboxRole = false;
      state.receivers = [];
      state.untrustedInbox = [];
      state.limits = readLimits(null);
      state.projects = [];
      state.projectsLoaded = false;
      state.projectsLoading = false;
      state.busy = null;
      state.progress = null;
      state.pendingRetry = null;
      state.sent = [];
      state.message = null;
      state.notice = null;
      changed();
    },

    directoryChanged() {
      state.supported = isSupported();
      syncReceivers();
      changed();
      if (state.supported && state.hasInboxRole && !state.projectsLoaded && !projectsInFlight) {
        fetchProjects();
      }
    },

    refreshProjects() {
      return fetchProjects({ announce: true });
    },

    sendTicket(input) {
      return runBusy('send', async () => {
        if (account.accountKind() === 'guest') {
          setTicketRow('not-permitted');
          return false;
        }
        if (!isSupported()) {
          setLocal('ticketNotOffered');
          return false;
        }
        if (state.receivers.length === 0) {
          if (state.untrustedInbox.length > 0) setAccountRow(state.untrustedInbox[0].state);
          else setTicketRow('no-receiver');
          return false;
        }
        const staged = await stagePacket(input ?? {});
        if (!staged) return false;
        return transmitStaged(staged);
      });
    },

    retryPending() {
      return runBusy('send', async () => {
        if (!state.pendingRetry) return false;
        return transmitStaged(state.pendingRetry);
      });
    },

    clearRetry() {
      state.pendingRetry = null;
      changed();
    },

    checkStates(packetIds = null) {
      return runBusy('state', () => pollStates(packetIds));
    },

    dismissMessage() {
      state.message = null;
      state.notice = null;
      changed();
    },
  });
}
