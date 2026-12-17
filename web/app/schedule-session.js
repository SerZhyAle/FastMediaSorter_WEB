import { scheduleRequestEnvelope } from '../data/account-stream.js';
import { toBase64Url } from '../data/e2e/bytes.js';
import { boxContext, openBox, sealBox } from '../data/e2e/sealed-box.js';
import { log } from '../data/log.js';

// Browser requester session for DEVICE-EXCHANGE 1.15 (REMOTE-SCHEDULE-2026-11-15.md, items FQ-FT).
// Sends sealed schedule-request frames to devices advertising `schedule-v1` when `welcome.features`
// includes both `schedule` and `sealed` (non-guest). FastMediaSorter for Web never declares `schedule-v1`.

export const scheduleFeature = 'schedule';
export const sealedFeature = 'sealed';
export const scheduleCapability = 'schedule-v1';
export const payloadVersion = 1;
export const scheduleTimeoutMs = 90000;
export const minIntervalMinutes = 15;
export const minKeepCount = 1;
export const maxKeepCount = 999;
export const maxNameLength = 80;
export const defaultHistoryLimit = 20;
export const maxHistoryLimit = 50;

export const scheduleActions = Object.freeze(['copy', 'move', 'delete', 'archive', 'backup']);
export const scheduleFileTypes = Object.freeze(['all', 'images', 'audio', 'video', 'documents']);
export const scheduleTimeFilters = Object.freeze(['all', 'since-last-run', 'last-hour', 'last-day']);
export const scheduleConflicts = Object.freeze(['skip', 'overwrite', 'keep-both']);

const requestIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const operationIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const actionSet = new Set(scheduleActions);
const fileTypeSet = new Set(scheduleFileTypes);
const timeFilterSet = new Set(scheduleTimeFilters);
const conflictSet = new Set(scheduleConflicts);
const conditionNumericKeys = ['minAgeHours', 'maxAgeHours', 'minSizeBytes', 'maxSizeBytes'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validRequestId(value) {
  return typeof value === 'string' && requestIdPattern.test(value);
}

export function newRequestId() {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
}

export function validOperationId(value) {
  return typeof value === 'string' && operationIdPattern.test(value);
}

// Item FS: relative to the resource root, `/`-separated, no leading `/`, no `.` or `..` segments.
export function normalizeRelativePath(raw) {
  if (raw === undefined || raw === null) return { ok: true, path: '' };
  if (typeof raw !== 'string') return { ok: false };
  const text = raw.trim();
  if (!text) return { ok: true, path: '' };
  if (text.startsWith('/') || text.includes('\\') || text.includes('\0')) return { ok: false };
  const segments = text.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return { ok: false };
  }
  return { ok: true, path: text };
}

function normalizeLocation(loc, member) {
  if (!isPlainObject(loc) || loc.kind === 'local') return { ok: false, member };
  if (typeof loc.deviceId !== 'string' || !loc.deviceId.trim()) return { ok: false, member };
  if (typeof loc.resourceId !== 'string' || !loc.resourceId.trim()) return { ok: false, member };
  const pathCheck = normalizeRelativePath(loc.path ?? '');
  if (!pathCheck.ok) return { ok: false, member: `${member}.path` };
  return {
    ok: true,
    value: {
      deviceId: loc.deviceId.trim(),
      resourceId: loc.resourceId.trim(),
      path: pathCheck.path,
    },
  };
}

function normalizeConditions(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (!isPlainObject(raw)) return { ok: false, member: 'definition.conditions' };
  const out = {};
  for (const key of ['nameMask', 'excludeMask']) {
    if (raw[key] !== undefined && raw[key] !== null) {
      if (typeof raw[key] !== 'string') return { ok: false, member: `definition.conditions.${key}` };
      const trimmed = raw[key].trim();
      if (trimmed) out[key] = trimmed;
    }
  }
  for (const key of conditionNumericKeys) {
    const val = raw[key];
    if (val !== undefined && val !== null && val !== '') {
      const num = Number(val);
      if (!Number.isFinite(num) || num < 0) return { ok: false, member: `definition.conditions.${key}` };
      out[key] = num;
    }
  }
  if (raw.includeHidden !== undefined) {
    if (typeof raw.includeHidden !== 'boolean') return { ok: false, member: 'definition.conditions.includeHidden' };
    if (raw.includeHidden) out.includeHidden = true;
  }
  return { ok: true, value: Object.keys(out).length > 0 ? out : {} };
}

