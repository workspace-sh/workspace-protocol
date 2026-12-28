// A device that was removed and then joins again on a new invite is listed with
// that invite and that date, not the ones it first came in on.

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
const CAROL_SEED = new Uint8Array(32).fill(62);

const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: dir });

async function until(what: string, check: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('removed and joined again on a new invite: listed with the new invite and date', { timeout: 240_000 }, async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const testnet = await createTestnet(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-rejoin-'));
  const bootstrap = testnet.bootstrap;
  const closers: Array<() => Promise<void>> = [];
  t.after(async () => {
    // Newest first, so no device is closed while the one it talks to has already gone.
    for (const c of closers.reverse()) await c().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const carol = didFromSeed(CAROL_SEED);
  const owner = await Workspace.create({ createRuntime: runtimeIn(join(base, 'owner-store')), folder: join(base, 'owner'), rootSeed: ROOT_SEED, bootstrap });
  closers.push(() => owner.close());
  await owner.write(new TextEncoder().encode('{"v":"first"}'));

  const claim = async (name: string, role: 'manager' | 'editor') => {
    const { link, record } = await owner.createInvite({ role });
    const ws = await Workspace.askToJoin({
      createRuntime: runtimeIn(join(base, `${name}-store`)),
      link: `workspace://v1/${owner.id}`,
      folder: join(base, name),
      identitySeed: CAROL_SEED,
      name: 'Carol',
      invite: decodeInvite(link.slice(link.indexOf('#invite=') + '#invite='.length)),
      bootstrap,
      timeoutMs: 60_000,
    });
    closers.push(() => ws.close());
    return { ws, record };
  };
  const listed = async () => (await owner.listMembers()).find((m) => m.did === carol);

  const first = await claim('first', 'manager');
  const before = await listed();
  assert.deepEqual(before?.admission, { via: 'invite', inviteId: first.record.id });

  await owner.revokeMember(carol);
  await until('the device to learn it was removed', () => first.ws.status().accessRevokedAt !== undefined);
  // Closed here and not again at the end: the same device comes back from a new folder.
  await first.ws.close();
  closers.splice(closers.length - 1, 1);
  await new Promise((r) => setTimeout(r, 1_500)); // the log dates records to the second

  const second = await claim('second', 'editor');
  const after = await listed();
  assert.deepEqual(after?.admission, { via: 'invite', inviteId: second.record.id });
  assert.ok(after!.at! > before!.at!, 'still dated from the first time');
  assert.ok(after!.joined! > before!.joined!, 'joined date still from the first time');
  assert.equal(after?.role, 'editor');
});
