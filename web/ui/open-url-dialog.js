import { classifyMediaUrl } from '../app/media-url.js';
import { commandButton, dialogPanel, element } from './components.js';

// Open URL dialog (matrix row 78, F078; FMS_Win Main_Form.OpenUrl.vb).
// Keeps lastUrl in memory only (passed in by caller) so credentials are never persisted.

export function buildOpenUrlDialog({ initialUrl = '', strings, onSubmit, onCancel }) {
  const input = element('input', {
    id: 'open-url-input',
    type: 'url',
    class: 'text-field uk-input',
    dir: 'ltr',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: 'https://example.com/video.mp4',
    value: initialUrl,
  });
  const errorLine = element('p', { id: 'open-url-error', class: 'field-error', role: 'alert', hidden: true });

  const form = dialogPanel({
    tag: 'form',
    id: 'open-url-dialog',
    className: 'file-ops-dialog open-url-dialog',
    role: 'dialog',
    ariaModal: 'true',
    ariaLabel: strings.openUrlTitle,
    title: strings.openUrlTitle,
    width: 'narrow',
    body: [
      element('div', { class: 'local-field' }, [
        element('label', { for: 'open-url-input', text: strings.openUrlField }),
        input,
      ]),
      errorLine,
    ],
    answers: [
      commandButton({ id: 'openUrl.cancel', label: strings.cancel, rank: 'secondary', onActivate: onCancel }),
      commandButton({ id: 'openUrl.play', label: strings.openUrlPlay, rank: 'primary', attributes: { type: 'submit' } }),
    ],
    onEscape: onCancel,
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const verdict = classifyMediaUrl(input.value);
    if (!verdict.ok) {
      errorLine.hidden = false;
      errorLine.textContent = verdict.reason === 'native-protocol'
        ? strings.openUrlNativeOnly.replace('{scheme}', verdict.scheme)
        : strings.openUrlInvalid;
      input.setAttribute('aria-invalid', 'true');
      input.focus();
      return;
    }
    errorLine.hidden = true;
    input.removeAttribute('aria-invalid');
    onSubmit(verdict);
  });

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
  });

  return form;
}
