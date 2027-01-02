// Invites to a folder alone over a real network: the Owner invites a Manager
// to Projects/, who joins as a member of Projects/ only; that Manager invites
// someone else to Projects/ while the Owner's device is closed, and answers
// the claim itself; each reads Projects/ and nothing else.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import { didFromSeed, type CreateRuntimeOptions } from '@workspace.sh/p2p-runtime';
import { decodeInvite } from '@workspace.sh/portable-bootstrap';
import { Workspace } from '../src/index.ts';

const require = createRequire(import.meta.url);
const ROOT_SEED = new Uint8Array(32).fill(61);
const MAX_SEED = new Uint8Array(32).fill(62);
const CAROL_SEED = new Uint8Array(32).fill(63);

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

test('a path invite admits to Projects/ alone, and a Manager given Projects/ invites and answers there', { timeout: 300_000 }, async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const testnet = await createTestnet(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-path-invite-'));
  const bootstrap = testnet.bootstrap;
  const closers: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const c of closers) await c().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const secretOf = (link: string) => decodeInvite(link.slice(link.indexOf('#invite=') + '#invite='.length));
  const max = didFromSeed(MAX_SEED);
  const carol = didFromSeed(CAROL_SEED);

  const owner = await Workspace.create({ createRuntime: runtimeIn(join(base, 'owner-store')), folder: join(base, 'owner'), rootSeed: ROOT_SEED, bootstrap });
  closers.push(() => owner.close());
  await owner.write(text('{"v":"notes"}'), { paths: ['Notes/a.md'] });

  const join_ = async (name: string, seed: Uint8Array, link: string) => {
    const ws = await Workspace.askToJoin({
      createRuntime: runtimeIn(join(base, `${name}-store`)),
      link: `workspace://v1/${owner.id}`,
      folder: join(base, name),
      identitySeed: seed,
      name,
      invite: secretOf(link),
      bootstrap,
      timeoutMs: 60_000,
    });
    closers.push(() => ws.close());
    return ws;
  };

  const first = await owner.createInvite({ role: 'manager', path: 'Projects/' });
  assert.equal(first.record.path, 'Projects/');
  const manager = await join_('Max', MAX_SEED, first.link);
  const listed = (await owner.listMembers()).find((m) => m.did === max);
  assert.equal(listed?.role, 'manager');
  assert.deepEqual((await owner.holdersOf('Projects/plan.md')).find((h) => h.did === max), { did: max, role: 'manager', via: 'Projects/' });
  await owner.write(text('{"v":"plan"}'), { paths: ['Projects/plan.md'] });
  await until('the Manager to read Projects/', async () => (await read(manager)).includes('{"v":"plan"}'));
  assert.deepEqual(await read(manager), ['{"v":"plan"}'], 'nothing outside Projects/');

  await assert.rejects(manager.createInvite({ role: 'viewer', path: 'Notes/' }), /that path/);
  await assert.rejects(manager.createInvite({ role: 'viewer' }));
  const second = await manager.createInvite({ role: 'viewer', path: 'Projects/' });
  await until('the Owner’s device to know the invite', () => owner.listInvites().some((i) => i.id === second.record.id && i.path === 'Projects/'));
  const all = await owner.entriesSince(0);
  assert.deepEqual([all.whole, all.entries.map((e) => e.under)], [true, [undefined, 'Projects/']]);
  assert.deepEqual(await owner.sharedPaths(), [{ path: 'Projects/', turn: 0 }]);
  await owner.close();

  const viewer = await join_('Carol', CAROL_SEED, second.link);
  assert.equal(manager.listInvites().find((i) => i.id === second.record.id)?.usesLeft, 0);
  assert.equal((await manager.listMembers()).find((m) => m.did === carol)?.role, 'viewer');
  // Each entry says which shared path's key it's under, and the reader whether it has the whole workspace.
  const since = await manager.entriesSince(0);
  assert.deepEqual([since.whole, since.entries.map((e) => e.under)], [false, ['Projects/']]);
  assert.deepEqual(await manager.sharedPaths(), [], 'the one who shared it says what was there: nobody else here has it all');
  await until('the Viewer to read Projects/', async () => (await read(viewer)).includes('{"v":"plan"}'));
  assert.equal((await read(viewer)).includes('{"v":"notes"}'), false);
  assert.ok(((await viewer.authoredEntries()).unreadable ?? 0) >= 1, 'Notes/ stays sealed to it');
});
