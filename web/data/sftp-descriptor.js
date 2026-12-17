// Reads `FMSSFTP1:` and `FMSSFTP2:` SFTP descriptors (ANYWHERE-ACCESS 1.1 section 4.3 + amendment M;
// DEVICE-EXCHANGE 1.34 item HO). Pure validation: no secrets are logged or persisted here.

const prefixPattern = /^FMSSFTP([0-9]+):(.*)$/;
const shareIdPattern = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const ipv4Pattern = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function fail(reason) {
  return Object.freeze({ ok: false, reason });
}

function validPort(text) {
  if (!/^[0-9]+$/.test(text)) return null;
  const port = Number.parseInt(text, 10);
  return port >= 1 && port <= 65535 ? port : null;
}

function decodeForm(raw) {
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '%') {
      if (i + 2 >= raw.length || !/^[0-9A-Fa-f]{2}$/.test(raw.slice(i + 1, i + 3))) return null;
      i += 2;
    }
  }
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' '));
  } catch {
    return null;
  }
}

function validHostAddress(host) {
  if (!host || /\s/.test(host)) return false;
  if (host.startsWith('[') && host.endsWith(']')) return host.length > 2 && host.includes(':');
  const v4 = ipv4Pattern.exec(host);
  if (v4) return v4.slice(1).every((part) => Number(part) <= 255);
  return true;
}

function validHostPort(value) {
  if (!value || /\s/.test(value)) return false;
  if (value.startsWith('[')) {
    const close = value.indexOf(']');
    if (close <= 1 || value[close + 1] !== ':') return false;
    return validPort(value.slice(close + 2)) !== null;
  }
  const colon = value.lastIndexOf(':');
  if (colon <= 0 || value.indexOf(':') !== colon) return false;
  return validHostAddress(value.slice(0, colon)) && validPort(value.slice(colon + 1)) !== null;
}

// `fromRecord: true` enables DEVICE-EXCHANGE 1.34 item HO: `access.descriptor` in a resource record
// may carry an empty `h=` with either prefix and without `x`/`sid`/`drv`.
export function readSftpDescriptor(text, { fromRecord = false } = {}) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return fail('not-a-code');
  if (/\s/.test(trimmed)) return fail('whitespace');
  const match = prefixPattern.exec(trimmed);
  if (!match) return fail('not-a-code');
  const version = Number.parseInt(match[1], 10);
  if (version > 2) return fail('newer-major');
  if (version < 1) return fail('not-a-code');

  const rawFields = new Map();
  for (const part of match[2].split('&')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq);
    if (!rawFields.has(key)) rawFields.set(key, part.slice(eq + 1));
  }

  if (!rawFields.has('h') || !rawFields.has('p') || !rawFields.has('u') || !rawFields.has('fp')) {
    return fail('incomplete');
  }

  const rawHosts = rawFields.get('h');
  const hosts = [];
  if (rawHosts !== '') {
    for (const rawHost of rawHosts.split(',')) {
      const decoded = decodeForm(rawHost);
      if (decoded === null) return fail('bad-encoding');
      if (!decoded.trim() || !validHostAddress(decoded)) return fail('empty-host-entry');
      hosts.push(decoded);
    }
  }

  const rawPort = decodeForm(rawFields.get('p'));
  if (rawPort === null) return fail('bad-encoding');
  const port = validPort(rawPort);
  if (port === null) return fail('bad-port');

  const username = decodeForm(rawFields.get('u'));
  if (username === null) return fail('bad-encoding');
  if (!username.trim()) return fail('incomplete');

  let password = null;
  if (rawFields.has('pw')) {
    password = decodeForm(rawFields.get('pw'));
    if (password === null) return fail('bad-encoding');
  }

  const fp = decodeForm(rawFields.get('fp'));
  if (fp === null) return fail('bad-encoding');
  if (!fp.startsWith('SHA256:') || fp.length <= 7) return fail('bad-fingerprint');

  let x = null;
  let sid = null;
  let drv = false;

  if (version === 2) {
    const hasX = rawFields.has('x');
    const hasSid = rawFields.has('sid');
    if (hasX !== hasSid) return fail('incomplete');
    if (hasX) {
      x = decodeForm(rawFields.get('x'));
      if (x === null) return fail('bad-encoding');
      if (!validHostPort(x)) return fail('bad-exchange-endpoint');
      sid = rawFields.get('sid');
      if (!shareIdPattern.test(sid)) return fail('bad-share-id');
    }
    if (rawFields.has('drv')) {
      const drvRaw = decodeForm(rawFields.get('drv'));
      if (drvRaw === null) return fail('bad-encoding');
      if (drvRaw !== '1') return fail('bad-drv');
      drv = true;
    }
  }

  if (hosts.length === 0 && !fromRecord) {
    if (version !== 2 || (!x && !drv)) return fail('missing-host');
  }

  return Object.freeze({
    ok: true,
    version,
    hosts: Object.freeze(hosts),
    port,
    username,
    password,
    hostKeyFingerprint: fp,
    x,
    sid,
    drv,
  });
}
