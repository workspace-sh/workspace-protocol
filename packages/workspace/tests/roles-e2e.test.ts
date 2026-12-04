// Viewers and editors over a real network: a view-only invite, and a role
// switched while the member is connected.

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
const ROOT_SEED = new Uint8Array(32).fill(31);
const BOB_SEED = new Uint8Array(32).fill(32);

const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: dir });

async function until(what: string, check: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('a view-only invite admits a reader, and the admin switches it to editor and back while connected', { timeout: 180_000 }, async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const testnet = await createTestnet(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-roles-'));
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

  const admin = await Workspace.create({
    createRuntime: runtimeIn(join(base, 'admin-store')),
    folder: join(base, 'admin'),
    rootSeed: ROOT_SEED,
    bootstrap,
  });
  closers.push(() => admin.close());
  await admin.write(new TextEncoder().encode('{"v":"first"}'));

  const member = await Workspace.askToJoin({
    createRuntime: runtimeIn(join(base, 'bob-store')),
    link: `workspace://v1/${admin.id}`,
    folder: join(base, 'bob'),
    identitySeed: BOB_SEED,
    name: 'Bob',
    invite: secretOf((await admin.createInvite({ role: 'viewer' })).link),
    bootstrap,
    timeoutMs: 60_000,
  });
  closers.push(() => member.close());

  // A viewer reads what is there, knows it is a viewer, and never becomes a writer.
  await until('the viewer to read', () => member.length >= 1);
  await until('the viewer to learn its role', () => member.status().role === 'viewer');
  await new Promise((r) => setTimeout(r, 2_000));
  assert.equal(member.writable, false);
  assert.equal((await admin.listMembers()).find((m) => m.did === bob)?.role, 'viewer');

  // Made an editor while connected: it asks to write by itself, and writes.
  await admin.setMemberRole(bob, 'editor');
  await until('the member to become a writer', () => member.writable, 60_000);
  assert.equal(member.status().role, 'editor');
  await member.write(new TextEncoder().encode('{"v":"from bob"}'));
  await until('the admin to read it', () => admin.length >= 2);

  // Made a viewer again: it stops writing, and still reads.
  await admin.setMemberRole(bob, 'viewer');
  await until('the member to stop writing', () => !member.writable, 60_000);
  await until('the member to learn its role', () => member.status().role === 'viewer');
  await admin.write(new TextEncoder().encode('{"v":"after"}'));
  await until('the viewer to keep reading', () => member.length >= 3);
});
