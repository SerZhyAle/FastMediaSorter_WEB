"""Locale parity gate over the EN/RU/UK inventories and required JSON locale packs (S0039, FMSWEB-0155, FMSWEB-0152).

The built-in languages are EN, RU and UK (CLAUDE.md section 2). Their texts live in 21 ES modules,
each holding one frozen object per language. All 10 JSON locale packs (ar, bn, de, es, fr, hi,
it, pt, ur, zh) under web/app/locales/<lang>.json are required unconditionally.

For each JS inventory and JSON pack the gate proves:

  L01 parse       JS blocks en/ru/uk parse cleanly; every language in JSON_PACK_LANGUAGES is present
                  with a supported code, valid UTF-8 JSON, exact 22-section schema (21 domains +
                  uikit), and string leaf values
  L02 keys        exact key parity against en (and the 11 uikit keys), with no duplicate keys
  L03 empty       no text is empty or blank
  L04 promise     no text carries a promise or readiness hedge (coming soon, planned, not yet,
                  in development, experimental, beta and localized equivalents - canon invariant 17)
  L05 placeholder {placeholder} tokens match the English source entry in every language
  L06 script/bidi target script check (no Devanagari/Bengali/Arabic bleed, target script present),
                  logical RTL / bidi safety for ar/ur (no bidi override, balanced isolates & brackets,
                  U+200E before leading .ext tokens), and pt-BR vocabulary for pt

Usage:
  py -3 scripts/locale-parity.py              check the inventories and packs of this repository
  py -3 scripts/locale-parity.py --root DIR   check DIR/web/app/.. instead (fixtures)
  py -3 scripts/locale-parity.py --self-test  run the passing and failing fixtures of every rule

Verdict line: `LOCALES: PASS (<files> files, <keys> keys x 3 languages + 10 packs [<codes>])`,
`LOCALES: FAIL (<n> findings)` or `LOCALES: CANNOT VERIFY - <reason>`; under --self-test
`SELFTEST: PASS|FAIL (<n> cases)`.

Exit codes: 0 parity; 1 at least one finding (or a failed self-test case); 2 could not verify - an
inventory file is absent or unreadable. A missing input is never reported as parity.
"""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import re
import shutil
import sys
import tempfile
from pathlib import Path

INVENTORY_DOMAINS = (
    ('strings', 'web/app/strings.js'),
    ('local-filter', 'web/app/local-filter-strings.js'),
    ('compare', 'web/app/compare-strings.js'),
    ('external-control', 'web/app/external-control-strings.js'),
    ('help', 'web/app/help-text.js'),
    ('admin', 'web/app/admin-strings.js'),
    ('account', 'web/app/account-strings.js'),
    ('player', 'web/app/player-strings.js'),
    ('settings', 'web/app/settings-strings.js'),
    ('editor', 'web/app/editor-strings.js'),
    ('capture', 'web/app/capture-strings.js'),
    ('ocr', 'web/app/ocr-strings.js'),
    ('streams', 'web/app/streams-strings.js'),
    ('secure', 'web/app/secure-strings.js'),
    ('tools', 'web/app/tools-strings.js'),
    ('cloud', 'web/app/cloud-strings.js'),
    ('reader', 'web/app/reader-strings.js'),
    ('sharing', 'web/app/sharing-strings.js'),
    ('schedule', 'web/app/schedule-strings.js'),
    ('ticket', 'web/app/ticket-strings.js'),
    ('qr', 'web/app/qr-strings.js'),
)
INVENTORIES = tuple(relpath for _, relpath in INVENTORY_DOMAINS)
LANGUAGES = ('en', 'ru', 'uk')
JSON_PACK_LANGUAGES = frozenset({'de', 'it', 'es', 'fr', 'pt', 'ar', 'hi', 'bn', 'ur', 'zh'})
EXPECTED_PACK_SECTIONS = frozenset(domain for domain, _ in INVENTORY_DOMAINS) | {'uikit'}
UIKIT_KEYS = frozenset({
    'Копировать',
    'Скопировано',
    'Выделено - скопируйте вручную (Ctrl+C)',
    'Ещё',
    'Закрыть',
    'Справка',
    'Развернуть',
    'Свернуть',
    'Отмена',
    'ОК',
    'Применить',
})

