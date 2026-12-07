// AES-GCM with a 96-bit nonce and a 128-bit tag. The key length picks the variant: 16 bytes for the
// HPKE suite's AES-128-GCM, 32 bytes for the box payload, the clipboard segments and the at-rest
// values (AES-256-GCM). A key may also be a CryptoKey the caller imported once.

export const nonceLength = 12;
export const tagLength = 16;

export function importAesKey(keyBytes) {
  return crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

function usable(key) {
  return key instanceof CryptoKey ? key : importAesKey(key);
}

function parameters(nonce, associatedData) {
  if (nonce.length !== nonceLength) throw new RangeError('an AES-GCM nonce is 12 bytes');
  return { name: 'AES-GCM', iv: nonce, additionalData: associatedData ?? new Uint8Array(0), tagLength: tagLength * 8 };
}

export async function seal(key, nonce, associatedData, plaintext) {
  const sealed = await crypto.subtle.encrypt(parameters(nonce, associatedData), await usable(key), plaintext);
  return new Uint8Array(sealed);
}

// Returns null when the tag does not verify: a failed open is an expected outcome, not an error.
export async function open(key, nonce, associatedData, sealed) {
  if (!sealed || sealed.length < tagLength) return null;
  const cryptoKey = await usable(key);
  try {
    return new Uint8Array(await crypto.subtle.decrypt(parameters(nonce, associatedData), cryptoKey, sealed));
  } catch (error) {
    if (error && error.name === 'OperationError') return null;
    throw error;
  }
}
