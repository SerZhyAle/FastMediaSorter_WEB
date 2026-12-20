#!/usr/bin/env python3
"""Generate static EN, RU, and UK product site pages under site/."""

from __future__ import annotations

import html
import json
import subprocess
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SITE = ROOT / "site"
BASE_URL = "https://serzhyale.github.io/FastMediaSorter_WEB/"
REPO_URL = "https://github.com/SerZhyAle/FastMediaSorter_WEB"
RELEASES_URL = f"{REPO_URL}/releases/latest"
ISSUES_URL = f"{REPO_URL}/issues"
PORTAL_URL = "https://serzhyale.github.io/FastMediaSorter_mob_v2/docs/media-exchange-portal/"
SERVER_PAGE_URL = "https://serzhyale.github.io/FastMediaSorter_mob_v2/docs/media-exchange-portal/exchange-server.html"
FMS_A_URL = "https://serzhyale.github.io/FastMediaSorter_mob_v2/"
FMS_WIN_URL = "https://serzhyale.github.io/FastMediaSorter_Lite/"
OG_IMAGE_URL = f"{BASE_URL}assets/og-image.png"
INDEXNOW_KEY = "16d3f1802255040a0a2c2f62464b4666bd4a796f"
RELEASES_DIR = ROOT / "dev" / "releases"
SITE_PAGES = ("index.html", "privacy.html", "guide.html", "support.html", "whats-new.html")
OG_LOCALES = {"en": "en_US", "ru": "ru_RU", "uk": "uk_UA"}


def format_size(size_bytes: int | None) -> str:
    if size_bytes is None or size_bytes <= 0:
        return ""
    mb = size_bytes / (1024 * 1024)
    return f"{mb:.1f} MB"


def load_releases() -> list[dict[str, object]]:
    """Read live GitHub releases from dev/releases/history.jsonl and dev/releases/builds.json."""
    builds_by_ver: dict[str, dict[str, object]] = {}
    builds_file = RELEASES_DIR / "builds.json"
    if builds_file.is_file():
        raw_builds = json.loads(builds_file.read_text(encoding="utf-8-sig"))
        for entry in raw_builds.get("builds", []):
            ver = str(entry.get("version", "")).strip()
            if ver:
                builds_by_ver[ver] = entry

    entries: list[dict[str, object]] = []
    history_file = RELEASES_DIR / "history.jsonl"
    if history_file.is_file():
        seen_versions: set[str] = set()
        for line in history_file.read_text(encoding="utf-8-sig").splitlines():
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            if row.get("state") != "live" or row.get("key") != "github":
                continue
            ver = str(row.get("version", "")).strip()
            if not ver or ver in seen_versions:
                continue
            seen_versions.add(ver)
            build = builds_by_ver.get(ver, {})
            tag = str(row.get("ref") or f"v{ver}")
            at_raw = str(row.get("at") or build.get("builtAt") or "")
            rel_date = at_raw[:10] if len(at_raw) >= 10 else ""
            artifact_rel = str(build.get("artifact") or f"dist/FastMediaSorter-Web-{ver}.zip")
            asset_name = Path(artifact_rel).name
            asset_disk = ROOT / artifact_rel
            size_bytes = asset_disk.stat().st_size if asset_disk.is_file() else None
            sha256 = str(build.get("sha256") or "")
            entries.append({
                "version": ver,
                "tag": tag,
                "date": rel_date,
                "release_url": str(row.get("url") or f"{REPO_URL}/releases/tag/{tag}"),
                "asset_name": asset_name,
                "asset_url": f"{REPO_URL}/releases/download/{tag}/{asset_name}",
                "sums_url": f"{REPO_URL}/releases/download/{tag}/SHA256SUMS.txt",
                "sha256": sha256,
                "size_bytes": size_bytes,
                "size_label": format_size(size_bytes),
            })
    entries.sort(key=lambda item: str(item["version"]), reverse=True)
    return entries


RELEASES = load_releases()
LATEST_RELEASE = RELEASES[0] if RELEASES else None
FIRST_RELEASE = RELEASES[-1] if RELEASES else None

FAMILY_ROWS = [
    (
        "Fast Media Sorter & Organizer",
        {
            "en": "Android media sorter",
            "ru": "Сортировщик медиа для Android",
            "uk": "Сортувальник медіа для Android",
        },
        FMS_A_URL,
    ),
    (
        "Fast Media Sorter & Sharing for Windows",
        {
            "en": "Media and file manager for Windows: sort photos and videos with one key",
            "ru": "Медиа- и файловый менеджер для Windows: сортировка фото и видео одной клавишей",
            "uk": "Медіа- та файловий менеджер для Windows: сортування фото й відео однією клавішею",
        },
        FMS_WIN_URL,
    ),
    (
        "CyrFlip",
        {
            "en": "Windows layout fixer",
            "ru": "Исправление раскладки Windows",
            "uk": "Виправлення розкладки Windows",
        },
        "https://serzhyale.github.io/CyrFlip/",
    ),
    (
        "doc-html-translate",
        {
            "en": "Windows ebook converter",
            "ru": "Конвертер электронных книг для Windows",
            "uk": "Конвертер електронних книг для Windows",
        },
        "https://serzhyale.github.io/doc-html-translate/",
    ),
    (
        "FileDO",
        {
            "en": "Windows two-panel file manager and CLI",
            "ru": "Двухпанельный файловый менеджер и утилита Windows",
            "uk": "Двопанельний файловий менеджер та утиліта Windows",
        },
        "https://serzhyale.github.io/FileDO/",
    ),
    (
        "STREAMS Player",
        {
            "en": "Windows stream player",
            "ru": "Плеер потоков для Windows",
            "uk": "Плеєр потоків для Windows",
        },
        "https://serzhyale.github.io/StreamsPlayer/",
    ),
    (
        "StreamsPlayer",
        {
            "en": "Android and Wear OS stream player",
            "ru": "Плеер потоков для Android и Wear OS",
            "uk": "Плеєр потоків для Android і Wear OS",
        },
        "https://serzhyale.github.io/StreamsPlayer_Android/",
    ),
    (
        "OneClickRunner",
        {
            "en": "Windows tray launcher",
            "ru": "Лаунчер в трее Windows",
            "uk": "Лаунчер у треї Windows",
        },
        "https://serzhyale.github.io/OneClickRunner/",
    ),
    (
        "Universal Agent Kit",
        {
            "en": "AI-dev methodology",
            "ru": "Методология разработки с ИИ",
            "uk": "Методологія розробки з ШІ",
        },
        "https://serzhyale.github.io/universal-agent-kit/",
    ),
    (
        "DeviceInfo",
        {
            "en": "Android and Wear OS device information",
            "ru": "Информация об устройстве для Android и Wear OS",
            "uk": "Інформація про пристрій для Android і Wear OS",
        },
        "https://serzhyale.github.io/DeviceInfo_Android/",
    ),
    (
        "Tourist",
        {
            "en": "Android and Wear OS hiking kit",
            "ru": "Туристический набор для Android и Wear OS",
            "uk": "Туристичний набір для Android і Wear OS",
        },
        "https://serzhyale.github.io/Tourist_Android/",
    ),
    (
        "Filler",
        {
            "en": "Android and Wear OS storage filler",
            "ru": "Заполнение хранилища для Android и Wear OS",
            "uk": "Заповнення сховища для Android і Wear OS",
        },
        "https://serzhyale.github.io/Filler_Android/",
    ),
    (
        "KnC: Kryvavitsa and the Monster",
        {
            "en": "Turn-based survival puzzle",
            "ru": "Пошаговая головоломка на выживание",
            "uk": "Покрокова головоломка на виживання",
        },
        "https://knc.sza.od.ua/",
    ),
    (
        "SZA Windows Suite",
        {
            "en": "Windows application catalog and installer",
            "ru": "Каталог и установщик приложений Windows",
            "uk": "Каталог і інсталятор застосунків Windows",
        },
        "https://serzhyale.github.io/sza-windows-suite/",
    ),
    (
        "IP Manager",
        {
            "en": "Windows local network device manager",
            "ru": "Менеджер устройств локальной сети для Windows",
            "uk": "Менеджер пристроїв локальної мережі для Windows",
        },
        "https://serzhyale.github.io/internal_IP_manager/",
    ),
    (
        "SZA (hub)",
        {
            "en": "Portfolio",
            "ru": "Портфолио",
            "uk": "Портфоліо",
        },
        "https://sza.od.ua",
    ),
]

COMMON = {
    "en": {
        "lang_attr": "en",
        "sza_lang": "en",
        "prefix": "",
        "rel_root": "",
        "brand": "FastMediaSorter for Web",
        "kicker": "Browser media sorter",
        "guide_nav": "Guide",
        "whats_new_nav": "What's new",
        "privacy_nav": "Privacy",
        "support_nav": "Support",
        "issues_nav": "Issues",
        "home_crumb": "Home",
        "theme_light": "Switch to light theme",
        "theme_dark": "Switch to dark theme",
        "get_btn": "Get started",
        "lang_label": "Language",
        "more_tools": "More tools by SZA",
        "author_label": "Author",
        "contact_label": "Contact",
        "license_label": "MIT License",
        "back_top": "Scroll to top",
        "open_new": ", Open in new window",
    },
    "ru": {
        "lang_attr": "ru",
        "sza_lang": "ru",
        "prefix": "ru/",
        "rel_root": "../",
        "brand": "FastMediaSorter for Web",
        "kicker": "Сортировщик медиа в браузере",
        "guide_nav": "Руководство",
        "whats_new_nav": "Что нового",
        "privacy_nav": "Приватность",
        "support_nav": "Поддержка",
        "issues_nav": "Ошибки (Issues)",
        "home_crumb": "Главная",
        "theme_light": "Включить светлую тему",
        "theme_dark": "Включить тёмную тему",
        "get_btn": "Начать",
        "lang_label": "Язык",
        "more_tools": "Другие программы SZA",
        "author_label": "Автор",
        "contact_label": "Контакт",
        "license_label": "Лицензия MIT",
        "back_top": "Наверх",
        "open_new": ", откроется в новом окне",
    },
    "uk": {
        "lang_attr": "uk",
        "sza_lang": "ua",
        "prefix": "uk/",
        "rel_root": "../",
        "brand": "FastMediaSorter for Web",
        "kicker": "Сортувальник медіа в браузері",
        "guide_nav": "Посібник",
        "whats_new_nav": "Що нового",
        "privacy_nav": "Приватність",
        "support_nav": "Підтримка",
        "issues_nav": "Помилки (Issues)",
        "home_crumb": "Головна",
        "theme_light": "Увімкнути світлу тему",
        "theme_dark": "Увімкнути темну тему",
        "get_btn": "Почати",
        "lang_label": "Мова",
        "more_tools": "Інші програми SZA",
        "author_label": "Автор",
        "contact_label": "Контакт",
        "license_label": "Ліцензія MIT",
        "back_top": "Догори",
        "open_new": ", відкриється в новому вікні",
    },
}


