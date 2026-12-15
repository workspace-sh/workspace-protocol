// The test suite every adapter passes. Each adapter's test file starts a
// relay with TEST_LIMITS and calls relaySuite with its base URL.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { CLOSE, PAIRED, PING, PONG, type Limits } from '../src/core.ts';

export const TEST_LIMITS: Limits = {
  waitMs: 800,
  serveWaitMs: 2_500,
  maxFrameBytes: 64 * 1024,
  maxMeetingBytes: 256 * 1024,
  maxMeetingMs: 60_000,
  silenceMs: 1_500,
  maxWaiting: 16,
};

interface Client {
  ws: WebSocket;
  opened: Promise<boolean>;
  paired: Promise<void>;
  closed: Promise<{ code: number; reason: string }>;
  next(): Promise<Uint8Array>;
  /** Sends a heartbeat and resolves on the relay's answer. */
  ping(): Promise<void>;
  /** Text frames other than `paired` and `pong`. */
  texts: string[];
}

function connect(url: string): Client {
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  const inbox: Uint8Array[] = [];
  const waiting: ((b: Uint8Array) => void)[] = [];
  let onPaired!: () => void;
  const paired = new Promise<void>((r) => (onPaired = r));
  const pongs: (() => void)[] = [];
  const texts: string[] = [];
  ws.addEventListener('message', (e) => {
    if (typeof e.data === 'string') {
      if (e.data === PAIRED) onPaired();
      else if (e.data === PONG) pongs.shift()?.();
      else texts.push(e.data);
      return;
    }
    const bytes = new Uint8Array(e.data as ArrayBuffer);
    const w = waiting.shift();
    if (w) w(bytes);
    else inbox.push(bytes);
  });
  return {
    ws,
    opened: new Promise((r) => {
      ws.addEventListener('open', () => r(true));
      ws.addEventListener('close', () => r(false));
      // A refused upgrade: Node 22's WebSocket reports the error and never
      // closes (a browser does both), so the error alone says it didn't open.
      ws.addEventListener('error', () => r(false));
    }),
    paired,
    closed: new Promise((r) => ws.addEventListener('close', (e) => r({ code: e.code, reason: e.reason }))),
    next: () => {
      const b = inbox.shift();
      return b ? Promise.resolve(b) : new Promise((r) => waiting.push(r));
    },
    ping: () =>
      new Promise<void>((r) => {
        pongs.push(r);
        ws.send(PING);
      }),
    texts,
  };
}

// Local workerd delivers a server's close frame at once but holds the TCP
// teardown for about ten seconds, and a WebSocket's close event waits for
// the teardown. Close waits allow for that.
const CLOSE_WAIT_MS = 15_000;

const newKey = () => randomBytes(32).toString('hex');

function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, no) => setTimeout(() => no(new Error(`timed out: ${what}`)), ms))]);
}

async function pair(base: string, key = newKey()): Promise<[Client, Client]> {
  const a = connect(`${base}/v1/pair/${key}`);
  assert.equal(await within(a.opened, 5000, 'first open'), true);
  const b = connect(`${base}/v1/pair/${key}`);
  assert.equal(await within(b.opened, 5000, 'second open'), true);
  await within(Promise.all([a.paired, b.paired]), 5000, 'paired');
  return [a, b];
}

