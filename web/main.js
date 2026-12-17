import { loadLastScreen, loadPreferences, resolveTheme, saveLastScreen, savePreferences, sizeValues } from './app/preferences.js';
import { getPlayerStrings } from './app/player-strings.js';
import { createLocalSecurity } from './app/local-security.js';
import { getSecureStrings } from './app/secure-strings.js';
import { getSettingsStrings } from './app/settings-strings.js';
import { getStrings } from './app/strings.js';
import { applyDocumentLocale, isLocaleReady, languageNamesForShipped, loadLocalePack } from './app/locale-runtime.js';
import { clipboardShortcutForFragment, entryRouteForFragment, settingsDestinations, streamTargetForFragment, surfaceById, surfaceForRoute, toolTargetForFragment } from './app/surfaces.js';
import { formatDate, formatSize } from './app/browse.js';
import { createLocalBrowser } from './app/local-browser.js';
import { createSorter } from './app/sorting.js';
import { createFileOps } from './app/file-ops.js';
import { createAppTrash } from './data/app-trash.js';
import { createUndoStore } from './data/undo-store.js';
import { createSlideshow } from './app/slideshow.js';
import { createWakeLock } from './data/wake-lock.js';
import { createBackdropStore } from './data/audio-backdrops.js';
import { destinationCopySlot, destinationSlot, destinationSlots, effectiveCommandChords, viewerCommand } from './app/viewer-keys.js';
import { checkChordPolicy, chordFromKeyEvent, CONFIGURABLE_ACTIONS, findConflict, keyboardLockSupport, loadInputBindings, requestKeyboardLock, resetInputBindings, saveInputBindings, SYSTEM_REMOTE_KEYS } from './app/input-bindings.js';
import { createGamepadRouter, isRemoteNavigationEvent, resolveRemoteKeyAction } from './app/gamepad-router.js';
import { getRecoveryInfo } from './app/settings-backup.js';
import { createSettingsActions } from './app/settings-actions.js';
import { createSettingsStandardSession } from './app/settings-standard.js';
import { loadStorageSettings, thumbnailTierRem } from './app/storage-settings.js';
import { collectBrowserCapabilities, isEligibleFreshProfile, loadWelcomeState, markWelcomeCompleted, markWelcomeSkipped } from './app/welcome.js';
import { readValue } from './data/local-store.js';
import { loadRecentFolders } from './data/local-history.js';
import { measureOwnedCaches, readOriginStorage } from './data/storage-caches.js';
import { createLocalView } from './ui/local-view.js';
import { buildFrame, updateCachedCopy } from './ui/shell.js';
import { resolveHelp } from './app/help.js';
import { helpText } from './app/help-text.js';
import { loadHelpMap } from './data/help-map-source.js';
import { buildReport } from './app/diagnostic-report.js';
import { createDiagnosticsSession } from './app/diagnostics-session.js';
import { browserDeviceName, buildStamp, clipboardShortcutSupport, fileHandlingSupport, readBrowserFacts, shareTargetSupport } from './data/browser-facts.js';
import { registerFileLaunchConsumer } from './data/launch-files.js';
import { parseIncomingShareLocation, consumeInboxShare } from './data/share-target.js';
import { canShareText, invokeWebShare, printCurrentDocument, saveFilesToDirectory, shareFile, shareText } from './data/web-share.js';
import { getSharingStrings } from './app/sharing-strings.js';
import { saveBytes } from './data/file-download.js';
import { log } from './data/log.js';
import { entryForNode, openHelpLayer } from './ui/help-layer.js';
import { createAdminSession } from './app/admin-session.js';
import { getAdminStrings } from './app/admin-strings.js';
import { adminSocketUrl } from './data/admin-stream.js';
import { createAdminView } from './ui/admin-view.js';
import { createAccountSession } from './app/account-session.js';
import { getAccountStrings } from './app/account-strings.js';
import { getQrStrings } from './app/qr-strings.js';
import { routeLaunchedFiles } from './app/launch-router.js';
import { getExternalControlStrings } from './app/external-control-strings.js';
import { accountSocketUrl } from './data/account-stream.js';
import { connectionStringFromFragment, originX } from './data/connection-string.js';
import { createAccountView } from './ui/account-view.js';
import { createBroadcastsView } from './ui/broadcasts-view.js';
import { createExternalControlView } from './ui/external-control-view.js';
import { createDirectorySession } from './app/directory.js';
import { createClipboardSession } from './app/clipboard-session.js';
import { createFolderSession } from './app/folder-session.js';
import { createRemoteControlSession } from './app/remote-control-session.js';
import { createScheduleSession } from './app/schedule-session.js';
import { getScheduleStrings } from './app/schedule-strings.js';
import { createTicketSession } from './app/ticket-session.js';
import { getTicketStrings } from './app/ticket-strings.js';
import { createBroadcastSession } from './app/broadcast-player.js';
import { createBroadcastProducer } from './app/broadcast-producer.js';
import { createBroadcastImport } from './app/broadcast-import.js';
import { createBroadcastCast } from './app/broadcast-cast.js';
import { createBroadcastPrepare } from './app/broadcast-prepare.js';
import { createBroadcastMedia } from './ui/broadcast-view.js';
import { clearClipboardFiles } from './data/clipboard-sink.js';
import { startAppCache } from './data/app-cache.js';
import { getEditorStrings } from './app/editor-strings.js';
import { getReaderStrings } from './app/reader-strings.js';
import { getCaptureStrings } from './app/capture-strings.js';
import { getOcrStrings } from './app/ocr-strings.js';
import { createOcrSession } from './app/ocr-session.js';
import { createOcrPackStore } from './data/ocr-packs.js';
import { createOcrView } from './ui/ocr-view.js';
import { createCaptureSession } from './app/capture-session.js';
import { createNotesSession } from './app/notes-session.js';
import { createOrdinalAllocator } from './data/capture-output.js';
import { createCaptureRecoveryStore } from './data/capture-recovery-store.js';
import { createEditorDraftStore } from './data/editor-draft-store.js';
import { createNotesStore } from './data/notes-store.js';
import { createCaptureView } from './ui/capture-view.js';
import { createNotesView } from './ui/notes-view.js';
import { getStreamsStrings } from './app/streams-strings.js';
import { createStreamsSession } from './app/streams-session.js';
import { createStreamsView } from './ui/streams-view.js';
import { clearRecentSurfaces, loadQuickLaunch, recordSurfaceVisit } from './app/quick-launch.js';
import { getToolsStrings } from './app/tools-strings.js';
import { createToolsView } from './ui/tools-view.js';
import { getCloudStrings } from './app/cloud-strings.js';
import { createCloudSession } from './app/cloud-session.js';
import { createCloudView } from './ui/cloud-view.js';
import { hasWriteAccess, pickDestination } from './data/local-move.js';
import { cachedCopyText, nextState, savingState, unpackagedState, updateReady } from './app/cached-copy.js';

// Composition root: owns the route, the preferences and the live system signals, and hands one
// state object to the shell for each frame.

const root = document.getElementById('app');
const html = document.documentElement;
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
const pointerOnly = matchMedia('(pointer: fine)').matches && !matchMedia('(any-pointer: coarse)').matches;
const sizeKeys = { 0.875: 'compact', 1: 'ordinary', 1.25: 'comfortable', 1.5: 'large', 2: 'veryLarge' };
const sizeOptions = sizeValues.map((value) => ({ value, key: sizeKeys[value] }));

