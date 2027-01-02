// Multi-writer bases (Autobase) on the Node runtime: workspace-sh/workspace docs/internal/multi-writer-plan.md P1.
//
// The apply here is a small stand-in for the workspace's: the first writer
// (the base's key) is the admin, and only its `add`/`remove` blocks change
// who writes. Everything else is data, appended to the view as it came.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { NodeRuntime } from '../src/runtime.node.ts';
import type { BaseApply, BaseOptions, MultiLog } from '../src/types.ts';

const require = createRequire(import.meta.url);
const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
const dec = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b));
const KEY = new Uint8Array(32).fill(7);

function options(): BaseOptions {
  let admin: string | null = null;
  const apply: BaseApply = async (nodes, { data: view }, host) => {
    for (const node of nodes) {
      if (node.value === null) continue;
      admin ??= node.from; // the first writer's first block: the admin's
      const v = dec(node.value);
      if (v.t === 'add' || v.t === 'remove') {
        if (node.from !== admin) continue;
        if (v.t === 'add') await host.addWriter(v.key, { indexer: false });
        else await host.removeWriter(v.key);
        continue;
      }
      await view.append(enc({ ...v, from: node.from }));
    }
  };
  return { encryptionKey: KEY, apply };
}

async function fresh(opts: { swarm?: boolean; bootstrap?: Array<{ host: string; port: number }> } = {}) {
  const r = new NodeRuntime({ storage: ':memory:', swarm: opts.swarm ?? false, bootstrap: opts.bootstrap });
  await r.ready();
  return r;
}

