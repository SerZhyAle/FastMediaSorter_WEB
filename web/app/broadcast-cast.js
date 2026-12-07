import { castAnswerEnvelope, castEnvelope, castStopEnvelope } from '../data/account-stream.js';
import { canPlay } from '../data/broadcast/media-sink.js';
import { log } from '../data/log.js';
import { readBroadcast } from './broadcast-endpoint.js';

// Cast between the devices of one account (feature matrix row 25; DEVICE-EXCHANGE 7.8, items R, CJ, DK, E).
// As caster: the targets are the account's receivers whose declaration covers the broadcast's mode over
// RELAY; `cast` goes through the server and `cast-result` answers per target. As receiver: a `cast-offer`
// is asked of the person (the default of 7.8); what this page cannot play is answered `unsupported` at once
// and its reason kept for the view, as FMS_Win does. Nothing here logs a broadcast id or a record.

export const castFeature = 'cast';
export const castStates = Object.freeze(['idle', 'pending', 'accepted', 'declined', 'timeout', 'unavailable', 'unsupported', 'stopped']);
const resultReasons = Object.freeze(['unavailable', 'declined', 'timeout', 'unsupported']);
// Item R: the server answers `timeout` after 60 s; the page's own guard waits a little longer for it.
export const answerWaitMs = 60000;
const resultGuardMs = answerWaitMs + 15000;
const maxTitle = 128;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function upper(value) {
  return typeof value === 'string' ? value.toUpperCase() : '';
}

// Item E as item R reads it: `plays` when present, else `modes` and `transports`; only the `receiver` role
// gets casts (the server routes no other).
export function coversCast(device, mode) {
  if (!isPlainObject(device) || !Array.isArray(device.roles) || !device.roles.includes('receiver')) return false;
  const receiver = device.receiver;
  if (!isPlainObject(receiver)) return false;
  if (Array.isArray(receiver.plays)) {
    return receiver.plays.some((item) => isPlainObject(item) && item.mode === mode && upper(item.transport) === 'RELAY');
  }
  return Array.isArray(receiver.modes) && receiver.modes.includes(mode)
    && Array.isArray(receiver.transports) && receiver.transports.some((item) => upper(item) === 'RELAY');
}

function keyOf(broadcastId, receiverDeviceId) {
  return `${broadcastId}\n${receiverDeviceId}`;
}

