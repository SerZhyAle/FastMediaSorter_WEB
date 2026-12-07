import { getSecureStrings } from '../web/app/secure-strings.js';
import { getStrings } from '../web/app/strings.js';
import { createFdSecSession } from '../web/app/fdsec-session.js';
import { FdSecOutcome } from '../web/data/fdsec-codec.js';
import { createSourcePinStore } from '../web/data/source-pin-store.js';
import { createSourcePinSession } from '../web/app/source-pin.js';
import {
  buildFdSecOpenDialog,
  buildFdSecPackUnpackDialog,
  buildSourcePinManageDialog,
  buildSourcePinUnlockDialog,
} from '../web/ui/secure-dialogs.js';

const declaredChecks = 5;
const smokeClock = 'real';

const out = document.getElementById('results');
const stage = document.getElementById('stage');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function makeMemoryBackend() {
  const map = new Map();
  return {
    map,
    async get(key) {
      return map.get(key) ?? null;
    },
    async put(record) {
      map.set(record.sourceKey, structuredClone(record));
    },
    async delete(key) {
      map.delete(key);
    },
    async keys() {
      return [...map.keys()];
    },
  };
}

async function runCheck(name, fn) {
  const line = await fn();
  return `PASS ${name}: ${line}`;
}

async function checkStrings() {
  const langs = ['en', 'ru', 'uk'];
  const sets = langs.map((lang) => getSecureStrings(lang));
  const enKeys = Object.keys(sets[0]).sort();
  assert(enKeys.length >= 60, `expected >= 60 keys, got ${enKeys.length}`);
  for (let i = 0; i < langs.length; i += 1) {
    const keys = Object.keys(sets[i]).sort();
    assert(keys.length === enKeys.length, `${langs[i]} key count mismatch`);
    for (const key of enKeys) {
      assert(typeof sets[i][key] === 'string' && sets[i][key].length > 0, `empty ${langs[i]}.${key}`);
    }
  }
  assert(sets[0].fdsecReadyStatus === 'Ready to download', 'exact Ready to download label');
  assert(sets[0].fdsecDownloadRequestedStatus === 'Download requested', 'exact Download requested label');
  return `${enKeys.length} keys x 3 languages verified`;
}

async function checkDialogsA11y() {
  const strings = getStrings('en');
  const secureStrings = getSecureStrings('en');
  const fdsec = createFdSecSession({ useWorker: false });
  const backend = makeMemoryBackend();
  const sourcePin = createSourcePinSession({ store: createSourcePinStore({ backend }) });

  let cancelled = false;
  const openDialog = buildFdSecOpenDialog({
    file: new File([new Uint8Array(64)], 'sample.fd-sec'),
    fdsec,
    strings,
    secureStrings,
    formatSize: (n) => `${n} B`,
    onOpened: () => {},
    onCancel: () => {
      cancelled = true;
    },
  });
  stage.replaceChildren(openDialog);
  assert(openDialog.getAttribute('role') === 'dialog', 'open dialog role');
  assert(openDialog.getAttribute('aria-modal') === 'true', 'open dialog aria-modal');
  const rememberCtrl = openDialog.querySelector('#fdsec\\.rememberDevice, [data-action="fdsec.rememberDevice"], #fdsec-remember-device');
  assert(Boolean(rememberCtrl), 'remember-on-device control rendered');
  const disabledRemember = openDialog.querySelector('[aria-disabled="true"]');
  assert(Boolean(disabledRemember), 'persistent remember marked unavailable');
  openDialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert(cancelled, 'Escape invokes open dialog cancel');

  const packDialog = buildFdSecPackUnpackDialog({
    fdsec,
    strings,
    secureStrings,
    formatSize: (n) => `${n} B`,
    initialMode: 'pack',
    initialFile: new File([new Uint8Array([1, 2, 3])], 'note.txt'),
    onClose: () => {},
  });
  stage.replaceChildren(packDialog);
  assert(packDialog.getAttribute('role') === 'dialog', 'pack/unpack dialog role');
  assert(Boolean(packDialog.querySelector('label[for="fdsec-tool-pwd"]')), 'password field labeled');
  assert(Boolean(packDialog.querySelector('label[for="fdsec-tool-pwd-confirm"]')), 'confirm password labeled');

  const unlockDialog = buildSourcePinUnlockDialog({
    gate: { status: 'locked', label: 'Photos' },
    strings,
    secureStrings,
    onSubmit: async () => ({ ok: true }),
    onCancel: () => {},
  });
  stage.replaceChildren(unlockDialog);
  assert(unlockDialog.getAttribute('role') === 'dialog', 'PIN unlock dialog role');
  assert(Boolean(unlockDialog.querySelector('label[for="source-pin-unlock-input"]')), 'PIN unlock labeled');

  const manageDialog = buildSourcePinManageDialog({
    item: { key: 'src-1', label: 'Photos' },
    hasPin: false,
    sourcePin,
    strings,
    secureStrings,
    onDone: () => {},
    onCancel: () => {},
  });
  stage.replaceChildren(manageDialog);
  assert(manageDialog.getAttribute('role') === 'dialog', 'PIN manage dialog role');
  assert(Boolean(manageDialog.querySelector('label[for="source-pin-new"]')), 'new PIN labeled');

  stage.replaceChildren();
  fdsec.dispose();
  return '4 dialogs render with ARIA roles, labels, Escape close, and disabled persistent remember';
}

