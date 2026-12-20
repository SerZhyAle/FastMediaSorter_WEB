// Viewer functionality pack for the UI/UX test lab (FMSWEB-0128).
// Covers 18 deterministic viewer scenarios across media kinds, transforms, overlays, dialogs,
// keyboard navigation, read-only guards, stereo crop, slideshow, readers, players, themes and layouts.

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  assert(actual === expected, `${message} (got ${actual}, expected ${expected})`);
}

async function bootWithCorpus(ctx, overrides = {}) {
  const { driver, corpus, options } = ctx;
  const result = await driver.boot({
    width: overrides.width ?? options.width ?? 1200,
    height: overrides.height ?? options.height ?? 760,
    theme: overrides.theme ?? options.theme ?? 'light',
    mode: overrides.mode ?? 'list',
    kinds: overrides.kinds ?? ['image', 'video', 'audio', 'other'],
  });
  const names = await driver.dropFiles(corpus.files);
  return { ...result, names };
}

async function waitForLoadedImage(driver, doc, expectedWidth = null) {
  await driver.waitFor(() => {
    const img = doc.querySelector('.viewer-image');
    if (!img || !img.complete || img.naturalWidth === 0) return false;
    if (expectedWidth !== null && img.naturalWidth !== expectedWidth) return false;
    return img.style.transform.includes('scale(');
  }, { label: 'loaded .viewer-image with transform' });
  return doc.querySelector('.viewer-image');
}

