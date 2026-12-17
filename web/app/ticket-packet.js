import { utf8 } from '../data/e2e/bytes.js';
import { sha256Hex } from '../data/e2e/sha256.js';

// Pure INBOX-PACKET (`TICKET` kind) codec for DEVICE-EXCHANGE 1.20/1.21/1.23/1.32
// (items FC-FD, GJ, GQ, HL). Builds manifests, validates limits/roles, parses
// `projects.json` and filing/refusal verdicts without network or DOM dependencies.

export const TICKET_SCHEMA_VERSION = 2;
export const TICKET_PAYLOAD_KIND = 'TICKET';
export const DEFAULT_TTL_SECONDS = 604800;
export const MAX_TICKET_PAYLOAD_BYTES = 209715200;
export const MAX_TICKET_FILES = 50;
export const DEFAULT_TICKET_BYTES = 220200960;
export const DEFAULT_TICKETS_PER_ACCOUNT = 64;
export const DEFAULT_TICKET_BYTES_PER_ACCOUNT = 1073741824;
export const TICKET_ROLES = Object.freeze(['text', 'voice', 'screenshot', 'log', 'other']);
export const PACKET_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const PROJECT_KEY_PATTERN = /^[a-z][a-z0-9-]*$/;

const roleSet = new Set(TICKET_ROLES);
const statusSet = new Set(['PENDING', 'CLAIMED', 'EXPIRED']);
const sha256Pattern = /^[0-9a-f]{64}$/;
const unsafeFileNameChars = /[<>:"|?*]/g;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function trimUtf8(text, limit) {
  let chars = Array.from(text);
  while (chars.length > 0 && utf8(chars.join('')).length > limit) {
    chars = chars.slice(0, -1);
  }
  return chars.join('');
}

export function validPacketId(value) {
  return typeof value === 'string' && PACKET_ID_PATTERN.test(value);
}

export function validProjectKey(value) {
  return typeof value === 'string' && PROJECT_KEY_PATTERN.test(value);
}

export function newPacketId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// Item GL: server and client logs identify a packet by the first 8 hex characters of SHA-256(packetId).
export function shortPacketHash(packetId) {
  return sha256Hex(utf8(String(packetId ?? ''))).slice(0, 8);
}

// Item FC: path-safe base name (no `/`, `\`, control chars, `.`, `..`, `manifest.json`, or Windows-unsafe chars),
// at most 255 UTF-8 bytes, unique across the packet's `files[]`.
export function sanitizeTicketFileName(rawName, usedNames = new Set()) {
  const base = String(rawName ?? '')
    .split(/[\\/]/)
    .pop()
    .replace(/\p{Cc}/gu, '_')
    .replace(unsafeFileNameChars, '_')
    .trim();
  let candidate = !base || base === '.' || base === '..' ? 'attachment' : base;
  if (candidate.toLowerCase() === 'manifest.json') {
    candidate = 'manifest-attachment.json';
  }
  candidate = trimUtf8(candidate, 255) || 'attachment';
  if (!usedNames.has(candidate)) {
    usedNames.add(candidate);
    return candidate;
  }
  const dot = candidate.lastIndexOf('.');
  const stem = dot > 0 ? candidate.slice(0, dot) : candidate;
  const ext = dot > 0 ? candidate.slice(dot) : '';
  let index = 2;
  for (;;) {
    const suffix = `-${index}`;
    const trimmedStem = trimUtf8(stem, Math.max(1, 255 - utf8(suffix).length - utf8(ext).length));
    const next = `${trimmedStem}${suffix}${ext}`;
    if (!usedNames.has(next)) {
      usedNames.add(next);
      return next;
    }
    index += 1;
  }
}

export function inferAttachmentRole({ name = '', mimeType = '' } = {}) {
  const mime = String(mimeType ?? '').toLowerCase();
  const lower = String(name ?? '').toLowerCase();
  if (mime.startsWith('audio/') || /\.(m4a|mp3|ogg|opus|wav|webm|aac|flac)$/.test(lower)) return 'voice';
  if (mime.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|avif)$/.test(lower)) return 'screenshot';
  if (lower.endsWith('.log') || (/log/.test(lower) && /\.(txt|md)$/.test(lower))) return 'log';
  return 'other';
}

// Item HL (DEVICE-EXCHANGE 1.32) + item FD (1.16): valid if words (inline `text` or `role: "text"`)
// OR audio attachment (`role: "voice"` or `audio/*` mimeType) is present.
export function hasWordsOrVoice({ text = null, files = [] } = {}) {
  if (typeof text === 'string' && text.trim().length > 0) return true;
  if (!Array.isArray(files)) return false;
  return files.some((entry) => entry?.role === 'text'
    || entry?.role === 'voice'
    || String(entry?.mimeType ?? '').toLowerCase().startsWith('audio/'));
}

