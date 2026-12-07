// Pure-JS audio tag & embedded cover-art parser (matrix row 75, F075):
// supports MP3 ID3v2 (v2.2/v2.3/v2.4), FLAC VORBIS_COMMENT + PICTURE, MP4 ilst + covr,
// and Ogg Vorbis/Opus comments + METADATA_BLOCK_PICTURE, plus folder cover discovery.

import { readHead } from './local-files.js';

const tagProbeBytes = 1048576;
const coverFilePattern = /^(?:cover|folder|front|album)\.(?:jpe?g|png|webp)$/iu;

function ascii(bytes, from, len) {
  if (!bytes || from < 0 || from + len > bytes.length) return '';
  let out = '';
  for (let i = 0; i < len; i += 1) out += String.fromCharCode(bytes[from + i]);
  return out;
}

function u16be(bytes, at) { return at + 2 <= bytes.length ? (bytes[at] << 8) | bytes[at + 1] : 0; }
function u24be(bytes, at) { return at + 3 <= bytes.length ? (bytes[at] << 16) | (bytes[at + 1] << 8) | bytes[at + 2] : 0; }
function u32be(bytes, at) { return at + 4 <= bytes.length ? ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0 : 0; }
function u32le(bytes, at) { return at + 4 <= bytes.length ? (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0 : 0; }
function synchsafe(bytes, at) {
  return ((bytes[at] & 0x7f) << 21) | ((bytes[at + 1] & 0x7f) << 14) | ((bytes[at + 2] & 0x7f) << 7) | (bytes[at + 3] & 0x7f);
}

function decodeEncodedText(encoding, slice) {
  if (!slice || slice.length === 0) return '';
  const clean = (s) => s.replace(/\0+$/u, '').trim();
  if (encoding === 0) return clean(new TextDecoder('latin1').decode(slice));
  if (encoding === 1) {
    if (slice.length >= 2 && slice[0] === 0xfe && slice[1] === 0xff) return clean(new TextDecoder('utf-16be').decode(slice.subarray(2)));
    if (slice.length >= 2 && slice[0] === 0xff && slice[1] === 0xfe) return clean(new TextDecoder('utf-16le').decode(slice.subarray(2)));
    return clean(new TextDecoder('utf-16le').decode(slice));
  }
  if (encoding === 2) return clean(new TextDecoder('utf-16be').decode(slice));
  return clean(new TextDecoder('utf-8').decode(slice));
}

function findTerminator(bytes, start, encoding) {
  const twoByte = encoding === 1 || encoding === 2;
  if (!twoByte) {
    for (let i = start; i < bytes.length; i += 1) {
      if (bytes[i] === 0) return { end: i, next: i + 1 };
    }
    return { end: bytes.length, next: bytes.length };
  }
  for (let i = start; i + 1 < bytes.length; i += 2) {
    if (bytes[i] === 0 && bytes[i + 1] === 0) return { end: i, next: i + 2 };
  }
  return { end: bytes.length, next: bytes.length };
}

function parseApic(bytes, start, end) {
  if (start + 4 >= end) return null;
  const encoding = bytes[start];
  let pos = start + 1;
  const mimeEnd = findTerminator(bytes, pos, 0);
  const mime = new TextDecoder('latin1').decode(bytes.subarray(pos, mimeEnd.end)).trim() || 'image/jpeg';
  pos = mimeEnd.next + 1; // skip picture type byte
  const descEnd = findTerminator(bytes, pos, encoding);
  pos = descEnd.next;
  if (pos >= end) return null;
  return { mime: mime.includes('/') ? mime : `image/${mime.toLowerCase()}`, bytes: bytes.slice(pos, end) };
}

export function parseId3v2(bytes) {
  if (!bytes || bytes.length < 10 || ascii(bytes, 0, 3) !== 'ID3') return null;
  const major = bytes[3];
  const tagSize = synchsafe(bytes, 6);
  const end = Math.min(bytes.length, 10 + tagSize);
  const out = { title: '', artist: '', album: '', year: '', genre: '', track: '', lyrics: '', picture: null };
  let pos = 10;
  if ((bytes[5] & 0x40) && pos + 4 <= end) {
    const extSize = major === 4 ? synchsafe(bytes, pos) : u32be(bytes, pos);
    pos += major === 4 ? extSize : extSize + 4;
  }
  const mapV2 = { TT2: 'TIT2', TP1: 'TPE1', TAL: 'TALB', TYE: 'TYER', TCO: 'TCON', TRK: 'TRCK', ULT: 'USLT', PIC: 'APIC' };
  while (pos < end) {
    if (bytes[pos] === 0) break;
    let id;
    let size;
    let headerLen;
    if (major === 2) {
      if (pos + 6 > end) break;
      id = mapV2[ascii(bytes, pos, 3)] ?? ascii(bytes, pos, 3);
      size = u24be(bytes, pos + 3);
      headerLen = 6;
    } else {
      if (pos + 10 > end) break;
      id = ascii(bytes, pos, 4);
      size = major === 4 ? synchsafe(bytes, pos + 4) : u32be(bytes, pos + 4);
      headerLen = 10;
    }
    const bodyStart = pos + headerLen;
    const bodyEnd = Math.min(end, bodyStart + size);
    if (size <= 0 || bodyStart >= end) break;
    if (id === 'TIT2') out.title = decodeEncodedText(bytes[bodyStart], bytes.subarray(bodyStart + 1, bodyEnd));
    else if (id === 'TPE1') out.artist = decodeEncodedText(bytes[bodyStart], bytes.subarray(bodyStart + 1, bodyEnd));
    else if (id === 'TALB') out.album = decodeEncodedText(bytes[bodyStart], bytes.subarray(bodyStart + 1, bodyEnd));
    else if (id === 'TYER' || id === 'TDRC') out.year ||= decodeEncodedText(bytes[bodyStart], bytes.subarray(bodyStart + 1, bodyEnd)).slice(0, 4);
    else if (id === 'TCON') out.genre = decodeEncodedText(bytes[bodyStart], bytes.subarray(bodyStart + 1, bodyEnd));
    else if (id === 'TRCK') out.track = decodeEncodedText(bytes[bodyStart], bytes.subarray(bodyStart + 1, bodyEnd));
    else if (id === 'USLT' && bodyStart + 4 < bodyEnd) {
      const encoding = bytes[bodyStart];
      const desc = findTerminator(bytes, bodyStart + 4, encoding);
      out.lyrics = decodeEncodedText(encoding, bytes.subarray(desc.next, bodyEnd));
    } else if (id === 'APIC' && !out.picture) {
      out.picture = parseApic(bytes, bodyStart, bodyEnd);
    }
    pos = bodyEnd;
  }
  return out;
}

function parseVorbisCommentBlock(bytes, start, end, out) {
  if (start + 8 > end) return;
  const vendorLen = u32le(bytes, start);
  let pos = start + 4 + vendorLen;
  if (pos + 4 > end) return;
  const count = u32le(bytes, pos);
  pos += 4;
  for (let i = 0; i < count && pos + 4 <= end; i += 1) {
    const len = u32le(bytes, pos);
    pos += 4;
    if (pos + len > end) break;
    const comment = new TextDecoder('utf-8').decode(bytes.subarray(pos, pos + len));
    pos += len;
    const eq = comment.indexOf('=');
    if (eq < 0) continue;
    const key = comment.slice(0, eq).toUpperCase();
    const val = comment.slice(eq + 1).trim();
    if (key === 'TITLE' && !out.title) out.title = val;
    else if (key === 'ARTIST' && !out.artist) out.artist = val;
    else if (key === 'ALBUM' && !out.album) out.album = val;
    else if ((key === 'DATE' || key === 'YEAR') && !out.year) out.year = val.slice(0, 4);
    else if (key === 'GENRE' && !out.genre) out.genre = val;
    else if (key === 'TRACKNUMBER' && !out.track) out.track = val;
    else if ((key === 'LYRICS' || key === 'UNSYNCEDLYRICS') && !out.lyrics) out.lyrics = val;
    else if (key === 'METADATA_BLOCK_PICTURE' && !out.picture) {
      try {
        const bin = atob(val);
        const picBytes = new Uint8Array(bin.length);
        for (let b = 0; b < bin.length; b += 1) picBytes[b] = bin.charCodeAt(b);
        const pic = parseFlacPictureBlock(picBytes, 0, picBytes.length);
        if (pic) out.picture = pic;
      } catch {
        // Ignore malformed base64 picture blocks
      }
    }
  }
}

function parseFlacPictureBlock(bytes, start, end) {
  if (start + 32 > end) return null;
  let pos = start + 4; // picture type
  const mimeLen = u32be(bytes, pos);
  pos += 4;
  if (pos + mimeLen + 4 > end) return null;
  const mime = ascii(bytes, pos, mimeLen) || 'image/jpeg';
  pos += mimeLen;
  const descLen = u32be(bytes, pos);
  pos += 4 + descLen + 16; // skip width/height/depth/colors
  if (pos + 4 > end) return null;
  const dataLen = u32be(bytes, pos);
  pos += 4;
  if (pos + dataLen > end) return null;
  return { mime, bytes: bytes.slice(pos, pos + dataLen) };
}

export function parseFlacTags(bytes) {
  if (!bytes || bytes.length < 8 || ascii(bytes, 0, 4) !== 'fLaC') return null;
  const out = { title: '', artist: '', album: '', year: '', genre: '', track: '', lyrics: '', picture: null };
  let pos = 4;
  while (pos + 4 <= bytes.length) {
    const header = bytes[pos];
    const isLast = (header & 0x80) !== 0;
    const type = header & 0x7f;
    const len = u24be(bytes, pos + 1);
    const bodyStart = pos + 4;
    const bodyEnd = Math.min(bytes.length, bodyStart + len);
    if (type === 4) parseVorbisCommentBlock(bytes, bodyStart, bodyEnd, out);
    else if (type === 6 && !out.picture) out.picture = parseFlacPictureBlock(bytes, bodyStart, bodyEnd);
    pos = bodyEnd;
    if (isLast) break;
  }
  return out;
}

export function parseMp4Tags(bytes) {
  if (!bytes || bytes.length < 12 || ascii(bytes, 4, 4) !== 'ftyp') return null;
  const out = { title: '', artist: '', album: '', year: '', genre: '', track: '', lyrics: '', picture: null };
  const scan = (start, end) => {
    let pos = start;
    while (pos + 8 <= end) {
      let size = u32be(bytes, pos);
      const type = ascii(bytes, pos + 4, 4);
      let hdr = 8;
      if (size === 0) size = end - pos;
      if (size < hdr || pos + size > end) break;
      const bodyStart = pos + hdr;
      const bodyEnd = pos + size;
      if (['moov', 'udta', 'ilst'].includes(type)) {
        scan(bodyStart, bodyEnd);
      } else if (type === 'meta' && bodyStart + 4 <= bodyEnd) {
        scan(bodyStart + 4, bodyEnd);
      } else if (['\xa9nam', '\xa9ART', '\xa9alb', '\xa9day', '\xa9gen', '\xa9lyr', 'covr'].includes(type)) {
        let p = bodyStart;
        while (p + 16 <= bodyEnd) {
          const dSize = u32be(bytes, p);
          const dType = ascii(bytes, p + 4, 4);
          if (dSize < 16 || p + dSize > bodyEnd) break;
          if (dType === 'data') {
            const flag = u32be(bytes, p + 8);
            const payload = bytes.subarray(p + 16, p + dSize);
            if (type === 'covr' && !out.picture) {
              const mime = flag === 14 ? 'image/png' : 'image/jpeg';
              out.picture = { mime, bytes: payload.slice() };
            } else {
              const text = new TextDecoder('utf-8').decode(payload).trim();
              if (type === '\xa9nam') out.title = text;
              else if (type === '\xa9ART') out.artist = text;
              else if (type === '\xa9alb') out.album = text;
              else if (type === '\xa9day') out.year = text.slice(0, 4);
              else if (type === '\xa9gen') out.genre = text;
              else if (type === '\xa9lyr') out.lyrics = text;
            }
          }
          p += dSize;
        }
      }
      pos += size;
    }
  };
  scan(0, bytes.length);
  return out;
}

export function parseOggTags(bytes) {
  if (!bytes || bytes.length < 32 || ascii(bytes, 0, 4) !== 'OggS') return null;
  const out = { title: '', artist: '', album: '', year: '', genre: '', track: '', lyrics: '', picture: null };
  // Scan for Vorbis comment header `\x03vorbis` or `OpusTags` in the first page(s).
  for (let i = 0; i + 12 < bytes.length; i += 1) {
    if (bytes[i] === 0x03 && ascii(bytes, i + 1, 6) === 'vorbis') {
      parseVorbisCommentBlock(bytes, i + 7, bytes.length, out);
      return out;
    }
    if (ascii(bytes, i, 8) === 'OpusTags') {
      parseVorbisCommentBlock(bytes, i + 8, bytes.length, out);
      return out;
    }
  }
  return out;
}

export function parseAudioTags(bytes) {
  const empty = { title: '', artist: '', album: '', year: '', genre: '', track: '', lyrics: '', picture: null };
  if (!bytes || bytes.length < 8) return empty;
  return parseId3v2(bytes) ?? parseFlacTags(bytes) ?? parseMp4Tags(bytes) ?? parseOggTags(bytes) ?? empty;
}

export async function readAudioTags(file) {
  if (!file || typeof file.slice !== 'function') return parseAudioTags(null);
  return parseAudioTags(await readHead(file, tagProbeBytes));
}

export function findFolderCover(siblingEntries = []) {
  if (!Array.isArray(siblingEntries)) return null;
  for (const entry of siblingEntries) {
    if (entry && !entry.isFolder && entry.name && coverFilePattern.test(entry.name)) return entry;
  }
  return null;
}
