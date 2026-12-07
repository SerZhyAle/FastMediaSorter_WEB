// Pure-JS FIPS 180-4 streaming SHA-256 and 3-phase duplicate file finder (matrix row 65, F065).
// Phase 1 groups by byte size, Phase 2 by partial head+tail hash, and Phase 3 by full SHA-256
// (using WebCrypto for files <= 32 MiB and streaming 1 MiB chunks for larger files).

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const H0 = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

function rotr(value, bits) {
  return (value >>> bits) | (value << (32 - bits));
}

export function createSha256() {
  const h = new Uint32Array(H0);
  const block = new Uint8Array(64);
  const w = new Uint32Array(64);
  let blockLen = 0;
  let totalLow = 0;
  let totalHigh = 0;

  function compress(src, offset) {
    for (let i = 0; i < 16; i += 1) {
      const j = offset + i * 4;
      w[i] = ((src[j] << 24) | (src[j + 1] << 16) | (src[j + 2] << 8) | src[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let e = h[4];
    let f = h[5];
    let g = h[6];
    let hh = h[7];
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  return {
    update(chunk) {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      let pos = 0;
      const len = bytes.length;
      const nextLow = (totalLow + len) >>> 0;
      if (nextLow < totalLow) totalHigh = (totalHigh + 1) >>> 0;
      totalLow = nextLow;
      if (blockLen > 0) {
        const take = Math.min(64 - blockLen, len);
        block.set(bytes.subarray(0, take), blockLen);
        blockLen += take;
        pos += take;
        if (blockLen === 64) {
          compress(block, 0);
          blockLen = 0;
        }
      }
      while (pos + 64 <= len) {
        compress(bytes, pos);
        pos += 64;
      }
      if (pos < len) {
        block.set(bytes.subarray(pos), 0);
        blockLen = len - pos;
      }
      return this;
    },
    digest() {
      const bitHigh = ((totalHigh << 3) | (totalLow >>> 29)) >>> 0;
      const bitLow = (totalLow << 3) >>> 0;
      block[blockLen++] = 0x80;
      if (blockLen > 56) {
        block.fill(0, blockLen, 64);
        compress(block, 0);
        blockLen = 0;
      }
      block.fill(0, blockLen, 56);
      const view = new DataView(block.buffer);
      view.setUint32(56, bitHigh, false);
      view.setUint32(60, bitLow, false);
      compress(block, 0);
      const out = new Uint8Array(32);
      const outView = new DataView(out.buffer);
      for (let i = 0; i < 8; i += 1) outView.setUint32(i * 4, h[i], false);
      return out;
    },
  };
}

export function hexDigest(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

export async function sha256Bytes(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (globalThis.crypto?.subtle?.digest) {
    return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', input));
  }
  return createSha256().update(input).digest();
}

const fullWebCryptoThreshold = 32 * 1024 * 1024;
const streamChunkBytes = 1024 * 1024;

export async function computePartialHash(file, sliceBytes = 65536) {
  const size = Number(file.size ?? 0);
  const sizeHeader = new Uint8Array(8);
  new DataView(sizeHeader.buffer).setBigUint64(0, BigInt(size), true);
  if (size <= sliceBytes * 2) {
    const whole = new Uint8Array(await file.arrayBuffer());
    const hasher = createSha256().update(sizeHeader).update(whole);
    return hexDigest(hasher.digest());
  }
  const head = new Uint8Array(await file.slice(0, sliceBytes).arrayBuffer());
  const tail = new Uint8Array(await file.slice(size - sliceBytes, size).arrayBuffer());
  const hasher = createSha256().update(sizeHeader).update(head).update(tail);
  return hexDigest(hasher.digest());
}

export async function computeFullHash(file, { onProgress = null, isCancelled = null } = {}) {
  const size = Number(file.size ?? 0);
  if (size <= fullWebCryptoThreshold && globalThis.crypto?.subtle?.digest) {
    if (isCancelled?.()) return null;
    const buf = await file.arrayBuffer();
    if (isCancelled?.()) return null;
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', buf));
    onProgress?.(size);
    return hexDigest(digest);
  }
  const hasher = createSha256();
  for (let offset = 0; offset < size; offset += streamChunkBytes) {
    if (isCancelled?.()) return null;
    const end = Math.min(size, offset + streamChunkBytes);
    const chunk = new Uint8Array(await file.slice(offset, end).arrayBuffer());
    hasher.update(chunk);
    onProgress?.(chunk.byteLength);
  }
  return hexDigest(hasher.digest());
}

export async function findDuplicateGroups(items, { includeEmpty = false, onProgress = null, isCancelled = null } = {}) {
  const bySize = new Map();
  for (const item of items) {
    const size = Number(item.size ?? item.file?.size ?? 0);
    if (!includeEmpty && size === 0) continue;
    if (!bySize.has(size)) bySize.set(size, []);
    bySize.get(size).push({ ...item, size });
  }
  const sizeCandidates = [...bySize.values()].filter((group) => group.length > 1);
  const partialBuckets = new Map();
  let hashedFiles = 0;

  for (const group of sizeCandidates) {
    for (const item of group) {
      if (isCancelled?.()) return { groups: [], stats: { scanned: items.length, groups: 0, wastedBytes: 0 }, cancelled: true };
      const file = item.file ?? (typeof item.loadFile === 'function' ? await item.loadFile() : null);
      if (!file) continue;
      item.file = file;
      const pHash = await computePartialHash(file);
      const key = `${item.size}:${pHash}`;
      if (!partialBuckets.has(key)) partialBuckets.set(key, []);
      partialBuckets.get(key).push(item);
      hashedFiles += 1;
      onProgress?.({ phase: 'partial', done: hashedFiles });
    }
  }

  const partialCandidates = [...partialBuckets.values()].filter((group) => group.length > 1);
  const fullBuckets = new Map();
  let fullDone = 0;
  for (const group of partialCandidates) {
    for (const item of group) {
      if (isCancelled?.()) return { groups: [], stats: { scanned: items.length, groups: 0, wastedBytes: 0 }, cancelled: true };
      const fullHash = await computeFullHash(item.file, { isCancelled });
      if (!fullHash) return { groups: [], stats: { scanned: items.length, groups: 0, wastedBytes: 0 }, cancelled: true };
      const key = `${item.size}:${fullHash}`;
      if (!fullBuckets.has(key)) fullBuckets.set(key, { hash: fullHash, size: item.size, items: [] });
      fullBuckets.get(key).items.push(item);
      fullDone += 1;
      onProgress?.({ phase: 'full', done: fullDone });
    }
  }

  const groups = [...fullBuckets.values()]
    .filter((group) => group.items.length > 1)
    .sort((a, b) => (b.size * (b.items.length - 1)) - (a.size * (a.items.length - 1)));
  const wastedBytes = groups.reduce((sum, group) => sum + group.size * (group.items.length - 1), 0);
  return {
    groups,
    stats: { scanned: items.length, groups: groups.length, wastedBytes },
    cancelled: false,
  };
}
