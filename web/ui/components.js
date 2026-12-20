// Shared controls of the page (BUTTONS, BOOLEAN-OPTION, COLLAPSIBLE-GROUP, the support-floor rule
// for an unavailable function, and Sza.UiKit.Web primitives). DOM only: callers pass strings and handlers.

const glyphBase = new URL('../vendor/icon-set/', import.meta.url);

export function element(tag, attributes = {}, children = []) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === undefined || value === null || value === false) continue;
    if (name === 'text') node.textContent = value;
    else if (name.startsWith('on') && typeof value === 'function') node.addEventListener(name.slice(2), value);
    else node.setAttribute(name, value === true ? '' : String(value));
  }
  for (const child of children) {
    if (child !== null && child !== undefined && child !== false) node.append(child);
  }
  return node;
}

// Isolates technical LTR text (filenames, paths, URLs, connection strings, fingerprints, logs)
// inside RTL layouts so neutral edges and punctuation never scramble.
export function ltrToken(text, { tag = 'bdi', className = '', id = null, attributes = {} } = {}) {
  const classes = tag === 'bdi' ? className : ['ltr-token', className].filter(Boolean).join(' ');
  return element(tag, { id, class: classes || null, dir: 'ltr', text, ...attributes });
}

// A monochrome ICON-SET glyph drawn in currentColor via Sza.UiKit.Web .gi mask, with --gi SVG fallback
// for product-specific meanings not yet in glyphs.css. Decorative; the caption names it.
export function glyph(meaning) {
  const slug = String(meaning || '').replaceAll('.', '-');
  const node = element('span', { class: `glyph gi gi-${slug}`, 'aria-hidden': 'true', 'data-glyph': meaning });
  node.style.setProperty('--gi', `url("${new URL(`${meaning}.svg`, glyphBase).href}")`);
  return node;
}

// Swaps the leading glyph of a command in the same update as its caption (Play to Pause).
export function setCommandGlyph(control, meaning) {
  const current = control.querySelector(':scope > .glyph');
  if (!current || current.dataset.glyph === meaning) return;
  current.replaceWith(glyph(meaning));
}

const markBase = new URL('../vendor/exchange-mark/', import.meta.url);

// The exchange server's mark (EXCHANGE-MARK): the vendored picture, never tinted or redrawn.
// size is in CSS px at scale 1; the drawing follows the resolved size - flat up to 32 px, faceted
// above, never below 16 px. In forced colours the one-tone glyph in the theme's foreground takes
// its place (rule 3). label is the term of DEVICE-EXCHANGE item CW for an image-only mark; an
// empty label makes it decoration beside a visible name.
export function exchangeMark({ size = 24, scale = 1, label = '' } = {}) {
  const resolved = Math.max(16, Math.round(size * scale));
  const file = resolved > 32 ? 'svg/exchange-mark.svg' : 'svg/exchange-mark-small.svg';
  const holder = element('span', {
    class: 'exchange-mark',
    role: label ? 'img' : null,
    'aria-label': label || null,
    'aria-hidden': label ? null : 'true',
    'data-mark-drawing': resolved > 32 ? 'faceted' : 'flat',
  }, [
    element('img', { class: 'exchange-mark-art', src: new URL(file, markBase).href, alt: '', width: resolved, height: resolved, draggable: 'false' }),
    glyph('source.exchange-server'),
  ]);
  holder.style.setProperty('--mark-size', `${resolved}px`);
  return holder;
}