RE_BLOCK_OPEN = re.compile(r'^  (?P<lang>[a-z]{2}): Object\.freeze\(\{\s*$')
RE_BLOCK_CLOSE = re.compile(r'^  \}\),?\s*$')
RE_ENTRY = re.compile(
    r"""^    (?:(?P<bare>[A-Za-z_$][\w$]*)|'(?P<squoted>[^'\\]+)'|"(?P<dquoted>[^"\\]+)"): """
    r"""(?:'(?P<s>(?:\\.|[^'\\])*)'|"(?P<d>(?:\\.|[^"\\])*)"),(?:\s*//\s*(?P<exempt>contract-verbatim:\s*\S.*))?\s*$"""
)
RE_PLACEHOLDER = re.compile(r'\{[A-Za-z_][A-Za-z0-9_]*\}')
PROMISE_WORDS = [
    r'coming soon', r'planned', r'not yet', r'in development', r'under development', r'experimental',
    r'beta', r'not fully tested', r'work in progress',
    r'скоро', r'планиру\w*', r'[её]щ[её] не', r'в разработке', r'эксперимент\w*', r'бета',
    r'незабаром', r'планує\w*', r'заплановано', r'ще не', r'[ув] розробці', r'експеримент\w*',
]
PACK_PROMISE_WORDS = [
    r'demnächst', r'in entwicklung', r'noch nicht verfügbar', r'experimentell\w*',
    r'bientôt disponible', r'en cours de développement', r'pas encore disponible', r'expérimental\w*',
    r'próximamente', r'en desarrollo', r'aún no disponible',
    r'prossimamente', r'in fase di sviluppo', r'non ancora disponibile', r'sperimental\w*',
    r'em breve', r'em desenvolvimento', r'ainda não disponível',
]
RE_PROMISE = re.compile(r'(?<!\w)(' + '|'.join(PROMISE_WORDS) + r')(?!\w)', re.IGNORECASE)
RE_PACK_PROMISE = re.compile(r'(?<!\w)(' + '|'.join(PROMISE_WORDS + PACK_PROMISE_WORDS) + r')(?!\w)', re.IGNORECASE)
RE_PACK_PROMISE_NONLATIN = re.compile(
    r'قريباً|قيد التطوير|जल्द आ रहा है|विकास के अधीन|শীঘ্রই আসছে|উন্নয়নাধীন|جلد آ رہا ہے|زیر تعمیر|敬请期待|开发中|测试版'
)

RE_DEVANAGARI = re.compile(r'[\u0900-\u097F]')
RE_BENGALI = re.compile(r'[\u0980-\u09FF]')
RE_ARABIC_SCRIPT = re.compile(r'[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]')
RE_CJK = re.compile(r'[\u4E00-\u9FFF]')

RE_BIDI_OVERRIDE = re.compile(r'[\u202A-\u202E]')
RE_LEADING_DOT_EXT = re.compile(r'^\s*\.[a-z0-9][a-z0-9-]*\b', re.IGNORECASE)
RE_PT_EU_WORD = re.compile(
    r'(?<!\w)(ficheiros?|palavras?-passe|utilizador(?:es|a|as)?|ecrãs?|definições|ligação|ligações|partilh\w*|telemóve(?:l|is))(?!\w)',
    re.IGNORECASE,
)


def decode(raw: str) -> str:
    return re.sub(r'\\(.)', r'\1', raw)


def has_balanced_pair(text: str, open_ch: str, close_ch: str) -> bool:
    depth = 0
    for ch in text:
        if ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
            if depth < 0:
                return False
    return depth == 0


