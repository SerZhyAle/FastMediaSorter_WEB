import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  deriveKeys,
  FdSecOutcome,
  isBlockedActiveOrExecutableName,
  openContainer,
  packContainer,
  screenContainerLength,
} from '../web/data/fdsec-codec.js';
import { createFdSecSession } from '../web/app/fdsec-session.js';
import { log } from '../web/data/log.js';
import { buildReport } from '../web/app/diagnostic-report.js';
import { exportSettingsBackup } from '../web/app/settings-backup.js';

function resolveContractsRoot() {
  if (process.env.SZA_CONTRACTS_ROOT) return process.env.SZA_CONTRACTS_ROOT;
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const claudeText = fs.readFileSync(path.join(repoRoot, 'CLAUDE.md'), 'utf8');
  const match = claudeText.match(/catalog at `([^`]+)`/);
  if (!match) throw new Error('FDSEC-FORMAT: cannot locate contracts catalog (set SZA_CONTRACTS_ROOT)');
  return match[1];
}

const VECTORS_ROOT = path.join(resolveContractsRoot(), 'secure-container', 'vectors');
const FILEDO_EXE = 'C:/GD/tc/SZA/_APP/filedo.exe';

function fromHex(hex) {
  if (!hex) return new Uint8Array(0);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function toHex(bytes) {
  return Buffer.from(bytes).toString('hex');
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeFakeFile(name, bytes, lastModified = 1700000000000) {
  const copy = new Uint8Array(bytes);
  return {
    name,
    size: copy.byteLength,
    lastModified,
    async arrayBuffer() {
      return copy.slice().buffer;
    },
  };
}

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
}

// 1. Reference vectors.json: KDF branches + byte-identical empty & onebyte containers.
await check('vectors.json KDF branches and byte-identical containers', async () => {
  const vectors = JSON.parse(fs.readFileSync(path.join(VECTORS_ROOT, 'vectors.json'), 'utf8'));
  const cEmpty = vectors.containers.empty;
  const kEmpty = await deriveKeys(cEmpty.credential, fromHex(cEmpty.random_inputs.salt));
  assert.equal(toHex(kEmpty.root), vectors.root_slow_branch);
  assert.equal(toHex(kEmpty.maskKey), cEmpty.layout.mask_key);
  assert.equal(toHex(kEmpty.kek), cEmpty.layout.kek);

  const kZero = await deriveKeys('', fromHex(cEmpty.random_inputs.salt));
  assert.equal(toHex(kZero.root), vectors.root_empty_credential);

  const fastCred = 'a'.repeat(64);
  const kFast = await deriveKeys(fastCred, fromHex(cEmpty.random_inputs.salt));
  assert.equal(toHex(kFast.root).length, 64);

  for (const [key, fname] of [['empty', 'container-empty.fd-sec'], ['onebyte', 'container-onebyte.fd-sec']]) {
    const vec = vectors.containers[key];
    const refBytes = new Uint8Array(fs.readFileSync(path.join(VECTORS_ROOT, fname)));
    const opened = await openContainer(refBytes, vec.credential);
    assert.equal(opened.outcome, FdSecOutcome.OK);
    assert.equal(opened.name, vec.name);
    assert.equal(opened.size, vec.size);
    assert.equal(toHex(opened.bytes), vec.content);

    const packed = await packContainer({
      name: vec.name,
      bytes: fromHex(vec.content),
      credential: vec.credential,
      createdAtMs: Date.parse(vec.created_at),
      accessedAtMs: Date.parse(vec.accessed_at),
      lastModifiedMs: Date.parse(vec.modified_at),
      encodedAtMs: Date.parse(vec.encoded_at),
      randomInputs: {
        salt: fromHex(vec.random_inputs.salt),
        fileKey: fromHex(vec.random_inputs.file_key),
        wrapNonce: fromHex(vec.random_inputs.wrap_nonce),
        metaPad: fromHex(vec.random_inputs.meta_pad),
        alignPad: fromHex(vec.random_inputs.align_pad),
        tailPad: fromHex(vec.random_inputs.tail_pad),
      },
    });
    assert.equal(packed.outcome, FdSecOutcome.OK);
    assert.equal(Buffer.from(packed.bytes).equals(Buffer.from(refBytes)), true, `${key} byte-identical`);
    assert.equal(packed.containerDigestHex, vec.layout.blake2b256_of_file);
  }
});

// 2. Suite-1 sealed-name boundary vectors (FDSEC-FORMAT sections 20-23).
await check('vectors/names suite-1 replay (all opens and damaged)', async () => {
  const namesVec = JSON.parse(fs.readFileSync(path.join(VECTORS_ROOT, 'names/vectors.json'), 'utf8'));
  const s1Cases = namesVec.cases.filter((c) => c.suite === 1);
  assert.ok(s1Cases.length >= 25, 'expected suite-1 cases');
  for (const c of s1Cases) {
    const fileBytes = new Uint8Array(fs.readFileSync(path.join(VECTORS_ROOT, 'names', c.file)));
    const res = await openContainer(fileBytes, c.credential);
    if (c.expect === 'opens') {
      assert.equal(res.outcome, FdSecOutcome.OK, `${c.id} should open`);
      assert.equal(toHex(res.nameBytes), c.sealed_name_hex, `${c.id} exact nameBytes`);
      assert.equal(toHex(res.bytes), c.content, `${c.id} exact payload`);
    } else {
      assert.equal(res.outcome, FdSecOutcome.DAMAGED, `${c.id} must be damaged`);
    }
  }
});

// 3. Suite-3 container refused as unsupported (FDSEC-FORMAT 13.3).
await check('suite-3 directory container refused as unsupported', async () => {
  const s3Bytes = new Uint8Array(fs.readFileSync(path.join(VECTORS_ROOT, 'suite3/dir-empty.fd-sec')));
  const s3Vec = JSON.parse(fs.readFileSync(path.join(VECTORS_ROOT, 'suite3/vectors.json'), 'utf8'));
  const cred = s3Vec.containers?.empty?.credential ?? 'correct horse battery staple';
  const res = await openContainer(s3Bytes, cred);
  assert.equal(res.outcome, FdSecOutcome.UNSUPPORTED);
});

// 4. Multi-chunk round-trip, empty round-trip, and all 10 FDSEC-BEHAVIOUR 12.2 tamper/damage cases.
await check('multi-chunk round-trip and FDSEC-BEHAVIOUR 12.2 tamper matrix', async () => {
  const longPass = 'multi-chunk-passphrase-over-sixty-four-utf8-bytes-for-fast-kdf-branch';
  const payload = new Uint8Array(2500);
  for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31) & 0xff;
  const packed = await packContainer({
    name: 'multi-sample.bin',
    bytes: payload,
    credential: longPass,
    clusterAlignment: 512,
    chunkSize: 1024,
  });
  assert.equal(packed.outcome, FdSecOutcome.OK);
  const opened = await openContainer(packed.bytes, longPass);
  assert.equal(opened.outcome, FdSecOutcome.OK);
  assert.equal(Buffer.from(opened.bytes).equals(Buffer.from(payload)), true);

  // Empty original round-trip (1 chunk of 0 bytes).
  const emptyPack = await packContainer({
    name: 'zero.bin',
    bytes: new Uint8Array(0),
    credential: longPass,
    clusterAlignment: 512,
    chunkSize: 1024,
  });
  assert.equal(emptyPack.outcome, FdSecOutcome.OK);
  assert.equal((await openContainer(emptyPack.bytes, longPass)).size, 0);

  // Tamper 1: flipped bit in head -> wrong-credential-or-tamper.
  const tHead = packed.bytes.slice();
  tHead[20] ^= 0x01;
  assert.equal((await openContainer(tHead, longPass)).outcome, FdSecOutcome.WRONG_CREDENTIAL_OR_TAMPER);

  // Tamper 2: flipped bit in sealed metadata -> wrong-credential-or-tamper.
  const tMeta = packed.bytes.slice();
  tMeta[700] ^= 0x80;
  assert.equal((await openContainer(tMeta, longPass)).outcome, FdSecOutcome.WRONG_CREDENTIAL_OR_TAMPER);

  // Tamper 3: flipped bit in chunk 1 -> wrong-credential-or-tamper localized to chunk 1.
  const preLen = Math.ceil(4780 / 512) * 512; // 5120
  const tChunk1 = packed.bytes.slice();
  tChunk1[preLen + 1024 + 10] ^= 0x40;
  const resChunk1 = await openContainer(tChunk1, longPass);
  assert.equal(resChunk1.outcome, FdSecOutcome.WRONG_CREDENTIAL_OR_TAMPER);
  assert.equal(resChunk1.chunkIndex, 1);

  // Tamper 4: two chunks swapped -> wrong-credential-or-tamper.
  const tSwap = packed.bytes.slice();
  const c0 = tSwap.slice(preLen, preLen + 1024);
  const c1 = tSwap.slice(preLen + 1024, preLen + 2048);
  tSwap.set(c1, preLen);
  tSwap.set(c0, preLen + 1024);
  assert.equal((await openContainer(tSwap, longPass)).outcome, FdSecOutcome.WRONG_CREDENTIAL_OR_TAMPER);

  // Tamper 5: chunk spliced from another container with the same credential -> wrong-credential-or-tamper.
  const otherPack = await packContainer({
    name: 'other.bin',
    bytes: payload,
    credential: longPass,
    clusterAlignment: 512,
    chunkSize: 1024,
  });
  const tSplice = packed.bytes.slice();
  tSplice.set(otherPack.bytes.slice(preLen, preLen + 1024), preLen);
  assert.equal((await openContainer(tSplice, longPass)).outcome, FdSecOutcome.WRONG_CREDENTIAL_OR_TAMPER);

  // Tamper 6: final chunk removed with plausible length -> damaged.
  const tDropLast = packed.bytes.slice(0, packed.bytes.length - 1024);
  assert.equal((await openContainer(tDropLast, longPass)).outcome, FdSecOutcome.DAMAGED);

  // Tamper 7: truncated mid-chunk -> damaged.
  const tTrunc = packed.bytes.slice(0, packed.bytes.length - 100);
  assert.equal((await openContainer(tTrunc, longPass)).outcome, FdSecOutcome.DAMAGED);

  // Tamper 8: wrong credential -> wrong-credential-or-tamper.
  assert.equal((await openContainer(packed.bytes, `${longPass}-wrong`)).outcome, FdSecOutcome.WRONG_CREDENTIAL_OR_TAMPER);

  // Tamper 9: random file of plausible length -> wrong-credential-or-tamper.
  const noise = new Uint8Array(8192);
  globalThis.crypto.getRandomValues(noise);
  assert.equal((await openContainer(noise, longPass)).outcome, FdSecOutcome.WRONG_CREDENTIAL_OR_TAMPER);

  // Tamper 10: length screen (5631 or non-multiple of 512) -> damaged without credential.
  assert.equal(screenContainerLength(5631).outcome, FdSecOutcome.DAMAGED);
  assert.equal(screenContainerLength(5633).outcome, FdSecOutcome.DAMAGED);
  assert.equal(screenContainerLength(5632).ok, true);
});

// 5. Native FileDO interop (JS pack -> FileDO verify+unsecure; FileDO secure -> JS open).
await check('native FileDO interop with pre/post SHA-256 verification', async () => {
  assert.equal(fs.existsSync(FILEDO_EXE), true, 'filedo.exe present');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmsweb-fdsec-interop-'));
  try {
    const pwFile = path.join(tmpDir, 'pw.txt');
    const pw = 'fmsweb-native-interop-passphrase-for-fdsec-conformance-testing-64b';
    fs.writeFileSync(pwFile, pw, 'utf8');

    const origPath = path.join(tmpDir, 'photo.bin');
    const origBytes = Buffer.from('FileDO <-> FMS_Web suite-1 round-trip payload \u00e9!');
    fs.writeFileSync(origPath, origBytes);
    const origHashBefore = sha256(fs.readFileSync(origPath));

    // JS packs -> FileDO verifies and unsecures.
    const jsPacked = await packContainer({
      name: 'photo.bin',
      bytes: new Uint8Array(origBytes),
      credential: pw,
      lastModifiedMs: 1700000000000,
    });
    assert.equal(jsPacked.outcome, FdSecOutcome.OK);
    const jsContainerPath = path.join(tmpDir, 'from-js.fd-sec');
    fs.writeFileSync(jsContainerPath, jsPacked.bytes);

    execFileSync(FILEDO_EXE, ['fdsec', 'verify', jsContainerPath, `pf:${pwFile}`], { stdio: 'pipe' });
    const restoredPath = path.join(tmpDir, 'restored-by-filedo.bin');
    execFileSync(FILEDO_EXE, [jsContainerPath, 'unsecure', `pf:${pwFile}`, 'to', restoredPath], { stdio: 'pipe' });
    assert.equal(sha256(fs.readFileSync(restoredPath)), origHashBefore);
    assert.equal(sha256(fs.readFileSync(origPath)), origHashBefore);

    // FileDO packs -> JS opens.
    const nativeContainerPath = path.join(tmpDir, 'from-filedo.fd-sec');
    execFileSync(FILEDO_EXE, [origPath, 'secure', `pf:${pwFile}`, 'to', nativeContainerPath], { stdio: 'pipe' });
    const nativeBytes = new Uint8Array(fs.readFileSync(nativeContainerPath));
    const jsOpened = await openContainer(nativeBytes, pw);
    assert.equal(jsOpened.outcome, FdSecOutcome.OK);
    assert.equal(jsOpened.name, 'photo.bin');
    assert.equal(sha256(jsOpened.bytes), origHashBefore);
    assert.equal(sha256(fs.readFileSync(origPath)), origHashBefore);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// 6. Browser session rules: single-file enforcement, cancel, download handoff, pre/post hashes, tab-only password.
await check('fdsec-session single-file, download handoff, cancel, blocked active preview, and tab password', async () => {
  const longPass = 'session-test-passphrase-over-sixty-four-utf8-bytes-for-fast-kdf-ok';
  const revoked = [];
  const downloads = [];
  let timerId = 0;
  const timers = new Map();

  const session = createFdSecSession({
    useWorker: false,
    idleMs: 1000,
    createObjectUrl: () => `blob:test/${downloads.length + revoked.length + 1}`,
    revokeObjectUrl: (url) => revoked.push(url),
    triggerDownload: ({ url, filename }) => {
      downloads.push({ url, filename });
      return true;
    },
    setTimer: (fn) => {
      const id = ++timerId;
      timers.set(id, fn);
      return id;
    },
    clearTimer: (id) => timers.delete(id),
  });

  // Persistent remember stays disabled.
  assert.equal(session.state.deviceRememberSupported, false);
  assert.equal(session.state.deviceRememberReason, 'fdsecRememberDeviceUnavailable');

  // Directory / multi-file / path-string rejected.
  assert.equal((await session.packFile({ file: ['a', 'b'], password: longPass, confirmPassword: longPass })).outcome, 'rejected');
  assert.equal((await session.packFile({ file: { kind: 'directory', name: 'dir' }, password: longPass, confirmPassword: longPass })).outcome, 'rejected');
  assert.equal((await session.packFile({ file: 'C:\\secret\\a.txt', password: longPass, confirmPassword: longPass })).outcome, 'rejected');

  // Pack -> Ready to download -> Download requested + retryable; original untouched.
  const srcBytes = Buffer.from('source-bytes-preserved');
  const srcHashBefore = sha256(srcBytes);
  const srcFile = makeFakeFile('clip.jpg', srcBytes);
  const packRes = await session.packFile({
    file: srcFile,
    password: longPass,
    confirmPassword: longPass,
  });
  assert.equal(packRes.outcome, FdSecOutcome.OK);
  assert.equal(session.state.phase, 'ready');
  assert.equal(packRes.prepared.filename, 'clip.fd-sec');
  assert.equal(downloads.length, 0);

  const dl1 = session.requestDownload();
  assert.equal(dl1.ok, true);
  assert.equal(session.state.phase, 'requested');
  assert.equal(downloads.length, 1);
  // Retry while validated output remains ready.
  const dl2 = session.requestDownload();
  assert.equal(dl2.ok, true);
  assert.equal(dl2.downloadCount, 2);
  assert.equal(sha256(srcBytes), srcHashBefore);

  // Cancel / clear revokes URL and releases state.
  const prepUrl = session.state.prepared.url;
  session.clearPrepared();
  assert.equal(revoked.includes(prepUrl), true);
  assert.equal(session.state.phase, 'idle');

  // Cancelled in-flight work yields no prepared output.
  const slowSession = createFdSecSession({
    useWorker: false,
    codec: {
      async packContainer({ signal }) {
        await new Promise((r) => setTimeout(r, 20));
        return signal?.aborted ? { outcome: FdSecOutcome.CANCELLED } : { outcome: FdSecOutcome.OK, bytes: new Uint8Array(10) };
      },
      openContainer,
    },
    createObjectUrl: () => 'blob:never',
    revokeObjectUrl: () => {},
  });
  const pendingPack = slowSession.packFile({ file: srcFile, password: longPass, confirmPassword: longPass });
  slowSession.cancelOperation();
  const cancelRes = await pendingPack;
  assert.equal(cancelRes.outcome, FdSecOutcome.CANCELLED);
  assert.equal(slowSession.state.prepared, null);

  // Over-limit rejection produces no output.
  const bigRes = await session.packFile({
    file: { name: 'huge.bin', size: session.maxBytes + 1, arrayBuffer: async () => new ArrayBuffer(0) },
    password: longPass,
    confirmPassword: longPass,
  });
  assert.equal(bigRes.outcome, FdSecOutcome.LIMIT_EXCEEDED);
  assert.equal(session.state.prepared, null);

  // Executable / active document preview blocked (FDSEC-BEHAVIOUR §6 rule 7).
  assert.equal(isBlockedActiveOrExecutableName('payload.html'), true);
  assert.equal(isBlockedActiveOrExecutableName('run.exe'), true);
  assert.equal(isBlockedActiveOrExecutableName('photo.jpg'), false);

  const htmlPacked = await packContainer({
    name: 'page.html',
    bytes: Buffer.from('<script>alert(1)</script>'),
    credential: longPass,
  });
  const openHtml = await session.openForViewing({
    file: makeFakeFile('page.fd-sec', htmlPacked.bytes),
    password: longPass,
    optInTabPassword: true,
  });
  assert.equal(openHtml.outcome, 'blocked-active-preview');

  // Tab-only viewing password: never stored on wrong password, stored on success with opt-in,
  // never used for pack/unpack, isolated per instance, cleared on refusal/forget/idle/reload/route/bfcache.
  const imgPacked = await packContainer({
    name: 'pic.png',
    bytes: Buffer.from('PNGDATA'),
    credential: longPass,
  });
  const wrongView = await session.openForViewing({
    file: makeFakeFile('pic.fd-sec', imgPacked.bytes),
    password: `${longPass}-bad`,
    optInTabPassword: true,
  });
  assert.equal(wrongView.outcome, FdSecOutcome.WRONG_CREDENTIAL_OR_TAMPER);
  assert.equal(session.hasTabPassword(), false);

  const okView = await session.openForViewing({
    file: makeFakeFile('pic.fd-sec', imgPacked.bytes),
    password: longPass,
    optInTabPassword: true,
  });
  assert.equal(okView.outcome, FdSecOutcome.OK);
  assert.equal(session.hasTabPassword(), true);

  // Second instance (second tab) stays isolated.
  const secondTab = createFdSecSession({ useWorker: false });
  assert.equal(secondTab.hasTabPassword(), false);

  // Unpack ignores tab password and requires fresh credential.
  const unpackWithWrong = await session.unpackFile({
    file: makeFakeFile('pic.fd-sec', imgPacked.bytes),
    password: `${longPass}-fresh-wrong`,
  });
  assert.equal(unpackWithWrong.outcome, FdSecOutcome.WRONG_CREDENTIAL_OR_TAMPER);
  assert.equal(session.hasTabPassword(), true); // viewing tab password unaffected by explicit unpack wrong pass

  // First refusal with tab password forgets it and announces.
  const otherPass = `${longPass}-second`;
  const otherPacked = await packContainer({ name: 'other.png', bytes: Buffer.from('PNG2'), credential: otherPass });
  const refusalView = await session.openForViewing({
    file: makeFakeFile('other.fd-sec', otherPacked.bytes),
    useSavedTabPassword: true,
  });
  assert.equal(refusalView.outcome, FdSecOutcome.WRONG_CREDENTIAL_OR_TAMPER);
  assert.equal(refusalView.tabPasswordForgotten, true);
  assert.equal(session.hasTabPassword(), false);
  assert.equal(session.state.tabPasswordNotice, 'fdsecTabPasswordForgotten');

  // Idle timeout, explicit forget, route leave, pagehide, bfcache pageshow all clear.
  await session.openForViewing({ file: makeFakeFile('pic.fd-sec', imgPacked.bytes), password: longPass, optInTabPassword: true });
  assert.equal(session.hasTabPassword(), true);
  for (const fn of timers.values()) fn();
  assert.equal(session.hasTabPassword(), false);

  await session.openForViewing({ file: makeFakeFile('pic.fd-sec', imgPacked.bytes), password: longPass, optInTabPassword: true });
  session.forgetTabPassword();
  assert.equal(session.hasTabPassword(), false);

  await session.openForViewing({ file: makeFakeFile('pic.fd-sec', imgPacked.bytes), password: longPass, optInTabPassword: true });
  session.onRouteLeave();
  assert.equal(session.hasTabPassword(), false);

  await session.openForViewing({ file: makeFakeFile('pic.fd-sec', imgPacked.bytes), password: longPass, optInTabPassword: true });
  session.onPageHide();
  assert.equal(session.hasTabPassword(), false);

  await session.openForViewing({ file: makeFakeFile('pic.fd-sec', imgPacked.bytes), password: longPass, optInTabPassword: true });
  session.onPageShow(true);
  assert.equal(session.hasTabPassword(), false);

  // Absent from logs, diagnostics, and settings backups.
  const recentLogText = log.recent().lines.join('\n');
  assert.equal(recentLogText.includes(longPass), false);
  const report = buildReport({
    facts: {
      buildStamp: 'test', userAgent: 'ua', brands: 'b', platform: 'p', languages: ['en'],
      viewport: '100x100', devicePixelRatio: 1, online: true, secureContext: true, storagePersisted: false,
      apis: {},
    },
    preferences: { language: 'en', theme: 'light', inputProfile: 'pointer', size: 1 },
    resolvedTheme: 'light',
    log: log.recent(),
  });
  assert.equal(Buffer.from(report.bytes).includes(Buffer.from(longPass)), false);
  const backup = exportSettingsBackup({
    store: { readValue: (_, fb) => fb, writeValue: () => {}, removeValue: () => {} },
  });
  assert.equal(backup.json.includes(longPass), false);
});

console.log(`FDSEC: PASS (${passed} checks)`);
