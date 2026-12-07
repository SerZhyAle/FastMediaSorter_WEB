import { createCalculatorSession } from '../app/calculator.js';
import { createNewGame, loadMiniGameState } from '../app/mini-game.js';
import {
  VALID_TOOL_IDS,
  buildSafeStreamRoute,
  buildSafeToolRoute,
  clearRecentSurfaces,
  describeShortcutCapability,
  loadQuickLaunch,
  removeRecentSurface,
  unpinStreamShortcut,
} from '../app/quick-launch.js';
import { createSosController } from '../app/sos-signal.js';
import { createStopwatchEngine } from '../app/stopwatch.js';
import { createTallySession } from '../app/tally-counter.js';
import { loadToolsSettings, saveToolsSettings } from '../app/tools-settings.js';
import { createSosAudioSynth } from '../data/sos-audio.js';
import { createTorchController, probeTorchEnvironment } from '../data/torch-device.js';
import { commandButton, element, glyph } from './components.js';
import {
  renderFlashlightPanel,
  renderMirrorPanel,
  renderSosPanel,
  renderTorchPanel,
  renderWaterFlashlightPanel,
} from './tools-hardware.js';
import {
  renderCalculatorPanel,
  renderMiniGamePanel,
  renderStopwatchPanel,
  renderTallyPanel,
} from './tools-utilities.js';

// System shell surface (#/tools) and Start quick-launch card (F133, F135, F162).

const SURFACE_TITLES = Object.freeze({
  local: 'localFiles',
  exchange: 'exchangeAccount',
  broadcasts: 'broadcastsTitle',
  notes: 'notesTitle',
  capture: 'captureTitle',
  streams: 'streamsTitle',
  tools: 'toolsTitle',
  cloud: 'cloudTitle',
});

export function buildStartQuickLaunch({ quickLaunch, strings, toolsStrings, onClearRecent }) {
  const recents = (quickLaunch?.recentSurfaces ?? []).slice(0, 4);
  const pinned = (quickLaunch?.pinnedStreams ?? []).slice(0, 4);
  const chips = [];

  for (const item of recents) {
    const titleKey = SURFACE_TITLES[item.id];
    const label = titleKey ? strings[titleKey] : item.id;
    const route = item.id === 'tools' ? '#/tools' : `#/${item.id}`;
    chips.push(element('a', { class: 'quick-launch-link', href: route, text: label }));
  }
  for (const stream of pinned) {
    chips.push(element('a', {
      class: 'quick-launch-link',
      href: buildSafeStreamRoute(stream.id),
      text: `${strings.quickLaunchStreams}: ${stream.title}`,
    }));
  }
  chips.push(
    element('a', { class: 'quick-launch-link', href: '#/clipboard-send', text: toolsStrings.shortcutsClipboardSend }),
    element('a', { class: 'quick-launch-link', href: '#/clipboard-get', text: toolsStrings.shortcutsClipboardGet }),
    element('a', { class: 'quick-launch-link', href: buildSafeToolRoute('sos'), text: toolsStrings.tabSos }),
  );

  return element('section', { id: 'start-quick-launch', class: 'quick-launch-card', 'aria-labelledby': 'start-quick-launch-h' }, [
    element('div', { class: 'quick-launch-head' }, [
      element('h2', { id: 'start-quick-launch-h', class: 'block-heading', text: strings.quickLaunchTitle }),
      recents.length > 0 && typeof onClearRecent === 'function'
        ? commandButton({
          id: 'start.clearQuickLaunch',
          label: strings.quickLaunchClear,
          rank: 'secondary',
          onActivate: onClearRecent,
        })
        : null,
    ]),
    element('p', { class: 'local-note', text: strings.quickLaunchHint }),
    element('div', { class: 'quick-launch-row' }, chips),
  ]);
}