// account: the control object of account-session.js (welcome, self, post). directory: the directory session
// (state.devices, deviceRecord(id) with `roles` and `receiver`, broadcastRecord, recipients, nameOf).
// player: createBroadcastSession (playRecord, stop, state). producer: createBroadcastProducer (state;
// updateRecipients() when it can re-seal the box for a new receiver).
export function createBroadcastCast({
  account,
  directory,
  player,
  producer = null,
  pageHost = '',
  scope = globalThis,
  canPlayKind = (kind) => canPlay(kind, scope),
  timers = {},
  onChange = () => {},
}) {
  const startTimer = timers.setTimeout ?? ((run, ms) => globalThis.setTimeout(run, ms));
  const stopTimer = timers.clearTimeout ?? ((id) => globalThis.clearTimeout(id));
  const state = { incoming: null, refused: null, casts: [] };
  const casts = new Map();
  let offer = null;
  let castPlaying = null;

  function publish() {
    state.casts = [...casts.values()].map((cast) => Object.freeze({
      broadcastId: cast.broadcastId,
      receiverDeviceId: cast.receiverDeviceId,
      receiverName: cast.receiverName,
      state: cast.state,
      reason: cast.reason,
    }));
    onChange(state);
  }

  function gap() {
    const welcome = account.welcome();
    if (!welcome || !account.self()) return 'not-connected';
    if (!welcome.features?.includes(castFeature)) return 'not-offered';
    return null;
  }

  function modeOf(broadcastId) {
    if (producer?.state?.broadcastId === broadcastId && producer.state.mode) return producer.state.mode;
    const record = directory.broadcastRecord(broadcastId);
    if (typeof record?.mode === 'string' && record.mode) return record.mode;
    return isPlainObject(record?.descriptor) && typeof record.descriptor.mode === 'string' ? record.descriptor.mode : null;
  }

  // The account's other devices whose receiver declaration covers the broadcast (item CJ), with the state
  // of this page's cast to each: idle, pending, accepted, declined, timeout, unavailable, unsupported, stopped.
  function targets(broadcastId) {
    const mode = modeOf(broadcastId);
    if (!mode || typeof directory.deviceRecord !== 'function') return [];
    const selfId = account.self()?.deviceId ?? null;
    const devices = Array.isArray(directory.state?.devices) ? directory.state.devices : [];
    return devices
      .filter((device) => !device.self && device.deviceId !== selfId && coversCast(directory.deviceRecord(device.deviceId), mode))
      .map((device) => {
        const cast = casts.get(keyOf(broadcastId, device.deviceId));
        return Object.freeze({
          deviceId: device.deviceId,
          deviceName: device.deviceName,
          online: device.presence === 'online',
          state: cast?.state ?? 'idle',
          reason: cast?.reason ?? null,
        });
      });
  }

  function addressed(broadcastId, receiverDeviceId) {
    const keys = directory.broadcastRecord(broadcastId)?.sealed?.keys;
    if (Array.isArray(keys)) return keys.some((key) => isPlainObject(key) && key.to === receiverDeviceId);
    return (directory.recipients?.() ?? []).some((item) => item.deviceId === receiverDeviceId);
  }

  async function send(broadcastId, receiverDeviceId) {
    const refusal = gap();
    if (refusal) return { ok: false, reason: refusal };
    const target = targets(broadcastId).find((item) => item.deviceId === receiverDeviceId);
    if (!target) return { ok: false, reason: 'unsupported' };
    // Item DK: the caster's own box addresses the receiver before the offer reaches it.
    if (producer?.state?.broadcastId === broadcastId && !addressed(broadcastId, receiverDeviceId)) {
      // A device without a trusted key cannot be sealed to (item DR): re-sealing would not reach it.
      if (typeof producer.updateRecipients !== 'function' || !directory.recipientOf?.(receiverDeviceId)) return { ok: false, reason: 'not-addressed' };
      const updated = await producer.updateRecipients();
      if (!updated?.ok) return { ok: false, reason: updated?.reason ?? 'not-addressed' };
    }
    if (!account.post(castEnvelope({ broadcastId, receiverDeviceId }))) return { ok: false, reason: 'not-connected' };
    const key = keyOf(broadcastId, receiverDeviceId);
    const previous = casts.get(key);
    if (previous?.timer) stopTimer(previous.timer);
    const cast = { broadcastId, receiverDeviceId, receiverName: target.deviceName, state: 'pending', reason: null, timer: null };
    cast.timer = startTimer(() => {
      cast.timer = null;
      if (casts.get(key) !== cast || cast.state !== 'pending') return;
      cast.state = 'timeout';
      cast.reason = 'timeout';
      publish();
    }, resultGuardMs);
    casts.set(key, cast);
    log.info('cast offered');
    publish();
    return { ok: true };
  }

  function stop(broadcastId, receiverDeviceId) {
    if (!account.post(castStopEnvelope({ broadcastId, receiverDeviceId }))) return { ok: false, reason: 'not-connected' };
    const cast = casts.get(keyOf(broadcastId, receiverDeviceId));
    if (cast) {
      if (cast.timer) stopTimer(cast.timer);
      cast.timer = null;
      cast.state = 'stopped';
      cast.reason = null;
      publish();
    }
    return { ok: true };
  }

  function onResult(message) {
    const cast = casts.get(keyOf(message.broadcastId, message.receiverDeviceId));
    // A result for a cast this page did not send (before a reload) changes nothing.
    if (!cast) return;
    if (cast.timer) stopTimer(cast.timer);
    cast.timer = null;
    if (message.accepted === true) {
      cast.state = 'accepted';
      cast.reason = null;
    } else {
      const reason = typeof message.reason === 'string' ? message.reason : '';
      cast.state = resultReasons.includes(reason) ? reason : 'declined';
      cast.reason = reason || null;
    }
    log.info(`cast answered (${cast.state})`);
    publish();
  }

  function answer(broadcastId, accepted, reason) {
    return account.post(castAnswerEnvelope({ broadcastId, accepted, reason: accepted ? undefined : reason }));
  }

  // Why this page cannot play an offered record, or its mode when it can.
  function offerGap(record) {
    const welcome = account.welcome();
    if (!welcome) return { reason: 'not-connected' };
    if (!welcome.features?.includes('sealed')) return { reason: 'server-no-e2e' };
    if (!isPlainObject(record.sealed)) return { reason: 'unsealed' };
    const endpoint = readBroadcast({ record, publicEndpoint: welcome.publicEndpoint ?? '', pageHost });
    if (!endpoint.ok) return { reason: endpoint.reason };
    if (!canPlayKind(endpoint.kind)) return { reason: 'cannot-play' };
    return { reason: null, mode: endpoint.mode };
  }

  function dropOffer() {
    if (offer?.timer) stopTimer(offer.timer);
    offer = null;
    state.incoming = null;
  }

  function onOffer(message) {
    const record = isPlainObject(message.broadcast) ? message.broadcast : null;
    const broadcastId = typeof record?.broadcastId === 'string' ? record.broadcastId : '';
    if (!broadcastId) {
      log.warn('cast offer without a broadcast');
      return;
    }
    const fromDeviceId = typeof message.fromDeviceId === 'string' ? message.fromDeviceId : '';
    const fromName = directory.nameOf(fromDeviceId) || fromDeviceId;
    const title = typeof record.title === 'string' ? record.title.trim().slice(0, maxTitle) : '';
    const checked = offerGap(record);
    if (checked.reason) {
      answer(broadcastId, false, 'unsupported');
      state.refused = Object.freeze({ broadcastId, title, fromName, reason: checked.reason });
      log.info(`cast offer answered unsupported (${checked.reason})`);
      publish();
      return;
    }
    // One question at a time: a newer offer of another broadcast declines the older one.
    if (offer && offer.record.broadcastId !== broadcastId) answer(offer.record.broadcastId, false, 'declined');
    dropOffer();
    const current = { record, fromName, timer: null };
    // Past item R's 60 s the server has answered `timeout` for this page: the question goes unanswered.
    current.timer = startTimer(() => {
      if (offer !== current) return;
      offer = null;
      state.incoming = null;
      publish();
    }, answerWaitMs);
    offer = current;
    state.incoming = Object.freeze({ broadcastId, title, mode: checked.mode, fromDeviceId, fromName });
    state.refused = null;
    publish();
  }

  function onStop(message) {
    let changed = false;
    if (offer && offer.record.broadcastId === message.broadcastId) {
      dropOffer();
      changed = true;
    }
    if (castPlaying !== null && castPlaying === message.broadcastId) {
      castPlaying = null;
      if (player.state.broadcastId === message.broadcastId && player.state.phase !== 'idle') player.stop();
      changed = true;
    }
    if (changed) publish();
  }

  return Object.freeze({
    state,
    targets,
    send,
    stop,

    // Whether this page can cast at all: { offered, reason } with reason not-connected or not-offered.
    availability() {
      const reason = gap();
      return { offered: reason === null, reason };
    },

    // Pushed control messages; true when the message was a cast one.
    message(message) {
      if (!isPlainObject(message)) return false;
      if (message.type === 'cast-result') onResult(message);
      else if (message.type === 'cast-offer') onOffer(message);
      else if (message.type === 'cast-stop') onStop(message);
      else return false;
      return true;
    },

    accept() {
      if (!offer) return { ok: false, reason: 'no-offer' };
      const current = offer;
      const broadcastId = current.record.broadcastId;
      if (!answer(broadcastId, true)) return { ok: false, reason: 'not-connected' };
      dropOffer();
      castPlaying = broadcastId;
      player.playRecord({ record: current.record, deviceName: current.fromName });
      publish();
      return { ok: true };
    },

    decline() {
      if (!offer) return { ok: false, reason: 'no-offer' };
      const sent = answer(offer.record.broadcastId, false, 'declined');
      dropOffer();
      publish();
      return sent ? { ok: true } : { ok: false, reason: 'not-connected' };
    },

    dismissRefused() {
      if (!state.refused) return;
      state.refused = null;
      publish();
    },

    // The control stream closed: an open question cannot be answered any more.
    offline() {
      if (!offer) return;
      dropOffer();
      publish();
    },

    // Signed out: nothing of the account's casts is kept.
    reset() {
      if (!offer && casts.size === 0 && !state.refused && castPlaying === null) return;
      dropOffer();
      for (const cast of casts.values()) if (cast.timer) stopTimer(cast.timer);
      casts.clear();
      state.refused = null;
      castPlaying = null;
      publish();
    },
  });
}