function normalizeFileTypes(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (!Array.isArray(raw)) return { ok: false };
  const cleaned = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !fileTypeSet.has(item)) return { ok: false };
    if (!cleaned.includes(item)) cleaned.push(item);
  }
  if (cleaned.length === 0 || cleaned.includes('all')) return { ok: true, value: ['all'] };
  return { ok: true, value: cleaned };
}

function sameValue(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

// Validates and normalizes a schedule definition for `save` (items FS and FT).
// When `isUpdate` is true with `existing`, emits only changed members (whole replacement for
// `source`, `destination`, `conditions`, and `at`) and allows partial patches like `{ enabled: false }`.
export function buildScheduleDefinition(input, { isUpdate = false, existing = null } = {}) {
  if (!isPlainObject(input)) return { ok: false, reason: 'invalid-payload', member: 'definition' };
  if ('sealed' in input) return { ok: false, reason: 'unsupported', member: 'definition.sealed' };

  const base = isUpdate && isPlainObject(existing) ? existing : {};
  const has = (key) => Object.hasOwn(input, key);

  if (isUpdate && existing && Object.keys(input).length === 1 && has('enabled')) {
    if (typeof input.enabled !== 'boolean') return { ok: false, reason: 'invalid-payload', member: 'definition.enabled' };
    if (input.enabled === (existing.enabled !== false)) return { ok: true, definition: {}, empty: true };
    return { ok: true, definition: { enabled: input.enabled }, empty: false };
  }

  const action = has('action') ? input.action : base.action;
  if (typeof action !== 'string' || !actionSet.has(action)) {
    return { ok: false, reason: 'invalid-payload', member: 'definition.action' };
  }

  const candidate = {};
  if (!isUpdate || has('action')) candidate.action = action;

  if (has('name')) {
    if (input.name !== undefined && input.name !== null) {
      if (typeof input.name !== 'string') return { ok: false, reason: 'invalid-payload', member: 'definition.name' };
      const trimmed = input.name.trim();
      if (trimmed.length > maxNameLength) return { ok: false, reason: 'invalid-payload', member: 'definition.name' };
      if (trimmed || (isUpdate && typeof base.name === 'string' && base.name)) candidate.name = trimmed;
    }
  }

  if (!isUpdate || has('enabled')) {
    const enabledVal = has('enabled') ? input.enabled : (base.enabled ?? true);
    if (typeof enabledVal !== 'boolean') return { ok: false, reason: 'invalid-payload', member: 'definition.enabled' };
    candidate.enabled = enabledVal;
  }

  if (!isUpdate || has('source')) {
    const src = normalizeLocation(has('source') ? input.source : base.source, 'definition.source');
    if (!src.ok) return { ok: false, reason: 'invalid-payload', member: src.member };
    candidate.source = src.value;
  }

  if (action === 'delete') {
    if (has('destination') && input.destination !== null && input.destination !== undefined) {
      return { ok: false, reason: 'invalid-payload', member: 'definition.destination' };
    }
  } else if (!isUpdate || has('destination') || (has('action') && base.action === 'delete')) {
    const dst = normalizeLocation(has('destination') ? input.destination : base.destination, 'definition.destination');
    if (!dst.ok) return { ok: false, reason: 'invalid-payload', member: dst.member };
    candidate.destination = dst.value;
  }

  if (!isUpdate || has('at')) {
    const atRaw = has('at') ? input.at : base.at;
    const hour = Number(atRaw?.hour);
    const minute = Number(atRaw?.minute);
    if (!isPlainObject(atRaw) || !Number.isInteger(hour) || hour < 0 || hour > 23) {
      return { ok: false, reason: 'invalid-payload', member: 'definition.at.hour' };
    }
    if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
      return { ok: false, reason: 'invalid-payload', member: 'definition.at.minute' };
    }
    candidate.at = { hour, minute };
  }

  if (!isUpdate || has('intervalMinutes')) {
    const interval = Number(has('intervalMinutes') ? input.intervalMinutes : base.intervalMinutes);
    if (!Number.isInteger(interval) || interval < minIntervalMinutes) {
      return { ok: false, reason: 'invalid-payload', member: 'definition.intervalMinutes' };
    }
    candidate.intervalMinutes = interval;
  }

  if (action === 'backup') {
    if (has('keepCount') || !isUpdate || (has('action') && base.action !== 'backup')) {
      const keepVal = has('keepCount') ? input.keepCount : base.keepCount;
      if (keepVal !== undefined && keepVal !== null && keepVal !== '') {
        const count = Number(keepVal);
        if (!Number.isInteger(count) || count < minKeepCount || count > maxKeepCount) {
          return { ok: false, reason: 'invalid-payload', member: 'definition.keepCount' };
        }
        candidate.keepCount = count;
      }
    }
  } else {
    if (has('fileTypes')) {
      const ft = normalizeFileTypes(input.fileTypes);
      if (!ft.ok) return { ok: false, reason: 'invalid-payload', member: 'definition.fileTypes' };
      if (ft.value) candidate.fileTypes = ft.value;
    }
    if (has('timeFilter') && input.timeFilter !== undefined && input.timeFilter !== null) {
      if (typeof input.timeFilter !== 'string' || !timeFilterSet.has(input.timeFilter)) {
        return { ok: false, reason: 'invalid-payload', member: 'definition.timeFilter' };
      }
      candidate.timeFilter = input.timeFilter;
    }
    if (has('conditions')) {
      const cond = normalizeConditions(input.conditions);
      if (!cond.ok) return { ok: false, reason: 'invalid-payload', member: cond.member };
      if (cond.value && (Object.keys(cond.value).length > 0 || (isUpdate && isPlainObject(base.conditions) && Object.keys(base.conditions).length > 0))) {
        candidate.conditions = cond.value;
      }
    }
    if ((action === 'copy' || action === 'move' || action === 'archive') && has('conflict') && input.conflict !== undefined && input.conflict !== null) {
      if (typeof input.conflict !== 'string' || !conflictSet.has(input.conflict)) {
        return { ok: false, reason: 'invalid-payload', member: 'definition.conflict' };
      }
      candidate.conflict = input.conflict;
    }
    if (action === 'archive' && has('deleteOriginalsAfterVerify')) {
      if (typeof input.deleteOriginalsAfterVerify !== 'boolean') {
        return { ok: false, reason: 'invalid-payload', member: 'definition.deleteOriginalsAfterVerify' };
      }
      candidate.deleteOriginalsAfterVerify = input.deleteOriginalsAfterVerify;
    }
  }

  if (isUpdate && isPlainObject(existing)) {
    const diff = {};
    for (const [key, val] of Object.entries(candidate)) {
      if (!sameValue(val, existing[key])) diff[key] = val;
    }
    return { ok: true, definition: diff, empty: Object.keys(diff).length === 0 };
  }
  return { ok: true, definition: candidate, empty: false };
}