def check_inventory(path: Path, relpath: str, findings: list[str]) -> tuple[dict[str, str], int]:
    """Returns (en_dict, en_key_count); appends findings."""
    lines = path.read_text(encoding='utf-8').splitlines()
    blocks: dict[str, dict[str, str]] = {}
    current: str | None = None
    for number, line in enumerate(lines, start=1):
        if current is None:
            opened = RE_BLOCK_OPEN.match(line)
            if opened:
                current = opened.group('lang')
                if current in blocks:
                    findings.append(f'{relpath}:{number} L01 parse: block {current} appears twice')
                blocks[current] = {}
            continue
        if RE_BLOCK_CLOSE.match(line):
            current = None
            continue
        if not line.strip():
            continue
        entry = RE_ENTRY.match(line)
        if not entry:
            findings.append(f'{relpath}:{number} L01 parse: not one entry `key: \'text\',` in block {current}')
            continue
        key = entry.group('bare') or entry.group('squoted') or entry.group('dquoted')
        text = decode(entry.group('s') if entry.group('s') is not None else entry.group('d'))
        if key in blocks[current]:
            findings.append(f'{relpath}:{number} L02 keys: {current}.{key} appears twice')
        blocks[current][key] = text
        if not text.strip():
            findings.append(f'{relpath}:{number} L03 empty: {current}.{key}')
        if not entry.group('exempt'):
            promise = RE_PROMISE.search(text)
            if promise:
                findings.append(f'{relpath}:{number} L04 promise: {current}.{key} says "{promise.group(1)}"')
    if current is not None:
        findings.append(f'{relpath}:{len(lines)} L01 parse: block {current} is never closed')
    found = set(blocks)
    if found != set(LANGUAGES):
        findings.append(f'{relpath}:1 L01 parse: language blocks {sorted(found)}, expected {list(LANGUAGES)}')
    present = [lang for lang in LANGUAGES if lang in blocks]
    all_keys = set().union(*(blocks[lang].keys() for lang in present)) if present else set()
    for lang in present:
        for key in sorted(all_keys - blocks[lang].keys()):
            findings.append(f'{relpath}:1 L02 keys: {lang}.{key} is missing')
    en_block = blocks.get('en', {})
    for lang in ('ru', 'uk'):
        block = blocks.get(lang, {})
        for key in sorted(en_block.keys() & block.keys()):
            en_ph = sorted(RE_PLACEHOLDER.findall(en_block[key]))
            lang_ph = sorted(RE_PLACEHOLDER.findall(block[key]))
            if en_ph != lang_ph:
                findings.append(f'{relpath}:1 L05 placeholder: {lang}.{key} has {lang_ph}, expected {en_ph}')
    return en_block, len(en_block)


def check_pack_entry_rules(
    relpath: str,
    lang: str,
    section: str,
    key: str,
    text: str,
    en_text: str | None,
    findings: list[str],
    script_hits: dict[str, bool],
) -> None:
    label = f'{section}.{key}'
    if not text.strip():
        findings.append(f'{relpath}:1 L03 empty: {lang}.{label}')
        return

    promise = RE_PACK_PROMISE.search(text) or RE_PACK_PROMISE_NONLATIN.search(text)
    if promise:
        findings.append(f'{relpath}:1 L04 promise: {lang}.{label} says "{promise.group(0)}"')

    if en_text is not None:
        en_ph = sorted(RE_PLACEHOLDER.findall(en_text))
        got_ph = sorted(RE_PLACEHOLDER.findall(text))
        if got_ph != en_ph:
            findings.append(f'{relpath}:1 L05 placeholder: {lang}.{label} has {got_ph}, expected {en_ph}')

    if RE_DEVANAGARI.search(text):
        script_hits['hi'] = True
        if lang in ('bn', 'ar', 'ur'):
            findings.append(f'{relpath}:1 L06 script: Devanagari character bleed in {lang}.{label}')
    if RE_BENGALI.search(text):
        script_hits['bn'] = True
        if lang in ('hi', 'ar', 'ur'):
            findings.append(f'{relpath}:1 L06 script: Bengali character bleed in {lang}.{label}')
    if RE_ARABIC_SCRIPT.search(text):
        script_hits['ar_ur'] = True
        if lang in ('hi', 'bn'):
            findings.append(f'{relpath}:1 L06 script: Arabic-script character bleed in {lang}.{label}')
    if RE_CJK.search(text):
        script_hits['zh'] = True

    if lang in ('ar', 'ur'):
        if RE_BIDI_OVERRIDE.search(text):
            findings.append(f'{relpath}:1 L06 bidi: explicit bidi override U+202A..U+202E in {lang}.{label}')
        isolates_open = text.count('\u2066') + text.count('\u2067') + text.count('\u2068')
        if isolates_open != text.count('\u2069'):
            findings.append(f'{relpath}:1 L06 bidi: unbalanced directional isolate in {lang}.{label}')
        if RE_LEADING_DOT_EXT.match(text):
            findings.append(f'{relpath}:1 L06 bidi: leading extension token lacks U+200E in {lang}.{label}')
        ref_source = en_text if en_text is not None else key
        for open_ch, close_ch in (('(', ')'), ('[', ']')):
            if has_balanced_pair(ref_source, open_ch, close_ch) and not has_balanced_pair(text, open_ch, close_ch):
                findings.append(f'{relpath}:1 L06 bidi: unbalanced {open_ch}{close_ch} in {lang}.{label}')

    if lang == 'pt':
        pt_eu = RE_PT_EU_WORD.search(text)
        if pt_eu:
            findings.append(f'{relpath}:1 L06 pt-BR: European Portuguese "{pt_eu.group(1)}" in {lang}.{label}')


