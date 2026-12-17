import { commandButton, element, markUnavailable } from './components.js';
import { operatorStatement } from '../app/admin-messages.js';
import { ownLimitKeys } from '../app/admin-session.js';

// Server status metrics, server-wide limits (policy.status / policy.set), host settings
// (read-only values from status plus disabled-with-reason host-only controls) and the operator
// statement (DEVICE-EXCHANGE 7.9 / item DE) for feature matrix row 38 (F038). DOM only.

const mebibyte = 1024 * 1024;
const defaultFieldMap = Object.freeze([
  { ownKey: 'devicesPerAccount', defaultKey: 'devices', label: 'adminLimitDevices' },
  { ownKey: 'resourcesPerAccount', defaultKey: 'resources', label: 'adminLimitResources' },
  { ownKey: 'broadcastsPerAccount', defaultKey: 'broadcasts', label: 'adminLimitBroadcasts' },
  { ownKey: 'broadcastsPerDevice', defaultKey: 'broadcastsPerDevice', label: 'adminLimitBroadcastsPerDevice' },
  { ownKey: 'clipboardMaxBytes', defaultKey: 'clipboardBytes', label: 'adminLimitClipboard' },
]);

function fill(text, values = {}) {
  return text.replace(/\{(\w+)\}/g, (match, name) => (name in values ? String(values[name]) : match));
}

function whole(value) {
  return Number.isFinite(value) ? String(value) : '-';
}

// Extracts the port from an origin host string (`host:port`, `[ipv6]:port`, or default `443`).
export function originPort(host) {
  const text = String(host ?? '').trim();
  if (!text) return '443';
  if (text.startsWith('[')) {
    const close = text.indexOf(']');
    if (close >= 0 && text[close + 1] === ':') return text.slice(close + 2) || '443';
    return '443';
  }
  const colon = text.lastIndexOf(':');
  if (colon > 0 && /^[0-9]+$/.test(text.slice(colon + 1))) return text.slice(colon + 1);
  return '443';
}

function retentionSummary(days, strings) {
  return Number.isFinite(days) && days > 0
    ? fill(strings.adminStatusLogRetentionDays, { days: Math.floor(days) })
    : strings.adminStatusLogRetentionDefault;
}

function keepAwakeSummary(status, strings) {
  const setting = status.keepAwake ? strings.adminStatusSealedOn : strings.adminStatusSealedOff;
  const active = status.keepAwakeActive ? strings.adminStatusKeepAwakeActive : strings.adminStatusKeepAwakeInactive;
  return fill(strings.adminHostKeepAwakeValue, { setting, active });
}

export function statusMetricsView({ serverStatus, strings, format, language }) {
  if (!serverStatus) return null;
  const rows = [];
  const addRow = (label, text) => {
    rows.push(element('dt', { text: label }), element('dd', { text }));
  };
  addRow(
    strings.adminStatusAccountsLabel,
    fill(strings.adminStatusAccountsValue, { accounts: whole(serverStatus.accounts), maxAccounts: whole(serverStatus.maxAccounts) }),
  );
  addRow(
    strings.adminStatusDevicesLabel,
    fill(strings.adminStatusDevicesValue, { devices: whole(serverStatus.devices), online: whole(serverStatus.online) }),
  );
  const baseResources = fill(strings.adminStatusResourcesValue, {
    resources: whole(serverStatus.resources),
    broadcasts: whole(serverStatus.broadcasts),
  });
  const resourcesLine = Number.isFinite(serverStatus.tombstones) && serverStatus.tombstones > 0
    ? fill(strings.adminStatusTombstonesValue, { base: baseResources, tombstones: serverStatus.tombstones })
    : baseResources;
  addRow(strings.adminStatusResourcesLabel, resourcesLine);
  const clipCount = whole(serverStatus.clipboards);
  const clipLine = Number.isFinite(serverStatus.clipboardBytes) && serverStatus.clipboardBytes > 0
    ? fill(strings.adminStatusClipboardsWithSize, { count: clipCount, size: format.size(serverStatus.clipboardBytes, language) })
    : fill(strings.adminStatusClipboardsValue, { count: clipCount });
  addRow(strings.adminStatusClipboardsLabel, clipLine);
  if (typeof serverStatus.version === 'string' && serverStatus.version.trim()) {
    addRow(strings.adminStatusVersionLabel, serverStatus.version.trim());
  }
  addRow(
    strings.adminStatusSealedLabel,
    serverStatus.sealed ? strings.adminStatusSealedOn : strings.adminStatusSealedOff,
  );
  addRow(strings.adminStatusKeepAwakeLabel, keepAwakeSummary(serverStatus, strings));
  addRow(strings.adminStatusLogRetentionLabel, retentionSummary(serverStatus.logRetentionDays, strings));
  return element('dl', { class: 'admin-status-grid', id: 'admin-server-status' }, rows);
}

