import * as descriptorCodec from '../data/broadcast/descriptor-codec.js';
import * as linkVerifier from '../data/broadcast/link-verifier.js';
import { keyframeIntervalMs, modes, sourceModes, sources } from '../data/broadcast/encoders.js';
import { createPreparedStore, defaultDays, maxLivePrepared, passwordChoices, preparedUntil } from '../data/broadcast/prepared-store.js';
import { groupKeyLength } from '../data/broadcast/relay-records.js';
import { toBase64Url, utf8 } from '../data/e2e/bytes.js';
import { randomPassword } from '../data/random-password.js';
import { log } from '../data/log.js';

// Broadcasts prepared before their start (feature matrix row 152; DEVICE-EXCHANGE items DW and GX item 4;
// LIVE-BROADCAST items S and AB): the broadcastId, the link pair and the outward group key are fixed now and
// kept sealed in this browser, so the link, barcode and file can be handed out days ahead. Nothing reaches
// the server before the start, and one start consumes the prepared record. Nothing here logs a password, a
// key or a whole broadcastId.

const relayLatencyMs = 2000;
const broadcastIdBytes = 16;
const maxTitle = 128;

function short(broadcastId) {
  return String(broadcastId ?? '').slice(0, 8);
}

function live(item, nowMs) {
  return Date.parse(item.until) > nowMs;
}

// The pending outward descriptor of a prepared broadcast: the producer's outward shape once started, plus
// `pending.until`; one sealed RELAY endpoint with the link group key, `auth` unless no password was chosen.
export function pendingDescriptor(prepared, endpoint) {
  const url = `https://${endpoint}/v2/b/${encodeURIComponent(prepared.broadcastId)}/stream`;
  const descriptor = { schemaVersion: 1, mode: prepared.mode };
  if (prepared.title) descriptor.title = prepared.title;
  Object.assign(descriptor, { url, isLive: true, targetLatencyMs: relayLatencyMs, keyframeIntervalMs });
  if (prepared.sourceId) descriptor.sourceId = prepared.sourceId;
  if (prepared.passwordChoice !== 'none') descriptor.auth = { scheme: 'password-v1', user: linkVerifier.linkUser };
  descriptor.pending = { until: prepared.until };
  descriptor.endpoints = [{
    transport: 'RELAY',
    url,
    mode: prepared.mode,
    seal: { v: 1, key: prepared.secrets.linkKey },
    targetLatencyMs: relayLatencyMs,
    keyframeIntervalMs,
  }];
  return descriptor;
}

