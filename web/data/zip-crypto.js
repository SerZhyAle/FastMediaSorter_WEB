import { inflateRawBytes, parseZipEocd } from './archive-reader.js';
import { log } from './log.js';
import { crc32 } from './zip-store.js';

// Named ZIP archive creation (Store + Deflate via CompressionStream) and password-protected
// ZIP extraction supporting traditional PKWARE ZipCrypto and WinZip AES-128/192/256 (AE-1/AE-2)
// with pure-JS forward AES block cipher and WebCrypto PBKDF2/HMAC-SHA1 (matrix row 66, F066).

const tailWindowBytes = 66 * 1024;
const maxEntryBytes = 256 * 1024 * 1024;
const maxArchiveEntries = 20000;
const maxBombRatio = 200;
const minBombCheckBytes = 10 * 1024 * 1024;

// --- Pure-JS forward AES-128/192/256 block cipher (FIPS 197) for WinZip little-endian CTR ---
const sbox = new Uint8Array([
  0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
  0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
  0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
  0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
  0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
  0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
  0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
  0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
  0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
  0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
  0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
  0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
  0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
  0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
  0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
  0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16,
]);

const rcon = [0x00, 0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];

function expandAesKey(keyBytes) {
  const nk = keyBytes.length / 4;
  const nr = nk + 6;
  const w = new Uint32Array(4 * (nr + 1));
  for (let i = 0; i < nk; i += 1) {
    w[i] = ((keyBytes[4 * i] << 24) | (keyBytes[4 * i + 1] << 16) | (keyBytes[4 * i + 2] << 8) | keyBytes[4 * i + 3]) >>> 0;
  }
  for (let i = nk; i < w.length; i += 1) {
    let temp = w[i - 1];
    if (i % nk === 0) {
      temp = (((sbox[(temp >>> 16) & 0xff] << 24)
        | (sbox[(temp >>> 8) & 0xff] << 16)
        | (sbox[temp & 0xff] << 8)
        | sbox[(temp >>> 24) & 0xff]) >>> 0) ^ (rcon[i / nk] << 24);
    } else if (nk > 6 && i % nk === 4) {
      temp = ((sbox[(temp >>> 24) & 0xff] << 24)
        | (sbox[(temp >>> 16) & 0xff] << 16)
        | (sbox[(temp >>> 8) & 0xff] << 8)
        | sbox[temp & 0xff]) >>> 0;
    }
    w[i] = (w[i - nk] ^ temp) >>> 0;
  }
  return { w, nr };
}

function xtime(x) {
  return ((x << 1) ^ (x & 0x80 ? 0x1b : 0)) & 0xff;
}

export function aesEncryptBlock(block, keyBytes) {
  const { w, nr } = expandAesKey(keyBytes);
  const s = new Uint8Array(block);
  for (let c = 0; c < 4; c += 1) {
    const rk = w[c];
    s[4 * c] ^= (rk >>> 24) & 0xff;
    s[4 * c + 1] ^= (rk >>> 16) & 0xff;
    s[4 * c + 2] ^= (rk >>> 8) & 0xff;
    s[4 * c + 3] ^= rk & 0xff;
  }
  const t = new Uint8Array(16);
  for (let round = 1; round <= nr; round += 1) {
    for (let i = 0; i < 16; i += 1) t[i] = sbox[s[i]];
    // ShiftRows (column-major storage: row r, col c -> index 4*c + r)
    s[0] = t[0]; s[4] = t[4]; s[8] = t[8]; s[12] = t[12];
    s[1] = t[5]; s[5] = t[9]; s[9] = t[13]; s[13] = t[1];
    s[2] = t[10]; s[6] = t[14]; s[10] = t[2]; s[14] = t[6];
    s[3] = t[15]; s[7] = t[3]; s[11] = t[7]; s[15] = t[11];
    if (round < nr) {
      for (let c = 0; c < 4; c += 1) {
        const i = 4 * c;
        const a0 = s[i];
        const a1 = s[i + 1];
        const a2 = s[i + 2];
        const a3 = s[i + 3];
        const x = a0 ^ a1 ^ a2 ^ a3;
        s[i] = a0 ^ x ^ xtime(a0 ^ a1);
        s[i + 1] = a1 ^ x ^ xtime(a1 ^ a2);
        s[i + 2] = a2 ^ x ^ xtime(a2 ^ a3);
        s[i + 3] = a3 ^ x ^ xtime(a3 ^ a0);
      }
    }
    const base = 4 * round;
    for (let c = 0; c < 4; c += 1) {
      const rk = w[base + c];
      s[4 * c] ^= (rk >>> 24) & 0xff;
      s[4 * c + 1] ^= (rk >>> 16) & 0xff;
      s[4 * c + 2] ^= (rk >>> 8) & 0xff;
      s[4 * c + 3] ^= rk & 0xff;
    }
  }
  return s;
}

