import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { helpEntries } from '../web/app/help.js';
import { missingHelpTexts } from '../web/app/help-text.js';
import { createRadioPlayer, FIRST_CONNECT_TIMEOUT_MS } from '../web/app/stream-radio-player.js';
import {
  BUFFER_AHEAD_SEC,
  createAdaptiveStepDownController,
  createVideoStreamPlayer,
  EVICT_BEHIND_SEC,
  MIN_LIVE_RELOAD_MS,
} from '../web/app/stream-video-player.js';
import { computeStreamFacets, filterAndSortStreams } from '../web/app/streams-filter.js';
import {
  buildFailureReport,
  classifyFailureCode,
  classifyTransportCategory,
  resolveChannelOwnership,
  resolveFailureActions,
} from '../web/app/streams-failure.js';
import { createStreamsSession } from '../web/app/streams-session.js';
import { getStreamsStrings, missingStreamsKeys } from '../web/app/streams-strings.js';
import { createStreamsView } from '../web/ui/streams-view.js';
import { getStrings, localeCodes } from '../web/app/strings.js';
import { surfaces } from '../web/app/surfaces.js';
import { createTsMuxer } from '../web/data/broadcast/ts-mux.js';
import { parseHlsManifest, resolveHlsUrl, selectTrackByPreference, selectVariantBySemantics } from '../web/data/hls-parser.js';
import { createIcyDemuxer, openIcyRadioFetch, parseIcyMetadataBlock, parseIcyMetaint } from '../web/data/icy-reader.js';
import { inspectIsoBmff } from '../web/data/mp4-inspector.js';
import {
  exportExtendedM3u8,
  fetchPlaylistUrl,
  MAX_PLAYLIST_BYTES,
  MAX_REFERRER_LENGTH,
  MAX_USER_AGENT_LENGTH,
  normalizeDuplicateKey,
  parseUserPlaylist,
  sanitizePlaylistHeaderValue,
} from '../web/data/playlist-parser.js';
import {
  assembleStreamToMp4,
  buildSafeMp4Filename,
  muxSamplesToMp4,
  saveAssembledMp4,
  validateAssembledMp4,
} from '../web/data/stream-mp4-assembler.js';
import {
  BROWSER_CATALOG_URL,
  classifyStreamMediaKind,
  fetchStreamCatalog,
  normalizeCategory,
  normalizeCountry,
  normalizeLanguage,
  parseCatalogZip,
  parseStreamsCsv,
  resolveFaviconRect,
} from '../web/data/streams-catalog.js';
import { channelIdentityKey, createStreamsStore, QUALITY_MEMORY_MAX_ENTRIES, QUALITY_MEMORY_TTL_MS } from '../web/data/streams-store.js';

let passed = 0;

async function check(name, fn) {
  await fn();
  passed += 1;
}

function concatBytes(parts) {
  const total = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function makeFakeTimers() {
  let nowMs = 100000;
  let nextId = 1;
  const tasks = new Map();
  return {
    timers: {
      setTimeout(fn, ms) {
        const id = nextId++;
        tasks.set(id, { at: nowMs + ms, fn });
        return id;
      },
      clearTimeout(id) {
        tasks.delete(id);
      },
      now: () => nowMs,
    },
    advance(ms) {
      nowMs += ms;
      for (;;) {
        const due = [...tasks.entries()]
          .filter(([, t]) => t.at <= nowMs)
          .sort((a, b) => a[1].at - b[1].at);
        if (due.length === 0) break;
        const [id, t] = due[0];
        tasks.delete(id);
        t.fn();
      }
    },
  };
}

function makeFakeMedia({ canHls = false } = {}) {
  const listeners = new Map();
  let currentSrc = '';
  return {
    currentTime: 0,
    buffered: { length: 0, end: () => 0 },
    duration: Number.NaN,
    canPlayType: (mime) => (canHls && mime.includes('mpegurl') ? 'maybe' : ''),
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
    },
    removeEventListener(name, fn) {
      listeners.get(name)?.delete(fn);
    },
    emit(name) {
      for (const fn of [...(listeners.get(name) ?? [])]) fn();
    },
    set src(v) { currentSrc = v; },
    get src() { return currentSrc; },
    removeAttribute(attr) { if (attr === 'src') currentSrc = ''; },
    load() {},
    pause() {},
    play() { return Promise.resolve(); },
  };
}

function makeFakeSink() {
  return {
    inits: [],
    appends: [],
    evicts: [],
    closed: false,
    async open() { return true; },
    init(track, mime, bytes) {
      this.inits.push({ track, mime, bytes });
      return 'ok';
    },
    append(track, bytes) {
      this.appends.push({ track, bytes });
    },
    evict(before) {
      this.evicts.push(before);
    },
    close() {
      this.closed = true;
    },
  };
}

async function flushMicrotasks(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function makeFakeAdtsFrame() {
  // ADTS AAC-LC (objectType 2), 48 kHz (rateIndex 3), stereo (channels 2), 11 bytes total (7 header + 4 payload).
  return Uint8Array.of(0xff, 0xf1, 0x4c, 0x80, 0x01, 0x7f, 0xfc, 0x21, 0x10, 0x04, 0x60);
}

function makeFakeAudioTsSegment() {
  const muxer = createTsMuxer({ video: false, audio: true });
  return concatBytes([muxer.header(), muxer.audio(makeFakeAdtsFrame(), 0)]);
}

function makeFakeMp4Bytes() {
  const sps = Uint8Array.of(0x67, 0x42, 0xc0, 0x1e, 0xd9, 0x01, 0x41, 0xfb, 0x01, 0x10);
  const pps = Uint8Array.of(0x68, 0xce, 0x3c, 0x80);
  const idr = Uint8Array.of(0x65, 0x88, 0x84, 0x21, 0xa0);
  return muxSamplesToMp4({
    video: { sps, pps, samples: [{ duration: 3000, key: true, data: Uint8Array.of(0, 0, 0, 5, ...idr) }] },
  });
}

function makeFakeTsSegment() {
  const sps = Uint8Array.of(0x67, 0x42, 0xc0, 0x1e, 0xd9, 0x01, 0x41, 0xfb, 0x01, 0x10);
  const pps = Uint8Array.of(0x68, 0xce, 0x3c, 0x80);
  const idr = Uint8Array.of(0x65, 0x88, 0x84, 0x21, 0xa0);
  const pFrame = Uint8Array.of(0x41, 0x9a, 0x22, 0x10);
  const annexB1 = concatBytes([Uint8Array.of(0, 0, 0, 1), sps, Uint8Array.of(0, 0, 0, 1), pps, Uint8Array.of(0, 0, 0, 1), idr]);
  const annexB2 = concatBytes([Uint8Array.of(0, 0, 0, 1), pFrame]);
  const muxer = createTsMuxer({ video: true, audio: false });
  return concatBytes([
    muxer.header(),
    muxer.video(annexB1, 0, true),
    muxer.video(annexB2, 33333, false),
  ]);
}

function encodeIcyStream(chunks, metaint) {
  const parts = [];
  for (const item of chunks) {
    parts.push(item.audio);
    if (item.title === null) {
      parts.push(Uint8Array.of(0));
    } else if (item.title !== undefined) {
      const text = `StreamTitle='${item.title}';`;
      const raw = new TextEncoder().encode(text);
      const units = Math.ceil(raw.byteLength / 16);
      const padded = new Uint8Array(1 + units * 16);
      padded[0] = units;
      padded.set(raw, 1);
      parts.push(padded);
    }
  }
  return concatBytes(parts);
}

// --- F098: STREAM-BANK 2.16 ---
await check('F098: STREAM-BANK browser route, CORS fetch, cancellable 404 retry and failure preservation', async () => {
  assert.equal(
    BROWSER_CATALOG_URL,
    'https://raw.githubusercontent.com/SerZhyAle/FastMediaSorter_mob_v2/delivery-web-v1/stream-catalog.zip',
  );
  const calls = [];
  const res429 = await fetchStreamCatalog({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: false, status: 429 };
    },
  });
  assert.equal(res429.ok, false);
  assert.equal(res429.status, 429);
  assert.equal(calls[0].init.mode, 'cors');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(calls[0].init.cache, 'no-store');

  const ac = new AbortController();
  let attempts = 0;
  const abortedRes = await fetchStreamCatalog({
    fetchImpl: async () => {
      attempts += 1;
      return { ok: false, status: 404 };
    },
    signal: ac.signal,
    sleep: async () => {
      ac.abort();
      return false;
    },
  });
  assert.equal(attempts, 1);
  assert.equal(abortedRes.reason, 'aborted');
});

await check('F098: RFC-4180 CSV parser handles reordered headers, escapes, newlines, favicon 0/overflow and tri-state is_live', () => {
  const csv = [
    '"url","extra_col","name","media_kind","favicon_index","is_live","country","language","category","topic","access"',
    '"https://radio.example/live.mp3","ignored","Station ""One"", FM","","0","","US;CA","en,deutsch","Radio (SomaFM)","UnknownTopic","geo"',
    '"https://tv.example/stream.m3u8","x","Line1\nLine2","AUDIO","-5","TRUE","uk","xx","Webcam","Jazz",""',
    '"https://missing-name.example/a","","   ","","","","","","",""',
    '"ftp://bad-scheme.example/a","","Bad Scheme","","","","","","",""',
  ].join('\r\n');
  const rows = parseStreamsCsv(csv);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].title, 'Station "One", FM');
  assert.equal(rows[0].mediaKind, 'AUDIO');
  assert.equal(rows[0].faviconIndex, 0);
  assert.equal(rows[0].isLive, null);
  assert.equal(rows[0].country, '');
  assert.equal(rows[0].language, 'english,german');
  assert.equal(rows[0].category, 'Radio');
  assert.equal(rows[0].topic, 'General');
  assert.equal(rows[0].access, 'geo');

  assert.equal(rows[1].title, 'Line1\nLine2');
  assert.equal(rows[1].mediaKind, 'AUDIO'); // declared kind wins over .m3u8
  assert.equal(rows[1].faviconIndex, null);
  assert.equal(rows[1].isLive, true);
  assert.equal(rows[1].country, 'GB');
  assert.equal(rows[1].language, 'english');
  assert.equal(rows[1].category, 'Webcam');
  assert.equal(rows[1].topic, 'Jazz');
  assert.equal(classifyStreamMediaKind('https://x.example/live.m3u8?token=1', ''), 'VIDEO');
  assert.equal(classifyStreamMediaKind('rtsp://cam.example/live', ''), 'RTSP');
  assert.equal(normalizeCategory('Open movies'), 'On-demand video');
  assert.equal(normalizeCountry('US;CA'), '');
  assert.equal(normalizeLanguage('  '), '');
});