// account: the control object of account-session.js (welcome, self, accountKind); read only, never posted to.
// store: createPreparedStore(). codec: descriptor-codec.js. verifier: link-verifier.js.
export function createBroadcastPrepare({
  account,
  store = createPreparedStore(),
  codec = descriptorCodec,
  verifier = linkVerifier,
  now = () => Date.now(),
  randomBytes = (length) => crypto.getRandomValues(new Uint8Array(length)),
  generatePassword = () => randomPassword(20),
  pageHost = '',
  onChange = () => {},
}) {
  const state = { items: [] };

  function refuse(reason) {
    return { ok: false, reason };
  }

  // The live prepared broadcasts without their secrets, oldest first.
  async function list() {
    const nowMs = now();
    state.items = (await store.listPrepared()).filter((item) => live(item, nowMs));
    onChange(state);
    return state.items;
  }

  async function create({ mode, sourceId, title = '', days = defaultDays, passwordChoice = 'generated', ownPassword = '' } = {}) {
    if (!modes.includes(mode)) return refuse('mode');
    if (sourceId && !(sources.includes(sourceId) && sourceModes[sourceId].includes(mode))) return refuse('mode');
    if (!passwordChoices.includes(passwordChoice)) return refuse('password-invalid');
    if (passwordChoice === 'own' && !verifier.validLinkPassword(ownPassword)) return refuse('password-invalid');
    if ((await list()).length >= maxLivePrepared) return refuse('limit');
    const createdAt = now();
    const broadcastId = toBase64Url(randomBytes(broadcastIdBytes));
    const secrets = { ownPassword: verifier.newOwnPassword(), linkKey: toBase64Url(randomBytes(groupKeyLength)) };
    if (passwordChoice === 'generated') secrets.linkPassword = generatePassword();
    if (passwordChoice === 'own') secrets.linkPassword = ownPassword;
    const record = { broadcastId, createdAt, until: preparedUntil(createdAt, days), mode, passwordChoice, secrets };
    if (sourceId) record.sourceId = sourceId;
    const cleanTitle = String(title ?? '').trim().slice(0, maxTitle);
    if (cleanTitle) record.title = cleanTitle;
    const saved = await store.savePrepared(record);
    if (!saved.ok) return refuse(saved.reason);
    log.info(`broadcast ${short(broadcastId)} prepared`);
    await list();
    return { ok: true, broadcastId, until: record.until };
  }

  // The relay host the hand-out names: the signed-in connection's public endpoint, as the producer uses.
  function endpointGap() {
    const welcome = account.welcome();
    if (!welcome || !account.self()) return { reason: 'not-connected' };
    if (account.accountKind?.() === 'guest') return { reason: 'guest-account' };
    if (!welcome.features?.includes('sealed')) return { reason: 'server-no-e2e' };
    const endpoint = welcome.publicEndpoint || pageHost;
    if (!welcome.features.includes('relay') || !endpoint) return { reason: 'no-relay' };
    return { reason: null, endpoint };
  }

  // The barcode text, the link and the `.fmsbcast` file of the pending descriptor (LIVE-BROADCAST 11.4),
  // and the link password the person passes on (absent with no password).
  async function handOff(broadcastId, { number = null } = {}) {
    const gap = endpointGap();
    if (gap.reason) return refuse(gap.reason);
    const prepared = await store.openPrepared(broadcastId);
    if (!prepared) return refuse('unknown');
    if (!live(prepared, now())) return refuse('expired');
    const descriptor = pendingDescriptor(prepared, gap.endpoint);
    const barcodeText = await codec.encodeBarcode(descriptor);
    const position = Number.isInteger(number) && number > 0
      ? number
      : (state.items.findIndex((item) => item.broadcastId === broadcastId) + 1 || 1);
    const result = {
      ok: true,
      barcodeText,
      linkText: codec.linkText(barcodeText),
      fileName: `broadcast_${position}${codec.fileExtension}`,
      fileType: codec.fileMime,
      fileBytes: utf8(JSON.stringify(descriptor)),
    };
    if (prepared.secrets.linkPassword) result.password = prepared.secrets.linkPassword;
    return Object.freeze(result);
  }

  // Nothing is on the server yet: dropping the record is the whole revocation.
  async function revoke(broadcastId) {
    const gone = await store.removePrepared(broadcastId);
    if (gone) log.info(`prepared broadcast ${short(broadcastId)} revoked`);
    await list();
    return gone ? { ok: true } : refuse('unavailable');
  }

  // The record with its secrets for producer.start({ prepared }); consume() after the start succeeded.
  async function takeForStart(broadcastId) {
    const prepared = await store.openPrepared(broadcastId);
    if (!prepared) return refuse('unknown');
    if (!live(prepared, now())) {
      await store.removePrepared(broadcastId);
      await list();
      return refuse('expired');
    }
    return Object.freeze({
      ok: true,
      prepared,
      async consume() {
        const gone = await store.removePrepared(broadcastId);
        await list();
        return gone;
      },
    });
  }

  // One start consumes the prepared record; a refused start keeps it for another try.
  async function start({ producer, broadcastId, source = null, file = null }) {
    const taken = await takeForStart(broadcastId);
    if (!taken.ok) return taken;
    const { prepared } = taken;
    const result = await producer.start({ source: source ?? prepared.sourceId, mode: prepared.mode, file, title: prepared.title ?? '', prepared });
    if (result?.ok) await taken.consume();
    return result;
  }

  async function purge() {
    const removed = await store.purgeExpired(now());
    await list();
    return removed;
  }

  return Object.freeze({ state, list, create, handOff, revoke, takeForStart, start, purge });
}
