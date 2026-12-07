// Multi-participant monotonic stopwatch engine (SMALL-TOOLS 0.1 §2.2.6).
// Driven by performance.now() so wall-clock jumps never skew elapsed measurements; wallNow()
// supplies only the export timestamp.

export function formatStopwatchMs(ms) {
  const clamped = Math.max(0, Math.round(Number(ms) || 0));
  const totalSec = Math.floor(clamped / 1000);
  const centis = Math.floor((clamped % 1000) / 10);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad2 = (n) => String(n).padStart(2, '0');
  if (hrs > 0) return `${pad2(hrs)}:${pad2(mins)}:${pad2(secs)}.${pad2(centis)}`;
  return `${pad2(mins)}:${pad2(secs)}.${pad2(centis)}`;
}

export function createStopwatchEngine({
  now = () => globalThis.performance.now(),
  wallNow = () => new Date(),
  defaultNamePrefix = 'Runner',
} = {}) {
  let nextId = 1;
  const participants = [
    { id: 'p1', name: `${defaultNamePrefix} 1`, running: false, startedAt: 0, accumulatedMs: 0, laps: [] },
  ];

  function elapsedOf(p, at = now()) {
    if (!p.running) return p.accumulatedMs;
    return p.accumulatedMs + Math.max(0, at - p.startedAt);
  }

  function find(id) {
    return participants.find((p) => p.id === id) ?? null;
  }

  return {
    addParticipant(name = '') {
      nextId += 1;
      const id = `p${nextId}`;
      const label = String(name || '').trim() || `${defaultNamePrefix} ${participants.length + 1}`;
      participants.push({ id, name: label.slice(0, 60), running: false, startedAt: 0, accumulatedMs: 0, laps: [] });
      return id;
    },

    removeParticipant(id) {
      if (participants.length <= 1) return false;
      const idx = participants.findIndex((p) => p.id === id);
      if (idx < 0) return false;
      participants.splice(idx, 1);
      return true;
    },

    renameParticipant(id, name) {
      const p = find(id);
      if (!p) return;
      const trimmed = String(name || '').trim();
      if (trimmed) p.name = trimmed.slice(0, 60);
    },

    toggleParticipant(id) {
      const p = find(id);
      if (!p) return;
      const t = now();
      if (p.running) {
        p.accumulatedMs += Math.max(0, t - p.startedAt);
        p.running = false;
        p.startedAt = 0;
      } else {
        p.startedAt = t;
        p.running = true;
      }
    },

    lapParticipant(id) {
      const p = find(id);
      if (!p) return null;
      const totalMs = elapsedOf(p);
      const prevTotal = p.laps.length > 0 ? p.laps[p.laps.length - 1].totalMs : 0;
      const splitMs = Math.max(0, totalMs - prevTotal);
      const lap = { index: p.laps.length + 1, splitMs, totalMs };
      p.laps.push(lap);
      return lap;
    },

    startAll() {
      const t = now();
      for (const p of participants) {
        if (!p.running) {
          p.startedAt = t;
          p.running = true;
        }
      }
    },

    stopAll() {
      const t = now();
      for (const p of participants) {
        if (p.running) {
          p.accumulatedMs += Math.max(0, t - p.startedAt);
          p.running = false;
          p.startedAt = 0;
        }
      }
    },

    toggleAll() {
      if (participants.some((p) => p.running)) this.stopAll();
      else this.startAll();
    },

    resetAll() {
      for (const p of participants) {
        p.running = false;
        p.startedAt = 0;
        p.accumulatedMs = 0;
        p.laps = [];
      }
    },

    getElapsed(id) {
      const p = find(id);
      return p ? elapsedOf(p) : 0;
    },

    snapshot() {
      const t = now();
      const anyRunning = participants.some((p) => p.running);
      return {
        anyRunning,
        participants: participants.map((p) => ({
          id: p.id,
          name: p.name,
          running: p.running,
          elapsedMs: elapsedOf(p, t),
          laps: p.laps.map((l) => ({ ...l })),
        })),
      };
    },

    formatElapsed(ms) {
      return formatStopwatchMs(ms);
    },

    exportText(locale = 'en') {
      const snap = this.snapshot();
      const stamp = wallNow();
      const dateStr = stamp.toLocaleString(locale === 'ru' ? 'ru-RU' : locale === 'uk' ? 'uk-UA' : 'en-US');
      const lines = [`FastMediaSorter for Web - Stopwatch`, `Date: ${dateStr} (${stamp.toISOString()})`, ''];
      for (const p of snap.participants) {
        lines.push(`${p.name}: ${formatStopwatchMs(p.elapsedMs)}`);
        for (const lap of p.laps) {
          lines.push(`  #${lap.index} +${formatStopwatchMs(lap.splitMs)} (${formatStopwatchMs(lap.totalMs)})`);
        }
      }
      return lines.join('\n');
    },
  };
}