// Item FT: a read-only place is refused as destination, and as source of move, delete,
// or archive with deleteOriginalsAfterVerify.
export function checkReadOnlyPlace(definition, places, existing = null) {
  if (!isPlainObject(definition) || !Array.isArray(places)) return { ok: true };
  const findPlace = (loc) => {
    if (!isPlainObject(loc) || loc.kind === 'local') return null;
    return places.find((p) => p.deviceId === loc.deviceId && p.resourceId === loc.resourceId) ?? null;
  };
  const effectiveAction = definition.action ?? existing?.action;
  const effectiveSource = definition.source ?? existing?.source;
  const effectiveDestination = effectiveAction === 'delete' ? null : (definition.destination ?? existing?.destination);
  const effectiveDeleteOriginals = definition.deleteOriginalsAfterVerify ?? existing?.deleteOriginalsAfterVerify ?? false;

  const dstPlace = findPlace(effectiveDestination);
  if (dstPlace?.readOnly) {
    return { ok: false, reason: 'invalid-payload', member: 'definition.destination' };
  }
  const srcPlace = findPlace(effectiveSource);
  if (srcPlace?.readOnly && (effectiveAction === 'move' || effectiveAction === 'delete' || (effectiveAction === 'archive' && effectiveDeleteOriginals))) {
    return { ok: false, reason: 'invalid-payload', member: 'definition.source' };
  }
  return { ok: true };
}