def page_url(locale: str, page: str) -> str:
    prefix = COMMON[locale]["prefix"]
    if page == "index.html":
        return f"{BASE_URL}{prefix}"
    return f"{BASE_URL}{prefix}{page}"


def locale_href(current_locale: str, target_locale: str, page: str) -> str:
    rel = COMMON[current_locale]["rel_root"]
    target_prefix = COMMON[target_locale]["prefix"]
    if page == "index.html":
        return f"{rel}{target_prefix}" if target_prefix else (rel or "./")
    return f"{rel}{target_prefix}{page}"


def pre_paint_script(locale: str, page: str) -> str:
    redirect = ""
    if locale == "en" and page == "index.html":
        redirect = (
            "var ql=q.get('lang')||q.get('l');"
            "var st=null;try{st=localStorage.getItem('sza-lang')}catch(e){}"
            "var ch=ql||st;"
            "if(ch){ch=ch.toLowerCase();if(ch==='ua')ch='uk';"
            "if(ch==='ru'||ch==='uk'){location.replace(ch+'/'+location.hash);return;}}"
        )
    return (
        "<script>\n(function(){\n"
        "  var q=new URLSearchParams(location.search),h=document.documentElement;\n"
        f"  {redirect}\n"
        "  var th=q.get('theme');if(th!=='light'&&th!=='dark'){try{th=localStorage.getItem('sza-theme')}catch(e){}}"
        "if(th!=='light'&&th!=='dark')th=matchMedia('(prefers-color-scheme: light)').matches?'light':'dark';\n"
        "  h.setAttribute('data-theme',th);\n"
        "  var pr=q.get('profile');if(pr!=='pointer'&&pr!=='touch')pr=matchMedia('(pointer: coarse)').matches?'touch':'pointer';\n"
        "  h.setAttribute('data-ui-profile',pr);\n"
        "})();\n</script>"
    )


def json_ld_block(locale: str, page: str, title: str, description: str) -> str:
    lang = COMMON[locale]["lang_attr"]
    url = page_url(locale, page)
    home_url = page_url(locale, "index.html")
    if page == "index.html":
        data: dict[str, object] = {
            "@context": "https://schema.org",
            "@type": "WebApplication",
            "name": "FastMediaSorter for Web",
            "url": url,
            "description": description,
            "applicationCategory": "MultimediaApplication",
            "operatingSystem": "Web",
            "isAccessibleForFree": True,
            "inLanguage": lang,
            "downloadUrl": RELEASES_URL,
            "license": f"{REPO_URL}/blob/main/LICENSE",
            "author": {
                "@type": "Person",
                "name": "SZA",
                "url": "https://sza.od.ua/",
                "sameAs": ["https://github.com/SerZhyAle"],
            },
            "softwareHelp": page_url(locale, "guide.html"),
            "releaseNotes": page_url(locale, "whats-new.html"),
            "privacyPolicy": page_url(locale, "privacy.html"),
            "offers": {"@type": "Offer", "price": "0", "priceCurrency": "USD"},
        }
        if LATEST_RELEASE:
            data["softwareVersion"] = str(LATEST_RELEASE["version"])
            if LATEST_RELEASE["date"]:
                data["dateModified"] = str(LATEST_RELEASE["date"])
        if FIRST_RELEASE and FIRST_RELEASE["date"]:
            data["datePublished"] = str(FIRST_RELEASE["date"])
    else:
        rel_file = SITE / f"{COMMON[locale]['prefix']}{page}"
        data = {
            "@context": "https://schema.org",
            "@type": "WebPage",
            "name": title,
            "description": description,
            "url": url,
            "inLanguage": lang,
            "isPartOf": home_url,
            "dateModified": git_lastmod(rel_file),
            "breadcrumb": {
                "@type": "BreadcrumbList",
                "itemListElement": [
                    {"@type": "ListItem", "position": 1, "name": COMMON[locale]["home_crumb"], "item": home_url},
                    {"@type": "ListItem", "position": 2, "name": title, "item": url},
                ],
            },
        }
    return (
        '<script type="application/ld+json">\n'
        + json.dumps(data, ensure_ascii=False, indent=2)
        + "\n</script>"
    )


def render_head(locale: str, page: str, title: str, description: str) -> str:
    c = COMMON[locale]
    rel = c["rel_root"]
    canon = page_url(locale, page)
    en_url = page_url("en", page)
    ru_url = page_url("ru", page)
    uk_url = page_url("uk", page)
    og_loc = OG_LOCALES[locale]
    alt_og = "\n".join(
        f'<meta property="og:locale:alternate" content="{OG_LOCALES[other]}">'
        for other in ("en", "ru", "uk")
        if other != locale
    )
    return f"""<!DOCTYPE html>
<html lang="{c['lang_attr']}" data-theme="dark">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="light dark">
<title>{html.escape(title)}</title>
<meta name="description" content="{html.escape(description)}">
<link rel="canonical" href="{canon}">
<link rel="alternate" hreflang="en" href="{en_url}">
<link rel="alternate" hreflang="ru" href="{ru_url}">
<link rel="alternate" hreflang="uk" href="{uk_url}">
<link rel="alternate" hreflang="x-default" href="{en_url}">
<meta property="og:title" content="{html.escape(title)}">
<meta property="og:description" content="{html.escape(description)}">
<meta property="og:type" content="website">
<meta property="og:url" content="{canon}">
<meta property="og:locale" content="{og_loc}">
{alt_og}
<meta property="og:image" content="{OG_IMAGE_URL}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="{html.escape(title)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="{html.escape(title)}">
<meta name="twitter:description" content="{html.escape(description)}">
<meta name="twitter:image" content="{OG_IMAGE_URL}">
{json_ld_block(locale, page, title, description)}
<link rel="icon" href="{rel}assets/favicon.ico" sizes="16x16 32x32 48x48">
<link rel="icon" href="{rel}assets/favicon-dark.ico" sizes="16x16 32x32 48x48" media="(prefers-color-scheme: dark)">
<link rel="icon" href="{rel}assets/favicon.svg" type="image/svg+xml" sizes="any">
<link rel="apple-touch-icon" href="{rel}assets/apple-touch-icon.png" sizes="180x180">
<link rel="mask-icon" href="{rel}assets/pinned-tab.svg" color="#0E66CC">
{pre_paint_script(locale, page)}
<link rel="stylesheet" href="{rel}styles/fonts.css">
<link rel="stylesheet" href="{rel}styles/sza-kit.css">
<style>
  body{{padding-bottom:4rem}}
  .wrap{{padding:0 var(--gutter);position:relative;z-index:1}}
  .cards{{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,18rem),1fr));gap:1rem;margin:1rem 0 1.5rem}}
  .card{{border:1px solid var(--border);border-radius:var(--radius-sm);padding:1rem;background:var(--card)}}
  .card h2,.card h3{{margin-top:0;font-size:1.05rem}}
  .card p:last-child{{margin-bottom:0}}
  .caveat{{color:var(--muted);font-size:.9rem;margin-top:.5rem}}
  .demo-video{{display:block;width:100%;max-width:960px;height:auto;border:1px solid var(--border);border-radius:var(--radius-sm);background:#0d1320;margin:.75rem 0}}
  .release-facts{{border:1px solid var(--border);border-radius:var(--radius-sm);padding:.85rem 1rem;background:var(--card);margin:1rem 0}}
  .release-facts p{{margin:.35rem 0}}
  .sha-code{{word-break:break-all;font-size:.82rem}}
  .table-wrap{{overflow-x:auto;margin:1rem 0}}
  table{{width:100%;border-collapse:collapse;font-size:.92rem}}
  th,td{{text-align:left;padding:.55rem .7rem;border-bottom:1px solid var(--border);vertical-align:top}}
  th{{color:var(--text-2);font-family:var(--font-heading)}}
  .inline-mark{{width:20px;height:20px;vertical-align:text-bottom;margin-inline-end:.35rem}}
  .product-icon{{color-scheme:dark}}
  html[data-theme="light"] .product-icon{{color-scheme:light}}
  .footer-meta{{display:flex;flex-wrap:wrap;gap:.5rem 1.2rem;align-items:center;color:var(--muted);font-size:.9rem}}
  .footer-meta a{{color:inherit}}
</style>
</head>"""


def render_header(locale: str, page: str, is_landing: bool) -> str:
    c = COMMON[locale]
    home_href = locale_href(locale, locale, "index.html")
    ru_href = locale_href(locale, "ru", page)
    en_href = locale_href(locale, "en", page)
    uk_href = locale_href(locale, "uk", page)
    cta = f'<a class="btn btn-primary" href="#get">{html.escape(c["get_btn"])}</a>' if is_landing else ""
    return f"""<header class="site-header">
  <a class="brand" href="{home_href}">{html.escape(c['brand'])}</a>
  <a class="btn btn-ghost" href="guide.html">{html.escape(c['guide_nav'])}</a>
  <div class="seg" role="group" aria-label="{html.escape(c['lang_label'])}">
    <a href="{ru_href}" data-set-lang="ru" aria-pressed="{'true' if locale == 'ru' else 'false'}">RU</a><a href="{en_href}" data-set-lang="en" aria-pressed="{'true' if locale == 'en' else 'false'}">EN</a><a href="{uk_href}" data-set-lang="ua" aria-pressed="{'true' if locale == 'uk' else 'false'}">UA</a>
  </div>
  <button type="button" class="theme-btn" id="themeBtn" aria-label="{html.escape(c['theme_light'])}" title="{html.escape(c['theme_light'])}"><span class="gi gi-theme" aria-hidden="true"></span></button>
  {cta}
</header>"""