// One command: a stable id, one caption, one handler for every route that invokes it.
// A compact command keeps its accessible name and pointer tooltip even when CSS hides the caption.
export function commandButton({ id, label, glyphMeaning, rank = 'ordinary', iconOnly = false, compact = false, onActivate, attributes = {} }) {
  const { class: extraClass, ...restAttributes } = attributes;
  const normalizedRank = rank === 'danger' ? 'destructive' : rank;
  const ukRank = normalizedRank === 'secondary' ? 'uk-btn-flat'
    : normalizedRank === 'primary' ? 'uk-btn-primary'
      : normalizedRank === 'destructive' ? 'uk-btn-destructive'
        : '';
  const toggleClass = restAttributes['aria-pressed'] !== undefined ? 'uk-btn-toggle' : '';
  const classes = [
    'command',
    `command-${rank}`,
    rank === 'danger' ? 'command-destructive' : '',
    'uk-btn',
    ukRank,
    toggleClass,
    iconOnly ? 'command-icon uk-btn-icon' : '',
    // Glyph-only on a narrow pointer layout only; a command without a glyph never takes it.
    compact && glyphMeaning ? 'command-compact' : '',
    extraClass || '',
  ].filter(Boolean).join(' ');
  const button = element('button', {
    type: 'button',
    class: classes,
    'data-command': id,
    'aria-label': iconOnly ? label : null,
    title: iconOnly || compact ? label : null,
    'data-uk-tip': iconOnly ? label : null,
    ...restAttributes,
  }, [
    glyphMeaning ? glyph(glyphMeaning) : null,
    element('span', { class: 'command-caption', text: label }),
  ]);
  if (onActivate) {
    button.addEventListener('click', (event) => {
      if (button.getAttribute('aria-disabled') === 'true') return;
      onActivate(event);
    });
  }
  return button;
}

// A boolean preference: native checkbox at reading start, the heading (glyph and name) as its
// label, the explanation below, the optional help target outside the label.
export function booleanRow({ id, label, glyphMeaning, explanation, checked = false, disabled = false, onChange, helpLabel, onHelp }) {
  const inputId = `${id}-input`;
  const explanationId = explanation ? `${id}-explanation` : null;
  const input = element('input', {
    type: 'checkbox',
    id: inputId,
    class: 'boolean-check uk-checkbox',
    'aria-describedby': explanationId,
  });
  input.checked = checked === true;
  input.disabled = disabled === true;
  if (onChange) input.addEventListener('change', () => onChange(input.checked));
  const heading = element('div', { class: 'boolean-heading' }, [
    element('label', { for: inputId, class: 'boolean-label uk-check' }, [
      glyphMeaning ? glyph(glyphMeaning) : null,
      element('span', { text: label }),
    ]),
    onHelp ? commandButton({ id: `${id}.help`, label: helpLabel, glyphMeaning: 'app.help', iconOnly: true, rank: 'secondary', onActivate: onHelp }) : null,
  ]);
  return element('div', { class: 'boolean-row', 'data-option': id }, [
    input,
    element('div', { class: 'boolean-cell' }, [
      heading,
      explanation ? element('p', { id: explanationId, class: 'explanation', text: explanation }) : null,
    ]),
  ]);
}

// A topic group: the whole header toggles once, the state triangle sits at reading start, a
// collapsed body takes no space and no focus.
export function topicGroup({ id, title, expanded = true, onToggle, body = [] }) {
  const bodyId = `${id}-body`;
  const header = element('button', {
    type: 'button',
    class: 'group-header uk-group-head',
    'aria-expanded': expanded ? 'true' : 'false',
    'aria-controls': bodyId,
  }, [
    element('span', { class: 'group-marker uk-tri', 'aria-hidden': 'true' }),
    element('span', { class: 'group-caption uk-group-title', text: title }),
  ]);
  const content = element('div', { id: bodyId, class: 'group-body uk-group-body', hidden: !expanded }, body);
  const section = element('section', {
    class: 'topic-group uk-group',
    'data-group': id,
    'data-open': expanded ? '' : null,
  }, [
    element('h3', { class: 'group-heading' }, [header]),
    content,
  ]);
  header.addEventListener('click', () => {
    const next = header.getAttribute('aria-expanded') !== 'true';
    header.setAttribute('aria-expanded', next ? 'true' : 'false');
    content.hidden = !next;
    if (next) section.setAttribute('data-open', '');
    else section.removeAttribute('data-open');
    if (onToggle) onToggle(next);
  });
  return section;
}