const hadPreferencesOnBoot = readValue('preferences', null) !== null;
const hadLastScreenOnBoot = readValue('last-screen', null) !== null;
let preferences = loadPreferences(pointerOnly, navigator.languages ?? [navigator.language]);
let languageSwitchSeq = 0;
let storageSettings = loadStorageSettings();
let inputBindings = loadInputBindings();
let welcomeState = loadWelcomeState();
const browserCapabilities = collectBrowserCapabilities(window);
let welcomeOpen = isEligibleFreshProfile({
  hasPreferences: hadPreferencesOnBoot,
  hasLastScreen: hadLastScreenOnBoot,
  hash: location.hash,
  hasLaunchedFiles: false,
  welcomeState,
});
let settingsSearchQuery = '';
const collapsedSettingsGroups = new Set();
let inputUiState = {
  capturingKeyAction: null,
  capturingPad: null,
  capturingRemote: null,
  remoteTesting: false,
  remoteTestTimedOut: false,
  lastRemoteKey: null,
  statusMessage: '',
};
let keyboardLockActive = false;
let lockedBrowserKeys = new Set();
let backupUiState = {
  mode: 'merge',
  parsed: null,
  preview: null,
  fileName: '',
  confirmReset: false,
  statusMessage: '',
};
let storageRuntime = {
  origin: { supported: false, usage: null, quota: null, persisted: null },
  categories: [],
  confirmClearId: null,
  statusMessage: '',
  loaded: false,
};
let remoteTestTimer = null;
let surface = surfaceById('start');
let returnTo = '#/';
let externalControlReturnTo = '#/';
let lastSettingsRoute = settingsDestinations[0].route;
const settingsViewports = new Map();
let drawerOpen = false;
let localBrowser = null;
let localSecurity = null;
let localView = null;
let localSorter = null;
let localSlideshow = null;
let localFileOps = null;
let localPlayerWakeLock = null;
let localBackdropStore = null;
let helpLayer = null;
let adminSession = null;
let adminView = null;
let accountView = null;
let accountBroadcast = null;
let accountProducer = null;
let broadcastCast = null;
let broadcastsView = null;
let externalControlView = null;
let editorDraftStore = null;
let captureAllocator = null;
let captureRecoveryStore = null;
let captureSession = null;
let captureView = null;
let ocrSession = null;
let ocrView = null;
let notesSession = null;
let notesView = null;
let streamsSession = null;
let streamsView = null;
let toolsView = null;
let cloudSession = null;
let cloudView = null;
let recentFoldersCache = [];
const remoteCommandAnswers = new Map();
// The last result of the About diagnostic report: { kind: 'saved', name } or { kind: 'failed' }.
let diagnostic = null;
let diagnosticBusy = false;
let installPrompt = null;
let pendingClipboardShortcut = null;
let clipboardShortcutBusy = false;
let pendingIncomingShare = null;
const helpMap = loadHelpMap();
const pageServer = originX(location);
// The packaged build's stamp; the unpackaged tree has none and keeps no cached copy.
const build = buildStamp(document);
const announcer = document.getElementById('app-announce');
let cachedCopy = build ? savingState : unpackagedState;
let appCache = null;
let diagnosticsSession = null;
// The page is one device of the account of the server that serves it; its control stream lives while
// the page is open, on every screen (WEB-BINDING "Presence of a tab").
const accountSession = createAccountSession({
  host: pageServer,
  url: accountSocketUrl(location),
  productVersion: build ?? 'dev',
  deviceName: browserDeviceName(navigator),
  onChange: (state) => {
    // Signing out or losing the device ends what this device plays and browses.
    if ((state.phase === 'none' || state.phase === 'signed-out')) {
      if (accountBroadcast?.state.phase !== 'idle') accountBroadcast?.stop();
      // GX item 5: this device's broadcast ends with the sign-out, best effort and without waiting.
      accountProducer?.leave();
      broadcastCast?.reset();
      if (accountFolder && accountFolder.state.phase !== 'idle') accountWork(accountFolder.close());
      accountTicket?.reset();
      remoteCommandAnswers.clear();
    }
    accountView?.update();
    broadcastsView?.update();
    externalControlView?.update();
  },
});
// The account's devices and its clipboard on the server follow the same control stream.
let accountRemoteControl = null;
let accountSchedule = null;
let accountTicket = null;
const accountDirectory = createDirectorySession({
  control: accountSession.control,
  onChange: () => {
    accountRemoteControl?.directoryChanged();
    accountSchedule?.directoryChanged();
    accountTicket?.directoryChanged();
    accountBroadcast?.directoryChanged();
    accountView?.update();
    broadcastsView?.update();
    externalControlView?.update();
  },
});
const accountClipboard = createClipboardSession({ account: accountSession.control, directory: accountDirectory, onChange: () => accountView?.update() });
const accountSettingsStandard = createSettingsStandardSession({
  account: accountSession.control,
  directory: accountDirectory,
  pointerOnly,
  onChange: () => accountView?.update(),
  onApplied: () => {
    reloadSettingsFromStore();
    render({ updateRoot: true });
  },
});
// One folder of another device is open at a time (FMSWEB-0018), its tunnel under this session.
const accountFolder = createFolderSession({ account: accountSession.control, directory: accountDirectory, onChange: () => accountView?.update() });
accountRemoteControl = createRemoteControlSession({ account: accountSession.control, directory: accountDirectory, onChange: () => externalControlView?.update() });
accountSchedule = createScheduleSession({ account: accountSession.control, directory: accountDirectory, onChange: () => accountView?.update() });
accountTicket = createTicketSession({ account: accountSession.control, directory: accountDirectory, onChange: () => accountView?.update() });
// One broadcast of the account plays at a time, in one media element that outlives every rebuilt frame.
const broadcastMedia = createBroadcastMedia();
accountBroadcast = createBroadcastSession({
  media: broadcastMedia,
  directory: accountDirectory,
  account: accountSession.control,
  pageHost: location.host,
  origin: location.origin,
  onChange: () => {
    accountView?.update();
    broadcastsView?.update();
  },
});
function broadcastViewsChanged() {
  accountView?.update();
  broadcastsView?.update();
}
// This device as a broadcaster, the broadcasts it prepares before a start, the broadcasts brought in by a
// link, barcode or file, and casts between the account's devices.
accountProducer = createBroadcastProducer({ account: accountSession.control, directory: accountDirectory, pageHost: location.host, onChange: broadcastViewsChanged });
const broadcastPrepare = createBroadcastPrepare({ account: accountSession.control, pageHost: location.host, onChange: broadcastViewsChanged });
const broadcastImport = createBroadcastImport({ player: accountBroadcast, account: accountSession.control, pageHost: location.host, onChange: broadcastViewsChanged });
broadcastCast = createBroadcastCast({
  account: accountSession.control,
  directory: accountDirectory,
  player: accountBroadcast,
  producer: accountProducer,
  pageHost: location.host,
  onChange: broadcastViewsChanged,
});
accountSession.attach({
  online: async () => {
    await accountDirectory.online();
    await accountClipboard.online();
    accountSettingsStandard.online();
    accountRemoteControl.online();
    accountSchedule.online();
    accountTicket.online();
    await runPendingClipboardShortcut();
  },
  offline: () => {
    remoteCommandAnswers.clear();
    accountRemoteControl.offline();
    accountSchedule.offline();
    accountTicket.offline();
    accountDirectory.offline();
    accountClipboard.offline();
    accountSettingsStandard.offline();
    broadcastCast.offline();
  },
  message: (message) => {
    accountDirectory.message(message);
    accountRemoteControl.message(message);
    accountSchedule.message(message);
    accountProducer.message(message);
    broadcastCast.message(message);
  },
});

