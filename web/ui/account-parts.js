import { element, noticeBar } from './components.js';
import { stepAdvice } from './check-steps.js';
import { accountMessage } from '../app/account-messages.js';

// Pieces shared by the sections of the exchange account block: placeholders, a time in the person's own
// time zone (the browser's), a size in the page's language, and a message as item DA shows it.

export function fill(text, values = {}) {
  return String(text).replace(/\{(\w+)\}/g, (match, name) => (name in values ? String(values[name]) : match));
}

export function formatTime(iso, language) {
  const time = Date.parse(iso ?? '');
  if (!Number.isFinite(time)) return '';
  return new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(time));
}

const units = [['gigabyte', 1073741824], ['megabyte', 1048576], ['kilobyte', 1024]];

export function formatSize(bytes, language) {
  const value = Number(bytes) || 0;
  for (const [unit, size] of units) {
    if (value >= size) return new Intl.NumberFormat(language, { style: 'unit', unit, maximumFractionDigits: 1 }).format(value / size);
  }
  return new Intl.NumberFormat(language, { style: 'unit', unit: 'byte' }).format(value);
}

export function section(id, title, children, attributes = {}) {
  return element('section', { class: 'account-section', id, 'aria-labelledby': `${id}-title`, ...attributes }, [
    element('h2', { class: 'block-heading', id: `${id}-title`, text: title }),
    ...children,
  ]);
}

// What happened, then what to try one step at a time with Next step (item CY); the code only on the details
// line (item DA). `shown` is a row of the message table ({ kind: 'row', id, detail }) or a string of this page
// ({ kind: 'local', key, values }). A row's `detail` joins its code, as `format-unsupported` names the
// contract it refused. `host` is the server's `host:port`, which decides the steps that apply; `command`
// names this block's Next step, unique on the screen.
export function messageBlock(shown, strings, language, { host = '', command = 'message.nextStep' } = {}) {
  if (!shown) return null;
  const row = shown.kind === 'row' ? accountMessage(shown.id, language, host) : null;
  const words = row
    ? { ...row, code: shown.detail ? `${row.code} - ${shown.detail}` : row.code }
    : { what: fill(strings[shown.key] ?? shown.key, shown.values), steps: [], code: shown.values?.code ?? '' };
  return noticeBar({
    className: 'account-message',
    tone: 'warning',
    glyphMeaning: 'status.warning',
    role: 'alert',
    children: [
      element('p', { class: 'account-message-what', text: words.what }),
      stepAdvice({ message: shown, steps: words.steps, className: 'account-message-advice', command, nextLabel: strings.accountNextStep }),
      words.code ? element('details', { class: 'account-message-details' }, [
        element('summary', { text: strings.accountDetails }),
        element('code', { dir: 'ltr', class: 'ltr-token', text: words.code }),
      ]) : null,
    ],
  });
}
