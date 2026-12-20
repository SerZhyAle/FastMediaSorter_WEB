import { commandButton, element, markUnavailable, noticeBar, openNativeDialog } from './components.js';
import { fill, formatTime, section } from './account-parts.js';
import { stepAdvice } from './check-steps.js';
import { accountMessage, scheduleMessage } from '../app/account-messages.js';
import { log } from '../data/log.js';
import {
  buildScheduleDefinition,
  checkReadOnlyPlace,
  maxNameLength,
  minIntervalMinutes,
  minKeepCount,
  maxKeepCount,
  scheduleActions,
  scheduleConflicts,
  scheduleFileTypes,
  scheduleTimeFilters,
} from '../app/schedule-session.js';

// Browser requester UI for DEVICE-EXCHANGE 1.15 (REMOTE-SCHEDULE-2026-11-15.md).
// Mounted inside #/exchange as #account-schedules; hidden when the server does not advertise
// `schedule` + `sealed` or when no account device declares `schedule-v1` (item FV).

const actionLabelKeys = Object.freeze({
  copy: 'scheduleActionCopy',
  move: 'scheduleActionMove',
  delete: 'scheduleActionDelete',
  archive: 'scheduleActionArchive',
  backup: 'scheduleActionBackup',
});

const fileTypeLabelKeys = Object.freeze({
  all: 'scheduleTypeAll',
  images: 'scheduleTypeImages',
  audio: 'scheduleTypeAudio',
  video: 'scheduleTypeVideo',
  documents: 'scheduleTypeDocuments',
});

const timeFilterLabelKeys = Object.freeze({
  all: 'scheduleFilterAll',
  'since-last-run': 'scheduleFilterSinceLastRun',
  'last-hour': 'scheduleFilterLastHour',
  'last-day': 'scheduleFilterLastDay',
});

const conflictLabelKeys = Object.freeze({
  skip: 'scheduleConflictSkip',
  overwrite: 'scheduleConflictOverwrite',
  'keep-both': 'scheduleConflictKeepBoth',
});

const outcomeLabelKeys = Object.freeze({
  ok: 'scheduleOutcomeOk',
  failed: 'scheduleOutcomeFailed',
  refused: 'scheduleOutcomeRefused',
  skipped: 'scheduleOutcomeSkipped',
  cancelled: 'scheduleOutcomeCancelled',
  none: 'scheduleOutcomeNone',
});

const triggerLabelKeys = Object.freeze({
  schedule: 'scheduleTriggerSchedule',
  'run-now': 'scheduleTriggerRunNow',
  'catch-up': 'scheduleTriggerCatchUp',
});

const memberToFieldId = Object.freeze({
  'definition.name': 'schedule-name',
  'definition.action': 'schedule-action',
  'definition.source': 'schedule-source-place',
  'definition.source.path': 'schedule-source-path',
  'definition.destination': 'schedule-dest-place',
  'definition.destination.path': 'schedule-dest-path',
  'definition.at': 'schedule-hour',
  'definition.at.hour': 'schedule-hour',
  'definition.at.minute': 'schedule-minute',
  'definition.intervalMinutes': 'schedule-interval',
  'definition.keepCount': 'schedule-keep-count',
  'definition.fileTypes': 'schedule-file-types',
  'definition.timeFilter': 'schedule-time-filter',
  'definition.conflict': 'schedule-conflict',
  'definition.deleteOriginalsAfterVerify': 'schedule-delete-originals',
  'definition.conditions': 'schedule-name-mask',
  'definition.conditions.nameMask': 'schedule-name-mask',
  'definition.conditions.excludeMask': 'schedule-exclude-mask',
  'definition.conditions.minAgeHours': 'schedule-min-age',
  'definition.conditions.maxAgeHours': 'schedule-max-age',
  'definition.conditions.minSizeBytes': 'schedule-min-size',
  'definition.conditions.maxSizeBytes': 'schedule-max-size',
  'definition.conditions.includeHidden': 'schedule-include-hidden',
});

export function createScheduleUiState() {
  return {
    autoLoaded: new Set(),
    expandedHistory: new Set(),
    editor: null,
    localError: '',
    invalidMember: '',
  };
}

function logError(error) {
  log.error(`schedule action failed (${error && error.name})`);
}

function pad2(num) {
  return String(Math.max(0, Math.floor(Number(num) || 0))).padStart(2, '0');
}

function placeKey(loc) {
  if (!loc || loc.kind === 'local') return '';
  return `${loc.deviceId}::${loc.resourceId}`;
}

function parsePlaceKey(key) {
  const idx = String(key ?? '').indexOf('::');
  if (idx <= 0) return null;
  return { deviceId: key.slice(0, idx), resourceId: key.slice(idx + 2) };
}

