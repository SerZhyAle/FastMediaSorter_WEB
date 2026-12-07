import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

const memoryStorage = new Map();
globalThis.localStorage = {
  getItem: (k) => (memoryStorage.has(k) ? memoryStorage.get(k) : null),
  setItem: (k, v) => { memoryStorage.set(String(k), String(v)); },
  removeItem: (k) => { memoryStorage.delete(k); },
  clear: () => { memoryStorage.clear(); },
};

import { createCalculatorSession, evaluateExpression, formatCalcNumber } from '../web/app/calculator.js';
import { BURN_IN_OFFSETS, DIM_CLOCK_CONSTANTS, createDimClockController, formatDimClock } from '../web/app/dim-clock.js';
import { helpEntries } from '../web/app/help.js';
import { missingHelpTexts } from '../web/app/help-text.js';
import { boardSizeForLevel, createNewGame, generateLevel, loadMiniGameState, saveMiniGameState, stepGame } from '../web/app/mini-game.js';
import {
  buildSafeStreamRoute,
  buildSafeToolRoute,
  clearRecentSurfaces,
  describeShortcutCapability,
  loadQuickLaunch,
  pinStreamShortcut,
  recordSurfaceVisit,
  removeRecentSurface,
  unpinStreamShortcut,
} from '../web/app/quick-launch.js';
import { SOS_CADENCE, SOS_CYCLE_MS, SOS_MODES, createSosController, resolveSosCapabilities, sosEngagedAt } from '../web/app/sos-signal.js';
import { createStopwatchEngine, formatStopwatchMs } from '../web/app/stopwatch.js';
import { getStrings, localeCodes, missingKeys } from '../web/app/strings.js';
import { streamTargetForFragment, surfaces, toolTargetForFragment } from '../web/app/surfaces.js';
import { TALLY_STEPS, createTallySession } from '../web/app/tally-counter.js';
import { defaultToolsSettings, loadToolsSettings, saveToolsSettings } from '../web/app/tools-settings.js';
import { getToolsStrings, missingToolsKeys } from '../web/app/tools-strings.js';
import { createTorchController, probeTorchEnvironment } from '../web/data/torch-device.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
}

await test('APP-SHORTCUTS: manifest preserves clipboard shortcuts and adds static in-scope routes', async () => {
  const manifestPath = path.resolve('web/manifest.webmanifest');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  const urls = manifest.shortcuts.map((s) => s.url);
  assert.ok(urls.includes('/#/clipboard-send'), 'clipboard-send preserved');
  assert.ok(urls.includes('/#/clipboard-get'), 'clipboard-get preserved');
  assert.ok(urls.includes('/#/local'), 'local shortcut added');
  assert.ok(urls.includes('/#/streams'), 'streams shortcut added');
  assert.ok(urls.includes('/#/tools'), 'tools shortcut added');
  for (const s of manifest.shortcuts) {
    assert.ok(s.url.startsWith('/'), `shortcut ${s.url} within scope`);
  }
});

await test('APP-SHORTCUTS: quick-launch persistence, safe deep links, and engine capability disclosure', () => {
  memoryStorage.clear();
  recordSurfaceVisit('streams', 100);
  recordSurfaceVisit('tools', 200);
  recordSurfaceVisit('unknown-bad', 300);
  pinStreamShortcut({ id: 'ch-1', title: 'News FM', mediaKind: 'AUDIO' });
  let ql = loadQuickLaunch();
  assert.deepEqual(ql.recentSurfaces.map((r) => r.id), ['tools', 'streams']);
  assert.equal(ql.pinnedStreams.length, 1);
  removeRecentSurface('streams');
  ql = loadQuickLaunch();
  assert.deepEqual(ql.recentSurfaces.map((r) => r.id), ['tools']);
  clearRecentSurfaces();
  unpinStreamShortcut('ch-1');
  ql = loadQuickLaunch();
  assert.equal(ql.recentSurfaces.length, 0);
  assert.equal(ql.pinnedStreams.length, 0);

  assert.equal(buildSafeStreamRoute('https://evil.example/play'), '#/streams');
  assert.equal(buildSafeStreamRoute('radio_42'), '#/streams?channel=radio_42');
  assert.equal(streamTargetForFragment('#/streams?channel=radio_42'), 'radio_42');
  assert.equal(streamTargetForFragment('#/streams?channel=https://evil.example'), null);
  assert.equal(buildSafeToolRoute('sos'), '#/tools?tool=sos');
  assert.equal(buildSafeToolRoute('bad'), '#/tools');
  assert.equal(toolTargetForFragment('#/tools?tool=mirror'), 'mirror');

  assert.equal(describeShortcutCapability({ supported: false, reason: 'firefox' }).statusKey, 'firefox');
  assert.equal(describeShortcutCapability({ supported: false, reason: 'ios-safari' }).statusKey, 'ios-safari');
  assert.equal(describeShortcutCapability({ supported: true, standalone: true }).statusKey, 'installed');
  assert.equal(describeShortcutCapability({ supported: true, standalone: false }).statusKey, 'not-installed');
});

