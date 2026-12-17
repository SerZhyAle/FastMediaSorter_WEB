// Fast Node verification suite for FMSWEB-0092 (matrix rows 69-73, 75-79, 157-159;
// register F069..F073, F075..F079, F157..F159).

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  decodeIso639Packed,
  findSidecarTracks,
  inspectMediaTracks,
  isCodecSupportedByBrowser,
} from '../web/data/media-tracks.js';
import {
  activeCuesAt,
  cuesToVtt,
  parseAss,
  parseLrc,
  parseSrt,
  parseSubtitles,
  parseVtt,
} from '../web/data/subtitles.js';
import {
  findFolderCover,
  parseAudioTags,
  parseFlacTags,
  parseId3v2,
} from '../web/data/audio-tags.js';
import { createMediaSessionBridge } from '../web/data/media-session.js';
import { balancePresets, createAudioProcessor } from '../web/data/audio-processor.js';
import { createMidiMediaAdapter, isMidiBytes, isMidiFileName, parseMidi } from '../web/data/midi-player.js';
import { searchCoverArt, searchLyrics } from '../web/data/audio-online.js';
import { createBackdropStore } from '../web/data/audio-backdrops.js';
import { createXrSnapshot, probeWebXrSupport, restoreXrSnapshot, triggerHapticPulse } from '../web/data/webxr-session.js';
import { createSleepTimer, maxSleepMinutes } from '../web/app/sleep-timer.js';
import {
  classifyPlayerPointerGesture,
  clampBrightnessDim,
  defaultTouchZoneMap,
  zoneIndexForPoint,
} from '../web/app/touch-zones.js';
import { classifyMediaUrl } from '../web/app/media-url.js';
import {
  computeEyeCropTransform,
  detectStereoProjection,
  resolveEffectiveStereo,
} from '../web/app/stereo-projection.js';
import { buildYoutubeMusicUrl, cleanTrackTitle, findActiveLyricIndex } from '../web/app/audio-extras.js';
import { nextTrackIndex, normalizeLang, pickPreferredTrackIndex } from '../web/app/player-tracks.js';
import { defaultLocalSettings, normalizeLocalSettings } from '../web/app/local-settings.js';
import { commandChords, viewerCommand } from '../web/app/viewer-keys.js';
import { missingPlayerKeys } from '../web/app/player-strings.js';
import { helpEntries } from '../web/app/help.js';
import { missingHelpTexts } from '../web/app/help-text.js';
import { localeCodes } from '../web/app/strings.js';

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
}

function makeBox(type, payload) {
  const buf = new Uint8Array(8 + payload.length);
  const size = buf.length;
  buf[0] = (size >>> 24) & 0xff;
  buf[1] = (size >>> 16) & 0xff;
  buf[2] = (size >>> 8) & 0xff;
  buf[3] = size & 0xff;
  for (let i = 0; i < 4; i += 1) buf[4 + i] = type.charCodeAt(i);
  buf.set(payload, 8);
  return buf;
}

function concatBytes(...parts) {
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) { out.set(p, offset); offset += p.length; }
  return out;
}

function synchsafeBytes(n) {
  return [(n >>> 21) & 0x7f, (n >>> 14) & 0x7f, (n >>> 7) & 0x7f, n & 0x7f];
}