function formatLocation(loc, places, scheduleStrings) {
  if (!loc) return '-';
  if (loc.kind === 'local') {
    return fill(scheduleStrings.scheduleLocalPath, { label: loc.label || '-' });
  }
  const match = places.find((p) => p.deviceId === loc.deviceId && p.resourceId === loc.resourceId);
  const base = match ? match.name : loc.resourceId;
  return loc.path ? `${base}/${loc.path}` : base;
}

function operationTitle(op, places, scheduleStrings) {
  const name = typeof op?.definition?.name === 'string' ? op.definition.name.trim() : '';
  if (name) return name;
  const action = scheduleStrings[actionLabelKeys[op?.definition?.action]] ?? op?.definition?.action ?? '';
  const src = formatLocation(op?.definition?.source, places, scheduleStrings);
  return `${action} - ${src}`;
}

function makeDraftFromOp(op, places) {
  const def = op?.definition ?? {};
  const fallbackPlace = places[0] ? `${places[0].deviceId}::${places[0].resourceId}` : '';
  const srcKey = def.source?.kind === 'local' ? '' : (placeKey(def.source) || fallbackPlace);
  const dstKey = def.destination?.kind === 'local' ? '' : (placeKey(def.destination) || fallbackPlace);
  const cond = def.conditions ?? {};
  const fileTypes = Array.isArray(def.fileTypes) && def.fileTypes.length > 0 ? def.fileTypes[0] : 'all';
  return {
    operationId: op?.operationId ?? null,
    existing: op ? def : null,
    name: def.name ?? '',
    action: def.action ?? 'copy',
    enabled: def.enabled !== false,
    sourcePlace: srcKey,
    sourcePath: def.source?.kind === 'local' ? '' : (def.source?.path ?? ''),
    destPlace: dstKey,
    destPath: def.destination?.kind === 'local' ? '' : (def.destination?.path ?? ''),
    hour: String(def.at?.hour ?? 2),
    minute: String(def.at?.minute ?? 0),
    intervalMinutes: String(def.intervalMinutes ?? 60),
    fileType: scheduleFileTypes.includes(fileTypes) ? fileTypes : 'all',
    timeFilter: def.timeFilter ?? 'all',
    conflict: def.conflict ?? 'skip',
    deleteOriginalsAfterVerify: def.deleteOriginalsAfterVerify === true,
    keepCount: String(def.keepCount ?? 5),
    nameMask: cond.nameMask ?? '',
    excludeMask: cond.excludeMask ?? '',
    minAgeHours: cond.minAgeHours !== undefined ? String(cond.minAgeHours) : '',
    maxAgeHours: cond.maxAgeHours !== undefined ? String(cond.maxAgeHours) : '',
    minSizeBytes: cond.minSizeBytes !== undefined ? String(cond.minSizeBytes) : '',
    maxSizeBytes: cond.maxSizeBytes !== undefined ? String(cond.maxSizeBytes) : '',
    includeHidden: cond.includeHidden === true,
    conditionsOpen: Boolean(
      cond.nameMask || cond.excludeMask || cond.minAgeHours !== undefined || cond.maxAgeHours !== undefined
      || cond.minSizeBytes !== undefined || cond.maxSizeBytes !== undefined || cond.includeHidden,
    ),
  };
}

function draftToInput(draft) {
  if (draft.existing && (draft.existing.source?.kind === 'local' || draft.existing.destination?.kind === 'local')) {
    return {
      name: draft.name,
      enabled: Boolean(draft.enabled),
      at: { hour: Number(draft.hour), minute: Number(draft.minute) },
      intervalMinutes: Number(draft.intervalMinutes),
    };
  }
  const srcRef = parsePlaceKey(draft.sourcePlace);
  const dstRef = parsePlaceKey(draft.destPlace);
  const out = {
    name: draft.name,
    action: draft.action,
    enabled: Boolean(draft.enabled),
    source: srcRef ? { deviceId: srcRef.deviceId, resourceId: srcRef.resourceId, path: draft.sourcePath } : null,
    at: { hour: Number(draft.hour), minute: Number(draft.minute) },
    intervalMinutes: Number(draft.intervalMinutes),
  };
  if (draft.action !== 'delete') {
    out.destination = dstRef ? { deviceId: dstRef.deviceId, resourceId: dstRef.resourceId, path: draft.destPath } : null;
  }
  if (draft.action === 'backup') {
    out.keepCount = Number(draft.keepCount);
  } else {
    out.fileTypes = [draft.fileType || 'all'];
    out.timeFilter = draft.timeFilter || 'all';
    if (draft.action === 'copy' || draft.action === 'move' || draft.action === 'archive') {
      out.conflict = draft.conflict || 'skip';
    }
    if (draft.action === 'archive') {
      out.deleteOriginalsAfterVerify = Boolean(draft.deleteOriginalsAfterVerify);
    }
    const conditions = {};
    if (draft.nameMask.trim()) conditions.nameMask = draft.nameMask.trim();
    if (draft.excludeMask.trim()) conditions.excludeMask = draft.excludeMask.trim();
    if (draft.minAgeHours !== '') conditions.minAgeHours = Number(draft.minAgeHours);
    if (draft.maxAgeHours !== '') conditions.maxAgeHours = Number(draft.maxAgeHours);
    if (draft.minSizeBytes !== '') conditions.minSizeBytes = Number(draft.minSizeBytes);
    if (draft.maxSizeBytes !== '') conditions.maxSizeBytes = Number(draft.maxSizeBytes);
    if (draft.includeHidden) conditions.includeHidden = true;
    out.conditions = conditions;
  }
  return out;
}

