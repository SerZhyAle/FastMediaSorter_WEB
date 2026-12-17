import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { runReplay, replayChecks } from './remote-control-replay.js';
import { decodeFrame, encodeFrame } from '../web/data/exchange-frame.js';
import { fromBase64Url, toBase64Url } from '../web/data/e2e/bytes.js';
import { boxContext, openBox, sealBox } from '../web/data/e2e/sealed-box.js';
import { createAgentClient, defaultAgentDeviceName } from '../agent-client/client.js';
import { runCli } from '../agent-client/cli.js';
import { formatRunResult, maybeSaveOutput } from '../agent-client/format.js';
import { isConsoleEnabled, log } from '../web/data/log.js';
import { readValue } from '../web/data/local-store.js';
import { createFileVaultLock, createMemoryVault, createOsVault } from '../agent-client/key-vault.js';
import { createMcpServer, serveMcpStdio } from '../agent-client/mcp.js';
import { actionableRefusal } from '../agent-client/messages.js';
import { createTlsSocketClass } from '../agent-client/tls-websocket.js';
import { commandTimeoutMs, outcomeOf } from '../web/app/remote-control-session.js';

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    process.stdout.write(`ok ${name}\n`);
  } catch (error) {
    failed += 1;
    process.stderr.write(`FAIL ${name}: ${error?.stack ?? error}\n`);
  }
}

async function makeMockExchangeWorld() {
  const targetPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const targetPub = new Uint8Array(await crypto.subtle.exportKey('raw', targetPair.publicKey));
  const targetSelf = { deviceId: 'target-win-1', privateKey: targetPair.privateKey, publicKey: targetPub };
  const targetE2eKey = { v: 1, kem: toBase64Url(targetPub) };

  const world = {
    enrolledEnvelopes: [],
    postedRequests: [],
    enrolledDevices: new Map(),
    revokedDeviceIds: [],
    byeCount: 0,
    networkError: false,
    activeStreams: 0,
    maxConcurrentStreams: 0,
    activeSocket: null,
    delayedMs: 60,
    helloRefusal: null,
    enrollRefusal: null,
    nextDeviceToken: 'secret-agent-token-value',
    helloTokens: [],
    lastHelloDeviceId: null,
    helloCount: 0,
    revokeMidSession: null,
    targetSelf,
    targetE2eKey,
    targetCommands: [
      { name: 'status', summary: 'Current status', risk: 'safe', args: [], remote: { confirm: 'grant', since: '1.0' } },
      { name: 'quit', summary: 'Close program', risk: 'safe', args: [], remote: { confirm: 'grant', since: '1.0' } },
      { name: 'secret-local', summary: 'Hidden', risk: 'safe', args: [] },
    ],
  };

  function SocketFactory() {
    return class MockExchangeSocket {
      constructor(url, protocol) {
        this.url = url;
        this.protocol = protocol;
        this.readyState = 0;
        this.listeners = {};
        this._countedOpen = false;
        setTimeout(() => {
          if (world.networkError) {
            this.readyState = 3;
            this.emit('close', { code: 1006 });
            return;
          }
          this.readyState = 1;
          this.emit('open', {});
        }, 0);
      }

      addEventListener(type, handler) {
        (this.listeners[type] ??= []).push(handler);
      }

      emit(type, event = {}) {
        for (const h of this.listeners[type] ?? []) h(event);
      }

      deliver(message) {
        const bytes = encodeFrame(message, 262144);
        this.emit('message', { data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
      }

      async send(bytes) {
        const msg = decodeFrame(new Uint8Array(bytes), 262144);
        if (msg.type === 'enroll') {
          world.enrolledEnvelopes.push(msg);
          if (world.enrollRefusal) {
            this.deliver({
              schemaVersion: 2,
              type: 'refused',
              reason: world.enrollRefusal,
            });
            return;
          }
          const existing = world.enrolledDevices.get(msg.deviceId);
          if (existing && existing.kem !== msg.e2eKey.kem) {
            this.deliver({
              schemaVersion: 2,
              type: 'refused',
              reason: 'id-collision',
            });
            return;
          }
          const pub = fromBase64Url(msg.e2eKey.kem);
          world.enrolledDevices.set(msg.deviceId, { deviceId: msg.deviceId, publicKey: pub, kem: msg.e2eKey.kem });
          this.deliver({
            schemaVersion: 2,
            type: 'enrolled',
            deviceToken: world.nextDeviceToken,
            account: msg.login,
            accountKind: 'member',
            keepaliveSeconds: 120,
            features: ['sealed', 'command'],
          });
          return;
        }
        if (msg.type === 'hello') {
          world.helloCount += 1;
          world.helloTokens.push(msg.deviceToken);
          world.lastHelloDeviceId = msg.deviceId;
          if (world.helloRefusal) {
            this.deliver({
              schemaVersion: 2,
              type: 'refused',
              reason: world.helloRefusal,
            });
            return;
          }
          if (world.activeSocket && world.activeSocket !== this && world.activeSocket.readyState <= 1) {
            const previous = world.activeSocket;
            previous._countedOpen = false;
            world.activeStreams = Math.max(0, world.activeStreams - 1);
            previous.readyState = 3;
            previous.emit('close', { code: 1000 });
          }
          world.activeSocket = this;
          this._countedOpen = true;
          world.activeStreams += 1;
          world.maxConcurrentStreams = Math.max(world.maxConcurrentStreams, world.activeStreams);
          this.deliver({
            schemaVersion: 2,
            type: 'welcome',
            account: 'owner',
            accountKind: 'member',
            keepaliveSeconds: 120,
            features: ['sealed', 'command'],
          });
          return;
        }
        if (msg.type === 'revoke') {
          world.revokedDeviceIds.push(msg.deviceId);
          return;
        }
        if (msg.type === 'bye') {
          world.byeCount += 1;
          return;
        }
        if (msg.type === 'list') {
          this.deliver({
            schemaVersion: 2,
            type: 'directory',
            revision: 1,
            devices: [
              {
                deviceId: 'target-win-1',
                deviceName: 'Studio PC',
                product: 'fms-windows',
                presence: 'online',
                capabilities: ['e2e-v1', 'command-v1'],
                e2eKey: world.targetE2eKey,
              },
              {
                deviceId: 'other-web-1',
                deviceName: 'Browser',
                product: 'fms-web',
                presence: 'online',
                capabilities: ['e2e-v1'],
                e2eKey: world.targetE2eKey,
              },
            ],
            resources: [],
            broadcasts: [],
          });
          return;
        }
        if (msg.type === 'command-request') {
          if (world.revokeMidSession) {
            const reason = world.revokeMidSession;
            setTimeout(() => {
              this.deliver({ schemaVersion: 2, type: 'refused', reason });
              this.readyState = 3;
              this.emit('close', { code: 1000 });
            }, 0);
            return;
          }
          world.postedRequests.push(msg);
          const ctrl = world.enrolledDevices.get(world.lastHelloDeviceId) ?? [...world.enrolledDevices.values()][0];
          const opened = await openBox({
            box: msg.box,
            context: boxContext.command(msg.requestId),
            self: targetSelf,
            trusts: (from, key) => from === ctrl.deviceId && toBase64Url(key) === ctrl.kem,
          });
          assert(opened.ok, 'target opened agent command-request');
          const { verb } = opened.payload;
          if (verb === 'slow') return;
          if (verb === 'delayed') await new Promise((resolve) => setTimeout(resolve, world.delayedMs));
          let answer;
          if (verb === 'status') {
            answer = { v: 1, status: 'done', exit: 0, data: { ready: true, cliVersion: '1.0' }, truncated: false };
          } else if (verb === 'delayed') {
            answer = { v: 1, status: 'done', exit: 0, data: { delayed: true }, truncated: false };
          } else if (verb === 'commands') {
            answer = { v: 1, status: 'done', exit: 0, data: { cliVersion: '1.0', commands: world.targetCommands }, truncated: false };
          } else if (verb === 'forbidden') {
            answer = { v: 1, status: 'refused', exit: 12, reason: 'not-permitted', message: 'no grant', truncated: false };
          } else {
            answer = { v: 1, status: 'refused', exit: 10, reason: 'unknown-verb', message: 'unknown', truncated: false };
          }
          const { box: answerBox } = await sealBox({
            payload: answer,
            context: boxContext.commandResult(msg.requestId),
            sender: targetSelf,
            recipients: [{ deviceId: ctrl.deviceId, publicKey: ctrl.publicKey }],
          });
          this.deliver({ schemaVersion: 2, type: 'command-result', fromDeviceId: 'target-win-1', requestId: msg.requestId, box: answerBox });
        }
      }

      close() {
        this.readyState = 3;
        if (this._countedOpen) {
          this._countedOpen = false;
          world.activeStreams = Math.max(0, world.activeStreams - 1);
          if (world.activeSocket === this) world.activeSocket = null;
        }
      }
    };
  }

  return { world, SocketFactory };
}

await runReplay(check);

await check('agent-client: enroll via FMSEXCH1 + secret-file declares e2e-v1 only and writes no secrets to CWD', async () => {
  const { world, SocketFactory } = await makeMockExchangeWorld();
  const vault = createMemoryVault();
  const client = createAgentClient({ vault, SocketFactory });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmsweb-agent-'));
  const secretPath = path.join(tmpDir, 'pw.txt');
  fs.writeFileSync(secretPath, 'P@ssw0rd123\n', 'utf8');

  const out = [];
  const cwdBefore = new Set(fs.readdirSync(process.cwd()));
  try {
    const code = await runCli(
      ['enroll', '--connection-string', 'FMSEXCH1:x=relay.local%3A8443&u=owner', '--secret-file', secretPath, '--name', 'CLI Agent', '--json'],
      { client, stdout: (s) => out.push(s), stderr: (s) => out.push(s) },
    );
    assert.equal(code, 0);
    assert.equal(world.enrolledEnvelopes.length, 1);
    assert.deepEqual(world.enrolledEnvelopes[0].capabilities, ['e2e-v1']);
    assert.equal(world.enrolledEnvelopes[0].capabilities.includes('command-v1'), false);
    const parsed = JSON.parse(out[0]);
    assert.equal(parsed.ok, true);
    assert.equal('deviceToken' in parsed, false);

    const statusOut = [];
    const statusCode = await runCli(['status', '--json'], { client, stdout: (s) => statusOut.push(s), stderr: () => {} });
    assert.equal(statusCode, 0);
    assert.equal(statusOut[0].includes('secret-agent-token-value'), false);

    const cwdAfter = new Set(fs.readdirSync(process.cwd()));
    assert.deepEqual([...cwdAfter], [...cwdBefore], 'no files created in working directory');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await check('agent-client: CLI targets, commands, run exit codes (0, 12, 2) match answer.exit (case R11)', async () => {
  const { SocketFactory } = await makeMockExchangeWorld();
  const vault = createMemoryVault();
  const client = createAgentClient({ vault, SocketFactory });
  const enrolled = await client.enroll({ host: 'relay.local:8443', login: 'owner', pairingCode: 'ABCD-1234' });
  assert.equal(enrolled.ok, true);

  const targetsOut = [];
  assert.equal(await runCli(['targets', '--json'], { client, stdout: (s) => targetsOut.push(s), stderr: () => {} }), 0);
  const targetsJson = JSON.parse(targetsOut[0]);
  assert.equal(targetsJson.targets.length, 1);
  assert.equal(targetsJson.targets[0].deviceId, 'target-win-1');

  const cmdsOut = [];
  assert.equal(await runCli(['commands', 'target-win-1', '--json'], { client, stdout: (s) => cmdsOut.push(s), stderr: () => {} }), 0);
  const cmdsJson = JSON.parse(cmdsOut[0]);
  assert.deepEqual(cmdsJson.commands.map((c) => c.name), ['status', 'quit']);

  const runOkOut = [];
  assert.equal(await runCli(['run', 'target-win-1', 'status', '--json'], { client, stdout: (s) => runOkOut.push(s), stderr: () => {} }), 0);
  assert.equal(JSON.parse(runOkOut[0]).data.ready, true);

  const runDeniedOut = [];
  assert.equal(await runCli(['run', 'target-win-1', 'forbidden', '--json'], { client, stdout: (s) => runDeniedOut.push(s), stderr: () => {} }), 12);
  assert.equal(JSON.parse(runDeniedOut[0]).reason, 'not-permitted');

  const runTimeoutOut = [];
  assert.equal(await runCli(['run', 'target-win-1', 'slow', '--timeout', '30', '--json'], { client, stdout: (s) => runTimeoutOut.push(s), stderr: () => {} }), 2);
  assert.equal(JSON.parse(runTimeoutOut[0]).reason, 'timeout');
});

await check('agent-client: MCP server handles initialize, tools/list, tools/call and stdio framing', async () => {
  const { SocketFactory } = await makeMockExchangeWorld();
  const vault = createMemoryVault();
  const client = createAgentClient({ vault, SocketFactory });
  await client.enroll({ host: 'relay.local:8443', login: 'owner', password: 'pw' });

  const mcp = createMcpServer({ client });
  const init = await mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  assert.equal(init.result.protocolVersion, '2024-11-05');

  const list = await mcp.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((t) => t.name), ['remote_status', 'remote_list_targets', 'remote_list_commands', 'remote_run_command', 'remote_run_all']);
  assert.equal(list.result.tools.find((t) => t.name === 'remote_run_command').inputSchema.properties.timeoutMs.maximum, 3690000);

  const callTargets = await mcp.handleRequest({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'remote_list_targets', arguments: {} } });
  assert.equal(JSON.parse(callTargets.result.content[0].text).targets[0].deviceId, 'target-win-1');

  const callCmds = await mcp.handleRequest({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'remote_list_commands', arguments: { deviceId: 'target-win-1' } } });
  assert.equal(JSON.parse(callCmds.result.content[0].text).commands.length, 2);

  const callRun = await mcp.handleRequest({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'remote_run_command', arguments: { deviceId: 'target-win-1', verb: 'status' } } });
  assert.equal(JSON.parse(callRun.result.content[0].text).exit, 0);

  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on('data', (chunk) => chunks.push(chunk));
  const done = serveMcpStdio({ client, input, output });
  const reqBody = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'ping' }), 'utf8');
  input.write(`Content-Length: ${reqBody.length}\r\n\r\n`);
  input.write(reqBody);
  input.end();
  await done;
  const rawOut = Buffer.concat(chunks).toString('utf8');
  assert(rawOut.includes('Content-Length:') && rawOut.includes('"id":6'), 'framed stdio MCP response sent');
});

