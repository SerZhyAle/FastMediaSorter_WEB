import { listEnvelope, revokeEnvelope, subscribeEnvelope } from '../data/account-stream.js';
import { loadAttachments, loadTrust, saveAttachments, saveTrust } from '../data/account-store.js';
import { fromBase64Url, toBase64Url } from '../data/e2e/bytes.js';
import { maxRecipients } from '../data/e2e/sealed-box.js';

// The account's directory as this browser sees it (DEVICE-EXCHANGE 6, 7.3, 7.4, items BS, DG, DP, DR): the
// devices with their presence, the resources and broadcasts under each, kept current by revision while the
// control stream is open. `list` answers the whole directory; `changed` applies only as the next revision,
// and a gap lists again. The first key seen for each device is kept (trust on first use); a device with no
// key or a changed one is shown with its state and is never a recipient.
//
// A resource's `access`, `sealedAccess` and `shareId` are never copied into the view (security floor).

export const maxRecordBytes = 16384;

const encoder = new TextEncoder();

// Item CX: the program a `product` value names, by its SITE-FAMILY-MAP Tool cell. An unknown value is shown raw.
const programNames = Object.freeze({
  'fms-android': 'Fast Media Sorter & Organizer',
  'fms-wear': 'Fast Media Sorter & Organizer',
  'fms-windows': 'Fast Media Sorter & Sharing for Windows',
  'fms-web': 'FastMediaSorter for Web',
  'streamsplayer-windows': 'STREAMS Player',
  'streamsplayer-android': 'STREAMS Player for Android',
  'streamsplayer-wear': 'STREAMS Player for Android',
  'cyrflip-windows': 'CyrFlip',
});

export function programOf(product) {
  const value = typeof product === 'string' ? product : '';
  if (Object.hasOwn(programNames, value)) return Object.freeze({ name: programNames[value], watch: value.endsWith('-wear'), known: true });
  return Object.freeze({ name: value, watch: false, known: false });
}

// Item BS: a reader refuses a record above 16 KiB as delivered.
function deliverable(record) {
  return record !== null && typeof record === 'object' && encoder.encode(JSON.stringify(record)).length <= maxRecordBytes;
}

// The 65-byte point of a record's `e2eKey`, or null (item DF).
function keyOf(record) {
  const kem = record?.e2eKey?.v === 1 && typeof record.e2eKey.kem === 'string' ? fromBase64Url(record.e2eKey.kem) : null;
  return kem && kem.length === 65 && kem[0] === 4 ? kem : null;
}

function canSeal(record) {
  return Array.isArray(record.capabilities) && record.capabilities.includes('e2e-v1') && keyOf(record) !== null;
}

function capabilitiesOf(record) {
  return Object.freeze(Array.isArray(record.capabilities) ? record.capabilities.filter((item) => typeof item === 'string') : []);
}

function commandCapableOf(record) {
  return Array.isArray(record.capabilities) && record.capabilities.includes('command-v1');
}

function scheduleCapableOf(record) {
  return Array.isArray(record.capabilities) && record.capabilities.includes('schedule-v1');
}

function rolesOf(record) {
  return Object.freeze(Array.isArray(record.roles) ? record.roles.filter((item) => typeof item === 'string') : []);
}

function ticketInboxOf(record) {
  return Array.isArray(record.roles) && record.roles.includes('ticket-inbox');
}

function byName(left, right) {
  return String(left.name ?? left.title ?? '').localeCompare(String(right.name ?? right.title ?? ''));
}