function renderShortcutsPanel({
  strings,
  toolsStrings,
  shortcutSupport,
  recentFolders,
  onRefresh,
}) {
  const panel = element('section', { class: 'tools-panel', 'aria-labelledby': 'tools-sc-h' });
  const cap = describeShortcutCapability(shortcutSupport);
  const capMessages = {
    installed: toolsStrings.shortcutsCapInstalled,
    'not-installed': toolsStrings.shortcutsCapNotInstalled,
    firefox: toolsStrings.shortcutsCapFirefox,
    'ios-safari': toolsStrings.shortcutsCapIosSafari,
    'old-safari': toolsStrings.shortcutsCapOldSafari,
  };
  const quick = loadQuickLaunch();

  const staticLinks = [
    { href: '#/local', text: strings.localFiles },
    { href: '#/streams', text: strings.streamsTitle },
    { href: '#/capture', text: strings.captureTitle },
    { href: '#/notes', text: strings.notesTitle },
    { href: '#/clipboard-send', text: toolsStrings.shortcutsClipboardSend },
    { href: '#/clipboard-get', text: toolsStrings.shortcutsClipboardGet },
  ];

  const recentNodes = quick.recentSurfaces.length > 0
    ? quick.recentSurfaces.map((item) => {
      const titleKey = SURFACE_TITLES[item.id];
      const label = titleKey ? strings[titleKey] : item.id;
      return element('li', { class: 'tools-sc-row' }, [
        element('a', { class: 'quick-launch-link', href: `#/${item.id}`, text: label }),
        commandButton({
          id: `tools.scRemove.${item.id}`,
          label: toolsStrings.shortcutsRemoveRecent,
          rank: 'secondary',
          onActivate: () => {
            removeRecentSurface(item.id);
            onRefresh();
          },
        }),
      ]);
    })
    : [element('li', { class: 'local-note', text: toolsStrings.shortcutsRecentEmpty })];

  const folderNodes = Array.isArray(recentFolders) && recentFolders.length > 0
    ? recentFolders.slice(0, 8).map((folder) => (
      element('li', { class: 'tools-sc-row' }, [
        element('a', {
          class: 'quick-launch-link',
          href: `#/local?source=${encodeURIComponent(folder.key)}`,
          text: folder.name || folder.key,
        }),
      ])
    ))
    : [element('li', { class: 'local-note', text: toolsStrings.shortcutsFoldersEmpty })];

  const streamNodes = quick.pinnedStreams.length > 0
    ? quick.pinnedStreams.map((stream) => (
      element('li', { class: 'tools-sc-row' }, [
        element('a', {
          class: 'quick-launch-link',
          href: buildSafeStreamRoute(stream.id),
          text: stream.title,
        }),
        commandButton({
          id: `tools.scUnpin.${stream.id}`,
          label: toolsStrings.shortcutsUnpinStream,
          rank: 'secondary',
          onActivate: () => {
            unpinStreamShortcut(stream.id);
            onRefresh();
          },
        }),
      ])
    ))
    : [element('li', { class: 'local-note', text: toolsStrings.shortcutsStreamsEmpty })];

  panel.append(
    element('h3', { id: 'tools-sc-h', class: 'block-heading', text: toolsStrings.shortcutsHeading }),
    element('p', { class: 'local-note', text: capMessages[cap.statusKey] }),
    element('h4', { class: 'block-heading', text: toolsStrings.shortcutsStaticHeading }),
    element('div', { class: 'quick-launch-row' }, staticLinks.map((l) => element('a', { class: 'quick-launch-link', href: l.href, text: l.text }))),
    element('div', { class: 'quick-launch-head' }, [
      element('h4', { class: 'block-heading', text: toolsStrings.shortcutsRecentHeading }),
      quick.recentSurfaces.length > 0
        ? commandButton({
          id: 'tools.scClearRecent',
          label: toolsStrings.shortcutsClearRecent,
          rank: 'secondary',
          onActivate: () => {
            clearRecentSurfaces();
            onRefresh();
          },
        })
        : null,
    ]),
    element('ul', { class: 'plain-list' }, recentNodes),
    element('h4', { class: 'block-heading', text: toolsStrings.shortcutsFoldersHeading }),
    element('ul', { class: 'plain-list' }, folderNodes),
    element('h4', { class: 'block-heading', text: toolsStrings.shortcutsStreamsHeading }),
    element('ul', { class: 'plain-list' }, streamNodes),
  );
  return panel;
}

