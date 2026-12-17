import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const defaultTextThreshold = 300;
const defaultJsonThreshold = 600;
const base64ImageKeys = ['imageBase64', 'pngBase64', 'jpegBase64', 'jpgBase64', 'webpBase64', 'bytesBase64', 'dataBase64'];

function sanitizeSlug(value, fallback) {
  const slug = String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || fallback;
}

function extensionForImage(key, data) {
  const mime = String(data?.mime ?? data?.contentType ?? data?.format ?? '').toLowerCase();
  if (mime.includes('jpeg') || mime.includes('jpg') || key === 'jpegBase64' || key === 'jpgBase64') return '.jpg';
  if (mime.includes('webp') || key === 'webpBase64') return '.webp';
  if (mime.includes('png') || key === 'pngBase64' || key === 'imageBase64') return '.png';
  return '.bin';
}

function uniqueOutputPath(autoDir, deviceName, verb, ext) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const devSlug = sanitizeSlug(deviceName, 'device');
  const verbSlug = sanitizeSlug(verb, 'output');
  return path.join(autoDir, `${devSlug}-${verbSlug}-${stamp}${ext}`);
}

export function defaultAutoSaveDir() {
  return path.join(os.tmpdir(), 'fms-agent-output');
}

// Saves embedded images or long outputs to `--out <path>` or a temporary output folder so stdout
// stays one readable line and never dumps megabytes of base64 or multi-screen logs.
export function maybeSaveOutput({
  data,
  deviceName = '',
  verb = '',
  outPath = '',
  autoDir = defaultAutoSaveDir(),
  textThreshold = defaultTextThreshold,
  jsonThreshold = defaultJsonThreshold,
} = {}) {
  if (!data || typeof data !== 'object') {
    return Object.freeze({ saved: false, data });
  }

  for (const key of base64ImageKeys) {
    if (typeof data[key] === 'string' && data[key].length > 0) {
      const ext = extensionForImage(key, data);
      const targetPath = outPath ? path.resolve(outPath) : uniqueOutputPath(autoDir, deviceName, verb, ext);
      const bytes = Buffer.from(data[key], 'base64');
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, bytes);
      const summaryData = { ...data };
      delete summaryData[key];
      summaryData.savedTo = targetPath;
      summaryData.bytes = bytes.length;
      return Object.freeze({
        saved: true,
        kind: 'binary',
        path: targetPath,
        bytes: bytes.length,
        data: Object.freeze(summaryData),
      });
    }
  }

  const textField = typeof data.output === 'string'
    ? 'output'
    : (typeof data.text === 'string' ? 'text' : (typeof data.content === 'string' ? 'content' : ''));
  const textValue = textField ? data[textField] : '';
  const isLongText = Boolean(textField) && (textValue.length > textThreshold || textValue.includes('\n'));
  const serialized = JSON.stringify(data);
  const isLongJson = !textField && serialized.length > jsonThreshold;

  if (outPath || isLongText || isLongJson) {
    const ext = textField ? '.txt' : '.json';
    const targetPath = outPath ? path.resolve(outPath) : uniqueOutputPath(autoDir, deviceName, verb, ext);
    const content = textField ? textValue : `${JSON.stringify(data, null, 2)}\n`;
    const bytes = Buffer.byteLength(content, 'utf8');
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content, 'utf8');
    const summaryData = { ...data, savedTo: targetPath, bytes };
    if (textField && (isLongText || outPath)) {
      delete summaryData[textField];
    }
    return Object.freeze({
      saved: true,
      kind: textField ? 'text' : 'json',
      path: targetPath,
      bytes,
      data: Object.freeze(summaryData),
    });
  }

  return Object.freeze({ saved: false, data });
}

function collapseLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.floor(seconds);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const mins = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function firstText(item, keys) {
  for (const key of keys) {
    const val = item?.[key];
    if (typeof val === 'string' && val.trim()) return collapseLine(val);
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  }
  return '';
}