await check('tls-websocket: rejects malformed expected fingerprint', () => {
  assert.throws(() => createTlsSocketClass({ expectedFp: 'bad-fp' }), /invalid expected TLS fingerprint/);
});

await check('tls-websocket: a server reached by its IP address opens without a TLS server name', async () => {
  const Socket = createTlsSocketClass({ expectedFp: `SHA256:${'A'.repeat(43)}` });
  const socket = new Socket('wss://127.0.0.1:1/v2/ws', 'fms-exchange');
  await new Promise((resolve) => {
    socket.addEventListener('close', resolve);
    socket.addEventListener('error', () => {});
  });
});

await check('agent-client: device-revoked and bad-credentials mark vault revoked, status answers enrolled:false, and forget/enroll recover', async () => {
  const { world, SocketFactory } = await makeMockExchangeWorld();
  const vault = createMemoryVault();
  const client = createAgentClient({ vault, SocketFactory });
  await client.enroll({ host: 'relay.local:8443', login: 'owner', password: 'pw', deviceName: 'Lab Agent' });

  world.helloRefusal = 'device-revoked';
  const targetsOut = [];
  assert.equal(await runCli(['targets', '--json'], { client, stdout: (s) => targetsOut.push(s), stderr: () => {} }), 12);
  const targetsJson = JSON.parse(targetsOut[0]);
  assert.equal(targetsJson.ok, false);
  assert.equal(targetsJson.status, 'refused');
  assert.equal(targetsJson.reason, 'device-revoked');
  assert.equal(world.helloCount, 1);

  const statusOut = [];
  assert.equal(await runCli(['status', '--json'], { client, stdout: (s) => statusOut.push(s), stderr: () => {} }), 1);
  const statusJson = JSON.parse(statusOut[0]);
  assert.equal(statusJson.enrolled, false);
  assert.equal(statusJson.revoked, true);
  assert.equal(statusJson.reason, 'device-revoked');
  assert.equal(statusJson.deviceName, 'Lab Agent');
  assert.equal(statusJson.login, 'owner');
  assert(statusJson.message.includes('enroll'), 'status message instructs to join again');
  assert.equal(statusOut[0].includes('secret-agent-token-value'), false);

  const storedAfterRevoke = await vault.load();
  assert.equal(storedAfterRevoke.revoked, true);
  assert.equal(storedAfterRevoke.revokedReason, 'device-revoked');
  assert.equal(storedAfterRevoke.deviceToken, null);

  const secondTargetsOut = [];
  assert.equal(await runCli(['targets', '--json'], { client, stdout: (s) => secondTargetsOut.push(s), stderr: () => {} }), 12);
  assert.equal(JSON.parse(secondTargetsOut[0]).reason, 'device-revoked');
  assert.equal(world.helloCount, 1, 'revoked vault does not reconnect before re-enroll');

  await runCli(['forget', '--json'], { client, stdout: () => {}, stderr: () => {} });
  const clearedStatusOut = [];
  assert.equal(await runCli(['status', '--json'], { client, stdout: (s) => clearedStatusOut.push(s), stderr: () => {} }), 1);
  assert.deepEqual(JSON.parse(clearedStatusOut[0]), { enrolled: false });

  world.helloRefusal = null;
  await client.enroll({ host: 'relay.local:8443', login: 'owner', password: 'pw', deviceName: 'Lab Agent' });
  const reEnrolledStatus = [];
  assert.equal(await runCli(['status', '--json'], { client, stdout: (s) => reEnrolledStatus.push(s), stderr: () => {} }), 0);
  assert.equal(JSON.parse(reEnrolledStatus[0]).enrolled, true);

  world.helloRefusal = 'bad-credentials';
  const badCredsRunOut = [];
  assert.equal(await runCli(['run', 'target-win-1', 'status', '--json'], { client, stdout: (s) => badCredsRunOut.push(s), stderr: () => {} }), 12);
  assert.equal(JSON.parse(badCredsRunOut[0]).reason, 'bad-credentials');

  const badCredsStatusOut = [];
  assert.equal(await runCli(['status', '--json'], { client, stdout: (s) => badCredsStatusOut.push(s), stderr: () => {} }), 1);
  const badCredsStatus = JSON.parse(badCredsStatusOut[0]);
  assert.equal(badCredsStatus.enrolled, false);
  assert.equal(badCredsStatus.revoked, true);
  assert.equal(badCredsStatus.reason, 'bad-credentials');
  assert(badCredsStatus.message.includes('enroll'), 'bad-credentials status message instructs to join again');
});