// An exclusive choice: a fieldset of native radio buttons; options carry their own `lang` when
// they are endonyms.
export function choiceGroup({ id, legend, hint, options, value, onChange }) {
  const hintId = hint ? `${id}-hint` : null;
  const rows = options.map((option) => {
    const input = element('input', { type: 'radio', class: 'uk-radio', name: id, value: option.value, id: `${id}-${option.value}` });
    input.checked = option.value === value;
    input.addEventListener('change', () => {
      if (input.checked && onChange) onChange(option.value);
    });
    return element('label', { class: 'choice-option', for: `${id}-${option.value}`, lang: option.lang }, [
      input,
      element('span', { text: option.label }),
    ]);
  });
  return element('fieldset', { class: 'choice-group uk-radio-set', 'data-choice': id, 'aria-describedby': hintId }, [
    element('legend', { class: 'choice-legend uk-radio-set-caption', text: legend }),
    hint ? element('p', { id: hintId, class: 'explanation', text: hint }) : null,
    element('div', { class: 'choice-options' }, rows),
  ]);
}

// The support-floor rule: a function this browser cannot run stays visible and focusable,
// is marked disabled, and carries one line saying what is unavailable and why.
export function markUnavailable(control, reason) {
  const reasonId = `${control.id || control.dataset.command || 'control'}-unavailable`;
  control.setAttribute('aria-disabled', 'true');
  control.classList.add('is-unavailable');
  const described = control.getAttribute('aria-describedby');
  control.setAttribute('aria-describedby', described ? `${described} ${reasonId}` : reasonId);
  const block = (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  control.addEventListener('click', block, true);
  const line = element('p', { id: reasonId, class: 'unavailable-reason' }, [element('span', { text: reason })]);
  const wrapper = element('div', { class: 'unavailable' });
  if (control.parentNode) control.parentNode.replaceChild(wrapper, control);
  wrapper.append(control, line);
  return wrapper;
}

// Neighbouring commands that share one reason (BUTTONS section 3 rule 4): each control stays in its place in
// the row - no wrapper, so the row does not break - is marked aria-disabled, is focusable, carries the reason in
// its tooltip for pointer users and points at one shared status line through aria-describedby. The caller places
// the returned line after the group. A command with its own reason keeps markUnavailable. Returns null when
// no control is given.
let groupReasonCounter = 0;
export function markUnavailableGroup(controls, reason) {
  const list = [controls].flat().filter(Boolean);
  if (!list.length) return null;
  groupReasonCounter += 1;
  const reasonId = `unavailable-group-${groupReasonCounter}`;
  const block = (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  for (const control of list) {
    control.setAttribute('aria-disabled', 'true');
    control.classList.add('is-unavailable');
    const described = control.getAttribute('aria-describedby');
    control.setAttribute('aria-describedby', described ? `${described} ${reasonId}` : reasonId);
    const named = control.getAttribute('title');
    control.setAttribute('title', named ? `${named}: ${reason}` : reason);
    control.addEventListener('click', block, true);
  }
  return element('p', { id: reasonId, class: 'unavailable-reason unavailable-group-reason' }, [element('span', { text: reason })]);
}

// Kit setting row (UI-11 / UI-12): caption column + editor + optional explanation + optional state line.
export function settingRow({
  id = null,
  label,
  labelFor = null,
  control,
  hint = '',
  stateText = '',
  stateTone = 'info',
  wide = false,
  dependent = false,
  disabled = false,
  className = '',
}) {
  const classes = [
    'uk-row',
    wide ? 'uk-row-wide' : '',
    dependent ? 'uk-row-dependent' : '',
    className,
  ].filter(Boolean).join(' ');
  const caption = labelFor
    ? element('label', { class: 'uk-row-caption', for: labelFor, text: label })
    : element('span', { class: 'uk-row-caption', text: label });
  const editor = element('div', { class: 'uk-row-editor' }, Array.isArray(control) ? control : [control]);
  const stateGlyph = stateTone === 'error' ? 'status.error'
    : stateTone === 'warning' ? 'status.warning'
      : stateTone === 'success' ? 'status.ok'
        : stateTone === 'lock' ? 'status.locked'
          : 'app.info';
  return element('div', {
    id,
    class: classes,
    'data-disabled': disabled ? '' : null,
    'data-state': stateTone === 'error' && stateText ? 'error' : null,
  }, [
    caption,
    editor,
    hint ? element('p', { class: 'uk-row-desc', text: hint }) : null,
    stateText ? element('div', { class: 'uk-row-state', role: 'status' }, [glyph(stateGlyph), element('span', { text: stateText })]) : null,
  ]);
}

const NOTICE_GLYPHS = Object.freeze({
  info: 'app.info',
  success: 'status.ok',
  warning: 'status.warning',
  error: 'status.error',
  lock: 'status.locked',
});

// Kit feedback / status bar (UI-30 / UI-31): start-side tone bar, status glyph, message text, actions.
export function noticeBar({
  id = null,
  className = '',
  tone = 'info',
  glyphMeaning = null,
  text = '',
  children = [],
  actions = [],
  role = 'status',
  ariaLabel = null,
  hidden = false,
}) {
  const toneClass = NOTICE_GLYPHS[tone] ? `uk-notice-${tone}` : 'uk-notice-info';
  const body = children.length ? children : (text ? [element('span', { text })] : []);
  return element('div', {
    id,
    class: ['uk-notice', toneClass, className].filter(Boolean).join(' '),
    role,
    'aria-label': ariaLabel,
    hidden,
  }, [
    glyph(glyphMeaning || NOTICE_GLYPHS[tone] || 'app.info'),
    element('div', { class: 'uk-notice-text' }, body),
    ...actions,
  ]);
}

function markAnswerButtons(buttons) {
  for (const btn of buttons) {
    if (btn && btn.classList) btn.classList.add('uk-btn-answer');
  }
}

// Unified native <dialog> host (UI-37..UI-40): caption bar, scrollable body, end-aligned answer row.
export function openNativeDialog({
  root,
  className = '',
  title = '',
  titleId = null,
  describedBy = null,
  ariaLabel = null,
  body = [],
  answers = [],
  onSubmit = null,
  width = 'medium',
  onClose = null,
  initialFocus = null,
}) {
  const effectiveTitleId = title ? (titleId || 'uk-dialog-title') : titleId;
  const dialog = element('dialog', {
    class: ['uk-dialog', className].filter(Boolean).join(' '),
    'data-width': width,
    'aria-labelledby': effectiveTitleId,
    'aria-describedby': describedBy,
    'aria-label': effectiveTitleId ? null : ariaLabel,
  });
  markAnswerButtons(answers);
  const caption = title
    ? element('div', { class: 'uk-dialog-caption' }, [element('span', { id: effectiveTitleId, class: 'uk-dialog-title', text: title })])
    : null;
  const bodyNode = element('div', { class: 'uk-dialog-body' }, body);
  const answerRow = answers.length ? element('div', { class: 'uk-answer-row command-row' }, answers) : null;

  if (onSubmit) {
    const form = element('form', { class: 'uk-dialog-form account-form', novalidate: true }, [bodyNode, answerRow]);
    form.addEventListener('submit', onSubmit);
    if (caption) dialog.append(caption);
    dialog.append(form);
  } else {
    if (caption) dialog.append(caption);
    dialog.append(bodyNode);
    if (answerRow) dialog.append(answerRow);
  }

  let closed = false;
  function finishClose() {
    if (closed) return;
    closed = true;
    dialog.remove?.();
    onClose?.();
  }
  function close() {
    if (typeof dialog.close === 'function') {
      if (dialog.open || dialog.getAttribute('open') !== null) dialog.close();
      else finishClose();
    } else {
      dialog.removeAttribute('open');
      finishClose();
    }
  }
  dialog.addEventListener('close', finishClose);
  root.append(dialog);
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  const focusTarget = initialFocus || answers[0];
  focusTarget?.focus?.();
  return { dialog, close };
}

// Unified in-page dialog panel for role="dialog" / role="alertdialog" overlays (UI-37..UI-40).
export function dialogPanel({
  tag = 'section',
  id = null,
  className = '',
  role = 'dialog',
  ariaModal = 'true',
  ariaLabel = null,
  ariaLabelledBy = null,
  title = '',
  titleId = null,
  body = [],
  answers = [],
  width = 'medium',
  onEscape = null,
  attributes = {},
}) {
  markAnswerButtons(answers);
  const caption = title
    ? element('div', { class: 'uk-dialog-caption' }, [element('span', { id: titleId, class: 'uk-dialog-title', text: title })])
    : null;
  const bodyNode = element('div', { class: 'uk-dialog-body' }, body);
  const answerRow = answers.length ? element('div', { class: 'uk-answer-row command-row' }, answers) : null;
  const panel = element(tag, {
    id,
    class: ['uk-dialog', className].filter(Boolean).join(' '),
    role,
    'aria-modal': ariaModal,
    'aria-label': ariaLabel,
    'aria-labelledby': ariaLabelledBy,
    'data-width': width,
    ...attributes,
  }, [caption, bodyNode, answerRow]);
  if (onEscape) {
    panel.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onEscape(event);
      }
    });
  }
  return panel;
}

