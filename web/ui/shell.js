import { getSettingsStrings } from '../app/settings-strings.js';
import { getToolsStrings } from '../app/tools-strings.js';
import { booleanRow, choiceGroup, commandButton, element, exchangeMark, glyph } from './components.js';
import { diagnosticReviewPanel } from './diagnostics-about.js';
import { diagnosticsSettingsPage } from './diagnostics-page.js';
import { backupSettingsPage } from './settings-backup-page.js';
import { inputSettingsPage } from './settings-input-page.js';
import { settingsSearchBar } from './settings-search-bar.js';
import { storageSettingsPage } from './settings-storage-page.js';
import { buildStartQuickLaunch } from './tools-view.js';
import { welcomeCard } from './welcome-view.js';

const productSite = 'https://serzhyale.github.io/FastMediaSorter_WEB/';
const repository = 'https://github.com/SerZhyAle/FastMediaSorter_WEB';
const authorName = 'Serhii Zhyhunenko';
const authorSite = 'https://sza.od.ua';

// Builds one complete frame of the page from the state the app layer hands over. The caller
// replaces the old frame in one step, so a page is never shown half populated.

// The help button (CONTEXT-HELP rule 2) stands at the reading-start side of the trailing group,
// so every control already in the corner keeps its place.
function header({ title, titleDataKey = null, leading = [], trailing = [], strings, actions }) {
  const help = commandButton({ id: 'app.help', label: strings.help, glyphMeaning: 'app.help', iconOnly: true, onActivate: actions.openHelp });
  return element('header', { class: 'app-header uk-page-header' }, [
    ...leading,
    element('h1', { class: 'app-title uk-title', id: 'page-title', 'data-key': titleDataKey, text: title }),
    element('div', { class: 'header-end uk-page-commands' }, [help, ...trailing]),
  ]);
}

function settingsButton(strings, actions) {
  return commandButton({ id: 'app.settings', label: strings.settings, glyphMeaning: 'app.settings', iconOnly: true, onActivate: actions.openSettings });
}

function entry({ route, glyphMeaning, title, hint, surfaceId }) {
  const hintId = `${surfaceId}-hint`;
  return element('li', {}, [
    element('a', { class: 'entry', href: route, 'data-surface': surfaceId, 'aria-describedby': hintId }, [
      glyph(glyphMeaning),
      element('span', { class: 'entry-text' }, [
        element('span', { class: 'entry-title', text: title }),
        element('span', { class: 'entry-hint', id: hintId, text: hint }),
      ]),
      element('span', { class: 'entry-chevron' }, [glyph('nav.go-to')]),
    ]),
  ]);
}

function startView(state, strings, settingsStrings, actions) {
  const children = [];
  if (state.welcomeOpen) {
    children.push(welcomeCard({
      preferences: state.preferences,
      languageNames: state.languageNames,
      capabilities: state.capabilities,
      strings,
      settingsStrings,
      actions,
    }));
  }
  children.push(
    element('h2', { class: 'page-heading', id: 'start-title', text: strings.startTitle }),
    element('ul', { class: 'entries' }, [
      entry({ route: '#/local', glyphMeaning: 'content.folder', title: strings.localFiles, hint: strings.localFilesHint, surfaceId: 'local' }),
      entry({ route: '#/exchange', glyphMeaning: 'source.exchange-server', title: strings.exchangeAccount, hint: strings.exchangeAccountHint, surfaceId: 'exchange' }),
      entry({ route: '#/broadcasts', glyphMeaning: 'source.exchange-server', title: strings.broadcastsTitle, hint: strings.broadcastsHint, surfaceId: 'broadcasts' }),
      entry({ route: '#/notes', glyphMeaning: 'action.choose-file', title: strings.notesTitle, hint: strings.notesTitleHint, surfaceId: 'notes' }),
      entry({ route: '#/capture', glyphMeaning: 'action.choose-file', title: strings.captureTitle, hint: strings.captureTitleHint, surfaceId: 'capture' }),
      entry({ route: '#/ocr', glyphMeaning: 'feature.camera-ocr', title: strings.ocrTitle, hint: strings.ocrHint, surfaceId: 'ocr' }),
      entry({ route: '#/streams', glyphMeaning: 'source.exchange-server', title: strings.streamsTitle, hint: strings.streamsTitleHint, surfaceId: 'streams' }),
      entry({ route: '#/tools', glyphMeaning: 'app.shortcuts', title: strings.toolsTitle, hint: strings.toolsTitleHint, surfaceId: 'tools' }),
      entry({ route: '#/cloud', glyphMeaning: 'source.cloud', title: strings.cloudTitle, hint: strings.cloudTitleHint, surfaceId: 'cloud' }),
    ]),
    buildStartQuickLaunch({
      quickLaunch: state.quickLaunch,
      strings,
      toolsStrings: getToolsStrings(state.preferences?.language),
      onClearRecent: actions?.clearQuickLaunch,
    }),
  );
  return [
    header({ title: strings.appName, trailing: [settingsButton(strings, actions)], strings, actions }),
    element('main', { class: 'app-main', id: 'main', 'aria-labelledby': 'start-title' }, children),
  ];
}

