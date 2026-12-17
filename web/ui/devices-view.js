import { booleanRow, commandButton, element, markUnavailable } from './components.js';
import { fill, formatTime, messageBlock, section } from './account-parts.js';
import { accountMessage } from '../app/account-messages.js';
import { folderOpenButton } from './folder-view.js';

// "Devices of the account" (feature matrix rows 10-13, 21-23): per-entry auto-attach (off by default),
// attached folders with live availability (DEVICE-EXCHANGE 9.3), each device with its presence in words,
// its program, its state of item DR, its folders with Open/Attach/Detach and broadcasts with "Play", and
// "Revoke" for every device but this browser, which leaves by signing out. DOM only.

function presenceLine(device, strings, language) {
  if (device.presence === 'online') return strings.devicesOnline;
  const time = formatTime(device.lastSeen, language);
  return time ? fill(strings.devicesOfflineSince, { time }) : strings.devicesOfflineNever;
}

function folderLine(folder, strings) {
  if (!folder.supported) return fill(strings.devicesFolderUnknown, { name: folder.name, kind: folder.kind || '-' });
  return folder.locked ? fill(strings.devicesFolderLocked, { name: folder.name }) : folder.name;
}

// Why a broadcast's Play cannot be pressed, from the player's reason id (app/broadcast-player.js).
export function unplayableText(reason, strings, language) {
  if (reason === 'unsealed') return accountMessage('e2e-missing-peer', language).what;
  if (reason === 'server-no-e2e' || reason === 'format-unsupported') return accountMessage(reason, language).what;
  if (reason === 'other-server') return strings.devicesPlayOtherServer;
  if (reason === 'mode') return strings.devicesPlayKind;
  if (reason === 'cannot-play') return strings.broadcastNoPlayer;
  if (reason === 'not-connected') return strings.devicesOffline;
  // `no-relay`: no sealed RELAY endpoint (a LAN, RTSP or TUNNEL endpoint only; FMSWEB-0016 3.4).
  return strings.devicesPlayReason;
}

export function broadcastItem(broadcast, { strings, language, playability, onPlay }) {
  const availability = playability(broadcast.broadcastId);
  const play = commandButton({
    id: `device.play.${broadcast.broadcastId}`,
    label: fill(strings.devicesPlay, { title: broadcast.title }),
    rank: 'secondary',
    onActivate: () => onPlay(broadcast.broadcastId),
  });
  const item = element('li', { class: 'device-broadcast' }, [element('span', { class: 'device-broadcast-title', text: broadcast.title }), play]);
  if (!availability.playable) {
    markUnavailable(play, unplayableText(availability.reason, strings, language));
    // A newer descriptor names the contract it was refused under (LIVE-BROADCAST amendment of 2026-10-17).
    if (availability.reason === 'format-unsupported') {
      item.append(element('details', { class: 'account-message-details' }, [
        element('summary', { text: strings.accountDetails }),
        element('code', { dir: 'ltr', class: 'ltr-token', text: 'format-unsupported - LIVE-BROADCAST' }),
      ]));
    }
  }
  return item;
}

function folderAttachControl(folder, { strings, isAttached, onAttachFolder, onDetachFolder }) {
  if (!onAttachFolder && !onDetachFolder) return null;
  if (isAttached?.(folder.resourceId)) {
    return commandButton({
      id: `device.detach.${folder.resourceId}`,
      label: strings.devicesFolderDetach,
      rank: 'secondary',
      attributes: { 'aria-label': fill(strings.devicesFolderDetachLabel, { name: folder.name }) },
      onActivate: () => onDetachFolder(folder.resourceId),
    });
  }
  if (!folder.supported || folder.unknownProtection) return null;
  const attach = commandButton({
    id: `device.attach.${folder.resourceId}`,
    label: strings.devicesFolderAttach,
    rank: 'secondary',
    attributes: { 'aria-label': fill(strings.devicesFolderAttachLabel, { name: folder.name }) },
    onActivate: () => onAttachFolder(folder.resourceId),
  });
  if (folder.locked) return markUnavailable(attach, strings.devicesFolderAttachPinFirst);
  return attach;
}

function attachedStatusLine(status, strings) {
  if (status === 'available') return strings.devicesAttachedAvailable;
  if (status === 'unpublished') return strings.devicesAttachedUnpublished;
  if (status === 'unknown') return strings.devicesAttachedChecking;
  return strings.devicesAttachedOffline;
}