// Sza.UiKit.Web <sza-dialog> Custom Element overlay wrapper (UI-37..UI-40).
export function szaDialogOverlay({ id = null, title = '', body = [], answers = [], width = 'medium', onClose = null }) {
  markAnswerButtons(answers);
  const panel = dialogPanel({
    tag: 'div',
    className: '',
    role: 'dialog',
    ariaModal: 'true',
    ariaLabel: title || null,
    title,
    body,
    answers,
    width,
  });
  const overlay = element('sza-dialog', { id, class: 'uk-dialog-overlay' }, [panel]);
  if (onClose) {
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) onClose();
    });
  }
  return overlay;
}

// Sza.UiKit.Web <sza-copy> Custom Element copy box (UI-15).
export function copyBox({ value, id = null }) {
  return element('sza-copy', { id, class: 'uk-copy', value });
}

// Sza.UiKit.Web <sza-menu> Custom Element dropdown menu (UI-23).
export function actionMenu({ id, label, glyphMeaning = 'nav.more', items = [] }) {
  const opener = commandButton({
    id,
    label,
    glyphMeaning,
    rank: 'secondary',
    attributes: { 'data-menu-open': '' },
  });
  const listItems = items.map((item) => {
    if (item.separator) return element('li', { 'data-separator': '' });
    const rowBtn = element('button', {
      type: 'button',
      onclick: item.onActivate,
    }, [
      item.glyphMeaning ? glyph(item.glyphMeaning) : null,
      element('span', { text: item.label }),
      item.shortcut ? element('span', { class: 'uk-menu-key', text: item.shortcut }) : null,
    ]);
    return element('li', { 'data-destructive': item.destructive ? '' : null }, [rowBtn]);
  });
  return element('sza-menu', { class: 'uk-menu' }, [
    opener,
    element('ul', { class: 'uk-menu-list', role: 'menu' }, listItems),
  ]);
}

