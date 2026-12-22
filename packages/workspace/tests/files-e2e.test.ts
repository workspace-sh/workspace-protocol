// Files over a real network: any member can supply every file the log has,
// also one it had in its folder already and never had to fetch.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import type { CreateRuntimeOptions } from '@workspace.sh/p2p-runtime';
import { Workspace } from '../src/index.ts';

const require = createRequire(import.meta.url);
const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: dir });

/** An Owner's workspace on a test network, and a way to join editors to it. */
async function setUp(t: TestContext) {
  const testnet = await require('hyperdht/testnet.js')(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-files-'));
  const bootstrap = testnet.bootstrap;
  const open = new Set<Workspace>();
  const close = async (ws: Workspace) => { if (open.delete(ws)) await ws.close(); };
  t.after(async () => {
    for (const ws of [...open]) await close(ws).catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const { decodeInvite } = await import('@workspace.sh/portable-bootstrap');
  const admin = await Workspace.create({ createRuntime: runtimeIn(join(base, 'a-store')), folder: join(base, 'a'), rootSeed: new Uint8Array(32).fill(51), bootstrap });
  open.add(admin);
  const joined = async (name: string, seed: number) => {
    const link = (await admin.createInvite({ role: 'editor' })).link;
    const ws = await Workspace.askToJoin({
      createRuntime: runtimeIn(join(base, `${name}-store`)),
      link: `workspace://v1/${admin.id}`,
      folder: join(base, name),
      identitySeed: new Uint8Array(32).fill(seed),
      name,
      invite: decodeInvite(link.slice(link.indexOf('#invite=') + '#invite='.length)),
      bootstrap,
      timeoutMs: 60_000,
    });
    open.add(ws);
    return ws;
  };
  return { admin, base, joined, close };
}

test('a file whose stored copy no device online has is stored again by a member that has the file', { timeout: 240_000 }, async (t) => {
  const { admin, base, joined, close } = await setUp(t);
  const picture = new Uint8Array(200_000).map((_, i) => (i * 17) % 251);
  const ref = await admin.writeBlob(picture);
  const input = { live: [{ path: 'p.jpg', ref }, { path: 'copy.jpg', ref }], seen: { 'p.jpg': [ref.id], 'copy.jpg': [ref.id] }, textExtensions: ['.md'] };
  const has = await joined('has', 52);
  const wants = await joined('wants', 53);
  await writeFile(join(base, 'has', 'p.jpg'), picture);
  await writeFile(join(base, 'has', 'copy.jpg'), picture);
  const end = Date.now() + 60_000;
  while (!has.writable) {
    assert.ok(Date.now() < end, 'the member can write');
    await new Promise((r) => setTimeout(r, 100));
  }
  // Gone for good, before any member asked for the file's chunks.
  await close(admin);

  const first = await has.syncFiles(input);
  assert.equal(first.storedAgain.length, 0, 'the stored copy is given time to arrive');
  let again = first;
  while (again.storedAgain.length === 0) {
    assert.ok(again.againInMs !== undefined, 'the pass says when to look again');
    await new Promise((r) => setTimeout(r, again.againInMs));
    again = await has.syncFiles(input);
  }
  assert.deepEqual(again.storedAgain.map((f) => f.path).sort(), ['copy.jpg', 'p.jpg'], 'every place it is used');
  const stored = again.storedAgain[0]!;
  assert.deepEqual(again.storedAgain[1]!.ref, stored.ref, 'its content stored once');
  assert.equal(stored.ref.id, ref.id, 'the same content');
  assert.notEqual(stored.ref.log, ref.log, 'in this member\u2019s own log');
  assert.equal((await has.syncFiles(input)).storedAgain.length, 0, 'once');

  const now = { ...input, live: again.storedAgain };
  assert.equal((await wants.syncFiles(now)).fetched, 2);
  assert.deepEqual(new Uint8Array(await readFile(join(base, 'wants', 'p.jpg'))), picture);
});

test('a member whose folder already had a file supplies it to another, the Owner offline', { timeout: 180_000 }, async (t) => {
  const { admin, base, joined, close } = await setUp(t);
  const picture = new Uint8Array(200_000).map((_, i) => (i * 31) % 251);
  const ref = await admin.writeBlob(picture);
  const input = { live: [{ path: 'p.jpg', ref }], seen: { 'p.jpg': [ref.id] }, textExtensions: ['.md'] };
  const has = await joined('has', 52);
  const wants = await joined('wants', 53);
  await writeFile(join(base, 'has', 'p.jpg'), picture);
  assert.equal((await has.syncFiles(input)).fetched, 0, 'nothing to write: it has the file');
  await new Promise((r) => setTimeout(r, 4_000));
  await close(admin);

  assert.equal((await wants.syncFiles(input)).fetched, 1, 'supplied by the member alone');
  assert.deepEqual(new Uint8Array(await readFile(join(base, 'wants', 'p.jpg'))), picture);
});
