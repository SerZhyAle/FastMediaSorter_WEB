import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function matchesSingleSelector(node, sel) {
  if (sel === '*') return true;
  if (sel === 'dialog[open]') return node.tagName === 'DIALOG' && node.open === true;
  if (sel === 'input[type="checkbox"]') return node.tagName === 'INPUT' && node.type === 'checkbox';
  if (sel === 'input[type="range"]') return node.tagName === 'INPUT' && node.type === 'range';
  if (sel === '[disabled]') return node.disabled === true;
  const attrMatch = sel.match(/^\[([a-z0-9-]+)="(.+)"\]$/i);
  if (attrMatch) {
    return node.getAttribute(attrMatch[1]) === attrMatch[2].replace(/\\(.)/g, '$1');
  }
  const classAttr = sel.match(/^\.([a-z0-9_-]+)\[([a-z0-9-]+)="(.+)"\]$/i);
  if (classAttr) {
    return node.classList.contains(classAttr[1])
      && node.getAttribute(classAttr[2]) === classAttr[3].replace(/\\(.)/g, '$1');
  }
  if (sel.startsWith('#')) return node.id === sel.slice(1).replace(/\\(.)/g, '$1');
  if (sel.startsWith('.')) return node.classList.contains(sel.slice(1));
  return node.tagName === sel.toUpperCase();
}

function matchesSelector(node, sel) {
  const tokens = sel.trim().match(/(?:\[[^\]]*\]|\S)+/g) ?? [];
  if (tokens.length === 0) return false;
  if (tokens.length === 1) return matchesSingleSelector(node, tokens[0]);
  if (!matchesSingleSelector(node, tokens[tokens.length - 1])) return false;
  let cur = node.parentNode;
  let idx = tokens.length - 2;
  while (cur && idx >= 0) {
    if (cur.nodeType === 1 && matchesSingleSelector(cur, tokens[idx])) idx -= 1;
    cur = cur.parentNode;
  }
  return idx < 0;
}

function makeDom() {
  const doc = {
    activeElement: null,
    createTextNode(text) {
      return { nodeType: 3, textContent: String(text ?? ''), parentNode: null };
    },
    createElement(tag) {
      const attrs = new Map();
      const listeners = new Map();
      const children = [];
      const styleMap = new Map();
      let hiddenProp = false;
      let disabledProp = false;
      let valueProp = '';
      const el = {
        nodeType: 1,
        tagName: String(tag).toUpperCase(),
        children,
        parentNode: null,
        ownerDocument: doc,
        dataset: {},
        get hidden() {
          return hiddenProp;
        },
        set hidden(v) {
          hiddenProp = Boolean(v);
          if (hiddenProp) attrs.set('hidden', '');
          else attrs.delete('hidden');
        },
        get disabled() {
          return disabledProp;
        },
        set disabled(v) {
          disabledProp = Boolean(v);
          if (disabledProp) attrs.set('disabled', '');
          else attrs.delete('disabled');
        },
        get value() {
          if (el.tagName === 'SELECT' && !valueProp) {
            const selOpt = el.querySelectorAll('option').find((o) => o.selected && !o.disabled);
            return selOpt ? selOpt.value : '';
          }
          return valueProp;
        },
        set value(v) {
          valueProp = String(v ?? '');
          if (el.tagName === 'SELECT') {
            for (const opt of el.querySelectorAll('option')) {
              opt.selected = opt.value === valueProp;
            }
          }
        },
        get options() {
          return el.querySelectorAll('option');
        },
        style: {
          setProperty(k, v) { styleMap.set(k, String(v)); },
          getPropertyValue(k) { return styleMap.get(k) ?? ''; },
        },
        classList: {
          add(...cls) {
            const cur = new Set(String(attrs.get('class') ?? '').split(/\s+/).filter(Boolean));
            for (const c of cls) cur.add(c);
            attrs.set('class', [...cur].join(' '));
          },
          toggle(c, force) {
            const cur = new Set(String(attrs.get('class') ?? '').split(/\s+/).filter(Boolean));
            const on = force !== undefined ? Boolean(force) : !cur.has(c);
            if (on) cur.add(c); else cur.delete(c);
            attrs.set('class', [...cur].join(' '));
            return on;
          },
          contains(c) {
            return String(attrs.get('class') ?? '').split(/\s+/).filter(Boolean).includes(c);
          },
        },
        setAttribute(name, value) {
          const val = String(value);
          attrs.set(name, val);
          if (name === 'id') el.id = val;
          else if (name === 'type') el.type = val;
          else if (name === 'value') valueProp = val;
          else if (name === 'open') el.open = true;
          else if (name === 'hidden') hiddenProp = true;
          else if (name === 'disabled') disabledProp = true;
          else if (name === 'selected') el.selected = true;
          else if (name.startsWith('data-')) {
            const key = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            el.dataset[key] = val;
          }
        },
        getAttribute(name) {
          return attrs.has(name) ? attrs.get(name) : null;
        },
        removeAttribute(name) {
          attrs.delete(name);
          if (name === 'open') el.open = false;
          else if (name === 'hidden') hiddenProp = false;
          else if (name === 'disabled') disabledProp = false;
          else if (name === 'selected') el.selected = false;
        },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        dispatchEvent(event) {
          const ev = event ?? { type: '' };
          if (!ev.currentTarget) ev.currentTarget = el;
          for (const fn of listeners.get(ev.type) ?? []) fn(ev);
          return true;
        },
        click() {
          if (disabledProp) return;
          if (el.tagName === 'INPUT' && el.type === 'checkbox') el.checked = !el.checked;
          el.dispatchEvent({ type: 'click', currentTarget: el, preventDefault() {}, stopImmediatePropagation() {} });
          if (el.tagName === 'BUTTON' && el.type === 'submit') {
            let cur = el.parentNode;
            while (cur && cur.tagName !== 'FORM') cur = cur.parentNode;
            if (cur) cur.dispatchEvent({ type: 'submit', currentTarget: cur, preventDefault() {} });
          }
        },
        focus() { doc.activeElement = el; },
        showModal() { el.setAttribute('open', ''); },
        close() {
          el.removeAttribute('open');
          el.dispatchEvent({ type: 'close', currentTarget: el });
        },
        append(...nodes) {
          for (const n of nodes) {
            if (n === null || n === undefined || n === false) continue;
            if (n.parentNode && Array.isArray(n.parentNode.children)) {
              const idx = n.parentNode.children.indexOf(n);
              if (idx >= 0) n.parentNode.children.splice(idx, 1);
            }
            n.parentNode = el;
            children.push(n);
          }
        },
        remove() {
          if (el.parentNode && Array.isArray(el.parentNode.children)) {
            const idx = el.parentNode.children.indexOf(el);
            if (idx >= 0) el.parentNode.children.splice(idx, 1);
          }
          el.parentNode = null;
        },
        replaceChildren(...nodes) {
          for (const c of children) c.parentNode = null;
          children.length = 0;
          el.append(...nodes);
        },
        contains(target) {
          if (target === el) return true;
          return children.some((c) => c.contains?.(target));
        },
        get textContent() {
          if (el._text !== undefined) return el._text;
          return children.map((c) => c.textContent ?? '').join('');
        },
        set textContent(v) {
          children.length = 0;
          el._text = String(v ?? '');
        },
        querySelectorAll(selector) {
          const out = [];
          const parts = selector.split(',').map((s) => s.trim());
          const visit = (node) => {
            for (const c of node.children ?? []) {
              if (c.nodeType === 1) {
                if (parts.some((p) => matchesSelector(c, p))) out.push(c);
                visit(c);
              }
            }
          };
          visit(el);
          return out;
        },
        querySelector(selector) {
          return el.querySelectorAll(selector)[0] ?? null;
        },
      };
      return el;
    },
  };
  return doc;
}

const dom = makeDom();
globalThis.document = dom;
globalThis.CSS = { escape: (s) => String(s).replace(/[^A-Za-z0-9_-]/g, (ch) => `\\${ch}`) };

const { surfaces, surfaceById, surfaceForRoute } = await import('../web/app/surfaces.js');
const { getStrings, missingKeys } = await import('../web/app/strings.js');
const { getAccountStrings } = await import('../web/app/account-strings.js');
const { getExternalControlStrings } = await import('../web/app/external-control-strings.js');
const { helpEntries, resolveHelp } = await import('../web/app/help.js');
const { helpText, missingHelpTexts } = await import('../web/app/help-text.js');
const { buildFrame } = await import('../web/ui/shell.js');
const { createDirectoryModel } = await import('../web/app/directory.js');
const {
  commandTimeoutMs,
  createRemoteControlSession,
  effectiveAskTimeoutSeconds,
} = await import('../web/app/remote-control-session.js');
const { toBase64Url } = await import('../web/data/e2e/bytes.js');
const { boxContext, openBox, sealBox } = await import('../web/data/e2e/sealed-box.js');
const {
  argLabel,
  buildPanelModel,
  exchangeServerHost,
  filterVisibleArgs,
  firstSentenceOneLine,
  formatDeviceStateLine,
  sanitizeControllerSelfName,
  splitVerbArgs,
} = await import('../web/app/external-control-panel.js');
const {
  createExternalControlView,
  formatHistoryLine,
  outcomeLabel,
  parseVerbArgs,
  presenceText,
  transportLabel,
  verbSummary,
  waitingText,
} = await import('../web/ui/external-control-view.js');

