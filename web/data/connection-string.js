// The connection string `FMSEXCH1` of DEVICE-EXCHANGE 5.5 with the invitation key `i` (item AR), the
// reading rules of items BN and BO, and its file form `.fmsexch`. The reasons are the vocabulary of the
// conformance files (`vectors/connection-string-v1.json`, `vectors/fmsw-224/connection-string-v1.json`).
// Reading never connects and never logs the text: an invitation string is a secret.
//
// readConnectionString(text) and readConnectionFile(bytes) return
//   { ok: true, fields: { x, host, port, fp?, n?, u?, i? }, canonical }
//   { ok: false, reason, looks? }

export const maxText = 512;
export const maxFile = 4096;
export const maxName = 64;
const prefix = 'FMSEXCH1:';
const knownKeys = Object.freeze(['x', 'fp', 'n', 'u', 'i']);
const base64Standard = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const base64Url = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const utf8Encoder = new TextEncoder();
const bidiControls = /[؜‎‏‪-‮⁦-⁩]/u;
const controlCharacter = /[\u0000-\u001F\u007F-\u009F]/u;

function refused(reason, looks) {
  return looks ? { ok: false, reason, looks } : { ok: false, reason };
}

class Refusal extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function trimAround(text) {
  return text.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
}

// What a text that is not a connection string resembles (item BO), where it is known.
function looksLike(text) {
  if (/^FMSSFTP[0-9]+:/.test(text)) return 'share-code';
  if (/^https?:\/\//i.test(text)) return 'url';
  return undefined;
}

// Form decoding of 5.5: `%` with two hex digits of either case, `+` a space, the bytes then UTF-8.
function decodeValue(raw) {
  const bytes = [];
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (char === '%') {
      const pair = raw.slice(index + 1, index + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(pair)) throw new Refusal('bad-escape');
      bytes.push(parseInt(pair, 16));
      index += 2;
    } else if (char === '+') {
      bytes.push(0x20);
    } else {
      bytes.push(char.charCodeAt(0));
    }
  }
  try {
    return utf8Decoder.decode(new Uint8Array(bytes));
  } catch {
    throw new Refusal('bad-utf8');
  }
}

// The WHATWG application/x-www-form-urlencoded byte serializer over UTF-8 (the canonical bytes of 5.5).
export function encodeValue(value) {
  let out = '';
  for (const byte of utf8Encoder.encode(value)) {
    const char = String.fromCharCode(byte);
    if (/[A-Za-z0-9*\-._]/.test(char)) out += char;
    else if (byte === 0x20) out += '+';
    else out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

function readPort(text) {
  if (!/^[0-9]{1,5}$/.test(text)) return null;
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : null;
}

function readIpv4(text) {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part) || Number(part) > 255) return null;
  }
  return text;
}

function readDnsName(text) {
  if (text.length === 0 || text.length > 253) return null;
  const labels = text.split('.');
  for (const label of labels) {
    if (!/^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label)) return null;
  }
  return text.toLowerCase();
}

// An IPv6 literal without a zone, returned in the form of RFC 5952 (lower case, no leading zeros, the
// first longest run of two or more zero groups as `::`).
function readIpv6(text) {
  if (!/^[0-9A-Fa-f:.]+$/.test(text)) return null;
  let head = text;
  let tail = [];
  const lastColon = text.lastIndexOf(':');
  if (text.includes('.')) {
    const v4 = readIpv4(text.slice(lastColon + 1));
    if (!v4) return null;
    const octets = v4.split('.').map(Number);
    tail = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    head = text.slice(0, lastColon + 1);
    if (!head.endsWith('::')) head = head.slice(0, -1);
  }
  const halves = head.split('::');
  if (halves.length > 2) return null;
  const parse = (part) => (part === '' ? [] : part.split(':'));
  const left = parse(halves[0]);
  const right = halves.length === 2 ? parse(halves[1]) : [];
  for (const group of [...left, ...right]) {
    if (!/^[0-9A-Fa-f]{1,4}$/.test(group)) return null;
  }
  const given = left.length + right.length + tail.length;
  let groups;
  if (halves.length === 2) {
    if (given > 7) return null;
    groups = [...left, ...new Array(8 - given).fill('0'), ...right].map((group) => parseInt(group, 16));
  } else {
    if (given !== 8) return null;
    groups = left.map((group) => parseInt(group, 16));
  }
  groups = [...groups, ...tail];
  if (groups.length !== 8) return null;
  let bestStart = -1;
  let bestLength = 0;
  for (let start = 0; start < 8; start += 1) {
    let length = 0;
    while (start + length < 8 && groups[start + length] === 0) length += 1;
    if (length >= 2 && length > bestLength) {
      bestStart = start;
      bestLength = length;
    }
  }
  const hex = groups.map((group) => group.toString(16));
  if (bestStart < 0) return hex.join(':');
  return `${hex.slice(0, bestStart).join(':')}::${hex.slice(bestStart + bestLength).join(':')}`;
}

