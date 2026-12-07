import { concat, fromUtf8, utf8 } from '../e2e/bytes.js';

// The hand-off forms of a broadcast descriptor (LIVE-BROADCAST 11 section 4): the FMSBCAST1 barcode text,
// the .fmsbcast file and the intent link, in exactly the shape FMS_Win writes. This module only parses;
// whether the descriptor is playable is decided by the receiver side (app/broadcast-endpoint.js).

export const barcodePrefix = 'FMSBCAST1:';
export const maxFileBytes = 65536;
export const fileMime = 'application/vnd.fms.bcast+json';
export const fileExtension = '.fmsbcast';
export const fallbackPage = 'https://serzhyale.github.io/FastMediaSorter_mob_v2/broadcast-import.html';

const intentTail = '#Intent;scheme=fmsbcast;package=com.sza.fastmediasorter;S.browser_fallback_url=';
const linkForms = ['intent://import?', 'fmsbcast://import?', 'fmsbcast://live?'];
const payloadField = 'payload=';
// Standard Base64 with padding, as .NET Convert.ToBase64String writes it.
const standardBase64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
// The gzip of at most maxFileBytes of JSON, in Base64, with room for an incompressible worst case.
const maxBarcodeText = barcodePrefix.length + Math.ceil((maxFileBytes + 1024) / 3) * 4;
const gzipHeaderAndTrailer = 18;

const refuse = (reason) => ({ ok: false, reason });

let gzipCrcTable = null;

// CRC-32 of gzip (reflected 0xEDB88320), to tie the trailer to everything that was inflated.
function gzipCrc(bytes) {
  if (!gzipCrcTable) {
    gzipCrcTable = new Uint32Array(256);
    for (let index = 0; index < 256; index += 1) {
      let value = index;
      for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
      gzipCrcTable[index] = value >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) crc = (crc >>> 8) ^ gzipCrcTable[(crc ^ bytes[index]) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

const littleEndian32 = (bytes, at) => (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;

function toStandardBase64(bytes) {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index]);
  return btoa(binary);
}

function fromStandardBase64(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

// null when the output passes `limit`; the stream is cancelled at that point, so a gzip bomb stops early.
async function transformed(bytes, transform, limit) {
  const reader = new Blob([bytes]).stream().pipeThrough(transform).getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return concat(...parts);
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
}

function parseJson(bytes) {
  const text = fromUtf8(bytes);
  if (text === null) return refuse('not-utf8');
  return parseJsonText(text);
}

function parseJsonText(text) {
  let descriptor;
  try {
    descriptor = JSON.parse(text.replace(/^﻿/, ''));
  } catch (error) {
    if (error instanceof SyntaxError) return refuse('not-json');
    throw error;
  }
  if (descriptor === null || typeof descriptor !== 'object' || Array.isArray(descriptor)) return refuse('not-object');
  return { ok: true, descriptor };
}

export async function encodeBarcode(descriptor) {
  const json = utf8(JSON.stringify(descriptor));
  if (json.length > maxFileBytes) throw new RangeError('a descriptor is at most 65536 bytes of JSON');
  return barcodePrefix + toStandardBase64(await transformed(json, new CompressionStream('gzip'), Infinity));
}

// { ok: true, descriptor } or { ok: false, reason }. One gzip member, nothing after it, at most
// maxFileBytes once inflated.
export async function decodeBarcode(text) {
  if (typeof text !== 'string') return refuse('not-barcode');
  const trimmed = text.trim();
  if (!trimmed.startsWith(barcodePrefix)) return refuse('not-barcode');
  const body = trimmed.slice(barcodePrefix.length);
  if (trimmed.length > maxBarcodeText || !standardBase64.test(body)) return refuse('bad-base64');
  const packed = fromStandardBase64(body);
  if (packed.length < gzipHeaderAndTrailer || packed[0] !== 0x1f || packed[1] !== 0x8b || packed[2] !== 0x08) return refuse('not-gzip');
  let clear;
  try {
    clear = await transformed(packed, new DecompressionStream('gzip'), maxFileBytes);
  } catch (error) {
    // Engines raise different errors for a damaged stream (a TypeError, a zlib error); each one only
    // means this barcode is refused, so its kind is not inspected.
    return refuse('corrupt');
  }
  if (clear === null) return refuse('too-large');
  // A second member or trailing bytes leave a trailer that does not describe the whole output.
  const end = packed.length;
  if (littleEndian32(packed, end - 4) !== clear.length || littleEndian32(packed, end - 8) !== gzipCrc(clear)) return refuse('corrupt');
  return parseJson(clear);
}

// Plain JSON or FMSBCAST1 text, as pasted or read from a .fmsbcast file.
export async function readDescriptorText(text) {
  if (typeof text !== 'string') return refuse('unknown-format');
  const trimmed = text.replace(/^﻿/, '').trim();
  if (trimmed.startsWith(barcodePrefix)) return decodeBarcode(trimmed);
  if (!trimmed.startsWith('{')) return refuse('unknown-format');
  if (utf8(trimmed).length > maxFileBytes) return refuse('too-large');
  return parseJsonText(trimmed);
}

export async function readDescriptorFile(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (data.length > maxFileBytes) return refuse('too-large');
  const text = fromUtf8(data);
  if (text === null) return refuse('not-utf8');
  return readDescriptorText(text);
}

export function linkText(barcodeText) {
  const payload = encodeURIComponent(barcodeText);
  return `intent://import?${payloadField}${payload}${intentTail}${encodeURIComponent(`${fallbackPage}#${payloadField}${payload}`)};end`;
}

// The intent link and the two fmsbcast:// forms; the payload is decoded once and must be FMSBCAST1 text.
export async function readLink(text) {
  if (typeof text !== 'string') return refuse('not-link');
  const trimmed = text.trim();
  const form = linkForms.find((prefix) => trimmed.slice(0, prefix.length).toLowerCase() === prefix);
  if (!form) return refuse('not-link');
  const rest = trimmed.slice(form.length);
  const hashAt = rest.indexOf('#');
  if (form.startsWith('intent:') && (hashAt < 0 || !rest.slice(hashAt).includes(';scheme=fmsbcast;'))) return refuse('not-link');
  const query = hashAt < 0 ? rest : rest.slice(0, hashAt);
  const field = query.split('&').find((part) => part.startsWith(payloadField));
  if (!field) return refuse('not-link');
  let barcode;
  try {
    barcode = decodeURIComponent(field.slice(payloadField.length));
  } catch (error) {
    if (error instanceof URIError) return refuse('not-link');
    throw error;
  }
  if (!barcode.startsWith(barcodePrefix)) return refuse('not-barcode');
  return decodeBarcode(barcode);
}
