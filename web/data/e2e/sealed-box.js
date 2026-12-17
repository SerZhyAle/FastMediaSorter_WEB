import { ascii, fromBase64Url, fromUtf8, toBase64Url, utf8 } from './bytes.js';
import { nonceLength, open as aeadOpen, seal as aeadSeal } from './aead.js';
import { openAuth, publicKeyLength, sealAuth } from './hpke.js';

// The sealed box of DEVICE-EXCHANGE item DH: one JSON payload under AES-256-GCM with a random content
// key, that key wrapped for each recipient by HPKE Auth. The context is the associated data of both,
// so a box moved to another record fails to open. The reader always supplies the context it expects
// for the place it found the box in, never one read from the box.

export const maxRecipients = 40;
export const contentKeyLength = 32;
export const commandMaxPayloadBytes = 65536;
export const scheduleMaxPayloadBytes = 65536;
export const ticketMaxPayloadBytes = 65536;

const version = 1;
const info = ascii('fmsx-e2e-v1');
const wrappedKeyLength = contentKeyLength + 16;
const contextPattern = /^(?:(?:access|grant|broadcast|command|command-result|schedule|schedule-result|settings|ticket|ticket-result):.+|clipboard|ticket-projects)$/s;

export const boxContext = Object.freeze({
  access: (resourceId) => `access:${resourceId}`,
  grant: (grantId) => `grant:${grantId}`,
  broadcast: (broadcastId) => `broadcast:${broadcastId}`,
  clipboard: 'clipboard',
  command: (requestId) => `command:${requestId}`,
  commandResult: (requestId) => `command-result:${requestId}`,
  schedule: (requestId) => `schedule:${requestId}`,
  scheduleResult: (requestId) => `schedule-result:${requestId}`,
  settings: (appId) => `settings:${appId}`,
  ticket: (packetId) => `ticket:${packetId}`,
  ticketResult: (packetId) => `ticket-result:${packetId}`,
  ticketProjects: 'ticket-projects',
});

