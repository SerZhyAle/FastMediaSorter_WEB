import { CALC_FONT_SIZES, CALC_LAYOUTS, MINI_GAME_SKINS } from '../app/tools-settings.js';
import { TALLY_STEPS } from '../app/tally-counter.js';
import { createNewGame, restartLevel, saveMiniGameState, stepGame } from '../app/mini-game.js';
import { formatCalcNumber } from '../app/calculator.js';
import { saveBytes } from '../data/file-download.js';
import { log } from '../data/log.js';
import { booleanRow, commandButton, element } from './components.js';

// Utility tool panels for F135 (SMALL-TOOLS 0.1 §2.2.6-2.2.9):
// Stopwatch, Calculator, Tally counter, and opt-in Grid puzzle.

function fill(text, values) {
  return String(text ?? '').replace(/\{(\w+)\}/gu, (m, k) => (k in values ? String(values[k]) : m));
}

function selectControl(id, labelText, options, value, onChange) {
  const select = element('select', { id, class: 'select-field' }, options.map((opt) => (
    element('option', { value: opt.value, text: opt.text, selected: opt.value === String(value) })
  )));
  select.value = String(value);
  select.addEventListener('change', () => onChange(select.value));
  return element('div', { class: 'local-field' }, [element('label', { for: id, text: labelText }), select]);
}