function applyRoot() {
  applyDocumentLocale(document, preferences.language);
  html.dataset.theme = resolveTheme(preferences.theme, darkQuery.matches);
  html.dataset.inputProfile = preferences.inputProfile;
  html.dataset.ukProfile = preferences.inputProfile === 'pointer' ? 'compact' : 'ordinary';
  html.style.setProperty('--ui-scale', String(preferences.size));
  html.style.setProperty('--uk-scale', String(preferences.size));
  html.style.setProperty('--thumb-size', thumbnailTierRem[storageSettings.thumbnailSizeTier] ?? '8rem');
}

function diagnosticNote(strings) {
  if (!diagnostic) return '';
  return diagnostic.kind === 'saved' ? strings.diagnosticSaved.replace('{name}', () => diagnostic.name) : strings.diagnosticFailed;
}

// The status line is a live region already on the page, so the result is written into it in place
// rather than by drawing a new frame, which would not be announced.
function showDiagnosticNote() {
  const node = root.querySelector('#about-diagnostic-status');
  if (node) node.textContent = diagnosticNote(getStrings(preferences.language));
}

// Starts only from the person's own activation of the command; builds the report in memory and hands
// it to the browser as a download. No request is made.
async function saveDiagnosticReport() {
  if (diagnosticBusy) return;
  diagnosticBusy = true;
  try {
    const report = buildReport({
      facts: await readBrowserFacts(),
      preferences,
      resolvedTheme: resolveTheme(preferences.theme, darkQuery.matches),
      log: log.recent(),
    });
    saveBytes(report.filename, report.bytes, 'application/zip');
    diagnostic = { kind: 'saved', name: report.filename };
    diagnosticsSession?.recordDiagnosticSaved();
  } catch (error) {
    log.warn(`diagnostic report was not saved (${error && error.name})`);
    diagnostic = { kind: 'failed' };
  } finally {
    diagnosticBusy = false;
  }
  showDiagnosticNote();
}

function cachedCopyView(strings) {
  return { text: cachedCopyText(cachedCopy, strings), updateReady: updateReady(cachedCopy) };
}

// A cache event can arrive while someone is editing a form on any surface.
function onCachedCopyEvent(event) {
  const before = cachedCopy;
  cachedCopy = nextState(cachedCopy, event);
  if (cachedCopy === before) return;
  const strings = getStrings(preferences.language);
  const view = cachedCopyView(strings);
  if (view.updateReady && (!updateReady(before) || before.version !== cachedCopy.version)) {
    announcer.textContent = view.text;
  }
  updateCachedCopy(root, view, strings, actions);
}

function focusKey(node) {
  if (!node || node === document.body) return null;
  if (node.id) return `#${node.id}`;
  if (node.dataset.command) return `[data-command="${node.dataset.command}"]`;
  if (node.dataset.surface && node.tagName === 'A') return `a[data-surface="${node.dataset.surface}"]`;
  return null;
}

function ensureLocalBrowser() {
  const locale = () => preferences.language;
  localSecurity ??= createLocalSecurity({ onChange: (part) => localView?.update(part), onPinUpdated: () => localBrowser?.refreshRecent() });
  localBrowser ??= createLocalBrowser({ locale, sourcePin: localSecurity.sourcePin, onChange: (part) => localView?.update(part) });
  if (!localFileOps) {
    localFileOps = createFileOps({
      browser: localBrowser,
      trash: createAppTrash(),
      undoStore: createUndoStore(),
      onChange: (part) => localView?.update(part),
    });
    localFileOps.init();
  }
  localSorter ??= createSorter({ browser: localBrowser, fileOps: localFileOps, onChange: (part) => localView?.update(part) });
  localSlideshow ??= createSlideshow({ browser: localBrowser, wakeLock: createWakeLock(), onChange: (part) => localView?.update(part) });
  localPlayerWakeLock ??= createWakeLock();
  localBackdropStore ??= createBackdropStore();
  return locale;
}

function ensureEditorDeps() {
  editorDraftStore ??= createEditorDraftStore();
  captureAllocator ??= createOrdinalAllocator();
  return { draftStore: editorDraftStore, allocator: captureAllocator };
}

// The local surface keeps its browser (the open folder, the position) across frames and
// languages; only its view is rebuilt with the frame.
function mountLocal(strings) {
  localView?.dispose();
  localView = null;
  if (surface.id !== 'local') {
    localSlideshow?.stop();
    localSecurity?.onRouteLeave(localBrowser);
    return;
  }
  const locale = ensureLocalBrowser();
  const { draftStore, allocator } = ensureEditorDeps();
  localView = createLocalView({
    browser: localBrowser,
    sorter: localSorter,
    slideshow: localSlideshow,
    fileOps: localFileOps,
    wakeLock: localPlayerWakeLock,
    backdropStore: localBackdropStore,
    strings: { ...strings, ...getPlayerStrings(preferences.language) },
    editorStrings: getEditorStrings(preferences.language),
    readerStrings: getReaderStrings(preferences.language),
    getDecodeCacheBudgetMb: () => storageSettings.decodeCacheBudgetMb,
    captureStrings: getCaptureStrings(preferences.language),
    ocrSession: ensureOcrSession(),
    ocrStrings: getOcrStrings(preferences.language),
    localSecurity,
    secureStrings: getSecureStrings(preferences.language),
    draftStore,
    allocator,
    onOpenNotes: () => { location.hash = '#/notes'; },
    onOpenCapture: () => { location.hash = '#/capture'; },
    locale,
    format: { size: formatSize, date: formatDate },
    viewerCommand: (event, options) => viewerCommand(event, { ...options, customBindings: inputBindings }),
    destinationSlot,
    destinationCopySlot,
    slots: destinationSlots,
    chords: effectiveCommandChords(inputBindings),
    copyText,
    shareFile,
    fileHandlingInfo: () => fileHandlingSupport(window),
    sharingStrings: getSharingStrings(preferences.language),
    shareTargetInfo: () => shareTargetSupport(window),
    onShareSystem: (payload) => invokeWebShare(payload, window),
    onPrint: () => printCurrentDocument(window),
    onSaveIncomingToFolder: saveFilesToDirectory,
    pendingIncomingShare,
    onConsumePendingIncoming: () => { pendingIncomingShare = null; },
  });
  root.querySelector('#main').append(localView.root);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (error) {
    log.info(`clipboard write refused (${error && error.name})`);
    return false;
  }
}

// The administration session lives while its surface is shown; leaving the surface or hiding the
// page closes the stream and drops the token (REMOTE-ADMIN "What the client keeps").
function leaveAdmin() {
  adminSession?.signOut();
  adminSession = null;
  adminView = null;
}

function mountAdmin(strings) {
  adminView = null;
  if (surface.id !== 'admin') {
    leaveAdmin();
    return;
  }
  adminSession ??= createAdminSession({ url: adminSocketUrl(location), onChange: () => adminView?.update() });
  adminView = createAdminView({
    session: adminSession,
    strings: { ...strings, ...getAdminStrings(preferences.language) },
    host: location.host,
    language: preferences.language,
    format: { size: formatSize, date: formatDate },
    copyText,
  });
  root.querySelector('#main').append(adminView.root);
}

function accountWork(promise) {
  Promise.resolve(promise).catch((error) => log.error(`account session failed (${error && error.name})`));
}

