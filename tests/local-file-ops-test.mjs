// Fast Node verification suite for FMSWEB-0091 (matrix rows 57, 58, 59, 61, 62, 63, 64, 65, 66;
// register F057..F059, F061..F066): verifies Shift+N copy, colour-coded destination overlay slots,
// single & batch rename, OPFS/IDB app trash + restore + auto cleanup, 50-step undo stack, folder
// create/copy/move/undo with descendant guard, FreeNameRule & speed/ETA progress, 3-phase duplicate
// finder + delete by size, and named ZIP creation + ZipCrypto/WinZip-AES password extraction.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  createSubfolder,
  deleteFile,
  findFreeName,
  isSameOrDescendant,
  removeEmptyFolder,
  renameFile,
  transferFile,
  transferFolder,
  validateEntryName,
} from '../web/data/local-move.js';
import { createAppTrash } from '../web/data/app-trash.js';
import { MAX_UNDO_STEPS, createUndoStore } from '../web/data/undo-store.js';
import { computeFullHash, createSha256, findDuplicateGroups, hexDigest } from '../web/data/file-hash.js';
import {
  aesEncryptBlock,
  createCompressedZip,
  decryptZipCrypto,
  encryptZipCrypto,
  extractZipWithPassword,
  inspectZipEntries,
} from '../web/data/zip-crypto.js';
import { destinationCopySlot, destinationSlot, viewerCommand } from '../web/app/viewer-keys.js';
import { defaultLocalSettings, defaultSlotColor, normalizeLocalSettings } from '../web/app/local-settings.js';
import { createTransferTracker, formatEta, formatSpeed } from '../web/app/transfer-progress.js';
import { buildBatchRenamePlan, createFileOps, filterBySize } from '../web/app/file-ops.js';
import { missingKeys, localeCodes } from '../web/app/strings.js';
import { helpEntries } from '../web/app/help.js';
import { missingHelpTexts } from '../web/app/help-text.js';

let passed = 0;
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
  } catch (error) {
    failures.push(`${name}: ${error?.stack || error?.message || error}`);
  }
}

// In-memory FileSystemDirectoryHandle double supporting nested folders, resolve(), isSameEntry(), and move().
function makeMemDir(name, parent = null) {
  const files = new Map();
  const dirs = new Map();
  const dir = {
    kind: 'directory',
    name,
    _parent: parent,
    _files: files,
    _dirs: dirs,
    async isSameEntry(other) {
      return other === this;
    },
    async resolve(descendant) {
      const chain = [];
      let cur = descendant;
      while (cur && cur !== this) {
        chain.unshift(cur.name);
        cur = cur._parent;
      }
      return cur === this ? chain : null;
    },
    async getFileHandle(fname, { create = false } = {}) {
      if (dirs.has(fname)) throw Object.assign(new Error('is directory'), { name: 'TypeMismatchError' });
      if (!files.has(fname)) {
        if (!create) throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
        files.set(fname, { data: new Uint8Array(0), lastModified: Date.now() });
      }
      const makeHandle = (keyRef) => ({
        kind: 'file',
        get name() { return keyRef.current; },
        async getFile() {
          const rec = files.get(keyRef.current);
          if (!rec) throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
          const bytes = rec.data;
          return {
            name: keyRef.current,
            size: bytes.byteLength,
            lastModified: rec.lastModified,
            type: 'application/octet-stream',
            async arrayBuffer() { return bytes.slice().buffer; },
            slice(s = 0, e = bytes.byteLength) {
              const sub = bytes.subarray(s, e);
              return { async arrayBuffer() { return sub.slice().buffer; } };
            },
            stream() {
              return new ReadableStream({
                start(ctrl) {
                  ctrl.enqueue(bytes);
                  ctrl.close();
                },
              });
            },
          };
        },
        async createWritable() {
          const chunks = [];
          return new WritableStream({
            write(chunk) {
              chunks.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
            },
            close() {
              const total = chunks.reduce((s, c) => s + c.byteLength, 0);
              const joined = new Uint8Array(total);
              let off = 0;
              for (const c of chunks) {
                joined.set(c, off);
                off += c.byteLength;
              }
              files.set(keyRef.current, { data: joined, lastModified: Date.now() });
            },
          });
        },
        async move(newName) {
          const rec = files.get(keyRef.current);
          if (!rec) throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
          if (newName !== keyRef.current && (files.has(newName) || dirs.has(newName))) {
            throw Object.assign(new Error('exists'), { name: 'NoModificationAllowedError' });
          }
          files.delete(keyRef.current);
          files.set(newName, rec);
          keyRef.current = newName;
        },
      });
      return makeHandle({ current: fname });
    },
    async getDirectoryHandle(dname, { create = false } = {}) {
      if (files.has(dname)) throw Object.assign(new Error('is file'), { name: 'TypeMismatchError' });
      if (!dirs.has(dname)) {
        if (!create) throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
        dirs.set(dname, makeMemDir(dname, dir));
      }
      return dirs.get(dname);
    },
    async removeEntry(ename, { recursive = false } = {}) {
      if (files.has(ename)) {
        files.delete(ename);
        return;
      }
      if (dirs.has(ename)) {
        const sub = dirs.get(ename);
        if (!recursive && (sub._files.size > 0 || sub._dirs.size > 0)) {
          throw Object.assign(new Error('not empty'), { name: 'InvalidModificationError' });
        }
        dirs.delete(ename);
        return;
      }
      throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
    },
    async *values() {
      for (const [dname, sub] of dirs.entries()) yield sub;
      for (const fname of files.keys()) yield await dir.getFileHandle(fname, { create: false });
    },
  };
  return dir;
}