// The exchange account screen is where an account on the server is added, signed in to and
// managed, and the administration screen manages the server itself, so the server's mark stands
// beside both titles (EXCHANGE-MARK rule 8a). The administration entry sits on the exchange screen,
// not on the start screen: the operator's stream belongs to no account (REMOTE-ADMIN).
function workView(surface, scale, strings, actions) {
  const onServer = surface.id === 'exchange' || surface.id === 'admin' || surface.id === 'broadcasts';
  const backAction = surface.id === 'admin'
    ? actions.goExchange
    : surface.id === 'external-control'
      ? actions.closeExternalControl
      : actions.goStart;
  const trailing = surface.id === 'external-control' ? [] : [settingsButton(strings, actions)];
  return [
    header({
      title: strings[surface.titleKey],
      // The window contract reads this window's title by the data-key `name` on the web (REMOTE-CONTROL
      // window contract, section 1 and section 3); no other work screen carries it.
      titleDataKey: surface.id === 'external-control' ? 'name' : null,
      leading: [
        commandButton({ id: 'nav.back', label: strings.back, glyphMeaning: 'nav.back', iconOnly: true, onActivate: backAction }),
        onServer ? exchangeMark({ size: 24, scale, label: strings.exchangeServer }) : null,
      ],
      trailing,
      strings,
      actions,
    }),
    element('main', { class: 'app-main work-area', id: 'main', 'data-surface': surface.id, 'aria-labelledby': 'page-title' }, surface.id === 'exchange' ? [
      element('ul', { class: 'entries' }, [
        entry({ route: '#/broadcasts', glyphMeaning: 'source.exchange-server', title: strings.broadcastsTitle, hint: strings.broadcastsHint, surfaceId: 'broadcasts' }),
        entry({ route: '#/admin', glyphMeaning: 'source.exchange-server', title: strings.serverAdministration, hint: strings.serverAdministrationHint, surfaceId: 'admin' }),
      ]),
    ] : []),
  ];
}

