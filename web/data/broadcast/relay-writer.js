import { ascii, bigEndian, concat, utf8 } from '../e2e/bytes.js';
import { importAesKey, nonceLength, seal, tagLength } from '../e2e/aead.js';
import { groupKeyLength, keyIdOf } from './relay-records.js';

// The producer side of the sealed relay (DEVICE-EXCHANGE 7.6 chunks carrying the item DL records), the
// inverse of relay-records.js. Group keys, epoch keys, the broadcast id and the clear media stay in
// memory and are never logged.

export const flagMedia = 0x00;
export const flagJoinable = 0x01;
export const flagHeader = 0x02;
// The chunk length word counts the flag byte and the payload (item U).
export const maxChunkLength = 1048576;
export const epochKeyLength = 32;
export const maxRingEntries = 64;

const typeRing = 0x4b;
const typeMedia = 0x4d;
const maxEpoch = 0xffffffff;
// Length word, type, epoch, nonce and tag around the sealed bytes of one media record.
const mediaRecordOverhead = 4 + 1 + 4 + nonceLength + tagLength;
export const maxMediaPerChunk = maxChunkLength - 1 - mediaRecordOverhead;

export function chunkOf(flag, payload) {
  if (1 + payload.length > maxChunkLength) throw new RangeError('a chunk is at most 1048576 bytes');
  return concat(bigEndian(1 + payload.length, 4), Uint8Array.of(flag), payload);
}

// The clean end of an upload: a chunk length of zero.
export function endChunk() {
  return new Uint8Array(4);
}

function recordOf(type, body) {
  return concat(bigEndian(1 + body.length, 4), Uint8Array.of(type), body);
}

function checkedKeys(groupKeys) {
  if (!Array.isArray(groupKeys) || groupKeys.length < 1 || groupKeys.length > maxRingEntries) {
    throw new RangeError('a key ring holds 1 to 64 group keys');
  }
  for (const key of groupKeys) {
    if (!(key instanceof Uint8Array) || key.length !== groupKeyLength) throw new RangeError('a group key is 32 bytes');
  }
  return groupKeys.slice();
}

// groupKeys: the 32-byte group keys the ring addresses (own, guest and link keys). mediaType: the
// content type of the mode (`audio/aac` or `video/mp2t`). Calls are expected in stream order; each
// one snapshots the epoch it seals under, so a newEpoch racing a pending record cannot mix the two.
export function createRelayWriter({ broadcastId, groupKeys, mediaType, randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n)) }) {
  const typeBytes = ascii(mediaType);
  if (typeBytes.length < 1 || typeBytes.length > 255) throw new RangeError('a media type is 1 to 255 ASCII bytes');
  let keys = checkedKeys(groupKeys);

  function draw(length) {
    const bytes = randomBytes(length);
    if (!(bytes instanceof Uint8Array) || bytes.length !== length) throw new RangeError(`randomBytes must return ${length} bytes`);
    return bytes;
  }

  let current = { epoch: 1, key: draw(epochKeyLength), sealing: null };

  async function ringRecord(state, ringKeys) {
    const associatedData = utf8(`relay-ring:${broadcastId}:${state.epoch}`);
    const entries = [];
    for (const key of ringKeys) {
      const nonce = draw(nonceLength);
      entries.push(await keyIdOf(key), nonce, await seal(key, nonce, associatedData, state.key));
    }
    return recordOf(typeRing, concat(bigEndian(state.epoch, 4), Uint8Array.of(typeBytes.length), typeBytes, Uint8Array.of(ringKeys.length), ...entries));
  }

  async function mediaRecord(state, flag, bytes) {
    state.sealing ??= importAesKey(state.key);
    const nonce = draw(nonceLength);
    const sealed = await seal(await state.sealing, nonce, utf8(`relay-media:${broadcastId}:${state.epoch}:${flag}`), bytes);
    return recordOf(typeMedia, concat(bigEndian(state.epoch, 4), nonce, sealed));
  }

  return Object.freeze({
    get epoch() {
      return current.epoch;
    },

    // Flag 2: the relay replays it to every listener who joins. The ring comes first; the media record
    // (PAT and PMT for MPEG-TS) only when there is one, ADTS has none.
    async headerChunk(headerMedia) {
      const state = current;
      const ring = await ringRecord(state, keys);
      if (!headerMedia || headerMedia.length === 0) return chunkOf(flagHeader, ring);
      return chunkOf(flagHeader, concat(ring, await mediaRecord(state, flagHeader, headerMedia)));
    },

    // Bytes too large for one chunk continue in further chunks of flag 0: only the first may claim to
    // be a join point. The result is the chunk bytes to upload, back to back.
    async mediaChunk(bytes, { joinable = false } = {}) {
      const state = current;
      const chunks = [];
      for (let at = 0; at < bytes.length; at += maxMediaPerChunk) {
        const flag = at === 0 && joinable ? flagJoinable : flagMedia;
        chunks.push(chunkOf(flag, await mediaRecord(state, flag, bytes.subarray(at, at + maxMediaPerChunk))));
      }
      return chunks.length === 1 ? chunks[0] : concat(...chunks);
    },

    // A fresh epoch key, optionally with a new group key set (a dropped key must not open what follows).
    // The caller sends the next headerChunk on a replacement upload.
    async newEpoch(nextGroupKeys) {
      if (current.epoch >= maxEpoch) throw new RangeError('the epoch counter is exhausted');
      if (nextGroupKeys !== undefined) keys = checkedKeys(nextGroupKeys);
      current = { epoch: current.epoch + 1, key: draw(epochKeyLength), sealing: null };
      return current.epoch;
    },
  });
}
