// Revoking a member who is connected right now, over a real network.
//
// The gate decides when a connection opens. A revocation learnt afterwards
// must end the connections it covers, or the admin goes on replicating new
// writes to a removed device until that device happens to reconnect.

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

async function until(what: string, check: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('a member revoked while connected is dropped, is told why, and the admin’s next write does not reach it', { timeout: 180_000 }, async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const testnet = await createTestnet(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-revoke-'));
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
  const enc = new TextEncoder();

  const admin = await Workspace.create({
    createRuntime: runtimeIn(join(base, 'admin-store')),
    folder: join(base, 'admin'),
    rootSeed: ROOT_SEED,
    bootstrap,
  });
  closers.push(() => admin.close());
  await admin.write(enc.encode('{"v":"first"}'));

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

  // Connected and replicating.
  await until('the member to read', () => member.length >= 1);
  await admin.write(enc.encode('{"v":"second"}'));
  await until('the member to read a live write', () => member.length >= 2);
  assert.ok(admin.status().peers >= 1);

  // Revoked while connected: the connection ends, without waiting for a reconnect.
  const revokedAt = Date.now();
  await admin.revokeMember(didFromSeed(BOB_SEED));
  await until('the admin to drop the revoked member', () => admin.status().peers === 0, 10_000);
  // Cut off before the revocation's block reaches it, it is told why, with the
  // signed revocation itself, as the connection ends, and says so. Not on its
  // next connection: that takes seconds, this takes a round trip.
  await until('the member to learn it was revoked', () => member.status().accessRevokedAt !== undefined, 2_000);
  t.diagnostic(`the member learnt it was revoked ${Date.now() - revokedAt} ms after the revocation`);
  assert.deepEqual(member.revokedMembers().map((r) => r.subject), [didFromSeed(BOB_SEED)]);

  // And what the admin writes next stays with the admin.
  const before = member.length;
  await admin.write(enc.encode('{"v":"after"}'));
  await new Promise((r) => setTimeout(r, 5_000));
  assert.equal(member.length, before, 'a write made after the revocation reached the revoked member');
  assert.equal(admin.status().peers, 0, 'the revoked member was let back in');

  // Cut off knowing of a record it never got, and nobody will send it now: its
  // workspace still opens, and still closes.
  await member.close();
  await closesLackingARecord({ store: join(base, 'bob-store'), folder: join(base, 'bob'), bootstrap });
});

test('a member who is offline and lacks a record it knows of still closes its workspace', { timeout: 120_000 }, async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const testnet = await createTestnet(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-offline-close-'));
  const bootstrap = testnet.bootstrap;
  t.after(async () => {
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const { decodeInvite } = await import('@workspace.sh/portable-bootstrap');
  const admin = await Workspace.create({ createRuntime: runtimeIn(join(base, 'admin-store')), folder: join(base, 'admin'), rootSeed: ROOT_SEED, bootstrap });
  await admin.write(new TextEncoder().encode('{"v":"first"}'));
  const { link } = await admin.createInvite({ role: 'viewer' });
  const member = await Workspace.askToJoin({
    createRuntime: runtimeIn(join(base, 'bob-store')),
    link: `workspace://v1/${admin.id}`,
    folder: join(base, 'bob'),
    identitySeed: BOB_SEED,
    name: 'Bob',
    invite: decodeInvite(link.slice(link.indexOf('#invite=') + '#invite='.length)),
    bootstrap,
    timeoutMs: 60_000,
  });
  await until('the member to read', () => member.length >= 1);
  await member.close();
  // Nobody else is there from here on.
  await admin.close();
  await closesLackingARecord({ store: join(base, 'bob-store'), folder: join(base, 'bob'), bootstrap });
});

/** Opens Bob's workspace with a key delivery log one record longer than what he holds, which nobody sends him, and closes it: within seconds. */
async function closesLackingARecord({ store, folder, bootstrap }: { store: string; folder: string; bootstrap: CreateRuntimeOptions['bootstrap'] }): Promise<void> {
  let asked = false;
  const again = await Workspace.open({
    createRuntime: async (opts: CreateRuntimeOptions) => {
      const runtime = await runtimeIn(store)(opts);
      const openLog = runtime.openLog.bind(runtime);
      let opened = 0;
      runtime.openLog = async (key) => {
        const log = await openLog(key);
        // The key delivery log is the first it opens.
        if (opened++ > 0) return log;
        const length = log.length + 1;
        return new Proxy(log, {
          get(target, name) {
            if (name === 'length') return length;
            if (name === 'get') return (index: number) => (index < target.length ? target.get(index) : ((asked = true), new Promise<never>(() => {})));
            const value = Reflect.get(target, name, target) as unknown;
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      };
      return runtime;
    },
    folder,
    identitySeed: BOB_SEED,
    bootstrap,
  });
  await until('the member to read the record it lacks', () => asked, 10_000);
  await new Promise((r) => setTimeout(r, 1_000));
  let closed = false;
  void again.close().then(() => (closed = true));
  await until('the workspace to close', () => closed, 3_000);
}