export function createDirectoryModel({ selfId, selfKey, trust = new Map() }) {
  const selfKem = toBase64Url(selfKey);
  let revision = null;
  let trustChanged = false;
  const devices = new Map();
  const resources = new Map();
  const broadcasts = new Map();

  function upsertDevice(record) {
    if (!deliverable(record) || typeof record.deviceId !== 'string') return;
    devices.set(record.deviceId, record);
    if (record.deviceId !== selfId && canSeal(record) && !trust.has(record.deviceId)) {
      trust.set(record.deviceId, record.e2eKey.kem);
      trustChanged = true;
    }
  }

  function upsertResource(record) {
    if (deliverable(record) && typeof record.resourceId === 'string' && typeof record.deviceId === 'string') resources.set(record.resourceId, record);
  }

  function upsertBroadcast(record) {
    if (deliverable(record) && typeof record.broadcastId === 'string' && typeof record.deviceId === 'string') broadcasts.set(record.broadcastId, record);
  }

  function dropTrust(deviceId) {
    if (trust.delete(deviceId)) trustChanged = true;
  }

  // A removed device takes its kept key and whatever it published with it (item DG).
  function removeDevice(deviceId) {
    devices.delete(deviceId);
    dropTrust(deviceId);
    for (const [id, record] of resources) if (record.deviceId === deviceId) resources.delete(id);
    for (const [id, record] of broadcasts) if (record.deviceId === deviceId) broadcasts.delete(id);
  }

  function upsertAll(lists) {
    for (const record of Array.isArray(lists?.devices) ? lists.devices : []) upsertDevice(record);
    for (const record of Array.isArray(lists?.resources) ? lists.resources : []) upsertResource(record);
    for (const record of Array.isArray(lists?.broadcasts) ? lists.broadcasts : []) upsertBroadcast(record);
  }

  // Item DR: `e2e-missing` for a device that cannot be sealed to, `key-changed` for one whose key is not the
  // kept one; null for a recipient.
  function stateOf(record) {
    if (!canSeal(record)) return 'e2e-missing';
    if (record.deviceId === selfId) return record.e2eKey.kem === selfKem ? null : 'key-changed';
    return trust.get(record.deviceId) === record.e2eKey.kem ? null : 'key-changed';
  }

  function seenAt(record) {
    if (record.presence === 'online') return Number.POSITIVE_INFINITY;
    const time = Date.parse(record.lastSeen ?? record.updatedAt ?? '');
    return Number.isFinite(time) ? time : 0;
  }

  return Object.freeze({
    get revision() {
      return revision;
    },

    // The `directory` answer replaces everything; a kept key of a device no longer listed is dropped.
    applyDirectory(message) {
      if (!Number.isSafeInteger(message?.revision)) return 'invalid';
      devices.clear();
      resources.clear();
      broadcasts.clear();
      upsertAll(message);
      for (const deviceId of [...trust.keys()]) if (!devices.has(deviceId)) dropTrust(deviceId);
      revision = message.revision;
      return 'applied';
    },

    // 'applied' for the next revision, 'stale' for one already included, 'gap' when one was missed (7.4).
    applyChanged(message) {
      if (revision === null || !Number.isSafeInteger(message?.revision)) return 'gap';
      if (message.revision <= revision) return 'stale';
      if (message.revision !== revision + 1) return 'gap';
      upsertAll(message.upserts);
      const removals = message.removals ?? {};
      for (const id of Array.isArray(removals.deviceIds) ? removals.deviceIds : []) removeDevice(id);
      for (const id of Array.isArray(removals.resourceIds) ? removals.resourceIds : []) resources.delete(id);
      for (const id of Array.isArray(removals.broadcastIds) ? removals.broadcastIds : []) broadcasts.delete(id);
      revision = message.revision;
      return 'applied';
    },

    takeTrustChange() {
      const was = trustChanged;
      trustChanged = false;
      return was;
    },

    get trust() {
      return trust;
    },

    // This browser first, then online devices, then by name.
    devices() {
      const view = [...devices.values()].map((record) => Object.freeze({
        deviceId: record.deviceId,
        deviceName: typeof record.deviceName === 'string' && record.deviceName ? record.deviceName : record.deviceId,
        program: programOf(record.product),
        self: record.deviceId === selfId,
        presence: record.presence === 'online' ? 'online' : 'offline',
        lastSeen: typeof record.lastSeen === 'string' ? record.lastSeen : '',
        state: stateOf(record),
        roles: rolesOf(record),
        ticketInbox: ticketInboxOf(record),
        capabilities: capabilitiesOf(record),
        commandCapable: commandCapableOf(record),
        scheduleCapable: scheduleCapableOf(record),
        resources: [...resources.values()].filter((item) => item.deviceId === record.deviceId).sort(byName).map((item) => Object.freeze({
          resourceId: item.resourceId,
          name: typeof item.name === 'string' && item.name ? item.name : item.resourceId,
          kind: typeof item.kind === 'string' ? item.kind : '',
          supported: item.kind === 'sftp-share',
          locked: item.protection !== undefined && item.protection !== null,
          unknownProtection: item.protection !== undefined && item.protection !== null && item.protection?.scheme !== 'pin-v1',
          unsealed: !item.sealedAccess && Boolean(item.access),
        })),
        broadcasts: [...broadcasts.values()].filter((item) => item.deviceId === record.deviceId).sort(byName).map((item) => Object.freeze({
          broadcastId: item.broadcastId,
          title: typeof item.title === 'string' && item.title ? item.title : item.broadcastId,
          mode: typeof item.mode === 'string' ? item.mode : '',
        })),
      }));
      return view.sort((left, right) => (Number(right.self) - Number(left.self))
        || (Number(right.presence === 'online') - Number(left.presence === 'online'))
        || left.deviceName.localeCompare(right.deviceName));
    },

    // Item DG and DH: the devices this browser lists with a trusted key, itself included, the 40 seen most
    // recently when there are more.
    recipients() {
      return [...devices.values()]
        .filter((record) => stateOf(record) === null)
        .sort((left, right) => seenAt(right) - seenAt(left))
        .slice(0, maxRecipients)
        .map((record) => Object.freeze({ deviceId: record.deviceId, publicKey: keyOf(record) }));
    },

    // Item GI: the devices of the entry that declared role `ticket-inbox` and hold a trusted e2eKey, at most 40.
    ticketRecipients() {
      return [...devices.values()]
        .filter((record) => ticketInboxOf(record) && stateOf(record) === null)
        .sort((left, right) => seenAt(right) - seenAt(left))
        .slice(0, maxRecipients)
        .map((record) => Object.freeze({ deviceId: record.deviceId, publicKey: keyOf(record) }));
    },

    // Whether `fromKey` is the key this browser trusts for `deviceId` (item DH opening).
    trusts(deviceId, fromKey) {
      const kem = toBase64Url(fromKey);
      if (deviceId === selfId) return kem === selfKem;
      return trust.get(deviceId) === kem;
    },

    // Item GZ: self plus up to 39 most recently seen trusted e2e-v1 devices of the same product.
    recipientsForProduct(targetProduct) {
      const peers = [...devices.values()]
        .filter((record) => record.product === targetProduct && record.deviceId !== selfId && stateOf(record) === null)
        .sort((left, right) => seenAt(right) - seenAt(left))
        .slice(0, maxRecipients - 1)
        .map((record) => Object.freeze({ deviceId: record.deviceId, publicKey: keyOf(record) }));
      return [Object.freeze({ deviceId: selfId, publicKey: selfKey }), ...peers];
    },

    // Item HB: check box.fromKey against kept TOFU key or pin from directory if matching e2eKey.kem.
    senderTrustStatus(deviceId, fromKey) {
      const kem = toBase64Url(fromKey);
      if (deviceId === selfId) return kem === selfKem ? 'trusted' : 'key-changed';
      if (trust.has(deviceId)) return trust.get(deviceId) === kem ? 'trusted' : 'key-changed';
      const record = devices.get(deviceId);
      if (record && canSeal(record) && record.e2eKey.kem === kem) {
        trust.set(deviceId, kem);
        trustChanged = true;
        return 'trusted';
      }
      return 'unknown';
    },

    nameOf(deviceId) {
      const record = devices.get(deviceId);
      return typeof record?.deviceName === 'string' && record.deviceName ? record.deviceName : '';
    },

    deviceOnline(deviceId) {
      return devices.get(deviceId)?.presence === 'online';
    },

    recipientOf(deviceId) {
      const record = devices.get(deviceId);
      if (!record || stateOf(record) !== null) return null;
      return Object.freeze({ deviceId: record.deviceId, publicKey: keyOf(record) });
    },

    deviceMeta(deviceId) {
      const record = devices.get(deviceId);
      if (!record) return null;
      return Object.freeze({
        deviceId: record.deviceId,
        deviceName: typeof record.deviceName === 'string' && record.deviceName ? record.deviceName : record.deviceId,
        program: programOf(record.product),
        self: record.deviceId === selfId,
        presence: record.presence === 'online' ? 'online' : 'offline',
        lastSeen: typeof record.lastSeen === 'string' ? record.lastSeen : '',
        state: stateOf(record),
        roles: rolesOf(record),
        ticketInbox: ticketInboxOf(record),
        capabilities: capabilitiesOf(record),
        commandCapable: commandCapableOf(record),
        scheduleCapable: scheduleCapableOf(record),
      });
    },

    // The whole device record, for the cast session only (app/broadcast-cast.js): its `roles` and
    // `receiver` declaration decide which devices a cast may target (DEVICE-EXCHANGE items E, CJ).
    deviceRecord(deviceId) {
      return devices.get(deviceId) ?? null;
    },

    // The whole broadcast record, for the player only (app/broadcast-player.js): its descriptor and sealed
    // box never reach a view.
    broadcastRecord(broadcastId) {
      return broadcasts.get(broadcastId) ?? null;
    },

    // The whole resource record, for the folder consumer only (app/folder-session.js): its
    // `access` and `sealedAccess` never reach a view.
    resourceRecord(resourceId) {
      return resources.get(resourceId) ?? null;
    },

    // All broadcasts announced by devices in this directory, with producing device metadata.
    allBroadcasts() {
      const list = [];
      for (const dev of this.devices()) {
        for (const b of dev.broadcasts) {
          list.push(Object.freeze({
            broadcastId: b.broadcastId,
            title: b.title,
            mode: b.mode,
            deviceId: dev.deviceId,
            deviceName: dev.deviceName,
            presence: dev.presence,
            lastSeen: dev.lastSeen,
            self: dev.self,
          }));
        }
      }
      return list;
    },
  });
}

