import {
  CONFIGURABLE_ACTIONS,
  GAMEPAD_BUTTONS,
  PAD_ACTIONS_BROWSE,
  PAD_ACTIONS_PLAYER,
} from '../app/input-bindings.js';
import { commandButton, element, glyph, markUnavailable, topicGroup } from './components.js';

// Input settings page (F142 keyboard shortcuts + F1 help card; F143 gamepad & TV remote).

function fill(text, values) {
  return String(text ?? '').replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));
}

function keycapsNode(chordText, isKeyChord) {
  if (!isKeyChord || !chordText) {
    return element('span', { class: 'binding-chord', text: chordText });
  }
  const parts = chordText === '+' ? ['+'] : chordText.split('+').filter(Boolean);
  if (parts.length === 0) return element('span', { class: 'binding-chord', text: chordText });
  const children = [];
  parts.forEach((part, index) => {
    if (index > 0) children.push(element('span', { class: 'uk-plus', text: '+' }));
    children.push(element('span', { class: 'uk-keycap', text: part }));
  });
  return element('span', { class: 'binding-chord uk-keycaps' }, children);
}

function buttonLabel(index) {
  if (index === null || index === undefined) return '-';
  return GAMEPAD_BUTTONS.find((b) => b.index === index)?.label ?? `Button ${index}`;
}

