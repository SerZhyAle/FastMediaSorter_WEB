// RFC 8216 HLS manifest parser and semantic variant/track selection helpers for F100 and F103.

export function parseHlsAttributes(raw) {
  const attrs = {};
  const text = String(raw ?? '');
  let pos = 0;
  while (pos < text.length) {
    while (pos < text.length && (text[pos] === ',' || text[pos] === ' ' || text[pos] === '\t')) pos += 1;
    const eq = text.indexOf('=', pos);
    if (eq < 0) break;
    const key = text.slice(pos, eq).trim().toUpperCase();
    pos = eq + 1;
    let value = '';
    if (text[pos] === '"') {
      pos += 1;
      const close = text.indexOf('"', pos);
      if (close < 0) {
        value = text.slice(pos);
        pos = text.length;
      } else {
        value = text.slice(pos, close);
        pos = close + 1;
      }
    } else {
      const comma = text.indexOf(',', pos);
      if (comma < 0) {
        value = text.slice(pos).trim();
        pos = text.length;
      } else {
        value = text.slice(pos, comma).trim();
        pos = comma + 1;
      }
    }
    if (key) attrs[key] = value;
  }
  return attrs;
}

export function resolveHlsUrl(ref, baseUrl) {
  const cleanRef = String(ref ?? '').trim();
  if (!cleanRef) return '';
  try {
    return new URL(cleanRef, baseUrl).href;
  } catch {
    return cleanRef;
  }
}

function parseByteRange(raw, prevEnd = 0) {
  if (!raw) return null;
  const parts = String(raw).trim().split('@');
  const length = Number(parts[0]);
  if (!Number.isFinite(length) || length <= 0) return null;
  const offset = parts.length > 1 && parts[1] !== '' ? Number(parts[1]) : prevEnd;
  if (!Number.isFinite(offset) || offset < 0) return null;
  return { length, offset };
}

function parseResolution(raw) {
  const match = /^(\d+)x(\d+)$/u.exec(String(raw ?? '').trim());
  if (!match) return { width: 0, height: 0 };
  return { width: Number(match[1]), height: Number(match[2]) };
}

