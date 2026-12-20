import { log } from '../data/log.js';

// Text, Markdown and syntax-highlighted reader (F087, F156; MEDIA-VIEWER 1.2 rules 8.7 and 8.9):
// encoding picker, line numbers, font size, syntax tokenizing, safe Markdown structure,
// literal/whole-word/regex search across partial chunks (including boundary-spanning matches),
// binary detection with escaped control characters, and print support check.

export const TEXT_ENCODINGS = Object.freeze([
  'utf-8',
  'utf-16le',
  'utf-16be',
  'windows-1251',
  'windows-1252',
  'iso-8859-1',
  'iso-8859-2',
  'koi8-r',
  'koi8-u',
  'shift_jis',
  'gbk',
  'euc-kr',
]);

const DEFAULT_CHUNK_BYTES = 256 * 1024;
const DEFAULT_OVERLAP_BYTES = 4096;

const KEYWORD_SET = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'def', 'default',
  'delete', 'do', 'elif', 'else', 'export', 'extends', 'false', 'finally', 'for', 'from',
  'function', 'if', 'import', 'in', 'interface', 'let', 'new', 'null', 'of', 'pass',
  'return', 'static', 'switch', 'throw', 'true', 'try', 'type', 'typeof', 'undefined',
  'var', 'void', 'while', 'with', 'yield',
]);

export function detectBinaryBytes(bytes) {
  const sample = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  const len = Math.min(sample.length, 8192);
  if (len === 0) return false;
  if (len >= 2 && ((sample[0] === 0xff && sample[1] === 0xfe) || (sample[0] === 0xfe && sample[1] === 0xff))) {
    return false;
  }
  let controlCount = 0;
  for (let i = 0; i < len; i += 1) {
    const b = sample[i];
    if (b === 0x00) return true;
    if ((b < 0x09) || (b > 0x0d && b < 0x20)) controlCount += 1;
  }
  return controlCount / len > 0.1;
}

export function escapeControlCharacters(text) {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code !== 0x7f)) {
      out += text[i];
    } else {
      out += `\\x${code.toString(16).padStart(2, '0').toUpperCase()}`;
    }
  }
  return out;
}

export function decodeBytesWithEncoding(bytes, encoding = 'utf-8') {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  const chosen = TEXT_ENCODINGS.includes(encoding) ? encoding : 'utf-8';
  let hadDecodeErrors = false;
  try {
    const fatalDecoder = new TextDecoder(chosen, { fatal: true });
    return { text: fatalDecoder.decode(input), encoding: chosen, hadDecodeErrors: false };
  } catch (error) {
    hadDecodeErrors = true;
    log.info(`text decode fallback for ${chosen} (${error && error.name})`);
  }
  try {
    const fallbackDecoder = new TextDecoder(chosen, { fatal: false });
    return { text: fallbackDecoder.decode(input), encoding: chosen, hadDecodeErrors };
  } catch (error) {
    log.warn(`unsupported text encoding ${chosen}, falling back to utf-8 (${error && error.name})`);
    return { text: new TextDecoder('utf-8', { fatal: false }).decode(input), encoding: 'utf-8', hadDecodeErrors: true };
  }
}