await test('Locales and help coverage include tools surface and entries across EN/RU/UK', () => {
  assert.deepEqual(missingKeys(), []);
  assert.deepEqual(missingToolsKeys(), []);
  assert.ok(surfaces.some((s) => s.id === 'tools' && s.route === '#/tools'));
  const entryIds = helpEntries.map((e) => e.id);
  for (const id of ['start.tools', 'start.quickLaunch', 'tools.tabs', 'tools.workspace', 'player.dimClock']) {
    assert.ok(entryIds.includes(id), `help entry ${id} exists`);
  }
  assert.deepEqual(missingHelpTexts(entryIds, localeCodes), []);
  assert.equal(getToolsStrings('ru').tabSos, 'SOS');
  assert.equal(getStrings('uk').toolsTitle, 'Інструменти та ярлики');
});

await test('SMALL-TOOLS: stopwatch stays monotonic across wall-clock jump and exports wall-clock date', () => {
  let monoMs = 1000;
  let wallMs = Date.UTC(2026, 11, 3, 10, 0, 0);
  const sw = createStopwatchEngine({
    now: () => monoMs,
    wallNow: () => new Date(wallMs),
  });
  sw.addParticipant('Lane 2');
  sw.startAll();
  monoMs += 2550;
  // Simulate wall clock jumping backwards by 1 hour: monotonic elapsed must be unaffected.
  wallMs -= 3600 * 1000;
  sw.lapParticipant('p1');
  monoMs += 1000;
  sw.stopAll();
  assert.equal(sw.getElapsed('p1'), 3550);
  assert.equal(formatStopwatchMs(3550), '00:03.55');
  const txt = sw.exportText('en');
  assert.ok(txt.includes('00:03.55'));
  assert.ok(txt.includes('2026-12-03'));
});

await test('SMALL-TOOLS: calculator recursive-descent evaluator, memory, and persisted history', () => {
  memoryStorage.clear();
  assert.deepEqual(evaluateExpression('(12 + 8) * 3 - sqrt(16)'), { ok: true, value: 56 });
  assert.deepEqual(evaluateExpression('2^3 + inv(4)'), { ok: true, value: 8.25 });
  assert.deepEqual(evaluateExpression('10 / 0'), { ok: false, reason: 'divide-by-zero' });
  assert.deepEqual(evaluateExpression('sqrt(-9)'), { ok: false, reason: 'domain' });
  assert.equal(formatCalcNumber(1234567.5, { thousands: true }), '1 234 567.5');

  const calc = createCalculatorSession({ wallNow: () => new Date('2026-12-03T01:00:00Z') });
  calc.setExpression('15 * 4');
  const res = calc.evaluate();
  assert.equal(res.value, 60);
  calc.memoryAdd();
  assert.equal(calc.state.memory, 60);
  assert.equal(calc.state.history.length, 1);
  assert.ok(calc.exportHistoryText().includes('15 * 4 = 60'));
});

