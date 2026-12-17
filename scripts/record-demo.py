#!/usr/bin/env python3
"""Record the silent product demo capture of FastMediaSorter for Web.

Serves web/ locally on 127.0.0.1, generates synthetic public-domain-safe sample
images in a temporary folder, walks the real UI in headless Chromium via
Playwright, and encodes the single recorded master into:
  - site/assets/demo.mp4        (silent H.264 MP4 for the product site)
  - site/assets/demo-poster.png (poster frame for the site <video> element)
  - site/assets/demo.gif        (compact animated GIF for README.md)

Usage: py -3 scripts/record-demo.py
Exit codes: 0 PASS, 1 recording/encoding failed, 2 missing dependency.
"""

from __future__ import annotations

import functools
import http.server
import math
import shutil
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT / "web"
ASSETS_DIR = ROOT / "site" / "assets"


def generate_demo_images(target_dir: Path) -> list[Path]:
    """Create four clean synthetic sample photographs (zero private/copyrighted data)."""
    from PIL import Image, ImageDraw

    target_dir.mkdir(parents=True, exist_ok=True)
    specs = [
        ("01_sunrise_coast.png", (18, 42, 86), (242, 148, 72), (255, 224, 130), "coast"),
        ("02_alpine_dusk.png", (14, 24, 58), (68, 108, 178), (225, 238, 255), "peaks"),
        ("03_meadow_noon.png", (42, 132, 214), (168, 224, 248), (62, 152, 74), "hills"),
        ("04_studio_shapes.png", (22, 28, 38), (36, 56, 84), (14, 102, 204), "geo"),
    ]
    paths: list[Path] = []
    w, h = 1280, 800
    for filename, c_top, c_bot, c_accent, motif in specs:
        img = Image.new("RGB", (w, h))
        draw = ImageDraw.Draw(img)
        for y in range(h):
            t = y / max(1, h - 1)
            r = int(c_top[0] * (1 - t) + c_bot[0] * t)
            g = int(c_top[1] * (1 - t) + c_bot[1] * t)
            b = int(c_top[2] * (1 - t) + c_bot[2] * t)
            draw.line([(0, y), (w, y)], fill=(r, g, b))
        if motif == "coast":
            draw.ellipse([860, 140, 1040, 320], fill=c_accent)
            draw.rectangle([0, 480, w, h], fill=(24, 68, 118))
            for band in range(7):
                yy = 505 + band * 34
                span = 190 - band * 18
                draw.rounded_rectangle([950 - span, yy, 950 + span, yy + 10], radius=5, fill=(248, 205, 118))
            draw.polygon([(0, 480), (340, 380), (540, 480)], fill=(30, 38, 54))
        elif motif == "peaks":
            for idx in range(28):
                sx = (idx * 173 + 60) % (w - 80)
                sy = (idx * 97 + 40) % 280
                rad = 2 + (idx % 3)
                draw.ellipse([sx, sy, sx + rad * 2, sy + rad * 2], fill=c_accent)
            draw.polygon([(0, 620), (280, 260), (560, 620)], fill=(28, 44, 78))
            draw.polygon([(380, 640), (740, 210), (1100, 640)], fill=(38, 58, 98))
            draw.polygon([(700, 255), (740, 210), (785, 260), (748, 245)], fill=c_accent)
            draw.polygon([(820, 650), (1120, 310), (w, 560), (w, h), (0, h), (0, 620)], fill=(18, 28, 52))
        elif motif == "hills":
            draw.ellipse([160, 90, 290, 220], fill=(255, 246, 196))
            draw.ellipse([-120, 430, 820, 960], fill=(74, 164, 82))
            draw.ellipse([440, 470, 1420, 980], fill=c_accent)
            for tree_x in (240, 310, 880, 960, 1020):
                draw.rectangle([tree_x - 8, 470, tree_x + 8, 530], fill=(92, 62, 42))
                draw.ellipse([tree_x - 32, 420, tree_x + 32, 490], fill=(38, 112, 54))
        else:
            for ring in range(5):
                pad = 80 + ring * 48
                color = (14 + ring * 24, 102 + ring * 22, 204)
                draw.ellipse([360 + ring * 30, pad, 920 - ring * 30, h - pad], outline=color, width=10)
            for i in range(6):
                angle = i * math.pi / 3.0
                cx = int(640 + 210 * math.cos(angle))
                cy = int(400 + 210 * math.sin(angle))
                draw.rounded_rectangle([cx - 46, cy - 46, cx + 46, cy + 46], radius=14, fill=(46 + i * 28, 148, 220 - i * 18))
        out = target_dir / filename
        img.save(out, format="PNG", optimize=True)
        paths.append(out)
    return paths


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:
        return


def start_static_server(directory: Path) -> tuple[http.server.ThreadingHTTPServer, int]:
    handler = functools.partial(QuietHandler, directory=str(directory))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    port = int(server.server_address[1])
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, port


def run_ffmpeg(args: list[str]) -> None:
    proc = subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", *args], capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg failed ({proc.returncode}): {proc.stderr.strip()}")


