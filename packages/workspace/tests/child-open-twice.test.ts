// Opening a workspace that this child already has open (#624).
//
// A second wsOpen of the same store used to build a second runtime on it,
// which RocksDB refuses: "File descriptor could not be locked". It now shares
// the open workspace, and the store is released only when the last handle
// closes. Against the real Node runtime and store, not a fake: the fake shares
// one in-memory store and would never hit the lock.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import { WorkspaceChild } from '../src/ipc/child.ts';
import { Workspace } from '../src/index.ts';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

test('a second open of the same workspace shares it, and the store is freed only when the last handle closes', async () => {
  const base = mkdtempSync(join(tmpdir(), 'ws-open-twice-'));
  const folder = join(base, 'A.workspace'), storage = join(base, 'store');
  const seed = new Uint8Array(32).fill(41);
  let child: WorkspaceChild | undefined;
  try {
    const made = await Workspace.create({ createRuntime, folder, name: 'A', storage, identitySeed: seed, rootSeed: new Uint8Array(32).fill(42), bootstrap: [] });
    await made.close();

    const replies = new Map<number, { ok: boolean; result?: any; error?: { message: string } }>();
    const running = new WorkspaceChild((line) => {
      for (const l of line.split('\n').filter(Boolean)) {
        const m = JSON.parse(l);
        if (typeof m.id === 'number') replies.set(m.id, m);
      }
    }, { bootstrap: [] });
    child = running;
    let id = 0;
    const call = async (params: object) => {
      const n = ++id;
      await running.feed(JSON.stringify({ id: n, params }) + '\n');
      return replies.get(n)!;
    };
    const open = { method: 'wsOpen', folder, storage, identitySeedHex: hex(seed) };

    const first = await call(open);
    const second = await call(open);
    assert.equal(first.ok, true, first.error?.message);
    assert.equal(second.ok, true, `the second open failed: ${second.error?.message}`);
    assert.notEqual(first.result.handle, second.result.handle, 'each open gets its own handle');

    // One holder lets go: the other still works.
    assert.equal((await call({ method: 'wsClose', handle: first.result.handle })).ok, true);
    const entries = await call({ method: 'wsEntries', handle: second.result.handle });
    assert.equal(entries.ok, true, `the remaining handle stopped working: ${entries.error?.message}`);
    // And the store is still held: the first close did not close it underneath.
    const intruder = await Workspace.open({ createRuntime, folder, storage, identitySeed: seed, bootstrap: [] }).then(
      async (ws) => { await ws.close(); return 'opened'; },
      (e: Error) => e.message,
    );
    assert.match(intruder, /could not be locked/, 'closing one handle closed the store the other still holds');

    // Last holder lets go: the store is released, so it opens again elsewhere.
    assert.equal((await call({ method: 'wsClose', handle: second.result.handle })).ok, true);
    const again = await Workspace.open({ createRuntime, folder, storage, identitySeed: seed, bootstrap: [] });
    await again.close();
  } finally {
    // Whatever failed, nothing is left holding the store or the process open.
    await child?.closeAll().catch(() => {});
    rmSync(base, { recursive: true, force: true });
  }
});

/** A child whose replies can be awaited by request id. */
function replyingChild() {
  const replies = new Map<number, { ok: boolean; result?: any; error?: { message: string } }>();
  const waiting = new Map<number, () => void>();
  const child = new WorkspaceChild((line) => {
    for (const l of line.split('\n').filter(Boolean)) {
      const m = JSON.parse(l);
      if (typeof m.id !== 'number') continue;
      replies.set(m.id, m);
      waiting.get(m.id)?.();
    }
  }, { bootstrap: [] });
  const reply = (id: number) =>
    replies.has(id)
      ? Promise.resolve(replies.get(id)!)
      : new Promise<{ ok: boolean; result?: any; error?: { message: string } }>((resolve) => {
          waiting.set(id, () => resolve(replies.get(id)!));
        });
  return { child, replies, reply };
}

const chunkOf = (...requests: Array<[number, object]>) =>
  requests.map(([id, params]) => JSON.stringify({ id, params }) + '\n').join('');

test('two opens of one store in the same chunk share it', async () => {
  const base = mkdtempSync(join(tmpdir(), 'ws-open-chunk-'));
  const folder = join(base, 'A.workspace'), storage = join(base, 'store');
  const seed = new Uint8Array(32).fill(43);
  const { child, replies } = replyingChild();
  try {
    const made = await Workspace.create({ createRuntime, folder, name: 'A', storage, identitySeed: seed, bootstrap: [] });
    await made.close();
    const open = { method: 'wsOpen', folder, storage, identitySeedHex: hex(seed) };
    await child.feed(chunkOf([1, open], [2, open]));
    assert.equal(replies.get(1)?.ok, true, replies.get(1)?.error?.message);
    assert.equal(replies.get(2)?.ok, true, replies.get(2)?.error?.message);
    assert.notEqual(replies.get(1)?.result.handle, replies.get(2)?.result.handle);
  } finally {
    await child.closeAll().catch(() => {});
    rmSync(base, { recursive: true, force: true });
  }
});

test('an open waiting on the network does not hold back the next in its chunk', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'ws-open-slow-'));
  const slowFolder = join(base, 'Slow.workspace');
  const folder = join(base, 'B.workspace'), storage = join(base, 'store');
  const seed = new Uint8Array(32).fill(47);
  const { child, reply, replies } = replyingChild();
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  try {
    const made = await Workspace.create({ createRuntime, folder, name: 'B', storage, identitySeed: seed, bootstrap: [] });
    await made.close();
    const realOpen = Workspace.open.bind(Workspace);
    t.mock.method(Workspace, 'open', async (opts: Parameters<typeof Workspace.open>[0]) => {
      if (opts.folder !== slowFolder) return realOpen(opts);
      await released;
      throw new Error('no member online');
    });
    const feeding = child.feed(chunkOf(
      [1, { method: 'wsOpen', folder: slowFolder, storage: join(base, 'slow-store'), identitySeedHex: hex(seed) }],
      [2, { method: 'wsOpen', folder, storage, identitySeedHex: hex(seed) }],
    ));
    const second = await reply(2);
    assert.equal(second.ok, true, second.error?.message);
    assert.equal(replies.has(1), false, 'the slow open is still waiting');
    release();
    await feeding;
    assert.equal(replies.get(1)?.ok, false);
    assert.match(replies.get(1)?.error?.message ?? '', /no member online/);
  } finally {
    release();
    await child.closeAll().catch(() => {});
    rmSync(base, { recursive: true, force: true });
  }
});