function formatScheduleWhen(item) {
  const direct = firstText(item, ['when', 'schedule', 'cron', 'frequency', 'time', 'at']);
  if (direct) return direct;
  if (typeof item?.intervalMinutes === 'number' && item.intervalMinutes > 0) {
    return item.intervalMinutes % 60 === 0
      ? `every ${item.intervalMinutes / 60}h`
      : `every ${item.intervalMinutes}m`;
  }
  if (typeof item?.intervalHours === 'number' && item.intervalHours > 0) {
    return `every ${item.intervalHours}h`;
  }
  if (typeof item?.interval === 'number' && item.interval > 0) {
    return `every ${formatDuration(item.interval)}`;
  }
  const intervalStr = firstText(item, ['interval']);
  if (intervalStr) return /^every\b/i.test(intervalStr) ? intervalStr : `every ${intervalStr}`;
  const days = Array.isArray(item?.days) && item.days.length ? item.days.join('/') : firstText(item, ['days']);
  if (days) return days;
  const next = firstText(item, ['nextRun', 'nextRunAt']);
  if (next) return `next ${next}`;
  return '';
}

function formatScheduleItem(item, index) {
  if (!item || typeof item !== 'object') return `  - ${collapseLine(item)}`;
  const name = firstText(item, ['name', 'title', 'label']);
  const op = firstText(item, ['operation', 'action', 'type', 'mode']);
  let what = name && op && name.toLowerCase() !== op.toLowerCase()
    ? `${name} (${op})`
    : (name || op || (item.id !== undefined ? `task #${item.id}` : `task #${index + 1}`));
  const from = firstText(item, ['from', 'source', 'sourceName', 'sourceResourceName', 'sourceResource', 'sourcePath', 'src']);
  const to = firstText(item, ['to', 'destination', 'destinationName', 'destinationResourceName', 'destinationResource', 'destinationPath', 'target', 'targetName', 'targetPath', 'dst', 'dest']);
  const when = formatScheduleWhen(item);
  let state = '';
  if (typeof item.enabled === 'boolean') state = item.enabled ? 'on' : 'off';
  else if (typeof item.active === 'boolean') state = item.active ? 'on' : 'off';
  else if (typeof item.paused === 'boolean') state = item.paused ? 'off' : 'on';
  else state = firstText(item, ['status', 'state']);
  let line = `  - ${what}`;
  if (from) line += ` from ${from}`;
  if (to) line += ` to ${to}`;
  if (when) line += `, ${when}`;
  if (state) line += ` (${state})`;
  return line;
}

function formatShareItem(item, index) {
  if (!item || typeof item !== 'object') return `  - ${collapseLine(item)}`;
  const label = firstText(item, ['name', 'title', 'label', 'folder', 'path', 'resource']) || (item.id !== undefined ? `share #${item.id}` : `share #${index + 1}`);
  const parts = [];
  const folder = firstText(item, ['folder', 'path', 'source']);
  if (folder && folder !== label) parts.push(folder);
  const link = firstText(item, ['url', 'link', 'code', 'slug']);
  if (link) parts.push(link);
  const access = firstText(item, ['access', 'mode']);
  if (access) parts.push(access);
  if (item.passwordProtected === true || item.hasPassword === true) parts.push('password');
  const expires = firstText(item, ['expiresAt', 'expires']);
  if (expires) parts.push(`expires ${expires}`);
  let state = '';
  if (typeof item.enabled === 'boolean') state = item.enabled ? 'on' : 'off';
  else if (typeof item.active === 'boolean') state = item.active ? 'on' : 'off';
  else state = firstText(item, ['status', 'state']);
  let line = `  - ${label}`;
  if (parts.length) line += ` - ${parts.join(', ')}`;
  if (state) line += ` (${state})`;
  return line;
}