await check('F069: ISO-639 packed decode, MP4/MKV track inspection, AC-3 support check and preferred language pick', () => {
  // 'eng' = (5<<10)|(14<<5)|7 = 5575
  assert.equal(decodeIso639Packed((5 << 10) | (14 << 5) | 7), 'eng');
  assert.equal(decodeIso639Packed(0x55c4), '');

  // Build minimal ISO BMFF with two audio tracks (rus ac-3, eng mp4a)
  const ftyp = makeBox('ftyp', new TextEncoder().encode('isom\0\0\0\0'));
  const tkhd1 = makeBox('tkhd', new Uint8Array(20).fill(0).map((v, i) => (i === 15 ? 1 : v)));
  const mdhd1 = makeBox('mdhd', new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0x4a, 0xb3, 0, 0])); // rus
  const hdlr1 = makeBox('hdlr', concatBytes(new Uint8Array(8), new TextEncoder().encode('soun\0\0\0\0')));
  const stsd1 = makeBox('stsd', concatBytes(new Uint8Array(12), new TextEncoder().encode('ac-3'), new Uint8Array(16)));
  const trak1 = makeBox('trak', concatBytes(tkhd1, makeBox('mdia', concatBytes(mdhd1, hdlr1, makeBox('minf', makeBox('stbl', stsd1))))));

  const tkhd2 = makeBox('tkhd', new Uint8Array(20).fill(0).map((v, i) => (i === 15 ? 2 : v)));
  const mdhd2 = makeBox('mdhd', new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0x15, 0xc7, 0, 0])); // eng
  const stsd2 = makeBox('stsd', concatBytes(new Uint8Array(12), new TextEncoder().encode('mp4a'), new Uint8Array(16)));
  const trak2 = makeBox('trak', concatBytes(tkhd2, makeBox('mdia', concatBytes(mdhd2, hdlr1, makeBox('minf', makeBox('stbl', stsd2))))));

  const mp4 = concatBytes(ftyp, makeBox('moov', concatBytes(trak1, trak2)));
  const mockMedia = { canPlayType: (m) => (m.includes('mp4a') ? 'probably' : '') };
  const tracks = inspectMediaTracks(mp4, null, mockMedia, null);
  assert.equal(tracks.audioTracks.length, 2);
  assert.equal(tracks.audioTracks[0].language, 'rus');
  assert.equal(tracks.audioTracks[0].supported, false);
  assert.equal(tracks.audioTracks[1].language, 'eng');
  assert.equal(tracks.audioTracks[1].supported, true);
  assert.equal(isCodecSupportedByBrowser('A_AC3', mockMedia, null), false);
  assert.equal(normalizeLang('en-US'), 'eng');
  assert.equal(pickPreferredTrackIndex(tracks.audioTracks, 'en'), 1);
  assert.equal(nextTrackIndex(tracks.audioTracks, 0, { allowOff: false }), 1);
  assert.equal(nextTrackIndex(tracks.audioTracks, 1, { allowOff: true }), -1);

  const sidecars = findSidecarTracks('movie.mkv', [
    { name: 'movie.uk.srt', isFolder: false },
    { name: 'movie.en.m4a', isFolder: false },
    { name: 'other.srt', isFolder: false },
  ]);
  assert.equal(sidecars.subtitles.length, 1);
  assert.equal(sidecars.subtitles[0].language, 'uk');
  assert.equal(sidecars.audio.length, 1);
  assert.equal(sidecars.audio[0].language, 'en');
  assert.equal(viewerCommand({ key: 'a', code: 'KeyA' }, { isPlayer: true }), 'cycleAudioTrack');
  assert.equal(commandChords.cycleAudioTrack, 'A');
});

await check('F070: SRT, WebVTT, ASS/SSA parsing, WebVTT export and cue lookup', () => {
  const srt = '\uFEFF1\r\n00:00:01,500 --> 00:00:03,000\r\n<i>Hello</i> world\r\n\r\n2\r\n00:00:04,000 --> 00:00:05,500\r\nSecond line\r\n';
  const srtCues = parseSrt(srt);
  assert.equal(srtCues.length, 2);
  assert.equal(srtCues[0].text, 'Hello world');
  assert.equal(activeCuesAt(srtCues, 2.0)[0].text, 'Hello world');

  const vtt = cuesToVtt(srtCues);
  assert.ok(vtt.startsWith('WEBVTT'));
  assert.equal(parseVtt(vtt).length, 2);

  const ass = '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.50,Default,,0,0,0,,{\\an8}Line1\\NLine2\n';
  const assCues = parseAss(ass);
  assert.equal(assCues.length, 1);
  assert.equal(assCues[0].text, 'Line1\nLine2');
  assert.equal(parseSubtitles(ass, 'clip.ass').length, 1);
  assert.equal(viewerCommand({ key: 'v', code: 'KeyV' }, { isPlayer: true }), 'cycleSubtitleTrack');
  assert.equal(commandChords.cycleSubtitleTrack, 'V');
});

