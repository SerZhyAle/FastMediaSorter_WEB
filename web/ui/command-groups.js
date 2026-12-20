// Fixed command order of the viewer row and the local operations bar (BUTTONS section 4 rules 1 and 3):
// small task groups that wrap together, destructive commands last. A command a file kind does not offer
// is simply absent, so the order of the rest never changes and a group with no command leaves no gap.
import { element } from './components.js';

// Keys are the viewer command names (`viewer.<key>` command ids). `ocr` stands for the OCR buttons.
export const VIEWER_COMMAND_GROUPS = Object.freeze({
  navigate: ['previous', 'next', 'random', 'jump'],
  view: ['zoomOut', 'zoomIn', 'fit', 'actualSize', 'rotateLeft', 'rotateRight', 'stereoCrop', 'info', 'overlay', 'fullscreen'],
  edit: ['editImage', 'replaceWithVideo', 'editText', 'openAsText', 'ocr', 'compareNext', 'toggleFavourite'],
  file: ['rename', 'sendTo', 'destOverlay', 'undo', 'deleteTrash'],
  close: ['back'],
});

// Local operations bar keys (`local.<key>`): folder and tool commands, notes and capture, then the
// undo and trash pair last.
export const LOCAL_OPS_COMMAND_GROUPS = Object.freeze({
  folder: ['newFolder', 'tools', 'secureTools', 'forgetTabPassword'],
  create: ['newNote', 'newCanvas', 'notes', 'capture'],
  file: ['undo', 'trash'],
});

// Builds one `.command-group` element per non-empty group. `nodesByKey` values are a node, an array of
// nodes or null/undefined; a key missing from the order is a programming error, so it throws.
export function arrangeCommands(order, nodesByKey) {
  const known = new Set(Object.values(order).flat());
  for (const key of Object.keys(nodesByKey)) {
    if (!known.has(key)) throw new Error(`command ${key} has no group`);
  }
  const groups = [];
  for (const [name, keys] of Object.entries(order)) {
    const nodes = keys.flatMap((key) => [nodesByKey[key]]).flat().filter(Boolean);
    if (nodes.length) groups.push(element('div', { class: 'command-group', 'data-command-group': name }, nodes));
  }
  return groups;
}
