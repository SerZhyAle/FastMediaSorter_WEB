import { commandButton, element, markUnavailable } from './components.js';
import { access, pickDirectoryHandle, sourceFromFileList } from '../data/local-files.js';

// The slideshow controls of the viewer and its countdown badge. The group is redrawn alone on a
// slideshow change, so a playing video is never restarted; the badge text changes in place.

function fill(text, values) {
  return text.replace(/\{(\w+)\}/gu, (match, name) => String(values[name] ?? match));
}

export function createSlideshowBar({ slideshow, strings, chords }) {
  const { state } = slideshow;
  const node = element('div', { class: 'viewer-slideshow command-row', role: 'group', 'aria-label': strings.slideshowControls });
  // Decorative: the timer is also stated by the status line; a spoken 3-2-1 would only chatter.
  const countdown = element('span', { class: 'slideshow-countdown', 'aria-hidden': 'true', hidden: true });
  const musicInput = element('input', { type: 'file', multiple: true, hidden: true, 'aria-label': strings.musicSelect });
  musicInput.webkitdirectory = true;
  musicInput.addEventListener('change', () => {
    if (musicInput.files?.length) slideshow.music.select(sourceFromFileList(musicInput.files, strings.musicFolder));
    musicInput.value = '';
  });

  async function selectMusic() {
    if (!access.handlePicker) { musicInput.click(); return; }
    try {
      const source = await pickDirectoryHandle();
      if (source) slideshow.music.select(source);
    } catch (error) {
      slideshow.music.sourceUnavailable();
    }
  }

  function musicControls() {
    const music = slideshow.music.state;
    let select = button('slideshow.musicSelect', '', strings.musicSelect, 'action.choose-folder', selectMusic);
    const supported = (access.handlePicker || access.folderInput) && typeof Audio !== 'undefined';
    if (!supported) select = markUnavailable(select, strings.musicUnsupported);
    const message = strings[`musicStatus${music.status[0].toUpperCase()}${music.status.slice(1)}`];
    return element('div', { class: 'viewer-music' }, [
      element('div', { class: 'command-row' }, [
        select,
        music.source ? button('slideshow.musicClear', '', strings.musicClear, 'action.remove', () => slideshow.music.clear()) : null,
        music.status === 'playing' ? button('slideshow.musicSkip', '', strings.musicSkip, 'media.next', () => slideshow.music.skip()) : null,
        music.status === 'gesture' ? button('slideshow.musicResume', '', strings.musicResume, 'media.play', () => slideshow.music.resume()) : null,
        music.status === 'permission' ? button('slideshow.musicReconnect', '', strings.musicReconnect, 'action.reconnect', () => slideshow.music.reconnect()) : null,
        musicInput,
      ]),
      element('p', { class: 'viewer-note', role: 'status', text: fill(message, { folder: music.source?.label ?? '', track: music.track }) }),
      music.pickerFailed ? element('p', { class: 'viewer-note', role: 'status', text: strings.musicPickerFailed }) : null,
      music.source && !music.persistent ? element('p', { class: 'viewer-note', text: strings.musicPerVisit }) : null,
    ]);
  }

  function labelled(label, command) {
    return chords[command] ? `${label} (${chords[command]})` : label;
  }

  function button(id, command, label, glyphMeaning, onActivate, rank) {
    return commandButton({ id, label, glyphMeaning, rank, onActivate, attributes: { title: labelled(label, command) } });
  }

  function seconds(value) {
    return new Intl.NumberFormat(document.documentElement.lang || 'en', { maximumFractionDigits: 2 }).format(value);
  }

  function intervalField() {
    const input = element('input', {
      id: 'slideshow-interval', class: 'text-field slideshow-interval', type: 'number', inputmode: 'numeric',
      min: '1', max: '3600', step: '1', value: String(state.preference),
    });
    input.addEventListener('change', () => {
      input.value = String(slideshow.setPreference(input.value));
    });
    return element('div', { class: 'local-field' }, [element('label', { for: 'slideshow-interval', text: strings.slideshowInterval }), input]);
  }

  function draw() {
    const focused = node.contains(document.activeElement) ? document.activeElement.dataset.command ?? document.activeElement.id : null;
    if (!state.active) {
      node.replaceChildren(
        button('slideshow.start', 'slideshow', strings.slideshow, 'media.slideshow', () => slideshow.start({ random: false })),
        button('slideshow.random', 'randomSlideshow', strings.randomSlideshow, 'media.random', () => slideshow.start({ random: true })),
        intervalField(),
      );
    } else {
      let shorter = button('slideshow.shorter', 'slideshow', strings.shorterInterval, 'media.speed-up', () =>slideshow.shorten());
      if (!slideshow.canShorten()) shorter = markUnavailable(shorter, strings.shortestInterval);
      const running = state.random ? strings.randomSlideshowRunning : strings.slideshowRunning;
      const screenOff = ['denied', 'unavailable', 'released'].includes(state.screen);
      node.replaceChildren(
        element('p', { class: 'viewer-note slideshow-status', role: 'status', text: fill(running, { seconds: seconds(state.running) }) }),
        state.waitingForMedia ? element('p', { class: 'viewer-note', text: strings.slideshowMediaNote }) : null,
        screenOff ? element('p', { class: 'viewer-note', text: strings.screenMayDim }) : null,
        element('div', { class: 'command-row' }, [
          shorter,
          button('slideshow.stop', 'back', strings.stopSlideshow, 'media.stop', () => slideshow.stop(), 'secondary'),
        ]),
      );
    }
    node.append(musicControls());
    drawCountdown();
    if (!focused) return;
    const target = node.querySelector(`[data-command="${CSS.escape(focused)}"]`) ?? node.querySelector(`#${CSS.escape(focused)}`)
      ?? node.querySelector('[data-command="slideshow.stop"], [data-command="slideshow.start"]');
    target?.focus();
  }

  function drawCountdown() {
    const value = state.active ? state.countdown : null;
    countdown.hidden = value === null;
    countdown.textContent = value === null ? '' : String(value);
  }

  return { node, countdown, draw, drawCountdown };
}
