// A long log's reply travels in parts (`wsEntriesMore`), so the thread that
// takes it in is never held for all of it. Through the real child.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { NodeTransport } from '@workspace.sh/p2p-runtime/ipc';
import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import { Workspace } from '../src/index.ts';
import { WorkspaceChild } from '../src/ipc/child.ts';
import { createWorkspace } from '../src/ipc/remote.node.ts';

const seed = new Uint8Array(32).fill(51), rootSeed = new Uint8Array(32).fill(52);
const entry = (n: number, size: number) => new TextEncoder().encode(JSON.stringify({ n, text: 'x'.repeat(size) }));
const numbers = (list: Uint8Array[]) => list.map((b) => (JSON.parse(new TextDecoder().decode(b)) as { n: number }).n);

test('a log of many parts is read whole and in order, and a short one in one', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'ws-parts-'));
  const asked: string[] = [];
  const send = NodeTransport.prototype.send;
  t.mock.method(NodeTransport.prototype, 'send', function (this: NodeTransport, ...args: Parameters<typeof send>) {
    asked.push(JSON.stringify(args).match(/wsEntries(Since|More)/)?.[0] ?? '');
    return send.apply(this, args);
  });
  const ws = await createWorkspace({ folder: join(base, 'A.workspace'), name: 'A', storage: join(base, 'store'), rootSeed, identitySeed: seed, bootstrap: [] });
  try {
    await ws.write(entry(0, 10));
    asked.length = 0;
    const short = await ws.entriesSince(0);
    assert.deepEqual(asked.filter(Boolean), ['wsEntriesSince']);
    // One alone is more than a part holds: it still comes.
    for (let n = 1; n < 12; n++) await ws.write(entry(n, n === 5 ? 600_000 : 100_000));
    asked.length = 0;
    const r = await ws.entriesSince(short.length, short.epoch);
    assert.deepEqual(numbers(r.entries.map((e) => e.bytes)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    assert.deepEqual(r.entries.map((e) => e.i), [...r.entries.keys()].map((k) => k + r.length - 11), 'each with its block');
    assert.ok(asked.filter((m) => m === 'wsEntriesMore').length >= 5, 'in parts');
  } finally {
    await ws.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('the parts are of the reply as it was made, each given once, to the one who asked, and none after closing', async () => {
  const base = mkdtempSync(join(tmpdir(), 'ws-parts-'));
  const folder = join(base, 'A.workspace'), storage = join(base, 'store');
  const made = await Workspace.create({ createRuntime, folder, name: 'A', storage, identitySeed: seed, rootSeed, bootstrap: [] });
  for (let n = 0; n < 6; n++) await made.write(entry(n, 200_000));
  await made.close();
  const replies = new Map<number, any>();
  const child = new WorkspaceChild((line) => {
    for (const l of line.split('\n').filter(Boolean)) {
      const m = JSON.parse(l);
      if (typeof m.id === 'number') replies.set(m.id, m);
    }
  }, { bootstrap: [] });
  let id = 0;
  const call = async (params: object) => {
    await child.feed(JSON.stringify({ id: ++id, params }) + '\n');
    return replies.get(id);
  };
  try {
    const open = { method: 'wsOpen', folder, storage, identitySeedHex: Buffer.from(seed).toString('hex') };
    const a = (await call(open)).result.handle, b = (await call(open)).result.handle;
    const first = (await call({ method: 'wsEntriesSince', handle: a, from: 0 })).result;
    const got = [...first.entries];
    // Written between two parts: not in this reply, and the next read starts at it.
    await call({ method: 'wsWrite', handle: a, entryHex: Buffer.from(entry(6, 10)).toString('hex') });
    assert.equal((await call({ method: 'wsEntriesMore', handle: b, more: first.more })).ok, false, 'another handle’s');
    for (let more = first.more; more !== undefined; ) {
      const part = (await call({ method: 'wsEntriesMore', handle: a, more })).result;
      assert.equal((await call({ method: 'wsEntriesMore', handle: a, more })).ok, false, 'given once');
      got.push(...part.entries);
      more = part.more;
    }
    const bytes = (e: { b64: string }) => new Uint8Array(Buffer.from(e.b64, 'base64'));
    assert.deepEqual(numbers(got.map(bytes)), [0, 1, 2, 3, 4, 5]);
    const next = (await call({ method: 'wsEntriesSince', handle: a, from: first.length, epoch: first.epoch })).result;
    assert.equal(next.from, first.length);
    assert.deepEqual(numbers(next.entries.map(bytes)), [6]);

    // What a reader holds is rewritten from block 3 while a reply travels: the reply is as it was made, whole, and the
    // next read starts at the rewrite.
    const ws = (child as unknown as { workspaces: Map<string, { rewritten(from: number): void }> }).workspaces.get(a)!;
    let part = (await call({ method: 'wsEntriesSince', handle: a, from: 0 })).result;
    const { epoch, length } = part;
    const whole = [...part.entries];
    ws.rewritten(3);
    while (part.more !== undefined) {
      part = (await call({ method: 'wsEntriesMore', handle: a, more: part.more })).result;
      whole.push(...part.entries);
    }
    assert.deepEqual(numbers(whole.map(bytes)), [0, 1, 2, 3, 4, 5, 6]);
    const after = (await call({ method: 'wsEntriesSince', handle: a, from: length, epoch })).result;
    assert.equal(after.from, 3);
    assert.equal(after.length, length);

    const again = (await call({ method: 'wsEntriesSince', handle: b, from: 0 })).result;
    const { partsLeft } = child as unknown as { partsLeft: Map<number, { handle: string }> };
    const keptFor = (handle: string) => [...partsLeft.values()].filter((rest) => rest.handle === handle).length;
    assert.equal(keptFor(b), 1);
    await call({ method: 'wsClose', handle: b });
    assert.equal(keptFor(b), 0, 'nothing kept for it');
    assert.equal((await call({ method: 'wsEntriesMore', handle: b, more: again.more })).ok, false);
  } finally {
    await child.closeAll().catch(() => {});
    rmSync(base, { recursive: true, force: true });
  }
});
