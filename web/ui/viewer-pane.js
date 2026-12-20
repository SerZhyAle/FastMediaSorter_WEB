import { halosAllowedForSlideshow } from '../app/letterbox-fill.js';
import { formatTime } from '../app/media-player.js';
import { findNextCompareImage } from '../app/photo-compare.js';
import {
  computeEyeCropTransform,
  detectStereoProjection,
  loadStereoOverrides,
  resolveEffectiveStereo,
} from '../app/stereo-projection.js';
import { createTextEditorSession } from '../app/text-editor.js';
import { detectBinaryBytes } from '../app/text-reader.js';
import { animationCommand, readerCommand } from '../app/viewer-keys.js';
import { detectAnimatedImage, probeAnimationToMp4Support } from '../data/animation-mp4.js';
import { decodeTextPreservingFormat } from '../data/capture-output.js';
import { createDecodeCache } from '../data/decode-cache.js';
import { isBlockedActiveOrExecutableName } from '../data/fdsec-codec.js';
import { isPlatformPhotoName } from '../data/image-codecs.js';
import { decodeJxlImage, isJxlName } from '../data/jxl-decoder.js';
import { log } from '../data/log.js';
import { commandButton, element, glyph, markUnavailable, markUnavailableGroup } from './components.js';
import { arrangeCommands, VIEWER_COMMAND_GROUPS } from './command-groups.js';
import { createAnimationBar } from './animation-bar.js';
import { openAnimationVideoDialog } from './animation-video-dialog.js';
import { createDocumentReaderView } from './document-reader-view.js';
import { openImageEditorModal } from './image-editor-view.js';
import { createViewerOcr } from './viewer-ocr.js';
import { createTextEditorView } from './text-editor-view.js';
import { buildDestinationOverlay } from './dest-overlay.js';
import { destinationsPanel } from './destinations-panel.js';
import { buildFileInfoDialog } from './file-info-dialog.js';
import { buildRenameDialog } from './file-ops-dialogs.js';
import { createLetterboxCanvas } from './letterbox-canvas.js';
import { createPlayerPane } from './player-pane.js';
import { createSlideshowBar } from './slideshow-bar.js';
import { createStereoWebGl } from './stereo-webgl.js';

// The viewer half of the local surface: the open file, its controls, the go-to-number field,
// letterbox/halo canvas, info overlay, file metadata dialog, playback resume and full screen.
// The pane node itself is kept for the life of the surface, so a page-started full screen
// survives paging; only its children are rebuilt.

const swipeDistance = 60;
const wheelPause = 180;

// ICON-SET meaning of each viewer command. A command absent here has no meaning and stays text-only:
// borrowing the glyph of another meaning is forbidden. Ids not yet in the catalog are provisional
// (web/vendor/icon-set/NOTICE.txt).
const VIEWER_GLYPHS = {
  previous: 'media.previous',
  next: 'media.next',
  compareNext: 'action.compare',
  zoomOut: 'media.zoom-out',
  zoomIn: 'media.zoom-in',
  jump: 'nav.go-to-page',
  fit: 'view.fit-screen',
  actualSize: 'view.actual-size',
  rotateLeft: 'action.rotate-left',
  rotateRight: 'action.rotate-right',
  stereoCrop: 'media.stereo-single-eye',
  openAsText: 'view.as-text',
  overlay: 'view.info-overlay',
  destOverlay: 'view.destinations-overlay',
  editImage: 'action.edit',
  editText: 'action.edit',
  replaceWithVideo: 'action.convert-to-video',
  info: 'app.info',
  rename: 'action.rename',
  deleteTrash: 'action.delete',
  undo: 'action.undo',
  sendTo: 'action.send-to',
  random: 'media.random',
  back: 'nav.close',
};

// Familiar repeated commands that may show the glyph alone on a narrow pointer layout.
const VIEWER_COMPACT = new Set(['previous', 'next', 'zoomOut', 'zoomIn', 'rotateLeft', 'rotateRight', 'fullscreen', 'back']);

function fill(text, values) {
  return text.replace(/\{(\w+)\}/gu, (match, name) => String(values[name] ?? match));
}

function nativeFullscreen(node) {
  const enabled = document.fullscreenEnabled || document.webkitFullscreenEnabled;
  const request = node.requestFullscreen || node.webkitRequestFullscreen;
  return enabled && typeof request === 'function' ? request : null;
}

function fullscreenElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || null;
}

function leaveNativeFullscreen() {
  const exit = document.exitFullscreen || document.webkitExitFullscreen;
  if (typeof exit === 'function') exit.call(document);
}

