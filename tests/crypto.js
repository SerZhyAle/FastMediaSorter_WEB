// Sealing core test (ticket FMSWEB-0011). Key material is never written to the console or the
// results: only check names, counts and the verdict.

import { concat, fromBase64Url, toBase64Url, utf8 } from '../web/data/e2e/bytes.js';
import { setupAuthReceiver, setupAuthSender } from '../web/data/e2e/hpke.js';
import { boxContext, maxRecipients, OpenFailure, openBox, sealBox } from '../web/data/e2e/sealed-box.js';
import { checkCode, e2eKeyMember, readE2eKey } from '../web/data/e2e/device-public-key.js';
import {
  clearSizeOf, createSegmentOpener, deriveValueKey, openValue, sealedSizeOf, sealValue, segmentSize,
} from '../web/data/e2e/clipboard-segments.js';
import {
  createDeviceKeys, forgetDeviceKeys, KeyStoreFailure, loadDeviceKeys, openStored, sealStored,
} from '../web/data/device-key-store.js';
import { log } from '../web/data/log.js';

const declaredChecks = 26;
// The key store's IndexedDB work does not advance the headless virtual clock (tests/smoke.ps1).
const smokeClock = 'real';
// SHA-256 of DEVICE-EXCHANGE vectors/e2e-v1.json in the catalog, read 2026-12-01 (contract 1.24, item GV).
const vectorSha256 = '961de699ac475eea32b416aa8f773c7ac1f97df2dcbadd008a1716a9f3710fe3';
const results = document.getElementById('results');
const lines = [];
const errorTexts = [];
let failures = 0;
let executed = 0;

function report(text) {
  lines.push(text);
  results.textContent = [...lines, 'running...'].join('\n');
  log.info(text);
}

