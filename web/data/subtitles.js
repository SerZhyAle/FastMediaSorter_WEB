// Pure-JS subtitle and synced-lyric parser (matrix rows 70 and 158, F070 and F158):
// parses SRT, WebVTT, ASS/SSA and LRC files into timed cue objects and converts to WebVTT.

export function parseTimestamp(raw) {
  const clean = String(raw || '').trim().replace(',', '.');
  const parts = clean.split(':');
  if (parts.length === 2) {
    const mins = Number(parts[0]);
    const secs = Number(parts[1]);
    return Number.isFinite(mins) && Number.isFinite(secs) ? mins * 60 + secs : null;
  }
  if (parts.length === 3) {
    const hrs = Number(parts[0]);
    const mins = Number(parts[1]);
    const secs = Number(parts[2]);
    return Number.isFinite(hrs) && Number.isFinite(mins) && Number.isFinite(secs) ? hrs * 3600 + mins * 60 + secs : null;
  }
  return null;
}

function stripSrtTags(text) {
  return String(text || '')
    .replace(/<[^>]+>/gu, '')
    .replace(/\r\n/gu, '\n')
    .trim();
}

export function parseSrt(text) {
  const source = String(text || '').replace(/^\uFEFF/u, '').replace(/\r\n/gu, '\n');
  const blocks = source.split(/\n{2,}/u);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n').map((line) => line.trimEnd()).filter((line) => line.length > 0);
    if (lines.length < 2) continue;
    const timeLineIdx = lines[0].includes('-->') ? 0 : (lines[1]?.includes('-->') ? 1 : -1);
    if (timeLineIdx < 0) continue;
    const match = /^(\S+)\s*-->\s*(\S+)/u.exec(lines[timeLineIdx].trim());
    if (!match) continue;
    const start = parseTimestamp(match[1]);
    const end = parseTimestamp(match[2]);
    if (start === null || end === null || end <= start) continue;
    const body = stripSrtTags(lines.slice(timeLineIdx + 1).join('\n'));
    if (body) cues.push({ start, end, text: body });
  }
  return cues;
}

export function parseVtt(text) {
  const source = String(text || '').replace(/^\uFEFF/u, '').replace(/\r\n/gu, '\n');
  const lines = source.split('\n');
  const cues = [];
  let i = 0;
  if (lines[0]?.startsWith('WEBVTT')) i = 1;
  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line || line.startsWith('NOTE') || line.startsWith('STYLE') || line.startsWith('REGION')) {
      while (i < lines.length && lines[i].trim() !== '') i += 1;
      i += 1;
      continue;
    }
    const timeLine = line.includes('-->') ? line : (lines[i + 1]?.includes('-->') ? lines[++i].trim() : null);
    if (!timeLine) { i += 1; continue; }
    const match = /^(\S+)\s*-->\s*(\S+)/u.exec(timeLine);
    i += 1;
    const bodyLines = [];
    while (i < lines.length && lines[i].trim() !== '') {
      bodyLines.push(lines[i]);
      i += 1;
    }
    if (match) {
      const start = parseTimestamp(match[1]);
      const end = parseTimestamp(match[2]);
      const body = stripSrtTags(bodyLines.join('\n'));
      if (start !== null && end !== null && end > start && body) cues.push({ start, end, text: body });
    }
    i += 1;
  }
  return cues;
}

function cleanAssText(raw) {
  return String(raw || '')
    .replace(/\{[^}]*\}/gu, '')
    .replace(/\\N/giu, '\n')
    .replace(/\\h/gu, ' ')
    .trim();
}

export function parseAss(text) {
  const source = String(text || '').replace(/^\uFEFF/u, '').replace(/\r\n/gu, '\n');
  const lines = source.split('\n');
  let formatCols = ['Layer', 'Start', 'End', 'Style', 'Name', 'MarginL', 'MarginR', 'MarginV', 'Effect', 'Text'];
  let inEvents = false;
  const cues = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('[')) {
      inEvents = line.toLowerCase() === '[events]';
      continue;
    }
    if (!inEvents) continue;
    if (line.startsWith('Format:')) {
      formatCols = line.slice(7).split(',').map((col) => col.trim());
      continue;
    }
    if (!line.startsWith('Dialogue:')) continue;
    const payload = line.slice(9).trim();
    const fields = [];
    let cursor = 0;
    for (let idx = 0; idx < formatCols.length - 1; idx += 1) {
      const comma = payload.indexOf(',', cursor);
      if (comma < 0) break;
      fields.push(payload.slice(cursor, comma).trim());
      cursor = comma + 1;
    }
    fields.push(payload.slice(cursor));
    const startIdx = formatCols.indexOf('Start');
    const endIdx = formatCols.indexOf('End');
    const textIdx = formatCols.indexOf('Text');
    if (startIdx < 0 || endIdx < 0 || textIdx < 0) continue;
    const start = parseTimestamp(fields[startIdx]);
    const end = parseTimestamp(fields[endIdx]);
    const body = cleanAssText(fields[textIdx]);
    if (start !== null && end !== null && end > start && body) cues.push({ start, end, text: body });
  }
  return cues.sort((a, b) => a.start - b.start);
}

export function parseSubtitles(text, filename = '') {
  const ext = String(filename || '').toLowerCase().split('.').pop();
  if (ext === 'vtt' || String(text || '').trimStart().startsWith('WEBVTT')) return parseVtt(text);
  if (ext === 'ass' || ext === 'ssa' || /\[Events\]/iu.test(String(text || ''))) return parseAss(text);
  return parseSrt(text);
}

function formatVttTimestamp(seconds) {
  const totalMs = Math.max(0, Math.round(seconds * 1000));
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const sec = totalSec % 60;
  const min = Math.floor(totalSec / 60) % 60;
  const hr = Math.floor(totalSec / 3600);
  return `${String(hr).padStart(2, '0')}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

export function cuesToVtt(cues = []) {
  const out = ['WEBVTT', ''];
  for (const cue of cues) {
    out.push(`${formatVttTimestamp(cue.start)} --> ${formatVttTimestamp(cue.end)}`);
    out.push(cue.text);
    out.push('');
  }
  return out.join('\n');
}

export function activeCuesAt(cues = [], timeSeconds = 0) {
  if (!Array.isArray(cues) || cues.length === 0) return [];
  return cues.filter((cue) => timeSeconds >= cue.start && timeSeconds <= cue.end);
}

export function parseLrc(text) {
  const lines = String(text || '').replace(/^\uFEFF/u, '').replace(/\r\n/gu, '\n').split('\n');
  const timed = [];
  const tagRegex = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/gu;
  for (const line of lines) {
    const times = [];
    let match;
    tagRegex.lastIndex = 0;
    while ((match = tagRegex.exec(line)) !== null) {
      const mins = Number(match[1]);
      const secs = Number(match[2]);
      const fracRaw = match[3] || '0';
      const frac = fracRaw.length === 3 ? Number(fracRaw) / 1000 : Number(fracRaw) / (10 ** fracRaw.length);
      times.push(mins * 60 + secs + frac);
    }
    const lyric = line.replace(tagRegex, '').trim();
    if (times.length > 0 && lyric) {
      for (const time of times) timed.push({ time, text: lyric });
    }
  }
  return timed.sort((a, b) => a.time - b.time);
}