// The account block opens the exchange screen, above the administration entry. A broadcast plays only while
// that screen or the broadcasts screen is shown.
function mountAccount(strings) {
  accountView?.dispose?.();
  accountView = null;
  if (surface.id !== 'exchange') {
    if (surface.id !== 'broadcasts' && accountBroadcast.state.phase !== 'idle') accountBroadcast.stop();
    return;
  }
  accountBroadcast.setVisible(document.visibilityState === 'visible');
  accountView = createAccountView({
    session: accountSession,
    directory: accountDirectory,
    clipboard: accountClipboard,
    settingsStandard: accountSettingsStandard,
    schedule: accountSchedule,
    scheduleStrings: getScheduleStrings(preferences.language),
    ticket: accountTicket,
    ticketStrings: getTicketStrings(preferences.language),
    folder: accountFolder,
    broadcast: accountBroadcast,
    broadcastMedia,
    strings: { ...strings, ...getAccountStrings(preferences.language), ...getQrStrings(preferences.language) },
    host: pageServer,
    language: preferences.language,
    copyText,
    shareText,
    canShare: canShareText(),
    shortcutInfo: () => ({ ...clipboardShortcutSupport(window), canInstall: Boolean(installPrompt) }),
    fileHandlingInfo: () => fileHandlingSupport(window),
    installApp: async () => {
      if (!installPrompt) return;
      const prompt = installPrompt;
      installPrompt = null;
      await prompt.prompt();
      await prompt.userChoice;
      accountView?.update();
    },
  });
  root.querySelector('#main').prepend(accountView.root);
}

// "My broadcasts" (FMSWEB-0035): aggregated device broadcasts from the connected exchange account, with
// explicit on-demand refresh and player handover.
function mountBroadcasts(strings) {
  broadcastsView?.dispose?.();
  broadcastsView = null;
  if (surface.id !== 'broadcasts') return;
  accountBroadcast.setVisible(document.visibilityState === 'visible');
  broadcastsView = createBroadcastsView({
    account: accountSession,
    directory: accountDirectory,
    broadcast: accountBroadcast,
    broadcastMedia,
    strings: { ...strings, ...getAccountStrings(preferences.language), ...getQrStrings(preferences.language) },
    language: preferences.language,
    producer: accountProducer,
    prepared: broadcastPrepare,
    imports: broadcastImport,
    cast: broadcastCast,
    fileHandlingInfo: () => fileHandlingSupport(window),
    onNavigateExchange: () => actions.goExchange(),
  });
  root.querySelector('#main').append(broadcastsView.root);
}

function mountExternalControl(strings) {
  externalControlView?.dispose?.();
  externalControlView = null;
  if (surface.id !== 'external-control') return;
  externalControlView = createExternalControlView({
    account: accountSession,
    session: accountRemoteControl,
    answers: remoteCommandAnswers,
    strings: { ...strings, ...getAccountStrings(preferences.language), ...getExternalControlStrings(preferences.language) },
    host: pageServer,
    language: preferences.language,
  });
  root.querySelector('#main').append(externalControlView.root);
}

function mountNotes(strings) {
  notesView?.dispose();
  notesView = null;
  if (surface.id !== 'notes') return;
  const { draftStore, allocator } = ensureEditorDeps();
  if (!notesSession) {
    notesSession = createNotesSession({ store: createNotesStore(), allocator, onChange: () => notesView?.update() });
    notesSession.init().catch((error) => log.warn(`notes init failed (${error && error.name})`));
  }
  notesView = createNotesView({
    session: notesSession,
    strings,
    editorStrings: getEditorStrings(preferences.language),
    locale: () => preferences.language,
    format: { size: formatSize, date: formatDate },
    draftStore,
    allocator,
    shareFile,
    shareText,
  });
  root.querySelector('#main').append(notesView.root);
}

function mountCapture(strings) {
  captureView?.dispose();
  captureView = null;
  if (surface.id !== 'capture') {
    captureSession?.stopCamera();
    return;
  }
  const { draftStore, allocator } = ensureEditorDeps();
  captureRecoveryStore ??= createCaptureRecoveryStore();
  if (!captureSession) {
    captureSession = createCaptureSession({ recoveryStore: captureRecoveryStore, allocator, onChange: () => captureView?.update() });
    captureSession.init().catch((error) => log.warn(`capture init failed (${error && error.name})`));
  }
  captureView = createCaptureView({
    session: captureSession,
    strings,
    captureStrings: getCaptureStrings(preferences.language),
    editorStrings: getEditorStrings(preferences.language),
    allocator,
    draftStore,
    onOpenInViewer: (file) => {
      ensureLocalBrowser();
      localBrowser.openFileList([file], file.name);
      location.hash = '#/local';
    },
    onSendFile: () => {
      location.hash = '#/exchange';
    },
    onShareFile: shareFile,
    onTranslateCapture: (file) => {
      ensureOcrSession().open(file);
      location.hash = '#/ocr';
    },
    translateUnavailable: ensureOcrSession().available ? '' : strings.ocrUnavailable,
  });
  root.querySelector('#main').append(captureView.root);
}

function ensureOcrSession() {
  if (!ocrSession) {
    const { allocator } = ensureEditorDeps();
    captureRecoveryStore ??= createCaptureRecoveryStore();
    ocrSession = createOcrSession({ store: createOcrPackStore(), recoveryStore: captureRecoveryStore, allocator, language: preferences.language });
  }
  return ocrSession;
}

function mountOcr(strings) {
  ocrView?.dispose();
  ocrView = null;
  if (surface.id !== 'ocr') {
    ocrSession?.cancel();
    return;
  }
  ocrView = createOcrView({ session: ensureOcrSession(), strings, focusPacks: location.hash === '#/ocr?packs' });
  root.querySelector('#main').append(ocrView.root);
}

function mountStreams() {
  streamsView?.dispose();
  streamsView = null;
  if (surface.id !== 'streams') {
    streamsSession?.stopPlayback();
    return;
  }
  if (!streamsSession) {
    streamsSession = createStreamsSession({
      getGlobalLanguage: () => preferences.language,
      productVersion: build ?? 'dev',
      copyText,
      onChange: () => streamsView?.update(),
    });
    streamsSession.init().catch((error) => log.warn(`streams init failed (${error && error.name})`));
  }
  const targetChannel = streamTargetForFragment(location.hash);
  if (targetChannel) streamsSession.focusChannel(targetChannel);
  streamsView = createStreamsView({
    session: streamsSession,
    getStrings: () => getStreamsStrings(preferences.language),
    formatSize,
    sharingStrings: getSharingStrings(preferences.language),
    onShareSystem: (payload) => invokeWebShare(payload, window),
    copyText,
  });
  root.querySelector('#main').append(streamsView.root);
}

function mountTools(strings) {
  toolsView?.dispose();
  toolsView = null;
  if (surface.id !== 'tools') return;
  const { draftStore, allocator } = ensureEditorDeps();
  localPlayerWakeLock ??= createWakeLock();
  toolsView = createToolsView({
    initialTool: toolTargetForFragment(location.hash) || 'shortcuts',
    strings,
    toolsStrings: getToolsStrings(preferences.language),
    captureStrings: getCaptureStrings(preferences.language),
    locale: preferences.language,
    wakeLock: localPlayerWakeLock,
    allocator,
    draftStore,
    copyText,
    shareText,
    shortcutSupport: clipboardShortcutSupport(window),
    recentFolders: recentFoldersCache,
  });
  root.querySelector('#main').append(toolsView.root);
}