export function renderStopwatchPanel({
  engine,
  toolsStrings,
  locale,
  copyText,
  shareText,
  registerCleanup,
}) {
  const panel = element('section', { class: 'tools-panel', 'aria-labelledby': 'tools-sw-h' });
  const statusEl = element('p', { class: 'local-note', role: 'status', hidden: true });
  const listEl = element('div', { class: 'tools-sw-list' });
  const nameInput = element('input', {
    id: 'tools-sw-name',
    class: 'text-field',
    type: 'text',
    placeholder: toolsStrings.stopwatchParticipantPlaceholder,
    'aria-label': toolsStrings.stopwatchAddParticipant,
  });

  let audioUrl = null;
  let audioPlaying = false;
  const audioEl = element('audio', { class: 'tools-sw-audio', hidden: true });
  const audioInput = element('input', {
    id: 'tools-sw-audio-file',
    type: 'file',
    accept: 'audio/*',
    class: 'tools-file-input',
  });
  const audioToggleBtn = commandButton({
    id: 'tools.stopwatchAudio',
    label: toolsStrings.stopwatchAudioPlay,
    rank: 'secondary',
    onActivate: () => {
      if (!audioUrl) return;
      if (audioEl.paused) {
        Promise.resolve(audioEl.play()).catch((error) => log.info(`stopwatch audio play skipped (${error && error.name})`));
      } else {
        audioEl.pause();
      }
    },
  });
  audioToggleBtn.disabled = true;
  audioEl.addEventListener('play', () => {
    audioPlaying = true;
    audioToggleBtn.querySelector('.command-caption').textContent = toolsStrings.stopwatchAudioPause;
  });
  audioEl.addEventListener('pause', () => {
    audioPlaying = false;
    audioToggleBtn.querySelector('.command-caption').textContent = toolsStrings.stopwatchAudioPlay;
  });
  audioInput.addEventListener('change', () => {
    const file = audioInput.files?.[0];
    if (!file) return;
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    audioUrl = URL.createObjectURL(file);
    audioEl.src = audioUrl;
    audioEl.hidden = false;
    audioToggleBtn.disabled = false;
    if (audioPlaying) audioEl.pause();
  });

  let rafTimer = null;
  function syncTicker() {
    const snap = engine.snapshot();
    if (snap.anyRunning && rafTimer === null) {
      rafTimer = setInterval(drawRows, 50);
    } else if (!snap.anyRunning && rafTimer !== null) {
      clearInterval(rafTimer);
      rafTimer = null;
    }
  }

  function showNotice(text) {
    statusEl.textContent = text;
    statusEl.hidden = !text;
  }

  function drawRows() {
    const snap = engine.snapshot();
    const cards = snap.participants.map((p) => {
      const lapsList = p.laps.length > 0
        ? element('ul', { class: 'plain-list tools-sw-laps' }, p.laps.map((l) => (
          element('li', { text: `#${l.index} +${engine.formatElapsed(l.splitMs)} (${engine.formatElapsed(l.totalMs)})` })
        )))
        : null;
      return element('div', { class: 'tools-card' }, [
        element('div', { class: 'tools-sw-head' }, [
          element('strong', { text: p.name }),
          element('span', { class: 'tools-mono-time', text: engine.formatElapsed(p.elapsedMs) }),
        ]),
        element('div', { class: 'command-row' }, [
          commandButton({
            id: `tools.swToggle.${p.id}`,
            label: p.running ? toolsStrings.stopwatchStop : toolsStrings.stopwatchStart,
            onActivate: () => {
              engine.toggleParticipant(p.id);
              drawRows();
              syncTicker();
            },
          }),
          commandButton({
            id: `tools.swLap.${p.id}`,
            label: toolsStrings.stopwatchLap,
            rank: 'secondary',
            onActivate: () => {
              engine.lapParticipant(p.id);
              drawRows();
            },
          }),
          snap.participants.length > 1
            ? commandButton({
              id: `tools.swRemove.${p.id}`,
              label: toolsStrings.stopwatchRemove,
              rank: 'secondary',
              onActivate: () => {
                engine.removeParticipant(p.id);
                drawRows();
                syncTicker();
              },
            })
            : null,
        ]),
        lapsList,
      ]);
    });
    listEl.replaceChildren(...cards);
  }

  const onKeyDown = (event) => {
    if (!panel.isConnected) return;
    if (event.target instanceof HTMLElement && ['INPUT', 'SELECT', 'TEXTAREA'].includes(event.target.tagName)) return;
    if (event.code === 'Space') {
      event.preventDefault();
      engine.toggleAll();
      drawRows();
      syncTicker();
    } else if (event.code === 'KeyL') {
      const snap = engine.snapshot();
      if (snap.participants[0]) {
        engine.lapParticipant(snap.participants[0].id);
        drawRows();
      }
    } else if (event.code === 'KeyR') {
      engine.resetAll();
      drawRows();
      syncTicker();
    }
  };
  document.addEventListener('keydown', onKeyDown);

  registerCleanup(() => {
    document.removeEventListener('keydown', onKeyDown);
    if (rafTimer !== null) {
      clearInterval(rafTimer);
      rafTimer = null;
    }
    audioEl.pause();
    audioEl.removeAttribute('src');
    if (audioUrl) {
      URL.revokeObjectURL(audioUrl);
      audioUrl = null;
    }
  });

  panel.append(
    element('h3', { id: 'tools-sw-h', class: 'block-heading', text: toolsStrings.stopwatchHeading }),
    element('p', { class: 'local-note', text: toolsStrings.stopwatchDisclosure }),
    element('div', { class: 'command-row' }, [
      commandButton({
        id: 'tools.swStartAll',
        label: toolsStrings.stopwatchStartAll,
        rank: 'primary',
        onActivate: () => {
          engine.startAll();
          drawRows();
          syncTicker();
        },
      }),
      commandButton({
        id: 'tools.swStopAll',
        label: toolsStrings.stopwatchStopAll,
        onActivate: () => {
          engine.stopAll();
          drawRows();
          syncTicker();
        },
      }),
      commandButton({
        id: 'tools.swResetAll',
        label: toolsStrings.stopwatchResetAll,
        rank: 'secondary',
        onActivate: () => {
          engine.resetAll();
          drawRows();
          syncTicker();
        },
      }),
    ]),
    element('div', { class: 'tools-inline-form' }, [
      nameInput,
      commandButton({
        id: 'tools.swAdd',
        label: toolsStrings.stopwatchAddParticipant,
        onActivate: () => {
          engine.addParticipant(nameInput.value);
          nameInput.value = '';
          drawRows();
        },
      }),
    ]),
    listEl,
    element('div', { class: 'tools-card' }, [
      element('label', { for: 'tools-sw-audio-file', text: toolsStrings.stopwatchAudioLabel }),
      element('div', { class: 'command-row' }, [audioInput, audioToggleBtn]),
      audioEl,
    ]),
    element('div', { class: 'command-row' }, [
      commandButton({
        id: 'tools.swCopy',
        label: toolsStrings.stopwatchCopyResults,
        onActivate: async () => {
          if (copyText) await copyText(engine.exportText(locale));
          showNotice(toolsStrings.stopwatchCopied);
        },
      }),
      commandButton({
        id: 'tools.swSaveTxt',
        label: toolsStrings.stopwatchSaveTxt,
        onActivate: () => {
          const text = engine.exportText(locale);
          saveBytes('stopwatch-results.txt', new TextEncoder().encode(text), 'text/plain');
          showNotice(toolsStrings.stopwatchSaved);
        },
      }),
      typeof shareText === 'function'
        ? commandButton({
          id: 'tools.swShare',
          label: toolsStrings.stopwatchShareResults,
          rank: 'secondary',
          onActivate: () => shareText({ title: toolsStrings.stopwatchHeading, text: engine.exportText(locale) }),
        })
        : null,
    ]),
    statusEl,
  );

  drawRows();
  syncTicker();
  return panel;
}

