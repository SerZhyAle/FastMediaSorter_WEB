import { CLOUD_PROVIDERS } from '../app/cloud-config.js';
import { booleanRow, commandButton, element, glyph, markUnavailable, topicGroup } from './components.js';

// Cloud drives UI view for F120 (CLOUD-SOURCES 0.1). Pure DOM rendering; all state and network
// operations live in web/app/cloud-session.js.

function providerTitle(provider, cs) {
  if (provider === 'google-drive') return cs.cloudProviderGoogle;
  if (provider === 'dropbox') return cs.cloudProviderDropbox;
  return cs.cloudProviderOneDrive;
}

function statusBadge(status, cs) {
  if (status === 'Authenticated') return { text: cs.cloudStateAuthenticated, cls: 'cloud-badge is-ok' };
  if (status === 'Authenticating') return { text: cs.cloudStateAuthenticating, cls: 'cloud-badge is-warn' };
  if (status === 'AuthFailed') return { text: cs.cloudStateAuthFailed, cls: 'cloud-badge is-err' };
  return { text: cs.cloudStateIdle, cls: 'cloud-badge' };
}

function fillText(template, values) {
  return String(template ?? '').replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));
}

function formatNotice(notice, cs) {
  if (!notice) return '';
  if (notice.code === 'clash') return fillText(cs.cloudStatusClash, { name: notice.message });
  if (notice.code === 'same') return cs.cloudStatusSame;
  if (notice.code === 'partial-copied-only') return fillText(cs.cloudStatusPartial, { name: notice.message });
  if (notice.code === 'trashed') return fillText(cs.cloudStatusTrashed, { name: notice.message });
  if (notice.code === 'deleted-permanent') return fillText(cs.cloudStatusDeletedPermanent, { name: notice.message });
  if (notice.code === 'cancelled') return cs.cloudStatusCancelled;
  if (notice.code === 'source-added') return fillText(cs.cloudStatusSourceAdded, { name: notice.message });
  if (notice.code === 'source-removed') return cs.cloudStatusSourceRemoved;
  if (notice.code === 'duplicate-source') return cs.cloudStatusDuplicate;
  return fillText(cs.cloudStatusOk, { name: notice.message || '' });
}