const checks = [];
async function check(name, fn) {
  await fn();
  checks.push(name);
}

function allStrings(lang) {
  return { ...getStrings(lang), ...getAccountStrings(lang), ...getExternalControlStrings(lang) };
}

await check('surface registry registers #/external-control as work surface', () => {
  const s = surfaceById('external-control');
  assert.ok(s);
  assert.equal(s.route, '#/external-control');
  assert.equal(s.kind, 'work');
  assert.equal(s.titleKey, 'externalControl');
  assert.equal(s.helpTopic, 'external-control');
  assert.equal(surfaceForRoute('#/external-control')?.id, 'external-control');
});

await check('strings pass parity and match WINDOW.md 0.20 sections 1 and 6 verbatim', () => {
  assert.deepEqual(missingKeys(), []);
  assert.equal(getStrings('en').externalControl, 'External control');
  assert.equal(getStrings('ru').externalControl, 'Внешнее управление');
  assert.equal(getStrings('uk').externalControl, 'Зовнішнє керування');
  assert.equal(getStrings('ru').externalControlC1Empty, 'Пока ни одно устройство вашего аккаунта не принимает команды. На том устройстве откройте внешнее управление и включите приём команд.');
  assert.equal(getStrings('uk').externalControlC1Empty, 'Поки жоден пристрій вашого акаунта не приймає команди. На тому пристрої відкрийте зовнішнє керування й увімкніть приймання команд.');
  assert.equal(getStrings('en').externalControlWaiting, 'Waiting for the answer..');
  assert.equal(getStrings('ru').externalControlWaiting, 'Ждём ответа..');
  assert.equal(getStrings('uk').externalControlWaiting, 'Чекаємо на відповідь..');
  assert.equal(getStrings('ru').externalControlC3Empty, 'Команды ещё не отправлялись.');
  assert.equal(getStrings('uk').externalControlC3Empty, 'Команди ще не надсилалися.');

  const en = allStrings('en');
  const ru = allStrings('ru');
  const uk = allStrings('uk');

  for (const [key, expEn, expRu, expUk] of [
    ['externalControlSendTitleNamed', '{action}: {deviceName}?', '{action}: {deviceName}?', '{action}: {deviceName}?'],
    ['externalControlSendClassLeaves', 'Commands that send your data off the device', 'Команды, которые отправляют ваши данные с устройства', 'Команди, що надсилають ваші дані з пристрою'],
    ['externalControlSendClassDevicePower', "Commands that control the device's power and screen", 'Команды, которые управляют питанием и экраном устройства', 'Команди, що керують живленням і екраном пристрою'],
    ['externalControlSendClassRunsCode', 'Commands that run your terminal text on the device', 'Команды, которые выполняют ваш текст терминала на устройстве', 'Команди, що виконують ваш текст терміналу на пристрої'],
    ['externalControlSendRestartAfterSignIn', 'After the restart it is out of reach until somebody signs in on it.', 'После перезагрузки устройство будет недоступно, пока на нём кто-нибудь не войдёт в систему.', 'Після перезавантаження пристрій буде недоступний, доки на ньому хтось не ввійде в систему.'],
    ['externalControlStateConnectedTo', 'connected to {server}', 'подключено к {server}', "під'єднано до {server}"],
    ['externalControlGroupSound', 'Sound', 'Звук', 'Звук'],
    ['externalControlGroupScreen', 'Screen', 'Экран', 'Екран'],
    ['externalControlGroupPower', 'Power', 'Питание', 'Живлення'],
    ['externalControlGroupFind', 'Find and notify', 'Найти и сообщить', 'Знайти й сповістити'],
    ['externalControlGroupBroadcasts', 'Broadcasts', 'Трансляции', 'Трансляції'],
    ['externalControlGroupShares', 'Shared folders', 'Общие папки', 'Спільні теки'],
    ['externalControlGroupSchedule', 'Schedule', 'Расписание', 'Розклад'],
    ['externalControlGroupTerminal', 'Terminal', 'Терминал', 'Термінал'],
    ['externalControlMore', 'More', 'Ещё', 'Ще'],
    ['externalControlNotAllowedThere', 'Not allowed on that device: {n}', 'Не разрешено на том устройстве: {n}', 'Не дозволено на тому пристрої: {n}'],
    ['externalControlFieldTitle', 'Title', 'Заголовок', 'Заголовок'],
    ['externalControlFieldText', 'Text', 'Текст', 'Текст'],
    ['externalControlFieldMinutes', 'Minutes', 'Минут', 'Хвилин'],
    ['externalControlFieldSeconds', 'Seconds', 'Секунд', 'Секунд'],
    ['externalControlFieldDelaySeconds', 'In, seconds', 'Через, секунд', 'Через, секунд'],
    ['externalControlFieldFolder', 'Folder on that device', 'Папка на том устройстве', 'Тека на тому пристрої'],
    ['externalControlFieldFor', 'For whom', 'Для кого', 'Для кого'],
    ['externalControlFieldCommand', 'Command', 'Команда', 'Команда'],
    ['externalControlFieldQuestion', 'Question', 'Вопрос', 'Запитання'],
    ['externalControlFieldOptions', 'Answers', 'Варианты ответа', 'Варіанти відповіді'],
    ['externalControlFieldTimeoutSeconds', 'Wait, seconds', 'Ждать, секунд', 'Чекати, секунд'],
  ]) {
    assert.equal(en[key], expEn, `EN ${key}`);
    assert.equal(ru[key], expRu, `RU ${key}`);
    assert.equal(uk[key], expUk, `UK ${key}`);
  }

  for (const [verb, expEn, expRu, expUk] of [
    ['device media-control', 'Previous, Pause, Next, Stop', 'Назад, Пауза, Дальше, Стоп', 'Назад, Пауза, Далі, Стоп'],
    ['device volume-set', 'Volume', 'Громкость', 'Гучність'],
    ['device brightness-set', 'Brightness', 'Яркость', 'Яскравість'],
    ['device screen-off', 'Turn the screen off', 'Выключить экран', 'Вимкнути екран'],
    ['device keep-awake', 'Keep awake', 'Не давать уснуть', 'Не давати заснути'],
    ['device flashlight', 'Flashlight', 'Фонарик', 'Ліхтарик'],
    ['device power-cancel', 'Cancel it', 'Отменить', 'Скасувати'],
    ['device lock', 'Lock', 'Заблокировать', 'Заблокувати'],
    ['device sleep', 'Sleep', 'Сон', 'Сон'],
    ['device hibernate', 'Hibernate', 'Гибернация', 'Гібернація'],
    ['device restart', 'Restart', 'Перезагрузить', 'Перезавантажити'],
    ['device shutdown', 'Shut down', 'Выключить', 'Вимкнути'],
    ['device ring', 'Ring', 'Подать звонок', 'Подзвонити'],
    ['device notify', 'Show a message', 'Показать сообщение', 'Показати повідомлення'],
    ['device ask', 'Ask a question', 'Задать вопрос', 'Поставити запитання'],
    ['device ask-cancel', 'Withdraw question', 'Снять вопрос', 'Зняти запитання'],
    ['device screenshot', 'Screenshot', 'Снимок экрана', 'Знімок екрана'],
    ['device dnd-set', 'Do not disturb', 'Не беспокоить', 'Не турбувати'],
    ['show', 'Show the window', 'Показать окно', 'Показати вікно'],
    ['quit', 'Close the program', 'Закрыть программу', 'Закрити програму'],
    ['broadcast list', 'Show', 'Показать', 'Показати'],
    ['broadcast stop', 'Stop', 'Остановить', 'Зупинити'],
    ['share list', 'Show', 'Показать', 'Показати'],
    ['share add', 'Share a folder', 'Открыть доступ', 'Відкрити доступ'],
    ['share remove', 'Stop sharing', 'Закрыть доступ', 'Закрити доступ'],
    ['schedule list', 'Show', 'Показать', 'Показати'],
    ['schedule history', 'History', 'История', 'Історія'],
    ['schedule add', 'Add', 'Добавить', 'Додати'],
    ['schedule run', 'Run now', 'Запустить', 'Запустити'],
    ['schedule remove', 'Remove', 'Удалить', 'Вилучити'],
    ['resource list', 'Connected sources', 'Подключённые источники', "Під'єднані джерела"],
    ['device exec', 'Run a command', 'Выполнить команду', 'Виконати команду'],
  ]) {
    assert.equal(verbSummary({ name: verb, summary: 'Raw English summary' }, en), expEn, `EN ${verb}`);
    assert.equal(verbSummary({ name: verb, summary: 'Raw English summary' }, ru), expRu, `RU ${verb}`);
    assert.equal(verbSummary({ name: verb, summary: 'Raw English summary' }, uk), expUk, `UK ${verb}`);
  }

  for (const [outcome, expected] of [
    ['done', 'done'],
    ['accepted', 'accepted'],
    ['busy', 'busy'],
    ['failed', 'failed'],
    ['not-permitted', 'not allowed'],
    ['declined', 'declined'],
    ['expired', 'too late'],
    ['unknown-verb', 'no such command'],
    ['bad-argument', 'wrong arguments'],
    ['sealed-failed', 'could not be opened'],
    ['timeout', 'no answer in time'],
    ['power-cancelled', 'cancelled on the device'],
    ['no-reply', 'no reply'],
    ['ask-withdrawn', 'question withdrawn'],
  ]) {
    assert.equal(outcomeLabel({ outcome, status: 'failed' }, en), expected);
  }
  assert.equal(outcomeLabel({ outcome: 'no-reply', status: 'failed' }, ru), 'нет ответа');
  assert.equal(outcomeLabel({ outcome: 'no-reply', status: 'failed' }, uk), 'немає відповіді');
  assert.equal(outcomeLabel({ outcome: 'ask-withdrawn', status: 'refused' }, ru), 'вопрос снят');
  assert.equal(outcomeLabel({ outcome: 'ask-withdrawn', status: 'refused' }, uk), 'запитання знято');
});