async function resolveContractsRoot() {
  if (process.env.SZA_CONTRACTS_ROOT) return process.env.SZA_CONTRACTS_ROOT;
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const claudeText = await fs.readFile(path.join(repoRoot, 'CLAUDE.md'), 'utf8');
  const match = claudeText.match(/catalog at `([^`]+)`/);
  if (!match) throw new Error('STREAM-BANK/USER-PLAYLIST: cannot locate contracts catalog (set SZA_CONTRACTS_ROOT)');
  return match[1];
}

await check('F098: replay catalog-sheet-over-cap.zip and coords-stale-index.json bounds safety', async () => {
  const vecDir = path.join(await resolveContractsRoot(), 'stream-catalog', 'vectors', 'artwork');
  const overCapZip = new Uint8Array(await fs.readFile(path.join(vecDir, 'catalog-sheet-over-cap.zip')));
  const parsed = await parseCatalogZip(overCapZip);
  assert.equal(parsed.ok, true);
  assert.ok(parsed.entries.length > 0);
  assert.equal(parsed.atlasBytes, null);
  assert.equal(parsed.atlasDroppedReason, 'atlas-over-cap');

  const coords = JSON.parse(await fs.readFile(path.join(vecDir, 'coords-stale-index.json'), 'utf8'));
  const atlasW = 512;
  const atlasH = 32;
  assert.deepEqual(resolveFaviconRect(0, atlasW, atlasH), { x: 0, y: 0, width: 32, height: 32 });
  for (const val of Object.values(coords)) {
    if (val === 0) assert.ok(resolveFaviconRect(val, atlasW, atlasH) !== null);
    else assert.equal(resolveFaviconRect(val, atlasW, atlasH), null);
  }
});

await check('F098: non-destructive catalog merge preserves user rows, pins and sort order; filter & reorder', async () => {
  const store = createStreamsStore({ idbFactory: null });
  const m1 = await store.addManual({ title: 'My Radio', url: 'https://shared.example/stream.mp3' });
  assert.equal(m1.ok, true);
  await store.mergeCatalog([
    { title: 'Catalog Shadow', url: 'https://shared.example/stream.mp3', mediaKind: 'AUDIO', category: 'Radio', topic: 'Jazz', language: 'english', country: 'US', faviconIndex: 1 },
    { title: 'Cat A', url: 'https://a.example/a.mp3', mediaKind: 'AUDIO', category: 'Radio', topic: 'Rock', language: 'english,german', country: 'DE', faviconIndex: 0 },
    { title: 'Cat B', url: 'https://b.example/b.m3u8', mediaKind: 'VIDEO', category: 'Live TV', topic: 'News', language: 'ukrainian', country: 'UA', faviconIndex: null },
  ]);
  let all = (await store.loadAll()).sources;
  assert.equal(all.length, 3);
  assert.equal(all.find((r) => r.url === 'https://shared.example/stream.mp3').sourceOrigin, 'MANUAL');

  const catA = all.find((r) => r.url === 'https://a.example/a.mp3');
  const catB = all.find((r) => r.url === 'https://b.example/b.m3u8');
  await store.pinToTop(catA.id);
  await store.pinToTop(catB.id);
  await store.reorderPinned([catA.id, catB.id]);

  // Catalog refresh drops Cat B, updates Cat A, keeps Cat A pin
  await store.mergeCatalog([
    { title: 'Cat A Updated', url: 'https://a.example/a.mp3', mediaKind: 'AUDIO', category: 'Radio', topic: 'Rock', language: 'german', country: 'DE', faviconIndex: 2 },
  ]);
  all = (await store.loadAll()).sources;
  assert.equal(all.length, 2);
  const updatedA = all.find((r) => r.url === 'https://a.example/a.mp3');
  assert.equal(updatedA.title, 'Cat A Updated');
  assert.equal(updatedA.pinned, true);

  const facets = computeStreamFacets(all);
  assert.deepEqual(facets.languages, ['german']);
  assert.equal(filterAndSortStreams(all, { language: 'german', pinnedOnly: true }).length, 1);
});

// --- F102: USER-PLAYLIST 0.15 ---
await check('F102: replay all 5 USER-PLAYLIST catalog vectors', async () => {
  const vecDir = path.join(await resolveContractsRoot(), 'user-playlist', 'vectors');
  const ext = parseUserPlaylist({
    text: await fs.readFile(path.join(vecDir, 'valid-extended.m3u8'), 'utf8'),
    filename: 'valid-extended.m3u8',
  });
  assert.equal(ext.status, 'Ok');
  assert.equal(ext.entries.length, 3);
  assert.deepEqual(ext.entries.map((e) => e.mediaKind), ['AUDIO', 'VIDEO', 'RTSP']);

  const hlsEntry = parseUserPlaylist({
    text: await fs.readFile(path.join(vecDir, 'valid-extended-hls-entry.m3u8'), 'utf8'),
    filename: 'valid-extended-hls-entry.m3u8',
  });
  assert.equal(hlsEntry.status, 'Ok');
  assert.equal(hlsEntry.entries.length, 3);

  const hlsManifest = parseUserPlaylist({
    text: await fs.readFile(path.join(vecDir, 'hls-manifest-rejection.m3u8'), 'utf8'),
    filename: 'hls-manifest-rejection.m3u8',
  });
  assert.equal(hlsManifest.status, 'HlsManifest');
  assert.equal(hlsManifest.entries.length, 0);

  const jsonCarrier = parseUserPlaylist({
    text: await fs.readFile(path.join(vecDir, 'valid-playlist.sza-playlist.json'), 'utf8'),
    filename: 'valid-playlist.sza-playlist.json',
  });
  assert.equal(jsonCarrier.status, 'JsonCarrierUnread');
  assert.equal(jsonCarrier.entries.length, 0);

  const rich = parseUserPlaylist({
    text: await fs.readFile(path.join(vecDir, 'valid-rich-attributes-headers.m3u8'), 'utf8'),
    filename: 'valid-rich-attributes-headers.m3u8',
  });
  assert.equal(rich.status, 'Ok');
  assert.equal(rich.entries.length, 3);
  assert.equal(rich.ignoredHeaders, 1);
  assert.equal(rich.entries[0].title, 'World News HD');
  assert.equal(rich.entries[0].tvgId, 'news.hd.01');
  assert.equal(rich.entries[0].category, 'News, Live');
  assert.equal(rich.entries[0].httpUserAgent, 'StreamsPlayerTest/1.0 (Desktop)');
  assert.equal(rich.entries[0].httpReferrer, 'https://portal.example.test/watch');
  assert.equal(rich.entries[1].title, 'Jazz Radio');
  assert.equal(rich.entries[1].tvgId, 'music.jazz');
  assert.equal(rich.entries[1].category, 'Music');
  assert.equal(rich.entries[1].httpUserAgent, null);
  assert.equal(rich.entries[1].httpReferrer, 'https://music.example.test/player');
  assert.equal(rich.entries[2].title, 'Plain Fallback Station');
  assert.equal(rich.entries[2].tvgId, null);
  assert.equal(rich.entries[2].category, null);
  assert.equal(rich.entries[2].httpUserAgent, null);
  assert.equal(rich.entries[2].httpReferrer, null);
});

await check('F102: USER-PLAYLIST 0.15 header validation, scoping, storage and privacy-by-default export', async () => {
  assert.equal(sanitizePlaylistHeaderValue('a'.repeat(MAX_USER_AGENT_LENGTH), MAX_USER_AGENT_LENGTH).ok, true);
  assert.equal(sanitizePlaylistHeaderValue('a'.repeat(MAX_USER_AGENT_LENGTH + 1), MAX_USER_AGENT_LENGTH).ok, false);
  assert.equal(sanitizePlaylistHeaderValue('b'.repeat(MAX_REFERRER_LENGTH), MAX_REFERRER_LENGTH).ok, true);
  assert.equal(sanitizePlaylistHeaderValue('b'.repeat(MAX_REFERRER_LENGTH + 1), MAX_REFERRER_LENGTH).ok, false);
  assert.equal(sanitizePlaylistHeaderValue('   ', MAX_USER_AGENT_LENGTH).ok, false);
  assert.equal(sanitizePlaylistHeaderValue('bad\u0000nul', MAX_USER_AGENT_LENGTH).ok, false);
  assert.equal(sanitizePlaylistHeaderValue('bad\ttab', MAX_USER_AGENT_LENGTH).ok, false);
  assert.equal(sanitizePlaylistHeaderValue('bad\u007fdel', MAX_USER_AGENT_LENGTH).ok, false);
  assert.equal(sanitizePlaylistHeaderValue('  TrimmedUA/2.0  ', MAX_USER_AGENT_LENGTH).value, 'TrimmedUA/2.0');

  const parsed = parseUserPlaylist({
    text: [
      '#EXTM3U',
      '#EXTINF:-1 TVG-ID="id.one" GROUP-TITLE="Group One",First',
      '#EXTVLCOPT:http-user-agent=FirstUA/1.0',
      '#extvlcopt:http-user-agent=  SecondUA/2.0  ',
      '#EXTVLCOPT:http-user-agent=Bad\tTrailingInvalid',
      '#EXTVLCOPT:http-referrer=https://ref.example/one',
      'https://one.example/live.m3u8',
      '#EXTVLCOPT:http-user-agent=MustNotLeakFromInvalid',
      'ftp://invalid.example/stream',
      '#EXTVLCOPT:http-referrer=https://must-not-leak-from-dup.example/',
      'https://one.example/live.m3u8',
      '#EXTINF:-1,Clean Next',
      'https://two.example/live.mp3',
    ].join('\n'),
  });
  assert.equal(parsed.status, 'Ok');
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.invalid, 1);
  assert.equal(parsed.skipped, 1);
  assert.equal(parsed.ignoredHeaders, 1);
  assert.equal(parsed.entries[0].tvgId, 'id.one');
  assert.equal(parsed.entries[0].httpUserAgent, 'SecondUA/2.0');
  assert.equal(parsed.entries[0].httpReferrer, 'https://ref.example/one');
  assert.equal(parsed.entries[1].httpUserAgent, null);
  assert.equal(parsed.entries[1].httpReferrer, null);

  const store = createStreamsStore({ idbFactory: null });
  await store.importPlaylistEntries(parsed.entries);
  const stored = (await store.loadAll()).sources;
  const firstStored = stored.find((r) => r.url === 'https://one.example/live.m3u8');
  assert.equal(firstStored.tvgId, 'id.one');
  assert.equal(firstStored.httpUserAgent, 'SecondUA/2.0');
  assert.equal(firstStored.httpReferrer, 'https://ref.example/one');

  const sanitizedRows = [{
    title: 'Show\r\nName',
    url: 'https://one.example/live.m3u8',
    category: 'News "HD"\nLive',
    tvgId: 'id."01"\r\n',
    httpUserAgent: 'SecondUA/2.0',
    httpReferrer: 'https://ref.example/one',
  }];
  const defaultExport = exportExtendedM3u8(sanitizedRows);
  assert.ok(defaultExport.includes('#EXTINF:-1 tvg-id="id.01" group-title="News HD Live",Show Name\nhttps://one.example/live.m3u8'));
  assert.equal(defaultExport.includes('#EXTVLCOPT:'), false);

  const optInExport = exportExtendedM3u8(sanitizedRows, { includeCustomHeaders: true });
  assert.ok(optInExport.includes('#EXTVLCOPT:http-user-agent=SecondUA/2.0\n'));
  assert.ok(optInExport.includes('#EXTVLCOPT:http-referrer=https://ref.example/one\n'));
});

await check('F102: USER-PLAYLIST 0.14 section 11 exact duplicate key, skipped vs duplicate counts, 32 MiB and media-stream refusal', async () => {
  assert.equal(normalizeDuplicateKey('HTTP://EXAMPLE.test:80'), normalizeDuplicateKey('http://example.test/'));
  assert.notEqual(normalizeDuplicateKey('https://example.test/'), normalizeDuplicateKey('http://example.test/'));
  assert.notEqual(normalizeDuplicateKey('https://example.test/live'), normalizeDuplicateKey('https://example.test/live/'));
  assert.notEqual(normalizeDuplicateKey('https://example.test/Live'), normalizeDuplicateKey('https://example.test/live'));
  assert.notEqual(normalizeDuplicateKey('https://example.test/p?a=1&b=2'), normalizeDuplicateKey('https://example.test/p?b=2&a=1'));
  assert.notEqual(normalizeDuplicateKey('https://example.test/p#A'), normalizeDuplicateKey('https://example.test/p#a'));
  assert.notEqual(normalizeDuplicateKey('https://u1@example.test/p'), normalizeDuplicateKey('https://u2@example.test/p'));
  assert.equal(normalizeDuplicateKey('rtsp://CAM.example:554/live'), 'rtsp://cam.example/live');

  const store = createStreamsStore({ idbFactory: null });
  await store.addManual({ title: 'First Spelling', url: 'HTTP://EXAMPLE.test:80' });
  const parsed = parseUserPlaylist({
    text: [
      '#EXTM3U',
      '#EXTINF:-1 group-title="Rock, Pop",Stored Match',
      'http://example.test/',
      '#EXTINF:-1,Dup Spelling In File',
      'HTTP://example.test',
      '#EXTINF:-1,Fresh Channel',
      'https://fresh.example/Stream?x=1',
    ].join('\n'),
  });
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.entries[0].title, 'Stored Match');
  assert.equal(parsed.skipped, 1);

  const merged = await store.importPlaylistEntries(parsed.entries);
  assert.equal(merged.duplicate, 1);
  assert.equal(merged.added, 1);
  const rows = (await store.loadAll()).sources;
  assert.equal(rows.find((r) => r.title === 'First Spelling').url, 'HTTP://EXAMPLE.test:80');
  assert.equal(rows.find((r) => r.title === 'Fresh Channel').url, 'https://fresh.example/Stream?x=1');

  const tooBig = parseUserPlaylist({ bytes: new Uint8Array(MAX_PLAYLIST_BYTES + 1), filename: 'big.m3u8' });
  assert.equal(tooBig.status, 'TooLarge');

  let bodyCancelled = false;
  const streamRefused = await fetchPlaylistUrl({
    url: 'https://radio.example/live',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      url: 'https://radio.example/live',
      headers: new Headers({ 'content-type': 'audio/mpeg', 'icy-metaint': '8192' }),
      body: {
        cancel: async () => { bodyCancelled = true; },
        getReader: () => { throw new Error('must not read body'); },
      },
    }),
  });
  assert.equal(streamRefused.status, 'MediaStreamRefused');
  assert.equal(bodyCancelled, true);

  const exported = exportExtendedM3u8([{ title: 'Line1\r\nLine2', url: 'https://a.example/1', category: 'Music' }]);
  assert.ok(exported.includes('#EXTINF:-1 group-title="Music",Line1 Line2\nhttps://a.example/1'));
});

// --- F099: STREAM-PLAYBACK 0.1 section 2.1 ---
await check('F099: ICY demuxer handles 1-byte chunk splits, zero blocks, duplicate titles, blank/markup safety and bounds', () => {
  assert.equal(parseIcyMetaint('8192'), 8192);
  assert.equal(parseIcyMetaint('0'), null);
  assert.equal(parseIcyMetaint('99999999'), null);
  assert.equal(parseIcyMetadataBlock(new TextEncoder().encode("StreamTitle='<b>Song</b>\n1';")), '<b>Song</b> 1');

  const metaint = 5;
  const stream = encodeIcyStream([
    { audio: Uint8Array.of(1, 2, 3, 4, 5), title: 'Track One' },
    { audio: Uint8Array.of(6, 7, 8, 9, 10), title: null },
    { audio: Uint8Array.of(11, 12, 13, 14, 15), title: 'Track One' },
    { audio: Uint8Array.of(16, 17, 18, 19, 20), title: 'Track Two' },
    { audio: Uint8Array.of(21, 22, 23, 24, 25), title: '   ' },
  ], metaint);

  const audioOut = [];
  const titles = [];
  const demux = createIcyDemuxer({
    metaint,
    onAudio: (slice) => audioOut.push(...slice),
    onTitle: (t) => titles.push(t),
  });
  for (let i = 0; i < stream.byteLength; i += 1) {
    demux.push(stream.subarray(i, i + 1));
  }
  demux.end();
  assert.deepEqual(audioOut, Array.from({ length: 25 }, (_, i) => i + 1));
  assert.deepEqual(titles, ['Track One', 'Track Two', null]);
});

await check('F099: radio player handles CORS refusal fallback, autoplay retry, late-callback isolation, 15s bound and live reconnect', async () => {
  const ft = makeFakeTimers();
  const createdMedia = [];
  const player = createRadioPlayer({
    audioFactory: () => {
      const m = makeFakeMedia();
      createdMedia.push(m);
      return m;
    },
    fetchImpl: async () => { throw new TypeError('CORS blocked'); },
    timers: ft.timers,
  });

  player.play({ id: 'r1', title: 'Radio 1', url: 'https://r1.example/stream.mp3' });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(player.state.icyState, 'unavailable');
  assert.equal(createdMedia[0].src, 'https://r1.example/stream.mp3');

  // 15 s first-open timeout without playing
  ft.advance(FIRST_CONNECT_TIMEOUT_MS + 10);
  assert.equal(player.state.phase, 'failed');
  assert.equal(player.state.errorReason, 'timeout');

  // Retry, start playing, then live end triggers reconnect while finite end stops cleanly
  player.retry();
  await Promise.resolve();
  await Promise.resolve();
  createdMedia[1].emit('playing');
  assert.equal(player.state.phase, 'playing');
  createdMedia[1].duration = Number.POSITIVE_INFINITY;
  createdMedia[1].emit('ended');
  assert.equal(player.state.phase, 'connecting');

  // Switching station cancels old session
  player.play({ id: 'r2', title: 'Radio 2', url: 'https://r2.example/stream.mp3' });
  createdMedia[1].emit('error'); // stale event must be ignored
  assert.equal(player.state.channelId, 'r2');
  player.stop();
  assert.equal(player.state.phase, 'stopped');
});

// --- F100: STREAM-PLAYBACK 0.1 section 2.2 ---
await check('F100: adaptive step-down, upward probe backoff, semantic cap and track preference memory', async () => {
  let t = 1000;
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="aud-en.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Ukrainian",LANGUAGE="uk",URI="aud-uk.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",NAME="English",LANGUAGE="en",URI="sub-en.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=640x360,AUDIO="aud",SUBTITLES="sub"',
    'low.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720,AUDIO="aud",SUBTITLES="sub"',
    'mid.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080,AUDIO="aud",SUBTITLES="sub"',
    'high.m3u8',
  ].join('\n');
  const parsed = parseHlsManifest(master, 'https://cdn.example/live/master.m3u8');
  assert.equal(parsed.kind, 'master');
  assert.equal(parsed.variants.length, 3);
  assert.equal(parsed.variants[1].uri, 'https://cdn.example/live/mid.m3u8');

  const ctrl = createAdaptiveStepDownController({ variants: parsed.variants, now: () => t });
  assert.equal(ctrl.currentVariant.height, 1080);

  // Startup, pause, seek and isolated stall must NOT step down
  assert.equal(ctrl.recordStall().steppedDown, false); // before started
  ctrl.markStarted();
  ctrl.markPaused(true);
  assert.equal(ctrl.recordStall().steppedDown, false);
  ctrl.markPaused(false);
  ctrl.markSeeking(true);
  assert.equal(ctrl.recordStall().steppedDown, false);
  ctrl.markSeeking(false);
  assert.equal(ctrl.recordStall().steppedDown, false); // 1st stall
  t += 130000;
  assert.equal(ctrl.recordStall().steppedDown, false); // outside 120s window

  // 2 stalls within 120s steps down from 1080 -> 720
  t += 10000;
  const step1 = ctrl.recordStall();
  assert.equal(step1.steppedDown, true);
  assert.equal(step1.variant.height, 720);

  // Upward probe fails -> reverts to 720 with backoff
  assert.equal(ctrl.beginProbeUp().probing, true);
  assert.equal(ctrl.currentVariant.height, 1080);
  const rev = ctrl.failProbeUp();
  assert.equal(rev.reverted, true);
  assert.equal(rev.variant.height, 720);

  // Semantic matching when rungs are reordered or 720 vanished
  const reordered = [
    { uri: 'a', bandwidth: 400000, height: 360 },
    { uri: 'b', bandwidth: 2800000, height: 1080 },
  ];
  assert.equal(selectVariantBySemantics(reordered, { cap: step1.cap }).height, 360);

  // Per-channel quality & track persistence (including explicit subtitles off, 7d expiry, 200 cap)
  let storeTime = 5000;
  const store = createStreamsStore({ idbFactory: null, now: () => storeTime });
  await store.setQualityCap('https://cdn.example/live/master.m3u8', { maxHeight: 720, maxBandwidth: 1500000 }, storeTime);
  assert.equal((await store.getQualityCap('http://cdn.example/live/master.m3u8', storeTime)).maxHeight, 720);
  assert.equal(await store.getQualityCap('https://cdn.example/live/master.m3u8', storeTime + QUALITY_MEMORY_TTL_MS + 1), null);

  for (let i = 0; i < QUALITY_MEMORY_MAX_ENTRIES + 10; i += 1) {
    await store.setQualityCap(`https://ch${i}.example/v.m3u8`, { maxHeight: 480, maxBandwidth: 800000 }, storeTime + i);
  }
  const allMeta = (await store.loadAll()).qualityMemory;
  assert.equal(Object.keys(allMeta).length, QUALITY_MEMORY_MAX_ENTRIES);

  await store.setTrackPreference('https://cdn.example/live/master.m3u8', { audioLang: 'uk', subtitleLang: 'en', subtitlesEnabled: false });
  const pref = await store.getTrackPreference('https://cdn.example/live/master.m3u8');
  assert.equal(pref.subtitlesEnabled, false);
  const audioTracks = parsed.media.filter((m) => m.type === 'AUDIO');
  const subTracks = parsed.media.filter((m) => m.type === 'SUBTITLES');
  assert.equal(selectTrackByPreference(audioTracks, { rememberedLang: pref.audioLang, globalLang: 'en' }).language, 'uk');
  assert.equal(selectTrackByPreference(subTracks, { rememberedLang: pref.subtitleLang, globalLang: 'en', enabled: pref.subtitlesEnabled }), null);
  assert.notEqual(channelIdentityKey('https://cdn.example/a'), '');
});

