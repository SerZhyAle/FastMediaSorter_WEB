import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LOCALE_DOMAINS,
  PORTFOLIO_LOCALES,
  SHIPPED_LOCALES,
  applyDocumentLocale,
  clearLoadedLocalePacks,
  isLocaleReady,
  isRtlLanguage,
  languageNamesForShipped,
  loadLocalePack,
  registerLocalePack,
} from '../web/app/locale-runtime.js';
import { normalizePreferences, preferredLanguage } from '../web/app/preferences.js';
import { log } from '../web/data/log.js';

import { getStrings, languageNames } from '../web/app/strings.js';
import { getLocalFilterStrings } from '../web/app/local-filter-strings.js';
import { getCompareStrings } from '../web/app/compare-strings.js';
import { getExternalControlStrings } from '../web/app/external-control-strings.js';
import { helpText } from '../web/app/help-text.js';
import { getAdminStrings } from '../web/app/admin-strings.js';
import { getAccountStrings } from '../web/app/account-strings.js';
import { getPlayerStrings } from '../web/app/player-strings.js';
import { getSettingsStrings } from '../web/app/settings-strings.js';
import { getEditorStrings } from '../web/app/editor-strings.js';
import { getCaptureStrings } from '../web/app/capture-strings.js';
import { getOcrStrings } from '../web/app/ocr-strings.js';
import { getStreamsStrings } from '../web/app/streams-strings.js';
import { getSecureStrings } from '../web/app/secure-strings.js';
import { getToolsStrings } from '../web/app/tools-strings.js';
import { getCloudStrings } from '../web/app/cloud-strings.js';
import { getReaderStrings } from '../web/app/reader-strings.js';
import { getSharingStrings } from '../web/app/sharing-strings.js';
import { getScheduleStrings } from '../web/app/schedule-strings.js';
import { getTicketStrings } from '../web/app/ticket-strings.js';
import { getQrStrings } from '../web/app/qr-strings.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checks = [];

async function test(name, fn) {
  await fn();
  checks.push(name);
}