await check('transport label and Drive waiting seam render per WINDOW.md 0.11 (W9)', () => {
  const en = getStrings('en');
  const ru = getStrings('ru');
  assert.equal(transportLabel({ transport: 'server' }, en), 'Exchange server');
  assert.equal(transportLabel({ transport: 'via-gd' }, en), 'via GD');
  assert.equal(transportLabel({ transport: 'server' }, ru), 'Сервер обмена');
  assert.equal(waitingText({ transport: 'server' }, en), 'Waiting for the answer..');
  assert.equal(waitingText({ transport: 'via-gd', gdDelayMinutes: 15 }, en), 'Waiting for the answer via GD, up to 15 min..');
  assert.equal(waitingText({ transport: 'via-gd', gdDelayMinutes: 1 }, ru), 'Ждём ответа через GD, до 1 мин..');
});

await check('shell.js places Settings item H action before About without switch or selection', () => {
  const strings = getStrings('en');
  const frame = buildFrame({
    surface: surfaceById('settings.general'),
    destinations: surfaces.filter((s) => s.kind === 'settings'),
    preferences: { theme: 'system', language: 'en', inputProfile: 'pointer', size: 1 },
    languageNames: { en: 'English' },
    sizeOptions: [{ value: 1, key: 'ordinary' }],
    drawerOpen: false,
  }, strings, {
    openExternalControl() {},
    closeSettings() {},
    toggleDrawer() {},
    openHelp() {},
  });
  const root = dom.createElement('div');
  root.append(...frame);
  const railItems = root.querySelectorAll('.rail-item');
  assert.equal(railItems[0].dataset.surface, 'settings.general');
  const buttonIndex = railItems.findIndex((item) => item.dataset.command === 'settings.externalControl');
  assert.ok(buttonIndex > 0, 'Settings item H action row present in the rail');
  assert.equal(railItems[buttonIndex].tagName, 'BUTTON');
  assert.equal(railItems[buttonIndex].getAttribute('aria-current'), null);
  assert.ok(railItems[buttonIndex].querySelector('.glyph[data-glyph="nav.go-to"]'));
  assert.equal(railItems[buttonIndex + 1].dataset.surface, 'settings.about');
  const railChecks = railItems.flatMap((item) => item.querySelectorAll('input[type="checkbox"]'));
  assert.equal(railChecks.length, 0, 'the Settings external-control entry carries no switch or selection');

  let closed = false;
  const workFrame = buildFrame({
    surface: surfaceById('external-control'),
    destinations: [],
    preferences: { size: 1 },
  }, strings, {
    closeExternalControl() { closed = true; },
    openHelp() {},
  });
  const workRoot = dom.createElement('div');
  workRoot.append(...workFrame);
  assert.equal(workRoot.querySelector('#page-title').textContent, 'External control');
  assert.equal(workRoot.querySelector('[data-command="app.settings"]'), null);
  assert.ok(workRoot.querySelector('[data-command="app.help"]'));
  workRoot.querySelector('[data-command="nav.back"]').click();
  assert.equal(closed, true);
});

await check('help-map.json, help.js, and help-text.js cover external-control and Settings action in EN/RU/UK', () => {
  const helpMap = JSON.parse(readFileSync(resolve('web/help/help-map.json'), 'utf8'));
  const resolved = resolveHelp(helpMap, 'external-control');
  assert.equal(resolved?.form, 'layer');
  assert.equal(resolved?.help, 'external-control');
  const ids = helpEntries.map((e) => e.id);
  for (const required of ['settings.externalControl', 'externalControl.devices', 'externalControl.commands', 'externalControl.history']) {
    assert.ok(ids.includes(required), `missing help entry ${required}`);
  }
  assert.deepEqual(missingHelpTexts(ids, ['en', 'ru', 'uk']), []);
  assert.ok(helpText('ru', 'externalControl.commands').length > 0);
});

await check('parseVerbArgs validates required strings, ints, bools, enums', () => {
  const en = allStrings('en');
  const verb = {
    name: 'edit',
    args: [
      { name: 'path', kind: 'path', required: true },
      { name: 'limit', kind: 'int', required: false, default: 5 },
      { name: 'dry', kind: 'bool', required: false, default: false },
      { name: 'mode', kind: 'enum', required: true, values: ['a', 'b'], default: 'a' },
    ],
  };
  const missing = parseVerbArgs(verb, { path: '', limit: 'abc' }, en);
  assert.equal(missing.ok, false);
  assert.equal(missing.errors.get('path'), en.externalControlArgRequired);
  assert.equal(missing.errors.get('limit'), en.externalControlArgInvalidInt);

  const good = parseVerbArgs(verb, { path: 'C:/tmp', limit: '12', dry: true, mode: 'b' }, en);
  assert.equal(good.ok, true);
  assert.deepEqual(good.args, { path: 'C:/tmp', limit: 12, dry: true, mode: 'b' });
});

await check('pure panel builder orders groups, omits meta verbs, sanitizes self-name, and places summary fallbacks last', () => {
  const en = allStrings('en');
  assert.equal(sanitizeControllerSelfName('Open in FastMediaSorter for Web', 'CyrFlip'), 'Open in CyrFlip');
  assert.equal(firstSentenceOneLine('Open main player window.\nSecond detail ignored.'), 'Open main player window');
  assert.equal(argLabel({ name: '--delay-seconds' }, en), 'In, seconds');
  assert.equal(argLabel({ name: 'folder', title: 'Target folder' }, en), 'Target folder');

  const panel = buildPanelModel([
    { name: 'commands', summary: 'List commands', risk: 'safe', args: [], remote: { confirm: 'grant' } },
    { name: 'status', summary: 'State', risk: 'safe', args: [], remote: { confirm: 'grant' } },
    { name: 'exchange status', summary: 'Exchange', risk: 'safe', args: [], remote: { confirm: 'grant' } },
    { name: 'device status', summary: 'Device', risk: 'safe', args: [], remote: { confirm: 'grant' } },
    { name: 'device volume-get', summary: 'Volume', risk: 'safe', args: [], remote: { confirm: 'grant' } },
    { name: 'device exec', summary: 'Exec', risk: 'runs-code', args: [{ name: 'command', kind: 'string', required: true }], remote: { confirm: 'grant', access: 'no-access' } },
    { name: 'legacy-own', summary: 'Fallback first sentence. Extra detail.', risk: 'safe', args: [], remote: { confirm: 'grant' } },
    { name: 'open-queue', summary: 'Long summary', risk: 'safe', args: [], remote: { confirm: 'grant', title: 'Open queue' } },
    { name: 'device sleep', summary: 'Sleep', risk: 'device-power', args: [], remote: { confirm: 'grant' } },
    { name: 'device power-cancel', summary: 'Cancel', risk: 'safe', args: [], remote: { confirm: 'grant' } },
    { name: 'device media-control', summary: 'Media', risk: 'safe', args: [], remote: { confirm: 'grant' } },
  ], {
    strings: en,
    targetProgramName: 'CyrFlip',
    powerCountdownActive: true,
  });

  assert.deepEqual(panel.groups.map((g) => g.id), ['g-sound', 'g-power', 'program']);
  assert.equal(panel.groups[1].items[0].verb.name, 'device power-cancel', 'device power-cancel stands first in g-power while active');
  assert.equal(panel.groups[2].title, 'CyrFlip', 'program group carries target program name');
  assert.deepEqual(panel.groups[2].items.map((i) => i.verb.name), ['open-queue', 'legacy-own'], 'summary fallback placed last in program group');
  assert.equal(panel.groups[2].items[1].label, 'Fallback first sentence');
  assert.deepEqual(panel.disallowed.map((d) => d.verb.name), ['device exec']);

  const stateLine = formatDeviceStateLine({
    statusData: { listening: true, cliVersion: '1.0' },
    exchangeStatusData: { connected: true },
    deviceStatusData: { battery: 80, screenOn: true, volume: 40 },
  }, en);
  assert.ok(stateLine.includes('Running'));
  assert.ok(stateLine.includes('Connected'));
  assert.ok(stateLine.includes('battery 80 %'));
  assert.ok(stateLine.includes('screen on'));
  assert.ok(stateLine.includes('volume 40 %'));
});