function formatBroadcastItem(item, index) {
  if (!item || typeof item !== 'object') return `  - ${collapseLine(item)}`;
  const title = firstText(item, ['title', 'name', 'channel']) || (item.id !== undefined ? `broadcast #${item.id}` : `broadcast #${index + 1}`);
  const parts = [];
  const source = firstText(item, ['source', 'folder', 'url']);
  if (source) parts.push(source);
  const viewers = item.viewers ?? item.listeners ?? item.clients;
  if (typeof viewers === 'number') parts.push(`${viewers} viewer${viewers === 1 ? '' : 's'}`);
  const started = firstText(item, ['startedAt', 'started']);
  if (started) parts.push(`started ${started}`);
  let state = firstText(item, ['status', 'state']);
  if (!state && typeof item.live === 'boolean') state = item.live ? 'live' : 'off';
  else if (!state && typeof item.active === 'boolean') state = item.active ? 'on' : 'off';
  let line = `  - ${title}`;
  if (parts.length) line += ` - ${parts.join(', ')}`;
  if (state) line += ` (${state})`;
  return line;
}

function formatHistoryItem(item, index) {
  if (!item || typeof item !== 'object') return `  - ${collapseLine(item)}`;
  const when = firstText(item, ['startedAt', 'at', 'timestamp', 'time', 'finishedAt', 'date']);
  const what = firstText(item, ['scheduleName', 'name', 'title', 'operation', 'action', 'task'])
    || (item.scheduleId !== undefined ? `schedule #${item.scheduleId}` : `run #${index + 1}`);
  let outcome = firstText(item, ['status', 'outcome', 'result']);
  if (!outcome && typeof item.ok === 'boolean') outcome = item.ok ? 'ok' : 'failed';
  const details = [];
  if (typeof item.copied === 'number') details.push(`${item.copied} copied`);
  if (typeof item.moved === 'number') details.push(`${item.moved} moved`);
  if (typeof item.deleted === 'number') details.push(`${item.deleted} deleted`);
  if (typeof item.files === 'number') details.push(`${item.files} file${item.files === 1 ? '' : 's'}`);
  else if (typeof item.processed === 'number') details.push(`${item.processed} processed`);
  const err = firstText(item, ['error', 'message']);
  if (err && err !== outcome) details.push(err);
  let line = `  - ${when ? `${when} - ` : ''}${what}`;
  if (outcome) line += `: ${outcome}`;
  if (details.length) line += ` (${details.join(', ')})`;
  return line;
}

function summarizeListVerb(verb, data) {
  const norm = String(verb ?? '').trim().toLowerCase();
  let kind = '';
  let items = null;
  if (norm === 'schedule list' || Array.isArray(data.schedules)) {
    kind = 'schedule';
    items = data.schedules ?? data.tasks ?? data.items ?? data.list;
  } else if (norm === 'share list' || Array.isArray(data.shares)) {
    kind = 'share';
    items = data.shares ?? data.items ?? data.list;
  } else if (norm === 'broadcast list' || Array.isArray(data.broadcasts)) {
    kind = 'broadcast';
    items = data.broadcasts ?? data.channels ?? data.items ?? data.list;
  } else if (norm === 'schedule history' || Array.isArray(data.history) || Array.isArray(data.runs)) {
    kind = 'history';
    items = data.history ?? data.runs ?? data.entries ?? data.items ?? data.list;
  }
  if (!Array.isArray(items)) return null;

  const plural = kind === 'history'
    ? (items.length === 1 ? '1 history entry' : `${items.length} history entries`)
    : `${items.length} ${kind}${items.length === 1 ? '' : 's'}`;
  const lines = [items.length === 0 ? `no ${kind === 'history' ? 'history entries' : `${kind}s`}` : `${plural}:`];
  const formatter = kind === 'schedule'
    ? formatScheduleItem
    : (kind === 'share' ? formatShareItem : (kind === 'broadcast' ? formatBroadcastItem : formatHistoryItem));
  for (let i = 0; i < items.length; i += 1) {
    lines.push(formatter(items[i], i));
  }
  if (typeof data.savedTo === 'string' && data.savedTo) {
    const size = Number.isFinite(data.bytes) ? `${data.bytes} bytes ` : '';
    lines.push(`  (full output: ${size}saved to ${data.savedTo})`);
  }
  return lines.join('\n');
}

