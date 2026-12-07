// Remote folder browser gate (ticket FMSWEB-0018). Static ES module: the 14 replay checks of
// tests/folder-replay.js plus 6 DOM and localization checks over web/ui/folder-view.js.
// A PASS requires every declared check to have executed.

import { runReplay, replayChecks } from './folder-replay.js';
import { getAccountStrings, missingAccountKeys } from '../web/app/account-strings.js';
import { localeCodes } from '../web/app/strings.js';
import { helpEntries } from '../web/app/help.js';
import { missingHelpTexts } from '../web/app/help-text.js';
import { formatSize } from '../web/app/browse.js';
import { folderConfirm, folderOpenButton, folderPrompt, folderSection } from '../web/ui/folder-view.js';
import { fill } from '../web/ui/account-parts.js';

const smokeClock = 'real';
const pageChecks = 6;
const declaredChecks = 20;
const stage = document.getElementById('stage');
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

function assertEqual(actual, expected, message) {
  assert(actual === expected, `${message} (got ${actual}, expected ${expected})`);
}

async function run() {
  await runReplay(check);
  const en = getAccountStrings('en');

  await check('folderOpenButton disables with a one-line reason when offline, unsupported or missing WebAssembly', () => {
    stage.replaceChildren();
    const offline = folderOpenButton({ resourceId: 'r1', name: 'Photos', supported: true }, { presence: 'offline' }, { strings: en, onOpen: () => {} });
    const unsupported = folderOpenButton({ resourceId: 'r2', name: 'Other', supported: false }, { presence: 'online' }, { strings: en, onOpen: () => {} });
    const unknownProt = folderOpenButton({ resourceId: 'r3', name: 'Locked', supported: true, unknownProtection: true }, { presence: 'online' }, { strings: en, onOpen: () => {} });
    const noWasm = folderOpenButton({ resourceId: 'r4', name: 'Photos', supported: true }, { presence: 'online' }, { strings: en, onOpen: () => {}, wasmSupported: false });
    const ready = folderOpenButton({ resourceId: 'r5', name: 'Photos', supported: true }, { presence: 'online' }, { strings: en, onOpen: () => {} });
    stage.append(offline, unsupported, unknownProt, noWasm, ready);
    assertEqual(offline.querySelector('button').getAttribute('aria-disabled'), 'true', 'offline disabled');
    assert(offline.textContent.includes(en.devicesFolderOffline), 'offline reason');
    assertEqual(unsupported.querySelector('button').getAttribute('aria-disabled'), 'true', 'unsupported disabled');
    assert(unsupported.textContent.includes(en.folderNoSupport), 'unsupported reason');
    assertEqual(unknownProt.querySelector('button').getAttribute('aria-disabled'), 'true', 'unknown protection disabled');
    assertEqual(noWasm.querySelector('button').getAttribute('aria-disabled'), 'true', 'no-wasm disabled');
    assert(noWasm.textContent.includes(en.devicesFolderNoWasm), 'no-wasm reason');
    assertEqual(ready.getAttribute('aria-disabled'), null, 'online supported folder enabled');
  });

  await check('folderSection keeps the PIN form visible on wrong PIN and clears the input on submit', () => {
    stage.replaceChildren();
    let submittedPin = '';
    const section = folderSection({
      state: {
        phase: 'pin',
        resource: { resourceId: 'r1', name: 'Private', deviceName: 'Workstation', protected: true },
        path: [],
        entries: [],
        listing: false,
        busy: null,
        progress: null,
        message: { kind: 'local', key: 'folderPinWrong', values: {} },
        notice: null,
      },
      strings: en,
      language: 'en',
      handlers: {
        submitPin: (pin) => { submittedPin = pin; },
        cancelPin: () => {},
      },
    });
    stage.append(section);
    assert(section.textContent.includes(en.folderPinWrong), 'wrong PIN message shown');
    const input = section.querySelector('#folder-pin');
    assert(input, 'PIN field still present');
    input.value = '4821';
    section.querySelector('#folder-pin-form').dispatchEvent(new Event('submit', { cancelable: true }));
    assertEqual(submittedPin, '4821', 'PIN handed to handler');
    assertEqual(input.value, '', 'PIN field cleared on submit');
  });

  await check('folderSection renders open folder entries, progress status and hidden upload input without throwing', () => {
    stage.replaceChildren();
    const section = folderSection({
      state: {
        phase: 'open',
        resource: { resourceId: 'r1', name: 'Photos', deviceName: 'Workstation', protected: false },
        path: ['2026'],
        entries: [
          { name: 'Trip', isDir: true, size: 0 },
          { name: 'clip.mp4', isDir: false, size: 2048 },
        ],
        listing: false,
        busy: 'download',
        progress: { done: 1024, total: 2048 },
        message: null,
        notice: null,
      },
      strings: en,
      language: 'en',
      format: { size: formatSize },
      handlers: {
        enter: () => {},
        goUp: () => {},
        refresh: () => {},
        mkdir: () => {},
        upload: () => {},
        close: () => {},
        download: () => {},
        copy: () => {},
        move: () => {},
        delete: () => {},
      },
    });
    stage.append(section);
    assert(section.textContent.includes('/2026'), 'current path shown');
    assert(section.querySelector('[data-command="folder.up"]'), 'Level up shown inside subfolder');
    assert(section.querySelector('[data-command="folder.upload"]'), 'Upload button rendered');
    assertEqual(section.querySelector('#folder-upload-input').hidden, true, 'native file input hidden');
    assert(section.querySelector('[data-command="folder.entry.clip.mp4.copy"]'), 'Copy button rendered');
    assert(section.querySelector('[data-command="folder.entry.clip.mp4.move"]'), 'Move button rendered');
    assert(section.querySelector('[data-command="folder.entry.clip.mp4.delete"]'), 'Delete button rendered');
    assert(section.textContent.includes('of'), 'progress rendered without format error');
  });

  await check('drag-and-drop on #account-folders triggers upload with the dropped files', () => {
    stage.replaceChildren();
    let dropped = [];
    const section = folderSection({
      state: {
        phase: 'open',
        resource: { resourceId: 'r1', name: 'Photos', deviceName: 'Workstation', protected: false },
        path: [],
        entries: [],
        listing: false,
        busy: null,
        progress: null,
        message: null,
        notice: null,
      },
      strings: en,
      language: 'en',
      handlers: {
        refresh: () => {},
        mkdir: () => {},
        upload: (files) => { dropped = files; },
        close: () => {},
      },
    });
    stage.append(section);
    const transfer = new DataTransfer();
    transfer.items.add(new File(['hello'], 'drop.txt', { type: 'text/plain' }));
    section.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
    assertEqual(dropped.length, 1, 'one dropped file handed to upload');
    assertEqual(dropped[0].name, 'drop.txt', 'dropped file name');
  });

  await check('move and delete confirmations name the file and device before anything is sent, and Cancel fires nothing', () => {
    stage.replaceChildren();
    let movedTo = '';
    let deleted = false;
    folderPrompt(stage, {
      label: fill(en.folderMoveTo, { name: 'note.txt', device: 'Workstation' }),
      value: 'note.txt',
      submitLabel: en.folderMoveNext,
      strings: en,
      onSubmit: (target) => {
        folderConfirm(stage, {
          text: fill(en.folderMoveConfirmText, { name: 'note.txt', target, device: 'Workstation' }),
          confirmLabel: en.folderMoveConfirm,
          strings: en,
          onConfirm: () => { movedTo = target; },
        });
      },
    });
    const promptInput = stage.querySelector('#folder-prompt-input');
    promptInput.value = 'sub/note.txt';
    stage.querySelector('dialog form').dispatchEvent(new Event('submit', { cancelable: true }));
    const moveDialog = stage.querySelector('dialog[open]');
    assert(moveDialog, 'move confirmation opened');
    assert(moveDialog.textContent.includes('note.txt') && moveDialog.textContent.includes('sub/note.txt') && moveDialog.textContent.includes('Workstation'), 'move dialog names file, target and device');
    stage.querySelector('[data-command="folder.confirm"]').click();
    assertEqual(movedTo, 'sub/note.txt', 'move fired only after confirmation');

    folderConfirm(stage, {
      text: fill(en.folderDeleteText, { name: 'note.txt', device: 'Workstation' }),
      confirmLabel: en.folderDeleteAction,
      strings: en,
      onConfirm: () => { deleted = true; },
    });
    const delDialog = stage.querySelector('dialog[open]');
    assert(delDialog.textContent.includes('note.txt') && delDialog.textContent.includes('Workstation'), 'delete dialog names file and device');
    stage.querySelector('[data-command="folder.cancel"]').click();
    assertEqual(deleted, false, 'Cancel kept file intact');
  });

  await check('EN/RU/UK account strings and account.folders help texts are complete', () => {
    assertEqual(missingAccountKeys().length, 0, 'no missing account string key');
    const missingHelp = missingHelpTexts(helpEntries.map((entry) => entry.id), localeCodes);
    assertEqual(missingHelp.length, 0, 'no missing help text');
    for (const code of localeCodes) {
      const s = getAccountStrings(code);
      assert(s.folderCopy && s.folderMove && s.folderDropHint && s.devicesFolderNoWasm, `${code} folder strings non-empty`);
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