export function tokenizeSyntaxLine(line, ext = '') {
  const cleanExt = String(ext || '').replace(/^\./u, '').toLowerCase();
  const src = String(line ?? '');
  if (!src) return [{ kind: 'plain', text: '' }];
  if (cleanExt === 'md') {
    if (/^\s{0,3}#{1,6}\s/u.test(src)) return [{ kind: 'heading', text: src }];
    if (/^\s*```/u.test(src)) return [{ kind: 'comment', text: src }];
  }
  if ((cleanExt === 'ini' || cleanExt === 'conf' || cleanExt === 'toml') && /^\s*[;#]/u.test(src)) {
    return [{ kind: 'comment', text: src }];
  }
  if ((cleanExt === 'py' || cleanExt === 'sh' || cleanExt === 'yaml' || cleanExt === 'yml' || cleanExt === 'ps1') && /^\s*#/u.test(src)) {
    return [{ kind: 'comment', text: src }];
  }

  const tokens = [];
  const pattern = /(\/\/.*$|\/\*.*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|<\/?[A-Za-z][\w:-]*|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b)/gu;
  let last = 0;
  let match;
  while ((match = pattern.exec(src)) !== null) {
    if (match.index > last) {
      tokens.push({ kind: 'plain', text: src.slice(last, match.index) });
    }
    const word = match[0];
    let kind = 'plain';
    if (word.startsWith('//') || word.startsWith('/*')) kind = 'comment';
    else if (word.startsWith('"') || word.startsWith("'") || word.startsWith('`')) kind = 'string';
    else if (word.startsWith('<')) kind = 'tag';
    else if (/^\d/u.test(word)) kind = 'number';
    else if (KEYWORD_SET.has(word)) kind = 'keyword';
    tokens.push({ kind, text: word });
    last = match.index + word.length;
  }
  if (last < src.length) tokens.push({ kind: 'plain', text: src.slice(last) });
  return tokens;
}

export function parseMarkdownBlocks(text) {
  const lines = String(text ?? '').replace(/\r\n?/gu, '\n').split('\n');
  const blocks = [];
  let inCode = false;
  let codeLines = [];
  for (const line of lines) {
    if (/^\s*```/u.test(line)) {
      if (inCode) {
        blocks.push({ kind: 'code', text: codeLines.join('\n') });
        codeLines = [];
        inCode = false;
      } else {
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.*)$/u.exec(line);
    if (heading) {
      blocks.push({ kind: 'heading', level: heading[1].length, text: heading[2] });
    } else if (/^\s*>\s?(.*)$/u.test(line)) {
      blocks.push({ kind: 'quote', text: line.replace(/^\s*>\s?/u, '') });
    } else if (/^\s*[-*+]\s+(.*)$/u.test(line)) {
      blocks.push({ kind: 'listItem', text: line.replace(/^\s*[-*+]\s+/u, '') });
    } else if (/^\s*\d+\.\s+(.*)$/u.test(line)) {
      blocks.push({ kind: 'listItem', text: line.replace(/^\s*\d+\.\s+/u, '') });
    } else if (!line.trim()) {
      blocks.push({ kind: 'blank', text: '' });
    } else {
      blocks.push({ kind: 'paragraph', text: line });
    }
  }
  if (inCode && codeLines.length > 0) {
    blocks.push({ kind: 'code', text: codeLines.join('\n') });
  }
  return blocks;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

export function searchText(text, query, { regex = false, wholeWord = false, caseSensitive = false } = {}) {
  const source = String(text ?? '');
  const needle = String(query ?? '');
  if (!needle) return { ok: true, matches: [] };
  let body = regex ? needle : escapeRegExp(needle);
  if (wholeWord) body = `\\b(?:${body})\\b`;
  const flags = caseSensitive ? 'gu' : 'giu';
  let compiled;
  try {
    compiled = new RegExp(body, flags);
  } catch (error) {
    return { ok: false, error: 'invalidRegex', message: error?.message || 'Invalid regex', matches: [] };
  }

  const matches = [];
  const lineStarts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }

  function locate(offset) {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lineStarts[mid] <= offset) lo = mid + 1;
      else hi = mid - 1;
    }
    return { line: hi + 1, column: offset - lineStarts[hi] + 1 };
  }

  let match;
  while ((match = compiled.exec(source)) !== null) {
    if (match[0].length === 0) {
      compiled.lastIndex += 1;
      continue;
    }
    const pos = locate(match.index);
    matches.push({
      start: match.index,
      end: match.index + match[0].length,
      line: pos.line,
      column: pos.column,
      text: match[0],
    });
    if (matches.length >= 2000) break;
  }
  return { ok: true, matches };
}

export function canPrint(win = globalThis.window) {
  return typeof win?.print === 'function';
}

function alignUtf8Boundary(bytes, offset) {
  let pos = offset;
  while (pos > 0 && pos < bytes.length && (bytes[pos] & 0xc0) === 0x80) {
    pos -= 1;
  }
  return pos;
}

export async function createTextReader({
  file = null,
  bytes = null,
  fileName = 'document.txt',
  encoding = 'utf-8',
  chunkBytes = DEFAULT_CHUNK_BYTES,
  overlapBytes = DEFAULT_OVERLAP_BYTES,
  allowBinary = false,
} = {}) {
  const totalBytes = file ? Number(file.size) || 0 : (bytes ? bytes.byteLength : 0);
  const step = Math.max(256, Math.trunc(chunkBytes));
  const overlap = Math.max(32, Math.trunc(overlapBytes));
  const dot = String(fileName).lastIndexOf('.');
  const ext = dot >= 0 ? fileName.slice(dot + 1).toLowerCase() : '';

  async function sliceBytes(start, end) {
    const safeStart = Math.max(0, start);
    const safeEnd = Math.min(totalBytes, Math.max(safeStart, end));
    if (file && typeof file.slice === 'function') {
      return new Uint8Array(await file.slice(safeStart, safeEnd).arrayBuffer());
    }
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
    return arr.subarray(safeStart, safeEnd);
  }

  const head = await sliceBytes(0, Math.min(totalBytes, 8192));
  const isBinary = detectBinaryBytes(head);
  if (isBinary && !allowBinary) {
    return {
      status: 'binary-refused',
      isBinary: true,
      fileName,
      totalBytes,
    };
  }

  const chunkCount = Math.max(1, Math.ceil(totalBytes / step));
  let currentEncoding = TEXT_ENCODINGS.includes(encoding) ? encoding : 'utf-8';
  let chunkIndex = 0;
  let lineNumbers = true;
  let syntaxEnabled = ext !== 'md';
  let fontSizePx = 15;
  let currentText = '';
  let hadDecodeErrors = false;
  let byteRange = { start: 0, end: 0 };

  function prepareText(raw) {
    return isBinary ? escapeControlCharacters(raw) : raw;
  }

  async function readChunk(index = chunkIndex) {
    const clamped = Math.min(chunkCount - 1, Math.max(0, Math.trunc(index)));
    chunkIndex = clamped;
    const rawStart = clamped * step;
    const rawEnd = Math.min(totalBytes, rawStart + step);
    const slice = await sliceBytes(rawStart, rawEnd);
    const decoded = decodeBytesWithEncoding(slice, currentEncoding);
    currentEncoding = decoded.encoding;
    hadDecodeErrors = decoded.hadDecodeErrors;
    currentText = prepareText(decoded.text);
    byteRange = { start: rawStart, end: rawEnd };
    return {
      chunkIndex,
      chunkCount,
      byteRange,
      text: currentText,
      hadDecodeErrors,
    };
  }

  await readChunk(0);

  return {
    status: 'ready',
    fileName,
    ext,
    totalBytes,
    isBinary,
    isReadOnly: isBinary || chunkCount > 1 || !['txt', 'md'].includes(ext),
    isMarkdown: ext === 'md' && !isBinary,
    chunkCount,
    get chunkIndex() { return chunkIndex; },
    get byteRange() { return byteRange; },
    get text() { return currentText; },
    get encoding() { return currentEncoding; },
    get hadDecodeErrors() { return hadDecodeErrors; },
    get lineNumbers() { return lineNumbers; },
    set lineNumbers(next) { lineNumbers = Boolean(next); },
    get syntaxEnabled() { return syntaxEnabled; },
    set syntaxEnabled(next) { syntaxEnabled = Boolean(next); },
    get fontSizePx() { return fontSizePx; },
    set fontSizePx(next) {
      const n = Number(next);
      if (Number.isFinite(n)) fontSizePx = Math.min(30, Math.max(10, Math.round(n)));
    },

    readChunk,
    nextChunk() { return readChunk(chunkIndex + 1); },
    prevChunk() { return readChunk(chunkIndex - 1); },

    async setEncoding(nextEncoding) {
      currentEncoding = TEXT_ENCODINGS.includes(nextEncoding) ? nextEncoding : 'utf-8';
      return readChunk(chunkIndex);
    },

    async searchAcrossChunks(query, options = {}) {
      const needle = String(query ?? '');
      if (!needle) return { ok: true, matches: [] };
      const allMatches = [];
      let prevStart = 0;
      for (let i = 0; i < chunkCount; i += 1) {
        const rawEnd = Math.min(totalBytes, (i + 1) * step);
        let mainEnd = rawEnd;
        if (i < chunkCount - 1 && currentEncoding === 'utf-8') {
          const probe = await sliceBytes(Math.max(prevStart, rawEnd - 4), Math.min(totalBytes, rawEnd + 4));
          const localBoundary = alignUtf8Boundary(probe, Math.min(4, probe.length));
          mainEnd = Math.max(prevStart, Math.max(0, rawEnd - 4) + localBoundary);
        }
        const mainSlice = await sliceBytes(prevStart, mainEnd);
        const tailEnd = Math.min(totalBytes, mainEnd + overlap);
        const overlapSlice = await sliceBytes(mainEnd, tailEnd);
        const combined = new Uint8Array(mainSlice.length + overlapSlice.length);
        combined.set(mainSlice, 0);
        combined.set(overlapSlice, mainSlice.length);

        const mainText = prepareText(decodeBytesWithEncoding(mainSlice, currentEncoding).text);
        const fullText = prepareText(decodeBytesWithEncoding(combined, currentEncoding).text);
        const res = searchText(fullText, needle, options);
        if (!res.ok) return res;
        for (const hit of res.matches) {
          if (hit.start < mainText.length) {
            allMatches.push({
              chunkIndex: i,
              ...hit,
            });
          }
        }
        prevStart = mainEnd;
        if (allMatches.length >= 2000) break;
      }
      return { ok: true, matches: allMatches };
    },
  };
}