await check('F071: sleep timer up to 180 min with fade-out and playback order normalization', () => {
  let fakeNow = 1000;
  let timerCb = null;
  let fadeVal = 1;
  let expired = false;
  const timer = createSleepTimer({
    now: () => fakeNow,
    setIntervalFn: (fn) => { timerCb = fn; return 1; },
    clearIntervalFn: () => { timerCb = null; },
    onFade: (v) => { fadeVal = v; },
    onExpire: () => { expired = true; },
  });
  assert.equal(timer.start(999, { fade: true }), maxSleepMinutes);
  assert.equal(timer.remainingSeconds(), 180 * 60);
  fakeNow += (180 * 60 - 5) * 1000;
  timerCb();
  assert.ok(Math.abs(fadeVal - 0.5) < 0.01);
  fakeNow += 5000;
  timerCb();
  assert.equal(expired, true);
  assert.equal(timer.active(), false);

  const norm = normalizeLocalSettings({ playbackOrder: 'repeat-one', subtitleSize: 'xlarge', subtitleColor: 'yellow' });
  assert.equal(norm.playbackOrder, 'repeat-one');
  assert.equal(norm.subtitleSize, 'xlarge');
  assert.equal(norm.subtitleColor, 'yellow');
});

await check('F072: 3x3 touch zones, swipe navigation and edge brightness/volume bars', () => {
  assert.equal(defaultTouchZoneMap.length, 9);
  assert.equal(defaultTouchZoneMap[4], 'playPause');
  assert.equal(zoneIndexForPoint(0.5, 0.5), 4);
  assert.equal(zoneIndexForPoint(0.1, 0.1), 0);
  assert.equal(zoneIndexForPoint(0.9, 0.9), 8);

  const swipeLeft = classifyPlayerPointerGesture({ startX: 300, startY: 200, endX: 120, endY: 205, stageWidth: 800, stageHeight: 400 });
  assert.deepEqual(swipeLeft, { kind: 'swipe', action: 'next' });
  const leftEdge = classifyPlayerPointerGesture({ startX: 40, startY: 300, endX: 42, endY: 160, stageWidth: 800, stageHeight: 400 });
  assert.equal(leftEdge.kind, 'vertical');
  assert.equal(leftEdge.target, 'brightness');
  const rightEdge = classifyPlayerPointerGesture({ startX: 760, startY: 300, endX: 758, endY: 160, stageWidth: 800, stageHeight: 400 });
  assert.equal(rightEdge.kind, 'vertical');
  assert.equal(rightEdge.target, 'volume');
  assert.equal(clampBrightnessDim(5), 0.85);
});

await check('F073 & F076: PiP command key, MediaSession bridge and black screen key B', () => {
  assert.equal(viewerCommand({ key: 'p', code: 'KeyP' }, { isPlayer: true }), 'togglePip');
  assert.equal(viewerCommand({ key: 'b', code: 'KeyB' }, { isPlayer: true }), 'toggleBlackScreen');
  assert.equal(commandChords.toggleBlackScreen, 'B');

  const handlers = new Map();
  let lastPos = null;
  const mockNav = {
    mediaSession: {
      metadata: null,
      playbackState: 'none',
      setActionHandler: (name, fn) => handlers.set(name, fn),
      setPositionState: (pos) => { lastPos = pos; },
    },
  };
  const bridge = createMediaSessionBridge({ navigatorObject: mockNav, handlers: { play: () => {}, pause: () => {} } });
  assert.equal(bridge.supported, true);
  bridge.setMetadata({ title: 'Track', artist: 'Artist', album: 'Album' });
  bridge.setPlaybackState('playing');
  bridge.setPositionState({ duration: 100, position: 150, playbackRate: 1 });
  assert.equal(lastPos.position, 100);
  bridge.dispose();
  assert.equal(mockNav.mediaSession.playbackState, 'none');
  assert.equal(handlers.get('play'), null);
});

