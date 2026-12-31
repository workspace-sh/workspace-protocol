// Held changes between two devices over a real network: what one breaks outside
// the app never reaches the other unasked, and a removal that arrives waits for
// the person here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import type { CreateRuntimeOptions } from '@workspace.sh/p2p-runtime';
import { Workspace } from '../src/index.ts';
import type { SyncFilesResult, TrackedFile } from '../src/files-types.ts';

const require = createRequire(import.meta.url);
const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: dir });

const ACTION = 'Trip.assets/actions/tea.edn';
const GOOD = '{:id :tea :fn (fn [request env ctx] {:show "ready"})}\n';
const NOTE = 'Tea: <!--[kept tea]-->ready<!--[kept/end]-->\n';

/** The file entries of a log, as an app folds them. */
function fold(entries: Uint8Array[]) {
  const live = new Map<string, TrackedFile['ref']>();
  const seen: Record<string, string[]> = {};
  for (const bytes of entries) {
    const e = JSON.parse(new TextDecoder().decode(bytes)) as { op: string; path: string; blob: TrackedFile['ref'] };
    if (e.op === 'file') {
      live.set(e.path, e.blob);
      (seen[e.path] ??= []).push(e.blob.id);
    } else if (e.op === 'del') live.delete(e.path);
  }
  return { live: [...live].map(([path, ref]) => ({ path, ref })), seen, textExtensions: ['.md'] };
}

/** A device as an app runs it: a pass, with what it found recorded in the log. */
function device(ws: Workspace, folder: string) {
  const at = (path: string) => join(folder, path);
  const pass = async (): Promise<SyncFilesResult> => {
    const result = await ws.syncFiles(fold(await ws.entries()));
    const record = (entry: object, path: string) => ws.write(new TextEncoder().encode(JSON.stringify({ v: 2, ...entry, updatedAt: Date.now(), tier: 'public' })), { paths: [path] });
    for (const file of result.added) await record({ op: 'file', path: file.path, blob: file.ref }, file.path);
    for (const path of result.deleted) await record({ op: 'del', path }, path);
    return result;
  };
  return {
    ws,
    pass,
    put: (path: string, text: string) => {
      mkdirSync(dirname(at(path)), { recursive: true });
      writeFileSync(at(path), text);
    },
    remove: (path: string) => rmSync(at(path)),
    read: (path: string) => (existsSync(at(path)) ? readFileSync(at(path), 'utf8') : null),
    /** Passes until `done`, as the app runs them when something changes. */
    async until(what: string, done: (result: SyncFilesResult) => boolean, ms = 60_000) {
      const end = Date.now() + ms;
      for (;;) {
        const result = await pass();
        if (done(result)) return result;
        assert.ok(Date.now() < end, `timed out: ${what}`);
        await new Promise((r) => setTimeout(r, 500));
      }
    },
  };
}

test('a broken action is held on the device it happens on, and resolved for both', { timeout: 300_000 }, async (t) => {
  const testnet = await require('hyperdht/testnet.js')(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-conflicts-'));
  const bootstrap = testnet.bootstrap;
  const open: Workspace[] = [];
  t.after(async () => {
    for (const ws of open) await ws.close().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const { decodeInvite } = await import('@workspace.sh/portable-bootstrap');
  const admin = await Workspace.create({ createRuntime: runtimeIn(join(base, 'a-store')), folder: join(base, 'a'), rootSeed: new Uint8Array(32).fill(61), bootstrap });
  open.push(admin);
  const link = (await admin.createInvite({ role: 'editor' })).link;
  const member = await Workspace.askToJoin({
    createRuntime: runtimeIn(join(base, 'b-store')),
    link: `workspace://v1/${admin.id}`,
    folder: join(base, 'b'),
    identitySeed: new Uint8Array(32).fill(62),
    name: 'b',
    invite: decodeInvite(link.slice(link.indexOf('#invite=') + '#invite='.length)),
    bootstrap,
    timeoutMs: 60_000,
  });
  open.push(member);
  const end = Date.now() + 60_000;
  while (!member.writable) {
    assert.ok(Date.now() < end, 'the member can write');
    await new Promise((r) => setTimeout(r, 100));
  }
  const a = device(admin, join(base, 'a'));
  const b = device(member, join(base, 'b'));

  // Both hold the note and its action. The documents' own write-out is the app's.
  a.put('Trip.md', NOTE);
  a.put(ACTION, GOOD);
  await a.pass();
  b.put('Trip.md', NOTE);
  await b.until('the action to reach the member', () => b.read(ACTION) === GOOD);

  // Removed outside the app on one: held there, and the other never hears.
  a.remove(ACTION);
  await a.until('the removal to be held', (r) => r.conflicts.some((c) => c.kind === 'removed' && c.from === 'here'));
  await b.pass();
  assert.equal(b.read(ACTION), GOOD);
  assert.equal(fold(await member.entries()).live.length, 1, 'nothing was shared');
  await a.ws.resolveFileConflict(ACTION, 'put-back');
  await a.pass();
  assert.equal(a.read(ACTION), GOOD);

  // Removed for everyone on one: the other holds it, its document still naming it.
  b.remove(ACTION);
  await b.until('the removal to be held', (r) => r.conflicts.length === 1);
  await b.ws.resolveFileConflict(ACTION, 'remove');
  await b.pass();
  const arrived = await a.until('the removal to arrive', (r) => r.conflicts.some((c) => c.from === 'elsewhere'));
  assert.equal(arrived.conflicts[0]!.kind, 'removed');
  assert.equal(a.read(ACTION), GOOD, 'kept until the person says');

  // Put back where it arrived: the action returns to the device that removed it.
  await a.ws.resolveFileConflict(ACTION, 'put-back');
  await a.pass();
  await b.until('the action to come back', () => b.read(ACTION) === GOOD);
  assert.deepEqual(await a.ws.fileConflicts(), []);
  assert.deepEqual(await b.ws.fileConflicts(), []);

  // And removed for everyone from where it arrived.
  b.remove(ACTION);
  await b.until('the removal to be held', (r) => r.conflicts.length === 1);
  await b.ws.resolveFileConflict(ACTION, 'remove');
  await b.pass();
  await a.until('the removal to arrive', (r) => r.conflicts.length === 1);
  await a.ws.resolveFileConflict(ACTION, 'remove');
  await a.pass();
  assert.equal(a.read(ACTION), null);
  assert.deepEqual(await a.ws.fileConflicts(), []);
});