function generalPage(strings, settingsStrings, preferences, languageNames, sizeOptions, actions) {
  return [
    choiceGroup({
      id: 'theme',
      legend: strings.theme,
      hint: strings.themeHint,
      value: preferences.theme,
      options: [
        { value: 'system', label: strings.system },
        { value: 'light', label: strings.light },
        { value: 'dark', label: strings.dark },
      ],
      onChange: actions.setTheme,
    }),
    choiceGroup({
      id: 'language',
      legend: strings.language,
      value: preferences.language,
      options: Object.entries(languageNames).map(([code, name]) => ({ value: code, label: name, lang: code })),
      onChange: actions.setLanguage,
    }),
    choiceGroup({
      id: 'input-profile',
      legend: strings.inputProfile,
      hint: strings.inputProfileHint,
      value: preferences.inputProfile,
      options: [
        { value: 'touch', label: strings.touch },
        { value: 'pointer', label: strings.pointer },
      ],
      onChange: actions.setInputProfile,
    }),
    choiceGroup({
      id: 'size',
      legend: strings.interfaceSize,
      value: String(preferences.size),
      options: sizeOptions.map(({ value, key }) => ({ value: String(value), label: strings[key] })),
      onChange: (value) => actions.setSize(Number(value)),
    }),
    element('section', { class: 'settings-section', 'aria-labelledby': 'welcome-replay-heading' }, [
      element('h3', { id: 'welcome-replay-heading', class: 'block-heading', text: settingsStrings.welcomeReplay }),
      element('p', { class: 'explanation', text: settingsStrings.welcomeReplayHint }),
      element('div', { class: 'command-row' }, [
        commandButton({
          id: 'settings.replayWelcome',
          label: settingsStrings.welcomeReplay,
          glyphMeaning: 'app.tour',
          rank: 'secondary',
          onActivate: actions.replayWelcome,
        }),
      ]),
    ]),
    element('section', { class: 'settings-section', 'aria-labelledby': 'feedback-toggle-heading' }, [
      element('h3', { id: 'feedback-toggle-heading', class: 'block-heading', text: settingsStrings.feedbackBlockTitle }),
      booleanRow({
        id: 'pref-enable-feedback',
        label: settingsStrings.feedbackEnableLabel,
        explanation: settingsStrings.feedbackEnableHint,
        checked: preferences.enableFeedback === true,
        onChange: actions.setEnableFeedback,
      }),
    ]),
    element('a', { id: 'settings-language-packs', href: '#/ocr?packs', text: strings.ocrPacks }),
  ];
}

function aboutBlock(id, title, children) {
  return element('section', { class: 'about-block', 'aria-labelledby': id }, [
    element('h3', { class: 'block-heading', id, text: title }),
    ...children,
  ]);
}

// The status line is a live region that exists before the person acts, so its change is announced.
function diagnosticBlock(strings, settingsStrings, note, diagnostics, capabilities, actions) {
  return aboutBlock('about-diagnostic', strings.diagnosticReport, [
    element('p', { text: strings.diagnosticIntro }),
    element('div', { class: 'about-actions command-row' }, [
      commandButton({ id: 'about.diagnostic', label: strings.diagnosticSave, rank: 'secondary', onActivate: actions.saveDiagnosticReport }),
      commandButton({ id: 'about.diagnosticSend', label: strings.diagnosticSend, rank: 'secondary', onActivate: actions.openDiagnosticPreview }),
    ]),
    element('p', { class: 'diagnostic-status', id: 'about-diagnostic-status', role: 'status', text: note }),
    diagnosticReviewPanel({
      preview: diagnostics?.diagnosticPreview ?? null,
      statusText: diagnostics?.diagnosticPreviewStatus ?? '',
      capabilities,
      settingsStrings,
      actions,
    }),
  ]);
}

// The cached copy block says what this browser kept and why, and carries the person's go-ahead for a newer
// version. The button stays on the page when no update waits, marked unavailable and described by the status
// line that gives the reason; the status line is a live region that exists before anything changes in it.
function cachedCopyBlock(strings, cachedCopy, actions) {
  const update = commandButton({
    id: 'about.update',
    label: strings.updateNow,
    rank: 'secondary',
    onActivate: actions.applyUpdate,
  });
  setUpdateAvailability(update, cachedCopy.updateReady);
  return aboutBlock('about-cached-copy', strings.cachedCopy, [
    element('p', { text: strings.cachedCopyIntro }),
    element('p', { class: 'cached-copy-status', id: 'about-cached-copy-status', role: 'status', text: cachedCopy.text }),
    element('div', { class: 'about-actions' }, [update]),
  ]);
}

function setUpdateAvailability(button, ready) {
  button.classList.toggle('is-unavailable', !ready);
  if (ready) {
    button.removeAttribute('aria-disabled');
    button.removeAttribute('aria-describedby');
  } else {
    button.setAttribute('aria-disabled', 'true');
    button.setAttribute('aria-describedby', 'about-cached-copy-status');
  }
}

