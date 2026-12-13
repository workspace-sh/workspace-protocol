// The relay client (`src/relay.ts`): meeting keys, and meeting a device
// through a relay with the same Noise handshake a direct connection runs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- no types
import hypercoreCrypto from 'hypercore-crypto';

import { meetingKey, meet, meetAt, MEETING_EPOCH_MS, type KeyPair } from '../src/relay.ts';
import { startTestRelay } from './helpers/test-relay.ts';

const kp = (): KeyPair => hypercoreCrypto.keyPair();

test('both devices compute the same meeting key; a third device cannot', () => {
  const a = kp();
  const b = kp();
  const c = kp();
  const now = Date.UTC(2026, 10, 17, 12, 30);
  assert.equal(meetingKey(a, b.publicKey, now), meetingKey(b, a.publicKey, now));
  assert.match(meetingKey(a, b.publicKey, now), /^[0-9a-f]{64}$/);
  // C knows both public keys, but not either secret key.
  assert.notEqual(meetingKey(c, a.publicKey, now), meetingKey(a, b.publicKey, now));
  assert.notEqual(meetingKey(c, b.publicKey, now), meetingKey(a, b.publicKey, now));
});

test('the key changes every hour and holds within one', () => {
  const a = kp();
  const b = kp();
  const start = Math.floor(Date.UTC(2026, 10, 17, 12) / MEETING_EPOCH_MS) * MEETING_EPOCH_MS;
  assert.equal(meetingKey(a, b.publicKey, start), meetingKey(a, b.publicKey, start + MEETING_EPOCH_MS - 1));
  assert.notEqual(meetingKey(a, b.publicKey, start), meetingKey(a, b.publicKey, start + MEETING_EPOCH_MS));
});

test('two devices meet through the relay, authenticated, and bytes cross both ways', async (t) => {
  const relay = await startTestRelay();
  t.after(() => relay.close());
  const a = kp();
  const b = kp();
  const [ca, cb] = await Promise.all([
    meet({ url: relay.url, keyPair: a, remotePublicKey: b.publicKey }),
    meet({ url: relay.url, keyPair: b, remotePublicKey: a.publicKey }),
  ]);
  assert.ok(ca && cb, 'both met');
  t.after(() => {
    ca.destroy();
    cb.destroy();
  });
  assert.equal(relay.paired(), 1);
  assert.equal(ca.relayed, true);
  assert.deepEqual(Buffer.from(ca.remotePublicKey), Buffer.from(b.publicKey));
  assert.deepEqual(Buffer.from(cb.remotePublicKey), Buffer.from(a.publicKey));
  const got = new Promise<Buffer>((r) => cb.once('data', (d: Buffer) => r(d)));
  ca.write(Buffer.from('hello through the relay'));
  assert.equal((await got).toString(), 'hello through the relay');
  const back = new Promise<Buffer>((r) => ca.once('data', (d: Buffer) => r(d)));
  const big = Buffer.alloc(200_000, 7);
  cb.write(big);
  let total = 0;
  const all = new Promise<void>((r) => {
    const on = (d: Buffer) => {
      total += d.length;
      if (total >= big.length) {
        ca.off('data', on);
        r();
      }
    };
    ca.on('data', on);
  });
  await back;
  await all;
  assert.ok(total >= big.length);
});

test('a device that expects someone else does not accept the one it met', async (t) => {
  const relay = await startTestRelay();
  t.after(() => relay.close());
  const a = kp();
  const b = kp();
  const c = kp();
  // A expects C; B expects A. Their keys differ, so they never even pair.
  const [ca, cb] = await Promise.all([
    meet({ url: relay.url, keyPair: a, remotePublicKey: c.publicKey, timeoutMs: 1500 }),
    meet({ url: relay.url, keyPair: b, remotePublicKey: a.publicKey, timeoutMs: 1500 }),
  ]);
  assert.equal(ca, null);
  assert.equal(cb, null);
  assert.equal(relay.paired(), 0);
});

test('nobody coming is a null, not a hang', async (t) => {
  const relay = await startTestRelay();
  t.after(() => relay.close());
  const started = Date.now();
  const conn = await meet({ url: relay.url, keyPair: kp(), remotePublicKey: kp().publicKey, timeoutMs: 800 });
  assert.equal(conn, null);
  assert.ok(Date.now() - started < 3000);
});

