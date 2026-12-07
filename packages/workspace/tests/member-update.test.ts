// A member's copy of a format 2 workspace updates itself from a device that
// has the updated workspace, over a real swarm (a local test DHT): same
// folder, same documents, no new invite.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import {
  didFromSeed,
  encryptedLog,
  keyPairFromSeed,
  signWorkspaceAttestation,
  type CreateRuntimeOptions,
} from '@workspace.sh/p2p-runtime';
import { createBundle, createEnvelope, readBundleFolder, writeBundleFolder } from '@workspace.sh/portable-bootstrap';
import { FORMAT_VERSION } from '@workspace.sh/portable-bootstrap';
import { principalFromSeed } from '@workspace.sh/ucan-boundary';
import { NO_MEMBER_ONLINE, Workspace, refuseUpdate } from '../src/index.ts';

const require = createRequire(import.meta.url);
const enc = new TextEncoder();
const dec = new TextDecoder();
const ROOT_SEED = new Uint8Array(32).fill(31);
const BOB_SEED = new Uint8Array(32).fill(32);

const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: dir });

/** A format 2 workspace as the single-writer code wrote it, shared with Bob. */
async function writeFormat2(storage: string, folder: string, docs: string[]): Promise<void> {
  const runtime = await runtimeIn(storage)({ identitySeed: ROOT_SEED, swarm: false });
  const root = await principalFromSeed(ROOT_SEED);
  const k0 = new Uint8Array(32).fill(4);
  const rawData = await runtime.createLog();
  const keyDelivery = await runtime.createLog();
  const blobs = await runtime.createLog();
  const data = encryptedLog(rawData, k0);
  for (const d of docs) await data.append(enc.encode(d));
  const bundle = await createBundle({
    root,
    rootSecretKey: keyPairFromSeed(ROOT_SEED).secretKey,
    recipients: [],
    logs: { data: rawData.key, keyDelivery: keyDelivery.key, blobs: blobs.key },
  });
  bundle.manifest.formatVersion = 2;
  const { workspaceId, createdAt, topicId, logs } = bundle.manifest;
  bundle.attestation = signWorkspaceAttestation(
    { workspaceId, createdAt, formatVersion: 2, topicId, ...(logs ? { logs } : {}) },
    keyPairFromSeed(ROOT_SEED).secretKey,
  );
  const resource = `workspace://v1/${workspaceId}`;
  for (const did of [didFromSeed(ROOT_SEED), didFromSeed(BOB_SEED)]) {
    bundle.envelopes.push(await createEnvelope({ did, resource, key: k0 }, root));
  }
  await writeBundleFolder(bundle, folder);
  for (const key of [rawData.key, keyDelivery.key, blobs.key]) {
    await runtime.flushLogToDir!(key, join(folder, '.workspace', 'store', 'v1', key));
  }
  await runtime.close();
}

test('a member with a format 2 copy and no updated device in reach says so, and keeps its copy', { timeout: 60_000 }, async () => {
  const createTestnet = require('hyperdht/testnet.js');
  const testnet = await createTestnet(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-member-update-'));
  try {
    const folder = join(base, 'old.workspace');
    await writeFormat2(join(base, 'admin-store'), folder, ['first']);
    await assert.rejects(
      Workspace.open({
        createRuntime: runtimeIn(join(base, 'bob-store')),
        folder,
        identitySeed: BOB_SEED,
        bootstrap: testnet.bootstrap,
        updateTimeoutMs: 1_000,
      }),
      (e: Error) => e.message === NO_MEMBER_ONLINE,
    );
    assert.equal((await readBundleFolder(folder)).manifest.formatVersion, 2, 'still its own copy');
  } finally {
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  }
});

test('a member updates its own copy from the updated workspace, history kept, and can write', { timeout: 120_000 }, async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const testnet = await createTestnet(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-member-update-'));
  const closers: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const c of closers) await c().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });

  const adminFolder = join(base, 'admin.workspace');
  const bobFolder = join(base, 'bob.workspace');
  await writeFormat2(join(base, 'admin-store'), adminFolder, ['first', 'second']);
  // Bob's copy: the folder as it was shared, before the owner updated it.
  await cp(adminFolder, bobFolder, { recursive: true });
  const before = (await readBundleFolder(bobFolder)).manifest;

  const admin = await Workspace.open({
    createRuntime: runtimeIn(join(base, 'admin-store')),
    folder: adminFolder,
    identitySeed: ROOT_SEED,
    rootSeed: ROOT_SEED,
    bootstrap: testnet.bootstrap,
  });
  closers.push(() => admin.close());
  assert.equal((await readBundleFolder(adminFolder)).manifest.formatVersion, FORMAT_VERSION);

  const bob = await Workspace.open({
    createRuntime: runtimeIn(join(base, 'bob-store')),
    folder: bobFolder,
    identitySeed: BOB_SEED,
    bootstrap: testnet.bootstrap,
    updateTimeoutMs: 60_000,
  });
  closers.push(() => bob.close());

  const after = (await readBundleFolder(bobFolder)).manifest;
  assert.equal(after.formatVersion, FORMAT_VERSION);
  assert.equal(after.workspaceId, before.workspaceId);
  assert.equal(after.topicId, before.topicId);
  assert.equal(after.logs?.keyDelivery, before.logs?.keyDelivery);
  assert.notEqual(after.logs?.data, before.logs?.data, 'the data log is the new base');

  // The history comes across and Bob can write once the base has replicated.
  const deadline = Date.now() + 60_000;
  let seen: string[] = [];
  while (Date.now() < deadline) {
    seen = (await bob.entries()).map((e) => dec.decode(e));
    if (seen.length >= 2 && bob.writable) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.deepEqual(seen, ['first', 'second']);
  assert.equal(bob.writable, true);
  await bob.write(enc.encode('third, from Bob'));
});

test('only a newer manifest of the same workspace is an update', async () => {
  const root = await principalFromSeed(ROOT_SEED);
  const rootKey = keyPairFromSeed(ROOT_SEED).secretKey;
  const logs = { data: 'a'.repeat(64), keyDelivery: 'b'.repeat(64), blobs: 'c'.repeat(64) };
  const make = async (seed: Uint8Array, createdAt: number, format: number, over: Partial<typeof logs> = {}) => {
    const r = await principalFromSeed(seed);
    const bundle = await createBundle({
      root: r,
      rootSecretKey: keyPairFromSeed(seed).secretKey,
      recipients: [],
      createdAt,
      logs: { ...logs, ...over },
    });
    bundle.manifest.formatVersion = format;
    return bundle.manifest;
  };
  void root;
  void rootKey;
  const old = await make(ROOT_SEED, 1000, 2);
  assert.equal(refuseUpdate(old, await make(ROOT_SEED, 1000, 3, { data: 'd'.repeat(64) })), null);
  assert.ok(refuseUpdate(old, await make(ROOT_SEED, 1000, 2, { data: 'd'.repeat(64) })), 'not newer');
  assert.ok(refuseUpdate(await make(ROOT_SEED, 1000, 3), old), 'never back to an older format');
  assert.ok(refuseUpdate(old, await make(BOB_SEED, 1000, 3)), 'another workspace');
  assert.ok(refuseUpdate(old, await make(ROOT_SEED, 1000, 3, { keyDelivery: 'e'.repeat(64) })), 'more than the data log');
});
