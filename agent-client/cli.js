import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  agentCliVersion,
  agentProductDisplayName,
  agentProductVersion,
  createAgentClient,
  safeBroadcastVerbs,
} from './client.js';
import {
  defaultAutoSaveDir,
  formatDevices,
  formatEnroll,
  formatForget,
  formatManifest,
  formatRemoteCommands,
  formatRunAll,
  formatRunResult,
  formatStatus,
  formatVersion,
  maybeSaveOutput,
} from './format.js';
import { serveMcpStdio } from './mcp.js';
import { setConsoleEnabled } from '../web/data/log.js';

const booleanFlags = new Set([
  'help',
  'version',
  'json',
  'all',
  'pairing-code',
  'stdin-secret',
  'replace',
  'no-permissions',
  'verbose',
]);

const shortFlags = new Map([
  ['-h', 'help'],
  ['-?', 'help'],
  ['/?', 'help'],
  ['-v', 'version'],
]);

const manifestPath = fileURLToPath(new URL('../docs/cli-commands.json', import.meta.url));

function takeValue(argv, index, flag) {
  if (index + 1 >= argv.length) throw new Error(`missing value for ${flag}`);
  return argv[index + 1];
}

export function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (shortFlags.has(arg)) {
      flags[shortFlags.get(arg)] = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const key = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
    const hasInline = eq > 0;
    if (booleanFlags.has(key)) {
      flags[key] = hasInline ? arg.slice(eq + 1) !== 'false' : true;
    } else {
      const value = hasInline ? arg.slice(eq + 1) : takeValue(argv, i, arg);
      if (!hasInline) i += 1;
      flags[key] = value;
    }
  }
  const first = positionals[0];
  let command = first ?? (flags.version ? 'version' : 'help');
  let rest = first ? positionals.slice(1) : [];
  if (flags.help) {
    if (first && first !== 'help') {
      rest = [first];
    }
    command = 'help';
  }
  return { command, rest, flags };
}

function readSecret({ secretFile, stdinSecret, readFile = (p) => fs.readFileSync(p, 'utf8'), readStdin = () => fs.readFileSync(0, 'utf8') }) {
  if (secretFile) return readFile(secretFile).replace(/\r?\n$/, '');
  if (stdinSecret) return readStdin().replace(/\r?\n$/, '');
  return '';
}

export function loadCliManifest() {
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
}

const commandHelp = Object.freeze({
  enroll: [
    'Usage: fms-agent enroll [--connection-string STR | --host HOST:PORT --login USER [--fp SHA256:...]]',
    '                        (--secret-file PATH | --stdin-secret) [--pairing-code] [--name NAME] [--replace] [--json]',
    'Alias: connect',
    '',
    'Connects this computer once to your Media Exchange account using a pairing code from Share Manager.',
    'Secrets are stored in the OS secret store (Windows DPAPI, macOS Keychain, Linux Secret Service).',
    'Default device name: "Agent on <computer-name>".',
  ].join('\n'),
  status: [
    'Usage: fms-agent status [--json]',
    '',
    'Shows whether this computer is connected to an exchange account, under what device name, and if it was revoked.',
  ].join('\n'),
  devices: [
    'Usage: fms-agent devices [--no-permissions] [--json]',
    'Alias: targets',
    '',
    'Lists devices in the account, whether each is reachable, and what this agent is allowed to do there.',
  ].join('\n'),
  commands: [
    'Usage: fms-agent commands [--json]',
    '       fms-agent commands <device-name-or-id> [--json]',
    'Alias for remote list: fms-agent verbs <device-name-or-id> [--json]',
    '',
    'With no device argument, prints fms-agent\'s own command manifest (APP-COMMANDS).',
    'With a device name or ID, lists the remote commands accepted by that device.',
  ].join('\n'),
  run: [
    'Usage: fms-agent run <device-name-or-id> <verb> [--args JSON] [--ttl S] [--timeout MS] [--out PATH] [--json]',
    '       fms-agent run --all <harmless-verb> [--args JSON] [--ttl S] [--timeout MS] [--json]',
    '',
    'Runs a remote command on one named device, or a harmless read-only query on all devices.',
    `Harmless --all verbs: ${safeBroadcastVerbs.join(', ')}.`,
    'Pictures and long outputs are saved to --out PATH (or a temporary output file) instead of flooding the console.',
  ].join('\n'),
  forget: [
    'Usage: fms-agent forget [--json]',
    '',
    'Signs this agent out (best-effort server revoke) and clears the local OS secret store.',
  ].join('\n'),
  mcp: [
    'Usage: fms-agent mcp',
    '',
    'Starts the stdio MCP tool server over the same installed connection for Claude, Codex, Gemini, Copilot and Cline.',
  ].join('\n'),
  version: [
    'Usage: fms-agent version [--json]',
    '',
    'Prints the agent client product name, version and cliVersion.',
  ].join('\n'),
});

