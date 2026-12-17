// Pure facet extraction, AND-combined filtering and pinned-first sorting for Streams (F098).

export function isCatalogChannelHidden(row, hiddenCatalog) {
  if (!row || row.sourceOrigin !== 'CATALOG' || !hiddenCatalog) return false;
  return Boolean(hiddenCatalog[row.url]);
}

export function visibleStreamSources(sources, hiddenCatalog) {
  return (sources ?? []).filter((row) => !isCatalogChannelHidden(row, hiddenCatalog));
}

export function computeStreamFacets(sources) {
  const categories = new Set();
  const topics = new Set();
  const languages = new Set();
  const countries = new Set();

  for (const row of sources ?? []) {
    if (row.category) categories.add(row.category);
    if (row.topic) topics.add(row.topic);
    if (row.language) {
      for (const token of String(row.language).split(',')) {
        const clean = token.trim();
        if (clean) languages.add(clean);
      }
    }
    if (row.country) countries.add(row.country);
  }

  return Object.freeze({
    categories: [...categories].sort((a, b) => a.localeCompare(b)),
    topics: [...topics].sort((a, b) => a.localeCompare(b)),
    languages: [...languages].sort((a, b) => a.localeCompare(b)),
    countries: [...countries].sort((a, b) => a.localeCompare(b)),
  });
}

export function filterAndSortStreams(sources, filter = {}) {
  const query = String(filter.query ?? '').trim().toLowerCase();
  const category = filter.category || '';
  const topic = filter.topic || '';
  const language = String(filter.language ?? '').trim().toLowerCase();
  const country = filter.country || '';
  const mediaKind = filter.mediaKind || 'ALL';
  const pinnedOnly = Boolean(filter.pinnedOnly);
  const sort = filter.sort || 'NAME';
  const hiddenCatalog = filter.hiddenCatalog || null;

  const matches = (sources ?? []).filter((row) => {
    if (hiddenCatalog && isCatalogChannelHidden(row, hiddenCatalog)) return false;
    if (pinnedOnly && !row.pinned) return false;
    if (mediaKind !== 'ALL' && row.mediaKind !== mediaKind) return false;
    if (category && row.category !== category) return false;
    if (topic && row.topic !== topic) return false;
    if (country && row.country !== country) return false;
    if (language) {
      const langs = String(row.language ?? '').split(',').map((t) => t.trim().toLowerCase());
      if (!langs.includes(language)) return false;
    }
    if (query) {
      const hay = `${row.title || ''} ${row.topic || ''} ${row.language || ''} ${row.category || ''}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  matches.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.pinned && b.pinned && a.sortIndex !== b.sortIndex) {
      return a.sortIndex - b.sortIndex;
    }
    if (sort === 'CATEGORY') {
      const catCmp = (a.category || '').localeCompare(b.category || '');
      if (catCmp !== 0) return catCmp;
    } else if (sort === 'RECENT') {
      if ((b.addedAt || 0) !== (a.addedAt || 0)) return (b.addedAt || 0) - (a.addedAt || 0);
    }
    return (a.title || '').localeCompare(b.title || '');
  });

  return matches;
}