function immediateFailure({ requestId = null, source, reason, member = null }) {
  return Object.freeze({
    ok: false,
    requestId,
    source,
    reason,
    member,
    data: null,
  });
}

function normalizePlaces(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((p) => isPlainObject(p) && typeof p.deviceId === 'string' && typeof p.resourceId === 'string')
    .map((p) => Object.freeze({
      deviceId: p.deviceId,
      resourceId: p.resourceId,
      name: typeof p.name === 'string' && p.name ? p.name : p.resourceId,
      readOnly: p.readOnly === true,
    }));
}

function normalizeOperations(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((op) => isPlainObject(op) && typeof op.operationId === 'string' && op.operationId)
    .map((op) => Object.freeze({
      operationId: op.operationId,
      definition: isPlainObject(op.definition) ? op.definition : {},
      state: isPlainObject(op.state) ? op.state : {},
    }));
}

function normalizeRuns(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r) => isPlainObject(r))
    .map((r) => Object.freeze({
      startedAt: typeof r.startedAt === 'string' ? r.startedAt : '',
      finishedAt: typeof r.finishedAt === 'string' ? r.finishedAt : '',
      trigger: typeof r.trigger === 'string' ? r.trigger : '',
      outcome: typeof r.outcome === 'string' ? r.outcome : '',
      files: Number.isFinite(r.files) ? r.files : 0,
      failed: Number.isFinite(r.failed) ? r.failed : 0,
    }));
}

