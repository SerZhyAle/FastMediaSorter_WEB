import os from 'node:os';
import {
  createAccountStream,
  enrollEnvelope,
  helloEnvelope,
  keepaliveProposal,
  revokeEnvelope,
  StreamEnded,
} from '../web/data/account-stream.js';
import { encodeValue, readConnectionString } from '../web/data/connection-string.js';
import { fromBase64Url, toBase64Url } from '../web/data/e2e/bytes.js';
import { e2eKeyMember } from '../web/data/e2e/device-public-key.js';
import { createDirectorySession } from '../web/app/directory.js';
import { createRemoteControlSession } from '../web/app/remote-control-session.js';
import { createFileVaultLock, createMemoryVaultLock, createOsVault, generateAgentKeyPair, importAgentPrivateKey } from './key-vault.js';
import { actionableRefusal } from './messages.js';
import { createTlsSocketClass } from './tls-websocket.js';

export const agentProduct = 'fms-web';
export const agentProductDisplayName = 'FastMediaSorter Agent Client';
export const agentProductVersion = '0.2.0';
export const agentCliVersion = '1.0';
export const agentCapabilities = Object.freeze(['e2e-v1']);
export const agentRoles = Object.freeze([]);
const revocationReasons = new Set(['device-revoked', 'bad-credentials']);
const defaultPermissionTimeoutMs = 5000;

export const safeBroadcastVerbs = Object.freeze([
  'status',
  'version',
  'exchange status',
  'device status',
  'device volume-get',
  'broadcast list',
  'commands',
]);
const safeBroadcastVerbSet = new Set(safeBroadcastVerbs);

export function defaultAgentDeviceName(hostname = os.hostname()) {
  const clean = String(hostname ?? '').trim();
  const raw = clean ? `Agent on ${clean}` : 'Agent on this computer';
  return raw.slice(0, 64);
}

export function normalizeVerbName(verb) {
  return String(verb ?? '').trim().replace(/\s+/g, ' ');
}

export function isHarmlessBroadcastVerb(verb) {
  return safeBroadcastVerbSet.has(normalizeVerbName(verb).toLowerCase());
}