await check('agent-client: mid-session device-revoked marks vault revoked and updates status', async () => {
  const { world, SocketFactory } = await makeMockExchangeWorld();
  const vault = createMemoryVault();
  const client = createAgentClient({ vault, SocketFactory });
  await client.enroll({ host: 'relay.local:8443', login: 'owner', password: 'pw' });

  world.revokeMidSession = 'device-revoked';
  const runOut = [];
  assert.equal(await runCli(['run', 'target-win-1', 'status', '--json'], { client, stdout: (s) => runOut.push(s), stderr: () => {} }), 12);
  assert.equal(JSON.parse(runOut[0]).reason, 'device-revoked');

  const statusOut = [];
  assert.equal(await runCli(['status', '--json'], { client, stdout: (s) => statusOut.push(s), stderr: () => {} }), 1);
  const statusJson = JSON.parse(statusOut[0]);
  assert.equal(statusJson.enrolled, false);
  assert.equal(statusJson.revoked, true);
  assert.equal(statusJson.reason, 'device-revoked');
});

await check('agent-client: forget tells server on success (without bye), reports serverTold:true, and answers outcome:none when already empty', async () => {
  const { world, SocketFactory } = await makeMockExchangeWorld();
  const vault = createMemoryVault();
  const client = createAgentClient({ vault, SocketFactory });
  const enrolled = await client.enroll({ host: 'relay.local:8443', login: 'owner', password: 'pw' });
  const byeBefore = world.byeCount;

  const forgetOut = [];
  assert.equal(await runCli(['forget', '--json'], { client, stdout: (s) => forgetOut.push(s), stderr: () => {} }), 0);
  const res = JSON.parse(forgetOut[0]);
  assert.equal(res.ok, true);
  assert.equal(res.exit, 0);
  assert.equal(res.outcome, 'signed-out');
  assert.equal(res.serverTold, true);
  assert.equal(res.deviceId, enrolled.deviceId);
  assert.deepEqual(world.revokedDeviceIds, [enrolled.deviceId]);
  assert.equal(world.byeCount, byeBefore, 'item AB closes without bye on forget');

  const statusOut = [];
  assert.equal(await runCli(['status', '--json'], { client, stdout: (s) => statusOut.push(s), stderr: () => {} }), 1);
  assert.deepEqual(JSON.parse(statusOut[0]), { enrolled: false });

  const secondForgetOut = [];
  assert.equal(await runCli(['forget', '--json'], { client, stdout: (s) => secondForgetOut.push(s), stderr: () => {} }), 0);
  assert.deepEqual(JSON.parse(secondForgetOut[0]), { ok: true, exit: 0, outcome: 'none', serverTold: false });
});

await check('agent-client: forget with refused hello (rate-limited, bad-credentials) and no network clears vault and reports serverTold:false with deviceId and reason', async () => {
  for (const scenario of [
    { setup: (w) => { w.helloRefusal = 'rate-limited'; }, expectedReason: 'rate-limited' },
    { setup: (w) => { w.helloRefusal = 'bad-credentials'; }, expectedReason: 'bad-credentials' },
    { setup: (w) => { w.networkError = true; }, expectedReason: 'unreachable' },
  ]) {
    const { world, SocketFactory } = await makeMockExchangeWorld();
    const vault = createMemoryVault();
    const client = createAgentClient({ vault, SocketFactory });
    const enrolled = await client.enroll({ host: 'relay.local:8443', login: 'owner', password: 'pw' });
    scenario.setup(world);

    const out = [];
    assert.equal(await runCli(['forget', '--json'], { client, stdout: (s) => out.push(s), stderr: () => {} }), 0);
    const res = JSON.parse(out[0]);
    assert.equal(res.ok, true);
    assert.equal(res.exit, 0);
    assert.equal(res.outcome, 'signed-out');
    assert.equal(res.serverTold, false);
    assert.equal(res.deviceId, enrolled.deviceId);
    assert.equal(res.reason, scenario.expectedReason);
    assert(res.message.includes('stays in the account list'), `expected account list guidance, got: ${res.message}`);
    assert.deepEqual(world.revokedDeviceIds, [], 'revoke must not be recorded when hello did not succeed');

    const statusOut = [];
    assert.equal(await runCli(['status', '--json'], { client, stdout: (s) => statusOut.push(s), stderr: () => {} }), 1);
    assert.deepEqual(JSON.parse(statusOut[0]), { enrolled: false });
  }
});