function printUsage(write, topic = '') {
  const key = topic === 'connect' ? 'enroll' : (topic === 'targets' ? 'devices' : (topic === 'verbs' ? 'commands' : topic));
  if (key && Object.hasOwn(commandHelp, key)) {
    write(commandHelp[key]);
    return;
  }
  write([
    `${agentProductDisplayName} ${agentProductVersion} (REMOTE-CONTROL 0.24 / APP-COMMANDS 1.0)`,
    '',
    'Usage: fms-agent <command> [options]',
    '',
    'Commands:',
    '  enroll (connect)       Connect once with a pairing code from Share Manager',
    '  status                 Show current connection and revocation state',
    '  devices (targets)      List devices, reachability and allowed commands',
    '  commands [device]      List own manifest (no arg) or remote commands of one device',
    '  run <device> <verb>    Run one command on a named device (--out saves long/image output)',
    '  run --all <verb>       Ask one harmless read-only command of all devices at once',
    '  forget                 Disconnect and remove local credentials from the OS vault',
    '  mcp                    Start the stdio MCP tool server for AI agents',
    '  version                Print product, version and cliVersion',
    '  help [command]         Show this help or help for one command',
    '',
    'Global options:',
    '  --json                 Print one machine-readable JSON line instead of human text',
    '  --out PATH             Save output or image bytes to PATH (alias: --result)',
    '  --verbose              Print internal connection log lines',
    '  --help, -h             Show help',
    '  --version, -v          Show version',
    '',
    'Full guide and multi-provider MCP setup: docs/CLI.md',
  ].join('\n'));
}

function finalizeRunPayload(res, { outPath = '', autoDir = defaultAutoSaveDir() } = {}) {
  if (!res.ok || !res.data) return res;
  const saved = maybeSaveOutput({
    data: res.data,
    deviceName: res.deviceName || res.deviceId || 'device',
    verb: res.verb || 'command',
    outPath,
    autoDir,
  });
  if (!saved.saved) return res;
  return Object.freeze({
    ...res,
    data: saved.data,
    savedTo: saved.path,
    savedBytes: saved.bytes,
  });
}