async function checkPackUnpackAndDownload() {
  const urls = new Map();
  let nextId = 1;
  let downloads = 0;
  const session = createFdSecSession({
    useWorker: false,
    createObjectUrl: (blob) => {
      const url = `blob:test/${nextId++}`;
      urls.set(url, blob);
      return url;
    },
    revokeObjectUrl: (url) => {
      urls.delete(url);
    },
    triggerDownload: ({ url, filename }) => {
      if (!url || !filename) return false;
      downloads += 1;
      return true;
    },
  });

  const payload = new TextEncoder().encode('browser-smoke-payload');
  const srcFile = new File([payload], 'clip.bin', { type: 'application/octet-stream' });

  const noObf = await session.packFile({ file: srcFile, password: '', confirmPassword: '' });
  assert(noObf.outcome === 'rejected', 'empty password requires explicit confirmation');

  const packed = await session.packFile({
    file: srcFile,
    password: 'smoke-password-1',
    confirmPassword: 'smoke-password-1',
  });
  assert(packed.outcome === FdSecOutcome.OK, `pack outcome: ${packed.outcome}`);
  assert(session.state.phase === 'ready', 'phase transitions to ready');
  assert(downloads === 0, 'no download happens before explicit requestDownload');
  // FDSEC-FORMAT: the container name drops the original extension and appends .fd-sec.
  assert(packed.prepared.filename === 'clip.fd-sec', 'packed default filename');

  const dl1 = session.requestDownload();
  assert(dl1.ok && session.state.phase === 'requested' && downloads === 1, 'explicit download sets requested');

  const blob = urls.get(packed.prepared.url);
  assert(Boolean(blob), 'prepared blob present for unpack check');
  const containerBytes = new Uint8Array(await blob.arrayBuffer());
  const containerFile = new File([containerBytes], 'clip.bin.fd-sec');

  const noRepack = await session.packFile({
    file: containerFile,
    password: 'x',
    confirmPassword: 'x',
  });
  assert(noRepack.outcome === 'rejected', 'repacking .fd-sec requires confirmation');

  const unpacked = await session.unpackFile({
    file: containerFile,
    password: 'smoke-password-1',
  });
  assert(unpacked.outcome === FdSecOutcome.OK, `unpack outcome: ${unpacked.outcome}`);
  assert(session.state.phase === 'ready', 'unpack ready before download');
  assert(unpacked.prepared.filename === 'clip.bin', 'restored filename');
  const restoredBytes = new Uint8Array(await urls.get(unpacked.prepared.url).arrayBuffer());
  assert(new TextDecoder().decode(restoredBytes) === 'browser-smoke-payload', 'restored payload exact');

  session.dispose();
  return 'pack/verify/download/unpack round-trip passed';
}

