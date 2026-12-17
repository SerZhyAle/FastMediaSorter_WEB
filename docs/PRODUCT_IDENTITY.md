# FastMediaSorter for Web identity artwork

The app, site, in-app help, README and family map use the FastMediaSorter arrows with the Web globe. The identity manifest at `assets/identity/identity-manifest.json` names every rendition and its SHA-256. The source is family master version 1 of PRODUCT-IDENTITY section 3.3. Its design record travels with the vendored artwork. The social cards use outlines from the repository's Manrope ExtraBold font. The [SIL Open Font License](../site/fonts/OFL-Manrope.txt) accompanies the font.

## Regenerate and check

Install the generator dependencies in the Python 3.12 development environment. The web app serves the resulting images as static files.

```powershell
py -3 -m pip install PyMuPDF==1.28.2 fonttools==4.68.0 Brotli==1.2.0
py -3 scripts/build-identity.py
py -3 scripts/build-identity.py --check
py -3 scripts/check-images.py
py -3 scripts/build-site.py
```

The generator reads the family files in `assets/identity/family/fastmediasorter/`. To adopt a catalog revision, replace that set with the catalog files byte for byte and regenerate. The check also reads the current family manifest from the catalog located by `CLAUDE.md` or `SZA_CONTRACTS_ROOT`. Exit 2 means the check could not verify the result, for example when the catalog is unavailable. The reference checker in PRODUCT-IDENTITY section 6 independently inspects file sizes and hashes.

## Release surfaces

- The app bundle uses the regular icons. The bundle's `test` and `debug` modes use the generated art with the family debug badge.
- GitHub Pages serves the app's site artwork from `site/assets/` in EN, RU and UK. GitHub's repository social preview uses `site/assets/social-preview.png`. Update that setting when releasing the artwork and compare the live preview with the generated image. [GitHub social preview settings](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/customizing-your-repositorys-social-media-preview)
- The family map consumes the working tree's `hub.card` rendition and its manifest digest. [Hub handoff](HUB_HANDOFF.md)

## Image, icon and diagram inventory

`py -3 scripts/check-images.py` verifies that every image file under `web/`, `site/`, `docs/` and `assets/` belongs to one of the recorded sets below and that zero unmanifested images, unused glyphs or sourceless diagrams exist:

- **Product identity renditions (`PRODUCT-IDENTITY` 0.8):** `assets/identity/identity-manifest.json` lists the vector master, small, mono and four hinted forms (`assets/identity/master/`), the two lockup sources (`assets/identity/lockup/`), and 28 generated renditions across `web/assets/identity/`, `site/assets/` and `assets/identity/debug/` derived from family master version 1 (`assets/identity/family/fastmediasorter/`, 17 files).
- **Interface and help glyphs (`ICON-SET` 0.47, `CONTEXT-HELP` 0.6/0.7):** `web/vendor/icon-set/` holds 9 active SVG glyphs copied byte for byte from `iconography/glyphs/` (`action.choose-file`, `app.help`, `app.info`, `app.settings`, `content.folder`, `nav.back`, `nav.go-to`, `nav.menu`, `source.exchange-server`). The in-app help layer renders `help.head` beside the note heading and renders each explained control's `ICON-SET` glyph before its element name.
- **Exchange server mark (`EXCHANGE-MARK` 0.7, artwork 0.6):** `web/vendor/exchange-mark/` (5 files) and `site/assets/exchange-mark-small.svg` match the catalog `MANIFEST.json` by SHA-256; inline marks next to the visible `Media Exchange Server` link text use `alt=""`.
- **Diagrams (`PRODUCT-IDENTITY` section 3.2 rules 12-16):** zero diagrams are currently shipped in `README.md`, `docs/` or `web/`. Any future diagram must keep its text source (Mermaid, DOT, PlantUML or generator script) beside the rendered output, use shared library glyphs and palette tokens, remain readable in light and dark themes and in the page's language, and describe its facts in adjacent text.
