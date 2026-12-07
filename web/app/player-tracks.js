// Audio and subtitle track language normalization, preference matching and cycling
// (matrix rows 69 and 70, F069 and F070; FMS_A AF:163, AF:164, AF:165).

const langAliases = Object.freeze({
  en: 'eng', eng: 'eng',
  ru: 'rus', rus: 'rus',
  uk: 'ukr', ukr: 'ukr', ua: 'ukr',
  de: 'deu', deu: 'deu', ger: 'deu',
  fr: 'fra', fra: 'fra', fre: 'fra',
  es: 'spa', spa: 'spa',
  it: 'ita', ita: 'ita',
  ja: 'jpn', jpn: 'jpn',
  ko: 'kor', kor: 'kor',
  zh: 'zho', zho: 'zho', chi: 'zho',
  pl: 'pol', pol: 'pol',
  pt: 'por', por: 'por',
});

export function normalizeLang(code = '') {
  const base = String(code || '').trim().toLowerCase().split(/[-_]/u)[0];
  if (!base) return '';
  return langAliases[base] ?? base;
}

export function pickPreferredTrackIndex(tracks = [], preferredLang = '') {
  if (!Array.isArray(tracks) || tracks.length === 0) return -1;
  const target = normalizeLang(preferredLang);
  if (target) {
    const supportedHit = tracks.findIndex((t) => t.supported !== false && normalizeLang(t.language) === target);
    if (supportedHit >= 0) return supportedHit;
    const anyHit = tracks.findIndex((t) => normalizeLang(t.language) === target);
    if (anyHit >= 0) return anyHit;
  }
  const firstSupported = tracks.findIndex((t) => t.supported !== false);
  return firstSupported >= 0 ? firstSupported : 0;
}

// Cycles through tracks; when allowOff === true, returns -1 after the last track to turn off.
export function nextTrackIndex(tracks = [], currentIndex = -1, { allowOff = false } = {}) {
  if (!Array.isArray(tracks) || tracks.length === 0) return -1;
  if (currentIndex < 0) return 0;
  if (currentIndex + 1 < tracks.length) return currentIndex + 1;
  return allowOff ? -1 : 0;
}
