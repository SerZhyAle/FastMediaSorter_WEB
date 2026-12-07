import { ascii, concat, utf8 } from '../e2e/bytes.js';
import { importAesKey, nonceLength, open, tagLength } from '../e2e/aead.js';

// The sealed relay of DEVICE-EXCHANGE item DL, opened in the page (item FN: a page is its own loopback
// proxy). Records are read by `len` alone, however HTTP split them; the flag of a media record is found by
// trial (item EH). A record whose tag fails stops the stream: nothing unopened is ever handed on as media,
// and the clear bytes go only to `onClear` - never stored, logged or placed in a URL.

export const sealedContentType = 'application/x-fmsx-sealed';
export const groupKeyLength = 32;

const typeRing = 0x4b;
const typeMedia = 0x4d;
const ringEntryLength = 8 + nonceLength + 32 + tagLength;
const maxRingEntries = 64;
// A record rides inside one chunk, whose length word is at most 1 MiB (item U).
const maxRecordLength = 1048576;
const definedFlags = [1, 0, 2, 3];

// `kind` is 'sealed-failed' (never played) or 'unknown-epoch' (reconnect once and read the current ring).
export class RelayRefusal extends Error {
  constructor(kind, detail) {
    super(detail);
    this.name = 'RelayRefusal';
    this.kind = kind;
  }
}

const uint32 = (bytes, at) => ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;

function hexOf(bytes) {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
}

// keyId: the first 8 bytes of SHA-256 over `fmsx-relay-v1 key-id` followed by the group key.
export async function keyIdOf(groupKey) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', concat(ascii('fmsx-relay-v1 key-id'), groupKey)));
  return digest.subarray(0, 8);
}

// groupKeys: the 32-byte group keys this device holds for the broadcast. onClear(bytes, mediaType) is
// awaited in record order. The epoch keys of rings already opened outlive a reconnect.
export function createRelayReader({ broadcastId, groupKeys, onClear }) {
  let rest = new Uint8Array(0);
  let keyIds = null;
  let mediaType = null;
  let lastFlag = 2;
  const epochKeys = new Map();
  const stats = { rings: 0, media: 0, unknownTypes: 0, trials: 0 };

  async function ring(body) {
    keyIds ??= await Promise.all(groupKeys.map(async (key) => ({ key, id: hexOf(await keyIdOf(key)) })));
    if (body.length < 6) throw new RelayRefusal('sealed-failed', 'short key ring');
    const epoch = uint32(body, 0);
    const typeLength = body[4];
    let at = 5 + typeLength;
    if (body.length < at + 1) throw new RelayRefusal('sealed-failed', 'short key ring');
    const type = String.fromCharCode(...body.subarray(5, 5 + typeLength));
    const count = body[at];
    at += 1;
    if (count > maxRingEntries || body.length < at + count * ringEntryLength) throw new RelayRefusal('sealed-failed', 'malformed key ring');
    const associatedData = utf8(`relay-ring:${broadcastId}:${epoch}`);
    let opened = null;
    for (let index = 0; index < count && !opened; index += 1, at += ringEntryLength) {
      const mine = keyIds.find((entry) => entry.id === hexOf(body.subarray(at, at + 8)));
      if (!mine) continue;
      const epochKey = await open(mine.key, body.subarray(at + 8, at + 8 + nonceLength), associatedData, body.subarray(at + 8 + nonceLength, at + ringEntryLength));
      if (!epochKey) throw new RelayRefusal('sealed-failed', `key ring of epoch ${epoch}: tag failed`);
      opened = await importAesKey(epochKey);
    }
    if (!opened) throw new RelayRefusal('sealed-failed', `key ring of epoch ${epoch} addresses none of this device's keys`);
    epochKeys.set(epoch, opened);
    mediaType = type;
    lastFlag = 2;
    stats.rings += 1;
  }

  async function media(body) {
    if (body.length < 4 + nonceLength + tagLength) throw new RelayRefusal('sealed-failed', 'short media record');
    const epoch = uint32(body, 0);
    const key = epochKeys.get(epoch);
    if (!key) throw new RelayRefusal('unknown-epoch', `media record of epoch ${epoch}`);
    const nonce = body.subarray(4, 4 + nonceLength);
    const sealed = body.subarray(4 + nonceLength);
    let clear = null;
    for (const flag of [lastFlag, ...definedFlags.filter((value) => value !== lastFlag)]) {
      stats.trials += 1;
      clear = await open(key, nonce, utf8(`relay-media:${broadcastId}:${epoch}:${flag}`), sealed);
      if (clear) {
        lastFlag = flag;
        break;
      }
    }
    if (!clear) throw new RelayRefusal('sealed-failed', `media record of epoch ${epoch}: tag failed on every flag value`);
    stats.media += 1;
    await onClear(clear, mediaType);
  }

  return Object.freeze({
    stats,

    get mediaType() {
      return mediaType;
    },

    // The parser state of one connection; the epoch keys stay.
    resetConnection() {
      rest = new Uint8Array(0);
    },

    async push(bytes) {
      const data = rest.length ? concat(rest, bytes) : bytes;
      let at = 0;
      while (data.length - at >= 4) {
        const length = uint32(data, at);
        if (length < 1 || length > maxRecordLength) throw new RelayRefusal('sealed-failed', `record length ${length}`);
        if (data.length - at - 4 < length) break;
        const type = data[at + 4];
        const body = data.subarray(at + 5, at + 4 + length);
        at += 4 + length;
        if (type === typeRing) await ring(body);
        else if (type === typeMedia) await media(body);
        else stats.unknownTypes += 1;
      }
      rest = data.slice(at);
    },
  });
}