// Item DR shows every one of these as `sealed-failed`; the names are the vector file's.
export const OpenFailure = Object.freeze({
  MALFORMED: 'MALFORMED',
  UNKNOWN_VERSION: 'UNKNOWN_VERSION',
  NO_ENTRY: 'NO_ENTRY',
  UNTRUSTED_SENDER: 'UNTRUSTED_SENDER',
  BAD_TAG: 'BAD_TAG',
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// sender: { deviceId, privateKey (CryptoKey), publicKey (65 bytes) }
// recipients: [{ deviceId, publicKey (65 bytes) }], at most 40, the caller's own list (item DG).
// An empty list is allowed only for the registering box of a grant, whose payload is {} (item DJ).
// Returns the box and the content key, which the clipboard needs for its value key (item DN).
export async function sealBox({ payload, context, sender, recipients }) {
  if (typeof context !== 'string' || !contextPattern.test(context)) throw new TypeError('unknown box context');
  if (!isPlainObject(payload)) throw new TypeError('a box payload is one JSON object');
  if (!Array.isArray(recipients)) throw new TypeError('recipients must be a list');
  if (recipients.length > maxRecipients) throw new RangeError('a box addresses at most 40 recipients');
  if (recipients.length === 0 && !(context.startsWith('grant:') && Object.keys(payload).length === 0)) {
    throw new RangeError('only the registering box of a grant addresses no device');
  }
  const isCommand = context.startsWith('command:') || context.startsWith('command-result:');
  const isSchedule = context.startsWith('schedule:') || context.startsWith('schedule-result:');
  const isTicketResult = context.startsWith('ticket-result:');
  if ((isCommand || isSchedule || isTicketResult) && recipients.length !== 1) {
    throw new RangeError(isTicketResult
      ? 'a ticket verdict box addresses exactly one recipient'
      : isSchedule
        ? 'a schedule box addresses exactly one recipient'
        : 'a command box addresses exactly one recipient');
  }
  const payloadBytes = utf8(JSON.stringify(payload));
  if (isCommand && payloadBytes.length > commandMaxPayloadBytes) {
    throw new RangeError('command payload exceeds 65536 bytes');
  }
  if (isSchedule && payloadBytes.length > scheduleMaxPayloadBytes) {
    throw new RangeError('schedule payload exceeds 65536 bytes');
  }
  if (context.startsWith('ticket:') && payloadBytes.length > ticketMaxPayloadBytes) {
    throw new RangeError('ticket payload exceeds 65536 bytes');
  }
  const associatedData = utf8(context);
  const contentKey = crypto.getRandomValues(new Uint8Array(contentKeyLength));
  const nonce = crypto.getRandomValues(new Uint8Array(nonceLength));
  const ct = await aeadSeal(contentKey, nonce, associatedData, payloadBytes);
  const keys = [];
  for (const recipient of recipients) {
    const { enc, sealed } = await sealAuth({
      recipientKey: recipient.publicKey,
      senderPrivateKey: sender.privateKey,
      senderKey: sender.publicKey,
      info,
      associatedData,
      plaintext: contentKey,
    });
    keys.push({ to: recipient.deviceId, enc: toBase64Url(enc), wk: toBase64Url(sealed) });
  }
  const box = {
    v: version,
    from: sender.deviceId,
    fromKey: toBase64Url(sender.publicKey),
    n: toBase64Url(nonce),
    ct: toBase64Url(ct),
    keys,
  };
  return { box, contentKey };
}

function failure(reason) {
  return { ok: false, reason };
}

// self: { deviceId, privateKey (CryptoKey), publicKey (65 bytes) }
// trusts(from, fromKey) -> boolean: the reader's own trusted key for `from` (items DG and DJ).
// Returns { ok: true, payload, contentKey, from, fromKey } or { ok: false, reason }; nothing partial.
export async function openBox({ box, context, self, trusts }) {
  if (!isPlainObject(box)) return failure(OpenFailure.MALFORMED);
  if (box.v !== version) return failure(OpenFailure.UNKNOWN_VERSION);
  if (typeof box.from !== 'string' || !Array.isArray(box.keys)) return failure(OpenFailure.MALFORMED);
  const fromKey = fromBase64Url(box.fromKey);
  const nonce = fromBase64Url(box.n);
  const ct = fromBase64Url(box.ct);
  if (!fromKey || fromKey.length !== publicKeyLength || !nonce || nonce.length !== nonceLength || !ct) {
    return failure(OpenFailure.MALFORMED);
  }
  const entry = box.keys.find((key) => isPlainObject(key) && key.to === self.deviceId);
  if (!entry) return failure(OpenFailure.NO_ENTRY);
  if (!trusts(box.from, fromKey)) return failure(OpenFailure.UNTRUSTED_SENDER);
  const enc = fromBase64Url(entry.enc);
  const wrapped = fromBase64Url(entry.wk);
  if (!enc || enc.length !== publicKeyLength || !wrapped || wrapped.length !== wrappedKeyLength) {
    return failure(OpenFailure.MALFORMED);
  }
  const associatedData = utf8(context);
  const contentKey = await openAuth({
    enc,
    recipientPrivateKey: self.privateKey,
    recipientKey: self.publicKey,
    senderKey: fromKey,
    info,
    associatedData,
    sealed: wrapped,
  });
  if (!contentKey) return failure(OpenFailure.BAD_TAG);
  const clear = await aeadOpen(contentKey, nonce, associatedData, ct);
  if (!clear) return failure(OpenFailure.BAD_TAG);
  let payload = null;
  const text = fromUtf8(clear);
  if (text !== null) {
    try {
      payload = JSON.parse(text);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  if (!isPlainObject(payload)) return failure(OpenFailure.MALFORMED);
  return { ok: true, payload, contentKey, from: box.from, fromKey };
}