def render_footer(locale: str, is_landing: bool) -> str:
    c = COMMON[locale]
    grid_html = ""
    if is_landing:
        links = "\n".join(
            f'      <a href="{url}"><b>{html.escape(tool)}</b><span>{html.escape(types[locale])}</span></a>'
            for tool, types, url in FAMILY_ROWS
        )
        grid_html = f"""  <section aria-label="{html.escape(c['more_tools'])}">
    <h2>{html.escape(c['more_tools'])}</h2>
    <div class="tools-grid">
{links}
    </div>
  </section>"""
    return f"""<footer class="site-footer wrap">
{grid_html}
  <div class="footer-meta">
    <span>{html.escape(c['author_label'])}: <a href="https://sza.od.ua">SZA</a></span>
    <a href="https://github.com/SerZhyAle">GitHub: SerZhyAle</a>
    <span>{html.escape(c['contact_label'])}: <a href="mailto:sza@ukr.net?subject=FastMediaSorter%20for%20Web">sza@ukr.net</a></span>
    <a href="{ISSUES_URL}">{html.escape(c['issues_nav'])}</a>
    <a href="privacy.html">{html.escape(c['privacy_nav'])}</a>
    <a href="guide.html">{html.escape(c['guide_nav'])}</a>
    <a href="whats-new.html">{html.escape(c['whats_new_nav'])}</a>
    <a href="support.html">{html.escape(c['support_nav'])}</a>
    <a href="{REPO_URL}/blob/main/LICENSE">{html.escape(c['license_label'])}</a>
  </div>
</footer>
<button type="button" class="to-top show" id="toTop" aria-label="{html.escape(c['back_top'])}" title="{html.escape(c['back_top'])}"><span class="gi gi-top" aria-hidden="true"></span></button>
<script>
(function(){{
  var h=document.documentElement;
  document.querySelectorAll('[data-set-lang]').forEach(function(a){{
    a.addEventListener('click',function(){{try{{localStorage.setItem('sza-lang',a.getAttribute('data-set-lang'))}}catch(e){{}}}});
  }});
  var tb=document.getElementById('themeBtn');
  function syncThemeLabel(){{
    var label=h.getAttribute('data-theme')==='light'?{json.dumps(c['theme_dark'], ensure_ascii=True)}:{json.dumps(c['theme_light'], ensure_ascii=True)};
    tb.setAttribute('aria-label',label);tb.setAttribute('title',label);
  }}
  if(tb)syncThemeLabel();
  if(tb)tb.addEventListener('click',function(){{
    var n=h.getAttribute('data-theme')==='light'?'dark':'light';
    h.setAttribute('data-theme',n);
    syncThemeLabel();
    try{{localStorage.setItem('sza-theme',n)}}catch(e){{}}
  }});
  var tt=document.getElementById('toTop');
  if(tt)tt.addEventListener('click',function(){{window.scrollTo({{top:0,behavior:'smooth'}})}});
}})();
</script>
</body>
</html>"""