function resolveContractsRoot() {
  if (process.env.SZA_CONTRACTS_ROOT) return process.env.SZA_CONTRACTS_ROOT;
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const claudeText = fs.readFileSync(path.join(repoRoot, 'CLAUDE.md'), 'utf8');
  const match = claudeText.match(/catalog at `([^`]+)`/);
  if (!match) throw new Error('WAVE-PARTICLES: cannot locate contracts catalog (set SZA_CONTRACTS_ROOT)');
  return match[1];
}

await check('F075: WAVE-PARTICLES 0.16 byte-identical reference, seeded step and ID3v2/FLAC tags', () => {
  const vendored = fs.readFileSync('web/vendor/wave-particles/wave-particles.js');
  const catalogRef = fs.readFileSync(path.join(resolveContractsRoot(), 'animated-backdrop', 'reference', 'wave-particles.js'));
  const h1 = crypto.createHash('sha256').update(vendored).digest('hex');
  const h2 = crypto.createHash('sha256').update(catalogRef).digest('hex');
  assert.equal(h1, h2);

  const ctxOps = [];
  const fakeCanvas = {
    width: 0,
    height: 0,
    clientWidth: 320,
    clientHeight: 180,
    style: {},
    getContext: () => ({
      fillStyle: '',
      strokeStyle: '',
      globalAlpha: 1,
      lineWidth: 1,
      lineCap: '',
      lineJoin: '',
      fillRect: () => ctxOps.push('fillRect'),
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      stroke: () => ctxOps.push('stroke'),
      arc: () => {},
      fill: () => ctxOps.push('fill'),
    }),
  };
  const sandbox = { Math, JSON, Object, Array, String, Number };
  vm.runInNewContext(vendored.toString('utf8'), sandbox);
  const wp = sandbox.WaveParticles.create(fakeCanvas, { random: sandbox.WaveParticles.seededRandom(7), palette: 'GREEN' });
  wp.step(1);
  assert.ok(ctxOps.includes('stroke'));
  assert.ok(ctxOps.includes('fill'));
  assert.equal(wp.snapshot().f, 1);

  // ID3v2.3 tag with TIT2 + TPE1 + APIC
  const mkId3Frame = (id, body) => concatBytes(
    new TextEncoder().encode(id),
    new Uint8Array([(body.length >>> 24) & 0xff, (body.length >>> 16) & 0xff, (body.length >>> 8) & 0xff, body.length & 0xff, 0, 0]),
    body,
  );
  const tit2 = mkId3Frame('TIT2', concatBytes(new Uint8Array([3]), new TextEncoder().encode('Song Name')));
  const tpe1 = mkId3Frame('TPE1', concatBytes(new Uint8Array([3]), new TextEncoder().encode('Band')));
  const apic = mkId3Frame('APIC', concatBytes(new Uint8Array([0]), new TextEncoder().encode('image/png\0'), new Uint8Array([3, 0, 1, 2, 3, 4])));
  const id3Body = concatBytes(tit2, tpe1, apic);
  const id3 = concatBytes(new TextEncoder().encode('ID3'), new Uint8Array([3, 0, 0, ...synchsafeBytes(id3Body.length)]), id3Body);
  const parsedId3 = parseId3v2(id3);
  assert.equal(parsedId3.title, 'Song Name');
  assert.equal(parsedId3.artist, 'Band');
  assert.equal(parsedId3.picture.mime, 'image/png');
  assert.equal(parsedId3.picture.bytes.length, 4);

  // FLAC VORBIS_COMMENT
  const commentStr = new TextEncoder().encode('ALBUM=MyAlbum');
  const vc = new Uint8Array(4 + 4 + 4 + commentStr.length);
  vc[0] = 0; // vendor len 0
  vc[4] = 1; // 1 comment
  vc[8] = commentStr.length;
  vc.set(commentStr, 12);
  const flacHdr = new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x84, (vc.length >>> 16) & 0xff, (vc.length >>> 8) & 0xff, vc.length & 0xff]);
  const parsedFlac = parseAudioTags(concatBytes(flacHdr, vc));
  assert.equal(parsedFlac.album, 'MyAlbum');
  assert.equal(parseFlacTags(new Uint8Array([0])) , null);
  assert.equal(findFolderCover([{ name: 'Cover.JPG', isFolder: false }]).name, 'Cover.JPG');
});

await check('F077 & F157: mono-safe audio processor, balance presets, hue & brightness normalization', () => {
  assert.equal(balancePresets.center, 0);
  assert.equal(balancePresets.left, -0.4);
  assert.equal(balancePresets.right, 0.4);

  const monoNode = { channelCount: 2, channelCountMode: 'max', channelInterpretation: 'speakers', connect: () => {} };
  const panner = { pan: { value: 0 }, connect: () => {} };
  const analyser = { fftSize: 0, frequencyBinCount: 32, connect: () => {}, getByteFrequencyData: () => {} };
  class FakeAudioContext {
    constructor() { this.state = 'running'; this.destination = {}; }
    createMediaElementSource() { return { connect: () => {} }; }
    createGain() { return monoNode; }
    createStereoPanner() { return panner; }
    createAnalyser() { return analyser; }
    close() { return Promise.resolve(); }
  }
  const proc = createAudioProcessor({ media: {}, AudioContextCtor: FakeAudioContext });
  proc.setBalance(-0.4);
  assert.equal(panner.pan.value, -0.4);
  proc.setMono(true);
  assert.equal(monoNode.channelCount, 1);
  assert.equal(monoNode.channelCountMode, 'explicit');
  assert.equal(panner.pan.value, 0);
  proc.dispose();

  const colorNorm = normalizeLocalSettings({ videoHue: 250, videoBrightness: -80 });
  assert.equal(colorNorm.videoHue, 180);
  assert.equal(colorNorm.videoBrightness, -50);
});

await check('F078: Open URL classifies http(s) and refuses smb/sftp/ftp/nfs/rtsp', () => {
  const ok = classifyMediaUrl('https://cdn.example.com/demo/clip%201.mp4?token=abc');
  assert.equal(ok.ok, true);
  assert.equal(ok.displayName, 'clip 1.mp4');
  for (const scheme of ['smb', 'sftp', 'ftp', 'nfs', 'rtsp']) {
    const res = classifyMediaUrl(`${scheme}://nas/share/movie.mkv`);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'native-protocol');
    assert.equal(res.scheme, scheme);
  }
  assert.equal(classifyMediaUrl('javascript:alert(1)').reason, 'unsupported-scheme');
});

