import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const vaultService = 'FastMediaSorterWebAgent';
const vaultAccount = 'default';
const defaultLockWaitMs = 5000;
const defaultLockPollMs = 50;
const defaultStaleGraceMs = 2000;

function windowsVaultPath() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(base, vaultService, 'vault.dpapi');
}

function runPowerShell(script, inputText) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const binaries = ['pwsh', 'powershell'];
  let lastError = null;
  for (const exe of binaries) {
    try {
      return execFileSync(exe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
        input: inputText,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error('PowerShell is unavailable for DPAPI secret store access');
}

function dpapiProtect(plaintext) {
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Security',
    '$raw = [Console]::In.ReadToEnd()',
    '$bytes = [System.Text.Encoding]::UTF8.GetBytes($raw)',
    '$protected = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($protected))',
  ].join('\n');
  return runPowerShell(script, plaintext).trim();
}

function dpapiUnprotect(ciphertextBase64) {
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Security',
    '$raw = [Console]::In.ReadToEnd().Trim()',
    '$bytes = [Convert]::FromBase64String($raw)',
    '$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($plain))',
  ].join('\n');
  return runPowerShell(script, ciphertextBase64);
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tryRemoveStaleLock(lockPath, { staleGraceMs, isPidAlive, now }) {
  let raw;
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (error) {
    return error?.code === 'ENOENT';
  }

  let parsed = null;
  if (raw.trim()) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
  }

  if (parsed && Number.isInteger(parsed.pid) && parsed.pid > 0) {
    if (isPidAlive(parsed.pid)) return false;
    try {
      fs.unlinkSync(lockPath);
      return true;
    } catch (error) {
      return error?.code === 'ENOENT';
    }
  }

  let stat;
  try {
    stat = fs.statSync(lockPath);
  } catch (error) {
    return error?.code === 'ENOENT';
  }
  if (now() - stat.mtimeMs < staleGraceMs) return false;
  try {
    fs.unlinkSync(lockPath);
    return true;
  } catch (error) {
    return error?.code === 'ENOENT';
  }
}

// Resolves the per-vault lock path beside the OS vault file (or in a user state/runtime folder on
// platforms where credentials live in Keychain/Secret Service).
export function defaultVaultLockPath({ platform = process.platform, winPath = windowsVaultPath() } = {}) {
  if (platform === 'win32') return `${winPath}.lock`;
  if (platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', vaultService, 'vault.lock');
  }
  const base = process.env.XDG_RUNTIME_DIR || process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(base, vaultService, 'vault.lock');
}

// Cross-process exclusive lock file beside the vault so parallel agent-client processes share one
// stream turn by turn instead of kicking each other off the server.
export function createFileVaultLock(
  lockPath,
  {
    staleGraceMs = defaultStaleGraceMs,
    isPidAlive = defaultIsPidAlive,
    now = () => Date.now(),
  } = {},
) {
  return Object.freeze({
    path: lockPath,
    async acquire({ waitMs = defaultLockWaitMs, pollMs = defaultLockPollMs } = {}) {
      const deadline = now() + Math.max(0, waitMs);
      const interval = Math.max(1, pollMs);
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      let enoentRetries = 0;

      while (true) {
        const token = crypto.randomBytes(8).toString('hex');
        try {
          const fd = fs.openSync(lockPath, 'wx');
          try {
            const payload = JSON.stringify({ pid: process.pid, token, startedAt: now() });
            fs.writeSync(fd, Buffer.from(payload, 'utf8'));
          } catch (writeError) {
            try {
              fs.unlinkSync(lockPath);
            } catch {
              // Best-effort cleanup of a partial lock file before rethrowing.
            }
            throw writeError;
          } finally {
            fs.closeSync(fd);
          }
          let released = false;
          return () => {
            if (released) return;
            released = true;
            let matchesToken = true;
            try {
              const currentRaw = fs.readFileSync(lockPath, 'utf8');
              if (currentRaw.trim()) {
                const current = JSON.parse(currentRaw);
                if (current && current.token && current.token !== token) matchesToken = false;
              }
            } catch (error) {
              if (error?.code === 'ENOENT') return;
            }
            if (!matchesToken) return;
            try {
              fs.unlinkSync(lockPath);
            } catch {
              // Ignore ENOENT or transient handle contention if another process cleaned up.
            }
          };
        } catch (error) {
          if (error?.code === 'ENOENT') {
            enoentRetries += 1;
            if (enoentRetries > 3) throw error;
            fs.mkdirSync(path.dirname(lockPath), { recursive: true });
            continue;
          }
          if (error?.code !== 'EEXIST') throw error;
        }

        if (tryRemoveStaleLock(lockPath, { staleGraceMs, isPidAlive, now })) continue;
        const remaining = deadline - now();
        if (remaining <= 0) return null;
        await sleep(Math.min(interval, remaining));
      }
    },
  });
}