await check('F100: RTSP refusal keeps channel intact and native degraded route reports degraded controls', async () => {
  const store = createStreamsStore({ idbFactory: null });
  const added = await store.addManual({ title: 'Cam', url: 'rtsp://192.168.1.50/live' });
  const videoEl = makeFakeMedia({ canHls: true });
  const vp = createVideoStreamPlayer({
    videoElement: videoEl,
    store,
    fetchImpl: async () => { throw new TypeError('CORS blocked'); },
  });
  vp.play(added.channel);
  await Promise.resolve();
  assert.equal(vp.state.phase, 'failed');
  assert.equal(vp.state.route, 'unsupported');
  assert.equal(vp.state.errorReason, 'rtsp-unsupported');
  assert.equal((await store.loadAll()).sources.length, 1);

  vp.play({ id: 'v1', title: 'Native HLS', url: 'https://hls.example/master.m3u8' });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(vp.state.route, 'native');
  assert.equal(vp.state.degraded, true);
  vp.stop();
});

await check('F100: VOD MSE HLS fetches beyond 6 segments with buffer pacing and eviction', async () => {
  const ft = makeFakeTimers();
  const tsSeg = makeFakeTsSegment();
  const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:4'];
  for (let i = 0; i < 10; i += 1) {
    lines.push('#EXTINF:4.0,', `seg-${i}.ts`);
  }
  lines.push('#EXT-X-ENDLIST');
  const vodPlaylist = lines.join('\n');

  const videoEl = makeFakeMedia();
  const sink = makeFakeSink();
  const fetched = [];
  const vp = createVideoStreamPlayer({
    videoElement: videoEl,
    makeSink: () => sink,
    scope: { MediaSource: { isTypeSupported: () => true } },
    timers: ft.timers,
    fetchImpl: async (u) => {
      fetched.push(u);
      if (u.endsWith('.m3u8')) {
        return { ok: true, status: 200, url: u, text: async () => vodPlaylist };
      }
      if (u.endsWith('seg-6.ts')) {
        // Simulate 35 s buffered ahead after segment 6 to verify pacing & eviction before segment 7.
        videoEl.buffered = { length: 1, end: () => BUFFER_AHEAD_SEC + 5 };
      }
      return { ok: true, status: 200, url: u, arrayBuffer: async () => tsSeg.slice().buffer };
    },
  });

  vp.play({ id: 'vod1', title: 'VOD 10', url: 'https://cdn.example/vod/index.m3u8' });
  await flushMicrotasks(80);
  const segCountBeforeAdvance = fetched.filter((u) => u.includes('seg-')).length;
  assert.equal(segCountBeforeAdvance, 7);

  // Advance playback past EVICT_BEHIND_SEC so buffer ahead drops below BUFFER_AHEAD_SEC and eviction runs.
  videoEl.currentTime = EVICT_BEHIND_SEC + 12;
  ft.advance(600);
  await flushMicrotasks(80);

  const fetchedSegs = fetched.filter((u) => u.includes('seg-'));
  assert.equal(fetchedSegs.length, 10);
  assert.equal(fetchedSegs[9], 'https://cdn.example/vod/seg-9.ts');
  assert.ok(sink.evicts.some((v) => v > 0));
  assert.ok(sink.appends.length >= 10);
  vp.stop();
});