export async function runCli(
  argv,
  {
    client = createAgentClient(),
    stdout = (text) => process.stdout.write(`${text}\n`),
    stderr = (text) => process.stderr.write(`${text}\n`),
    readFile,
    readStdin,
    autoDir = defaultAutoSaveDir(),
    startMcp = () => serveMcpStdio({ client, autoDir }),
  } = {},
) {
  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    stderr(error.message);
    return 10;
  }

  const { command, rest, flags } = parsed;
  const asJson = Boolean(flags.json);
  const outPath = flags.out ?? flags.result ?? '';
  const prevConsoleEnabled = setConsoleEnabled(Boolean(flags.verbose) && command !== 'mcp');

  try {
    if (command === 'help') {
      printUsage(stdout, rest[0] ?? '');
      return 0;
    }

    if (command === 'version') {
      const info = Object.freeze({
        product: agentProductDisplayName,
        version: agentProductVersion,
        cliVersion: agentCliVersion,
      });
      stdout(asJson ? JSON.stringify(info) : formatVersion(info));
      return 0;
    }

    if (command === 'enroll' || command === 'connect') {
      const secret = readSecret({ secretFile: flags['secret-file'], stdinSecret: flags['stdin-secret'], readFile, readStdin });
      const res = await client.enroll({
        connectionString: flags['connection-string'] ?? '',
        host: flags.host ?? '',
        fp: flags.fp ?? '',
        login: flags.login ?? '',
        password: flags['pairing-code'] ? '' : secret,
        pairingCode: flags['pairing-code'] ? secret : '',
        deviceName: flags.name,
        replace: Boolean(flags.replace),
      });
      stdout(asJson ? JSON.stringify(res) : formatEnroll(res));
      return res.exit ?? (res.ok ? 0 : 1);
    }

    if (command === 'status') {
      const info = await client.enrollmentInfo();
      stdout(asJson ? JSON.stringify(info) : formatStatus(info));
      return info.enrolled ? 0 : 1;
    }

    if (command === 'devices' || command === 'targets') {
      const res = await client.listTargets({
        includePermissions: !flags['no-permissions'],
      });
      stdout(asJson ? JSON.stringify(res) : formatDevices(res));
      return res.exit ?? (res.ok ? 0 : 1);
    }

    if (command === 'commands' && rest.length === 0) {
      const manifest = loadCliManifest();
      stdout(asJson ? JSON.stringify(manifest) : formatManifest(manifest));
      return 0;
    }

    if (command === 'commands' || command === 'verbs') {
      const device = rest.join(' ').trim();
      const res = await client.listCommands(device);
      stdout(asJson ? JSON.stringify(res) : formatRemoteCommands(res));
      return res.exit ?? (res.ok ? 0 : 1);
    }

    if (command === 'run') {
      let args = {};
      if (flags.args !== undefined) {
        try {
          args = JSON.parse(flags.args);
        } catch {
          stderr('invalid --args JSON');
          return 10;
        }
      }
      const ttlSeconds = flags.ttl !== undefined ? Number(flags.ttl) : undefined;
      const timeoutMs = flags.timeout !== undefined ? Number(flags.timeout) : undefined;

      const runAll = Boolean(flags.all) || (rest.length >= 2 && rest[0].toLowerCase() === 'all');
      if (runAll) {
        const verbTokens = flags.all ? rest : rest.slice(1);
        const verb = verbTokens.join(' ').trim();
        const raw = await client.runCommandAll(verb, args, { ttlSeconds, timeoutMs });
        const res = Array.isArray(raw.results)
          ? Object.freeze({
            ...raw,
            results: Object.freeze(raw.results.map((item) => finalizeRunPayload(item, { autoDir }))),
          })
          : raw;
        if (outPath && Array.isArray(res.results)) {
          const resolvedOut = path.resolve(outPath);
          fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
          fs.writeFileSync(resolvedOut, `${JSON.stringify(res, null, 2)}\n`, 'utf8');
        }
        stdout(asJson ? JSON.stringify(res) : formatRunAll(res));
        return Number.isInteger(res.exit) ? res.exit : 1;
      }

      const device = rest[0] ?? '';
      const verb = rest.slice(1).join(' ').trim();
      const raw = await client.runCommand(device, verb, args, { ttlSeconds, timeoutMs });
      const res = finalizeRunPayload(raw, { outPath, autoDir });
      stdout(asJson ? JSON.stringify(res) : formatRunResult(res));
      return Number.isInteger(res.exit) ? res.exit : 1;
    }

    if (command === 'forget') {
      const res = await client.forget();
      stdout(asJson ? JSON.stringify(res) : formatForget(res));
      return res.exit ?? 0;
    }

    if (command === 'mcp') {
      await startMcp();
      return 0;
    }

    stderr(`unknown command: ${command}. Run fms-agent --help to see available commands.`);
    return 10;
  } finally {
    setConsoleEnabled(prevConsoleEnabled);
  }
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    process.stderr.write(`${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
