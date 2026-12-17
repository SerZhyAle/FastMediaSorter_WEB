#!/usr/bin/env python3
"""Render FastMediaSorter for Web's PRODUCT-IDENTITY manifest and artwork.

Usage: py -3 scripts/build-identity.py [--check]
Exit codes: 0 generated or matched, 1 artwork mismatch, 2 could not verify.
"""

from __future__ import annotations

import argparse
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import re
import struct
import sys
from xml.etree import ElementTree


ROOT = Path(__file__).resolve().parents[1]
IDENTITY = Path('assets/identity')
APP = Path('web/assets/identity')
SITE = Path('site/assets')
FAMILY_KEY = 'fastmediasorter'
FAMILY = IDENTITY / 'family' / FAMILY_KEY
PRODUCT = 'FastMediaSorter for Web'
FONT = Path('site/fonts/manrope-latin.woff2')
SIGNIFIER = 'signifiers/web.svg'
BADGE = 'badges/debug.svg'
HINTED_SIZES = (16, 20, 24, 32)
ICO_SIZES = (16, 32, 48)
ART_SPAN = 240
TONES = ('lit', 'base', 'shade')
SVG_NS = 'http://www.w3.org/2000/svg'


class ArtworkMismatch(ValueError):
    pass


def digest(data: bytes) -> str:
    return sha256(data).hexdigest()


def read_family(folder: Path) -> bytes:
    manifest = folder / 'family-mark.json'
    data = manifest.read_bytes()
    inventory = json.loads(data)
    if inventory['schemaVersion'] != 1 or inventory['family'] != FAMILY_KEY:
        raise ValueError(f'unsupported family manifest: {manifest}')
    actual = {path.relative_to(folder).as_posix() for path in folder.rglob('*') if path.is_file()}
    if actual != {'family-mark.json', *inventory['files']}:
        raise ArtworkMismatch(f'missing or extra files in {folder}')
    for name, expected in inventory['files'].items():
        if digest((folder / name).read_bytes()) != expected:
            raise ArtworkMismatch(f'family hash mismatch: {folder / name}')
    return data


def catalog_family() -> Path:
    configured = os.environ.get('SZA_CONTRACTS_ROOT')
    if not configured:
        locator = re.search(r'catalog at `([^`]+)`', (ROOT / 'CLAUDE.md').read_text(encoding='utf-8'))
        if locator is None:
            raise ValueError('CLAUDE.md has no catalog locator')
        configured = locator[1]
    return Path(configured) / 'product-identity' / 'family' / FAMILY_KEY


def number(value: float) -> str:
    return f'{value:.5f}'.rstrip('0').rstrip('.')


def svg(width: int, height: int, body: str) -> bytes:
    return (f'<svg xmlns="{SVG_NS}" width="{width}" height="{height}" '
            f'viewBox="0 0 {width} {height}">\n{body}\n</svg>\n').encode('utf-8')


class FamilyMark:
    def __init__(self, manifest: bytes):
        self.canvas = json.loads(manifest)['canvas']
        self.center = self.canvas / 2
        self.tokens = json.loads((ROOT / FAMILY / 'tokens.json').read_bytes())['tokens']
        self.shapes = {}
        for path in (ROOT / FAMILY).rglob('*.svg'):
            key = path.relative_to(ROOT / FAMILY).as_posix()
            self.shapes[key] = [node.attrib for node in ElementTree.parse(path).getroot().findall(f'{{{SVG_NS}}}path')]
        self.tone_for_fill = {self.token(f'blue.{tone}', 'light'): tone for tone in TONES}

    def token(self, role: str, theme: str) -> str:
        return self.tokens[f'family.{role}'][theme]

    def paths(self, name: str, theme: str = 'light') -> str:
        paths = []
        for attrs in self.shapes[name]:
            fill = attrs['fill']
            tone = self.tone_for_fill.get(fill)
            style = ''
            if tone and theme == 'adaptive':
                style = f' class="{tone}"'
            elif tone and theme == 'dark':
                fill = self.token(f'blue.{tone}', theme)
            paths.append(f'<path{style} fill="{fill}" d="{attrs["d"]}"/>')
        return '\n'.join(paths)

    def adaptive_style(self) -> str:
        colors = ''.join(f'.{tone}{{fill:{self.token(f"blue.{tone}", "dark")}}}' for tone in TONES)
        return f'<style>@media (prefers-color-scheme: dark){{{colors}}}</style>\n'

    def place(self, body: str, x: float, y: float, span: float) -> str:
        transform = (f'translate({number(x)} {number(y)}) scale({number(span / ART_SPAN)}) '
                     f'translate({number(-self.center)} {number(-self.center)})')
        return f'<g transform="{transform}">\n{body}\n</g>'

    def color_form(self, form: str, theme: str, signifier: bool, debug: bool) -> str:
        suffix = '-dark' if theme == 'dark' else ''
        paths = [self.paths(f'masters/mark-{form}{suffix}.svg', theme)]
        if signifier:
            paths.append(self.paths(SIGNIFIER, theme))
        if debug:
            paths.append(self.paths(BADGE))
        return '\n'.join(paths)

    def hinted(self, size: int, theme: str) -> str:
        return self.paths(f'masters/mark-small-{size}.svg', theme)

    def icon(self, size: int, *, theme: str = 'light', plate: str = '', debug: bool = False) -> bytes:
        if size in HINTED_SIZES and not plate:
            body = self.hinted(size, theme)
        else:
            full = size >= 48
            form = 'full' if full else 'small'
            span = size * (0.60 if plate else 0.88)
            paths = self.color_form(form, theme, full, debug and full)
            body = self.place(paths, size / 2, size / 2, span)
        if plate:
            radius = number(size * 0.22 if plate == 'rounded' else 0)
            body = (f'<rect width="{size}" height="{size}" rx="{radius}" '
                    f'fill="{self.token("background", theme)}"/>\n{body}')
        if theme == 'adaptive':
            body = self.adaptive_style() + body
        return svg(size, size, body)

    def mask(self) -> bytes:
        size = 16
        geometry = ''.join(attrs['d'] for attrs in self.shapes['masters/mark-mono.svg'])
        body = self.place(f'<path fill="#000000" d="{geometry}"/>', size / 2, size / 2, size - 2)
        return svg(size, size, body)