LANDING_COPY = {
    "en": {
        "title": "FastMediaSorter for Web - Browser media sorter",
        "desc": "Browse, play, sort media into folders and join your Media Exchange Server in the browser on macOS, Linux, ChromeOS, iOS and iPadOS.",
        "h1": "Browse, sort and exchange media in your browser.",
        "lead": "FastMediaSorter for Web brings browsing, playback, quick folder sorting and Media Exchange Server access to your browser on systems where the native programs do not run.",
        "audience": "Built for macOS, Linux, ChromeOS, iOS, iPadOS and anyone who cannot install a native program.",
        "demo_h2": "Quick demo",
        "demo_caption": "Silent walkthrough: opening local images, stepping through the viewer, switching grid and list views, context help on F1, the exchange account screen and Settings -> About.",
        "demo_fallback": "Your browser cannot play the inline MP4 clip.",
        "ver_label": "Latest release",
        "dl_bundle_prefix": "Download",
        "sums_label": "SHA256SUMS.txt",
        "whats_new_btn": "What's new",
        "cards": [
            ("Browse and play local media", "Open a local folder to view photos, play video and audio, and run a slideshow with music from a separate folder."),
            ("Sort into destination folders", "Assign up to ten destination folders and press 1 to 9 or 0 to move the open file and advance to the next one. Same-name files are never overwritten.", "Moving files to destination folders works in Chrome and Edge on desktop; in other browsers the control stays visible and disabled with the reason beside it."),
            ("Exchange account and clipboard", "Join your account as one more device on a Media Exchange Server: register from an invitation link, view devices and folders, receive broadcasts and share the clipboard."),
            ("External control", "Send commands offered by a device on your account. Confirm before sending data-changing, power or terminal commands."),
            ("Server administration and diagnostics", "Run Media Exchange Server administration from the browser and export a local diagnostic ZIP report on request with no file names, passwords or keys."),
            ("Read and translate text in pictures", "Press T on a picture to read its text and lay the translation over it in the picture's own colours, or turn a photo or screenshot into text and save it as .txt. Recognition and translation run on your device.", "English, Russian and Ukrainian language packs download when you ask; the privacy page names their hosts."),
        ],
        "get_h2": "Get started",
        "get_steps": [
            "Open the latest release bundle from GitHub Releases or serve the static <code>web/</code> folder from your Media Exchange Server (<code>webDir</code>) or any HTTPS static host.",
            "Open the app in Chrome, Edge, Firefox, Safari or Samsung Internet.",
            "Choose a local folder to browse and sort, or paste an invitation link to connect to your exchange account.",
        ],
        "dl_btn": "GitHub Releases",
        "src_btn": "Source on GitHub",
        "feat_h2": "Features and compatibility",
        "g1_title": "Local media, sorting and slideshow",
        "g1_body": "<p>Open any folder of images, animated images, video or audio directly in the browser. Run a timed slideshow while keeping the screen awake where Wake Lock is supported.</p><p>In Chrome and Edge on desktop, select up to ten destination folders and sort files with keys <code>1</code> to <code>9</code> and <code>0</code>.</p>",
        "g2_title": "Exchange account and Media Exchange Server",
        "g2_body": f'<p>The browser speaks the shared <code>DEVICE-EXCHANGE</code> protocol. Your device private key never leaves the browser, and sealed content cannot be read by the server. Connecting an exchange account is distinct from installing the Windows program\'s local SFTP folder sharing: the account lives on a Media Exchange Server that its owner runs, the browser has no SFTP of its own, and no Windows installation is required to use this web app.</p><p>Read more on the shared <a href="{PORTAL_URL}">Media exchange between your devices</a> portal and the <a href="{SERVER_PAGE_URL}"><img class="inline-mark" src="assets/exchange-mark-small.svg" width="20" height="20" alt="">Media Exchange Server</a> page.</p>',
        "g3_title": "Browser support floor",
        "g3_headers": ("Engine / Browser", "Browse & view", "Play audio & video", "Sort to folders (1-9, 0)", "Exchange & admin"),
        "g3_rows": [
            ("Chrome / Edge (desktop)", "Supported", "Supported", "Supported", "Supported"),
            ("Chrome / Samsung Internet (Android)", "Supported", "Supported", "Visible, disabled (no directory write access)", "Supported"),
            ("Firefox (desktop, ESR, Android)", "Supported", "Supported", "Visible, disabled (no directory write access)", "Supported"),
            ("Safari (macOS, iOS, iPadOS)", "Supported", "Supported", "Visible, disabled (no directory write access)", "Supported"),
        ],
        "g4_title": "Native family programs",
        "g4_body": f'<p>Functions that require the operating system itself - listening on a port, running after the tab closes, raw sockets or watch pairing - stay with the native programs: <a href="{FMS_A_URL}">Fast Media Sorter &amp; Organizer</a> (Android) and <a href="{FMS_WIN_URL}">Fast Media Sorter &amp; Sharing for Windows</a> (Windows) - Media and file manager for Windows: sort photos and videos with one key. It installs as four optional parts - a media and file manager, local SFTP folder sharing, scheduled file operations and a Media Exchange Server you run yourself - starting with the manager or with the folder-sharing server, neither needing the other; the exchange server is not in any published package, and no Windows installation is required to use this web app. The Windows program\'s own page names its install choices.</p>',
        "docs_h2": "Documentation and support",
        "docs_links": [("guide.html", "Quick-start guide"), ("whats-new.html", "What's new"), ("privacy.html", "Privacy & permissions"), ("support.html", "Support & compatibility")],
    },
    "ru": {
        "title": "FastMediaSorter for Web - Сортировщик медиа в браузере",
        "desc": "Просматривайте, воспроизводите и сортируйте медиа по папкам в браузере и подключайтесь к Media Exchange Server без установки программы.",
        "h1": "Просматривайте, сортируйте и обменивайтесь медиа в браузере.",
        "lead": "FastMediaSorter for Web приносит просмотр, воспроизведение, быструю сортировку по папкам и доступ к Media Exchange Server в браузер для систем, где не работают нативные программы.",
        "audience": "Для macOS, Linux, ChromeOS, iOS, iPadOS и всех, кто не может установить нативную программу.",
        "demo_h2": "Краткая демонстрация",
        "demo_caption": "Ролик без звука: открытие локальных изображений, просмотр, переключение сетки и списка, контекстная справка по F1, экран учётной записи обмена и раздел «О программе».",
        "demo_fallback": "Ваш браузер не воспроизводит встроенный ролик MP4.",
        "ver_label": "Последний релиз",
        "dl_bundle_prefix": "Скачать",
        "sums_label": "SHA256SUMS.txt",
        "whats_new_btn": "Что нового",
        "cards": [
            ("Просмотр и воспроизведение локальных медиа", "Откройте локальную папку, чтобы смотреть фото, воспроизводить видео и аудио и запускать слайд-шоу с музыкой из отдельной папки."),
            ("Сортировка по папкам назначения", "Выберите до десяти папок назначения и нажимайте 1-9 или 0, чтобы переместить открытый файл и перейти к следующему. Файлы с тем же именем не перезаписываются.", "Перемещение файлов в папки назначения работает в Chrome и Edge на компьютере; в остальных браузерах элемент остаётся видимым и отключённым с указанием причины."),
            ("Учётная запись обмена и буфер", "Подключите браузер как ещё одно устройство к Media Exchange Server: регистрируйтесь по приглашению, смотрите устройства и папки, принимайте трансляции и используйте общий буфер."),
            ("Внешнее управление", "Отправляйте команды, доступные на устройстве вашего аккаунта. Подтвердите отправку команд изменения данных, питания или терминала."),
            ("Администрирование сервера и диагностика", "Управляйте сервером Media Exchange Server из браузера и сохраняйте локальный ZIP-отчёт диагностики без имён файлов, паролей и ключей."),
            ("Распознавание и перевод текста на изображениях", "Нажмите T на изображении, чтобы прочитать текст и наложить перевод поверх него в цветах самого изображения, или превратите фото либо снимок экрана в текст и сохраните его в .txt. Распознавание и перевод выполняются на вашем устройстве.", "Языковые пакеты для английского, русского и украинского загружаются по вашему запросу; их адреса названы на странице приватности."),
        ],
        "get_h2": "Начало работы",
        "get_steps": [
            "Скачайте последний релизный архив в GitHub Releases или раздавайте статическую папку <code>web/</code> с вашего Media Exchange Server (<code>webDir</code>) либо любого статического HTTPS-хостинга.",
            "Откройте приложение в Chrome, Edge, Firefox, Safari или Samsung Internet.",
            "Выберите локальную папку для просмотра и сортировки или откройте ссылку-приглашение для входа в учётную запись обмена.",
        ],
        "dl_btn": "GitHub Releases",
        "src_btn": "Исходный код на GitHub",
        "feat_h2": "Возможности и совместимость",
        "g1_title": "Локальные медиа, сортировка и слайд-шоу",
        "g1_body": "<p>Открывайте папки с изображениями, анимацией, видео и аудио прямо в браузере. Запускайте слайд-шоу с удержанием экрана там, где поддерживается Wake Lock.</p><p>В Chrome и Edge на компьютере выберите до десяти папок назначения и сортируйте файлы клавишами <code>1</code>-<code>9</code> и <code>0</code>.</p>",
        "g2_title": "Учётная запись обмена и Media Exchange Server",
        "g2_body": f'<p>Браузер работает по общему протоколу <code>DEVICE-EXCHANGE</code>. Закрытый ключ устройства никогда не покидает браузер, а сервер не может прочитать зашифрованное содержимое. Подключение учётной записи обмена - не то же самое, что локальная раздача папок по SFTP в программе для Windows: учётная запись живет на Media Exchange Server, который держит его владелец, у браузера нет своего SFTP, и для работы этого веб-приложения не нужна никакая установка на Windows.</p><p>Подробнее на общем портале <a href="{PORTAL_URL}">Обмен медиа между устройствами</a> и странице <a href="{SERVER_PAGE_URL}"><img class="inline-mark" src="../assets/exchange-mark-small.svg" width="20" height="20" alt="">Media Exchange Server</a>.</p>',
        "g3_title": "Поддерживаемые браузеры",
        "g3_headers": ("Движок / Браузер", "Просмотр", "Аудио и видео", "Сортировка в папки (1-9, 0)", "Обмен и админ"),
        "g3_rows": [
            ("Chrome / Edge (компьютер)", "Поддерживается", "Поддерживается", "Поддерживается", "Поддерживается"),
            ("Chrome / Samsung Internet (Android)", "Поддерживается", "Поддерживается", "Видимо, отключено (нет записи в папку)", "Поддерживается"),
            ("Firefox (компьютер, ESR, Android)", "Поддерживается", "Поддерживается", "Видимо, отключено (нет записи в папку)", "Поддерживается"),
            ("Safari (macOS, iOS, iPadOS)", "Поддерживается", "Поддерживается", "Видимо, отключено (нет записи в папку)", "Поддерживается"),
        ],
        "g4_title": "Нативные программы семейства",
        "g4_body": f'<p>Функции, требующие самой операционной системы - прослушивание порта, работа после закрытия вкладки, прямые сокеты или связь с часами - остаются в нативных программах: <a href="{FMS_A_URL}">Fast Media Sorter &amp; Organizer</a> (Android) и <a href="{FMS_WIN_URL}">Fast Media Sorter &amp; Sharing for Windows</a> (Windows) - Медиа- и файловый менеджер для Windows: сортировка фото и видео одной клавишей. Она ставится как четыре необязательные части - медиа- и файловый менеджер, локальная раздача папок по SFTP, операции с файлами по расписанию и Media Exchange Server, который вы держите сами - начиная с менеджера или с сервера раздачи папок, и ни одной из них не нужна другая; сервер обмена не входит ни в один опубликованный пакет, и для работы этого веб-приложения не нужна никакая установка на Windows. Свою страницу с вариантами установки называет сама программа для Windows.</p>',
        "docs_h2": "Документация и поддержка",
        "docs_links": [("guide.html", "Руководство"), ("whats-new.html", "Что нового"), ("privacy.html", "Приватность и разрешения"), ("support.html", "Поддержка и совместимость")],
    },
    "uk": {
        "title": "FastMediaSorter for Web - Сортувальник медіа в браузері",
        "desc": "Переглядайте, відтворюйте та сортуйте медіа за теками у браузері та під'єднуйтеся до Media Exchange Server без встановлення програми.",
        "h1": "Переглядайте, сортуйте та обмінюйтеся медіа в браузері.",
        "lead": "FastMediaSorter for Web приносить перегляд, відтворення, швидке сортування за теками та доступ до Media Exchange Server у браузер для систем, де не працюють нативні програми.",
        "audience": "Для macOS, Linux, ChromeOS, iOS, iPadOS та всіх, хто не може встановити нативну програму.",
        "demo_h2": "Коротка демонстрація",
        "demo_caption": "Відео без звуку: відкриття локальних зображень, перегляд, перемикання сітки та списку, контекстна довідка за F1, екран облікового запису обміну та розділ «Про програму».",
        "demo_fallback": "Ваш браузер не відтворює вбудоване відео MP4.",
        "ver_label": "Останній реліз",
        "dl_bundle_prefix": "Завантажити",
        "sums_label": "SHA256SUMS.txt",
        "whats_new_btn": "Що нового",
        "cards": [
            ("Перегляд і відтворення локальних медіа", "Відкрийте локальну теку, щоб переглядати фото, відтворювати відео й аудіо та запускати слайдшоу з музикою з окремої теки."),
            ("Сортування за теками призначення", "Виберіть до десяти тек призначення і натискайте 1-9 або 0, щоб перемістити відкритий файл і перейти до наступного. Файли з тим самим іменем не перезаписуються.", "Переміщення файлів до тек призначення працює в Chrome та Edge на комп'ютері; в інших браузерах елемент лишається видимим і вимкненим із зазначенням причини."),
            ("Обліковий запис обміну та буфер", "Під'єднайте браузер як ще один пристрій до Media Exchange Server: реєструйтеся за запрошенням, переглядайте пристрої й теки, приймайте трансляції та користуйтеся спільним буфером."),
            ("Зовнішнє керування", "Надсилайте команди, доступні на пристрої вашого акаунта. Підтвердьте надсилання команд зміни даних, живлення чи термінала."),
            ("Адміністрування сервера та діагностика", "Керуйте сервером Media Exchange Server із браузера та зберігайте локальний ZIP-звіт діагностики без імен файлів, паролів і ключів."),
            ("Розпізнавання та переклад тексту на зображеннях", "Натисніть T на зображенні, щоб прочитати текст і накласти переклад поверх нього в кольорах самого зображення, або перетворіть фото чи знімок екрана на текст і збережіть його у .txt. Розпізнавання та переклад виконуються на вашому пристрої.", "Мовні пакети для англійської, російської та української завантажуються на ваш запит; їхні адреси названо на сторінці приватності."),
        ],
        "get_h2": "Початок роботи",
        "get_steps": [
            "Завантажте останній релізний архів у GitHub Releases або роздавайте статичну теку <code>web/</code> з вашого Media Exchange Server (<code>webDir</code>) чи будь-якого статичного HTTPS-хостингу.",
            "Відкрийте застосунок у Chrome, Edge, Firefox, Safari або Samsung Internet.",
            "Виберіть локальну теку для перегляду й сортування або відкрийте посилання-запрошення для входу в обліковий запис обміну.",
        ],
        "dl_btn": "GitHub Releases",
        "src_btn": "Вихідний код на GitHub",
        "feat_h2": "Можливості та сумісність",
        "g1_title": "Локальні медіа, сортування та слайд-шоу",
        "g1_body": "<p>Відкривайте теки із зображеннями, анімацією, відео та аудіо безпосередньо в браузері. Запускайте слайд-шоу з утриманням екрана там, де підтримується Wake Lock.</p><p>У Chrome та Edge на комп'ютері виберіть до десяти тек призначення та сортуйте файли клавішами <code>1</code>-<code>9</code> і <code>0</code>.</p>",
        "g2_title": "Обліковий запис обміну та Media Exchange Server",
        "g2_body": f'<p>Браузер працює за спільним протоколом <code>DEVICE-EXCHANGE</code>. Закритий ключ пристрою ніколи не залишає браузер, а сервер не може прочитати зашифрований вміст. Під&#x27;єднання облікового запису обміну - не те саме, що локальна роздача тек через SFTP у програмі для Windows: обліковий запис живе на Media Exchange Server, який тримає його власник, у браузера немає власного SFTP, і для роботи цього вебзастосунку не потрібна жодна установка на Windows.</p><p>Докладніше на спільному порталі <a href="{PORTAL_URL}">Обмін медіа між пристроями</a> та сторінці <a href="{SERVER_PAGE_URL}"><img class="inline-mark" src="../assets/exchange-mark-small.svg" width="20" height="20" alt="">Media Exchange Server</a>.</p>',
        "g3_title": "Підтримувані браузери",
        "g3_headers": ("Рушій / Браузер", "Перегляд", "Аудіо та відео", "Сортування в теки (1-9, 0)", "Обмін і адмін"),
        "g3_rows": [
            ("Chrome / Edge (комп'ютер)", "Підтримується", "Підтримується", "Підтримується", "Підтримується"),
            ("Chrome / Samsung Internet (Android)", "Підтримується", "Підтримується", "Видимо, вимкнено (немає запису в теку)", "Підтримується"),
            ("Firefox (комп'ютер, ESR, Android)", "Підтримується", "Підтримується", "Видимо, вимкнено (немає запису в теку)", "Підтримується"),
            ("Safari (macOS, iOS, iPadOS)", "Підтримується", "Підтримується", "Видимо, вимкнено (немає запису в теку)", "Підтримується"),
        ],
        "g4_title": "Нативні програми сімейства",
        "g4_body": f'<p>Функції, що потребують самої операційної системи - прослуховування порту, робота після закриття вкладки, прямі сокети чи зв\'язок із годинником - залишаються в нативних програмах: <a href="{FMS_A_URL}">Fast Media Sorter &amp; Organizer</a> (Android) і <a href="{FMS_WIN_URL}">Fast Media Sorter &amp; Sharing for Windows</a> (Windows) - Медіа- та файловий менеджер для Windows: сортування фото й відео однією клавішею. Вона встановлюється як чотири необов\'язкові частини - медіа- та файловий менеджер, локальна роздача тек через SFTP, операції з файлами за розкладом і Media Exchange Server, який ви тримаєте самі - починаючи з менеджера або з сервера роздачі тек, і жодна з них не потребує іншої; сервер обміну не входить до жодного опублікованого пакета, і для роботи цього вебзастосунку не потрібна жодна установка на Windows. Свою сторінку з варіантами установки називає сама програма для Windows.</p>',
        "docs_h2": "Документація та підтримка",
        "docs_links": [("guide.html", "Посібник"), ("whats-new.html", "Що нового"), ("privacy.html", "Приватність і дозволи"), ("support.html", "Підтримка та сумісність")],
    },
}


