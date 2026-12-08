# <img src="docs/assets/readme-head.svg" width="48" height="48" alt=""> FastMediaSorter for Web

FastMediaSorter for Web brings browsing, playback, quick folder sorting and Media Exchange Server access to your browser on systems where the native programs do not run - macOS, Linux, ChromeOS, iOS and iPadOS - and for anyone who cannot install a program.

- **Product page:** [serzhyale.github.io/FastMediaSorter_WEB](https://serzhyale.github.io/FastMediaSorter_WEB/) ([RU](https://serzhyale.github.io/FastMediaSorter_WEB/ru/) · [UK](https://serzhyale.github.io/FastMediaSorter_WEB/uk/))
- **Guide:** [Quick-start guide](https://serzhyale.github.io/FastMediaSorter_WEB/guide.html)
- **What's new:** [Release notes](https://serzhyale.github.io/FastMediaSorter_WEB/whats-new.html)
- **Privacy:** [Privacy & permissions](https://serzhyale.github.io/FastMediaSorter_WEB/privacy.html)
- **Support:** [Support & compatibility](https://serzhyale.github.io/FastMediaSorter_WEB/support.html)
- **Releases:** [GitHub Releases](https://github.com/SerZhyAle/FastMediaSorter_WEB/releases/latest)

![FastMediaSorter for Web silent walkthrough](docs/assets/demo.gif)

## Your own files

- Browse a folder, view images and animated images, play video and audio, and run a slideshow.
- Choose a separate music folder for a slideshow; music pauses for video and audio slides. Some browsers require choosing the folder again on a later visit.
- Sort: choose up to ten destination folders, then press `1` to `9` or `0` to move the open file into that folder and open the next one. A file with the same name in the destination is never replaced. Moving files to destination folders requires Chrome or Edge on a computer; in other browsers the control stays visible and disabled, with the reason beside it.
- Edit images and animations: rotate, flip, crop with live handles, adjust brightness, contrast, saturation and colour filters, draw shapes/text/eraser with undo and redo, save over the original or as PNG, JPEG, BMP, TIFF or WebP preserving EXIF, and convert animated GIF, APNG or WebP into H.264 MP4 where WebCodecs supports it.
- Edit text and Notes: create new text notes or blank canvases, edit TXT and Markdown in place with safe preview, find/replace and local auto-save drafts, and manage Notes newest first with search, share, export and optional `Documents/Notes` folder access.
- Capture media: take camera photos with lens, zoom, aspect, grid and opt-in GPS geotagging, record H.264 MP4 camera/screen video and AAC M4A voice notes with strict format validation and recovery staging, take PNG screenshots, and save or copy video frames named by wall-clock time and optional playback timecode.
- Read and translate text: press `T` on a picture in the viewer to read its text and lay the translation over it in the picture's own colours (`T` again hides and shows it, `Shift+T` translates every picture you open), or turn a photo or screenshot into text on the OCR screen - crop, recognize, translate and save it as `.txt`. Recognition and translation run on your device. English, Russian and Ukrainian language packs download when you ask, from `raw.githubusercontent.com` (recognition) and Mozilla's `firefox-settings-attachments.cdn.mozilla.net` (translation), and each is checked against its SHA-256 digest; a folder on your own server or files you import work too. Russian and Ukrainian translate into each other through English. Your pictures and text never leave the browser.
- Secure containers and local source PIN: open, pack and unpack suite-1 `.fd-sec` containers locally in memory with pre-handoff byte verification and explicit download handoff, opt-in tab-only viewing password reuse, and an optional local numeric PIN gate for saved folders.

## Your exchange account

The browser acts as one more device of your account on a [Media Exchange Server](https://serzhyale.github.io/FastMediaSorter_mob_v2/docs/media-exchange-portal/exchange-server.html), using the shared `DEVICE-EXCHANGE` protocol. Connecting to an exchange account is distinct from installing the Windows program's local SFTP folder sharing: the account lives on a server its owner runs, the browser has no SFTP of its own, and no Windows installation is required to use this web app.

- Register from an invitation: a link or connection string opens the page with the invitation filled in, and you choose a login and a password. Delete the account from the same place.
- View your devices and resources, receive your account's broadcasts and use the shared clipboard.
- In Settings → External control, choose a device on your account and send commands it offers. The browser asks for confirmation before sending a data-changing, device power/screen or terminal command.
- Connection diagnosis explains why a connection fails, in the same words as the native programs.
- The server owner runs server administration directly from the browser.
- The device's private key never leaves the browser, and the server cannot read sealed content.

Learn more on the shared [Media exchange between your devices](https://serzhyale.github.io/FastMediaSorter_mob_v2/docs/media-exchange-portal/) portal.

## Native family programs

What only an operating system can do - listen on a port, work after the tab closes, use raw sockets or pair with a watch - stays with the native programs:

- [Fast Media Sorter & Organizer](https://serzhyale.github.io/FastMediaSorter_mob_v2/) (Android)
- [Fast Media Sorter & Sharing for Windows](https://serzhyale.github.io/FastMediaSorter_Lite/) (Windows) - Media and file manager for Windows: sort photos and videos with one key

The Windows program installs as four optional parts - a media and file manager, local SFTP folder sharing, scheduled file operations and a Media Exchange Server that you run yourself - and you start with the manager or with the folder-sharing server; neither needs the other. The Media Exchange Server is not included in any published package of the Windows program at present, and this exchange account works on a server run by its owner; neither the Windows viewer nor any of its components is required to use this web app. The [Windows program's own page](https://serzhyale.github.io/FastMediaSorter_Lite/) names its components and its install choices.

## About and diagnostics

- Open Settings → About for the guide, support, privacy information, license, downloads and source code.
- The About page saves a diagnostic report on request: a ZIP archive with a summary of the browser, page settings and the current visit log. It holds no file or folder names, passwords or account details, is created on the device only when you press the button, and is never sent anywhere.
- The About page shows the version of the page you run, and the same version is in the diagnostic report.
- Where the browser trusts the certificate of the server that serves the page, the page keeps a cached copy of its own files, so it opens without a network. A newer version is announced under the header and replaces the running one only when you press Update now; your open work stays as it is until then. Where the browser refuses a cached copy - an untrusted certificate, an insecure connection - the About page says why, and the page works as usual while you are online.

## Run it on your server

A Media Exchange Server serves this page from the root of its HTTPS port. Unpack the release bundle, point the server's web directory at its `web` folder with `fms-exchange-server admin set --web-dir <folder>` and restart the server; the page then opens at the server's address, and an invitation link opens it with the invitation filled in. Each operator serves the page on their own server's address; nothing else is needed.

## Browsers

Current and previous major version of Chrome, Edge, Firefox (plus current ESR), Safari on macOS and Safari on iOS and iPadOS, and current Samsung Internet. A function a browser cannot run stays visible and disabled, with one line saying why.

## Project & contact

- Static HTML, CSS and ES modules under `web/` with no build step; dependencies vendored under `web/vendor/`.
- License: MIT ([LICENSE](LICENSE)).
- Author: [SZA](https://sza.od.ua) · GitHub: [SerZhyAle](https://github.com/SerZhyAle) · Email: `sza@ukr.net`
