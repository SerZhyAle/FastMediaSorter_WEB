import { readValue, writeValue } from '../data/local-store.js';

// Clean-room original turn-based grid puzzle for F135 (SMALL-TOOLS 0.1 §2.2.9).
// Growing board 8x8..20x20, pushable walls/blocks, chasing and wandering enemies, exit goal,
// per-turn auto-save, skip turn, restart level, new game, zero external assets or network calls.

const storageKey = 'tools-minigame-state';

const DIRECTIONS = Object.freeze({
  up: Object.freeze({ dx: 0, dy: -1 }),
  down: Object.freeze({ dx: 0, dy: 1 }),
  left: Object.freeze({ dx: -1, dy: 0 }),
  right: Object.freeze({ dx: 1, dy: 0 }),
});

function nextPrng(seed) {
  const next = (Math.imul(seed >>> 0, 1664525) + 1013904223) >>> 0;
  return [next, next / 4294967296];
}

export function boardSizeForLevel(level) {
  const n = Math.max(1, Math.trunc(Number(level) || 1));
  return Math.min(20, 7 + n);
}

function keyOf(x, y) {
  return `${x},${y}`;
}

export function generateLevel(level = 1, seed = 104729, baseScore = 0) {
  const lvl = Math.max(1, Math.trunc(Number(level) || 1));
  const size = boardSizeForLevel(lvl);
  let rng = (Number(seed) || 104729) ^ Math.imul(lvl, 2654435761);
  const randInt = (max) => {
    const [next, unit] = nextPrng(rng);
    rng = next;
    return Math.floor(unit * max);
  };

  const player = { x: 1, y: 1 };
  const exit = { x: size - 2, y: size - 2 };
  const occupied = new Set([keyOf(player.x, player.y), keyOf(exit.x, exit.y), keyOf(2, 1), keyOf(1, 2)]);
  const blocks = [];
  const enemies = [];

  const targetBlocks = Math.min(Math.floor((size * size) / 7), 8 + lvl * 2);
  let attempts = 0;
  while (blocks.length < targetBlocks && attempts < 400) {
    attempts += 1;
    const x = 1 + randInt(size - 2);
    const y = 1 + randInt(size - 2);
    const k = keyOf(x, y);
    if (occupied.has(k)) continue;
    occupied.add(k);
    blocks.push({ x, y });
  }

  const enemyCount = Math.min(8, 1 + Math.floor((lvl + 1) / 2));
  attempts = 0;
  while (enemies.length < enemyCount && attempts < 400) {
    attempts += 1;
    const x = 2 + randInt(size - 3);
    const y = 2 + randInt(size - 3);
    if (Math.abs(x - player.x) + Math.abs(y - player.y) < 4) continue;
    const k = keyOf(x, y);
    if (occupied.has(k)) continue;
    occupied.add(k);
    enemies.push({
      id: enemies.length + 1,
      x,
      y,
      kind: enemies.length % 2 === 0 ? 'chaser' : 'wanderer',
    });
  }

  return {
    level: lvl,
    size,
    seed: (Number(seed) || 104729) >>> 0,
    rng,
    score: baseScore,
    turns: 0,
    status: 'playing', // 'playing' | 'lost'
    player,
    exit,
    blocks,
    enemies,
  };
}

export function createNewGame(seed = 104729) {
  return generateLevel(1, seed, 0);
}

export function restartLevel(state) {
  return generateLevel(state?.level ?? 1, state?.seed ?? 104729, state?.score ?? 0);
}

function isBorder(size, x, y) {
  return x <= 0 || y <= 0 || x >= size - 1 || y >= size - 1;
}