export function limitsSectionView({ policy, strings, fieldError, value, onFieldError, onSave, section, textField, limitsSummary }) {
  if (!policy) return null;
  const defaults = policy.defaults ?? {};
  const initialMax = Number.isFinite(policy.maxAccounts) ? String(policy.maxAccounts) : '';
  const initialLimits = new Map();
  const fields = defaultFieldMap.map(({ ownKey, defaultKey, label }) => {
    const raw = defaults[defaultKey];
    const shown = Number.isFinite(raw) ? String(ownKey === 'clipboardMaxBytes' ? Math.round(raw / mebibyte) : raw) : '';
    initialLimits.set(ownKey, shown);
    return textField({ id: `admin-policy-${ownKey}`, label: strings[label], inputmode: 'numeric', value: shown });
  });

  const form = element('form', { class: 'admin-form', id: 'admin-policy-form', novalidate: true }, [
    element('p', { class: 'explanation', text: strings.adminPolicyHint }),
    element('div', { class: 'admin-limits' }, [
      textField({ id: 'admin-policy-maxAccounts', label: strings.adminPolicyMaxAccounts, inputmode: 'numeric', value: initialMax }),
      ...fields,
    ]),
    fieldError === 'admin-policy' ? element('p', { class: 'field-error', role: 'alert', text: strings.adminLimitInvalid }) : null,
    element('div', { class: 'command-row' }, [
      commandButton({ id: 'admin.savePolicy', label: strings.adminPolicySave, rank: 'primary', attributes: { type: 'submit' } }),
    ]),
  ]);

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const maxText = value('admin-policy-maxAccounts').trim();
    if (!/^[0-9]+$/.test(maxText) || !Number.isSafeInteger(Number(maxText))) {
      onFieldError('admin-policy', 'admin-policy-maxAccounts');
      return;
    }
    const nextMax = Number(maxText);
    const nextLimits = {};
    let limitsChanged = false;
    for (const key of ownLimitKeys) {
      const text = value(`admin-policy-${key}`).trim();
      if (!/^[0-9]+$/.test(text) || !Number.isSafeInteger(Number(text))) {
        onFieldError('admin-policy', `admin-policy-${key}`);
        return;
      }
      if (text !== initialLimits.get(key)) {
        nextLimits[key] = Number(text);
        limitsChanged = true;
      }
    }
    const maxChanged = maxText !== initialMax;
    const payload = {};
    if (maxChanged || !limitsChanged) payload.maxAccounts = nextMax;
    if (limitsChanged) payload.limits = nextLimits;
    onSave(payload);
  });

  return section('admin-limits', strings.adminPolicyTitle, [
    element('p', { class: 'admin-item-title', text: fill(strings.adminPolicySummary, { maxAccounts: whole(policy.maxAccounts), accounts: whole(policy.accounts) }) }),
    element('p', { class: 'explanation', text: limitsSummary(defaults) }),
    policy.persisted === false ? element('p', { class: 'admin-policy-note', role: 'status', text: strings.adminPolicyNotPersisted }) : null,
    form,
  ]);
}

function hostItem({ title, valueText, noteText, commandId, actionLabel, reason }) {
  const button = commandButton({ id: commandId, label: actionLabel, rank: 'secondary' });
  const holder = element('div', { class: 'command-row' }, [button]);
  markUnavailable(button, reason);
  return element('li', { class: 'admin-item' }, [
    element('div', { class: 'admin-item-text' }, [
      element('p', { class: 'admin-item-title', text: title }),
      valueText ? element('p', { class: 'admin-host-value', text: valueText }) : null,
      noteText ? element('p', { class: 'explanation', text: noteText }) : null,
    ]),
    holder,
  ]);
}

export function hostSettingsSectionView({ serverStatus, host, strings, section }) {
  const keepAwakeText = serverStatus ? keepAwakeSummary(serverStatus, strings) : null;
  const retentionText = serverStatus ? retentionSummary(serverStatus.logRetentionDays, strings) : null;
  const items = [
    hostItem({
      title: strings.adminHostPublicAddress,
      valueText: fill(strings.adminHostPublicAddressValue, { host }),
      commandId: 'admin.hostAddress',
      actionLabel: strings.adminHostPublicAddressAction,
      reason: strings.adminHostOnlyReason,
    }),
    hostItem({
      title: strings.adminHostListenPort,
      valueText: fill(strings.adminHostListenPortValue, { port: originPort(host) }),
      commandId: 'admin.hostPort',
      actionLabel: strings.adminHostListenPortAction,
      reason: strings.adminHostOnlyReason,
    }),
    hostItem({
      title: strings.adminHostConnectionString,
      noteText: strings.adminHostConnectionStringNote,
      commandId: 'admin.hostConnectionString',
      actionLabel: strings.adminHostConnectionStringAction,
      reason: strings.adminHostConnectionStringReason,
    }),
    hostItem({
      title: strings.adminHostKeepAwake,
      valueText: keepAwakeText,
      commandId: 'admin.hostKeepAwake',
      actionLabel: strings.adminHostKeepAwakeAction,
      reason: strings.adminHostOnlyReason,
    }),
    hostItem({
      title: strings.adminHostLogRetention,
      valueText: retentionText,
      commandId: 'admin.hostLogRetention',
      actionLabel: strings.adminHostLogRetentionAction,
      reason: strings.adminHostOnlyReason,
    }),
    hostItem({
      title: strings.adminHostCertificate,
      noteText: strings.adminHostCertificateNote,
      commandId: 'admin.hostRenewCert',
      actionLabel: strings.adminHostCertificateAction,
      reason: strings.adminHostOnlyReason,
    }),
  ];
  return section('admin-host', strings.adminHostTitle, [
    element('p', { class: 'explanation', text: strings.adminHostHint }),
    element('ul', { class: 'admin-list uk-list-frame' }, items),
  ]);
}

export function statementSectionView({ serverStatus, strings, language, section }) {
  if (!serverStatus) return null;
  const statement = operatorStatement(serverStatus, language);
  const modeLine = statement.sealed ? strings.adminStatementSealedMode : strings.adminStatementUnsealedMode;
  return section('admin-statement', strings.adminStatementTitle, [
    element('p', { class: 'admin-item-title', text: modeLine }),
    element('div', { class: 'admin-statement' }, [
      ...statement.paragraphs.map((text) => element('p', { text })),
      element('p', { class: 'explanation', text: statement.retention }),
    ]),
  ]);
}