export function renderCalculatorPanel({
  session,
  settings,
  onUpdateSettings,
  toolsStrings,
  copyText,
}) {
  const panel = element('section', { class: 'tools-panel', 'aria-labelledby': 'tools-calc-h' });
  const exprInput = element('input', {
    id: 'tools-calc-expr',
    class: `text-field tools-calc-display size-${settings.calcFontSize}`,
    type: 'text',
    value: session.state.expression,
    placeholder: toolsStrings.calculatorExprPlaceholder,
    'aria-label': toolsStrings.calculatorHeading,
  });
  const resultEl = element('p', { class: `tools-calc-result size-${settings.calcFontSize}`, role: 'status' });
  const memoryEl = element('p', { class: 'local-note' });
  const statusEl = element('p', { class: 'local-note', role: 'status', hidden: true });
  const keypadHost = element('div', { class: 'tools-calc-keypad' });
  const historyList = element('ul', { class: 'plain-list tools-history-list' });

  const errMap = {
    'divide-by-zero': toolsStrings.calculatorErrDivideZero,
    syntax: toolsStrings.calculatorErrSyntax,
    domain: toolsStrings.calculatorErrDomain,
    overflow: toolsStrings.calculatorErrOverflow,
  };

  function drawState() {
    const s = session.state;
    exprInput.value = s.expression;
    exprInput.className = `text-field tools-calc-display size-${settings.calcFontSize}`;
    resultEl.className = `tools-calc-result size-${settings.calcFontSize}`;
    if (s.error) {
      resultEl.textContent = errMap[s.error] || toolsStrings.calculatorErrSyntax;
    } else if (s.hasResult) {
      resultEl.textContent = `= ${formatCalcNumber(s.result, { thousands: settings.calcThousands })}`;
    } else {
      resultEl.textContent = '= 0';
    }
    memoryEl.textContent = fill(toolsStrings.calculatorMemoryLabel, {
      value: formatCalcNumber(s.memory, { thousands: settings.calcThousands }),
    });
    if (s.history.length === 0) {
      historyList.replaceChildren(element('li', { class: 'local-note', text: toolsStrings.calculatorHistoryEmpty }));
    } else {
      historyList.replaceChildren(...s.history.map((item, idx) => (
        element('li', { class: 'tools-history-row' }, [
          commandButton({
            id: `tools.calcHist.${idx}`,
            label: `${item.expression} = ${formatCalcNumber(item.result, { thousands: settings.calcThousands })}`,
            rank: 'secondary',
            onActivate: () => {
              session.useHistoryItem(idx);
              drawState();
            },
          }),
        ])
      )));
    }
  }

  function buildKeypad() {
    const standardKeys = ['7', '8', '9', '/', '4', '5', '6', '*', '1', '2', '3', '-', '0', '.', '(', ')', '+'];
    const scientificExtra = ['sqrt(', 'inv(', '^', '%', 'pi', 'e', 'abs(', 'sin(', 'cos(', 'tan('];
    const compactKeys = ['7', '8', '9', '/', '4', '5', '6', '*', '1', '2', '3', '-', '0', '.', '+'];
    const keys = settings.calcLayout === 'compact'
      ? compactKeys
      : settings.calcLayout === 'scientific'
        ? [...scientificExtra, ...standardKeys]
        : standardKeys;

    const nodes = [
      ...keys.map((k) => commandButton({
        id: `tools.calcKey.${k}`,
        label: k,
        onActivate: () => {
          session.append(k);
          drawState();
        },
      })),
      commandButton({
        id: 'tools.calcBksp',
        label: toolsStrings.calculatorBackspace,
        rank: 'secondary',
        onActivate: () => {
          session.backspace();
          drawState();
        },
      }),
      commandButton({
        id: 'tools.calcClear',
        label: toolsStrings.calculatorClear,
        rank: 'secondary',
        onActivate: () => {
          session.clear();
          drawState();
        },
      }),
      commandButton({
        id: 'tools.calcEval',
        label: toolsStrings.calculatorEvaluate,
        rank: 'primary',
        onActivate: () => {
          session.evaluate();
          drawState();
        },
      }),
    ];
    keypadHost.replaceChildren(...nodes);
  }

  exprInput.addEventListener('input', () => {
    session.setExpression(exprInput.value);
  });
  exprInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      session.evaluate();
      drawState();
    }
  });

  const layoutLabels = {
    standard: toolsStrings.calculatorLayoutStandard,
    scientific: toolsStrings.calculatorLayoutScientific,
    compact: toolsStrings.calculatorLayoutCompact,
  };
  const fontLabels = {
    small: toolsStrings.calculatorFontSmall,
    medium: toolsStrings.calculatorFontMedium,
    large: toolsStrings.calculatorFontLarge,
  };

  panel.append(
    element('h3', { id: 'tools-calc-h', class: 'block-heading', text: toolsStrings.calculatorHeading }),
    element('div', { class: 'tools-options-row' }, [
      selectControl(
        'tools-calc-layout',
        toolsStrings.calculatorLayoutLabel,
        CALC_LAYOUTS.map((v) => ({ value: v, text: layoutLabels[v] })),
        settings.calcLayout,
        (val) => {
          onUpdateSettings({ calcLayout: val });
          settings = { ...settings, calcLayout: val };
          buildKeypad();
        },
      ),
      selectControl(
        'tools-calc-font',
        toolsStrings.calculatorFontLabel,
        CALC_FONT_SIZES.map((v) => ({ value: v, text: fontLabels[v] })),
        settings.calcFontSize,
        (val) => {
          onUpdateSettings({ calcFontSize: val });
          settings = { ...settings, calcFontSize: val };
          drawState();
        },
      ),
    ]),
    booleanRow({
      id: 'tools-calc-thousands',
      label: toolsStrings.calculatorThousands,
      checked: settings.calcThousands,
      onChange: (checked) => {
        onUpdateSettings({ calcThousands: checked });
        settings = { ...settings, calcThousands: checked };
        drawState();
      },
    }),
    exprInput,
    resultEl,
    memoryEl,
    element('div', { class: 'command-row' }, [
      commandButton({ id: 'tools.calcMC', label: 'MC', rank: 'secondary', onActivate: () => { session.memoryClear(); drawState(); } }),
      commandButton({ id: 'tools.calcMR', label: 'MR', rank: 'secondary', onActivate: () => { session.memoryRecall(); drawState(); } }),
      commandButton({ id: 'tools.calcMPlus', label: 'M+', rank: 'secondary', onActivate: () => { session.memoryAdd(); drawState(); } }),
      commandButton({ id: 'tools.calcMMinus', label: 'M-', rank: 'secondary', onActivate: () => { session.memorySubtract(); drawState(); } }),
      commandButton({
        id: 'tools.calcCopy',
        label: toolsStrings.calculatorCopy,
        onActivate: async () => {
          if (copyText) await copyText(String(session.state.result));
          statusEl.textContent = toolsStrings.calculatorCopied;
          statusEl.hidden = false;
        },
      }),
    ]),
    keypadHost,
    element('div', { class: 'command-row' }, [
      commandButton({
        id: 'tools.calcExport',
        label: toolsStrings.calculatorExportTxt,
        rank: 'secondary',
        onActivate: () => {
          saveBytes('calculator-history.txt', new TextEncoder().encode(session.exportHistoryText()), 'text/plain');
        },
      }),
      commandButton({
        id: 'tools.calcClearHist',
        label: toolsStrings.calculatorClearHistory,
        rank: 'secondary',
        onActivate: () => {
          session.clearHistory();
          drawState();
        },
      }),
    ]),
    statusEl,
    historyList,
  );

  buildKeypad();
  drawState();
  return panel;
}

