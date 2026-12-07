import {
  createPinVerifier,
  createSourcePinStore,
  isValidPinFormat,
  verifyPinAgainstRecord,
} from '../data/source-pin-store.js';

// Local in-app source PIN gate (SOURCE-PIN 0.1, F115):
// - Unlocks live in memory per sourceKey for the active session only; reload and navigation lock again.
// - Never shares an unlock across distinct sources.
// - Preserves legacy unprotected sources, while failing closed whenever a protected source's
//   verifier is missing, malformed, or unreadable.
// - PINs and verifiers never enter logs, URLs, diagnostics, or general settings backups.

export function createSourcePinSession({
  store = createSourcePinStore(),
  onFlagChange = async () => {},
  onChange = () => {},
} = {}) {
  const unlockedKeys = new Set();

  return {
    isValidPinFormat,
    isUnlockedInMemory(sourceKey) {
      return unlockedKeys.has(String(sourceKey || ''));
    },
    async isProtected(sourceKey, { markedProtected = false } = {}) {
      const key = String(sourceKey || '');
      if (!key) return false;
      if (markedProtected) return true;
      const res = await store.getVerifier(key);
      return !res.ok || res.record !== null;
    },
    async checkAccess(sourceKey, { markedProtected = false } = {}) {
      const key = String(sourceKey || '');
      if (!key) return { status: 'unprotected' };
      const res = await store.getVerifier(key);
      if (!res.ok) return { status: 'verifier-unavailable', reason: res.reason };
      if (!res.record) {
        if (markedProtected) return { status: 'verifier-unavailable', reason: 'missing-verifier' };
        return { status: 'unprotected' };
      }
      if (unlockedKeys.has(key)) return { status: 'unlocked' };
      return { status: 'locked' };
    },
    async unlock(sourceKey, pin, { markedProtected = false } = {}) {
      const key = String(sourceKey || '');
      if (!key) return { ok: false, reason: 'missing-key' };
      const res = await store.getVerifier(key);
      if (!res.ok || !res.record) {
        return { ok: false, reason: 'verifier-unavailable' };
      }
      if (!isValidPinFormat(pin)) {
        return { ok: false, reason: 'wrong-pin' };
      }
      const matched = await verifyPinAgainstRecord(pin, res.record);
      if (!matched) {
        return { ok: false, reason: 'wrong-pin' };
      }
      // SOURCE-PIN §2.2: never share an unlock across sources or across a newly opened source session.
      unlockedKeys.clear();
      unlockedKeys.add(key);
      onChange('pin');
      return { ok: true };
    },
    lockSource(sourceKey) {
      const key = String(sourceKey || '');
      if (unlockedKeys.delete(key)) onChange('pin');
    },
    lockAll() {
      if (unlockedKeys.size > 0) {
        unlockedKeys.clear();
        onChange('pin');
      }
    },
    async setPin(sourceKey, newPin, confirmPin = newPin) {
      const key = String(sourceKey || '');
      if (!key) return { ok: false, reason: 'missing-key' };
      const existing = await store.getVerifier(key);
      if (existing.ok && existing.record) {
        return { ok: false, reason: 'already-protected' };
      }
      if (!existing.ok) return { ok: false, reason: 'verifier-unavailable' };
      if (!isValidPinFormat(newPin)) return { ok: false, reason: 'invalid-format' };
      if (newPin !== confirmPin) return { ok: false, reason: 'mismatch' };
      const record = await createPinVerifier(key, newPin);
      await store.saveVerifier(record);
      await onFlagChange(key, true);
      unlockedKeys.clear();
      unlockedKeys.add(key);
      onChange('pin');
      return { ok: true };
    },
    async changePin(sourceKey, currentPin, newPin, confirmPin = newPin) {
      const key = String(sourceKey || '');
      if (!key) return { ok: false, reason: 'missing-key' };
      const existing = await store.getVerifier(key);
      if (!existing.ok || !existing.record) {
        return { ok: false, reason: 'verifier-unavailable' };
      }
      if (!isValidPinFormat(currentPin) || !(await verifyPinAgainstRecord(currentPin, existing.record))) {
        return { ok: false, reason: 'wrong-pin' };
      }
      if (!isValidPinFormat(newPin)) return { ok: false, reason: 'invalid-format' };
      if (newPin !== confirmPin) return { ok: false, reason: 'mismatch' };
      const record = await createPinVerifier(key, newPin);
      await store.saveVerifier(record);
      await onFlagChange(key, true);
      unlockedKeys.clear();
      unlockedKeys.add(key);
      onChange('pin');
      return { ok: true };
    },
    async removePin(sourceKey, currentPin) {
      const key = String(sourceKey || '');
      if (!key) return { ok: false, reason: 'missing-key' };
      const existing = await store.getVerifier(key);
      if (!existing.ok || !existing.record) {
        return { ok: false, reason: 'verifier-unavailable' };
      }
      if (!isValidPinFormat(currentPin) || !(await verifyPinAgainstRecord(currentPin, existing.record))) {
        return { ok: false, reason: 'wrong-pin' };
      }
      await store.deleteVerifier(key);
      await onFlagChange(key, false);
      unlockedKeys.delete(key);
      onChange('pin');
      return { ok: true };
    },
  };
}