async function makeDevice(deviceId) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return {
    deviceId,
    self: { deviceId, privateKey: pair.privateKey, publicKey },
    kem: toBase64Url(publicKey),
    e2eKey: { v: 1, kem: toBase64Url(publicKey) },
  };
}

await check('REMOTE-CONTROL 0.23 / WINDOW.md 0.23 C1: connected-to names the host without the port, only while connected is true', () => {
  assert.equal(exchangeServerHost('exchange.example.net:22022'), 'exchange.example.net');
  assert.equal(exchangeServerHost('192.168.1.5:22022'), '192.168.1.5');
  assert.equal(exchangeServerHost('[2001:db8::1]:22022'), '2001:db8::1');
  assert.equal(exchangeServerHost(''), '');

  const en = allStrings('en');
  const ru = allStrings('ru');
  const uk = allStrings('uk');

  // A named server: the line carries connected-to with the host alone.
  assert.equal(
    formatDeviceStateLine({ exchangeStatusData: { connected: true, server: 'exchange.example.net:22022' } }, en),
    'Connected to exchange.example.net'
  );
  assert.equal(
    formatDeviceStateLine({ exchangeStatusData: { connected: true, server: '192.168.1.5:22022' } }, en),
    'Connected to 192.168.1.5'
  );
  assert.equal(
    formatDeviceStateLine({ exchangeStatusData: { connected: true, server: '[2001:db8::1]:22022' } }, en),
    'Connected to 2001:db8::1'
  );
  // RU/UK use the contract's words; a status part ahead keeps the lowercase form.
  assert.equal(
    formatDeviceStateLine({ exchangeStatusData: { connected: true, server: 'example.net:22022' } }, ru),
    'Подключено к example.net'
  );
  assert.equal(
    formatDeviceStateLine({ exchangeStatusData: { connected: true, server: 'example.net:22022' } }, uk),
    "Під'єднано до example.net"
  );
  assert.ok(
    formatDeviceStateLine({
      statusData: { listening: true },
      exchangeStatusData: { connected: true, server: 'example.net:22022' },
    }, en).includes('connected to example.net')
  );

  // connected false: the product's own word stays, and no server is named.
  const offline = formatDeviceStateLine({ exchangeStatusData: { connected: false, server: 'example.net:22022' } }, en);
  assert.equal(offline, 'Disconnected');
  assert.ok(!offline.includes('example.net') && !offline.includes('22022'));

  // connected absent: nothing about the exchange server, whatever `server` holds.
  const silent = formatDeviceStateLine({
    statusData: { listening: true },
    exchangeStatusData: { server: 'example.net:22022' },
  }, en);
  assert.equal(silent, 'Running');
  assert.equal(formatDeviceStateLine({ exchangeStatusData: { server: 'example.net:22022' } }, en), '');
});

