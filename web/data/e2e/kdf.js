import { ascii, bigEndian, concat } from './bytes.js';

// HKDF-SHA256 (RFC 5869) with separate extract and expand, which WebCrypto's HKDF does not offer,
// and the labeled forms of RFC 9180 section 4. Built on WebCrypto HMAC.

const hashLength = 32;
const hpkeVersion = ascii('HPKE-v1');

async function hmac(keyBytes, data) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, data));
}

// An empty salt is HashLen zero bytes (RFC 5869 section 2.2); WebCrypto refuses an empty HMAC key.
export function extract(salt, inputKeyMaterial) {
  return hmac(salt.length === 0 ? new Uint8Array(hashLength) : salt, inputKeyMaterial);
}

export async function expand(pseudoRandomKey, info, length) {
  if (length > 255 * hashLength) throw new RangeError('HKDF output too long');
  const out = new Uint8Array(length);
  let block = new Uint8Array(0);
  for (let counter = 1, offset = 0; offset < length; counter += 1) {
    block = await hmac(pseudoRandomKey, concat(block, info, Uint8Array.of(counter)));
    const take = Math.min(block.length, length - offset);
    out.set(block.subarray(0, take), offset);
    offset += take;
  }
  return out;
}

export async function hkdf(inputKeyMaterial, info, length) {
  return expand(await extract(new Uint8Array(0), inputKeyMaterial), info, length);
}

export function labeledExtract(suiteId, salt, label, inputKeyMaterial) {
  return extract(salt, concat(hpkeVersion, suiteId, ascii(label), inputKeyMaterial));
}

export function labeledExpand(suiteId, pseudoRandomKey, label, info, length) {
  return expand(pseudoRandomKey, concat(bigEndian(length, 2), hpkeVersion, suiteId, ascii(label), info), length);
}
