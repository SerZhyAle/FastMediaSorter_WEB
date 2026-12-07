import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAgentClient } from './client.js';

export const mcpProtocolVersion = '2024-11-05';
export const mcpServerInfo = Object.freeze({ name: 'fastmediasorter-web-remote-control', version: '0.1.0' });

export const mcpTools = Object.freeze([
  Object.freeze({
    name: 'remote_list_targets',
    description: 'List account devices declaring command-v1 with presence and trust state.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  }),
  Object.freeze({
    name: 'remote_list_commands',
    description: 'List remote verbs accepted by one target device.',
    inputSchema: {
      type: 'object',
      properties: {
        deviceId: { type: 'string', description: 'Target deviceId from remote_list_targets.' },
      },
      required: ['deviceId'],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'remote_run_command',
    description: 'Execute one remote verb on a target device and return the sealed answer.',
    inputSchema: {
      type: 'object',
      properties: {
        deviceId: { type: 'string', description: 'Target deviceId.' },
        verb: { type: 'string', description: 'Manifest verb name.' },
        args: { type: 'object', description: 'Manifest arguments object.' },
        ttlSeconds: { type: 'integer', minimum: 10, maximum: 600 },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 690000 },
      },
      required: ['deviceId', 'verb'],
      additionalProperties: false,
    },
  }),
]);

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function toolResponse(payload, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    isError,
  };
}

export function createMcpServer({ client = createAgentClient() } = {}) {
  async function handleRequest(message) {
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return jsonRpcError(message?.id ?? null, -32600, 'Invalid Request');
    }

    const { id, method, params } = message;
    const isNotification = id === undefined;

    if (method === 'notifications/initialized') {
      return null;
    }

    if (method === 'initialize') {
      return jsonRpcResult(id, {
        protocolVersion: mcpProtocolVersion,
        capabilities: { tools: {} },
        serverInfo: mcpServerInfo,
      });
    }

    if (method === 'ping') {
      return isNotification ? null : jsonRpcResult(id, {});
    }

    if (method === 'tools/list') {
      return jsonRpcResult(id, { tools: mcpTools });
    }

    if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments ?? {};
      if (name === 'remote_list_targets') {
        const res = await client.listTargets();
        return jsonRpcResult(id, toolResponse(res, !res.ok));
      }
      if (name === 'remote_list_commands') {
        if (typeof args.deviceId !== 'string' || !args.deviceId) {
          return jsonRpcResult(id, toolResponse({ ok: false, reason: 'missing deviceId' }, true));
        }
        const res = await client.listCommands(args.deviceId);
        return jsonRpcResult(id, toolResponse(res, !res.ok));
      }
      if (name === 'remote_run_command') {
        if (typeof args.deviceId !== 'string' || !args.deviceId || typeof args.verb !== 'string' || !args.verb) {
          return jsonRpcResult(id, toolResponse({ ok: false, reason: 'missing deviceId or verb' }, true));
        }
        const res = await client.runCommand(args.deviceId, args.verb, args.args ?? {}, {
          ttlSeconds: args.ttlSeconds,
          timeoutMs: args.timeoutMs,
        });
        return jsonRpcResult(id, toolResponse(res, !res.ok));
      }
      return jsonRpcError(id, -32602, `Unknown tool: ${String(name)}`);
    }

    return isNotification ? null : jsonRpcError(id, -32601, `Method not found: ${method}`);
  }

  return Object.freeze({ handleRequest });
}

export function serveMcpStdio({
  client = createAgentClient(),
  input = process.stdin,
  output = process.stdout,
} = {}) {
  const server = createMcpServer({ client });
  let buffer = Buffer.alloc(0);
  let queue = Promise.resolve();

  function writeFrame(response, framed) {
    if (!response) return;
    const json = JSON.stringify(response);
    if (framed) {
      const bytes = Buffer.from(json, 'utf8');
      output.write(`Content-Length: ${bytes.length}\r\n\r\n`);
      output.write(bytes);
    } else {
      output.write(`${json}\n`);
    }
  }

  function processChunk() {
    while (buffer.length > 0) {
      const headPreview = buffer.subarray(0, Math.min(32, buffer.length)).toString('utf8');
      if (/^Content-Length:\s*\d+/i.test(headPreview)) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd < 0) return;
        const header = buffer.subarray(0, headerEnd).toString('utf8');
        const match = /Content-Length:\s*(\d+)/i.exec(header);
        if (!match) {
          buffer = Buffer.alloc(0);
          return;
        }
        const length = Number(match[1]);
        const bodyStart = headerEnd + 4;
        if (buffer.length < bodyStart + length) return;
        const body = buffer.subarray(bodyStart, bodyStart + length).toString('utf8');
        buffer = buffer.subarray(bodyStart + length);
        queue = queue.then(async () => {
          let msg;
          try {
            msg = JSON.parse(body);
          } catch {
            writeFrame(jsonRpcError(null, -32700, 'Parse error'), true);
            return;
          }
          writeFrame(await server.handleRequest(msg), true);
        });
      } else {
        const nl = buffer.indexOf('\n');
        if (nl < 0) return;
        const line = buffer.subarray(0, nl).toString('utf8').trim();
        buffer = buffer.subarray(nl + 1);
        if (!line) continue;
        queue = queue.then(async () => {
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            writeFrame(jsonRpcError(null, -32700, 'Parse error'), false);
            return;
          }
          writeFrame(await server.handleRequest(msg), false);
        });
      }
    }
  }

  return new Promise((resolve) => {
    input.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      processChunk();
    });
    input.on('end', () => {
      queue.then(resolve);
    });
  });
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  serveMcpStdio().catch((error) => {
    process.stderr.write(`${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
