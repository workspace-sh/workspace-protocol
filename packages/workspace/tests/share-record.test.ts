// A live share recorded in the workspace's log, and turned off the UCAN way
// (workspace#1088, workspace-protocol#141 row 14): the unshare record carries
// the /ucan/revoke of each guest delegation, and the workspace then holds them
// revoked, as every member's device does when the record reaches it.

import { formMeetOf } from '../src/share/link.ts';
import { keyPairFromSeed } from '@workspace.sh/p2p-runtime/did';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import type { CreateRuntimeOptions } from '@workspace.sh/p2p-runtime';
import { containerDecode, principalFromSeed, readDelegation, revoke } from '@workspace.sh/ucan-boundary';
import { Workspace } from '../src/index.ts';
import { issueGuestGrant } from '../src/share/grant.ts';

const require = createRequire(import.meta.url);
const ROOT_SEED = new Uint8Array(32).fill(51);
const DEVICE_SEED = new Uint8Array(32).fill(52);

const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: dir });

async function until(what: string, check: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('a share is recorded, and turning it off revokes its guest delegations for the workspace', { timeout: 120_000 }, async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const testnet = await createTestnet(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-share-record-'));
  const ws = await Workspace.create({
    createRuntime: runtimeIn(join(base, 'store')),
    folder: join(base, 'w'),
    rootSeed: ROOT_SEED,
    identitySeed: DEVICE_SEED,
    bootstrap: testnet.bootstrap,
  });
  t.after(async () => {
    await ws.close().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });

  const device = await principalFromSeed(DEVICE_SEED);
  const guest = (await principalFromSeed(new Uint8Array(32).fill(53))).did();
  const grant = await issueGuestGrant({
    member: device,
    membership: ws.membership(),
    rootDid: ws.rootDid,
    guest,
    share: 'share-1',
    access: 'edit',
    expiresAt: Date.now() + 3_600_000,
  });
  const linkKey = new Uint8Array(32).fill(54);
  await ws.recordShare({ id: 'share-1', scope: { kind: 'file', path: 'Plan.md' }, access: 'edit', expiresAt: null, guest, updatedAt: Date.now(), meet: Buffer.from(formMeetOf(keyPairFromSeed(linkKey).publicKey)).toString('hex'), grant: Buffer.from(grant).toString('base64'), host: Buffer.from(linkKey).toString('hex') });

  const listed = await ws.linkShares();
  assert.deepEqual(
    listed.map((l) => [l.id, l.path, l.kind, l.access, l.guest]),
    [['share-1', 'Plan.md', 'file', 'edit', guest]],
    'every member can list the links that are on',
  );
  assert.equal((await ws.linkShares(Date.now())).length, 1);

  const toGuest = (await Promise.all(containerDecode(grant).map(readDelegation))).filter((d) => d.audience === guest);
  assert.equal(toGuest.length, 2, 'an edit link is two delegations');
  for (const d of toGuest) assert.equal(ws.isRevoked(d.cid), false);

  const revocations = await Promise.all(toGuest.map((d) => revoke({ issuer: device, path: [d] })));
  await ws.recordUnshare('share-1', revocations);
  await until('the guest delegations to be revoked', () => toGuest.every((d) => ws.isRevoked(d.cid)));
  assert.deepEqual(await ws.linkShares(), [], 'a link turned off is not listed');
});