function resourceIndex(strings, language) {
  const site = language === 'en' ? productSite : `${productSite}${language}/`;
  const resources = [
    ['site', strings.officialSite, site],
    ['guide', strings.quickStartGuide, `${site}guide.html`],
    ['support', strings.supportContact, `${site}support.html`],
    ['privacy', strings.privacy, `${site}privacy.html`],
    ['license', strings.license, `${repository}/blob/main/LICENSE`],
    ['releases', strings.downloadUpdates, `${repository}/releases`],
    ['source', strings.sourceRepository, repository],
  ];
  return aboutBlock('about-resources', strings.aboutResources, [
    element('ul', { class: 'plain-list about-resources' }, resources.map(([id, text, href]) =>
      element('li', {}, [element('a', { class: 'uk-link', id: `resource-${id}`, text, href })]),
    )),
  ]);
}

function aboutPage(strings, settingsStrings, { appVersion, cachedCopy, diagnosticNote, language, diagnostics, capabilities }, actions) {
  return [
    element('p', { class: 'about-description', id: 'about-description' }, [
      element('strong', { text: strings.appName }),
      document.createTextNode(` - ${strings.aboutDescription}`),
    ]),
    aboutBlock('about-author', strings.author, [
      element('p', { class: 'about-author' }, [
        element('span', { class: 'about-author-name', text: authorName }),
        document.createTextNode(' - '),
        element('a', { class: 'uk-link ltr-token', id: 'about-author-site', dir: 'ltr', text: authorSite, href: authorSite }),
      ]),
    ]),
    aboutBlock('about-version', strings.appVersion, [
      element('p', {}, [
        appVersion ? element('bdi', { dir: 'ltr', text: appVersion }) : document.createTextNode(strings.appVersionUnpackaged),
      ]),
    ]),
    aboutBlock('about-license', strings.license, [element('p', { text: strings.licenseText })]),
    aboutBlock('about-privacy', strings.privacy, [element('p', { text: strings.privacyText })]),
    cachedCopyBlock(strings, cachedCopy, actions),
    diagnosticBlock(strings, settingsStrings, diagnosticNote, diagnostics, capabilities, actions),
    resourceIndex(strings, language),
    aboutBlock('about-related', strings.relatedProducts, [
      element('ul', { class: 'plain-list' }, [
        element('li', { text: strings.relatedAndroid }),
        element('li', { text: strings.relatedWindows }),
      ]),
    ]),
  ];
}

