import { setRecentFolderPinProtected } from '../data/local-history.js';
import { createFdSecSession } from './fdsec-session.js';
import { createSourcePinSession } from './source-pin.js';

// Coordinates local secure-container (.fd-sec) operations and local source PIN gates
// across route changes, pagehide, and bfcache restore.

export function createLocalSecurity({ onChange = () => {}, onPinUpdated = () => {} } = {}) {
  const fdsec = createFdSecSession({
    onChange: (part) => onChange(part),
  });
  const sourcePin = createSourcePinSession({
    onFlagChange: async (sourceKey, isProtected) => {
      await setRecentFolderPinProtected(sourceKey, isProtected);
      await onPinUpdated();
    },
    onChange: (part) => onChange(part),
  });

  return {
    fdsec,
    sourcePin,
    onRouteLeave(browser = null) {
      fdsec.onRouteLeave();
      sourcePin.lockAll();
      if (browser?.state.source?.isDecryptedFdSec) browser.closeDecryptedContainer();
      if (browser?.state.pinGate) browser.cancelPinGate();
    },
    onPageHide(browser = null) {
      fdsec.onPageHide();
      sourcePin.lockAll();
      if (browser?.state.source?.isDecryptedFdSec) browser.closeDecryptedContainer();
      if (browser?.state.pinGate) browser.cancelPinGate();
    },
    onPageShow(persisted = false) {
      fdsec.onPageShow(persisted);
      if (persisted) sourcePin.lockAll();
    },
    dispose() {
      fdsec.dispose();
      sourcePin.lockAll();
    },
  };
}
