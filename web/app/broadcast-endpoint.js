import { fromBase64Url } from '../data/e2e/bytes.js';
import { boxContext, openBox } from '../data/e2e/sealed-box.js';
import { groupKeyLength } from '../data/broadcast/relay-records.js';
import { relayPath } from '../data/broadcast/relay-listen.js';

// Which endpoint of a broadcast record this page plays, and with what (LIVE-BROADCAST 3, items D, M, Q,
// S, V, W; DEVICE-EXCHANGE 6.3, 7.7, items DK, DP, EI, FO). A page plays a sealed `RELAY` endpoint of its
// own server only: no LAN, RTSP or `TUNNEL` endpoint, no unsealed relay, no relay of another deployment.
// Every refusal is a reason id the view turns into words.

export const supportedSchema = 1;
export const relayLatencyMs = 2000;
export const defaultKeyframeIntervalMs = 2000;
const modeKinds = Object.freeze({ AUDIO_ONLY: 'audio', VIDEO_AUDIO: 'video', VIDEO_ONLY: 'video' });
const relayPathPattern = /^\/v2\/b\/([^/]+)\/stream$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function descriptorOf(record) {
  const value = record?.descriptor;
  if (isPlainObject(value)) return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return isPlainObject(parsed) ? parsed : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

// `host:port` with the port written out, the host in lower case; null for anything else.
export function authorityOf(text, defaultPort = 443) {
  if (typeof text !== 'string' || !text) return null;
  try {
    const url = new URL(`https://${text}`);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    return `${url.hostname.toLowerCase()}:${url.port || defaultPort}`;
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

// Item W: a missing transport is read from a plain rtsp or http scheme; anything else is skipped.
function transportOf(endpoint) {
  if (typeof endpoint.transport === 'string' && endpoint.transport) return endpoint.transport.toUpperCase();
  const scheme = typeof endpoint.url === 'string' ? endpoint.url.split(':')[0].toLowerCase() : '';
  if (scheme === 'rtsp') return 'RTSP';
  if (scheme === 'http') return 'HTTP';
  return null;
}

function positive(value) {
  return Number.isFinite(value) && value > 0 ? value : null;
}

// record: a directory broadcast record. publicEndpoint: `welcome.publicEndpoint` of this page's control
// stream; pageHost: `location.host`. Returns { ok: true, ... } or { ok: false, reason }.
export function readBroadcast({ record, publicEndpoint, pageHost }) {
  const descriptor = descriptorOf(record);
  if (!descriptor) return { ok: false, reason: 'no-relay' };
  const schema = descriptor.schemaVersion ?? 1;
  if (!Number.isInteger(schema) || schema > supportedSchema) return { ok: false, reason: 'format-unsupported' };
  const topMode = typeof descriptor.mode === 'string' ? descriptor.mode : (typeof record.mode === 'string' ? record.mode : '');
  // Item W: a descriptor with no `endpoints` list is one endpoint made of its root members.
  const endpoints = Array.isArray(descriptor.endpoints) ? descriptor.endpoints : [descriptor];
  const own = new Set([authorityOf(publicEndpoint), authorityOf(pageHost)].filter(Boolean));
  let refusal = 'no-relay';
  for (const endpoint of endpoints) {
    if (!isPlainObject(endpoint) || typeof endpoint.url !== 'string') continue;
    if (transportOf(endpoint) !== 'RELAY') continue;
    let url;
    try {
      url = new URL(endpoint.url);
    } catch (error) {
      if (error instanceof TypeError) continue;
      throw error;
    }
    const match = relayPathPattern.exec(url.pathname);
    if (url.protocol !== 'https:' || !match || match[1] !== encodeURIComponent(record.broadcastId)) continue;
    // Item DP: no clear fallback through the server. An endpoint whose seal version is unknown is skipped (item Q).
    if (!isPlainObject(endpoint.seal)) {
      if (refusal === 'no-relay') refusal = 'unsealed';
      continue;
    }
    if (endpoint.seal.v !== 1) continue;
    // Item FO: the relay of the server this page is connected to, by the same path on the page's own origin.
    if (!own.has(`${url.hostname.toLowerCase()}:${url.port || 443}`)) {
      refusal = 'other-server';
      continue;
    }
    const mode = typeof endpoint.mode === 'string' && endpoint.mode ? endpoint.mode : topMode;
    const kind = modeKinds[mode];
    if (!kind) return { ok: false, reason: 'mode' };
    const auth = isPlainObject(descriptor.auth) ? descriptor.auth : null;
    const pending = isPlainObject(descriptor.pending) && typeof descriptor.pending.until === 'string' ? descriptor.pending.until : null;
    return Object.freeze({
      ok: true,
      broadcastId: record.broadcastId,
      mode,
      kind,
      path: relayPath(record.broadcastId),
      // Item V: a `RELAY` endpoint's own value, else the transport's 2000; the top level is not read for it.
      targetLatencyMs: positive(endpoint.targetLatencyMs) ?? relayLatencyMs,
      keyframeIntervalMs: positive(endpoint.keyframeIntervalMs) ?? defaultKeyframeIntervalMs,
      protectedBy: auth ? Object.freeze({ known: auth.scheme === 'password-v1', user: typeof auth.user === 'string' ? auth.user : '' }) : null,
      pendingUntil: pending,
    });
  }
  return { ok: false, reason: refusal };
}

// Item DK: the record's box, context `broadcast:<broadcastId>`, from a trusted sender. Returns
// { ok: true, groupKeys, credentials } or { ok: false } - a box this device cannot open is `sealed-failed`.
export async function openBroadcastKeys({ record, self, trusts }) {
  if (!self || !isPlainObject(record?.sealed)) return { ok: false };
  const opened = await openBox({ box: record.sealed, context: boxContext.broadcast(record.broadcastId), self, trusts });
  if (!opened.ok) return { ok: false };
  const relayKey = fromBase64Url(opened.payload.relayKey);
  if (!relayKey || relayKey.length !== groupKeyLength) return { ok: false };
  const pair = isPlainObject(opened.payload.credentials) ? opened.payload.credentials : null;
  // Item EI: the pair is written `user`; `username` is accepted.
  const user = typeof pair?.user === 'string' ? pair.user : (typeof pair?.username === 'string' ? pair.username : null);
  const credentials = user !== null && typeof pair.password === 'string' ? Object.freeze({ user, password: pair.password }) : null;
  return { ok: true, groupKeys: [relayKey], credentials };
}

// Basic inside TLS at the relay (DEVICE-EXCHANGE item BF); UTF-8 bytes, base64.
export function basicAuthorization(user, password) {
  const bytes = new TextEncoder().encode(`${user}:${password}`);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}
