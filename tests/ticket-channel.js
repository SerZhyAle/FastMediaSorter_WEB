import { log } from '../web/data/log.js';
import { replayChecks, runReplay } from './ticket-channel-replay.js';

const declaredChecks = 10;
const smokeClock = 'real';
const results = document.getElementById('results');
const lines = [];
let failures = 0;
let executed = 0;

async function loadJson(repoRelativePath) {
  const response = await fetch(`../${repoRelativePath}`);
  if (!response.ok) throw new Error(`fetch failed for ${repoRelativePath}: ${response.status}`);
  return response.json();
}

async function loadBytes(repoRelativePath) {
  const response = await fetch(`../${repoRelativePath}`);
  if (!response.ok) throw new Error(`fetch failed for ${repoRelativePath}: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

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

async function run() {
  if (declaredChecks !== replayChecks) {
    throw new Error(`declaredChecks (${declaredChecks}) != replayChecks (${replayChecks})`);
  }
  await runReplay(check, { loadJson, loadBytes });
  const passed = failures === 0 && executed === declaredChecks;
  const verdict = passed
    ? `SMOKE: PASS (${executed} checks)`
    : `SMOKE: FAIL (${failures} failed, ${executed} of ${declaredChecks} executed)`;
  results.className = passed ? 'pass' : 'fail';
  results.textContent = [...lines, verdict].join('\n');
  if (passed) log.info(verdict);
  else log.error(verdict);
}

run().catch((error) => {
  results.className = 'fail';
  results.textContent = [...lines, `FAIL unhandled: ${error && error.name}`, 'SMOKE: FAIL'].join('\n');
  log.error(`SMOKE: FAIL (${error && error.name})`);
});