def outline(text: str, font) -> tuple[str, float]:
    from fontTools.pens.svgPathPen import SVGPathPen
    from fontTools.pens.transformPen import TransformPen

    glyphs = font.getGlyphSet(location={'wght': 800})
    cmap = font.getBestCmap()
    pen = SVGPathPen(glyphs, ntos=number)
    advance = 0
    for char in text:
        glyph = glyphs[cmap[ord(char)]]
        glyph.draw(TransformPen(pen, (1, 0, 0, 1, advance, 0)))
        advance += glyph.width
    return pen.getCommands(), advance


def lockup(art: FamilyMark, width: int, height: int, font) -> bytes:
    rows = [outline(text, font) for text in ('FastMediaSorter', 'for Web')]
    span = height * 0.38
    leading = width / 3
    # One arrowhead of clear space follows the mark (64 of 240 family units).
    start = leading + span * (0.5 + 64 / ART_SPAN)
    scale = min(72 / font['head'].unitsPerEm, (width - start - 64) / max(advance for _, advance in rows))
    em = scale * font['head'].unitsPerEm
    fill = art.token('mono.dark', 'light')
    body = [f'<rect width="{width}" height="{height}" fill="{art.token("background", "light")}"/>',
            art.place(art.color_form('full', 'light', signifier=True, debug=False), leading, height / 2, span)]
    for index, (geometry, _) in enumerate(rows):
        baseline = height / 2 + (index - 0.25) * em
        transform = f'translate({number(start)} {number(baseline)}) scale({number(scale)} {number(-scale)})'
        body.append(f'<path fill="{fill}" transform="{transform}" d="{geometry}"/>')
    return svg(width, height, '\n'.join(body))


def png(vector: bytes) -> bytes:
    import pymupdf

    with pymupdf.open(stream=vector, filetype='svg') as document:
        return document[0].get_pixmap(alpha=True).tobytes('png')


def ico(art: FamilyMark, theme: str, debug: bool) -> bytes:
    frames = [png(art.icon(size, theme=theme, debug=debug)) for size in ICO_SIZES]
    directory = BytesIO()
    directory.write(struct.pack('<3H', 0, 1, len(frames)))
    offset = 6 + 16 * len(frames)
    for size, frame in zip(ICO_SIZES, frames, strict=True):
        directory.write(struct.pack('<4B2H2I', size, size, 0, 0, 1, 32, len(frame), offset))
        offset += len(frame)
    return directory.getvalue() + b''.join(frames)


