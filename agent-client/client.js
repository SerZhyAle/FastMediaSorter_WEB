import {
  createAccountStream,
  enrollEnvelope,
  helloEnvelope,
  keepaliveProposal,
  revokeEnvelope,
  StreamEnded,
} from '../web/data/account-stream.js';
import { readConnectionString } from '../web/data/connection-string.js';
import { fromBase64Url, toBase64Url } from '../web/data/e2e/bytes.js';
import { e2eKeyMember } from '../web/data/e2e/device-public-key.js';
import { createDirectorySession } from '../web/app/directory.js';
import { createRemoteControlSession } from '../web/app/remote-control-session.js';
import { createOsVault, generateAgentKeyPair, importAgentPrivateKey } from './key-vault.js';
import { createTlsSocketClass } from './tls-websocket.js';

export const agentProduct = 'fms-web';
export const agentProductVersion = '0.1.0';
export const agentCapabilities = Object.freeze(['e2e-v1']);
export const agentRoles = Object.freeze([]);
const defaultAgentName = 'FastMediaSorter Agent';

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

// Standalone agent controller client (`REMOTE-CONTROL` 0.13 rule 15).
// Enrolls as its own `e2e-v1`-only device (never declares `command-v1`), persists its token and
// private key strictly inside the OS secret store, reuses the repository's sealing and controller
// modules, and exposes listTargets, listCommands, and runCommand.
export function createAgentClient({
  vault = createOsVault(),
  SocketFactory = ({ expectedFp }) => createTlsSocketClass({ expectedFp }),
  now = () => Date.now(),
  platform = process.platform,
} = {}) {
  async function withSession(work) {
    const record = await vault.load();
    if (!record) {
      return Object.freeze({ ok: false, exit: 1, status: 'failed', reason: 'not-enrolled' });
    }
    const privateKey = await importAgentPrivateKey(record.privateKeyJwk);
    const publicKey = fromBase64Url(record.publicKeyB64);
    const self = Object.freeze({ deviceId: record.deviceId, privateKey, publicKey });
    const trustStore = createVaultTrustStore(record);

    let welcome = null;
    let accountKind = record.accountKind ?? 'member';
    let directory = null;
    let remote = null;

    const stream = createAccountStream({
      url: socketUrlOf(record.host),
      Socket: SocketFactory({ expectedFp: record.fp || '' }),
      onEnd: () => {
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
      const exit = reason === 'device-revoked' || reason === 'signed-out' ? 12 : 2;
      return Object.freeze({ ok: false, exit, status: 'refused', reason });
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
      if (trustStore.dirty || accountKind !== record.accountKind) {
        record.accountKind = accountKind;
        await vault.save(record);
      }
      return result;
    } finally {
      remote.offline();
      directory.offline();
      stream.close({ bye: true });
    }
  }

  return Object.freeze({
    async enroll({
      connectionString = '',
      host = '',
      fp = '',
      login = '',
      password = '',
      pairingCode = '',
      deviceName = defaultAgentName,
    } = {}) {
      let targetHost = host;
      let targetFp = fp;
      let targetLogin = login;
      if (connectionString) {
        const parsed = readConnectionString(connectionString);
        if (!parsed.ok) {
          return Object.freeze({ ok: false, exit: 10, reason: parsed.reason });
        }
        targetHost = parsed.fields.x;
        targetFp = parsed.fields.fp ?? targetFp;
        targetLogin = targetLogin || parsed.fields.u || '';
      }
      if (!targetHost || !targetLogin || (!password && !pairingCode)) {
        return Object.freeze({ ok: false, exit: 10, reason: 'missing-credentials' });
      }
      const keys = await generateAgentKeyPair();
      const deviceId = newDeviceId();
      const name = String(deviceName || defaultAgentName).trim().slice(0, 64) || defaultAgentName;
      const stream = createAccountStream({
        url: socketUrlOf(targetHost),
        Socket: SocketFactory({ expectedFp: targetFp || '' }),
      });
      const secretMember = pairingCode
        ? { pairingCode: String(pairingCode).trim().toUpperCase() }
        : { password: String(password) };
      const outcome = await stream.open(enrollEnvelope({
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
      stream.close({ bye: true });
      if (outcome.kind !== 'enrolled') {
        const reason = outcome.kind === 'refused' ? outcome.reason : outcome.kind;
        return Object.freeze({ ok: false, exit: 1, reason });
      }
      const record = {
        v: 1,
        host: targetHost,
        fp: targetFp || '',
        login: outcome.welcome.account || targetLogin,
        deviceId,
        deviceName: name,
        accountKind: outcome.welcome.accountKind,
        deviceToken: outcome.deviceToken,
        privateKeyJwk: keys.privateKeyJwk,
        publicKeyB64: toBase64Url(keys.publicKey),
        trust: {},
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
    },

    async enrollmentInfo() {
      const record = await vault.load();
      if (!record) return Object.freeze({ enrolled: false });
      return Object.freeze({
        enrolled: true,
        host: record.host,
        login: record.login,
        deviceId: record.deviceId,
        deviceName: record.deviceName,
        accountKind: record.accountKind,
      });
    },

    listTargets() {
      return withSession(async ({ remote }) => Object.freeze({
        ok: true,
        exit: 0,
        supported: remote.state.supported,
        targets: remote.state.targets.map((target) => Object.freeze({
          deviceId: target.deviceId,
          deviceName: target.deviceName,
          program: target.program.name,
          presence: target.presence,
          lastSeen: target.lastSeen,
          state: target.state,
        })),
      }));
    },

    listCommands(deviceId) {
      if (!deviceId) return Promise.resolve(Object.freeze({ ok: false, exit: 10, reason: 'bad-argument' }));
      return withSession(async ({ remote }) => {
        const res = await remote.loadCommands(deviceId);
        return Object.freeze({
          ok: res.ok,
          exit: res.ok ? 0 : (res.outcome?.exit ?? 1),
          status: res.ok ? 'done' : (res.outcome?.status ?? 'failed'),
          reason: res.ok ? null : (res.outcome?.reason ?? 'unavailable'),
          deviceId,
          cliVersion: res.cliVersion,
          commands: res.commands,
        });
      });
    },

    runCommand(deviceId, verb, args = {}, options = {}) {
      if (!deviceId || !verb) {
        return Promise.resolve(Object.freeze({ ok: false, exit: 10, status: 'refused', reason: 'bad-argument', data: null, truncated: false }));
      }
      return withSession(async ({ remote }) => remote.sendCommand(deviceId, verb, args, options));
    },

    async forget() {
      await withSession(async ({ stream, record }) => {
        stream.post(revokeEnvelope({ deviceId: record.deviceId }));
        return { ok: true };
      }).catch(() => null);
      await vault.clear();
      return Object.freeze({ ok: true, exit: 0 });
    },
  });
}