function mountCloud(strings) {
  cloudView?.dispose();
  cloudView = null;
  if (surface.id !== 'cloud') return;
  if (!cloudSession) {
    cloudSession = createCloudSession({
      saveBytesFn: saveBytes,
      pickLocalDestination: pickDestination,
      hasLocalWriteAccess: hasWriteAccess,
      onOpenFile: (file, label) => {
        ensureLocalBrowser();
        localBrowser.openFileList([file], label || file.name);
        location.hash = '#/local';
      },
      onChange: () => cloudView?.update(),
      getLocale: () => preferences.language,
    });
    cloudSession.init().catch((error) => log.warn(`cloud host config check failed (${error && error.name})`));
  }
  cloudView = createCloudView({
    session: cloudSession,
    getStrings: () => getStrings(preferences.language),
    getCloudStrings: () => getCloudStrings(preferences.language),
    getLanguage: () => preferences.language,
    format: { size: formatSize, date: formatDate },
    hasLocalWriteAccess: hasWriteAccess(),
  });
  root.querySelector('#main').append(cloudView.root);
}

function settingsAnchor(block) {
  return block.id || block.dataset.choice || block.getAttribute('aria-labelledby');
}

function rememberSettingsViewport() {
  const page = root.querySelector('.settings-page');
  if (!page) return;
  const top = window.scrollY;
  const anchor = top > 0
    ? [...page.children].find((block) => settingsAnchor(block) && block.getBoundingClientRect().bottom > 0)
    : null;
  settingsViewports.set(page.dataset.surface, {
    top,
    anchorId: anchor ? settingsAnchor(anchor) : null,
    offset: anchor ? anchor.getBoundingClientRect().top : 0,
  });
}

function restoreSettingsViewport() {
  const page = root.querySelector('.settings-page');
  if (!page) return null;
  const saved = settingsViewports.get(page.dataset.surface);
  const anchor = saved?.anchorId
    ? [...page.children].find((block) => settingsAnchor(block) === saved.anchorId)
    : null;
  const top = anchor ? window.scrollY + anchor.getBoundingClientRect().top - saved.offset : saved?.top ?? 0;
  window.scrollTo(0, Math.max(0, top));
  return anchor || null;
}

function fillTemplate(text, values) {
  return String(text ?? '').replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));
}

function getKeyboardLockState() {
  const support = keyboardLockSupport(navigator, document);
  if (!support.inFullscreen) keyboardLockActive = false;
  return {
    supported: support.supported,
    inFullscreen: support.inFullscreen,
    active: keyboardLockActive && support.inFullscreen,
  };
}

function activeCacheOps() {
  const ops = new Set();
  if (localBrowser?.state?.loading) ops.add('thumbnails');
  return ops;
}

async function refreshStorageStats({ updateDomOnly = false } = {}) {
  const appTrash = createAppTrash();
  const [origin, categories] = await Promise.all([
    readOriginStorage(),
    measureOwnedCaches({ trash: appTrash, activeOps: activeCacheOps() }),
  ]);
  storageRuntime = { ...storageRuntime, origin, categories, loaded: true };
  if (surface.id !== 'settings.storage') return;
  if (updateDomOnly && storageRuntime.categories.length > 0 && root.querySelector('.storage-cat-list')?.children.length === categories.length) {
    const ss = getSettingsStrings(preferences.language);
    const originNode = root.querySelector('#storage-origin-summary');
    if (originNode) {
      originNode.textContent = origin.supported && origin.usage !== null && origin.quota !== null
        ? fillTemplate(ss.storageOriginSummary, { usage: `${Math.round(origin.usage / 1024)} KB`, quota: `${Math.round(origin.quota / (1024 * 1024))} MB` })
        : ss.storageOriginUnavailable;
    }
    return;
  }
  render();
}

function render({ moveFocus = false, updateRoot = false } = {}) {
  rememberSettingsViewport();
  applyRoot();
  const strings = { ...getStrings(preferences.language), ...getOcrStrings(preferences.language) };
  const settingsStrings = getSettingsStrings(preferences.language);
  const key = moveFocus ? null : focusKey(document.activeElement);
  const frame = buildFrame({
    surface,
    destinations: settingsDestinations,
    preferences,
    languageNames: languageNamesForShipped(),
    sizeOptions,
    drawerOpen,
    diagnosticNote: diagnosticNote(strings),
    appVersion: build,
    cachedCopy: cachedCopyView(strings),
    welcomeOpen,
    settingsStrings,
    settingsSearchQuery,
    capabilities: browserCapabilities,
    inputBindings,
    inputUiState,
    gamepadState: gamepadRouter?.state ?? { supported: browserCapabilities.gamepad, gamepads: [] },
    keyboardLockState: getKeyboardLockState(),
    collapsedSettingsGroups,
    backupUiState,
    recoveryInfo: getRecoveryInfo(),
    storageSettings,
    storageRuntime,
    quickLaunch: loadQuickLaunch(),
    diagnostics: diagnosticsSession ? diagnosticsSession.getViewState() : {},
  }, strings, actions);
  root.replaceChildren(...frame);
  mountLocal(strings);
  mountAdmin(strings);
  mountAccount(strings);
  mountBroadcasts(strings);
  mountExternalControl(strings);
  mountNotes(strings);
  mountCapture(strings);
  mountOcr(strings);
  mountStreams();
  mountTools(strings);
  mountCloud(strings);
  document.title = surface.id === 'start' ? strings.appName : `${strings[surface.titleKey]} - ${strings.appName}`;
  const anchor = restoreSettingsViewport();
  // Drawer navigation focuses the restored reading position when the title is above the viewport.
  const target = (key && root.querySelector(key)) || (moveFocus && anchor ? anchor : null)
    || (moveFocus || key ? root.querySelector('#page-title') : null);
  if (target) {
    if (target.id === 'page-title' || target === anchor) target.setAttribute('tabindex', '-1');
    target.focus({ preventScroll: !moveFocus || surface.kind === 'settings' });
  }
}

// The one way into help for the F1 key and the help button (CONTEXT-HELP rules 1 to 3): the
// element that has the focus picks the entry, the resolver picks the target. Asking again closes it.
async function toggleHelp(node) {
  if (helpLayer) {
    helpLayer.close();
    return;
  }
  const asked = surface;
  const entry = node ? entryForNode(root, node) : null;
  const target = resolveHelp(await helpMap, asked.id, entry?.id ?? null);
  if (!target || asked !== surface || helpLayer) return;
  if (target.form !== 'layer' && target.form !== 'both') {
    log.error(`help map names form ${target.form} for ${target.surfaceId}, which this page does not draw`);
    return;
  }
  const strings = getStrings(preferences.language);
  const language = preferences.language;
  helpLayer = openHelpLayer({
    scope: root,
    title: surface.id === 'start' ? strings.startTitle : strings[surface.titleKey],
    strings,
    text: (id) => helpText(language, id),
    focusEntry: target.element,
    origin: node,
    returnFocus: () => root.querySelector('[data-command="app.help"]'),
    onClose() {
      helpLayer = null;
    },
  });
}

function loadLanguageAndRender(language) {
  const seq = ++languageSwitchSeq;
  if (isLocaleReady(language)) {
    render({ updateRoot: true });
    return;
  }
  loadLocalePack(language).then(() => {
    if (seq !== languageSwitchSeq) return;
    render({ updateRoot: true });
  });
}

function updatePreferences(change) {
  preferences = { ...preferences, ...change };
  savePreferences(preferences);
  render({ updateRoot: true });
}

