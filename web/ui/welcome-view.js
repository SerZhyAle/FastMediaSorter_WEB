import { choiceGroup, commandButton, element } from './components.js';

// First-launch welcome guide (F144): skippable card on start screen with live language & theme,
// browser capability summary, and where each choice lives.

export function welcomeCard({ preferences, languageNames, capabilities, strings, settingsStrings, actions }) {
  const capRows = [
    [settingsStrings.welcomeCapFolderRw, capabilities?.folderReadWrite ? settingsStrings.welcomeCapAvailable : settingsStrings.welcomeCapLimited],
    [settingsStrings.welcomeCapFolderReadOnly, settingsStrings.welcomeCapAvailable],
    [settingsStrings.welcomeCapExchange, capabilities?.webSocket && capabilities?.webCrypto ? settingsStrings.welcomeCapAvailable : settingsStrings.welcomeCapLimited],
    [settingsStrings.welcomeCapStorage, capabilities?.opfs ? settingsStrings.welcomeCapAvailable : settingsStrings.welcomeCapLimited],
  ];

  return element('section', {
    id: 'welcome-card',
    class: 'welcome-card',
    'aria-labelledby': 'welcome-title',
  }, [
    element('h2', { id: 'welcome-title', class: 'page-heading', text: settingsStrings.welcomeTitle }),
    element('p', { text: settingsStrings.welcomeIntro }),
    choiceGroup({
      id: 'welcome-language',
      legend: strings.language,
      value: preferences.language,
      options: Object.entries(languageNames).map(([code, name]) => ({ value: code, label: name, lang: code })),
      onChange: actions.setLanguage,
    }),
    choiceGroup({
      id: 'welcome-theme',
      legend: strings.theme,
      value: preferences.theme,
      options: [
        { value: 'system', label: strings.system },
        { value: 'light', label: strings.light },
        { value: 'dark', label: strings.dark },
      ],
      onChange: actions.setTheme,
    }),
    element('h3', { class: 'block-heading', text: settingsStrings.welcomeCapabilitiesTitle }),
    element('ul', { class: 'welcome-caps' }, capRows.map(([name, state]) =>
      element('li', { class: 'welcome-cap-row' }, [
        element('span', { text: `${name}:` }),
        element('span', { class: 'welcome-cap-state', text: state }),
      ]),
    )),
    element('h3', { class: 'block-heading', text: settingsStrings.welcomeWhereTitle }),
    element('p', { text: settingsStrings.welcomeWhereBody }),
    element('div', { class: 'command-row welcome-actions' }, [
      commandButton({
        id: 'welcome.finish',
        label: settingsStrings.welcomeFinish,
        rank: 'primary',
        onActivate: actions.completeWelcome,
      }),
      commandButton({
        id: 'welcome.skip',
        label: settingsStrings.welcomeSkip,
        rank: 'secondary',
        onActivate: actions.skipWelcome,
      }),
    ]),
  ]);
}