function summarizeData(verb, data) {
  if (!data || typeof data !== 'object') return '';
  const listSummary = summarizeListVerb(verb, data);
  if (listSummary !== null) return listSummary;
  if (typeof data.savedTo === 'string' && data.savedTo) {
    const size = Number.isFinite(data.bytes) ? `${data.bytes} bytes ` : '';
    return `${size}saved to ${data.savedTo}`;
  }
  if (typeof data.path === 'string' && data.path) {
    return `saved on device: ${data.path}`;
  }
  if (verb === 'device status') {
    const parts = [];
    const bat = data.batteryPercent ?? data.battery ?? data.batteryLevel;
    if (typeof bat === 'number') {
      const charge = data.charging === true ? ' (charging)' : (data.charging === false ? ' (on battery)' : '');
      parts.push(`battery ${bat}%${charge}`);
    } else if (bat && typeof bat === 'object' && typeof bat.percent === 'number') {
      const charge = bat.charging === true ? ' (charging)' : '';
      parts.push(`battery ${bat.percent}%${charge}`);
    }
    if (typeof data.screenOn === 'boolean') parts.push(`screen ${data.screenOn ? 'on' : 'off'}`);
    else if (typeof data.screen === 'string' && data.screen) parts.push(`screen ${data.screen}`);
    if (typeof data.uptimeSeconds === 'number') parts.push(`uptime ${formatDuration(data.uptimeSeconds)}`);
    else if (typeof data.uptime === 'string' && data.uptime) parts.push(`uptime ${data.uptime}`);
    if (typeof data.keepAwake === 'boolean' && data.keepAwake) parts.push('keep-awake on');
    if (parts.length) return parts.join(', ');
  }
  if (verb === 'version') {
    const parts = [];
    if (data.product) parts.push(String(data.product));
    if (data.version) parts.push(`v${data.version}`);
    if (data.cliVersion) parts.push(`cli ${data.cliVersion}`);
    if (parts.length) return parts.join(' ');
  }
  if (verb === 'status') {
    const parts = [];
    if (typeof data.ready === 'boolean') parts.push(data.ready ? 'ready' : 'not ready');
    if (data.version) parts.push(`v${data.version}`);
    if (data.cliVersion) parts.push(`cli ${data.cliVersion}`);
    if (typeof data.pid === 'number') parts.push(`pid ${data.pid}`);
    if (parts.length) return parts.join(', ');
  }
  if (typeof data.output === 'string') {
    const exitPart = Number.isInteger(data.exit) ? `exit ${data.exit}: ` : '';
    const trimmed = collapseLine(data.output);
    return trimmed ? `${exitPart}${trimmed}` : `${exitPart}(no output)`;
  }
  const entries = Object.entries(data)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
  return collapseLine(entries.join(', '));
}

export function formatStatus(info) {
  if (info.enrolled) {
    return `Connected as "${info.deviceName}" (${info.login}@${info.host}, id=${info.deviceId})`;
  }
  if (info.revoked) {
    return `Disconnected (${info.reason}): ${info.message}`;
  }
  return info.message || 'Not connected. Run fms-agent enroll with a pairing code from Share Manager.';
}

export function formatEnroll(res) {
  if (res.ok) {
    return `Connected as "${res.deviceName}" (${res.login}@${res.host}, id=${res.deviceId})`;
  }
  return `Connect failed (${res.reason || 'failed'}): ${res.message || res.reason || 'unknown error'}`;
}

export function formatForget(res) {
  if (!res.ok) {
    return `Forget failed (${res.reason || 'failed'}): ${res.message || res.reason || 'unknown error'}`;
  }
  if (res.outcome === 'none') {
    return 'Not connected; nothing to forget.';
  }
  if (res.serverTold) {
    return `Disconnected (${res.deviceId}) and removed from the server.`;
  }
  return `Disconnected locally (${res.deviceId}). ${res.message || ''}`.trim();
}

