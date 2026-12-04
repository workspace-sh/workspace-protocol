// Two runtimes that cannot reach each other directly sync through a relay.
//
// Each is on its own DHT testnet, so the swarm can never connect them: the
// only way their base can replicate is the relay. The relayed connection is
// handed to the same path as a swarm connection, so what replicates over it
// is everything that would replicate directly.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { NodeRuntime, retryDirectTo } from '../src/runtime.node.ts';
import { publicKeyFromDid } from '../src/did.ts';
import type { BaseApply, BaseOptions, MultiLog, RelayOptions } from '../src/types.ts';
import { startTestRelay } from './helpers/test-relay.ts';

const require = createRequire(import.meta.url);
const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
const dec = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b));
const KEY = new Uint8Array(32).fill(9);

function options(): BaseOptions {
  let admin: string | null = null;
  const apply: BaseApply = async (nodes, { data: view }, host) => {
    for (const node of nodes) {
      if (node.value === null) continue;
      admin ??= node.from;
      const v = dec(node.value);
      if (v.t === 'add') {
        if (node.from === admin) await host.addWriter(v.key, { indexer: false });
        continue;
      }
      await view.append(enc({ ...v, from: node.from }));
    }
  };
  return { encryptionKey: KEY, apply };
}

async function until(f: () => boolean | Promise<boolean>, bases: MultiLog[], ms: number, label: string) {
  const start = Date.now();
  while (!(await f())) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${label}`);
    for (const b of bases) await b.update();
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('two runtimes on separate DHTs sync a base through the relay, and say so', async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const [netA, netB] = await Promise.all([createTestnet(3), createTestnet(3)]);
  const relay = await startTestRelay();
  t.after(async () => {
    await relay.close();
    await netA.destroy();
    await netB.destroy();
  });

  const peerOf: { a?: Uint8Array; b?: Uint8Array } = {};
  const relayFor = (other: 'a' | 'b'): RelayOptions => ({
    urls: [relay.url],
    peers: () => (peerOf[other] ? [peerOf[other]!] : []),
    graceMs: 300,
  });
  const ra = new NodeRuntime({ storage: ':memory:', bootstrap: netA.bootstrap, relay: relayFor('b') });
  const rb = new NodeRuntime({ storage: ':memory:', bootstrap: netB.bootstrap, relay: relayFor('a') });
  await Promise.all([ra.ready(), rb.ready()]);
  t.after(async () => {
    await ra.close();
    await rb.close();
  });
  peerOf.a = publicKeyFromDid(ra.did());
  peerOf.b = publicKeyFromDid(rb.did());

  const a = await ra.createBase(options());
  const b = await rb.openBase(a.key, options());
  await ra.joinTopic(a.key);
  await rb.joinTopic(a.key);

  await until(() => ra.peerCount() === 1 && rb.peerCount() === 1, [], 30_000, 'a relayed connection');
  assert.equal(relay.paired(), 1);
  const hex = (k: Uint8Array) => Buffer.from(k).toString('hex');
  assert.deepEqual(ra.peerRoutes(), { [hex(peerOf.b)]: 'relay' });
  assert.deepEqual(rb.peerRoutes(), { [hex(peerOf.a)]: 'relay' });
  // And through which relay.
  assert.deepEqual(ra.peerRelays(), { [hex(peerOf.b)]: relay.url });
  assert.deepEqual(rb.peerRelays(), { [hex(peerOf.a)]: relay.url });

  await a.append(enc({ t: 'add', key: b.localWriterKey }));
  await until(() => b.writable, [a, b], 20_000, 'b writable over the relay');
  await b.append(enc({ t: 'put', path: 'via-relay.md' }));
  await until(() => a.length === 1, [a, b], 20_000, 'b’s block at a');
  assert.equal(dec(await a.get(0)).path, 'via-relay.md');
});

test('without a relay, the same two runtimes never connect', async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const [netA, netB] = await Promise.all([createTestnet(3), createTestnet(3)]);
  t.after(async () => {
    await netA.destroy();
    await netB.destroy();
  });
  const ra = new NodeRuntime({ storage: ':memory:', bootstrap: netA.bootstrap });
  const rb = new NodeRuntime({ storage: ':memory:', bootstrap: netB.bootstrap });
  await Promise.all([ra.ready(), rb.ready()]);
  t.after(async () => {
    await ra.close();
    await rb.close();
  });
  const a = await ra.createBase(options());
  await ra.joinTopic(a.key);
  await rb.joinTopic(a.key);
  await new Promise((r) => setTimeout(r, 4000));
  assert.equal(ra.peerCount(), 0);
  assert.equal(rb.peerCount(), 0);
});

test('a runtime set to direct only drops its relayed connection, refuses new ones, and meets again when allowed', async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const [netA, netB] = await Promise.all([createTestnet(3), createTestnet(3)]);
  const relay = await startTestRelay();
  t.after(async () => {
    await relay.close();
    await netA.destroy();
    await netB.destroy();
  });
  const peerOf: { a?: Uint8Array; b?: Uint8Array } = {};
  const relayFor = (other: 'a' | 'b'): RelayOptions => ({
    urls: [relay.url],
    peers: () => (peerOf[other] ? [peerOf[other]!] : []),
    graceMs: 300,
  });
  const ra = new NodeRuntime({ storage: ':memory:', bootstrap: netA.bootstrap, relay: relayFor('b') });
  const rb = new NodeRuntime({ storage: ':memory:', bootstrap: netB.bootstrap, relay: relayFor('a') });
  await Promise.all([ra.ready(), rb.ready()]);
  t.after(async () => {
    await ra.close();
    await rb.close();
  });
  peerOf.a = publicKeyFromDid(ra.did());
  peerOf.b = publicKeyFromDid(rb.did());
  const topic = "04".repeat(32);
  await ra.joinTopic(topic);
  await rb.joinTopic(topic);

  await until(() => ra.peerCount() === 1 && rb.peerCount() === 1, [], 30_000, 'a relayed connection');
  rb.setRelayAllowed(false);
  await until(() => ra.peerCount() === 0 && rb.peerCount() === 0, [], 10_000, 'the relayed connection dropped');
  // A keeps trying; B neither tries nor accepts.
  const pairedBefore = relay.paired();
  await new Promise((r) => setTimeout(r, 8000));
  assert.equal(rb.peerCount(), 0);
  assert.equal(relay.paired(), pairedBefore);

  rb.setRelayAllowed(true);
  await until(() => ra.peerCount() === 1 && rb.peerCount() === 1, [], 30_000, 'met again once allowed');
});

test("a workspace that names its own relays meets only through them, never the device's", async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const [netA, netB] = await Promise.all([createTestnet(3), createTestnet(3)]);
  const publicRelay = await startTestRelay();
  const orgRelay = await startTestRelay();
  t.after(async () => {
    await publicRelay.close();
    await orgRelay.close();
    await netA.destroy();
    await netB.destroy();
  });
  const peerOf: { a?: Uint8Array; b?: Uint8Array } = {};
  const relayFor = (other: 'a' | 'b'): RelayOptions => ({
    urls: [publicRelay.url],
    peers: () => (peerOf[other] ? [peerOf[other]!] : []),
    graceMs: 300,
  });
  const ra = new NodeRuntime({ storage: ':memory:', bootstrap: netA.bootstrap, relay: relayFor('b') });
  const rb = new NodeRuntime({ storage: ':memory:', bootstrap: netB.bootstrap, relay: relayFor('a') });
  await Promise.all([ra.ready(), rb.ready()]);
  t.after(async () => {
    await ra.close();
    await rb.close();
  });
  ra.setRelayUrls([orgRelay.url]);
  rb.setRelayUrls([orgRelay.url]);
  peerOf.a = publicKeyFromDid(ra.did());
  peerOf.b = publicKeyFromDid(rb.did());
  const topic = '05'.repeat(32);
  await ra.joinTopic(topic);
  await rb.joinTopic(topic);

  await until(() => ra.peerCount() === 1 && rb.peerCount() === 1, [], 30_000, 'a connection through the org relay');
  assert.equal(orgRelay.paired(), 1);
  assert.equal(publicRelay.paired(), 0);
});

/** Two runtimes that expect each other through `url`; pass one testnet twice to share a DHT. */
async function pair(
  t: { after(fn: () => Promise<void>): void },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  netA: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  netB: any,
  url: string,
  graceMs: number,
) {
  // Told through setRelayPeers, as a workspace tells its runtime.
  const relay: RelayOptions = { urls: [url], graceMs };
  const ra = new NodeRuntime({ storage: ':memory:', bootstrap: netA.bootstrap, relay });
  const rb = new NodeRuntime({ storage: ':memory:', bootstrap: netB.bootstrap, relay: { ...relay } });
  await Promise.all([ra.ready(), rb.ready()]);
  t.after(async () => {
    await ra.close();
    await rb.close();
  });
  ra.setRelayPeers([publicKeyFromDid(rb.did())]);
  rb.setRelayPeers([publicKeyFromDid(ra.did())]);
  return { ra, rb };
}

test('the relay is tried when the grace ends, not on a later round', async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const [netA, netB] = await Promise.all([createTestnet(3), createTestnet(3)]);
  const relay = await startTestRelay();
  t.after(async () => {
    await relay.close();
    await netA.destroy();
    await netB.destroy();
  });
  const start = Date.now();
  const { ra, rb } = await pair(t, netA, netB, relay.url, 1_500);
  const topic = 'c'.repeat(64);
  await ra.joinTopic(topic);
  await rb.joinTopic(topic);
  await until(() => ra.peerCount() === 1 && rb.peerCount() === 1, [], 15_000, 'a relayed connection');
  const took = Date.now() - start;
  assert.ok(took >= 1_400, `the grace was honoured (${took} ms)`);
  assert.ok(took < 4_000, `met within a moment of the grace ending (${took} ms)`);
});

test('a failed direct attempt ends the grace early, for the device that saw it fail', async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const net = await createTestnet(4);
  const relay = await startTestRelay();
  t.after(async () => {
    await relay.close();
    await net.destroy();
  });
  // Long enough that only the failed attempt can explain going to the relay.
  const { ra, rb } = await pair(t, net, net, relay.url, 60_000);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (ra as any).swarm._firewall = () => true;
  const topic = 'd'.repeat(64);
  await ra.joinTopic(topic);
  await rb.joinTopic(topic);
  await until(() => relay.attempts() >= 1, [], 15_000, 'the relay attempt after a failed direct one');
  // `ra` refused rather than failed, so it is still inside its grace.
  assert.equal(relay.attempts(), 1);
  assert.equal(relay.paired(), 0);
});

test('a direct connection never touches the relay', async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const net = await createTestnet(4);
  const relay = await startTestRelay();
  t.after(async () => {
    await relay.close();
    await net.destroy();
  });
  const { ra, rb } = await pair(t, net, net, relay.url, 1_000);
  const topic = 'e'.repeat(64);
  await ra.joinTopic(topic);
  await rb.joinTopic(topic);
  await until(() => ra.peerCount() === 1 && rb.peerCount() === 1, [], 15_000, 'a direct connection');
  await new Promise((r) => setTimeout(r, 2_000));
  assert.equal(relay.attempts(), 0);
});

test('a relayed device can be tried again without the swarm\'s long backoff', async () => {
  const Hyperswarm = require('hyperswarm');
  const createTestnet = require('hyperdht/testnet');
  const testnet = await createTestnet(3);
  const swarm = new Hyperswarm({ bootstrap: testnet.bootstrap });
  try {
    const key = new Uint8Array(32).fill(7);
    const hex = Buffer.from(key).toString('hex');
    swarm.joinPeer(key);
    const info = swarm.peers.get(hex);
    info.attempts = 5;
    retryDirectTo(swarm, key, hex);
    assert.equal(info.attempts <= 1, true);
    assert.equal(swarm.explicitPeers.has(info), true);
  } finally {
    await swarm.destroy();
    await testnet.destroy();
  }
});
