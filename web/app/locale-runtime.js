import { log } from '../data/log.js';

// Runtime registry and on-demand loader for the portfolio's 13 UI languages.
// Built-in languages (en, ru, uk) stay synchronous in the 21 domain modules;
// additional languages load on demand from ./locales/<lang>.json.

export const PORTFOLIO_LOCALES = Object.freeze([
  Object.freeze({ code: 'en', nativeName: 'English', rtl: false }),
  Object.freeze({ code: 'ru', nativeName: 'Русский', rtl: false }),
  Object.freeze({ code: 'uk', nativeName: 'Українська', rtl: false }),
  Object.freeze({ code: 'de', nativeName: 'Deutsch', rtl: false }),
  Object.freeze({ code: 'it', nativeName: 'Italiano', rtl: false }),
  Object.freeze({ code: 'es', nativeName: 'Español', rtl: false }),
  Object.freeze({ code: 'fr', nativeName: 'Français', rtl: false }),
  Object.freeze({ code: 'pt', nativeName: 'Português', rtl: false }),
  Object.freeze({ code: 'ar', nativeName: 'العربية', rtl: true }),
  Object.freeze({ code: 'hi', nativeName: 'हिन्दी', rtl: false }),
  Object.freeze({ code: 'bn', nativeName: 'বাংলা', rtl: false }),
  Object.freeze({ code: 'ur', nativeName: 'اردو', rtl: true }),
  Object.freeze({ code: 'zh', nativeName: '中文', rtl: false }),
]);

export const SHIPPED_LOCALES = Object.freeze(['en', 'ru', 'uk', 'de', 'it', 'es', 'fr', 'pt', 'ar', 'hi', 'bn', 'ur', 'zh']);

export const LOCALE_DOMAINS = Object.freeze([
  'strings',
  'local-filter',
  'compare',
  'external-control',
  'help',
  'admin',
  'account',
  'player',
  'settings',
  'editor',
  'capture',
  'ocr',
  'streams',
  'secure',
  'tools',
  'cloud',
  'reader',
  'sharing',
  'schedule',
  'ticket',
  'qr',
]);

const BUILT_IN_LOCALES = new Set(['en', 'ru', 'uk']);
const RTL_LOCALES = new Set(['ar', 'ur']);
const LOCALE_BY_CODE = new Map(PORTFOLIO_LOCALES.map((entry) => [entry.code, entry]));

const UK_UIKIT_STRINGS = Object.freeze({
  Копировать: 'Копіювати',
  Скопировано: 'Скопійовано',
  'Выделено - скопируйте вручную (Ctrl+C)': 'Виділено - скопіюйте вручну (Ctrl+C)',
  Ещё: 'Ще',
  Закрыть: 'Закрити',
  Справка: 'Довідка',
  Развернуть: 'Розгорнути',
  Свернуть: 'Згорнути',
  Отмена: 'Скасувати',
  ОК: 'ОК',
  Применить: 'Застосувати',
});

const loadedPacks = new Map();
const inflightLoads = new Map();
let mergedDomainCache = new WeakMap();

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeLangCode(code) {
  const raw = String(code ?? '').trim().toLowerCase();
  if (!raw) return '';
  return raw.split(/[-_]/)[0];
}

export function isRtlLanguage(code) {
  const base = normalizeLangCode(code);
  const entry = LOCALE_BY_CODE.get(base);
  return entry ? entry.rtl === true : RTL_LOCALES.has(base);
}

export function languageNamesForShipped(shipped = SHIPPED_LOCALES) {
  const result = {};
  for (const raw of shipped ?? []) {
    const code = normalizeLangCode(raw);
    const entry = LOCALE_BY_CODE.get(code);
    if (entry && !Object.hasOwn(result, entry.code)) {
      result[entry.code] = entry.nativeName;
    }
  }
  return Object.freeze(result);
}

export function isLocaleReady(lang) {
  const code = normalizeLangCode(lang);
  return BUILT_IN_LOCALES.has(code) || loadedPacks.has(code);
}

export function registerLocalePack(lang, pack) {
  const code = normalizeLangCode(lang);
  if (!code || !LOCALE_BY_CODE.has(code) || !isPlainObject(pack)) return false;
  const frozenSections = {};
  for (const [section, entries] of Object.entries(pack)) {
    if (isPlainObject(entries)) {
      frozenSections[section] = Object.freeze({ ...entries });
    }
  }
  loadedPacks.set(code, Object.freeze(frozenSections));
  mergedDomainCache = new WeakMap();
  if (globalThis.SzaUiKit?.strings && frozenSections.uikit) {
    globalThis.SzaUiKit.strings[code] = frozenSections.uikit;
  }
  return true;
}

