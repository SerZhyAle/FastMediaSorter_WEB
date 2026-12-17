import { searchSettings } from '../app/settings-search.js';
import { commandButton, element } from './components.js';

// Settings search header bar (F140): updates results in place as the user types without
// rebuilding the frame or moving focus out of the search input.

function fill(text, values) {
  return String(text ?? '').replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));
}

function renderResults({ resultsList, statusNode, query, strings, settingsStrings, capabilities, onReveal }) {
  const outcome = searchSettings(query, { strings, settingsStrings, capabilities });
  resultsList.replaceChildren();
  if (outcome.state === 'empty') {
    statusNode.textContent = settingsStrings.searchSettingsEmpty;
    resultsList.hidden = true;
    return;
  }
  if (outcome.state === 'no-results') {
    statusNode.textContent = fill(settingsStrings.searchSettingsNoResults, { query: outcome.query });
    resultsList.hidden = true;
    return;
  }
  statusNode.textContent = fill(settingsStrings.searchSettingsCount, { count: outcome.results.length });
  resultsList.hidden = false;
  for (const item of outcome.results) {
    const label = item.unavailable
      ? `${item.label} (${settingsStrings.searchSettingsUnavailableTag})`
      : item.label;
    const button = commandButton({
      id: `search.result.${item.id}`,
      label,
      rank: 'secondary',
      onActivate: () => onReveal(item),
    });
    const meta = element('span', {
      class: 'settings-search-result-meta',
      text: item.description ? `${item.pageTitle} - ${item.description}` : item.pageTitle,
    });
    resultsList.append(element('li', { class: 'settings-search-result' }, [button, meta]));
  }
}

export function settingsSearchBar({ query = '', strings, settingsStrings, capabilities, actions }) {
  const inputId = 'settings-search-input';
  const statusId = 'settings-search-status';
  const input = element('input', {
    id: inputId,
    type: 'search',
    class: 'settings-search-input uk-input',
    value: query,
    placeholder: settingsStrings.searchSettingsPlaceholder,
    'aria-describedby': statusId,
  });
  const clearBtn = commandButton({
    id: 'settings.searchClear',
    label: settingsStrings.searchSettingsClear,
    glyphMeaning: 'action.clear-input',
    iconOnly: true,
    rank: 'secondary',
    onActivate: () => {
      input.value = '';
      actions.setSettingsSearchQuery('');
      renderResults({
        resultsList,
        statusNode,
        query: '',
        strings,
        settingsStrings,
        capabilities,
        onReveal: actions.revealSetting,
      });
      input.focus();
    },
  });
  const statusNode = element('p', { id: statusId, class: 'settings-search-status', role: 'status' });
  const resultsList = element('ul', { class: 'settings-search-results', hidden: true });

  input.addEventListener('input', () => {
    const next = input.value;
    actions.setSettingsSearchQuery(next);
    renderResults({
      resultsList,
      statusNode,
      query: next,
      strings,
      settingsStrings,
      capabilities,
      onReveal: actions.revealSetting,
    });
  });

  renderResults({
    resultsList,
    statusNode,
    query,
    strings,
    settingsStrings,
    capabilities,
    onReveal: actions.revealSetting,
  });

  return element('section', {
    id: 'settings-search',
    class: 'settings-search uk-nav-search',
    'aria-label': settingsStrings.searchSettingsLabel,
  }, [
    element('div', { class: 'settings-search-row' }, [
      element('label', { for: inputId, class: 'settings-search-label', text: settingsStrings.searchSettingsLabel }),
      input,
      clearBtn,
    ]),
    statusNode,
    resultsList,
  ]);
}