await test('SMALL-TOOLS: tally counter steps, start value, reset, and dated history persistence', () => {
  memoryStorage.clear();
  assert.deepEqual(TALLY_STEPS, [3, 5, 10, 50, 100, 1000]);
  const tally = createTallySession({ wallNow: () => new Date('2026-12-03T02:00:00Z') });
  tally.setLabel('Boxes');
  tally.setStartValue(10);
  tally.reset();
  tally.increment(1);
  tally.increment(5);
  tally.decrement(2);
  assert.equal(tally.state.value, 14);
  tally.finishAndSave();
  assert.equal(tally.state.value, 10);
  assert.equal(tally.state.history.length, 1);
  assert.equal(tally.state.history[0].value, 14);
  assert.equal(tally.state.history[0].label, 'Boxes');
});

await test('SMALL-TOOLS: mini-game defaults off, scales 8x8..20x20, pushes blocks onto enemies, and auto-saves', () => {
  memoryStorage.clear();
  assert.equal(defaultToolsSettings.miniGameEnabled, false);
  assert.equal(loadToolsSettings().miniGameEnabled, false);
  saveToolsSettings({ miniGameEnabled: true, miniGameSkin: 'contrast' });
  assert.equal(loadToolsSettings().miniGameEnabled, true);

  assert.equal(boardSizeForLevel(1), 8);
  assert.equal(boardSizeForLevel(13), 20);
  assert.equal(boardSizeForLevel(25), 20);

  const g = {
    level: 1,
    size: 8,
    seed: 1,
    rng: 1,
    score: 0,
    turns: 0,
    status: 'playing',
    player: { x: 1, y: 1 },
    exit: { x: 6, y: 6 },
    blocks: [{ x: 2, y: 1 }],
    enemies: [{ id: 1, x: 3, y: 1, kind: 'chaser' }],
  };
  const afterPush = stepGame(g, 'right');
  assert.equal(afterPush.player.x, 2);
  assert.equal(afterPush.enemies.length, 0);
  assert.equal(afterPush.score, 50);
  saveMiniGameState(afterPush);
  assert.equal(loadMiniGameState().score, 50);

  const level2 = generateLevel(1, 7, 0);
  const next = stepGame({ ...level2, player: { x: level2.exit.x - 1, y: level2.exit.y } }, 'right');
  assert.equal(next.level, 2);
  assert.equal(next.size, 9);
  assert.equal(createNewGame().level, 1);
});

await test('SMALL-TOOLS: rear camera torch controller rejects insecure contexts and cleans up tracks', async () => {
  assert.equal(probeTorchEnvironment({ isSecureContext: false }).reason, 'insecure-context');
  let stopped = false;
  let lastConstraint = null;
  const fakeWin = {
    isSecureContext: true,
    navigator: {
      mediaDevices: {
        getUserMedia: async () => ({
          getVideoTracks: () => [{
            getCapabilities: () => ({ torch: true }),
            applyConstraints: async (c) => { lastConstraint = c; },
            stop: () => { stopped = true; },
          }],
          getTracks: () => [{
            stop: () => { stopped = true; },
          }],
        }),
      },
    },
  };
  const torch = createTorchController({ win: fakeWin });
  const res = await torch.activate();
  assert.equal(res.ok, true);
  assert.equal(torch.state.torchOn, true);
  assert.equal(lastConstraint.advanced[0].torch, true);
  await torch.deactivate();
  assert.equal(stopped, true);
  assert.equal(lastConstraint.advanced[0].torch, false);
  assert.equal(torch.state.active, false);
});