function reloadSettingsFromStore() {
  preferences = loadPreferences(pointerOnly, navigator.languages ?? [navigator.language]);
  storageSettings = loadStorageSettings();
  inputBindings = loadInputBindings();
  if (!isLocaleReady(preferences.language)) loadLanguageAndRender(preferences.language);
}

function isEditableNode(node) {
  if (!node || !(node instanceof HTMLElement)) return false;
  return node.isContentEditable || node.tagName === 'INPUT' || node.tagName === 'TEXTAREA' || node.tagName === 'SELECT';
}

function moveFocusByStep(delta) {
  const nodes = [...root.querySelectorAll('a[href], button:not([hidden]), input:not([hidden]), select:not([hidden]), [tabindex]:not([tabindex="-1"])')]
    .filter((node) => !node.closest('[hidden]') && node.getClientRects().length > 0);
  if (nodes.length === 0) return;
  const idx = nodes.indexOf(document.activeElement);
  const next = idx < 0 ? 0 : (idx + delta + nodes.length) % nodes.length;
  nodes[next]?.focus();
}

function dispatchNavigationAction({ source, action, direction }) {
  html.dataset.inputFocus = source;
  if (action === 'move') {
    moveFocusByStep(direction === 'up' || direction === 'left' ? -1 : 1);
    return;
  }
  if (action === 'confirm') {
    const active = document.activeElement;
    if (active && active instanceof HTMLElement) active.click();
    return;
  }
  if (action === 'cancel') {
    if (drawerOpen) {
      drawerOpen = false;
      render();
    } else if (surface.id === 'notes' && notesView?.handleEscape?.()) {
      return;
    } else if (surface.kind === 'settings') {
      actions.closeSettings();
    } else if (surface.id === 'local') {
      root.querySelector('[data-command="viewer.back"]')?.click();
    }
    return;
  }
  if (action === 'search' && surface.kind === 'settings') {
    const searchInput = root.querySelector('#settings-search-input');
    searchInput?.focus();
    searchInput?.select?.();
    return;
  }
  if (surface.id === 'local') {
    const cmdMap = {
      next: 'viewer.next',
      previous: 'viewer.previous',
      playPause: 'player.playPause',
      seekBack: 'player.seekBack10',
      seekForward: 'player.seekForward10',
    };
    const cmd = cmdMap[action];
    if (cmd) root.querySelector(`[data-command="${cmd}"]`)?.click();
  }
}

const gamepadRouter = createGamepadRouter({
  getBindings: () => inputBindings,
  getContext: () => (surface.id === 'local' && root.querySelector('.player-pane') ? 'player' : 'browse'),
  onStateChange: () => {
    if (surface.id === 'settings.input') render();
  },
  onAction: (evt) => dispatchNavigationAction(evt),
});

const actions = {
  openSettings() {
    location.hash = lastSettingsRoute;
  },
  closeSettings() {
    location.hash = returnTo;
  },
  goStart() {
    location.hash = '#/';
  },
  goExchange() {
    location.hash = '#/exchange';
  },
  goBroadcasts() {
    location.hash = '#/broadcasts';
  },
  openExternalControl() {
    location.hash = '#/external-control';
  },
  closeExternalControl() {
    location.hash = externalControlReturnTo || '#/';
  },
  openHelp(event) {
    toggleHelp(event.currentTarget);
  },
  toggleDrawer() {
    drawerOpen = !drawerOpen;
    render();
    if (drawerOpen) root.querySelector('.rail-item[aria-current="page"]')?.focus();
  },
  setTheme(theme) {
    updatePreferences({ theme });
  },
  setLanguage(language) {
    preferences = { ...preferences, language };
    savePreferences(preferences);
    loadLanguageAndRender(language);
  },
  setInputProfile(inputProfile) {
    updatePreferences({ inputProfile });
  },
  setSize(size) {
    updatePreferences({ size });
  },
  setEnableFeedback(enableFeedback) {
    updatePreferences({ enableFeedback: Boolean(enableFeedback) });
  },
  setSettingsSearchQuery(next) {
    settingsSearchQuery = String(next ?? '');
  },
  revealSetting(item) {
    if (!item) return;
    if (item.groupId) collapsedSettingsGroups.delete(item.groupId);
    if (surface.id !== item.surfaceId) {
      const targetSurface = surfaceById(item.surfaceId);
      if (targetSurface) {
        surface = targetSurface;
        lastSettingsRoute = targetSurface.route;
        history.replaceState(null, '', targetSurface.route);
      }
    }
    drawerOpen = false;
    render();
    const target = item.focusSelector ? root.querySelector(item.focusSelector) : null;
    if (target) {
      const row = target.closest('.unavailable') ?? target.closest('.binding-row') ?? target.closest('.storage-cat-row') ?? target;
      row.classList.add('is-search-revealed');
      setTimeout(() => row.classList.remove('is-search-revealed'), 2400);
      target.focus();
      target.scrollIntoView?.({ block: 'nearest' });
    }
    if (surface.id === 'settings.storage') refreshStorageStats({ updateDomOnly: true });
  },
  setSettingsGroupExpanded(groupId, expanded) {
    if (expanded) collapsedSettingsGroups.delete(groupId);
    else collapsedSettingsGroups.add(groupId);
  },
  completeWelcome() {
    welcomeState = markWelcomeCompleted();
    welcomeOpen = false;
    render({ moveFocus: true });
  },
  skipWelcome() {
    welcomeState = markWelcomeSkipped();
    welcomeOpen = false;
    render({ moveFocus: true });
  },
  replayWelcome() {
    welcomeOpen = true;
    location.hash = '#/';
  },
  startKeyCapture(actionId) {
    inputUiState = { ...inputUiState, capturingKeyAction: actionId, capturingPad: null, capturingRemote: null, statusMessage: '' };
    render();
  },
  toggleKeyEnabled(actionId, enable) {
    const existing = inputBindings.keyboard[actionId];
    if (!existing) return;
    inputBindings = saveInputBindings({
      ...inputBindings,
      keyboard: { ...inputBindings.keyboard, [actionId]: { ...existing, enabled: Boolean(enable) } },
    });
    inputUiState = { ...inputUiState, capturingKeyAction: null, statusMessage: '' };
    render();
  },
  resetSingleKeyBinding(actionId) {
    const def = CONFIGURABLE_ACTIONS.find((a) => a.id === actionId);
    if (!def) return;
    const conflict = findConflict(actionId, def.defaultChord, inputBindings);
    if (conflict) {
      const ss = getSettingsStrings(preferences.language);
      const ownerName = ss[conflict.labelKey] ?? conflict.ownerId;
      inputUiState = { ...inputUiState, statusMessage: fillTemplate(ss.inputConflictError, { action: ownerName }) };
      render();
      return;
    }
    inputBindings = saveInputBindings({
      ...inputBindings,
      keyboard: { ...inputBindings.keyboard, [actionId]: { chord: def.defaultChord, enabled: true } },
    });
    inputUiState = { ...inputUiState, capturingKeyAction: null, statusMessage: '' };
    render();
  },
  resetAllInputBindings() {
    inputBindings = resetInputBindings();
    inputUiState = { ...inputUiState, capturingKeyAction: null, capturingPad: null, capturingRemote: null, statusMessage: '' };
    render();
  },
  async activateKeyboardLock() {
    const ss = getSettingsStrings(preferences.language);
    const res = await requestKeyboardLock(['KeyN', 'KeyT', 'KeyW']);
    if (res.ok) {
      keyboardLockActive = true;
      lockedBrowserKeys = new Set(['Ctrl+N', 'Ctrl+T', 'Ctrl+W', 'Ctrl+Shift+N', 'Ctrl+Shift+T']);
      inputUiState = { ...inputUiState, statusMessage: ss.inputKeyboardLockActive };
    } else if (res.reason === 'not-fullscreen') {
      inputUiState = { ...inputUiState, statusMessage: ss.inputKeyboardLockNeedFullscreen };
    } else {
      inputUiState = { ...inputUiState, statusMessage: ss.inputKeyboardLockUnsupported };
    }
    render();
  },
  startPadCapture(view, actionId) {
    const ss = getSettingsStrings(preferences.language);
    inputUiState = { ...inputUiState, capturingPad: { view, actionId }, capturingKeyAction: null, capturingRemote: null, statusMessage: '' };
    gamepadRouter.startCapture((evt) => {
      if (evt.reserved) {
        inputUiState = { ...inputUiState, capturingPad: null, statusMessage: ss.inputPadReservedGuide };
      } else {
        inputBindings = saveInputBindings({
          ...inputBindings,
          gamepad: {
            ...inputBindings.gamepad,
            [view]: { ...inputBindings.gamepad[view], [actionId]: evt.buttonIndex },
          },
        });
        inputUiState = { ...inputUiState, capturingPad: null, statusMessage: '' };
      }
      render();
    });
    render();
  },
  startRemoteCapture(view, actionId) {
    inputUiState = { ...inputUiState, capturingRemote: { view, actionId }, capturingKeyAction: null, capturingPad: null, remoteTesting: false, statusMessage: '' };
    render();
  },
  testRemoteDetection() {
    if (remoteTestTimer) clearTimeout(remoteTestTimer);
    inputUiState = { ...inputUiState, remoteTesting: true, remoteTestTimedOut: false, statusMessage: '' };
    remoteTestTimer = setTimeout(() => {
      if (!inputUiState.remoteTesting) return;
      inputUiState = { ...inputUiState, remoteTesting: false, remoteTestTimedOut: true };
      if (surface.id === 'settings.input') render();
    }, 5000);
    render();
  },
  ...createSettingsActions({
    pointerOnly,
    getLanguage: () => preferences.language,
    getBackupUiState: () => backupUiState,
    setBackupUiState: (next) => { backupUiState = next; },
    getStorageSettings: () => storageSettings,
    setStorageSettings: (next) => { storageSettings = next; },
    getStorageRuntime: () => storageRuntime,
    setStorageRuntime: (next) => { storageRuntime = next; },
    activeCacheOps,
    refreshStorageStats,
    reloadSettingsFromStore,
    render,
  }),
  clearQuickLaunch() {
    clearRecentSurfaces();
    render();
  },
  saveDiagnosticReport,
  // The person's go-ahead for a newer version: it takes over and this page reloads.
  applyUpdate() {
    appCache?.apply();
  },
};