function readX(value) {
  let host;
  let portText;
  let canonicalHost;
  if (value.startsWith('[')) {
    const close = value.indexOf(']');
    if (close < 0 || value[close + 1] !== ':') throw new Refusal('bad-x');
    const literal = value.slice(1, close);
    if (literal.includes('%') || readIpv4(literal)) throw new Refusal('bad-x');
    host = readIpv6(literal);
    if (!host) throw new Refusal('bad-x');
    canonicalHost = `[${host}]`;
    portText = value.slice(close + 2);
  } else {
    const colon = value.lastIndexOf(':');
    if (colon <= 0) throw new Refusal('bad-x');
    const name = value.slice(0, colon);
    portText = value.slice(colon + 1);
    host = /^[0-9.]+$/.test(name) ? readIpv4(name) : readDnsName(name);
    if (!host) throw new Refusal('bad-x');
    canonicalHost = host;
  }
  const port = readPort(portText);
  if (port === null) throw new Refusal('bad-x');
  return { x: `${canonicalHost}:${port}`, host, port };
}

function base64Tail(text, alphabet, strayBits) {
  const last = alphabet.indexOf(text[text.length - 1]);
  return last >= 0 && (last & ((1 << strayBits) - 1)) === 0;
}

function readFp(value) {
  const match = /^SHA256:([A-Za-z0-9+/]{43})$/.exec(value);
  if (!match || !base64Tail(match[1], base64Standard, 2)) throw new Refusal('bad-fp');
  return value;
}

function readName(value) {
  const scalars = [...value];
  if (scalars.length === 0 || scalars.length > maxName || controlCharacter.test(value) || bidiControls.test(value)) {
    throw new Refusal('bad-n');
  }
  return value;
}

function readLogin(value) {
  const login = value.toLowerCase();
  if (!/^[a-z0-9._-]{3,64}$/.test(login) || value.length !== login.length) throw new Refusal('bad-u');
  return login;
}

function readInvitation(value) {
  if (!/^[A-Za-z0-9_-]{22}$/.test(value) || !base64Tail(value, base64Url, 4)) throw new Refusal('bad-i');
  return value;
}

const readers = Object.freeze({ fp: readFp, n: readName, u: readLogin, i: readInvitation });

export function writeConnectionString(fields) {
  const parts = [`x=${encodeValue(fields.x)}`];
  for (const key of ['fp', 'n', 'u', 'i']) {
    if (fields[key] !== undefined) parts.push(`${key}=${encodeValue(fields[key])}`);
  }
  return prefix + parts.join('&');
}

export function readConnectionString(input) {
  if (typeof input !== 'string') return refused('not-a-string');
  const text = trimAround(input.startsWith('﻿') ? input.slice(1) : input);
  if (text === '') return refused('not-a-string');
  const major = /^FMSEXCH([0-9]+):/.exec(text);
  if (!text.startsWith(prefix)) {
    if (major && Number(major[1]) > 1) return refused('newer-major');
    return refused('not-a-string', looksLike(text));
  }
  if (text.length > maxText) return refused('too-long');
  if (/[ \t\r\n\v\f]/.test(text)) return refused('whitespace');
  if (/[^\x21-\x7E]/.test(text)) return refused('not-ascii');
  const body = text.slice(prefix.length);
  const seen = new Map();
  try {
    for (const field of body === '' ? [] : body.split('&')) {
      const equals = field.indexOf('=');
      if (field === '' || equals <= 0) throw new Refusal('malformed-field');
      const key = field.slice(0, equals);
      if (!knownKeys.includes(key)) continue;
      if (seen.has(key)) throw new Refusal('repeated-key');
      seen.set(key, field.slice(equals + 1));
    }
    if (!seen.has('x')) throw new Refusal('missing-x');
    const decoded = new Map([...seen].map(([key, raw]) => [key, decodeValue(raw)]));
    const fields = readX(decoded.get('x'));
    for (const key of ['fp', 'n', 'u', 'i']) {
      if (decoded.has(key)) fields[key] = readers[key](decoded.get(key));
    }
    return { ok: true, fields, canonical: writeConnectionString(fields) };
  } catch (error) {
    if (error instanceof Refusal) return refused(error.reason);
    throw error;
  }
}