await check('F100: live MSE HLS reloads playlist, deduplicates sequences, and cancels on stop/variant switch', async () => {
  const ft = makeFakeTimers();
  const tsSeg = makeFakeTsSegment();
  const master = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360',
    'low.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720',
    'high.m3u8',
  ].join('\n');

  let highReloads = 0;
  const highPlaylists = [
    '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:10\n#EXTINF:1,\nh10.ts\n#EXTINF:1,\nh11.ts\n#EXTINF:1,\nh12.ts\n',
    '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:11\n#EXTINF:1,\nh11.ts\n#EXTINF:1,\nh12.ts\n#EXTINF:1,\nh13.ts\n#EXTINF:1,\nh14.ts\n',
    '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:11\n#EXTINF:1,\nh11.ts\n#EXTINF:1,\nh12.ts\n#EXTINF:1,\nh13.ts\n#EXTINF:1,\nh14.ts\n',
    '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:14\n#EXTINF:1,\nh14.ts\n#EXTINF:1,\nh15.ts\n#EXT-X-ENDLIST\n',
  ];

  const videoEl = makeFakeMedia();
  const sinks = [];
  const fetched = [];
  const vp = createVideoStreamPlayer({
    videoElement: videoEl,
    makeSink: () => {
      const s = makeFakeSink();
      sinks.push(s);
      return s;
    },
    scope: { MediaSource: { isTypeSupported: () => true } },
    timers: ft.timers,
    fetchImpl: async (u) => {
      fetched.push(u);
      if (u.endsWith('master.m3u8')) return { ok: true, status: 200, url: u, text: async () => master };
      if (u.endsWith('high.m3u8')) {
        const body = highPlaylists[Math.min(highReloads, highPlaylists.length - 1)];
        highReloads += 1;
        return { ok: true, status: 200, url: u, text: async () => body };
      }
      if (u.endsWith('low.m3u8')) {
        return { ok: true, status: 200, url: u, text: async () => '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:1,\nl1.ts\n' };
      }
      return { ok: true, status: 200, url: u, arrayBuffer: async () => tsSeg.slice().buffer };
    },
  });

  vp.play({ id: 'live1', title: 'Live TV', url: 'https://cdn.example/live/master.m3u8' });
  await flushMicrotasks(60);
  videoEl.emit('playing');
  assert.deepEqual(
    fetched.filter((u) => /\/h\d+\.ts$/u.test(u)),
    ['https://cdn.example/live/h10.ts', 'https://cdn.example/live/h11.ts', 'https://cdn.example/live/h12.ts'],
  );

  ft.advance(MIN_LIVE_RELOAD_MS);
  await flushMicrotasks(60);
  assert.deepEqual(
    fetched.filter((u) => /\/h\d+\.ts$/u.test(u)),
    [
      'https://cdn.example/live/h10.ts',
      'https://cdn.example/live/h11.ts',
      'https://cdn.example/live/h12.ts',
      'https://cdn.example/live/h13.ts',
      'https://cdn.example/live/h14.ts',
    ],
  );

  // Unchanged playlist reload fetches zero duplicate segments.
  const countBeforeUnchanged = fetched.length;
  ft.advance(MIN_LIVE_RELOAD_MS);
  await flushMicrotasks(60);
  assert.equal(fetched.length, countBeforeUnchanged + 1); // only playlist fetch

  // Final reload adds h15.ts and ENDLIST stops reloads.
  ft.advance(MIN_LIVE_RELOAD_MS);
  await flushMicrotasks(60);
  assert.equal(fetched.filter((u) => u.endsWith('/h15.ts')).length, 1);
  const countAtEnd = fetched.length;
  ft.advance(MIN_LIVE_RELOAD_MS * 4);
  await flushMicrotasks(20);
  assert.equal(fetched.length, countAtEnd);

  // Variant switch and stop() cancel old live reload loops cleanly.
  highReloads = 0;
  vp.play({ id: 'live2', title: 'Live Switch', url: 'https://cdn.example/live/master.m3u8' });
  await flushMicrotasks(40);
  await vp.setQualityCapHeight(360);
  await flushMicrotasks(40);
  const highCallsAfterSwitch = fetched.filter((u) => u.endsWith('high.m3u8')).length;
  ft.advance(MIN_LIVE_RELOAD_MS);
  await flushMicrotasks(40);
  assert.equal(fetched.filter((u) => u.endsWith('high.m3u8')).length, highCallsAfterSwitch);
  assert.ok(fetched.some((u) => u.endsWith('l1.ts')));

  const lowCallsBeforeStop = fetched.filter((u) => u.endsWith('low.m3u8')).length;
  vp.stop();
  ft.advance(MIN_LIVE_RELOAD_MS * 2);
  await flushMicrotasks(20);
  assert.equal(fetched.filter((u) => u.endsWith('low.m3u8')).length, lowCallsBeforeStop);
});

