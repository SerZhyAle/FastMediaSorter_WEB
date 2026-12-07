import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { runReplay, replayChecks } from './remote-control-replay.js';
import { decodeFrame, encodeFrame } from '../web/data/exchange-frame.js';
import { fromBase64Url, toBase64Url } from '../web/data/e2e/bytes.js';
import { boxContext, openBox, sealBox } from '../web/data/e2e/sealed-box.js';
import { createAgentClient } from '../agent-client/client.js';
import { runCli } from '../agent-client/cli.js';
import { createMemoryVault } from '../agent-client/key-vault.js';
import { createMcpServer, serveMcpStdio } from '../agent-client/mcp.js';
import { createTlsSocketClass } from '../agent-client/tls-websocket.js';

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
          world.enrolledEnvelopes.push(msg);
          const pub = fromBase64Url(msg.e2eKey.kem);
          world.enrolledDevices.set(msg.deviceId, { deviceId: msg.deviceId, publicKey: pub, kem: msg.e2eKey.kem });
          this.deliver({
            schemaVersion: 2,
            type: 'enrolled',
            deviceToken: 'secret-agent-token-value',
            account: msg.login,
            accountKind: 'member',
            keepaliveSeconds: 120,
            features: ['sealed', 'command'],
          });
          return;
        }
        if (msg.type === 'hello') {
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
          world.postedRequests.push(msg);
          const ctrl = [...world.enrolledDevices.values()][0];
          const opened = await openBox({
            box: msg.box,
            context: boxContext.command(msg.requestId),
            self: targetSelf,
            trusts: (from, key) => from === ctrl.deviceId && toBase64Url(key) === ctrl.kem,
          });
          assert(opened.ok, 'target opened agent command-request');
          const { verb } = opened.payload;
          if (verb === 'slow') return;
          let answer;
          if (verb === 'status') {
            answer = { v: 1, status: 'done', exit: 0, data: { ready: true, cliVersion: '1.0' }, truncated: false };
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
      ['enroll', '--connection-string', 'FMSEXCH1:x=relay.local%3A8443&u=owner', '--secret-file', secretPath, '--name', 'CLI Agent'],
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
    const statusCode = await runCli(['status'], { client, stdout: (s) => statusOut.push(s), stderr: () => {} });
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
  assert.equal(await runCli(['targets'], { client, stdout: (s) => targetsOut.push(s), stderr: () => {} }), 0);
  const targetsJson = JSON.parse(targetsOut[0]);
  assert.equal(targetsJson.targets.length, 1);
  assert.equal(targetsJson.targets[0].deviceId, 'target-win-1');

  const cmdsOut = [];
  assert.equal(await runCli(['commands', 'target-win-1'], { client, stdout: (s) => cmdsOut.push(s), stderr: () => {} }), 0);
  const cmdsJson = JSON.parse(cmdsOut[0]);
  assert.deepEqual(cmdsJson.commands.map((c) => c.name), ['status', 'quit']);

  const runOkOut = [];
  assert.equal(await runCli(['run', 'target-win-1', 'status'], { client, stdout: (s) => runOkOut.push(s), stderr: () => {} }), 0);
  assert.equal(JSON.parse(runOkOut[0]).data.ready, true);

  const runDeniedOut = [];
  assert.equal(await runCli(['run', 'target-win-1', 'forbidden'], { client, stdout: (s) => runDeniedOut.push(s), stderr: () => {} }), 12);
  assert.equal(JSON.parse(runDeniedOut[0]).reason, 'not-permitted');

  const runTimeoutOut = [];
  assert.equal(await runCli(['run', 'target-win-1', 'slow', '--timeout', '30'], { client, stdout: (s) => runTimeoutOut.push(s), stderr: () => {} }), 2);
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
  assert.deepEqual(list.result.tools.map((t) => t.name), ['remote_list_targets', 'remote_list_commands', 'remote_run_command']);
  assert.equal(list.result.tools.find((t) => t.name === 'remote_run_command').inputSchema.properties.timeoutMs.maximum, 690000);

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

const expectedTotal = replayChecks + 4;
if (failed > 0 || passed !== expectedTotal) {
  process.stderr.write(`AGENT-TEST: FAIL (${failed} failed, ${passed} of ${expectedTotal} passed)\n`);
  process.exit(1);
}
process.stdout.write(`AGENT-TEST: PASS (${passed} checks)\n`);
