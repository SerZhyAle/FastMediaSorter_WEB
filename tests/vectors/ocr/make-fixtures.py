"""Fixture maker of tests/ocr-engines-check.mjs: synthetic pictures of printed text for the real OCR engines.

Writes, beside itself, one PNG per language: dark text on a light ground, drawn with a system font. The text is
chosen so the script verdict of web/app/ocr-session.js can decide it - the Russian line carries letters Ukrainian
lacks (ы, э) and none of the Ukrainian-only letters, the Ukrainian line the reverse (ї, і). Nothing comes from a
person's files.

  en.png  "Good morning, friends"
  ru.png  "Мы любим эту тихую ночь"
  uk.png  "Добрий ранок, їжак і білка"

Usage: py -3 tests/vectors/ocr/make-fixtures.py
Exit codes: 0 written, 2 Pillow or a font with Cyrillic glyphs is missing.
"""
import sys
from pathlib import Path

LINES = {
    "en": "Good morning, friends",
    "ru": "Мы любим эту тихую ночь",
    "uk": "Добрий ранок, їжак і білка",
}
FONTS = (
    "C:/Windows/Fonts/arial.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
)
SIZE = 48
MARGIN = 32
PAPER = (246, 242, 230)
INK = (24, 24, 32)


def main() -> int:
    try:
        from PIL import Image, ImageDraw, ImageFont
    except ImportError:
        print("OCR-FIXTURES: CANNOT VERIFY - Pillow is not installed")
        return 2
    font_path = next((path for path in FONTS if Path(path).is_file()), None)
    if font_path is None:
        print("OCR-FIXTURES: CANNOT VERIFY - no font with Cyrillic glyphs found")
        return 2
    font = ImageFont.truetype(font_path, SIZE)
    here = Path(__file__).resolve().parent
    for language, text in LINES.items():
        left, top, right, bottom = font.getbbox(text)
        image = Image.new("RGB", (right - left + 2 * MARGIN, bottom - top + 2 * MARGIN), PAPER)
        ImageDraw.Draw(image).text((MARGIN - left, MARGIN - top), text, font=font, fill=INK)
        target = here / f"{language}.png"
        image.save(target, optimize=True)
        print(f"wrote {target.name} {image.width}x{image.height} {target.stat().st_size} bytes")
    print("OCR-FIXTURES: PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