await check('F079: Stereo 3D/VR180/360 detection, animated GIF exclusion and single-eye crop', () => {
  assert.deepEqual(detectStereoProjection('clip_SBS_360.mp4', 3840, 1920), { stereo: 'sbs', projection: '360' });
  assert.deepEqual(detectStereoProjection('pano_VR180_OU.jpg', 2048, 2048), { stereo: 'ou', projection: 'vr180' });
  assert.deepEqual(detectStereoProjection('equirect.jpg', 4096, 2048), { stereo: 'mono', projection: '360' });
  assert.deepEqual(resolveEffectiveStereo({
    settingStereo: 'sbs',
    settingProjection: '360',
    detected: { stereo: 'sbs', projection: '360' },
    isAnimatedGif: true,
  }), { stereo: 'mono', projection: 'flat' });
  assert.deepEqual(computeEyeCropTransform('sbs', 'right'), { widthScale: 2, heightScale: 1, offsetXPercent: -50, offsetYPercent: 0 });
  assert.deepEqual(computeEyeCropTransform('ou', 'right'), { widthScale: 1, heightScale: 2, offsetXPercent: 0, offsetYPercent: -50 });
});

await check('F158: SMF MIDI parser/adapter, opt-in cover/lyrics search, LRC index, YT Music and OPFS backdrop', async () => {
  // Minimal SMF Format 0: 1 track, 480 TPQ, tempo 500000 us, noteOn C4 delta 0, noteOff C4 delta 480
  const trackBody = new Uint8Array([
    0x00, 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20,
    0x00, 0x90, 0x3c, 0x64,
    0x83, 0x60, 0x80, 0x3c, 0x00,
    0x00, 0xff, 0x2f, 0x00,
  ]);
  const smf = concatBytes(
    new TextEncoder().encode('MThd'),
    new Uint8Array([0, 0, 0, 6, 0, 0, 0, 1, 0x01, 0xe0]),
    new TextEncoder().encode('MTrk'),
    new Uint8Array([0, 0, 0, trackBody.length]),
    trackBody,
  );
  assert.equal(isMidiBytes(smf), true);
  assert.equal(isMidiFileName('theme.mid'), true);
  const parsed = parseMidi(smf);
  assert.equal(parsed.notes.length, 1);
  assert.ok(Math.abs(parsed.duration - 0.5) < 0.02);

  const adapter = createMidiMediaAdapter({ bytes: smf, AudioContextCtor: null });
  adapter.initSignals();
  assert.ok(Math.abs(adapter.duration - 0.5) < 0.02);
  adapter.currentTime = 0.25;
  assert.equal(adapter.currentTime, 0.25);
  adapter.load();

  // Opt-in strictly enforced
  let fetchCalled = false;
  const blockedCover = await searchCoverArt({ artist: 'A', title: 'B' }, { fetchImpl: () => { fetchCalled = true; }, allowOnline: false });
  assert.equal(blockedCover.reason, 'opt-in-required');
  assert.equal(fetchCalled, false);
  const blockedLyrics = await searchLyrics({ title: 'B' }, { fetchImpl: () => { fetchCalled = true; }, allowOnline: false });
  assert.equal(blockedLyrics.reason, 'opt-in-required');
  assert.equal(fetchCalled, false);

  // Priority order iTunes -> Deezer CORS catch -> Cover Art Archive
  const hitOrder = [];
  const mockFetch = async (url) => {
    hitOrder.push(url);
    if (url.includes('itunes.apple.com')) return { ok: true, json: async () => ({ results: [] }) };
    if (url.includes('api.deezer.com')) throw new TypeError('CORS');
    if (url.includes('musicbrainz.org')) return { ok: true, json: async () => ({ releases: [{ id: 'rel-42' }] }) };
    if (url.includes('lrclib.net')) return { ok: true, json: async () => ([{ syncedLyrics: '[00:01.00]Line 1\n[00:03.00]Line 2', plainLyrics: 'Line 1' }]) };
    return { ok: false };
  };
  const coverRes = await searchCoverArt({ artist: 'Artist', album: 'Album' }, { fetchImpl: mockFetch, allowOnline: true });
  assert.equal(coverRes.ok, true);
  assert.equal(coverRes.source, 'Cover Art Archive');
  assert.deepEqual(coverRes.tried, ['itunes', 'deezer', 'coverartarchive']);

  const lyrRes = await searchLyrics({ artist: 'Artist', title: 'Track' }, { fetchImpl: mockFetch, allowOnline: true });
  assert.equal(lyrRes.ok, true);
  const lrc = parseLrc(lyrRes.synced);
  assert.equal(findActiveLyricIndex(lrc, 2.0), 0);
  assert.equal(findActiveLyricIndex(lrc, 3.5), 1);

  assert.equal(cleanTrackTitle('01_My_Song.mp3'), 'My Song');
  assert.ok(buildYoutubeMusicUrl({ artist: 'AB', title: 'CD' }).startsWith('https://music.youtube.com/search?q='));

  const store = createBackdropStore({ storage: null });
  const saved = await store.saveFile({ name: 'loop.mp4', size: 12 });
  assert.equal(saved.id, 'loop.mp4');
  assert.equal((await store.list()).length, 1);
  await store.remove('loop.mp4');
  assert.equal((await store.list()).length, 0);
});

