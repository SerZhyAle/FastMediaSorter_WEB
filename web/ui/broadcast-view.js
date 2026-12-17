import { commandButton, element, markUnavailable } from './components.js';
import { fill, messageBlock, section } from './account-parts.js';

// "Now playing" on the exchange screen (feature matrix rows 22-23): the broadcast the person chose, its state
// in words, and Stop, sound and full screen. Drawn from app/broadcast-player.js; DOM only. The media element is
// made once by the composition root and moved into every rebuilt section in the same task, so a rebuild of the
// account block never interrupts what plays.

export function createBroadcastMedia() {
  return element('video', { class: 'broadcast-media', dir: 'ltr', playsinline: true, preload: 'none', disableremoteplayback: true });
}

const phaseLines = Object.freeze({
  connecting: 'broadcastConnecting',
  buffering: 'broadcastBuffering',
  playing: 'broadcastPlaying',
  reconnecting: 'broadcastReconnecting',
  waiting: 'broadcastWaiting',
  ended: 'broadcastEnded',
  lost: 'broadcastLost',
  denied: 'broadcastDenied',
  expired: 'broadcastExpired',
  'cannot-play': 'broadcastCannotPlay',
});
// Rows of the message table (DEVICE-EXCHANGE item CZ); a newer descriptor names its contract on the details line.
const phaseRows = Object.freeze({
  'sealed-failed': null,
  'server-no-e2e': null,
  'format-unsupported': 'LIVE-BROADCAST',
});
const reconnectable = new Set(['ended', 'lost', 'denied', 'sealed-failed']);
const live = new Set(['connecting', 'buffering', 'playing', 'reconnecting', 'waiting']);

function fullScreenOf(media) {
  if (typeof media.requestFullscreen === 'function') return () => media.requestFullscreen();
  if (typeof media.webkitEnterFullscreen === 'function') return () => media.webkitEnterFullscreen();
  return null;
}

function passwordForm({ strings, onSubmit }) {
  const form = element('form', { class: 'account-form broadcast-password', id: 'broadcast-password-form', novalidate: true }, [
    element('div', { class: 'local-field account-field' }, [
      element('label', { for: 'broadcast-password', text: strings.broadcastPassword }),
      element('input', { id: 'broadcast-password', type: 'password', class: 'text-field', autocomplete: 'off', 'aria-describedby': 'broadcast-password-hint' }),
      element('p', { class: 'explanation', id: 'broadcast-password-hint', text: strings.broadcastPasswordHint }),
    ]),
    element('div', { class: 'command-row' }, [
      commandButton({ id: 'broadcast.passwordPlay', label: strings.broadcastPasswordPlay, rank: 'primary', attributes: { type: 'submit' } }),
    ]),
  ]);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const field = form.querySelector('#broadcast-password');
    const password = field.value;
    field.value = '';
    onSubmit(password);
  });
  return form;
}

// handlers: stop, reconnect, startSound, toggleMute, submitPassword, fullScreenFailed(error).
export function broadcastSection({ state, media, strings, language, handlers }) {
  if (state.phase === 'idle') return null;
  const isVideo = state.kind === 'video';
  media.classList.toggle('is-sound-only', !isVideo);
  media.setAttribute('aria-label', fill(strings.broadcastPicture, { title: state.title }));
  const children = [
    element('h3', { class: 'broadcast-name', text: state.title }),
    state.deviceName ? element('p', { class: 'broadcast-from', text: fill(strings.broadcastFrom, { device: state.deviceName }) }) : null,
    element('div', { class: `broadcast-stage${isVideo ? '' : ' is-sound-only'}` }, [
      media,
      isVideo ? null : element('p', { class: 'broadcast-sound-only', text: strings.broadcastSoundOnly }),
    ]),
  ];
  const lineKey = phaseLines[state.phase];
  if (lineKey) {
    children.push(element('p', { class: 'broadcast-state', role: 'status', text: fill(strings[lineKey], { title: state.title }) }));
    if (state.phase === 'waiting') children.push(element('p', { class: 'explanation', text: strings.broadcastWaitingHint }));
  } else if (Object.hasOwn(phaseRows, state.phase)) {
    children.push(messageBlock({ kind: 'row', id: state.phase, detail: phaseRows[state.phase] }, strings, language));
  }
  if (state.phase === 'password') children.push(passwordForm({ strings, onSubmit: handlers.submitPassword }));
  if (state.soundBlocked && live.has(state.phase)) {
    children.push(element('p', { class: 'explanation', text: strings.broadcastSoundHeld }));
    children.push(element('div', { class: 'command-row' }, [
      commandButton({ id: 'broadcast.startSound', label: strings.broadcastStartSound, rank: 'primary', onActivate: handlers.startSound }),
    ]));
  }
  const commands = [commandButton({ id: 'broadcast.stop', label: strings.broadcastStop, rank: 'secondary', onActivate: handlers.stop })];
  let unavailable = null;
  if (live.has(state.phase)) {
    commands.push(commandButton({ id: 'broadcast.mute', label: state.muted ? strings.unmute : strings.mute, onActivate: handlers.toggleMute, attributes: { 'aria-pressed': state.muted ? 'true' : 'false' } }));
    if (isVideo) {
      const open = fullScreenOf(media);
      const control = commandButton({
        id: 'broadcast.fullScreen',
        label: strings.fullScreen,
        onActivate: () => Promise.resolve(open?.()).catch((error) => handlers.fullScreenFailed(error)),
      });
      commands.push(control);
      if (!open) unavailable = control;
    }
  }
  if (reconnectable.has(state.phase)) commands.push(commandButton({ id: 'broadcast.reconnect', label: strings.broadcastReconnect, rank: 'primary', onActivate: handlers.reconnect }));
  children.push(element('div', { class: 'command-row' }, commands));
  // The support-floor rule: a control this browser cannot run stays visible, disabled, with one line why.
  if (unavailable) markUnavailable(unavailable, strings.broadcastNoFullScreen);
  return section('account-broadcast', strings.broadcastTitle, children);
}
