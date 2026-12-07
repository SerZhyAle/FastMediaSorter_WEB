import { createSlideshowMusic } from '../web/app/slideshow-music.js';

const declaredChecks = 9;
const results = document.getElementById('results');
const lines = [];
let executed = 0;
let failures = 0;
const flush = async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); };
function assert(value, message) { if (!value) throw new Error(message); }
async function check(name, run) {
  executed += 1;
  try { await run(); lines.push(`ok ${name}`); }
  catch (error) { failures += 1; lines.push(`FAIL ${name}: ${error.message}`); }
}
function rig(names, play = () => Promise.resolve(), makeUrl = (file) => file.name) {
  const players = [];
  const revoked = [];
  const entries = names.map((name) => ({ name, isFolder: false, file: { name } }));
  const music = createSlideshowMusic({
    onChange: () => {}, random: () => 0,
    makeAudio: () => {
      const player = { play, pause() { this.paused = true; }, removeAttribute() {}, load() {} };
      players.push(player);
      return player;
    },
    urls: { createObjectURL: makeUrl, revokeObjectURL: (url) => revoked.push(url) },
  });
  return { music, players, revoked, source: { label: 'folder', list: async () => entries } };
}
async function started(r) {
  r.music.select(r.source);
  r.music.setEligible(true);
  r.music.start();
  await flush();
}

await check('filter and initial playback', async () => {
  const r = rig(['.hidden.mp3', 'photo.jpg', 'song.mp3']); await started(r);
  assert(r.music.state.track === 'song' && r.players.length === 1, 'eligible audio was not selected');
});
await check('next track does not repeat', async () => {
  const r = rig(['a.mp3', 'b.mp3']); await started(r); r.players[0].onended(); await flush();
  assert(r.music.state.track === 'b' && r.revoked.includes('a.mp3'), 'advance or URL release failed');
});
await check('single track repeats', async () => {
  const r = rig(['a.mp3']); await started(r); r.players[0].onended(); await flush();
  assert(r.music.state.track === 'a' && r.players.length === 2, 'single track did not repeat');
});
await check('pause and resume', async () => {
  const r = rig(['a.mp3']); await started(r); r.music.setEligible(false);
  assert(r.players[0].paused && !r.music.state.track, 'pause did not clear the track');
  r.music.setEligible(true); await flush(); assert(r.music.state.track === 'a', 'resume failed');
});
await check('autoplay refusal waits for gesture', async () => {
  let allowed = false;
  const r = rig(['a.mp3', 'b.mp3'], () => allowed ? Promise.resolve() : Promise.reject({ name: 'NotAllowedError' }));
  await started(r); assert(r.music.state.status === 'gesture' && r.players.length === 1, 'refusal skipped a track');
  allowed = true; r.music.resume(); await flush(); assert(r.music.state.status === 'playing', 'gesture did not resume');
});
await check('failed tracks stop after one attempt each', async () => {
  const r = rig(['a.mp3', 'b.mp3'], () => Promise.reject({ name: 'NotSupportedError' })); await started(r); await flush();
  assert(r.music.state.status === 'failed' && r.players.length === 2, 'failure recovery was not bounded');
});
await check('synchronous failures advance without recursive playback', async () => {
  const r = rig(Array.from({ length: 100 }, (_, i) => `${i}.mp3`), () => Promise.resolve(), () => { throw new Error('unreadable'); });
  await started(r);
  for (let i = 0; i < 110; i += 1) await Promise.resolve();
  assert(r.music.state.status === 'failed' && r.players.length === 100, 'unreadable tracks did not terminate');
});
await check('empty and inaccessible folders', async () => {
  const r = rig(['photo.jpg']); await started(r); assert(r.music.state.status === 'empty', 'empty status missing');
  r.music.select({ label: 'missing', list: async () => { throw new Error('denied'); } }); await flush();
  assert(r.music.state.status === 'unavailable', 'unavailable status missing');
});
await check('stop releases resources and ignores stale loading', async () => {
  const r = rig(['a.mp3']); await started(r); r.music.stop();
  assert(r.revoked.includes('a.mp3') && !r.music.state.track, 'stop leaked a URL');
  let resolve; const pending = new Promise((done) => { resolve = done; });
  r.music.select({ label: 'slow', list: () => pending }); r.music.start(); r.music.stop();
  resolve([{ name: 'b.mp3', file: {} }]); await flush(); assert(r.players.length === 1, 'stale load started playback');
});

results.textContent = `${lines.join('\n')}\nSMOKE: ${failures || executed !== declaredChecks ? 'FAIL' : 'PASS'} (${executed} checks)`;
