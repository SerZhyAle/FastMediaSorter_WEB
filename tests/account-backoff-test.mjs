import assert from 'node:assert/strict';
import { createAccountSession } from '../web/app/account-session.js';
import { accountMessage } from '../web/app/account-messages.js';
import { createAccountStream, StreamEnded } from '../web/data/account-stream.js';
import { decodeFrame, encodeFrame, envelope } from '../web/data/exchange-frame.js';

function fakeSocketFactory() {
  const sockets = [];
  class FakeSocket {
    constructor(url, protocol) {
      this.url = url;
      this.protocol = protocol;
      this.readyState = 0;
      this.binaryType = 'arraybuffer';
      this.sent = [];
      this.listeners = new Map();
      sockets.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    emit(type, event = {}) {
      for (const fn of this.listeners.get(type) ?? []) fn(event);
    }
    send(data) {
      this.sent.push(decodeFrame(data, 65536));
    }
    close(code = 1000) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.emit('close', { code });
    }
    serverOpen() {
      this.readyState = 1;
      this.emit('open', {});
    }
    serverSend(msg) {
      this.emit('message', { data: encodeFrame(msg, 65536) });
    }
  }
  return { FakeSocket, sockets };
}

async function runTests() {
  // 1. Canonical session-replaced state row in EN/RU/UK.
  assert.equal(
    accountMessage('session-replaced', 'en').what,
    'This device is connected from another copy of the program. Close the other copy to restore the connection here.',
  );
  assert.equal(
    accountMessage('session-replaced', 'ru').what,
    'Это устройство подключено из другой копии программы. Закройте другую копию, чтобы восстановить связь здесь.',
  );
  assert.equal(
    accountMessage('session-replaced', 'uk').what,
    'Цей пристрій підключено з іншої копії програми. Закройте іншу копію, щоб відновити зв\'язок тут.',
  );

  // 2. Wire: session-replaced does not collide with in-flight request and ends stream with 'session-replaced'.
  {
    const { FakeSocket, sockets } = fakeSocketFactory();
    let endReason = null;
    const stream = createAccountStream({
      url: 'wss://example.test/v2/ws',
      Socket: FakeSocket,
      onEnd: (reason) => { endReason = reason; },
      startTimer: () => 1,
      stopTimer: () => {},
    });
    const openPromise = stream.open(envelope('hello', { deviceId: 'd1', deviceToken: 't1', productVersion: '1', keepaliveSeconds: 120 }));
    const sock = sockets[0];
    sock.serverOpen();
    sock.serverSend(envelope('welcome', { account: 'u', accountKind: 'member', keepaliveSeconds: 120 }));
    const outcome = await openPromise;
    assert.equal(outcome.kind, 'welcome');

    const reqPromise = stream.request(envelope('list'), 'devices');
    sock.serverSend(envelope('session-replaced'));
    sock.close(1000);
    await assert.rejects(reqPromise, (err) => err instanceof StreamEnded && err.reason === 'session-replaced');
    assert.equal(endReason, 'session-replaced');
  }

  // 3. Session: session-replaced switches to slow back-off (60s -> 120s -> 300s -> 300s) and sets state row.
  {
    const { FakeSocket, sockets } = fakeSocketFactory();
    const scheduled = [];
    let clock = 1000;
    const session = createAccountSession({
      host: 'example.test',
      url: 'wss://example.test/v2/ws',
      Socket: FakeSocket,
      productVersion: '1.0',
      store: {
        loadEntry: () => ({ host: 'example.test', login: 'u', deviceId: 'd1', deviceName: 'web', accountKind: 'member' }),
        saveEntry: async () => {},
        loadToken: async () => 'tok',
        forgetEntry: () => {},
        keepStorage: async () => true,
      },
      keys: {
        load: async () => ({ privateKey: {}, publicKey: {} }),
        forget: async () => {},
      },
      timers: { start: () => 1, stop: () => {} },
      now: () => clock,
      random: () => 0.5,
      scheduleOnce: (fn, ms) => {
        const entry = { fn, ms };
        scheduled.push(entry);
        return entry;
      },
      cancelOnce: () => {},
    });

    const startPromise = session.start();
    await new Promise((r) => setTimeout(r, 0));
    const s0 = sockets[0];
    s0.serverOpen();
    s0.serverSend(envelope('welcome', { account: 'u', accountKind: 'member', keepaliveSeconds: 120 }));
    await startPromise;
    assert.equal(session.state.phase, 'online');

    s0.serverSend(envelope('session-replaced'));
    s0.close(1000);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(session.state.phase, 'offline');
    assert.deepEqual(session.state.message, { kind: 'row', id: 'session-replaced' });
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].ms, 60000);

    // Fire reconnect #1 -> drops immediately -> 120000 ms
    scheduled[0].fn();
    await new Promise((r) => setTimeout(r, 0));
    const s1 = sockets[1];
    s1.serverOpen();
    s1.serverSend(envelope('welcome', { account: 'u', accountKind: 'member', keepaliveSeconds: 120 }));
    await new Promise((r) => setTimeout(r, 0));
    s1.close(1000);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(scheduled[1].ms, 120000);

    // Fire reconnect #2 -> drops immediately -> 300000 ms
    scheduled[1].fn();
    await new Promise((r) => setTimeout(r, 0));
    const s2 = sockets[2];
    s2.serverOpen();
    s2.serverSend(envelope('welcome', { account: 'u', accountKind: 'member', keepaliveSeconds: 120 }));
    await new Promise((r) => setTimeout(r, 0));
    s2.close(1000);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(scheduled[2].ms, 300000);

    // Fire reconnect #3 -> stays alive past 30s stability window -> resets to normal 1000 ms
    scheduled[2].fn();
    await new Promise((r) => setTimeout(r, 0));
    const s3 = sockets[3];
    s3.serverOpen();
    s3.serverSend(envelope('welcome', { account: 'u', accountKind: 'member', keepaliveSeconds: 120 }));
    await new Promise((r) => setTimeout(r, 0));
    clock += 31000;
    s3.close(1000);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(scheduled[3].ms, 1000);
  }

  // 4. Rapid-drop stability window: 5 consecutive short drops escalate to slow schedule (60000 ms).
  {
    const { FakeSocket, sockets } = fakeSocketFactory();
    const scheduled = [];
    let clock = 5000;
    const session = createAccountSession({
      host: 'example.test',
      url: 'wss://example.test/v2/ws',
      Socket: FakeSocket,
      productVersion: '1.0',
      store: {
        loadEntry: () => ({ host: 'example.test', login: 'u', deviceId: 'd1', deviceName: 'web', accountKind: 'member' }),
        saveEntry: async () => {},
        loadToken: async () => 'tok',
        forgetEntry: () => {},
        keepStorage: async () => true,
      },
      keys: {
        load: async () => ({ privateKey: {}, publicKey: {} }),
        forget: async () => {},
      },
      timers: { start: () => 1, stop: () => {} },
      now: () => clock,
      random: () => 0.5,
      scheduleOnce: (fn, ms) => {
        const entry = { fn, ms };
        scheduled.push(entry);
        return entry;
      },
      cancelOnce: () => {},
    });

    const startPromise = session.start();
    await new Promise((r) => setTimeout(r, 0));
    sockets[0].serverOpen();
    sockets[0].serverSend(envelope('welcome', { account: 'u', accountKind: 'member', keepaliveSeconds: 15 }));
    await startPromise;

    const expected = [1000, 2000, 4000, 8000, 60000];
    for (let i = 0; i < 5; i++) {
      clock += 5000; // < 15s keepaliveSeconds stability window
      sockets[i].close(1000);
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(scheduled[i].ms, expected[i], `drop ${i + 1} delay`);
      if (i < 4) {
        scheduled[i].fn();
        await new Promise((r) => setTimeout(r, 0));
        sockets[i + 1].serverOpen();
        sockets[i + 1].serverSend(envelope('welcome', { account: 'u', accountKind: 'member', keepaliveSeconds: 15 }));
        await new Promise((r) => setTimeout(r, 0));
      }
    }
  }

  console.log('ACCOUNT-BACKOFF-TEST: PASS (4/4)');
}

runTests().catch((error) => {
  console.error(error);
  process.exit(1);
});
