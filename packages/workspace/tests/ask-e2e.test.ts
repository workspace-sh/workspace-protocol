// Ask to join, answered, over a real swarm (a local test DHT): the joiner shows
// a code, the admin accepts it once, and the joiner is in, as a writer, with no
// second code. The accept goes through the real multi-writer base.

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
const ROOT_SEED = new Uint8Array(32).fill(21);
const BOB_SEED = new Uint8Array(32).fill(22);

const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: dir });

test('one accept lets the asking device in, and it asks only once', { timeout: 120_000 }, async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const testnet = await createTestnet(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-ask-e2e-'));
  const bootstrap = testnet.bootstrap;
  const closers: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const c of closers) await c().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });

  const admin = await Workspace.create({
    createRuntime: runtimeIn(join(base, 'admin-store')),
    folder: join(base, 'admin'),
    rootSeed: ROOT_SEED,
    bootstrap,
  });
  closers.push(() => admin.close());
  await admin.setRequestsEnabled(true);
  const accepted: string[] = [];
  admin.onRequest((request) => {
    accepted.push(request.id);
    void admin.respondToRequest(request.id, 'accept').catch((e) => {
      throw e;
    });
  });

  const codes: string[] = [];
  const stages: string[] = [];
  const joiner = await Workspace.askToJoin({
    createRuntime: runtimeIn(join(base, 'joiner-store')),
    link: `workspace://v1/${admin.id}`,
    folder: join(base, 'joiner'),
    identitySeed: BOB_SEED,
    name: 'Bob',
    bootstrap,
    timeoutMs: 60_000,
    onCode: (c) => codes.push(c),
    onStage: (s) => stages.push(s),
  });
  closers.push(() => joiner.close());

  assert.equal(codes.length, 1, `one code, got ${codes.length} (stages: ${stages.join(', ')})`);
  assert.equal(accepted.length, 1, 'the admin answered one request');
});

test('a device revoked and invited again claims the invite into the copy it already has', { timeout: 180_000 }, async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const testnet = await createTestnet(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-ask-again-'));
  const bootstrap = testnet.bootstrap;
  const closers: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const c of closers) await c().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const { decodeInvite } = await import('@workspace.sh/portable-bootstrap');
  const { didFromSeed } = await import('@workspace.sh/p2p-runtime');
  const { readFile, writeFile } = await import('node:fs/promises');
  const secretOf = (link: string) => decodeInvite(link.slice(link.indexOf('#invite=') + '#invite='.length));

  const admin = await Workspace.create({
    createRuntime: runtimeIn(join(base, 'admin-store')),
    folder: join(base, 'admin'),
    rootSeed: ROOT_SEED,
    bootstrap,
  });
  closers.push(() => admin.close());
  const folder = join(base, 'bob');
  const claim = async (again: boolean) =>
    Workspace.askToJoin({
      createRuntime: runtimeIn(join(base, 'bob-store')),
      link: `workspace://v1/${admin.id}`,
      folder,
      identitySeed: BOB_SEED,
      name: 'Bob',
      invite: secretOf((await admin.createInvite()).link),
      bootstrap,
      timeoutMs: 60_000,
      ...(again ? { again: true } : {}),
    });

  const first = await claim(false);
  await writeFile(join(folder, 'mine.md'), 'Kept through it all.\n');
  await first.close();
  await admin.revokeMember(didFromSeed(BOB_SEED));

  // Into a folder that already holds this workspace: refused unless asked again.
  await assert.rejects(claim(false), /already holds a workspace/);
  const again = await claim(true);
  closers.push(() => again.close());
  assert.equal(again.status().accessRevokedAt, undefined);
  assert.deepEqual(admin.revokedMembers(), []);
  assert.equal(await readFile(join(folder, 'mine.md'), 'utf8'), 'Kept through it all.\n');
});