def render_landing(locale: str) -> str:
    c = COMMON[locale]
    d = LANDING_COPY[locale]
    rel = c["rel_root"]
    cards_html = []
    for item in d["cards"]:
        title, body = item[0], item[1]
        caveat = f'<p class="caveat">{html.escape(item[2])}</p>' if len(item) > 2 else ""
        cards_html.append(f'    <article class="card"><h2>{html.escape(title)}</h2><p>{html.escape(body)}</p>{caveat}</article>')
    steps_html = "\n".join(f"      <li>{s}</li>" for s in d["get_steps"])
    th_html = "".join(f"<th>{html.escape(h)}</th>" for h in d["g3_headers"])
    tr_html = "\n".join(
        "          <tr>" + "".join(f"<td>{html.escape(cell)}</td>" for cell in row) + "</tr>"
        for row in d["g3_rows"]
    )
    doc_btns = "\n".join(
        f'      <a class="btn" href="{href}">{html.escape(label)}</a>' for href, label in d["docs_links"]
    )
    release_facts_html = ""
    if LATEST_RELEASE:
        ver = str(LATEST_RELEASE["version"])
        rdate = str(LATEST_RELEASE["date"])
        asset_name = str(LATEST_RELEASE["asset_name"])
        asset_url = str(LATEST_RELEASE["asset_url"])
        sums_url = str(LATEST_RELEASE["sums_url"])
        size_label = str(LATEST_RELEASE["size_label"])
        size_part = f" ({size_label})" if size_label else ""
        sha_val = str(LATEST_RELEASE["sha256"])
        sha_line = (
            f'      <p class="caveat">SHA-256: <code class="sha-code">{html.escape(sha_val)}</code> '
            f'(<a href="{html.escape(sums_url)}" target="_blank" rel="noopener noreferrer">{html.escape(d["sums_label"])}'
            f'<span class="sr">{html.escape(c["open_new"])}</span></a>)</p>\n'
            if sha_val else ""
        )
        release_facts_html = (
            '    <div class="release-facts">\n'
            f'      <p><strong>{html.escape(d["ver_label"])}:</strong> <code>{html.escape(ver)}</code> - {html.escape(rdate)}</p>\n'
            f'      <div class="btn-row">\n'
            f'        <a class="btn btn-primary" href="{html.escape(asset_url)}" target="_blank" rel="noopener noreferrer"><span>{html.escape(d["dl_bundle_prefix"])} {html.escape(asset_name)}{html.escape(size_part)}</span><span class="gi gi-external gi-mirror" aria-hidden="true"></span><span class="sr">{html.escape(c["open_new"])}</span></a>\n'
            f'        <a class="btn" href="whats-new.html">{html.escape(d["whats_new_btn"])}</a>\n'
            f'      </div>\n'
            f'{sha_line}'
            '    </div>\n'
        )
    body = f"""<body>
<div class="bg-blobs"><div class="blob blob-1"></div><div class="blob blob-2"></div><div class="blob blob-3"></div></div>
{render_header(locale, "index.html", is_landing=True)}
<main class="wrap">
  <section class="hero">
    <div class="identity">
      <img class="product-icon" src="{rel}assets/icon.svg" width="104" height="104" alt="">
      <div>
        <p class="product-name">{html.escape(c['brand'])}</p>
        <p class="kicker">{html.escape(c['kicker'])}</p>
      </div>
    </div>
    <h1>{html.escape(d['h1'])}</h1>
    <p class="lead">{html.escape(d['lead'])}</p>
    <p class="caveat">{html.escape(d['audience'])}</p>
  </section>

  <section class="cards" aria-label="Scenarios">
{chr(10).join(cards_html)}
  </section>

  <section id="demo">
    <h2>{html.escape(d['demo_h2'])}</h2>
    <video class="demo-video" controls muted playsinline preload="metadata" width="960" height="540" poster="{rel}assets/demo-poster.png">
      <source src="{rel}assets/demo.mp4" type="video/mp4">
      {html.escape(d['demo_fallback'])}
    </video>
    <p class="caveat">{html.escape(d['demo_caption'])}</p>
  </section>

  <section id="get">
    <h2>{html.escape(d['get_h2'])}</h2>
{release_facts_html}    <ol>
{steps_html}
    </ol>
    <div class="btn-row">
      <a class="btn btn-primary" href="{RELEASES_URL}" target="_blank" rel="noopener noreferrer"><span>{html.escape(d['dl_btn'])}</span><span class="gi gi-external gi-mirror" aria-hidden="true"></span><span class="sr">{html.escape(c['open_new'])}</span></a>
      <a class="btn" href="{REPO_URL}" target="_blank" rel="noopener noreferrer"><span>{html.escape(d['src_btn'])}</span><span class="gi gi-external gi-mirror" aria-hidden="true"></span><span class="sr">{html.escape(c['open_new'])}</span></a>
    </div>
  </section>

  <section>
    <h2>{html.escape(d['feat_h2'])}</h2>
    <details class="sec" open><summary><span class="secnum">01</span><span>{html.escape(d['g1_title'])}</span></summary>
      {d['g1_body']}
    </details>
    <details class="sec" open><summary><span class="secnum">02</span><span>{html.escape(d['g2_title'])}</span></summary>
      {d['g2_body']}
    </details>
    <details class="sec"><summary><span class="secnum">03</span><span>{html.escape(d['g3_title'])}</span></summary>
      <div class="table-wrap">
        <table>
          <thead><tr>{th_html}</tr></thead>
          <tbody>
{tr_html}
          </tbody>
        </table>
      </div>
    </details>
    <details class="sec"><summary><span class="secnum">04</span><span>{html.escape(d['g4_title'])}</span></summary>
      {d['g4_body']}
    </details>
  </section>

  <section>
    <h2>{html.escape(d['docs_h2'])}</h2>
    <div class="btn-row">
{doc_btns}
    </div>
  </section>
</main>
{render_footer(locale, is_landing=True)}"""
    return render_head(locale, "index.html", d["title"], d["desc"]) + "\n" + body