export function buildTicketManifest({
  packetId,
  createdAtEpochMs,
  senderDeviceName,
  senderDeviceId = undefined,
  targetDeviceName = undefined,
  targetDeviceId = undefined,
  status = 'PENDING',
  ttlSeconds = DEFAULT_TTL_SECONDS,
  files = [],
  project = undefined,
  projects = undefined,
  text = undefined,
  auth = undefined,
}) {
  if (!validPacketId(packetId)) return { ok: false, error: 'PacketIdInvalid' };
  if (!Number.isSafeInteger(createdAtEpochMs)) return { ok: false, error: 'CreatedAtInvalid' };
  if (typeof senderDeviceName !== 'string' || !senderDeviceName.trim()) {
    return { ok: false, error: 'SenderDeviceNameInvalid' };
  }
  if (senderDeviceId !== undefined && senderDeviceId !== null && typeof senderDeviceId !== 'string') {
    return { ok: false, error: 'MemberInvalid' };
  }
  if (targetDeviceName !== undefined && targetDeviceName !== null && typeof targetDeviceName !== 'string') {
    return { ok: false, error: 'MemberInvalid' };
  }
  if (targetDeviceId !== undefined && targetDeviceId !== null && typeof targetDeviceId !== 'string') {
    return { ok: false, error: 'MemberInvalid' };
  }
  if (status !== undefined && status !== null && !statusSet.has(status)) {
    return { ok: false, error: 'StatusInvalid' };
  }
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0) {
    return { ok: false, error: 'TtlInvalid' };
  }
  if (!Array.isArray(files)) return { ok: false, error: 'FilesMemberMissing' };
  if (files.length > MAX_TICKET_FILES) return { ok: false, error: 'TooManyFiles' };

  const seenNames = new Set();
  const normalizedFiles = [];
  const fileNames = [];
  let totalSizeBytes = 0;

  for (const entry of files) {
    if (!isPlainObject(entry)) return { ok: false, error: 'FileEntryInvalid' };
    const name = entry.name;
    const size = entry.size;
    const sha256 = entry.sha256;
    const mimeType = typeof entry.mimeType === 'string' && entry.mimeType.trim()
      ? entry.mimeType.trim()
      : 'application/octet-stream';
    if (typeof name !== 'string' || !name || !Number.isSafeInteger(size) || size < 0
      || typeof sha256 !== 'string' || !sha256Pattern.test(sha256)) {
      return { ok: false, error: 'FileEntryInvalid' };
    }
    if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')
      || /\p{Cc}/u.test(name) || unsafeFileNameChars.test(name)
      || name.toLowerCase() === 'manifest.json') {
      unsafeFileNameChars.lastIndex = 0;
      return { ok: false, error: 'FileNameUnsafe' };
    }
    unsafeFileNameChars.lastIndex = 0;
    if (seenNames.has(name)) return { ok: false, error: 'FileEntryInvalid' };
    seenNames.add(name);
    if (entry.role !== undefined && entry.role !== null && !roleSet.has(entry.role)) {
      return { ok: false, error: 'RoleInvalid' };
    }
    const clean = { name, size, sha256, mimeType };
    if (entry.role !== undefined && entry.role !== null) clean.role = entry.role;
    normalizedFiles.push(clean);
    fileNames.push(name);
    totalSizeBytes += size;
  }

  if (totalSizeBytes > MAX_TICKET_PAYLOAD_BYTES) {
    return { ok: false, error: 'PacketTooLarge' };
  }

  if (project !== undefined && project !== null && !validProjectKey(project)) {
    return { ok: false, error: 'ProjectKeyInvalid' };
  }
  if (projects !== undefined && projects !== null) {
    if (!Array.isArray(projects) || projects.some((item) => !validProjectKey(item))) {
      return { ok: false, error: 'ProjectKeyInvalid' };
    }
  }
  if (text !== undefined && text !== null) {
    if (typeof text !== 'string' || !text.trim()) {
      return { ok: false, error: 'TextInvalid' };
    }
  }
  if (auth !== undefined && auth !== null && !isPlainObject(auth)) {
    return { ok: false, error: 'AuthInvalid' };
  }
  if (!hasWordsOrVoice({ text, files: normalizedFiles })) {
    return { ok: false, error: 'TextInvalid' };
  }

  // Exact member order of vectors/ticket-packet-v1/ticket-vector-s0045-a/manifest.json.
  const manifest = {
    schemaVersion: TICKET_SCHEMA_VERSION,
    payloadKind: TICKET_PAYLOAD_KIND,
    packetId,
    createdAtEpochMs,
    senderDeviceName: senderDeviceName.trim(),
  };
  if (senderDeviceId !== undefined) manifest.senderDeviceId = senderDeviceId;
  if (targetDeviceName !== undefined) manifest.targetDeviceName = targetDeviceName;
  if (targetDeviceId !== undefined) manifest.targetDeviceId = targetDeviceId;
  if (status !== undefined) manifest.status = status;
  manifest.fileNames = fileNames;
  manifest.totalSizeBytes = totalSizeBytes;
  manifest.ttlSeconds = ttlSeconds;
  manifest.files = normalizedFiles;
  if (project !== undefined && project !== null) manifest.project = project;
  if (projects !== undefined && projects !== null && projects.length > 0) manifest.projects = [...projects];
  if (text !== undefined && text !== null) manifest.text = text;
  if (auth !== undefined) manifest.auth = auth;

  const manifestBytes = utf8(`${JSON.stringify(manifest, null, 2)}\n`);
  const manifestSize = manifestBytes.length;
  const manifestSha256 = sha256Hex(manifestBytes);
  const boxPayload = {
    formatVersion: 1,
    packetId,
    createdAtEpochMs,
    ttlSeconds,
    files: normalizedFiles,
    manifestSize,
    manifestSha256,
  };

  return {
    ok: true,
    manifest,
    manifestBytes,
    manifestSize,
    manifestSha256,
    totalSizeBytes,
    boxPayload,
  };
}