await check('external-control-view drives C1-C3 0.20 panel end to end (picker, groups, sliders, inline .. forms, list rows, confirm, power-cancel, not-allowed-there, collapsed C3)', async () => {
  const ctrl = await makeDevice('ctrl');
  const tgt = await makeDevice('tgt');
  const off = await makeDevice('off');
  const dirModel = createDirectoryModel({ selfId: ctrl.deviceId, selfKey: ctrl.self.publicKey });
  dirModel.applyDirectory({
    revision: 1,
    devices: [
      { deviceId: ctrl.deviceId, deviceName: 'Web', product: 'fms-web', presence: 'online', capabilities: ['e2e-v1'], e2eKey: ctrl.e2eKey },
      { deviceId: off.deviceId, deviceName: 'Tablet', product: 'fms-android', presence: 'offline', lastSeen: '2026-12-12T10:00:00Z', capabilities: ['e2e-v1', 'command-v1'], e2eKey: off.e2eKey },
      { deviceId: tgt.deviceId, deviceName: 'Office PC', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'command-v1'], e2eKey: tgt.e2eKey },
    ],
  });
  const posted = [];
  let view = null;
  let savedPick = null;
  const session = createRemoteControlSession({
    account: {
      post: (frame) => { posted.push(frame); return true; },
      self: () => ctrl.self,
      welcome: () => ({ account: 'owner', accountKind: 'member', features: ['sealed', 'command'] }),
      accountKind: () => 'member',
    },
    directory: {
      state: { devices: dirModel.devices() },
      trusts: (id, key) => dirModel.trusts(id, key),
      recipientOf: (id) => dirModel.recipientOf(id),
      deviceMeta: (id) => dirModel.deviceMeta(id),
    },
    onChange: () => view?.update(),
    now: () => 1700000000000,
    readLastDevice: () => null,
    writeLastDevice: (id) => { savedPick = id; },
  });

  async function replyByVerb(handler) {
    for (let i = 0; i < posted.length; i += 1) {
      const frameObj = posted[i];
      if (frameObj._replied) continue;
      const opened = await openBox({
        box: frameObj.box,
        context: boxContext.command(frameObj.requestId),
        self: tgt.self,
        trusts: (id, key) => id === ctrl.deviceId && toBase64Url(key) === ctrl.kem,
      });
      assert.equal(opened.ok, true);
      const payload = handler(opened.payload);
      if (payload) {
        frameObj._replied = true;
        const { box } = await sealBox({
          payload,
          context: boxContext.commandResult(frameObj.requestId),
          sender: tgt.self,
          recipients: [{ deviceId: ctrl.deviceId, publicKey: ctrl.self.publicKey }],
        });
        await session.message({ schemaVersion: 2, type: 'command-result', fromDeviceId: tgt.deviceId, requestId: frameObj.requestId, box });
        return opened.payload;
      }
    }
    return null;
  }

  async function waitAndReply(targetVerb, payloadOrFn) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const matched = await replyByVerb((req) => {
        if (req.verb !== targetVerb) return null;
        return typeof payloadOrFn === 'function' ? payloadOrFn(req) : payloadOrFn;
      });
      if (matched) return matched;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`timed out waiting for ${targetVerb}`);
  }

  let allowExec = false;
  const manifestCommands = () => [
    { name: 'commands', args: [{ name: 'lang', kind: 'string' }], remote: { confirm: 'grant' } },
    { name: 'status', args: [], remote: { confirm: 'grant' } },
    { name: 'exchange status', args: [], remote: { confirm: 'grant' } },
    { name: 'device status', args: [], remote: { confirm: 'grant' } },
    { name: 'device volume-get', args: [], remote: { confirm: 'grant' } },
    { name: 'device media-control', risk: 'safe', args: [{ name: 'action', kind: 'enum', values: ['previous', 'play-pause', 'next', 'stop'] }], remote: { confirm: 'grant' } },
    { name: 'device volume-set', risk: 'safe', args: [{ name: 'level', kind: 'int' }, { name: 'mute', kind: 'bool' }], remote: { confirm: 'grant' } },
    { name: 'device brightness-set', risk: 'safe', args: [{ name: 'level', kind: 'int' }], remote: { confirm: 'grant' } },
    { name: 'device power-cancel', risk: 'safe', args: [], remote: { confirm: 'grant' } },
    { name: 'device restart', risk: 'device-power', args: [{ name: 'delay-seconds', kind: 'int', default: 0 }], remote: { confirm: 'grant', returns: 'after-sign-in' } },
    { name: 'device notify', risk: 'safe', args: [{ name: 'title', kind: 'string', required: true }, { name: 'text', kind: 'string', required: true }, { name: 'sound', kind: 'bool', required: false }, { name: 'json', kind: 'bool', required: false }], remote: { confirm: 'grant' } },
    { name: 'show', risk: 'safe', args: [], remote: { confirm: 'grant' } },
    { name: 'broadcast list', risk: 'safe', args: [], remote: { confirm: 'grant' } },
    { name: 'broadcast stop', risk: 'safe', args: [{ name: 'id', kind: 'string', required: true }], remote: { confirm: 'grant' } },
    { name: 'share list', risk: 'reads-user-data', args: [], remote: { confirm: 'grant' } },
    { name: 'share remove', risk: 'leaves-machine', args: [{ name: 'name', kind: 'string', required: true }], remote: { confirm: 'device' } },
    { name: 'device exec', risk: 'runs-code', args: [{ name: 'command', kind: 'string', required: true }], remote: { confirm: 'grant', access: allowExec ? 'ask' : 'no-access' } },
  ];

  session.online();
  view = createExternalControlView({
    account: { control: { accountKind: () => 'member' } },
    session,
    strings: allStrings('en'),
    language: 'en',
  });

  // Auto-queried state line & commands with --lang
  await waitAndReply('status', { v: 1, status: 'done', exit: 0, data: { listening: true, cliVersion: '2.0' }, truncated: false });
  await waitAndReply('exchange status', { v: 1, status: 'refused', exit: 12, reason: 'not-permitted' });
  await waitAndReply('device status', { v: 1, status: 'done', exit: 0, data: { battery: 80, screenOn: true, volume: 40 }, truncated: false });
  await waitAndReply('commands', { v: 1, status: 'done', exit: 0, data: { cliVersion: '2.0', commands: manifestCommands() }, truncated: false });
  const langCmdReq = await waitAndReply('commands', { v: 1, status: 'done', exit: 0, data: { cliVersion: '2.0', commands: manifestCommands() }, truncated: false });
  assert.equal(langCmdReq.args.lang, 'en', 'controller sends commands --lang en when lang arg is present');
  await waitAndReply('device volume-get', { v: 1, status: 'done', exit: 0, data: { level: 40, muted: false }, truncated: false });

  // C1 picker: reachable first, unreachable last & disabled, state line populated
  const picker = view.root.querySelector('#ec-device-picker');
  assert.ok(picker);
  assert.equal(picker.options.length, 2);
  assert.equal(picker.options[0].value, 'tgt');
  assert.equal(picker.options[0].disabled, false);
  assert.equal(picker.options[1].value, 'off');
  assert.equal(picker.options[1].disabled, true);
  assert.ok(view.root.querySelector('.ec-state').textContent.includes('battery 80 %'));
  assert.ok(view.root.querySelector('.ec-state').textContent.includes('volume 40 %'));

  // C2 fixed group order, omitted meta verbs, device power-cancel hidden at rest
  const groupIds = view.root.querySelectorAll('.ec-group').map((g) => g.dataset.group);
  assert.deepEqual(groupIds, ['g-sound', 'g-screen', 'g-power', 'g-find', 'program', 'g-broadcasts', 'g-shares']);
  assert.equal(view.root.querySelector('[data-verb="commands"]'), null);
  assert.equal(view.root.querySelector('[data-verb="device status"]'), null);
  assert.equal(view.root.querySelector('[data-verb="device power-cancel"]'), null);

  // C3 collapsed on open
  const historyToggle = view.root.querySelector('#external-control-history .group-header');
  assert.equal(historyToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(view.root.querySelector('#external-control-history-body').hidden, true);

  // One-press media-control button sends immediately without confirm
  view.root.querySelector('[data-action="play-pause"]').click();
  const sentPause = await waitAndReply('device media-control', { v: 1, status: 'done', exit: 0, message: 'RAW', data: { ok: true }, truncated: false });
  assert.equal(sentPause.args.action, 'play-pause');
  assert.equal(view.root.textContent.includes('RAW'), false);

  // Slider sends on change (release)
  const volSlider = view.root.querySelector('#ec-slider-tgt-device_volume-set');
  volSlider.value = '65';
  volSlider.dispatchEvent({ type: 'input', currentTarget: volSlider });
  volSlider.dispatchEvent({ type: 'change', currentTarget: volSlider });
  const sentVol = await waitAndReply('device volume-set', { v: 1, status: 'done', exit: 0, data: { level: 65 }, truncated: false });
  assert.equal(sentVol.args.level, 65);

  // Inline `..` form opens under g-find, hides `sound` behind More, omits local-only `json`, submits typed args
  const notifyOpen = view.root.querySelector('[data-command="externalControl.open.tgt.device notify"]');
  assert.equal(notifyOpen.textContent, 'Show a message..');
  notifyOpen.click();
  const form = view.root.querySelector('.ec-fields');
  assert.ok(form);
  assert.equal(form.querySelector('#ec-arg-tgt-device_notify-json'), null, 'local-only json omitted');
  assert.equal(form.querySelector('#ec-arg-tgt-device_notify-sound'), null, 'optional sound hidden behind More');
  form.querySelector('[data-command="externalControl.more.tgt.device notify"]').click();
  assert.ok(view.root.querySelector('#ec-arg-tgt-device_notify-sound'), 'More reveals optional sound');
  const titleIn = view.root.querySelector('#ec-arg-tgt-device_notify-title');
  const textIn = view.root.querySelector('#ec-arg-tgt-device_notify-text');
  titleIn.value = 'Hello';
  titleIn.dispatchEvent({ type: 'input', currentTarget: titleIn });
  textIn.value = 'Body';
  textIn.dispatchEvent({ type: 'input', currentTarget: textIn });
  view.root.querySelector('[data-command="externalControl.send.tgt.device notify"]').click();
  const sentNotify = await waitAndReply('device notify', { v: 1, status: 'done', exit: 0, data: { shown: true }, truncated: false });
  assert.deepEqual(sentNotify.args, { title: 'Hello', text: 'Body', sound: false });

  // Broadcast list renders rows with inline Stop button; clicking Stop sends id without typing
  view.root.querySelector('[data-command="externalControl.send.tgt.broadcast list"]').click();
  await waitAndReply('broadcast list', { v: 1, status: 'done', exit: 0, data: { broadcasts: [{ id: 'bc-9', title: 'Kitchen music' }] }, truncated: false });
  assert.ok(view.root.querySelector('.ec-list-row').textContent.includes('Kitchen music'));
  view.root.querySelector('[data-command="externalControl.send.tgt.broadcast stop.1"]').click();
  const sentStop = await waitAndReply('broadcast stop', { v: 1, status: 'done', exit: 0, data: { stopped: true }, truncated: false });
  assert.equal(sentStop.args.id, 'bc-9');

  // High-risk confirm for device restart with returns: 'after-sign-in' AND device power-cancel while pending
  view.root.querySelector('[data-command="externalControl.send.tgt.device restart"]').click();
  const dlg = view.root.querySelector('dialog[open]');
  assert.ok(dlg);
  assert.ok(dlg.textContent.includes('Restart: Office PC?'));
  assert.ok(dlg.textContent.includes("Commands that control the device's power and screen"));
  assert.ok(dlg.textContent.includes('After the restart it is out of reach until somebody signs in on it.'));
  assert.equal(dlg.ownerDocument.activeElement.dataset.command, 'external-control.confirm.cancel');
  const beforeRestartCount = posted.length;
  dlg.querySelector('[data-command="external-control.confirm.send"]').click();
  for (let i = 0; i < 100 && posted.length === beforeRestartCount; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }

  // While device restart is pending, device power-cancel appears first in g-power
  const powerBtns = view.root.querySelectorAll('[data-group="g-power"] button');
  assert.equal(powerBtns[0].dataset.verb, 'device power-cancel', 'device power-cancel appears first in g-power while power countdown active');
  await waitAndReply('device restart', { v: 1, status: 'refused', exit: 16, reason: 'power-cancelled', message: 'SECRET' });
  assert.equal(view.root.querySelector('[data-verb="device power-cancel"]'), null, 'device power-cancel hides after settle');
  assert.equal(view.root.textContent.includes('SECRET'), false);

  // not-allowed-there closed group holds disallowed device exec; enabling it and getting not-permitted refreshes commands
  const notAllowedGroup = view.root.querySelector('[data-group="external-control-not-allowed"]');
  assert.ok(notAllowedGroup);
  const notAllowedToggle = notAllowedGroup.querySelector('.group-header');
  assert.equal(notAllowedToggle.getAttribute('aria-expanded'), 'false');
  assert.ok(notAllowedToggle.textContent.includes('Not allowed on that device: 1'));
  const execDisabledBtn = notAllowedGroup.querySelector('[data-verb="device exec"]');
  assert.equal(execDisabledBtn.disabled, true);

  // Trigger not-permitted refusal on show -> target now allows device exec -> refreshes commands and moves exec to g-terminal
  allowExec = true;
  view.root.querySelector('[data-command="externalControl.send.tgt.show"]').click();
  await waitAndReply('show', { v: 1, status: 'refused', exit: 12, reason: 'not-permitted', message: 'NOPE' });
  await waitAndReply('commands', { v: 1, status: 'done', exit: 0, data: { cliVersion: '2.0', commands: manifestCommands() }, truncated: false });
  assert.equal(view.root.querySelector('[data-group="external-control-not-allowed"]'), null, 'not-allowed-there disappears once all commands are allowed');
  assert.ok(view.root.querySelector('[data-group="g-terminal"] [data-verb="device exec"]'), 'device exec moved to g-terminal without restart');

  // Expanding C3 shows newest-first history
  view.root.querySelector('#external-control-history .group-header').click();
  assert.equal(view.root.querySelector('#external-control-history-body').hidden, false);
  const historyItems = view.root.querySelectorAll('.external-control-history-item');
  assert.ok(historyItems.length >= 4);
  assert.ok(historyItems[0].textContent.includes('Office PC - Show the window: not allowed'));
  assert.equal(savedPick, null, 'auto-picked device does not overwrite saved manual pick until user changes');
  view.dispose();
});

