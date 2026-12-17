import { commandButton, element, markUnavailable } from './components.js';
import { fill, formatTime, messageBlock, section } from './account-parts.js';
import { broadcastSection } from './broadcast-view.js';
import { castOfferSection, castSection, createBroadcasterState, importSection, liveSection, preparedSection } from './broadcaster-view.js';
import { broadcastItem } from './devices-view.js';
import { fileHandlingSupport } from '../data/browser-facts.js';
import { log } from '../data/log.js';

// "My broadcasts" work surface (FMSWEB-0035, feature matrix row 21): live broadcasts aggregated from
// account devices, explicit on-demand refresh, and handover to the live broadcast player. DOM only.
// The broadcast producer, prepared links, imports and casting (rows 24-26, 152-153) each add their section
// when the composition root passes their session; an absent one hides its section.

function presenceLine(device, strings, language) {
  if (device.presence === 'online') return strings.devicesOnline;
  const time = formatTime(device.lastSeen, language);
  return time ? fill(strings.devicesOfflineSince, { time }) : strings.devicesOfflineNever;
}

function staleBroadcastItem(broadcast, strings) {
  const play = commandButton({
    id: `broadcast.stale.${broadcast.broadcastId}`,
    label: fill(strings.devicesPlay, { title: broadcast.title }),
    rank: 'secondary',
  });
  markUnavailable(play, strings.devicesOffline);
  return element('li', { class: 'device-broadcast' }, [
    element('span', { class: 'device-broadcast-title', text: broadcast.title }),
    play,
  ]);
}

function deviceBroadcastGroup(device, { strings, language, playability, onPlay, stale = false }) {
  const headingId = `broadcast-device-${device.deviceId}-name`;
  const items = stale
    ? device.broadcasts.map((broadcast) => staleBroadcastItem(broadcast, strings))
    : device.broadcasts.map((broadcast) => broadcastItem(broadcast, { strings, language, playability, onPlay }));

  return element('li', { class: 'device-item', 'data-device-id': device.deviceId, 'aria-labelledby': headingId }, [
    element('h3', { class: 'device-name', id: headingId }, [
      element('span', { text: device.deviceName }),
      device.self ? element('span', { class: 'device-self', text: ` - ${strings.devicesThisBrowser}` }) : null,
    ]),
    element('p', { class: `device-presence device-${device.presence}`, text: presenceLine(device, strings, language) }),
    element('ul', { class: 'device-broadcasts' }, items),
  ]);
}