function attachedFoldersBlock({ attached, strings, onOpenFolder, onDetachFolder }) {
  if (!Array.isArray(attached) || attached.length === 0) return null;
  return element('div', { class: 'device-group', id: 'account-attached-folders' }, [
    element('h3', { class: 'device-group-title', text: strings.devicesAttachedTitle }),
    element('ul', { class: 'attached-folder-list uk-list-frame' }, attached.map((item) => {
      const openButton = item.status === 'unpublished'
        ? markUnavailable(
          commandButton({
            id: `attached.open.${item.resourceId}`,
            label: fill(strings.devicesFolderOpen, { name: item.name }),
            rank: 'secondary',
            onActivate: () => onOpenFolder(item.resourceId),
          }),
          strings.devicesAttachedUnpublished,
        )
        : folderOpenButton(
          item,
          { presence: item.status === 'available' ? 'online' : 'offline' },
          { strings, onOpen: onOpenFolder },
        );
      return element('li', { class: 'attached-folder-item', 'data-attached-id': item.resourceId }, [
        element('div', { class: 'attached-folder-meta' }, [
          element('span', { class: 'device-folder-name', text: fill(strings.devicesAttachedItem, { name: item.name, device: item.deviceName }) }),
          element('span', { class: `attached-folder-status attached-status-${item.status}`, text: attachedStatusLine(item.status, strings) }),
        ]),
        element('div', { class: 'command-row' }, [
          openButton,
          onDetachFolder
            ? commandButton({
              id: `attached.detach.${item.resourceId}`,
              label: strings.devicesFolderDetach,
              rank: 'secondary',
              attributes: { 'aria-label': fill(strings.devicesFolderDetachLabel, { name: item.name }) },
              onActivate: () => onDetachFolder(item.resourceId),
            })
            : null,
        ]),
      ]);
    })),
  ]);
}

function deviceItem(device, { strings, language, onRevoke, playability, onPlay, onOpenFolder, isAttached, onAttachFolder, onDetachFolder }) {
  const headingId = `device-${device.deviceId}-name`;
  const program = device.program.name
    ? fill(device.program.watch ? strings.devicesProgramWatch : strings.devicesProgram, { name: device.program.name })
    : '';
  return element('li', { class: 'device-item', 'data-device-id': device.deviceId, 'aria-labelledby': headingId }, [
    element('h3', { class: 'device-name', id: headingId }, [
      element('span', { text: device.deviceName }),
      device.self ? element('span', { class: 'device-self', text: ` - ${strings.devicesThisBrowser}` }) : null,
    ]),
    element('p', { class: `device-presence device-${device.presence}`, text: presenceLine(device, strings, language) }),
    program ? element('p', { class: 'device-program', text: program }) : null,
    device.state ? element('p', { class: 'device-state', role: 'note', text: accountMessage(device.state, language).what }) : null,
    device.resources.length > 0 ? element('div', { class: 'device-group' }, [
      element('h4', { class: 'device-group-title', text: strings.devicesFolders }),
      element('ul', { class: 'device-folders' }, device.resources.map((folder) => element('li', { class: 'device-folder-row' }, [
        element('span', { class: 'device-folder-name', text: folderLine(folder, strings) }),
        !device.self
          ? element('div', { class: 'command-row' }, [
            folderOpenButton(folder, device, { strings, onOpen: onOpenFolder }),
            folderAttachControl(folder, { strings, isAttached, onAttachFolder, onDetachFolder }),
          ])
          : null,
      ]))),
    ]) : null,
    device.broadcasts.length > 0 ? element('div', { class: 'device-group' }, [
      element('h4', { class: 'device-group-title', text: strings.devicesBroadcasts }),
      element('ul', { class: 'device-broadcasts' }, device.broadcasts.map((broadcast) => broadcastItem(broadcast, { strings, language, playability, onPlay }))),
    ]) : null,
    device.self
      ? element('p', { class: 'explanation', text: strings.devicesSelfHint })
      : element('div', { class: 'command-row' }, [
        commandButton({
          id: `device.revoke.${device.deviceId}`,
          label: strings.devicesRevoke,
          rank: 'secondary',
          attributes: { 'aria-label': fill(strings.devicesRevokeLabel, { name: device.deviceName }) },
          onActivate: () => onRevoke(device),
        }),
      ]),
  ]);
}

// playability(broadcastId) -> { playable, reason }; onPlay(broadcastId) starts the player;
// onOpenFolder(resourceId) opens the folder consumer of FMSWEB-0018.
export function devicesSection({
  state,
  connected,
  strings,
  language,
  onRevoke,
  playability,
  onPlay,
  onOpenFolder,
  onToggleAutoAttach,
  onAttachFolder,
  onDetachFolder,
  isAttached,
}) {
  const children = [];
  const message = messageBlock(state.message, strings, language);
  if (message) children.push(message);
  if (state.notice) children.push(element('p', { role: 'status', text: fill(strings[state.notice.key], state.notice.values) }));
  if (onToggleAutoAttach) {
    children.push(booleanRow({
      id: 'devices-auto-attach',
      label: strings.devicesAutoAttach,
      explanation: strings.devicesAutoAttachNote,
      checked: state.autoAttach === true,
      onChange: onToggleAutoAttach,
    }));
  }
  const attachedBlock = attachedFoldersBlock({ attached: state.attached, strings, onOpenFolder, onDetachFolder });
  if (attachedBlock) children.push(attachedBlock);
  if (!connected) {
    children.push(element('p', { class: 'explanation', text: strings.devicesOffline }));
  } else if (state.devices.length === 0) {
    children.push(element('p', { role: 'status', text: strings.devicesListing }));
  } else {
    children.push(element('ul', { class: 'device-list uk-list-frame' }, state.devices.map((device) => deviceItem(device, {
      strings,
      language,
      onRevoke,
      playability,
      onPlay,
      onOpenFolder,
      isAttached,
      onAttachFolder,
      onDetachFolder,
    }))));
    if (state.devices.every((device) => device.self)) children.push(element('p', { class: 'explanation', text: accountMessage('no-other-device', language).what }));
  }
  return section('account-devices', strings.devicesTitle, children);
}
