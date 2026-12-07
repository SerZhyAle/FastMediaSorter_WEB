import { toBase64Url, utf8 } from '../e2e/bytes.js';

// The password pairs a broadcast hands the relay (DEVICE-EXCHANGE items BF and DV; LIVE-BROADCAST items
// R and Z). The relay keeps only the salt and the PBKDF2 hash. The link pair is the password the person
// shares; the own pair is a random password carried only inside the sealed box, for this account's
// devices. Neither password is ever logged or stored in clear.

export const pbkdf2Iterations = 600000;
export const saltLength = 16;
export const hashLength = 32;
export const linkUser = 'listener';
export const ownUser = 'own';
export const maxLinkPasswordLength = 64;
const maxUserLength = 64;
const ownPasswordBytes = 24;
// Control characters cannot be typed back; a lone surrogate has no UTF-8 form and would hash as U+FFFD.
const refusedCharacters = /[\p{Cc}\p{Cs}]/u;

function randomOf(length) {
  return crypto.getRandomValues(new Uint8Array(length));
}

// { user, salt, hash }: PBKDF2-HMAC-SHA256 over the raw UTF-8 bytes of the password, both base64url
// without padding.
export async function makeVerifier(user, password, { salt = randomOf(saltLength), iterations = pbkdf2Iterations } = {}) {
  if (typeof user !== 'string' || user.length < 1 || user.length > maxUserLength) throw new RangeError('a verifier user is 1 to 64 characters');
  if (typeof password !== 'string' || password.length < 1) throw new RangeError('a verifier needs a password');
  const material = await crypto.subtle.importKey('raw', utf8(password), 'PBKDF2', false, ['deriveBits']);
  const hash = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, material, hashLength * 8);
  return { user, salt: toBase64Url(salt), hash: toBase64Url(new Uint8Array(hash)) };
}

export function newOwnPassword() {
  return toBase64Url(randomOf(ownPasswordBytes));
}

// 1 to 64 Unicode code points, none of them a control character.
export function validLinkPassword(text) {
  if (typeof text !== 'string' || refusedCharacters.test(text)) return false;
  const length = [...text].length;
  return length >= 1 && length <= maxLinkPasswordLength;
}

// [] when the person chose no password; otherwise the link pair, then the own pair. `iterations` exists
// for tests only: the relay checks with the contract's count.
export async function verifiersFor({ linkPassword, ownPassword }, { iterations = pbkdf2Iterations } = {}) {
  if (linkPassword === null || linkPassword === undefined) return [];
  if (!validLinkPassword(linkPassword)) throw new RangeError('the link password is 1 to 64 characters with no control character');
  if (typeof ownPassword !== 'string' || ownPassword.length < 1) throw new TypeError('the own password is missing');
  return Promise.all([makeVerifier(linkUser, linkPassword, { iterations }), makeVerifier(ownUser, ownPassword, { iterations })]);
}