function normalizeLabel(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function briefMatch(dev) {
  return Object.freeze({
    deviceId: dev.deviceId,
    deviceName: dev.deviceName,
    program: dev.program?.name ?? '',
    presence: dev.presence,
    commandCapable: dev.commandCapable === true,
  });
}

// Resolves a user-supplied device selector (exact deviceId, exact case-insensitive deviceName, or
// unambiguous substring of deviceName) across all non-self account devices. Refuses alike/ambiguous
// names showing every match, and explains plainly when a matched device does not accept commands.
export function resolveDeviceSelector(devices, selector) {
  const query = String(selector ?? '').trim();
  if (!query) {
    return Object.freeze({
      ok: false,
      exit: 10,
      status: 'refused',
      reason: 'bad-argument',
      query: '',
      message: actionableRefusal({ reason: 'bad-argument' }),
    });
  }
  const peers = Array.isArray(devices) ? devices.filter((d) => d && !d.self) : [];

  const byId = peers.find((d) => d.deviceId === query);
  if (byId) {
    return checkTargetCapability(byId);
  }

  const needle = normalizeLabel(query);
  const exact = peers.filter((d) => normalizeLabel(d.deviceName) === needle);
  if (exact.length === 1) {
    return checkTargetCapability(exact[0]);
  }
  if (exact.length > 1) {
    const matches = Object.freeze(exact.map(briefMatch));
    return Object.freeze({
      ok: false,
      exit: 10,
      status: 'refused',
      reason: 'ambiguous-device',
      query,
      matches,
      message: actionableRefusal({ reason: 'ambiguous-device', query, matches }),
    });
  }

  const partial = peers.filter((d) => normalizeLabel(d.deviceName).includes(needle));
  if (partial.length === 1) {
    return checkTargetCapability(partial[0]);
  }
  if (partial.length > 1) {
    const matches = Object.freeze(partial.map(briefMatch));
    return Object.freeze({
      ok: false,
      exit: 10,
      status: 'refused',
      reason: 'ambiguous-device',
      query,
      matches,
      message: actionableRefusal({ reason: 'ambiguous-device', query, matches }),
    });
  }

  return Object.freeze({
    ok: false,
    exit: 11,
    status: 'refused',
    reason: 'device-not-found',
    query,
    matches: Object.freeze([]),
    message: actionableRefusal({ reason: 'device-not-found', query }),
  });
}

function checkTargetCapability(device) {
  if (!device.commandCapable) {
    return Object.freeze({
      ok: false,
      exit: 1,
      status: 'refused',
      reason: 'unsupported',
      deviceId: device.deviceId,
      deviceName: device.deviceName,
      message: actionableRefusal({ reason: 'unsupported', deviceName: device.deviceName }),
    });
  }
  if (device.state === 'e2e-missing' || device.state === 'key-changed') {
    return Object.freeze({
      ok: false,
      exit: 1,
      status: 'refused',
      reason: device.state,
      deviceId: device.deviceId,
      deviceName: device.deviceName,
      message: actionableRefusal({ reason: device.state, deviceName: device.deviceName }),
    });
  }
  return Object.freeze({ ok: true, device });
}

function extractRemoteCommands(data) {
  const raw = Array.isArray(data?.commands) ? data.commands : [];
  return raw
    .filter((item) => item && typeof item === 'object' && typeof item.name === 'string' && item.name && item.remote && typeof item.remote === 'object')
    .map((item) => Object.freeze({ ...item }));
}

function summarizeTargetPermissions(target, probeOutcome) {
  if (!target.reachable) {
    const reason = target.state || (target.presence === 'online' ? 'unavailable' : 'offline');
    const summary = target.state
      ? actionableRefusal({ reason: target.state, deviceName: target.deviceName })
      : (target.lastSeen ? `offline (last seen ${target.lastSeen})` : 'offline');
    return Object.freeze({
      status: reason,
      allowed: Object.freeze([]),
      ask: Object.freeze([]),
      denied: Object.freeze([]),
      verbs: Object.freeze([]),
      summary,
    });
  }
  if (!probeOutcome || !probeOutcome.ok) {
    const reason = probeOutcome?.reason || 'unavailable';
    return Object.freeze({
      status: reason,
      allowed: Object.freeze([]),
      ask: Object.freeze([]),
      denied: Object.freeze([]),
      verbs: Object.freeze([]),
      summary: actionableRefusal({
        reason,
        verb: 'commands',
        deviceName: target.deviceName,
        source: probeOutcome?.source,
        status: probeOutcome?.status,
      }),
    });
  }
  const cmds = extractRemoteCommands(probeOutcome.data);
  const verbs = Object.freeze(cmds.map((c) => c.name));
  const hasAccess = cmds.some((c) => typeof c.remote?.access === 'string');
  if (!hasAccess) {
    return Object.freeze({
      status: 'listed',
      allowed: verbs,
      ask: Object.freeze([]),
      denied: Object.freeze([]),
      verbs,
      summary: verbs.length ? `${verbs.length} command(s): ${verbs.join(', ')}` : 'no remote commands listed',
    });
  }
  const allowed = Object.freeze(cmds.filter((c) => c.remote.access === 'always').map((c) => c.name));
  const ask = Object.freeze(cmds.filter((c) => c.remote.access === 'ask').map((c) => c.name));
  const denied = Object.freeze(cmds.filter((c) => c.remote.access === 'no-access').map((c) => c.name));
  const parts = [];
  if (allowed.length) parts.push(`allowed: ${allowed.join(', ')}`);
  if (ask.length) parts.push(`ask: ${ask.join(', ')}`);
  if (denied.length && !allowed.length && !ask.length) parts.push('no commands allowed');
  else if (denied.length) parts.push(`denied: ${denied.length}`);
  return Object.freeze({
    status: (allowed.length || ask.length) ? 'granted' : 'not-permitted',
    allowed,
    ask,
    denied,
    verbs,
    summary: parts.length ? parts.join('; ') : 'no commands allowed',
  });
}

function revocationMessage(reason) {
  return actionableRefusal({ reason });
}

function revokedRefusal(reason) {
  return Object.freeze({
    ok: false,
    exit: 12,
    status: 'refused',
    reason,
    message: revocationMessage(reason),
  });
}

function busyRefusal() {
  return Object.freeze({
    ok: false,
    exit: 11,
    status: 'busy',
    reason: 'busy',
    message: actionableRefusal({ reason: 'busy' }),
  });
}

function alreadyEnrolledRefusal(existing) {
  return Object.freeze({
    ok: false,
    exit: 12,
    status: 'refused',
    reason: 'already-enrolled',
    message: actionableRefusal({
      reason: 'already-enrolled',
      existingHost: existing.host,
      existingLogin: existing.login,
    }),
    existingHost: existing.host,
    existingLogin: existing.login,
    existingDeviceId: existing.deviceId,
  });
}

function normalizeHost(host) {
  const raw = String(host ?? '').trim();
  if (!raw) return '';
  const parsed = readConnectionString(`FMSEXCH1:x=${encodeValue(raw)}`);
  return parsed.ok ? parsed.fields.x : raw.toLowerCase();
}

function normalizeLogin(login) {
  return String(login ?? '').trim().toLowerCase();
}

function isSameAccount(existing, host, login) {
  if (!existing) return false;
  return normalizeHost(existing.host) === normalizeHost(host)
    && normalizeLogin(existing.login) === normalizeLogin(login);
}

function reusableKeyPair(existing) {
  if (!existing || typeof existing.privateKeyJwk !== 'object' || !existing.privateKeyJwk) return null;
  if (typeof existing.publicKeyB64 !== 'string' || !existing.publicKeyB64) return null;
  try {
    const publicKey = fromBase64Url(existing.publicKeyB64);
    if (publicKey.length !== 65) return null;
    return Object.freeze({ privateKeyJwk: existing.privateKeyJwk, publicKey });
  } catch {
    return null;
  }
}

function forgetNotToldMessage(reason) {
  if (reason === 'device-revoked') {
    return 'This device was already revoked on the server; local credentials were cleared.';
  }
  return 'The server was not told; this device stays in the account list until another device removes it.';
}

function newDeviceId() {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
}

function socketUrlOf(host) {
  return `wss://${host}/v2/ws`;
}

function createVaultTrustStore(record) {
  let dirty = false;
  return Object.freeze({
    get dirty() {
      return dirty;
    },
    loadTrust() {
      const map = new Map();
      for (const [deviceId, kem] of Object.entries(record.trust ?? {})) {
        if (typeof kem === 'string') map.set(deviceId, kem);
      }
      return map;
    },
    saveTrust(_ownDeviceId, map) {
      record.trust = Object.fromEntries(map);
      dirty = true;
    },
  });
}

// Standalone agent controller client (`REMOTE-CONTROL` 0.22 rule 15).
// Enrolls as its own `e2e-v1`-only device (never declares `command-v1`), persists its token and
// private key strictly inside the OS secret store, reuses the repository's sealing and controller
// modules, and exposes listTargets, listCommands, runCommand, and runCommandAll.
export function createAgentClient({
  vault = createOsVault(),
  SocketFactory = ({ expectedFp, hasEntry = false }) => createTlsSocketClass({ expectedFp, hasEntry }),
  now = () => Date.now(),
  platform = process.platform,
  hostname = os.hostname(),
  lock = null,
  lockWaitMs = 5000,
  lockPollMs = 50,
  permissionTimeoutMs = defaultPermissionTimeoutMs,
} = {}) {
  const vaultLock = lock ?? vault?.lock ?? (vault?.lockPath ? createFileVaultLock(vault.lockPath) : createMemoryVaultLock());

  async function withVaultLock(work) {
    const release = await vaultLock.acquire({ waitMs: lockWaitMs, pollMs: lockPollMs });
    if (!release) return busyRefusal();
    try {
      return await work();
    } finally {
      release();
    }
  }

  async function markRevoked(record, reason) {
    // Keep privateKeyJwk beside deviceId so same-account re-enroll after bad-credentials or
    // device-revoked reuses the key pair (DEVICE-EXCHANGE item DF).
    await vault.save({
      ...record,
      deviceToken: null,
      revoked: true,
      revokedReason: reason,
    });
  }

  function withSession(work) {
    return withVaultLock(async () => {
      const record = await vault.load();
      if (!record) {
        return Object.freeze({
          ok: false,
          exit: 1,
          status: 'failed',
          reason: 'not-enrolled',
          message: actionableRefusal({ reason: 'not-enrolled' }),
        });
      }
      if (record.revoked || !record.deviceToken || !record.privateKeyJwk) {
        return revokedRefusal(record.revokedReason || 'device-revoked');
      }
      const privateKey = await importAgentPrivateKey(record.privateKeyJwk);
      const publicKey = fromBase64Url(record.publicKeyB64);
      const self = Object.freeze({ deviceId: record.deviceId, privateKey, publicKey });
      const trustStore = createVaultTrustStore(record);

      let welcome = null;
      let accountKind = record.accountKind ?? 'member';
      let directory = null;
      let remote = null;
      let streamEndedReason = null;

      const stream = createAccountStream({
        url: socketUrlOf(record.host),
        Socket: SocketFactory({ expectedFp: record.fp || '', hasEntry: true }),
        onEnd: (endReason) => {
          streamEndedReason = endReason;
          remote?.offline();
          directory?.offline();
        },
        onMessage: (message) => {
          directory?.message(message);
          remote?.message(message);
        },
      });

      const outcome = await stream.open(helloEnvelope({
        deviceId: record.deviceId,
        deviceToken: record.deviceToken,
        productVersion: agentProductVersion,
        keepaliveSeconds: keepaliveProposal,
      }));

      if (outcome.kind !== 'welcome') {
        stream.close();
        const reason = outcome.kind === 'refused' ? outcome.reason : outcome.kind;
        if (outcome.kind === 'refused' && revocationReasons.has(reason)) {
          await markRevoked(record, reason);
          return revokedRefusal(reason);
        }
        const exit = reason === 'signed-out' ? 12 : 2;
        return Object.freeze({
          ok: false,
          exit,
          status: 'refused',
          reason,
          message: actionableRefusal({ reason, expectedFp: outcome.expectedFp, actualFp: outcome.actualFp }),
        });
      }

      welcome = outcome.welcome;
      accountKind = welcome.accountKind;

      const control = Object.freeze({
        async request(message, answer) {
          try {
            return await stream.request(message, answer);
          } catch (error) {
            if (error instanceof StreamEnded) return null;
            throw error;
          }
        },
        post(message) {
          return stream.post(message);
        },
        self() {
          return self;
        },
        welcome() {
          return welcome;
        },
        accountKind() {
          return accountKind;
        },
      });

      directory = createDirectorySession({ control, store: trustStore });
      remote = createRemoteControlSession({ account: control, directory, now });

      try {
        await directory.online();
        remote.online();
        const result = await work({ control, directory, remote, record, stream });
        if (revocationReasons.has(streamEndedReason)) {
          await markRevoked(record, streamEndedReason);
          return revokedRefusal(streamEndedReason);
        }
        if (trustStore.dirty || accountKind !== record.accountKind) {
          record.accountKind = accountKind;
          await vault.save(record);
        }
        return result;
      } catch (error) {
        if (revocationReasons.has(streamEndedReason)) {
          await markRevoked(record, streamEndedReason);
          return revokedRefusal(streamEndedReason);
        }
        throw error;
      } finally {
        remote.offline();
        directory.offline();
        stream.close({ bye: true });
      }
    });
  }

  return Object.freeze({
    async enroll({
      connectionString = '',
      host = '',
      fp = '',
      login = '',
      password = '',
      pairingCode = '',
      deviceName = '',
      replace = false,
    } = {}) {
      let targetHost = host;
      let targetFp = fp;
      let targetLogin = login;
      if (connectionString) {
        const parsed = readConnectionString(connectionString);
        if (!parsed.ok) {
          return Object.freeze({
            ok: false,
            exit: 10,
            reason: parsed.reason,
            message: actionableRefusal({ reason: parsed.reason, context: 'enroll' }),
          });
        }
        targetHost = parsed.fields.x;
        targetFp = parsed.fields.fp ?? targetFp;
        targetLogin = targetLogin || parsed.fields.u || '';
      }
      targetHost = normalizeHost(targetHost);
      targetLogin = String(targetLogin ?? '').trim();
      if (!targetHost || !targetLogin || (!password && !pairingCode)) {
        return Object.freeze({
          ok: false,
          exit: 10,
          reason: 'missing-credentials',
          message: actionableRefusal({ reason: 'missing-credentials', context: 'enroll' }),
        });
      }
      const explicitName = typeof deviceName === 'string' ? deviceName.trim().slice(0, 64) : '';
      return withVaultLock(async () => {
        const existing = await vault.load();
        const sameAccount = isSameAccount(existing, targetHost, targetLogin);
        if (existing && !sameAccount && !replace) {
          return alreadyEnrolledRefusal(existing);
        }

        const reusedKeys = sameAccount ? reusableKeyPair(existing) : null;
        const keys = reusedKeys ?? await generateAgentKeyPair();
        const deviceId = (sameAccount && typeof existing.deviceId === 'string' && existing.deviceId)
          ? existing.deviceId
          : newDeviceId();
        const name = explicitName || (sameAccount && existing.deviceName) || defaultAgentDeviceName(hostname);
        const effectiveFp = targetFp || (sameAccount ? (existing.fp || '') : '');
        const trust = sameAccount && existing.trust && typeof existing.trust === 'object'
          ? { ...existing.trust }
          : {};

        const stream = createAccountStream({
          url: socketUrlOf(targetHost),
          Socket: SocketFactory({ expectedFp: effectiveFp, hasEntry: Boolean(sameAccount) }),
        });
        const secretMember = pairingCode
          ? { pairingCode: String(pairingCode).trim().toUpperCase() }
          : { password: String(password) };
        let outcome;
        try {
          outcome = await stream.open(enrollEnvelope({
            login: targetLogin,
            ...secretMember,
            deviceId,
            deviceName: name,
            product: agentProduct,
            productVersion: agentProductVersion,
            platform,
            roles: [...agentRoles],
            capabilities: [...agentCapabilities],
            keepaliveSeconds: keepaliveProposal,
            e2eKey: e2eKeyMember(keys.publicKey),
          }));
        } finally {
          stream.close({ bye: true });
        }
        if (outcome.kind !== 'enrolled') {
          const reason = outcome.kind === 'refused' ? outcome.reason : outcome.kind;
          if (outcome.kind === 'certificate-not-named' || outcome.kind === 'certificate-changed') {
            return Object.freeze({
              ok: false,
              exit: 1,
              reason,
              expectedFp: outcome.expectedFp ?? '',
              actualFp: outcome.actualFp ?? '',
              message: actionableRefusal({
                reason,
                expectedFp: outcome.expectedFp ?? '',
                actualFp: outcome.actualFp ?? '',
                context: 'enroll',
              }),
            });
          }
          return Object.freeze({
            ok: false,
            exit: 1,
            reason,
            message: actionableRefusal({ reason, context: 'enroll' }),
          });
        }
        const record = {
          v: 1,
          host: targetHost,
          fp: effectiveFp,
          login: outcome.welcome.account || targetLogin,
          deviceId,
          deviceName: name,
          accountKind: outcome.welcome.accountKind,
          deviceToken: outcome.deviceToken,
          privateKeyJwk: keys.privateKeyJwk,
          publicKeyB64: toBase64Url(keys.publicKey),
          trust,
        };
        await vault.save(record);
        return Object.freeze({
          ok: true,
          exit: 0,
          host: record.host,
          login: record.login,
          deviceId: record.deviceId,
          deviceName: record.deviceName,
        });
      });
    },

    async enrollmentInfo() {
      const record = await vault.load();
      if (!record) return Object.freeze({ enrolled: false });
      if (record.revoked || !record.deviceToken) {
        const reason = record.revokedReason || 'device-revoked';
        return Object.freeze({
          enrolled: false,
          revoked: true,
          reason,
          message: revocationMessage(reason),
          host: record.host,
          login: record.login,
          deviceId: record.deviceId,
          deviceName: record.deviceName,
          accountKind: record.accountKind,
        });
      }
      return Object.freeze({
        enrolled: true,
        host: record.host,
        login: record.login,
        deviceId: record.deviceId,
        deviceName: record.deviceName,
        accountKind: record.accountKind,
      });
    },

    listTargets({ includePermissions = true, permissionTimeoutMs: timeoutOverride } = {}) {
      return withSession(async ({ directory, remote }) => {
        const probeWait = Number.isFinite(timeoutOverride) && timeoutOverride > 0
          ? Math.floor(timeoutOverride)
          : permissionTimeoutMs;
        const targets = await Promise.all(remote.state.targets.map(async (target) => {
          let permissions = null;
          if (includePermissions) {
            let probe = null;
            if (target.reachable && remote.state.supported) {
              probe = await remote.sendCommand(target.deviceId, 'commands', {}, {
                timeoutMs: probeWait,
                recordHistory: false,
              });
            }
            permissions = summarizeTargetPermissions(target, probe);
          }
          return Object.freeze({
            deviceId: target.deviceId,
            deviceName: target.deviceName,
            program: target.program.name,
            presence: target.presence,
            lastSeen: target.lastSeen,
            state: target.state,
            reachable: target.reachable,
            ...(permissions ? { permissions } : {}),
          });
        }));
        const otherDevices = (Array.isArray(directory.state.devices) ? directory.state.devices : [])
          .filter((dev) => !dev.self && !dev.commandCapable)
          .map((dev) => Object.freeze({
            deviceId: dev.deviceId,
            deviceName: dev.deviceName,
            program: dev.program.name,
            presence: dev.presence,
            lastSeen: dev.lastSeen,
            state: dev.state,
            reachable: false,
            acceptsCommands: false,
          }));
        return Object.freeze({
          ok: true,
          exit: 0,
          supported: remote.state.supported,
          targets: Object.freeze(targets),
          otherDevices: Object.freeze(otherDevices),
        });
      });
    },

    listCommands(deviceSelector) {
      if (!deviceSelector || !String(deviceSelector).trim()) {
        return Promise.resolve(Object.freeze({
          ok: false,
          exit: 10,
          status: 'refused',
          reason: 'bad-argument',
          message: actionableRefusal({ reason: 'bad-argument' }),
        }));
      }
      return withSession(async ({ directory, remote }) => {
        const resolved = resolveDeviceSelector(directory.state.devices, deviceSelector);
        if (!resolved.ok) return resolved;
        const target = resolved.device;
        const res = await remote.loadCommands(target.deviceId);
        const reason = res.ok ? null : (res.outcome?.reason ?? 'unavailable');
        return Object.freeze({
          ok: res.ok,
          exit: res.ok ? 0 : (res.outcome?.exit ?? 1),
          status: res.ok ? 'done' : (res.outcome?.status ?? 'failed'),
          reason,
          deviceId: target.deviceId,
          deviceName: target.deviceName,
          cliVersion: res.cliVersion,
          commands: res.commands,
          ...(res.ok ? {} : {
            message: actionableRefusal({
              reason,
              verb: 'commands',
              deviceName: target.deviceName,
              source: res.outcome?.source,
              status: res.outcome?.status,
            }),
          }),
        });
      });
    },

    runCommand(deviceSelector, verb, args = {}, options = {}) {
      const cleanVerb = normalizeVerbName(verb);
      if (!deviceSelector || !String(deviceSelector).trim() || !cleanVerb) {
        return Promise.resolve(Object.freeze({
          ok: false,
          exit: 10,
          status: 'refused',
          reason: 'bad-argument',
          verb: cleanVerb,
          data: null,
          truncated: false,
          message: actionableRefusal({ reason: 'bad-argument', verb: cleanVerb }),
        }));
      }
      return withSession(async ({ directory, remote }) => {
        const resolved = resolveDeviceSelector(directory.state.devices, deviceSelector);
        if (!resolved.ok) {
          return Object.freeze({
            ...resolved,
            verb: cleanVerb,
            data: null,
            truncated: false,
          });
        }
        const target = resolved.device;
        const res = await remote.sendCommand(target.deviceId, cleanVerb, args, options);
        return Object.freeze({
          ...res,
          deviceId: target.deviceId,
          deviceName: target.deviceName,
          verb: cleanVerb,
          ...(res.ok ? {} : {
            message: actionableRefusal({
              reason: res.reason,
              verb: cleanVerb,
              deviceName: target.deviceName,
              source: res.source,
              status: res.status,
            }),
          }),
        });
      });
    },

    runCommandAll(verb, args = {}, options = {}) {
      const cleanVerb = normalizeVerbName(verb);
      if (!cleanVerb) {
        return Promise.resolve(Object.freeze({
          ok: false,
          exit: 10,
          status: 'refused',
          reason: 'bad-argument',
          verb: '',
          message: actionableRefusal({ reason: 'bad-argument' }),
        }));
      }
      if (!isHarmlessBroadcastVerb(cleanVerb)) {
        return Promise.resolve(Object.freeze({
          ok: false,
          exit: 12,
          status: 'refused',
          reason: 'not-safe-for-all',
          verb: cleanVerb,
          message: actionableRefusal({ reason: 'not-safe-for-all', verb: cleanVerb }),
        }));
      }
      return withSession(async ({ remote }) => {
        const targets = remote.state.targets;
        if (targets.length === 0) {
          return Object.freeze({
            ok: true,
            exit: 0,
            verb: cleanVerb,
            results: Object.freeze([]),
            message: 'No devices accepting commands found in this account.',
          });
        }
        const results = await Promise.all(targets.map(async (target) => {
          if (!target.reachable) {
            const reason = target.state || 'unavailable';
            const status = target.state ? 'refused' : 'failed';
            const exit = target.state ? 1 : 2;
            return Object.freeze({
              ok: false,
              exit,
              status,
              reason,
              deviceId: target.deviceId,
              deviceName: target.deviceName,
              program: target.program.name,
              presence: target.presence,
              lastSeen: target.lastSeen,
              reachable: false,
              verb: cleanVerb,
              data: null,
              truncated: false,
              message: actionableRefusal({ reason, verb: cleanVerb, deviceName: target.deviceName }),
            });
          }
          const res = await remote.sendCommand(target.deviceId, cleanVerb, args, options);
          return Object.freeze({
            ...res,
            deviceId: target.deviceId,
            deviceName: target.deviceName,
            program: target.program.name,
            presence: target.presence,
            lastSeen: target.lastSeen,
            reachable: true,
            verb: cleanVerb,
            ...(res.ok ? {} : {
              message: actionableRefusal({
                reason: res.reason,
                verb: cleanVerb,
                deviceName: target.deviceName,
                source: res.source,
                status: res.status,
              }),
            }),
          });
        }));
        const anyOk = results.some((r) => r.ok);
        const allOk = results.every((r) => r.ok);
        return Object.freeze({
          ok: anyOk,
          exit: anyOk ? 0 : (results[0]?.exit ?? 1),
          partial: anyOk && !allOk,
          verb: cleanVerb,
          results: Object.freeze(results),
        });
      });
    },

    forget() {
      return withVaultLock(async () => {
        const record = await vault.load();
        if (!record) {
          await vault.clear();
          return Object.freeze({ ok: true, exit: 0, outcome: 'none', serverTold: false });
        }

        const { deviceId } = record;
        let serverTold = false;
        let reason = null;

        if (record.revoked || !record.deviceToken) {
          reason = record.revokedReason || 'device-revoked';
        } else {
          let stream = null;
          try {
            stream = createAccountStream({
              url: socketUrlOf(record.host),
              Socket: SocketFactory({ expectedFp: record.fp || '', hasEntry: true }),
            });
            const outcome = await stream.open(helloEnvelope({
              deviceId: record.deviceId,
              deviceToken: record.deviceToken,
              productVersion: agentProductVersion,
              keepaliveSeconds: keepaliveProposal,
            }));
            if (outcome.kind === 'welcome') {
              const sent = stream.post(revokeEnvelope({ deviceId: record.deviceId }));
              if (sent) {
                serverTold = true;
              } else {
                reason = 'send-failed';
              }
            } else {
              reason = outcome.kind === 'refused' ? (outcome.reason || 'refused') : outcome.kind;
            }
          } catch {
            reason = 'unreachable';
          } finally {
            // DEVICE-EXCHANGE item AB: close the stream without `bye` after best-effort `revoke`.
            stream?.close({ bye: false });
          }
        }

        await vault.clear();
        if (serverTold) {
          return Object.freeze({
            ok: true,
            exit: 0,
            outcome: 'signed-out',
            serverTold: true,
            deviceId,
          });
        }
        return Object.freeze({
          ok: true,
          exit: 0,
          outcome: 'signed-out',
          serverTold: false,
          deviceId,
          reason,
          message: forgetNotToldMessage(reason),
        });
      });
    },
  });
}
