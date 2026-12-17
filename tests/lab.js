// UI/UX Test Lab controller and scenario-pack registry (FMSWEB-0128).
// Registers functionality packs (starting with the viewer pack), auto-runs the full matrix on load
// for the release-tier smoke verdict, and supports interactive single-scenario re-runs.

import { buildLabCorpus, encodeWavPcm16, IMAGE_SPECS, synthesizeToneSamples } from './lab-fixtures.js';
import { createLabDriver } from './lab-driver.js';
import { viewerPack } from './lab-viewer-pack.js';

const declaredChecks = 20;
const smokeClock = 'real';

const packs = [];

export function registerPack(pack) {
  if (!pack || !pack.id || !Array.isArray(pack.scenarios)) {
    throw new Error('Invalid lab pack registration');
  }
  packs.push(pack);
}

export function listPacks() {
  return packs.slice();
}

registerPack(viewerPack);

const packSelect = document.getElementById('lab-pack');
const widthSelect = document.getElementById('lab-width');
const themeSelect = document.getElementById('lab-theme');
const runAllBtn = document.getElementById('lab-run-all');
const stopBtn = document.getElementById('lab-stop');
const matrixBody = document.getElementById('lab-matrix');
const frame = document.getElementById('lab-frame');
const logEl = document.getElementById('lab-log');
const resultsEl = document.getElementById('results');

const rowMap = new Map();
const logLines = [];
let stopRequested = false;
let running = false;
let cachedCorpus = null;

function appendLog(message) {
  const stamp = new Date().toISOString().slice(11, 23);
  logLines.push(`[${stamp}] ${message}`);
  if (logLines.length > 400) logLines.splice(0, logLines.length - 400);
  logEl.textContent = logLines.join('\n');
}

const driver = createLabDriver({ frame, onLog: appendLog });

function currentOptions() {
  return {
    width: Number(widthSelect.value) || 1200,
    theme: themeSelect.value === 'dark' ? 'dark' : 'light',
  };
}

function setRowState(id, state, detail = '') {
  const row = rowMap.get(id);
  if (!row) return;
  row.status.dataset.state = state;
  row.status.textContent = state.toUpperCase();
  row.detail.textContent = detail;
}

function setBusy(busy) {
  running = busy;
  runAllBtn.disabled = busy;
  packSelect.disabled = busy;
  stopBtn.disabled = !busy;
  for (const row of rowMap.values()) {
    row.runBtn.disabled = busy;
  }
}

function allScenarios() {
  const selected = packSelect.value;
  const activePacks = selected === 'all' ? packs : packs.filter((p) => p.id === selected);
  return activePacks.flatMap((pack) => pack.scenarios.map((scenario) => ({ pack, scenario })));
}

function buildControls() {
  packSelect.replaceChildren();
  const allOpt = document.createElement('option');
  allOpt.value = 'all';
  allOpt.textContent = `All packs (${packs.reduce((sum, p) => sum + p.scenarios.length, 0)})`;
  packSelect.append(allOpt);
  for (const pack of packs) {
    const opt = document.createElement('option');
    opt.value = pack.id;
    opt.textContent = `${pack.title} (${pack.scenarios.length})`;
    packSelect.append(opt);
  }
}

function buildMatrix() {
  matrixBody.replaceChildren();
  rowMap.clear();
  for (const { scenario } of allScenarios()) {
    const tr = document.createElement('tr');
    const titleTd = document.createElement('td');
    const titleSpan = document.createElement('span');
    titleSpan.textContent = scenario.title;
    const detailSpan = document.createElement('span');
    detailSpan.className = 'lab-detail';
    titleTd.append(titleSpan, detailSpan);

    const statusTd = document.createElement('td');
    const statusSpan = document.createElement('span');
    statusSpan.className = 'lab-status';
    statusSpan.dataset.state = 'pending';
    statusSpan.textContent = 'PENDING';
    statusTd.append(statusSpan);

    const actionTd = document.createElement('td');
    const runBtn = document.createElement('button');
    runBtn.type = 'button';
    runBtn.textContent = 'Run';
    runBtn.addEventListener('click', () => runSingleScenario(scenario));
    actionTd.append(runBtn);

    tr.append(titleTd, statusTd, actionTd);
    matrixBody.append(tr);
    rowMap.set(scenario.id, { status: statusSpan, detail: detailSpan, runBtn });
  }
}

async function ensureCorpus() {
  if (!cachedCorpus) {
    appendLog('building deterministic in-browser corpus');
    cachedCorpus = await buildLabCorpus({ doc: document, FileCtor: File });
  }
  return cachedCorpus;
}

