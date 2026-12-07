import { loadFdSecPrimitives } from './fdsec-crypto-loader.js';

// FDSEC-FORMAT 1.6 (suite 1, format version 1) and FDSEC-BEHAVIOUR 1.11 outcome classes.
// Pure byte codec: zero DOM access, zero logging of credentials or sealed true names.

export const FdSecOutcome = Object.freeze({
  OK: 'ok',
  WRONG_CREDENTIAL_OR_TAMPER: 'wrong-credential-or-tamper',
  DAMAGED: 'damaged',
  UNSUPPORTED: 'unsupported',
  LIMIT_EXCEEDED: 'limit-exceeded',
  CANCELLED: 'cancelled',
});

export const FDSEC_DEFAULTS = Object.freeze({
  version: 1,
  suite: 1,
  flags: 0x0001,
  chunkSize: 1048576,
  clusterAlignment: 4096,
});

export const MAX_BROWSER_CONTAINER_BYTES = 128 * 1024 * 1024;
export const MIN_CONTAINER_BYTES = 5632;
const HEAD_BYTES = 668;
const HEADER_BYTES = 28;
const SALT_BYTES = 16;
const SLOT_COUNT = 8;
const SLOT_BYTES = 80;
const METADATA_PLAINTEXT_BYTES = 4096;
const METADATA_SEALED_BYTES = 4112;
const PRE_PAYLOAD_BASE_BYTES = HEAD_BYTES + METADATA_SEALED_BYTES; // 4780
const ALIGNMENT_MIN = 512;
const ALIGNMENT_MAX = 2097152;
const KDF_THRESHOLD = 64;
const ARGON2_MEMORY_KIB = 65536;
const ARGON2_TIME = 3;
const ARGON2_LANES = 4;
const MAX_SEALED_NAME_BYTES = 3000;
const MAX_I64 = 0x7fffffffffffffffn;
const FILETIME_UNIX_EPOCH_DIFF_100NS = 116444736000000000n;

const utf8Encoder = new TextEncoder();
const utf8DecoderFatal = new TextDecoder('utf-8', { fatal: true });
const ZERO_12 = new Uint8Array(12);
const RESERVED_DEVICE_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);
const BLOCKED_PREVIEW_EXTENSIONS = new Set([
  'exe', 'dll', 'bat', 'cmd', 'com', 'scr', 'msi', 'msp', 'vbs', 'vbe',
  'js', 'jse', 'mjs', 'cjs', 'wsf', 'wsh', 'ps1', 'psm1', 'psd1', 'sh',
  'bash', 'zsh', 'csh', 'ksh', 'hta', 'cpl', 'msc', 'jar', 'app', 'dmg',
  'pkg', 'deb', 'rpm', 'run', 'bin', 'lnk', 'pif', 'reg', 'inf', 'sys',
  'drv', 'ocx', 'apk', 'ipa', 'py', 'rb', 'pl', 'php', 'html', 'htm',
  'xhtml', 'xht', 'svg', 'svgz', 'mhtml', 'mht', 'swf', 'xml', 'xsl',
  'xslt', 'jsp', 'asp', 'aspx', 'wasm',
]);

function readU16LE(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readU32LE(bytes, offset) {
  return (
    bytes[offset]
    | (bytes[offset + 1] << 8)
    | (bytes[offset + 2] << 16)
    | (bytes[offset + 3] << 24)
  ) >>> 0;
}

function readU64LE(bytes, offset) {
  let value = 0n;
  for (let i = 7; i >= 0; i -= 1) {
    value = (value << 8n) | BigInt(bytes[offset + i]);
  }
  return value;
}

function writeU16LE(bytes, offset, value) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
}

function writeU32LE(bytes, offset, value) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
  bytes[offset + 3] = (value >>> 24) & 0xff;
}

function writeU64LE(bytes, offset, value) {
  let v = BigInt(value);
  for (let i = 0; i < 8; i += 1) {
    bytes[offset + i] = Number(v & 0xffn);
    v >>= 8n;
  }
}