def check_locale_pack(
    path: Path,
    relpath: str,
    en_inventories: dict[str, dict[str, str]],
    findings: list[str],
) -> None:
    lang = path.stem
    if lang not in JSON_PACK_LANGUAGES:
        findings.append(f'{relpath}:1 L01 parse: unexpected locale pack "{lang}"')
        return
    raw = path.read_text(encoding='utf-8')
    duplicate_keys: list[str] = []

    def parse_pairs(pairs: list[tuple[str, object]]) -> dict[str, object]:
        obj: dict[str, object] = {}
        for k, v in pairs:
            if k in obj:
                duplicate_keys.append(k)
            obj[k] = v
        return obj

    try:
        data = json.loads(raw, object_pairs_hook=parse_pairs)
    except json.JSONDecodeError as error:
        findings.append(f'{relpath}:{error.lineno} L01 parse: invalid JSON ({error.msg})')
        return

    for dup in duplicate_keys:
        findings.append(f'{relpath}:1 L02 keys: duplicate JSON key "{dup}"')

    if not isinstance(data, dict):
        findings.append(f'{relpath}:1 L01 parse: root JSON value must be an object')
        return

    found_sections = set(data.keys())
    for missing_sec in sorted(EXPECTED_PACK_SECTIONS - found_sections):
        findings.append(f'{relpath}:1 L01 parse: missing section "{missing_sec}"')
    for extra_sec in sorted(found_sections - EXPECTED_PACK_SECTIONS):
        findings.append(f'{relpath}:1 L01 parse: unexpected section "{extra_sec}"')

    script_hits = {'hi': False, 'bn': False, 'ar_ur': False, 'zh': False}
    for section in sorted(EXPECTED_PACK_SECTIONS & found_sections):
        entries = data[section]
        if not isinstance(entries, dict):
            findings.append(f'{relpath}:1 L01 parse: section "{section}" must be an object')
            continue
        expected_keys = UIKIT_KEYS if section == 'uikit' else set(en_inventories[section].keys())
        present_keys = set(entries.keys())
        for missing_key in sorted(expected_keys - present_keys):
            findings.append(f'{relpath}:1 L02 keys: {lang}.{section}.{missing_key} is missing')
        for extra_key in sorted(present_keys - expected_keys):
            findings.append(f'{relpath}:1 L02 keys: {lang}.{section}.{extra_key} is extra')
        for key in sorted(present_keys & expected_keys):
            val = entries[key]
            if not isinstance(val, str):
                findings.append(f'{relpath}:1 L01 parse: {lang}.{section}.{key} must be a string')
                continue
            en_text = None if section == 'uikit' else en_inventories[section].get(key)
            check_pack_entry_rules(relpath, lang, section, key, val, en_text, findings, script_hits)

    if lang == 'hi' and not script_hits['hi']:
        findings.append(f'{relpath}:1 L06 script: expected Devanagari script in hi pack')
    elif lang == 'bn' and not script_hits['bn']:
        findings.append(f'{relpath}:1 L06 script: expected Bengali script in bn pack')
    elif lang in ('ar', 'ur') and not script_hits['ar_ur']:
        findings.append(f'{relpath}:1 L06 script: expected Arabic-script characters in {lang} pack')
    elif lang == 'zh' and not script_hits['zh']:
        findings.append(f'{relpath}:1 L06 script: expected CJK characters in zh pack')


