import { commandButton, element } from './components.js';

// The destination settings panel inside the viewer (owner ruling 2026-11-10, rows 56-58): one row
// per slot, in key order 1..9, 0, each with its key, colour swatch, folder name, Move, Copy and
// Clear actions.

function fill(text, values) {
  return text.replace(/\{(\w+)\}/gu, (match, name) => String(values[name] ?? match));
}

export function destinationsPanel({ sorter, strings, slots }) {
  const rows = slots.map((slot) => {
    const handle = sorter.state.slots.get(slot);
    const label = fill(strings.destinationSlot, { n: slot });
    const colorNum = sorter.slotColor ? sorter.slotColor(slot) : (slot === '0' ? 10 : Number(slot));
    const colorClass = `dest-color-${colorNum === 10 ? 0 : colorNum}`;
    return element('li', { class: 'destination-row', 'data-slot': slot }, [
      element('kbd', { class: `destination-key dest-swatch ${colorClass}`, title: label, text: slot }),
      handle
        ? element('bdi', { class: 'destination-folder', dir: 'ltr', text: handle.name })
        : element('span', { class: 'destination-folder is-unset', text: strings.destinationNotSet }),
      element('div', { class: 'command-row destination-actions', role: 'group', 'aria-label': label }, [
        commandButton({ id: `destination.choose.${slot}`, label: strings.chooseDestination, onActivate: () => sorter.choose(slot) }),
        sorter.cycleSlotColor ? commandButton({
          id: `destination.color.${slot}`, label: strings.slotColor, rank: 'secondary',
          onActivate: () => sorter.cycleSlotColor(slot),
        }) : null,
        handle ? commandButton({
          id: `destination.move.${slot}`, label: strings.moveHere, rank: 'primary',
          attributes: { title: `${strings.moveHere} (${slot})` }, onActivate: () => sorter.moveCurrentTo(slot),
        }) : null,
        handle && sorter.copyCurrentTo ? commandButton({
          id: `destination.copy.${slot}`, label: strings.copyHere, rank: 'ordinary',
          attributes: { title: `${strings.copyHere} (Shift+${slot})` }, onActivate: () => sorter.copyCurrentTo(slot),
        }) : null,
        handle ? commandButton({ id: `destination.clear.${slot}`, label: strings.clearDestination, rank: 'secondary', onActivate: () => sorter.clear(slot) }) : null,
      ]),
    ]);
  });
  return element('section', { class: 'destinations', 'aria-label': strings.destinations }, [
    element('p', { class: 'explanation', text: strings.destinationsHint }),
    element('ol', { class: 'destination-list' }, rows),
    element('div', { class: 'command-row' }, [
      commandButton({ id: 'destination.close', label: strings.closeDestinations, rank: 'secondary', onActivate: () => sorter.closePanel() }),
    ]),
  ]);
}
