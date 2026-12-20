// Command order gate (FMSWEB-0194, BUTTONS section 4 rules 1 and 3): the group table, the grouping helper
// and the wiring of both hosts. A PASS requires every declared check to have executed.

import { arrangeCommands, LOCAL_OPS_COMMAND_GROUPS, VIEWER_COMMAND_GROUPS } from '../web/ui/command-groups.js';

const declaredChecks = 7;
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

function assertSame(actual, expected, message) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  assert(a === e, `${message} (got ${a}, expected ${e})`);
}

function nodesFor(order, skip = []) {
  const nodes = {};
  for (const key of Object.values(order).flat()) {
    if (skip.includes(key)) continue;
    const node = document.createElement('button');
    node.dataset.key = key;
    nodes[key] = node;
  }
  return nodes;
}

function keysOf(groups) {
  return groups.map((group) => [...group.children].map((node) => node.dataset.key));
}

async function source(path) {
  const response = await fetch(path);
  assert(response.ok, `${path} not served`);
  return response.text();
}

async function run() {
  await check('viewer groups in the fixed order', () => {
    assertSame(Object.keys(VIEWER_COMMAND_GROUPS), ['navigate', 'view', 'edit', 'file', 'close'], 'group order');
    assertSame(VIEWER_COMMAND_GROUPS.navigate, ['previous', 'next', 'random', 'jump'], 'navigate');
    assertSame(VIEWER_COMMAND_GROUPS.view, ['zoomOut', 'zoomIn', 'fit', 'actualSize', 'rotateLeft', 'rotateRight', 'stereoCrop', 'info', 'overlay', 'fullscreen'], 'view');
    assertSame(VIEWER_COMMAND_GROUPS.edit, ['editImage', 'replaceWithVideo', 'editText', 'openAsText', 'ocr', 'compareNext', 'toggleFavourite'], 'edit');
  });

  await check('trash is last of its group and close is last of the row', () => {
    const file = VIEWER_COMMAND_GROUPS.file;
    assertSame(file, ['rename', 'sendTo', 'destOverlay', 'undo', 'deleteTrash'], 'file group');
    const flat = Object.values(VIEWER_COMMAND_GROUPS).flat();
    assert(flat.at(-1) === 'back', 'close is the last command');
    assert(flat.at(-2) === 'deleteTrash', 'trash is the last command before close');
  });

  await check('a full set renders one element per group in table order', () => {
    const groups = arrangeCommands(VIEWER_COMMAND_GROUPS, nodesFor(VIEWER_COMMAND_GROUPS));
    assertSame(keysOf(groups), Object.values(VIEWER_COMMAND_GROUPS), 'rendered order');
    assertSame(groups.map((g) => g.dataset.commandGroup), Object.keys(VIEWER_COMMAND_GROUPS), 'group names');
  });

  await check('an absent command leaves the rest in order with no empty group', () => {
    const skip = ['zoomOut', 'zoomIn', 'fit', 'actualSize', 'rotateLeft', 'rotateRight', 'stereoCrop', 'editImage', 'compareNext', 'ocr'];
    const groups = arrangeCommands(VIEWER_COMMAND_GROUPS, nodesFor(VIEWER_COMMAND_GROUPS, skip));
    const expected = Object.values(VIEWER_COMMAND_GROUPS).map((keys) => keys.filter((k) => !skip.includes(k))).filter((keys) => keys.length);
    assertSame(keysOf(groups), expected, 'order without image commands');
    const noEdit = arrangeCommands(VIEWER_COMMAND_GROUPS, nodesFor(VIEWER_COMMAND_GROUPS, VIEWER_COMMAND_GROUPS.edit));
    assert(!noEdit.some((g) => g.dataset.commandGroup === 'edit'), 'a group with no command is omitted');
  });

  await check('an array of nodes (OCR) stays together at its table position', () => {
    const nodes = nodesFor(VIEWER_COMMAND_GROUPS);
    nodes.ocr = ['a', 'b', 'c'].map((key) => {
      const node = document.createElement('button');
      node.dataset.key = key;
      return node;
    });
    const edit = keysOf(arrangeCommands(VIEWER_COMMAND_GROUPS, nodes)).find((keys) => keys.includes('a'));
    assertSame(edit, ['editImage', 'replaceWithVideo', 'editText', 'openAsText', 'a', 'b', 'c', 'compareNext', 'toggleFavourite'], 'edit group');
  });

  await check('local operations bar puts undo and trash last and a command without a group throws', () => {
    assertSame(Object.values(LOCAL_OPS_COMMAND_GROUPS).flat(), ['newFolder', 'tools', 'secureTools', 'forgetTabPassword', 'newNote', 'newCanvas', 'notes', 'capture', 'undo', 'trash'], 'local order');
    let thrown = false;
    try { arrangeCommands(LOCAL_OPS_COMMAND_GROUPS, { stray: document.createElement('button') }); } catch { thrown = true; }
    assert(thrown, 'a key outside the table must throw');
  });

  await check('both hosts build their row through the group table', async () => {
    const viewer = await source('../web/ui/viewer-pane.js');
    const local = await source('../web/ui/local-view.js');
    assert(viewer.includes('arrangeCommands(VIEWER_COMMAND_GROUPS,'), 'viewer-pane uses the viewer table');
    assert(local.includes('arrangeCommands(LOCAL_OPS_COMMAND_GROUPS,'), 'local-view uses the local table');
    for (const key of Object.values(VIEWER_COMMAND_GROUPS).flat()) {
      assert(new RegExp(`^\\s+${key}: `, 'mu').test(viewer), `viewer-pane supplies ${key}`);
    }
    for (const key of Object.values(LOCAL_OPS_COMMAND_GROUPS).flat()) {
      assert(new RegExp(`\\b${key}: \\w+Btn`, 'u').test(local), `local-view supplies ${key}`);
    }
  });

  const counted = executed === declaredChecks;
  const verdict = failures === 0 && counted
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
