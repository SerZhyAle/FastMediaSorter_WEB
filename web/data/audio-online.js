// Opt-in keyless online audio metadata lookup (matrix row 158, F158):
// iTunes Search, Deezer (CORS-safe fallback), and Cover Art Archive in FMS_A AF:208 priority order,
// plus LRCLIB lyrics lookup (AF:205). Never issues any request unless allowOnline === true.

import { log } from './log.js';

export function buildCoverQuery({ artist = '', title = '', album = '', filename = '' } = {}) {
  const cleanTitle = String(title || filename || '').replace(/\.[^.]+$/u, '').replace(/[_]+/gu, ' ').trim();
  return [artist, album || cleanTitle].filter(Boolean).join(' ').trim();
}

async function fetchJson(url, fetchImpl, timeoutMs = 8000) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(url, controller ? { signal: controller.signal } : {});
    if (!res.ok) return null;
    return await res.json();
  } catch (error) {
    log.info(`online audio lookup skipped (${error && error.name})`);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function searchCoverArt(meta = {}, { fetchImpl = globalThis.fetch, allowOnline = false } = {}) {
  if (!allowOnline) return { ok: false, reason: 'opt-in-required', tried: [] };
  if (typeof fetchImpl !== 'function') return { ok: false, reason: 'fetch-unavailable', tried: [] };
  const query = buildCoverQuery(meta);
  if (!query) return { ok: false, reason: 'empty-query', tried: [] };
  const tried = [];

  // 1. iTunes Search API (keyless, CORS-enabled)
  tried.push('itunes');
  const itunesUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&entity=album&limit=1`;
  const itunes = await fetchJson(itunesUrl, fetchImpl);
  const itunesHit = itunes?.results?.[0]?.artworkUrl100;
  if (itunesHit) {
    return {
      ok: true,
      source: 'iTunes',
      url: String(itunesHit).replace(/100x100bb/u, '600x600bb'),
      tried,
    };
  }

  // 2. Deezer Search API (attempted; browsers without CORS header fall through cleanly)
  tried.push('deezer');
  const deezerUrl = `https://api.deezer.com/search/album?q=${encodeURIComponent(query)}&limit=1`;
  const deezer = await fetchJson(deezerUrl, fetchImpl);
  const deezerHit = deezer?.data?.[0]?.cover_xl || deezer?.data?.[0]?.cover_big || deezer?.data?.[0]?.cover_medium;
  if (deezerHit) {
    return { ok: true, source: 'Deezer', url: String(deezerHit), tried };
  }

  // 3. Cover Art Archive via MusicBrainz release lookup (keyless, CORS-enabled)
  tried.push('coverartarchive');
  const mbUrl = `https://musicbrainz.org/ws/2/release/?query=${encodeURIComponent(query)}&fmt=json&limit=1`;
  const mb = await fetchJson(mbUrl, fetchImpl);
  const releaseId = mb?.releases?.[0]?.id;
  if (releaseId) {
    return {
      ok: true,
      source: 'Cover Art Archive',
      url: `https://coverartarchive.org/release/${encodeURIComponent(releaseId)}/front-500`,
      tried,
    };
  }

  return { ok: false, reason: 'not-found', tried };
}

export async function searchLyrics(meta = {}, { fetchImpl = globalThis.fetch, allowOnline = false } = {}) {
  if (!allowOnline) return { ok: false, reason: 'opt-in-required' };
  if (typeof fetchImpl !== 'function') return { ok: false, reason: 'fetch-unavailable' };
  const cleanTitle = String(meta.title || meta.filename || '').replace(/\.[^.]+$/u, '').replace(/[_]+/gu, ' ').trim();
  const params = new URLSearchParams();
  if (cleanTitle) params.set('track_name', cleanTitle);
  if (meta.artist) params.set('artist_name', meta.artist);
  if (!params.toString()) return { ok: false, reason: 'empty-query' };

  const data = await fetchJson(`https://lrclib.net/api/search?${params.toString()}`, fetchImpl);
  const hit = Array.isArray(data) ? data.find((row) => row.syncedLyrics || row.plainLyrics) : null;
  if (!hit) return { ok: false, reason: 'not-found' };
  return {
    ok: true,
    source: 'LRCLIB',
    title: hit.trackName || cleanTitle,
    artist: hit.artistName || meta.artist || '',
    synced: hit.syncedLyrics || '',
    plain: hit.plainLyrics || '',
  };
}
