import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

const wsMagic = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const maxPayloadBytes = 1024 * 1024;

function parseFingerprint(fp) {
  if (!fp) return null;
  const match = /^SHA256:([A-Za-z0-9+/]{43})$/.exec(fp);
  if (!match) return null;
  return Buffer.from(`${match[1]}=`, 'base64');
}

function certFingerprint(socket) {
  const cert = socket.getPeerCertificate(false);
  if (!cert || !Buffer.isBuffer(cert.raw) || cert.raw.length === 0) return null;
  return crypto.createHash('sha256').update(cert.raw).digest();
}

function encodeWsFrame(opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const mask = crypto.randomBytes(4);
  let header;
  if (body.length < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | body.length;
    mask.copy(header, 2);
  } else if (body.length <= 0xffff) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(body.length, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(body.length), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(body.length);
  for (let i = 0; i < body.length; i += 1) masked[i] = body[i] ^ mask[i & 3];
  return Buffer.concat([header, masked]);
}

function parseWsFrames(buffer, onFrame, onProtocolError) {
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let pos = offset + 2;
    if (length === 126) {
      if (pos + 2 > buffer.length) break;
      length = buffer.readUInt16BE(pos);
      pos += 2;
    } else if (length === 127) {
      if (pos + 8 > buffer.length) break;
      const big = buffer.readBigUInt64BE(pos);
      if (big > BigInt(maxPayloadBytes)) {
        onProtocolError(1009);
        return Buffer.alloc(0);
      }
      length = Number(big);
      pos += 8;
    }
    if (length > maxPayloadBytes) {
      onProtocolError(1009);
      return Buffer.alloc(0);
    }
    const maskLen = masked ? 4 : 0;
    if (pos + maskLen + length > buffer.length) break;
    let payload = buffer.subarray(pos + maskLen, pos + maskLen + length);
    if (masked) {
      const maskKey = buffer.subarray(pos, pos + 4);
      const copy = Buffer.allocUnsafe(length);
      for (let i = 0; i < length; i += 1) copy[i] = payload[i] ^ maskKey[i & 3];
      payload = copy;
    }
    offset = pos + maskLen + length;
    onFrame({ fin, opcode, payload });
  }
  return offset === 0 ? buffer : buffer.subarray(offset);
}