// A `.fmsexch` file: UTF-8, at most 4096 bytes, one non-empty line; one leading byte-order mark and the
// line breaks around the line are tolerated. A reader stops after 4097 bytes.
export function readConnectionFile(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (data.length > maxFile) return refused('file-too-long');
  if (data.length === 0) return refused('not-a-string');
  let text;
  try {
    text = utf8Decoder.decode(data);
  } catch {
    return refused('bad-utf8');
  }
  if (text.startsWith('﻿')) text = text.slice(1);
  const lines = text.split(/\r\n|\n|\r/).filter((line) => trimAround(line) !== '');
  if (lines.length > 1) return refused('file-lines');
  if (lines.length === 0) return refused('not-a-string');
  return readConnectionString(lines[0]);
}

// The `fp` of a string in the form a person compares with the browser's certificate viewer: 32
// colon-separated upper-case byte pairs (WEB-BINDING certificate-trust 3). A hint, never a gate.
export function fingerprintHex(fp) {
  const match = /^SHA256:([A-Za-z0-9+/]{43})$/.exec(fp ?? '');
  if (!match) return null;
  let bits = 0;
  let value = 0;
  const pairs = [];
  for (const char of match[1]) {
    value = (value << 6) | base64Standard.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      pairs.push(((value >> bits) & 0xff).toString(16).toUpperCase().padStart(2, '0'));
    }
  }
  return pairs.join(':');
}

// The link form of WEB-BINDING page-served-by-the-server 4: `https://<x>/#<connection string>`.
// Returns the string carried by a fragment, or null for any other fragment.
export function connectionStringFromFragment(hash) {
  if (typeof hash !== 'string' || !hash.startsWith('#FMSEXCH')) return null;
  return hash.slice(1);
}

export function linkFor(text, x) {
  return `https://${x}/#${text}`;
}

// The page's own server in the form of `x`, for the rule that a string is used only on the server whose
// page is open (WEB-BINDING page-served-by-the-server 4).
export function originX(place) {
  const port = place.port || (place.protocol === 'http:' ? '80' : '443');
  const host = place.hostname.startsWith('[') ? place.hostname : place.hostname.toLowerCase();
  return `${host}:${Number(port)}`;
}

function isLoopbackOrUnspecified(host) {
  const value = String(host ?? '').toLowerCase();
  if (!value) return true;
  if (value === 'localhost' || value.endsWith('.localhost')) return true;
  if (value === '0.0.0.0' || /^127\./.test(value)) return true;
  if (value === '::' || value === '::1' || value === '::ffff:0:0' || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(value)) return true;
  return false;
}

// DEVICE-EXCHANGE 5.5 and item AE (client hand-on): builds a secret-free FMSEXCH1 string from
// `welcome.publicEndpoint` alone, refusing empty, malformed, loopback or unspecified endpoints.
// Never writes `i` (item AR), `u` (item AE default), or `fp` (WEB-BINDING certificate-trust 1:
// a browser holds no item D pin).
export function serverHandOnString(publicEndpoint) {
  const raw = typeof publicEndpoint === 'string' ? trimAround(publicEndpoint) : '';
  if (!raw) return refused('no-public-endpoint');
  const parsed = readConnectionString(`${prefix}x=${encodeValue(raw)}`);
  if (!parsed.ok || isLoopbackOrUnspecified(parsed.fields.host)) return refused('no-public-endpoint');
  if (parsed.canonical.length > maxText) return refused('too-long');
  return Object.freeze({
    ok: true,
    x: parsed.fields.x,
    text: parsed.canonical,
    link: linkFor(parsed.canonical, parsed.fields.x),
  });
}