await check('F100: fMP4 MSE HLS feeds EXT-X-MAP init once per distinct map and appends media segments', async () => {
  const ft = makeFakeTimers();
  const validMp4 = makeFakeMp4Bytes();
  const mdatPos = validMp4.findIndex((_, i) => i >= 28 && validMp4[i] === 0x6d && validMp4[i + 1] === 0x64 && validMp4[i + 2] === 0x61 && validMp4[i + 3] === 0x74) - 4;
  const initBytes = validMp4.subarray(0, mdatPos);
  const mediaBytes = validMp4.subarray(mdatPos);

  const fmp4Master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.4D401F,mp4a.40.2"\nmedia.m3u8\n';
  const fmp4Media = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MAP:URI="init-a.mp4"',
    '#EXTINF:2,', 'seg0.m4s',
    '#EXTINF:2,', 'seg1.m4s',
    '#EXTINF:2,', 'seg2.m4s',
    '#EXTINF:2,', 'seg3.m4s',
    '#EXTINF:2,', 'seg4.m4s',
    '#EXTINF:2,', 'seg5.m4s',
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-MAP:URI="init-b.mp4"',
    '#EXTINF:2,', 'seg6.m4s',
    '#EXTINF:2,', 'seg7.m4s',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const sink = makeFakeSink();
  const fetched = [];
  const vp = createVideoStreamPlayer({
    videoElement: makeFakeMedia(),
    makeSink: () => sink,
    scope: { MediaSource: { isTypeSupported: () => true } },
    timers: ft.timers,
    fetchImpl: async (u) => {
      fetched.push(u);
      if (u.endsWith('master.m3u8')) return { ok: true, status: 200, url: u, text: async () => fmp4Master };
      if (u.endsWith('media.m3u8')) return { ok: true, status: 200, url: u, text: async () => fmp4Media };
      if (u.includes('init-')) return { ok: true, status: 200, url: u, arrayBuffer: async () => initBytes.slice().buffer };
      return { ok: true, status: 200, url: u, arrayBuffer: async () => mediaBytes.slice().buffer };
    },
  });

  vp.play({ id: 'fmp4-1', title: 'fMP4 VOD', url: 'https://cdn.example/fmp4/master.m3u8' });
  await flushMicrotasks(100);
  assert.equal(fetched.filter((u) => u.endsWith('init-a.mp4')).length, 1);
  assert.equal(fetched.filter((u) => u.endsWith('init-b.mp4')).length, 1);
  assert.equal(sink.inits.length, 2);
  assert.equal(sink.inits[0].mime, 'video/mp4; codecs="avc1.4D401F, mp4a.40.2"');
  assert.equal(sink.appends.length, 8);
  vp.stop();

  // Self-initializing fMP4 without EXT-X-MAP calls sink.init once and sink.append for remaining segments.
  const noMapMedia = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\ns0.m4s\n#EXTINF:2,\ns1.m4s\n#EXTINF:2,\ns2.m4s\n#EXT-X-ENDLIST\n';
  const sink2 = makeFakeSink();
  const vp2 = createVideoStreamPlayer({
    videoElement: makeFakeMedia(),
    makeSink: () => sink2,
    scope: { MediaSource: { isTypeSupported: () => true } },
    timers: ft.timers,
    fetchImpl: async (u) => {
      if (u.endsWith('.m3u8')) return { ok: true, status: 200, url: u, text: async () => noMapMedia };
      return { ok: true, status: 200, url: u, arrayBuffer: async () => validMp4.slice().buffer };
    },
  });
  vp2.play({ id: 'fmp4-2', title: 'fMP4 Self-Init', url: 'https://cdn.example/fmp4/nomap.m3u8' });
  await flushMicrotasks(60);
  assert.equal(sink2.inits.length, 1);
  assert.equal(sink2.appends.length, 2);
  vp2.stop();
});

// --- F103: STREAM-PLAYBACK 0.1 section 2.3 ---
await check('F103: direct MP4, finite TS HLS remux, signed relative paths, byte-range fMP4, and clean refusals', async () => {
  const safeName = buildSafeMp4Filename(new Date(2026, 11, 3, 9, 8, 7));
  assert.equal(safeName, 'stream-20261203-090807.mp4');
  assert.equal(safeName.includes('token'), false);

  const validMp4 = makeFakeMp4Bytes();
  assert.equal(validateAssembledMp4(validMp4).ok, true);

  const directRes = await assembleStreamToMp4({
    url: 'https://cdn.example/video.mp4?token=secret',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      url: 'https://cdn.example/video.mp4?token=secret',
      headers: new Headers({ 'content-type': 'video/mp4', 'content-length': String(validMp4.byteLength) }),
      arrayBuffer: async () => validMp4.buffer,
    }),
  });
  assert.equal(directRes.ok, true);
  assert.equal(directRes.profile, 'direct-mp4');

  const tsSeg = makeFakeTsSegment();
  const hlsMaster = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720\n720/media.m3u8?sig=abc\n';
  const hlsMedia = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nseg0.ts?sig=xyz\n#EXT-X-DISCONTINUITY\n#EXTINF:2.0,\nseg1.ts?sig=xyz\n#EXT-X-ENDLIST\n';
  const requested = [];
  const tsRes = await assembleStreamToMp4({
    url: 'https://cdn.example/hls/master.m3u8',
    preferredHeight: 720,
    fetchImpl: async (u) => {
      requested.push(u);
      if (u.endsWith('master.m3u8')) {
        return { ok: true, status: 200, url: u, headers: new Headers({ 'content-type': 'application/vnd.apple.mpegurl' }), arrayBuffer: async () => new TextEncoder().encode(hlsMaster).buffer };
      }
      if (u.includes('media.m3u8')) {
        return { ok: true, status: 200, url: u, headers: new Headers({ 'content-type': 'application/vnd.apple.mpegurl' }), arrayBuffer: async () => new TextEncoder().encode(hlsMedia).buffer };
      }
      return { ok: true, status: 200, url: u, headers: new Headers({ 'content-type': 'video/mp2t' }), arrayBuffer: async () => tsSeg.buffer };
    },
  });
  assert.equal(tsRes.ok, true);
  assert.equal(tsRes.profile, 'hls-ts');
  assert.equal(validateAssembledMp4(tsRes.bytes).ok, true);
  assert.equal(requested[2], 'https://cdn.example/hls/720/seg0.ts?sig=xyz');

  // Byte-range fMP4 fixture
  assert.equal(resolveHlsUrl('seg.m4s?sig=1', 'https://cdn.example/a/media.m3u8'), 'https://cdn.example/a/seg.m4s?sig=1');
  const fmp4Media = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI="init.mp4"\n#EXT-X-BYTERANGE:10@0\n#EXTINF:2.0,\nchunk.m4s\n#EXT-X-ENDLIST\n';
  const rangeHeaders = [];
  const ftyp = validMp4.subarray(0, 28);
  const moovOffset = 28;
  const mdatPos = validMp4.findIndex((_, i) => i >= moovOffset && validMp4[i] === 0x6d && validMp4[i + 1] === 0x64 && validMp4[i + 2] === 0x61 && validMp4[i + 3] === 0x74) - 4;
  const initPart = validMp4.subarray(0, mdatPos);
  const mdatPart = validMp4.subarray(mdatPos);
  const fmp4Res = await assembleStreamToMp4({
    url: 'https://cdn.example/fmp4.m3u8',
    fetchImpl: async (u, init) => {
      if (init?.headers?.Range) rangeHeaders.push(init.headers.Range);
      if (u.endsWith('fmp4.m3u8')) {
        return { ok: true, status: 200, url: u, headers: new Headers({ 'content-type': 'application/vnd.apple.mpegurl' }), arrayBuffer: async () => new TextEncoder().encode(fmp4Media).buffer };
      }
      if (u.endsWith('init.mp4')) {
        return { ok: true, status: 200, url: u, headers: new Headers({ 'content-type': 'video/mp4' }), arrayBuffer: async () => initPart.buffer };
      }
      return { ok: true, status: 206, url: u, headers: new Headers({ 'content-type': 'video/iso.segment' }), arrayBuffer: async () => mdatPart.buffer };
    },
  });
  assert.equal(ftyp[4], 0x66);
  assert.equal(rangeHeaders[0], 'bytes=0-9');
  assert.equal(fmp4Res.ok, true);
  assert.equal(fmp4Res.profile, 'hls-fmp4');

  // Refusals: live HLS, encrypted HLS, HTML response, DASH, insecure redirect, truncated body
  const liveRes = await assembleStreamToMp4({
    url: 'https://cdn.example/live.m3u8',
    fetchImpl: async () => ({
      ok: true, status: 200, url: 'https://cdn.example/live.m3u8',
      headers: new Headers({ 'content-type': 'application/vnd.apple.mpegurl' }),
      arrayBuffer: async () => new TextEncoder().encode('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\ns.ts\n').buffer,
    }),
  });
  assert.equal(liveRes.reason, 'unbounded-live-stream');

  const encRes = await assembleStreamToMp4({
    url: 'https://cdn.example/enc.m3u8',
    fetchImpl: async () => ({
      ok: true, status: 200, url: 'https://cdn.example/enc.m3u8',
      headers: new Headers({ 'content-type': 'application/vnd.apple.mpegurl' }),
      arrayBuffer: async () => new TextEncoder().encode('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:2.0,\ns.ts\n#EXT-X-ENDLIST\n').buffer,
    }),
  });
  assert.equal(encRes.reason, 'encrypted-stream');

  const htmlRes = await assembleStreamToMp4({
    url: 'https://cdn.example/page',
    fetchImpl: async () => ({
      ok: true, status: 200, url: 'https://cdn.example/page',
      headers: new Headers({ 'content-type': 'text/html' }),
      arrayBuffer: async () => new TextEncoder().encode('<html></html>').buffer,
    }),
  });
  assert.equal(htmlRes.reason, 'not-media');

  assert.equal((await assembleStreamToMp4({ url: 'https://cdn.example/live.mpd' })).reason, 'dash-unsupported');

  const mixedRedirect = await assembleStreamToMp4({
    url: 'https://cdn.example/redir.mp4',
    pageProtocol: 'https:',
    fetchImpl: async () => ({ ok: true, status: 200, url: 'http://insecure.example/v.mp4', headers: new Headers() }),
  });
  assert.equal(mixedRedirect.reason, 'mixed-content');

  // Picker cancel preserves existing file; write error aborts writable
  let aborted = false;
  let closed = false;
  const saveCancel = await saveAssembledMp4({
    bytes: validMp4,
    filename: 'out.mp4',
    win: {
      showSaveFilePicker: async () => {
        const err = new Error('cancelled');
        err.name = 'AbortError';
        throw err;
      },
    },
  });
  assert.equal(saveCancel.cancelled, true);

  const saveFail = await saveAssembledMp4({
    bytes: validMp4,
    filename: 'out.mp4',
    win: {
      showSaveFilePicker: async () => ({
        createWritable: async () => ({
          write: async () => { const e = new Error('disk full'); e.name = 'QuotaExceededError'; throw e; },
          abort: async () => { aborted = true; },
          close: async () => { closed = true; },
        }),
      }),
    },
  });
  assert.equal(saveFail.ok, false);
  assert.equal(aborted, true);
  assert.equal(closed, false);
});

