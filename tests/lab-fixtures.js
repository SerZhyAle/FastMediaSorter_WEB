// Deterministic in-browser fixture generation for the UI/UX test lab (FMSWEB-0128).
// Pure audio synthesis, WAV encoding and fixture descriptors have no DOM dependency so Node can
// verify them directly without starting a browser.

export const IMAGE_SPECS = Object.freeze([
  Object.freeze({ name: '01-square.png', width: 240, height: 240, variant: 'square', bg: '#204a87', accent: '#f57900', lastModified: 1000 }),
  Object.freeze({ name: '02-wide.png', width: 640, height: 160, variant: 'wide', bg: '#2e6f40', accent: '#edd400', lastModified: 2000 }),
  Object.freeze({ name: '03-tall.png', width: 160, height: 480, variant: 'tall', bg: '#5c3566', accent: '#729fcf', lastModified: 3000 }),
  Object.freeze({ name: '04-tiny.png', width: 48, height: 48, variant: 'tiny', bg: '#8f5902', accent: '#fcaf3e', lastModified: 4000 }),
  Object.freeze({ name: '05-large.png', width: 1600, height: 1200, variant: 'large', bg: '#1e3a5f', accent: '#8ae234', lastModified: 5000 }),
  Object.freeze({ name: '06-stereo_SBS.png', width: 640, height: 320, variant: 'stereo-sbs', bg: '#1b3b5a', accent: '#e9b96e', lastModified: 6000 }),
]);

export function synthesizeToneSamples({
  frequency = 440,
  durationSeconds = 0.5,
  sampleRate = 8000,
  amplitude = 0.25,
} = {}) {
  const count = Math.max(1, Math.round(durationSeconds * sampleRate));
  const samples = new Int16Array(count);
  const peak = Math.max(0, Math.min(1, amplitude)) * 32767;
  const fade = Math.min(Math.floor(count / 10), Math.floor(sampleRate * 0.01));
  for (let i = 0; i < count; i += 1) {
    let env = 1;
    if (fade > 0 && i < fade) env = i / fade;
    else if (fade > 0 && i >= count - fade) env = (count - 1 - i) / fade;
    const sample = Math.sin((2 * Math.PI * frequency * i) / sampleRate) * peak * env;
    samples[i] = Math.max(-32768, Math.min(32767, Math.round(sample)));
  }
  return samples;
}

export function encodeWavPcm16(samples, { sampleRate = 8000, channels = 1 } = {}) {
  const sampleCount = samples.length;
  const bytesPerSample = 2;
  const blockAlign = channels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = sampleCount * bytesPerSample;
  const totalSize = 44 + dataSize;
  const buffer = new ArrayBuffer(totalSize);
  const view = new DataView(buffer);

  const writeAscii = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < sampleCount; i += 1) {
    view.setInt16(offset, samples[i], true);
    offset += 2;
  }
  return new Uint8Array(buffer);
}

export function textFixtureSpecs() {
  // Opaque binary fixture includes NUL bytes and invalid UTF-8 sequences so binary detection triggers.
  const binaryBytes = new Uint8Array([
    0x00, 0x01, 0x02, 0x03, 0xff, 0xfe, 0x00, 0x7f,
    0x46, 0x4d, 0x53, 0x00, 0x80, 0x81, 0x82, 0x00,
    0xde, 0xad, 0xbe, 0xef, 0x00, 0x4c, 0x41, 0x42,
  ]);
  return [
    {
      name: '09-notes.txt',
      type: 'text/plain',
      lastModified: 9000,
      content: 'Lab plain text fixture\nLine 2: alpha beta gamma\nLine 3: 0123456789\n',
    },
    {
      name: '10-guide.md',
      type: 'text/markdown',
      lastModified: 10000,
      content: '# Lab Markdown Fixture\n\nDeterministic paragraph for reader verification.\n\n- First item\n- Second item\n\n> Quoted line\n',
    },
    {
      name: '11-config.json',
      type: 'application/json',
      lastModified: 11000,
      content: '{\n  "lab": "FMSWEB-0128",\n  "deterministic": true,\n  "items": [1, 2, 3]\n}\n',
    },
    {
      name: '12-opaque.bin',
      type: 'application/octet-stream',
      lastModified: 12000,
      content: binaryBytes,
    },
  ];
}

function drawCornerMarks(ctx, width, height, color) {
  const arm = Math.max(6, Math.min(24, Math.floor(Math.min(width, height) / 6)));
  const inset = Math.max(2, Math.floor(arm / 4));
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(2, Math.floor(Math.min(width, height) / 80));
  ctx.beginPath();
  // Top-left
  ctx.moveTo(inset, inset + arm);
  ctx.lineTo(inset, inset);
  ctx.lineTo(inset + arm, inset);
  // Top-right
  ctx.moveTo(width - inset - arm, inset);
  ctx.lineTo(width - inset, inset);
  ctx.lineTo(width - inset, inset + arm);
  // Bottom-left
  ctx.moveTo(inset, height - inset - arm);
  ctx.lineTo(inset, height - inset);
  ctx.lineTo(inset + arm, height - inset);
  // Bottom-right
  ctx.moveTo(width - inset - arm, height - inset);
  ctx.lineTo(width - inset, height - inset);
  ctx.lineTo(width - inset, height - inset - arm);
  ctx.stroke();
}