async function runSingleScenario(scenario) {
  if (running) return;
  setBusy(true);
  try {
    const corpus = await ensureCorpus();
    setRowState(scenario.id, 'running', '');
    const outcome = await scenario.run({ driver, corpus, options: currentOptions() });
    if (outcome && typeof outcome === 'object' && outcome.skipped) {
      setRowState(scenario.id, 'skip', outcome.detail || 'skipped');
    } else {
      setRowState(scenario.id, 'pass', typeof outcome === 'string' ? outcome : 'ok');
    }
  } catch (error) {
    const msg = error && error.message ? error.message : String(error);
    setRowState(scenario.id, 'fail', msg);
    appendLog(`FAIL ${scenario.id}: ${msg}`);
  } finally {
    setBusy(false);
  }
}

async function runMatrix({ writeSmokeVerdict = true } = {}) {
  if (running) return;
  stopRequested = false;
  setBusy(true);

  const lines = [];
  let executed = 0;
  let failures = 0;

  async function recordCheck(name, fn) {
    executed += 1;
    try {
      const outcome = await fn();
      if (outcome && typeof outcome === 'object' && outcome.skipped) {
        lines.push(`ok ${name} (SKIP: ${outcome.detail || 'unavailable'})`);
        return { state: 'skip', detail: outcome.detail || 'unavailable' };
      }
      const detail = typeof outcome === 'string' ? outcome : '';
      lines.push(detail ? `ok ${name} (${detail})` : `ok ${name}`);
      return { state: 'pass', detail };
    } catch (error) {
      failures += 1;
      const msg = error && error.message ? error.message : String(error);
      lines.push(`FAIL ${name}: ${msg}`);
      return { state: 'fail', detail: msg };
    }
  }

  try {
    // Fixture check 1: pure WAV synthesis and RIFF/WAVE encoding.
    await recordCheck('fixture.wav-encoding', () => {
      const samples = synthesizeToneSamples({ frequency: 440, durationSeconds: 0.25, sampleRate: 8000 });
      const wav = encodeWavPcm16(samples, { sampleRate: 8000, channels: 1 });
      const ascii = (start, len) => String.fromCharCode(...wav.slice(start, start + len));
      const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
      if (ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WAVE' || ascii(12, 4) !== 'fmt ' || ascii(36, 4) !== 'data') {
        throw new Error('Invalid RIFF/WAVE header');
      }
      const dataSize = view.getUint32(40, true);
      if (dataSize !== samples.length * 2 || view.getUint32(4, true) !== 36 + dataSize) {
        throw new Error(`Unexpected WAV sizes (dataSize=${dataSize}, samples=${samples.length})`);
      }
      return `${samples.length} samples, ${wav.byteLength} bytes`;
    });

    // Fixture check 2: deterministic in-browser corpus build.
    let corpus = null;
    await recordCheck('fixture.corpus-generation', async () => {
      corpus = await ensureCorpus();
      if (corpus.imageCount !== IMAGE_SPECS.length) {
        throw new Error(`Expected ${IMAGE_SPECS.length} images, got ${corpus.imageCount}`);
      }
      const minFiles = IMAGE_SPECS.length + 1 + 4;
      if (corpus.files.length < minFiles) {
        throw new Error(`Expected at least ${minFiles} corpus files, got ${corpus.files.length}`);
      }
      return `${corpus.files.length} files (video=${corpus.videoAvailable ? 'yes' : 'no'})`;
    });

    const entries = allScenarios();
    for (const { scenario } of entries) {
      if (stopRequested) {
        setRowState(scenario.id, 'skip', 'stopped by user');
        continue;
      }
      setRowState(scenario.id, 'running', '');
      const result = await recordCheck(scenario.id, () => scenario.run({ driver, corpus, options: currentOptions() }));
      setRowState(scenario.id, result.state, result.detail);
    }
  } finally {
    driver.clearStorage();
    setBusy(false);
  }

  if (writeSmokeVerdict) {
    const counted = executed === declaredChecks;
    const verdict = failures === 0 && counted
      ? `SMOKE: PASS (${executed} checks)`
      : `SMOKE: FAIL (${failures} failed, ${executed} of ${declaredChecks} executed)`;
    resultsEl.textContent = [...lines, verdict].join('\n');
    if (verdict.startsWith('SMOKE: PASS')) console.info(verdict);
    else console.error(verdict);
  }
}

buildControls();
buildMatrix();

packSelect.addEventListener('change', () => buildMatrix());
runAllBtn.addEventListener('click', () => runMatrix({ writeSmokeVerdict: packSelect.value === 'all' }));
stopBtn.addEventListener('click', () => {
  stopRequested = true;
  appendLog('stop requested');
});

runMatrix({ writeSmokeVerdict: true }).catch((error) => {
  resultsEl.textContent = `FAIL unhandled: ${error}\nSMOKE: FAIL`;
  console.error(`SMOKE: FAIL (${error})`);
});