await check('F103: HLS TS recording muxes separate EXT-X-MEDIA audio (TS & ID3+ADTS), honors language preference, and refuses broken audio', async () => {
  const videoOnlyTs = makeFakeTsSegment();
  const audioOnlyTs = makeFakeAudioTsSegment();
  const id3Tag = Uint8Array.of(0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00);
  const rawAacSeg = concatBytes([id3Tag, makeFakeAdtsFrame()]);

  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Spanish",LANGUAGE="es",URI="aud-es.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="aud-en.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720,AUDIO="aud"',
    'video.m3u8',
  ].join('\n');
  const videoPl = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nv0.ts\n#EXT-X-ENDLIST\n';
  const audEnPl = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\na-en.ts\n#EXT-X-ENDLIST\n';
  const audEsPl = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\na-es.aac\n#EXT-X-ENDLIST\n';

  const fetchedDefault = [];
  const resDefault = await assembleStreamToMp4({
    url: 'https://cdn.example/split/master.m3u8',
    fetchImpl: async (u) => {
      fetchedDefault.push(u);
      if (u.endsWith('master.m3u8')) return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => new TextEncoder().encode(master).buffer };
      if (u.endsWith('video.m3u8')) return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => new TextEncoder().encode(videoPl).buffer };
      if (u.endsWith('aud-en.m3u8')) return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => new TextEncoder().encode(audEnPl).buffer };
      if (u.endsWith('a-en.ts')) return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => audioOnlyTs.slice().buffer };
      return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => videoOnlyTs.slice().buffer };
    },
  });
  assert.equal(resDefault.ok, true);
  assert.equal(resDefault.profile, 'hls-ts');
  const checkDefault = validateAssembledMp4(resDefault.bytes);
  assert.equal(checkDefault.ok, true);
  assert.equal(checkDefault.inspection.hasH264, true);
  assert.equal(checkDefault.inspection.hasAac, true);
  assert.ok(fetchedDefault.some((u) => u.endsWith('aud-en.m3u8')));

  // Verify audio tkhd duration is expressed in movie timescale (90000 -> 1920), not mdhd sample rate (48000 -> 1024).
  const bytes = resDefault.bytes;
  const tkhdOffsets = [];
  for (let i = 0; i + 32 <= bytes.byteLength; i += 1) {
    if (bytes[i + 4] === 0x74 && bytes[i + 5] === 0x6b && bytes[i + 6] === 0x68 && bytes[i + 7] === 0x64) {
      tkhdOffsets.push(i);
    }
  }
  assert.equal(tkhdOffsets.length, 2);
  const audioTkhd = tkhdOffsets[1];
  const audioTkhdDuration = ((bytes[audioTkhd + 28] << 24) | (bytes[audioTkhd + 29] << 16) | (bytes[audioTkhd + 30] << 8) | bytes[audioTkhd + 31]) >>> 0;
  assert.equal(audioTkhdDuration, 1920);

  // Preferred audio language picks Spanish ID3+ADTS .aac playlist.
  const fetchedEs = [];
  const resEs = await assembleStreamToMp4({
    url: 'https://cdn.example/split/master.m3u8',
    preferredAudioLang: 'es',
    fetchImpl: async (u) => {
      fetchedEs.push(u);
      if (u.endsWith('master.m3u8')) return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => new TextEncoder().encode(master).buffer };
      if (u.endsWith('video.m3u8')) return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => new TextEncoder().encode(videoPl).buffer };
      if (u.endsWith('aud-es.m3u8')) return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => new TextEncoder().encode(audEsPl).buffer };
      if (u.endsWith('a-es.aac')) return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => rawAacSeg.slice().buffer };
      return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => videoOnlyTs.slice().buffer };
    },
  });
  assert.equal(resEs.ok, true);
  assert.equal(inspectIsoBmff(resEs.bytes).hasAac, true);
  assert.ok(fetchedEs.some((u) => u.endsWith('aud-es.m3u8')));

  // Clean refusals for missing, encrypted, unbounded, and invalid audio playlists.
  const runAudioRefusal = (audioResponse) => assembleStreamToMp4({
    url: 'https://cdn.example/split/master.m3u8',
    fetchImpl: async (u) => {
      if (u.endsWith('master.m3u8')) return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => new TextEncoder().encode(master).buffer };
      if (u.endsWith('video.m3u8')) return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => new TextEncoder().encode(videoPl).buffer };
      if (u.endsWith('aud-en.m3u8')) return audioResponse(u);
      return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => videoOnlyTs.slice().buffer };
    },
  });

  const aud404 = await runAudioRefusal(() => ({ ok: false, status: 404, headers: new Headers() }));
  assert.equal(aud404.ok, false);
  assert.equal(aud404.reason, 'http-404');

  const audEnc = await runAudioRefusal((u) => ({
    ok: true, status: 200, url: u, headers: new Headers(),
    arrayBuffer: async () => new TextEncoder().encode('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:2,\na.aac\n#EXT-X-ENDLIST\n').buffer,
  }));
  assert.equal(audEnc.reason, 'encrypted-stream');

  const audLive = await runAudioRefusal((u) => ({
    ok: true, status: 200, url: u, headers: new Headers(),
    arrayBuffer: async () => new TextEncoder().encode('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\na.aac\n').buffer,
  }));
  assert.equal(audLive.reason, 'unbounded-live-stream');

  const audBadBytes = await assembleStreamToMp4({
    url: 'https://cdn.example/split/master.m3u8',
    fetchImpl: async (u) => {
      if (u.endsWith('master.m3u8')) return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => new TextEncoder().encode(master).buffer };
      if (u.endsWith('video.m3u8')) return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => new TextEncoder().encode(videoPl).buffer };
      if (u.endsWith('aud-en.m3u8')) return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => new TextEncoder().encode(audEnPl).buffer };
      if (u.endsWith('a-en.ts')) return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8).buffer };
      return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => videoOnlyTs.slice().buffer };
    },
  });
  assert.equal(audBadBytes.ok, false);
  assert.equal(audBadBytes.reason, 'unsupported-codec');
});

await check('Surfaces, help-map, help-text and streams-strings EN/RU/UK parity', async () => {
  assert.ok(surfaces.some((s) => s.id === 'streams' && s.route === '#/streams'));
  const map = JSON.parse(await fs.readFile('web/help/help-map.json', 'utf8'));
  const row = map.surfaces.find((s) => s.id === 'streams');
  assert.ok(row);
  assert.equal(row.name, getStrings('en').streamsTitle);
  assert.deepEqual(missingHelpTexts(helpEntries.map((e) => e.id), localeCodes), []);
  assert.deepEqual(missingStreamsKeys(localeCodes), []);
});