export function createToolsView({
  initialTool = 'shortcuts',
  strings,
  toolsStrings,
  captureStrings,
  locale = 'en',
  wakeLock = null,
  allocator = null,
  draftStore = null,
  copyText = null,
  shareText = null,
  shortcutSupport = {},
  recentFolders = [],
} = {}) {
  let activeTool = VALID_TOOL_IDS.includes(initialTool) ? initialTool : 'shortcuts';
  let settings = loadToolsSettings();
  let gameState = loadMiniGameState() || createNewGame();
  const cleanups = [];

  const stopwatchEngine = createStopwatchEngine();
  const calcSession = createCalculatorSession();
  const tallySession = createTallySession();
  const torchController = createTorchController();
  const audioSynth = createSosAudioSynth();
  let sosSync = null;
  const sosController = createSosController({
    audioSynth,
    torchController,
    wakeLock,
    onChange: (state) => sosSync?.(state),
  });

  const root = element('div', { id: 'tools-view', class: 'tools-view' });
  const tabsHost = element('div', { id: 'tools-tabs', class: 'tools-tabs', role: 'tablist', 'aria-label': toolsStrings.toolsTitle });
  const workspaceHost = element('div', { id: 'tools-workspace', class: 'tools-workspace', role: 'tabpanel' });

  const tabDefs = [
    { id: 'shortcuts', label: toolsStrings.tabShortcuts, icon: 'app.shortcuts' },
    { id: 'flashlight', label: toolsStrings.tabFlashlight },
    { id: 'water-flashlight', label: toolsStrings.tabWaterFlashlight },
    { id: 'mirror', label: toolsStrings.tabMirror },
    { id: 'torch', label: toolsStrings.tabTorch },
    { id: 'stopwatch', label: toolsStrings.tabStopwatch },
    { id: 'calculator', label: toolsStrings.tabCalculator },
    { id: 'tally', label: toolsStrings.tabTally },
    { id: 'game', label: toolsStrings.tabGame },
    { id: 'sos', label: toolsStrings.tabSos },
  ];

  function registerCleanup(fn) {
    if (typeof fn === 'function') cleanups.push(fn);
  }

  function runPanelCleanups() {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      fn();
    }
    sosSync = null;
  }

  function updateSettings(patch) {
    settings = saveToolsSettings({ ...settings, ...patch });
  }

  function renderTabs() {
    tabsHost.replaceChildren(...tabDefs.map((tab) => {
      const selected = tab.id === activeTool;
      return element('button', {
        type: 'button',
        class: `command ${selected ? 'command-primary' : 'command-secondary'}`,
        role: 'tab',
        'aria-selected': selected ? 'true' : 'false',
        'data-command': `tools.tab.${tab.id}`,
        onclick: () => {
          if (activeTool === tab.id) return;
          activeTool = tab.id;
          renderWorkspace();
        },
      }, [
        tab.icon ? glyph(tab.icon) : null,
        element('span', { class: 'command-caption', text: tab.label }),
      ]);
    }));
  }

  function renderWorkspace() {
    runPanelCleanups();
    renderTabs();
    let content;
    if (activeTool === 'shortcuts') {
      content = renderShortcutsPanel({
        strings,
        toolsStrings,
        shortcutSupport,
        recentFolders,
        onRefresh: renderWorkspace,
      });
    } else if (activeTool === 'flashlight') {
      content = renderFlashlightPanel({
        settings,
        onUpdateSettings: updateSettings,
        wakeLock,
        toolsStrings,
        locale,
        registerCleanup,
      });
    } else if (activeTool === 'water-flashlight') {
      content = renderWaterFlashlightPanel({ toolsStrings });
    } else if (activeTool === 'mirror') {
      content = renderMirrorPanel({
        settings,
        onUpdateSettings: updateSettings,
        allocator,
        draftStore,
        toolsStrings,
        captureStrings,
        registerCleanup,
      });
    } else if (activeTool === 'torch') {
      content = renderTorchPanel({
        torchController,
        toolsStrings,
        registerCleanup,
      });
    } else if (activeTool === 'stopwatch') {
      content = renderStopwatchPanel({
        engine: stopwatchEngine,
        toolsStrings,
        locale,
        copyText,
        shareText,
        registerCleanup,
      });
    } else if (activeTool === 'calculator') {
      content = renderCalculatorPanel({
        session: calcSession,
        settings,
        onUpdateSettings: updateSettings,
        toolsStrings,
        copyText,
      });
    } else if (activeTool === 'tally') {
      content = renderTallyPanel({
        session: tallySession,
        toolsStrings,
      });
    } else if (activeTool === 'game') {
      content = renderMiniGamePanel({
        gameState,
        onGameStateChange: (next) => { gameState = next; },
        settings,
        onUpdateSettings: updateSettings,
        toolsStrings,
        registerCleanup,
      });
    } else {
      const torchEnv = probeTorchEnvironment();
      const sosUi = renderSosPanel({
        sosController,
        audioAvailable: audioSynth.isAvailable,
        torchAvailable: torchEnv.supported,
        toolsStrings,
        registerCleanup,
      });
      sosSync = sosUi.sync;
      content = sosUi.panel;
    }
    workspaceHost.replaceChildren(content);
  }

  root.append(
    element('p', { class: 'local-note', text: toolsStrings.toolsSubtitle }),
    tabsHost,
    workspaceHost,
  );
  renderWorkspace();

  return {
    root,
    selectTool(toolId) {
      if (!VALID_TOOL_IDS.includes(toolId) || activeTool === toolId) return;
      activeTool = toolId;
      renderWorkspace();
    },
    onHiddenOrLeave() {
      sosController.stop();
      torchController.deactivate();
      runPanelCleanups();
    },
    dispose() {
      sosController.stop();
      torchController.deactivate();
      runPanelCleanups();
    },
  };
}