function scheduleRefusalBlock(msg, strings, language, host, command) {
  if (!msg) return null;
  const info = scheduleMessage(msg.reason, language, { source: msg.source, member: msg.member ?? '', host });
  return noticeBar({
    className: 'account-message',
    tone: 'warning',
    glyphMeaning: 'status.warning',
    role: 'alert',
    children: [
      element('p', { class: 'account-message-what', text: info.what }),
      stepAdvice({ message: msg, steps: info.steps, className: 'account-message-advice', command, nextLabel: strings.accountNextStep }),
      info.code ? element('details', { class: 'account-message-details' }, [
        element('summary', { text: strings.accountDetails }),
        element('code', { text: info.code }),
      ]) : null,
    ],
  });
}

export function scheduleSection({
  state,
  strings,
  scheduleStrings,
  language,
  host,
  root,
  handlers,
  uiState = createScheduleUiState(),
}) {
  if (!state?.supported || !Array.isArray(state.targets) || state.targets.length === 0) return null;

  const selected = state.targets.find((t) => t.deviceId === state.selectedDeviceId) ?? state.targets[0];
  if (selected && !selected.state && selected.presence === 'online'
    && !selected.placesLoaded && !selected.listLoaded
    && !selected.loadingPlaces && !selected.loadingList
    && !uiState.autoLoaded.has(selected.deviceId)) {
    uiState.autoLoaded.add(selected.deviceId);
    queueMicrotask(() => {
      Promise.resolve(handlers.refresh(selected.deviceId)).catch(logError);
    });
  }

  const children = [
    element('p', { class: 'explanation', text: scheduleStrings.scheduleIntro }),
  ];

  // Target device picker (devices advertising `schedule-v1`).
  const targetItems = state.targets.map((target) => {
    const isSelected = target.deviceId === selected.deviceId;
    const blocked = target.state === 'e2e-missing' || target.state === 'key-changed';
    const statusText = blocked
      ? accountMessage(target.state, language).what
      : (target.presence === 'online' ? strings.devicesOnline : scheduleStrings.scheduleOfflineTarget);
    const btn = commandButton({
      id: `schedule.select.${target.deviceId}`,
      label: target.deviceName || target.deviceId,
      rank: isSelected && !blocked ? 'primary' : 'secondary',
      attributes: {
        'aria-pressed': isSelected ? 'true' : 'false',
        'aria-label': fill(scheduleStrings.scheduleSelectDevice, { name: target.deviceName || target.deviceId }),
      },
      onActivate: () => {
        if (blocked) return;
        uiState.editor = null;
        uiState.localError = '';
        uiState.invalidMember = '';
        handlers.selectDevice(target.deviceId);
      },
    });
    const control = blocked ? markUnavailable(btn, statusText) : btn;
    return element('li', { class: 'schedule-device-tab' }, [
      control,
      !blocked ? element('span', { class: 'schedule-device-meta', text: statusText }) : null,
    ]);
  });
  children.push(element('ul', { class: 'schedule-device-tabs', 'aria-label': scheduleStrings.scheduleDevicesLabel }, targetItems));

  const targetBlocked = selected.state === 'e2e-missing' || selected.state === 'key-changed';
  if (targetBlocked) {
    return section('account-schedules', scheduleStrings.scheduleTitle, children);
  }

  // Toolbar: Refresh + New schedule
  const refreshBtn = commandButton({
    id: 'schedule.refresh',
    label: scheduleStrings.scheduleRefresh,
    rank: 'secondary',
    attributes: { 'aria-disabled': (selected.loadingPlaces || selected.loadingList) ? 'true' : null },
    onActivate: () => {
      if (selected.loadingPlaces || selected.loadingList) return;
      Promise.resolve(handlers.refresh(selected.deviceId)).catch(logError);
    },
  });
  const newBtn = commandButton({
    id: 'schedule.new',
    label: scheduleStrings.scheduleNew,
    rank: 'primary',
    onActivate: () => {
      uiState.localError = '';
      uiState.invalidMember = '';
      uiState.editor = makeDraftFromOp(null, selected.places);
      handlers.redraw();
    },
  });
  const noPlaces = selected.placesLoaded && selected.places.length === 0;
  children.push(element('div', { class: 'command-row' }, [
    refreshBtn,
    noPlaces ? markUnavailable(newBtn, scheduleStrings.scheduleNoPlaces) : newBtn,
  ]));

  // Status / refusal notice
  const refusalNode = scheduleRefusalBlock(selected.message, strings, language, host, 'schedule.nextStep');
  if (refusalNode) children.push(refusalNode);
  if (uiState.localError) {
    children.push(element('p', { class: 'field-error', role: 'alert', id: 'schedule-form-error', text: uiState.localError }));
  } else if (selected.notice) {
    children.push(element('p', { role: 'status', id: 'schedule-status', text: scheduleStrings[selected.notice.key] ?? '' }));
  } else if (selected.busy) {
    children.push(element('p', { role: 'status', id: 'schedule-status', text: scheduleStrings.scheduleSending }));
  } else if (selected.loadingPlaces) {
    children.push(element('p', { role: 'status', id: 'schedule-status', text: scheduleStrings.scheduleLoadingPlaces }));
  } else if (selected.loadingList) {
    children.push(element('p', { role: 'status', id: 'schedule-status', text: scheduleStrings.scheduleLoading }));
  }

  if (selected.placesTruncated) {
    children.push(element('p', { class: 'explanation', text: scheduleStrings.schedulePlacesTruncated }));
  }
  if (selected.operationsTruncated) {
    children.push(element('p', { class: 'explanation', text: scheduleStrings.scheduleListTruncated }));
  }

  const invalidFieldId = memberToFieldId[uiState.invalidMember || selected.message?.member || ''] ?? '';

  // Inline create/edit form
  if (uiState.editor) {
    const draft = uiState.editor;
    const isEdit = Boolean(draft.operationId);

    function fieldBox(id, labelText, control, hint = '') {
      if (id === invalidFieldId) control.setAttribute('aria-invalid', 'true');
      return element('div', { class: 'local-field account-field' }, [
        element('label', { for: id, text: labelText }),
        control,
        hint ? element('p', { class: 'explanation', text: hint }) : null,
      ]);
    }

    function placeSelect(id, value, onChange) {
      const options = selected.places.map((p) => {
        const key = `${p.deviceId}::${p.resourceId}`;
        const label = p.readOnly ? fill(scheduleStrings.schedulePlaceReadOnlyTag, { name: p.name }) : p.name;
        return element('option', { value: key, text: label, selected: key === value ? 'selected' : null });
      });
      const sel = element('select', { id, class: 'uk-input' }, options);
      sel.value = value;
      sel.addEventListener('change', () => onChange(sel.value));
      return sel;
    }

    function textInput(id, value, { type = 'text', dir = null, maxlength, min, max, step, onInput }) {
      const attrs = { id, type, class: 'text-field uk-input', value: String(value ?? '') };
      if (dir) attrs.dir = dir;
      if (maxlength !== undefined) attrs.maxlength = maxlength;
      if (min !== undefined) attrs.min = String(min);
      if (max !== undefined) attrs.max = String(max);
      if (step !== undefined) attrs.step = String(step);
      const input = element('input', attrs);
      input.addEventListener('input', () => onInput(input.value));
      return input;
    }

    function enumSelect(id, current, values, labels, onChange) {
      const opts = values.map((v) => element('option', {
        value: v,
        text: scheduleStrings[labels[v]] ?? v,
        selected: v === current ? 'selected' : null,
      }));
      const sel = element('select', { id, class: 'uk-input' }, opts);
      sel.value = current;
      sel.addEventListener('change', () => onChange(sel.value));
      return sel;
    }

    const enabledCheck = element('input', {
      id: 'schedule-enabled',
      type: 'checkbox',
      class: 'boolean-check uk-checkbox',
    });
    enabledCheck.checked = Boolean(draft.enabled);
    enabledCheck.addEventListener('change', () => {
      draft.enabled = enabledCheck.checked;
    });

    const formFields = [
      fieldBox('schedule-name', scheduleStrings.scheduleFieldName, textInput('schedule-name', draft.name, {
        maxlength: maxNameLength,
        onInput: (v) => { draft.name = v; },
      })),
      fieldBox('schedule-action', scheduleStrings.scheduleFieldAction, enumSelect('schedule-action', draft.action, scheduleActions, actionLabelKeys, (v) => {
        draft.action = v;
        handlers.redraw();
      })),
      element('div', { class: 'local-field account-field' }, [
        element('label', { for: 'schedule-enabled', class: 'settings-standard-group-label uk-check' }, [
          enabledCheck,
          element('span', { text: scheduleStrings.scheduleFieldEnabled }),
        ]),
      ]),
    ];
    const isLocalSource = isEdit && draft.existing?.source?.kind === 'local';
    const isLocalDest = isEdit && draft.existing?.destination?.kind === 'local';
    if (isLocalSource) {
      formFields.push(
        fieldBox('schedule-source-place', scheduleStrings.scheduleFieldSourcePlace, element('span', {
          id: 'schedule-source-place',
          class: 'explanation',
          text: formatLocation(draft.existing.source, selected.places, scheduleStrings),
        })),
      );
    } else {
      formFields.push(
        fieldBox('schedule-source-place', scheduleStrings.scheduleFieldSourcePlace, placeSelect('schedule-source-place', draft.sourcePlace, (v) => {
          draft.sourcePlace = v;
        })),
        fieldBox('schedule-source-path', scheduleStrings.scheduleFieldSourcePath, textInput('schedule-source-path', draft.sourcePath, {
          dir: 'ltr',
          onInput: (v) => { draft.sourcePath = v; },
        }), scheduleStrings.schedulePathHint),
      );
    }

    if (draft.action !== 'delete') {
      if (isLocalDest) {
        formFields.push(
          fieldBox('schedule-dest-place', scheduleStrings.scheduleFieldDestPlace, element('span', {
            id: 'schedule-dest-place',
            class: 'explanation',
            text: formatLocation(draft.existing.destination, selected.places, scheduleStrings),
          })),
        );
      } else {
        formFields.push(
          fieldBox('schedule-dest-place', scheduleStrings.scheduleFieldDestPlace, placeSelect('schedule-dest-place', draft.destPlace, (v) => {
            draft.destPlace = v;
          })),
          fieldBox('schedule-dest-path', scheduleStrings.scheduleFieldDestPath, textInput('schedule-dest-path', draft.destPath, {
            dir: 'ltr',
            onInput: (v) => { draft.destPath = v; },
          }), scheduleStrings.schedulePathHint),
        );
      }
    }

    formFields.push(
      fieldBox('schedule-hour', scheduleStrings.scheduleFieldHour, textInput('schedule-hour', draft.hour, {
        type: 'number', min: 0, max: 23, step: 1, onInput: (v) => { draft.hour = v; },
      })),
      fieldBox('schedule-minute', scheduleStrings.scheduleFieldMinute, textInput('schedule-minute', draft.minute, {
        type: 'number', min: 0, max: 59, step: 1, onInput: (v) => { draft.minute = v; },
      })),
      fieldBox('schedule-interval', scheduleStrings.scheduleFieldInterval, textInput('schedule-interval', draft.intervalMinutes, {
        type: 'number', min: minIntervalMinutes, step: 1, onInput: (v) => { draft.intervalMinutes = v; },
      })),
    );

    if (draft.action === 'backup') {
      formFields.push(fieldBox('schedule-keep-count', scheduleStrings.scheduleFieldKeepCount, textInput('schedule-keep-count', draft.keepCount, {
        type: 'number', min: minKeepCount, max: maxKeepCount, step: 1, onInput: (v) => { draft.keepCount = v; },
      })));
    } else {
      formFields.push(
        fieldBox('schedule-file-types', scheduleStrings.scheduleFieldFileTypes, enumSelect('schedule-file-types', draft.fileType, scheduleFileTypes, fileTypeLabelKeys, (v) => {
          draft.fileType = v;
        })),
        fieldBox('schedule-time-filter', scheduleStrings.scheduleFieldTimeFilter, enumSelect('schedule-time-filter', draft.timeFilter, scheduleTimeFilters, timeFilterLabelKeys, (v) => {
          draft.timeFilter = v;
        })),
      );
      if (draft.action === 'copy' || draft.action === 'move' || draft.action === 'archive') {
        formFields.push(fieldBox('schedule-conflict', scheduleStrings.scheduleFieldConflict, enumSelect('schedule-conflict', draft.conflict, scheduleConflicts, conflictLabelKeys, (v) => {
          draft.conflict = v;
        })));
      }
      if (draft.action === 'archive') {
        const delCheck = element('input', {
          id: 'schedule-delete-originals',
          type: 'checkbox',
          class: 'boolean-check uk-checkbox',
        });
        delCheck.checked = Boolean(draft.deleteOriginalsAfterVerify);
        delCheck.addEventListener('change', () => {
          draft.deleteOriginalsAfterVerify = delCheck.checked;
        });
        formFields.push(element('div', { class: 'local-field account-field' }, [
          element('label', { for: 'schedule-delete-originals', class: 'settings-standard-group-label uk-check' }, [
            delCheck,
            element('span', { text: scheduleStrings.scheduleFieldDeleteOriginals }),
          ]),
        ]));
      }
      const hiddenCheck = element('input', {
        id: 'schedule-include-hidden',
        type: 'checkbox',
        class: 'boolean-check uk-checkbox',
      });
      hiddenCheck.checked = Boolean(draft.includeHidden);
      hiddenCheck.addEventListener('change', () => {
        draft.includeHidden = hiddenCheck.checked;
      });
      formFields.push(element('details', { class: 'schedule-conditions', open: draft.conditionsOpen ? '' : null }, [
        element('summary', { text: scheduleStrings.scheduleConditionsSummary }),
        fieldBox('schedule-name-mask', scheduleStrings.scheduleFieldNameMask, textInput('schedule-name-mask', draft.nameMask, {
          onInput: (v) => { draft.nameMask = v; },
        })),
        fieldBox('schedule-exclude-mask', scheduleStrings.scheduleFieldExcludeMask, textInput('schedule-exclude-mask', draft.excludeMask, {
          onInput: (v) => { draft.excludeMask = v; },
        })),
        fieldBox('schedule-min-age', scheduleStrings.scheduleFieldMinAgeHours, textInput('schedule-min-age', draft.minAgeHours, {
          type: 'number', min: 0, step: 1, onInput: (v) => { draft.minAgeHours = v; },
        })),
        fieldBox('schedule-max-age', scheduleStrings.scheduleFieldMaxAgeHours, textInput('schedule-max-age', draft.maxAgeHours, {
          type: 'number', min: 0, step: 1, onInput: (v) => { draft.maxAgeHours = v; },
        })),
        fieldBox('schedule-min-size', scheduleStrings.scheduleFieldMinSizeBytes, textInput('schedule-min-size', draft.minSizeBytes, {
          type: 'number', min: 0, step: 1, onInput: (v) => { draft.minSizeBytes = v; },
        })),
        fieldBox('schedule-max-size', scheduleStrings.scheduleFieldMaxSizeBytes, textInput('schedule-max-size', draft.maxSizeBytes, {
          type: 'number', min: 0, step: 1, onInput: (v) => { draft.maxSizeBytes = v; },
        })),
        element('div', { class: 'local-field account-field' }, [
          element('label', { for: 'schedule-include-hidden', class: 'settings-standard-group-label uk-check' }, [
            hiddenCheck,
            element('span', { text: scheduleStrings.scheduleFieldIncludeHidden }),
          ]),
        ]),
      ]));
    }

    const form = element('form', { class: 'account-form account-panel', id: 'schedule-editor', novalidate: true }, [
      element('h3', { text: isEdit ? scheduleStrings.scheduleFormEditTitle : scheduleStrings.scheduleFormNewTitle }),
      ...formFields,
      element('div', { class: 'command-row' }, [
        commandButton({
          id: 'schedule.save',
          label: scheduleStrings.scheduleSave,
          rank: 'primary',
          attributes: { type: 'submit', 'aria-disabled': selected.busy ? 'true' : null },
        }),
        commandButton({
          id: 'schedule.cancel',
          label: scheduleStrings.scheduleCancel,
          rank: 'secondary',
          onActivate: () => {
            uiState.editor = null;
            uiState.localError = '';
            uiState.invalidMember = '';
            handlers.redraw();
          },
        }),
      ]),
    ]);

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (selected.busy) return;
      const input = draftToInput(draft);
      const built = buildScheduleDefinition(input, { isUpdate: isEdit, existing: draft.existing });
      if (!built.ok) {
        uiState.localError = scheduleStrings.scheduleErrorInvalidForm;
        uiState.invalidMember = built.member ?? '';
        handlers.redraw();
        const targetId = memberToFieldId[uiState.invalidMember];
        if (targetId) root?.querySelector(`#${targetId}`)?.focus();
        return;
      }
      if (built.empty) {
        uiState.localError = scheduleStrings.scheduleErrorNoChanges;
        uiState.invalidMember = '';
        handlers.redraw();
        return;
      }
      const ro = checkReadOnlyPlace(built.definition, selected.places, draft.existing);
      if (!ro.ok) {
        uiState.localError = ro.member === 'definition.destination'
          ? scheduleStrings.scheduleErrorReadOnlyDest
          : scheduleStrings.scheduleErrorReadOnlySource;
        uiState.invalidMember = ro.member;
        handlers.redraw();
        const targetId = memberToFieldId[ro.member];
        if (targetId) root?.querySelector(`#${targetId}`)?.focus();
        return;
      }
      uiState.localError = '';
      uiState.invalidMember = '';
      Promise.resolve(handlers.save(selected.deviceId, { operationId: draft.operationId, definition: built.definition }))
        .then((res) => {
          if (res?.ok) {
            uiState.editor = null;
            handlers.redraw();
          }
        })
        .catch(logError);
    });

    children.push(form);
  }

  // Operations list
  if (!selected.listLoaded) {
    if (!selected.loadingList) {
      children.push(element('p', { class: 'explanation', text: scheduleStrings.scheduleLoadPrompt }));
    }
  } else if (selected.operations.length === 0) {
    children.push(element('p', { class: 'explanation', text: scheduleStrings.scheduleEmpty }));
  } else {
    const cards = selected.operations.map((op) => {
      const def = op.definition ?? {};
      const st = op.state ?? {};
      const title = operationTitle(op, selected.places, scheduleStrings);
      const actionText = scheduleStrings[actionLabelKeys[def.action]] ?? def.action ?? '';
      const enabledText = def.enabled === false ? scheduleStrings.scheduleStatePaused : scheduleStrings.scheduleStateEnabled;
      const metaParts = [actionText, enabledText];
      if (st.running) metaParts.push(scheduleStrings.scheduleStateRunning);
      const srcLine = `${scheduleStrings.scheduleSourceLabel}: ${formatLocation(def.source, selected.places, scheduleStrings)}`;
      const dstLine = def.action !== 'delete' && def.destination
        ? `${scheduleStrings.scheduleDestinationLabel}: ${formatLocation(def.destination, selected.places, scheduleStrings)}`
        : '';
      const timeLine = def.at && Number.isFinite(def.at.hour) && Number.isFinite(def.at.minute)
        ? fill(scheduleStrings.scheduleTimeLabel, {
          time: `${pad2(def.at.hour)}:${pad2(def.at.minute)}`,
          minutes: def.intervalMinutes ?? minIntervalMinutes,
        })
        : '';
      const lastTime = st.lastRunAt ? formatTime(st.lastRunAt, language) : '';
      const lastOutcome = scheduleStrings[outcomeLabelKeys[st.lastOutcome]] ?? st.lastOutcome ?? scheduleStrings.scheduleOutcomeNone;
      const lastRunLine = lastTime
        ? fill(scheduleStrings.scheduleLastRunLabel, {
          time: lastTime,
          outcome: lastOutcome,
          files: st.lastFileCount ?? 0,
          failed: st.lastFailedCount ?? 0,
        })
        : scheduleStrings.scheduleNeverRan;
      const nextTime = st.nextRunAt ? formatTime(st.nextRunAt, language) : '';

      const historyOpen = uiState.expandedHistory.has(op.operationId);
      const historyEntry = selected.historyByOperation?.[op.operationId] ?? null;

      const editBtn = commandButton({
        id: `schedule.edit.${op.operationId}`,
        label: scheduleStrings.scheduleEdit,
        rank: 'secondary',
        onActivate: () => {
          uiState.localError = '';
          uiState.invalidMember = '';
          uiState.editor = makeDraftFromOp(op, selected.places);
          handlers.redraw();
        },
      });

      const cardChildren = [
        element('div', { class: 'schedule-card-head' }, [
          element('h3', { class: 'schedule-card-title', text: title }),
          element('span', { class: 'schedule-card-state', text: metaParts.join(' - ') }),
        ]),
        def.sealed === true ? element('p', { class: 'explanation', text: scheduleStrings.scheduleSealedBadge }) : null,
        st.halt === 'resource-removed'
          ? element('p', { class: 'device-state', role: 'note', text: scheduleStrings.scheduleHaltResourceRemoved })
          : st.halt === 'stopped'
            ? element('p', { class: 'device-state', role: 'note', text: scheduleStrings.scheduleHaltStopped })
            : null,
        element('p', { class: 'schedule-card-line', text: srcLine }),
        dstLine ? element('p', { class: 'schedule-card-line', text: dstLine }) : null,
        timeLine ? element('p', { class: 'explanation', text: timeLine }) : null,
        element('p', { class: 'explanation', text: lastRunLine }),
        nextTime ? element('p', { class: 'explanation', text: fill(scheduleStrings.scheduleNextRunLabel, { time: nextTime }) }) : null,
        element('div', { class: 'command-row' }, [
          commandButton({
            id: `schedule.run.${op.operationId}`,
            label: scheduleStrings.scheduleRunNow,
            rank: 'secondary',
            attributes: { 'aria-disabled': selected.busy ? 'true' : null },
            onActivate: () => {
              if (!selected.busy) Promise.resolve(handlers.run(selected.deviceId, op.operationId)).catch(logError);
            },
          }),
          commandButton({
            id: `schedule.toggle.${op.operationId}`,
            label: def.enabled === false ? scheduleStrings.scheduleResume : scheduleStrings.schedulePause,
            rank: 'secondary',
            attributes: { 'aria-disabled': selected.busy ? 'true' : null },
            onActivate: () => {
              if (selected.busy) return;
              Promise.resolve(handlers.save(selected.deviceId, {
                operationId: op.operationId,
                definition: { enabled: def.enabled === false },
              })).catch(logError);
            },
          }),
          def.sealed === true ? markUnavailable(editBtn, scheduleStrings.scheduleSealedBadge) : editBtn,
          commandButton({
            id: `schedule.history.${op.operationId}`,
            label: historyOpen ? scheduleStrings.scheduleHideHistory : scheduleStrings.scheduleHistory,
            rank: 'secondary',
            attributes: { 'aria-expanded': historyOpen ? 'true' : 'false' },
            onActivate: () => {
              if (historyOpen) {
                uiState.expandedHistory.delete(op.operationId);
                handlers.redraw();
                return;
              }
              uiState.expandedHistory.add(op.operationId);
              handlers.redraw();
              Promise.resolve(handlers.history(selected.deviceId, op.operationId)).catch(logError);
            },
          }),
          commandButton({
            id: `schedule.delete.${op.operationId}`,
            label: scheduleStrings.scheduleDelete,
            rank: 'secondary',
            attributes: { 'aria-disabled': selected.busy ? 'true' : null },
            onActivate: () => {
              if (selected.busy) return;
              let closeDialog = () => {};
              const confirm = commandButton({
                id: 'schedule.delete.confirm',
                label: scheduleStrings.scheduleDelete,
                rank: 'destructive',
                onActivate: () => {
                  closeDialog();
                  Promise.resolve(handlers.remove(selected.deviceId, op.operationId)).catch(logError);
                },
              });
              const cancel = commandButton({
                id: 'schedule.delete.cancel',
                label: scheduleStrings.scheduleCancel,
                rank: 'secondary',
                onActivate: () => closeDialog(),
              });
              const dlg = openNativeDialog({
                root,
                className: 'account-dialog',
                titleId: 'schedule-delete-dialog-text',
                width: 'narrow',
                initialFocus: cancel,
                onClose: () => handlers.redraw(),
                body: [element('p', {
                  id: 'schedule-delete-dialog-text',
                  text: fill(scheduleStrings.scheduleDeleteConfirm, { name: title, device: selected.deviceName || selected.deviceId }),
                })],
                answers: [cancel, confirm],
              });
              closeDialog = dlg.close;
            },
          }),
        ]),
      ];

      if (historyOpen && historyEntry) {
        const runs = historyEntry.runs ?? [];
        const historyChildren = [element('h4', { class: 'device-group-title', text: scheduleStrings.scheduleHistoryTitle })];
        if (historyEntry.truncated) {
          historyChildren.push(element('p', { class: 'explanation', text: scheduleStrings.scheduleHistoryTruncated }));
        }
        if (runs.length === 0) {
          historyChildren.push(element('p', { class: 'explanation', text: scheduleStrings.scheduleHistoryEmpty }));
        } else {
          historyChildren.push(element('ol', { class: 'schedule-history-list' }, runs.map((run) => {
            const when = formatTime(run.startedAt, language) || run.startedAt;
            const trig = scheduleStrings[triggerLabelKeys[run.trigger]] ?? run.trigger;
            const outc = scheduleStrings[outcomeLabelKeys[run.outcome]] ?? run.outcome;
            return element('li', {
              class: 'schedule-history-item',
              text: fill(scheduleStrings.scheduleHistoryLine, {
                time: when,
                trigger: trig,
                outcome: outc,
                files: run.files,
                failed: run.failed,
              }),
            });
          })));
        }
        cardChildren.push(element('div', { class: 'schedule-history' }, historyChildren));
      }

      return element('li', { class: 'schedule-card', 'data-operation-id': op.operationId }, cardChildren);
    });
    children.push(element('ul', { class: 'schedule-list uk-list-frame' }, cards));
  }

  return section('account-schedules', scheduleStrings.scheduleTitle, children);
}