await check('F159: WebXR capability probe, haptic pulse and snapshot/restore', async () => {
  const noXr = await probeWebXrSupport({});
  assert.equal(noXr.supported, false);
  const yesXr = await probeWebXrSupport({ xr: { isSessionSupported: async (m) => m === 'immersive-vr' } });
  assert.equal(yesXr.supported, true);

  let pulsed = false;
  assert.equal(triggerHapticPulse({ gamepad: { hapticActuators: [{ pulse: () => { pulsed = true; } }] } }, 0.5, 20), true);
  assert.equal(pulsed, true);

  const snap = createXrSnapshot({ currentTime: 42, paused: false, playbackRate: 1.5, volume: 0.8, muted: false, stereoMode: 'sbs', vrDepth: 0.01 });
  let restored = null;
  restoreXrSnapshot(snap, (s) => { restored = s; });
  assert.equal(restored.currentTime, 42);
  assert.equal(restored.stereoMode, 'sbs');
});

await check('Locales & Help parity for all new player strings and entries', () => {
  assert.deepEqual(missingPlayerKeys(), []);
  assert.deepEqual(missingHelpTexts(helpEntries.map((e) => e.id), localeCodes), []);
  assert.equal(defaultLocalSettings.allowOnlineAudioLookup, false);
});

console.log(`PLAYER-EXTENSIONS: PASS (${passed} checks)`);