// --- CRC-32 helpers ---
const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let v = n;
    for (let b = 0; b < 8; b += 1) v = v & 1 ? 0xedb88320 ^ (v >>> 1) : v >>> 1;
    table[n] = v >>> 0;
  }
  return table;
})();

function crc32Byte(crc, byte) {
  return (crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)) >>> 0;
}

// --- Traditional PKWARE ZipCrypto ---
function initZipCryptoKeys(passwordBytes) {
  const keys = new Uint32Array([0x12345678, 0x23456789, 0x34567890]);
  const update = (byte) => {
    keys[0] = crc32Byte(keys[0], byte);
    keys[1] = (Math.imul(((keys[1] + (keys[0] & 0xff)) >>> 0), 134775813) + 1) >>> 0;
    keys[2] = crc32Byte(keys[2], (keys[1] >>> 24) & 0xff);
  };
  const streamByte = () => {
    const temp = (keys[2] | 2) >>> 0;
    return ((Math.imul(temp, temp ^ 1) >>> 8) & 0xff);
  };
  for (const b of passwordBytes) update(b);
  return { update, streamByte };
}

export function encryptZipCrypto(plainBytes, passwordBytes, checkByte, salt = null) {
  const state = initZipCryptoKeys(passwordBytes);
  const header = new Uint8Array(12);
  if (salt && salt.length >= 11) {
    header.set(salt.subarray(0, 11), 0);
  } else if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(header.subarray(0, 11));
  } else {
    for (let i = 0; i < 11; i += 1) header[i] = (i * 37 + 19) & 0xff;
  }
  header[11] = checkByte & 0xff;
  const out = new Uint8Array(12 + plainBytes.length);
  for (let i = 0; i < 12; i += 1) {
    const p = header[i];
    out[i] = p ^ state.streamByte();
    state.update(p);
  }
  for (let i = 0; i < plainBytes.length; i += 1) {
    const p = plainBytes[i];
    out[12 + i] = p ^ state.streamByte();
    state.update(p);
  }
  return out;
}

export function decryptZipCrypto(cipherBytes, passwordBytes, expectedCheckByte, altCheckByte = null) {
  if (cipherBytes.length < 12) return null;
  const state = initZipCryptoKeys(passwordBytes);
  let lastDecrypted = 0;
  for (let i = 0; i < 12; i += 1) {
    lastDecrypted = cipherBytes[i] ^ state.streamByte();
    state.update(lastDecrypted);
  }
  if (lastDecrypted !== (expectedCheckByte & 0xff) && (altCheckByte === null || lastDecrypted !== (altCheckByte & 0xff))) {
    return null;
  }
  const out = new Uint8Array(cipherBytes.length - 12);
  for (let i = 12; i < cipherBytes.length; i += 1) {
    const p = cipherBytes[i] ^ state.streamByte();
    state.update(p);
    out[i - 12] = p;
  }
  return out;
}

// --- WinZip AES (AE-1 / AE-2) ---
function u16le(bytes, at) {
  return bytes[at] | (bytes[at + 1] << 8);
}

function u32le(bytes, at) {
  return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
}

export function parseAesExtraField(extraBytes) {
  if (!extraBytes || extraBytes.length < 11) return null;
  let pos = 0;
  while (pos + 4 <= extraBytes.length) {
    const id = u16le(extraBytes, pos);
    const size = u16le(extraBytes, pos + 2);
    if (pos + 4 + size > extraBytes.length) break;
    if (id === 0x9901 && size >= 7) {
      return {
        aeVersion: u16le(extraBytes, pos + 4),
        strength: extraBytes[pos + 8],
        innerMethod: u16le(extraBytes, pos + 9),
      };
    }
    pos += 4 + size;
  }
  return null;
}