CHILD_COPY = {
    "privacy.html": {
        "en": {
            "title": "Privacy & permissions - FastMediaSorter for Web",
            "desc": "Browser permissions, local storage and network addresses used by FastMediaSorter for Web.",
            "h1": "Privacy and browser permissions",
            "intro": "FastMediaSorter for Web runs locally in your browser with no telemetry, no analytics and no advertising.",
            "sections": [
                ("Browser permissions", [
                    "<strong>Read local folder</strong> (<code>showDirectoryPicker</code> read mode): requested when you choose a folder to browse or play music, or restore access to a saved music folder. A supported browser stores the music folder handle in IndexedDB on this device.",
                    "<strong>Move to destination folders</strong> (<code>showDirectoryPicker</code> readwrite mode): requested on Chrome and Edge desktop only when you bind destination folders for sorting.",
                    "<strong>Clipboard</strong> (<code>navigator.clipboard.writeText</code>): used only when you press a copy button.",
                    "<strong>Screen Wake Lock</strong> (<code>navigator.wakeLock</code>): requested only while a slideshow is running.",
                    "<strong>Local storage</strong> (<code>localStorage</code>): stores your interface language, theme, preferences and destination folder list on this device.",
                    "<strong>Secure containers and source PINs</strong> (IndexedDB and memory): suite-1 <code>.fd-sec</code> viewing, packing and unpacking run locally inside the browser; an optional tab-only viewing password lives only in tab memory and clears on refusal, idle timeout, reload or navigation. Optional saved-source PINs store salted PBKDF2-SHA-256 verifiers in local IndexedDB (<code>fms-web-source-pins</code>) and are excluded from logs, diagnostic reports and settings backups.",
                    "<strong>Language packs</strong> (IndexedDB): the recognition and translation packs you download or import stay in local IndexedDB (<code>fms-web-ocr-packs</code>) until you remove them. Removing a pack keeps your files, results and language choices.",
                ]),
                ("Network addresses", [
                    "The product site and local media mode make no third-party network requests.",
                    "When you connect an exchange account, the browser communicates over HTTPS/WSS exclusively with the Media Exchange Server address you entered or opened from an invitation.",
                    "In the Internet streams screen, an explicit catalog update downloads the STREAM-BANK archive from <code>raw.githubusercontent.com</code>, and user-initiated playback, live ICY metadata, playlist URL import and MP4 saving contact only the selected stream or playlist host and its required resources under browser CORS and TLS rules.",
                    "On the OCR and translation screen, a language pack download you start fetches pinned model files from <code>raw.githubusercontent.com</code> (recognition, Tesseract <code>tessdata_fast</code> 4.1.0) or <code>firefox-settings-attachments.cdn.mozilla.net</code> (Mozilla translation models), or from a folder on the same site that you name, without cookies or a referrer, and checks each file against its SHA-256 digest before use. The host learns your connection address and the pack requested; pictures and recognized or translated text are processed on this device and never sent.",
                    "Your device private key stays inside the browser and is never sent to the server, logged or exported.",
                ]),
                ("Diagnostic report", [
                    "The About screen can create a local diagnostic ZIP archive on request. It contains browser capabilities, page settings and the current visit log, with no file names, folder names, passwords, tokens or private keys.",
                ]),
            ],
        },
        "ru": {
            "title": "Приватность и разрешения - FastMediaSorter for Web",
            "desc": "Разрешения браузера, локальное хранилище и сетевые адреса, используемые FastMediaSorter for Web.",
            "h1": "Приватность и разрешения браузера",
            "intro": "FastMediaSorter for Web работает локально в вашем браузере без телеметрии, аналитики и рекламы.",
            "sections": [
                ("Разрешения браузера", [
                    "<strong>Чтение локальной папки</strong> (<code>showDirectoryPicker</code>, режим чтения): запрашивается при выборе папки для просмотра или музыки либо восстановлении доступа к сохранённой папке с музыкой. Поддерживающий браузер сохраняет её дескриптор в IndexedDB на этом устройстве.",
                    "<strong>Перемещение в папки назначения</strong> (<code>showDirectoryPicker</code>, режим чтения и записи): запрашивается в Chrome и Edge на компьютере только при выборе папок сортировки.",
                    "<strong>Буфер обмена</strong> (<code>navigator.clipboard.writeText</code>): используется только при нажатии кнопки копирования.",
                    "<strong>Удержание экрана</strong> (<code>navigator.wakeLock</code>): запрашивается только во время работы слайд-шоу.",
                    "<strong>Локальное хранилище</strong> (<code>localStorage</code>): хранит язык интерфейса, тему, настройки и список папок назначения на этом устройстве.",
                    "<strong>Защищённые контейнеры и PIN источников</strong> (IndexedDB и память): открытие, упаковка и распаковка <code>.fd-sec</code> (suite 1) выполняются локально в браузере; необязательный пароль вкладки хранится только в её памяти и сбрасывается при ошибке, тайм-ауте, перезагрузке или переходе. Для локального PIN сохранённой папки в IndexedDB (<code>fms-web-source-pins</code>) хранятся только солёные верификаторы PBKDF2-SHA-256, не попадающие в журналы, диагностику и резервные копии.",
                    "<strong>Языковые пакеты</strong> (IndexedDB): загруженные или импортированные вами пакеты распознавания и перевода хранятся в локальной IndexedDB (<code>fms-web-ocr-packs</code>), пока вы их не удалите. Удаление пакета сохраняет ваши файлы, результаты и выбор языков.",
                ]),
                ("Сетевые адреса", [
                    "Страница продукта и режим локальных файлов не выполняют сторонних сетевых запросов.",
                    "При подключении учётной записи обмена браузер общается по HTTPS/WSS только с тем адресом Media Exchange Server, который вы ввели или открыли из приглашения.",
                    "На экране «Интернет-потоки» явное обновление каталога загружает архив STREAM-BANK с <code>raw.githubusercontent.com</code>, а запускаемые пользователем воспроизведение, метаданные ICY, импорт плейлиста по URL и сохранение в MP4 обращаются только к выбранному источнику потока или плейлиста и его ресурсам по правилам CORS и TLS браузера.",
                    "На экране «Распознавание и перевод» начатая вами загрузка языкового пакета получает закреплённые файлы моделей с <code>raw.githubusercontent.com</code> (распознавание, Tesseract <code>tessdata_fast</code> 4.1.0) или <code>firefox-settings-attachments.cdn.mozilla.net</code> (модели перевода Mozilla) либо из указанной вами папки на том же сайте, без cookie и без referrer, и проверяет каждый файл по его SHA-256 перед использованием. Источник узнаёт адрес вашего подключения и запрошенный пакет; изображения и распознанный или переведённый текст обрабатываются на этом устройстве и никуда не отправляются.",
                    "Закрытый ключ устройства остаётся в браузере и никогда не отправляется на сервер, не попадает в журнал и экспорт.",
                ]),
                ("Отчёт диагностики", [
                    "Экран «О программе» может создать локальный ZIP-архив диагностики по вашему нажатию. В нём содержатся сведения о возможностях браузера, настройках и журнале текущего визита, без имён файлов, папок, паролей, токенов и ключей.",
                ]),
            ],
        },
        "uk": {
            "title": "Приватність і дозволи - FastMediaSorter for Web",
            "desc": "Дозволи браузера, локальне сховище та мережеві адреси, які використовує FastMediaSorter for Web.",
            "h1": "Приватність і дозволи браузера",
            "intro": "FastMediaSorter for Web працює локально у вашому браузері без телеметрії, аналітики та реклами.",
            "sections": [
                ("Дозволи браузера", [
                    "<strong>Читання локальної теки</strong> (<code>showDirectoryPicker</code>, режим читання): запитується під час вибору теки для перегляду чи музики або відновлення доступу до збереженої теки з музикою. Браузер із підтримкою зберігає її дескриптор в IndexedDB на цьому пристрої.",
                    "<strong>Переміщення до тек призначення</strong> (<code>showDirectoryPicker</code>, режим читання та запису): запитується в Chrome та Edge на комп'ютері лише під час вибору тек сортування.",
                    "<strong>Буфер обміну</strong> (<code>navigator.clipboard.writeText</code>): використовується лише після натискання кнопки копіювання.",
                    "<strong>Утримання екрана</strong> (<code>navigator.wakeLock</code>): запитується лише під час роботи слайд-шоу.",
                    "<strong>Локальне сховище</strong> (<code>localStorage</code>): зберігає мову інтерфейсу, тему, налаштування та список тек призначення на цьому пристрої.",
                    "<strong>Захищені контейнери та PIN джерел</strong> (IndexedDB і пам’ять): відкриття, пакування та розпакування <code>.fd-sec</code> (suite 1) виконуються локально у браузері; необов’язковий пароль вкладки зберігається лише в її пам’яті та скидається за помилки, тайм-ауту, перезавантаження або переходу. Для локального PIN збереженої теки в IndexedDB (<code>fms-web-source-pins</code>) зберігаються лише солені верифікатори PBKDF2-SHA-256, які не потрапляють до журналів, діагностики й резервних копій.",
                    "<strong>Мовні пакети</strong> (IndexedDB): завантажені або імпортовані вами пакети розпізнавання та перекладу зберігаються в локальній IndexedDB (<code>fms-web-ocr-packs</code>), доки ви їх не видалите. Видалення пакета зберігає ваші файли, результати та вибір мов.",
                ]),
                ("Мережеві адреси", [
                    "Сторінка продукту та режим локальних файлів не виконують сторонніх мережевих запитів.",
                    "Під час під'єднання облікового запису обміну браузер спілкується через HTTPS/WSS лише з тією адресою Media Exchange Server, яку ви ввели або відкрили із запрошення.",
                    "На екрані «Інтернет-потоки» явне оновлення каталогу завантажує архів STREAM-BANK з <code>raw.githubusercontent.com</code>, а запущені користувачем відтворення, метадані ICY, імпорт списку за URL та збереження у MP4 звертаються лише до вибраного джерела потоку чи списку та його ресурсів за правилами CORS і TLS браузера.",
                    "На екрані «Розпізнавання та переклад» розпочате вами завантаження мовного пакета отримує закріплені файли моделей з <code>raw.githubusercontent.com</code> (розпізнавання, Tesseract <code>tessdata_fast</code> 4.1.0) або <code>firefox-settings-attachments.cdn.mozilla.net</code> (моделі перекладу Mozilla) чи з указаної вами теки на тому самому сайті, без cookie та без referrer, і перевіряє кожен файл за його SHA-256 перед використанням. Джерело дізнається адресу вашого під'єднання та запитаний пакет; зображення та розпізнаний чи перекладений текст обробляються на цьому пристрої й нікуди не надсилаються.",
                    "Закритий ключ пристрою залишається в браузері й ніколи не надсилається на сервер, не потрапляє до журналу та експорту.",
                ]),
                ("Звіт діагностики", [
                    "Екран «Про програму» може створити локальний ZIP-архів діагностики за вашим натисканням. Він містить відомості про можливості браузера, налаштування та журнал поточного візиту без імен файлів, тек, паролів, токенів і ключів.",
                ]),
            ],
        },
    },
    "guide.html": {
        "en": {
            "title": "Quick-start guide - FastMediaSorter for Web",
            "desc": "How to open folders, sort media with number keys, read and translate text in pictures and connect to a Media Exchange Server.",
            "h1": "Quick-start guide",
            "intro": "Start with local files or connect to your Media Exchange Server, then read and translate text in your pictures.",
            "sections": [
                ("1. Browse local media", [
                    "Open the Local screen and choose a folder on your device.",
                    "Use arrow keys or on-screen controls to step through images, animated images, audio and video.",
                    "Choose a separate music folder in the slideshow controls. Music pauses for video and audio slides; some browsers require choosing the folder again on a later visit.",
                    "Press <code>F1</code> or the Help button on any screen for context help.",
                ]),
                ("2. Sort into destination folders", [
                    "In Chrome or Edge on desktop, assign up to ten destination folders (slots 1-9 and 0).",
                    "Press <code>1</code>-<code>9</code> or <code>0</code> while viewing a file to move it into that folder and open the next file. Same-name files are never replaced.",
                    "In browsers without directory write access, sorting controls remain visible and disabled with the reason shown beside them.",
                ]),
                ("3. Connect to an exchange account", [
                    "Open an invitation link or paste a connection string: the invitation fills in automatically so you only choose a login and password.",
                    "Manage devices, browse shared folders, receive account broadcasts and share the clipboard - text, a picture or one file.",
                    "In Settings → External control, choose a device and a command it offers. For a data-changing, power or terminal command, review the details and choose Send or Cancel.",
                    "An exchange account lives on a Media Exchange Server that its owner runs. This is distinct from the Windows program's local SFTP folder sharing, and the browser has no SFTP of its own - no Windows installation is needed.",
                    "If a connection fails, the page says what happened and one thing to try; Next step shows the next thing to try, and Details holds the code to quote when you ask for help.",
                ]),
                ("4. Read and translate text", [
                    "Open OCR and translation from the start screen, or Language packs in Settings, and download the packs you need. Each pack names its source, size and licence before you download it.",
                    "In the image viewer press <code>T</code> or Translate: the text is read on your device and the translation lies over the picture in its own colours. Press <code>T</code> again to hide or show it, and <code>Shift+T</code> to translate every picture you open.",
                    "To turn a photo or screenshot into text, choose a picture on the OCR screen or press Recognize / translate text on the Capture screen, adjust the crop and apply it; then translate the result and save it as <code>.txt</code>.",
                    "If the language of the text cannot be told, choose it in Recognition language and try again.",
                ]),
            ],
        },
        "ru": {
            "title": "Руководство - FastMediaSorter for Web",
            "desc": "Как открывать папки, сортировать медиа клавишами с цифрами, распознавать и переводить текст на изображениях и подключаться к Media Exchange Server.",
            "h1": "Краткое руководство",
            "intro": "Начните с локальных файлов или подключитесь к Media Exchange Server, а затем распознавайте и переводите текст на своих изображениях.",
            "sections": [
                ("1. Просмотр локальных медиа", [
                    "Откройте экран локальных файлов и выберите папку на устройстве.",
                    "Перелистывайте изображения, анимацию, аудио и видео стрелками или кнопками на экране.",
                    "Выберите отдельную папку с музыкой в управлении слайд-шоу. Музыка приостанавливается для видео и аудио; в некоторых браузерах папку нужно выбрать снова при следующем посещении.",
                    "Нажмите <code>F1</code> или кнопку справки на любом экране для подсказки по текущему разделу.",
                ]),
                ("2. Сортировка по папкам назначения", [
                    "В Chrome и Edge на компьютере назначьте до десяти папок (слоты 1-9 и 0).",
                    "Нажимайте <code>1</code>-<code>9</code> или <code>0</code> при просмотре, чтобы переместить файл в выбранную папку и открыть следующий. Файлы с тем же именем не перезаписываются.",
                    "В браузерах без права записи в папку кнопки сортировки остаются видимыми и отключёнными с объяснением причины.",
                ]),
                ("3. Подключение к учётной записи обмена", [
                    "Откройте ссылку-приглашение или вставьте строку подключения: приглашение подставится автоматически, останется задать логин и пароль.",
                    "Просматривайте устройства и папки, принимайте трансляции и используйте общий буфер - текст, картинку или один файл.",
                    "В настройках откройте «Внешнее управление», выберите устройство и доступную команду. Для команды изменения данных, питания или терминала проверьте данные и нажмите «Отправить» или «Отмена».",
                    "Учётная запись обмена живет на Media Exchange Server, который держит его владелец. Это не то же самое, что локальная раздача папок по SFTP в программе для Windows, и у браузера нет своего SFTP - никакая установка на Windows не нужна.",
                    "Если подключиться не удалось, страница говорит, что произошло и что попробовать; «Следующий шаг» показывает, что попробовать дальше, а в подробностях - код, который можно назвать, когда просите помощи.",
                ]),
                ("4. Распознавание и перевод текста", [
                    "Откройте «Распознавание и перевод» на начальном экране или «Языковые пакеты» в настройках и загрузите нужные пакеты. Перед загрузкой у каждого пакета указаны источник, размер и лицензия.",
                    "В просмотре изображений нажмите <code>T</code> или «Перевести»: текст распознаётся на вашем устройстве, а перевод ложится поверх изображения в его собственных цветах. Повторное <code>T</code> скрывает и показывает перевод, а <code>Shift+T</code> переводит каждое открытое изображение.",
                    "Чтобы превратить фото или снимок экрана в текст, выберите изображение на экране распознавания или нажмите «Распознать и перевести» на экране захвата, настройте обрезку и примените её; затем переведите результат и сохраните его в <code>.txt</code>.",
                    "Если язык текста определить не удалось, выберите его в поле «Язык распознавания» и повторите.",
                ]),
            ],
        },
        "uk": {
            "title": "Посібник - FastMediaSorter for Web",
            "desc": "Як відкривати теки, сортувати медіа цифровими клавішами, розпізнавати й перекладати текст на зображеннях та підключатися до Media Exchange Server.",
            "h1": "Короткий посібник",
            "intro": "Почніть із локальних файлів або під'єднайтеся до Media Exchange Server, а потім розпізнавайте й перекладайте текст на своїх зображеннях.",
            "sections": [
                ("1. Перегляд локальних медіа", [
                    "Відкрийте екран локальних файлів і виберіть теку на пристрої.",
                    "Гортайте зображення, анімацію, аудіо та відео стрілками або кнопками на екрані.",
                    "Виберіть окрему теку з музикою в керуванні слайдшоу. Музика призупиняється для відео й аудіо; у деяких браузерах теку потрібно вибрати знову під час наступного відвідування.",
                    "Натисніть <code>F1</code> або кнопку довідки на будь-якому екрані для контекстної підказки.",
                ]),
                ("2. Сортування за теками призначення", [
                    "У Chrome та Edge на комп'ютері призначте до десяти тек (слоти 1-9 та 0).",
                    "Натискайте <code>1</code>-<code>9</code> або <code>0</code> під час перегляду, щоб перемістити файл до вибраної теки й відкрити наступний. Файли з тим самим іменем не перезаписуються.",
                    "У браузерах без права запису в теку кнопки сортування залишаються видимими та вимкненими з поясненням причини.",
                ]),
                ("3. Під'єднання до облікового запису обміну", [
                    "Відкрийте посилання-запрошення або вставте рядок під'єднання: запрошення заповниться автоматично, залишиться обрати логін і пароль.",
                    "Переглядайте пристрої й теки, приймайте трансляції та користуйтеся спільним буфером - текстом, зображенням або одним файлом.",
                    "У налаштуваннях відкрийте «Зовнішнє керування», виберіть пристрій і доступну команду. Для команди зміни даних, живлення чи термінала перевірте дані й натисніть «Надіслати» або «Скасувати».",
                    "Обліковий запис обміну живе на Media Exchange Server, який тримає його власник. Це не те саме, що локальна роздача тек через SFTP у програмі для Windows, і в браузера немає власного SFTP - жодна установка на Windows не потрібна.",
                    "Якщо під'єднатися не вдалося, сторінка каже, що сталося і що спробувати; «Наступний крок» показує, що спробувати далі, а в подробицях - код, який можна назвати, коли просите допомоги.",
                ]),
                ("4. Розпізнавання та переклад тексту", [
                    "Відкрийте «Розпізнавання та переклад» на початковому екрані або «Мовні пакети» в налаштуваннях і завантажте потрібні пакети. Перед завантаженням для кожного пакета вказано джерело, розмір і ліцензію.",
                    "У перегляді зображень натисніть <code>T</code> або «Перекласти»: текст розпізнається на вашому пристрої, а переклад лягає поверх зображення в його власних кольорах. Повторне <code>T</code> ховає й показує переклад, а <code>Shift+T</code> перекладає кожне відкрите зображення.",
                    "Щоб перетворити фото або знімок екрана на текст, виберіть зображення на екрані розпізнавання або натисніть «Розпізнати та перекласти» на екрані захоплення, налаштуйте обрізання й застосуйте його; потім перекладіть результат і збережіть його у <code>.txt</code>.",
                    "Якщо мову тексту визначити не вдалося, виберіть її в полі «Мова розпізнавання» і повторіть.",
                ]),
            ],
        },
    },
    "support.html": {
        "en": {
            "title": "Support & compatibility - FastMediaSorter for Web",
            "desc": "Contact, issue reporting, response expectation, browser support floor and known platform limits.",
            "h1": "Support and compatibility",
            "intro": "Reach the author or check browser requirements and platform limits.",
            "sections": [
                ("Contact and bug reports", [
                    'Email: <a href="mailto:sza@ukr.net?subject=FastMediaSorter%20for%20Web">sza@ukr.net</a>',
                    f'GitHub Issues: <a href="{ISSUES_URL}">{ISSUES_URL}</a>',
                    "Attach the diagnostic ZIP saved from the About screen when reporting a browser or connection issue.",
                    "Response expectation: maintained by a solo developer in spare time; bug reports and emails are answered on a best-effort basis.",
                ]),
                ("Platform limits", [
                    "Moving files to destination folders requires Chrome or Edge on desktop (File System Access API).",
                    "Listening on a port, running after the tab closes, raw sockets and watch pairing belong to the native Android and Windows programs.",
                ]),
            ],
        },
        "ru": {
            "title": "Поддержка и совместимость - FastMediaSorter for Web",
            "desc": "Контакты, сообщения об ошибках, ожидания по ответу, поддерживаемые браузеры и ограничения платформы.",
            "h1": "Поддержка и совместимость",
            "intro": "Свяжитесь с автором или проверьте требования к браузерам и ограничения платформы.",
            "sections": [
                ("Контакты и сообщения об ошибках", [
                    'Почта: <a href="mailto:sza@ukr.net?subject=FastMediaSorter%20for%20Web">sza@ukr.net</a>',
                    f'GitHub Issues: <a href="{ISSUES_URL}">{ISSUES_URL}</a>',
                    "При сообщении о сбое в браузере или подключении приложите диагностический ZIP-архив с экрана «О программе».",
                    "Ожидания по ответу: проект поддерживается одним разработчиком в свободное время; ответы на обращения и письма даются по возможности.",
                ]),
                ("Ограничения платформы", [
                    "Перемещение файлов в папки назначения требует Chrome или Edge на компьютере (File System Access API).",
                    "Прослушивание порта, работа после закрытия вкладки, прямые сокеты и связь с часами остаются в нативных программах для Android и Windows.",
                ]),
            ],
        },
        "uk": {
            "title": "Підтримка та сумісність - FastMediaSorter for Web",
            "desc": "Контакти, повідомлення про помилки, очікування щодо відповіді, підтримувані браузери та обмеження платформи.",
            "h1": "Підтримка та сумісність",
            "intro": "Зв'яжіться з автором або перевірте вимоги до браузерів та обмеження платформи.",
            "sections": [
                ("Контакти та повідомлення про помилки", [
                    'Пошта: <a href="mailto:sza@ukr.net?subject=FastMediaSorter%20for%20Web">sza@ukr.net</a>',
                    f'GitHub Issues: <a href="{ISSUES_URL}">{ISSUES_URL}</a>',
                    "Повідомляючи про збій у браузері чи під'єднанні, додайте діагностичний ZIP-архів з екрана «Про програму».",
                    "Очікування щодо відповіді: проєкт підтримує один розробник у вільний час; відповіді на звернення й листи надаються за можливості.",
                ]),
                ("Обмеження платформи", [
                    "Переміщення файлів до тек призначення потребує Chrome або Edge на комп'ютері (File System Access API).",
                    "Прослуховування порту, робота після закриття вкладки, прямі сокети та зв'язок із годинником залишаються в нативних програмах для Android і Windows.",
                ]),
            ],
        },
    },
}

