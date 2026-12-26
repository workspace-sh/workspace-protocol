// An invite is a UCAN delegation to a key made for it, and claiming it is an
// invocation of /workspace/members/invite (workspace-protocol#141, row 11).
// These check what the admin's answer rests on: the invocation must name the
// device that sent it, its arguments must stay inside the invite's policy, a
// copied claim is refused, and a revoked invite says so.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import type { CreateRuntimeOptions } from '@workspace.sh/p2p-runtime';
import { Workspace } from '../src/index.ts';
import { tokenOf } from './invite-chains.ts';

const require = createRequire(import.meta.url);
const ROOT_SEED = new Uint8Array(32).fill(41);
const BOB_SEED = new Uint8Array(32).fill(42);
const EVE_SEED = new Uint8Array(32).fill(43);

const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: dir });

type Answer = { verdict: string; inviteId: string };
type Answering = { answerClaim(invitation: Uint8Array, claimer: string): Promise<Answer> };

test('an invite is claimed by an invocation, and only within its delegation', { timeout: 120_000 }, async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const testnet = await createTestnet(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-invites-ucan-'));
  t.after(async () => {
    await admin.close().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const { decodeInvite, INVITE_COMMAND } = await import('@workspace.sh/portable-bootstrap');
  const { didFromSeed } = await import('@workspace.sh/p2p-runtime');
  const { invocationContainer, invoke, principalFromSeed, readChain } = await import('@workspace.sh/ucan-boundary');
  const bob = didFromSeed(BOB_SEED);
  const eve = didFromSeed(EVE_SEED);

  const admin = await Workspace.create({
    createRuntime: runtimeIn(join(base, 'admin-store')),
    folder: join(base, 'admin'),
    rootSeed: ROOT_SEED,
    bootstrap: testnet.bootstrap,
  });
  const answer = (admin as unknown as Answering).answerClaim.bind(admin);

  const claim = async (link: string, args: Record<string, unknown>) => {
    const token = tokenOf(link);
    const chain = await readChain(token.chain);
    const inv = await invoke({
      issuer: await principalFromSeed(token.seed),
      subject: admin.rootDid,
      cmd: INVITE_COMMAND,
      args,
      proofs: chain,
      ttl: 60,
    });
    return invocationContainer(inv);
  };

  // A viewer invite, claimed as a viewer by the device it names: admitted, once.
  const viewer = (await admin.createInvite({ role: 'viewer', uses: 1 })).link;
  const good = await claim(viewer, { did: bob, role: 'viewer' });
  const first = await answer(good, bob);
  assert.equal(first.verdict, 'ok');
  assert.equal(admin.listInvites().find((i) => i.id === first.inviteId)?.usesLeft, 0);

  // The same claim again is a replay. A fresh one from the device just let in (its other route here) is answered as
  // the first was, nothing more spent; from any other device, the invite is spent.
  assert.notEqual((await answer(good, bob)).verdict, 'ok', 'a copied claim is refused');
  assert.equal((await answer(await claim(viewer, { did: bob, role: 'viewer' }), bob)).verdict, 'ok');
  assert.equal(admin.listInvites().find((i) => i.id === first.inviteId)?.usesLeft, 0);
  assert.equal((await answer(await claim(viewer, { did: eve, role: 'viewer' }), eve)).verdict, 'used');

  // Asking for more than the invite gives is refused: its policy fixes the role.
  const another = (await admin.createInvite({ role: 'viewer' })).link;
  await assert.rejects(claim(another, { did: bob, role: 'editor' }), /invalid arguments/, 'the library will not even make it');

  // A claim naming one device, sent by another, is not the sender's.
  const named = await claim(another, { did: bob, role: 'viewer' });
  assert.equal((await answer(named, eve)).verdict, 'unknown');

  // Taken back, the invite says so, to this admin and to any that reads the revocation.
  const toRevoke = await admin.createInvite({ role: 'editor' });
  assert.equal(await admin.revokeInvite(toRevoke.record.id), true);
  assert.equal((await answer(await claim(toRevoke.link, { did: bob, role: 'editor' }), bob)).verdict, 'revoked');
});