export function renderCanvasPng(spec, doc = document) {
  const canvas = doc.createElement('canvas');
  canvas.width = spec.width;
  canvas.height = spec.height;
  const ctx = canvas.getContext('2d');

  if (spec.variant === 'stereo-sbs') {
    const half = Math.floor(spec.width / 2);
    ctx.fillStyle = '#1b3b5a';
    ctx.fillRect(0, 0, half, spec.height);
    ctx.fillStyle = '#5a2e1b';
    ctx.fillRect(half, 0, spec.width - half, spec.height);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(half, 0);
    ctx.lineTo(half, spec.height);
    ctx.stroke();
    drawCornerMarks(ctx, spec.width, spec.height, spec.accent);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 28px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('L', half / 2, spec.height / 2 - 14);
    ctx.fillText('R', half + (spec.width - half) / 2, spec.height / 2 - 14);
    ctx.font = '14px monospace';
    ctx.fillText(`${spec.width}x${spec.height} SBS`, spec.width / 2, spec.height - 20);
  } else {
    ctx.fillStyle = spec.bg;
    ctx.fillRect(0, 0, spec.width, spec.height);
    ctx.strokeStyle = 'rgba(255,255,255,0.18)';
    ctx.lineWidth = 1;
    const step = Math.max(12, Math.floor(Math.min(spec.width, spec.height) / 6));
    for (let x = step; x < spec.width; x += step) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, spec.height);
      ctx.stroke();
    }
    for (let y = step; y < spec.height; y += step) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(spec.width, y);
      ctx.stroke();
    }
    drawCornerMarks(ctx, spec.width, spec.height, spec.accent);
    if (spec.width >= 100 && spec.height >= 100) {
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const fontSize = Math.max(12, Math.min(28, Math.floor(Math.min(spec.width, spec.height) / 10)));
      ctx.font = `bold ${fontSize}px monospace`;
      ctx.fillText(spec.variant.toUpperCase(), spec.width / 2, spec.height / 2 - fontSize * 0.7);
      ctx.font = `${Math.max(11, Math.floor(fontSize * 0.75))}px monospace`;
      ctx.fillText(`${spec.width}x${spec.height}`, spec.width / 2, spec.height / 2 + fontSize * 0.7);
    }
  }

  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error(`canvas.toBlob returned null for ${spec.name}`));
    }, 'image/png');
  });
}

export function createAudioFixture(FileCtor = File) {
  const samples = synthesizeToneSamples({ frequency: 440, durationSeconds: 0.4, sampleRate: 8000 });
  const wavBytes = encodeWavPcm16(samples, { sampleRate: 8000, channels: 1 });
  const file = new FileCtor([wavBytes], '07-tone.wav', { type: 'audio/wav', lastModified: 7000 });
  return { file, wavBytes, samples };
}

export async function createVideoFixture(doc = document, FileCtor = File) {
  if (typeof globalThis.MediaRecorder !== 'function') {
    return { available: false, reason: 'MediaRecorder is not available in this engine', file: null };
  }
  const canvas = doc.createElement('canvas');
  if (typeof canvas.captureStream !== 'function') {
    return { available: false, reason: 'canvas.captureStream is not available in this engine', file: null };
  }
  const candidates = ['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm'];
  const mimeType = candidates.find((type) => {
    try {
      return globalThis.MediaRecorder.isTypeSupported(type);
    } catch (error) {
      return Boolean(error && false);
    }
  });
  if (!mimeType) {
    return { available: false, reason: 'no supported video/webm MediaRecorder codec in this engine', file: null };
  }

  canvas.width = 160;
  canvas.height = 120;
  const ctx = canvas.getContext('2d');
  const stream = canvas.captureStream(15);
  const chunks = [];

  try {
    const recorder = new globalThis.MediaRecorder(stream, { mimeType });
    const done = new Promise((resolve, reject) => {
      recorder.addEventListener('dataavailable', (event) => {
        if (event.data && event.data.size > 0) chunks.push(event.data);
      });
      recorder.addEventListener('stop', () => resolve());
      recorder.addEventListener('error', (event) => reject(event.error ?? new Error('MediaRecorder error')));
    });

    recorder.start();
    for (let frame = 0; frame < 6; frame += 1) {
      ctx.fillStyle = frame % 2 === 0 ? '#1d3557' : '#2a4d69';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#f4a261';
      ctx.fillRect(12 + frame * 18, 44, 28, 28);
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 14px monospace';
      ctx.fillText(`FRAME ${frame + 1}`, 12, 24);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    if (recorder.state !== 'inactive') recorder.stop();
    await done;
    for (const track of stream.getTracks()) track.stop();

    const blob = new Blob(chunks, { type: mimeType });
    if (blob.size === 0) {
      return { available: false, reason: 'MediaRecorder produced an empty WebM buffer', file: null };
    }
    const file = new FileCtor([blob], '08-clip.webm', { type: mimeType, lastModified: 8000 });
    return { available: true, reason: '', file, mimeType };
  } catch (error) {
    for (const track of stream.getTracks()) track.stop();
    return { available: false, reason: `MediaRecorder failed: ${error && error.message ? error.message : error}`, file: null };
  }
}

export async function buildLabCorpus({ doc = document, FileCtor = File } = {}) {
  const files = [];
  for (const spec of IMAGE_SPECS) {
    const blob = await renderCanvasPng(spec, doc);
    files.push(new FileCtor([blob], spec.name, { type: 'image/png', lastModified: spec.lastModified }));
  }

  const audio = createAudioFixture(FileCtor);
  files.push(audio.file);

  const video = await createVideoFixture(doc, FileCtor);
  if (video.available && video.file) files.push(video.file);

  for (const item of textFixtureSpecs()) {
    files.push(new FileCtor([item.content], item.name, { type: item.type, lastModified: item.lastModified }));
  }

  return {
    files,
    imageCount: IMAGE_SPECS.length,
    audioFile: audio.file,
    wavBytes: audio.wavBytes,
    wavSamples: audio.samples,
    videoAvailable: video.available,
    videoReason: video.reason,
    videoFile: video.file,
  };
}
