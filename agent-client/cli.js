import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAgentClient } from './client.js';
import { serveMcpStdio } from './mcp.js';

function takeValue(argv, index, flag) {
  if (index + 1 >= argv.length) throw new Error(`missing value for ${flag}`);
  return argv[index + 1];
}

export function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const key = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
    const hasInline = eq > 0;
    if (key === 'pairing-code' || key === 'stdin-secret') {
      flags[key] = true;
    } else {
      const value = hasInline ? arg.slice(eq + 1) : takeValue(argv, i, arg);
      if (!hasInline) i += 1;
      flags[key] = value;
    }
  }
  return { command: positionals[0] ?? 'help', rest: positionals.slice(1), flags };
}

function readSecret({ secretFile, stdinSecret, readFile = (p) => fs.readFileSync(p, 'utf8'), readStdin = () => fs.readFileSync(0, 'utf8') }) {
  if (secretFile) return readFile(secretFile).replace(/\r?\n$/, '');
  if (stdinSecret) return readStdin().replace(/\r?\n$/, '');
  return '';
}

function printUsage(write) {
  write([
    'FastMediaSorter Web Agent Client (REMOTE-CONTROL 0.13)',
    '',
    'Commands:',
    '  enroll [--connection-string STR] [--host HOST:PORT] [--fp SHA256:...] [--login USER]',
    '         (--secret-file PATH | --stdin-secret) [--pairing-code] [--name NAME]',
    '  status',
    '  targets',
    '  commands <deviceId>',
    '  run <deviceId> <verb> [--args JSON] [--ttl SECONDS] [--timeout MS]',
    '  forget',
    '  mcp',
  ].join('\n'));
}

export async function runCli(
  argv,
  {
    client = createAgentClient(),
    stdout = (text) => process.stdout.write(`${text}\n`),
    stderr = (text) => process.stderr.write(`${text}\n`),
    readFile,
    readStdin,
    startMcp = () => serveMcpStdio({ client }),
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
  if (command === 'help' || command === '--help') {
    printUsage(stdout);
    return 0;
  }

  if (command === 'enroll') {
    const secret = readSecret({ secretFile: flags['secret-file'], stdinSecret: flags['stdin-secret'], readFile, readStdin });
    const res = await client.enroll({
      connectionString: flags['connection-string'] ?? '',
      host: flags.host ?? '',
      fp: flags.fp ?? '',
      login: flags.login ?? '',
      password: flags['pairing-code'] ? '' : secret,
      pairingCode: flags['pairing-code'] ? secret : '',
      deviceName: flags.name,
    });
    stdout(JSON.stringify(res));
    return res.exit ?? (res.ok ? 0 : 1);
  }

  if (command === 'status') {
    const info = await client.enrollmentInfo();
    stdout(JSON.stringify(info));
    return info.enrolled ? 0 : 1;
  }

  if (command === 'targets') {
    const res = await client.listTargets();
    stdout(JSON.stringify(res));
    return res.exit ?? (res.ok ? 0 : 1);
  }

  if (command === 'commands') {
    const deviceId = rest[0] ?? '';
    const res = await client.listCommands(deviceId);
    stdout(JSON.stringify(res));
    return res.exit ?? (res.ok ? 0 : 1);
  }

  if (command === 'run') {
    const deviceId = rest[0] ?? '';
    const verb = rest[1] ?? '';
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
    const res = await client.runCommand(deviceId, verb, args, { ttlSeconds, timeoutMs });
    stdout(JSON.stringify(res));
    return Number.isInteger(res.exit) ? res.exit : 1;
  }

  if (command === 'forget') {
    const res = await client.forget();
    stdout(JSON.stringify(res));
    return res.exit ?? 0;
  }

  if (command === 'mcp') {
    await startMcp();
    return 0;
  }

  stderr(`unknown command: ${command}`);
  return 10;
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