// The directory over the account's control stream. `control` is the account session's facade:
// request(message, answer) resolves the reply or null, post(message) returns whether it was written,
// self() gives this device's { deviceId, publicKey } while signed in, and identity() gives
// { host, login } for per-entry attachment preferences (DEVICE-EXCHANGE item AD step 5, 9.2-9.3, 9.8).
export function createDirectorySession({
  control,
  store = { loadTrust, saveTrust },
  attachmentsStore = { load: loadAttachments, save: saveAttachments },
  onChange = () => {},
}) {
  let model = null;
  let online = false;
  let listing = false;
  let subscribed = false;
  let generation = 0;
  let identity = null;
  let autoAttach = false;
  let seen = new Set();
  let seenSeeded = false;
  const attachedMap = new Map();

  const state = {
    phase: 'idle',
    devices: [],
    staleDevices: [],
    listing: false,
    autoAttach: false,
    attached: [],
    message: null,
    notice: null,
  };

  function currentIdentity() {
    if (typeof control.identity === 'function') return control.identity();
    const self = control.self?.();
    return self ? { host: 'default', login: self.deviceId } : null;
  }

  function loadEntryAttachments() {
    identity = currentIdentity();
    attachedMap.clear();
    seen = new Set();
    autoAttach = false;
    seenSeeded = false;
    if (identity && typeof attachmentsStore?.load === 'function') {
      const saved = attachmentsStore.load(identity.host, identity.login);
      autoAttach = saved?.autoAttach === true;
      for (const id of Array.isArray(saved?.seen) ? saved.seen : []) seen.add(id);
      seenSeeded = seen.size > 0;
      for (const item of Array.isArray(saved?.attached) ? saved.attached : []) {
        if (item?.resourceId) attachedMap.set(item.resourceId, { ...item });
      }
    }
    state.autoAttach = autoAttach;
  }

  function persistAttachments() {
    if (!identity || typeof attachmentsStore?.save !== 'function') return;
    attachmentsStore.save(identity.host, identity.login, {
      autoAttach,
      seen: [...seen],
      attached: [...attachedMap.values()],
    });
  }

  function remoteResourcesMap() {
    const map = new Map();
    if (!model) return map;
    for (const dev of model.devices()) {
      if (dev.self) continue;
      for (const folder of dev.resources) {
        map.set(folder.resourceId, { device: dev, folder });
      }
    }
    return map;
  }

  // Rebuilds `state.attached` with each item's live availability per DEVICE-EXCHANGE 9.3:
  // absence never deletes an attached folder; it marks it `unpublished` or `offline`.
  function rebuildAttached(liveMap) {
    const list = [...attachedMap.values()].map((item) => {
      const live = liveMap.get(item.resourceId);
      let status;
      if (!online) status = 'offline';
      else if (state.phase !== 'ready' || !model) status = 'unknown';
      else if (!live) status = 'unpublished';
      else status = live.device.presence === 'online' ? 'available' : 'offline';
      return Object.freeze({
        resourceId: item.resourceId,
        deviceId: live ? live.device.deviceId : item.deviceId,
        deviceName: live ? live.device.deviceName : (item.deviceName || item.deviceId),
        name: live ? live.folder.name : item.name,
        kind: live ? live.folder.kind : item.kind,
        supported: live ? live.folder.supported : item.kind === 'sftp-share',
        locked: live ? live.folder.locked : item.locked === true,
        unknownProtection: live ? live.folder.unknownProtection : false,
        unsealed: live ? live.folder.unsealed : false,
        status,
      });
    });
    list.sort((left, right) => left.deviceName.localeCompare(right.deviceName) || left.name.localeCompare(right.name));
    state.attached = Object.freeze(list);
  }

  function syncAttachments({ allowAutoAttach = false } = {}) {
    const liveMap = remoteResourcesMap();
    let dirty = false;
    for (const [resourceId, item] of attachedMap) {
      const live = liveMap.get(resourceId);
      if (!live) continue;
      const next = {
        resourceId,
        deviceId: live.device.deviceId,
        deviceName: live.device.deviceName,
        name: live.folder.name,
        kind: live.folder.kind,
        locked: live.folder.locked,
      };
      if (next.deviceId !== item.deviceId || next.deviceName !== item.deviceName
        || next.name !== item.name || next.kind !== item.kind || next.locked !== item.locked) {
        attachedMap.set(resourceId, next);
        dirty = true;
      }
    }
    let newlyAttached = 0;
    if (allowAutoAttach && autoAttach && model && state.phase === 'ready') {
      if (!seenSeeded) {
        // First full listing after enabling: record existing resources so nothing already listed
        // attaches by surprise (DEVICE-EXCHANGE item AD step 5; FMS_Win Q187-4).
        for (const resourceId of liveMap.keys()) seen.add(resourceId);
        seenSeeded = true;
        dirty = true;
      } else {
        for (const [resourceId, { device, folder }] of liveMap) {
          if (seen.has(resourceId)) continue;
          seen.add(resourceId);
          dirty = true;
          // DEVICE-EXCHANGE 9.2, 9.10: a protected resource attaches only through PIN proof.
          if (!folder.supported || folder.locked || folder.unknownProtection) continue;
          if (!attachedMap.has(resourceId)) {
            attachedMap.set(resourceId, {
              resourceId,
              deviceId: device.deviceId,
              deviceName: device.deviceName,
              name: folder.name,
              kind: folder.kind,
              locked: false,
            });
            newlyAttached += 1;
          }
        }
      }
    }
    if (dirty) persistAttachments();
    rebuildAttached(liveMap);
    if (newlyAttached > 0) state.notice = { key: 'devicesAutoAttached', values: { count: newlyAttached } };
  }

  function publish({ allowAutoAttach = false } = {}) {
    state.devices = model ? model.devices() : [];
    const self = control.self();
    if (self && model?.takeTrustChange()) store.saveTrust(self.deviceId, model.trust);
    syncAttachments({ allowAutoAttach });
  }

  async function list() {
    if (listing || !online) return false;
    listing = true;
    state.listing = true;
    state.phase = 'listing';
    state.message = null;
    onChange();
    const mine = generation;
    const reply = await control.request(listEnvelope(), 'directory');
    listing = false;
    state.listing = false;
    if (mine !== generation) return false;
    if (!reply) {
      if (online) {
        state.message = { kind: 'row', id: 'unanswered' };
        onChange();
      }
      return false;
    }
    if (reply.kind === 'refused') {
      state.message = { kind: 'row', id: reply.reason };
      onChange();
      return false;
    }
    model.applyDirectory(reply.message);
    state.phase = 'ready';
    if (!subscribed) subscribed = control.post(subscribeEnvelope());
    publish({ allowAutoAttach: true });
    onChange();
    return true;
  }

  return Object.freeze({
    state,

    // A control stream answered `welcome` or `enrolled`: list, then subscribe (7.4).
    online() {
      const self = control.self();
      if (!self) return Promise.resolve();
      generation += 1;
      model = createDirectoryModel({ selfId: self.deviceId, selfKey: self.publicKey, trust: store.loadTrust(self.deviceId) });
      online = true;
      listing = false;
      subscribed = false;
      state.phase = 'listing';
      state.message = null;
      loadEntryAttachments();
      rebuildAttached(new Map());
      onChange();
      return list();
    },

    // An explicit refresh requested by the person (FMSWEB-0035): issues list, prevents overlap.
    refresh() {
      return list();
    },

    // The stream closed: the live device list is cleared, while attached folders stay visible as
    // offline when the entry remains (DEVICE-EXCHANGE 9.3, 9.8).
    offline() {
      generation += 1;
      online = false;
      listing = false;
      subscribed = false;
      model = null;
      state.phase = 'idle';
      if (state.devices.length > 0) state.staleDevices = state.devices;
      state.devices = [];
      state.listing = false;
      state.notice = null;
      if (!currentIdentity()) {
        identity = null;
        autoAttach = false;
        seen = new Set();
        seenSeeded = false;
        attachedMap.clear();
        state.autoAttach = false;
        state.attached = [];
      } else {
        rebuildAttached(new Map());
      }
    },

    // A push of the control stream. Pushes that arrive while `list` awaits are inside its answer.
    message(message) {
      if (message?.type !== 'changed' || !model || listing) return Promise.resolve();
      const outcome = model.applyChanged(message);
      if (outcome === 'applied') {
        publish({ allowAutoAttach: true });
        onChange();
      } else if (outcome === 'gap') {
        return list();
      }
      return Promise.resolve();
    },

    // DEVICE-EXCHANGE item AD step 5 (matrix row 13 / F013): per-entry auto-attach, off by default.
    // Turning it on seeds `seen` with what is listed now so only new resources attach automatically.
    setAutoAttach(enabled) {
      if (!identity) identity = currentIdentity();
      if (!identity) return false;
      autoAttach = Boolean(enabled);
      state.autoAttach = autoAttach;
      seen = new Set();
      if (autoAttach && model && state.phase === 'ready') {
        for (const resourceId of remoteResourcesMap().keys()) seen.add(resourceId);
        seenSeeded = true;
      } else {
        seenSeeded = false;
      }
      persistAttachments();
      onChange();
      return true;
    },

    // Manual attach of an unprotected remote folder; protected folders attach via PIN proof in markAttached.
    attach(resourceId) {
      const live = remoteResourcesMap().get(resourceId);
      if (!live || !live.folder.supported || live.folder.locked || live.folder.unknownProtection) return false;
      if (!identity) identity = currentIdentity();
      if (!identity) return false;
      attachedMap.set(resourceId, {
        resourceId,
        deviceId: live.device.deviceId,
        deviceName: live.device.deviceName,
        name: live.folder.name,
        kind: live.folder.kind,
        locked: false,
      });
      seen.add(resourceId);
      persistAttachments();
      rebuildAttached(remoteResourcesMap());
      state.notice = { key: 'devicesFolderAttached', values: { name: live.folder.name } };
      onChange();
      return true;
    },

    // Called once a folder opened cleanly (including after PIN proof per DEVICE-EXCHANGE 9.2, 9.10).
    markAttached(resourceId) {
      const live = remoteResourcesMap().get(resourceId);
      if (!live || !live.folder.supported) return false;
      if (!identity) identity = currentIdentity();
      if (!identity) return false;
      if (attachedMap.has(resourceId)) return true;
      attachedMap.set(resourceId, {
        resourceId,
        deviceId: live.device.deviceId,
        deviceName: live.device.deviceName,
        name: live.folder.name,
        kind: live.folder.kind,
        locked: live.folder.locked,
      });
      seen.add(resourceId);
      persistAttachments();
      rebuildAttached(remoteResourcesMap());
      onChange();
      return true;
    },

    // Explicit user removal of an attached folder (DEVICE-EXCHANGE 9.3).
    detach(resourceId) {
      const existing = attachedMap.get(resourceId);
      if (!existing) return false;
      attachedMap.delete(resourceId);
      persistAttachments();
      rebuildAttached(remoteResourcesMap());
      state.notice = { key: 'devicesFolderDetached', values: { name: existing.name } };
      onChange();
      return true;
    },

    isAttached(resourceId) {
      return attachedMap.has(resourceId);
    },

    // Item AB for another device: `revoke`, no answer; the removal arrives as `changed`.
    revoke(deviceId) {
      const name = model?.nameOf(deviceId) || deviceId;
      const sent = control.post(revokeEnvelope({ deviceId }));
      state.notice = sent ? { key: 'devicesRevoked', values: { name } } : null;
      state.message = sent ? null : { kind: 'local', key: 'accountNotConnected' };
      onChange();
      return sent;
    },

    recipients() {
      return model ? model.recipients() : [];
    },

    ticketRecipients() {
      return model ? model.ticketRecipients() : [];
    },

    trusts(deviceId, fromKey) {
      return Boolean(model?.trusts(deviceId, fromKey));
    },

    recipientsForProduct(targetProduct) {
      if (model) return model.recipientsForProduct(targetProduct);
      const self = control.self();
      return self ? [Object.freeze({ deviceId: self.deviceId, publicKey: self.publicKey })] : [];
    },

    senderTrustStatus(deviceId, fromKey) {
      if (model) {
        const status = model.senderTrustStatus(deviceId, fromKey);
        const self = control.self();
        if (self && model.takeTrustChange()) store.saveTrust(self.deviceId, model.trust);
        return status;
      }
      const self = control.self();
      if (self && deviceId === self.deviceId) {
        return toBase64Url(fromKey) === toBase64Url(self.publicKey) ? 'trusted' : 'key-changed';
      }
      return 'unknown';
    },

    nameOf(deviceId) {
      return model?.nameOf(deviceId) ?? '';
    },

    deviceOnline(deviceId) {
      return Boolean(model?.deviceOnline(deviceId));
    },

    recipientOf(deviceId) {
      return model?.recipientOf(deviceId) ?? null;
    },

    deviceMeta(deviceId) {
      return model?.deviceMeta(deviceId) ?? null;
    },

    deviceRecord(deviceId) {
      return model?.deviceRecord(deviceId) ?? null;
    },

    broadcastRecord(broadcastId) {
      return model?.broadcastRecord(broadcastId) ?? null;
    },

    resourceRecord(resourceId) {
      return model?.resourceRecord(resourceId) ?? null;
    },

    dismiss() {
      state.message = null;
      state.notice = null;
      onChange();
    },
  });
}
