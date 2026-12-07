import { ascii, bigEndian, concat } from './bytes.js';
import { labeledExpand, labeledExtract } from './kdf.js';
import { importAesKey, nonceLength, open as aeadOpen, seal as aeadSeal } from './aead.js';

// HPKE (RFC 9180) in the Auth mode with the one suite of DEVICE-EXCHANGE item DH:
// DHKEM(P-256, HKDF-SHA256) 0x0010, HKDF-SHA256 0x0001, AES-128-GCM 0x0001.
// Private keys are CryptoKey objects and never bytes: the device key is non-extractable, and the
// ephemeral key of a seal is made non-extractable too. A point is validated by the browser's own
// import of the raw P-256 point, which refuses a point off the curve.

export const publicKeyLength = 65;

const modeAuth = 0x02;
const kemId = 0x0010;
const kdfId = 0x0001;
const aeadId = 0x0001;
const secretLength = 32;
const keyLength = 16;
const ecdh = { name: 'ECDH', namedCurve: 'P-256' };
const kemSuite = concat(ascii('KEM'), bigEndian(kemId, 2));
const hpkeSuite = concat(ascii('HPKE'), bigEndian(kemId, 2), bigEndian(kdfId, 2), bigEndian(aeadId, 2));
const empty = new Uint8Array(0);
const maxSequence = (1n << 96n) - 1n;

// Returns null for anything that is not an uncompressed P-256 point on the curve.
export async function importPublicKey(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== publicKeyLength || bytes[0] !== 0x04) return null;
  try {
    return await crypto.subtle.importKey('raw', bytes, ecdh, true, []);
  } catch (error) {
    if (error && error.name === 'DataError') return null;
    throw error;
  }
}

async function diffieHellman(privateKey, publicKey) {
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256));
}

export async function generateEphemeralKey() {
  const pair = await crypto.subtle.generateKey(ecdh, false, ['deriveBits']);
  return { privateKey: pair.privateKey, publicKey: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)) };
}

class Context {
  #key;
  #baseNonce;
  #sequence = 0n;

  constructor(key, baseNonce) {
    this.#key = key;
    this.#baseNonce = baseNonce;
  }

  #nextNonce() {
    if (this.#sequence >= maxSequence) throw new RangeError('HPKE message limit reached');
    const counter = bigEndian(this.#sequence, nonceLength);
    this.#sequence += 1n;
    return counter.map((byte, index) => byte ^ this.#baseNonce[index]);
  }

  seal(associatedData, plaintext) {
    return aeadSeal(this.#key, this.#nextNonce(), associatedData, plaintext);
  }

  // Returns null on a failed tag. The sequence advances either way, as RFC 9180 section 5.2 asks.
  open(associatedData, sealed) {
    return aeadOpen(this.#key, this.#nextNonce(), associatedData, sealed);
  }
}

async function sharedSecretOf(dh, kemContext) {
  const prk = await labeledExtract(kemSuite, empty, 'eae_prk', dh);
  return labeledExpand(kemSuite, prk, 'shared_secret', kemContext, secretLength);
}

async function keySchedule(sharedSecret, info) {
  const pskIdHash = await labeledExtract(hpkeSuite, empty, 'psk_id_hash', empty);
  const infoHash = await labeledExtract(hpkeSuite, empty, 'info_hash', info);
  const scheduleContext = concat(Uint8Array.of(modeAuth), pskIdHash, infoHash);
  const secret = await labeledExtract(hpkeSuite, sharedSecret, 'secret', empty);
  const key = await labeledExpand(hpkeSuite, secret, 'key', scheduleContext, keyLength);
  const baseNonce = await labeledExpand(hpkeSuite, secret, 'base_nonce', scheduleContext, nonceLength);
  return new Context(await importAesKey(key), baseNonce);
}

// `ephemeral` is injected only by the RFC 9180 vector check; a real seal draws a fresh one.
export async function setupAuthSender({ recipientKey, senderPrivateKey, senderKey, info, ephemeral }) {
  const recipient = await importPublicKey(recipientKey);
  if (!recipient) throw new TypeError('the recipient key is not a P-256 public key');
  const eph = ephemeral ?? (await generateEphemeralKey());
  const dh = concat(await diffieHellman(eph.privateKey, recipient), await diffieHellman(senderPrivateKey, recipient));
  const sharedSecret = await sharedSecretOf(dh, concat(eph.publicKey, recipientKey, senderKey));
  return { enc: eph.publicKey, context: await keySchedule(sharedSecret, info) };
}

// Returns null when `enc` or the sender key is not a valid point.
export async function setupAuthReceiver({ enc, recipientPrivateKey, recipientKey, senderKey, info }) {
  const ephemeral = await importPublicKey(enc);
  const sender = await importPublicKey(senderKey);
  if (!ephemeral || !sender) return null;
  const dh = concat(await diffieHellman(recipientPrivateKey, ephemeral), await diffieHellman(recipientPrivateKey, sender));
  const sharedSecret = await sharedSecretOf(dh, concat(enc, recipientKey, senderKey));
  return keySchedule(sharedSecret, info);
}

export async function sealAuth({ recipientKey, senderPrivateKey, senderKey, info, associatedData, plaintext }) {
  const { enc, context } = await setupAuthSender({ recipientKey, senderPrivateKey, senderKey, info });
  return { enc, sealed: await context.seal(associatedData, plaintext) };
}

// Returns the plaintext, or null when anything fails to verify.
export async function openAuth({ enc, recipientPrivateKey, recipientKey, senderKey, info, associatedData, sealed }) {
  const context = await setupAuthReceiver({ enc, recipientPrivateKey, recipientKey, senderKey, info });
  return context ? context.open(associatedData, sealed) : null;
}
