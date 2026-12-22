// Files over a real network: any member can supply every file the log has,
// also one it had in its folder already and never had to fetch.

import { test } from 'node:test';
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

test('a member whose folder already had a file supplies it to another, the Owner offline', { timeout: 180_000 }, async (t) => {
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