// In-memory exclusive vault lock for deterministic single-process tests without filesystem I/O.
export function createMemoryVaultLock() {
  let held = false;
  const waiters = [];

  function makeRelease() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = waiters.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve(makeRelease());
      } else {
        held = false;
      }
    };
  }

  return Object.freeze({
    path: null,
    async acquire({ waitMs = defaultLockWaitMs } = {}) {
      if (!held) {
        held = true;
        return makeRelease();
      }
      if (waitMs <= 0) return null;
      return new Promise((resolve) => {
        const entry = { resolve, timer: null };
        entry.timer = setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          resolve(null);
        }, waitMs);
        waiters.push(entry);
      });
    },
  });
}

// OS-native user secret store (DPAPI CurrentUser on Windows, Keychain on macOS, Secret Service on
// Linux). Never writes unencrypted credentials or keys to disk or the current working directory.
export function createOsVault({ platform = process.platform, winPath = windowsVaultPath(), lockPath } = {}) {
  const resolvedLockPath = lockPath || defaultVaultLockPath({ platform, winPath });
  const lock = createFileVaultLock(resolvedLockPath);
  return Object.freeze({
    lockPath: resolvedLockPath,
    lock,
    async load() {
      if (platform === 'win32') {
        if (!fs.existsSync(winPath)) return null;
        const cipher = fs.readFileSync(winPath, 'utf8').trim();
        if (!cipher) return null;
        return JSON.parse(dpapiUnprotect(cipher));
      }
      if (platform === 'darwin') {
        try {
          const hex = execFileSync('security', ['find-generic-password', '-s', vaultService, '-a', vaultAccount, '-w'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          }).trim();
          return hex ? JSON.parse(Buffer.from(hex, 'hex').toString('utf8')) : null;
        } catch {
          return null;
        }
      }
      try {
        const raw = execFileSync('secret-tool', ['lookup', 'application', vaultService, 'account', vaultAccount], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        return raw ? JSON.parse(raw) : null;
      } catch {
        return null;
      }
    },

    async save(record) {
      const json = JSON.stringify(record);
      if (platform === 'win32') {
        const cipher = dpapiProtect(json);
        fs.mkdirSync(path.dirname(winPath), { recursive: true });
        fs.writeFileSync(winPath, cipher, 'utf8');
        return;
      }
      if (platform === 'darwin') {
        const hex = Buffer.from(json, 'utf8').toString('hex');
        execFileSync('security', ['-i'], {
          input: `add-generic-password -U -s ${vaultService} -a ${vaultAccount} -w ${hex}\n`,
          stdio: ['pipe', 'ignore', 'pipe'],
        });
        return;
      }
      execFileSync('secret-tool', ['store', `--label=${vaultService}`, 'application', vaultService, 'account', vaultAccount], {
        input: json,
        stdio: ['pipe', 'ignore', 'pipe'],
      });
    },

    async clear() {
      if (platform === 'win32') {
        if (fs.existsSync(winPath)) fs.unlinkSync(winPath);
        return;
      }
      if (platform === 'darwin') {
        try {
          execFileSync('security', ['delete-generic-password', '-s', vaultService, '-a', vaultAccount], {
            stdio: ['ignore', 'ignore', 'pipe'],
          });
        } catch {
          // Not present in keychain.
        }
        return;
      }
      try {
        execFileSync('secret-tool', ['clear', 'application', vaultService, 'account', vaultAccount], {
          stdio: ['ignore', 'ignore', 'pipe'],
        });
      } catch {
        // Not present in secret store.
      }
    },
  });
}

// In-memory secret store for deterministic tests; writes nothing to disk.
export function createMemoryVault(initial = null, { lockPath = '' } = {}) {
  let stored = initial ? structuredClone(initial) : null;
  const lock = lockPath ? createFileVaultLock(lockPath) : createMemoryVaultLock();
  return Object.freeze({
    lockPath: lockPath || null,
    lock,
    async load() {
      return stored ? structuredClone(stored) : null;
    },
    async save(record) {
      stored = structuredClone(record);
    },
    async clear() {
      stored = null;
    },
  });
}

export async function importAgentPrivateKey(jwk) {
  return crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
}

export async function generateAgentKeyPair() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const privateKeyJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const privateKey = await importAgentPrivateKey(privateKeyJwk);
  return Object.freeze({ privateKey, publicKey, privateKeyJwk });
}
