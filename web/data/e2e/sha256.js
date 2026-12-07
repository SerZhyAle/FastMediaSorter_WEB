// SHA-256 (FIPS 180-4) fed in pieces. WebCrypto digests one whole buffer only, and a clipboard value of
// DEVICE-EXCHANGE item BY may be gigabytes that the page never holds at once: its `size` and `sha256` are
// checked while the bytes stream through. tests/exchange-replay.js compares it with WebCrypto.

const roundConstants = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const initialState = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];

function rotate(value, bits) {
  return (value >>> bits) | (value << (32 - bits));
}

function compress(state, schedule, data, offset) {
  for (let i = 0; i < 16; i += 1) {
    const j = offset + i * 4;
    schedule[i] = (data[j] << 24) | (data[j + 1] << 16) | (data[j + 2] << 8) | data[j + 3];
  }
  for (let i = 16; i < 64; i += 1) {
    const w15 = schedule[i - 15];
    const w2 = schedule[i - 2];
    const s0 = rotate(w15, 7) ^ rotate(w15, 18) ^ (w15 >>> 3);
    const s1 = rotate(w2, 17) ^ rotate(w2, 19) ^ (w2 >>> 10);
    schedule[i] = schedule[i - 16] + s0 + schedule[i - 7] + s1;
  }
  let a = state[0];
  let b = state[1];
  let c = state[2];
  let d = state[3];
  let e = state[4];
  let f = state[5];
  let g = state[6];
  let h = state[7];
  for (let i = 0; i < 64; i += 1) {
    const t1 = (h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + ((e & f) ^ (~e & g)) + roundConstants[i] + schedule[i]) | 0;
    const t2 = ((rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
    h = g;
    g = f;
    f = e;
    e = (d + t1) | 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) | 0;
  }
  state[0] += a;
  state[1] += b;
  state[2] += c;
  state[3] += d;
  state[4] += e;
  state[5] += f;
  state[6] += g;
  state[7] += h;
}

export function createSha256() {
  const state = new Uint32Array(initialState);
  const schedule = new Uint32Array(64);
  const block = new Uint8Array(64);
  let filled = 0;
  let total = 0;
  let digest = null;

  return Object.freeze({
    update(bytes) {
      if (digest) throw new Error('the digest was already taken');
      total += bytes.length;
      let at = 0;
      if (filled > 0) {
        const take = Math.min(64 - filled, bytes.length);
        block.set(bytes.subarray(0, take), filled);
        filled += take;
        at = take;
        if (filled < 64) return;
        compress(state, schedule, block, 0);
        filled = 0;
      }
      for (; at + 64 <= bytes.length; at += 64) compress(state, schedule, bytes, at);
      if (at < bytes.length) {
        block.set(bytes.subarray(at), 0);
        filled = bytes.length - at;
      }
    },

    // The 32-byte digest; the hasher takes no more input after it.
    digest() {
      if (digest) return digest.slice();
      block[filled] = 0x80;
      block.fill(0, filled + 1);
      if (filled + 1 > 56) {
        compress(state, schedule, block, 0);
        block.fill(0);
      }
      const view = new DataView(block.buffer);
      view.setUint32(56, Math.floor(total / 0x20000000), false);
      view.setUint32(60, (total * 8) >>> 0, false);
      compress(state, schedule, block, 0);
      digest = new Uint8Array(32);
      const out = new DataView(digest.buffer);
      for (let i = 0; i < 8; i += 1) out.setUint32(i * 4, state[i], false);
      return digest.slice();
    },

    // Lower-case hex, the form of `sha256` on the wire (item BU).
    hex() {
      return Array.from(this.digest(), (byte) => byte.toString(16).padStart(2, '0')).join('');
    },

    get size() {
      return total;
    },
  });
}

export function sha256Hex(bytes) {
  const hasher = createSha256();
  hasher.update(bytes);
  return hasher.hex();
}