async function runPendingClipboardShortcut() {
  if (!pendingClipboardShortcut || clipboardShortcutBusy || accountClipboard.state.availability !== 'ok') return;
  if (pendingClipboardShortcut === 'send' && !document.hasFocus()) return;
  const action = pendingClipboardShortcut;
  pendingClipboardShortcut = null;
  clipboardShortcutBusy = true;
  try {
    if (action === 'get') {
      await accountWork(accountClipboard.get());
      if (surface.id === 'exchange' && accountClipboard.state.received) {
        (root.querySelector('[data-command="clipboard.copy"]') ?? root.querySelector('[data-command="clipboard.save"]'))?.focus();
      }
    } else if (action === 'send') {
      await accountWork(accountClipboard.sendSystemClipboard());
      if (surface.id === 'exchange' && accountClipboard.state.pasteOpen) {
        root.querySelector('#clipboard-paste')?.focus();
      }
    }
  } finally {
    clipboardShortcutBusy = false;
  }
}

function route() {
  helpLayer?.close();
  // An entry link's fragment leaves the address bar at once (REMOTE-ADMIN `administration-link`); reading
  // it opens a surface and never connects.
  const entry = entryRouteForFragment(location.hash);
  if (entry) {
    history.replaceState(null, '', entry);
  }
  const clipboardShortcut = clipboardShortcutForFragment(location.hash);
  if (clipboardShortcut) {
    history.replaceState(null, '', surfaceById('exchange').route);
    pendingClipboardShortcut = clipboardShortcut;
  }
  const incomingShare = parseIncomingShareLocation(location);
  if (incomingShare) {
    history.replaceState(null, '', surfaceById('local').route);
    welcomeOpen = false;
    if (incomingShare.kind === 'inbox') {
      consumeInboxShare(incomingShare.id).then((payload) => {
        const resolved = payload ?? { rejected: [{ kind: 'payload', reason: 'malformed' }] };
        if (surface.id === 'local' && localView) localView.openIncomingShare(resolved);
        else pendingIncomingShare = resolved;
      });
    } else if (incomingShare.kind === 'error') {
      pendingIncomingShare = { rejected: [{ kind: 'payload', reason: incomingShare.reason }] };
    } else {
      pendingIncomingShare = incomingShare;
    }
  }
  // A link `https://<x>/#FMSEXCH1:..` carries a connection string, an invitation perhaps: it leaves the
  // address bar at once, fills the account form and never connects (WEB-BINDING page-served-by-the-server 4).
  const carried = connectionStringFromFragment(location.hash);
  if (carried) {
    history.replaceState(null, '', surfaceById('exchange').route);
    accountSession.readString(carried);
  }
  const next = surfaceForRoute(location.hash);
  if (!next) {
    history.replaceState(null, '', '#/');
    surface = surfaceById('start');
  } else {
    if (next.kind === 'settings' && surface.kind === 'work' && surface.id !== 'external-control') returnTo = surface.route;
    if (next.id === 'external-control' && surface.id !== 'external-control') externalControlReturnTo = surface.route;
    surface = next;
  }
  if (surface.kind === 'work') {
    saveLastScreen(surface.id);
    recordSurfaceVisit(surface.id);
  }
  else lastSettingsRoute = surface.route;
  if (surface.id !== 'settings.about') diagnostic = null;
  if (surface.id !== 'settings.input') {
    inputUiState = { ...inputUiState, capturingKeyAction: null, capturingPad: null, capturingRemote: null, remoteTesting: false };
    gamepadRouter.stopCapture();
  }
  diagnosticsSession?.onRoute(surface);
  // A destination picked in the drawer closes it, so focus moves to the new page's title.
  const pickedInDrawer = drawerOpen;
  drawerOpen = false;
  render({ moveFocus: surface.kind === 'work' || pickedInDrawer });
  if (surface.id === 'settings.storage') refreshStorageStats({ updateDomOnly: false });
  if (pendingClipboardShortcut) queueMicrotask(() => { accountWork(runPendingClipboardShortcut()); });
}

document.addEventListener('pointerdown', () => {
  delete html.dataset.inputFocus;
});

