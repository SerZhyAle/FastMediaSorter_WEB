import { commandRequestEnvelope } from '../data/account-stream.js';
import { toBase64Url } from '../data/e2e/bytes.js';
import { boxContext, openBox, sealBox } from '../data/e2e/sealed-box.js';
import { readValue, writeValue } from '../data/local-store.js';
import { log } from '../data/log.js';
import { isTargetReachable, sortTargets } from './external-control-panel.js';

// Controller session for REMOTE-CONTROL 0.24 over DEVICE-EXCHANGE 1.18 (items GC-GF). Tracks
// account feature support (`command` + `sealed`, non-guest), targets advertising `command-v1`
// with the transport that reaches them (REMOTE-CONTROL rule 24), sealed command-request /
// command-result correlation, cached state lines and `(deviceId, cliVersion, lang)` `commands`
// manifests, TTL/timeout clamping, active power countdowns and device ask slots, multi-device
// ask fan-out cancellation (rule 30), and newest-first sent-command history.

export const commandFeature = 'command';
export const sealedFeature = 'sealed';
export const commandCapability = 'command-v1';
export const payloadVersion = 1;
export const defaultTtlSeconds = 120;
export const minTtlSeconds = 10;
export const maxTtlSeconds = 600;
export const defaultVerbTimeoutMs = 30000;
export const maxVerbTimeoutMs = 600000;
export const confirmAllowanceMs = 60000;
export const minPowerWaitSeconds = 15;
export const maxPowerWaitSeconds = 600;
export const powerObservationMarginMs = 30000;
export const defaultAskTimeoutSeconds = 300;
export const minAskTimeoutSeconds = 10;
export const maxAskTimeoutSeconds = 3600;
export const askObservationMarginMs = 30000;
export const drivePollBudgetSeconds = 900;
export const maxHistoryEntries = 200;

const requestIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const validStatuses = new Set(['done', 'accepted', 'refused', 'busy', 'failed']);
const controllerConfirmationRisks = new Set(['writes-user-data', 'leaves-machine', 'device-power', 'runs-code']);
const devicePowerVerbs = new Set([
  'device lock',
  'device screen-off',
  'device sleep',
  'device hibernate',
  'device restart',
  'device shutdown',
]);
const countdownPowerVerbs = new Set([
  'device sleep',
  'device hibernate',
  'device restart',
  'device shutdown',
]);
const lastDeviceStorageKey = 'external-control.last-device';
const mappedReasonOutcomes = new Set([
  'not-permitted',
  'declined',
  'expired',
  'unknown-verb',
  'bad-argument',
  'sealed-failed',
  'timeout',
  'power-cancelled',
  'no-reply',
  'ask-withdrawn',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validRequestId(value) {
  return typeof value === 'string' && requestIdPattern.test(value);
}

export function newRequestId() {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
}

export function needsControllerConfirmation(verbEntry) {
  return controllerConfirmationRisks.has(verbEntry?.risk);
}

export function effectivePowerWaitSeconds(args = {}) {
  const raw = args?.['delay-seconds'] ?? args?.delaySeconds;
  if (!Number.isFinite(raw)) return minPowerWaitSeconds;
  return Math.min(maxPowerWaitSeconds, Math.max(minPowerWaitSeconds, Math.floor(raw)));
}

export function effectiveAskTimeoutSeconds(args = {}) {
  const raw = args?.['timeout-seconds'] ?? args?.timeoutSeconds;
  if (!Number.isFinite(raw)) return defaultAskTimeoutSeconds;
  return Math.min(maxAskTimeoutSeconds, Math.max(minAskTimeoutSeconds, Math.floor(raw)));
}

export function commandTimeoutMs(verbEntry, options = {}) {
  const isPower = verbEntry?.risk === 'device-power' || devicePowerVerbs.has(verbEntry?.name);
  const isAsk = verbEntry?.name === 'device ask';
  if (options?.transport === 'via-gd') {
    const ttl = clampTtl(options?.ttlSeconds ?? defaultTtlSeconds);
    const extraSeconds = isPower
      ? effectivePowerWaitSeconds(options?.args)
      : (isAsk ? effectiveAskTimeoutSeconds(options?.args) : 0);
    return (ttl + drivePollBudgetSeconds + extraSeconds) * 1000;
  }
  if (isPower) {
    return effectivePowerWaitSeconds(options?.args) * 1000 + confirmAllowanceMs + powerObservationMarginMs;
  }
  if (isAsk) {
    return effectiveAskTimeoutSeconds(options?.args) * 1000 + confirmAllowanceMs + askObservationMarginMs;
  }
  const base = Number.isFinite(verbEntry?.timeoutMs) && verbEntry.timeoutMs > 0
    ? Math.min(maxVerbTimeoutMs, Math.floor(verbEntry.timeoutMs))
    : defaultVerbTimeoutMs;
  return base + confirmAllowanceMs;
}

export function outcomeOf({ status, reason }) {
  if (typeof reason === 'string' && mappedReasonOutcomes.has(reason)) return reason;
  if (typeof status === 'string' && status) return status;
  return 'failed';
}

function isoSeconds(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function clampTtl(value) {
  if (!Number.isFinite(value)) return defaultTtlSeconds;
  return Math.min(maxTtlSeconds, Math.max(minTtlSeconds, Math.floor(value)));
}

function normalizeCommands(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => isPlainObject(item) && typeof item.name === 'string' && item.name && isPlainObject(item.remote))
    .map((item) => Object.freeze({ ...item }));
}

function immediateFailure({ requestId = null, source, status, exit, reason }) {
  return Object.freeze({
    ok: false,
    requestId,
    source,
    status,
    exit,
    reason,
    data: null,
    truncated: false,
  });
}

export function createRemoteControlSession({
  account,
  directory,
  onChange = () => {},
  now = () => Date.now(),
  makeRequestId = newRequestId,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  maxHistory = maxHistoryEntries,
  readLastDevice = () => readValue(lastDeviceStorageKey, null),
  writeLastDevice = (id) => writeValue(lastDeviceStorageKey, id),
}) {
  const inFlight = new Map();
  const deviceCache = new Map();
  const history = [];
  const storedLast = readLastDevice();
  let rememberedDeviceId = typeof storedLast === 'string' && storedLast ? storedLast : null;
  let selectedDeviceId = null;

  const state = {
    supported: false,
    selectedDeviceId: null,
    targets: [],
    history: [],
  };

  function isSupported() {
    const welcome = account.welcome();
    if (!welcome || !Array.isArray(welcome.features)) return false;
    if (account.accountKind() === 'guest') return false;
    return welcome.features.includes(sealedFeature) && welcome.features.includes(commandFeature);
  }

  function cacheFor(deviceId) {
    let entry = deviceCache.get(deviceId);
    if (!entry) {
      entry = {
        statusData: null,
        statusOutcome: null,
        exchangeStatusData: null,
        deviceStatusData: null,
        volumeData: null,
        cliVersion: '',
        commandsCliVersion: '',
        commandsLang: '',
        supportsLangArg: null,
        commands: null,
        commandsOutcome: null,
        loadingStatus: false,
        loadingStateLine: false,
        loadingCommands: false,
        activePowerRequests: new Set(),
        activeAskRequests: new Map(),
      };
      deviceCache.set(deviceId, entry);
    }
    return entry;
  }

  function buildTargets() {
    const list = Array.isArray(directory?.state?.devices) ? directory.state.devices : [];
    const mapped = list
      .filter((dev) => !dev.self && dev.commandCapable === true)
      .map((dev) => {
        const cached = deviceCache.get(dev.deviceId);
        let activeAskQuestionId = null;
        if (cached?.activeAskRequests?.size) {
          for (const qId of cached.activeAskRequests.values()) activeAskQuestionId = qId;
        }
        return Object.freeze({
          deviceId: dev.deviceId,
          deviceName: dev.deviceName,
          program: dev.program,
          presence: dev.presence,
          lastSeen: dev.lastSeen,
          commandCapable: dev.commandCapable === true,
          state: dev.state,
          reachable: isTargetReachable(dev),
          // REMOTE-CONTROL 0.11 rule 24 (W9): the transport that reaches this device. The exchange
          // server is the only carrier this product holds; `via-gd` and its polling delay arrive with
          // the bounded foreground Drive role, gated on the DEVICE-EXCHANGE item HD experiment
          // (FMSWEB-0104), so every listed device reads `server` until that role lands.
          transport: 'server',
          gdDelayMinutes: null,
          statusData: cached?.statusData ?? null,
          statusOutcome: cached?.statusOutcome ?? null,
          exchangeStatusData: cached?.exchangeStatusData ?? null,
          deviceStatusData: cached?.deviceStatusData ?? null,
          volumeData: cached?.volumeData ?? null,
          cliVersion: cached?.cliVersion ?? '',
          commandsLang: cached?.commandsLang ?? '',
          supportsLangArg: cached?.supportsLangArg ?? null,
          commands: cached?.commands ?? null,
          commandsOutcome: cached?.commandsOutcome ?? null,
          loadingStatus: Boolean(cached?.loadingStatus),
          loadingStateLine: Boolean(cached?.loadingStateLine),
          loadingCommands: Boolean(cached?.loadingCommands),
          powerCountdownActive: Boolean(cached?.activePowerRequests?.size),
          askPendingActive: Boolean(activeAskQuestionId),
          activeAskQuestionId,
        });
      });
    return sortTargets(mapped);
  }

  function publish() {
    state.supported = isSupported();
    state.selectedDeviceId = selectedDeviceId;
    state.targets = buildTargets();
    state.history = history.slice();
    onChange(state);
  }

  function updateHistory(requestId, patch) {
    const item = history.find((entry) => entry.requestId === requestId);
    if (!item) return;
    Object.assign(item, patch);
  }

  function settle(requestId, result) {
    const pending = inFlight.get(requestId);
    if (!pending) return;
    inFlight.delete(requestId);
    if (pending.timer !== null) clearTimer(pending.timer);
    const cached = deviceCache.get(pending.deviceId);
    cached?.activePowerRequests?.delete(requestId);
    cached?.activeAskRequests?.delete(requestId);
    updateHistory(requestId, {
      waiting: false,
      finishedAt: now(),
      status: result.status,
      reason: result.reason,
      exit: result.exit,
      source: result.source,
      outcome: outcomeOf(result),
    });
    publish();
    pending.resolve(Object.freeze(result));
  }

  function pruneCache() {
    const list = Array.isArray(directory?.state?.devices) ? directory.state.devices : [];
    const active = new Map(list.map((dev) => [dev.deviceId, dev]));
    for (const deviceId of [...deviceCache.keys()]) {
      const dev = active.get(deviceId);
      if (!dev || dev.self || !dev.commandCapable || dev.state === 'key-changed') {
        deviceCache.delete(deviceId);
      }
    }
    if (selectedDeviceId && !deviceCache.has(selectedDeviceId) && !active.get(selectedDeviceId)?.commandCapable) {
      selectedDeviceId = null;
    }
  }

  async function sendCommand(deviceId, verb, args = {}, {
    ttlSeconds = defaultTtlSeconds,
    timeoutMs,
    summary = '',
    risk = 'safe',
    recordHistory = true,
  } = {}) {
    if (typeof verb !== 'string' || !verb.trim()) {
      return immediateFailure({ source: 'controller', status: 'refused', exit: 10, reason: 'unknown-verb' });
    }
    if (!isPlainObject(args)) {
      return immediateFailure({ source: 'controller', status: 'refused', exit: 10, reason: 'bad-argument' });
    }
    if (account.accountKind() === 'guest') {
      return immediateFailure({ source: 'server', status: 'refused', exit: 12, reason: 'not-permitted' });
    }
    if (!isSupported()) {
      return immediateFailure({ source: 'controller', status: 'refused', exit: 1, reason: 'unsupported' });
    }
    const self = account.self();
    if (!self) {
      return immediateFailure({ source: 'controller', status: 'failed', exit: 2, reason: 'unavailable' });
    }
    const meta = directory.deviceMeta?.(deviceId) ?? null;
    if (!meta) {
      return immediateFailure({ source: 'controller', status: 'refused', exit: 1, reason: 'unavailable' });
    }
    if (!meta.commandCapable) {
      return immediateFailure({ source: 'controller', status: 'refused', exit: 1, reason: 'unsupported' });
    }
    if (meta.state === 'e2e-missing' || meta.state === 'key-changed') {
      return immediateFailure({ source: 'controller', status: 'refused', exit: 1, reason: meta.state });
    }
    const recipient = directory.recipientOf?.(deviceId) ?? null;
    if (!recipient) {
      return immediateFailure({ source: 'controller', status: 'refused', exit: 1, reason: 'unavailable' });
    }

    let requestId = makeRequestId();
    if (!validRequestId(requestId) || inFlight.has(requestId)) {
      requestId = newRequestId();
    }
    const isAsk = verb === 'device ask';
    const wireArgs = isAsk ? { ...args } : args;
    let askQuestionId = null;
    if (isAsk) {
      const providedQid = wireArgs['question-id'];
      askQuestionId = validRequestId(providedQid) ? providedQid : makeRequestId();
      if (!validRequestId(askQuestionId)) askQuestionId = newRequestId();
      wireArgs['question-id'] = askQuestionId;
    }
    const ttl = clampTtl(ttlSeconds);
    const payload = {
      v: payloadVersion,
      verb,
      args: wireArgs,
      issuedAt: isoSeconds(now()),
      ttlSeconds: ttl,
    };

    const { box } = await sealBox({
      payload,
      context: boxContext.command(requestId),
      sender: self,
      recipients: [recipient],
    });

    if (recordHistory) {
      history.unshift({
        requestId,
        deviceId,
        deviceName: meta.deviceName || deviceId,
        verb,
        summary: summary || verb,
        risk,
        sentAt: now(),
        finishedAt: null,
        waiting: true,
        outcome: 'waiting',
        status: null,
        reason: null,
        exit: null,
        source: null,
      });
      if (history.length > maxHistory) history.length = maxHistory;
    }

    return new Promise((resolve) => {
      const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Math.floor(timeoutMs)
        : commandTimeoutMs({ name: verb, timeoutMs: defaultVerbTimeoutMs, risk }, { args: wireArgs, ttlSeconds: ttl });
      const entry = {
        requestId,
        deviceId,
        timer: null,
        resolve,
      };
      inFlight.set(requestId, entry);
      if (countdownPowerVerbs.has(verb)) {
        cacheFor(deviceId).activePowerRequests.add(requestId);
      }
      if (isAsk && askQuestionId) {
        cacheFor(deviceId).activeAskRequests.set(requestId, askQuestionId);
      }
      const posted = account.post(commandRequestEnvelope({ toDeviceId: deviceId, requestId, box }));
      if (!posted) {
        settle(requestId, immediateFailure({ requestId, source: 'controller', status: 'failed', exit: 2, reason: 'unavailable' }));
        return;
      }
      entry.timer = setTimer(() => {
        settle(requestId, immediateFailure({ requestId, source: 'controller', status: 'failed', exit: 2, reason: 'timeout' }));
      }, waitMs);
      publish();
    });
  }

  async function handleCommandResult(frame) {
    if (!validRequestId(frame?.requestId)) return false;
    const pending = inFlight.get(frame.requestId);
    if (!pending || frame.fromDeviceId !== pending.deviceId) return false;

    const hasBox = frame.box !== undefined && frame.box !== null;
    const hasReason = typeof frame.reason === 'string' && frame.reason.length > 0;
    if (hasBox === hasReason) {
      log.warn('remote command-result carried ambiguous box/reason');
      settle(pending.requestId, immediateFailure({ requestId: pending.requestId, source: 'controller', status: 'failed', exit: 1, reason: 'sealed-failed' }));
      return true;
    }
    if (hasReason) {
      // A clear `unavailable` is the target being offline or not in the account (REMOTE-CONTROL rule 13): the same
      // condition the controller records as `failed` when it finds the stream down itself.
      const unavailable = frame.reason === 'unavailable';
      settle(pending.requestId, immediateFailure({
        requestId: pending.requestId,
        source: 'server',
        status: unavailable ? 'failed' : 'refused',
        exit: frame.reason === 'not-permitted' ? 12 : unavailable ? 2 : 1,
        reason: frame.reason,
      }));
      return true;
    }
    if (!isPlainObject(frame.box)) {
      settle(pending.requestId, immediateFailure({ requestId: pending.requestId, source: 'controller', status: 'failed', exit: 1, reason: 'sealed-failed' }));
      return true;
    }

    const self = account.self();
    if (!self) {
      settle(pending.requestId, immediateFailure({ requestId: pending.requestId, source: 'controller', status: 'failed', exit: 1, reason: 'sealed-failed' }));
      return true;
    }

    const opened = await openBox({
      box: frame.box,
      context: boxContext.commandResult(pending.requestId),
      self,
      trusts: (from, fromKey) => directory.trusts(from, fromKey),
    });

    if (inFlight.get(pending.requestId) !== pending) return true;
    if (!opened.ok || opened.from !== pending.deviceId) {
      log.warn(`remote command-result failed to open (${opened.ok ? 'sender-mismatch' : opened.reason})`);
      settle(pending.requestId, immediateFailure({ requestId: pending.requestId, source: 'controller', status: 'failed', exit: 1, reason: 'sealed-failed' }));
      return true;
    }

    const body = opened.payload;
    if (body.v !== payloadVersion || typeof body.status !== 'string' || !validStatuses.has(body.status) || !Number.isInteger(body.exit)) {
      settle(pending.requestId, immediateFailure({ requestId: pending.requestId, source: 'target', status: 'failed', exit: 2, reason: 'schema' }));
      return true;
    }

    const result = {
      ok: body.status === 'done' || body.status === 'accepted',
      requestId: pending.requestId,
      source: 'target',
      status: body.status,
      exit: body.exit,
      reason: typeof body.reason === 'string' && body.reason ? body.reason : null,
      data: isPlainObject(body.data) ? body.data : null,
      truncated: body.truncated === true,
    };
    settle(pending.requestId, result);
    return true;
  }

  return Object.freeze({
    state,

    online() {
      publish();
    },

    offline() {
      for (const requestId of [...inFlight.keys()]) {
        settle(requestId, immediateFailure({ requestId, source: 'controller', status: 'failed', exit: 2, reason: 'timeout' }));
      }
      deviceCache.clear();
      publish();
    },

    directoryChanged() {
      pruneCache();
      publish();
    },

    message(frame) {
      if (frame?.type !== 'command-result') return Promise.resolve(false);
      return handleCommandResult(frame);
    },

    selectDevice(deviceId) {
      selectedDeviceId = deviceId || null;
      if (selectedDeviceId) {
        rememberedDeviceId = selectedDeviceId;
        writeLastDevice(selectedDeviceId);
      }
      publish();
    },

    pickDefaultDevice() {
      const targets = buildTargets();
      const current = targets.find((t) => t.deviceId === selectedDeviceId && t.reachable);
      if (current) return current.deviceId;
      const remembered = rememberedDeviceId
        ? targets.find((t) => t.deviceId === rememberedDeviceId && t.reachable)
        : null;
      const picked = remembered ?? targets.find((t) => t.reachable) ?? null;
      const nextId = picked?.deviceId ?? null;
      if (nextId !== selectedDeviceId) {
        selectedDeviceId = nextId;
        publish();
      }
      return nextId;
    },

    sendCommand,

    // REMOTE-CONTROL 0.24 rule 30 (R21d): fan out one shared question-id across several targets,
    // accept the first answered result, withdraw every other still-pending target immediately, or
    // settle at once if every target finishes without an answer.
    askDevices(deviceIds, askArgs = {}, options = {}) {
      const uniqueTargets = [...new Set((Array.isArray(deviceIds) ? deviceIds : []).filter((id) => typeof id === 'string' && id))];
      const rawQuestionId = isPlainObject(askArgs) ? askArgs['question-id'] : '';
      let questionId = validRequestId(rawQuestionId) ? rawQuestionId : makeRequestId();
      if (!validRequestId(questionId)) questionId = newRequestId();
      if (uniqueTargets.length === 0) {
        return Promise.resolve(Object.freeze({ ok: false, questionId, winner: null, results: Object.freeze([]) }));
      }
      const sharedArgs = isPlainObject(askArgs) ? { ...askArgs, 'question-id': questionId } : { 'question-id': questionId };
      return new Promise((resolve) => {
        const pending = new Set(uniqueTargets);
        const results = [];
        let winner = null;
        for (const targetId of uniqueTargets) {
          sendCommand(targetId, 'device ask', sharedArgs, options).then((res) => {
            pending.delete(targetId);
            const entry = Object.freeze({ deviceId: targetId, ...res });
            results.push(entry);
            if (!winner && res.ok && res.status === 'done' && res.data?.outcome === 'answered') {
              winner = entry;
              for (const otherId of pending) {
                sendCommand(
                  otherId,
                  'device ask-cancel',
                  { 'question-id': questionId },
                  { ttlSeconds: options.ttlSeconds, recordHistory: options.recordCancelHistory ?? false },
                ).catch((error) => {
                  log.warn(`remote ask-cancel fan-out failed: ${error?.message ?? 'unknown'}`);
                });
              }
              resolve(Object.freeze({ ok: true, questionId, winner, results: Object.freeze(results.slice()) }));
              return;
            }
            if (!winner && pending.size === 0) {
              resolve(Object.freeze({ ok: false, questionId, winner: null, results: Object.freeze(results.slice()) }));
            }
          });
        }
      });
    },

    async queryStatus(deviceId) {
      const cache = cacheFor(deviceId);
      cache.loadingStatus = true;
      publish();
      const outcome = await sendCommand(deviceId, 'status', {}, { recordHistory: false });
      cache.loadingStatus = false;
      cache.statusOutcome = outcome;
      if (outcome.ok && outcome.data) {
        cache.statusData = outcome.data;
        if (typeof outcome.data.cliVersion === 'string' && outcome.data.cliVersion) {
          cache.cliVersion = outcome.data.cliVersion;
        }
      }
      publish();
      return outcome;
    },

    async queryStateLine(deviceId) {
      const cache = cacheFor(deviceId);
      cache.loadingStateLine = true;
      publish();
      const [statusOutcome, exchangeOutcome, deviceOutcome] = await Promise.all([
        sendCommand(deviceId, 'status', {}, { recordHistory: false }),
        sendCommand(deviceId, 'exchange status', {}, { recordHistory: false }),
        sendCommand(deviceId, 'device status', {}, { recordHistory: false }),
      ]);
      cache.loadingStateLine = false;
      cache.statusOutcome = statusOutcome;
      if (statusOutcome.ok && statusOutcome.data) {
        cache.statusData = statusOutcome.data;
        if (typeof statusOutcome.data.cliVersion === 'string' && statusOutcome.data.cliVersion) {
          cache.cliVersion = statusOutcome.data.cliVersion;
        }
      }
      if (exchangeOutcome.ok && exchangeOutcome.data) {
        cache.exchangeStatusData = exchangeOutcome.data;
      }
      if (deviceOutcome.ok && deviceOutcome.data) {
        cache.deviceStatusData = deviceOutcome.data;
      }
      publish();
      return Object.freeze({ statusOutcome, exchangeOutcome, deviceOutcome });
    },

    async queryVolume(deviceId) {
      const cache = cacheFor(deviceId);
      const outcome = await sendCommand(deviceId, 'device volume-get', {}, { recordHistory: false });
      if (outcome.ok && outcome.data) {
        cache.volumeData = outcome.data;
        publish();
      }
      return outcome;
    },

    async loadCommands(deviceId, { force = false, lang = '' } = {}) {
      const cache = cacheFor(deviceId);
      const reqLang = typeof lang === 'string' ? lang.trim() : '';
      const versionMatches = !cache.cliVersion || cache.commandsCliVersion === cache.cliVersion;
      const langMatches = !reqLang
        || cache.commandsLang === reqLang
        || (cache.supportsLangArg === false && cache.commandsLang === '');
      if (!force && cache.commands && versionMatches && langMatches) {
        return Object.freeze({
          ok: true,
          cached: true,
          cliVersion: cache.commandsCliVersion,
          lang: cache.commandsLang,
          commands: cache.commands,
          outcome: cache.commandsOutcome,
        });
      }
      cache.loadingCommands = true;
      publish();
      let outcome;
      let usedLang = '';
      if (cache.supportsLangArg === true && reqLang) {
        outcome = await sendCommand(deviceId, 'commands', { lang: reqLang }, { recordHistory: false });
        if (outcome.ok) {
          usedLang = reqLang;
        } else if (outcome.reason === 'bad-argument') {
          cache.supportsLangArg = false;
          outcome = await sendCommand(deviceId, 'commands', {}, { recordHistory: false });
        }
      } else {
        outcome = await sendCommand(deviceId, 'commands', {}, { recordHistory: false });
        if (outcome.ok && outcome.data) {
          const initialCommands = normalizeCommands(outcome.data.commands);
          const commandsVerb = initialCommands.find((item) => item.name === 'commands');
          const hasLang = Boolean(
            commandsVerb
            && Array.isArray(commandsVerb.args)
            && commandsVerb.args.some((arg) => arg?.name === 'lang'),
          );
          cache.supportsLangArg = hasLang;
          if (hasLang && reqLang) {
            const langOutcome = await sendCommand(deviceId, 'commands', { lang: reqLang }, { recordHistory: false });
            if (langOutcome.ok && langOutcome.data) {
              outcome = langOutcome;
              usedLang = reqLang;
            }
          }
        }
      }
      cache.loadingCommands = false;
      cache.commandsOutcome = outcome;
      if (outcome.ok && outcome.data) {
        const version = typeof outcome.data.cliVersion === 'string' ? outcome.data.cliVersion : cache.cliVersion;
        const commands = Object.freeze(normalizeCommands(outcome.data.commands));
        cache.cliVersion = version || cache.cliVersion;
        cache.commandsCliVersion = version;
        cache.commandsLang = usedLang;
        cache.commands = commands;
        publish();
        return Object.freeze({ ok: true, cached: false, cliVersion: version, lang: usedLang, commands, outcome });
      }
      publish();
      return Object.freeze({
        ok: false,
        cached: false,
        cliVersion: cache.cliVersion,
        lang: cache.commandsLang,
        commands: cache.commands ?? Object.freeze([]),
        outcome,
      });
    },

    cachedCommands(deviceId) {
      const cache = deviceCache.get(deviceId);
      if (!cache?.commands) return null;
      return Object.freeze({ cliVersion: cache.commandsCliVersion, lang: cache.commandsLang, commands: cache.commands });
    },
  });
}