RELEASE_NOTES_BY_VERSION = {
    "26.1220.0307": {
        "en": [
            "13 interface languages and full RTL layout: added German, Italian, Spanish, French, Portuguese, Simplified Chinese, Hindi, Bengali, Arabic and Urdu packs alongside EN, RU and UK, with RTL mirroring and LTR isolation for technical values and seek bars.",
            "One-click local launchers and install guide: the release bundle now includes <code>start-windows.cmd</code>, <code>start-mac.command</code>, <code>start-linux.sh</code>, <code>serve.py</code> and <code>START-HERE.txt</code>, paired with the illustrated <code>install.html</code> guide (EN/RU/UK).",
            "Exchange and external control: added the external control panel, remote schedule requester, QR and <code>.fmsexch</code> intake, <code>DEVICE-EXCHANGE</code> 1.41 <code>session-replaced</code> slow backoff, and clearer server and password messages.",
            "Viewer, UI and stability: SZA UI Kit and icon glyphs adopted across toolbars and player rows, animated image controls and frame export, favourites manual order and metadata filters, side-by-side photo comparison, Markdown rendered by default, built-in test lab, and RTL/smoke pre-flight fixes (35/35 release smoke pages passing).",
        ],
        "ru": [
            "13 языков интерфейса и полноценная раскладка RTL: добавлены пакеты для немецкого, итальянского, испанского, французского, португальского, упрощённого китайского, хинди, бенгальского, арабского и урду рядом с EN, RU и UK, с зеркалированием RTL и LTR-изоляцией для технических значений и полос перемотки.",
            "Локальный запуск в один клик и инструкция по установке: архив релиза теперь содержит <code>start-windows.cmd</code>, <code>start-mac.command</code>, <code>start-linux.sh</code>, <code>serve.py</code> и <code>START-HERE.txt</code>, а на сайте появилась иллюстрированная страница <code>install.html</code> (EN/RU/UK).",
            "Обмен и внешнее управление: добавлены панель внешнего управления, запросы расписаний на удалённое устройство, ввод QR и <code>.fmsexch</code>, медленный повтор <code>session-replaced</code> по <code>DEVICE-EXCHANGE</code> 1.41 и более понятные сообщения о сервере и паролях.",
            "Просмотрщик, интерфейс и стабильность: внедрены SZA UI Kit и пиктограммы на панелях и в плеере, управление анимацией и экспорт кадров, ручной порядок избранного и фильтры метаданных, сравнение фото рядом, отображение Markdown по умолчанию, встроенная тестовая лаборатория и исправления RTL и smoke-проверок (35/35 release smoke пройдено).",
        ],
        "uk": [
            "13 мов інтерфейсу та повноцінна розмітка RTL: додано пакети для німецької, італійської, іспанської, французької, португальської, спрощеної китайської, гінді, бенгальської, арабської й урду поруч з EN, RU та UK, із дзеркалюванням RTL і LTR-ізоляцією для технічних значень і смуг перемотування.",
            "Локальний запуск в один клік та інструкція зі встановлення: архів релізу тепер містить <code>start-windows.cmd</code>, <code>start-mac.command</code>, <code>start-linux.sh</code>, <code>serve.py</code> і <code>START-HERE.txt</code>, а на сайті з'явилася ілюстрована сторінка <code>install.html</code> (EN/RU/UK).",
            "Обмін і зовнішнє керування: додано панель зовнішнього керування, запити розкладів на віддалений пристрій, введення QR і <code>.fmsexch</code>, повільний повтор <code>session-replaced</code> за <code>DEVICE-EXCHANGE</code> 1.41 і зрозуміліші повідомлення про сервер і паролі.",
            "Переглядач, інтерфейс і стабільність: упроваджено SZA UI Kit і піктограми на панелях та в плеєрі, керування анімацією й експорт кадрів, ручний порядок вибраного та фільтри метаданих, порівняння фото поруч, показ Markdown за замовчуванням, вбудовану тестову лабораторію та виправлення RTL і smoke-перевірок (35/35 release smoke пройдено).",
        ],
    },
    "26.1207.1452": {
        "en": [
            "First public release of FastMediaSorter for Web as a static web bundle (<code>FastMediaSorter-Web-26.1207.1452.zip</code> with <code>SHA256SUMS.txt</code>).",
            "Local files: browse folders, view images and animated images, play video and audio, run timed slideshows with separate music folders, and sort files into up to ten destination folders with keys 1-9 and 0 on desktop Chrome and Edge.",
            "Editing and tools: image and animation editing (rotate, flip, crop, colour filters, drawing with undo), text and Markdown notes, camera/screen capture, on-device OCR and translation with verified EN/RU/UK packs, and local suite-1 <code>.fd-sec</code> containers with optional saved-source PINs.",
            "Exchange account: join a Media Exchange Server via invitation link, view devices and resources, receive broadcasts, share the clipboard, send confirmed external-control commands, administer the server, and export a redacted local diagnostic ZIP.",
        ],
        "ru": [
            "Первый публичный релиз FastMediaSorter for Web в виде статического архива (<code>FastMediaSorter-Web-26.1207.1452.zip</code> и <code>SHA256SUMS.txt</code>).",
            "Локальные файлы: просмотр папок, изображений и анимации, воспроизведение видео и аудио, слайд-шоу с отдельной папкой музыки и сортировка в десять папок назначения клавишами 1-9 и 0 в Chrome и Edge на компьютере.",
            "Редактирование и инструменты: редактирование изображений и анимации (поворот, отражение, обрезка, фильтры, рисование с отменой), текстовые и Markdown-заметки, захват фото/видео/звука, локальное распознавание и перевод текста с проверяемыми пакетами EN/RU/UK и локальные контейнеры <code>.fd-sec</code> (suite 1) с необязательным PIN папок.",
            "Учётная запись обмена: вход на Media Exchange Server по приглашению, просмотр устройств и ресурсов, приём трансляций, общий буфер, внешнее управление с подтверждением, администрирование сервера и локальный диагностический ZIP-отчёт.",
        ],
        "uk": [
            "Перший публічний реліз FastMediaSorter for Web у вигляді статичного архіву (<code>FastMediaSorter-Web-26.1207.1452.zip</code> та <code>SHA256SUMS.txt</code>).",
            "Локальні файли: перегляд тек, зображень і анімації, відтворення відео й аудіо, слайдшоу з окремою текою музики та сортування до десяти тек призначення клавішами 1-9 і 0 у Chrome та Edge на комп'ютері.",
            "Редагування та інструменти: редагування зображень і анімації (обертання, віддзеркалення, обрізання, фільтри, малювання зі скасуванням), текстові й Markdown-нотатки, захоплення фото/відео/звуку, локальне розпізнавання й переклад тексту з перевіреними пакетами EN/RU/UK та локальні контейнери <code>.fd-sec</code> (suite 1) з необов'язковим PIN тек.",
            "Обліковий запис обміну: вхід на Media Exchange Server за запрошенням, перегляд пристроїв і ресурсів, приймання трансляцій, спільний буфер, зовнішнє керування з підтвердженням, адміністрування сервера та локальний діагностичний ZIP-звіт.",
        ],
    },
}