await check('RU localization renders RU group titles, verb captions, fields, confirm dialog, and C3 outcomes', async () => {
  const ctrl = await makeDevice('ctrl-ru');
  const tgt = await makeDevice('tgt-ru');
  const dirModel = createDirectoryModel({ selfId: ctrl.deviceId, selfKey: ctrl.self.publicKey });
  dirModel.applyDirectory({
    revision: 1,
    devices: [
      { deviceId: ctrl.deviceId, deviceName: 'Web', product: 'fms-web', presence: 'online', capabilities: ['e2e-v1'], e2eKey: ctrl.e2eKey },
      { deviceId: tgt.deviceId, deviceName: 'Домашний ПК', product: 'fms-windows', presence: 'online', capabilities: ['e2e-v1', 'command-v1'], e2eKey: tgt.e2eKey },
    ],
  });
  const posted = [];
  let view = null;
  const session = createRemoteControlSession({
    account: {
      post: (frame) => { posted.push(frame); return true; },
      self: () => ctrl.self,
      welcome: () => ({ account: 'owner', accountKind: 'member', features: ['sealed', 'command'] }),
      accountKind: () => 'member',
    },
    directory: {
      state: { devices: dirModel.devices() },
      trusts: (id, key) => dirModel.trusts(id, key),
      recipientOf: (id) => dirModel.recipientOf(id),
      deviceMeta: (id) => dirModel.deviceMeta(id),
    },
    onChange: () => view?.update(),
    now: () => 1700000000000,
    readLastDevice: () => null,
    writeLastDevice: () => {},
  });

  async function waitAndReply(verb, payload) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      for (const f of posted) {
        if (f._replied) continue;
        const opened = await openBox({
          box: f.box,
          context: boxContext.command(f.requestId),
          self: tgt.self,
          trusts: (id, key) => id === ctrl.deviceId && toBase64Url(key) === ctrl.kem,
        });
        if (opened.payload.verb === verb) {
          f._replied = true;
          const { box } = await sealBox({
            payload,
            context: boxContext.commandResult(f.requestId),
            sender: tgt.self,
            recipients: [{ deviceId: ctrl.deviceId, publicKey: ctrl.self.publicKey }],
          });
          await session.message({ schemaVersion: 2, type: 'command-result', fromDeviceId: tgt.deviceId, requestId: f.requestId, box });
          return opened.payload;
        }
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`timed out waiting for ${verb}`);
  }

  session.online();
  view = createExternalControlView({
    account: { control: { accountKind: () => 'member' } },
    session,
    strings: allStrings('ru'),
    language: 'ru',
  });

  await waitAndReply('status', { v: 1, status: 'done', exit: 0, data: { listening: true, cliVersion: '1.2' }, truncated: false });
  await waitAndReply('exchange status', { v: 1, status: 'done', exit: 0, data: { connected: true }, truncated: false });
  await waitAndReply('device status', { v: 1, status: 'done', exit: 0, data: {}, truncated: false });
  await waitAndReply('commands', {
    v: 1,
    status: 'done',
    exit: 0,
    data: {
      cliVersion: '1.2',
      commands: [
        { name: 'share add', summary: 'Share folder', risk: 'leaves-machine', args: [{ name: 'folder', kind: 'path', required: true }], remote: { confirm: 'device' } },
        { name: 'schedule list', summary: 'List schedules', risk: 'reads-user-data', args: [], remote: { confirm: 'grant' } },
        { name: 'schedule run', summary: 'Run schedule', risk: 'writes-user-data', args: [{ name: 'id', kind: 'string', required: true }], remote: { confirm: 'grant' } },
      ],
    },
    truncated: false,
  });

  assert.equal(view.root.querySelector('[data-group="g-shares"] .ec-group-title').textContent, 'Общие папки');
  assert.equal(view.root.querySelector('[data-group="g-schedule"] .ec-group-title').textContent, 'Расписание');
  assert.equal(view.root.querySelector('[data-command="externalControl.open.tgt-ru.share add"]').textContent, 'Открыть доступ..');

  view.root.querySelector('[data-command="externalControl.open.tgt-ru.share add"]').click();
  assert.ok(view.root.querySelector('.ec-fields').textContent.includes('Папка на том устройстве'));
  const folderIn = view.root.querySelector('#ec-arg-tgt-ru-share_add-folder');
  folderIn.value = 'D:/Photos';
  folderIn.dispatchEvent({ type: 'input', currentTarget: folderIn });
  view.root.querySelector('[data-command="externalControl.send.tgt-ru.share add"]').click();
  const dlg = view.root.querySelector('dialog[open]');
  assert.ok(dlg.textContent.includes('Открыть доступ: Домашний ПК?'));
  assert.ok(dlg.textContent.includes('Команды, которые отправляют ваши данные с устройства'));
  dlg.querySelector('[data-command="external-control.confirm.send"]').click();
  await waitAndReply('share add', { v: 1, status: 'done', exit: 0, data: { shared: true }, truncated: false });

  view.root.querySelector('[data-command="externalControl.send.tgt-ru.schedule list"]').click();
  await waitAndReply('schedule list', { v: 1, status: 'done', exit: 0, data: { schedules: [{ id: 's1', name: 'Копия фото' }] }, truncated: false });
  const runBtn = view.root.querySelector('[data-command="externalControl.send.tgt-ru.schedule run.1"]');
  assert.equal(runBtn.textContent, 'Запустить');
  runBtn.click();
  const runDlg = view.root.querySelector('dialog[open]');
  assert.ok(runDlg.textContent.includes('Запустить - Копия фото: Домашний ПК?'));
  runDlg.querySelector('[data-command="external-control.confirm.send"]').click();
  const sentRun = await waitAndReply('schedule run', { v: 1, status: 'done', exit: 0, data: { started: true }, truncated: false });
  assert.equal(sentRun.args.id, 's1');

  assert.ok(formatHistoryLine({ sentAt: 1700000000000, deviceName: 'PC', verb: 'device sleep', summary: 'Сон', outcome: 'power-cancelled', status: 'refused' }, allStrings('ru'), 'ru').includes('Сон: отменено на устройстве'));
  view.dispose();
});

// 10. REMOTE-CONTROL 0.21 WINDOW.md section 3 stable data-key ids across C1-C3 and confirm dialog.
await check('WINDOW.md 0.21 stable data-key ids across C1-C3 and confirm dialog', async () => {
  const emptyView = createExternalControlView({
    account: { control: { accountKind: () => 'member' } },
    session: { state: { targets: [], selectedDeviceId: null, history: [] }, selectDevice() {}, loadCommands() {} },
    strings: allStrings('en'),
    language: 'en',
  });
  assert.ok(emptyView.root.querySelector('[data-key="c1"]'));
  assert.ok(emptyView.root.querySelector('[data-key="c1-empty"]'));
  assert.ok(emptyView.root.querySelector('[data-key="c2"]'));
  assert.ok(emptyView.root.querySelector('[data-key="c3"]'));
  assert.ok(emptyView.root.querySelector('[data-key="c3-empty"]'));
  emptyView.dispose();

  const target = {
    deviceId: 'tgt-keys',
    deviceName: 'Living Room PC',
    program: { app: 'fms-lite', name: 'Fast Media Sorter & Sharing for Windows' },
    presence: 'online',
    reachable: true,
    transport: 'server',
    loadingCommands: false,
    loadingStateLine: false,
    commands: [
      { name: 'device media-control', summary: 'Media', risk: 'safe', args: [{ name: 'action', kind: 'enum', values: ['previous', 'play-pause', 'next', 'stop'], required: true }], remote: { confirm: 'grant' } },
      { name: 'device volume-set', summary: 'Volume', risk: 'safe', args: [{ name: 'level', kind: 'int', required: false }, { name: 'mute', kind: 'bool', required: false }], remote: { confirm: 'grant' } },
      { name: 'device lock', summary: 'Lock', risk: 'device-power', args: [], remote: { confirm: 'grant' } },
      { name: 'device restart', summary: 'Restart', risk: 'device-power', args: [], remote: { confirm: 'grant', returns: 'after-sign-in' } },
      { name: 'device notify', summary: 'Notify', risk: 'safe', args: [{ name: 'text', kind: 'string', required: true }, { name: 'title', kind: 'string', required: false }], remote: { confirm: 'grant' } },
      { name: 'broadcast list', summary: 'List broadcasts', risk: 'reads-user-data', args: [], remote: { confirm: 'grant' } },
      { name: 'broadcast stop', summary: 'Stop broadcast', risk: 'writes-user-data', args: [{ name: 'id', kind: 'string', required: true }], remote: { confirm: 'grant' } },
      { name: 'device exec', summary: 'Exec', risk: 'runs-code', args: [{ name: 'command', kind: 'string', required: true }], remote: { confirm: 'grant', access: 'no-access' } },
    ],
  };
  let view;
  const session = {
    state: { targets: [target], selectedDeviceId: target.deviceId, history: [] },
    selectDevice() {},
    loadCommands() {},
    queryStateLine() {},
    async sendCommand(deviceId, verb) {
      if (verb === 'broadcast list') {
        return { ok: true, status: 'done', exit: 0, data: { broadcasts: [{ id: 'b1', name: 'Demo' }] } };
      }
      return { ok: true, status: 'done', exit: 0, data: { ok: true } };
    },
  };
  view = createExternalControlView({
    account: { control: { accountKind: () => 'member' } },
    session,
    strings: allStrings('en'),
    language: 'en',
  });

  assert.ok(view.root.querySelector('[data-key="device.1"]'));
  assert.ok(view.root.querySelector('[data-key="g-sound"]'));
  assert.ok(view.root.querySelector('[data-key="g-power"]'));
  assert.ok(view.root.querySelector('[data-key="g-find"]'));
  assert.ok(view.root.querySelector('[data-key="g-broadcasts"]'));
  assert.ok(view.root.querySelector('[data-key="do.device-media-control.next"]'));
  assert.ok(view.root.querySelector('[data-key="do.device-volume-set.mute"]'));
  assert.ok(view.root.querySelector('[data-key="do.device-volume-set"]'));
  assert.ok(view.root.querySelector('[data-key="do.device-lock"]'));
  assert.ok(view.root.querySelector('[data-key="do.device-notify"]'));
  assert.ok(view.root.querySelector('[data-key="not-allowed-there"]'));
  assert.ok(view.root.querySelector('[data-key="do.device-exec"]'));

  view.root.querySelector('[data-key="do.device-notify"]').click();
  assert.ok(view.root.querySelector('[data-key="arg.device-notify.text"]'));
  assert.ok(view.root.querySelector('[data-key="more"]'));
  assert.ok(view.root.querySelector('[data-key="send"]'));
  const textIn = view.root.querySelector('[data-key="arg.device-notify.text"]');
  textIn.value = 'Hello';
  textIn.dispatchEvent({ type: 'input', currentTarget: textIn });
  view.root.querySelector('[data-key="send"]').click();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(view.root.querySelector('[data-key="answer.device-notify"]'));

  view.root.querySelector('[data-key="do.broadcast-list"]').click();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(view.root.querySelector('[data-key="answer.broadcast-list"]'));
  assert.ok(view.root.querySelector('[data-key="do.broadcast-stop.1"]'));

  view.root.querySelector('[data-key="do.device-restart"]').click();
  const dlg = view.root.querySelector('dialog[open]');
  assert.ok(dlg.querySelector('[data-key="send-title-named"]'));
  assert.ok(dlg.querySelector('[data-key="send-class-device-power"]'));
  assert.ok(dlg.querySelector('[data-key="send-restart-after-sign-in"]'));
  assert.ok(dlg.querySelector('[data-key="cancel"]'));
  assert.ok(dlg.querySelector('[data-key="send"]'));
  dlg.querySelector('[data-key="cancel"]').click();
  view.dispose();
});

