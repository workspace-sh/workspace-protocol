// A direct connection that opens and carries nothing costs the devices
// neither the relay they have nor their next turn at it.
//
// Such a connection is real on one side only: the handshake finished there,
// and no byte came after it. Here it is made by hand, as an encrypted stream
// over a cable that is cut once it has opened, and handed to the runtime as
// the swarm hands over its own.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- no types
import NoiseSecretStream from '@hyperswarm/secret-stream';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- no types
import { Duplex } from 'streamx';

import { NodeRuntime } from '../src/runtime.node.ts';
import { publicKeyFromDid } from '../src/did.ts';
import type { BaseApply, BaseOptions, MultiLog } from '../src/types.ts';
import { startTestRelay } from './helpers/test-relay.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
const require = createRequire(import.meta.url);
const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
const dec = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b));

class End extends (Duplex as any) {
  far!: End;
  readonly cable: { cut: boolean };
  constructor(cable: { cut: boolean }) {
    super();
    this.cable = cable;
  }
  _write(data: Uint8Array, cb: (err: Error | null) => void) {
    if (!this.cable.cut) this.far.push(data);
    cb(null);
  }
  _destroy(cb: (err: Error | null) => void) {
    if (!this.cable.cut) this.far.destroy();
    cb(null);
  }
}

/** A direct connection between two runtimes, open at both ends; with `cut`, nothing crosses it once it is. */
async function direct(ra: NodeRuntime, rb: NodeRuntime, cut: boolean): Promise<{ a: any; b: any }> {
  const cable = { cut: false };
  const [ea, eb] = [new End(cable), new End(cable)];
  ea.far = eb;
  eb.far = ea;
  const a = new NoiseSecretStream(true, ea, { keyPair: (ra as any).swarm.keyPair }) as any;
  const b = new NoiseSecretStream(false, eb, { keyPair: (rb as any).swarm.keyPair }) as any;
  for (const s of [a, b]) s.on('error', () => {});
  await Promise.all([a.opened, b.opened]);
  // The last of the handshake is still crossing.
  await new Promise((r) => setTimeout(r, 50));
  cable.cut = cut;
  return { a, b };
}

const offer = (r: NodeRuntime, conn: unknown) => (r as any).shared.offer(conn);

async function until(f: () => boolean | Promise<boolean>, bases: MultiLog[], ms: number, label: string) {
  const start = Date.now();
  while (!(await f())) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${label}`);
    for (const b of bases) await b.update();
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Two runtimes on DHTs of their own, so nothing direct comes but what a test hands them. */
async function apart(t: TestContext, graceMs: number) {
  const createTestnet = require('hyperdht/testnet.js');
  const [netA, netB] = await Promise.all([createTestnet(3), createTestnet(3)]);
  const relay = await startTestRelay();
  const opts = { urls: [relay.url], graceMs };
  const ra = new NodeRuntime({ storage: ':memory:', bootstrap: netA.bootstrap, relay: { ...opts } });
  const rb = new NodeRuntime({ storage: ':memory:', bootstrap: netB.bootstrap, relay: { ...opts } });
  await Promise.all([ra.ready(), rb.ready()]);
  t.after(async () => {
    await ra.close();
    await rb.close();
    await relay.close();
    await netA.destroy();
    await netB.destroy();
  });
  const meet = () => {
    ra.setRelayPeers([publicKeyFromDid(rb.did())]);
    rb.setRelayPeers([publicKeyFromDid(ra.did())]);
  };
  return { ra, rb, relay, meet };
}

function options(): BaseOptions {
  let admin: string | null = null;
  const apply: BaseApply = async (nodes, { data: view }, host) => {
    for (const node of nodes) {
      if (node.value === null) continue;
      admin ??= node.from;
      const v = dec(node.value);
      if (v.t === 'add') {
        if (node.from === admin) await host.addWriter(v.key, { indexer: false });
      } else await view.append(enc(v));
    }
  };
  return { encryptionKey: new Uint8Array(32).fill(9), apply };
}

test('devices on a relay stay on it while a direct connection carries nothing, and leave it for one that works', async (t) => {
  const { ra, rb, relay, meet } = await apart(t, 300);
  meet();
  const a = await ra.createBase(options());
  const b = await rb.openBase(a.key, options());
  await ra.joinTopic(a.key);
  await rb.joinTopic(a.key);
  await until(() => ra.peerCount() === 1 && rb.peerCount() === 1, [], 30_000, 'a relayed connection');
  await a.append(enc({ t: 'add', key: b.localWriterKey }));
  await until(() => b.writable, [a, b], 20_000, 'b writable over the relay');
  const relayed = () => [ra, rb].map((r) => [...(r as any).shared.connections].filter((c: any) => c.relayed === true).length);

  // Open at one end only, as seen between real devices: the other never hears of it.
  const dead = await direct(ra, rb, true);
  offer(ra, dead.a);
  await b.append(enc({ path: 'while-open.md' }));
  await until(() => a.length === 1, [a, b], 5_000, 'a change over the relay, with the dead connection open');
  dead.a.destroy();
  await b.append(enc({ path: 'after.md' }));
  await until(() => a.length === 2, [a, b], 5_000, 'a change over the relay, after it');
  assert.deepEqual(relayed(), [1, 1]);
  assert.equal(relay.paired(), 1, 'the same meeting throughout');

  const works = await direct(ra, rb, false);
  offer(ra, works.a);
  offer(rb, works.b);
  await until(() => relayed().every((n) => n === 0), [], 5_000, 'the relay let go for a direct connection that works');
  await b.append(enc({ path: 'direct.md' }));
  await until(() => a.length === 3, [a, b], 5_000, 'a change over the direct connection');
  assert.equal(relay.paired(), 1);
});

test('a direct connection that ends without carrying anything is a failed attempt: the relay is next, not another grace', async (t) => {
  // Long enough that only the failure can explain going to the relay.
  const { ra, rb, relay, meet } = await apart(t, 60_000);
  await ra.joinTopic('a'.repeat(64));
  await rb.joinTopic('a'.repeat(64));
  const dead = await direct(ra, rb, true);
  offer(ra, dead.a);
  offer(rb, dead.b);
  meet();
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(relay.attempts(), 0, 'it has its chance while it is open');
  dead.a.destroy();
  dead.b.destroy();
  await until(() => relay.paired() === 1, [], 5_000, 'the relay');
});

test('a direct connection that carries nothing does not stop the grace while it stays open', async (t) => {
  const { ra, rb, relay, meet } = await apart(t, 1_000);
  await ra.joinTopic('b'.repeat(64));
  await rb.joinTopic('b'.repeat(64));
  const dead = await direct(ra, rb, true);
  offer(ra, dead.a);
  offer(rb, dead.b);
  meet();
  await until(() => relay.paired() === 1, [], 8_000, 'the relay, with the dead connection still open');
  assert.equal(dead.a.destroyed || dead.b.destroyed, false);
});