def run_check(root: Path) -> int:
    findings: list[str] = []
    keys = 0
    en_inventories: dict[str, dict[str, str]] = {}
    for domain, relpath in INVENTORY_DOMAINS:
        path = root / relpath
        if not path.is_file():
            print(f'LOCALES: CANNOT VERIFY - {relpath} does not exist')
            return 2
        try:
            en_dict, en_count = check_inventory(path, relpath, findings)
            en_inventories[domain] = en_dict
            keys += en_count
        except (OSError, UnicodeDecodeError) as error:
            print(f'LOCALES: CANNOT VERIFY - {relpath} unreadable: {error}')
            return 2

    pack_langs: list[str] = []
    locales_dir = root / 'web' / 'app' / 'locales'
    if locales_dir.is_dir():
        for pack_path in sorted(locales_dir.glob('*.json')):
            relpath = f'web/app/locales/{pack_path.name}'
            try:
                check_locale_pack(pack_path, relpath, en_inventories, findings)
                pack_langs.append(pack_path.stem)
            except (OSError, UnicodeDecodeError) as error:
                print(f'LOCALES: CANNOT VERIFY - {relpath} unreadable: {error}')
                return 2

    for missing_lang in sorted(JSON_PACK_LANGUAGES - set(pack_langs)):
        findings.append(f'web/app/locales/{missing_lang}.json:1 L01 parse: required locale pack "{missing_lang}" is missing')

    for finding in findings:
        print(finding)
    if findings:
        print(f'LOCALES: FAIL ({len(findings)} findings)')
        return 1
    if keys == 0:
        print('LOCALES: CANNOT VERIFY - the inventories hold no entries')
        return 2
    pack_suffix = f' + {len(pack_langs)} packs [{",".join(pack_langs)}]' if pack_langs else ''
    print(f'LOCALES: PASS ({len(INVENTORIES)} files, {keys} keys x {len(LANGUAGES)} languages{pack_suffix})')
    return 0


def inventory(en: str, ru: str, uk: str) -> str:
    return (f"const t = Object.freeze({{\n  en: Object.freeze({{\n{en}  }}),\n"
            f"  ru: Object.freeze({{\n{ru}  }}),\n  uk: Object.freeze({{\n{uk}  }}),\n}});\n")


GOOD = inventory("    a: 'Open {count}',\n    'b.c': \"It's here\",\n",
                 "    a: 'Открыть {count}',\n    'b.c': 'Здесь',\n",
                 "    a: 'Відкрити {count}',\n    'b.c': 'Тут',\n")


DEFAULT_PACK_SAMPLES: dict[str, tuple[str, str, str]] = {
    'ar': ('فتح {count}', 'هنا', 'موافق'),
    'bn': ('খুলুন {count}', 'এখানে', 'ঠিক'),
    'de': ('Öffnen {count}', 'Hier', 'OK'),
    'es': ('Abrir {count}', 'Aquí', 'Aceptar'),
    'fr': ('Ouvrir {count}', 'Ici', 'OK'),
    'hi': ('खोलें {count}', 'यहाँ', 'ठीक'),
    'it': ('Apri {count}', 'Qui', 'OK'),
    'pt': ('Abrir arquivo {count}', 'Aqui', 'OK'),
    'ur': ('کھولیں {count}', 'یہاں', 'ٹھیک'),
    'zh': ('打开 {count}', '这里', '确定'),
}


def build_good_pack(
    a_text: str,
    bc_text: str = 'Text',
    uikit_text: str = 'Kit',
    overrides: dict[str, dict[str, object]] | None = None,
) -> dict[str, object]:
    pack: dict[str, object] = {}
    for domain, _ in INVENTORY_DOMAINS:
        pack[domain] = {'a': a_text, 'b.c': bc_text}
    pack['uikit'] = {key: uikit_text for key in UIKIT_KEYS}
    if overrides:
        for sec, mapping in overrides.items():
            pack[sec] = mapping
    return pack


def every_inventory(second: str = GOOD, local_filter_a_only: bool = False) -> dict[str, str]:
    """A tree holding every JS inventory and all 10 required JSON packs, the second JS one replaced."""
    files = {relpath: GOOD for relpath in INVENTORIES}
    files[INVENTORIES[1]] = second
    for lang, (a_text, bc_text, uikit_text) in DEFAULT_PACK_SAMPLES.items():
        overrides = {'local-filter': {'a': a_text.replace(' {count}', '')}} if local_filter_a_only else None
        pack = build_good_pack(a_text, bc_text, uikit_text, overrides=overrides)
        files[f'web/app/locales/{lang}.json'] = json.dumps(pack, ensure_ascii=False)
    return files


def with_pack(lang: str, pack_obj: object | str, second_inv: str = GOOD) -> dict[str, str]:
    files = every_inventory(second_inv)
    content = pack_obj if isinstance(pack_obj, str) else json.dumps(pack_obj, ensure_ascii=False)
    files[f'web/app/locales/{lang}.json'] = content
    return files


