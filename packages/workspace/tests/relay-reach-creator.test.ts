// A member looks for the workspace's creator through a relay, even after
// opening the workspace again. The creator's device has no member or writer
// record in the base (it holds the root), so a member that opened the
// workspace after joining once had no way to know it, and two devices that
// couldn't connect directly never met: the creator's phone on a mobile
// network never reached the other members.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import type { CreateRuntimeOptions } from '@workspace.sh/p2p-runtime';
import { didFromSeed } from '@workspace.sh/p2p-runtime/did';
import { Workspace } from '../src/index.ts';

const require = createRequire(import.meta.url);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const ROOT_SEED = new Uint8Array(32).fill(71);
const A_SEED = new Uint8Array(32).fill(72);
const B_SEED = new Uint8Array(32).fill(73);

test('a member that opens the workspace again still looks for its creator through a relay', { timeout: 120_000 }, async (t) => {
  const testnet = await require('hyperdht/testnet.js')(4);
  const bootstrap = testnet.bootstrap;
  const base = await mkdtemp(join(tmpdir(), 'ws-reach-creator-'));
  const closers: Array<() => Promise<unknown>> = [];
  t.after(async () => {
    for (const c of closers.reverse()) await c().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: dir });
  const { decodeInvite } = await import('@workspace.sh/portable-bootstrap');
  const secretOf = (link: string) => decodeInvite(link.slice(link.indexOf('#invite=') + '#invite='.length));

  // A makes the workspace and stays open (it publishes who answers for it); B joins, then closes.
  const a = await Workspace.create({ createRuntime: runtimeIn(join(base, 'a')), folder: join(base, 'A'), rootSeed: ROOT_SEED, identitySeed: A_SEED, bootstrap });
  closers.push(() => a.close());
  const b = await Workspace.askToJoin({
    createRuntime: runtimeIn(join(base, 'b')),
    link: `workspace://v1/${a.id}`,
    folder: join(base, 'B'),
    identitySeed: B_SEED,
    name: 'B',
    invite: secretOf((await a.createInvite()).link),
    bootstrap,
    timeoutMs: 60_000,
  });
  await b.close();

  // B opens it again, as after an app restart: which devices does it ask the relay to reach?
  const lists: string[][] = [];
  const watched = async (opts: CreateRuntimeOptions) => {
    const runtime = await createRuntime({ ...opts, storage: join(base, 'b') });
    const set = runtime.setRelayPeers?.bind(runtime);
    runtime.setRelayPeers = (keys: Uint8Array[]) => {
      lists.push(keys.map(hex));
      set?.(keys);
    };
    return runtime;
  };
  const again = await Workspace.open({ createRuntime: watched, folder: join(base, 'B'), identitySeed: B_SEED, bootstrap });
  closers.push(() => again.close());

  const creator = hex((await import('@workspace.sh/p2p-runtime/did')).publicKeyFromDid(didFromSeed(A_SEED)));
  const end = Date.now() + 30_000;
  while (!lists.some((l) => l.includes(creator)) && Date.now() < end) await new Promise((r) => setTimeout(r, 250));
  assert.ok(lists.some((l) => l.includes(creator)), `the creator's device is never in the list: ${JSON.stringify(lists.at(-1))}`);
});