def generate(family_manifest: bytes) -> dict[Path, bytes]:
    from fontTools.ttLib import TTFont

    art = FamilyMark(family_manifest)
    files = {}
    renditions = []

    def rendition(surface: str, path: Path, data: bytes, width: int, height: int):
        files[path] = data
        renditions.append({'surface': surface, 'path': path.as_posix(), 'format': path.suffix[1:],
                           'width': width, 'height': height, 'sha256': digest(data)})

    master_dir = IDENTITY / 'master'
    master = master_dir / 'mark.svg'
    small = master_dir / 'mark-small.svg'
    mono = master_dir / 'mark-mono.svg'
    files[master] = svg(art.canvas, art.canvas, art.adaptive_style() + art.color_form('full', 'adaptive', True, False))
    files[small] = svg(art.canvas, art.canvas, art.color_form('small', 'light', False, False))
    files[mono] = svg(art.canvas, art.canvas, art.paths('masters/mark-mono.svg'))
    reduced = []
    for size in HINTED_SIZES:
        path = master_dir / f'mark-small-{size}.svg'
        files[path] = art.icon(size, theme='adaptive')
        reduced.append({'name': f'hinted-{size}', 'path': path.as_posix(), 'minPx': size, 'maxPx': size})

    for app_dir, debug in ((APP, False), (IDENTITY / 'debug', True)):
        for theme, suffix in (('light', ''), ('dark', '-dark')):
            name = f'favicon{suffix}.ico'
            data = ico(art, theme, debug)
            rendition('web.favicon-ico', app_dir / name, data, max(ICO_SIZES), max(ICO_SIZES))
            if not debug:
                rendition('web.favicon-ico', SITE / name, data, max(ICO_SIZES), max(ICO_SIZES))
        adaptive = art.icon(16, theme='adaptive', debug=debug)
        mask = art.mask()
        apple = png(art.icon(180, plate='rounded', debug=debug))
        rendition('web.favicon-svg', app_dir / 'favicon.svg', adaptive, 16, 16)
        rendition('web.pinned-tab', app_dir / 'pinned-tab.svg', mask, 16, 16)
        rendition('web.apple-touch', app_dir / 'apple-touch-icon.png', apple, 180, 180)
        if not debug:
            rendition('web.favicon-svg', SITE / 'favicon.svg', adaptive, 16, 16)
            rendition('web.pinned-tab', SITE / 'pinned-tab.svg', mask, 16, 16)
            rendition('web.apple-touch', SITE / 'apple-touch-icon.png', apple, 180, 180)
        for size in (192, 512):
            rendition(f'web.manifest-{size}', app_dir / f'icon-{size}.png',
                      png(art.icon(size, plate='rounded', debug=debug)), size, size)
        rendition('web.maskable-512', app_dir / 'icon-maskable-512.png',
                  png(art.icon(512, plate='square', debug=debug)), 512, 512)
        rendition('help.head', app_dir / 'help-head.svg', art.icon(64, theme='adaptive', debug=debug), 64, 64)

    for surface, name, size in (('site.identity', 'icon.svg', 128), ('readme.head', 'readme-head.svg', 64),
                                ('hub.card', 'hub-card.svg', 96)):
        rendition(surface, SITE / name, art.icon(size, theme='adaptive'), size, size)

    with TTFont(ROOT / FONT) as font:
        for surface, name, width, height in (('web.og-image', 'og-image', 1200, 630),
                                              ('github.social-preview', 'social-preview', 1280, 640)):
            vector = lockup(art, width, height, font)
            files[IDENTITY / 'lockup' / f'{name}.svg'] = vector
            rendition(surface, SITE / f'{name}.png', png(vector), width, height)

    manifest = {
        'schemaVersion': 1,
        'product': PRODUCT,
        'family': FAMILY_KEY,
        'family.sha256': digest(family_manifest),
        'master': {'svg': master.as_posix(), 'small': small.as_posix(), 'mono': mono.as_posix(),
                   'reduced': reduced, 'background': art.token('background', 'light'), 'sha256': digest(files[master])},
        'generator': 'py -3 scripts/build-identity.py',
        'renditions': sorted(renditions, key=lambda row: (row['surface'], row['path'])),
    }
    files[IDENTITY / 'identity-manifest.json'] = (json.dumps(manifest, indent=2) + '\n').encode('utf-8')
    return files


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='compare regenerated bytes and the current catalog family')
    args = parser.parse_args()
    try:
        local_manifest = read_family(ROOT / FAMILY)
        if args.check and local_manifest != read_family(catalog_family()):
            raise ArtworkMismatch('family-mark.json differs from the current catalog')
        files = generate(local_manifest)
        changed = [path for path, data in files.items()
                   if not (ROOT / path).is_file() or (ROOT / path).read_bytes() != data]
        if args.check and changed:
            raise ArtworkMismatch('outdated outputs: ' + ', '.join(path.as_posix() for path in changed))
        for path in changed:
            target = ROOT / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(files[path])
        verdict = 'PASS' if args.check else 'GENERATED'
        print(f'PRODUCT-IDENTITY: {verdict} ({len(files)} outputs, {len(changed)} changed, family {digest(local_manifest)})')
        return 0
    except ArtworkMismatch as error:
        print(f'PRODUCT-IDENTITY: FAIL ({error})', file=sys.stderr)
        return 1
    except (ImportError, OSError, ValueError, KeyError, ElementTree.ParseError) as error:
        print(f'PRODUCT-IDENTITY: COULD NOT VERIFY ({error})', file=sys.stderr)
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