def main() -> int:
    try:
        from playwright.sync_api import sync_playwright
        import PIL  # noqa: F401
    except ImportError as exc:
        print(f"DEMO: ERROR - missing Python dependency: {exc}", file=sys.stderr)
        return 2

    if shutil.which("ffmpeg") is None:
        print("DEMO: ERROR - ffmpeg not found on PATH", file=sys.stderr)
        return 2

    ASSETS_DIR.mkdir(parents=True, exist_ok=True)
    mp4_path = ASSETS_DIR / "demo.mp4"
    poster_path = ASSETS_DIR / "demo-poster.png"
    gif_path = ASSETS_DIR / "demo.gif"

    with tempfile.TemporaryDirectory(prefix="fmsweb-demo-") as tmp_str:
        tmp = Path(tmp_str)
        media_dir = tmp / "media"
        raw_dir = tmp / "video"
        raw_dir.mkdir(parents=True, exist_ok=True)
        sample_files = generate_demo_images(media_dir)

        server, port = start_static_server(WEB_DIR)
        base_url = f"http://127.0.0.1:{port}/"
        raw_video: Path | None = None
        try:
            with sync_playwright() as pw:
                browser = pw.chromium.launch(channel="chrome", headless=True)
                context = browser.new_context(
                    viewport={"width": 1280, "height": 720},
                    device_scale_factor=1,
                    color_scheme="dark",
                    record_video_dir=str(raw_dir),
                    record_video_size={"width": 1280, "height": 720},
                )
                page = context.new_page()
                page.goto(base_url, wait_until="networkidle")
                page.wait_for_timeout(1600)

                # Open Local media surface and load synthetic demo images.
                page.goto(f"{base_url}#/local", wait_until="networkidle")
                page.wait_for_timeout(800)
                file_input = page.locator('input[type="file"]:not([webkitdirectory])').first
                file_input.set_input_files([str(p) for p in sample_files])
                page.wait_for_timeout(1000)

                # Open the first synthetic photo in the viewer and scroll the viewer into view.
                first_item = page.locator('.local-item[data-index="0"]').first
                if first_item.count() > 0:
                    first_item.click()
                    page.wait_for_timeout(1200)
                viewer = page.locator(".viewer-pane, .local-workspace, .viewer-stage").first
                if viewer.count() > 0:
                    viewer.scroll_into_view_if_needed()
                    page.wait_for_timeout(500)

                # Capture poster frame while a synthetic demo photo is open in the viewer.
                page.screenshot(path=str(poster_path))

                # Step through the demo photos in the viewer.
                for _ in range(3):
                    page.keyboard.press("ArrowRight")
                    page.wait_for_timeout(1300)

                # Toggle list and back to grid view if controls exist.
                list_radio = page.locator("#local-mode-list")
                if list_radio.count() > 0:
                    list_radio.check(force=True)
                    page.wait_for_timeout(1100)
                grid_radio = page.locator("#local-mode-grid")
                if grid_radio.count() > 0:
                    grid_radio.check(force=True)
                    page.wait_for_timeout(900)

                # Open F1 context help briefly, then dismiss.
                page.keyboard.press("F1")
                page.wait_for_timeout(1500)
                page.keyboard.press("Escape")
                page.wait_for_timeout(600)

                # Show Exchange account surface and Settings -> About.
                page.goto(f"{base_url}#/exchange", wait_until="networkidle")
                page.wait_for_timeout(1400)
                page.goto(f"{base_url}#/settings/about", wait_until="networkidle")
                page.wait_for_timeout(1600)

                video = page.video
                context.close()
                browser.close()
                if video is not None:
                    raw_video = Path(video.path())
        finally:
            server.shutdown()
            server.server_close()

        if raw_video is None or not raw_video.is_file():
            print("DEMO: FAIL - Playwright produced no recorded video", file=sys.stderr)
            return 1

        # Encode silent MP4 (960x540 H.264 yuv420p +faststart).
        run_ffmpeg([
            "-i", str(raw_video),
            "-vf", "scale=960:540:flags=lanczos",
            "-c:v", "libx264",
            "-crf", "26",
            "-preset", "medium",
            "-pix_fmt", "yuv420p",
            "-an",
            "-movflags", "+faststart",
            str(mp4_path),
        ])

        # Encode compact GIF for README.md (720px wide, 6 fps, two-pass palette).
        palette = tmp / "palette.png"
        run_ffmpeg([
            "-i", str(mp4_path),
            "-vf", "fps=6,scale=720:-1:flags=lanczos,palettegen=max_colors=128:stats_mode=diff",
            str(palette),
        ])
        run_ffmpeg([
            "-i", str(mp4_path),
            "-i", str(palette),
            "-lavfi", "fps=6,scale=720:-1:flags=lanczos[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=3",
            str(gif_path),
        ])

    # Resize poster to match MP4 dimensions (960x540) to keep assets compact.
    from PIL import Image

    with Image.open(poster_path) as im:
        im.resize((960, 540), Image.Resampling.LANCZOS).save(poster_path, format="PNG", optimize=True)

    probe = subprocess.run(
        [
            "ffprobe", "-v", "error",
            "-show_entries", "format=duration:stream=width,height,codec_type",
            "-of", "default=noprint_wrappers=1",
            str(mp4_path),
        ],
        capture_output=True, text=True,
    )
    print(f"DEMO: PASS - mp4={mp4_path.stat().st_size}B gif={gif_path.stat().st_size}B poster={poster_path.stat().st_size}B")
    if probe.returncode == 0:
        print(probe.stdout.strip())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