test('an unreachable relay is a null', async () => {
  const conn = await meet({ url: 'ws://127.0.0.1:1', keyPair: kp(), remotePublicKey: kp().publicKey, timeoutMs: 3000 });
  assert.equal(conn, null);
});

test('a met connection keeps a heartbeat, and ends soon after the relay stops answering', async (t) => {
  const relay = await startTestRelay();
  t.after(() => relay.close());
  const a = kp();
  const b = kp();
  const heartbeat = { intervalMs: 100, silenceMs: 400 };
  const [ca, cb] = await Promise.all([
    meet({ url: relay.url, keyPair: a, remotePublicKey: b.publicKey, heartbeat }),
    meet({ url: relay.url, keyPair: b, remotePublicKey: a.publicKey, heartbeat }),
  ]);
  assert.ok(ca && cb, 'both met');
  t.after(() => {
    ca.destroy();
    cb.destroy();
  });
  // Heartbeats are answered, so the connection stays and carries bytes.
  await new Promise((r) => setTimeout(r, 600));
  assert.ok(relay.pings() >= 4, `pings sent: ${relay.pings()}`);
  const got = new Promise<Buffer>((r) => cb.once('data', (d: Buffer) => r(d)));
  ca.write(Buffer.from('still here'));
  assert.equal((await got).toString(), 'still here');
  // A relay that has gone away answers nothing: each device lets go of it.
  const closed = (c: { once(e: string, f: () => void): void }) => new Promise<void>((r) => c.once('close', () => r()));
  const both = Promise.all([closed(ca), closed(cb)]);
  const started = Date.now();
  relay.stopAnswering();
  await Promise.race([both, new Promise((_, no) => setTimeout(() => no(new Error('still open')), 3000))]);
  assert.ok(Date.now() - started >= 300, 'not before the silence limit');
});

test('when one device leaves, the other connection ends too', async (t) => {
  const relay = await startTestRelay();
  t.after(() => relay.close());
  const a = kp();
  const b = kp();
  const [ca, cb] = await Promise.all([
    meet({ url: relay.url, keyPair: a, remotePublicKey: b.publicKey }),
    meet({ url: relay.url, keyPair: b, remotePublicKey: a.publicKey }),
  ]);
  assert.ok(ca && cb, 'both met');
  t.after(() => cb.destroy());
  const closed = new Promise<void>((r) => cb.once('close', () => r()));
  ca.destroy();
  await Promise.race([closed, new Promise((_, no) => setTimeout(() => no(new Error('still open')), 2000))]);
});

test('a device waiting under a shared key hears when it is paired, and drops one that stalls or sends too much', async (t) => {
  const relay = await startTestRelay();
  t.after(() => relay.close());
  const serve = (key: string, over: { handshakeMs?: number; maxBytes?: number }) => {
    let paired = false;
    const conn = meetAt({ url: relay.url, keyPair: kp(), key, role: 'serve', timeoutMs: 20_000, onPaired: () => (paired = true), ...over });
    return { conn, paired: () => paired };
  };

  // Paired, then silent: given up after handshakeMs, long before the wait would end.
  const stalled = serve('ab'.repeat(32), { handshakeMs: 300 });
  const silent = new WebSocket(`${relay.url}/v1/reach/${'ab'.repeat(32)}`);
  await new Promise((r) => (silent.onopen = r));
  const started = Date.now();
  assert.equal(await stalled.conn, null);
  assert.equal(stalled.paired(), true);
  assert.ok(Date.now() - started < 5_000);
  silent.close();

  const small = serve('cd'.repeat(32), { maxBytes: 4_096 });
  const visitor = await meetAt({ url: relay.url, keyPair: kp(), key: 'cd'.repeat(32), role: 'reach', timeoutMs: 5_000 });
  const conn = await small.conn;
  let got = 0;
  conn.on('data', (d: Uint8Array) => (got += d.length));
  conn.on('error', () => {});
  visitor.on('error', () => {});
  const gone = new Promise((r) => conn.once('close', r));
  visitor.write(new Uint8Array(1_000));
  visitor.write(new Uint8Array(8_000));
  await gone;
  assert.ok(got <= 1_000, 'nothing past the limit is handed on');
  visitor.destroy();
});
