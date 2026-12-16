// An Admin's invite link claimed over a real network while the Owner's device
// is closed (docs/permissions/join-by-link.md § Claiming an invite): the Admin's
// device answers the claim on the request channel, admits the device in the
// log and hands it the grant, then welcomes it as any member does.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import { didFromSeed, type CreateRuntimeOptions } from '@workspace.sh/p2p-runtime';
import { decodeInvite, readBundleFolder, serialiseEnvelope } from '@workspace.sh/portable-bootstrap';
import { readChain } from '@workspace.sh/ucan-boundary';
import { Workspace } from '../src/index.ts';
import { tokenOf } from './invite-chains.ts';

const require = createRequire(import.meta.url);
const ROOT_SEED = new Uint8Array(32).fill(91);
const ADA_SEED = new Uint8Array(32).fill(92);
const CAROL_SEED = new Uint8Array(32).fill(93);

const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: dir });

async function until(what: string, check: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('an Admin’s invite is claimed while the Owner’s device is closed: the Admin answers, and the new Manager reads and writes', { timeout: 240_000 }, async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const testnet = await createTestnet(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-admin-invite-'));
  const bootstrap = testnet.bootstrap;
  const closers: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const c of closers) await c().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const enc = new TextEncoder();
  const ada = didFromSeed(ADA_SEED);
  const carol = didFromSeed(CAROL_SEED);
  const secretOf = (link: string) => decodeInvite(link.slice(link.indexOf('#invite=') + '#invite='.length));

  const owner = await Workspace.create({ createRuntime: runtimeIn(join(base, 'owner-store')), folder: join(base, 'owner'), rootSeed: ROOT_SEED, bootstrap });
  closers.push(() => owner.close());
  await owner.write(enc.encode('{"v":"first"}'));
  await owner.invite(ada, 'admin');
  const { envelopes } = await readBundleFolder(join(base, 'owner'));
  const admin = await Workspace.join({
    createRuntime: runtimeIn(join(base, 'ada-store')),
    link: `workspace://v1/${owner.id}`,
    folder: join(base, 'ada'),
    identitySeed: ADA_SEED,
    grant: serialiseEnvelope(envelopes.find((e) => e.recipient === ada)!),
    bootstrap,
    timeoutMs: 60_000,
  });
  closers.push(() => admin.close());
  await until('the Admin to read and write', () => admin.length >= 1 && admin.writable, 60_000);

  const { link, record } = await admin.createInvite({ role: 'manager' });
  assert.deepEqual((await readChain(tokenOf(link).chain)).map((d) => d.issuer), [owner.rootDid, ada]);
  await owner.close();

  const claimedAt = Date.now();
  const manager = await Workspace.askToJoin({
    createRuntime: runtimeIn(join(base, 'carol-store')),
    link: `workspace://v1/${owner.id}`,
    folder: join(base, 'carol'),
    identitySeed: CAROL_SEED,
    name: 'Carol',
    invite: secretOf(link),
    bootstrap,
    timeoutMs: 60_000,
  });
  closers.push(() => manager.close());
  t.diagnostic(`joined ${Date.now() - claimedAt} ms after claiming`);

  assert.equal(admin.listInvites().find((i) => i.id === record.id)?.usesLeft, 0);
  const listed = (await admin.listMembers()).find((m) => m.did === carol);
  assert.equal(listed?.role, 'manager');
  assert.deepEqual(listed?.admission, { via: 'invite', inviteId: record.id });

  await until('the new Manager to read', () => manager.length >= 1, 60_000);
  await until('the new Manager to know its role', () => manager.status().role === 'manager', 60_000);
  await until('the new Manager to write', () => manager.writable, 60_000);
  await manager.write(enc.encode('{"v":"from carol"}'));
  await until('the Admin to read it', () => admin.length >= 2, 60_000);
});