await check('agent-client: two parallel calls sharing a vault lock file serialize cleanly and both receive their own answers', async () => {
  const { world, SocketFactory } = await makeMockExchangeWorld();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmsweb-lock-'));
  const lockPath = path.join(tmpDir, 'vault.dpapi.lock');
  try {
    const vault = createMemoryVault(null, { lockPath });
    const clientA = createAgentClient({ vault, SocketFactory, lock: createFileVaultLock(lockPath), lockWaitMs: 2000, lockPollMs: 10 });
    const clientB = createAgentClient({ vault, SocketFactory, lock: createFileVaultLock(lockPath), lockWaitMs: 2000, lockPollMs: 10 });
    await clientA.enroll({ host: 'relay.local:8443', login: 'owner', password: 'pw' });

    const [resA, resB] = await Promise.all([
      clientA.runCommand('target-win-1', 'delayed'),
      clientB.runCommand('target-win-1', 'status'),
    ]);

    assert.equal(resA.exit, 0);
    assert.equal(resA.data.delayed, true);
    assert.equal(resB.exit, 0);
    assert.equal(resB.data.ready, true);
    assert.equal(resB.data.cliVersion, '1.0');
    assert.equal(world.maxConcurrentStreams, 1, 'shared vault lock prevents competing streams');
    assert.equal(fs.existsSync(lockPath), false, 'lock file is removed after release');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await check('agent-client: second parallel call past lockWaitMs refuses with busy (exit 11) and never causes timeout on the first', async () => {
  const { world, SocketFactory } = await makeMockExchangeWorld();
  world.delayedMs = 120;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmsweb-busy-'));
  const lockPath = path.join(tmpDir, 'vault.dpapi.lock');
  try {
    const vault = createMemoryVault(null, { lockPath });
    const clientA = createAgentClient({ vault, SocketFactory, lock: createFileVaultLock(lockPath), lockWaitMs: 2000, lockPollMs: 10 });
    const clientB = createAgentClient({ vault, SocketFactory, lock: createFileVaultLock(lockPath), lockWaitMs: 25, lockPollMs: 10 });
    await clientA.enroll({ host: 'relay.local:8443', login: 'owner', password: 'pw' });

    const targetsOut = [];
    const callA = clientA.runCommand('target-win-1', 'delayed');
    const callB = runCli(['targets', '--json'], { client: clientB, stdout: (s) => targetsOut.push(s), stderr: () => {} });
    const callForget = clientB.forget();
    const [resA, codeB, resForget] = await Promise.all([callA, callB, callForget]);

    assert.equal(resA.exit, 0);
    assert.equal(resA.data.delayed, true);
    assert.equal(codeB, 11);
    const parsedB = JSON.parse(targetsOut[0]);
    assert.equal(parsedB.ok, false);
    assert.equal(parsedB.exit, 11);
    assert.equal(parsedB.status, 'busy');
    assert.equal(parsedB.reason, 'busy');
    assert.equal(resForget.ok, false);
    assert.equal(resForget.exit, 11);
    assert.equal(resForget.status, 'busy');
    assert.equal(resForget.reason, 'busy');
    assert.equal(world.maxConcurrentStreams, 1);

    const statusAfter = await clientA.enrollmentInfo();
    assert.equal(statusAfter.enrolled, true, 'busy forget must not clear vault while another session holds the lock');
    assert.equal(fs.existsSync(lockPath), false, 'lock file is removed after holder finishes');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await check('key-vault: file vault lock recovers dead-PID stale lock, protects live token on release, and createOsVault places lock beside vault', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmsweb-stale-'));
  const lockPath = path.join(tmpDir, 'vault.dpapi.lock');
  try {
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, token: 'dead-token', startedAt: 1 }), 'utf8');
    const lock = createFileVaultLock(lockPath, { isPidAlive: () => false });
    const release = await lock.acquire({ waitMs: 200, pollMs: 10 });
    assert.equal(typeof release, 'function', 'stale lock from dead PID is recovered');
    const livePayload = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    assert.equal(livePayload.pid, process.pid);
    assert.notEqual(livePayload.token, 'dead-token');
    release();
    assert.equal(fs.existsSync(lockPath), false);

    const winVault = createOsVault({ platform: 'win32', winPath: 'C:\\Temp\\vault.dpapi' });
    assert.equal(winVault.lockPath, 'C:\\Temp\\vault.dpapi.lock');
    const macVault = createOsVault({ platform: 'darwin' });
    assert(macVault.lockPath.endsWith(`${path.sep}vault.lock`));
    const linuxVault = createOsVault({ platform: 'linux' });
    assert(linuxVault.lockPath.endsWith(`${path.sep}vault.lock`));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await check('agent-client: re-enroll of same account keeps deviceId, key pair, name, fp and trust, rotating only deviceToken', async () => {
  const { world, SocketFactory } = await makeMockExchangeWorld();
  const vault = createMemoryVault();
  const client = createAgentClient({ vault, SocketFactory });
  const pinnedFp = `SHA256:${'A'.repeat(43)}`;
  world.nextDeviceToken = 'token-initial';
  const first = await client.enroll({
    host: 'relay.local:8443',
    fp: pinnedFp,
    login: 'owner',
    password: 'old-password',
    deviceName: 'lab sister pc',
  });
  assert.equal(first.ok, true);

  const initialRun = await client.runCommand('target-win-1', 'status');
  assert.equal(initialRun.exit, 0);
  const storedBefore = await vault.load();
  assert.equal(storedBefore.trust['target-win-1'], world.targetE2eKey.kem);

  world.helloRefusal = 'signed-out';
  const signedOutRes = await client.runCommand('target-win-1', 'status');
  assert.equal(signedOutRes.ok, false);
  assert.equal(signedOutRes.exit, 12);
  assert.equal(signedOutRes.reason, 'signed-out');

  world.helloRefusal = null;
  world.nextDeviceToken = 'token-rotated';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmsweb-reenroll-'));
  const secretPath = path.join(tmpDir, 'pw.txt');
  fs.writeFileSync(secretPath, 'new-password\n', 'utf8');
  try {
    const out = [];
    const code = await runCli(
      ['enroll', '--host', 'RELAY.LOCAL:8443', '--login', 'Owner', '--secret-file', secretPath, '--json'],
      { client, stdout: (s) => out.push(s), stderr: (s) => out.push(s) },
    );
    assert.equal(code, 0);
    const second = JSON.parse(out[0]);
    assert.equal(second.ok, true);
    assert.equal(second.deviceId, first.deviceId);
    assert.equal(second.deviceName, 'lab sister pc');
    assert.equal(world.enrolledDevices.size, 1, 'same-account re-enroll must not add a duplicate server row');
    assert.equal(world.enrolledEnvelopes.length, 2);
    assert.equal(world.enrolledEnvelopes[1].deviceId, world.enrolledEnvelopes[0].deviceId);
    assert.equal(world.enrolledEnvelopes[1].e2eKey.kem, world.enrolledEnvelopes[0].e2eKey.kem);
    assert.equal(world.enrolledEnvelopes[1].deviceName, 'lab sister pc');

    const storedAfter = await vault.load();
    assert.equal(storedAfter.deviceId, storedBefore.deviceId);
    assert.equal(storedAfter.publicKeyB64, storedBefore.publicKeyB64);
    assert.deepEqual(storedAfter.privateKeyJwk, storedBefore.privateKeyJwk);
    assert.equal(storedAfter.deviceName, 'lab sister pc');
    assert.equal(storedAfter.fp, pinnedFp);
    assert.deepEqual(storedAfter.trust, storedBefore.trust);
    assert.equal(storedAfter.deviceToken, 'token-rotated');

    const afterRun = await client.runCommand('target-win-1', 'status');
    assert.equal(afterRun.exit, 0);
    assert.equal(world.helloTokens.at(-1), 'token-rotated');

    world.nextDeviceToken = 'token-renamed';
    const renameOut = [];
    const renameCode = await runCli(
      ['enroll', '--host', 'relay.local:8443', '--login', 'owner', '--secret-file', secretPath, '--name', 'lab sister renamed', '--json'],
      { client, stdout: (s) => renameOut.push(s), stderr: (s) => renameOut.push(s) },
    );
    assert.equal(renameCode, 0);
    assert.equal(JSON.parse(renameOut[0]).deviceName, 'lab sister renamed');
    const storedRenamed = await vault.load();
    assert.equal(storedRenamed.deviceId, storedBefore.deviceId);
    assert.equal(storedRenamed.publicKeyB64, storedBefore.publicKeyB64);
    assert.deepEqual(storedRenamed.trust, storedBefore.trust);
    assert.equal(storedRenamed.deviceName, 'lab sister renamed');
    assert.equal(storedRenamed.deviceToken, 'token-renamed');
    assert.equal(world.enrolledDevices.size, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await check('agent-client: enroll over another account refuses without --replace and replaces cleanly with --replace', async () => {
  const { world, SocketFactory } = await makeMockExchangeWorld();
  const vault = createMemoryVault();
  const client = createAgentClient({ vault, SocketFactory, hostname: 'Workstation' });
  world.nextDeviceToken = 'alice-token';
  const alice = await client.enroll({
    host: 'relay.local:8443',
    login: 'alice',
    password: 'pw',
    deviceName: 'Alice Agent',
  });
  assert.equal(alice.ok, true);
  await client.listTargets();
  const aliceVault = await vault.load();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmsweb-other-'));
  const secretPath = path.join(tmpDir, 'pw.txt');
  fs.writeFileSync(secretPath, 'bob-pw\n', 'utf8');
  try {
    const diffLoginOut = [];
    const diffLoginCode = await runCli(
      ['enroll', '--host', 'relay.local:8443', '--login', 'bob', '--secret-file', secretPath, '--json'],
      { client, stdout: (s) => diffLoginOut.push(s), stderr: (s) => diffLoginOut.push(s) },
    );
    assert.equal(diffLoginCode, 12);
    const diffLoginRes = JSON.parse(diffLoginOut[0]);
    assert.equal(diffLoginRes.ok, false);
    assert.equal(diffLoginRes.status, 'refused');
    assert.equal(diffLoginRes.reason, 'already-enrolled');
    assert.equal(diffLoginRes.existingHost, 'relay.local:8443');
    assert.equal(diffLoginRes.existingLogin, 'alice');
    assert.equal(diffLoginRes.existingDeviceId, alice.deviceId);
    assert.equal(world.enrolledEnvelopes.length, 1, 'refused enroll must not contact server');
    assert.deepEqual(await vault.load(), aliceVault);

    const diffHostRes = await client.enroll({ host: 'other.local:8443', login: 'alice', password: 'pw' });
    assert.equal(diffHostRes.ok, false);
    assert.equal(diffHostRes.exit, 12);
    assert.equal(diffHostRes.reason, 'already-enrolled');
    assert.equal(world.enrolledEnvelopes.length, 1);

    world.enrollRefusal = 'bad-credentials';
    const failedReplaceOut = [];
    const failedReplaceCode = await runCli(
      ['enroll', '--host', 'relay.local:8443', '--login', 'bob', '--secret-file', secretPath, '--replace', '--json'],
      { client, stdout: (s) => failedReplaceOut.push(s), stderr: (s) => failedReplaceOut.push(s) },
    );
    assert.equal(failedReplaceCode, 1);
    assert.equal(JSON.parse(failedReplaceOut[0]).reason, 'bad-credentials');
    assert.deepEqual(await vault.load(), aliceVault, 'failed --replace must leave previous vault untouched');

    world.enrollRefusal = null;
    world.nextDeviceToken = 'bob-token';
    const replaceOut = [];
    const replaceCode = await runCli(
      ['enroll', '--host', 'relay.local:8443', '--login', 'bob', '--secret-file', secretPath, '--replace', '--json'],
      { client, stdout: (s) => replaceOut.push(s), stderr: (s) => replaceOut.push(s) },
    );
    assert.equal(replaceCode, 0);
    const bob = JSON.parse(replaceOut[0]);
    assert.equal(bob.ok, true);
    assert.equal(bob.login, 'bob');
    assert.notEqual(bob.deviceId, alice.deviceId);
    assert.equal(bob.deviceName, 'Agent on Workstation');

    const bobVault = await vault.load();
    assert.equal(bobVault.login, 'bob');
    assert.equal(bobVault.deviceId, bob.deviceId);
    assert.notEqual(bobVault.publicKeyB64, aliceVault.publicKeyB64);
    assert.equal(bobVault.deviceToken, 'bob-token');
    assert.deepEqual(bobVault.trust, {});
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await check('agent-client: device-revoked vault and legacy revoked vault recover under their existing deviceId', async () => {
  const { world, SocketFactory } = await makeMockExchangeWorld();
  const vault = createMemoryVault();
  const client = createAgentClient({ vault, SocketFactory });
  world.nextDeviceToken = 'token-v1';
  const first = await client.enroll({
    host: 'relay.local:8443',
    login: 'owner',
    password: 'pw',
    deviceName: 'Revoked Agent',
  });
  assert.equal(first.ok, true);
  assert.equal((await client.runCommand('target-win-1', 'status')).exit, 0);
  const beforeRevoke = await vault.load();

  world.helloRefusal = 'device-revoked';
  const revokedRes = await client.listTargets();
  assert.equal(revokedRes.ok, false);
  assert.equal(revokedRes.exit, 12);
  assert.equal(revokedRes.reason, 'device-revoked');
  const revokedStatus = await client.enrollmentInfo();
  assert.equal(revokedStatus.enrolled, false);
  assert.equal(revokedStatus.revoked, true);

  world.enrolledDevices.delete(first.deviceId);
  world.helloRefusal = null;
  world.nextDeviceToken = 'token-v2';
  const recovered = await client.enroll({
    host: 'relay.local:8443',
    login: 'owner',
    password: 'pw',
  });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.deviceId, first.deviceId);
  assert.equal(recovered.deviceName, 'Revoked Agent');

  const afterRecover = await vault.load();
  assert.equal(afterRecover.deviceId, beforeRevoke.deviceId);
  assert.equal(afterRecover.publicKeyB64, beforeRevoke.publicKeyB64);
  assert.deepEqual(afterRecover.privateKeyJwk, beforeRevoke.privateKeyJwk);
  assert.deepEqual(afterRecover.trust, beforeRevoke.trust);
  assert.equal(afterRecover.deviceToken, 'token-v2');
  assert.equal(Boolean(afterRecover.revoked), false);
  assert.equal((await client.enrollmentInfo()).enrolled, true);
  assert.equal((await client.runCommand('target-win-1', 'status')).exit, 0);

  const legacyVault = createMemoryVault({
    v: 1,
    host: 'relay.local:8443',
    fp: '',
    login: 'owner',
    deviceId: 'legacy-revoked-id',
    deviceName: 'Legacy Agent',
    accountKind: 'member',
    deviceToken: null,
    privateKeyJwk: null,
    publicKeyB64: beforeRevoke.publicKeyB64,
    trust: { 'target-win-1': world.targetE2eKey.kem },
    revoked: true,
    revokedReason: 'device-revoked',
  });
  const legacyClient = createAgentClient({ vault: legacyVault, SocketFactory });
  world.nextDeviceToken = 'token-legacy-recovered';
  const legacyRecovered = await legacyClient.enroll({
    host: 'relay.local:8443',
    login: 'owner',
    password: 'pw',
  });
  assert.equal(legacyRecovered.ok, true);
  assert.equal(legacyRecovered.deviceId, 'legacy-revoked-id');
  assert.equal(legacyRecovered.deviceName, 'Legacy Agent');
  const legacyAfter = await legacyVault.load();
  assert.equal(legacyAfter.deviceId, 'legacy-revoked-id');
  assert.equal(Boolean(legacyAfter.privateKeyJwk), true);
  assert.equal(fromBase64Url(legacyAfter.publicKeyB64).length, 65);
  assert.deepEqual(legacyAfter.trust, { 'target-win-1': world.targetE2eKey.kem });
  assert.equal(Boolean(legacyAfter.revoked), false);
  assert.equal((await legacyClient.runCommand('target-win-1', 'status')).exit, 0);
});

await check('DEVICE-EXCHANGE 1.34 items HQ & HP: dropped pre-handshake TCP socket yields unanswered and immediate keepalive follows hello/welcome', async () => {
  // 1. Pre-handshake TCP accept followed by immediate close without TLS alert -> unanswered (item HQ).
  const tcpServer = net.createServer((sock) => sock.destroy());
  await new Promise((resolvePort) => tcpServer.listen(0, '127.0.0.1', resolvePort));
  const { port } = tcpServer.address();
  try {
    const Socket = createTlsSocketClass({ expectedFp: `SHA256:${'A'.repeat(43)}`, hasEntry: false });
    const socket = new Socket(`wss://127.0.0.1:${port}/v2/ws`, 'fms-exchange-v2');
    const closeEvent = await new Promise((resolveClose) => {
      socket.addEventListener('close', resolveClose);
      socket.addEventListener('error', () => {});
    });
    assert.equal(closeEvent.failureKind, 'unanswered');
  } finally {
    await new Promise((resolveClose) => tcpServer.close(resolveClose));
  }

  // 2. Immediate keepalive after welcome/enrolled on agent-client stream (item HP).
  const sentTypes = [];
  const BaseFactory = await makeMockExchangeWorld();
  const wrappedFactory = () => {
    const BaseSocket = BaseFactory.SocketFactory();
    return class SpySocket extends BaseSocket {
      send(bytes) {
        sentTypes.push(decodeFrame(new Uint8Array(bytes), 262144).type);
        return super.send(bytes);
      }
    };
  };
  const vault = createMemoryVault();
  const client = createAgentClient({ vault, SocketFactory: wrappedFactory });
  await client.enroll({ host: 'relay.local:8443', login: 'owner', password: 'pw' });
  await client.listTargets();
  const enrollIdx = sentTypes.indexOf('enroll');
  assert.equal(sentTypes[enrollIdx + 1], 'keepalive', 'immediate keepalive after enrolled');
  const helloIdx = sentTypes.indexOf('hello');
  assert.equal(sentTypes[helloIdx + 1], 'keepalive', 'immediate keepalive after welcome');
});

async function makeMultiDeviceWorld() {
  async function mkTarget(deviceId, deviceName, product, presence, extra = {}) {
    const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    return {
      deviceId,
      deviceName,
      product,
      presence,
      lastSeen: extra.lastSeen ?? '',
      capabilities: extra.capabilities ?? ['e2e-v1', 'command-v1'],
      self: { deviceId, privateKey: pair.privateKey, publicKey: pub },
      e2eKey: { v: 1, kem: toBase64Url(pub) },
      onCommand: extra.onCommand ?? (async () => ({ v: 1, status: 'done', exit: 0, data: { ready: true }, truncated: false })),
    };
  }

  const studioPc = await mkTarget('dev-pc-1', 'Studio PC', 'fms-windows', 'online', {
    onCommand: async (verb) => {
      if (verb === 'commands') {
        return {
          v: 1,
          status: 'done',
          exit: 0,
          data: {
            cliVersion: '1.19',
            commands: [
              { name: 'status', summary: 'Running state', risk: 'safe', remote: { confirm: 'grant', access: 'always', since: '1.0' } },
              { name: 'device status', summary: 'Device telemetry', risk: 'safe', remote: { confirm: 'grant', access: 'always', since: '1.0' } },
              { name: 'device notify', summary: 'Show notice', risk: 'safe', remote: { confirm: 'grant', access: 'ask', since: '1.0' } },
              { name: 'device screenshot', summary: 'Capture screen', risk: 'reads-user-data', remote: { confirm: 'grant', access: 'no-access', since: '1.0' } },
            ],
          },
          truncated: false,
        };
      }
      if (verb === 'device status') {
        return { v: 1, status: 'done', exit: 0, data: { batteryPercent: 100, charging: true, screenOn: true, uptimeSeconds: 7200 }, truncated: false };
      }
      if (verb === 'version') {
        return { v: 1, status: 'done', exit: 0, data: { product: 'Share Manager', version: '26.12.13', cliVersion: '1.19' }, truncated: false };
      }
      if (verb === 'device screenshot') {
        return { v: 1, status: 'refused', exit: 12, reason: 'not-permitted', message: 'raw target text must not leak', truncated: false };
      }
      if (verb === 'device exec') {
        return { v: 1, status: 'refused', exit: 12, reason: 'not-permitted', truncated: false };
      }
      if (verb === 'schedule list') {
        return { v: 1, status: 'refused', exit: 12, reason: 'not-permitted', truncated: false };
      }
      if (verb === 'big-log') {
        const lines = Array.from({ length: 30 }, (_, idx) => `line-${idx + 1}: diagnostic output payload`);
        return { v: 1, status: 'done', exit: 0, data: { exit: 0, output: lines.join('\n') }, truncated: false };
      }
      if (verb === 'inline-pic') {
        const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
        return { v: 1, status: 'done', exit: 0, data: { pngBase64: pngHeader.toString('base64'), mime: 'image/png' }, truncated: false };
      }
      if (verb === 'remote-shot') {
        return { v: 1, status: 'done', exit: 0, data: { path: 'C:\\Pictures\\Screenshots\\shot.png' }, truncated: false };
      }
      return { v: 1, status: 'done', exit: 0, data: { ready: true, cliVersion: '1.19' }, truncated: false };
    },
  });

  const pixelPhone = await mkTarget('dev-phone-1', 'Pixel 8', 'fms-android', 'online', {
    onCommand: async (verb) => {
      if (verb === 'commands') {
        return { v: 1, status: 'refused', exit: 12, reason: 'not-permitted', truncated: false };
      }
      if (verb === 'device status') {
        return { v: 1, status: 'done', exit: 0, data: { batteryPercent: 84, charging: false, screenOn: false, uptimeSeconds: 50400 }, truncated: false };
      }
      if (verb === 'version') {
        return { v: 1, status: 'done', exit: 0, data: { product: 'Fast Media Sorter', version: '20261213', cliVersion: '1.5' }, truncated: false };
      }
      return { v: 1, status: 'done', exit: 0, data: { ready: true }, truncated: false };
    },
  });

  const pixelWatch = await mkTarget('dev-watch-1', 'Pixel Watch', 'fms-wear', 'offline', {
    lastSeen: '2026-12-13T10:00:00Z',
  });

  const browserDev = await mkTarget('dev-web-1', 'Web Browser', 'fms-web', 'online', {
    capabilities: ['e2e-v1'],
  });

  const devices = [studioPc, pixelPhone, pixelWatch, browserDev];
  const world = {
    helloCount: 0,
    devices,
    enrolledDevices: new Map(),
    lastHelloDeviceId: null,
  };

  function SocketFactory() {
    return class MultiMockSocket {
      constructor(url, protocol) {
        this.url = url;
        this.protocol = protocol;
        this.readyState = 0;
        this.listeners = {};
        setTimeout(() => {
          this.readyState = 1;
          this.emit('open', {});
        }, 0);
      }

      addEventListener(type, handler) {
        (this.listeners[type] ??= []).push(handler);
      }

      emit(type, event = {}) {
        for (const h of this.listeners[type] ?? []) h(event);
      }

      deliver(message) {
        const bytes = encodeFrame(message, 262144);
        this.emit('message', { data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
      }

      async send(bytes) {
        const msg = decodeFrame(new Uint8Array(bytes), 262144);
        if (msg.type === 'enroll') {
          const pub = fromBase64Url(msg.e2eKey.kem);
          world.enrolledDevices.set(msg.deviceId, { deviceId: msg.deviceId, publicKey: pub, kem: msg.e2eKey.kem });
          this.deliver({
            schemaVersion: 2,
            type: 'enrolled',
            deviceToken: 'multi-token',
            account: msg.login,
            accountKind: 'member',
            keepaliveSeconds: 120,
            features: ['sealed', 'command'],
          });
          return;
        }
        if (msg.type === 'hello') {
          world.helloCount += 1;
          world.lastHelloDeviceId = msg.deviceId;
          this.deliver({
            schemaVersion: 2,
            type: 'welcome',
            account: 'owner',
            accountKind: 'member',
            keepaliveSeconds: 120,
            features: ['sealed', 'command'],
          });
          return;
        }
        if (msg.type === 'list') {
          this.deliver({
            schemaVersion: 2,
            type: 'directory',
            revision: 1,
            devices: world.devices.map((d) => ({
              deviceId: d.deviceId,
              deviceName: d.deviceName,
              product: d.product,
              presence: d.presence,
              lastSeen: d.lastSeen,
              capabilities: d.capabilities,
              e2eKey: d.e2eKey,
            })),
            resources: [],
            broadcasts: [],
          });
          return;
        }
        if (msg.type === 'command-request') {
          const target = world.devices.find((d) => d.deviceId === msg.toDeviceId);
          if (!target || target.presence !== 'online') {
            this.deliver({ schemaVersion: 2, type: 'command-result', fromDeviceId: msg.toDeviceId, requestId: msg.requestId, reason: 'unavailable' });
            return;
          }
          const ctrl = world.enrolledDevices.get(world.lastHelloDeviceId);
          const opened = await openBox({
            box: msg.box,
            context: boxContext.command(msg.requestId),
            self: target.self,
            trusts: (from, key) => from === ctrl.deviceId && toBase64Url(key) === ctrl.kem,
          });
          assert(opened.ok, 'multi-device target opened sealed box');
          const answer = await target.onCommand(opened.payload.verb, opened.payload.args);
          const { box: answerBox } = await sealBox({
            payload: answer,
            context: boxContext.commandResult(msg.requestId),
            sender: target.self,
            recipients: [{ deviceId: ctrl.deviceId, publicKey: ctrl.publicKey }],
          });
          this.deliver({ schemaVersion: 2, type: 'command-result', fromDeviceId: target.deviceId, requestId: msg.requestId, box: answerBox });
        }
      }

      close() {
        this.readyState = 3;
      }
    };
  }

  return { world, SocketFactory };
}

await check('agent-client: --help, -h, -?, help <cmd>, version, and own commands manifest match docs/cli-commands.json', async () => {
  const vault = createMemoryVault();
  const client = createAgentClient({ vault });

  for (const argv of [['--help'], ['-h'], ['-?'], ['/?'], ['help'], ['run', '--help'], ['help', 'enroll']]) {
    const out = [];
    const err = [];
    const code = await runCli(argv, { client, stdout: (s) => out.push(s), stderr: (s) => err.push(s) });
    assert.equal(code, 0, `expected exit 0 for ${argv.join(' ')}`);
    assert.equal(err.length, 0, `expected empty stderr for ${argv.join(' ')}`);
    assert(out[0].includes('Usage: fms-agent'), `expected usage text for ${argv.join(' ')}`);
  }

  const verHuman = [];
  assert.equal(await runCli(['version'], { client, stdout: (s) => verHuman.push(s), stderr: () => {} }), 0);
  assert(verHuman[0].includes('cliVersion 1.0'));
  const verFlag = [];
  assert.equal(await runCli(['--version', '--json'], { client, stdout: (s) => verFlag.push(s), stderr: () => {} }), 0);
  assert.equal(JSON.parse(verFlag[0]).cliVersion, '1.0');

  const manifestOnDisk = JSON.parse(fs.readFileSync(new URL('../docs/cli-commands.json', import.meta.url), 'utf8'));
  const manifestJsonOut = [];
  assert.equal(await runCli(['commands', '--json'], { client, stdout: (s) => manifestJsonOut.push(s), stderr: () => {} }), 0);
  assert.deepEqual(JSON.parse(manifestJsonOut[0]), manifestOnDisk);

  const manifestHumanOut = [];
  assert.equal(await runCli(['commands'], { client, stdout: (s) => manifestHumanOut.push(s), stderr: () => {} }), 0);
  assert(manifestHumanOut[0].includes('FastMediaSorter Agent Client'));
  assert(manifestHumanOut[0].includes('devices'));
});

await check('agent-client: defaultAgentDeviceName uses computer name and connect alias enrolls with human line', async () => {
  assert.equal(defaultAgentDeviceName('DeskPC'), 'Agent on DeskPC');
  assert.equal(defaultAgentDeviceName(''), 'Agent on this computer');

  const { SocketFactory } = await makeMultiDeviceWorld();
  const vault = createMemoryVault();
  const client = createAgentClient({ vault, SocketFactory, hostname: 'DeskPC' });
  const out = [];
  const code = await runCli(
    ['connect', '--host', 'relay.local:8443', '--login', 'owner', '--pairing-code', '--stdin-secret'],
    { client, readStdin: () => 'ZXCV-9876\n', stdout: (s) => out.push(s), stderr: () => {} },
  );
  assert.equal(code, 0);
  assert.equal(out[0].includes('\n'), false, 'human enroll answer is one single line');
  assert(out[0].includes('Agent on DeskPC'), `expected default name in ${out[0]}`);
});

await check('agent-client: devices lists names, reachability, live permissions, and non-command devices', async () => {
  const { SocketFactory } = await makeMultiDeviceWorld();
  const vault = createMemoryVault();
  const client = createAgentClient({ vault, SocketFactory });
  await client.enroll({ host: 'relay.local:8443', login: 'owner', pairingCode: 'ABCD-1234' });

  const jsonOut = [];
  assert.equal(await runCli(['devices', '--json'], { client, stdout: (s) => jsonOut.push(s), stderr: () => {} }), 0);
  const parsed = JSON.parse(jsonOut[0]);
  assert.equal(parsed.targets.length, 3);
  const studio = parsed.targets.find((t) => t.deviceName === 'Studio PC');
  assert.equal(studio.reachable, true);
  assert.deepEqual(studio.permissions.allowed, ['status', 'device status']);
  assert.deepEqual(studio.permissions.ask, ['device notify']);
  assert.deepEqual(studio.permissions.denied, ['device screenshot']);

  const phone = parsed.targets.find((t) => t.deviceName === 'Pixel 8');
  assert.equal(phone.reachable, true);
  assert.equal(phone.permissions.status, 'not-permitted');
  assert(phone.permissions.summary.includes('does not accept commands'));

  const watch = parsed.targets.find((t) => t.deviceName === 'Pixel Watch');
  assert.equal(watch.reachable, false);
  assert.equal(watch.permissions.status, 'offline');
  assert.equal(parsed.otherDevices.length, 1);
  assert.equal(parsed.otherDevices[0].deviceName, 'Web Browser');

  const humanOut = [];
  assert.equal(await runCli(['devices'], { client, stdout: (s) => humanOut.push(s), stderr: () => {} }), 0);
  const lines = humanOut[0].split('\n');
  assert.equal(lines.length, 4, 'one readable line per device including non-command device');
  assert(lines.some((l) => l.includes('Studio PC') && l.includes('reachable') && l.includes('allowed: status, device status')));
  assert(lines.some((l) => l.includes('Pixel Watch') && l.includes('offline')));
  assert(lines.some((l) => l.includes('Web Browser') && l.includes('does not accept commands')));
});

await check('agent-client: device selection by name, alike-name ambiguity refusal, unknown, and non-command refusal', async () => {
  const { SocketFactory } = await makeMultiDeviceWorld();
  const vault = createMemoryVault();
  const client = createAgentClient({ vault, SocketFactory });
  await client.enroll({ host: 'relay.local:8443', login: 'owner', pairingCode: 'ABCD-1234' });

  // Exact name, case-insensitive, and unquoted multi-word verb.
  const exactOut = [];
  assert.equal(await runCli(['run', 'studio pc', 'device', 'status'], { client, stdout: (s) => exactOut.push(s), stderr: () => {} }), 0);
  assert.equal(exactOut[0].includes('\n'), false, 'human answer is one single line');
  assert(exactOut[0].includes('Studio PC: device status -> ok') && exactOut[0].includes('battery 100%'));

  // Unique partial name.
  const partialOut = [];
  assert.equal(await runCli(['run', 'Studio', 'version'], { client, stdout: (s) => partialOut.push(s), stderr: () => {} }), 0);
  assert(partialOut[0].includes('Studio PC: version -> ok') && partialOut[0].includes('26.12.13'));

  // Ambiguous alike names ("Pixel" matches Pixel 8 and Pixel Watch) -> exit 10 showing both.
  const ambigOut = [];
  assert.equal(await runCli(['run', 'Pixel', 'status', '--json'], { client, stdout: (s) => ambigOut.push(s), stderr: () => {} }), 10);
  const ambig = JSON.parse(ambigOut[0]);
  assert.equal(ambig.reason, 'ambiguous-device');
  assert.equal(ambig.matches.length, 2);
  assert(ambig.message.includes('Pixel 8') && ambig.message.includes('Pixel Watch'));

  // Unknown device -> exit 11.
  const unknownOut = [];
  assert.equal(await runCli(['run', 'Ghost PC', 'status', '--json'], { client, stdout: (s) => unknownOut.push(s), stderr: () => {} }), 11);
  assert.equal(JSON.parse(unknownOut[0]).reason, 'device-not-found');

  // Non-command device -> exit 1 with actionable message.
  const nonCmdOut = [];
  assert.equal(await runCli(['run', 'Web Browser', 'status'], { client, stdout: (s) => nonCmdOut.push(s), stderr: () => {} }), 1);
  assert(nonCmdOut[0].includes('Web Browser does not accept commands'));
});

await check('agent-client: actionable refusal messages name missing rights without leaking raw target text', async () => {
  const { SocketFactory } = await makeMultiDeviceWorld();
  const vault = createMemoryVault();
  const client = createAgentClient({ vault, SocketFactory });
  await client.enroll({ host: 'relay.local:8443', login: 'owner', pairingCode: 'ABCD-1234' });

  const picOut = [];
  assert.equal(await runCli(['run', 'Studio PC', 'device screenshot'], { client, stdout: (s) => picOut.push(s), stderr: () => {} }), 12);
  assert(picOut[0].includes('not allowed to take pictures on Studio PC'), `got: ${picOut[0]}`);
  assert.equal(picOut[0].includes('raw target text must not leak'), false);

  const execOut = [];
  assert.equal(await runCli(['run', 'Studio PC', 'device exec'], { client, stdout: (s) => execOut.push(s), stderr: () => {} }), 12);
  assert(execOut[0].includes('not allowed to run console commands on Studio PC'), `got: ${execOut[0]}`);

  const schedOut = [];
  assert.equal(await runCli(['run', 'Studio PC', 'schedule list'], { client, stdout: (s) => schedOut.push(s), stderr: () => {} }), 12);
  assert(schedOut[0].includes('not allowed to use schedules on Studio PC'), `got: ${schedOut[0]}`);
});

await check('agent-client: long outputs and pictures save to --out or autoDir without cluttering CWD', async () => {
  const { SocketFactory } = await makeMultiDeviceWorld();
  const vault = createMemoryVault();
  const client = createAgentClient({ vault, SocketFactory });
  await client.enroll({ host: 'relay.local:8443', login: 'owner', pairingCode: 'ABCD-1234' });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmsweb-out-'));
  const cwdBefore = new Set(fs.readdirSync(process.cwd()));
  try {
    // Auto-save long multiline output.
    const autoLogOut = [];
    assert.equal(await runCli(['run', 'Studio PC', 'big-log'], { client, autoDir: tmpDir, stdout: (s) => autoLogOut.push(s), stderr: () => {} }), 0);
    assert.equal(autoLogOut[0].includes('\n'), false, 'long output prints one summary line');
    assert(autoLogOut[0].includes('saved to '));
    const savedLogFile = autoLogOut[0].split('saved to ')[1].trim();
    assert(fs.existsSync(savedLogFile), 'auto-saved log file exists');
    assert(fs.readFileSync(savedLogFile, 'utf8').includes('line-30: diagnostic output payload'));

    // Explicit --out for embedded PNG image.
    const explicitPng = path.join(tmpDir, 'custom.png');
    const pngOut = [];
    assert.equal(await runCli(['run', 'Studio PC', 'inline-pic', '--out', explicitPng, '--json'], { client, autoDir: tmpDir, stdout: (s) => pngOut.push(s), stderr: () => {} }), 0);
    const pngJson = JSON.parse(pngOut[0]);
    assert.equal(pngJson.savedTo, explicitPng);
    assert.equal('pngBase64' in pngJson.data, false, 'base64 blob removed from stdout JSON');
    const rawPng = fs.readFileSync(explicitPng);
    assert.equal(rawPng[0], 0x89);
    assert.equal(rawPng[1], 0x50);

    // Remote file path (REMOTE-CONTROL rule 26 device screenshot).
    const remoteShotOut = [];
    assert.equal(await runCli(['run', 'Studio PC', 'remote-shot'], { client, autoDir: tmpDir, stdout: (s) => remoteShotOut.push(s), stderr: () => {} }), 0);
    assert(remoteShotOut[0].includes('saved on device: C:\\Pictures\\Screenshots\\shot.png'));

    assert.deepEqual([...new Set(fs.readdirSync(process.cwd()))], [...cwdBefore], 'no output files created in CWD');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await check('agent-client: run --all queries all devices in one session for harmless verbs and refuses mutating verbs', async () => {
  const { world, SocketFactory } = await makeMultiDeviceWorld();
  const vault = createMemoryVault();
  const client = createAgentClient({ vault, SocketFactory });
  await client.enroll({ host: 'relay.local:8443', login: 'owner', pairingCode: 'ABCD-1234' });

  // Mutating / unsafe verbs refused before opening any connection.
  for (const unsafeVerb of ['quit', 'device notify', 'device exec', 'device shutdown']) {
    const out = [];
    const code = await runCli(['run', '--all', unsafeVerb, '--json'], { client, stdout: (s) => out.push(s), stderr: () => {} });
    assert.equal(code, 12, `expected exit 12 for --all ${unsafeVerb}`);
    assert.equal(JSON.parse(out[0]).reason, 'not-safe-for-all');
  }
  assert.equal(world.helloCount, 0, 'refused --all verbs must not open a session');

  // Harmless query runs across all targets in a single session, one line per device.
  const allHuman = [];
  const code = await runCli(['run', '--all', 'device', 'status'], { client, stdout: (s) => allHuman.push(s), stderr: () => {} });
  assert.equal(code, 0);
  assert.equal(world.helloCount, 1, 'run --all opens exactly one session');
  const lines = allHuman[0].split('\n');
  assert.equal(lines.length, 3, 'one answer line per controllable device');
  assert(lines.some((l) => l.includes('Studio PC') && l.includes('battery 100%')));
  assert(lines.some((l) => l.includes('Pixel 8') && l.includes('battery 84%')));
  assert(lines.some((l) => l.includes('Pixel Watch') && l.includes('offline')));

  // `run all version --json` returns one JSON line with results[].
  const allJson = [];
  assert.equal(await runCli(['run', 'all', 'version', '--json'], { client, stdout: (s) => allJson.push(s), stderr: () => {} }), 0);
  const parsed = JSON.parse(allJson[0]);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.partial, true);
  assert.equal(parsed.results.length, 3);
});

await check('agent-client: MCP remote_status, remote_run_all, and device-name resolution work across providers', async () => {
  const { SocketFactory } = await makeMultiDeviceWorld();
  const vault = createMemoryVault();
  const client = createAgentClient({ vault, SocketFactory, hostname: 'DeskPC' });
  await client.enroll({ host: 'relay.local:8443', login: 'owner', pairingCode: 'ABCD-1234' });

  const mcp = createMcpServer({ client });
  const st = await mcp.handleRequest({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'remote_status', arguments: {} } });
  assert.equal(JSON.parse(st.result.content[0].text).deviceName, 'Agent on DeskPC');

  const byName = await mcp.handleRequest({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'remote_run_command', arguments: { device: 'Studio PC', verb: 'version' } } });
  assert.equal(JSON.parse(byName.result.content[0].text).data.version, '26.12.13');

  const allOk = await mcp.handleRequest({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'remote_run_all', arguments: { verb: 'device status' } } });
  assert.equal(allOk.result.isError, false);
  assert.equal(JSON.parse(allOk.result.content[0].text).results.length, 3);

  const allDenied = await mcp.handleRequest({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'remote_run_all', arguments: { verb: 'quit' } } });
  assert.equal(allDenied.result.isError, true);
  assert.equal(JSON.parse(allDenied.result.content[0].text).reason, 'not-safe-for-all');
});

await check('agent-client: list verbs (schedule list, share list, broadcast list, schedule history) format human lines and keep saved file as extra', async () => {
  // Small schedule list (no auto-save): one human line per task, no raw JSON array dump.
  const phoneSched = formatRunResult({
    ok: true,
    exit: 0,
    deviceName: 'Pixel Phone',
    verb: 'schedule list',
    data: {
      count: 2,
      schedules: [
        { id: 1, name: 'Camera backup', operation: 'copy', sourceName: 'DCIM', destinationName: 'NAS Photos', intervalHours: 6, enabled: true },
        { id: 2, operation: 'move', from: 'Downloads', to: 'Archive', time: '03:00', enabled: false },
      ],
    },
  });
  assert.ok(phoneSched.includes('Pixel Phone: schedule list -> ok - 2 schedules:'), phoneSched);
  assert.ok(phoneSched.includes('  - Camera backup (copy) from DCIM to NAS Photos, every 6h (on)'), phoneSched);
  assert.ok(phoneSched.includes('  - move from Downloads to Archive, 03:00 (off)'), phoneSched);
  assert.ok(!phoneSched.includes('[{"id"'), 'must not dump raw JSON');

  // Large schedule list (>600 bytes, auto-saved): still prints human lines, with saved file only as an extra line.
  const autoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fms-agent-list-'));
  try {
    const bigData = {
      count: 3,
      schedules: [
        { id: 1, name: 'Morning Sync Task Alpha', operation: 'copy', sourceName: 'C:\\Media\\CameraRoll\\2026', destinationName: '\\\\NAS\\Photos\\CameraRoll\\2026', schedule: 'daily 08:00', enabled: true, extra: 'x'.repeat(180) },
        { id: 2, name: 'Evening Cleanup Task Beta', operation: 'move', sourceName: 'C:\\Media\\Inbox\\Unsorted', destinationName: 'D:\\Archive\\Sorted\\2026', intervalMinutes: 30, enabled: true, extra: 'y'.repeat(180) },
        { id: 3, name: 'Weekly Video Export Gamma', operation: 'sync', sourceName: 'D:\\Projects\\Video\\Exports', destinationName: 'E:\\Backup\\Video\\Exports', days: ['Sun'], enabled: false, extra: 'z'.repeat(180) },
      ],
    };
    const saved = maybeSaveOutput({ data: bigData, deviceName: 'Studio PC', verb: 'schedule list', autoDir });
    assert.equal(saved.saved, true);
    const pcSched = formatRunResult({
      ok: true,
      exit: 0,
      deviceName: 'Studio PC',
      verb: 'schedule list',
      data: saved.data,
    });
    assert.ok(pcSched.includes('3 schedules:'), pcSched);
    assert.ok(pcSched.includes('Morning Sync Task Alpha (copy) from C:\\Media\\CameraRoll\\2026 to \\\\NAS\\Photos\\CameraRoll\\2026, daily 08:00 (on)'), pcSched);
    assert.ok(pcSched.includes('Evening Cleanup Task Beta (move) from C:\\Media\\Inbox\\Unsorted to D:\\Archive\\Sorted\\2026, every 30m (on)'), pcSched);
    assert.ok(pcSched.includes('Weekly Video Export Gamma (sync) from D:\\Projects\\Video\\Exports to E:\\Backup\\Video\\Exports, Sun (off)'), pcSched);
    assert.ok(pcSched.includes(`  (full output: ${saved.bytes} bytes saved to ${saved.path})`), pcSched);
  } finally {
    fs.rmSync(autoDir, { recursive: true, force: true });
  }

  // share list, broadcast list, schedule history, and empty list.
  const shareOut = formatRunResult({
    ok: true,
    exit: 0,
    deviceName: 'Studio PC',
    verb: 'share list',
    data: { shares: [{ id: 'sh-1', name: 'Family Photos', access: 'read-only', passwordProtected: true, enabled: true }] },
  });
  assert.ok(shareOut.includes('1 share:'), shareOut);
  assert.ok(shareOut.includes('  - Family Photos - read-only, password (on)'), shareOut);

  const bcOut = formatRunResult({
    ok: true,
    exit: 0,
    deviceName: 'Studio PC',
    verb: 'broadcast list',
    data: { broadcasts: [{ id: 'bc-1', title: 'Kitchen music', viewers: 2, live: true }] },
  });
  assert.ok(bcOut.includes('1 broadcast:'), bcOut);
  assert.ok(bcOut.includes('  - Kitchen music - 2 viewers (live)'), bcOut);

  const histOut = formatRunResult({
    ok: true,
    exit: 0,
    deviceName: 'Studio PC',
    verb: 'schedule history',
    data: { history: [{ startedAt: '2026-12-14T01:00:00Z', scheduleName: 'Camera backup', status: 'ok', copied: 12 }] },
  });
  assert.ok(histOut.includes('1 history entry:'), histOut);
  assert.ok(histOut.includes('  - 2026-12-14T01:00:00Z - Camera backup: ok (12 copied)'), histOut);

  const emptyOut = formatRunResult({
    ok: true,
    exit: 0,
    deviceName: 'Studio PC',
    verb: 'schedule list',
    data: { schedules: [] },
  });
  assert.equal(emptyOut, 'Studio PC: schedule list -> ok - no schedules');
});

await check('agent-client: CLI suppresses connection log lines by default and prints them only with --verbose', async () => {
  const captured = [];
  const origInfo = console.info;
  console.info = (...args) => captured.push(args.join(' '));
  try {
    const fakeClient = {
      async enrollmentInfo() {
        log.info('account stream: hello sent');
        return { enrolled: false, message: 'Not connected.' };
      },
    };
    const outQuiet = [];
    await runCli(['status'], { client: fakeClient, stdout: (s) => outQuiet.push(s), stderr: () => {} });
    assert.equal(captured.length, 0, 'default CLI run must not print connection log lines');
    assert.equal(isConsoleEnabled(), true, 'console state must be restored after runCli');

    const outVerbose = [];
    await runCli(['status', '--verbose'], { client: fakeClient, stdout: (s) => outVerbose.push(s), stderr: () => {} });
    assert.equal(captured.length, 1, '--verbose must allow connection log lines');
    assert.ok(captured[0].includes('account stream: hello sent'));
  } finally {
    console.info = origInfo;
  }
});

await check('local-store: readValue in plain Node returns fallback without emitting localStorage warning', async () => {
  const warnings = [];
  const onWarn = (w) => warnings.push(String(w?.message ?? w));
  process.on('warning', onWarn);
  try {
    assert.equal(readValue('test-key', 'fallback-val'), 'fallback-val');
  } finally {
    process.off('warning', onWarn);
  }
  assert.equal(warnings.filter((w) => w.includes('localStorage')).length, 0);
});

await check('REMOTE-CONTROL 0.24: device ask refusals, outcomeOf, and wait budgets', () => {
  assert.equal(outcomeOf({ status: 'failed', reason: 'no-reply' }), 'no-reply');
  assert.equal(outcomeOf({ status: 'refused', reason: 'ask-withdrawn' }), 'ask-withdrawn');
  assert.ok(actionableRefusal({ reason: 'no-reply', deviceName: 'Phone' }).includes('Phone'));
  assert.ok(actionableRefusal({ reason: 'ask-withdrawn', deviceName: 'Phone' }).includes('withdrawn'));
  assert.equal(commandTimeoutMs({ name: 'device ask', risk: 'safe' }, { args: { 'timeout-seconds': 300 }, transport: 'server' }), 390000);
  assert.equal(commandTimeoutMs({ name: 'device ask', risk: 'safe' }, { args: { 'timeout-seconds': 3600 }, transport: 'server' }), 3690000);
});

const expectedTotal = replayChecks + 28;
if (failed > 0 || passed !== expectedTotal) {
  process.stderr.write(`AGENT-TEST: FAIL (${failed} failed, ${passed} of ${expectedTotal} passed)\n`);
  process.exit(1);
}
process.stdout.write(`AGENT-TEST: PASS (${passed} checks)\n`);