const aesStrengthConfig = Object.freeze({
  1: { keyLen: 16, saltLen: 8 },
  2: { keyLen: 24, saltLen: 12 },
  3: { keyLen: 32, saltLen: 16 },
});

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function deriveWinZipAesKeys(passwordBytes, salt, keyLen) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('WebCrypto unavailable for WinZip AES');
  const baseKey = await subtle.importKey('raw', passwordBytes, 'PBKDF2', false, ['deriveBits']);
  const totalBits = (keyLen * 2 + 2) * 8;
  const derived = new Uint8Array(await subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 1000, hash: 'SHA-1' },
    baseKey,
    totalBits,
  ));
  return {
    encKey: derived.subarray(0, keyLen),
    authKey: derived.subarray(keyLen, keyLen * 2),
    verifier: derived.subarray(keyLen * 2, keyLen * 2 + 2),
  };
}

function winZipAesCtrTransform(bytes, encKey) {
  const out = new Uint8Array(bytes.length);
  const counter = new Uint8Array(16);
  for (let offset = 0; offset < bytes.length; offset += 16) {
    // WinZip AES uses a 128-bit little-endian counter starting at 1.
    for (let i = 0; i < 16; i += 1) {
      counter[i] = (counter[i] + 1) & 0xff;
      if (counter[i] !== 0) break;
    }
    const keystream = aesEncryptBlock(counter, encKey);
    const n = Math.min(16, bytes.length - offset);
    for (let i = 0; i < n; i += 1) out[offset + i] = bytes[offset + i] ^ keystream[i];
  }
  return out;
}

export async function decryptWinZipAes(payload, passwordBytes, strength) {
  const cfg = aesStrengthConfig[strength];
  if (!cfg) return { ok: false, reason: 'unsupported-encryption' };
  const headerLen = cfg.saltLen + 2;
  if (payload.length < headerLen + 10) return { ok: false, reason: 'broken' };
  const salt = payload.subarray(0, cfg.saltLen);
  const storedVerifier = payload.subarray(cfg.saltLen, headerLen);
  const ciphertext = payload.subarray(headerLen, payload.length - 10);
  const storedTag = payload.subarray(payload.length - 10);

  const { encKey, authKey, verifier } = await deriveWinZipAesKeys(passwordBytes, salt, cfg.keyLen);
  if (!constantTimeEqual(verifier, storedVerifier)) return { ok: false, reason: 'wrong-password' };

  const hmacKey = await globalThis.crypto.subtle.importKey(
    'raw',
    authKey,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  );
  const mac = new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', hmacKey, ciphertext));
  if (!constantTimeEqual(mac.subarray(0, 10), storedTag)) return { ok: false, reason: 'wrong-password' };

  return { ok: true, data: winZipAesCtrTransform(ciphertext, encKey) };
}