export function formatDevices(res) {
  if (!res.ok) {
    return `Devices failed (${res.reason || 'failed'}): ${res.message || res.reason || 'unknown error'}`;
  }
  const lines = [];
  for (const t of res.targets ?? []) {
    const reach = t.reachable
      ? 'reachable'
      : (t.presence === 'online' ? (t.state || 'unavailable') : (t.lastSeen ? `offline (last seen ${t.lastSeen})` : 'offline'));
    const perm = t.permissions?.summary
      ? t.permissions.summary
      : (t.reachable ? 'ready' : 'unavailable');
    lines.push(`${t.deviceName} (${t.program || 'unknown'}) - ${reach} - ${perm}`);
  }
  for (const d of res.otherDevices ?? []) {
    const stateText = d.presence === 'online' ? 'online' : (d.lastSeen ? `offline (last seen ${d.lastSeen})` : 'offline');
    lines.push(`${d.deviceName} (${d.program || 'unknown'}) - ${stateText} - does not accept commands`);
  }
  if (lines.length === 0) {
    return 'No other devices found in this account.';
  }
  return lines.join('\n');
}

export function formatRemoteCommands(res) {
  if (!res.ok) {
    return `Commands failed (${res.reason || 'failed'}): ${res.message || res.reason || 'unknown error'}`;
  }
  const label = res.deviceName || res.deviceId;
  const cmds = Array.isArray(res.commands) ? res.commands : [];
  if (cmds.length === 0) {
    return `${label}: no remote commands available.`;
  }
  const lines = [`${label} (${cmds.length} remote command(s)):`];
  for (const c of cmds) {
    const access = c.remote?.access ? `, ${c.remote.access}` : '';
    const risk = c.risk || 'unknown';
    const summary = collapseLine(c.summary || '');
    lines.push(`  ${c.name} [${risk}${access}]${summary ? ` - ${summary}` : ''}`);
  }
  return lines.join('\n');
}

export function formatManifest(manifest) {
  const lines = [`${manifest.product} (${manifest.exe}) cliVersion=${manifest.cliVersion} (${manifest.commands.length} command(s)):`];
  for (const c of manifest.commands) {
    lines.push(`  ${c.name} [risk=${c.risk}, coldStart=${c.coldStart}] - ${collapseLine(c.summary)}`);
  }
  return lines.join('\n');
}

export function formatVersion(info) {
  return `${info.product} ${info.version} (cliVersion ${info.cliVersion})`;
}

export function formatRunResult(res) {
  const who = res.deviceName || res.deviceId || res.query || 'Agent';
  const verbPart = res.verb ? `${res.verb} -> ` : '';
  if (!res.ok) {
    const why = res.message || res.reason || res.status || 'failed';
    return collapseLine(`${who}: ${verbPart}refused (${res.reason || res.status || 'failed'}, exit ${res.exit}) - ${why}`);
  }
  const detail = summarizeData(res.verb, res.data);
  const trunc = res.truncated ? ' [truncated]' : '';
  if (detail) {
    if (detail.includes('\n')) {
      const [firstLine, ...restLines] = detail.split('\n');
      return `${collapseLine(`${who}: ${verbPart}ok - ${firstLine}${trunc}`)}\n${restLines.join('\n')}`;
    }
    return collapseLine(`${who}: ${verbPart}ok - ${detail}${trunc}`);
  }
  return collapseLine(`${who}: ${verbPart}${res.status || 'ok'} (exit ${res.exit})${trunc}`);
}

export function formatRunAll(res) {
  if (!res.ok && !Array.isArray(res.results)) {
    return collapseLine(`Refused (${res.reason || 'failed'}, exit ${res.exit}): ${res.message || res.reason || 'failed'}`);
  }
  const results = Array.isArray(res.results) ? res.results : [];
  if (results.length === 0) {
    return res.message || 'No devices accepting commands found in this account.';
  }
  return results.map((item) => formatRunResult(item)).join('\n');
}