WHATS_NEW_COPY = {
    "en": {
        "title": "What's new - FastMediaSorter for Web",
        "desc": "Dated release notes for FastMediaSorter for Web, rendered from the project release ledger with links to each GitHub Release and checksum.",
        "h1": "What's new",
        "intro": "Published versions of FastMediaSorter for Web, newest first, with links to each GitHub Release bundle and checksum file.",
        "release_link": "GitHub Release",
        "bundle_link": "Bundle",
        "sums_link": "SHA256SUMS.txt",
    },
    "ru": {
        "title": "Что нового - FastMediaSorter for Web",
        "desc": "История опубликованных версий FastMediaSorter for Web из реестра релизов со ссылками на архивы и контрольные суммы.",
        "h1": "Что нового",
        "intro": "Опубликованные версии FastMediaSorter for Web от новых к старым со ссылками на архив каждого релиза и файл контрольных сумм.",
        "release_link": "Релиз на GitHub",
        "bundle_link": "Архив",
        "sums_link": "SHA256SUMS.txt",
    },
    "uk": {
        "title": "Що нового - FastMediaSorter for Web",
        "desc": "Історія опублікованих версій FastMediaSorter for Web із реєстру релізів із посиланнями на архіви та контрольні суми.",
        "h1": "Що нового",
        "intro": "Опубліковані версії FastMediaSorter for Web від новіших до старіших із посиланнями на архів кожного релізу та файл контрольних сум.",
        "release_link": "Реліз на GitHub",
        "bundle_link": "Архів",
        "sums_link": "SHA256SUMS.txt",
    },
}


def render_whats_new(locale: str) -> str:
    d = WHATS_NEW_COPY[locale]
    c = COMMON[locale]
    sec_html: list[str] = []
    for rel in RELEASES:
        ver = str(rel["version"])
        rdate = str(rel["date"])
        rel_url = str(rel["release_url"])
        asset_url = str(rel["asset_url"])
        asset_name = str(rel["asset_name"])
        sums_url = str(rel["sums_url"])
        size_label = str(rel["size_label"])
        size_part = f" ({size_label})" if size_label else ""
        notes = RELEASE_NOTES_BY_VERSION.get(ver, {}).get(locale, [])
        lis = "\n".join(f"      <li>{item}</li>" for item in notes)
        sec_html.append(
            f'  <section id="v{html.escape(ver)}">\n'
            f'    <h2>{html.escape(ver)} - {html.escape(rdate)}</h2>\n'
            f'    <p><a href="{html.escape(rel_url)}" target="_blank" rel="noopener noreferrer">{html.escape(d["release_link"])} ({html.escape(str(rel["tag"]))})<span class="sr">{html.escape(c["open_new"])}</span></a>'
            f' · <a href="{html.escape(asset_url)}" target="_blank" rel="noopener noreferrer">{html.escape(d["bundle_link"])}: {html.escape(asset_name)}{html.escape(size_part)}<span class="sr">{html.escape(c["open_new"])}</span></a>'
            f' · <a href="{html.escape(sums_url)}" target="_blank" rel="noopener noreferrer">{html.escape(d["sums_link"])}<span class="sr">{html.escape(c["open_new"])}</span></a></p>\n'
            f'    <ul>\n{lis}\n    </ul>\n'
            '  </section>'
        )
    body = f"""<body>
<div class="bg-blobs"><div class="blob blob-1"></div><div class="blob blob-2"></div><div class="blob blob-3"></div></div>
{render_header(locale, "whats-new.html", is_landing=False)}
<main class="wrap">
  <section class="hero">
    <h1>{html.escape(d['h1'])}</h1>
    <p class="lead">{html.escape(d['intro'])}</p>
  </section>
{chr(10).join(sec_html)}
</main>
{render_footer(locale, is_landing=False)}"""
    return render_head(locale, "whats-new.html", d["title"], d["desc"]) + "\n" + body


def render_child(locale: str, page: str) -> str:
    d = CHILD_COPY[page][locale]
    sec_html = []
    for heading, items in d["sections"]:
        lis = "\n".join(f"      <li>{item}</li>" for item in items)
        sec_html.append(f"  <section>\n    <h2>{html.escape(heading)}</h2>\n    <ul>\n{lis}\n    </ul>\n  </section>")
    body = f"""<body>
<div class="bg-blobs"><div class="blob blob-1"></div><div class="blob blob-2"></div><div class="blob blob-3"></div></div>
{render_header(locale, page, is_landing=False)}
<main class="wrap">
  <section class="hero">
    <h1>{html.escape(d['h1'])}</h1>
    <p class="lead">{html.escape(d['intro'])}</p>
  </section>
{chr(10).join(sec_html)}
</main>
{render_footer(locale, is_landing=False)}"""
    return render_head(locale, page, d["title"], d["desc"]) + "\n" + body


def git_lastmod(repo_path: Path) -> str:
    """Sitemap lastmod: the file's last significant commit date; today while it differs
    from HEAD (PROMOTION rules section 3 - never the build time)."""
    today = date.today().isoformat()
    rel = repo_path.relative_to(ROOT).as_posix()
    try:
        tracked = subprocess.run(
            ["git", "ls-files", "--error-unmatch", rel],
            cwd=ROOT, capture_output=True,
        )
        if tracked.returncode != 0:
            return today
        dirty = subprocess.run(
            ["git", "diff", "--quiet", "--", rel],
            cwd=ROOT, capture_output=True,
        )
        if dirty.returncode != 0:
            return today
        out = subprocess.run(
            ["git", "log", "-1", "--format=%as", "--", rel],
            cwd=ROOT, capture_output=True, text=True, encoding="utf-8",
        )
        return out.stdout.strip() or today
    except Exception:
        return today


def write_extras() -> None:
    pages = []
    for locale in ("en", "ru", "uk"):
        prefix = COMMON[locale]["prefix"]
        for page in SITE_PAGES:
            pages.append((f"site/{prefix}{page}", page_url(locale, page)))
    rows = "\n".join(
        f"  <url><loc>{loc}</loc><lastmod>{git_lastmod(ROOT / rel)}</lastmod></url>"
        for rel, loc in pages
    )
    sitemap = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
        f"{rows}\n"
        "</urlset>\n"
    )
    (SITE / "sitemap.xml").write_text(sitemap, encoding="utf-8", newline="\n")
    robots = (
        "# FastMediaSorter for Web product site. Crawlers read robots.txt only at the host\n"
        "# root (RFC 9309); the host-root file is owned by the hub portfolio site. This\n"
        "# project-path copy is harmless and kept so checkers and generators agree.\n"
        "User-agent: *\n"
        "Allow: /\n"
        "\n"
        f"Sitemap: {BASE_URL}sitemap.xml\n"
    )
    (SITE / "robots.txt").write_text(robots, encoding="utf-8", newline="\n")
    # IndexNow key file: a submission names keyLocation inside the project path, and the
    # key file must then be served live at that location (PROMOTION rules section 3).
    # The .txt form is the protocol's own convention for the key location.
    (SITE / f"{INDEXNOW_KEY}.txt").write_text(INDEXNOW_KEY + "\n", encoding="utf-8", newline="\n")


def main() -> int:
    for locale in ("en", "ru", "uk"):
        out_dir = SITE if locale == "en" else SITE / locale
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "index.html").write_text(render_landing(locale) + "\n", encoding="utf-8", newline="\n")
        for page in ("privacy.html", "guide.html", "support.html"):
            (out_dir / page).write_text(render_child(locale, page) + "\n", encoding="utf-8", newline="\n")
        (out_dir / "whats-new.html").write_text(render_whats_new(locale) + "\n", encoding="utf-8", newline="\n")
    write_extras()
    print(f"SITE: generated {len(SITE_PAGES) * 3} HTML pages, sitemap.xml, robots.txt and the IndexNow key under site/")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