function settingsView(state, strings, settingsStrings, actions) {
  const {
    surface,
    destinations,
    preferences,
    languageNames,
    sizeOptions,
    drawerOpen,
    diagnosticNote = '',
    appVersion = null,
    cachedCopy = { text: '', updateReady: false },
    settingsSearchQuery = '',
    capabilities = null,
    inputBindings = null,
    inputUiState = {},
    gamepadState = { supported: false, gamepads: [] },
    keyboardLockState = { supported: false, inFullscreen: false, active: false },
    collapsedSettingsGroups = new Set(),
    backupUiState = {},
    recoveryInfo = null,
    storageSettings = null,
    storageRuntime = {},
    diagnostics = {},
  } = state;
  const railItems = [];
  for (const destination of destinations) {
    if (destination.id === 'settings.about') {
      railItems.push(element('li', {}, [
        element('button', {
          type: 'button',
          class: 'rail-item rail-action uk-nav-row',
          'data-command': 'settings.externalControl',
          onclick: actions.openExternalControl,
        }, [glyph('nav.go-to'), element('span', { class: 'uk-nav-caption', text: strings.externalControl })]),
      ]));
    }
    railItems.push(element('li', {}, [
      element('a', {
        class: 'rail-item uk-nav-row',
        href: destination.route,
        'data-surface': destination.id,
        'aria-current': destination.id === surface.id ? 'page' : null,
      }, [glyph(destination.glyph), element('span', { class: 'uk-nav-caption', text: strings[destination.titleKey] })]),
    ]));
  }
  const rail = element('nav', {
    class: `settings-rail uk-rail${drawerOpen ? ' is-open' : ''}`,
    id: 'settings-rail',
    'aria-label': strings.menu,
  }, [
    element('ul', { class: 'rail-list' }, railItems),
  ]);
  let page;
  if (surface.id === 'settings.about') {
    page = aboutPage(strings, settingsStrings, { appVersion, cachedCopy, diagnosticNote, language: preferences.language, diagnostics, capabilities }, actions);
  } else if (surface.id === 'settings.diagnostics') {
    page = diagnosticsSettingsPage({
      diagnostics,
      preferences,
      capabilities,
      settingsStrings,
      actions,
    });
  } else if (surface.id === 'settings.input') {
    page = inputSettingsPage({
      inputBindings: inputBindings ?? { keyboard: {}, gamepad: {}, remote: {} },
      inputUiState,
      gamepadState,
      keyboardLockState,
      collapsedGroups: collapsedSettingsGroups,
      settingsStrings,
      actions,
    });
  } else if (surface.id === 'settings.backup') {
    page = backupSettingsPage({
      capabilities,
      backupUiState,
      recoveryInfo,
      settingsStrings,
      actions,
    });
  } else if (surface.id === 'settings.storage') {
    page = storageSettingsPage({
      storageSettings: storageSettings ?? { thumbnailSizeTier: 'medium', thumbnailCacheBudgetMb: 0, decodeCacheBudgetMb: 0 },
      storageRuntime,
      capabilities,
      settingsStrings,
      actions,
    });
  } else {
    page = generalPage(strings, settingsStrings, preferences, languageNames, sizeOptions, actions);
  }
  return [
    header({
      title: strings.settings,
      leading: [
        commandButton({ id: 'nav.back', label: strings.back, glyphMeaning: 'nav.back', iconOnly: true, onActivate: actions.closeSettings }),
        commandButton({
          id: 'nav.menu',
          label: strings.menu,
          glyphMeaning: 'nav.menu',
          iconOnly: true,
          onActivate: actions.toggleDrawer,
          attributes: { class: 'drawer-toggle', 'aria-expanded': drawerOpen ? 'true' : 'false', 'aria-controls': 'settings-rail' },
        }),
      ],
      strings,
      actions,
    }),
    settingsSearchBar({ query: settingsSearchQuery, strings, settingsStrings, capabilities, actions }),
    element('div', { class: 'settings uk-shell' }, [
      rail,
      element('main', { class: 'settings-page uk-page', id: 'main', 'data-surface': surface.id, 'aria-labelledby': 'settings-page-title' }, [
        element('h2', { class: 'page-heading', id: 'settings-page-title', text: strings[surface.titleKey] }),
        ...page,
      ]),
    ]),
  ];
}

// The notice of a newer version sits under the header of every screen, so the person learns of it wherever
// they are; it changes nothing by itself, the button is the go-ahead. Absent while no update waits.
function updateNotice(strings, text, actions) {
  return element('div', { class: 'app-status uk-notice uk-notice-info', role: 'region', 'aria-label': strings.appStatusLabel }, [
    glyph('app.info'),
    element('p', { class: 'app-status-text uk-notice-text', text }),
    commandButton({ id: 'app.update', label: strings.updateNow, rank: 'primary', onActivate: actions.applyUpdate }),
  ]);
}

export function updateCachedCopy(root, cachedCopy, strings, actions) {
  const status = root.querySelector('#about-cached-copy-status');
  if (status) {
    status.textContent = cachedCopy.text;
    setUpdateAvailability(root.querySelector('[data-command="about.update"]'), cachedCopy.updateReady);
  }

  const notice = root.querySelector('.app-status');
  if (cachedCopy.updateReady) {
    if (notice) notice.querySelector('.app-status-text').textContent = cachedCopy.text;
    else root.firstElementChild.after(updateNotice(strings, cachedCopy.text, actions));
  } else if (notice) {
    if (notice.contains(root.ownerDocument.activeElement)) root.querySelector('[data-command="app.help"]')?.focus();
    notice.remove();
  }
}

function viewFor(state, strings, actions) {
  const settingsStrings = state.settingsStrings ?? getSettingsStrings(state.preferences?.language);
  if (state.surface.kind === 'settings') return settingsView(state, strings, settingsStrings, actions);
  if (state.surface.id === 'start') return startView(state, strings, settingsStrings, actions);
  return workView(state.surface, state.preferences.size, strings, actions);
}

export function buildFrame(state, strings, actions) {
  const frame = viewFor(state, strings, actions);
  const notice = state.cachedCopy?.updateReady ? updateNotice(strings, state.cachedCopy.text, actions) : null;
  return notice ? [frame[0], notice, ...frame.slice(1)] : frame;
}