export function createCloudView({
  session,
  getStrings,
  getCloudStrings,
  getLanguage,
  format,
  hasLocalWriteAccess,
}) {
  const root = element('div', { id: 'cloud-view', class: 'cloud-surface' });
  let hostExpanded = false;
  let selectedDestId = '';
  let conflictPolicy = 'skip';

  function render() {
    const state = session.getViewState();
    const cs = getCloudStrings();
    const strings = getStrings();
    const lang = getLanguage();

    const sections = [];

    // 1. Provider cards
    const providerCards = CLOUD_PROVIDERS.map((provider) => {
      const cfg = state.configs[provider];
      const ps = state.providerStates[provider];
      const badge = statusBadge(ps.status, cs);
      const actionsRow = element('div', { class: 'cloud-actions' });

      if (ps.status === 'Authenticated') {
        if (provider === 'google-drive') {
          const pickBtn = commandButton({
            id: `cloud.pick.${provider}`,
            label: cs.cloudPickGoogleFolder,
            glyphMeaning: 'content.folder',
            rank: 'primary',
            onActivate: () => session.pickGoogleFolder(),
          });
          actionsRow.append(pickBtn);
        }
        actionsRow.append(
          commandButton({
            id: `cloud.signOut.${provider}`,
            label: cs.cloudSignOut,
            rank: 'secondary',
            onActivate: () => session.signOut(provider),
          }),
        );
      } else {
        const signInBtn = commandButton({
          id: `cloud.signIn.${provider}`,
          label: provider === 'google-drive' ? cs.cloudPickGoogleFolder : cs.cloudSignIn,
          glyphMeaning: 'source.cloud',
          rank: 'primary',
          onActivate: () => (provider === 'google-drive' ? session.pickGoogleFolder() : session.connect(provider)),
        });
        actionsRow.append(signInBtn);
        if (!cfg.enabled) {
          markUnavailable(signInBtn, cs[cfg.reasonKey] || cs.cloudDisabledNoHostConfig);
        }
      }

      const card = element('article', { class: 'cloud-card', 'data-provider': provider }, [
        element('div', { class: 'cloud-card-head' }, [
          element('h3', { class: 'cloud-card-title' }, [
            glyph('source.cloud'),
            element('span', { text: providerTitle(provider, cs) }),
          ]),
          element('span', { class: badge.cls, text: badge.text }),
        ]),
        ps.accountLabel ? element('p', { class: 'cloud-muted', text: ps.accountLabel }) : null,
        ps.errorMessage ? element('p', { class: 'cloud-muted', role: 'status', text: ps.errorMessage }) : null,
        actionsRow,
      ]);
      return card;
    });

    sections.push(
      element('section', { id: 'cloud-providers', class: 'cloud-section', 'aria-labelledby': 'cloud-providers-h' }, [
        element('h2', { id: 'cloud-providers-h', class: 'block-heading', text: cs.cloudProvidersHeading }),
        element('div', { class: 'cloud-provider-grid' }, providerCards),
      ]),
    );

    // 2. Host settings & opt-in tab sessionStorage
    const gdClientInput = element('input', {
      id: 'cloud-host-gd-client',
      type: 'text',
      class: 'cloud-field-input',
      value: state.hostConfig['google-drive']?.clientId || '',
    });
    const gdApiKeyInput = element('input', {
      id: 'cloud-host-gd-key',
      type: 'text',
      class: 'cloud-field-input',
      value: state.hostConfig['google-drive']?.apiKey || '',
    });
    const gdAppIdInput = element('input', {
      id: 'cloud-host-gd-app',
      type: 'text',
      class: 'cloud-field-input',
      value: state.hostConfig['google-drive']?.appId || '',
    });
    const dbKeyInput = element('input', {
      id: 'cloud-host-db-key',
      type: 'text',
      class: 'cloud-field-input',
      value: state.hostConfig.dropbox?.clientId || '',
    });
    const odClientInput = element('input', {
      id: 'cloud-host-od-client',
      type: 'text',
      class: 'cloud-field-input',
      value: state.hostConfig.onedrive?.clientId || '',
    });

    const hostBody = [
      booleanRow({
        id: 'cloud-session-optin',
        label: cs.cloudSessionOptInLabel,
        explanation: cs.cloudSessionOptInHint,
        checked: state.sessionStorageOptIn,
        onChange: (checked) => session.setSessionStorageOptIn(checked),
      }),
      element('p', { class: 'cloud-muted', text: cs.cloudHostConfigNote }),
      element('div', { class: 'cloud-host-fields' }, [
        element('label', { class: 'cloud-field', for: 'cloud-host-gd-client' }, [
          element('span', { text: cs.cloudGoogleClientIdLabel }),
          gdClientInput,
        ]),
        element('label', { class: 'cloud-field', for: 'cloud-host-gd-key' }, [
          element('span', { text: cs.cloudGoogleApiKeyLabel }),
          gdApiKeyInput,
        ]),
        element('label', { class: 'cloud-field', for: 'cloud-host-gd-app' }, [
          element('span', { text: cs.cloudGoogleAppIdLabel }),
          gdAppIdInput,
        ]),
        element('label', { class: 'cloud-field', for: 'cloud-host-db-key' }, [
          element('span', { text: cs.cloudDropboxAppKeyLabel }),
          dbKeyInput,
        ]),
        element('label', { class: 'cloud-field', for: 'cloud-host-od-client' }, [
          element('span', { text: cs.cloudOneDriveClientIdLabel }),
          odClientInput,
        ]),
      ]),
      element('div', { class: 'cloud-actions' }, [
        commandButton({
          id: 'cloud.saveHostConfig',
          label: cs.cloudSaveHostConfig,
          rank: 'secondary',
          onActivate: () => session.updateHostConfig({
            'google-drive': { clientId: gdClientInput.value, apiKey: gdApiKeyInput.value, appId: gdAppIdInput.value },
            dropbox: { clientId: dbKeyInput.value },
            onedrive: { clientId: odClientInput.value },
          }),
        }),
        commandButton({
          id: 'cloud.clearHostConfig',
          label: cs.cloudClearHostConfig,
          rank: 'secondary',
          onActivate: () => session.resetHostConfig(),
        }),
      ]),
    ];

    sections.push(
      topicGroup({
        id: 'cloud-host-settings',
        title: cs.cloudHostSettingsHeading,
        expanded: hostExpanded,
        onToggle: (next) => { hostExpanded = next; },
        body: hostBody,
      }),
    );

    // 3. Saved sources
    const sourceItems = state.savedSources.map((src) => {
      const isSelected = src.id === state.activeSourceId;
      return element('li', { class: `cloud-item${isSelected ? ' is-selected' : ''}`, 'data-source-id': src.id }, [
        element('div', { class: 'cloud-item-head' }, [
          element('div', {}, [
            element('strong', { text: src.label }),
            element('div', { class: 'cloud-item-meta', text: `${providerTitle(src.provider, cs)} - ${src.accountLabel}` }),
          ]),
          element('div', { class: 'cloud-actions' }, [
            commandButton({
              id: `cloud.openSource.${src.id}`,
              label: cs.cloudSourceOpen,
              rank: 'primary',
              onActivate: () => session.openSource(src.id),
            }),
            commandButton({
              id: `cloud.removeSource.${src.id}`,
              label: cs.cloudSourceRemove,
              rank: 'secondary',
              onActivate: () => session.removeSource(src.id),
            }),
          ]),
        ]),
        element('div', { class: 'cloud-row' }, [
          booleanRow({
            id: `cloud-dest-${src.id}`,
            label: cs.cloudSourceDestinationToggle,
            checked: src.isDestination,
            onChange: () => session.toggleSourceFlag(src.id, 'isDestination'),
          }),
          booleanRow({
            id: `cloud-subdirs-${src.id}`,
            label: cs.cloudSourceSubdirsToggle,
            checked: src.scanSubdirectories,
            onChange: () => session.toggleSourceFlag(src.id, 'scanSubdirectories'),
          }),
        ]),
      ]);
    });

    sections.push(
      element('section', { id: 'cloud-sources', class: 'cloud-section', 'aria-labelledby': 'cloud-sources-h' }, [
        element('h2', { id: 'cloud-sources-h', class: 'block-heading', text: cs.cloudSourcesHeading }),
        element('p', { class: 'cloud-muted', text: cs.cloudSourcesRemoveNote }),
        sourceItems.length > 0
          ? element('ul', { class: 'cloud-list uk-list-frame' }, sourceItems)
          : element('p', { class: 'cloud-muted', text: cs.cloudSourcesEmpty }),
      ]),
    );

    // 4. Folder browser & transfers
    const browserContent = [];
    if (state.statusNotice) {
      browserContent.push(element('p', { class: 'cloud-notice uk-notice uk-notice-info', role: 'status', text: formatNotice(state.statusNotice, cs) }));
    }
    if (state.browseError) {
      browserContent.push(
        element('div', { class: 'cloud-alert uk-notice uk-notice-error', role: 'alert' }, [
          element('p', { text: `${state.browseError.message} ${cs.cloudErrorRetryHint}` }),
        ]),
      );
    }
    if (state.activeTransfer) {
      const pct = state.activeTransfer.totalBytes > 0
        ? Math.min(100, Math.round((state.activeTransfer.doneBytes / state.activeTransfer.totalBytes) * 100))
        : 0;
      browserContent.push(
        element('div', { class: 'cloud-notice uk-notice uk-notice-info', role: 'status' }, [
          element('p', {
            text: fillText(cs.cloudTransferActive, {
              name: state.activeTransfer.label,
              done: format.size(state.activeTransfer.doneBytes, lang),
              total: format.size(state.activeTransfer.totalBytes, lang),
            }),
          }),
          element('progress', { class: 'cloud-progress', value: String(pct), max: '100' }),
          commandButton({
            id: 'cloud.cancelTransfer',
            label: cs.cloudTransferCancel,
            rank: 'secondary',
            onActivate: () => session.cancelTransfer(),
          }),
        ]),
      );
    }
    if (state.pendingDelete) {
      const pd = state.pendingDelete;
      const permCheck = element('input', {
        id: 'cloud-delete-perm',
        type: 'checkbox',
        checked: pd.permanent,
        onchange: () => session.setPendingDeletePermanent(permCheck.checked),
      });
      browserContent.push(
        element('div', { class: 'cloud-confirm uk-dialog', role: 'dialog', 'aria-labelledby': 'cloud-del-h', 'data-width': 'narrow' }, [
          element('h3', { id: 'cloud-del-h', class: 'block-heading', text: cs.cloudDeleteConfirmTitle }),
          element('p', { text: fillText(cs.cloudDeleteTrashHint, { name: pd.item.name }) }),
          element('label', { class: 'cloud-row uk-check', for: 'cloud-delete-perm' }, [
            permCheck,
            element('span', { text: cs.cloudDeletePermanentLabel }),
          ]),
          element('div', { class: 'cloud-actions uk-answer-row' }, [
            commandButton({
              id: 'cloud.deleteCancel',
              label: cs.cloudCancelBtn,
              rank: 'secondary',
              onActivate: () => session.cancelPendingDelete(),
            }),
            commandButton({
              id: 'cloud.deleteConfirm',
              label: cs.cloudDeleteConfirmBtn,
              rank: 'danger',
              onActivate: () => session.confirmPendingDelete(),
            }),
          ]),
        ]),
      );
    }
    if (state.pendingConflict) {
      const pc = state.pendingConflict;
      const itemName = pc.item?.name || pc.file?.name || '';
      browserContent.push(
        element('div', { class: 'cloud-confirm uk-dialog', role: 'dialog', 'aria-labelledby': 'cloud-conflict-h', 'data-width': 'narrow' }, [
          element('h3', { id: 'cloud-conflict-h', class: 'block-heading', text: cs.cloudConflictTitle }),
          element('p', { text: fillText(cs.cloudConflictPrompt, { name: itemName }) }),
          element('div', { class: 'cloud-actions uk-answer-row' }, [
            commandButton({ id: 'cloud.conflictSkip', label: cs.cloudConflictSkip, rank: 'secondary', onActivate: () => session.resolveConflict('skip') }),
            commandButton({ id: 'cloud.conflictRename', label: cs.cloudConflictRename, rank: 'primary', onActivate: () => session.resolveConflict('rename') }),
            commandButton({ id: 'cloud.conflictOverwrite', label: cs.cloudConflictOverwrite, rank: 'danger', onActivate: () => session.resolveConflict('overwrite') }),
          ]),
        ]),
      );
    }

    if (!state.currentFolder) {
      browserContent.push(element('p', { class: 'cloud-muted', text: cs.cloudSelectPrompt }));
    } else {
      const uploadInput = element('input', {
        id: 'cloud-upload-input',
        type: 'file',
        multiple: true,
        class: 'cloud-file-input-hidden',
        onchange: () => {
          if (uploadInput.files?.length) session.uploadFiles(uploadInput.files, { conflict: conflictPolicy });
        },
      });
      const upBtn = commandButton({
        id: 'cloud.up',
        label: cs.cloudUp,
        glyphMeaning: 'nav.back',
        rank: 'secondary',
        onActivate: () => session.navigateUp(),
      });
      if (!state.canNavigateUp) markUnavailable(upBtn, cs.cloudUp);

      browserContent.push(
        element('div', { class: 'cloud-toolbar' }, [
          element('strong', { text: `${providerTitle(state.currentFolder.provider, cs)}: ${state.currentFolder.label}` }),
          upBtn,
          commandButton({ id: 'cloud.refresh', label: cs.cloudRefresh, rank: 'secondary', onActivate: () => session.refresh() }),
          commandButton({ id: 'cloud.saveSource', label: cs.cloudSaveSource, rank: 'secondary', onActivate: () => session.saveCurrentFolderAsSource() }),
          commandButton({ id: 'cloud.upload', label: cs.cloudUploadFiles, rank: 'primary', onActivate: () => uploadInput.click() }),
          uploadInput,
        ]),
      );

      // Filter, sort, kinds, destination & conflict controls
      const filterInput = element('input', {
        id: 'cloud-filter',
        type: 'search',
        class: 'cloud-field-input',
        placeholder: cs.cloudFilterPlaceholder,
        value: state.filterText,
        oninput: () => session.setBrowseOptions({ filterText: filterInput.value }),
      });
      const sortSelect = element('select', {
        id: 'cloud-sort',
        class: 'cloud-field-input',
        onchange: () => session.setBrowseOptions({ sortKey: sortSelect.value }),
      }, [
        element('option', { value: 'name', text: cs.cloudSortName, selected: state.sortKey === 'name' }),
        element('option', { value: 'date', text: cs.cloudSortDate, selected: state.sortKey === 'date' }),
        element('option', { value: 'size', text: cs.cloudSortSize, selected: state.sortKey === 'size' }),
      ]);
      const reverseBox = element('input', {
        id: 'cloud-reverse',
        type: 'checkbox',
        checked: state.descending,
        onchange: () => session.setBrowseOptions({ descending: reverseBox.checked }),
      });
      const hiddenBox = element('input', {
        id: 'cloud-show-hidden',
        type: 'checkbox',
        checked: state.showHidden,
        onchange: () => session.setBrowseOptions({ showHidden: hiddenBox.checked }),
      });

      const availableDests = state.destinations.filter((d) =>
        !(d.provider === state.currentFolder.provider && d.accountId === state.currentFolder.accountId && d.folderIdOrPath === state.currentFolder.folderIdOrPath),
      );
      if (availableDests.length > 0 && !availableDests.some((d) => d.id === selectedDestId)) {
        selectedDestId = availableDests[0].id;
      } else if (availableDests.length === 0) {
        selectedDestId = '';
      }

      const destSelect = element('select', {
        id: 'cloud-dest-select',
        class: 'cloud-field-input',
        onchange: () => { selectedDestId = destSelect.value; },
      }, availableDests.length > 0
        ? availableDests.map((d) => element('option', {
          value: d.id,
          text: `${providerTitle(d.provider, cs)}: ${d.label}`,
          selected: d.id === selectedDestId,
        }))
        : [element('option', { value: '', text: '-' })]);

      const conflictSelect = element('select', {
        id: 'cloud-conflict-select',
        class: 'cloud-field-input',
        onchange: () => { conflictPolicy = conflictSelect.value; },
      }, [
        element('option', { value: 'skip', text: cs.cloudConflictSkip, selected: conflictPolicy === 'skip' }),
        element('option', { value: 'rename', text: cs.cloudConflictRename, selected: conflictPolicy === 'rename' }),
        element('option', { value: 'overwrite', text: cs.cloudConflictOverwrite, selected: conflictPolicy === 'overwrite' }),
      ]);

      browserContent.push(
        element('div', { class: 'cloud-filters' }, [
          element('label', { class: 'cloud-field', for: 'cloud-filter' }, [
            element('span', { text: cs.cloudFilterLabel }),
            filterInput,
          ]),
          element('label', { class: 'cloud-field', for: 'cloud-sort' }, [
            element('span', { text: cs.cloudSortLabel }),
            sortSelect,
          ]),
          element('label', { class: 'cloud-row', for: 'cloud-reverse' }, [reverseBox, element('span', { text: cs.cloudReverse })]),
          element('label', { class: 'cloud-row', for: 'cloud-show-hidden' }, [hiddenBox, element('span', { text: cs.cloudShowHidden })]),
          element('label', { class: 'cloud-field', for: 'cloud-dest-select' }, [
            element('span', { text: cs.cloudDestinationLabel }),
            destSelect,
          ]),
          element('label', { class: 'cloud-field', for: 'cloud-conflict-select' }, [
            element('span', { text: cs.cloudConflictLabel }),
            conflictSelect,
          ]),
        ]),
      );

      if (state.loading) {
        browserContent.push(element('p', { class: 'cloud-muted', role: 'status', text: cs.cloudLoading }));
      } else if (!state.browseError) {
        const rows = [];
        for (const folder of state.arranged.folders) {
          rows.push(
            element('li', { class: 'cloud-item', 'data-item-id': folder.id }, [
              element('div', { class: 'cloud-item-head' }, [
                element('div', { class: 'cloud-row' }, [
                  glyph('content.folder'),
                  element('strong', { dir: 'ltr', class: 'ltr-token', text: folder.name }),
                ]),
                commandButton({
                  id: `cloud.openFolder.${folder.id}`,
                  label: cs.cloudSourceOpen,
                  rank: 'primary',
                  onActivate: () => session.openSubfolder(folder),
                }),
              ]),
            ]),
          );
        }
        for (const file of state.arranged.files) {
          const itemActions = element('div', { class: 'cloud-actions' });
          if (file.isVirtual) {
            itemActions.append(element('span', { class: 'cloud-badge is-warn', text: cs.cloudVirtualBadge }));
          } else {
            itemActions.append(
              commandButton({
                id: `cloud.view.${file.id}`,
                label: cs.cloudActionOpen,
                rank: 'primary',
                onActivate: () => session.openItemInViewer(file),
              }),
              commandButton({
                id: `cloud.copyLocal.${file.id}`,
                label: hasLocalWriteAccess ? cs.cloudActionCopyLocal : cs.cloudActionDownloadLocal,
                rank: 'secondary',
                onActivate: () => session.copyToLocal(file, { conflict: conflictPolicy, useDirectoryPicker: hasLocalWriteAccess }),
              }),
            );
            const moveLocalBtn = commandButton({
              id: `cloud.moveLocal.${file.id}`,
              label: cs.cloudActionMoveLocal,
              rank: 'secondary',
              onActivate: () => session.moveToLocal(file, { conflict: conflictPolicy }),
            });
            itemActions.append(moveLocalBtn);
            if (!hasLocalWriteAccess) markUnavailable(moveLocalBtn, cs.cloudMoveLocalDisabledReason);

            const copyCloudBtn = commandButton({
              id: `cloud.copyCloud.${file.id}`,
              label: cs.cloudActionCopyCloud,
              rank: 'secondary',
              onActivate: () => session.transferToCloud(file, selectedDestId, { mode: 'copy', conflict: conflictPolicy }),
            });
            const moveCloudBtn = commandButton({
              id: `cloud.moveCloud.${file.id}`,
              label: cs.cloudActionMoveCloud,
              rank: 'secondary',
              onActivate: () => session.transferToCloud(file, selectedDestId, { mode: 'move', conflict: conflictPolicy }),
            });
            itemActions.append(copyCloudBtn, moveCloudBtn);
            if (!selectedDestId) {
              markUnavailable(copyCloudBtn, cs.cloudNoDestinationReason);
              markUnavailable(moveCloudBtn, cs.cloudNoDestinationReason);
            }
          }
          itemActions.append(
            commandButton({
              id: `cloud.delete.${file.id}`,
              label: cs.cloudActionDelete,
              rank: 'danger',
              onActivate: () => session.requestDelete(file),
            }),
          );

          const metaParts = [file.category || strings.unknown || 'OTHER'];
          if (!file.isVirtual) metaParts.push(format.size(file.size, lang));
          if (file.lastModified) metaParts.push(format.date(file.lastModified, lang));
          rows.push(
            element('li', { class: 'cloud-item', 'data-item-id': file.id }, [
              element('div', { class: 'cloud-item-head' }, [
                element('div', {}, [
                  element('strong', { dir: 'ltr', class: 'ltr-token', text: file.name }),
                  element('div', { class: 'cloud-item-meta', text: metaParts.join(' - ') }),
                ]),
                itemActions,
              ]),
            ]),
          );
        }

        if (rows.length > 0) {
          browserContent.push(element('ul', { class: 'cloud-list' }, rows));
        } else {
          browserContent.push(element('p', { class: 'cloud-muted', text: cs.cloudFolderEmpty }));
        }
      }
    }

    sections.push(
      element('section', { id: 'cloud-browser', class: 'cloud-section', 'aria-labelledby': 'cloud-browser-h' }, [
        element('h2', { id: 'cloud-browser-h', class: 'block-heading', text: cs.cloudBrowserHeading }),
        ...browserContent,
      ]),
    );

    root.replaceChildren(...sections);
  }

  render();
  return { root, update: render, dispose: () => {} };
}
