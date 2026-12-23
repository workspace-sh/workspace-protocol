// On a phone's hotspot the swarm sleeps and the relay carries everything.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { linkSource, NodeRuntime, onPhoneHotspot, resumeRuntimes, suspendRuntimes } from '../src/runtime.node.ts';
import { publicKeyFromDid } from '../src/did.ts';
import type { BaseApply, BaseOptions } from '../src/types.ts';
import { startTestRelay } from './helpers/test-relay.ts';

const require = createRequire(import.meta.url);
const HOTSPOT = [{ host: '127.0.0.1' }, { host: '172.20.10.3' }];
const HOME = [{ host: '127.0.0.1' }, { host: '192.168.1.20' }];

/** A link the test moves the device between. */
function fakeLink(start: { host: string }[]) {
  const watchers = new Set<{ interfaces: { host: string }[]; tell: () => void }>();
  const real = linkSource.watch;
  linkSource.watch = () => {
    const w = { interfaces: start, tell: () => {}, on: (_: 'change', cb: () => void) => void (w.tell = cb), destroy: () => watchers.delete(w) };
    watchers.add(w);
    return w;
  };
  return {
    move: (to: { host: string }[]) => watchers.forEach((w) => ((w.interfaces = to), w.tell())),
    restore: () => void (linkSource.watch = real),
    get watching() {
      return watchers.size;
    },
  };
}

const options = (): BaseOptions => ({ encryptionKey: new Uint8Array(32).fill(9), apply: (async () => {}) as BaseApply });

async function until(f: () => boolean, ms: number, label: string) {
  const start = Date.now();
  while (!f()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const swarmOf = (r: NodeRuntime) => (r as any).swarm;

test('an iPhone hotspot is known by its addresses, and nothing near them is', () => {
  assert.equal(onPhoneHotspot(HOTSPOT), true);
  assert.equal(onPhoneHotspot([{ host: '172.20.10.1' }]), true, 'the iPhone itself');
  for (const host of ['172.20.10.16', '172.20.1.3', '192.168.1.20', '10.172.20.10', 'fe80::1']) assert.equal(onPhoneHotspot([{ host }]), false, host);
  assert.equal(onPhoneHotspot([]), false);
});

test('on a hotspot two devices meet at the relay at once, with the swarm asleep, and it wakes on leaving', async (t) => {
  const link = fakeLink(HOTSPOT);
  t.after(link.restore);
  const net = await require('hyperdht/testnet.js')(3);
  const relay = await startTestRelay();
  t.after(async () => {
    await relay.close();
    await net.destroy();
  });
  const peerOf: { a?: Uint8Array; b?: Uint8Array } = {};
  // The usual 20 s before a relay is tried: the test would time out if it were waited for.
  const relayFor = (other: 'a' | 'b') => ({ urls: [relay.url], peers: () => (peerOf[other] ? [peerOf[other]!] : []) });
  const ra = new NodeRuntime({ storage: ':memory:', bootstrap: net.bootstrap, relay: relayFor('b') });
  const rb = new NodeRuntime({ storage: ':memory:', bootstrap: net.bootstrap, relay: relayFor('a') });
  await Promise.all([ra.ready(), rb.ready()]);
  peerOf.a = publicKeyFromDid(ra.did());
  peerOf.b = publicKeyFromDid(rb.did());
  await until(() => swarmOf(ra).suspended && swarmOf(rb).suspended, 5_000, 'both swarms asleep');

  const a = await ra.createBase(options());
  await ra.joinTopic(a.key);
  await rb.joinTopic(a.key);
  await until(() => ra.peerCount() === 1 && rb.peerCount() === 1, 10_000, 'a relayed connection');
  assert.equal(relay.paired(), 1);
  assert.deepEqual(Object.values(ra.peerRoutes()), ['relay']);
  await assert.rejects(ra.getRecord('00'.repeat(32)), /hotspot/);

  // Left for another app and back: still asleep.
  await suspendRuntimes();
  await resumeRuntimes();
  assert.equal(swarmOf(ra).suspended, true);

  link.move(HOME);
  await until(() => !swarmOf(ra).suspended && !swarmOf(rb).suspended, 5_000, 'both swarms awake');
  await until(() => Object.values(ra.peerRoutes()).some((r) => r !== 'relay'), 60_000, 'a direct connection');

  await ra.close();
  await rb.close();
  assert.equal(link.watching, 0);
});

test('without a relay a hotspot changes nothing: the swarm is the only way to sync', async (t) => {
  const link = fakeLink(HOTSPOT);
  t.after(link.restore);
  const net = await require('hyperdht/testnet.js')(3);
  t.after(() => net.destroy());
  const r = new NodeRuntime({ storage: ':memory:', bootstrap: net.bootstrap });
  await r.ready();
  link.move(HOTSPOT);
  await new Promise((done) => setTimeout(done, 500));
  assert.equal(swarmOf(r).suspended, false);
  await r.close();
});