await check('REMOTE-CONTROL 0.22 case W19: last-seen for offline device without command-v1, offline-since for command-v1 target', () => {
  const ts = '2026-12-12T10:00:00Z';
  for (const [lang, expectedLastSeenPrefix, expectedOfflineSincePrefix] of [
    ['en', 'Last seen ', 'Offline since '],
    ['ru', 'Последний раз в сети: ', 'Не в сети с '],
    ['uk', 'Востаннє в мережі: ', 'Не в мережі з '],
  ]) {
    const strings = getStrings(lang);
    const controllerOnly = presenceText({ presence: 'offline', lastSeen: ts, commandCapable: false }, strings, lang);
    const target = presenceText({ presence: 'offline', lastSeen: ts, commandCapable: true }, strings, lang);
    assert.ok(controllerOnly.startsWith(expectedLastSeenPrefix), `${lang} controller-only: ${controllerOnly}`);
    assert.ok(target.startsWith(expectedOfflineSincePrefix), `${lang} target: ${target}`);
  }
});

await check('REMOTE-CONTROL 0.24 (W21, R21a-R21e): device ask and device ask-cancel panel, validation, budgets, UI flow, and fan-out', async () => {
  const en = allStrings('en');
  const ru = allStrings('ru');
  const uk = allStrings('uk');

  const askVerb = {
    name: 'device ask',
    summary: 'Ask a multiple-choice question on the target device',
    risk: 'safe',
    args: [
      { name: 'question-id', kind: 'string', required: true },
      { name: 'question', kind: 'string', required: true },
      { name: 'options', kind: 'array', items: { kind: 'string' }, required: true },
      { name: 'timeout-seconds', kind: 'int', required: false, default: 300 },
    ],
    remote: { confirm: 'grant' },
  };
  const askCancelVerb = {
    name: 'device ask-cancel',
    summary: 'Withdraw an active question notification',
    risk: 'safe',
    args: [{ name: 'question-id', kind: 'string', required: true }],
    remote: { confirm: 'grant' },
  };

  // 1. Panel placement in g-find, hidden question-id, primary/optional split, and conditional ask-cancel.
  const idlePanel = buildPanelModel([askVerb, askCancelVerb], { strings: en, askPendingActive: false });
  assert.deepEqual(idlePanel.groups.map((g) => g.id), ['g-find']);
  assert.deepEqual(idlePanel.groups[0].items.map((i) => i.verb.name), ['device ask']);

  const pendingPanel = buildPanelModel([askVerb, askCancelVerb], { strings: en, askPendingActive: true });
  assert.deepEqual(pendingPanel.groups.map((g) => g.id), ['g-find']);
  assert.deepEqual(pendingPanel.groups[0].items.map((i) => i.verb.name), ['device ask', 'device ask-cancel']);

  const visibleNames = filterVisibleArgs(askVerb).map((a) => a.name);
  assert.deepEqual(visibleNames, ['question', 'options', 'timeout-seconds']);
  const split = splitVerbArgs(askVerb);
  assert.deepEqual(split.primary.map((a) => a.name), ['question', 'options']);
  assert.deepEqual(split.optional.map((a) => a.name), ['timeout-seconds']);
  assert.equal(argLabel({ name: 'question' }, en), 'Question');
  assert.equal(argLabel({ name: 'options' }, ru), 'Варианты ответа');
  assert.equal(argLabel({ name: 'timeout-seconds' }, uk), 'Чекати, секунд');

  // 2. Validation for question, options (array of 2..4 distinct 1..40 char strings), and timeout-seconds.
  assert.equal(parseVerbArgs(askVerb, { question: 'Ready?', options: 'Only one' }, en).ok, false);
  assert.equal(parseVerbArgs(askVerb, { question: 'Ready?', options: 'A, B, C, D, E' }, en).ok, false);
  assert.equal(parseVerbArgs(askVerb, { question: 'Ready?', options: 'Yes, Yes' }, en).ok, false);
  assert.equal(parseVerbArgs(askVerb, { question: 'Ready?', options: `${'x'.repeat(41)}, No` }, en).ok, false);
  assert.equal(parseVerbArgs(askVerb, { question: 'q'.repeat(201), options: 'Yes, No' }, en).ok, false);
  assert.equal(parseVerbArgs(askVerb, { question: 'Ready?', options: 'Yes, No', 'timeout-seconds': '9' }, en).ok, false);
  assert.equal(parseVerbArgs(askVerb, { question: 'Ready?', options: 'Yes, No', 'timeout-seconds': '3601' }, en).ok, false);
  const validParsed = parseVerbArgs(askVerb, {
    question: '  Move files?  ',
    options: 'Keep, Delete\nSkip',
    'timeout-seconds': '120',
  }, en);
  assert.equal(validParsed.ok, true);
  assert.deepEqual(validParsed.args, {
    question: 'Move files?',
    options: ['Keep', 'Delete', 'Skip'],
    'timeout-seconds': 120,
  });

  // 3. Wait budgets (rule 13 & rule 24): server and via-gd.
  assert.equal(effectiveAskTimeoutSeconds({}), 300);
  assert.equal(effectiveAskTimeoutSeconds({ 'timeout-seconds': 5 }), 10);
  assert.equal(effectiveAskTimeoutSeconds({ 'timeout-seconds': 5000 }), 3600);
  assert.equal(commandTimeoutMs(askVerb, { args: {}, transport: 'server' }), 390000);
  assert.equal(commandTimeoutMs(askVerb, { args: { 'timeout-seconds': 10 }, transport: 'server' }), 100000);
  assert.equal(commandTimeoutMs(askVerb, { args: { 'timeout-seconds': 3600 }, transport: 'server' }), 3690000);
  assert.equal(commandTimeoutMs(askVerb, { args: { 'timeout-seconds': 300 }, transport: 'via-gd', ttlSeconds: 120 }), 1320000);

  // 4. End-to-end UI flow: auto-generated question-id, conditional device ask-cancel, no-reply & ask-withdrawn.
  const ctrl = await makeDevice('ctrl-ask');
  const tgtA = await makeDevice('tgt-ask-a');
  const tgtB = await makeDevice('tgt-ask-b');
  const dirModel = createDirectoryModel({ selfId: ctrl.deviceId, selfKey: ctrl.self.publicKey });
  dirModel.applyDirectory({
    revision: 1,
    devices: [
      { deviceId: ctrl.deviceId, deviceName: 'Web', product: 'fms-web', presence: 'online', capabilities: ['e2e-v1'], e2eKey: ctrl.e2eKey },
      { deviceId: tgtA.deviceId, deviceName: 'Phone A', product: 'fms-android', presence: 'online', capabilities: ['e2e-v1', 'command-v1'], e2eKey: tgtA.e2eKey },
      { deviceId: tgtB.deviceId, deviceName: 'Phone B', product: 'fms-android', presence: 'online', capabilities: ['e2e-v1', 'command-v1'], e2eKey: tgtB.e2eKey },
    ],
  });
  const posted = [];
  let view = null;
  const session = createRemoteControlSession({
    account: {
      post: (frame) => { posted.push(frame); return true; },
      self: () => ctrl.self,
      welcome: () => ({ account: 'owner', accountKind: 'member', features: ['sealed', 'command'] }),
      accountKind: () => 'member',
    },
    directory: {
      state: { devices: dirModel.devices() },
      trusts: (id, key) => dirModel.trusts(id, key),
      recipientOf: (id) => dirModel.recipientOf(id),
      deviceMeta: (id) => dirModel.deviceMeta(id),
    },
    onChange: () => view?.update(),
    now: () => 1700000000000,
    readLastDevice: () => tgtA.deviceId,
    writeLastDevice: () => {},
  });

  async function waitAndReplyAny(targetDevice, verb, payloadOrFn) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      for (const f of posted) {
        if (f._replied || f.toDeviceId !== targetDevice.deviceId) continue;
        const opened = await openBox({
          box: f.box,
          context: boxContext.command(f.requestId),
          self: targetDevice.self,
          trusts: (id, key) => id === ctrl.deviceId && toBase64Url(key) === ctrl.kem,
        });
        if (opened.payload.verb === verb) {
          f._replied = true;
          const payload = typeof payloadOrFn === 'function' ? payloadOrFn(opened.payload, f) : payloadOrFn;
          const { box } = await sealBox({
            payload,
            context: boxContext.commandResult(f.requestId),
            sender: targetDevice.self,
            recipients: [{ deviceId: ctrl.deviceId, publicKey: ctrl.self.publicKey }],
          });
          await session.message({ schemaVersion: 2, type: 'command-result', fromDeviceId: targetDevice.deviceId, requestId: f.requestId, box });
          return opened.payload;
        }
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`timed out waiting for ${verb} on ${targetDevice.deviceId}`);
  }

  async function waitForPostedVerb(targetDevice, verb) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      for (const f of posted) {
        if (f._replied || f.toDeviceId !== targetDevice.deviceId) continue;
        const opened = await openBox({
          box: f.box,
          context: boxContext.command(f.requestId),
          self: targetDevice.self,
          trusts: (id, key) => id === ctrl.deviceId && toBase64Url(key) === ctrl.kem,
        });
        if (opened.payload.verb === verb) return { frame: f, payload: opened.payload };
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`timed out waiting to observe ${verb}`);
  }

  session.online();
  view = createExternalControlView({
    account: { control: { accountKind: () => 'member' } },
    session,
    strings: en,
    language: 'en',
  });

  await waitAndReplyAny(tgtA, 'status', { v: 1, status: 'done', exit: 0, data: { listening: true, cliVersion: '2.0' }, truncated: false });
  await waitAndReplyAny(tgtA, 'exchange status', { v: 1, status: 'done', exit: 0, data: { connected: true, server: 'relay.example:22022' }, truncated: false });
  await waitAndReplyAny(tgtA, 'device status', { v: 1, status: 'done', exit: 0, data: {}, truncated: false });
  await waitAndReplyAny(tgtA, 'commands', { v: 1, status: 'done', exit: 0, data: { cliVersion: '2.0', commands: [askVerb, askCancelVerb] }, truncated: false });

  assert.equal(view.root.querySelector('[data-key="do.device-ask-cancel"]'), null, 'ask-cancel hidden before ask starts');
  view.root.querySelector('[data-key="do.device-ask"]').click();
  assert.equal(view.root.querySelector('[data-key="arg.device-ask.question-id"]'), null, 'question-id hidden from user form');
  const qIn = view.root.querySelector('[data-key="arg.device-ask.question"]');
  const optIn = view.root.querySelector('[data-key="arg.device-ask.options"]');
  qIn.value = 'Keep this file?';
  qIn.dispatchEvent({ type: 'input', currentTarget: qIn });
  optIn.value = 'Keep, Delete';
  optIn.dispatchEvent({ type: 'input', currentTarget: optIn });
  view.root.querySelector('[data-key="send"]').click();

  const sentAsk = await waitForPostedVerb(tgtA, 'device ask');
  const autoQid = sentAsk.payload.args['question-id'];
  assert.ok(typeof autoQid === 'string' && autoQid.length > 0, 'controller auto-generates question-id');
  assert.deepEqual(sentAsk.payload.args.options, ['Keep', 'Delete']);
  assert.ok(view.root.querySelector('[data-key="do.device-ask-cancel"]'), 'Withdraw question appears in g-find while ask is waiting');

  // Withdraw question via device ask-cancel -> sends same question-id and settles with ask-withdrawn.
  view.root.querySelector('[data-key="do.device-ask-cancel"]').click();
  const sentCancel = await waitAndReplyAny(tgtA, 'device ask-cancel', { v: 1, status: 'done', exit: 0, data: { cancelled: true }, truncated: false });
  assert.equal(sentCancel.args['question-id'], autoQid);
  await waitAndReplyAny(tgtA, 'device ask', { v: 1, status: 'refused', exit: 16, reason: 'ask-withdrawn', message: 'SECRET_ASK', data: { questionId: autoQid, outcome: 'withdrawn' }, truncated: false });

  assert.equal(view.root.querySelector('[data-key="do.device-ask-cancel"]'), null, 'Withdraw question hides after ask settles');
  const withdrawAns = view.root.querySelector('[data-key="answer.device-ask"]');
  assert.ok(withdrawAns.textContent.includes('question withdrawn'), withdrawAns.textContent);
  assert.equal(view.root.textContent.includes('SECRET_ASK'), false);

  // R21b: no-reply renders exact WINDOW.md word in C2 and C3.
  view.root.querySelector('[data-key="do.device-ask"]').click();
  const qIn2 = view.root.querySelector('[data-key="arg.device-ask.question"]');
  const optIn2 = view.root.querySelector('[data-key="arg.device-ask.options"]');
  qIn2.value = 'Second question?';
  qIn2.dispatchEvent({ type: 'input', currentTarget: qIn2 });
  optIn2.value = 'Yes, No';
  optIn2.dispatchEvent({ type: 'input', currentTarget: optIn2 });
  view.root.querySelector('[data-key="send"]').click();
  await waitAndReplyAny(tgtA, 'device ask', (req) => ({
    v: 1,
    status: 'failed',
    exit: 2,
    reason: 'no-reply',
    message: 'RAW_TIMEOUT',
    data: { questionId: req.args['question-id'], outcome: 'no-reply' },
    truncated: false,
  }));
  const noReplyAns = view.root.querySelector('[data-key="answer.device-ask"]');
  assert.ok(noReplyAns.textContent.includes('no reply'), noReplyAns.textContent);
  assert.equal(view.root.textContent.includes('RAW_TIMEOUT'), false);
  const c3Items = view.root.querySelectorAll('.external-control-history-item');
  assert.ok(c3Items[0].textContent.includes('no reply'), c3Items[0].textContent);
  assert.ok(c3Items[1].textContent.includes('Withdraw question: done'), c3Items[1].textContent);
  assert.ok(c3Items[2].textContent.includes('question withdrawn'), c3Items[2].textContent);

  // 5. Multi-device fan-out (R21d): shared question-id, first answer cancels other targets immediately.
  const fanOutPromise = session.askDevices([tgtA.deviceId, tgtB.deviceId], {
    question: 'Pick one',
    options: ['One', 'Two'],
  });
  const reqA = await waitForPostedVerb(tgtA, 'device ask');
  const reqB = await waitForPostedVerb(tgtB, 'device ask');
  assert.equal(reqA.payload.args['question-id'], reqB.payload.args['question-id']);
  assert.notEqual(reqA.frame.requestId, reqB.frame.requestId);

  await waitAndReplyAny(tgtA, 'device ask', {
    v: 1,
    status: 'done',
    exit: 0,
    data: { questionId: reqA.payload.args['question-id'], outcome: 'answered', answer: 'One', index: 0 },
    truncated: false,
  });
  const fanOutRes = await fanOutPromise;
  assert.equal(fanOutRes.ok, true);
  assert.equal(fanOutRes.winner.deviceId, tgtA.deviceId);
  assert.equal(fanOutRes.winner.data.answer, 'One');
  const fanCancel = await waitAndReplyAny(tgtB, 'device ask-cancel', { v: 1, status: 'done', exit: 0, data: { cancelled: true }, truncated: false });
  assert.equal(fanCancel.args['question-id'], reqA.payload.args['question-id']);
  await waitAndReplyAny(tgtB, 'device ask', { v: 1, status: 'refused', exit: 16, reason: 'ask-withdrawn', data: { questionId: reqB.payload.args['question-id'], outcome: 'withdrawn' }, truncated: false });

  // All-unavailable fan-out settles immediately without waiting for timeout.
  const failFanOutPromise = session.askDevices([tgtA.deviceId, tgtB.deviceId], { question: 'Offline?', options: ['A', 'B'] });
  const offA = await waitForPostedVerb(tgtA, 'device ask');
  const offB = await waitForPostedVerb(tgtB, 'device ask');
  offA.frame._replied = true;
  offB.frame._replied = true;
  await session.message({ schemaVersion: 2, type: 'command-result', fromDeviceId: tgtA.deviceId, requestId: offA.frame.requestId, reason: 'unavailable' });
  await session.message({ schemaVersion: 2, type: 'command-result', fromDeviceId: tgtB.deviceId, requestId: offB.frame.requestId, reason: 'unavailable' });
  const failFanRes = await failFanOutPromise;
  assert.equal(failFanRes.ok, false);
  assert.equal(failFanRes.winner, null);
  assert.equal(failFanRes.results.length, 2);

  view.dispose();
});

console.log(`UI-TEST: PASS (${checks.length} checks)`);
