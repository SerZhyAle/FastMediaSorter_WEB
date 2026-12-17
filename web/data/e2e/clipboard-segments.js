import { ascii, bigEndian, concat } from './bytes.js';
import { hkdf } from './kdf.js';
import { importAesKey, open as aeadOpen, seal as aeadSeal, tagLength } from './aead.js';

// The sealed clipboard bytes of DEVICE-EXCHANGE item DN: segments of 65536 clear bytes, the last of
// 1 to 65536, each under AES-256-GCM with the value key and the nonce of its 11-byte index followed
// by 0x01 for the last segment and 0x00 otherwise. The last-flag makes a truncated value fail at
// its new final segment, and the index makes reordered segments fail.

export const segmentSize = 65536;

const sealedSegmentSize = segmentSize + tagLength;
const valueKeyInfo = ascii('fmsx-e2e-v1 clipboard');
const ticketValueKeyInfo = ascii('fmsx-e2e-v1 ticket');
const empty = new Uint8Array(0);

// The value key, from the box's content key; non-extractable.
export async function deriveValueKey(contentKey) {
  return importAesKey(await hkdf(contentKey, valueKeyInfo, 32));
}

// The ticket-channel value key (DEVICE-EXCHANGE 1.20 item GJ), from the packet box's content key.
export async function deriveTicketValueKey(contentKey) {
  return importAesKey(await hkdf(contentKey, ticketValueKeyInfo, 32));
}

export function sealedSizeOf(clearSize) {
  if (!Number.isSafeInteger(clearSize) || clearSize < 1) throw new RangeError('a clipboard value is never empty');
  return clearSize + tagLength * Math.ceil(clearSize / segmentSize);
}

// The clear size a sealed size stands for, or null when no clear size seals to it.
export function clearSizeOf(sealedSize) {
  if (!Number.isSafeInteger(sealedSize) || sealedSize <= tagLength) return null;
  const segments = Math.ceil(sealedSize / sealedSegmentSize);
  const clearSize = sealedSize - segments * tagLength;
  return clearSize > (segments - 1) * segmentSize ? clearSize : null;
}

function segmentNonce(index, last) {
  return concat(bigEndian(index, 11), Uint8Array.of(last ? 1 : 0));
}

// Feeds clear bytes in any chunking and yields sealed segments in order. `clearSize` is the whole
// value's size, known before the first byte (item BW), so the last segment is recognised as it ends.
export function createSegmentSealer(valueKey, clearSize) {
  sealedSizeOf(clearSize);
  return createSegmenter(clearSize, segmentSize, (index, last, chunk) =>
    aeadSeal(valueKey, segmentNonce(index, last), empty, chunk));
}

// Feeds sealed bytes in any chunking and yields clear segments in order; a segment whose tag fails
// makes `push` return null, and nothing after it is opened. `sealedSize` is the declared size of
// item BY.
export function createSegmentOpener(valueKey, sealedSize) {
  if (clearSizeOf(sealedSize) === null) return null;
  return createSegmenter(sealedSize, sealedSegmentSize, (index, last, chunk) =>
    aeadOpen(valueKey, segmentNonce(index, last), empty, chunk));
}

function createSegmenter(total, size, transform) {
  let pending = new Uint8Array(0);
  let consumed = 0;
  let index = 0;
  let failed = false;
  return {
    // Returns the finished output segments, or null once any segment failed or the input overran.
    async push(bytes) {
      if (failed || consumed + pending.length + bytes.length > total) {
        failed = true;
        return null;
      }
      pending = concat(pending, bytes);
      const out = [];
      while (pending.length > 0 && (pending.length >= size || consumed + pending.length === total)) {
        const take = Math.min(size, pending.length);
        const last = consumed + take === total;
        const result = await transform(index, last, pending.subarray(0, take));
        if (!result) {
          failed = true;
          return null;
        }
        out.push(result);
        pending = pending.subarray(take);
        consumed += take;
        index += 1;
      }
      return out;
    },
    // True only when every byte arrived and every segment opened.
    get complete() {
      return !failed && consumed === total;
    },
  };
}

export async function sealValue(valueKey, clear) {
  const sealer = createSegmentSealer(valueKey, clear.length);
  return concat(...(await sealer.push(clear)));
}

// Returns the clear bytes, or null when the size is impossible or any segment fails.
export async function openValue(valueKey, sealed) {
  const opener = createSegmentOpener(valueKey, sealed.length);
  if (!opener) return null;
  const segments = await opener.push(sealed);
  return segments && opener.complete ? concat(...segments) : null;
}