export function renderTallyPanel({ session, toolsStrings }) {
  const panel = element('section', { class: 'tools-panel', 'aria-labelledby': 'tools-tally-h' });
  let confirmReset = false;

  const valueDisplay = element('div', { class: 'tools-tally-value', 'aria-live': 'polite' });
  const labelInput = element('input', {
    id: 'tools-tally-label',
    class: 'text-field',
    type: 'text',
    value: session.state.label,
    placeholder: toolsStrings.tallyLabelPlaceholder,
    'aria-label': toolsStrings.tallyHeading,
  });
  const startInput = element('input', {
    id: 'tools-tally-start',
    class: 'text-field',
    type: 'number',
    value: String(session.state.startValue),
  });
  const resetRow = element('div', { class: 'command-row' });
  const historyList = element('ul', { class: 'plain-list tools-history-list' });

  labelInput.addEventListener('input', () => session.setLabel(labelInput.value));
  startInput.addEventListener('change', () => session.setStartValue(startInput.value));

  function draw() {
    const s = session.state;
    valueDisplay.textContent = String(s.value);
    if (confirmReset) {
      resetRow.replaceChildren(
        commandButton({
          id: 'tools.tallyResetConfirm',
          label: toolsStrings.tallyResetConfirm,
          rank: 'danger',
          onActivate: () => {
            confirmReset = false;
            session.reset();
            draw();
          },
        }),
        commandButton({
          id: 'tools.tallyResetCancel',
          label: toolsStrings.tallyResetCancel,
          rank: 'secondary',
          onActivate: () => {
            confirmReset = false;
            draw();
          },
        }),
      );
    } else {
      resetRow.replaceChildren(
        commandButton({
          id: 'tools.tallyResetAsk',
          label: toolsStrings.tallyResetAsk,
          rank: 'secondary',
          onActivate: () => {
            confirmReset = true;
            draw();
          },
        }),
      );
    }

    if (s.history.length === 0) {
      historyList.replaceChildren(element('li', { class: 'local-note', text: toolsStrings.tallyHistoryEmpty }));
    } else {
      historyList.replaceChildren(...s.history.map((item) => (
        element('li', { class: 'tools-history-row' }, [
          element('span', { text: `${item.label || '-'} : ${item.value} (${item.finishedAt.slice(0, 16).replace('T', ' ')})` }),
          commandButton({
            id: `tools.tallyDel.${item.id}`,
            label: toolsStrings.tallyDeleteItem,
            rank: 'secondary',
            onActivate: () => {
              session.deleteHistoryItem(item.id);
              draw();
            },
          }),
        ])
      )));
    }
  }

  panel.append(
    element('h3', { id: 'tools-tally-h', class: 'block-heading', text: toolsStrings.tallyHeading }),
    element('p', { class: 'local-note', text: toolsStrings.tallyDisclosure }),
    element('div', { class: 'tools-options-row' }, [
      labelInput,
      element('div', { class: 'local-field' }, [element('label', { for: 'tools-tally-start', text: toolsStrings.tallyStartLabel }), startInput]),
    ]),
    valueDisplay,
    element('div', { class: 'command-row' }, [
      commandButton({
        id: 'tools.tallyPlus1',
        label: toolsStrings.tallyPlusOne,
        rank: 'primary',
        onActivate: () => {
          session.increment(1);
          draw();
        },
      }),
      commandButton({
        id: 'tools.tallyMinus1',
        label: toolsStrings.tallyMinusOne,
        rank: 'secondary',
        onActivate: () => {
          session.decrement(1);
          draw();
        },
      }),
      commandButton({
        id: 'tools.tallyFinish',
        label: toolsStrings.tallyFinishSave,
        onActivate: () => {
          session.finishAndSave();
          draw();
        },
      }),
    ]),
    element('div', { class: 'command-row' }, TALLY_STEPS.map((step) => (
      commandButton({
        id: `tools.tallyStep.${step}`,
        label: `+${step}`,
        rank: 'secondary',
        onActivate: () => {
          session.increment(step);
          draw();
        },
      })
    ))),
    resetRow,
    element('div', { class: 'command-row' }, [
      commandButton({
        id: 'tools.tallyExport',
        label: toolsStrings.tallyExportTxt,
        rank: 'secondary',
        onActivate: () => {
          saveBytes('tally-history.txt', new TextEncoder().encode(session.exportHistoryText()), 'text/plain');
        },
      }),
      commandButton({
        id: 'tools.tallyClearHist',
        label: toolsStrings.tallyClearHistory,
        rank: 'secondary',
        onActivate: () => {
          session.clearHistory();
          draw();
        },
      }),
    ]),
    historyList,
  );

  draw();
  return panel;
}