def without_packs(omit: tuple[str, ...]) -> dict[str, str]:
    files = every_inventory()
    for lang in omit:
        files.pop(f'web/app/locales/{lang}.json', None)
    return files


# Each case: name, {relpath: content} (None = absent tree), expected exit, expected rule or None.
SELF_TEST_CASES = [
    ('absent inventories', None, 2, None),
    ('one inventory absent', {INVENTORIES[0]: GOOD}, 2, None),
    ('parity', every_inventory(), 0, None),
    ('L01 unreadable line', every_inventory(GOOD.replace("    a: 'Open {count}',", '    a: buildText(),')), 1, 'L01'),
    ('L01 language missing', every_inventory(GOOD.replace('  uk: Object.freeze({', '  de: Object.freeze({')), 1, 'L01'),
    ('L01 block not closed', every_inventory(GOOD.rsplit('  }),\n', 1)[0] + '});\n'), 1, 'L01'),
    ('L02 key missing', every_inventory(GOOD.replace("    'b.c': 'Тут',\n", '')), 1, 'L02'),
    ('L02 key twice', every_inventory(GOOD.replace("    a: 'Відкрити {count}',\n", "    a: 'Відкрити {count}',\n    a: 'Ще',\n")), 1, 'L02'),
    ('L03 empty text', every_inventory(GOOD.replace("'Здесь'", "'  '")), 1, 'L03'),
    ('L04 promise EN', every_inventory(GOOD.replace("'Open {count}'", "'Coming soon {count}'")), 1, 'L04'),
    ('L04 promise RU', every_inventory(GOOD.replace("'Здесь'", "'Ещё не готово'")), 1, 'L04'),
    ('L04 promise UK', every_inventory(GOOD.replace("'Тут'", "'Бета'")), 1, 'L04'),
    ('L04 word inside a word is not a promise', every_inventory(GOOD.replace("'Здесь'", "'Скорость'")), 0, None),
    ('L04 contract-verbatim exemption', every_inventory(inventory(
        "    a: 'No commands sent yet.',\n",
        "    a: 'Команды ещё не отправлялись.', // contract-verbatim: REMOTE-CONTROL WINDOW.md section 6\n",
        "    a: 'Команди ще не надсилалися.', // contract-verbatim: REMOTE-CONTROL WINDOW.md section 6\n",
    ), local_filter_a_only=True), 0, None),
    ('L05 JS placeholder mismatch', every_inventory(GOOD.replace('Открыть {count}', 'Открыть {n}')), 1, 'L05'),
    ('JSON pack valid DE', with_pack('de', build_good_pack('Öffnen {count}', 'Hier', 'Aktion')), 0, None),
    ('JSON pack L01 unknown code', with_pack('xx', build_good_pack('Open {count}')), 1, 'L01'),
    ('JSON pack L01 invalid JSON', with_pack('de', '{not json'), 1, 'L01'),
    ('JSON pack L01 missing section', with_pack('de', {k: v for k, v in build_good_pack('A {count}').items() if k != 'qr'}), 1, 'L01'),
    ('JSON pack L01 extra section', with_pack('de', {**build_good_pack('A {count}'), 'extra': {}}), 1, 'L01'),
    ('JSON pack L01 non-string value', with_pack('de', build_good_pack('A {count}', overrides={'qr': {'a': 123, 'b.c': 'x'}})), 1, 'L01'),
    ('JSON pack L02 missing key', with_pack('de', build_good_pack('A {count}', overrides={'qr': {'a': 'A {count}'}})), 1, 'L02'),
    ('JSON pack L02 extra key', with_pack('de', build_good_pack('A {count}', overrides={'qr': {'a': 'A {count}', 'b.c': 'x', 'z': 'z'}})), 1, 'L02'),
    ('JSON pack L02 duplicate JSON key', with_pack('de', json.dumps(build_good_pack('A {count}')).replace('"b.c": "Text"', '"b.c": "Text", "b.c": "Dup"', 1)), 1, 'L02'),
    ('JSON pack L02 missing uikit key', with_pack('de', {**build_good_pack('A {count}'), 'uikit': {k: 'X' for k in sorted(UIKIT_KEYS)[:-1]}}), 1, 'L02'),
    ('JSON pack L03 empty string', with_pack('de', build_good_pack('A {count}', bc_text='   ')), 1, 'L03'),
    ('JSON pack L04 promise DE', with_pack('de', build_good_pack('Demnächst {count}')), 1, 'L04'),
    ('JSON pack L04 Geplant not blocked', with_pack('de', build_good_pack('Geplante Aufgaben {count}')), 0, None),
    ('JSON pack L05 placeholder mismatch', with_pack('de', build_good_pack('Öffnen {n}')), 1, 'L05'),
    ('JSON pack L06 HI valid Devanagari', with_pack('hi', build_good_pack('खोलें {count}', 'यहाँ', 'ठीक')), 0, None),
    ('JSON pack L06 HI Bengali bleed', with_pack('hi', build_good_pack('খুলুন {count}', 'यहाँ', 'ठीक')), 1, 'L06'),
    ('JSON pack L06 HI missing Devanagari', with_pack('hi', build_good_pack('Open {count}', 'Here', 'OK')), 1, 'L06'),
    ('JSON pack L06 BN valid Bengali', with_pack('bn', build_good_pack('খুলুন {count}', 'এখানে', 'ঠিক')), 0, None),
    ('JSON pack L06 AR bidi override banned', with_pack('ar', build_good_pack('\u202eفتح {count}', 'هنا', 'موافق')), 1, 'L06'),
    ('JSON pack L06 AR leading .ext without U+200E', with_pack('ar', build_good_pack('فتح {count}', '.fd-sec ملف', 'موافق')), 1, 'L06'),
    ('JSON pack L06 AR leading .ext with U+200E', with_pack('ar', build_good_pack('فتح {count}', '\u200e.fd-sec ملف', 'موافق')), 0, None),
    ('JSON pack L06 UR unbalanced parens', with_pack('ur', build_good_pack('کھولیں ({count}', 'یہاں', 'ٹھیک')), 1, 'L06'),
    ('JSON pack L06 PT European word banned', with_pack('pt', build_good_pack('Abrir ficheiro {count}', 'Aqui', 'OK')), 1, 'L06'),
    ('JSON pack L06 PT-BR valid', with_pack('pt', build_good_pack('Abrir arquivo {count}', 'Aqui na tela', 'OK')), 0, None),
    ('JSON pack L06 ZH valid CJK', with_pack('zh', build_good_pack('打开 {count}', '这里', '确定')), 0, None),
    ('JSON pack L01 missing required pack', without_packs(('ur',)), 1, 'L01'),
    ('JSON pack L01 missing all packs', without_packs(tuple(sorted(JSON_PACK_LANGUAGES))), 1, 'L01'),
]