// Parses item FD `projects.json` (accepting canonical `key` and illustrative `id` from tickets-v1.json).
export function parseTicketProjects(payload) {
  if (!isPlainObject(payload) || !Array.isArray(payload.projects)) return [];
  const seen = new Set();
  const out = [];
  for (const item of payload.projects) {
    if (!isPlainObject(item)) continue;
    const rawKey = typeof item.key === 'string' ? item.key : (typeof item.id === 'string' ? item.id : '');
    const key = rawKey.trim();
    if (!validProjectKey(key) || seen.has(key)) continue;
    seen.add(key);
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : key;
    out.push(Object.freeze({ key, name }));
  }
  return Object.freeze(out);
}

function resolveTicketRef(raw, projectNameByKey, knownKeysSorted) {
  const token = String(raw ?? '').trim();
  const colon = token.indexOf(':');
  if (colon > 0) {
    const projectKey = token.slice(0, colon);
    const ticketKey = token.slice(colon + 1) || token;
    return Object.freeze({
      raw: token,
      projectKey,
      projectName: projectNameByKey.get(projectKey) ?? projectKey,
      ticketKey,
    });
  }
  for (const key of knownKeysSorted) {
    if (token.startsWith(`${key}-`)) {
      return Object.freeze({
        raw: token,
        projectKey: key,
        projectName: projectNameByKey.get(key) ?? key,
        ticketKey: token,
      });
    }
  }
  return Object.freeze({
    raw: token,
    projectKey: '',
    projectName: '',
    ticketKey: token,
  });
}

// Parses item FD `result.json` or `reason.json` inside a `ticket-result:<packetId>` box.
export function parseTicketVerdict(payload, projects = []) {
  if (!isPlainObject(payload)) return Object.freeze({ kind: 'invalid' });
  const projectNameByKey = new Map((Array.isArray(projects) ? projects : []).map((p) => [p.key, p.name]));
  const knownKeysSorted = [...projectNameByKey.keys()].sort((a, b) => b.length - a.length);

  if (Array.isArray(payload.tickets)) {
    const tickets = payload.tickets
      .filter((item) => typeof item === 'string' && item.trim())
      .map((item) => item.trim());
    const resolvedTickets = tickets.map((item) => resolveTicketRef(item, projectNameByKey, knownKeysSorted));
    return Object.freeze({
      kind: 'filed',
      packetId: typeof payload.packetId === 'string' ? payload.packetId : '',
      tickets: Object.freeze(tickets),
      resolvedTickets: Object.freeze(resolvedTickets),
      verdict: typeof payload.verdict === 'string' ? payload.verdict : '',
      at: typeof payload.at === 'string' ? payload.at : '',
    });
  }

  if (typeof payload.error === 'string' && payload.error.trim()) {
    return Object.freeze({
      kind: 'refused',
      error: payload.error.trim(),
      detail: typeof payload.detail === 'string' ? payload.detail : '',
    });
  }

  return Object.freeze({ kind: 'invalid' });
}
