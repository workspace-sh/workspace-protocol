// Groups over a real network (src/groups.ts): the Owner gives a group
// Collaborator and puts a Viewer in it, who then writes for the group under
// its key; a member outside the group can't read that; taken out, the Viewer
// stops writing, and the next write for the group is under a new key.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import type { CreateRuntimeOptions } from '@workspace.sh/p2p-runtime';
import { Workspace } from '../src/index.ts';

const require = createRequire(import.meta.url);
const ROOT_SEED = new Uint8Array(32).fill(51);
const BOB_SEED = new Uint8Array(32).fill(52);
const CAROL_SEED = new Uint8Array(32).fill(53);

const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: dir });
const text = (s: string) => new TextEncoder().encode(s);
const read = async (ws: Workspace) => (await ws.entries()).map((e) => new TextDecoder().decode(e));

async function until(what: string, check: () => boolean | Promise<boolean>, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('a group given Collaborator lets its Viewer write for it, sealed to the group; taken out, it stops', { timeout: 240_000 }, async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const testnet = await createTestnet(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-groups-'));
  const bootstrap = testnet.bootstrap;
  const closers: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const c of closers) await c().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const { decodeInvite } = await import('@workspace.sh/portable-bootstrap');
  const { didFromSeed } = await import('@workspace.sh/p2p-runtime');
  const secretOf = (link: string) => decodeInvite(link.slice(link.indexOf('#invite=') + '#invite='.length));
  const bob = didFromSeed(BOB_SEED);

  const owner = await Workspace.create({ createRuntime: runtimeIn(join(base, 'owner-store')), folder: join(base, 'owner'), rootSeed: ROOT_SEED, bootstrap });
  closers.push(() => owner.close());
  await owner.write(text('{"v":"for everyone"}'));

  const join_ = async (name: string, seed: Uint8Array, role: 'viewer' | 'editor') => {
    const ws = await Workspace.askToJoin({
      createRuntime: runtimeIn(join(base, `${name}-store`)),
      link: `workspace://v1/${owner.id}`,
      folder: join(base, name),
      identitySeed: seed,
      name,
      invite: secretOf((await owner.createInvite({ role })).link),
      bootstrap,
      timeoutMs: 60_000,
    });
    closers.push(() => ws.close());
    return ws;
  };
  const viewer = await join_('Bob', BOB_SEED, 'viewer');
  const outsider = await join_('Carol', CAROL_SEED, 'editor');
  await until('both to read', async () => (await read(viewer)).length >= 1 && (await read(outsider)).length >= 1);

  const id = await owner.createGroup('Writers');
  await owner.setGroupRole(id, 'editor');
  await owner.addToGroup(id, bob);
  assert.deepEqual((await owner.listMembers()).find((m) => m.did === bob)?.groups, [id]);
  await until('the Viewer to write, as its group gives it', () => viewer.writable, 90_000);
  await until('the group’s key to reach the Viewer', async () => {
    try {
      await viewer.write(text('{"v":"for the group"}'), { group: id });
      return true;
    } catch {
      return false;
    }
  });
  await until('the Owner to read it', async () => (await read(owner)).includes('{"v":"for the group"}'));
  await until('the outsider to see a block it can’t open', async () => (await outsider.authoredEntries()).unreadable === 1);
  assert.equal((await read(outsider)).includes('{"v":"for the group"}'), false);

  await owner.removeFromGroup(id, bob);
  await until('the Viewer to stop writing', () => !viewer.writable, 90_000);
  const before = (await owner.listGroups()).find((g) => g.id === id)!;
  assert.equal(before.needsEpoch, true);
  await owner.write(text('{"v":"after Bob left"}'), { group: id });
  const after = (await owner.listGroups()).find((g) => g.id === id)!;
  assert.deepEqual([after.epoch, after.needsEpoch], [before.epoch + 1, false]);
  await until('the Viewer to see the block', () => viewer.length >= 3);
  assert.equal((await read(viewer)).includes('{"v":"after Bob left"}'), false, 'nothing written after reaches who left');
  assert.equal((await read(viewer)).includes('{"v":"for the group"}'), true, 'what was its to read stays so');
});
