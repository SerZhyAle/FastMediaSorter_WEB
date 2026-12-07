import { ascii, concat, fromBase64Url, toBase64Url } from './bytes.js';
import { importPublicKey } from './hpke.js';

// The public half of a device key as the wire carries it (DEVICE-EXCHANGE item DF) and its check
// code (item DG). Both are public values: they let others seal to a device and open nothing.

const checkLabel = ascii('fmsx-e2e-v1 check');
const checkModulus = 10n ** 12n;

export function e2eKeyMember(publicKey) {
  return { v: 1, kem: toBase64Url(publicKey) };
}

// Returns the 65 bytes of `kem`, or null for an unknown `v` or a value that is not a P-256 point.
export async function readE2eKey(member) {
  if (!member || typeof member !== 'object' || member.v !== 1) return null;
  const kem = fromBase64Url(member.kem);
  return kem && (await importPublicKey(kem)) ? kem : null;
}

// Twelve digits in three groups of four.
export async function checkCode(publicKey) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', concat(checkLabel, publicKey)));
  let value = 0n;
  for (let index = 0; index < 8; index += 1) value = (value << 8n) | BigInt(digest[index]);
  const digits = (value % checkModulus).toString().padStart(12, '0');
  return `${digits.slice(0, 4)} ${digits.slice(4, 8)} ${digits.slice(8)}`;
}