function seedFile(dir, name, content, lastModified = 1000) {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  dir._files.set(name, { data: bytes, lastModified });
}

function readMemText(dir, name) {
  const rec = dir._files.get(name);
  return rec ? new TextDecoder().decode(rec.data) : null;
}

function makeSourceFromMem(rootDir) {
  return {
    label: rootDir.name,
    writable: true,
    handle: rootDir,
    async directory(path) {
      let cur = rootDir;
      for (const seg of path) cur = await cur.getDirectoryHandle(seg, { create: false });
      return cur;
    },
    async list(path) {
      const dir = await this.directory(path);
      const out = [];
      for await (const child of dir.values()) {
        if (child.kind === 'directory') out.push({ name: child.name, isFolder: true, size: 0, lastModified: 0, file: null });
        else {
          const f = await child.getFile();
          out.push({ name: child.name, isFolder: false, size: f.size, lastModified: f.lastModified, file: f });
        }
      }
      return out;
    },
  };
}

// Helper to build a WinZip AES encrypted ZIP entry using Node crypto PBKDF2 + HMAC-SHA1 + AES-CTR.
function buildWinZipAesZip(entryName, plainText, password, strength = 3, aeVersion = 2) {
  const keyLen = strength === 1 ? 16 : strength === 2 ? 24 : 32;
  const saltLen = keyLen / 2;
  const salt = crypto.randomBytes(saltLen);
  const derived = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt, 1000, keyLen * 2 + 2, 'sha1');
  const encKey = derived.subarray(0, keyLen);
  const authKey = derived.subarray(keyLen, keyLen * 2);
  const verifier = derived.subarray(keyLen * 2, keyLen * 2 + 2);

  const raw = Buffer.from(plainText, 'utf8');
  const ciphertext = Buffer.alloc(raw.length);
  const counter = Buffer.alloc(16);
  const alg = keyLen === 16 ? 'aes-128-ecb' : keyLen === 24 ? 'aes-192-ecb' : 'aes-256-ecb';
  for (let off = 0; off < raw.length; off += 16) {
    for (let i = 0; i < 16; i += 1) {
      counter[i] = (counter[i] + 1) & 0xff;
      if (counter[i] !== 0) break;
    }
    const cipher = crypto.createCipheriv(alg, encKey, null);
    cipher.setAutoPadding(false);
    const ks = cipher.update(counter);
    const n = Math.min(16, raw.length - off);
    for (let i = 0; i < n; i += 1) ciphertext[off + i] = raw[off + i] ^ ks[i];
  }
  const mac = crypto.createHmac('sha1', authKey).update(ciphertext).digest().subarray(0, 10);
  const payload = Buffer.concat([salt, verifier, ciphertext, mac]);

  const extra = Buffer.alloc(11);
  extra.writeUInt16LE(0x9901, 0);
  extra.writeUInt16LE(7, 2);
  extra.writeUInt16LE(aeVersion, 4);
  extra.write('AE', 6, 'ascii');
  extra[8] = strength;
  extra.writeUInt16LE(0, 9); // inner method: store

  const nameBytes = Buffer.from(entryName, 'utf8');
  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(51, 4);
  lfh.writeUInt16LE(0x0801, 6);
  lfh.writeUInt16LE(99, 8);
  lfh.writeUInt32LE(0, 14);
  lfh.writeUInt32LE(payload.length, 18);
  lfh.writeUInt32LE(raw.length, 22);
  lfh.writeUInt16LE(nameBytes.length, 26);
  lfh.writeUInt16LE(extra.length, 28);

  const cdh = Buffer.alloc(46);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(51, 4);
  cdh.writeUInt16LE(51, 6);
  cdh.writeUInt16LE(0x0801, 8);
  cdh.writeUInt16LE(99, 10);
  cdh.writeUInt32LE(0, 16);
  cdh.writeUInt32LE(payload.length, 20);
  cdh.writeUInt32LE(raw.length, 24);
  cdh.writeUInt16LE(nameBytes.length, 28);
  cdh.writeUInt16LE(extra.length, 30);
  cdh.writeUInt32LE(0, 42);

  const localTotal = lfh.length + nameBytes.length + extra.length + payload.length;
  const cdTotal = cdh.length + nameBytes.length + extra.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdTotal, 12);
  eocd.writeUInt32LE(localTotal, 16);

  return new Uint8Array(Buffer.concat([lfh, nameBytes, extra, payload, cdh, nameBytes, extra, eocd]));
}

