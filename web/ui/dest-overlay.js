import { commandButton, element } from './components.js';

// Colour-coded floating destination overlay over the media stage (matrix row 58, F058):
// clicking a row moves the current file there, clicking the side Copy zone copies it, and the
// bottom row moves the open file to app trash.

export function buildDestinationOverlay({ sorter, slots, strings, onDelete }) {
  const host = element('aside', {
    class: 'viewer-dest-overlay',
    'aria-label': strings.destOverlayToggle,
    hidden: true,
  });

  // Prevent stage drag/swipe handlers from intercepting overlay clicks.
  for (const type of ['pointerdown', 'pointerup', 'wheel']) {
    host.addEventListener(type, (event) => event.stopPropagation());
  }

  function render({ visible, writable }) {
    host.hidden = !visible;
    if (!visible) {
      host.replaceChildren();
      return;
    }
    const configured = slots.filter((slot) => sorter.state.slots.has(slot));
    if (configured.length === 0) {
      host.replaceChildren(
        element('p', { class: 'local-note', text: strings.destOverlayEmpty }),
        commandButton({
          id: 'overlay.openDestinations',
          label: strings.destinations,
          rank: 'secondary',
          onActivate: () => sorter.togglePanel(),
        }),
      );
      return;
    }

    const rows = configured.map((slot) => {
      const handle = sorter.state.slots.get(slot);
      const colorNum = sorter.slotColor ? sorter.slotColor(slot) : (slot === '0' ? 10 : Number(slot));
      const colorClass = `dest-color-${colorNum === 10 ? 0 : colorNum}`;
      const moveBtn = element('button', {
        type: 'button',
        class: `dest-overlay-move ${colorClass}`,
        'data-command': `overlay.move.${slot}`,
        'aria-disabled': writable ? null : 'true',
        title: `${strings.moveHere}: ${handle.name} (${slot})`,
      }, [
        element('kbd', { text: slot }),
        element('bdi', { dir: 'ltr', text: handle.name }),
      ]);
      moveBtn.addEventListener('click', () => {
        if (!writable) return;
        sorter.moveCurrentTo(slot);
      });

      const copyBtn = element('button', {
        type: 'button',
        class: 'dest-overlay-copy',
        'data-command': `overlay.copy.${slot}`,
        'aria-disabled': writable ? null : 'true',
        'aria-label': `${strings.copyHere}: ${handle.name} (Shift+${slot})`,
        title: `${strings.copyHere} (Shift+${slot})`,
        text: strings.copyHere,
      });
      copyBtn.addEventListener('click', () => {
        if (!writable) return;
        sorter.copyCurrentTo(slot);
      });

      return element('div', { class: 'dest-overlay-row', 'data-slot': slot }, [moveBtn, copyBtn]);
    });

    const delBtn = element('button', {
      type: 'button',
      class: 'dest-overlay-delete',
      'data-command': 'overlay.delete',
      'aria-disabled': writable ? null : 'true',
      text: strings.destOverlayDelete,
    });
    delBtn.addEventListener('click', () => {
      if (!writable) return;
      onDelete?.();
    });

    host.replaceChildren(...rows, delBtn);
  }

  return { node: host, render };
}