async function check(name, run) {
  executed += 1;
  try {
    await run();
    report(`ok ${name}`);
  } catch (error) {
    failures += 1;
    report(`FAIL ${name}: ${error && error.message ? error.message : error}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  assert(actual === expected, `${message} (got ${actual}, expected ${expected})`);
}

async function assertRejects(promise, message) {
  try {
    await promise;
  } catch (error) {
    errorTexts.push(String(error && error.message));
    return;
  }
  throw new Error(message);
}

function fromHex(text) {
  return Uint8Array.from(text.match(/../g), (pair) => parseInt(pair, 16));
}

function toHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(bytes) {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

// Vector keys only: a real device key is generated non-extractable and never exists as bytes.
async function importVectorPrivateKey(privateHex, publicKey) {
  return crypto.subtle.importKey('jwk', {
    kty: 'EC', crv: 'P-256', ext: false, key_ops: ['deriveBits'],
    x: toBase64Url(publicKey.subarray(1, 33)), y: toBase64Url(publicKey.subarray(33)), d: toBase64Url(fromHex(privateHex)),
  }, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
}

// RFC 9180 appendix A.3.3: DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, AES-128-GCM, mode_auth.
const rfc = {
  info: '4f6465206f6e2061204772656369616e2055726e',
  pkEm: '042224f3ea800f7ec55c03f29fc9865f6ee27004f818fcbdc6dc68932c1e52e15b79e264a98f2c535ef06745f3d308624414153b22c7332bc1e691cb4af4d53454',
  skEm: '6b8de0873aed0c1b2d09b8c7ed54cbf24fdf1dfc7a47fa501f918810642d7b91',
  pkRm: '04423e363e1cd54ce7b7573110ac121399acbc9ed815fae03b72ffbd4c18b01836835c5a09513f28fc971b7266cfde2e96afe84bb0f266920e82c4f53b36e1a78d',
  skRm: 'd929ab4be2e59f6954d6bedd93e638f02d4046cef21115b00cdda2acb2a4440e',
  pkSm: '04a817a0902bf28e036d66add5d544cc3a0457eab150f104285df1e293b5c10eef8651213e43d9cd9086c80b309df22cf37609f58c1127f7607e85f210b2804f73',
  skSm: '1120ac99fb1fccc1e8230502d245719d1b217fe20505c7648795139d177f0de9',
  pt: '4265617574792069732074727574682c20747275746820626561757479',
  encryptions: [
    [0, '82ffc8c44760db691a07c5627e5fc2c08e7a86979ee79b494a17cc3405446ac2bdb8f265db4a099ed3289ffe19'],
    [1, 'b0a705a54532c7b4f5907de51c13dffe1e08d55ee9ba59686114b05945494d96725b239468f1229e3966aa1250'],
    [2, '8dc805680e3271a801790833ed74473710157645584f06d1b53ad439078d880b23e25256663178271c80ee8b7c'],
    [4, '04c8f7aae1584b61aa5816382cb0b834a5d744f420e6dffb5ddcec633a21b8b3472820930c1ea9258b035937a2'],
    [255, '4a319462eaedee37248b4d985f64f4f863d31913fe9e30b6e13136053b69fe5d70853c84c60a84bb5495d5a678'],
    [256, '28e874512f8940fafc7d06135e7589f6b4198bc0f3a1c64702e72c9e6abaf9f05cb0d2f11b03a517898815c934'],
  ],
};
const lastSequence = 256;

function aadOf(sequence) {
  return utf8(`Count-${sequence}`);
}

function sameJson(left, right) {
  const order = (value) => (value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, order(value[key])]))
    : Array.isArray(value) ? value.map(order) : value);
  return JSON.stringify(order(left)) === JSON.stringify(order(right));
}

function clearValue(size) {
  return Uint8Array.from({ length: size }, (_, index) => index % 251);
}

function sealedSegments(sealed) {
  const out = [];
  for (let offset = 0; offset < sealed.length; offset += segmentSize + 16) out.push(sealed.subarray(offset, offset + segmentSize + 16));
  return out;
}

async function rfcChecks() {
  const ephemeral = { privateKey: await importVectorPrivateKey(rfc.skEm, fromHex(rfc.pkEm)), publicKey: fromHex(rfc.pkEm) };
  const sender = await importVectorPrivateKey(rfc.skSm, fromHex(rfc.pkSm));
  const recipient = await importVectorPrivateKey(rfc.skRm, fromHex(rfc.pkRm));
  const sealedBySequence = [];

  await check('RFC 9180 A.3.3: SealAuth with the injected ephemeral key gives enc and the six ciphertexts', async () => {
    const { enc, context } = await setupAuthSender({
      recipientKey: fromHex(rfc.pkRm), senderPrivateKey: sender, senderKey: fromHex(rfc.pkSm), info: fromHex(rfc.info), ephemeral,
    });
    assertEqual(toHex(enc), rfc.pkEm, 'enc');
    for (let sequence = 0; sequence <= lastSequence; sequence += 1) {
      sealedBySequence.push(await context.seal(aadOf(sequence), fromHex(rfc.pt)));
    }
    for (const [sequence, ct] of rfc.encryptions) assertEqual(toHex(sealedBySequence[sequence]), ct, `ct of sequence ${sequence}`);
  });

  await check('RFC 9180 A.3.3: OpenAuth opens every sequence to the published plaintext', async () => {
    const context = await setupAuthReceiver({
      enc: fromHex(rfc.pkEm), recipientPrivateKey: recipient, recipientKey: fromHex(rfc.pkRm), senderKey: fromHex(rfc.pkSm), info: fromHex(rfc.info),
    });
    assert(context, 'the receiver context was refused');
    for (let sequence = 0; sequence <= lastSequence; sequence += 1) {
      const opened = await context.open(aadOf(sequence), sealedBySequence[sequence]);
      assert(opened && toHex(opened) === rfc.pt, `sequence ${sequence} did not open`);
    }
  });

  await check('RFC 9180 A.3.3: another sender key, and an off-curve point, open nothing', async () => {
    const context = await setupAuthReceiver({
      enc: fromHex(rfc.pkEm), recipientPrivateKey: recipient, recipientKey: fromHex(rfc.pkRm), senderKey: fromHex(rfc.pkEm), info: fromHex(rfc.info),
    });
    assertEqual(await context.open(aadOf(0), fromHex(rfc.encryptions[0][1])), null, 'open under another sender key');
    const offCurve = fromHex(rfc.pkSm);
    offCurve[64] ^= 1;
    const refused = await setupAuthReceiver({
      enc: fromHex(rfc.pkEm), recipientPrivateKey: recipient, recipientKey: fromHex(rfc.pkRm), senderKey: offCurve, info: fromHex(rfc.info),
    });
    assertEqual(refused, null, 'a sender key off the curve');
  });
}

async function vectorChecks(vectors, devices) {
  const phone = devices.get('phone');
  // The key the reader keeps for the phone is the named device's key (failing case untrusted-fromKey).
  const trustPhoneAs = (name) => (from, fromKey) => from === phone.deviceId && toBase64Url(fromKey) === devices.get(name).e2eKey.kem;
  const trustsPhone = trustPhoneAs('phone');
  const boxes = new Map(vectors.boxes.map((entry) => [entry.name, entry]));

  await check('e2e-v1: every device check code and e2eKey member (items DF, DG)', async () => {
    for (const device of devices.values()) {
      const kem = await readE2eKey(device.e2eKey);
      assert(kem, `${device.name}: e2eKey refused`);
      assertEqual(await checkCode(kem), device.checkCode, `${device.name} check code`);
      assert(sameJson(e2eKeyMember(kem), device.e2eKey), `${device.name}: e2eKey does not round-trip`);
    }
    const offCurve = fromBase64Url(phone.e2eKey.kem);
    offCurve[64] ^= 1;
    assertEqual(await readE2eKey({ v: 1, kem: toBase64Url(offCurve) }), null, 'an off-curve kem');
    assertEqual(await readE2eKey({ v: 2, kem: phone.e2eKey.kem }), null, 'an unknown v');
  });

  for (const entry of vectors.boxes) {
    await check(`e2e-v1: box ${entry.name} opens for ${entry.to.join(', ')} with its payload`, async () => {
      for (const name of entry.to) {
        const result = await openBox({ box: entry.box, context: entry.context, self: devices.get(name).self, trusts: trustsPhone });
        assert(result.ok, `${name}: ${result.reason}`);
        assert(sameJson(result.payload, entry.payload), `${name}: payload differs`);
        assertEqual(result.from, phone.deviceId, `${name}: from`);
      }
    });
  }

  for (const entry of vectors.failing) {
    await check(`e2e-v1: failing case ${entry.name} is refused ${entry.expected}`, async () => {
      const box = entry.replacedBox ?? boxes.get(entry.box).box;
      const reader = devices.get(entry.openAs);
      const result = await openBox({ box, context: entry.context, self: reader.self, trusts: trustPhoneAs(entry.readerTrustsForPhone) });
      assert(!result.ok, 'it opened');
      assertEqual(result.reason, entry.expected, 'reason');
      assert(!('payload' in result) && !('contentKey' in result), 'a refusal carries something partial');
    });
  }

  for (const entry of vectors.clipboard) {
    await check(`e2e-v1: clipboard ${entry.name} seals to the vector bytes and refuses ${entry.failing.length} broken forms`, async () => {
      const opened = await openBox({ box: entry.box, context: boxContext.clipboard, self: devices.get('tablet').self, trusts: trustsPhone });
      assert(opened.ok, `box: ${opened.reason}`);
      assertEqual(toHex(opened.contentKey), entry.contentKey, 'content key');
      const valueKey = await deriveValueKey(opened.contentKey);
      const clear = clearValue(entry.clearSize);
      assertEqual(await sha256Hex(clear), entry.clearSha256, 'clear SHA-256');
      const sealed = await sealValue(valueKey, clear);
      assertEqual(sealed.length, entry.sealedSize, 'sealed size');
      assertEqual(sealedSizeOf(entry.clearSize), entry.sealedSize, 'sealed size by formula');
      assertEqual(clearSizeOf(entry.sealedSize), entry.clearSize, 'clear size by formula');
      assertEqual(await sha256Hex(sealed), entry.sealedSha256, 'sealed SHA-256');
      const segments = sealedSegments(sealed);
      assertEqual(segments.length, entry.segments, 'segment count');
      assertEqual(toHex(segments[0].subarray(segments[0].length - 16)), entry.firstSegmentTag, 'first segment tag');
      const back = await openValue(valueKey, sealed);
      assert(back && (await sha256Hex(back)) === entry.clearSha256, 'the sealed value did not open to the clear bytes');
      const opener = createSegmentOpener(valueKey, sealed.length);
      const streamed = [];
      for (let offset = 0; offset < sealed.length; offset += 1000) streamed.push(...(await opener.push(sealed.subarray(offset, offset + 1000))));
      assert(opener.complete && (await sha256Hex(concat(...streamed))) === entry.clearSha256, 'the streamed open differs');
      for (const form of entry.failing) {
        const broken = form.startsWith('truncated')
          ? concat(...segments.slice(0, -1))
          : concat(segments[1], segments[0], ...segments.slice(2));
        assertEqual(await openValue(valueKey, broken), null, form);
      }
    });
  }
}

async function roundTripChecks(devices) {
  const phone = devices.get('phone');
  const recipients = ['tablet', 'watch'].map((name) => ({ deviceId: devices.get(name).deviceId, publicKey: devices.get(name).self.publicKey }));
  const trustsPhone = (from, fromKey) => from === phone.deviceId && toBase64Url(fromKey) === phone.e2eKey.kem;

  await check('a new box from the phone opens for its two recipients and for nobody else', async () => {
    const context = boxContext.access('r-round-trip');
    const payload = { type: 'sftp', username: 'u', password: 'p', root: '/' };
    const { box, contentKey } = await sealBox({ payload, context, sender: phone.self, recipients });
    assertEqual(box.keys.length, 2, 'entries');
    assertEqual(contentKey.length, 32, 'content key length');
    for (const name of ['tablet', 'watch']) {
      const result = await openBox({ box, context, self: devices.get(name).self, trusts: trustsPhone });
      assert(result.ok && sameJson(result.payload, payload), `${name} did not open it`);
    }
    assertEqual((await openBox({ box, context, self: devices.get('stranger').self, trusts: trustsPhone })).reason, OpenFailure.NO_ENTRY, 'stranger');
    assertEqual((await openBox({ box, context: boxContext.access('other'), self: devices.get('tablet').self, trusts: trustsPhone })).reason, OpenFailure.BAD_TAG, 'moved');
  });

  await check('sealBox refuses 41 recipients, an empty list outside a grant registration, a bad context and a non-object payload', async () => {
    const many = Array.from({ length: maxRecipients + 1 }, () => recipients[0]);
    await assertRejects(sealBox({ payload: {}, context: 'clipboard', sender: phone.self, recipients: many }), '41 recipients sealed');
    await assertRejects(sealBox({ payload: { a: 1 }, context: boxContext.grant('g'), sender: phone.self, recipients: [] }), 'an empty list sealed a secret');
    await assertRejects(sealBox({ payload: {}, context: 'clipboard', sender: phone.self, recipients: [] }), 'an empty clipboard box sealed');
    await assertRejects(sealBox({ payload: {}, context: 'notes', sender: phone.self, recipients }), 'an unknown context sealed');
    await assertRejects(sealBox({ payload: [1], context: 'clipboard', sender: phone.self, recipients }), 'an array payload sealed');
    const bad = fromBase64Url(phone.e2eKey.kem);
    bad[64] ^= 1;
    await assertRejects(sealBox({ payload: {}, context: 'clipboard', sender: phone.self, recipients: [{ deviceId: 'x', publicKey: bad }] }), 'an off-curve recipient sealed');
    const { box } = await sealBox({ payload: {}, context: boxContext.grant('g'), sender: phone.self, recipients: [] });
    assertEqual(box.keys.length, 0, 'registering box entries');
    assertEqual((await openBox({ box, context: boxContext.grant('g'), self: devices.get('guest').self, trusts: () => true })).reason, OpenFailure.NO_ENTRY, 'registering box');
  });

  await check('openBox refuses an unknown v and malformed members', async () => {
    const { box } = await sealBox({ payload: { a: 1 }, context: 'clipboard', sender: phone.self, recipients });
    const self = devices.get('tablet').self;
    assertEqual((await openBox({ box: { ...box, v: 2 }, context: 'clipboard', self, trusts: trustsPhone })).reason, OpenFailure.UNKNOWN_VERSION, 'v 2');
    assertEqual((await openBox({ box: { ...box, n: `${box.n}=` }, context: 'clipboard', self, trusts: trustsPhone })).reason, OpenFailure.MALFORMED, 'padded n');
    assertEqual((await openBox({ box: { ...box, keys: 'x' }, context: 'clipboard', self, trusts: trustsPhone })).reason, OpenFailure.MALFORMED, 'keys');
    assertEqual((await openBox({ box: null, context: 'clipboard', self, trusts: trustsPhone })).reason, OpenFailure.MALFORMED, 'null');
  });
}

function readRawRecord(deviceId) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('fms-web-keys');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const get = db.transaction('devices', 'readonly').objectStore('devices').get(deviceId);
      get.onsuccess = () => {
        db.close();
        resolve(get.result);
      };
      get.onerror = () => reject(get.error);
    };
  });
}

async function keyStoreChecks(devices) {
  const deviceId = `test-${crypto.randomUUID()}`;
  let created = null;

  await check('a new device key pair and store key are non-extractable and refuse every export', async () => {
    const result = await createDeviceKeys(deviceId);
    assert(result.ok, `create: ${result.reason}`);
    created = result.keys;
    assertEqual(created.privateKey.extractable, false, 'private key extractable');
    assertEqual(created.storeKey.extractable, false, 'store key extractable');
    assertEqual(created.publicKey.length, 65, 'public key length');
    for (const format of ['pkcs8', 'jwk', 'raw']) await assertRejects(crypto.subtle.exportKey(format, created.privateKey), `private key exported as ${format}`);
    for (const format of ['raw', 'jwk']) await assertRejects(crypto.subtle.exportKey(format, created.storeKey), `store key exported as ${format}`);
  });

  await check('a second key for the same deviceId is refused (item DF)', async () => {
    const again = await createDeviceKeys(deviceId);
    assert(!again.ok, 'a second key was made');
    assertEqual(again.reason, KeyStoreFailure.EXISTS, 'reason');
  });

  await check('the IndexedDB record holds CryptoKey objects and public bytes only', async () => {
    const record = await readRawRecord(deviceId);
    assert(sameJson(Object.keys(record).sort(), ['created', 'deviceId', 'privateKey', 'publicKey', 'storeKey', 'v']), `members: ${Object.keys(record)}`);
    assert(record.privateKey instanceof CryptoKey && record.privateKey.extractable === false, 'stored private key');
    assert(record.storeKey instanceof CryptoKey && record.storeKey.extractable === false, 'stored store key');
    assertEqual(toHex(record.publicKey), toHex(created.publicKey), 'stored public key');
    assertEqual(JSON.stringify(record.privateKey), '{}', 'a CryptoKey serialises to nothing');
  });

  await check('the key read back from IndexedDB seals and opens with another device', async () => {
    const loaded = await loadDeviceKeys(deviceId);
    assert(loaded, 'not loaded');
    const self = { deviceId, privateKey: loaded.privateKey, publicKey: loaded.publicKey };
    const peer = devices.get('tablet');
    const trustsSelf = (from, fromKey) => from === deviceId && toBase64Url(fromKey) === toBase64Url(loaded.publicKey);
    const outward = await sealBox({ payload: { kind: 'text' }, context: 'clipboard', sender: self, recipients: [{ deviceId: peer.deviceId, publicKey: peer.self.publicKey }] });
    assert((await openBox({ box: outward.box, context: 'clipboard', self: peer.self, trusts: trustsSelf })).ok, 'the peer could not open');
    const phone = devices.get('phone');
    const inward = await sealBox({ payload: { kind: 'file' }, context: 'clipboard', sender: phone.self, recipients: [{ deviceId, publicKey: loaded.publicKey }] });
    const trustsPhone = (from, fromKey) => from === phone.deviceId && toBase64Url(fromKey) === phone.e2eKey.kem;
    assert((await openBox({ box: inward.box, context: 'clipboard', self, trusts: trustsPhone })).ok, 'the loaded key could not open');
  });

  await check('a value kept at rest is ciphertext, opens only with its own device and refuses a changed byte', async () => {
    const value = 'device-token-for-the-test';
    const stored = await sealStored(created, value);
    assert(!JSON.stringify(stored).includes(value), 'the value is in the record');
    assertEqual(await openStored(created, stored), value, 'round trip');
    const changed = fromBase64Url(stored.ct);
    changed[0] ^= 1;
    assertEqual(await openStored(created, { ...stored, ct: toBase64Url(changed) }), null, 'a changed byte');
    const other = await createDeviceKeys(`${deviceId}-other`);
    assertEqual(await openStored(other.keys, stored), null, 'another device');
    assertEqual(await forgetDeviceKeys(other.keys.deviceId), true, 'forget the other device');
  });

  await check('forgetting the device leaves nothing to load', async () => {
    assertEqual(await forgetDeviceKeys(deviceId), true, 'forget');
    assertEqual(await loadDeviceKeys(deviceId), null, 'loaded after forget');
  });
}

async function leakCheck(vectors) {
  await check('no private key of the vectors appears in a log line, an error message or a result', async () => {
    const secrets = vectors.devices.flatMap((device) => [device.privateKey, toBase64Url(fromHex(device.privateKey))]);
    secrets.push(rfc.skEm, rfc.skRm, rfc.skSm);
    const haystack = [...log.recent().lines, ...errorTexts, ...lines].join('\n').toLowerCase();
    assert(errorTexts.length >= 9, `only ${errorTexts.length} refusals were collected`);
    for (const secret of secrets) assert(!haystack.includes(secret.toLowerCase()), 'private key material was found');
  });
}

async function run() {
  await rfcChecks();
  const response = await fetch(new URL('./vectors/e2e-v1.json', import.meta.url));
  const raw = new Uint8Array(await response.arrayBuffer());
  const vectors = JSON.parse(new TextDecoder().decode(raw));
  const devices = new Map();
  await check('e2e-v1.json is the catalog copy of DEVICE-EXCHANGE section 27', async () => {
    assertEqual(await sha256Hex(raw), vectorSha256, 'SHA-256');
    assertEqual(vectors.contract, 'DEVICE-EXCHANGE', 'contract');
    assertEqual(vectors.section, '27', 'section');
    for (const device of vectors.devices) {
      const publicKey = fromBase64Url(device.e2eKey.kem);
      const privateKey = await importVectorPrivateKey(device.privateKey, publicKey);
      devices.set(device.name, { ...device, self: { deviceId: device.deviceId, privateKey, publicKey } });
    }
  });
  await vectorChecks(vectors, devices);
  await roundTripChecks(devices);
  await keyStoreChecks(devices);
  await leakCheck(vectors);

  const passed = failures === 0 && executed === declaredChecks;
  const verdict = passed
    ? `SMOKE: PASS (${executed} checks)`
    : `SMOKE: FAIL (${failures} failed, ${executed} of ${declaredChecks} executed)`;
  results.className = passed ? 'pass' : 'fail';
  results.textContent = [...lines, verdict].join('\n');
  if (passed) log.info(verdict);
  else log.error(verdict);
}

run().catch((error) => {
  results.className = 'fail';
  results.textContent = [...lines, `FAIL unhandled: ${error && error.name}`, 'SMOKE: FAIL'].join('\n');
  log.error(`SMOKE: FAIL (${error && error.name})`);
});
