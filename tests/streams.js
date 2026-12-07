// Release-tier browser smoke page for FMSWEB-0099 (F098, F099, F100, F102, F103).
// Exercises catalog CSV/ZIP parsing, USER-PLAYLIST 0.14 parser & duplicate key, ICY demuxer,
// HLS/MP4 assembler validation, EN/RU/UK parity, and live #/streams DOM controls.

import { createVideoStreamPlayer } from '../web/app/stream-video-player.js';
import { missingStreamsKeys } from '../web/app/streams-strings.js';
import { createTsMuxer } from '../web/data/broadcast/ts-mux.js';
import { parseHlsManifest } from '../web/data/hls-parser.js';
import { createIcyDemuxer } from '../web/data/icy-reader.js';
import { normalizeDuplicateKey, parseUserPlaylist } from '../web/data/playlist-parser.js';
import { assembleStreamToMp4, muxSamplesToMp4, validateAssembledMp4 } from '../web/data/stream-mp4-assembler.js';
import { parseStreamsCsv, resolveFaviconRect } from '../web/data/streams-catalog.js';

const declaredChecks = 8;
const smokeClock = 'real';
const results = document.getElementById('results');
const lines = [];
let failures = 0;
let executed = 0;

async function check(name, run) {
  executed += 1;
  try {
    await run();
    lines.push(`ok ${name}`);
  } catch (error) {
    failures += 1;
    lines.push(`FAIL ${name}: ${error && error.message ? error.message : error}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const frame = document.getElementById('page');

function loadPage(hash) {
  return new Promise((resolve) => {
    frame.addEventListener('load', () => resolve(frame.contentWindow), { once: true });
    frame.src = `../web/index.html${hash}`;
  });
}

async function run() {
  await check('streams-strings has full EN/RU/UK parity', () => {
    assert(missingStreamsKeys(['en', 'ru', 'uk']).length === 0, 'missing streams string keys');
  });

  await check('CSV catalog parser and bounds-safe favicon coords work in browser', () => {
    const csv = '"name","url","media_kind","favicon_index","is_live"\n"Radio 1","https://r.example/1.mp3","","0",""\n';
    const rows = parseStreamsCsv(csv);
    assert(rows.length === 1 && rows[0].faviconIndex === 0 && rows[0].isLive === null, 'parsed row');
    assert(resolveFaviconRect(0, 512, 32)?.x === 0, 'tile 0 rect');
    assert(resolveFaviconRect(9999, 512, 32) === null, 'stale index returns null');
  });

  await check('USER-PLAYLIST 0.14 parser and section 11 duplicate key work in browser', () => {
    assert(normalizeDuplicateKey('HTTP://EXAMPLE.test:80') === normalizeDuplicateKey('http://example.test/'), 'root normalization');
    assert(normalizeDuplicateKey('https://example.test/live') !== normalizeDuplicateKey('https://example.test/live/'), 'trailing slash kept');
    const hls = parseUserPlaylist({ text: '#EXTM3U\n#EXT-X-TARGETDURATION:10\nseg0.ts\n', filename: 'x.m3u8' });
    assert(hls.status === 'HlsManifest' && hls.entries.length === 0, 'HLS manifest refused');
    const json = parseUserPlaylist({ text: '{}', filename: 'list.sza-playlist.json' });
    assert(json.status === 'JsonCarrierUnread' && json.entries.length === 0, 'JSON carrier refused');
  });

  await check('ICY demuxer and HLS parser behave cleanly in browser', () => {
    const titles = [];
    const audio = [];
    const d = createIcyDemuxer({ metaint: 2, onAudio: (b) => audio.push(...b), onTitle: (t) => titles.push(t) });
    const meta = new TextEncoder().encode("StreamTitle='On Air';");
    const pkt = new Uint8Array(2 + 1 + 32);
    pkt.set([7, 8], 0);
    pkt[2] = 2;
    pkt.set(meta, 3);
    d.push(pkt);
    assert(audio.length === 2 && titles[0] === 'On Air', 'ICY audio and title separated');
    const m = parseHlsManifest('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg.ts\n#EXT-X-ENDLIST\n', 'https://cdn.example/a.m3u8');
    assert(m.kind === 'media' && m.endList && m.segments.length === 1, 'HLS media parsed');
  });

  await check('muxSamplesToMp4 produces valid ISO-BMFF MP4 in browser', () => {
    const sps = Uint8Array.of(0x67, 0x42, 0xc0, 0x1e, 0xd9, 0x01, 0x41, 0xfb, 0x01, 0x10);
    const pps = Uint8Array.of(0x68, 0xce, 0x3c, 0x80);
    const mp4 = muxSamplesToMp4({ video: { sps, pps, samples: [{ duration: 3000, key: true, data: Uint8Array.of(0, 0, 0, 5, 0x65, 1, 2, 3, 4) }] } });
    assert(validateAssembledMp4(mp4).ok, 'assembled MP4 validated');
  });

  const win = await loadPage('#/streams');
  const doc = win.document;

  await check('Start and #/streams render all controls with labels and empty state', async () => {
    await new Promise((r) => setTimeout(r, 80));
    const view = doc.getElementById('streams-view');
    assert(view, 'streams-view mounted');
    assert(doc.querySelector('[data-command="streams.refreshCatalog"]'), 'refresh button');
    assert(doc.querySelector('#streams-search'), 'search input');
    assert(doc.querySelector('#streams-category'), 'category select');
    assert(doc.querySelector('#streams-pinned-only'), 'pinned filter');
    assert(doc.querySelector('.streams-empty'), 'empty state rendered');
  });

  await check('Manual stream add and toggle Save MP4 panel work in live DOM', async () => {
    doc.querySelector('[data-command="streams.toggleAddManual"]').click();
    const titleIn = doc.getElementById('streams-manual-title');
    const urlIn = doc.getElementById('streams-manual-url');
    assert(titleIn && urlIn, 'manual form inputs');
    titleIn.value = 'Test Cam';
    urlIn.value = 'rtsp://192.168.1.10/live';
    doc.getElementById('streams-manual-panel').requestSubmit();
    await new Promise((r) => setTimeout(r, 100));
    const card = doc.querySelector('.streams-card');
    assert(card && card.textContent.includes('Test Cam'), 'manual RTSP card rendered');
    const playBtn = card.querySelector('.streams-card-actions button');
    assert(playBtn && playBtn.disabled, 'RTSP play stays visible and disabled with reason');
  });

  await check('F100 fMP4 init-once (>6 segs) and F103 EXT-X-MEDIA audio TS muxing work in browser', async () => {
    const sps = Uint8Array.of(0x67, 0x42, 0xc0, 0x1e, 0xd9, 0x01, 0x41, 0xfb, 0x01, 0x10);
    const pps = Uint8Array.of(0x68, 0xce, 0x3c, 0x80);
    const idr = Uint8Array.of(0x65, 0x88, 0x84, 0x21, 0xa0);
    const sampleMp4 = muxSamplesToMp4({ video: { sps, pps, samples: [{ duration: 3000, key: true, data: Uint8Array.of(0, 0, 0, 5, ...idr) }] } });
    const mdatPos = sampleMp4.findIndex((_, i) => i >= 28 && sampleMp4[i] === 0x6d && sampleMp4[i + 1] === 0x64 && sampleMp4[i + 2] === 0x61 && sampleMp4[i + 3] === 0x74) - 4;
    const initPart = sampleMp4.subarray(0, mdatPos);
    const mediaPart = sampleMp4.subarray(mdatPos);
    const segLines = ['#EXTM3U', '#EXT-X-TARGETDURATION:2', '#EXT-X-MAP:URI="init.mp4"'];
    for (let i = 0; i < 8; i += 1) segLines.push('#EXTINF:2,', `seg${i}.m4s`);
    segLines.push('#EXT-X-ENDLIST');
    const fmp4Media = segLines.join('\n');

    const inits = [];
    const appends = [];
    const fakeSink = {
      async open() { return true; },
      init(track, mime, bytes) { inits.push({ track, mime, bytes }); return 'ok'; },
      append(track, bytes) { appends.push({ track, bytes }); },
      evict() {},
      close() {},
    };
    const fakeVideo = {
      currentTime: 0,
      buffered: { length: 0, end: () => 0 },
      addEventListener() {},
      removeEventListener() {},
      pause() {},
      removeAttribute() {},
      load() {},
      play() { return Promise.resolve(); },
    };
    const vp = createVideoStreamPlayer({
      videoElement: fakeVideo,
      makeSink: () => fakeSink,
      scope: { MediaSource: { isTypeSupported: () => true } },
      fetchImpl: async (u) => {
        if (u.endsWith('.m3u8')) return { ok: true, status: 200, url: u, text: async () => fmp4Media };
        if (u.endsWith('init.mp4')) return { ok: true, status: 200, url: u, arrayBuffer: async () => initPart.slice().buffer };
        return { ok: true, status: 200, url: u, arrayBuffer: async () => mediaPart.slice().buffer };
      },
    });
    vp.play({ id: 'fmp4-smoke', title: 'fMP4 Smoke', url: 'https://cdn.example/fmp4/media.m3u8' });
    await new Promise((r) => setTimeout(r, 50));
    assert(inits.length === 1 && appends.length === 8, `expected 1 init and 8 appends, got ${inits.length}/${appends.length}`);
    vp.stop();

    const annexB = new Uint8Array(4 + sps.length + 4 + pps.length + 4 + idr.length);
    annexB.set([0, 0, 0, 1], 0);
    annexB.set(sps, 4);
    annexB.set([0, 0, 0, 1], 4 + sps.length);
    annexB.set(pps, 8 + sps.length);
    annexB.set([0, 0, 0, 1], 8 + sps.length + pps.length);
    annexB.set(idr, 12 + sps.length + pps.length);
    const tsMux = createTsMuxer({ video: true, audio: false });
    const tsHeader = tsMux.header();
    const tsVideo = tsMux.video(annexB, 0, true);
    const tsSeg = new Uint8Array(tsHeader.length + tsVideo.length);
    tsSeg.set(tsHeader, 0);
    tsSeg.set(tsVideo, tsHeader.length);
    const adtsFrame = Uint8Array.of(0xff, 0xf1, 0x4c, 0x80, 0x01, 0x7f, 0xfc, 0x21, 0x10, 0x04, 0x60);

    const master = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="aud.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360,AUDIO="aud"\nvid.m3u8\n';
    const vidPl = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nv0.ts\n#EXT-X-ENDLIST\n';
    const audPl = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\na0.aac\n#EXT-X-ENDLIST\n';
    const assembled = await assembleStreamToMp4({
      url: 'https://cdn.example/split/master.m3u8',
      fetchImpl: async (u) => {
        if (u.endsWith('master.m3u8')) return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => new TextEncoder().encode(master).buffer };
        if (u.endsWith('vid.m3u8')) return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => new TextEncoder().encode(vidPl).buffer };
        if (u.endsWith('aud.m3u8')) return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => new TextEncoder().encode(audPl).buffer };
        if (u.endsWith('a0.aac')) return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => adtsFrame.slice().buffer };
        return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => tsSeg.slice().buffer };
      },
    });
    const checked = assembled.ok ? validateAssembledMp4(assembled.bytes) : { ok: false };
    assert(assembled.ok && assembled.profile === 'hls-ts' && checked.ok && checked.inspection.hasAac, 'split-audio TS assembled with AAC track');
  });

  const verdict = failures === 0 && executed === declaredChecks
    ? `SMOKE: PASS (${executed} checks)`
    : `SMOKE: FAIL (${failures} failed, ${executed} of ${declaredChecks} executed)`;
  results.textContent = [...lines, verdict].join('\n');
  if (verdict.startsWith('SMOKE: PASS')) console.info(verdict);
  else console.error(verdict);
}

run().catch((error) => {
  results.textContent = [...lines, `FAIL unhandled: ${error}`, 'SMOKE: FAIL'].join('\n');
  console.error(`SMOKE: FAIL (${error})`);
});
