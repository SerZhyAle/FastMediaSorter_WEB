// Broadcast player test (ticket FMSWEB-0016). The shared cases run on a manual clock; the playback cases use this
// browser's Media Source and a real <video> on the real clock. Only check names and the verdict are written: never a
// key, a password, a broadcast id or a byte of the media.

import { buildCases, buildPlaybackCases } from './broadcast-cases.js';
import { log } from '../web/data/log.js';

const declaredChecks = 31;
// Media Source appends on the media thread and the playback cases wait on the real clock.
const smokeClock = 'real';
const results = document.getElementById('results');
const holder = document.getElementById('media');
const lines = [];
let failures = 0;
let executed = 0;

function report(text) {
  lines.push(text);
  results.textContent = [...lines, 'running...'].join('\n');
  log.info(text);
}

async function check(name, run) {
  executed += 1;
  try {
    await run();
    report(`ok ${name}`);
  } catch (error) {
    failures += 1;
    report(`FAIL ${name}: ${error && error.message ? error.message : error}`);
  }
}

async function load(name) {
  const [info, bytes] = await Promise.all([
    fetch(`./vectors/broadcast/${name}.json`).then((response) => response.json()),
    fetch(`./vectors/broadcast/${name}.bin`).then((response) => response.arrayBuffer()),
  ]);
  return { info, blob: new Uint8Array(bytes) };
}

const channel = new MessageChannel();
const waiting = [];
channel.port1.onmessage = () => waiting.shift()?.();
const yieldTask = () => new Promise((resolve) => {
  waiting.push(resolve);
  channel.port2.postMessage(0);
});

function makeMedia() {
  const media = document.createElement('video');
  media.muted = true;
  media.playsInline = true;
  holder.append(media);
  return media;
}

try {
  for (const [name, run] of await buildCases({ load, yieldTask })) await check(name, run);
  for (const [name, run] of await buildPlaybackCases({ load, makeMedia })) await check(name, run);
} catch (error) {
  failures += 1;
  report(`FAIL the cases could not be built: ${error && error.name}`);
}

const verdict = failures === 0 && executed === declaredChecks
  ? `SMOKE: PASS (${executed} checks)`
  : `SMOKE: FAIL (${failures} failed, ${executed} of ${declaredChecks} executed)`;
lines.push(verdict);
results.textContent = lines.join('\n');