try {
  await test('PORTFOLIO_LOCALES and SHIPPED_LOCALES match 13-language standard', () => {
    const expected = [
      ['en', 'English', false],
      ['ru', 'Русский', false],
      ['uk', 'Українська', false],
      ['de', 'Deutsch', false],
      ['it', 'Italiano', false],
      ['es', 'Español', false],
      ['fr', 'Français', false],
      ['pt', 'Português', false],
      ['ar', 'العربية', true],
      ['hi', 'हिन्दी', false],
      ['bn', 'বাংলা', false],
      ['ur', 'اردو', true],
      ['zh', '中文', false],
    ];
    assert.deepEqual(
      PORTFOLIO_LOCALES.map((item) => [item.code, item.nativeName, item.rtl]),
      expected,
    );
    assert.ok(SHIPPED_LOCALES.includes('en'));
    assert.ok(SHIPPED_LOCALES.includes('ru'));
    assert.ok(SHIPPED_LOCALES.includes('uk'));
    assert.ok(SHIPPED_LOCALES.includes('de'));
    assert.ok(SHIPPED_LOCALES.includes('it'));
    assert.ok(SHIPPED_LOCALES.includes('es'));
    assert.ok(SHIPPED_LOCALES.includes('fr'));
    assert.ok(SHIPPED_LOCALES.includes('pt'));
    assert.ok(SHIPPED_LOCALES.includes('ar'));
    assert.ok(SHIPPED_LOCALES.includes('hi'));
    assert.ok(SHIPPED_LOCALES.includes('bn'));
    assert.ok(SHIPPED_LOCALES.includes('ur'));
    assert.ok(SHIPPED_LOCALES.includes('zh'));
    assert.equal(SHIPPED_LOCALES.length, 13);
    assert.equal(LOCALE_DOMAINS.length, 21);
    const shippedNames = languageNamesForShipped();
    assert.equal(shippedNames.en, 'English');
    assert.equal(shippedNames.ru, 'Русский');
    assert.equal(shippedNames.uk, 'Українська');
    assert.equal(shippedNames.de, 'Deutsch');
    assert.equal(shippedNames.it, 'Italiano');
    assert.equal(shippedNames.es, 'Español');
    assert.equal(shippedNames.fr, 'Français');
    assert.equal(shippedNames.pt, 'Português');
    assert.equal(shippedNames.ar, 'العربية');
    assert.equal(shippedNames.hi, 'हिन्दी');
    assert.equal(shippedNames.bn, 'বাংলা');
    assert.equal(shippedNames.ur, 'اردو');
    assert.equal(shippedNames.zh, '中文');
    assert.deepEqual(languageNames, shippedNames);
    assert.equal(isRtlLanguage('ar'), true);
    assert.equal(isRtlLanguage('ar-EG'), true);
    assert.equal(isRtlLanguage('ur'), true);
    assert.equal(isRtlLanguage('ur-PK'), true);
    assert.equal(isRtlLanguage('en'), false);
    assert.equal(isRtlLanguage('de'), false);
    assert.equal(isRtlLanguage('it'), false);
    assert.equal(isRtlLanguage('es'), false);
    assert.equal(isRtlLanguage('fr'), false);
    assert.equal(isRtlLanguage('pt'), false);
    assert.equal(isRtlLanguage('hi'), false);
    assert.equal(isRtlLanguage('bn'), false);
    assert.equal(isRtlLanguage('zh'), false);
  });

  await test('preferredLanguage and normalizePreferences match base tags and shipped list', () => {
    assert.equal(preferredLanguage(['de-DE', 'uk-UA', 'en']), 'de');
    assert.equal(preferredLanguage(['it-IT', 'uk-UA', 'en']), 'it');
    assert.equal(preferredLanguage(['es-ES', 'uk-UA', 'en']), 'es');
    assert.equal(preferredLanguage(['fr-FR', 'uk-UA', 'en']), 'fr');
    assert.equal(preferredLanguage(['pt-BR', 'uk-UA', 'en']), 'pt');
    assert.equal(preferredLanguage(['ar-EG', 'uk-UA', 'en']), 'ar');
    assert.equal(preferredLanguage(['ar-SA', 'en']), 'ar');
    assert.equal(preferredLanguage(['hi-IN', 'uk-UA', 'en']), 'hi');
    assert.equal(preferredLanguage(['bn-BD', 'uk-UA', 'en']), 'bn');
    assert.equal(preferredLanguage(['bn-IN', 'en']), 'bn');
    assert.equal(preferredLanguage(['ur-PK', 'uk-UA', 'en']), 'ur');
    assert.equal(preferredLanguage(['ur-IN', 'en']), 'ur');
    assert.equal(preferredLanguage(['zh-Hans', 'uk-UA', 'en']), 'zh');
    assert.equal(preferredLanguage(['zh-CN', 'en']), 'zh');
    assert.equal(preferredLanguage(['xx-YY', 'uk-UA', 'en']), 'uk');
    assert.equal(preferredLanguage(['xx-YY', 'zz-AA']), 'en');
    assert.equal(normalizePreferences({ language: 'de' }).language, 'de');
    assert.equal(normalizePreferences({ language: 'it' }).language, 'it');
    assert.equal(normalizePreferences({ language: 'es' }).language, 'es');
    assert.equal(normalizePreferences({ language: 'fr' }).language, 'fr');
    assert.equal(normalizePreferences({ language: 'pt' }).language, 'pt');
    assert.equal(normalizePreferences({ language: 'ar' }).language, 'ar');
    assert.equal(normalizePreferences({ language: 'hi' }).language, 'hi');
    assert.equal(normalizePreferences({ language: 'bn' }).language, 'bn');
    assert.equal(normalizePreferences({ language: 'ur' }).language, 'ur');
    assert.equal(normalizePreferences({ language: 'zh' }).language, 'zh');
    assert.equal(normalizePreferences({ language: 'xx' }).language, 'en');
    assert.equal(normalizePreferences({ language: 'UK' }).language, 'uk');

    const allShipped = PORTFOLIO_LOCALES.map((item) => item.code);
    assert.equal(preferredLanguage(['zh-Hans', 'en'], allShipped), 'zh');
    assert.equal(preferredLanguage(['pt-BR', 'en'], allShipped), 'pt');
    assert.equal(preferredLanguage(['ar-EG', 'en'], allShipped), 'ar');
    assert.equal(preferredLanguage(['fr_CA', 'en'], allShipped), 'fr');
    assert.equal(preferredLanguage(['xx-YY'], allShipped), 'en');
    assert.equal(normalizePreferences({ language: 'pt' }, false, allShipped).language, 'pt');
    assert.equal(normalizePreferences({ language: 'xx' }, false, allShipped).language, 'en');
  });

  await test('loadLocalePack handles built-ins, caching, concurrency dedup, and fallback on failure', async () => {
    clearLoadedLocalePacks();
    let fetchCount = 0;
    const builtIn = await loadLocalePack('uk', {
      fetcher: async () => {
        fetchCount += 1;
        throw new Error('should not fetch built-in');
      },
    });
    assert.equal(builtIn.ok, true);
    assert.equal(builtIn.builtIn, true);
    assert.equal(fetchCount, 0);

    const warnBefore = log.recent().lines.length;
    const unknown = await loadLocalePack('xx', {
      fetcher: async () => {
        fetchCount += 1;
        return { ok: true, json: async () => ({}) };
      },
    });
    assert.deepEqual(unknown, { ok: false, language: 'en', fallback: true });
    assert.equal(fetchCount, 0);
    assert.ok(log.recent().lines.length > warnBefore);

    const failHttp = await loadLocalePack('fr', {
      fetcher: async () => {
        fetchCount += 1;
        return { ok: false, status: 404, json: async () => ({}) };
      },
    });
    assert.deepEqual(failHttp, { ok: false, language: 'en', fallback: true });
    assert.equal(fetchCount, 1);
    assert.equal(isLocaleReady('fr'), false);

    const failReject = await loadLocalePack('fr', {
      fetcher: async () => {
        fetchCount += 1;
        throw new Error('offline');
      },
    });
    assert.deepEqual(failReject, { ok: false, language: 'en', fallback: true });
    assert.equal(fetchCount, 2);

    let resolveFetch;
    const gate = new Promise((resolve) => { resolveFetch = resolve; });
    let seenUrl = '';
    const p1 = loadLocalePack('es', {
      fetcher: async (url) => {
        fetchCount += 1;
        seenUrl = url;
        await gate;
        return { ok: true, json: async () => ({ strings: { appName: 'FastMediaSorter for Web' } }) };
      },
    });
    const p2 = loadLocalePack('es', {
      fetcher: async () => {
        fetchCount += 1;
        return { ok: true, json: async () => ({}) };
      },
    });
    resolveFetch();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(fetchCount, 3);
    assert.ok(seenUrl.endsWith('/web/app/locales/es.json'));
    assert.equal(isLocaleReady('es'), true);

    const cached = await loadLocalePack('es', {
      fetcher: async () => {
        fetchCount += 1;
        return { ok: true, json: async () => ({}) };
      },
    });
    assert.deepEqual(cached, { ok: true, language: 'es', cached: true });
    assert.equal(fetchCount, 3);
  });

  await test('all 21 domain getters and helpText read loaded pack and fall back to en', () => {
    clearLoadedLocalePacks();
    const pack = {
      strings: { settings: 'Einstellungen' },
      'local-filter': { sortShuffle: 'Zufällig' },
      compare: { compareAction: 'Vergleichen' },
      'external-control': { externalControlSendTitleNamed: '{action}: {deviceName} (DE)?' },
      help: { 'nav.back': 'Zurück zur vorherigen Ansicht.' },
      admin: { adminSignInTitle: 'Als Administrator anmelden' },
      account: { accountDestination: 'Server DE' },
      player: { openUrl: 'URL öffnen..' },
      settings: { welcomeTitle: 'Willkommen' },
      editor: { editImage: 'Bild bearbeiten' },
      capture: { captureTitle: 'Aufnahme' },
      ocr: { ocrTitle: 'Texterkennung' },
      streams: { streamsTitle: 'Internet-Streams' },
      secure: { openSecureButton: '.fd-sec öffnen' },
      tools: { toolsTitle: 'Werkzeuge' },
      cloud: { cloudProviderGoogle: 'Google Drive DE' },
      reader: { imageDecodeUnavailable: 'Format nicht unterstützt.' },
      sharing: { sendToAction: 'Senden an..' },
      schedule: { scheduleTitle: 'Zeitpläne' },
      ticket: { ticketTitle: 'Ticket senden' },
      qr: { qrScanButton: 'QR-Code scannen' },
      uikit: { Закрыть: 'Schließen', ОК: 'OK' },
    };
    assert.equal(registerLocalePack('de', pack), true);

    const checks21 = [
      ['strings', getStrings, 'settings', 'Einstellungen'],
      ['local-filter', getLocalFilterStrings, 'sortShuffle', 'Zufällig'],
      ['compare', getCompareStrings, 'compareAction', 'Vergleichen'],
      ['external-control', getExternalControlStrings, 'externalControlSendTitleNamed', '{action}: {deviceName} (DE)?'],
      ['admin', getAdminStrings, 'adminSignInTitle', 'Als Administrator anmelden'],
      ['account', getAccountStrings, 'accountDestination', 'Server DE'],
      ['player', getPlayerStrings, 'openUrl', 'URL öffnen..'],
      ['settings', getSettingsStrings, 'welcomeTitle', 'Willkommen'],
      ['editor', getEditorStrings, 'editImage', 'Bild bearbeiten'],
      ['capture', getCaptureStrings, 'captureTitle', 'Aufnahme'],
      ['ocr', getOcrStrings, 'ocrTitle', 'Texterkennung'],
      ['streams', getStreamsStrings, 'streamsTitle', 'Internet-Streams'],
      ['secure', getSecureStrings, 'openSecureButton', '.fd-sec öffnen'],
      ['tools', getToolsStrings, 'toolsTitle', 'Werkzeuge'],
      ['cloud', getCloudStrings, 'cloudProviderGoogle', 'Google Drive DE'],
      ['reader', getReaderStrings, 'imageDecodeUnavailable', 'Format nicht unterstützt.'],
      ['sharing', getSharingStrings, 'sendToAction', 'Senden an..'],
      ['schedule', getScheduleStrings, 'scheduleTitle', 'Zeitpläne'],
      ['ticket', getTicketStrings, 'ticketTitle', 'Ticket senden'],
      ['qr', getQrStrings, 'qrScanButton', 'QR-Code scannen'],
    ];

    for (const [domain, getter, key, expectedValue] of checks21) {
      assert.equal(getter('de')[key], expectedValue, `${domain}.${key} in de`);
      assert.equal(getter('fr')[key], getter('en')[key], `${domain}.${key} unloaded fallback to en`);
      assert.ok(getter('ru')[key], `${domain}.${key} built-in ru`);
      assert.ok(getter('uk')[key], `${domain}.${key} built-in uk`);
    }
    assert.equal(getStrings('de').appName, getStrings('en').appName, 'missing key falls back to en');
    assert.equal(helpText('de', 'nav.back'), 'Zurück zur vorherigen Ansicht.');
    assert.equal(helpText('de', 'start.local'), helpText('en', 'start.local'));
    assert.equal(helpText('fr', 'nav.back'), helpText('en', 'nav.back'));
  });

  await test('applyDocumentLocale updates html.lang, html.dir, and SzaUiKit.strings', () => {
    clearLoadedLocalePacks();
    registerLocalePack('ar', { uikit: { Закрыть: 'إغلاق' } });
    const mockDoc = { documentElement: { lang: '', dir: '' } };
    const mockUiKit = { strings: { ru: {}, en: {} } };

    const enRes = applyDocumentLocale(mockDoc, 'en', { uiKit: mockUiKit });
    assert.deepEqual(enRes, { lang: 'en', dir: 'ltr', rtl: false });
    assert.equal(mockDoc.documentElement.lang, 'en');
    assert.equal(mockDoc.documentElement.dir, 'ltr');
    assert.equal(mockUiKit.strings.uk['Копировать'], 'Копіювати');

    const arRes = applyDocumentLocale(mockDoc, 'ar', { uiKit: mockUiKit });
    assert.deepEqual(arRes, { lang: 'ar', dir: 'rtl', rtl: true });
    assert.equal(mockDoc.documentElement.lang, 'ar');
    assert.equal(mockDoc.documentElement.dir, 'rtl');
    assert.equal(mockUiKit.strings.ar['Закрыть'], 'إغلاق');

    const urRes = applyDocumentLocale(mockDoc, 'ur', { uiKit: mockUiKit });
    assert.deepEqual(urRes, { lang: 'ur', dir: 'rtl', rtl: true });
    assert.equal(mockDoc.documentElement.dir, 'rtl');
  });

  await test('real web/app/locales/de.json loads and serves German UI, help, and uikit strings', async () => {
    clearLoadedLocalePacks();
    const dePath = path.join(repoRoot, 'web/app/locales/de.json');
    const rawPack = JSON.parse(fs.readFileSync(dePath, 'utf8'));
    const loaded = await loadLocalePack('de', {
      fetcher: async (url) => {
        assert.ok(url.endsWith('/web/app/locales/de.json'));
        return { ok: true, json: async () => rawPack };
      },
    });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.language, 'de');
    assert.equal(isLocaleReady('de'), true);
    assert.equal(getStrings('de').appName, 'FastMediaSorter for Web');
    assert.equal(getStrings('de').settings, 'Einstellungen');
    assert.equal(getSettingsStrings('de').welcomeTitle, 'Willkommen bei FastMediaSorter for Web');
    assert.equal(getAccountStrings('de').accountSignIn, 'Anmelden');
    assert.equal(helpText('de', 'nav.back'), 'Kehrt zum vorherigen Bildschirm zurück. Keine Ihrer Eingaben hier geht verloren.');
    const mockDoc = { documentElement: { lang: '', dir: '' } };
    const mockUiKit = { strings: { ru: {}, en: {} } };
    const applied = applyDocumentLocale(mockDoc, 'de', { uiKit: mockUiKit });
    assert.deepEqual(applied, { lang: 'de', dir: 'ltr', rtl: false });
    assert.equal(mockUiKit.strings.de['Закрыть'], 'Schließen');
    assert.equal(mockUiKit.strings.de['Копировать'], 'Kopieren');
  });

  await test('real web/app/locales/it.json loads and serves Italian UI, help, and uikit strings', async () => {
    clearLoadedLocalePacks();
    const itPath = path.join(repoRoot, 'web/app/locales/it.json');
    const rawPack = JSON.parse(fs.readFileSync(itPath, 'utf8'));
    const loaded = await loadLocalePack('it', {
      fetcher: async (url) => {
        assert.ok(url.endsWith('/web/app/locales/it.json'));
        return { ok: true, json: async () => rawPack };
      },
    });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.language, 'it');
    assert.equal(isLocaleReady('it'), true);
    assert.equal(getStrings('it').appName, 'FastMediaSorter for Web');
    assert.equal(getStrings('it').settings, 'Impostazioni');
    assert.equal(getSettingsStrings('it').welcomeTitle, 'Benvenuto in FastMediaSorter for Web');
    assert.equal(getAccountStrings('it').accountSignIn, 'Accedi');
    assert.equal(helpText('it', 'nav.back'), 'Torna alla schermata precedente. Nulla di ciò che hai scelto qui va perso.');
    const mockDoc = { documentElement: { lang: '', dir: '' } };
    const mockUiKit = { strings: { ru: {}, en: {} } };
    const applied = applyDocumentLocale(mockDoc, 'it', { uiKit: mockUiKit });
    assert.deepEqual(applied, { lang: 'it', dir: 'ltr', rtl: false });
    assert.equal(mockUiKit.strings.it['Закрыть'], 'Chiudi');
    assert.equal(mockUiKit.strings.it['Копировать'], 'Copia');
  });

  await test('real web/app/locales/es.json loads and serves Spanish UI, help, and uikit strings', async () => {
    clearLoadedLocalePacks();
    const esPath = path.join(repoRoot, 'web/app/locales/es.json');
    const rawPack = JSON.parse(fs.readFileSync(esPath, 'utf8'));
    const loaded = await loadLocalePack('es', {
      fetcher: async (url) => {
        assert.ok(url.endsWith('/web/app/locales/es.json'));
        return { ok: true, json: async () => rawPack };
      },
    });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.language, 'es');
    assert.equal(isLocaleReady('es'), true);
    assert.equal(getStrings('es').appName, 'FastMediaSorter for Web');
    assert.equal(getStrings('es').settings, 'Configuración');
    assert.equal(getSettingsStrings('es').welcomeTitle, 'Bienvenido a FastMediaSorter for Web');
    assert.equal(getAccountStrings('es').accountSignIn, 'Iniciar sesión');
    assert.equal(helpText('es', 'nav.back'), 'Vuelve a la pantalla de la que vienes. Nada de lo que elegiste aquí se pierde.');
    const mockDoc = { documentElement: { lang: '', dir: '' } };
    const mockUiKit = { strings: { ru: {}, en: {} } };
    const applied = applyDocumentLocale(mockDoc, 'es', { uiKit: mockUiKit });
    assert.deepEqual(applied, { lang: 'es', dir: 'ltr', rtl: false });
    assert.equal(mockUiKit.strings.es['Закрыть'], 'Cerrar');
    assert.equal(mockUiKit.strings.es['Копировать'], 'Copiar');
  });

  await test('real web/app/locales/fr.json loads and serves French UI, help, and uikit strings', async () => {
    clearLoadedLocalePacks();
    const frPath = path.join(repoRoot, 'web/app/locales/fr.json');
    const rawPack = JSON.parse(fs.readFileSync(frPath, 'utf8'));
    const loaded = await loadLocalePack('fr', {
      fetcher: async (url) => {
        assert.ok(url.endsWith('/web/app/locales/fr.json'));
        return { ok: true, json: async () => rawPack };
      },
    });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.language, 'fr');
    assert.equal(isLocaleReady('fr'), true);
    assert.equal(getStrings('fr').appName, 'FastMediaSorter for Web');
    assert.equal(getStrings('fr').settings, 'Paramètres');
    assert.equal(getSettingsStrings('fr').welcomeTitle, 'Bienvenue dans FastMediaSorter for Web');
    assert.equal(getAccountStrings('fr').accountSignIn, 'Se connecter');
    assert.equal(helpText('fr', 'nav.back'), 'Revient à l\'écran précédent. Rien de ce que vous avez choisi ici n\'est perdu.');
    const mockDoc = { documentElement: { lang: '', dir: '' } };
    const mockUiKit = { strings: { ru: {}, en: {} } };
    const applied = applyDocumentLocale(mockDoc, 'fr', { uiKit: mockUiKit });
    assert.deepEqual(applied, { lang: 'fr', dir: 'ltr', rtl: false });
    assert.equal(mockUiKit.strings.fr['Закрыть'], 'Fermer');
    assert.equal(mockUiKit.strings.fr['Копировать'], 'Copier');
  });

  await test('real web/app/locales/pt.json loads and serves Brazilian Portuguese UI, help, and uikit strings', async () => {
    clearLoadedLocalePacks();
    const ptPath = path.join(repoRoot, 'web/app/locales/pt.json');
    const rawPack = JSON.parse(fs.readFileSync(ptPath, 'utf8'));
    const loaded = await loadLocalePack('pt', {
      fetcher: async (url) => {
        assert.ok(url.endsWith('/web/app/locales/pt.json'));
        return { ok: true, json: async () => rawPack };
      },
    });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.language, 'pt');
    assert.equal(isLocaleReady('pt'), true);
    assert.equal(getStrings('pt').appName, 'FastMediaSorter for Web');
    assert.equal(getStrings('pt').settings, 'Configurações');
    assert.equal(getSettingsStrings('pt').welcomeTitle, 'Bem-vindo ao FastMediaSorter for Web');
    assert.equal(getAccountStrings('pt').accountSignIn, 'Entrar');
    assert.equal(helpText('pt', 'nav.back'), 'Volta para a tela de onde você veio. Nada do que você escolheu aqui é perdido.');
    const mockDoc = { documentElement: { lang: '', dir: '' } };
    const mockUiKit = { strings: { ru: {}, en: {} } };
    const applied = applyDocumentLocale(mockDoc, 'pt', { uiKit: mockUiKit });
    assert.deepEqual(applied, { lang: 'pt', dir: 'ltr', rtl: false });
    assert.equal(mockUiKit.strings.pt['Закрыть'], 'Fechar');
    assert.equal(mockUiKit.strings.pt['Копировать'], 'Copiar');
  });

  await test('real web/app/locales/zh.json loads and serves Simplified Chinese UI, help, and uikit strings', async () => {
    clearLoadedLocalePacks();
    const zhPath = path.join(repoRoot, 'web/app/locales/zh.json');
    const rawPack = JSON.parse(fs.readFileSync(zhPath, 'utf8'));
    const loaded = await loadLocalePack('zh', {
      fetcher: async (url) => {
        assert.ok(url.endsWith('/web/app/locales/zh.json'));
        return { ok: true, json: async () => rawPack };
      },
    });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.language, 'zh');
    assert.equal(isLocaleReady('zh'), true);
    assert.equal(getStrings('zh').appName, 'FastMediaSorter for Web');
    assert.equal(getStrings('zh').settings, '设置');
    assert.equal(getSettingsStrings('zh').welcomeTitle, '欢迎使用 FastMediaSorter for Web');
    assert.equal(getAccountStrings('zh').accountSignIn, '登录');
    assert.equal(helpText('zh', 'nav.back'), '返回上一个页面。您在此处所做的选择不会丢失。');
    const mockDoc = { documentElement: { lang: '', dir: '' } };
    const mockUiKit = { strings: { ru: {}, en: {} } };
    const applied = applyDocumentLocale(mockDoc, 'zh', { uiKit: mockUiKit });
    assert.deepEqual(applied, { lang: 'zh', dir: 'ltr', rtl: false });
    assert.equal(mockUiKit.strings.zh['Закрыть'], '关闭');
    assert.equal(mockUiKit.strings.zh['Копировать'], '复制');
  });

  await test('real web/app/locales/hi.json loads and serves Hindi UI, help, and uikit strings', async () => {
    clearLoadedLocalePacks();
    const hiPath = path.join(repoRoot, 'web/app/locales/hi.json');
    const rawPack = JSON.parse(fs.readFileSync(hiPath, 'utf8'));
    const loaded = await loadLocalePack('hi', {
      fetcher: async (url) => {
        assert.ok(url.endsWith('/web/app/locales/hi.json'));
        return { ok: true, json: async () => rawPack };
      },
    });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.language, 'hi');
    assert.equal(isLocaleReady('hi'), true);
    assert.equal(getStrings('hi').appName, 'FastMediaSorter for Web');
    assert.equal(getStrings('hi').settings, 'सेटिंग्स');
    assert.equal(getSettingsStrings('hi').welcomeTitle, 'FastMediaSorter for Web में आपका स्वागत है');
    assert.equal(getAccountStrings('hi').accountSignIn, 'साइन इन करें');
    assert.equal(helpText('hi', 'nav.back'), 'पिछली स्क्रीन पर लौटता है। आपने यहाँ जो चुना था उसमें से कुछ भी खोता नहीं है।');
    const mockDoc = { documentElement: { lang: '', dir: '' } };
    const mockUiKit = { strings: { ru: {}, en: {} } };
    const applied = applyDocumentLocale(mockDoc, 'hi', { uiKit: mockUiKit });
    assert.deepEqual(applied, { lang: 'hi', dir: 'ltr', rtl: false });
    assert.equal(mockUiKit.strings.hi['Закрыть'], 'बंद करें');
    assert.equal(mockUiKit.strings.hi['Копировать'], 'कॉपी करें');
  });

  await test('real web/app/locales/bn.json loads and serves Bengali UI, help, and uikit strings', async () => {
    clearLoadedLocalePacks();
    const bnPath = path.join(repoRoot, 'web/app/locales/bn.json');
    const rawPack = JSON.parse(fs.readFileSync(bnPath, 'utf8'));
    const loaded = await loadLocalePack('bn', {
      fetcher: async (url) => {
        assert.ok(url.endsWith('/web/app/locales/bn.json'));
        return { ok: true, json: async () => rawPack };
      },
    });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.language, 'bn');
    assert.equal(isLocaleReady('bn'), true);
    assert.equal(getStrings('bn').appName, 'FastMediaSorter for Web');
    assert.equal(getStrings('bn').settings, 'সেটিংস');
    assert.equal(getSettingsStrings('bn').welcomeTitle, 'FastMediaSorter for Web-এ স্বাগতম');
    assert.equal(getAccountStrings('bn').accountSignIn, 'সাইন ইন করুন');
    assert.equal(helpText('bn', 'nav.back'), 'আপনি যে স্ক্রিন থেকে এসেছেন সেখানে ফিরে যায়. এখানে আপনার করা কোনো পছন্দ হারায় না.');
    const mockDoc = { documentElement: { lang: '', dir: '' } };
    const mockUiKit = { strings: { ru: {}, en: {} } };
    const applied = applyDocumentLocale(mockDoc, 'bn', { uiKit: mockUiKit });
    assert.deepEqual(applied, { lang: 'bn', dir: 'ltr', rtl: false });
    assert.equal(mockUiKit.strings.bn['Закрыть'], 'বন্ধ করুন');
    assert.equal(mockUiKit.strings.bn['Копировать'], 'কপি করুন');
  });

  await test('real web/app/locales/ar.json loads and serves Arabic UI, help, RTL, and uikit strings', async () => {
    clearLoadedLocalePacks();
    const arPath = path.join(repoRoot, 'web/app/locales/ar.json');
    const rawPack = JSON.parse(fs.readFileSync(arPath, 'utf8'));
    const loaded = await loadLocalePack('ar', {
      fetcher: async (url) => {
        assert.ok(url.endsWith('/web/app/locales/ar.json'));
        return { ok: true, json: async () => rawPack };
      },
    });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.language, 'ar');
    assert.equal(isLocaleReady('ar'), true);
    assert.equal(getStrings('ar').appName, 'FastMediaSorter for Web');
    assert.equal(getStrings('ar').settings, 'الإعدادات');
    assert.equal(getSettingsStrings('ar').welcomeTitle, 'مرحباً بك في FastMediaSorter for Web');
    assert.equal(getAccountStrings('ar').accountSignIn, 'تسجيل الدخول');
    assert.equal(helpText('ar', 'nav.back'), 'يعود إلى الشاشة التي أتيت منها. لا يضيع أي خيار اخترته هنا.');
    const mockDoc = { documentElement: { lang: '', dir: '' } };
    const mockUiKit = { strings: { ru: {}, en: {} } };
    const applied = applyDocumentLocale(mockDoc, 'ar', { uiKit: mockUiKit });
    assert.deepEqual(applied, { lang: 'ar', dir: 'rtl', rtl: true });
    assert.equal(mockDoc.documentElement.lang, 'ar');
    assert.equal(mockDoc.documentElement.dir, 'rtl');
    assert.equal(mockUiKit.strings.ar['Закрыть'], 'إغلاق');
    assert.equal(mockUiKit.strings.ar['Копировать'], 'نسخ');
  });

  await test('real web/app/locales/ur.json loads and serves Urdu UI, help, RTL, and uikit strings', async () => {
    clearLoadedLocalePacks();
    const urPath = path.join(repoRoot, 'web/app/locales/ur.json');
    const rawPack = JSON.parse(fs.readFileSync(urPath, 'utf8'));
    const loaded = await loadLocalePack('ur', {
      fetcher: async (url) => {
        assert.ok(url.endsWith('/web/app/locales/ur.json'));
        return { ok: true, json: async () => rawPack };
      },
    });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.language, 'ur');
    assert.equal(isLocaleReady('ur'), true);
    assert.equal(getStrings('ur').appName, 'FastMediaSorter for Web');
    assert.equal(getStrings('ur').settings, 'ترتیبات');
    assert.equal(getSettingsStrings('ur').welcomeTitle, 'FastMediaSorter for Web میں خوش آمدید');
    assert.equal(getAccountStrings('ur').accountSignIn, 'سائن ان کریں');
    assert.equal(helpText('ur', 'nav.back'), 'آپ جس اسکرین سے آئے تھے وہاں واپس جاتا ہے۔ یہاں آپ کا منتخب کردہ کچھ بھی ضائع نہیں ہوتا۔');
    const mockDoc = { documentElement: { lang: '', dir: '' } };
    const mockUiKit = { strings: { ru: {}, en: {} } };
    const applied = applyDocumentLocale(mockDoc, 'ur', { uiKit: mockUiKit });
    assert.deepEqual(applied, { lang: 'ur', dir: 'rtl', rtl: true });
    assert.equal(mockDoc.documentElement.lang, 'ur');
    assert.equal(mockDoc.documentElement.dir, 'rtl');
    assert.equal(mockUiKit.strings.ur['Закрыть'], 'بند کریں');
    assert.equal(mockUiKit.strings.ur['Копировать'], 'کاپی کریں');
  });

  await test('web/main.js uses locale-runtime without inline SzaUiKit.strings.uk blocks and stays under 1500 lines', () => {
    const mainSource = fs.readFileSync(path.join(repoRoot, 'web/main.js'), 'utf8');
    const lines = mainSource.split(/\r?\n/);
    assert.ok(lines.length <= 1500, `web/main.js has ${lines.length} lines`);
    assert.ok(mainSource.includes('applyDocumentLocale(document, preferences.language)'));
    assert.ok(mainSource.includes('languageNamesForShipped()'));
    assert.ok(mainSource.includes('loadLocalePack(language)'));
    assert.equal(mainSource.includes('globalThis.SzaUiKit.strings.uk'), false);
  });
} finally {
  clearLoadedLocalePacks();
}

console.log(`LOCALE-RUNTIME: PASS (${checks.length} checks)`);
