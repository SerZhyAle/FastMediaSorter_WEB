#!/usr/bin/env python3
"""Check image inventory, family/icon/exchange parity, help glyphs, alt text, and diagrams.

Usage:
  py -3 scripts/check-images.py [--root DIR]
  py -3 scripts/check-images.py --self-test

Exit codes:
  0  PASS (or SELFTEST: PASS)
  1  FAIL (inventory, hash, glyph, alt, or diagram finding)
  2  COULD NOT VERIFY (missing repo files or contracts catalog)
"""

from __future__ import annotations

import argparse
import contextlib
from hashlib import sha256
from html.parser import HTMLParser
import io
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
IMAGE_EXTENSIONS = {'.svg', '.png', '.ico', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'}
FAMILY_KEY = 'fastmediasorter'
LOCKUP_SOURCES = ('assets/identity/lockup/og-image.svg', 'assets/identity/lockup/social-preview.svg')
DIAGRAM_SOURCE_EXTENSIONS = ('.mmd', '.dot', '.puml', '.plantuml', '.py')
WEB_SCAN_EXTENSIONS = {'.js', '.css', '.html', '.json'}
DOC_SCAN_EXTENSIONS = {'.md', '.html'}
MERMAID_FENCE_RE = re.compile(r'```(?:mermaid|dot|graphviz|plantuml|puml)\b', re.IGNORECASE)
MD_IMAGE_RE = re.compile(r'!\[([^\]]*)\]\(([^)\n]+)\)')
HTML_IMG_RE = re.compile(r'<img\b[^>]*>', re.IGNORECASE)
INLINE_SVG_RE = re.compile(r'<svg\b', re.IGNORECASE)


class CouldNotVerify(RuntimeError):
    pass


class TagCollector(HTMLParser):
    def __init__(self, text: str):
        super().__init__()
        self.tags: list[tuple[str, dict[str, str | None]]] = []
        self.feed(text)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.tags.append((tag.lower(), dict(attrs)))


def file_sha256(path: Path) -> str:
    return sha256(path.read_bytes()).hexdigest()


def resolve_catalog(root: Path, override: Path | None = None) -> Path:
    if override is not None:
        return override
    env_root = os.environ.get('SZA_CONTRACTS_ROOT')
    if env_root:
        path = Path(env_root)
        if path.is_dir():
            return path
        raise CouldNotVerify(f'SZA_CONTRACTS_ROOT does not exist: {path}')
    claude = root / 'CLAUDE.md'
    if not claude.is_file():
        raise CouldNotVerify('CLAUDE.md not found')
    match = re.search(r'catalog at `([^`]+)`', claude.read_text(encoding='utf-8'))
    if not match:
        raise CouldNotVerify('CLAUDE.md has no catalog locator')
    catalog = Path(match[1])
    if not catalog.is_dir():
        raise CouldNotVerify(f'contracts catalog not found at {catalog}')
    return catalog


def check_repo(root: Path, catalog: Path | None = None) -> tuple[int, str]:
    try:
        cat = resolve_catalog(root, catalog)
    except CouldNotVerify as error:
        return 2, f'IMAGES: COULD NOT VERIFY ({error})'

    manifest_path = root / 'assets/identity/identity-manifest.json'
    family_manifest_path = root / 'assets/identity/family' / FAMILY_KEY / 'family-mark.json'
    cat_family_manifest_path = cat / 'product-identity/family' / FAMILY_KEY / 'family-mark.json'
    cat_exchange_manifest_path = cat / 'exchange-mark/artwork/MANIFEST.json'
    cat_glyphs_dir = cat / 'iconography/glyphs'

    for required in (manifest_path, family_manifest_path, cat_family_manifest_path, cat_exchange_manifest_path, cat_glyphs_dir):
        if not required.exists():
            return 2, f'IMAGES: COULD NOT VERIFY (missing {required})'

    try:
        manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
        family_data = json.loads(family_manifest_path.read_text(encoding='utf-8'))
        cat_exchange = json.loads(cat_exchange_manifest_path.read_text(encoding='utf-8'))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        return 2, f'IMAGES: COULD NOT VERIFY ({error})'

    findings: list[str] = []
    expected_images: set[str] = set()

    # 1. Identity manifest master + renditions + lockups + family folder.
    master = manifest.get('master', {})
    for key in ('svg', 'raster', 'small', 'mono'):
        rel = master.get(key)
        if rel:
            expected_images.add(rel)
            if not (root / rel).is_file():
                findings.append(f'missing master.{key}: {rel}')
    for entry in master.get('reduced', []):
        rel = entry.get('path')
        if rel:
            expected_images.add(rel)
            if not (root / rel).is_file():
                findings.append(f'missing master.reduced: {rel}')
    for row in manifest.get('renditions', []):
        rel = row.get('path')
        if rel:
            expected_images.add(rel)
            if not (root / rel).is_file():
                findings.append(f'missing rendition: {rel}')
    for rel in LOCKUP_SOURCES:
        if (root / rel).is_file():
            expected_images.add(rel)

    family_prefix = f'assets/identity/family/{FAMILY_KEY}/'
    for rel_name, expected_hash in family_data.get('files', {}).items():
        rel = family_prefix + rel_name
        full = root / rel
        if Path(rel_name).suffix.lower() in IMAGE_EXTENSIONS:
            expected_images.add(rel)
        if not full.is_file():
            findings.append(f'missing family file: {rel}')
        elif file_sha256(full) != expected_hash:
            findings.append(f'family file hash mismatch: {rel}')

    local_family_sha = file_sha256(family_manifest_path)
    cat_family_sha = file_sha256(cat_family_manifest_path)
    if manifest.get('family') != FAMILY_KEY:
        findings.append(f'manifest family is {manifest.get("family")!r}, expected {FAMILY_KEY!r}')
    if manifest.get('family.sha256') != local_family_sha:
        findings.append('manifest family.sha256 differs from local family-mark.json')
    if local_family_sha != cat_family_sha:
        findings.append('local family-mark.json differs from catalog family-mark.json')

    # 2. ICON-SET vendored glyphs: catalog parity + referenced in non-vendor web/.
    web_source_text_chunks: list[str] = []
    web_root = root / 'web'
    if not web_root.is_dir():
        return 2, 'IMAGES: COULD NOT VERIFY (web/ directory missing)'
    for path in sorted(web_root.rglob('*')):
        if path.is_file() and path.suffix.lower() in WEB_SCAN_EXTENSIONS and 'vendor' not in path.relative_to(web_root).parts:
            web_source_text_chunks.append(path.read_text(encoding='utf-8'))
    web_source_corpus = '\n'.join(web_source_text_chunks)

    icon_set_dir = web_root / 'vendor/icon-set'
    glyph_files = sorted(icon_set_dir.glob('*.svg')) if icon_set_dir.is_dir() else []
    for glyph_file in glyph_files:
        rel = glyph_file.relative_to(root).as_posix()
        expected_images.add(rel)
        cat_glyph = cat_glyphs_dir / glyph_file.name
        if not cat_glyph.is_file():
            findings.append(f'unknown ICON-SET glyph (missing in catalog): {rel}')
        elif file_sha256(glyph_file) != file_sha256(cat_glyph):
            findings.append(f'ICON-SET hash mismatch against catalog: {rel}')
        meaning = glyph_file.stem
        if meaning not in web_source_corpus:
            findings.append(f'unused vendored glyph (zero references in web/): {rel}')

    # 3. EXCHANGE-MARK vendored files + site inline mark.
    exchange_hashes = {row['path']: row['sha256'] for row in cat_exchange.get('files', [])}
    exchange_vendor_dir = web_root / 'vendor/exchange-mark'
    if exchange_vendor_dir.is_dir():
        for path in sorted(exchange_vendor_dir.rglob('*')):
            if not path.is_file():
                continue
            rel = path.relative_to(root).as_posix()
            if path.suffix.lower() in IMAGE_EXTENSIONS:
                expected_images.add(rel)
            sub = path.relative_to(exchange_vendor_dir).as_posix()
            if sub not in exchange_hashes:
                findings.append(f'unrecognized exchange-mark asset: {rel}')
            elif file_sha256(path) != exchange_hashes[sub]:
                findings.append(f'exchange-mark hash mismatch: {rel}')

    site_exchange = root / 'site/assets/exchange-mark-small.svg'
    if site_exchange.is_file():
        expected_images.add('site/assets/exchange-mark-small.svg')
        if file_sha256(site_exchange) != exchange_hashes.get('svg/exchange-mark-small.svg'):
            findings.append('site/assets/exchange-mark-small.svg differs from catalog')

    # 4. Complete image inventory scan across web/, site/, docs/, assets/.
    actual_images: set[str] = set()
    for folder_name in ('web', 'site', 'docs', 'assets'):
        folder = root / folder_name
        if not folder.is_dir():
            continue
        for path in sorted(folder.rglob('*')):
            if path.is_file() and path.suffix.lower() in IMAGE_EXTENSIONS:
                rel = path.relative_to(root).as_posix()
                actual_images.add(rel)
                if rel not in expected_images:
                    findings.append(f'unmanifested image: {rel}')

    # 5. Help-layer bindings (CONTEXT-HELP 0.6/0.7 items Q and R).
    help_layer_path = web_root / 'ui/help-layer.js'
    help_css_path = web_root / 'styles/help.css'
    if not help_layer_path.is_file() or not help_css_path.is_file():
        findings.append('missing help-layer.js or help.css')
    else:
        layer_text = help_layer_path.read_text(encoding='utf-8')
        css_text = help_css_path.read_text(encoding='utf-8')
        if 'help-head.svg' not in layer_text or 'alt: strings.appName' not in layer_text:
            findings.append('help-layer.js missing help.head mark with strings.appName alt')
        if 'export function entryGlyph(' not in layer_text or 'glyph(item.glyph)' not in layer_text:
            findings.append('help-layer.js missing per-element ICON-SET glyph rendering')
        if '.help-note-name .glyph' not in css_text:
            findings.append('help.css missing .help-note-name .glyph sizing rule')

    # 6. Adjacent-name alt="" checks (PRODUCT-IDENTITY rule 11, EXCHANGE-MARK rule 10).
    readme_path = root / 'README.md'
    if readme_path.is_file():
        readme_text = readme_path.read_text(encoding='utf-8')
        for tag, attrs in TagCollector(readme_text).tags:
            if tag == 'img' and attrs.get('src') == 'site/assets/readme-head.svg' and attrs.get('alt') != '':
                findings.append('README.md readme-head.svg must carry alt="" beside visible product name')

    for locale_rel in ('site/index.html', 'site/ru/index.html', 'site/uk/index.html'):
        page_path = root / locale_rel
        if not page_path.is_file():
            continue
        tags = TagCollector(page_path.read_text(encoding='utf-8')).tags
        icons = [attrs for tag, attrs in tags if tag == 'img' and 'product-icon' in (attrs.get('class') or '').split()]
        if not icons or any(attrs.get('alt') != '' for attrs in icons):
            findings.append(f'{locale_rel} product-icon must carry alt="" beside visible product name')
        marks = [attrs for tag, attrs in tags if tag == 'img' and 'inline-mark' in (attrs.get('class') or '').split()]
        if not marks or any(attrs.get('alt') != '' for attrs in marks):
            findings.append(f'{locale_rel} inline-mark must carry alt="" beside visible link text')

    # 7. Diagram source check across README.md and maintained docs/.
    diagram_count = 0
    doc_candidates: list[Path] = []
    if readme_path.is_file():
        doc_candidates.append(readme_path)
    docs_dir = root / 'docs'
    if docs_dir.is_dir():
        for path in sorted(docs_dir.rglob('*')):
            if not path.is_file() or path.suffix.lower() not in DOC_SCAN_EXTENSIONS:
                continue
            rel = path.relative_to(root).as_posix()
            if rel.startswith(('docs/origin/', 'dev/contracts/', 'site/assets/', 'site/styles/', 'site/fonts/')):
                continue
            doc_candidates.append(path)

    for doc_path in doc_candidates:
        rel_doc = doc_path.relative_to(root).as_posix()
        text = doc_path.read_text(encoding='utf-8')
        if doc_path.suffix == '.md':
            for match in MERMAID_FENCE_RE.finditer(text):
                diagram_count += 1
            cleaned = re.sub(r'```.*?```', '', text, flags=re.DOTALL)
            for _alt, target in MD_IMAGE_RE.findall(cleaned):
                resolved = (doc_path.parent / target.split()[0]).resolve()
                if not resolved.is_relative_to(root.resolve()):
                    findings.append(f'{rel_doc}: external or escaping image {target}')
                    continue
                target_rel = resolved.relative_to(root.resolve()).as_posix()
                if target_rel not in expected_images:
                    has_source = any((resolved.with_suffix(ext)).is_file() for ext in DIAGRAM_SOURCE_EXTENSIONS)
                    if not has_source:
                        findings.append(f'{rel_doc}: image/diagram without manifest or text source: {target_rel}')
                    else:
                        diagram_count += 1
            for img_match in HTML_IMG_RE.finditer(cleaned):
                src_match = re.search(r'\bsrc=["\']([^"\']+)["\']', img_match.group(0))
                if not src_match:
                    continue
                target_rel = (doc_path.parent / src_match.group(1)).resolve().relative_to(root.resolve()).as_posix()
                if target_rel not in expected_images:
                    findings.append(f'{rel_doc}: unmanifested <img> {target_rel}')
            if INLINE_SVG_RE.search(cleaned):
                findings.append(f'{rel_doc}: inline <svg> without source generator')
        else:
            for tag, attrs in TagCollector(text).tags:
                if tag == 'svg':
                    findings.append(f'{rel_doc}: inline <svg> without source generator')
                elif tag == 'img':
                    src = attrs.get('src') or ''
                    resolved = (doc_path.parent / src).resolve()
                    if not resolved.is_relative_to(root.resolve()):
                        findings.append(f'{rel_doc}: external <img> {src}')
                        continue
                    target_rel = resolved.relative_to(root.resolve()).as_posix()
                    if target_rel not in expected_images:
                        has_source = any((resolved.with_suffix(ext)).is_file() for ext in DIAGRAM_SOURCE_EXTENSIONS)
                        if not has_source:
                            findings.append(f'{rel_doc}: unmanifested <img> {target_rel}')
                        else:
                            diagram_count += 1

    if findings:
        details = '\n'.join(f'FAIL {item}' for item in findings)
        return 1, f'{details}\nIMAGES: FAIL ({len(findings)} findings)'
    return 0, f'IMAGES: PASS ({len(actual_images)} images, {len(glyph_files)} glyphs, {diagram_count} diagrams)'


def build_fixture(root: Path, catalog: Path) -> None:
    root.mkdir(parents=True, exist_ok=True)
    cat_family_dir = catalog / 'product-identity/family' / FAMILY_KEY
    cat_family_json = cat_family_dir / 'family-mark.json'
    cat_exchange_json = catalog / 'exchange-mark/artwork/MANIFEST.json'
    cat_glyph = catalog / 'iconography/glyphs/app.help.svg'
    ex_small = catalog / 'exchange-mark/artwork/svg/exchange-mark-small.svg'

    (root / 'CLAUDE.md').write_text(f'catalog at `{catalog}`\n', encoding='utf-8')
    fam_dir = root / 'assets/identity/family' / FAMILY_KEY
    fam_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(cat_family_json, fam_dir / 'family-mark.json')
    fam_data = json.loads(cat_family_json.read_text(encoding='utf-8'))
    for rel_name in fam_data['files']:
        dest = fam_dir / rel_name
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(cat_family_dir / rel_name, dest)

    (root / 'assets/identity/master').mkdir(parents=True, exist_ok=True)
    master_svg = root / 'assets/identity/master/mark.svg'
    master_svg.write_bytes(b'<svg xmlns="http://www.w3.org/2000/svg"/>')
    (root / 'site/assets').mkdir(parents=True, exist_ok=True)
    shutil.copy2(ex_small, root / 'site/assets/exchange-mark-small.svg')
    (root / 'site/assets/icon.svg').write_bytes(b'<svg xmlns="http://www.w3.org/2000/svg"/>')
    (root / 'site/assets/readme-head.svg').write_bytes(b'<svg xmlns="http://www.w3.org/2000/svg"/>')

    manifest = {
        'schemaVersion': 1,
        'product': 'FastMediaSorter for Web',
        'family': FAMILY_KEY,
        'family.sha256': file_sha256(cat_family_json),
        'master': {'svg': 'assets/identity/master/mark.svg', 'sha256': file_sha256(master_svg)},
        'generator': 'py -3 scripts/build-identity.py',
        'renditions': [
            {'surface': 'site.identity', 'path': 'site/assets/icon.svg', 'format': 'svg', 'sha256': file_sha256(root / 'site/assets/icon.svg')},
            {'surface': 'readme.head', 'path': 'site/assets/readme-head.svg', 'format': 'svg', 'sha256': file_sha256(root / 'site/assets/readme-head.svg')},
        ],
    }
    (root / 'assets/identity/identity-manifest.json').write_text(json.dumps(manifest), encoding='utf-8')

    (root / 'web/vendor/icon-set').mkdir(parents=True, exist_ok=True)
    shutil.copy2(cat_glyph, root / 'web/vendor/icon-set/app.help.svg')
    (root / 'web/vendor/exchange-mark/svg').mkdir(parents=True, exist_ok=True)
    shutil.copy2(ex_small, root / 'web/vendor/exchange-mark/svg/exchange-mark-small.svg')
    (root / 'web/ui').mkdir(parents=True, exist_ok=True)
    (root / 'web/ui/help-layer.js').write_text(
        "import { element, glyph } from './components.js';\n"
        "const helpHead = 'help-head.svg';\n"
        "const mark = element('img', { src: helpHead, alt: strings.appName });\n"
        "export function entryGlyph(n) { return 'app.help'; }\n"
        "noteName.replaceChildren(glyph(item.glyph));\n",
        encoding='utf-8',
    )
    (root / 'web/styles').mkdir(parents=True, exist_ok=True)
    (root / 'web/styles/help.css').write_text('.help-note-mark{}\n.help-note-name .glyph{}\n', encoding='utf-8')

    (root / 'README.md').write_text('# <img src="site/assets/readme-head.svg" alt=""> Product\n', encoding='utf-8')
    for locale in ('site/index.html', 'site/ru/index.html', 'site/uk/index.html'):
        page = root / locale
        page.parent.mkdir(parents=True, exist_ok=True)
        rel = '' if locale == 'site/index.html' else '../'
        page.write_text(
            f'<img class="product-icon" src="{rel}assets/icon.svg" alt="">'
            f'<a href="#"><img class="inline-mark" src="{rel}assets/exchange-mark-small.svg" alt="">Media Exchange Server</a>\n',
            encoding='utf-8',
        )


def self_test() -> int:
    catalog = resolve_catalog(ROOT)
    scratch_parent = ROOT / 'temp' / 'FMSWEB-0073'
    scratch_parent.mkdir(parents=True, exist_ok=True)
    scratch = Path(tempfile.mkdtemp(prefix='check-images-', dir=scratch_parent))
    failures = 0
    cases: list[tuple[str, int, str, object]] = [
        ('clean fixture', 0, 'IMAGES: PASS', lambda r: None),
        ('unmanifested image', 1, 'unmanifested image', lambda r: (r / 'web/extra.png').write_bytes(b'x')),
        ('unused vendored glyph', 1, 'unused vendored glyph',
         lambda r: shutil.copy2(catalog / 'iconography/glyphs/app.theme.svg', r / 'web/vendor/icon-set/app.theme.svg')),
        ('redundant inline-mark alt', 1, 'inline-mark must carry alt=""',
         lambda r: (r / 'site/index.html').write_text(
             '<img class="product-icon" src="assets/icon.svg" alt="">'
             '<img class="inline-mark" src="assets/exchange-mark-small.svg" alt="Media Exchange Server">',
             encoding='utf-8')),
        ('stale family hash', 1, 'family.sha256 differs',
         lambda r: (r / 'assets/identity/identity-manifest.json').write_text(
             (r / 'assets/identity/identity-manifest.json').read_text(encoding='utf-8').replace(
                 file_sha256(catalog / 'product-identity/family' / FAMILY_KEY / 'family-mark.json'), '0' * 64),
             encoding='utf-8')),
        ('missing catalog', 2, 'COULD NOT VERIFY', lambda r: (r / 'CLAUDE.md').write_text('catalog at `Z:\\missing`\n', encoding='utf-8')),
    ]
    try:
        for idx, (name, want_code, want_text, mutate) in enumerate(cases):
            case_dir = scratch / f'case{idx:02d}'
            build_fixture(case_dir, catalog)
            mutate(case_dir)
            override = Path('Z:/missing') if name == 'missing catalog' else catalog
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                code, msg = check_repo(case_dir, None if name == 'missing catalog' else override)
            ok = code == want_code and want_text in msg
            print(f'{"ok" if ok else "FAIL"} {name} (exit {code}, expected {want_code})')
            if not ok:
                failures += 1
                print('  ' + msg)
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    verdict = 'PASS' if failures == 0 else 'FAIL'
    print(f'SELFTEST: {verdict} ({len(cases)} cases, {failures} failed)')
    return 0 if failures == 0 else 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=ROOT)
    parser.add_argument('--self-test', action='store_true')
    args = parser.parse_args()
    if args.self_test:
        return self_test()
    code, msg = check_repo(args.root.resolve())
    print(msg, file=sys.stderr if code == 2 else sys.stdout)
    return code


if __name__ == '__main__':
    raise SystemExit(main())
