// Transfer progress tracker with byte throughput speed and ETA (matrix row 64, F064).

export function createTransferTracker({ totalFiles = 0, totalBytes = 0, now = Date.now } = {}) {
  const startedAt = now();
  let filesDone = 0;
  let bytesDone = 0;
  let currentFile = '';

  return {
    advanceFile(name = '') {
      currentFile = String(name || '');
      filesDone += 1;
    },
    setCurrentFile(name = '') {
      currentFile = String(name || '');
    },
    addBytes(delta) {
      if (Number.isFinite(delta) && delta > 0) bytesDone += delta;
    },
    snapshot() {
      const elapsedSec = Math.max(0.001, (now() - startedAt) / 1000);
      const bytesPerSec = bytesDone > 0 ? bytesDone / elapsedSec : 0;
      const remaining = Math.max(0, totalBytes - bytesDone);
      const etaSeconds = bytesPerSec > 0 && remaining > 0 ? Math.ceil(remaining / bytesPerSec) : 0;
      const percent = totalBytes > 0
        ? Math.min(100, Math.round((bytesDone / totalBytes) * 100))
        : totalFiles > 0
          ? Math.min(100, Math.round((filesDone / totalFiles) * 100))
          : 0;
      return {
        filesDone,
        totalFiles,
        bytesDone,
        totalBytes,
        bytesPerSec,
        etaSeconds,
        percent,
        currentFile,
      };
    },
  };
}

export function formatSpeed(bytesPerSec) {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 B/s';
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} B/s`;
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
}

export function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0s';
  const s = Math.ceil(seconds);
  if (s < 60) return `${s}s`;
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  if (mins < 60) return `${mins}m ${rem}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}
