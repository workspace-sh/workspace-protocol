// What a device can say of being turned away: only that every member it
// reached refused it, from their own answers at the gate.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { NodeRuntime } from '../src/runtime.node.ts';
import type { ConnectionAuth } from '../src/types.ts';

const require = createRequire(import.meta.url);
const TOPIC = 'ab'.repeat(32);
const MEMBER = new Uint8Array([1]);
const STRANGER = new Uint8Array([2]);

async function until(what: string, check: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Runtimes on a DHT of their own. Each gives `proof`, and lets in members other than those it refuses. */
async function network(t: TestContext) {
  const testnet = await require('hyperdht/testnet.js')(3);
  const made: NodeRuntime[] = [];
  t.after(async () => {
    for (const r of made) await r.close().catch(() => {});
    await testnet.destroy();
  });
  return async (seed: number, given: { proof?: Uint8Array; slow?: boolean; refuses?: () => boolean; why?: Uint8Array[] } = {}) => {
    const met = { checked: 0, reasons: [] as Uint8Array[] };
    const auth: ConnectionAuth = {
      localProof: given.proof ?? MEMBER,
      // `slow`: it has made up its mind before its own proof is ready, which its answer must not get ahead of.
      present: () => new Promise((resolve) => setTimeout(() => resolve(given.proof ?? MEMBER), given.slow ? 500 : 0)),
      verify: (_remote, proof) => {
        met.checked += 1;
        return proof[0] === MEMBER[0] && !(given.refuses?.() ?? false);
      },
      ...(given.why ? { refusal: () => given.why! } : {}),
      onRefused: (_from, why) => void met.reasons.push(why),
    };
    const runtime = new NodeRuntime({ identitySeed: new Uint8Array(32).fill(seed), bootstrap: testnet.bootstrap, auth });
    made.push(runtime);
    await runtime.ready();
    return { runtime, met };
  };
}

test('refused by everyone it reached, with no reason given; over as soon as one lets it in', { timeout: 90_000 }, async (t) => {
  const start = await network(t);
  const away = await start(1);
  const heard: (number | null)[] = [];
  away.runtime.onRefusedChanged(() => heard.push(away.runtime.refusedSince()));
  await away.runtime.joinTopic(TOPIC);
  assert.equal(away.runtime.refusedSince(), null, 'nobody reached: nothing to say');

  const refusing = await start(2, { slow: true, refuses: () => true });
  const before = Date.now();
  await refusing.runtime.joinTopic(TOPIC);
  await until('the refusal', () => away.runtime.refusedSince() !== null);
  assert.ok(away.runtime.refusedSince()! >= before);
  assert.deepEqual(away.met.reasons, [], 'no reason was given, and none is made up');
  assert.equal(refusing.runtime.refusedSince(), null, 'the one that refused was let in itself');

  const kind = await start(3);
  await kind.runtime.joinTopic(TOPIC);
  await until('someone to let it in', () => away.runtime.refusedSince() === null);
  assert.equal(heard.length, 2);
  assert.equal(heard[1], null);
});

test('a reason is still handed on, and someone who isn’t a member can’t turn a device away', { timeout: 90_000 }, async (t) => {
  const start = await network(t);
  const away = await start(4);
  await away.runtime.joinTopic(TOPIC);
  const stranger = await start(5, { proof: STRANGER, slow: true, refuses: () => true });
  await stranger.runtime.joinTopic(TOPIC);
  await until('the stranger to have refused it', () => stranger.met.checked > 0 && away.met.checked > 0);
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(away.runtime.refusedSince(), null);

  const refusing = await start(6, { refuses: () => true, why: [new Uint8Array([7, 7])] });
  await refusing.runtime.joinTopic(TOPIC);
  await until('the refusal', () => away.runtime.refusedSince() !== null);
  assert.deepEqual(away.met.reasons.map((r) => [...r]), [[7, 7]]);
});