export function createViewerPane({ browser, sorter, slideshow, fileOps = null, wakeLock = null, backdropStore = null, slots, strings, compareStrings = null, editorStrings = null, readerStrings = null, getDecodeCacheBudgetMb = () => 0, captureStrings = null, ocrSession = null, ocrStrings = null, draftStore = null, allocator = null, chords, locale, format, copyText, onRequestTrashCurrent = null, onSendCurrent = null, onCompareWithNext = null, sharingStrings = null, fdsec = null, secureStrings = null, onOpenSecureEntry = null, onForgetTabPassword = null }) {
  const pane = element('section', { class: 'local-viewer', 'aria-label': strings.viewerLabel, hidden: true });
  const ocr = ocrSession && ocrStrings ? createViewerOcr(ocrSession, ocrStrings) : null;
  const decodeCache = createDecodeCache({ getBudgetMb: () => getDecodeCacheBudgetMb() });
  // Kept across rebuilds so a screen reader hears each result in the same live region.
  const sortMessage = element('p', { class: 'viewer-note sort-message', role: 'status' });
  const sortArea = element('div', { class: 'viewer-sorting' });
  const infoArea = element('div', { class: 'viewer-info-area' });
  const renameArea = element('div', { class: 'viewer-rename-area' });
  const resumeNote = element('p', { class: 'viewer-note viewer-resume-note', role: 'status', hidden: true });
  const overlayNode = element('div', { class: 'viewer-overlay', 'aria-hidden': 'true', hidden: true });
  const destOverlay = buildDestinationOverlay({
    sorter,
    slots,
    strings,
    onDelete: () => onRequestTrashCurrent?.(),
  });
  let renameOpen = false;
  const show = createSlideshowBar({ slideshow, strings, chords });
  const letterbox = createLetterboxCanvas({
    getSettings: () => browser.state.settings,
    isZoomed: () => browser.state.transform.zoom !== null,
    isFastSlideshow: () => !halosAllowedForSlideshow(slideshow.state),
  });
  let stage = null;
  let picture = null;
  let imageStereoGl = null;
  const anim = createAnimationBar({
    strings,
    allocator,
    onCanvasReady: ({ entry: animEntry, canvas: animCanvas, width, height }) => {
      if (browser.current() !== animEntry || !stage || !stage.isConnected) return;
      if (picture && picture !== animCanvas && picture.parentNode === stage) {
        stage.replaceChild(animCanvas, picture);
      } else if (!animCanvas.isConnected) {
        stage.append(animCanvas);
      }
      picture = animCanvas;
      browser.setNatural(width, height);
      ocr?.attach(animCanvas, stage);
      applyTransform();
    },
  });
  // Kept while the same file stays open, so a redraw (full screen, the go-to field) never restarts it.
  let player = null;
  let playerEntry = null;
  let textEditorView = null;
  let textEditorEntry = null;
  let docReaderView = null;
  let docReaderEntry = null;
  let editTextEntry = null;
  let openAsTextEntry = null;
  let openAsTextBinary = false;
  let binaryConfirmEntry = null;
  const readerObjectUrls = [];
  let activeModal = null;
  let lastDrawnEntry = null;
  const pointers = new Map();
  let gesture = null;
  let lastWheel = 0;

  const resize = new ResizeObserver(() => {
    if (stage) browser.setStage(stage.clientWidth, stage.clientHeight);
  });

  function labelled(label, command) {
    return chords[command] ? `${label} (${chords[command]})` : label;
  }

  function button(command, label, onActivate, rank, attributes = {}, glyphMeaning = VIEWER_GLYPHS[command]) {
    return commandButton({
      id: `viewer.${command}`, label, glyphMeaning, rank, onActivate, compact: VIEWER_COMPACT.has(command),
      attributes: { title: labelled(label, command), ...attributes },
    });
  }

  function stageCentre() {
    const box = stage.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  }

  function anchorFrom(clientX, clientY) {
    const centre = stageCentre();
    return { x: clientX - centre.x, y: clientY - centre.y };
  }

  function onPointerDown(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    stage.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size === 1) gesture = { kind: 'drag', startX: event.clientX, startY: event.clientY, moved: false };
    else if (pointers.size === 2) gesture = { kind: 'pinch', distance: pinchDistance() };
  }

  function pinchDistance() {
    const [a, b] = [...pointers.values()];
    return Math.hypot(a.x - b.x, a.y - b.y) || 1;
  }

  function onPointerMove(event) {
    const previous = pointers.get(event.pointerId);
    if (!previous || !gesture) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (gesture.kind === 'pinch' && pointers.size === 2) {
      const distance = pinchDistance();
      const [a, b] = [...pointers.values()];
      browser.zoomBy(distance / gesture.distance, anchorFrom((a.x + b.x) / 2, (a.y + b.y) / 2));
      gesture.distance = distance;
    } else if (gesture.kind === 'drag') {
      gesture.moved = true;
      browser.panBy(event.clientX - previous.x, event.clientY - previous.y);
    }
  }

  function onPointerUp(event) {
    pointers.delete(event.pointerId);
    if (gesture && gesture.kind === 'drag' && browser.state.transform.zoom === null) {
      const dx = event.clientX - gesture.startX;
      const dy = event.clientY - gesture.startY;
      const rtl = document.documentElement.dir === 'rtl';
      if (Math.abs(dx) > swipeDistance && Math.abs(dx) > Math.abs(dy)) browser.navigate((rtl ? dx > 0 : dx < 0) ? 'next' : 'previous');
    }
    gesture = pointers.size === 0 ? null : { kind: 'drag', startX: event.clientX, startY: event.clientY, moved: true };
  }

  // MEDIA-VIEWER rule 3: the wheel pages; Ctrl+wheel (and a trackpad pinch, which arrives as one)
  // zooms at the pointer and never also pages.
  function onWheel(event) {
    event.preventDefault();
    if (event.ctrlKey) {
      if (picture) browser.zoomBy(event.deltaY < 0 ? 1.25 : 1 / 1.25, anchorFrom(event.clientX, event.clientY));
      return;
    }
    const now = event.timeStamp;
    if (now - lastWheel < wheelPause || event.deltaY === 0) return;
    lastWheel = now;
    browser.navigate(event.deltaY > 0 ? 'next' : 'previous');
  }

  function isPlayable(entry) {
    return entry?.category === 'VIDEO' || entry?.category === 'AUDIO';
  }

  function dropPlayer() {
    if (player) player.dispose();
    player = null;
    playerEntry = null;
  }

  function dropTextEditor() {
    if (textEditorView) textEditorView.dispose();
    textEditorView = null;
    textEditorEntry = null;
  }

  function dropDocReader() {
    if (docReaderView) docReaderView.dispose();
    docReaderView = null;
    docReaderEntry = null;
    while (readerObjectUrls.length > 0) {
      URL.revokeObjectURL(readerObjectUrls.pop());
    }
  }

  function resolveLocalHtmlResource() {
    return async (targetSegments) => {
      const rootHandle = browser.state.source?.handle ?? null;
      if (rootHandle) {
        try {
          let dir = rootHandle;
          for (let i = 0; i < targetSegments.length - 1; i += 1) {
            dir = await dir.getDirectoryHandle(targetSegments[i], { create: false });
          }
          const fh = await dir.getFileHandle(targetSegments[targetSegments.length - 1], { create: false });
          const f = await fh.getFile();
          const name = targetSegments[targetSegments.length - 1].toLowerCase();
          if (name.endsWith('.html') || name.endsWith('.htm')) {
            return { text: await f.text() };
          }
          return { blob: f };
        } catch (error) {
          log.info(`HTML local handle lookup missed (${error && error.name})`);
        }
      }
      const src = browser.state.source;
      if (src && typeof src.list === 'function') {
        const relDir = targetSegments.slice(0, -1);
        const targetName = targetSegments[targetSegments.length - 1];
        try {
          const items = await src.list(relDir);
          const found = items.find((item) => !item.isFolder && item.name === targetName);
          if (found?.file) {
            const lower = targetName.toLowerCase();
            return (lower.endsWith('.html') || lower.endsWith('.htm'))
              ? { text: await found.file.text() }
              : { blob: found.file };
          }
        } catch (error) {
          log.info(`HTML local source lookup missed (${error && error.name})`);
        }
      }
      return null;
    };
  }

  // The slideshow waits for the end of a video or audio file and counts down its last seconds.
  // Events of a player already replaced (its element is emptied on disposal) are ignored.
  function watchMedia(node) {
    const live = () => player !== null && player.control.media === node;
    node.addEventListener('ended', () => { if (live()) slideshow.mediaEnded(); });
    node.addEventListener('error', () => { if (live()) slideshow.mediaFailed(); });
    node.addEventListener('timeupdate', () => {
      if (live() && Number.isFinite(node.duration)) slideshow.mediaProgress((node.duration - node.currentTime) / (node.playbackRate || 1));
    });
  }

  function syncSlideshow() {
    const entry = browser.current();
    const playing = isPlayable(entry) && player && playerEntry === entry && !player.control.state.failure;
    slideshow.itemShown(entry, playing ? 'media' : 'timed');
  }

  // The same file shown again by the slideshow (a list of one) plays again from its start.
  function replay() {
    const current = player && playerEntry === browser.current() ? player.control : null;
    if (!current) return;
    current.seekTo(0);
    current.start();
  }

  function dropImageGl() {
    if (imageStereoGl) {
      imageStereoGl.dispose();
      imageStereoGl = null;
    }
  }

  function media(entry) {
    dropImageGl();
    if (!entry.file && !entry.remoteUrl && typeof entry.loadFile === 'function') {
      picture = null;
      return element('p', { class: 'viewer-message', role: 'status', text: strings.loadingFolder });
    }
    const url = browser.urlFor(entry);
    const failed = (text) => () => {
      picture = null;
      letterbox.clear();
      stage.replaceChildren(element('p', { class: 'viewer-message', role: 'status', text }));
    };
    if (entry.category === 'IMAGE') {
      if (anim.isCanvasActiveFor(entry)) {
        picture = anim.canvas;
        return anim.canvas;
      }
      // Asynchronous decoding: a large animated file never holds the frame while it opens.
      const image = element('img', { class: 'viewer-image', alt: entry.name, draggable: 'false', decoding: 'async', src: url });
      image.addEventListener('load', () => {
        browser.setNatural(image.naturalWidth, image.naturalHeight);
        imageStereoGl?.redraw();
      });
      let jxlTried = false;
      image.addEventListener('error', async () => {
        if (!jxlTried && isJxlName(entry.name) && entry.file) {
          jxlTried = true;
          try {
            const raw = new Uint8Array(await entry.file.arrayBuffer());
            const decoded = await decodeJxlImage(raw, { decodeCache, budgetMb: getDecodeCacheBudgetMb() });
            if (decoded.ok && decoded.blob && browser.current() === entry) {
              const fallbackUrl = URL.createObjectURL(decoded.blob);
              readerObjectUrls.push(fallbackUrl);
              image.src = fallbackUrl;
              return;
            }
          } catch (error) {
            log.warn(`JXL fallback decode failed (${error && error.name})`);
          }
          failed(readerStrings?.imageDecodeUnavailable ?? strings.cannotShowImage)();
          return;
        }
        // F081: HEIC/HEIF/AVIF decoding is platform-owned, so their failures name the format;
        // every other image name keeps the generic corrupt-or-missing message.
        failed(isPlatformPhotoName(entry.name)
          ? (readerStrings?.imageDecodeUnavailable ?? strings.cannotShowImage)
          : strings.cannotShowImage)();
      });
      picture = image;
      const detected = detectStereoProjection(entry.name);
      const eff = resolveEffectiveStereo({
        settingStereo: browser.state.settings.stereoMode,
        settingProjection: browser.state.settings.stereoProjection,
        override: loadStereoOverrides()[entry.name] ?? null,
        detected,
        isAnimatedGif: /\.gif$/iu.test(entry.name),
      });
      if (eff.projection !== 'flat') {
        imageStereoGl = createStereoWebGl({ source: image, isVideo: false });
        imageStereoGl.configure({ stereo: eff.stereo, projection: eff.projection, eye: browser.state.settings.stereoEye, depth: browser.state.settings.vrDepth });
      }
      return image;
    }
    picture = null;
    letterbox.clear();
    if (isPlayable(entry)) {
      if (playerEntry !== entry) {
        dropPlayer();
        player = createPlayerPane({
          entry,
          url,
          strings,
          captureStrings,
          chords,
          settings: browser.state.settings,
          siblingEntries: browser.state.entries,
          wakeLock,
          backdropStore,
          allocator,
          draftStore,
          onUpdateSettings: (patch) => {
            browser.updateSettings(patch);
            player?.updateSettings(browser.state.settings);
          },
          onNavigate: (dir) => browser.navigate(dir),
          onToggleOverlay: () => browser.updateSettings({ infoOverlay: !browser.state.settings.infoOverlay }),
          onTrackEnded: (order) => {
            if (slideshow.state.active) return;
            if (order === 'shuffle') browser.random();
            else if (order === 'next') browser.navigate('next');
          },
          resume: {
            loadPosition: () => browser.loadPlaybackPosition(entry),
            savePosition: (pos, dur) => browser.savePlaybackPosition(entry, pos, dur),
            clearPosition: () => browser.clearPlaybackPosition(entry),
            onResumed: (pos) => browser.setResumeNotice(fill(strings.resumedAt, { time: formatTime(pos) })),
          },
        });
        playerEntry = entry;
        watchMedia(player.control.media);
      }
      return player.surface;
    }
    if (browser.state.source?.isDecryptedFdSec && isBlockedActiveOrExecutableName(entry.name)) {
      dropTextEditor();
      return element('p', {
        class: 'viewer-message field-error',
        role: 'alert',
        text: fill(secureStrings?.fdsecActivePreviewBlocked ?? 'Preview blocked for "{name}".', { name: entry.name }),
      });
    }
    if (!browser.state.source?.isDecryptedFdSec && /\.fd-sec$/iu.test(entry.name) && entry.file) {
      dropTextEditor();
      const card = element('div', { class: 'viewer-secure-card' }, [
        element('h3', { class: 'block-heading' }, [
          glyph('content.secret-file'),
          element('span', { text: secureStrings?.fdsecViewerPromptTitle ?? 'Encrypted container (.fd-sec)' }),
        ]),
        element('p', {
          class: 'explanation',
          text: fill(secureStrings?.fdsecViewerPromptBody ?? 'Enter the password to open "{name}" in memory for viewing.', { name: entry.name }),
        }),
        commandButton({
          id: 'viewer.openSecure',
          label: secureStrings?.fdsecOpenAction ?? 'Open container',
          glyphMeaning: 'action.unsecure',
          rank: 'primary',
          onActivate: () => onOpenSecureEntry?.(entry),
        }),
      ]);
      return card;
    }
    if (binaryConfirmEntry === entry && readerStrings) {
      dropTextEditor();
      dropDocReader();
      return element('div', { class: 'viewer-secure-card reader-binary-confirm', role: 'alertdialog' }, [
        element('h3', { class: 'block-heading', text: readerStrings.readerOpenAsTextTitle }),
        element('p', { class: 'explanation', text: fill(readerStrings.readerOpenAsTextWarning, { name: entry.name }) }),
        element('div', { class: 'command-row' }, [
          commandButton({
            id: 'viewer.openAsTextConfirm',
            label: readerStrings.readerOpenAsTextConfirm,
            rank: 'primary',
            onActivate: () => {
              binaryConfirmEntry = null;
              openAsTextEntry = entry;
              openAsTextBinary = true;
              rebuild();
            },
          }),
          commandButton({
            id: 'viewer.openAsTextCancel',
            label: readerStrings.readerOpenAsTextCancel,
            rank: 'secondary',
            onActivate: () => {
              binaryConfirmEntry = null;
              rebuild();
            },
          }),
        ]),
      ]);
    }
    if (editorStrings && editTextEntry === entry && /\.(txt|md)$/iu.test(entry.name) && entry.file) {
      dropDocReader();
      if (textEditorEntry !== entry) {
        dropTextEditor();
        const wrap = element('div', { class: 'viewer-text-host' });
        textEditorEntry = entry;
        entry.file.arrayBuffer().then(async (buf) => {
          if (browser.current() !== entry) return;
          const decoded = decodeTextPreservingFormat(new Uint8Array(buf));
          let fileHandle = null;
          const dirHandle = await resolveCurrentDirectoryHandle();
          if (dirHandle && typeof dirHandle.getFileHandle === 'function') {
            fileHandle = await dirHandle.getFileHandle(entry.name, { create: false }).catch((err) => {
              log.info(`text file handle unavailable (${err && err.name})`);
              return null;
            });
          }
          let view = null;
          const session = createTextEditorSession({
            fileName: entry.name,
            content: decoded.text,
            originalFormat: decoded.format,
            isNewCapture: false,
            isMarkdown: entry.name.toLowerCase().endsWith('.md'),
            fileHandle,
            draftId: `local-file:${entry.name}`,
            draftStore,
            allocator,
            onChange: (snap) => view?.sync(snap),
          });
          view = createTextEditorView({ session, editorStrings });
          textEditorView = view;
          wrap.replaceChildren(view.root);
        });
        textEditorView = { root: wrap, dispose() {} };
      }
      return textEditorView.root;
    }
    const readerKind = !readerStrings || !entry.file
      ? null
      : openAsTextEntry === entry
        ? 'text'
        : /\.pdf$/iu.test(entry.name)
          ? 'pdf'
          : /\.epub$/iu.test(entry.name)
            ? 'epub'
            : /\.html?$/iu.test(entry.name)
              ? 'html'
              : /\.(txt|md|json|xml|csv|tsv|yaml|yml|toml|ini|conf)$/iu.test(entry.name)
                ? 'text'
                : null;
    if (readerKind) {
      dropTextEditor();
      if (docReaderEntry !== entry) {
        dropDocReader();
        docReaderEntry = entry;
        const baseSegments = browser.state.path ?? [];
        docReaderView = createDocumentReaderView({
          kind: readerKind,
          entry,
          file: entry.file,
          allowBinary: openAsTextEntry === entry && openAsTextBinary,
          basePath: baseSegments,
          hasFolderGrant: Boolean(browser.state.source?.directory || browser.state.source?.list),
          resolveLocalFile: resolveLocalHtmlResource(),
          onPickGrantFolder: async () => {
            if (typeof globalThis.showDirectoryPicker !== 'function') return null;
            try {
              const picked = await globalThis.showDirectoryPicker({ id: 'fms-web-html-grant', mode: 'read' });
              return async (targetSegments) => {
                let dir = picked;
                for (let i = 0; i < targetSegments.length - 1; i += 1) {
                  dir = await dir.getDirectoryHandle(targetSegments[i], { create: false });
                }
                const fh = await dir.getFileHandle(targetSegments[targetSegments.length - 1], { create: false });
                const f = await fh.getFile();
                const lower = targetSegments[targetSegments.length - 1].toLowerCase();
                return (lower.endsWith('.html') || lower.endsWith('.htm')) ? { text: await f.text() } : { blob: f };
              };
            } catch (error) {
              log.info(`HTML folder grant cancelled (${error && error.name})`);
              return null;
            }
          },
          onEditText: /\.(txt|md)$/iu.test(entry.name) && editorStrings ? () => {
            editTextEntry = entry;
            rebuild();
          } : null,
          onClose: () => browser.closeViewer(),
          onChooseAnother: () => browser.closeViewer(),
          copyText,
          ocr: readerKind === 'pdf' || readerKind === 'epub' ? ocr : null,
          strings: readerStrings,
          language: locale?.() ?? 'en',
        });
      }
      return docReaderView.root;
    }
    dropTextEditor();
    dropDocReader();
    return element('p', { class: 'viewer-message', text: strings.notViewable });
  }

  async function resolveCurrentDirectoryHandle() {
    const src = browser.state.source;
    if (!src?.writable || typeof src.directory !== 'function') return null;
    return src.directory(browser.state.path).catch((err) => {
      log.info(`directory handle unavailable (${err && err.name})`);
      return null;
    });
  }

  function drawOverlay() {
    const entry = browser.current();
    const { state } = browser;
    const showOverlay = Boolean(entry && state.settings?.infoOverlay);
    overlayNode.hidden = !showOverlay;
    if (!showOverlay) {
      overlayNode.replaceChildren();
      return;
    }
    const pos = fill(strings.positionOf, { n: state.index + 1, count: state.files.length });
    const dims = state.natural ? `${state.natural.width}x${state.natural.height}` : null;
    overlayNode.replaceChildren(
      element('bdi', { class: 'viewer-overlay-name', dir: 'ltr', text: entry.name }),
      element('span', { class: 'viewer-overlay-pos', text: dims ? `${pos} | ${dims}` : pos }),
    );
  }

  function drawInfo() {
    if (!browser.state.infoOpen) {
      infoArea.replaceChildren();
      return;
    }
    infoArea.replaceChildren(buildFileInfoDialog({ browser, strings, locale, format, copyText }));
  }

  function drawResume() {
    const text = browser.state.resumeNotice ?? '';
    resumeNote.textContent = text;
    resumeNote.hidden = text === '';
  }

  function jumpForm(count) {
    const { jump } = browser.state;
    const errorId = 'jump-error';
    const input = element('input', {
      id: 'jump-input', class: 'text-field', type: 'text', inputmode: 'numeric', autocomplete: 'off',
      value: jump.text, 'aria-invalid': jump.invalid ? 'true' : null, 'aria-describedby': jump.invalid ? errorId : null,
    });
    const form = element('form', { class: 'jump-form', role: 'dialog', 'aria-label': strings.goToNumber }, [
      element('label', { for: 'jump-input', text: fill(strings.jumpField, { count }) }),
      input,
      element('div', { class: 'command-row' }, [
        commandButton({ id: 'jump.go', label: strings.go, rank: 'primary', attributes: { type: 'submit' } }),
        commandButton({ id: 'jump.cancel', label: strings.cancel, onActivate: () => browser.cancelJump() }),
      ]),
      jump.invalid ? element('p', { id: errorId, class: 'field-error', role: 'alert', text: fill(strings.jumpInvalid, { count }) }) : null,
    ]);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      browser.submitJump(input.value);
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        browser.cancelJump();
      }
    });
    return form;
  }

  // The Destinations control, the panel and the result line; redrawn alone on a sorting change so
  // a playing video is not restarted.
  function drawSorting() {
    const focused = sortArea.contains(document.activeElement) ? document.activeElement.dataset.command : null;
    const reason = sorter.unavailableReason();
    let toggle = commandButton({
      id: 'viewer.destinations', label: strings.destinations, onActivate: () => sorter.togglePanel(),
      attributes: { 'aria-expanded': String(!reason && sorter.state.panelOpen) },
    });
    if (reason) toggle = markUnavailable(toggle, strings[reason]);
    const message = sorter.message();
    sortMessage.textContent = message ? fill(strings[message.key], message.values) : '';
    sortMessage.hidden = !message;
    sortArea.replaceChildren(...[
      toggle,
      sortMessage,
      !reason && sorter.state.panelOpen ? destinationsPanel({ sorter, strings, slots }) : null,
    ].filter(Boolean));
    destOverlay.render({
      visible: Boolean(browser.current() && browser.state.settings?.destOverlay),
      writable: !reason,
    });
    if (focused) sortArea.querySelector(`[data-command="${CSS.escape(focused)}"]`)?.focus();
  }

  function drawRename() {
    const entry = browser.current();
    if (!renameOpen || !entry) {
      renameArea.replaceChildren();
      return;
    }
    const dialog = buildRenameDialog({
      currentName: entry.name,
      strings,
      onCancel: () => {
        renameOpen = false;
        drawRename();
      },
      onSubmit: async (nextName) => {
        renameOpen = false;
        drawRename();
        await fileOps?.renameFileEntry(entry, nextName);
      },
    });
    renameArea.replaceChildren(dialog);
    const input = dialog.querySelector('#rename-file-input');
    input?.focus();
    input?.select();
  }

  function rebuild() {
    const entry = browser.current();
    const { state } = browser;
    pane.hidden = entry === null;
    pane.classList.toggle('is-full-window', state.fullscreen === 'window');
    if (playerEntry !== entry) dropPlayer();
    if (textEditorEntry !== entry) dropTextEditor();
    if (docReaderEntry !== entry) dropDocReader();
    if (entry !== openAsTextEntry) { openAsTextEntry = null; openAsTextBinary = false; }
    if (entry !== binaryConfirmEntry) binaryConfirmEntry = null;
    if (entry !== editTextEntry) editTextEntry = null;
    if (!entry) {
      activeModal?.close();
      activeModal = null;
      anim.detach();
      dropTextEditor();
      dropDocReader();
      if (fullscreenElement() === pane) leaveNativeFullscreen();
      if (stage) resize.unobserve(stage);
      stage = null;
      picture = null;
      ocr?.attach(null);
      lastDrawnEntry = null;
      letterbox.clear();
      pane.replaceChildren();
      syncSlideshow();
      return;
    }
    const count = state.files.length;
    const isImage = entry.category === 'IMAGE';
    const isEditableText = Boolean(editorStrings && /\.(txt|md)$/iu.test(entry.name));
    const isAnimCandidate = isImage && /\.(gif|webp|png|apng)$/iu.test(entry.name);
    const keptFocus = (player && player.bar.contains(document.activeElement)) || anim.bar.contains(document.activeElement)
      ? document.activeElement
      : null;
    if (stage) resize.unobserve(stage);
    stage = element('div', { class: 'viewer-stage' });
    if (!isAnimCandidate) anim.detach();
    stage.append(...[letterbox.node, media(entry), imageStereoGl ? imageStereoGl.canvas : null, overlayNode, destOverlay.node, show.countdown].filter(Boolean));
    if (isAnimCandidate) anim.attachEntry(entry, (item) => browser.ensureEntryFile(item));
    if (!docReaderView) ocr?.attach(isImage ? picture : null, stage);
    if (isImage) {
      stage.addEventListener('pointerdown', onPointerDown);
      stage.addEventListener('pointermove', onPointerMove);
      stage.addEventListener('pointerup', onPointerUp);
      stage.addEventListener('pointercancel', onPointerUp);
    }
    stage.addEventListener('wheel', onWheel, { passive: false });
    const inFullscreen = state.fullscreen !== 'none';
    const writeReason = sorter.unavailableReason();
    const destOverlayBtn = button('destOverlay', strings.destOverlayToggle, () => browser.updateSettings({ destOverlay: !state.settings.destOverlay }), 'ordinary', {
      'aria-pressed': String(Boolean(state.settings.destOverlay)),
    });
    const renameBtn = button('rename', strings.renameFile, () => {
      renameOpen = true;
      drawRename();
    });
    const trashBtn = button('deleteTrash', strings.moveToTrash, () => onRequestTrashCurrent?.());
    const undoBtn = button('undo', strings.undoAction, () => fileOps?.undoLast());
    // The four neighbours share one reason: one status line after the row, the buttons stay in place.
    const writeReasonLine = writeReason
      ? markUnavailableGroup([destOverlayBtn, renameBtn, trashBtn, undoBtn], strings[writeReason])
      : null;
    if (!writeReason && (!fileOps || fileOps.state.undoCount === 0)) {
      undoBtn.setAttribute('aria-disabled', 'true');
    }
    let editImageBtn = null;
    let videoBtn = null;
    if (isImage && editorStrings) {
      editImageBtn = button('editImage', editorStrings.editImage, async () => {
        const file = await browser.ensureEntryFile(entry);
        if (!file) return;
        const dir = await resolveCurrentDirectoryHandle();
        activeModal = openImageEditorModal({
          host: pane,
          file,
          sourceDirectory: dir,
          isBlankCanvas: false,
          insideArchive: Boolean(state.decryptedContainer),
          strings,
          editorStrings,
          allocator,
          draftStore,
          onSaved: () => { browser.refreshFolder?.(); },
          onClose: () => { activeModal = null; },
        });
      });
    }
    if (isAnimCandidate && editorStrings) {
      videoBtn = button('replaceWithVideo', editorStrings.replaceWithVideo, async () => {
        const file = await browser.ensureEntryFile(entry);
        if (!file) return;
        const bytes = new Uint8Array(await file.arrayBuffer());
        const detection = detectAnimatedImage(bytes, file.name);
        if (!detection.animated) return;
        const dir = await resolveCurrentDirectoryHandle();
        activeModal = openAnimationVideoDialog({
          host: pane,
          file,
          detection,
          sourceDirectory: dir,
          strings,
          editorStrings,
          allocator,
          onReplaced: () => { browser.refreshFolder?.(); },
          onClose: () => { activeModal = null; },
        });
      });
      if (entry.file) {
        Promise.all([
          entry.file.slice(0, 65536).arrayBuffer().then((b) => detectAnimatedImage(new Uint8Array(b), entry.name)),
          probeAnimationToMp4Support(),
        ]).then(([det, sup]) => {
          if (!videoBtn.isConnected) return;
          if (!det.animated) markUnavailable(videoBtn, editorStrings.videoNotAnimatedReason);
          else if (!sup.supported) markUnavailable(videoBtn, editorStrings.videoUnsupportedReason);
        });
      }
    }
    const editTextBtn = isEditableText
      ? button('editText', editorStrings.editText, () => {
          if (editTextEntry === entry) {
            pane.querySelector('#text-editor-body')?.focus();
          } else {
            editTextEntry = entry;
            rebuild();
          }
        })
      : null;
    const openAsTextBtn = readerStrings && entry.file && !isEditableText && !/\.(pdf|epub|html?)$/iu.test(entry.name) && openAsTextEntry !== entry
      ? button('openAsText', readerStrings.readerOpenAsText, async () => {
          const head = new Uint8Array(await entry.file.slice(0, 8192).arrayBuffer());
          if (browser.current() !== entry) return;
          if (detectBinaryBytes(head)) {
            binaryConfirmEntry = entry;
            rebuild();
          } else {
            openAsTextEntry = entry;
            openAsTextBinary = false;
            rebuild();
          }
        })
      : null;
    const starred = browser.isFavourite ? browser.isFavourite(entry) : false;
    // Stable label + aria-pressed: the pressed state is exposed, never a changing caption as well.
    const starLabel = strings.starFile;
    const starBtn = commandButton({
      id: 'viewer.toggleFavourite',
      label: starLabel,
      glyphMeaning: starred ? 'action.favorite' : 'action.favorite--off',
      attributes: {
        'aria-pressed': String(starred),
        title: labelled(starLabel, 'toggleFavourite'),
      },
      onActivate: () => browser.toggleFavourite?.(entry),
    });
    let compareNextBtn = isImage && compareStrings && onCompareWithNext
      ? button('compareNext', compareStrings.compareWithNext, () => onCompareWithNext(entry))
      : null;
    if (compareNextBtn && !findNextCompareImage(state.files, entry)) {
      compareNextBtn = markUnavailable(compareNextBtn, compareStrings.compareNoNextPhoto);
    }
    const controls = element('div', { class: 'viewer-controls command-row', role: 'toolbar', 'aria-label': strings.viewerLabel }, arrangeCommands(VIEWER_COMMAND_GROUPS, {
      previous: button('previous', strings.previousFile, () => browser.navigate('previous')),
      next: button('next', strings.nextFile, () => browser.navigate('next')),
      random: button('random', strings.randomFile, () => browser.random()),
      jump: button('jump', strings.goToNumber, () => browser.openJump()),
      zoomOut: isImage ? button('zoomOut', strings.zoomOut, () => browser.zoomOut()) : null,
      zoomIn: isImage ? button('zoomIn', strings.zoomIn, () => browser.zoomIn()) : null,
      fit: isImage ? button('fit', strings.zoomFit, () => browser.fit()) : null,
      actualSize: isImage ? button('actualSize', strings.actualSize, () => browser.actualSize()) : null,
      rotateLeft: isImage ? button('rotateLeft', strings.rotateLeft, () => browser.rotate(-1)) : null,
      rotateRight: isImage ? button('rotateRight', strings.rotateRight, () => browser.rotate(1)) : null,
      stereoCrop: isImage ? button('stereoCrop', strings.stereoSingleEyePhoto, () => browser.updateSettings({ stereoSingleEyePhoto: !state.settings.stereoSingleEyePhoto }), 'ordinary', {
        'aria-pressed': String(Boolean(state.settings.stereoSingleEyePhoto)),
      }) : null,
      info: button('info', strings.fileInfo, () => browser.openInfo(entry, player?.control.media ?? null)),
      overlay: button('overlay', strings.fileInfoOverlay, () => browser.updateSettings({ infoOverlay: !state.settings.infoOverlay }), 'ordinary', {
        'aria-pressed': String(Boolean(state.settings.infoOverlay)),
      }),
      fullscreen: button('fullscreen', inFullscreen ? strings.leaveFullScreen : strings.fullScreen, toggleFullscreen, undefined, {},
        inFullscreen ? 'media.exit-fullscreen' : 'media.fullscreen'),
      editImage: editImageBtn,
      replaceWithVideo: videoBtn,
      editText: editTextBtn,
      openAsText: openAsTextBtn,
      ocr: isImage ? ocr?.buttons ?? [] : [],
      compareNext: compareNextBtn,
      toggleFavourite: starBtn,
      rename: renameBtn,
      sendTo: onSendCurrent ? button('sendTo', sharingStrings?.sendToAction ?? strings.swipeActionSend, () => onSendCurrent(entry)) : null,
      destOverlay: destOverlayBtn,
      undo: undoBtn,
      deleteTrash: trashBtn,
      back: button('back', strings.closeViewer, () => browser.closeViewer(), 'secondary'),
    }).concat(writeReasonLine ?? []));
    const dec = state.decryptedContainer;
    const secureBanner = dec ? element('div', { class: 'viewer-secure-banner' }, [
      element('span', { class: 'viewer-secure-banner-text' }, [
        glyph('content.secret-file'),
        element('span', {
          text: fill(secureStrings?.fdsecOpenedBanner ?? 'Viewing from .fd-sec container "{container}" ({name}).', {
            container: dec.containerName,
            name: dec.name,
          }),
        }),
      ]),
      dec.obfuscationOnly ? element('span', {
        class: 'pin-badge',
        text: secureStrings?.fdsecObfuscationBadge ?? 'Obfuscation only',
      }) : null,
      fdsec?.hasTabPassword() ? commandButton({
        id: 'viewer.forgetTabPassword',
        label: secureStrings?.forgetTabPasswordButton ?? 'Forget tab password',
        glyphMeaning: 'action.unsecure',
        rank: 'secondary',
        onActivate: () => onForgetTabPassword?.(),
      }) : null,
      commandButton({
        id: 'viewer.closeContainer',
        label: secureStrings?.fdsecCloseContainerAction ?? 'Close container',
        glyphMeaning: 'nav.close',
        rank: 'secondary',
        onActivate: () => browser.closeDecryptedContainer(),
      }),
    ]) : null;
    pane.replaceChildren(...[
      element('div', { class: 'viewer-caption' }, [
        element('span', { class: 'viewer-position', text: fill(strings.positionOf, { n: state.index + 1, count }) }),
        element('bdi', { class: 'viewer-name', dir: 'ltr', text: entry.name }),
      ]),
      secureBanner,
      state.fullscreen === 'window' ? element('p', { class: 'viewer-note', text: strings.fullWindowReason }) : null,
      resumeNote,
      stage,
      player && playerEntry === entry ? player.bar : null,
      isAnimCandidate ? anim.bar : null,
      controls,
      ocr?.region ?? null,
      renameArea,
      infoArea,
      show.node,
      sortArea,
      state.jump ? jumpForm(count) : null,
    ].filter(Boolean));
    drawOverlay();
    drawRename();
    drawInfo();
    drawResume();
    drawSorting();
    syncSlideshow();
    show.draw();
    if (keptFocus && keptFocus.isConnected) keptFocus.focus();
    resize.observe(stage);
    applyTransform();
    if (state.jump) {
      const input = pane.querySelector('#jump-input');
      input.focus();
      input.select();
    }
  }

  function applyTransform() {
    drawOverlay();
    if (!picture) {
      letterbox.clear();
      return;
    }
    const { natural, transform } = browser.state;
    if (!natural) {
      picture.style.visibility = 'hidden';
      letterbox.clear();
      return;
    }
    const scale = browser.effectiveScale();
    const currentEntry = browser.current();
    const isGif = Boolean(currentEntry && /\.gif$/iu.test(currentEntry.name));
    let cropShift = '';
    if (currentEntry && !isGif && browser.state.settings.stereoSingleEyePhoto) {
      const detected = detectStereoProjection(currentEntry.name, natural.width, natural.height);
      const eff = resolveEffectiveStereo({
        settingStereo: browser.state.settings.stereoMode,
        override: loadStereoOverrides()[currentEntry.name] ?? null,
        detected,
        isAnimatedGif: false,
      });
      const crop = computeEyeCropTransform(eff.stereo === 'mono' ? 'sbs' : eff.stereo, browser.state.settings.stereoEye);
      if (crop) {
        cropShift = ` scale(${crop.widthScale}, ${crop.heightScale}) translate(${crop.offsetXPercent / 2}%, ${crop.offsetYPercent / 2}%)`;
      }
    }
    picture.classList.toggle('is-stereo-crop', Boolean(cropShift));
    stage.classList.toggle('is-stereo-crop', Boolean(cropShift));
    picture.style.visibility = '';
    picture.style.width = `${natural.width}px`;
    picture.style.height = `${natural.height}px`;
    picture.style.transform = `translate(-50%, -50%) translate(${transform.panX}px, ${transform.panY}px) rotate(${transform.rotation * 90}deg) scale(${scale})${cropShift}`;
    ocr?.align(picture, { rotated: transform.rotation % 4 !== 0, stereo: Boolean(cropShift || imageStereoGl) });
    stage.classList.toggle('is-zoomed', transform.zoom !== null);
    const entry = browser.current();
    const isNew = entry !== null && entry !== lastDrawnEntry;
    if (isNew) lastDrawnEntry = entry;
    letterbox.schedule({ stage, image: picture, rotation: transform.rotation, animate: isNew });
  }

  function toggleFullscreen() {
    const { fullscreen } = browser.state;
    if (fullscreen === 'native') {
      leaveNativeFullscreen();
      return;
    }
    if (fullscreen === 'window') {
      browser.setFullscreen('none');
      return;
    }
    const request = nativeFullscreen(pane);
    if (!request) {
      browser.setFullscreen('window');
      return;
    }
    Promise.resolve(request.call(pane)).catch(() => browser.setFullscreen('window'));
  }

  function onFullscreenChange() {
    if (fullscreenElement() === pane) browser.setFullscreen('native');
    else if (browser.state.fullscreen === 'native') browser.setFullscreen('none');
  }

  document.addEventListener('fullscreenchange', onFullscreenChange);
  document.addEventListener('webkitfullscreenchange', onFullscreenChange);

  return {
    node: pane,
    update(part) {
      if (part === 'transform') applyTransform();
      else if (part === 'info') drawInfo();
      else if (part === 'resume') drawResume();
      else if (part === 'sorting') { if (browser.current()) drawSorting(); }
      else if (part === 'countdown') show.drawCountdown();
      else if (part === 'replay') replay();
      else if (part === 'favourites') {
        const currentEntry = browser.current();
        const btn = pane.querySelector('[data-command="viewer.toggleFavourite"]');
        if (currentEntry && btn) {
          const starred = browser.isFavourite ? browser.isFavourite(currentEntry) : false;
          btn.setAttribute('aria-pressed', String(starred));
          const oldGlyph = btn.querySelector('.glyph');
          if (oldGlyph) oldGlyph.replaceWith(glyph(starred ? 'action.favorite' : 'action.favorite--off'));
        }
      }
      else if (part === 'slideshow') {
        syncSlideshow();
        if (browser.current()) show.draw();
        if (picture && browser.state.natural) {
          letterbox.schedule({ stage, image: picture, rotation: browser.state.transform.rotation, animate: false });
        }
      }
      else rebuild();
    },
    toggleFullscreen,
    openRename() {
      if (!browser.current() || sorter.unavailableReason()) return;
      renameOpen = true;
      drawRename();
    },
    // Esc steps back one layer: binary confirm, reader panel, rename dialog, info dialog, jump field, destinations, slideshow, full screen, then viewer.
    stepBack() {
      const { state } = browser;
      if (binaryConfirmEntry) {
        binaryConfirmEntry = null;
        rebuild();
      } else if (docReaderView?.stepBack()) {
        return true;
      } else if (player?.isBlackScreenOpen?.()) {
        player.closeBlackScreen();
      } else if (renameOpen) {
        renameOpen = false;
        drawRename();
      } else if (state.infoOpen) browser.closeInfo();
      else if (state.jump) browser.cancelJump();
      else if (sorter.closePanel()) return true;
      else if (slideshow.state.active) slideshow.stop();
      else if (state.fullscreen === 'native') leaveNativeFullscreen();
      else if (state.fullscreen === 'window') browser.setFullscreen('none');
      else if (state.index >= 0) browser.closeViewer();
      else return false;
      return true;
    },
    isPlayer() {
      return isPlayable(browser.current());
    },
    isDocumentReader() {
      return Boolean(docReaderView);
    },
    handleReaderKey(event) {
      if (activeModal || renameOpen || browser.state.infoOpen || !docReaderView) return false;
      const command = readerCommand(event);
      return command ? docReaderView.handleKey(command) : false;
    },
    handleOcrKey(event) {
      return !activeModal && !renameOpen && !browser.state.infoOpen && Boolean(ocr?.handleKey(event));
    },
    handleAnimationKey(event, { inList = false, target = null } = {}) {
      if (activeModal || renameOpen || browser.state.infoOpen) return false;
      const current = browser.current();
      if (!anim.isReadyFor(current)) return false;
      const command = animationCommand(event);
      if (!command) return false;
      if (command === 'animPlayPause') {
        if (inList) return false;
        if (target instanceof HTMLElement && ['BUTTON', 'A', 'SUMMARY'].includes(target.tagName)) return false;
      }
      return anim.runCommand(command);
    },
    // The open file's player, or null when the open file is not video or audio.
    player() {
      return isPlayable(browser.current()) && playerEntry === browser.current() ? player : null;
    },
    dispose() {
      ocr?.attach(null);
      activeModal?.close();
      anim.dispose();
      dropDocReader();
      dropTextEditor();
      dropPlayer();
      dropImageGl();
      letterbox.dispose();
      resize.disconnect();
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', onFullscreenChange);
      if (fullscreenElement() === pane) leaveNativeFullscreen();
    },
  };
}