async function checkViewAndTabPassword() {
  const session = createFdSecSession({ useWorker: false });
  const packOne = await session.packFile({
    file: new File([new TextEncoder().encode('view-1')], 'photo.jpg'),
    password: 'view-secret',
    confirmPassword: 'view-secret',
  });
  assert(packOne.outcome === FdSecOutcome.OK, 'pack photo container');
  session.clearPrepared();

  const htmlPack = await session.packFile({
    file: new File([new TextEncoder().encode('<h1>x</h1>')], 'page.html'),
    password: 'view-secret',
    confirmPassword: 'view-secret',
  });
  assert(htmlPack.outcome === FdSecOutcome.OK, 'pack active html container');

  // Re-pack fresh bytes via packFile capturing URL cleanly
  const blobs = new Map();
  let seq = 1;
  const viewSession = createFdSecSession({
    useWorker: false,
    createObjectUrl: (blob) => {
      const u = `blob:v/${seq++}`;
      blobs.set(u, blob);
      return u;
    },
    revokeObjectUrl: (u) => blobs.delete(u),
  });
  const p1 = await viewSession.packFile({
    file: new File([new TextEncoder().encode('hello-jpg')], 'photo.jpg'),
    password: 'tab-pw',
    confirmPassword: 'tab-pw',
  });
  const c1 = new File([await blobs.get(p1.prepared.url).arrayBuffer()], 'photo.jpg.fd-sec');
  const p2 = await viewSession.packFile({
    file: new File([new TextEncoder().encode('<svg/>')], 'icon.svg'),
    password: 'tab-pw',
    confirmPassword: 'tab-pw',
  });
  const c2 = new File([await blobs.get(p2.prepared.url).arrayBuffer()], 'icon.svg.fd-sec');
  viewSession.clearPrepared();

  const opened = await viewSession.openForViewing({
    file: c1,
    password: 'tab-pw',
    optInTabPassword: true,
  });
  assert(opened.outcome === FdSecOutcome.OK && viewSession.hasTabPassword(), 'tab password saved on valid open');

  const blocked = await viewSession.openForViewing({
    file: c2,
    useSavedTabPassword: true,
  });
  assert(blocked.outcome === 'blocked-active-preview', 'active SVG preview blocked');

  viewSession.onPageShow(true);
  assert(!viewSession.hasTabPassword(), 'bfcache restore clears tab password');

  session.dispose();
  viewSession.dispose();
  return 'view opt-in reuse, active preview block, and bfcache clear verified';
}

async function checkSourcePin() {
  const backend = makeMemoryBackend();
  const store = createSourcePinStore({ backend });
  const pinSession = createSourcePinSession({ store });

  const s1 = await pinSession.setPin('folder-a', '0042', '0042');
  assert(s1.ok, 'set leading-zero PIN');
  pinSession.lockAll();
  assert((await pinSession.checkAccess('folder-a')).status === 'locked', 'locked after lockAll');

  const shortWrong = await pinSession.unlock('folder-a', '42');
  assert(!shortWrong.ok, 'leading zeroes preserved strictly');

  const okUnlock = await pinSession.unlock('folder-a', '0042');
  assert(okUnlock.ok && (await pinSession.checkAccess('folder-a')).status === 'unlocked', 'exact PIN unlocks');

  await pinSession.setPin('folder-b', '9999', '9999');
  assert((await pinSession.checkAccess('folder-a')).status === 'locked', 'unlocking folder-b does not leave folder-a unlocked');

  backend.map.delete('folder-a');
  const failClosed = await pinSession.checkAccess('folder-a', { markedProtected: true });
  assert(failClosed.status === 'verifier-unavailable', 'missing verifier fails closed');

  const rem = await pinSession.removePin('folder-b', '9999');
  assert(rem.ok && (await pinSession.checkAccess('folder-b')).status === 'unprotected', 'removePin restores unprotected');

  return 'leading-zero PIN, source isolation, fail-closed missing verifier, and removal verified';
}

(async () => {
  const lines = [];
  let passed = 0;
  const checks = [
    ['strings', checkStrings],
    ['dialogs-a11y', checkDialogsA11y],
    ['pack-unpack-download', checkPackUnpackAndDownload],
    ['view-tab-password', checkViewAndTabPassword],
    ['source-pin', checkSourcePin],
  ];
  try {
    assert(smokeClock === 'real' && checks.length === declaredChecks, 'smoke header invariants');
    for (const [name, fn] of checks) {
      lines.push(await runCheck(name, fn));
      passed += 1;
    }
    lines.push(`SMOKE: PASS (${passed} checks)`);
  } catch (error) {
    lines.push(`FAIL: ${error && error.message ? error.message : String(error)}`);
    lines.push(`SMOKE: FAIL (${passed}/${declaredChecks})`);
  }
  out.textContent = lines.join('\n');
})();