export function createScheduleSession({
  account,
  directory,
  onChange = () => {},
  makeRequestId = newRequestId,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  timeoutMs = scheduleTimeoutMs,
}) {
  const inFlight = new Map();
  const deviceCache = new Map();
  let selectedDeviceId = null;

  const state = {
    supported: false,
    selectedDeviceId: null,
    targets: [],
  };

  function isSupported() {
    const welcome = account.welcome();
    if (!welcome || !Array.isArray(welcome.features)) return false;
    if (account.accountKind() === 'guest') return false;
    return welcome.features.includes(sealedFeature) && welcome.features.includes(scheduleFeature);
  }

  function cacheFor(deviceId) {
    let entry = deviceCache.get(deviceId);
    if (!entry) {
      entry = {
        places: [],
        placesTruncated: false,
        placesLoaded: false,
        operations: [],
        operationsTruncated: false,
        listLoaded: false,
        historyByOperation: {},
        loadingPlaces: false,
        loadingList: false,
        busy: false,
        message: null,
        notice: null,
      };
      deviceCache.set(deviceId, entry);
    }
    return entry;
  }

  function buildTargets() {
    const list = Array.isArray(directory?.state?.devices) ? directory.state.devices : [];
    const targets = list
      .filter((dev) => !dev.self && dev.scheduleCapable === true)
      .map((dev) => {
        const cached = deviceCache.get(dev.deviceId);
        return Object.freeze({
          deviceId: dev.deviceId,
          deviceName: dev.deviceName,
          program: dev.program,
          presence: dev.presence,
          lastSeen: dev.lastSeen,
          state: dev.state,
          places: Object.freeze([...(cached?.places ?? [])]),
          placesTruncated: Boolean(cached?.placesTruncated),
          placesLoaded: Boolean(cached?.placesLoaded),
          operations: Object.freeze([...(cached?.operations ?? [])]),
          operationsTruncated: Boolean(cached?.operationsTruncated),
          listLoaded: Boolean(cached?.listLoaded),
          historyByOperation: Object.freeze({ ...(cached?.historyByOperation ?? {}) }),
          loadingPlaces: Boolean(cached?.loadingPlaces),
          loadingList: Boolean(cached?.loadingList),
          busy: Boolean(cached?.busy),
          message: cached?.message ?? null,
          notice: cached?.notice ?? null,
        });
      });
    return Object.freeze(targets);
  }

  function publish() {
    state.supported = isSupported();
    const targets = buildTargets();
    if (selectedDeviceId && !targets.some((t) => t.deviceId === selectedDeviceId)) {
      selectedDeviceId = null;
    }
    if (!selectedDeviceId && targets.length > 0) {
      selectedDeviceId = targets.find((t) => !t.state)?.deviceId ?? targets[0].deviceId;
    }
    state.selectedDeviceId = selectedDeviceId;
    state.targets = targets;
    onChange(state);
  }

  function settle(requestId, result) {
    const pending = inFlight.get(requestId);
    if (!pending) return;
    inFlight.delete(requestId);
    if (pending.timer !== null) clearTimer(pending.timer);
    pending.resolve(Object.freeze(result));
  }

  function pruneCache() {
    const list = Array.isArray(directory?.state?.devices) ? directory.state.devices : [];
    const active = new Map(list.map((dev) => [dev.deviceId, dev]));
    for (const deviceId of [...deviceCache.keys()]) {
      const dev = active.get(deviceId);
      if (!dev || dev.self || !dev.scheduleCapable || dev.state === 'key-changed') {
        deviceCache.delete(deviceId);
      }
    }
    if (selectedDeviceId && !active.get(selectedDeviceId)?.scheduleCapable) {
      selectedDeviceId = null;
    }
  }

  async function sendRequest(deviceId, body, { waitMs = timeoutMs } = {}) {
    if (!isPlainObject(body) || typeof body.verb !== 'string' || !body.verb) {
      return immediateFailure({ source: 'requester', reason: 'invalid-payload' });
    }
    if (account.accountKind() === 'guest') {
      return immediateFailure({ source: 'server', reason: 'not-permitted' });
    }
    if (!isSupported()) {
      return immediateFailure({ source: 'requester', reason: 'unsupported' });
    }
    const self = account.self();
    if (!self) {
      return immediateFailure({ source: 'requester', reason: 'unavailable' });
    }
    const meta = directory.deviceMeta?.(deviceId) ?? null;
    if (!meta) {
      return immediateFailure({ source: 'requester', reason: 'unavailable' });
    }
    if (!meta.scheduleCapable) {
      return immediateFailure({ source: 'requester', reason: 'unsupported' });
    }
    if (meta.state === 'e2e-missing' || meta.state === 'key-changed') {
      return immediateFailure({ source: 'requester', reason: meta.state });
    }
    const recipient = directory.recipientOf?.(deviceId) ?? null;
    if (!recipient) {
      return immediateFailure({ source: 'requester', reason: 'unavailable' });
    }

    let requestId = makeRequestId();
    if (!validRequestId(requestId) || inFlight.has(requestId)) {
      requestId = newRequestId();
    }

    let box;
    try {
      ({ box } = await sealBox({
        payload: { v: payloadVersion, ...body },
        context: boxContext.schedule(requestId),
        sender: self,
        recipients: [recipient],
      }));
    } catch (error) {
      if (error instanceof RangeError) {
        return immediateFailure({ requestId, source: 'requester', reason: 'invalid-payload' });
      }
      throw error;
    }

    return new Promise((resolve) => {
      const duration = Number.isFinite(waitMs) && waitMs > 0 ? Math.floor(waitMs) : scheduleTimeoutMs;
      const entry = { requestId, deviceId, timer: null, resolve };
      inFlight.set(requestId, entry);
      const posted = account.post(scheduleRequestEnvelope({ toDeviceId: deviceId, requestId, box }));
      if (!posted) {
        settle(requestId, immediateFailure({ requestId, source: 'requester', reason: 'unavailable' }));
        return;
      }
      entry.timer = setTimer(() => {
        settle(requestId, immediateFailure({ requestId, source: 'requester', reason: 'timeout' }));
      }, duration);
    });
  }

  async function handleScheduleResult(frame) {
    if (!validRequestId(frame?.requestId)) return false;
    const pending = inFlight.get(frame.requestId);
    if (!pending || frame.fromDeviceId !== pending.deviceId) return false;

    const hasBox = frame.box !== undefined && frame.box !== null;
    const hasReason = typeof frame.reason === 'string' && frame.reason.length > 0;
    if (hasBox === hasReason) {
      log.warn('remote schedule-result carried ambiguous box/reason');
      settle(pending.requestId, immediateFailure({ requestId: pending.requestId, source: 'requester', reason: 'sealed-failed' }));
      return true;
    }
    if (hasReason) {
      settle(pending.requestId, immediateFailure({
        requestId: pending.requestId,
        source: 'server',
        reason: frame.reason,
      }));
      return true;
    }
    if (!isPlainObject(frame.box)) {
      settle(pending.requestId, immediateFailure({ requestId: pending.requestId, source: 'requester', reason: 'sealed-failed' }));
      return true;
    }

    const self = account.self();
    if (!self) {
      settle(pending.requestId, immediateFailure({ requestId: pending.requestId, source: 'requester', reason: 'sealed-failed' }));
      return true;
    }

    const opened = await openBox({
      box: frame.box,
      context: boxContext.scheduleResult(pending.requestId),
      self,
      trusts: (from, fromKey) => directory.trusts(from, fromKey),
    });

    if (inFlight.get(pending.requestId) !== pending) return true;
    if (!opened.ok || opened.from !== pending.deviceId) {
      log.warn(`remote schedule-result failed to open (${opened.ok ? 'sender-mismatch' : opened.reason})`);
      settle(pending.requestId, immediateFailure({ requestId: pending.requestId, source: 'requester', reason: 'sealed-failed' }));
      return true;
    }

    const body = opened.payload;
    if (body.v !== payloadVersion || (body.outcome !== 'ok' && body.outcome !== 'refused')) {
      settle(pending.requestId, immediateFailure({ requestId: pending.requestId, source: 'target', reason: 'invalid-payload' }));
      return true;
    }
    if (body.outcome === 'refused') {
      settle(pending.requestId, immediateFailure({
        requestId: pending.requestId,
        source: 'target',
        reason: typeof body.reason === 'string' && body.reason ? body.reason : 'refused',
        member: typeof body.member === 'string' && body.member ? body.member : null,
      }));
      return true;
    }

    settle(pending.requestId, {
      ok: true,
      requestId: pending.requestId,
      source: 'target',
      reason: null,
      member: null,
      data: body,
    });
    return true;
  }

  function recordError(cache, outcome) {
    cache.message = Object.freeze({
      reason: outcome.reason,
      source: outcome.source,
      member: outcome.member ?? null,
    });
    cache.notice = null;
  }

  return Object.freeze({
    state,

    online() {
      publish();
    },

    offline() {
      for (const requestId of [...inFlight.keys()]) {
        settle(requestId, immediateFailure({ requestId, source: 'requester', reason: 'timeout' }));
      }
      deviceCache.clear();
      publish();
    },

    directoryChanged() {
      pruneCache();
      publish();
    },

    message(frame) {
      if (frame?.type !== 'schedule-result') return Promise.resolve(false);
      return handleScheduleResult(frame);
    },

    selectDevice(deviceId) {
      selectedDeviceId = deviceId || null;
      publish();
    },

    clearFeedback(deviceId) {
      const cache = deviceCache.get(deviceId);
      if (!cache) return;
      cache.message = null;
      cache.notice = null;
      publish();
    },

    sendRequest,

    async loadPlaces(deviceId) {
      const cache = cacheFor(deviceId);
      cache.loadingPlaces = true;
      publish();
      const outcome = await sendRequest(deviceId, { verb: 'places' });
      cache.loadingPlaces = false;
      if (outcome.ok) {
        cache.places = normalizePlaces(outcome.data.places);
        cache.placesTruncated = outcome.data.truncated === true;
        cache.placesLoaded = true;
      } else {
        recordError(cache, outcome);
      }
      publish();
      return outcome;
    },

    async loadSchedules(deviceId) {
      const cache = cacheFor(deviceId);
      cache.loadingList = true;
      publish();
      const outcome = await sendRequest(deviceId, { verb: 'list' });
      cache.loadingList = false;
      if (outcome.ok) {
        cache.operations = normalizeOperations(outcome.data.operations);
        cache.operationsTruncated = outcome.data.truncated === true;
        cache.listLoaded = true;
      } else {
        recordError(cache, outcome);
      }
      publish();
      return outcome;
    },

    async refreshDevice(deviceId) {
      const cache = cacheFor(deviceId);
      cache.message = null;
      cache.notice = null;
      const [placesRes, listRes] = await Promise.all([this.loadPlaces(deviceId), this.loadSchedules(deviceId)]);
      return { places: placesRes, list: listRes };
    },

    async saveSchedule(deviceId, { operationId, definition } = {}) {
      const cache = cacheFor(deviceId);
      if (operationId !== undefined && operationId !== null && !validOperationId(operationId)) {
        const fail = immediateFailure({ source: 'requester', reason: 'invalid-payload', member: 'operationId' });
        recordError(cache, fail);
        publish();
        return fail;
      }
      if (!isPlainObject(definition) || Object.keys(definition).length === 0) {
        const fail = immediateFailure({ source: 'requester', reason: 'invalid-payload', member: 'definition' });
        recordError(cache, fail);
        publish();
        return fail;
      }
      if ('sealed' in definition) {
        const fail = immediateFailure({ source: 'requester', reason: 'unsupported', member: 'definition.sealed' });
        recordError(cache, fail);
        publish();
        return fail;
      }
      cache.busy = true;
      cache.message = null;
      cache.notice = null;
      publish();
      const body = operationId ? { verb: 'save', operationId, definition } : { verb: 'save', definition };
      const outcome = await sendRequest(deviceId, body);
      cache.busy = false;
      if (outcome.ok) {
        const savedId = typeof outcome.data.operationId === 'string' ? outcome.data.operationId : operationId;
        const normalized = normalizeOperations(outcome.data.operation ? [outcome.data.operation] : [])[0]
          ?? (savedId ? Object.freeze({ operationId: savedId, definition, state: {} }) : null);
        if (normalized) {
          const idx = cache.operations.findIndex((op) => op.operationId === normalized.operationId);
          if (idx >= 0) cache.operations[idx] = normalized;
          else cache.operations.push(normalized);
        }
        cache.listLoaded = true;
        cache.notice = Object.freeze({ key: operationId ? 'scheduleSaved' : 'scheduleCreated' });
      } else {
        recordError(cache, outcome);
      }
      publish();
      return outcome;
    },

    async deleteSchedule(deviceId, operationId) {
      const cache = cacheFor(deviceId);
      if (!validOperationId(operationId)) {
        const fail = immediateFailure({ source: 'requester', reason: 'invalid-payload', member: 'operationId' });
        recordError(cache, fail);
        publish();
        return fail;
      }
      cache.busy = true;
      cache.message = null;
      cache.notice = null;
      publish();
      const outcome = await sendRequest(deviceId, { verb: 'delete', operationId });
      cache.busy = false;
      if (outcome.ok) {
        cache.operations = cache.operations.filter((op) => op.operationId !== operationId);
        delete cache.historyByOperation[operationId];
        cache.notice = Object.freeze({ key: 'scheduleDeleted' });
      } else {
        recordError(cache, outcome);
      }
      publish();
      return outcome;
    },

    async runSchedule(deviceId, operationId) {
      const cache = cacheFor(deviceId);
      if (!validOperationId(operationId)) {
        const fail = immediateFailure({ source: 'requester', reason: 'invalid-payload', member: 'operationId' });
        recordError(cache, fail);
        publish();
        return fail;
      }
      cache.busy = true;
      cache.message = null;
      cache.notice = null;
      publish();
      const outcome = await sendRequest(deviceId, { verb: 'run', operationId });
      cache.busy = false;
      if (outcome.ok) {
        const started = outcome.data.started !== false;
        cache.notice = Object.freeze({ key: started ? 'scheduleRunStarted' : 'scheduleAlreadyRunning' });
      } else {
        recordError(cache, outcome);
      }
      publish();
      return outcome;
    },

    async loadHistory(deviceId, operationId, { limit = defaultHistoryLimit } = {}) {
      const cache = cacheFor(deviceId);
      if (!validOperationId(operationId)) {
        const fail = immediateFailure({ source: 'requester', reason: 'invalid-payload', member: 'operationId' });
        recordError(cache, fail);
        publish();
        return fail;
      }
      const parsedLimit = Number(limit);
      const clampedLimit = Number.isFinite(parsedLimit)
        ? Math.min(maxHistoryLimit, Math.max(1, Math.floor(parsedLimit)))
        : defaultHistoryLimit;
      cache.busy = true;
      cache.message = null;
      publish();
      const outcome = await sendRequest(deviceId, { verb: 'history', operationId, limit: clampedLimit });
      cache.busy = false;
      if (outcome.ok) {
        cache.historyByOperation[operationId] = Object.freeze({
          runs: Object.freeze(normalizeRuns(outcome.data.runs)),
          truncated: outcome.data.truncated === true,
        });
      } else {
        recordError(cache, outcome);
      }
      publish();
      return outcome;
    },
  });
}