// --- Named ZIP creation (Store / Deflate via CompressionStream) ---
async function deflateRawBytes(rawBytes) {
  if (typeof CompressionStream !== 'function') return null;
  try {
    const stream = new Blob([rawBytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch (error) {
    log.info(`deflate compression fell back to store (${error && error.name})`);
    return null;
  }
}

function dosStamp(when) {
  const year = Math.max(1980, when.getFullYear());
  return {
    time: (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate(),
  };
}

export async function createCompressedZip(entries, { compress = true, onProgress = null, isCancelled = null, when = new Date() } = {}) {
  const encoder = new TextEncoder();
  const stamp = dosStamp(when);
  const prepared = [];
  for (let i = 0; i < entries.length; i += 1) {
    if (isCancelled?.()) return null;
    const item = entries[i];
    const raw = typeof item.data === 'string' ? encoder.encode(item.data) : new Uint8Array(item.data);
    const crc = crc32(raw);
    let method = 0;
    let payload = raw;
    if (compress && raw.byteLength > 0) {
      const deflated = await deflateRawBytes(raw);
      if (deflated && deflated.byteLength < raw.byteLength) {
        method = 8;
        payload = deflated;
      }
    }
    prepared.push({
      name: encoder.encode(item.name),
      rawLen: raw.byteLength,
      payload,
      crc,
      method,
    });
    onProgress?.({ done: i + 1, total: entries.length, bytes: raw.byteLength });
  }
  if (prepared.length > 0xffff) throw new RangeError('too many entries for a ZIP file');
  const localSize = prepared.reduce((sum, f) => sum + 30 + f.name.length + f.payload.length, 0);
  const centralSize = prepared.reduce((sum, f) => sum + 46 + f.name.length, 0);
  const total = localSize + centralSize + 22;
  if (total > 0xffffffff) throw new RangeError('archive too large for a ZIP file');

  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let at = 0;
  const offsets = [];
  for (const file of prepared) {
    offsets.push(at);
    view.setUint32(at, 0x04034b50, true);
    view.setUint16(at + 4, 20, true);
    view.setUint16(at + 6, 0x0800, true);
    view.setUint16(at + 8, file.method, true);
    view.setUint16(at + 10, stamp.time, true);
    view.setUint16(at + 12, stamp.date, true);
    view.setUint32(at + 14, file.crc, true);
    view.setUint32(at + 18, file.payload.length, true);
    view.setUint32(at + 22, file.rawLen, true);
    view.setUint16(at + 26, file.name.length, true);
    view.setUint16(at + 28, 0, true);
    out.set(file.name, at + 30);
    out.set(file.payload, at + 30 + file.name.length);
    at += 30 + file.name.length + file.payload.length;
  }
  const centralStart = at;
  prepared.forEach((file, index) => {
    view.setUint32(at, 0x02014b50, true);
    view.setUint16(at + 4, 20, true);
    view.setUint16(at + 6, 20, true);
    view.setUint16(at + 8, 0x0800, true);
    view.setUint16(at + 10, file.method, true);
    view.setUint16(at + 12, stamp.time, true);
    view.setUint16(at + 14, stamp.date, true);
    view.setUint32(at + 16, file.crc, true);
    view.setUint32(at + 20, file.payload.length, true);
    view.setUint32(at + 24, file.rawLen, true);
    view.setUint16(at + 28, file.name.length, true);
    view.setUint32(at + 42, offsets[index], true);
    out.set(file.name, at + 46);
    at += 46 + file.name.length;
  });
  view.setUint32(at, 0x06054b50, true);
  view.setUint16(at + 8, prepared.length, true);
  view.setUint16(at + 10, prepared.length, true);
  view.setUint32(at + 12, centralSize, true);
  view.setUint32(at + 16, centralStart, true);
  return out;
}

// --- Password-capable ZIP inspection & extraction ---
function safeSegments(rawName) {
  if (!rawName || rawName.includes('\0') || rawName.endsWith('/')) return null;
  if (rawName.startsWith('/') || rawName.startsWith('\\') || /^[A-Za-z]:/u.test(rawName)) return null;
  const parts = rawName.replace(/\\/gu, '/').split('/').filter((s) => s.length > 0 && s !== '.');
  if (parts.length === 0 || parts.some((s) => s === '..') || parts[0] === '__MACOSX') return null;
  return parts;
}

async function sliceBytes(fileOrBytes, start, end) {
  if (fileOrBytes instanceof Uint8Array) return fileOrBytes.subarray(start, end);
  return new Uint8Array(await fileOrBytes.slice(start, end).arrayBuffer());
}

export async function inspectZipEntries(fileOrBytes) {
  const size = fileOrBytes instanceof Uint8Array ? fileOrBytes.length : fileOrBytes.size;
  const tailStart = Math.max(0, size - tailWindowBytes);
  const tail = await sliceBytes(fileOrBytes, tailStart, size);
  const eocd = parseZipEocd(tail);
  if (!eocd || eocd.centralOffset + eocd.centralSize > size) return { ok: false, reason: 'broken', entries: [] };

  const cdBytes = await sliceBytes(fileOrBytes, eocd.centralOffset, eocd.centralOffset + eocd.centralSize);
  const entries = [];
  let encrypted = false;
  let unsupportedEncryption = false;
  let pos = 0;

  while (pos + 46 <= cdBytes.length) {
    if (u32le(cdBytes, pos) !== 0x02014b50) break;
    const flags = u16le(cdBytes, pos + 8);
    const method = u16le(cdBytes, pos + 10);
    const dosTime = u16le(cdBytes, pos + 12);
    const dosDate = u16le(cdBytes, pos + 14);
    const entryCrc = u32le(cdBytes, pos + 16);
    const compressedSize = u32le(cdBytes, pos + 20);
    const uncompressedSize = u32le(cdBytes, pos + 24);
    const nameLen = u16le(cdBytes, pos + 28);
    const extraLen = u16le(cdBytes, pos + 30);
    const commentLen = u16le(cdBytes, pos + 32);
    const localHeaderOffset = u32le(cdBytes, pos + 42);
    const nameStart = pos + 46;
    if (nameStart + nameLen + extraLen > cdBytes.length) break;

    const rawName = new TextDecoder('utf-8', { fatal: false }).decode(cdBytes.subarray(nameStart, nameStart + nameLen));
    const extra = cdBytes.subarray(nameStart + nameLen, nameStart + nameLen + extraLen);
    const segments = safeSegments(rawName);
    if (segments) {
      if (entries.length >= maxArchiveEntries) return { ok: false, reason: 'too-many-entries', entries: [] };
      const isEncrypted = (flags & 0x0001) !== 0;
      const aes = method === 99 ? parseAesExtraField(extra) : null;
      if (isEncrypted) {
        encrypted = true;
        if ((flags & 0x0040) !== 0) unsupportedEncryption = true;
        else if (method === 99 && (!aes || !aesStrengthConfig[aes.strength])) unsupportedEncryption = true;
      }
      entries.push({
        fullPath: segments.join('/'),
        segments,
        name: segments[segments.length - 1],
        flags,
        method,
        dosTime,
        dosDate,
        crc: entryCrc,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
        encrypted: isEncrypted,
        aes,
      });
    }
    pos = nameStart + nameLen + extraLen + commentLen;
  }
  if (entries.length === 0) return { ok: false, reason: 'empty', entries: [] };
  return { ok: true, encrypted, unsupportedEncryption, entries };
}

export async function extractZipWithPassword(fileOrBytes, { password = '', onProgress = null, isCancelled = null } = {}) {
  const inspected = await inspectZipEntries(fileOrBytes);
  if (!inspected.ok) return inspected;
  if (inspected.unsupportedEncryption) return { ok: false, reason: 'unsupported-encryption' };
  if (inspected.encrypted && !password) return { ok: false, reason: 'needs-password' };

  const passwordBytes = new TextEncoder().encode(password);
  const extracted = [];

  for (let i = 0; i < inspected.entries.length; i += 1) {
    if (isCancelled?.()) return { ok: false, reason: 'cancelled' };
    const meta = inspected.entries[i];
    if (meta.uncompressedSize > maxEntryBytes) return { ok: false, reason: 'limit-exceeded' };
    if (meta.uncompressedSize > minBombCheckBytes && meta.compressedSize > 0 && (meta.uncompressedSize / meta.compressedSize) > maxBombRatio) {
      return { ok: false, reason: 'limit-exceeded' };
    }
    const localHeader = await sliceBytes(fileOrBytes, meta.localHeaderOffset, meta.localHeaderOffset + 30);
    if (localHeader.length < 30 || u32le(localHeader, 0) !== 0x04034b50) {
      return { ok: false, reason: 'broken' };
    }
    const dataStart = meta.localHeaderOffset + 30 + u16le(localHeader, 26) + u16le(localHeader, 28);
    const payload = await sliceBytes(fileOrBytes, dataStart, dataStart + meta.compressedSize);

    let compressedBytes = payload;
    let innerMethod = meta.method;
    let verifyCrc = true;

    if (meta.encrypted) {
      if (meta.method === 99 && meta.aes) {
        const res = await decryptWinZipAes(payload, passwordBytes, meta.aes.strength);
        if (!res.ok) return res;
        compressedBytes = res.data;
        innerMethod = meta.aes.innerMethod;
        verifyCrc = meta.aes.aeVersion !== 2;
      } else {
        const checkByte = (meta.crc >>> 24) & 0xff;
        const altCheckByte = (meta.flags & 0x0008) !== 0 ? ((meta.dosTime >>> 8) & 0xff) : null;
        const plain = decryptZipCrypto(payload, passwordBytes, checkByte, altCheckByte);
        if (!plain) return { ok: false, reason: 'wrong-password' };
        compressedBytes = plain;
      }
    }

    if (innerMethod !== 0 && innerMethod !== 8) {
      return { ok: false, reason: 'unsupported-compression' };
    }
    let outBytes;
    try {
      outBytes = innerMethod === 0 ? compressedBytes : await inflateRawBytes(compressedBytes);
    } catch (error) {
      log.warn(`zip entry decompression failed (${error && error.message})`);
      return { ok: false, reason: meta.encrypted ? 'wrong-password' : 'broken' };
    }
    if (outBytes.length > maxEntryBytes) return { ok: false, reason: 'limit-exceeded' };
    if (verifyCrc && crc32(outBytes) !== meta.crc) {
      return { ok: false, reason: meta.encrypted ? 'wrong-password' : 'broken' };
    }
    extracted.push({ fullPath: meta.fullPath, segments: meta.segments, name: meta.name, bytes: outBytes });
    onProgress?.({ done: i + 1, total: inspected.entries.length, bytes: outBytes.byteLength });
  }
  return { ok: true, entries: extracted };
}
