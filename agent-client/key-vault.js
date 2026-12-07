import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const vaultService = 'FastMediaSorterWebAgent';
const vaultAccount = 'default';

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

// OS-native user secret store (DPAPI CurrentUser on Windows, Keychain on macOS, Secret Service on
// Linux). Never writes unencrypted credentials or keys to disk or the current working directory.
export function createOsVault({ platform = process.platform, winPath = windowsVaultPath() } = {}) {
  return Object.freeze({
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
export function createMemoryVault(initial = null) {
  let stored = initial ? structuredClone(initial) : null;
  return Object.freeze({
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