export function stepGame(state, move) {
  if (!state || state.status !== 'playing') return state;
  const dir = move === 'skip' ? { dx: 0, dy: 0 } : DIRECTIONS[move];
  if (!dir) return state;

  const size = state.size;
  const blocks = state.blocks.map((b) => ({ ...b }));
  let enemies = state.enemies.map((e) => ({ ...e }));
  let player = { ...state.player };
  let score = state.score;
  let rng = state.rng >>> 0;

  const findBlock = (x, y) => blocks.findIndex((b) => b.x === x && b.y === y);
  const findEnemy = (x, y) => enemies.findIndex((e) => e.x === x && e.y === y);

  if (move !== 'skip') {
    const nx = player.x + dir.dx;
    const ny = player.y + dir.dy;
    if (isBorder(size, nx, ny)) return state;

    const blockIdx = findBlock(nx, ny);
    if (blockIdx >= 0) {
      const bx = nx + dir.dx;
      const by = ny + dir.dy;
      if (isBorder(size, bx, by)) return state;
      if (findBlock(bx, by) >= 0) return state;
      if (bx === state.exit.x && by === state.exit.y) return state;
      const crushedEnemyIdx = findEnemy(bx, by);
      if (crushedEnemyIdx >= 0) {
        enemies.splice(crushedEnemyIdx, 1);
        score += 50;
      }
      blocks[blockIdx] = { x: bx, y: by };
    }
    player = { x: nx, y: ny };
  }

  if (player.x === state.exit.x && player.y === state.exit.y) {
    return generateLevel(state.level + 1, state.seed, score + 100 + state.level * 25);
  }

  if (findEnemy(player.x, player.y) >= 0) {
    return { ...state, player, blocks, enemies, score, turns: state.turns + 1, rng, status: 'lost' };
  }

  // Enemy turn
  const blockSet = new Set(blocks.map((b) => keyOf(b.x, b.y)));
  const occupiedEnemySet = new Set(enemies.map((e) => keyOf(e.x, e.y)));
  let lost = false;

  for (const enemy of enemies) {
    occupiedEnemySet.delete(keyOf(enemy.x, enemy.y));
    const candidates = [];
    if (enemy.kind === 'chaser') {
      const dx = Math.sign(player.x - enemy.x);
      const dy = Math.sign(player.y - enemy.y);
      if (Math.abs(player.x - enemy.x) >= Math.abs(player.y - enemy.y)) {
        if (dx !== 0) candidates.push({ x: enemy.x + dx, y: enemy.y });
        if (dy !== 0) candidates.push({ x: enemy.x, y: enemy.y + dy });
      } else {
        if (dy !== 0) candidates.push({ x: enemy.x, y: enemy.y + dy });
        if (dx !== 0) candidates.push({ x: enemy.x + dx, y: enemy.y });
      }
    } else {
      const dirs = [DIRECTIONS.up, DIRECTIONS.down, DIRECTIONS.left, DIRECTIONS.right];
      const [nextSeed, unit] = nextPrng(rng);
      rng = nextSeed;
      const start = Math.floor(unit * dirs.length);
      for (let i = 0; i < dirs.length; i += 1) {
        const d = dirs[(start + i) % dirs.length];
        candidates.push({ x: enemy.x + d.dx, y: enemy.y + d.dy });
      }
    }
    for (const c of candidates) {
      if (isBorder(size, c.x, c.y)) continue;
      const ck = keyOf(c.x, c.y);
      if (blockSet.has(ck) || occupiedEnemySet.has(ck)) continue;
      if (c.x === state.exit.x && c.y === state.exit.y) continue;
      enemy.x = c.x;
      enemy.y = c.y;
      break;
    }
    occupiedEnemySet.add(keyOf(enemy.x, enemy.y));
    if (enemy.x === player.x && enemy.y === player.y) lost = true;
  }

  return {
    ...state,
    player,
    blocks,
    enemies,
    score,
    turns: state.turns + 1,
    rng,
    status: lost ? 'lost' : 'playing',
  };
}

export function loadMiniGameState() {
  const raw = readValue(storageKey, null);
  if (!raw || typeof raw !== 'object' || !Number.isInteger(raw.size) || !raw.player || !raw.exit) {
    return createNewGame();
  }
  return raw;
}

export function saveMiniGameState(state) {
  if (state) writeValue(storageKey, state);
  return state;
}