export function createBroadcastsView({
  account,
  directory,
  broadcast,
  broadcastMedia,
  strings,
  language,
  onNavigateExchange,
  producer = null,
  prepared = null,
  imports = null,
  cast = null,
  fileHandlingInfo = () => fileHandlingSupport(globalThis.window),
  qrReader = null,
  openCamera = undefined,
  stopStream = undefined,
}) {
  const root = element('div', { class: 'account broadcasts-page' });
  // Typed values, cached checks and notices of this mount; the rebuild in update() restores them.
  const forms = createBroadcasterState();
  const view = { root, state: forms, update: () => update() };

  // What this browser can send depends on the account's connection: asked again when its phase changes.
  function refreshAvailability() {
    const phase = account.state.phase;
    forms.availabilityFor = phase;
    Promise.resolve(producer.availability()).then((known) => {
      if (forms.availabilityFor !== phase) return;
      forms.availability = known;
      update();
    }, (error) => log.warn(`broadcast availability unknown (${error && error.name})`));
  }

  function broadcastPlayerSection() {
    return broadcastSection({
      state: broadcast.state,
      media: broadcastMedia,
      strings,
      language,
      handlers: {
        stop: () => broadcast.stop(),
        reconnect: () => broadcast.reconnect(),
        startSound: () => broadcast.startSound(),
        toggleMute: () => broadcast.toggleMute(),
        submitPassword: (password) => broadcast.submitPassword(password),
        fullScreenFailed: (error) => log.info(`broadcast full screen refused (${error && error.name})`),
      },
    });
  }

  function broadcastsListSection() {
    const isOnline = account.state.phase === 'online';
    const isListing = Boolean(directory.state.listing);
    const children = [];

    // Header commands: explicit Refresh beside the section
    const refreshBtn = commandButton({
      id: 'broadcasts.refresh',
      label: isListing ? strings.broadcastsRefreshing : strings.broadcastsRefresh,
      rank: 'secondary',
      attributes: {
        'aria-busy': isListing ? 'true' : 'false',
        'aria-label': strings.broadcastsRefresh,
      },
      onActivate: () => {
        if (isOnline) directory.refresh();
      },
    });
    if (!isOnline) markUnavailable(refreshBtn, strings.devicesOffline);
    children.push(element('div', { class: 'command-row broadcasts-header-actions' }, [refreshBtn]));

    // Contract message (e.g. refused refresh or connection error with exchange mark M9)
    const message = messageBlock(directory.state.message, strings, language);
    if (message) children.push(message);

    if (!isOnline) {
      children.push(element('p', { class: 'explanation', text: strings.broadcastsOffline }));
      children.push(element('div', { class: 'command-row' }, [
        commandButton({
          id: 'broadcasts.connect',
          label: strings.broadcastsConnectAction,
          rank: 'primary',
          onActivate: onNavigateExchange,
        }),
      ]));

      // Stale rows preserved if previously available
      const staleWithBroadcasts = (directory.state.staleDevices ?? []).filter((d) => d.broadcasts?.length > 0);
      if (staleWithBroadcasts.length > 0) {
        children.push(element('p', { class: 'explanation stale-note', text: strings.broadcastsStaleNote }));
        children.push(element('ul', { class: 'device-list uk-list-frame' }, staleWithBroadcasts.map((device) =>
          deviceBroadcastGroup(device, { strings, language, stale: true })
        )));
      }
    } else if (isListing && directory.state.devices.length === 0) {
      children.push(element('p', { role: 'status', text: strings.devicesListing }));
    } else {
      const devicesWithBroadcasts = directory.state.devices.filter((d) => d.broadcasts?.length > 0);
      if (devicesWithBroadcasts.length === 0) {
        children.push(element('p', { class: 'explanation', role: 'status', text: strings.broadcastsNone }));
      } else {
        children.push(element('ul', { class: 'device-list uk-list-frame' }, devicesWithBroadcasts.map((device) =>
          deviceBroadcastGroup(device, {
            strings,
            language,
            playability: (id) => broadcast.availability(id),
            onPlay: (id) => broadcast.play(id),
          })
        )));
      }
    }

    return section('my-broadcasts', strings.broadcastsTitle, children);
  }

  function body() {
    const parts = [];
    if (cast) parts.push(castOfferSection({ cast, strings }));
    parts.push(broadcastPlayerSection());
    if (cast) parts.push(castSection({ cast, broadcast, producer, strings, view }));
    if (producer) {
      if (forms.availabilityFor !== account.state.phase) refreshAvailability();
      parts.push(liveSection({ producer, strings, view }));
    }
    if (prepared) parts.push(preparedSection({ prepared, producer, strings, language, view }));
    if (imports) parts.push(importSection({ imports, strings, language, view, root, fileHandlingInfo, qrReader, openCamera, stopStream }));
    parts.push(broadcastsListSection());
    return parts.filter(Boolean);
  }

  function update() {
    if (root.querySelector('dialog[open]')) return;
    const active = document.activeElement && root.contains(document.activeElement) ? document.activeElement : null;
    const focused = active ? (active.id || active.dataset.command) : null;
    // A rebuild while the person types keeps the caret where it was, not only the value.
    const caret = active && typeof active.selectionStart === 'number' ? [active.selectionStart, active.selectionEnd] : null;
    root.replaceChildren(...body());
    if (focused) {
      const target = root.querySelector(`#${CSS.escape(focused)}`) ?? root.querySelector(`[data-command="${CSS.escape(focused)}"]`);
      target?.focus();
      if (caret && typeof target?.selectionStart === 'number') target.setSelectionRange(caret[0], caret[1]);
    }
  }

  update();
  if (prepared) Promise.resolve(prepared.list()).catch((error) => log.warn(`prepared broadcasts not listed (${error && error.name})`));
  if (imports) {
    Promise.resolve(imports.scanSupport()).then((support) => {
      forms.scan = support;
      update();
    }, (error) => log.warn(`code reading support unknown (${error && error.name})`));
  }
  return Object.freeze({
    root,
    update,
    dispose() {
      forms.activeScanner?.close();
      forms.activeScanner = null;
    },
  });
}