await test('SOS-SIGNAL: three modes, shared Morse cadence, fallback degradation, and full stop cleanup', async () => {
  assert.deepEqual(SOS_MODES, ['ALL', 'SOUND_ONLY', 'LIGHT_ONLY']);
  assert.equal(SOS_CADENCE.length, 18);
  assert.equal(SOS_CYCLE_MS, 5100);
  assert.equal(sosEngagedAt(0).engaged, true);
  assert.equal(sosEngagedAt(160).engaged, false);
  assert.equal(sosEngagedAt(4500).engaged, false);

  const capsNoBoth = resolveSosCapabilities({ audioAvailable: false, torchAvailable: false, screenAvailable: false });
  assert.equal(capsNoBoth.canStart, false);

  let audioStopped = false;
  let torchDeactivated = false;
  let wakeReleased = false;
  const timeouts = new Map();
  let nextTimerId = 1;

  const ctrl = createSosController({
    audioSynth: {
      start: async () => ({ ok: false, reason: 'audio-blocked' }),
      setEngaged: () => {},
      stop: () => { audioStopped = true; },
    },
    torchController: {
      activate: async () => ({ ok: false, reason: 'torch-unsupported' }),
      setTorch: () => {},
      deactivate: async () => { torchDeactivated = true; },
    },
    wakeLock: {
      acquire: () => {},
      release: () => { wakeReleased = true; },
    },
    setTimeoutFn: (fn) => {
      const id = nextTimerId++;
      timeouts.set(id, fn);
      return id;
    },
    clearTimeoutFn: (id) => { timeouts.delete(id); },
  });

  const started = await ctrl.start();
  assert.equal(started.ok, true);
  assert.equal(ctrl.state.active, true);
  assert.equal(ctrl.state.lightOn, true);
  assert.equal(ctrl.state.soundReason, 'audio-blocked');
  assert.equal(ctrl.state.torchReason, 'torch-unsupported');

  await ctrl.stop();
  assert.equal(ctrl.state.active, false);
  assert.equal(ctrl.state.lightOn, false);
  assert.equal(timeouts.size, 0);
  assert.equal(audioStopped, true);
  assert.equal(torchDeactivated, true);
  assert.equal(wakeReleased, true);
});

await test('DIM-CLOCK-OVERLAY: 1s/30s cadence, 60s 8-point 4px shift, 60s fade/restore, battery & wake lock degradation', async () => {
  assert.equal(BURN_IN_OFFSETS.length, 8);
  for (const pt of BURN_IN_OFFSETS) {
    assert.ok(Math.abs(pt.x) <= 4 && Math.abs(pt.y) <= 4);
  }
  const formatted = formatDimClock(new Date(2026, 11, 3, 21, 5, 9), { locale: 'en', hour12: '24h', showSeconds: true });
  assert.ok(formatted.timeText.includes('21:05:09'));

  const intervals = [];
  const timeouts = [];
  let wakeStatus = 'denied';
  let released = false;
  const ctrl = createDimClockController({
    wakeLock: {
      get status() { return wakeStatus; },
      acquire: () => {},
      release: () => { released = true; },
    },
    getBattery: async () => { throw new Error('Battery API absent'); },
    setIntervalFn: (fn, ms) => {
      const id = intervals.length + 1;
      intervals.push({ id, fn, ms });
      return id;
    },
    clearIntervalFn: () => {},
    setTimeoutFn: (fn, ms) => {
      const id = timeouts.length + 1;
      timeouts.push({ id, fn, ms });
      return id;
    },
    clearTimeoutFn: () => {},
  });

  ctrl.open({ showSeconds: false, showBattery: true });
  await Promise.resolve();
  assert.equal(ctrl.state.active, true);
  assert.equal(intervals[0].ms, DIM_CLOCK_CONSTANTS.slowTickMs);
  assert.equal(intervals[1].ms, DIM_CLOCK_CONSTANTS.shiftPeriodMs);
  assert.equal(timeouts[0].ms, DIM_CLOCK_CONSTANTS.idleFadeMs);
  assert.equal(ctrl.state.battery.status, 'unavailable');
  assert.equal(ctrl.state.wakeLockStatus, 'denied');

  timeouts[0].fn();
  assert.equal(ctrl.state.opacity, 0.2);
  ctrl.recordActivity();
  assert.equal(ctrl.state.opacity, 1.0);

  intervals[1].fn();
  assert.equal(ctrl.state.shiftIndex, 1);
  assert.deepEqual(ctrl.state.shiftOffset, { x: 4, y: 0 });

  ctrl.updateOptions({ showSeconds: true });
  assert.equal(intervals[2].ms, DIM_CLOCK_CONSTANTS.fastTickMs);

  ctrl.close();
  assert.equal(ctrl.state.active, false);
  assert.equal(released, true);
});

console.log(`SYSTEM-SHELL: PASS (${passed} checks)`);
