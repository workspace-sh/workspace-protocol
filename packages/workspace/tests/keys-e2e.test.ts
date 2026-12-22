// Content keys over a real network (workspace-protocol#186): the Owner's
// device mints the root key, a member admitted by invite gets it with its
// grant, and each reads what the other wrote. What the log holds is sealed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { didFromSeed } from '@workspace.sh/p2p-runtime';
import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import type { CreateRuntimeOptions } from '@workspace.sh/p2p-runtime';
import { Workspace } from '../src/index.ts';

const require = createRequire(import.meta.url);
const ROOT_SEED = new Uint8Array(32).fill(41);
const BOB_SEED = new Uint8Array(32).fill(42);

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

test('a member admitted by invite gets the root key with its grant, and each reads what the other wrote', { timeout: 180_000 }, async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const testnet = await createTestnet(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-keys-'));
  const bootstrap = testnet.bootstrap;
  const closers: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const c of closers) await c().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const { decodeInvite } = await import('@workspace.sh/portable-bootstrap');
  const secretOf = (link: string) => decodeInvite(link.slice(link.indexOf('#invite=') + '#invite='.length));

  const admin = await Workspace.create({ createRuntime: runtimeIn(join(base, 'admin-store')), folder: join(base, 'admin'), rootSeed: ROOT_SEED, bootstrap });
  closers.push(() => admin.close());
  await admin.write(text('{"v":"from the owner, secret"}'));

  const member = await Workspace.askToJoin({
    createRuntime: runtimeIn(join(base, 'bob-store')),
    link: `workspace://v1/${admin.id}`,
    folder: join(base, 'bob'),
    identitySeed: BOB_SEED,
    name: 'Bob',
    invite: secretOf((await admin.createInvite({ role: 'editor' })).link),
    bootstrap,
    timeoutMs: 60_000,
  });
  closers.push(() => member.close());

  await until('the member to read the owner’s entry', async () => (await read(member)).includes('{"v":"from the owner, secret"}'));
  await until('the member to become a writer', () => member.writable);
  await member.write(text('{"v":"from bob"}'));
  await until('the owner to read the member’s entry', async () => (await read(admin)).includes('{"v":"from bob"}'));
  assert.equal((await member.authoredEntries()).unreadable, undefined, 'nothing the member couldn’t open');
});

test('a Manager who joins after someone was removed reads what was written before the removal too', { timeout: 180_000 }, async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const testnet = await createTestnet(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-keys-epochs-'));
  const bootstrap = testnet.bootstrap;
  const closers: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const c of closers) await c().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const { decodeInvite } = await import('@workspace.sh/portable-bootstrap');
  const secretOf = (link: string) => decodeInvite(link.slice(link.indexOf('#invite=') + '#invite='.length));

  const admin = await Workspace.create({ createRuntime: runtimeIn(join(base, 'admin-store')), folder: join(base, 'admin'), rootSeed: ROOT_SEED, bootstrap });
  closers.push(() => admin.close());
  for (const v of ['1', '2', '3']) await admin.write(text(`before ${v}`));
  const gone = didFromSeed(new Uint8Array(32).fill(43));
  await admin.invite(gone, 'editor');
  await admin.revokeMember(gone);
  // The removal calls for a new key: these are sealed under it, the three above under the one before.
  for (const v of ['4', '5']) await admin.write(text(`after ${v}`));

  const manager = await Workspace.askToJoin({
    createRuntime: runtimeIn(join(base, 'bob-store')),
    link: `workspace://v1/${admin.id}`,
    folder: join(base, 'bob'),
    identitySeed: BOB_SEED,
    name: 'Bob',
    invite: secretOf((await admin.createInvite({ role: 'manager' })).link),
    bootstrap,
    timeoutMs: 60_000,
  });
  closers.push(() => manager.close());
  await until('the Manager to read what came after', async () => (await read(manager)).includes('after 5'));
  await until('the Manager to read everything', async () => (await read(manager)).length === 5, 10_000).catch(async () => {
    const { entries, unreadable } = await manager.authoredEntries();
    assert.fail(`the Manager reads ${entries.length} of 5, and can’t open ${unreadable}`);
  });
});

