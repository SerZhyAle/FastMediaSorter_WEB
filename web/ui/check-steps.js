import { commandButton, element } from './components.js';

// What to try, one step of the check ladder at a time (DEVICE-EXCHANGE item CY): the first step the walk
// names, then Next step puts the next one in its place - never the steps as one wall of text and never a word
// of the page's own beside them. The step reached outlives a rebuild of the view while the same message is
// shown; a new message starts at its first step. At the last step the button leaves and the focus moves to the
// step text, a polite live region, so each new step is read out.
const reached = new WeakMap();

export function stepAdvice({ message, steps, className, command, nextLabel }) {
  if (!steps || steps.length === 0) return null;
  const keyed = message !== null && typeof message === 'object';
  let index = Math.min(keyed ? reached.get(message) ?? 0 : 0, steps.length - 1);
  const walked = steps.length > 1;
  const advice = element('p', {
    class: className,
    id: walked ? `${command}-text` : null,
    text: steps[index],
    tabindex: walked ? '-1' : null,
    'aria-live': walked ? 'polite' : null,
  });
  if (index >= steps.length - 1) return advice;
  const row = element('div', { class: 'command-row check-steps-next' });
  const next = commandButton({
    id: command,
    label: nextLabel,
    rank: 'secondary',
    onActivate: () => {
      index += 1;
      if (keyed) reached.set(message, index);
      advice.textContent = steps[index];
      if (index < steps.length - 1) return;
      const hadFocus = row.contains(document.activeElement);
      row.remove();
      if (hadFocus) advice.focus();
    },
  });
  row.append(next);
  return element('div', { class: 'check-steps' }, [advice, row]);
}