export function clearLoadedLocalePacks() {
  loadedPacks.clear();
  inflightLoads.clear();
  mergedDomainCache = new WeakMap();
}

export async function loadLocalePack(lang, { fetcher = globalThis.fetch, baseUrl = import.meta.url } = {}) {
  const code = normalizeLangCode(lang);
  if (BUILT_IN_LOCALES.has(code)) {
    return Object.freeze({ ok: true, language: code, builtIn: true });
  }
  if (!LOCALE_BY_CODE.has(code)) {
    log.warn(`locale pack "${code || String(lang ?? '')}" is not supported; falling back to en`);
    return Object.freeze({ ok: false, language: 'en', fallback: true });
  }
  if (loadedPacks.has(code)) {
    return Object.freeze({ ok: true, language: code, cached: true });
  }
  if (inflightLoads.has(code)) {
    return inflightLoads.get(code);
  }
  if (typeof fetcher !== 'function') {
    log.warn(`locale pack ${code} could not be fetched (no fetcher); falling back to en`);
    return Object.freeze({ ok: false, language: 'en', fallback: true });
  }
  const url = new URL(`./locales/${code}.json`, baseUrl).href;
  const promise = (async () => {
    try {
      const response = await fetcher(url);
      if (!response || !response.ok) {
        log.warn(`locale pack ${code} not loaded (status ${response ? response.status : 'none'}); falling back to en`);
        return Object.freeze({ ok: false, language: 'en', fallback: true });
      }
      const data = await response.json();
      if (!isPlainObject(data)) {
        log.warn(`locale pack ${code} not loaded (invalid payload); falling back to en`);
        return Object.freeze({ ok: false, language: 'en', fallback: true });
      }
      registerLocalePack(code, data);
      return Object.freeze({ ok: true, language: code, cached: false });
    } catch (error) {
      log.warn(`locale pack ${code} not loaded (${error && error.name ? error.name : 'error'}); falling back to en`);
      return Object.freeze({ ok: false, language: 'en', fallback: true });
    } finally {
      inflightLoads.delete(code);
    }
  })();
  inflightLoads.set(code, promise);
  return promise;
}

export function getLoadedDomainStrings(domain, lang, builtIn) {
  const fallback = builtIn?.en ?? Object.freeze({});
  const code = normalizeLangCode(lang);
  if (!code || !builtIn) return fallback;
  if (Object.hasOwn(builtIn, code)) return builtIn[code];
  const pack = loadedPacks.get(code);
  const domainEntries = pack?.[domain];
  if (!isPlainObject(domainEntries)) return fallback;

  let byLang = mergedDomainCache.get(builtIn);
  if (!byLang) {
    byLang = new Map();
    mergedDomainCache.set(builtIn, byLang);
  }
  const cached = byLang.get(code);
  if (cached) return cached;

  const merged = { ...fallback };
  for (const [key, value] of Object.entries(domainEntries)) {
    if (typeof value === 'string' && value.trim() !== '') {
      merged[key] = value;
    }
  }
  const frozen = Object.freeze(merged);
  byLang.set(code, frozen);
  return frozen;
}

export function getLoadedHelpText(lang, entryId, builtIn) {
  const code = normalizeLangCode(lang);
  if (code && builtIn && Object.hasOwn(builtIn, code)) {
    return builtIn[code]?.[entryId] ?? builtIn.en?.[entryId] ?? '';
  }
  const pack = code ? loadedPacks.get(code) : null;
  const candidate = pack?.help?.[entryId];
  if (typeof candidate === 'string' && candidate.trim() !== '') {
    return candidate;
  }
  return builtIn?.en?.[entryId] ?? '';
}

export function applyDocumentLocale(doc, lang, { uiKit = globalThis.SzaUiKit } = {}) {
  const raw = normalizeLangCode(lang);
  const code = LOCALE_BY_CODE.has(raw) ? raw : 'en';
  const rtl = isRtlLanguage(code);
  const dir = rtl ? 'rtl' : 'ltr';
  const rootEl = doc?.documentElement ?? doc;
  if (rootEl) {
    rootEl.lang = code;
    rootEl.dir = dir;
  }
  if (uiKit?.strings) {
    uiKit.strings.uk = UK_UIKIT_STRINGS;
    const packUiKit = loadedPacks.get(code)?.uikit;
    if (packUiKit) {
      uiKit.strings[code] = packUiKit;
    }
  }
  return Object.freeze({ lang: code, dir, rtl });
}
