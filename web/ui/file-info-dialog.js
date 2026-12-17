import { commandButton, dialogPanel, element } from './components.js';

// Selectable, copyable File details dialog (matrix row 48, F048): shows size, modified date,
// pixel dimensions, image EXIF tags and video/audio container and codecs when available.

function addRow(rows, lines, label, value, ltr = false) {
  if (value === null || value === undefined || value === '') return;
  const text = String(value);
  rows.push(element('div', { class: 'info-row' }, [
    element('dt', { text: label }),
    ltr ? element('dd', {}, [element('bdi', { dir: 'ltr', text })]) : element('dd', { text }),
  ]));
  lines.push(`${label}: ${text}`);
}

export function formatMetadataRows({ data, strings, locale, format }) {
  const rows = [];
  const lines = [];
  if (!data) return { rows, summary: '' };
  addRow(rows, lines, strings.infoName, data.name, true);
  if (Number.isFinite(data.size)) addRow(rows, lines, strings.infoSize, format.size(data.size, locale));
  if (Number.isFinite(data.lastModified) && data.lastModified > 0) {
    addRow(rows, lines, strings.infoModified, format.date(data.lastModified, locale));
  }
  addRow(rows, lines, strings.infoKind, data.category, true);
  addRow(rows, lines, strings.infoMime, data.mimeType, true);
  if (data.width && data.height) addRow(rows, lines, strings.infoDimensions, `${data.width} x ${data.height}`, true);
  if (Number.isFinite(data.duration) && data.duration > 0) {
    const total = Math.round(data.duration);
    const min = Math.floor(total / 60);
    const sec = String(total % 60).padStart(2, '0');
    addRow(rows, lines, strings.infoDuration, `${min}:${sec}`, true);
  }
  addRow(rows, lines, strings.infoFormat, data.format, true);
  addRow(rows, lines, strings.infoContainer, data.container, true);
  addRow(rows, lines, strings.infoVideoCodec, data.videoCodec, true);
  addRow(rows, lines, strings.infoAudioCodec, data.audioCodec, true);
  if (data.sampleRate) addRow(rows, lines, strings.infoSampleRate, `${data.sampleRate} Hz`, true);
  if (data.channels) addRow(rows, lines, strings.infoChannels, String(data.channels), true);
  if (data.bitrate) addRow(rows, lines, strings.infoBitrate, `${Math.round(data.bitrate / 1000)} kbps`, true);
  if (data.exif) {
    const camera = [data.exif.make, data.exif.model].filter(Boolean).join(' ');
    addRow(rows, lines, strings.infoCamera, camera, true);
    addRow(rows, lines, strings.infoLens, data.exif.lensModel, true);
    addRow(rows, lines, strings.infoDateTaken, data.exif.dateTaken, true);
    addRow(rows, lines, strings.infoExposure, data.exif.exposureTime, true);
    addRow(rows, lines, strings.infoAperture, data.exif.fNumber, true);
    if (data.exif.iso) addRow(rows, lines, strings.infoIso, String(data.exif.iso), true);
    addRow(rows, lines, strings.infoFocalLength, data.exif.focalLength, true);
    if (data.exif.gps) addRow(rows, lines, strings.infoLocation, `${data.exif.gps.lat}, ${data.exif.gps.lon}`, true);
  }
  return { rows, summary: lines.join('\n') };
}

export function buildFileInfoDialog({ browser, strings, locale, format, copyText }) {
  const { infoLoading, infoData } = browser.state;
  const copyStatus = element('p', { class: 'viewer-note', role: 'status', hidden: true });

  const body = [];
  let summary = '';
  if (infoLoading) {
    body.push(element('p', { class: 'viewer-note', text: strings.fileInfoLoading }));
  } else {
    const built = formatMetadataRows({ data: infoData, strings, locale, format });
    summary = built.summary;
    body.push(element('dl', { class: 'info-grid' }, built.rows));
  }

  const copyButton = commandButton({
    id: 'info.copy',
    label: strings.fileInfoCopy,
    onActivate: async () => {
      if (!summary || !copyText) return;
      const ok = await copyText(summary);
      if (ok) {
        copyStatus.textContent = strings.fileInfoCopied;
        copyStatus.hidden = false;
      }
    },
  });
  if (!summary || !copyText) copyButton.setAttribute('aria-disabled', 'true');

  const closeButton = commandButton({
    id: 'info.close',
    label: strings.closeViewer,
    rank: 'primary',
    onActivate: () => browser.closeInfo(),
  });

  const dialog = dialogPanel({
    id: 'viewer-info-dialog',
    className: 'file-info-dialog',
    role: 'dialog',
    ariaModal: 'true',
    ariaLabel: strings.fileInfoTitle,
    title: strings.fileInfoTitle,
    width: 'medium',
    body: [...body, copyStatus],
    answers: [copyButton, closeButton],
    onEscape: () => browser.closeInfo(),
  });
  return dialog;
}