export const viewerPack = Object.freeze({
  id: 'viewer',
  title: 'Viewer',
  description: 'Viewer states: images, transforms, overlays, dialogs, keys, stereo crop, slideshow, readers, audio/video players, unknown/binary handling, themes and viewports.',
  scenarios: [
    {
      id: 'viewer.corpus-list-drop',
      title: 'List and drop the deterministic corpus',
      async run(ctx) {
        const { doc, names } = await bootWithCorpus(ctx, { mode: 'list' });
        assert(names.includes('01-square.png'), 'square image listed');
        assert(names.includes('06-stereo_SBS.png'), 'stereo image listed');
        assert(names.includes('07-tone.wav'), 'audio fixture listed');
        assert(names.includes('09-notes.txt'), 'text fixture listed');
        assert(names.includes('10-guide.md'), 'markdown fixture listed');
        assert(names.includes('12-opaque.bin'), 'unknown binary fixture listed');
        assertEqual(doc.querySelector('.local-read-only')?.hidden, false, 'read-only note visible');
        return `${names.length} files listed`;
      },
    },
    {
      id: 'viewer.open-image',
      title: 'Open an image in the viewer',
      async run(ctx) {
        const { driver } = ctx;
        const { doc } = await bootWithCorpus(ctx);
        await driver.openItemByName('01-square.png');
        const img = await waitForLoadedImage(driver, doc, 240);
        assertEqual(img.naturalHeight, 240, 'naturalHeight');
        assertEqual(doc.querySelector('.viewer-name')?.textContent, '01-square.png', 'viewer caption');
        return '240x240 image loaded';
      },
    },
    {
      id: 'viewer.zoom-fit-actual-rotate',
      title: 'Zoom, fit, actual size and quarter-turn rotation',
      async run(ctx) {
        const { driver } = ctx;
        const { doc } = await bootWithCorpus(ctx);
        await driver.openItemByName('05-large.png');
        await waitForLoadedImage(driver, doc, 1600);
        const before = doc.querySelector('.viewer-image').style.transform;
        driver.click('[data-command="viewer.zoomIn"]');
        await driver.waitFor(
          () => doc.querySelector('.viewer-stage')?.classList.contains('is-zoomed'),
          { label: 'zoomed stage class' },
        );
        const zoomed = doc.querySelector('.viewer-image').style.transform;
        assert(zoomed !== before, 'zoomIn changed transform');
        driver.click('[data-command="viewer.actualSize"]');
        await driver.waitFor(
          () => doc.querySelector('.viewer-image')?.style.transform.includes('scale(1)'),
          { label: 'actualSize scale(1)' },
        );
        driver.click('[data-command="viewer.fit"]');
        await driver.waitFor(
          () => !doc.querySelector('.viewer-stage')?.classList.contains('is-zoomed'),
          { label: 'fit cleared is-zoomed' },
        );
        driver.click('[data-command="viewer.rotateRight"]');
        await driver.waitFor(
          () => doc.querySelector('.viewer-image')?.style.transform.includes('rotate(90deg)'),
          { label: 'rotate(90deg)' },
        );
        driver.click('[data-command="viewer.rotateLeft"]');
        await driver.waitFor(
          () => doc.querySelector('.viewer-image')?.style.transform.includes('rotate(0deg)'),
          { label: 'rotate(0deg)' },
        );
        return 'zoom/actual/fit/rotate verified';
      },
    },
    {
      id: 'viewer.info-overlay',
      title: 'Toggle the viewer info overlay',
      async run(ctx) {
        const { driver } = ctx;
        const { doc } = await bootWithCorpus(ctx);
        await driver.openItemByName('02-wide.png');
        await waitForLoadedImage(driver, doc, 640);
        driver.click('[data-command="viewer.overlay"]');
        await driver.waitFor(() => {
          const ov = doc.querySelector('.viewer-overlay');
          return ov && !ov.hidden && ov.textContent.includes('640x160');
        }, { label: 'overlay showing 640x160' });
        driver.click('[data-command="viewer.overlay"]');
        assertEqual(doc.querySelector('.viewer-overlay')?.hidden, true, 'overlay hidden after second click');
        return 'overlay toggled with 640x160';
      },
    },
    {
      id: 'viewer.file-info-dialog',
      title: 'Open and close the file info dialog',
      async run(ctx) {
        const { driver } = ctx;
        const { doc } = await bootWithCorpus(ctx);
        await driver.openItemByName('03-tall.png');
        await waitForLoadedImage(driver, doc, 160);
        driver.click('[data-command="viewer.info"]');
        await driver.waitFor(() => doc.querySelector('#viewer-info-dialog .info-grid'), { label: 'info dialog grid' });
        assert(doc.querySelector('#viewer-info-dialog').textContent.includes('03-tall.png'), 'filename shown in info dialog');
        driver.pressKey('Escape', { code: 'Escape' });
        assertEqual(doc.querySelector('#viewer-info-dialog'), null, 'Escape closed file info dialog');
        return 'info dialog opened and closed';
      },
    },
    {
      id: 'viewer.keyboard-nav-jump-random',
      title: 'Keyboard navigation, jump form and random file',
      async run(ctx) {
        const { driver } = ctx;
        const { doc } = await bootWithCorpus(ctx);
        await driver.openItemByName('01-square.png');
        driver.pressKey('PageDown', { code: 'PageDown' });
        assertEqual(doc.querySelector('.viewer-name')?.textContent, '02-wide.png', 'PageDown moved to second file');
        driver.pressKey('PageUp', { code: 'PageUp' });
        assertEqual(doc.querySelector('.viewer-name')?.textContent, '01-square.png', 'PageUp returned to first file');
        driver.pressKey('n', { code: 'KeyN' });
        const jumpInput = await driver.waitFor(() => doc.querySelector('#jump-input'), { label: 'jump input' });
        jumpInput.value = '999';
        doc.querySelector('.jump-form').dispatchEvent(new ctx.driver.window.Event('submit', { bubbles: true, cancelable: true }));
        await driver.waitFor(() => doc.querySelector('#jump-error'), { label: 'jump invalid alert' });
        const retryInput = doc.querySelector('#jump-input');
        retryInput.value = '4';
        doc.querySelector('.jump-form').dispatchEvent(new ctx.driver.window.Event('submit', { bubbles: true, cancelable: true }));
        await driver.waitFor(() => doc.querySelector('.viewer-name')?.textContent === '04-tiny.png', { label: 'jump to item 4' });
        const beforeRandom = doc.querySelector('.viewer-name').textContent;
        driver.pressKey('y', { code: 'KeyY' });
        const afterRandom = doc.querySelector('.viewer-name').textContent;
        assert(afterRandom !== beforeRandom, 'Y moved to a different file');
        return `jumped to 04-tiny.png, random -> ${afterRandom}`;
      },
    },
    {
      id: 'viewer.readonly-disabled-actions',
      title: 'Destinations, rename and trash disabled with reason on read-only source',
      async run(ctx) {
        const { driver } = ctx;
        const { doc } = await bootWithCorpus(ctx);
        await driver.openItemByName('01-square.png');
        for (const cmd of ['viewer.destinations', 'viewer.rename', 'viewer.deleteTrash']) {
          const btn = doc.querySelector(`[data-command="${cmd}"]`);
          assert(btn, `${cmd} visible`);
          assertEqual(btn.getAttribute('aria-disabled'), 'true', `${cmd} aria-disabled`);
          const reasonId = btn.getAttribute('aria-describedby');
          assert(reasonId && doc.getElementById(reasonId)?.textContent.trim().length > 0, `${cmd} has reason text`);
        }
        return 'read-only controls disabled with reasons';
      },
    },
    {
      id: 'viewer.stereo-single-eye-crop',
      title: 'Stereo single-eye crop on SBS image',
      async run(ctx) {
        const { driver } = ctx;
        const { doc } = await bootWithCorpus(ctx);
        await driver.openItemByName('06-stereo_SBS.png');
        await waitForLoadedImage(driver, doc, 640);
        const btn = doc.querySelector('[data-command="viewer.stereoCrop"]');
        assert(btn, 'stereoCrop button present');
        btn.click();
        await driver.waitFor(
          () => doc.querySelector('.viewer-image')?.classList.contains('is-stereo-crop'),
          { label: 'is-stereo-crop on image' },
        );
        assert(doc.querySelector('.viewer-stage')?.classList.contains('is-stereo-crop'), 'stage has is-stereo-crop');
        assert(doc.querySelector('.viewer-image').style.transform.includes('scale(2, 1)'), 'SBS eye crop transform applied');
        doc.querySelector('[data-command="viewer.stereoCrop"]').click();
        await driver.waitFor(
          () => !doc.querySelector('.viewer-image')?.classList.contains('is-stereo-crop'),
          { label: 'stereo crop cleared' },
        );
        return 'SBS single-eye crop toggled';
      },
    },
    {
      id: 'viewer.slideshow-cycle',
      title: 'Slideshow start, interval halve and Esc stop',
      async run(ctx) {
        const { driver } = ctx;
        const { doc } = await bootWithCorpus(ctx);
        await driver.openItemByName('01-square.png');
        driver.pressKey('s', { code: 'KeyS' });
        await driver.waitFor(
          () => doc.querySelector('.slideshow-status')?.textContent.includes('10'),
          { label: 'slideshow status 10 s' },
        );
        driver.pressKey('s', { code: 'KeyS' });
        await driver.waitFor(
          () => doc.querySelector('.slideshow-status')?.textContent.includes('5'),
          { label: 'slideshow halved to 5 s' },
        );
        driver.pressKey('Escape', { code: 'Escape' });
        assertEqual(doc.querySelector('.slideshow-status'), null, 'Esc stopped slideshow');
        assertEqual(doc.querySelector('.local-viewer')?.hidden, false, 'viewer remained open');
        return '10 s -> 5 s -> stopped';
      },
    },
    {
      id: 'viewer.text-reader',
      title: 'Plain text reader renders lines',
      async run(ctx) {
        const { driver } = ctx;
        const { doc } = await bootWithCorpus(ctx);
        await driver.openItemByName('09-notes.txt');
        const lines = await driver.waitFor(
          () => {
            const node = doc.querySelector('.reader-text-lines');
            return node && node.textContent.includes('Lab plain text fixture') ? node : null;
          },
          { label: 'text reader content' },
        );
        assert(lines.textContent.includes('alpha beta gamma'), 'second line rendered');
        return 'text reader rendered 09-notes.txt';
      },
    },
    {
      id: 'viewer.markdown-reader',
      title: 'Markdown reader renders formatted blocks',
      async run(ctx) {
        const { driver } = ctx;
        const { doc } = await bootWithCorpus(ctx);
        await driver.openItemByName('10-guide.md');
        const article = await driver.waitFor(
          () => {
            const node = doc.querySelector('.reader-markdown-body');
            return node && node.querySelector('h1') ? node : null;
          },
          { label: 'markdown reader body' },
        );
        assert(article.querySelector('h1').textContent.includes('Lab Markdown Fixture'), 'H1 rendered');
        assert(article.querySelector('blockquote'), 'blockquote rendered');
        return 'markdown reader rendered 10-guide.md';
      },
    },
    {
      id: 'viewer.audio-player',
      title: 'Audio player opens synthesized WAV fixture',
      async run(ctx) {
        const { driver } = ctx;
        const { doc } = await bootWithCorpus(ctx);
        await driver.openItemByName('07-tone.wav');
        const media = await driver.waitFor(() => {
          const el = doc.querySelector('.player-surface .viewer-video');
          return el && el.readyState >= 1 ? el : null;
        }, { label: 'audio element metadata loaded' });
        assert(Number.isFinite(media.duration) && media.duration > 0, `positive duration (got ${media.duration})`);
        return `WAV duration ${media.duration.toFixed(2)} s`;
      },
    },
    {
      id: 'viewer.video-player',
      title: 'Video player opens WebM fixture (or skips when MediaRecorder is absent)',
      async run(ctx) {
        const { driver, corpus } = ctx;
        if (!corpus.videoAvailable) {
          return { skipped: true, detail: corpus.videoReason };
        }
        const { doc } = await bootWithCorpus(ctx);
        await driver.openItemByName('08-clip.webm');
        const media = await driver.waitFor(() => {
          const el = doc.querySelector('.player-surface .viewer-video');
          return el && el.readyState >= 1 ? el : null;
        }, { label: 'video element metadata loaded' });
        assert(media.videoWidth > 0 && media.videoHeight > 0, `video dimensions (${media.videoWidth}x${media.videoHeight})`);
        return `WebM ${media.videoWidth}x${media.videoHeight}`;
      },
    },
    {
      id: 'viewer.unknown-file-refusal',
      title: 'Unknown binary file shows refusal message and Open as text action',
      async run(ctx) {
        const { driver } = ctx;
        const { doc } = await bootWithCorpus(ctx);
        await driver.openItemByName('12-opaque.bin');
        const msg = await driver.waitFor(() => doc.querySelector('.viewer-message'), { label: 'unknown file refusal message' });
        assert(msg.textContent.trim().length > 0, 'refusal text non-empty');
        assert(doc.querySelector('[data-command="viewer.openAsText"]'), 'Open as text button offered');
        return 'unknown refusal shown';
      },
    },
    {
      id: 'viewer.open-as-text-binary-confirm',
      title: 'Explicit Open as text triggers binary confirmation and opens reader',
      async run(ctx) {
        const { driver } = ctx;
        const { doc } = await bootWithCorpus(ctx);
        await driver.openItemByName('12-opaque.bin');
        await driver.waitFor(() => doc.querySelector('[data-command="viewer.openAsText"]'), { label: 'openAsText button' });
        driver.click('[data-command="viewer.openAsText"]');
        await driver.waitFor(() => doc.querySelector('.reader-binary-confirm'), { label: 'binary confirmation dialog' });
        driver.click('[data-command="viewer.openAsTextConfirm"]');
        await driver.waitFor(() => doc.querySelector('.reader-text-lines'), { label: 'binary opened in text reader' });
        return 'binary confirmation accepted and reader opened';
      },
    },
    {
      id: 'viewer.dark-theme',
      title: 'Dark theme renders viewer cleanly',
      async run(ctx) {
        const { driver } = ctx;
        const { doc } = await bootWithCorpus(ctx, { theme: 'dark' });
        assertEqual(doc.documentElement.dataset.theme, 'dark', 'document dark theme');
        await driver.openItemByName('01-square.png');
        await waitForLoadedImage(driver, doc, 240);
        return 'dark theme active with viewer open';
      },
    },
    {
      id: 'viewer.narrow-viewport-380',
      title: 'Narrow 380 px viewport opens and closes viewer',
      async run(ctx) {
        const { driver } = ctx;
        const { win, doc } = await bootWithCorpus(ctx, { width: 380, height: 720, theme: 'light' });
        assert(win.innerWidth <= 385, `narrow width (got ${win.innerWidth})`);
        await driver.openItemByName('04-tiny.png');
        await waitForLoadedImage(driver, doc, 48);
        driver.pressKey('Escape', { code: 'Escape' });
        assertEqual(doc.querySelector('.local-viewer')?.hidden, true, 'viewer closed at 380 px');
        return `viewport ${win.innerWidth} px verified`;
      },
    },
    {
      id: 'viewer.wide-viewport-grid',
      title: 'Wide 1280 px viewport in grid mode',
      async run(ctx) {
        const { driver } = ctx;
        const { win, doc } = await bootWithCorpus(ctx, { width: 1280, height: 800, mode: 'grid' });
        assert(win.innerWidth >= 1200, `wide width (got ${win.innerWidth})`);
        assert(doc.querySelector('.local-list')?.classList.contains('is-grid'), 'list has is-grid class');
        assertEqual(doc.querySelector('#local-mode-grid')?.checked, true, 'grid radio checked');
        assert(doc.querySelectorAll('.local-item').length >= 10, 'grid items rendered');
        return `grid mode at ${win.innerWidth} px`;
      },
    },
  ],
});