function encodeU64LE(value) {
  const buf = new Uint8Array(8);
  writeU64LE(buf, 0, value);
  return buf;
}

function concatBytes(...parts) {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

function isPowerOfTwo(n) {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

function constantTimeEqual(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

function wipeBytes(...buffers) {
  for (const buf of buffers) {
    if (buf instanceof Uint8Array) buf.fill(0);
  }
}

function randomBytes(length) {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new TypeError('Expected Uint8Array or ArrayBuffer');
}

function toHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function msToFileTime(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return 0n;
  return BigInt(Math.trunc(ms)) * 10000n + FILETIME_UNIX_EPOCH_DIFF_100NS;
}

export function fileTimeToMs(ft) {
  if (typeof ft !== 'bigint' || ft <= FILETIME_UNIX_EPOCH_DIFF_100NS) return null;
  const ms = (ft - FILETIME_UNIX_EPOCH_DIFF_100NS) / 10000n;
  const num = Number(ms);
  return Number.isSafeInteger(num) ? num : null;
}

export function screenContainerLength(byteLength) {
  const len = Number(byteLength);
  if (!Number.isFinite(len) || len < MIN_CONTAINER_BYTES || len % ALIGNMENT_MIN !== 0) {
    return { ok: false, outcome: FdSecOutcome.DAMAGED };
  }
  return { ok: true };
}

export function validateSealedNameBytes(nameBytes) {
  if (!(nameBytes instanceof Uint8Array) || nameBytes.byteLength < 1 || nameBytes.byteLength > MAX_SEALED_NAME_BYTES) {
    return { ok: false };
  }
  let decoded;
  try {
    decoded = utf8DecoderFatal.decode(nameBytes);
  } catch {
    return { ok: false };
  }
  if (decoded.normalize('NFC') !== decoded) return { ok: false };
  return validatePortableNameString(decoded) ? { ok: true, name: decoded } : { ok: false };
}

function validatePortableNameString(name) {
  if (!name || name === '.' || name === '..') return false;
  if (name.endsWith('.') || name.endsWith(' ')) return false;
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code < 32 || code === 127) return false;
    const ch = name[i];
    if (ch === '/' || ch === '\\' || ch === ':' || ch === '*' || ch === '?') return false;
  }
  const dot = name.indexOf('.');
  const stem = (dot >= 0 ? name.slice(0, dot) : name).toUpperCase();
  if (RESERVED_DEVICE_NAMES.has(stem)) return false;
  return true;
}

export function validateSealedName(name) {
  if (typeof name !== 'string') return { ok: false };
  const normalized = name.normalize('NFC');
  const bytes = utf8Encoder.encode(normalized);
  if (bytes.byteLength < 1 || bytes.byteLength > MAX_SEALED_NAME_BYTES) return { ok: false };
  if (!validatePortableNameString(normalized)) return { ok: false };
  return { ok: true, name: normalized, bytes };
}

export function suggestedContainerName(originalName, { randomNameless = false } = {}) {
  if (randomNameless) {
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    const rnd = randomBytes(24);
    let out = '';
    for (let i = 0; i < 24; i += 1) out += alphabet[rnd[i] % alphabet.length];
    return out;
  }
  const raw = String(originalName || 'file').replace(/[/\\]/g, '_');
  const dot = raw.lastIndexOf('.');
  const stem = dot > 0 ? raw.slice(0, dot) : raw;
  return `${stem || 'file'}.fd-sec`;
}

export function isBlockedActiveOrExecutableName(name) {
  const clean = String(name || '').trim().toLowerCase().replace(/[. ]+$/u, '');
  const dot = clean.lastIndexOf('.');
  if (dot < 0) return false;
  return BLOCKED_PREVIEW_EXTENSIONS.has(clean.slice(dot + 1));
}

async function blake2bBinary(primitives, msg, bits = 256, key = undefined) {
  const hasher = await primitives.createBLAKE2b(bits, key);
  hasher.init();
  hasher.update(msg);
  return hasher.digest('binary');
}

export async function deriveKeys(credential, salt, primitivesArg = null) {
  const primitives = primitivesArg ?? await loadFdSecPrimitives();
  const normalized = String(credential ?? '').normalize('NFC');
  const credBytes = utf8Encoder.encode(normalized);
  const saltBytes = toBytes(salt);
  if (saltBytes.byteLength !== SALT_BYTES) throw new RangeError('Salt must be 16 bytes');
  let root;
  try {
    if (credBytes.byteLength < KDF_THRESHOLD) {
      root = await primitives.argon2id({
        password: credBytes,
        salt: saltBytes,
        parallelism: ARGON2_LANES,
        iterations: ARGON2_TIME,
        memorySize: ARGON2_MEMORY_KIB,
        hashLength: 32,
        outputType: 'binary',
      });
    } else {
      const full = await blake2bBinary(primitives, concatBytes(saltBytes, credBytes), 512);
      root = full.slice(0, 32);
    }
    const maskKey = await blake2bBinary(primitives, utf8Encoder.encode('FDSEC1/mask'), 256, root);
    const kek = await blake2bBinary(primitives, utf8Encoder.encode('FDSEC1/kek'), 256, root);
    return { root, maskKey, kek };
  } finally {
    wipeBytes(credBytes);
  }
}

async function deriveNonce(primitives, fileKey, contextBytes) {
  const msg = concatBytes(utf8Encoder.encode('FDSEC1/nonce/'), contextBytes);
  const full = await blake2bBinary(primitives, msg, 256, fileKey);
  return full.subarray(0, 24);
}

export async function openContainer(input, credential, {
  maxPlaintextBytes = MAX_BROWSER_CONTAINER_BYTES,
  signal = null,
} = {}) {
  const checkCancel = () => {
    if (signal?.aborted) return { outcome: FdSecOutcome.CANCELLED };
    return null;
  };
  const bytes = toBytes(input);
  if (bytes.byteLength < HEAD_BYTES) return { outcome: FdSecOutcome.DAMAGED };
  if (bytes.byteLength > MAX_BROWSER_CONTAINER_BYTES) return { outcome: FdSecOutcome.LIMIT_EXCEEDED };
  const screened = screenContainerLength(bytes.byteLength);
  if (!screened.ok) return { outcome: screened.outcome };
  if (checkCancel()) return { outcome: FdSecOutcome.CANCELLED };

  const primitives = await loadFdSecPrimitives();
  if (checkCancel()) return { outcome: FdSecOutcome.CANCELLED };

  const salt = bytes.subarray(0, SALT_BYTES);
  let root;
  let maskKey;
  let kek;
  let fileKey;
  let unmasked;
  let output;

  try {
    ({ root, maskKey, kek } = await deriveKeys(credential, salt, primitives));
    if (checkCancel()) return { outcome: FdSecOutcome.CANCELLED };

    unmasked = primitives.chacha20(maskKey, ZERO_12, bytes.subarray(SALT_BYTES, HEAD_BYTES), undefined, 0);
    const unmaskedHeader28 = new Uint8Array(HEADER_BYTES);
    unmaskedHeader28.set(salt, 0);
    unmaskedHeader28.set(unmasked.subarray(0, 12), SALT_BYTES);
    const headerDigest = await blake2bBinary(primitives, unmaskedHeader28, 256);

    // Authenticate slot 0 BEFORE interpreting any unmasked header or slot field (FDSEC-FORMAT §4, §11).
    const slot0Type = unmasked[12];
    const wrapNonce = unmasked.subarray(13, 37);
    const wrapped = unmasked.subarray(37, 85);
    const slot0Ad = concatBytes(utf8Encoder.encode('FDSEC1/slot0'), headerDigest);
    try {
      fileKey = primitives.xchacha20poly1305(kek, wrapNonce, slot0Ad).decrypt(wrapped);
    } catch {
      return { outcome: FdSecOutcome.WRONG_CREDENTIAL_OR_TAMPER };
    }

    const version = unmasked[0];
    const suite = unmasked[1];
    const flags = readU16LE(unmasked, 2);
    const chunkSize = readU32LE(unmasked, 4);
    const clusterAlignment = readU32LE(unmasked, 8);
    if (version !== 1 || suite !== 1 || flags !== 0x0001 || slot0Type !== 1) {
      return { outcome: FdSecOutcome.UNSUPPORTED };
    }
    for (let i = 85; i < 92; i += 1) {
      if (unmasked[i] !== 0) return { outcome: FdSecOutcome.DAMAGED };
    }
    for (let slot = 1; slot < SLOT_COUNT; slot += 1) {
      const off = 12 + slot * SLOT_BYTES;
      if (unmasked[off] !== 0) return { outcome: FdSecOutcome.UNSUPPORTED };
      for (let j = 1; j < SLOT_BYTES; j += 1) {
        if (unmasked[off + j] !== 0) return { outcome: FdSecOutcome.DAMAGED };
      }
    }
    if (!isPowerOfTwo(clusterAlignment) || clusterAlignment < ALIGNMENT_MIN || clusterAlignment > ALIGNMENT_MAX) {
      return { outcome: FdSecOutcome.DAMAGED };
    }
    if (chunkSize < clusterAlignment || chunkSize % clusterAlignment !== 0 || chunkSize <= 16) {
      return { outcome: FdSecOutcome.DAMAGED };
    }
    if (bytes.byteLength < PRE_PAYLOAD_BASE_BYTES) {
      return { outcome: FdSecOutcome.DAMAGED };
    }

    const metaNonce = await deriveNonce(primitives, fileKey, utf8Encoder.encode('meta'));
    const metaAd = concatBytes(utf8Encoder.encode('FDSEC1/meta'), headerDigest);
    let metadata;
    try {
      metadata = primitives.xchacha20poly1305(fileKey, metaNonce, metaAd)
        .decrypt(bytes.subarray(HEAD_BYTES, PRE_PAYLOAD_BASE_BYTES));
    } catch {
      return { outcome: FdSecOutcome.WRONG_CREDENTIAL_OR_TAMPER };
    }

    if (metadata.byteLength !== METADATA_PLAINTEXT_BYTES) return { outcome: FdSecOutcome.DAMAGED };
    const nameLen = readU16LE(metadata, 0);
    if (nameLen < 1 || nameLen > MAX_SEALED_NAME_BYTES || 2 + nameLen + 72 > METADATA_PLAINTEXT_BYTES) {
      return { outcome: FdSecOutcome.DAMAGED };
    }
    const nameCheck = validateSealedNameBytes(metadata.subarray(2, 2 + nameLen));
    if (!nameCheck.ok) return { outcome: FdSecOutcome.DAMAGED };

    const metaPos = 2 + nameLen;
    const realSize = readU64LE(metadata, metaPos);
    if (realSize > MAX_I64) return { outcome: FdSecOutcome.DAMAGED };
    const encodedAt = readU64LE(metadata, metaPos + 8);
    const createdAt = readU64LE(metadata, metaPos + 16);
    const accessedAt = readU64LE(metadata, metaPos + 24);
    const modifiedAt = readU64LE(metadata, metaPos + 32);
    const expectedDigest = metadata.subarray(metaPos + 40, metaPos + 72);

    const payloadCapacity = BigInt(chunkSize - 16);
    const chunkCount = realSize === 0n ? 1n : (realSize + payloadCapacity - 1n) / payloadCapacity;
    const lastPlainLen = realSize === 0n ? 0n : realSize - payloadCapacity * (chunkCount - 1n);
    const preLen = BigInt(Math.ceil(PRE_PAYLOAD_BASE_BYTES / clusterAlignment) * clusterAlignment);
    const minLen = preLen + (chunkCount - 1n) * BigInt(chunkSize) + lastPlainLen + 16n;
    if (minLen > MAX_I64) return { outcome: FdSecOutcome.DAMAGED };
    const fileLen = BigInt(bytes.byteLength);
    if (fileLen < minLen || fileLen >= minLen + BigInt(clusterAlignment) || bytes.byteLength % clusterAlignment !== 0) {
      return { outcome: FdSecOutcome.DAMAGED };
    }
    if (realSize > BigInt(maxPlaintextBytes)) {
      return { outcome: FdSecOutcome.LIMIT_EXCEEDED };
    }

    const totalOut = Number(realSize);
    output = new Uint8Array(totalOut);
    const digestHasher = await primitives.createBLAKE2b(256);
    digestHasher.init();
    const chunkAdPrefix = concatBytes(utf8Encoder.encode('FDSEC1/chunk'), headerDigest);
    const totalChunks = Number(chunkCount);
    let outPos = 0;

    for (let i = 0; i < totalChunks; i += 1) {
      if (checkCancel()) {
        wipeBytes(output);
        return { outcome: FdSecOutcome.CANCELLED };
      }
      const isLast = i === totalChunks - 1;
      const plainLen = isLast ? Number(lastPlainLen) : chunkSize - 16;
      const chunkStart = Number(preLen) + i * chunkSize;
      const chunkEnd = chunkStart + plainLen + 16;
      const nonceCtx = concatBytes(utf8Encoder.encode('chunk:'), encodeU64LE(i));
      const chunkNonce = await deriveNonce(primitives, fileKey, nonceCtx);
      const chunkAd = concatBytes(
        chunkAdPrefix,
        encodeU64LE(i),
        encodeU64LE(chunkCount),
        new Uint8Array([isLast ? 1 : 0]),
        encodeU64LE(plainLen),
      );
      let chunkPlain;
      try {
        chunkPlain = primitives.xchacha20poly1305(fileKey, chunkNonce, chunkAd)
          .decrypt(bytes.subarray(chunkStart, chunkEnd));
      } catch {
        wipeBytes(output);
        return { outcome: FdSecOutcome.WRONG_CREDENTIAL_OR_TAMPER, chunkIndex: i };
      }
      if (chunkPlain.byteLength !== plainLen) {
        wipeBytes(output);
        return { outcome: FdSecOutcome.DAMAGED };
      }
      output.set(chunkPlain, outPos);
      outPos += plainLen;
      digestHasher.update(chunkPlain);
      wipeBytes(chunkPlain);
    }

    const actualDigest = digestHasher.digest('binary');
    if (!constantTimeEqual(actualDigest, expectedDigest)) {
      wipeBytes(output);
      return { outcome: FdSecOutcome.DAMAGED };
    }

    return {
      outcome: FdSecOutcome.OK,
      version,
      suite,
      name: nameCheck.name,
      nameBytes: metadata.slice(2, 2 + nameLen),
      size: totalOut,
      bytes: output,
      digestHex: toHex(actualDigest),
      timestamps: {
        encodedAt: fileTimeToMs(encodedAt),
        createdAt: fileTimeToMs(createdAt),
        accessedAt: fileTimeToMs(accessedAt),
        modifiedAt: fileTimeToMs(modifiedAt),
      },
      obfuscationOnly: String(credential ?? '').length === 0,
    };
  } finally {
    wipeBytes(root, maskKey, kek, fileKey, unmasked);
  }
}

export async function packContainer({
  name,
  bytes: inputBytes,
  credential,
  lastModifiedMs = 0,
  createdAtMs = 0,
  accessedAtMs = 0,
  encodedAtMs = Date.now(),
  clusterAlignment = FDSEC_DEFAULTS.clusterAlignment,
  chunkSize = FDSEC_DEFAULTS.chunkSize,
  randomNameless = false,
  randomInputs = null,
  signal = null,
} = {}) {
  const checkCancel = () => signal?.aborted === true;
  if (checkCancel()) return { outcome: FdSecOutcome.CANCELLED };

  const plainBytes = toBytes(inputBytes ?? new Uint8Array(0));
  if (plainBytes.byteLength > MAX_BROWSER_CONTAINER_BYTES) {
    return { outcome: FdSecOutcome.LIMIT_EXCEEDED };
  }
  const nameCheck = validateSealedName(name);
  if (!nameCheck.ok) return { outcome: FdSecOutcome.DAMAGED };
  if (!isPowerOfTwo(clusterAlignment) || clusterAlignment < ALIGNMENT_MIN || clusterAlignment > ALIGNMENT_MAX) {
    return { outcome: FdSecOutcome.DAMAGED };
  }
  if (chunkSize < clusterAlignment || chunkSize % clusterAlignment !== 0 || chunkSize <= 16) {
    return { outcome: FdSecOutcome.DAMAGED };
  }

  const primitives = await loadFdSecPrimitives();
  if (checkCancel()) return { outcome: FdSecOutcome.CANCELLED };

  const salt = randomInputs?.salt ? toBytes(randomInputs.salt) : randomBytes(SALT_BYTES);
  const fileKey = randomInputs?.fileKey ? toBytes(randomInputs.fileKey) : randomBytes(32);
  const wrapNonce = randomInputs?.wrapNonce ? toBytes(randomInputs.wrapNonce) : randomBytes(24);
  const metaPadLen = METADATA_PLAINTEXT_BYTES - (2 + nameCheck.bytes.byteLength + 72);
  const metaPad = randomInputs?.metaPad ? toBytes(randomInputs.metaPad) : randomBytes(metaPadLen);
  const preLen = Math.ceil(PRE_PAYLOAD_BASE_BYTES / clusterAlignment) * clusterAlignment;
  const alignPadLen = preLen - PRE_PAYLOAD_BASE_BYTES;
  const alignPad = randomInputs?.alignPad ? toBytes(randomInputs.alignPad) : randomBytes(alignPadLen);

  const payloadCapacity = chunkSize - 16;
  const totalChunks = plainBytes.byteLength === 0 ? 1 : Math.ceil(plainBytes.byteLength / payloadCapacity);
  const lastPlainLen = plainBytes.byteLength === 0 ? 0 : plainBytes.byteLength - payloadCapacity * (totalChunks - 1);
  const minLen = preLen + (totalChunks - 1) * chunkSize + lastPlainLen + 16;
  const tailPadLen = (clusterAlignment - (minLen % clusterAlignment)) % clusterAlignment;
  const totalLen = minLen + tailPadLen;
  if (totalLen > MAX_BROWSER_CONTAINER_BYTES) {
    return { outcome: FdSecOutcome.LIMIT_EXCEEDED };
  }
  const tailPad = randomInputs?.tailPad ? toBytes(randomInputs.tailPad) : randomBytes(tailPadLen);

  let root;
  let maskKey;
  let kek;
  let container;

  try {
    const inputDigest = await blake2bBinary(primitives, plainBytes, 256);
    ({ root, maskKey, kek } = await deriveKeys(credential, salt, primitives));
    if (checkCancel()) return { outcome: FdSecOutcome.CANCELLED };

    const header28 = new Uint8Array(HEADER_BYTES);
    header28.set(salt, 0);
    header28[16] = FDSEC_DEFAULTS.version;
    header28[17] = FDSEC_DEFAULTS.suite;
    writeU16LE(header28, 18, FDSEC_DEFAULTS.flags);
    writeU32LE(header28, 20, chunkSize);
    writeU32LE(header28, 24, clusterAlignment);
    const headerDigest = await blake2bBinary(primitives, header28, 256);

    const slot0Ad = concatBytes(utf8Encoder.encode('FDSEC1/slot0'), headerDigest);
    const wrapped = primitives.xchacha20poly1305(kek, wrapNonce, slot0Ad).encrypt(fileKey);

    const unmasked652 = new Uint8Array(652);
    unmasked652.set(header28.subarray(16), 0);
    unmasked652[12] = 1; // slot 0 type = credential-wrapped file key
    unmasked652.set(wrapNonce, 13);
    unmasked652.set(wrapped, 37);

    const masked652 = primitives.chacha20(maskKey, ZERO_12, unmasked652, undefined, 0);

    const metaPlain = new Uint8Array(METADATA_PLAINTEXT_BYTES);
    writeU16LE(metaPlain, 0, nameCheck.bytes.byteLength);
    metaPlain.set(nameCheck.bytes, 2);
    let pos = 2 + nameCheck.bytes.byteLength;
    writeU64LE(metaPlain, pos, BigInt(plainBytes.byteLength));
    writeU64LE(metaPlain, pos + 8, msToFileTime(encodedAtMs));
    writeU64LE(metaPlain, pos + 16, msToFileTime(createdAtMs));
    writeU64LE(metaPlain, pos + 24, msToFileTime(accessedAtMs));
    writeU64LE(metaPlain, pos + 32, msToFileTime(lastModifiedMs));
    metaPlain.set(inputDigest, pos + 40);
    metaPlain.set(metaPad, pos + 72);

    const metaNonce = await deriveNonce(primitives, fileKey, utf8Encoder.encode('meta'));
    const metaAd = concatBytes(utf8Encoder.encode('FDSEC1/meta'), headerDigest);
    const sealedMeta = primitives.xchacha20poly1305(fileKey, metaNonce, metaAd).encrypt(metaPlain);

    container = new Uint8Array(totalLen);
    container.set(salt, 0);
    container.set(masked652, SALT_BYTES);
    container.set(sealedMeta, HEAD_BYTES);
    container.set(alignPad, PRE_PAYLOAD_BASE_BYTES);

    const chunkAdPrefix = concatBytes(utf8Encoder.encode('FDSEC1/chunk'), headerDigest);
    for (let i = 0; i < totalChunks; i += 1) {
      if (checkCancel()) {
        wipeBytes(container);
        return { outcome: FdSecOutcome.CANCELLED };
      }
      const isLast = i === totalChunks - 1;
      const start = i * payloadCapacity;
      const plainLen = isLast ? lastPlainLen : payloadCapacity;
      const slice = plainBytes.subarray(start, start + plainLen);
      const chunkNonce = await deriveNonce(primitives, fileKey, concatBytes(utf8Encoder.encode('chunk:'), encodeU64LE(i)));
      const chunkAd = concatBytes(
        chunkAdPrefix,
        encodeU64LE(i),
        encodeU64LE(totalChunks),
        new Uint8Array([isLast ? 1 : 0]),
        encodeU64LE(plainLen),
      );
      const sealedChunk = primitives.xchacha20poly1305(fileKey, chunkNonce, chunkAd).encrypt(slice);
      container.set(sealedChunk, preLen + i * chunkSize);
    }
    container.set(tailPad, minLen);

    // Pre-handoff verification (FDSEC-FORMAT §10 step 5, FDSEC-BEHAVIOUR §22.1): reopen and verify digest.
    const verified = await openContainer(container, credential, { maxPlaintextBytes: MAX_BROWSER_CONTAINER_BYTES, signal });
    if (verified.outcome !== FdSecOutcome.OK) {
      wipeBytes(container);
      return { outcome: verified.outcome };
    }
    const verifiedDigestHex = verified.digestHex;
    const inputDigestHex = toHex(inputDigest);
    const verifiedName = verified.name;
    const verifiedSize = verified.size;
    wipeBytes(verified.bytes);
    if (verifiedDigestHex !== inputDigestHex || verifiedName !== nameCheck.name || verifiedSize !== plainBytes.byteLength) {
      wipeBytes(container);
      return { outcome: FdSecOutcome.DAMAGED };
    }

    return {
      outcome: FdSecOutcome.OK,
      suggestedFilename: suggestedContainerName(nameCheck.name, { randomNameless }),
      sealedName: nameCheck.name,
      bytes: container,
      size: container.byteLength,
      inputSize: plainBytes.byteLength,
      inputDigestHex,
      containerDigestHex: toHex(await blake2bBinary(primitives, container, 256)),
      obfuscationOnly: String(credential ?? '').length === 0,
    };
  } finally {
    wipeBytes(root, maskKey, kek, fileKey);
  }
}