// RFC 6455 binary WebSocket over TLS >= 1.2 for Node.js, matching the browser WebSocket surface
// used by `web/data/account-stream.js`. When `expectedFp` (`SHA256:...`) is provided, the peer
// leaf certificate's SHA-256 is verified before any HTTP Upgrade or credentials are sent.
export function createTlsSocketClass({ expectedFp = '', hasEntry = false } = {}) {
  const expectedDigest = parseFingerprint(expectedFp);
  if (expectedFp && !expectedDigest) {
    throw new Error('invalid expected TLS fingerprint');
  }

  return class TlsPinnedWebSocket {
    constructor(url, subprotocol) {
      this.url = url;
      this.protocol = subprotocol ?? '';
      this.binaryType = 'arraybuffer';
      this.readyState = 0;
      this._listeners = new Map();
      this._socket = null;
      this._rx = Buffer.alloc(0);
      this._upgraded = false;
      this._tcpConnected = false;
      this._failureKind = null;
      this._actualFp = '';
      this._fragments = [];
      this._closeCode = 1006;

      this._connect();
    }

    addEventListener(type, handler) {
      let list = this._listeners.get(type);
      if (!list) {
        list = [];
        this._listeners.set(type, list);
      }
      list.push(handler);
    }

    _emit(type, event = {}) {
      for (const handler of this._listeners.get(type) ?? []) {
        handler(event);
      }
    }

    _connect() {
      const parsed = new URL(this.url);
      const port = parsed.port ? Number(parsed.port) : 443;
      const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
      const wsKey = crypto.randomBytes(16).toString('base64');
      const expectedAccept = crypto.createHash('sha1').update(`${wsKey}${wsMagic}`).digest('base64');

      const socket = tls.connect({
        host: hostname,
        port,
        // RFC 6066 forbids an IP address as the TLS server name, and Node 26 throws on one: a server reached by its
        // address gets no SNI; the certificate is checked by its pinned fingerprint either way.
        servername: net.isIP(hostname) ? undefined : hostname,
        minVersion: 'TLSv1.2',
        rejectUnauthorized: !expectedDigest,
      });
      this._socket = socket;

      socket.on('connect', () => {
        this._tcpConnected = true;
      });

      socket.on('secureConnect', () => {
        if (expectedDigest) {
          const actual = certFingerprint(socket);
          if (!actual || actual.length !== expectedDigest.length || !crypto.timingSafeEqual(actual, expectedDigest)) {
            this._closeCode = 1015;
            this._failureKind = hasEntry ? 'certificate-changed' : 'certificate-not-named';
            this._actualFp = actual ? `SHA256:${actual.toString('base64').replace(/=+$/, '')}` : '';
            socket.destroy();
            return;
          }
        }
        const path = `${parsed.pathname || '/'}${parsed.search || ''}`;
        const lines = [
          `GET ${path} HTTP/1.1`,
          `Host: ${parsed.host}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${wsKey}`,
          'Sec-WebSocket-Version: 13',
        ];
        if (this.protocol) lines.push(`Sec-WebSocket-Protocol: ${this.protocol}`);
        lines.push('', '');
        socket.write(lines.join('\r\n'));
      });

      socket.on('data', (chunk) => {
        this._rx = Buffer.concat([this._rx, chunk]);
        if (!this._upgraded) {
          const headerEnd = this._rx.indexOf('\r\n\r\n');
          if (headerEnd < 0) return;
          const head = this._rx.subarray(0, headerEnd).toString('latin1');
          this._rx = this._rx.subarray(headerEnd + 4);
          const statusLine = head.split('\r\n')[0] ?? '';
          const headers = new Map();
          for (const line of head.split('\r\n').slice(1)) {
            const colon = line.indexOf(':');
            if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
          }
          if (!/^HTTP\/1\.1 101\b/i.test(statusLine) || headers.get('sec-websocket-accept') !== expectedAccept) {
            this._closeCode = 1002;
            socket.destroy();
            return;
          }
          if (this.protocol && headers.get('sec-websocket-protocol') !== this.protocol) {
            this._closeCode = 1002;
            socket.destroy();
            return;
          }
          this._upgraded = true;
          this.readyState = 1;
          this._emit('open', {});
        }
        this._drainFrames();
      });

      socket.on('error', (error) => {
        if (this._upgraded) return;
        if (!this._tcpConnected) {
          this._closeCode = 1006;
          return;
        }
        const msg = String(error?.message ?? '');
        if (error?.code === 'ECONNRESET' || error?.code === 'ERR_SSL_UNEXPECTED_EOF_WHILE_READING'
          || /socket disconnected before secure TLS connection was established/i.test(msg)) {
          this._closeCode = 1006;
          this._failureKind = 'unanswered';
        } else {
          this._closeCode = 1015;
          this._failureKind = 'tls-failed';
        }
      });

      socket.on('close', () => {
        if (this.readyState === 3) return;
        this.readyState = 3;
        if (!this._upgraded && this._tcpConnected && !this._failureKind && this._closeCode === 1006) {
          this._failureKind = 'unanswered';
        }
        this._emit('close', {
          code: this._closeCode,
          ...(this._failureKind ? { failureKind: this._failureKind } : {}),
          ...(this._actualFp ? { expectedFp, actualFp: this._actualFp } : {}),
        });
      });
    }

    _drainFrames() {
      this._rx = parseWsFrames(
        this._rx,
        ({ fin, opcode, payload }) => {
          if (opcode === 0x8) {
            this._closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
            this.close(1000);
            return;
          }
          if (opcode === 0x9) {
            if (this.readyState === 1) this._socket.write(encodeWsFrame(0xA, payload));
            return;
          }
          if (opcode === 0xA) return;
          if (opcode === 0x1 || opcode === 0x2) {
            if (fin) {
              const out = payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);
              this._emit('message', { data: out });
            } else {
              this._fragments = [payload];
            }
          } else if (opcode === 0x0 && this._fragments.length > 0) {
            this._fragments.push(payload);
            if (fin) {
              const full = Buffer.concat(this._fragments);
              this._fragments = [];
              const out = full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength);
              this._emit('message', { data: out });
            }
          }
        },
        (code) => this.close(code),
      );
    }

    send(data) {
      if (this.readyState !== 1) throw new Error('WebSocket is not open');
      const bytes = data instanceof Uint8Array ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : Buffer.from(data);
      this._socket.write(encodeWsFrame(0x2, bytes));
    }

    close(code = 1000) {
      if (this.readyState >= 2) return;
      this.readyState = 2;
      this._closeCode = code;
      if (this._upgraded && this._socket && !this._socket.destroyed) {
        const body = Buffer.alloc(2);
        body.writeUInt16BE(code, 0);
        this._socket.write(encodeWsFrame(0x8, body), () => this._socket.end());
      } else {
        this._socket?.destroy();
      }
    }
  };
}