export function relaySuite(name: string, start: () => Promise<{ url: string; close(): Promise<void> }>): void {
  describe(`relay: ${name}`, () => {
    let base = '';
    let stop: () => Promise<void> = async () => {};
    before(async () => {
      const r = await start();
      base = r.url;
      stop = () => r.close();
    });
    after(() => stop());

    it('pairs two devices and passes bytes both ways unchanged', async () => {
      const [a, b] = await pair(base);
      const one = randomBytes(1000);
      const two = randomBytes(5000);
      a.ws.send(one);
      b.ws.send(two);
      assert.deepEqual(Buffer.from(await within(b.next(), 3000, 'b receives')), one);
      assert.deepEqual(Buffer.from(await within(a.next(), 3000, 'a receives')), two);
      a.ws.close();
      await b.closed;
    });

    it('keeps frames in order', async () => {
      const [a, b] = await pair(base);
      for (let i = 0; i < 50; i++) a.ws.send(new Uint8Array([i]));
      for (let i = 0; i < 50; i++) assert.equal((await within(b.next(), 3000, `frame ${i}`))[0], i);
      a.ws.close();
      await b.closed;
    });

    it('refuses a third connection to a full meeting', async () => {
      const key = newKey();
      const [a, b] = await pair(base, key);
      const c = connect(`${base}/v1/pair/${key}`);
      const { code } = await within(c.closed, CLOSE_WAIT_MS, 'third refused');
      assert.equal(code, CLOSE.FULL);
      a.ws.close();
      await b.closed;
    });

    it('several devices serve one key: each that reaches it meets one of them, and they never meet each other', async () => {
      const key = newKey();
      const s1 = connect(`${base}/v1/serve/${key}`);
      assert.equal(await within(s1.opened, 5000, 's1 open'), true);
      const s2 = connect(`${base}/v1/serve/${key}`);
      assert.equal(await within(s2.opened, 5000, 's2 open'), true);
      // Two serving, nobody reaching: neither is paired.
      const early = await Promise.race([
        Promise.race([s1.paired, s2.paired]).then(() => 'paired'),
        new Promise((r) => setTimeout(() => r('waiting'), 300)),
      ]);
      assert.equal(early, 'waiting');

      // The first to reach the key meets the one that has served longest, the next the other.
      const r1 = connect(`${base}/v1/reach/${key}`);
      await within(Promise.all([r1.paired, s1.paired]), 5000, 'r1 meets s1');
      const r2 = connect(`${base}/v1/reach/${key}`);
      await within(Promise.all([r2.paired, s2.paired]), 5000, 'r2 meets s2');

      // Each pair is its own meeting.
      r1.ws.send(new Uint8Array([1]));
      r2.ws.send(new Uint8Array([2]));
      assert.deepEqual([...(await within(s1.next(), 3000, 's1 receives'))], [1]);
      assert.deepEqual([...(await within(s2.next(), 3000, 's2 receives'))], [2]);
      s2.ws.send(new Uint8Array([3]));
      assert.deepEqual([...(await within(r2.next(), 3000, 'r2 receives'))], [3]);

      // One meeting ending leaves the other going.
      r1.ws.close();
      assert.equal((await within(s1.closed, CLOSE_WAIT_MS, 's1 told')).code, CLOSE.PEER_LEFT);
      r2.ws.send(new Uint8Array([4]));
      assert.deepEqual([...(await within(s2.next(), 3000, 's2 still receives'))], [4]);
      r2.ws.close();
      await within(s2.closed, CLOSE_WAIT_MS, 's2 told');
    });

    it('one that reaches a key before anyone serves it waits, and meets the first to serve', async () => {
      const key = newKey();
      const r = connect(`${base}/v1/reach/${key}`);
      assert.equal(await within(r.opened, 5000, 'reach open'), true);
      const s = connect(`${base}/v1/serve/${key}`);
      await within(Promise.all([r.paired, s.paired]), 5000, 'met');
      s.ws.send(new Uint8Array([9]));
      assert.deepEqual([...(await within(r.next(), 3000, 'r receives'))], [9]);
      r.ws.close();
      await within(s.closed, CLOSE_WAIT_MS, 's told');
    });

    it('serving a key and pairing under it are apart: they never meet', async () => {
      const key = newKey();
      const s1 = connect(`${base}/v1/serve/${key}`);
      assert.equal(await within(s1.opened, 5000, 'serve open'), true);
      const p1 = connect(`${base}/v1/pair/${key}`);
      assert.equal(await within(p1.opened, 5000, 'pair open'), true);
      const p2 = connect(`${base}/v1/pair/${key}`);
      await within(Promise.all([p1.paired, p2.paired]), 5000, 'the pair meets itself');
      const early = await Promise.race([s1.paired.then(() => 'paired'), new Promise((r) => setTimeout(() => r('waiting'), 300))]);
      assert.equal(early, 'waiting');
      p1.ws.close();
      s1.ws.close();
      await within(Promise.all([p2.closed, s1.closed]), CLOSE_WAIT_MS, 'closed');
    });

    it('a device serving a key is let go at the wait limit, like any other', async () => {
      const s = connect(`${base}/v1/serve/${newKey()}`);
      await s.opened;
      assert.equal((await within(s.closed, TEST_LIMITS.waitMs + CLOSE_WAIT_MS, 'wait limit')).code, CLOSE.NO_PEER);
    });

    it('a device serving a key waits longer while it keeps its heartbeat, then is let go', async () => {
      const key = newKey();
      const server = connect(`${base}/v1/serve/${key}`);
      await server.opened;
      const started = Date.now();
      await server.ping();
      const beat = setInterval(() => server.ws.readyState === 1 && void server.ping(), 400);
      try {
        const reason = await Promise.race([
          server.closed.then((c) => c.code),
          new Promise((r) => setTimeout(() => r('still waiting'), TEST_LIMITS.waitMs * 2)),
        ]);
        assert.equal(reason, 'still waiting');
        assert.equal((await server.closed).code, CLOSE.NO_PEER);
        assert.ok(Date.now() - started >= TEST_LIMITS.serveWaitMs - 100);
      } finally {
        clearInterval(beat);
      }
    });

    it('refuses a path without a valid meeting key', async () => {
      for (const path of ['/v1/pair/short', `/v1/pair/${newKey().toUpperCase()}`, `/v2/pair/${newKey()}`]) {
        const c = connect(`${base}${path}`);
        assert.equal(await within(c.opened, CLOSE_WAIT_MS, path), false, path);
        // Left connecting by Node's WebSocket after a refused upgrade, it would keep the process open.
        c.ws.close();
      }
    });

    it('closes the other device when one leaves, and frees the key', async () => {
      const key = newKey();
      const [a, b] = await pair(base, key);
      a.ws.close(1000);
      const { code } = await within(b.closed, CLOSE_WAIT_MS, 'peer closed');
      assert.equal(code, CLOSE.PEER_LEFT);
      const [c, d] = await pair(base, key);
      c.ws.close();
      await d.closed;
    });

    it('closes a device that sends before it is paired', async () => {
      const a = connect(`${base}/v1/pair/${newKey()}`);
      await a.opened;
      a.ws.send(new Uint8Array([1]));
      assert.equal((await within(a.closed, CLOSE_WAIT_MS, 'closed')).code, CLOSE.PROTOCOL);
    });

    it('closes a device that sends a text frame', async () => {
      const [a, b] = await pair(base);
      a.ws.send('hello');
      assert.equal((await within(a.closed, CLOSE_WAIT_MS, 'sender closed')).code, CLOSE.PROTOCOL);
      assert.equal((await within(b.closed, CLOSE_WAIT_MS, 'peer closed')).code, CLOSE.PEER_LEFT);
    });

    it('closes a device whose peer never arrives', async () => {
      const a = connect(`${base}/v1/pair/${newKey()}`);
      await a.opened;
      const { code } = await within(a.closed, TEST_LIMITS.waitMs + CLOSE_WAIT_MS, 'wait limit');
      assert.equal(code, CLOSE.NO_PEER);
    });

    it('answers a heartbeat before and after pairing, and passes none on', async () => {
      const key = newKey();
      const a = connect(`${base}/v1/pair/${key}`);
      await within(a.opened, 5000, 'open');
      await within(a.ping(), 3000, 'pong before pairing');
      const b = connect(`${base}/v1/pair/${key}`);
      await within(Promise.all([a.paired, b.paired]), 5000, 'paired');
      await within(a.ping(), 3000, 'pong after pairing');
      a.ws.send(new Uint8Array([7]));
      assert.deepEqual([...(await within(b.next(), 3000, 'b receives'))], [7]);
      assert.deepEqual(b.texts, []);
      a.ws.close();
      await b.closed;
    });

    it('lets a device go once its heartbeat stops, and closes its peer', async () => {
      const [a, b] = await pair(base);
      await a.ping();
      // b keeps its heartbeat; a, like a phone that lost its network, stops.
      const beat = setInterval(() => void b.ping().catch(() => {}), 300);
      try {
        const started = Date.now();
        const gone = await within(a.closed, TEST_LIMITS.silenceMs + CLOSE_WAIT_MS, 'silent side closed');
        assert.equal(gone.code, CLOSE.SILENT);
        assert.ok(Date.now() - started >= TEST_LIMITS.silenceMs - 200, 'not before the silence limit');
        assert.equal((await within(b.closed, CLOSE_WAIT_MS, 'peer closed')).code, CLOSE.PEER_LEFT);
      } finally {
        clearInterval(beat);
      }
    });

    it('keeps a device that keeps its heartbeat, and one that never sends one', async () => {
      const [a, b] = await pair(base);
      const beat = setInterval(() => void a.ping().catch(() => {}), 300);
      try {
        await new Promise((r) => setTimeout(r, TEST_LIMITS.silenceMs * 2));
        a.ws.send(new Uint8Array([1]));
        b.ws.send(new Uint8Array([2]));
        assert.deepEqual([...(await within(b.next(), 3000, 'b receives'))], [1]);
        assert.deepEqual([...(await within(a.next(), 3000, 'a receives'))], [2]);
      } finally {
        clearInterval(beat);
      }
      a.ws.close();
      await b.closed;
    });

    it('closes on a frame over the limit', async () => {
      const [a, b] = await pair(base);
      a.ws.send(new Uint8Array(TEST_LIMITS.maxFrameBytes + 1));
      assert.equal((await within(a.closed, CLOSE_WAIT_MS, 'sender closed')).code, CLOSE.LIMIT);
      await b.closed;
    });

    it('counts empty frames against the meeting limit', async () => {
      const [a, b] = await pair(base);
      // At 64 bytes each, 256 KiB allows 4096 empty frames.
      for (let i = 0; i < 5000; i++) a.ws.send(new Uint8Array(0));
      assert.equal((await within(a.closed, CLOSE_WAIT_MS, 'sender closed')).code, CLOSE.LIMIT);
      await b.closed;
    });

    it("closes when the meeting's bytes go over the limit", async () => {
      const [a, b] = await pair(base);
      const chunk = new Uint8Array(TEST_LIMITS.maxFrameBytes);
      const fits = Math.floor(TEST_LIMITS.maxMeetingBytes / chunk.byteLength);
      for (let i = 0; i < fits; i++) {
        a.ws.send(chunk);
        await within(b.next(), 3000, `chunk ${i}`);
      }
      a.ws.send(new Uint8Array([1]));
      assert.equal((await within(a.closed, CLOSE_WAIT_MS, 'sender closed')).code, CLOSE.LIMIT);
      await b.closed;
    });
  });
}