async function until(f: () => boolean | Promise<boolean>, bases: MultiLog[], ms = 8000, label = 'condition') {
  const start = Date.now();
  while (!(await f())) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${label}`);
    for (const b of bases) await b.update();
    await new Promise(r => setTimeout(r, 50));
  }
}

async function view(base: MultiLog): Promise<Array<Record<string, unknown>>> {
  const out = [];
  for (let i = 0; i < base.length; i++) out.push(dec(await base.get(i)));
  return out;
}

async function pair(t: { after: (f: () => Promise<void>) => void }) {
  const ra = await fresh();
  const rb = await fresh();
  const a = await ra.createBase(options());
  const b = await rb.openBase(a.key, options());
  t.after(async () => {
    await ra.close();
    await rb.close();
  });
  return { ra, rb, a, b };
}

test('the creator writes, a writer it adds writes, and both see the same view', async t => {
  const { ra, rb, a, b } = await pair(t);
  assert.equal(a.writable, true);
  assert.equal(b.writable, false);
  const stop = ra.__pipeReplicate(rb);
  t.after(stop);

  await a.append(enc({ t: 'put', path: 'a.md' }));
  await a.append(enc({ t: 'add', key: b.localWriterKey }));
  await until(() => b.writable, [a, b], 8000, 'b writable');
  await b.append(enc({ t: 'put', path: 'b.md' }));
  await until(async () => a.length === 2 && b.length === 2, [a, b], 8000, 'both views');

  assert.deepEqual(await view(a), await view(b));
  assert.deepEqual((await view(a)).map(r => r.path).sort(), ['a.md', 'b.md']);
});

test('a block adding a writer counts only from the admin', async t => {
  const { ra, rb, a, b } = await pair(t);
  const rc = await fresh();
  const c = await rc.openBase(a.key, options());
  t.after(() => rc.close());
  const stopAB = ra.__pipeReplicate(rb);
  const stopAC = ra.__pipeReplicate(rc);
  t.after(stopAB);
  t.after(stopAC);

  await a.append(enc({ t: 'add', key: b.localWriterKey }));
  await until(() => b.writable, [a, b], 8000, 'b writable');
  // B is a writer, but not the admin: its "add C" changes nothing.
  await b.append(enc({ t: 'add', key: c.localWriterKey }));
  await b.append(enc({ t: 'put', path: 'after-add.md' }));
  await until(() => a.length === 1 && c.length === 1, [a, b, c], 8000, 'b’s put everywhere');
  await new Promise(r => setTimeout(r, 500));
  for (const x of [a, b, c]) await x.update();
  assert.equal(c.writable, false);
  assert.deepEqual((await view(a)).map(r => r.path), ['after-add.md']);
});

test('a removed writer’s later blocks do not land', async t => {
  const { ra, rb, a, b } = await pair(t);
  const stop = ra.__pipeReplicate(rb);
  t.after(stop);

  await a.append(enc({ t: 'add', key: b.localWriterKey }));
  await until(() => b.writable, [a, b], 8000, 'b writable');
  await b.append(enc({ t: 'put', path: 'before.md' }));
  await until(() => a.length === 1, [a, b], 8000, 'before.md');

  await a.append(enc({ t: 'remove', key: b.localWriterKey }));
  await until(() => !b.writable, [a, b], 8000, 'b unwritable');
  await b.append(enc({ t: 'put', path: 'after.md' }), { optimistic: true }).catch(() => {});
  await new Promise(r => setTimeout(r, 800));
  await a.update();
  assert.deepEqual((await view(a)).map(r => r.path), ['before.md']);
});

test('blocks written offline land when the writers meet again', async t => {
  const { ra, rb, a, b } = await pair(t);
  let stop = ra.__pipeReplicate(rb);
  await a.append(enc({ t: 'add', key: b.localWriterKey }));
  await until(() => b.writable, [a, b], 8000, 'b writable');
  await stop();

  await a.append(enc({ t: 'put', path: 'shared.md', by: 'a' }));
  await b.append(enc({ t: 'put', path: 'shared.md', by: 'b' }));
  await b.append(enc({ t: 'put', path: 'only-b.md' }));

  stop = ra.__pipeReplicate(rb);
  t.after(stop);
  await until(async () => a.length === 3 && b.length === 3, [a, b], 10000, 'converged');
  await new Promise(r => setTimeout(r, 300));
  for (const x of [a, b]) await x.update();
  assert.deepEqual(await view(a), await view(b));
});

test('a writer whose view is reordered as it meets another is told where, and what is signed is final', async t => {
  const { ra, rb, a, b } = await pair(t);
  let stop = ra.__pipeReplicate(rb);
  await a.append(enc({ t: 'add', key: b.localWriterKey }));
  await until(() => b.writable, [a, b], 8000, 'b writable');
  await stop();

  // Written apart: each view holds its own block where the merged log may put the other's.
  await a.append(enc({ t: 'put', path: 'a.md' }));
  await b.append(enc({ t: 'put', path: 'b.md' }));
  const rewrites: number[] = [];
  const held = b.length;
  b.on('truncate', to => rewrites.push(to));

  stop = ra.__pipeReplicate(rb);
  t.after(stop);
  await until(async () => a.length === 2 && b.length === 2, [a, b], 10000, 'converged');
  await new Promise(r => setTimeout(r, 300));
  for (const x of [a, b]) await x.update();
  assert.deepEqual(await view(a), await view(b));
  // The merge put a's block first: b's view changed under what it held, and said from where.
  assert.notDeepEqual((await view(b)).slice(0, held), [{ t: 'put', path: 'b.md', from: b.localWriterKey }]);
  assert.ok(rewrites.length > 0 && Math.min(...rewrites) < held, `b was told where its view was rewritten (${rewrites})`);
  for (const x of [a, b]) {
    assert.equal(typeof x.signedLength, 'number');
    assert.ok(x.signedLength! <= x.length);
  }
});

test('a base replicates over the swarm, writers announced', async t => {
  const createTestnet = require('hyperdht/testnet.js');
  const testnet = await createTestnet(3);
  t.after(() => testnet.destroy());
  const ra = await fresh({ swarm: true, bootstrap: testnet.bootstrap });
  const rb = await fresh({ swarm: true, bootstrap: testnet.bootstrap });
  t.after(async () => {
    await ra.close();
    await rb.close();
  });
  const a = await ra.createBase(options());
  const b = await rb.openBase(a.key, options());
  const topic = a.key; // any 32-byte topic both join
  await ra.joinTopic(topic);
  await rb.joinTopic(topic);

  await a.append(enc({ t: 'add', key: b.localWriterKey }));
  await until(() => b.writable, [a, b], 15000, 'b writable over the swarm');
  await b.append(enc({ t: 'put', path: 'from-b.md' }));
  // The admin never opened B's core by key: it learns of it from the wakeup.
  await until(() => a.length === 1, [a, b], 15000, 'b’s block at a');
  assert.equal((await view(a))[0]!.path, 'from-b.md');
});

test('a block read while the base has it off its view for a moment is read once it is back', async t => {
  const runtime = new NodeRuntime({ swarm: false });
  await runtime.ready();
  t.after(() => runtime.close());
  const base = await runtime.createBase(options());
  await base.append(enc({ t: 'put', path: 'a.md' }));
  await base.update();
  const { view } = (base as unknown as { base: { view: { data: { get(i: number, o?: object): Promise<Uint8Array | null> } } } }).base;
  // Asked for between the two, nobody has it to give: that request is never answered.
  const { get } = view.data;
  let gone = true;
  view.data.get = async (i, o) => (!gone ? get.call(view.data, i, o) : (o as { wait?: boolean } | undefined)?.wait === false ? null : new Promise(() => {}));
  const read = base.get(0);
  await new Promise((r) => setTimeout(r, 20));
  gone = false;
  await base.append(enc({ t: 'put', path: 'b.md' }));
  assert.match(new TextDecoder().decode(await read), /a\.md/);
});

test('a device that comes back with a new store writes, and what it wrote with the old one stays', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'base-back-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ra = await fresh();
  t.after(() => ra.close());
  const a = await ra.createBase(options());
  // The same device each time: its identity outlives its store.
  const as = async (store: string) => {
    const r = new NodeRuntime({ storage: join(dir, store), swarm: false, identitySeed: new Uint8Array(32).fill(6) });
    await r.ready();
    const b = await r.openBase(a.key, options());
    return { r, b, key: b.localWriterKey };
  };
  const before = await as('old');
  await a.append(enc({ t: 'add', key: before.key }));
  const off = ra.__pipeReplicate(before.r);
  await until(() => before.b.writable, [a, before.b], 8000, 'it to be a writer');
  await before.b.append(enc({ t: 'put', path: 'before.md' }));
  await until(() => a.length === 1, [a, before.b], 8000, 'its first block to arrive');
  await off();
  await before.r.close();

  // Opened again as it was, it goes on with the log it has.
  const same = await as('old');
  assert.equal(same.key, before.key);
  await same.r.close();

  const back = await as('new');
  t.after(() => back.r.close());
  assert.notEqual(back.key, before.key, 'a log of its own, not a second start of the old one');
  await a.append(enc({ t: 'add', key: back.key }));
  t.after(ra.__pipeReplicate(back.r));
  await until(() => back.b.writable, [a, back.b], 8000, 'it to be a writer again');
  await back.b.append(enc({ t: 'put', path: 'after.md' }));
  for (const b of [a, back.b]) {
    await until(() => b.length === 2, [a, back.b], 8000, 'both to have both');
    assert.deepEqual((await view(b)).map(r => r.path), ['before.md', 'after.md']);
  }
});

test('the creator is still a writer after its runtime restarts', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const storage = mkdtempSync(join(tmpdir(), 'base-restart-'));
  t.after(() => rmSync(storage, { recursive: true, force: true }));
  const seed = new Uint8Array(32).fill(5);

  const r1 = new NodeRuntime({ storage, swarm: false, identitySeed: seed });
  await r1.ready();
  const a = await r1.createBase(options());
  const key = a.key;
  await a.append(enc({ t: 'put', path: 'before.md' }));
  await r1.close();

  const r2 = new NodeRuntime({ storage, swarm: false, identitySeed: seed });
  await r2.ready();
  t.after(() => r2.close());
  const again = await r2.openBase(key, options());
  await again.update();
  assert.equal(again.localWriterKey, key, 'the same writer core');
  assert.equal(again.writable, true);
  await again.append(enc({ t: 'put', path: 'after.md' }));
  await again.update();
  assert.deepEqual((await view(again)).map(r => r.path), ['before.md', 'after.md']);
});

test('a newcomer gets the whole record from a member that never read it, with the creator gone', async t => {
  const { ra, rb, a, b } = await pair(t);
  const N = 400;
  for (let i = 0; i < N; i++) await a.append(enc({ t: 'put', path: `${i}.md` }));
  await until(() => a.length === N && a.signedLength === N, [a], 8000, 'the creator to sign its view');

  // Replicating starts after B opened, so B jumps to the signed view: it learns the length and holds almost none of it.
  const stopAB = ra.__pipeReplicate(rb);
  t.after(stopAB);
  await until(() => b.length === N, [b], 8000, 'B to learn the record');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const base = (b as any).base;
  const missing = async () => {
    // Between two states as it jumps, the base has no system for an instant: not there yet, so not all held.
    if (base.system === null) return 1;
    let n = 0;
    for (const core of [base.view.data, base.view.system, base.system.core]) for (let i = 0; i < core.length; i++) if (!(await core.has(i))) n++;
    return n;
  };
  const end = Date.now() + 5000;
  while ((await missing()) > 0 && Date.now() < end) await new Promise(r => setTimeout(r, 50));
  assert.equal(await missing(), 0, 'B holds every block without anyone reading it');
  await stopAB();
  await ra.close();

  const rc = await fresh();
  t.after(() => rc.close());
  const c = await rc.openBase(a.key, options());
  t.after(rb.__pipeReplicate(rc));
  await until(() => c.length === N, [c], 8000, 'C to learn the record');
  const all = await Promise.race([view(c), new Promise<null>(r => setTimeout(() => r(null), 8000))]);
  assert.equal(all?.length, N, 'C reads all of it from B');
});