document.addEventListener('keydown', (event) => {
  // Bare F1 only, and only while this page has the focus: the browser's own help stays reachable
  // everywhere else (CONTEXT-HELP rule 1).
  if (event.key === 'F1' && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
    event.preventDefault();
    toggleHelp(document.activeElement);
    return;
  }
  if (surface.id === 'settings.input' && inputUiState.capturingKeyAction) {
    event.preventDefault();
    if (event.key === 'Escape') {
      inputUiState = { ...inputUiState, capturingKeyAction: null };
      render();
      return;
    }
    const parsed = chordFromKeyEvent(event);
    const ss = getSettingsStrings(preferences.language);
    if (!parsed) {
      inputUiState = { ...inputUiState, statusMessage: ss.inputUnrecognizedKey };
      render();
      return;
    }
    const policy = checkChordPolicy(parsed, { keyboardLockActive, lockedKeys: lockedBrowserKeys });
    if (!policy.allowed) {
      const msg = policy.reason === 'reserved-help'
        ? ss.inputReservedHelp
        : policy.reason === 'reserved-browser'
          ? ss.inputReservedBrowser
          : ss.inputReservedEditing;
      inputUiState = { ...inputUiState, capturingKeyAction: null, statusMessage: msg };
      render();
      return;
    }
    const actionId = inputUiState.capturingKeyAction;
    const conflict = findConflict(actionId, parsed, inputBindings);
    if (conflict) {
      const ownerName = ss[conflict.labelKey] ?? conflict.ownerId;
      inputUiState = { ...inputUiState, capturingKeyAction: null, statusMessage: fillTemplate(ss.inputConflictError, { action: ownerName }) };
      render();
      return;
    }
    inputBindings = saveInputBindings({
      ...inputBindings,
      keyboard: { ...inputBindings.keyboard, [actionId]: { chord: parsed.canonical, enabled: true } },
    });
    inputUiState = { ...inputUiState, capturingKeyAction: null, statusMessage: '' };
    render();
    return;
  }
  if (surface.id === 'settings.input' && (inputUiState.capturingRemote || inputUiState.remoteTesting)) {
    event.preventDefault();
    const ss = getSettingsStrings(preferences.language);
    if (event.key === 'Escape') {
      inputUiState = { ...inputUiState, capturingRemote: null, remoteTesting: false };
      render();
      return;
    }
    if (SYSTEM_REMOTE_KEYS.has(event.key)) {
      inputUiState = { ...inputUiState, capturingRemote: null, remoteTesting: false, statusMessage: ss.inputRemoteReserved };
      render();
      return;
    }
    if (inputUiState.remoteTesting) {
      if (remoteTestTimer) clearTimeout(remoteTestTimer);
      inputUiState = { ...inputUiState, remoteTesting: false, remoteTestTimedOut: false, lastRemoteKey: event.key };
      render();
      return;
    }
    const { view, actionId } = inputUiState.capturingRemote;
    inputBindings = saveInputBindings({
      ...inputBindings,
      remote: { ...inputBindings.remote, [view]: { ...inputBindings.remote[view], [actionId]: event.key } },
    });
    inputUiState = { ...inputUiState, capturingRemote: null, lastRemoteKey: event.key, statusMessage: '' };
    render();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.code === 'KeyF' && surface.kind === 'settings') {
    event.preventDefault();
    const searchInput = root.querySelector('#settings-search-input');
    searchInput?.focus();
    searchInput?.select?.();
    return;
  }
  if (surface.kind !== 'settings' && isRemoteNavigationEvent(event)) {
    const resolved = resolveRemoteKeyAction(event, {
      bindings: inputBindings,
      context: surface.id === 'local' && root.querySelector('.player-pane') ? 'player' : 'browse',
      isEditable: isEditableNode(event.target),
    });
    if (resolved && !resolved.reserved && resolved.action) {
      event.preventDefault();
      dispatchNavigationAction({ source: 'remote', action: resolved.action });
      return;
    }
  }
  if (event.key !== 'Escape' || event.defaultPrevented) return;
  if (drawerOpen) {
    drawerOpen = false;
    render();
    root.querySelector('[data-command="nav.menu"]')?.focus();
  } else if (surface.id === 'notes' && notesView?.handleEscape?.()) {
    event.preventDefault();
  } else if (surface.kind === 'settings') {
    actions.closeSettings();
  } else if (surface.id === 'external-control' && !externalControlView?.hasOpenDialog()) {
    actions.closeExternalControl();
  }
});

darkQuery.addEventListener('change', () => {
  if (preferences.theme === 'system') applyRoot();
});

window.addEventListener('hashchange', route);
window.addEventListener('focus', () => { accountWork(runPendingClipboardShortcut()); });
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  installPrompt = event;
  accountView?.update();
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  accountView?.update();
});

function hideAdmin() {
  if (!adminSession || adminSession.state.phase === 'signin') return;
  adminSession.signOut();
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') hideAdmin();
});
window.addEventListener('pagehide', hideAdmin);
window.addEventListener('pagehide', () => captureSession?.dispose());
window.addEventListener('pagehide', () => streamsSession?.dispose());
window.addEventListener('pagehide', () => toolsView?.onHiddenOrLeave());
window.addEventListener('pagehide', () => diagnosticsSession?.onPageHide());
window.addEventListener('pagehide', () => accountFolder.leave());
window.addEventListener('pagehide', () => accountProducer.leave());
window.addEventListener('pagehide', () => accountSession.leave());
window.addEventListener('pagehide', () => localSecurity?.onPageHide(localBrowser));
window.addEventListener('pageshow', (event) => {
  localSecurity?.onPageShow(event.persisted);
  if (event.persisted) accountWork(accountSession.resume());
});
document.addEventListener('visibilitychange', () => {
  diagnosticsSession?.onVisibilityChange(document.visibilityState === 'visible');
  if (document.visibilityState === 'hidden') toolsView?.onHiddenOrLeave();
  if (document.visibilityState === 'visible') accountWork(accountSession.resume());
  // A hidden tab keeps the sound playing; only the wait for a broadcast's start pauses its probes.
  accountBroadcast.setVisible(document.visibilityState === 'visible' && (surface.id === 'exchange' || surface.id === 'broadcasts'));
});

diagnosticsSession = createDiagnosticsSession({
  win: window,
  doc: document,
  nav: navigator,
  build,
  getPreferences: () => preferences,
  getResolvedTheme: () => resolveTheme(preferences.theme, darkQuery.matches),
  getSettingsStrings: () => getSettingsStrings(preferences.language),
  onRender: () => render(),
  onOpenGeneral: () => {
    location.hash = surfaceById('settings.general').route;
  },
});
Object.assign(actions, diagnosticsSession.actions);

applyRoot();
if (location.hash === '' || location.hash === '#' || location.hash === '#/') {
  const last = surfaceById(loadLastScreen());
  history.replaceState(null, '', last.route);
}
route();
if (!isLocaleReady(preferences.language)) loadLanguageAndRender(preferences.language);
diagnosticsSession.init()
  .then(() => {
    if (surface.id === 'settings.diagnostics') render();
  })
  .catch((error) => log.warn(`diagnostics init failed (${error && error.name})`));
registerFileLaunchConsumer(({ files }) => {
  welcomeOpen = false;
  routeLaunchedFiles({
    files,
    openExchangeFile: async (file) => { if (surface.id !== 'exchange') location.hash = '#/exchange'; await accountSession.readFile(file); },
    openBroadcastFile: async (file) => { if (surface.id !== 'broadcasts') location.hash = '#/broadcasts'; await broadcastImport.importFile(file); },
    openLocalFiles: (localFiles) => { ensureLocalBrowser(); if (surface.id !== 'local') location.hash = '#/local'; localBrowser.openLaunchedFiles(localFiles, getStrings(preferences.language).localFiles); },
  }).catch((error) => log.warn(`launched file routing failed (${error && error.name})`));
});
accountWork(clearClipboardFiles());
accountWork(accountSession.start());
loadRecentFolders()
  .then((list) => { recentFoldersCache = list; })
  .catch((error) => log.info(`recent folders read skipped (${error && error.name})`));
if (build) appCache = startAppCache({ onEvent: onCachedCopyEvent });