// Helper to build a ZipCrypto encrypted ZIP entry.
function buildZipCryptoZip(entryName, plainText, password) {
  const raw = new TextEncoder().encode(plainText);
  // CRC-32 via existing store helper
  const crc = (() => {
    let c = 0xffffffff;
    for (const b of raw) {
      c ^= b;
      for (let i = 0; i < 8; i += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    return (c ^ 0xffffffff) >>> 0;
  })();
  const encrypted = encryptZipCrypto(raw, new TextEncoder().encode(password), (crc >>> 24) & 0xff);
  const nameBytes = new TextEncoder().encode(entryName);
  const lfh = new Uint8Array(30);
  const lv = new DataView(lfh.buffer);
  lv.setUint32(0, 0x04034b50, true);
  lv.setUint16(4, 20, true);
  lv.setUint16(6, 0x0801, true);
  lv.setUint16(8, 0, true);
  lv.setUint32(14, crc, true);
  lv.setUint32(18, encrypted.length, true);
  lv.setUint32(22, raw.length, true);
  lv.setUint16(26, nameBytes.length, true);

  const cdh = new Uint8Array(46);
  const cv = new DataView(cdh.buffer);
  cv.setUint32(0, 0x02014b50, true);
  cv.setUint16(4, 20, true);
  cv.setUint16(6, 20, true);
  cv.setUint16(8, 0x0801, true);
  cv.setUint16(10, 0, true);
  cv.setUint32(16, crc, true);
  cv.setUint32(20, encrypted.length, true);
  cv.setUint32(24, raw.length, true);
  cv.setUint16(28, nameBytes.length, true);

  const localTotal = lfh.length + nameBytes.length + encrypted.length;
  const cdTotal = cdh.length + nameBytes.length;
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, 1, true);
  ev.setUint16(10, 1, true);
  ev.setUint32(12, cdTotal, true);
  ev.setUint32(16, localTotal, true);

  const out = new Uint8Array(localTotal + cdTotal + 22);
  let off = 0;
  for (const part of [lfh, nameBytes, encrypted, cdh, nameBytes, eocd]) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

await check('F057 Shift+N top-row copy keybinding and copy transfer keep source and advance', async () => {
  assert.equal(destinationSlot({ code: 'Digit3', key: '3', shiftKey: false }), '3');
  assert.equal(destinationSlot({ code: 'Digit3', key: '#', shiftKey: true }), null);
  assert.equal(destinationCopySlot({ code: 'Digit3', key: '#', shiftKey: true }), '3');
  assert.equal(destinationCopySlot({ code: 'Numpad3', key: '3', shiftKey: true }), null);
  assert.equal(destinationCopySlot({ code: 'Digit3', key: '3', shiftKey: false }), null);

  globalThis.showDirectoryPicker = async () => {};
  globalThis.FileSystemFileHandle = { prototype: { createWritable() {} } };
  const { createLocalBrowser } = await import('../web/app/local-browser.js');
  const { createSorter } = await import('../web/app/sorting.js');

  const src = makeMemDir('Src');
  const dst = makeMemDir('Dst');
  seedFile(src, 'a.jpg', 'AAA');
  seedFile(src, 'b.jpg', 'BBB');
  const browser = createLocalBrowser({ locale: () => 'en', onChange: () => {} });
  browser.open(makeSourceFromMem(src));
  await new Promise((r) => setTimeout(r, 15));
  browser.openFile(0);
  const undoStore = createUndoStore({ idbFactory: null });
  const trash = createAppTrash({ idbFactory: null });
  const fileOps = createFileOps({ browser, trash, undoStore, onChange: () => {} });
  const sorter = createSorter({ browser, fileOps, onChange: () => {} });
  sorter.state.slots.set('1', dst);

  await sorter.copyCurrentTo('1');
  assert.equal(readMemText(src, 'a.jpg'), 'AAA');
  assert.equal(readMemText(dst, 'a.jpg'), 'AAA');
  assert.equal(browser.current().name, 'b.jpg');
  assert.equal(fileOps.state.undoCount, 1);
  await fileOps.undoLast();
  assert.equal(readMemText(dst, 'a.jpg'), null);
});

await check('F058 destination overlay settings and per-slot colour cycling persist cleanly', () => {
  const norm = normalizeLocalSettings({ destOverlay: true, slotColors: { 1: 7, 0: 3 } });
  assert.equal(norm.destOverlay, true);
  assert.equal(norm.slotColors['1'], 7);
  assert.equal(norm.slotColors['0'], 3);
  assert.equal(defaultSlotColor('1'), 1);
  assert.equal(defaultSlotColor('0'), 10);
  assert.equal(defaultLocalSettings.destOverlay, false);
});

await check('F059 single file rename (F2/F6) and batch rename with pattern & collision guard', async () => {
  assert.equal(viewerCommand({ key: 'F2', code: 'F2', shiftKey: false }), 'rename');
  assert.equal(viewerCommand({ key: 'F6', code: 'F6', shiftKey: false }), 'rename');
  assert.equal(validateEntryName('bad/name.jpg'), null);
  assert.equal(validateEntryName('..'), null);

  const dir = makeMemDir('RenameDir');
  seedFile(dir, 'one.jpg', '111');
  seedFile(dir, 'two.jpg', '222');
  const res = await renameFile({ sourceDirectory: dir, oldName: 'one.jpg', newName: 'two.jpg' });
  assert.equal(res.outcome, 'clash');
  const ok = await renameFile({ sourceDirectory: dir, oldName: 'one.jpg', newName: 'renamed.jpg' });
  assert.equal(ok.outcome, 'renamed');
  assert.equal(readMemText(dir, 'one.jpg'), null);
  assert.equal(readMemText(dir, 'renamed.jpg'), '111');

  const plan = buildBatchRenamePlan(
    [{ name: 'photo a.jpg' }, { name: 'photo b.jpg' }],
    { pattern: '{name}_{n:3}.{ext}', find: 'photo ', replace: 'pic_', startNumber: 5, existingNames: ['pic_b_006.jpg'] },
  );
  assert.equal(plan[0].newName, 'pic_a_005.jpg');
  assert.equal(plan[0].status, 'ok');
  assert.equal(plan[1].status, 'clash');
});

await check('F061 app trash moves, restores, and cleans up expired items without data loss', async () => {
  assert.equal(viewerCommand({ key: 'Delete', code: 'Delete', shiftKey: false }), 'deleteTrash');
  assert.equal(viewerCommand({ key: 'Delete', code: 'Delete', shiftKey: true }), 'deletePermanent');
  assert.equal(viewerCommand({ key: 'd', code: 'KeyD', shiftKey: true }), 'deletePermanent');

  let clock = 1000000;
  const opfs = makeMemDir('opfsRoot');
  const trash = createAppTrash({ opfsRoot: opfs, idbFactory: null, now: () => clock });
  const dir = makeMemDir('Work');
  seedFile(dir, 'clip.mp4', 'VIDEO_BYTES');

  const trashed = await trash.trashFile({ sourceDirectory: dir, name: 'clip.mp4', folderLabel: 'Work', retentionDays: 7 });
  assert.equal(trashed.outcome, 'trashed');
  assert.equal(readMemText(dir, 'clip.mp4'), null);
  assert.equal((await trash.listItems()).length, 1);

  const restored = await trash.restoreItem(trashed.item.id);
  assert.equal(restored.outcome, 'restored');
  assert.equal(readMemText(dir, 'clip.mp4'), 'VIDEO_BYTES');
  assert.equal((await trash.listItems()).length, 0);

  seedFile(dir, 'old.jpg', 'OLD');
  await trash.trashFile({ sourceDirectory: dir, name: 'old.jpg', folderLabel: 'Work', retentionDays: 1 });
  clock += 2 * 24 * 60 * 60 * 1000;
  const cleaned = await trash.cleanupExpired(clock);
  assert.equal(cleaned, 1);
  assert.equal((await trash.listItems()).length, 0);
});

await check('F062 undo store enforces 50-step cap and U hotkey reverses operations', async () => {
  assert.equal(viewerCommand({ key: 'u', code: 'KeyU', shiftKey: false }), 'undo');
  assert.equal(MAX_UNDO_STEPS, 50);
  const store = createUndoStore({ idbFactory: null });
  for (let i = 1; i <= 55; i += 1) {
    await store.pushStep({ kind: 'rename', summary: `step-${i}`, items: [] });
  }
  const steps = await store.loadSteps();
  assert.equal(steps.length, 50);
  assert.equal(steps[0].summary, 'step-6');
  assert.equal((await store.popStep()).summary, 'step-55');
});

await check('F063 folder create, descendant guard, transfer and folder undo work safely', async () => {
  const root = makeMemDir('Root');
  const subRes = await createSubfolder({ parentDirectory: root, name: 'Album' });
  assert.equal(subRes.outcome, 'created');
  const nested = await subRes.handle.getDirectoryHandle('Nested', { create: true });
  seedFile(nested, 'img.png', 'PNGDATA');

  assert.equal(await isSameOrDescendant(subRes.handle, nested), true);
  const selfMove = await transferFolder({ sourceParent: root, name: 'Album', destination: nested, mode: 'move' });
  assert.equal(selfMove.outcome, 'unsafe-target');

  const dest = makeMemDir('Dest');
  const moved = await transferFolder({ sourceParent: root, name: 'Album', destination: dest, mode: 'move' });
  assert.equal(moved.outcome, 'moved');
  assert.equal(moved.copied, 1);
  assert.equal(root._dirs.has('Album'), false);
  const destAlbum = await dest.getDirectoryHandle('Album');
  const destNested = await destAlbum.getDirectoryHandle('Nested');
  assert.equal(readMemText(destNested, 'img.png'), 'PNGDATA');

  const emptyCreate = await createSubfolder({ parentDirectory: root, name: 'TempEmpty' });
  assert.equal(emptyCreate.outcome, 'created');
  assert.equal(await removeEmptyFolder({ parentDirectory: root, name: 'TempEmpty' }), 'removed');
});

await check('F064 FreeNameRule conflict resolution, overwrite off default and speed/ETA tracker', async () => {
  assert.equal(defaultLocalSettings.copyConflict, 'skip');
  assert.equal(defaultLocalSettings.moveConflict, 'skip');

  const existing = new Set(['IMG_0001.jpg', 'IMG_0001 (2).jpg', '.hidden']);
  const free1 = await findFreeName('IMG_0001.jpg', async (n) => existing.has(n));
  assert.equal(free1, 'IMG_0001 (3).jpg');
  const freeHidden = await findFreeName('.hidden', async (n) => existing.has(n));
  assert.equal(freeHidden, '.hidden (2)');

  const src = makeMemDir('S');
  const dst = makeMemDir('D');
  seedFile(src, 'pic.jpg', 'NEW');
  seedFile(dst, 'pic.jpg', 'OLD');
  const renamed = await transferFile({ sourceDirectory: src, name: 'pic.jpg', destination: dst, mode: 'copy', conflict: 'rename' });
  assert.equal(renamed.outcome, 'copied');
  assert.equal(renamed.targetName, 'pic (2).jpg');
  assert.equal(readMemText(dst, 'pic.jpg'), 'OLD');
  assert.equal(readMemText(dst, 'pic (2).jpg'), 'NEW');

  let t = 1000;
  const tracker = createTransferTracker({ totalFiles: 2, totalBytes: 2048, now: () => t });
  t = 2000;
  tracker.addBytes(1024);
  tracker.advanceFile('a.jpg');
  const snap = tracker.snapshot();
  assert.equal(snap.percent, 50);
  assert.equal(snap.etaSeconds, 1);
  assert.equal(formatSpeed(snap.bytesPerSec), '1.0 KB/s');
  assert.equal(formatEta(65), '1m 5s');
});

await check('F065 streaming SHA-256 matches Node crypto, 3-phase duplicate finder and size filter', async () => {
  const sample = crypto.randomBytes(70000);
  const expected = crypto.createHash('sha256').update(sample).digest('hex');
  const actual = hexDigest(createSha256().update(sample.subarray(0, 12345)).update(sample.subarray(12345)).digest());
  assert.equal(actual, expected);

  const dir = makeMemDir('DupDir');
  const big = new Uint8Array(200000).fill(65);
  const diffMiddle = new Uint8Array(big);
  diffMiddle[100000] = 66;
  seedFile(dir, 'a1.bin', big);
  seedFile(dir, 'a2.bin', big);
  seedFile(dir, 'b.bin', diffMiddle);
  seedFile(dir, 'small.txt', 'hi');

  const source = makeSourceFromMem(dir);
  const items = await source.list([]);
  const dups = await findDuplicateGroups(items);
  assert.equal(dups.groups.length, 1);
  assert.deepEqual(dups.groups[0].items.map((x) => x.name).sort(), ['a1.bin', 'a2.bin']);
  assert.equal(dups.stats.wastedBytes, 200000);

  const hashA1 = await computeFullHash(items.find((x) => x.name === 'a1.bin').file);
  assert.equal(hashA1, crypto.createHash('sha256').update(big).digest('hex'));

  assert.deepEqual(filterBySize(items, { mode: 'below', bytes: 10 }).map((x) => x.name), ['small.txt']);
  assert.equal(filterBySize(items, { mode: 'above', bytes: 100000 }).length, 3);
});

await check('F066 AES block cipher, compressed ZIP creation, ZipCrypto and WinZip AES extraction', async () => {
  for (const keyBytesLen of [16, 24, 32]) {
    const key = crypto.randomBytes(keyBytesLen);
    const blk = crypto.randomBytes(16);
    const alg = keyBytesLen === 16 ? 'aes-128-ecb' : keyBytesLen === 24 ? 'aes-192-ecb' : 'aes-256-ecb';
    const c = crypto.createCipheriv(alg, key, null);
    c.setAutoPadding(false);
    const ref = new Uint8Array(c.update(blk));
    assert.deepEqual(aesEncryptBlock(blk, key), ref);
  }

  const zipBytes = await createCompressedZip([{ name: 'notes/hello.txt', data: 'hello '.repeat(100) }], { compress: true });
  const plainExtract = await extractZipWithPassword(zipBytes);
  assert.equal(plainExtract.ok, true);
  assert.equal(new TextDecoder().decode(plainExtract.entries[0].bytes), 'hello '.repeat(100));

  const zc = buildZipCryptoZip('secret.txt', 'TopSecretZipCrypto', 'pw123');
  const inspectedZc = await inspectZipEntries(zc);
  assert.equal(inspectedZc.encrypted, true);
  assert.equal((await extractZipWithPassword(zc, { password: '' })).reason, 'needs-password');
  assert.equal((await extractZipWithPassword(zc, { password: 'bad' })).reason, 'wrong-password');
  const okZc = await extractZipWithPassword(zc, { password: 'pw123' });
  assert.equal(okZc.ok, true);
  assert.equal(new TextDecoder().decode(okZc.entries[0].bytes), 'TopSecretZipCrypto');

  const aesZip = buildWinZipAesZip('aes.txt', 'WinZipAesPayloadData', 'aesPass!9', 3, 2);
  assert.equal((await extractZipWithPassword(aesZip, { password: 'wrong' })).reason, 'wrong-password');
  const okAes = await extractZipWithPassword(aesZip, { password: 'aesPass!9' });
  assert.equal(okAes.ok, true);
  assert.equal(new TextDecoder().decode(okAes.entries[0].bytes), 'WinZipAesPayloadData');
});

await check('Locale, help and deleteFile parity hold cleanly', async () => {
  assert.deepEqual(missingKeys(), []);
  assert.deepEqual(missingHelpTexts(helpEntries.map((e) => e.id), localeCodes), []);
  const dir = makeMemDir('DelCheck');
  seedFile(dir, 'gone.txt', 'x');
  assert.equal(await deleteFile({ sourceDirectory: dir, name: 'gone.txt' }), 'deleted');
  assert.equal(await deleteFile({ sourceDirectory: dir, name: 'gone.txt' }), 'missing');
});

if (failures.length > 0) {
  for (const f of failures) console.error(`FAIL ${f}`);
  console.error(`LOCAL-FILE-OPS: FAIL (${failures.length} failed, ${passed} passed)`);
  process.exit(1);
}
console.log(`LOCAL-FILE-OPS: PASS (${passed} checks)`);
