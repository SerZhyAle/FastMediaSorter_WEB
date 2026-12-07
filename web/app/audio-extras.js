// Audio screen extras helpers (matrix row 158, F158):
// YouTube Music search hand-off URL builder and synced LRC line index lookup.

export function cleanTrackTitle(filename = '') {
  return String(filename || '')
    .replace(/\.[^.]+$/u, '')
    .replace(/^\d+[\s._-]+/u, '')
    .replace(/[_]+/gu, ' ')
    .trim();
}

export function buildYoutubeMusicUrl({ artist = '', title = '', filename = '' } = {}) {
  const resolvedTitle = String(title || '').trim() || cleanTrackTitle(filename);
  const query = [String(artist || '').trim(), resolvedTitle].filter(Boolean).join(' ');
  return `https://music.youtube.com/search?q=${encodeURIComponent(query)}`;
}

export function findActiveLyricIndex(lines = [], timeSeconds = 0) {
  if (!Array.isArray(lines) || lines.length === 0) return -1;
  let active = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].time <= timeSeconds + 0.1) active = i;
    else break;
  }
  return active;
}
