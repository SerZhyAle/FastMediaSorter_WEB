import { decodeFrame, encodeFrame, FrameError, frameLimitAuthenticated, frameLimitOpen } from './exchange-frame.js';
import { readWelcome, subprotocol } from './account-stream.js';
import { log } from './log.js';

// One data stream of the clipboard on its own WebSocket (DEVICE-EXCHANGE items BW, BY and DN, WEB-BINDING
// websocket-binding): `hello`, then envelopes and raw bytes in the order the caller reads and writes them.
// While envelopes flow one message is one frame; after `clipboard-ready` or `clipboard-value` a message is
// any run of bytes. The page cuts what it writes at 256 KiB and waits while the socket holds 4 MiB, so a
// value of any size passes through a bounded window; the empty message ends its direction (a browser has
// no half-close of its own).
//
// The `hello` frame carries the device token; it is built by the caller and never kept here.

export const messageCut = 262144;
export const bufferedCeiling = 4 * 1048576;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createDataStream({ url, Socket = globalThis.WebSocket, wait = pause }) {
  let socket = null;
  let closed = false;
  let authenticated = false;
  const inbox = [];
  let wake = null;

  function arrived() {
    const resume = wake;
    wake = null;
    resume?.();
  }

  async function nextMessage() {
    while (inbox.length === 0) {
      if (closed) return null;
      await new Promise((resolve) => {
        wake = resolve;
      });
    }
    return inbox.shift();
  }

  function sendFrame(message) {
    if (closed || socket.readyState !== 1) return false;
    socket.send(encodeFrame(message, authenticated ? frameLimitAuthenticated : frameLimitOpen));
    return true;
  }

  // The next message as one envelope: { kind: 'frame', message } | { kind: 'closed' } | { kind: 'bad-frame' }.
  async function readFrame() {
    const bytes = await nextMessage();
    if (bytes === null) return { kind: 'closed' };
    try {
      return { kind: 'frame', message: decodeFrame(bytes, authenticated ? frameLimitAuthenticated : frameLimitOpen) };
    } catch (error) {
      if (!(error instanceof FrameError)) throw error;
      log.warn(`data stream: unreadable frame from the server (${error.message})`);
      close(1002);
      return { kind: 'bad-frame' };
    }
  }

  function close(code = 1000) {
    if (socket && socket.readyState <= 1) socket.close(code);
    closed = true;
    arrived();
  }

  return Object.freeze({
    // Opens the stream with `hello`: { kind: 'welcome', welcome } | { kind: 'refused', reason }
    // | { kind: 'unanswered' } | { kind: 'unreachable' }.
    async open(hello) {
      const opened = await new Promise((resolve) => {
        try {
          socket = new Socket(url, subprotocol);
        } catch (error) {
          log.warn(`data stream could not be opened (${error && error.name})`);
          resolve(false);
          return;
        }
        socket.binaryType = 'arraybuffer';
        socket.addEventListener('open', () => resolve(true));
        socket.addEventListener('message', (event) => {
          inbox.push(new Uint8Array(event.data));
          arrived();
        });
        socket.addEventListener('close', () => {
          closed = true;
          resolve(false);
          arrived();
        });
      });
      if (!opened) {
        closed = true;
        return { kind: socket ? 'unanswered' : 'unreachable' };
      }
      sendFrame(hello);
      const answer = await readFrame();
      if (answer.kind !== 'frame') return { kind: 'unanswered' };
      if (answer.message.type === 'welcome') {
        authenticated = true;
        return { kind: 'welcome', welcome: readWelcome(answer.message) };
      }
      close();
      if (answer.message.type === 'refused') return { kind: 'refused', reason: String(answer.message.reason ?? '') };
      return { kind: 'unanswered' };
    },

    sendFrame,
    readFrame,

    // The next run of raw bytes, or null at the end of the stream or the server's empty end message.
    async readBytes() {
      const bytes = await nextMessage();
      if (bytes === null || bytes.length === 0) return null;
      return bytes;
    },

    // Writes raw bytes in messages of at most 256 KiB, waiting while the socket holds 4 MiB unsent.
    // Returns false when the stream closed first.
    async writeBytes(bytes) {
      for (let at = 0; at < bytes.length; at += messageCut) {
        while (!closed && socket.bufferedAmount > bufferedCeiling) await wait(10);
        if (closed || socket.readyState !== 1) return false;
        socket.send(bytes.subarray(at, Math.min(bytes.length, at + messageCut)));
      }
      return true;
    },

    // The empty message: this side's end of the bytes.
    endBytes() {
      if (closed || socket.readyState !== 1) return false;
      socket.send(new Uint8Array(0));
      return true;
    },

    close,

    get closed() {
      return closed;
    },
  });
}