test('a member who joined with the newest key alone gets the earlier ones from any member, the Owner offline', { timeout: 180_000 }, async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const testnet = await createTestnet(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-keys-repair-'));
  const bootstrap = testnet.bootstrap;
  const closers: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const c of closers) await c().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const { decodeInvite } = await import('@workspace.sh/portable-bootstrap');
  const secretOf = (link: string) => decodeInvite(link.slice(link.indexOf('#invite=') + '#invite='.length));
  const admin = await Workspace.create({ createRuntime: runtimeIn(join(base, 'admin-store')), folder: join(base, 'admin'), rootSeed: ROOT_SEED, bootstrap });
  let adminOpen = true;
  closers.push(async () => { if (adminOpen) await admin.close(); });
  const join_ = async (name: string, seed: Uint8Array, role: 'viewer' | 'manager') => {
    const ws = await Workspace.askToJoin({
      createRuntime: runtimeIn(join(base, `${name}-store`)),
      link: `workspace://v1/${admin.id}`,
      folder: join(base, name),
      identitySeed: seed,
      name,
      invite: secretOf((await admin.createInvite({ role })).link),
      bootstrap,
      timeoutMs: 60_000,
    });
    closers.push(() => ws.close());
    return ws;
  };
  // Neither device repairs anyone until the Owner is gone.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const inside = (ws: Workspace) => ws as any;
  const giveRootKeys = inside(admin).giveRootKeys;
  inside(Workspace.prototype as never).giveRootKeys = async () => {};
  t.after(() => { inside(Workspace.prototype as never).giveRootKeys = giveRootKeys; });

  for (const v of ['1', '2', '3']) await admin.write(text(`before ${v}`));
  // Last in turn to give a key, so it acts only after waiting for the Owner, who never comes.
  let n = 44;
  while (didFromSeed(new Uint8Array(32).fill(n)) < didFromSeed(ROOT_SEED)) n++;
  const VIEWER_SEED = new Uint8Array(32).fill(n);
  const viewer = await join_('viewer', VIEWER_SEED, 'viewer');
  await until('the Viewer to read all three', async () => (await read(viewer)).length === 3);
  const gone = didFromSeed(new Uint8Array(32).fill(43));
  await admin.invite(gone, 'editor');
  await admin.revokeMember(gone);
  for (const v of ['4', '5']) await admin.write(text(`after ${v}`));
  await until('the Viewer to read all five', async () => (await read(viewer)).length === 5);

  // As devices gave keys before: the newest alone.
  const ring = inside(admin).keyring.bind(admin);
  inside(admin).keyring = async () => {
    const r = await ring();
    return Object.assign(Object.create(r), { all: (scope: never) => r.all(scope).slice(-1), current: r.current.bind(r), get: r.get.bind(r), has: r.has.bind(r), scopes: r.scopes.bind(r) });
  };
  const stuck = await join_('stuck', BOB_SEED, 'manager');
  await until('the Manager to read what came after', async () => (await read(stuck)).length === 2);
  assert.equal((await stuck.authoredEntries()).unreadable, 3, 'it joined unable to open the first three');
  await admin.close();
  adminOpen = false;

  inside(Workspace.prototype as never).giveRootKeys = giveRootKeys;
  await viewer.close();
  closers.splice(1, 1);
  const again = await Workspace.open({ createRuntime: runtimeIn(join(base, 'viewer-store')), folder: join(base, 'viewer'), identitySeed: VIEWER_SEED, bootstrap });
  closers.push(() => again.close());
  await until('the Manager to read everything, from the Viewer alone', async () => (await read(stuck)).length === 5, 60_000);
});
