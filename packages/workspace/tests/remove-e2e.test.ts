// An Admin removing a member the Owner invited, over a real network. Only an
// issuer in a delegation's chain may revoke it, so the Admin can't revoke
// what the root delegated: the log's `remove` record is what every member's
// gate refuses the device on.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import b4a from 'b4a';
import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import { didFromSeed, publicKeyFromDid, type CreateRuntimeOptions, type Did } from '@workspace.sh/p2p-runtime';
import { readBundleFolder, serialiseEnvelope } from '@workspace.sh/portable-bootstrap';
import { Workspace } from '../src/index.ts';

const require = createRequire(import.meta.url);
const ROOT_SEED = new Uint8Array(32).fill(71);
const ADA_SEED = new Uint8Array(32).fill(72);
const BOB_SEED = new Uint8Array(32).fill(73);

const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: dir });

async function until(what: string, check: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('an Admin removes a member the Owner invited: both drop it, it is told why, and let back in it connects again', { timeout: 240_000 }, async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const testnet = await createTestnet(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-remove-'));
  const bootstrap = testnet.bootstrap;
  const closers: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const c of closers) await c().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const enc = new TextEncoder();
  const ada = didFromSeed(ADA_SEED);
  const bob = didFromSeed(BOB_SEED);
  const keyOf = (did: Did) => b4a.toString(publicKeyFromDid(did), 'hex');

  const owner = await Workspace.create({ createRuntime: runtimeIn(join(base, 'owner-store')), folder: join(base, 'owner'), rootSeed: ROOT_SEED, bootstrap });
  closers.push(() => owner.close());
  await owner.write(enc.encode('{"v":"first"}'));
  await owner.invite(ada, 'admin');
  await owner.invite(bob);
  const { envelopes } = await readBundleFolder(join(base, 'owner'));
  const join_ = async (name: string, seed: Uint8Array, did: Did) => {
    const ws = await Workspace.join({
      createRuntime: runtimeIn(join(base, `${name}-store`)),
      link: `workspace://v1/${owner.id}`,
      folder: join(base, name),
      identitySeed: seed,
      grant: serialiseEnvelope(envelopes.find((e) => e.recipient === did)!),
      bootstrap,
      timeoutMs: 60_000,
    });
    closers.push(() => ws.close());
    return ws;
  };
  const admin = await join_('ada', ADA_SEED, ada);
  const member = await join_('bob', BOB_SEED, bob);
  await until('the Admin and the member to read', () => admin.length >= 1 && member.length >= 1, 60_000);
  await until('the Admin to know it is one', () => admin.status().role === 'admin', 60_000);
  await until('the Owner to be connected to the member', () => owner.status().peerKeys.includes(keyOf(bob)), 60_000);

  // Removed by the Admin while connected: the Owner's device and the Admin's both drop it.
  const removedAt = Date.now();
  await admin.revokeMember(bob);
  await until('the Admin to drop the member', () => !admin.status().peerKeys.includes(keyOf(bob)), 15_000);
  await until('the Owner to drop the member', () => !owner.status().peerKeys.includes(keyOf(bob)), 30_000);
  await until('the member to learn it was removed', () => member.status().accessRevokedAt !== undefined, 15_000);
  t.diagnostic(`the member learnt it was removed ${Date.now() - removedAt} ms after the removal`);
  assert.deepEqual(owner.revokedMembers(), [], 'no `/ucan/revoke`: the root issued the member’s delegation');

  // And what the Owner writes next stays with the Owner and the Admin.
  const before = member.length;
  await owner.write(enc.encode('{"v":"after"}'));
  await until('the Admin to read it', () => admin.length >= before + 1, 30_000);
  await new Promise((r) => setTimeout(r, 3_000));
  assert.equal(member.length, before, 'a write made after the removal reached the removed member');

  // Let back in by the Admin: it connects again on the grant it holds, and reads.
  await admin.invite(bob);
  await until('the member to be let back in', () => member.status().accessRevokedAt === undefined, 60_000);
  await until('the member to read what it missed', () => member.length >= before + 1, 60_000);
});