function makeViewDom() {
  const doc = {
    createTextNode(text) {
      return { nodeType: 3, textContent: String(text ?? ''), parentNode: null };
    },
    createElement(tag) {
      const attrs = new Map();
      const listeners = new Map();
      const children = [];
      const styleProps = new Map();
      let hiddenProp = false;
      let disabledProp = false;
      let checkedProp = false;
      let valueProp = '';
      const el = {
        nodeType: 1,
        tagName: String(tag).toUpperCase(),
        children,
        parentNode: null,
        ownerDocument: doc,
        dataset: {},
        options: [],
        style: {
          setProperty(k, v) { styleProps.set(k, v); },
          getPropertyValue(k) { return styleProps.get(k) ?? ''; },
        },
        classList: {
          contains(cls) { return (attrs.get('class') || '').split(/\s+/).includes(cls); },
          add(cls) {
            const cur = new Set((attrs.get('class') || '').split(/\s+/).filter(Boolean));
            cur.add(cls);
            attrs.set('class', [...cur].join(' '));
          },
        },
        get hidden() { return hiddenProp; },
        set hidden(v) { hiddenProp = Boolean(v); },
        get disabled() { return disabledProp; },
        set disabled(v) { disabledProp = Boolean(v); },
        get checked() { return checkedProp; },
        set checked(v) { checkedProp = Boolean(v); },
        get value() { return valueProp; },
        set value(v) { valueProp = String(v ?? ''); },
        get id() { return attrs.get('id') ?? ''; },
        set id(v) { attrs.set('id', String(v)); },
        get className() { return attrs.get('class') ?? ''; },
        set className(v) { attrs.set('class', String(v)); },
        get childElementCount() { return children.length; },
        get textContent() {
          if (children.length === 0) return el._text ?? '';
          return children.map((c) => c.textContent ?? '').join('');
        },
        set textContent(v) {
          children.length = 0;
          el._text = String(v ?? '');
        },
        setAttribute(k, v) {
          const val = String(v);
          attrs.set(k, val);
          if (k === 'disabled') disabledProp = true;
          if (k === 'hidden') hiddenProp = true;
          if (k === 'value') valueProp = val;
          if (k.startsWith('data-')) {
            const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            el.dataset[camel] = val;
          }
        },
        getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
        removeAttribute(k) {
          attrs.delete(k);
          if (k === 'disabled') disabledProp = false;
          if (k === 'hidden') hiddenProp = false;
        },
        append(...nodes) {
          for (const n of nodes) {
            if (!n) continue;
            if (typeof n === 'string') children.push(doc.createTextNode(n));
            else {
              n.parentNode = el;
              children.push(n);
            }
          }
        },
        replaceChildren(...nodes) {
          children.length = 0;
          el._text = '';
          el.append(...nodes);
        },
        replaceChild(newNode, oldNode) {
          const idx = children.indexOf(oldNode);
          if (idx >= 0) {
            newNode.parentNode = el;
            children[idx] = newNode;
          }
        },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        dispatchEvent(ev) {
          ev.target ??= el;
          ev.currentTarget = el;
          for (const fn of [...(listeners.get(ev.type) ?? [])]) fn(ev);
          return !ev.defaultPrevented;
        },
        click() {
          el.dispatchEvent({ type: 'click', target: el, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
        },
        focus() { doc.activeElement = el; },
        querySelector(sel) { return el.querySelectorAll(sel)[0] ?? null; },
        querySelectorAll(sel) {
          const out = [];
          const walk = (node) => {
            for (const c of node.children ?? []) {
              if (c.nodeType === 1) {
                const match = (sel.startsWith('#') && c.id === sel.slice(1))
                  || (sel.startsWith('.') && c.classList.contains(sel.slice(1)))
                  || (sel.startsWith('[data-command="') && c.getAttribute('data-command') === sel.slice(15, -2))
                  || (sel === 'button' && c.tagName === 'BUTTON');
                if (match) out.push(c);
                walk(c);
              }
            }
          };
          walk(el);
          return out;
        },
      };
      return el;
    },
  };
  return doc;
}

// --- STREAM-BANK 2.17/2.18 rule 16 (06 section 5.4 items AJ-AM, item AN) ---
await check('STREAM-BANK rule 16 (AJ-AK): inline-audio & full-screen video catalog failure dialog offers Hide, Keep, Copy report, Retry (never Delete)', async () => {
  const store = createStreamsStore({ idbFactory: null });
  await store.mergeCatalog([
    { title: 'Cat Radio', url: 'https://cat.example/radio.mp3', mediaKind: 'AUDIO', category: 'Radio' },
    { title: 'Cat TV', url: 'https://cat.example/tv.m3u8', mediaKind: 'VIDEO', category: 'Live TV' },
  ]);
  const ft = makeFakeTimers();
  let mode = 'http404';
  const session = createStreamsSession({
    store,
    timers: ft.timers,
    audioFactory: () => makeFakeMedia(),
    makeSink: () => makeFakeSink(),
    scope: { MediaSource: { isTypeSupported: () => true } },
    productVersion: '26.1215.1',
    fetchImpl: async () => {
      if (mode === 'http404') return { ok: false, status: 404, url: 'https://cat.example/radio.mp3' };
      if (mode === 'http503') return { ok: false, status: 503, url: 'https://cat.example/tv.m3u8' };
      return { ok: false, status: 404, url: 'https://cat.example/radio.mp3' };
    },
  });
  session.attachVideoElement(makeFakeMedia());
  await session.init();

  const catRadio = session.state.visible.find((r) => r.title === 'Cat Radio');
  const catTV = session.state.visible.find((r) => r.title === 'Cat TV');
  assert.equal(resolveChannelOwnership(catRadio), 'catalog');

  // Inline-audio 404 (unrecoverable)
  session.playChannel(catRadio.id);
  await flushMicrotasks(20);
  let dlg = session.state.failureDialog;
  assert.ok(dlg);
  assert.equal(dlg.surface, 'inline-audio');
  assert.equal(dlg.ownership, 'catalog');
  assert.equal(dlg.retryable, false);
  assert.deepEqual(resolveFailureActions({ ownership: dlg.ownership, retryable: dlg.retryable }), {
    retry: false,
    copyReport: true,
    keep: true,
    ownershipAction: 'hide',
  });
  assert.equal(session.requestDeleteFailedChannel(), false);
  assert.equal((await session.confirmDeleteFailedChannel()).ok, false);
  assert.equal(await session.deleteChannel(catRadio.id), false);

  session.keepFailedChannel();
  assert.equal(session.state.failureDialog, null);
  assert.equal(session.state.sources.length, 2);

  // Full-screen video 503 (retryable per 06 section 5.3)
  mode = 'http503';
  session.playChannel(catTV.id);
  await flushMicrotasks(20);
  dlg = session.state.failureDialog;
  assert.ok(dlg);
  assert.equal(dlg.surface, 'full-screen');
  assert.equal(dlg.ownership, 'catalog');
  assert.equal(dlg.retryable, true);
  assert.equal(resolveFailureActions({ ownership: dlg.ownership, retryable: dlg.retryable }).ownershipAction, 'hide');

  const hideRes = await session.hideFailedChannel();
  assert.equal(hideRes.ok, true);
  assert.equal(session.state.failureDialog, null);
  assert.equal(session.state.hiddenCatalogCount, 1);
  assert.equal(session.state.visible.some((r) => r.id === catTV.id), false);
  assert.equal(session.state.sources.some((r) => r.id === catTV.id), true);
});

await check('STREAM-BANK rule 16 (AK): Hide persists across refresh/omission/reappearance and unhide/reset preserves pins and order', async () => {
  const store = createStreamsStore({ idbFactory: null });
  await store.mergeCatalog([
    { title: 'Cat A', url: 'https://cat.example/a.mp3', mediaKind: 'AUDIO' },
    { title: 'Cat B', url: 'https://cat.example/b.mp3', mediaKind: 'AUDIO' },
  ]);
  let rows = (await store.loadAll()).sources;
  const catA = rows.find((r) => r.url === 'https://cat.example/a.mp3');
  const catB = rows.find((r) => r.url === 'https://cat.example/b.mp3');
  await store.pinToTop(catA.id);
  await store.pinToTop(catB.id);
  await store.reorderPinned([catB.id, catA.id]);

  // Deleting a catalog row via guarded API is refused; hiding a user row is refused
  assert.equal((await store.removeUserChannel(catA.id)).ok, false);
  const manual = await store.addManual({ title: 'User Row', url: 'https://user.example/1.mp3' });
  assert.equal((await store.hideCatalogChannel(manual.channel.id)).ok, false);

  const session = createStreamsSession({ store });
  await session.init();
  await session.hideCatalogChannel(catA.id);
  assert.equal(session.state.hiddenCatalogCount, 1);
  assert.equal(session.state.visible.some((r) => r.url === catA.url), false);

  // Bank omits Cat A, then restores Cat A with updated title
  await store.mergeCatalog([
    { title: 'Cat B', url: 'https://cat.example/b.mp3', mediaKind: 'AUDIO' },
  ]);
  await store.mergeCatalog([
    { title: 'Cat A Back', url: 'https://cat.example/a.mp3', mediaKind: 'AUDIO' },
    { title: 'Cat B', url: 'https://cat.example/b.mp3', mediaKind: 'AUDIO' },
  ]);
  await session.init();
  assert.equal(session.state.hiddenCatalogCount, 1);
  assert.equal(session.state.hiddenCatalog[0].title, 'Cat A Back');
  assert.equal(session.state.visible.some((r) => r.url === catA.url), false);

  await session.unhideCatalogChannel(catA.url);
  assert.equal(session.state.hiddenCatalogCount, 0);
  const restoredA = session.state.visible.find((r) => r.url === catA.url);
  assert.ok(restoredA);
  assert.equal(restoredA.title, 'Cat A Back');
  assert.equal(restoredA.pinned, true);
  assert.equal(restoredA.sortIndex, 1);

  await session.hideCatalogChannel(restoredA.id);
  assert.equal(session.state.hiddenCatalogCount, 1);
  await session.resetHiddenCatalogChannels();
  assert.equal(session.state.hiddenCatalogCount, 0);
  assert.equal(session.state.visible.some((r) => r.url === catA.url), true);
});

await check('STREAM-BANK rule 16 (AK): user-owned confirmed Delete and unknown-ownership omission', async () => {
  const store = createStreamsStore({ idbFactory: null });
  const m = await store.addManual({ title: 'My Manual Station', url: 'https://user.example/manual.mp3' });
  await store.importPlaylistEntries([{ title: 'My Imported Station', url: 'https://user.example/imported.mp3', mediaKind: 'AUDIO' }]);
  const all = (await store.loadAll()).sources;
  const imported = all.find((r) => r.sourceOrigin === 'IMPORTED');

  const ft = makeFakeTimers();
  const session = createStreamsSession({
    store,
    timers: ft.timers,
    audioFactory: () => makeFakeMedia(),
    fetchImpl: async () => ({ ok: false, status: 403, url: 'https://user.example/manual.mp3' }),
  });
  await session.init();

  // Manual: unconfirmed delete refuses; dismiss keeps; confirm removes only that row
  session.playChannel(m.channel.id);
  await flushMicrotasks(20);
  assert.equal(session.state.failureDialog.ownership, 'user');
  assert.equal((await session.confirmDeleteFailedChannel()).ok, false);
  assert.equal(session.requestDeleteFailedChannel(), true);
  assert.equal(session.state.failureDialog.confirmingDelete, true);
  assert.equal(session.state.failureDialog.channelTitle, 'My Manual Station');
  assert.equal(session.cancelDeleteFailedChannel(), true);
  assert.equal(session.state.failureDialog.confirmingDelete, false);
  assert.equal(session.state.sources.length, 2);

  assert.equal(session.requestDeleteFailedChannel(), true);
  assert.equal((await session.confirmDeleteFailedChannel()).ok, true);
  assert.equal(session.state.sources.length, 1);
  assert.equal(session.state.sources[0].id, imported.id);

  // Imported channel also gets confirmed Delete
  session.playChannel(imported.id);
  await flushMicrotasks(20);
  assert.equal(session.state.failureDialog.ownership, 'user');
  assert.equal(session.requestDeleteFailedChannel(), true);
  assert.equal((await session.confirmDeleteFailedChannel()).ok, true);
  assert.equal(session.state.sources.length, 0);

  // Unknown ownership: offers Retry/Copy report/Keep only
  const unknownRow = { id: 'unk-1', title: 'Unknown Stream', url: 'https://unk.example/live.mp3', mediaKind: 'AUDIO', sourceOrigin: 'MYSTERY', pinned: false, sortIndex: 0 };
  const unkStore = {
    async loadAll() { return { sources: [unknownRow], catalogMeta: null, atlas: null, qualityMemory: {}, trackMemory: {}, hiddenCatalog: {} }; },
    async hideCatalogChannel() { throw new Error('must not hide unknown'); },
    async removeUserChannel() { return { ok: false, reason: 'not-user-owned' }; },
  };
  const unkSession = createStreamsSession({
    store: unkStore,
    timers: ft.timers,
    audioFactory: () => makeFakeMedia(),
    fetchImpl: async () => ({ ok: false, status: 404, url: unknownRow.url }),
  });
  await unkSession.init();
  unkSession.playChannel('unk-1');
  await flushMicrotasks(20);
  const unkDlg = unkSession.state.failureDialog;
  assert.equal(unkDlg.ownership, 'unknown');
  assert.deepEqual(resolveFailureActions({ ownership: unkDlg.ownership, retryable: unkDlg.retryable }), {
    retry: false,
    copyReport: true,
    keep: true,
    ownershipAction: 'none',
  });
  assert.equal((await unkSession.hideFailedChannel()).ok, false);
  assert.equal(unkSession.requestDeleteFailedChannel(), false);
  assert.equal(unkSession.state.sources.length, 1);
});

await check('STREAM-BANK rule 16 (AL): Copy report copies allowlisted fields only on explicit request and redacts secrets', async () => {
  const reportUnknownErr = buildFailureReport({
    productVersion: '26.1215.1',
    surface: 'full-screen',
    url: 'https://user:s3cr3t@192.168.10.55:8443/live/stream.m3u8?token=tok123&auth=xyz#frag',
    route: 'mse',
    errorReason: 'TypeError: http://internal.local/secret-stack',
  });
  assert.equal(reportUnknownErr, 'product_version=26.1215.1\nsurface=full-screen\ntransport=hls-mse');
  for (const forbidden of ['user', 's3cr3t', '192.168.10.55', 'tok123', 'xyz', 'frag', 'internal.local', 'TypeError', 'secret-stack']) {
    assert.equal(reportUnknownErr.includes(forbidden), false, `report leaked ${forbidden}`);
  }
  assert.equal(classifyFailureCode('http-404'), 'http-404');
  assert.equal(classifyFailureCode('TypeError: bad'), null);
  assert.equal(classifyTransportCategory({ surface: 'inline-audio', url: 'https://u:p@10.0.0.1/a.mp3?t=1', route: 'none' }), 'https-audio');

  const store = createStreamsStore({ idbFactory: null });
  const sensitive = await store.addManual({
    title: 'Private Secret Cam',
    url: 'https://alice:hunter2@192.168.1.99/cam.mp3?token=secretToken99',
  });
  const copied = [];
  let networkCalls = 0;
  const session = createStreamsSession({
    store,
    productVersion: '26.1215.1',
    copyText: async (text) => { copied.push(text); return true; },
    audioFactory: () => makeFakeMedia(),
    fetchImpl: async () => {
      networkCalls += 1;
      return { ok: false, status: 404, url: sensitive.channel.url };
    },
  });
  await session.init();
  session.playChannel(sensitive.channel.id);
  await flushMicrotasks(20);
  assert.equal(copied.length, 0);
  assert.equal(session.state.failureDialog.copyStatus, null);

  const callsBeforeCopy = networkCalls;
  const res = await session.copyFailureReport();
  assert.equal(res.ok, true);
  assert.equal(copied.length, 1);
  assert.equal(copied[0], 'product_version=26.1215.1\nsurface=inline-audio\ntransport=https-audio\nfailure_code=http-404');
  for (const forbidden of ['alice', 'hunter2', '192.168.1.99', 'secretToken99', 'Private Secret Cam']) {
    assert.equal(copied[0].includes(forbidden), false, `clipboard leaked ${forbidden}`);
  }
  assert.equal(networkCalls, callsBeforeCopy);
  assert.ok(session.state.failureDialog);
  assert.equal(session.state.failureDialog.copyStatus, 'copied');
  assert.equal(session.state.sources.length, 1);
});

await check('STREAM-BANK rule 16 (AM.7) & 2.18 (item AN): Retry starts fresh prepare and delivery-web-v1 route is unchanged', async () => {
  assert.equal(
    BROWSER_CATALOG_URL,
    'https://raw.githubusercontent.com/SerZhyAle/FastMediaSorter_mob_v2/delivery-web-v1/stream-catalog.zip',
  );
  const store = createStreamsStore({ idbFactory: null });
  await store.mergeCatalog([{ title: 'Silent Radio', url: 'https://silent.example/live.mp3', mediaKind: 'AUDIO' }]);
  const ft = makeFakeTimers();
  const session = createStreamsSession({
    store,
    timers: ft.timers,
    audioFactory: () => makeFakeMedia(),
    fetchImpl: async () => { throw new TypeError('cors blocked'); },
  });
  await session.init();
  const ch = session.state.visible[0];
  session.playChannel(ch.id);
  await flushMicrotasks(20);
  assert.equal(session.state.failureDialog, null);

  ft.advance(FIRST_CONNECT_TIMEOUT_MS + 1);
  assert.ok(session.state.failureDialog);
  assert.equal(session.state.failureDialog.failureCode, 'timeout');
  assert.equal(session.state.failureDialog.retryable, true);

  assert.equal(session.retryFailedChannel(), true);
  assert.equal(session.state.failureDialog, null);
  await flushMicrotasks(20);
  ft.advance(FIRST_CONNECT_TIMEOUT_MS + 1);
  assert.ok(session.state.failureDialog);
  assert.equal(session.state.failureDialog.failureCode, 'timeout');
});

await check('STREAM-BANK rule 16 DOM view: renders ownership actions, confirmation, Escape/backdrop Keep, and hidden panel', async () => {
  const prevDocument = globalThis.document;
  const doc = makeViewDom();
  globalThis.document = doc;
  try {
    const store = createStreamsStore({ idbFactory: null });
    await store.mergeCatalog([{ title: 'Dom Cat', url: 'https://dom.example/cat.mp3', mediaKind: 'AUDIO' }]);
    const manual = await store.addManual({ title: 'Dom User', url: 'https://dom.example/user.mp3' });
    const ft = makeFakeTimers();
    let view;
    const session = createStreamsSession({
      store,
      timers: ft.timers,
      audioFactory: () => makeFakeMedia(),
      copyText: async () => true,
      fetchImpl: async () => ({ ok: false, status: 404, url: 'https://dom.example/x.mp3' }),
      onChange: () => view?.update(),
    });
    await session.init();
    view = createStreamsView({
      session,
      getStrings: () => getStreamsStrings('en'),
    });

    const cat = session.state.visible.find((r) => r.title === 'Dom Cat');
    session.playChannel(cat.id);
    await flushMicrotasks(20);
    assert.ok(view.root.querySelector('[data-command="streams.failureCopyReport"]'));
    assert.ok(view.root.querySelector('[data-command="streams.failureHide"]'));
    assert.ok(view.root.querySelector('[data-command="streams.failureKeep"]'));
    assert.equal(view.root.querySelector('[data-command="streams.failureDelete"]'), null);

    // Backdrop click acts as Keep
    const overlay = view.root.querySelector('#streams-failure-overlay');
    overlay.dispatchEvent({ type: 'click', target: overlay, preventDefault() {}, stopPropagation() {} });
    assert.equal(session.state.failureDialog, null);

    // Hide via card -> Hidden toolbar button -> Show restores
    view.root.querySelector('[data-command="streams.cardHide"]').click();
    await flushMicrotasks(20);
    assert.equal(session.state.hiddenCatalogCount, 1);
    const hiddenBtn = view.root.querySelector('[data-command="streams.toggleHidden"]');
    assert.equal(hiddenBtn.hidden, false);
    hiddenBtn.click();
    assert.ok(view.root.querySelector('#streams-hidden-catalog-panel'));
    view.root.querySelector('[data-command="streams.hiddenShow"]').click();
    await flushMicrotasks(20);
    assert.equal(session.state.hiddenCatalogCount, 0);

    // User-owned Delete confirmation + Escape dismiss + confirm
    session.playChannel(manual.channel.id);
    await flushMicrotasks(20);
    view.root.querySelector('[data-command="streams.failureDelete"]').click();
    const confirmDlg = view.root.querySelector('#streams-delete-confirm-dialog');
    assert.ok(confirmDlg);
    assert.ok(confirmDlg.textContent.includes('Dom User'));
    confirmDlg.dispatchEvent({ type: 'keydown', key: 'Escape', target: confirmDlg, preventDefault() {}, stopPropagation() {} });
    assert.equal(session.state.failureDialog.confirmingDelete, false);
    view.root.querySelector('[data-command="streams.failureDelete"]').click();
    view.root.querySelector('[data-command="streams.failureDeleteConfirm"]').click();
    await flushMicrotasks(20);
    assert.equal(session.state.sources.some((r) => r.id === manual.channel.id), false);
  } finally {
    globalThis.document = prevDocument;
  }
});

console.log(`STREAMS: PASS (${passed} checks)`);