// Sza.UiKit.Web columned list frame + empty placeholder (UI-25..UI-28).
export function dataList({ id = null, className = '', ariaLabel = null, columns = [], rows = [], emptyText = '', emptyAction = null }) {
  if (rows.length === 0) {
    return element('div', { id, class: ['uk-list-frame', className].filter(Boolean).join(' ') }, [
      element('div', { class: 'uk-empty' }, [
        element('span', { text: emptyText }),
        emptyAction,
      ]),
    ]);
  }
  const head = element('tr', {}, columns.map((col) => element('th', {
    class: col.numeric ? 'uk-num' : (col.state ? 'uk-cell-state' : null),
    text: col.label ?? '',
  })));
  const bodyRows = rows.map((row) => element('tr', {
    'data-selected': row.selected ? '' : null,
    'data-focused': row.focused ? '' : null,
  }, columns.map((col, idx) => element('td', {
    class: col.numeric ? 'uk-num' : (col.state ? 'uk-cell-state' : null),
    text: typeof row.cells?.[idx] === 'string' ? row.cells[idx] : null,
  }, typeof row.cells?.[idx] === 'string' ? [] : [row.cells?.[idx]]))));
  return element('div', { id, class: ['uk-list-frame', className].filter(Boolean).join(' ') }, [
    element('table', { class: 'uk-list', 'aria-label': ariaLabel }, [
      element('thead', {}, [head]),
      element('tbody', {}, bodyRows),
    ]),
  ]);
}