export function renderMiniGamePanel({
  gameState,
  onGameStateChange,
  settings,
  onUpdateSettings,
  toolsStrings,
  registerCleanup,
}) {
  const panel = element('section', { class: 'tools-panel', 'aria-labelledby': 'tools-game-h' });
  let state = gameState;
  let confirmNew = false;

  const optInRow = booleanRow({
    id: 'tools-game-optin',
    label: toolsStrings.gameOptInLabel,
    explanation: toolsStrings.gameOptInHint,
    checked: settings.miniGameEnabled === true,
    onChange: (checked) => {
      onUpdateSettings({ miniGameEnabled: checked });
      settings = { ...settings, miniGameEnabled: checked };
      draw();
    },
  });

  const skinLabels = {
    geometric: toolsStrings.gameSkinGeometric,
    contrast: toolsStrings.gameSkinContrast,
    blueprint: toolsStrings.gameSkinBlueprint,
  };
  const bodyHost = element('div', { class: 'tools-game-body' });

  function applyMove(move) {
    if (!settings.miniGameEnabled) return;
    state = stepGame(state, move);
    saveMiniGameState(state);
    onGameStateChange(state);
    draw();
  }

  const onKeyDown = (event) => {
    if (!panel.isConnected || !settings.miniGameEnabled) return;
    if (event.target instanceof HTMLElement && ['INPUT', 'SELECT', 'TEXTAREA'].includes(event.target.tagName)) return;
    const keyMap = {
      ArrowUp: 'up',
      KeyW: 'up',
      Numpad8: 'up',
      ArrowDown: 'down',
      KeyS: 'down',
      Numpad2: 'down',
      ArrowLeft: 'left',
      KeyA: 'left',
      Numpad4: 'left',
      ArrowRight: 'right',
      KeyD: 'right',
      Numpad6: 'right',
      Space: 'skip',
    };
    const move = keyMap[event.code] || keyMap[event.key];
    if (!move) return;
    event.preventDefault();
    applyMove(move);
  };
  document.addEventListener('keydown', onKeyDown);
  registerCleanup(() => document.removeEventListener('keydown', onKeyDown));

  function draw() {
    if (!settings.miniGameEnabled) {
      bodyHost.replaceChildren();
      return;
    }
    const blockSet = new Set(state.blocks.map((b) => `${b.x},${b.y}`));
    const enemyMap = new Map(state.enemies.map((e) => [`${e.x},${e.y}`, e.kind]));
    const cells = [];
    for (let y = 0; y < state.size; y += 1) {
      for (let x = 0; x < state.size; x += 1) {
        const isWall = x === 0 || y === 0 || x === state.size - 1 || y === state.size - 1;
        let kind = 'floor';
        let label = '';
        if (isWall) {
          kind = 'wall';
        } else if (state.player.x === x && state.player.y === y) {
          kind = 'player';
          label = 'P';
        } else if (state.exit.x === x && state.exit.y === y) {
          kind = 'exit';
          label = 'E';
        } else if (blockSet.has(`${x},${y}`)) {
          kind = 'block';
          label = 'B';
        } else if (enemyMap.has(`${x},${y}`)) {
          const eKind = enemyMap.get(`${x},${y}`);
          kind = eKind;
          label = eKind === 'chaser' ? 'C' : 'W';
        }
        cells.push(element('div', { class: `game-cell cell-${kind}`, text: label }));
      }
    }
    const grid = element('div', {
      class: `tools-game-grid skin-${settings.miniGameSkin}`,
      dir: 'ltr',
      role: 'grid',
      'aria-label': toolsStrings.gameHeading,
    }, cells);
    grid.style.setProperty('--grid-size', String(state.size));

    const newGameControls = confirmNew
      ? [
        commandButton({
          id: 'tools.gameNewConfirm',
          label: toolsStrings.gameNewGameConfirm,
          rank: 'danger',
          onActivate: () => {
            confirmNew = false;
            state = createNewGame();
            saveMiniGameState(state);
            onGameStateChange(state);
            draw();
          },
        }),
        commandButton({
          id: 'tools.gameNewCancel',
          label: toolsStrings.gameNewGameCancel,
          rank: 'secondary',
          onActivate: () => {
            confirmNew = false;
            draw();
          },
        }),
      ]
      : [
        commandButton({
          id: 'tools.gameNewAsk',
          label: toolsStrings.gameNewGameAsk,
          rank: 'secondary',
          onActivate: () => {
            confirmNew = true;
            draw();
          },
        }),
      ];

    bodyHost.replaceChildren(
      selectControl(
        'tools-game-skin',
        toolsStrings.gameSkinLabel,
        MINI_GAME_SKINS.map((v) => ({ value: v, text: skinLabels[v] })),
        settings.miniGameSkin,
        (val) => {
          onUpdateSettings({ miniGameSkin: val });
          settings = { ...settings, miniGameSkin: val };
          draw();
        },
      ),
      element('p', { class: 'local-note', text: toolsStrings.gameRulesSummary }),
      element('p', { class: 'local-note', text: toolsStrings.gameLegend }),
      element('div', { class: 'tools-game-stats' }, [
        element('span', { text: fill(toolsStrings.gameLevel, { level: state.level, size: state.size }) }),
        element('span', { text: fill(toolsStrings.gameScore, { score: state.score }) }),
        element('span', { text: fill(toolsStrings.gameTurns, { turns: state.turns }) }),
      ]),
      state.status === 'lost' ? element('p', { class: 'local-note', role: 'status', text: toolsStrings.gameStatusLost }) : null,
      grid,
      element('div', { class: 'tools-dpad' }, [
        commandButton({ id: 'tools.gameUp', label: toolsStrings.gameUp, onActivate: () => applyMove('up') }),
        element('div', { class: 'command-row', dir: 'ltr' }, [
          commandButton({ id: 'tools.gameLeft', label: toolsStrings.gameLeft, onActivate: () => applyMove('left') }),
          commandButton({ id: 'tools.gameSkip', label: toolsStrings.gameSkipTurn, rank: 'secondary', onActivate: () => applyMove('skip') }),
          commandButton({ id: 'tools.gameRight', label: toolsStrings.gameRight, onActivate: () => applyMove('right') }),
        ]),
        commandButton({ id: 'tools.gameDown', label: toolsStrings.gameDown, onActivate: () => applyMove('down') }),
      ]),
      element('div', { class: 'command-row' }, [
        commandButton({
          id: 'tools.gameRestart',
          label: toolsStrings.gameRestartLevel,
          rank: 'secondary',
          onActivate: () => {
            state = restartLevel(state);
            saveMiniGameState(state);
            onGameStateChange(state);
            draw();
          },
        }),
        ...newGameControls,
      ]),
    );
  }

  panel.append(
    element('h3', { id: 'tools-game-h', class: 'block-heading', text: toolsStrings.gameHeading }),
    optInRow,
    bodyHost,
  );
  draw();
  return panel;
}
