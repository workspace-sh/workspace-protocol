// Content keys over a real network (workspace-protocol#186): the Owner's
// device mints the root key, a member admitted by invite gets it with its
// grant, and each reads what the other wrote. What the log holds is sealed.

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