def self_test(repo_root: Path) -> int:
    scratch_parent = repo_root / 'temp' / 'S0039'
    scratch_parent.mkdir(parents=True, exist_ok=True)
    scratch = Path(tempfile.mkdtemp(prefix='locales-', dir=scratch_parent))
    failures = 0
    try:
        for number, (name, files, expected_code, expected_rule) in enumerate(SELF_TEST_CASES):
            case_root = scratch / f'case{number:02d}'
            case_root.mkdir()
            for relpath, content in (files or {}).items():
                target = case_root / relpath
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(content, encoding='utf-8')
            buffer = io.StringIO()
            with contextlib.redirect_stdout(buffer):
                code = run_check(case_root)
            output = buffer.getvalue()
            ok = code == expected_code and (expected_rule is None or f' {expected_rule} ' in output)
            if expected_code == 0 and 'LOCALES: PASS' not in output:
                ok = False
            print(f"{'ok' if ok else 'FAIL'} {name} (exit {code}, expected {expected_code}"
                  f"{', rule ' + expected_rule if expected_rule else ''})")
            if not ok:
                failures += 1
                print('  ' + output.strip().replace('\n', '\n  '))
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    verdict = 'PASS' if failures == 0 else 'FAIL'
    print(f'SELFTEST: {verdict} ({len(SELF_TEST_CASES)} cases, {failures} failed)')
    return 0 if failures == 0 else 1


def main() -> int:
    repo_root = Path(__file__).resolve().parent.parent
    parser = argparse.ArgumentParser(description='EN/RU/UK and 13-language locale parity gate.')
    parser.add_argument('--root', type=Path, default=repo_root)
    parser.add_argument('--self-test', action='store_true')
    args = parser.parse_args()
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
    if args.self_test:
        return self_test(repo_root)
    return run_check(args.root.resolve())


if __name__ == '__main__':
    sys.exit(main())
