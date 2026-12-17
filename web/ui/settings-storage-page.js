import { cacheBudgetOptionsMb, thumbnailSizeTiers } from '../app/storage-settings.js';
import { choiceGroup, commandButton, element, markUnavailable } from './components.js';

// Storage management page (F145): origin storage estimates, persistence, thumbnail tiers,
// cache budgets, and scoped cleanup of owned disposable caches.

function fill(text, values) {
  return String(text ?? '').replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));
}

function formatBytesText(bytes) {
  if (bytes === null || bytes === undefined) return '?';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const CAT_LABEL_KEYS = Object.freeze({
  thumbnails: 'storageCatThumbnails',
  decode: 'storageCatDecode',
  backdrops: 'storageCatBackdrops',
  trash: 'storageCatTrash',
  appCache: 'storageCatAppCache',
});

export function storageSettingsPage({
  storageSettings,
  storageRuntime = {},
  capabilities,
  settingsStrings,
  actions,
}) {
  const origin = storageRuntime.origin ?? { supported: false, usage: null, quota: null, persisted: null };
  const originSummary = origin.supported && origin.usage !== null && origin.quota !== null
    ? fill(settingsStrings.storageOriginSummary, {
      usage: formatBytesText(origin.usage),
      quota: formatBytesText(origin.quota),
    })
    : settingsStrings.storageOriginUnavailable;

  const persistText = origin.persisted === true
    ? settingsStrings.storagePersistedYes
    : origin.persisted === false
      ? settingsStrings.storagePersistedNo
      : settingsStrings.storagePersistedUnknown;

  const persistBtn = commandButton({
    id: 'storage.persist',
    label: settingsStrings.storagePersistBtn,
    rank: 'secondary',
    onActivate: actions.requestPersistence,
  });
  const persistNode = capabilities?.storagePersist
    ? persistBtn
    : markUnavailable(persistBtn, settingsStrings.storagePersistUnavailable);

  const originBlock = element('section', {
    id: 'storage-origin-block',
    class: 'settings-section',
    'aria-labelledby': 'storage-origin-heading',
  }, [
    element('h3', { id: 'storage-origin-heading', class: 'block-heading', text: settingsStrings.storageOriginTitle }),
    element('p', { id: 'storage-origin-summary', text: originSummary }),
    element('p', { id: 'storage-persisted-status', text: persistText }),
    element('p', { class: 'explanation', text: settingsStrings.storageEvictionNote }),
    element('div', { class: 'command-row' }, [
      persistNode,
      commandButton({
        id: 'storage.refresh',
        label: settingsStrings.storageRefreshBtn,
        rank: 'secondary',
        onActivate: actions.refreshStorageStats,
      }),
    ]),
  ]);

  const thumbOptions = [
    ['small', settingsStrings.storageThumbSmall],
    ['medium', settingsStrings.storageThumbMedium],
    ['large', settingsStrings.storageThumbLarge],
    ['xlarge', settingsStrings.storageThumbXlarge],
  ].filter(([id]) => thumbnailSizeTiers.includes(id)).map(([value, label]) => ({ value, label }));

  const thumbBlock = element('section', {
    id: 'storage-thumbs-block',
    class: 'settings-section',
    'aria-labelledby': 'storage-thumbs-heading',
  }, [
    element('h3', { id: 'storage-thumbs-heading', class: 'block-heading', text: settingsStrings.storageThumbLegend }),
    choiceGroup({
      id: 'thumb-tier',
      legend: settingsStrings.storageThumbLegend,
      hint: settingsStrings.storageThumbHint,
      value: storageSettings.thumbnailSizeTier,
      options: thumbOptions,
      onChange: (tier) => actions.updateStorageSettings({ thumbnailSizeTier: tier }),
    }),
  ]);

  function budgetSelect(id, currentVal, onChange) {
    const select = element('select', { id, class: 'settings-select uk-select' }, cacheBudgetOptionsMb.map((mb) => {
      const option = element('option', {
        value: String(mb),
        text: mb === 0 ? settingsStrings.storageBudgetDefault : fill(settingsStrings.storageBudgetUnit, { mb }),
      });
      if (mb === currentVal) option.selected = true;
      return option;
    }));
    select.addEventListener('change', () => onChange(Number(select.value)));
    return select;
  }

  const budgetsBlock = element('section', {
    id: 'storage-budgets-block',
    class: 'settings-section',
    'aria-labelledby': 'storage-budgets-heading',
  }, [
    element('h3', { id: 'storage-budgets-heading', class: 'block-heading', text: settingsStrings.storageBudgetsTitle }),
    element('p', { text: settingsStrings.storageBudgetsIntro }),
    element('div', { class: 'settings-field-row' }, [
      element('label', { for: 'storage-budget-thumb', text: settingsStrings.storageBudgetThumbLabel }),
      budgetSelect('storage-budget-thumb', storageSettings.thumbnailCacheBudgetMb, (mb) =>
        actions.updateStorageSettings({ thumbnailCacheBudgetMb: mb }),
      ),
    ]),
    element('div', { class: 'settings-field-row' }, [
      element('label', { for: 'storage-budget-decode', text: settingsStrings.storageBudgetDecodeLabel }),
      budgetSelect('storage-budget-decode', storageSettings.decodeCacheBudgetMb, (mb) =>
        actions.updateStorageSettings({ decodeCacheBudgetMb: mb }),
      ),
    ]),
  ]);

  const categories = storageRuntime.categories ?? [];
  const catRows = categories.map((cat) => {
    const label = settingsStrings[CAT_LABEL_KEYS[cat.id]] ?? cat.id;
    const sizeText = cat.busy
      ? settingsStrings.storageCatBusy
      : cat.available
        ? fill(settingsStrings.storageCatUsage, {
          size: cat.bytes === null ? '?' : formatBytesText(cat.bytes),
          count: cat.count ?? 0,
        })
        : settingsStrings.storageCatUnavailable;

    const actionChildren = [];
    if (storageRuntime.confirmClearId === cat.id) {
      actionChildren.push(
        commandButton({
          id: `storage.confirmClear.${cat.id}`,
          label: settingsStrings.storageCatConfirmBtn,
          rank: 'destructive',
          onActivate: () => actions.confirmClearStorageCategory(cat.id),
        }),
        commandButton({
          id: `storage.cancelClear.${cat.id}`,
          label: settingsStrings.storageCatCancelBtn,
          rank: 'secondary',
          onActivate: actions.cancelClearStorageCategory,
        }),
      );
    } else {
      const clearBtn = commandButton({
        id: `storage.clear.${cat.id}`,
        label: settingsStrings.storageCatClearBtn,
        rank: 'secondary',
        onActivate: () => actions.askClearStorageCategory(cat.id),
      });
      actionChildren.push(cat.busy ? markUnavailable(clearBtn, settingsStrings.storageCatBusy) : clearBtn);
    }

    return element('li', { class: 'storage-cat-row', 'data-cache-id': cat.id }, [
      element('div', { class: 'storage-cat-meta' }, [
        element('span', { class: 'storage-cat-name', text: label }),
        element('span', { class: 'storage-cat-size', text: sizeText }),
      ]),
      element('div', { class: 'command-row' }, actionChildren),
    ]);
  });

  const categoriesBlock = element('section', {
    id: 'storage-categories-block',
    class: 'settings-section',
    'aria-labelledby': 'storage-categories-heading',
  }, [
    element('h3', { id: 'storage-categories-heading', class: 'block-heading', text: settingsStrings.storageCategoriesTitle }),
    element('p', { text: settingsStrings.storageCategoriesIntro }),
    element('ul', { class: 'storage-cat-list uk-list-frame' }, catRows),
  ]);

  return [
    element('p', {
      id: 'storage-status-line',
      class: 'settings-status-line',
      role: 'status',
      text: storageRuntime.statusMessage ?? '',
    }),
    originBlock,
    thumbBlock,
    budgetsBlock,
    categoriesBlock,
  ];
}