export function parseHlsManifest(text, baseUrl = 'https://example.invalid/') {
  const rawText = String(text ?? '');
  const cleanText = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const lines = cleanText.split(/\r?\n/u);
  const isMaster = lines.some((line) => line.trim().startsWith('#EXT-X-STREAM-INF:'));

  if (isMaster) {
    const variants = [];
    const media = [];
    let encrypted = false;
    let pendingStream = null;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('#EXT-X-KEY:') || line.startsWith('#EXT-X-SESSION-KEY:')) {
        const attrs = parseHlsAttributes(line.slice(line.indexOf(':') + 1));
        if ((attrs.METHOD || '').toUpperCase() !== 'NONE') encrypted = true;
        continue;
      }
      if (line.startsWith('#EXT-X-MEDIA:')) {
        const attrs = parseHlsAttributes(line.slice('#EXT-X-MEDIA:'.length));
        media.push({
          type: (attrs.TYPE || '').toUpperCase(),
          groupId: attrs['GROUP-ID'] || '',
          name: attrs.NAME || '',
          language: (attrs.LANGUAGE || '').trim().toLowerCase(),
          isDefault: (attrs.DEFAULT || '').toUpperCase() === 'YES',
          autoselect: (attrs.AUTOSELECT || '').toUpperCase() === 'YES',
          uri: attrs.URI ? resolveHlsUrl(attrs.URI, baseUrl) : null,
        });
        continue;
      }
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        pendingStream = parseHlsAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
        continue;
      }
      if (line.startsWith('#')) continue;
      if (pendingStream) {
        const { width, height } = parseResolution(pendingStream.RESOLUTION);
        variants.push({
          uri: resolveHlsUrl(line, baseUrl),
          bandwidth: Number(pendingStream.BANDWIDTH || 0),
          averageBandwidth: Number(pendingStream['AVERAGE-BANDWIDTH'] || 0),
          width,
          height,
          codecs: pendingStream.CODECS || '',
          audioGroup: pendingStream.AUDIO || '',
          subtitlesGroup: pendingStream.SUBTITLES || '',
        });
        pendingStream = null;
      }
    }
    return { kind: 'master', variants, media, encrypted };
  }

  const segments = [];
  let targetDuration = 0;
  let mediaSequence = 0;
  let playlistType = '';
  let endList = false;
  let encrypted = false;
  let encryptionMethod = 'NONE';
  let pendingDuration = 0;
  let pendingByteRange = null;
  let prevByteRangeEnd = 0;
  let currentMap = null;
  let prevMapEnd = 0;
  let discontinuitySequence = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = Number(line.slice('#EXT-X-TARGETDURATION:'.length)) || 0;
      continue;
    }
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = Number(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length)) || 0;
      continue;
    }
    if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      playlistType = line.slice('#EXT-X-PLAYLIST-TYPE:'.length).trim().toUpperCase();
      continue;
    }
    if (line === '#EXT-X-ENDLIST') {
      endList = true;
      continue;
    }
    if (line === '#EXT-X-DISCONTINUITY') {
      discontinuitySequence += 1;
      continue;
    }
    if (line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
      discontinuitySequence = Number(line.slice('#EXT-X-DISCONTINUITY-SEQUENCE:'.length)) || 0;
      continue;
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-KEY:'.length));
      const method = (attrs.METHOD || 'NONE').toUpperCase();
      if (method !== 'NONE') {
        encrypted = true;
        encryptionMethod = method;
      }
      continue;
    }
    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-MAP:'.length));
      const mapRange = parseByteRange(attrs.BYTERANGE, prevMapEnd);
      if (mapRange) prevMapEnd = mapRange.offset + mapRange.length;
      currentMap = {
        uri: resolveHlsUrl(attrs.URI, baseUrl),
        byteRange: mapRange,
      };
      continue;
    }
    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRange = parseByteRange(line.slice('#EXT-X-BYTERANGE:'.length), prevByteRangeEnd);
      if (pendingByteRange) prevByteRangeEnd = pendingByteRange.offset + pendingByteRange.length;
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      const comma = line.indexOf(',');
      const numText = comma >= 0 ? line.slice('#EXTINF:'.length, comma) : line.slice('#EXTINF:'.length);
      pendingDuration = Number(numText.trim()) || 0;
      continue;
    }
    if (line.startsWith('#')) continue;
    segments.push({
      uri: resolveHlsUrl(line, baseUrl),
      duration: pendingDuration,
      byteRange: pendingByteRange,
      map: currentMap,
      discontinuitySequence,
    });
    pendingDuration = 0;
    pendingByteRange = null;
  }

  return {
    kind: 'media',
    targetDuration,
    mediaSequence,
    playlistType,
    endList,
    encrypted,
    encryptionMethod,
    segments,
  };
}

export function sortVariantsAscending(variants) {
  return [...(variants ?? [])].sort((a, b) => (a.bandwidth - b.bandwidth) || (a.height - b.height));
}

// STREAM-PLAYBACK 0.1 section 2.2.3: match settled ceiling semantically (height/bandwidth) rather
// than raw array index; fall back cleanly when the remembered rung vanished or lies below the floor.
export function selectVariantBySemantics(variants, { cap = null, preferHeight = null } = {}) {
  const sorted = sortVariantsAscending(variants);
  if (sorted.length === 0) return null;
  let candidates = sorted;
  if (cap) {
    const filtered = sorted.filter((variant) => {
      if (cap.maxHeight > 0 && variant.height > 0 && variant.height > cap.maxHeight) return false;
      if (cap.maxBandwidth > 0 && variant.bandwidth > 0 && variant.bandwidth > cap.maxBandwidth) return false;
      return true;
    });
    candidates = filtered.length > 0 ? filtered : [sorted[0]];
  }
  if (preferHeight && preferHeight > 0) {
    const exact = candidates.filter((v) => v.height > 0 && v.height <= preferHeight);
    if (exact.length > 0) return exact[exact.length - 1];
    return candidates[0];
  }
  return candidates[candidates.length - 1];
}

export function selectTrackByPreference(tracks, { rememberedLang = null, globalLang = null, enabled = true } = {}) {
  if (!enabled) return null;
  const list = tracks ?? [];
  if (list.length === 0) return null;
  const norm = (value) => String(value ?? '').trim().toLowerCase();
  const findLang = (target) => {
    const want = norm(target);
    if (!want) return null;
    return list.find((track) => {
      const lang = norm(track.language);
      return lang === want || (want.length >= 2 && lang.startsWith(`${want}-`));
    }) ?? null;
  };
  return findLang(rememberedLang)
    ?? findLang(globalLang)
    ?? list.find((track) => track.isDefault)
    ?? list[0];
}