export function inputSettingsPage({
  inputBindings,
  inputUiState = {},
  gamepadState = { supported: false, gamepads: [] },
  keyboardLockState = { supported: false, inFullscreen: false, active: false },
  collapsedGroups = new Set(),
  settingsStrings,
  actions,
}) {
  const statusBox = element('p', {
    id: 'input-status-line',
    class: 'settings-status-line',
    role: 'status',
    text: inputUiState.statusMessage ?? '',
  });

  // Keyboard shortcuts & F1 help card group
  const lockBtn = commandButton({
    id: 'input.keyboardLock',
    label: settingsStrings.inputKeyboardLockAction,
    rank: 'secondary',
    onActivate: actions.activateKeyboardLock,
  });
  let lockBlock = lockBtn;
  if (!keyboardLockState.supported) {
    lockBlock = markUnavailable(lockBtn, settingsStrings.inputKeyboardLockUnsupported);
  } else if (!keyboardLockState.inFullscreen) {
    lockBlock = markUnavailable(lockBtn, settingsStrings.inputKeyboardLockNeedFullscreen);
  }

  const keyboardRows = CONFIGURABLE_ACTIONS.map((action) => {
    const entry = inputBindings.keyboard?.[action.id] ?? { chord: action.defaultChord, enabled: true };
    const capturing = inputUiState.capturingKeyAction === action.id;
    const isChord = !capturing && entry.enabled !== false && Boolean(entry.chord);
    const chordText = capturing
      ? settingsStrings.inputKeyCapturePrompt
      : (entry.enabled === false || !entry.chord ? settingsStrings.inputDisabledValue : entry.chord);
    return element('li', { class: 'binding-row', 'data-action-id': action.id }, [
      element('div', { class: 'binding-info' }, [
        element('span', { class: 'binding-name', text: settingsStrings[action.labelKey] ?? action.id }),
        keycapsNode(chordText, isChord),
      ]),
      element('div', { class: 'binding-actions' }, [
        commandButton({
          id: `input.key.change.${action.id}`,
          label: settingsStrings.inputChangeKey,
          rank: 'secondary',
          onActivate: () => actions.startKeyCapture(action.id),
        }),
        commandButton({
          id: `input.key.clear.${action.id}`,
          label: settingsStrings.inputClearKey,
          rank: 'secondary',
          onActivate: () => actions.toggleKeyEnabled(action.id, entry.enabled === false),
        }),
        commandButton({
          id: `input.key.reset.${action.id}`,
          label: settingsStrings.inputResetKey,
          rank: 'secondary',
          onActivate: () => actions.resetSingleKeyBinding(action.id),
        }),
      ]),
    ]);
  });

  const keyboardGroup = topicGroup({
    id: 'settings-group-keyboard',
    title: settingsStrings.inputKeyboardGroup,
    expanded: !collapsedGroups.has('settings-group-keyboard'),
    onToggle: (expanded) => actions.setSettingsGroupExpanded('settings-group-keyboard', expanded),
    body: [
      element('p', { text: settingsStrings.inputKeyboardIntro }),
      element('div', { class: 'settings-warning-box uk-notice uk-notice-warning' }, [
        glyph('status.warning'),
        element('div', { class: 'uk-notice-text' }, [
          element('strong', { text: settingsStrings.inputHelpCardTitle }),
          element('p', { text: settingsStrings.inputHelpCardBody }),
        ]),
      ]),
      element('div', { class: 'settings-field-row' }, [
        element('strong', { text: `${settingsStrings.inputKeyboardLockLabel}: ` }),
        keyboardLockState.active ? element('span', { text: settingsStrings.inputKeyboardLockActive }) : lockBlock,
      ]),
      element('div', { class: 'command-row' }, [
        commandButton({
          id: 'input.resetAll',
          label: settingsStrings.inputResetAllKeys,
          glyphMeaning: 'action.reset',
          rank: 'secondary',
          onActivate: actions.resetAllInputBindings,
        }),
      ]),
      element('ul', { class: 'binding-list uk-list-frame' }, keyboardRows),
    ],
  });
  keyboardGroup.setAttribute('aria-label', settingsStrings.inputKeyboardGroup);

  // Gamepad & TV remote group
  const padStatusText = !gamepadState.supported
    ? settingsStrings.inputGamepadUnavailable
    : gamepadState.gamepads.length > 0
      ? fill(settingsStrings.inputGamepadConnected, {
        count: gamepadState.gamepads.length,
        names: gamepadState.gamepads.map((g) => g.id).join(', '),
      })
      : settingsStrings.inputGamepadNone;
  const padStatusNode = element('p', {
    id: 'input-gamepad-status',
    class: 'unavailable-reason',
    role: 'status',
    text: padStatusText,
  });

  function buildPadList(viewKey, actionsMeta) {
    const viewMap = inputBindings.gamepad?.[viewKey] ?? {};
    return element('ul', { class: 'binding-list uk-list-frame' }, actionsMeta.map((meta) => {
      const capturing = inputUiState.capturingPad?.view === viewKey && inputUiState.capturingPad?.actionId === meta.id;
      const btn = commandButton({
        id: `input.pad.${viewKey}.${meta.id}`,
        label: settingsStrings.inputCaptureBtn,
        rank: 'secondary',
        onActivate: () => actions.startPadCapture(viewKey, meta.id),
      });
      if (!gamepadState.supported) {
        btn.setAttribute('aria-disabled', 'true');
        btn.classList.add('is-unavailable');
        btn.setAttribute('aria-describedby', 'input-gamepad-status');
      }
      return element('li', { class: 'binding-row' }, [
        element('div', { class: 'binding-info' }, [
          element('span', { class: 'binding-name', text: settingsStrings[meta.labelKey] ?? meta.id }),
          element('span', {
            class: 'binding-chord',
            text: capturing ? settingsStrings.inputCapturePadWait : buttonLabel(viewMap[meta.id]),
          }),
        ]),
        element('div', { class: 'binding-actions' }, [btn]),
      ]);
    }));
  }

  function buildRemoteList(viewKey, actionsMeta) {
    const viewMap = inputBindings.remote?.[viewKey] ?? {};
    return element('ul', { class: 'binding-list uk-list-frame' }, actionsMeta.map((meta) => {
      const capturing = inputUiState.capturingRemote?.view === viewKey && inputUiState.capturingRemote?.actionId === meta.id;
      return element('li', { class: 'binding-row' }, [
        element('div', { class: 'binding-info' }, [
          element('span', { class: 'binding-name', text: settingsStrings[meta.labelKey] ?? meta.id }),
          element('span', {
            class: 'binding-chord',
            text: capturing ? settingsStrings.inputRemoteListening : (viewMap[meta.id] ?? settingsStrings.inputDisabledValue),
          }),
        ]),
        element('div', { class: 'binding-actions' }, [
          commandButton({
            id: `input.remote.${viewKey}.${meta.id}`,
            label: settingsStrings.inputCaptureBtn,
            rank: 'secondary',
            onActivate: () => actions.startRemoteCapture(viewKey, meta.id),
          }),
        ]),
      ]);
    }));
  }

  const remoteStatusText = inputUiState.remoteTestTimedOut
    ? settingsStrings.inputRemoteNoneDetected
    : inputUiState.lastRemoteKey
      ? fill(settingsStrings.inputRemoteLastSeen, { key: inputUiState.lastRemoteKey })
      : settingsStrings.inputRemoteReady;

  const gamepadGroup = topicGroup({
    id: 'settings-group-gamepad',
    title: settingsStrings.inputGamepadGroup,
    expanded: !collapsedGroups.has('settings-group-gamepad'),
    onToggle: (expanded) => actions.setSettingsGroupExpanded('settings-group-gamepad', expanded),
    body: [
      element('p', { text: settingsStrings.inputGamepadIntro }),
      padStatusNode,
      element('h4', { class: 'block-heading', text: settingsStrings.inputViewBrowse }),
      buildPadList('browse', PAD_ACTIONS_BROWSE),
      element('h4', { class: 'block-heading', text: settingsStrings.inputViewPlayer }),
      buildPadList('player', PAD_ACTIONS_PLAYER),
      element('h4', { class: 'block-heading', text: settingsStrings.inputRemoteTitle }),
      element('p', { id: 'input-remote-status', role: 'status', text: remoteStatusText }),
      element('div', { class: 'command-row' }, [
        commandButton({
          id: 'input.remoteTest',
          label: settingsStrings.inputRemoteTestBtn,
          rank: 'secondary',
          onActivate: actions.testRemoteDetection,
        }),
      ]),
      element('h4', { class: 'block-heading', text: `${settingsStrings.inputRemoteTitle} - ${settingsStrings.inputViewBrowse}` }),
      buildRemoteList('browse', PAD_ACTIONS_BROWSE.filter((m) => m.id !== 'select' && m.id !== 'search')),
      element('h4', { class: 'block-heading', text: `${settingsStrings.inputRemoteTitle} - ${settingsStrings.inputViewPlayer}` }),
      buildRemoteList('player', PAD_ACTIONS_PLAYER),
    ],
  });
  gamepadGroup.setAttribute('aria-label', settingsStrings.inputGamepadGroup);

  return [
    statusBox,
    keyboardGroup,
    gamepadGroup,
  ];
}
