// The values store on real cores (src/values-store.ts): what is cleared is
// gone from every byte of the store and the folder, the rest stays, and a
// device lends its values only once it has heard what was erased.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { NodeRuntime } from '../src/runtime.node.ts';
import type { BaseApply, MultiLog, ValueRange, ValuesLog, ValuesStore } from '../src/types.ts';
import { MAX_VALUE_BLOCK_BYTES, mergeRanges, proofDepth } from '../src/values-store.ts';
import { filesHolding } from './helpers/bytes.ts';

const KEY = new Uint8Array(32).fill(7);
const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
const dec = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b)) as Record<string, unknown>;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The log here says `put` (where a value is) and `erase` (that it is gone); its first writer adds the others. */
const apply: BaseApply = async (nodes, { data }, host) => {
  for (const node of nodes) {
    if (node.value === null) continue;
    const v = dec(node.value);
    if (v.add) await host.addWriter(v.add as string, { indexer: false });
    else await data.append(node.value);
  }
};

interface Device {
  runtime: NodeRuntime;
  base: MultiLog;
  values: ValuesStore;
  storage: string;
  folder: string;
  /** How many times it cleared what its log says to. */
  settles: number;
  close(): Promise<void>;
}

async function folderFor(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'values-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function device(t: TestContext, root: string, name: string, baseKey: string | null, opts: { folder?: string; settled?: (d: Device) => Promise<void> } = {}): Promise<Device> {
  const storage = join(root, `${name}-store`);
  const folder = opts.folder ?? join(root, `${name}-folder`);
  const runtime = new NodeRuntime({ storage, swarm: false });
  await runtime.ready();
  const options = { encryptionKey: KEY, apply };
  const base = baseKey === null ? await runtime.createBase(options) : await runtime.openBase(baseKey, options);
  await base.update();
  const d: Device = {
    runtime,
    base,
    storage,
    folder,
    settles: 0,
    values: undefined as unknown as ValuesStore,
    close: () => runtime.close(),
  };
  d.values = await runtime.openValues(base.key, {
    dir: folder,
    settled: async () => {
      d.settles++;
      await (opts.settled ?? carryOut)(d);
    },
  });
  t.after(() => runtime.close().catch(() => {}));
  return d;
}

/** Clear what the log says is erased, and ask for the rest. */
async function carryOut(d: Device): Promise<void> {
  const live = new Map<string, { log: string } & ValueRange>();
  const gone: Array<{ log: string } & ValueRange> = [];
  for (let i = 0; i < d.base.length; i++) {
    const v = dec(await d.base.get(i)) as { put?: { log: string } & ValueRange; erase?: number };
    if (v.put) live.set(`${v.put.first}`, v.put);
    if (v.erase !== undefined) {
      gone.push(live.get(`${v.erase}`)!);
      live.delete(`${v.erase}`);
    }
  }
  const logs = new Set([...live.values(), ...gone].map((r) => r.log));
  for (const key of logs) {
    const log = await d.values.open(key);
    log.want([...live.values()].filter((r) => r.log === key));
    await log.clear(gone.filter((r) => r.log === key));
  }
}

async function put(log: ValuesLog, sizes: readonly number[]): Promise<{ range: ValueRange; bytes: Uint8Array }> {
  const blocks = sizes.map((n) => new Uint8Array(randomBytes(n)));
  const first = await log.append(blocks);
  return { range: { first, count: blocks.length }, bytes: new Uint8Array(Buffer.concat(blocks)) };
}

async function until(what: string, check: () => Promise<boolean> | boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(25);
  }
}

test('what is cleared is in no byte of the store or the folder, before closing, after it, and after opening again', async (t) => {
  const root = await folderFor(t);
  let a = await device(t, root, 'a', null);
  let log = await a.values.create('mine');
  const small = await put(log, [900]);
  const kept = await put(log, [500, 4095, 4095]);
  const large = await put(log, Array.from({ length: 64 }, () => MAX_VALUE_BLOCK_BYTES));
  const last = await put(log, [300]);
  await log.writeFolder([small, kept, large, last].map((v) => v.range));

  // Opened again first, so the values are in RocksDB's files and not only in its memory and its write-ahead log.
  await a.close();
  a = await device(t, root, 'a', a.base.key);
  log = await a.values.create('mine');

  const look = (bytes: Uint8Array) => filesHolding(bytes, a.storage, a.folder);
  for (const v of [small, large, kept]) assert.notDeepEqual(await look(v.bytes), [], 'it is there to be found before it is cleared');

  await log.clear([small.range, large.range]);
  await until('RocksDB to delete the files it replaced', async () => (await look(small.bytes)).length + (await look(large.bytes)).length === 0, 2_000);
  assert.equal(await log.holdsAny(small.range), false);
  assert.equal(await log.get(small.range.first), null, 'reading it answers at once');
  await a.close();
  assert.deepEqual([await look(small.bytes), await look(large.bytes)], [[], []], 'after closing');

  const again = await device(t, root, 'a', a.base.key);
  const reopened = await again.values.create('mine');
  assert.equal(reopened.key, log.key);
  assert.deepEqual([await look(small.bytes), await look(large.bytes)], [[], []], 'after opening again');
  assert.deepEqual(await reopened.get(last.range.first), last.bytes, 'the others are still here');
  for (let i = 0; i < 3; i++) assert.notEqual(await reopened.get(kept.range.first + i), null);
  const more = await put(reopened, [700]);
  assert.equal(more.range.first, last.range.first + 1, 'and the log carries on where it was');
});

test('a value cleared at once, before the store has written it out, is gone too', async (t) => {
  const root = await folderFor(t);
  const a = await device(t, root, 'a', null);
  const log = await a.values.create('mine');
  const v = await put(log, [2000]);
  await log.clear([v.range]);
  await until('the write-ahead log to go', async () => (await filesHolding(v.bytes, a.storage)).length === 0, 2_000);
  await a.close();
  assert.deepEqual(await filesHolding(v.bytes, a.storage), []);
});

test('a block RocksDB would keep in a file of its own is refused', async (t) => {
  const root = await folderFor(t);
  const a = await device(t, root, 'a', null);
  const log = await a.values.create('mine');
  await assert.rejects(log.append([new Uint8Array(4096)]), /at most 4095 bytes/);
  assert.equal(log.length, 0);
});

test('the folder’s copy loses one value, grows, and still gives a new store all the others in any order', async (t) => {
  const root = await folderFor(t);
  const a = await device(t, root, 'a', null);
  const log = await a.values.create('mine');
  const values: Awaited<ReturnType<typeof put>>[] = [];
  for (let i = 0; i < 25; i++) values.push(await put(log, i % 5 === 0 ? [900, 900, 900] : [400]));
  await log.writeFolder(values.map((v) => v.range));
  const gone = values.splice(3, 1)[0]!;
  await log.clear([gone.range]);
  // Several growths, each noted in the folder once.
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 5; i++) values.push(await put(log, [300 + i]));
    await log.writeFolder(values.map((v) => v.range));
  }
  const files = await readdir(join(a.folder, log.key));
  assert.equal(files.filter((f) => f.startsWith('head-')).length, 4);
  assert.equal(files.length, 4 + values.length);
  assert.deepEqual(await filesHolding(gone.bytes, a.folder), []);
  const { length } = log;
  await a.close();

  const b = await device(t, root, 'b', a.base.key, { folder: a.folder });
  const copy = await b.values.open(log.key);
  assert.equal(copy.length, length, 'how long the log is comes from the folder');
  const shuffled = [...values].sort(() => Math.random() - 0.5);
  assert.equal(await copy.readFolder(shuffled.map((v) => v.range)), values.length);
  for (const v of values) {
    const blocks = [];
    for (let i = 0; i < v.range.count; i++) blocks.push(await copy.get(v.range.first + i));
    assert.deepEqual(new Uint8Array(Buffer.concat(blocks as Uint8Array[])), v.bytes);
  }
  assert.equal(await copy.holdsAny(gone.range), false);
  // A copy of the store writes the same files as its writer.
  await cp(a.folder, join(root, 'b2-folder'), { recursive: true });
  await rm(join(root, 'b2-folder', log.key, files.find((f) => !f.startsWith('head-'))!));
  await b.close();
  const c = await device(t, root, 'b', a.base.key, { folder: join(root, 'b2-folder') });
  assert.equal(await (await c.values.open(log.key)).writeFolder(values.map((v) => v.range)), 1);
});

test('a writer whose store is lost carries on from the length its folder has, rather than starting again', async (t) => {
  const root = await folderFor(t);
  const seed = new Uint8Array(32).fill(9);
  const open = async (storage: string, key: string | null) => {
    const runtime = new NodeRuntime({ storage: join(root, storage), swarm: false, identitySeed: seed });
    await runtime.ready();
    t.after(() => runtime.close().catch(() => {}));
    const base = key === null ? await runtime.createBase({ encryptionKey: KEY, apply }) : await runtime.openBase(key, { encryptionKey: KEY, apply });
    return { runtime, base, log: await (await runtime.openValues(base.key, { dir: join(root, 'folder'), settled: async () => {} })).create('mine') };
  };
  const a = await open('one', null);
  const v = await put(a.log, [500, 500]);
  await a.log.writeFolder([v.range]);
  await a.runtime.close();
  const b = await open('two', a.base.key);
  assert.equal(b.log.key, a.log.key);
  assert.equal(b.log.length, 2);
  assert.equal((await put(b.log, [100])).range.first, 2);
});

/** A wrote two values; B took both and went away; A erased the first and told C, by the log alone, then left for good. */
async function awayWhileErased(t: TestContext) {
  const root = await folderFor(t);
  const a = await device(t, root, 'a', null);
  const log = await a.values.create('mine');
  const secret = await put(log, [900]);
  const other = await put(log, [900]);
  await a.base.append(enc({ put: { log: log.key, ...secret.range } }));
  await a.base.append(enc({ put: { log: log.key, ...other.range } }));
  const b = await device(t, root, 'b', a.base.key);
  let off = a.runtime.__pipeReplicate(b.runtime);
  const theirs = await b.values.open(log.key);
  await until('B to have both', async () => {
    await b.base.update();
    await carryOut(b);
    return (await theirs.has(secret.range)) && (await theirs.has(other.range));
  });
  await off();
  await a.base.append(enc({ erase: secret.range.first }));
  await a.base.update();
  await carryOut(a);
  const c = await device(t, root, 'c', a.base.key);
  off = a.runtime.__pipeReplicate(c.runtime);
  await until('C to have the log', async () => {
    await c.base.update();
    return c.base.length === 3;
  });
  await off();
  await a.close();
  return { b, c, log: log.key, secret, other };
}

test('a device that was away while a value was erased erases it before it lends any, even to one that asks for it', async (t) => {
  const { b, c, log, secret, other } = await awayWhileErased(t);
  assert.equal(await (await b.values.open(log)).has(secret.range), true, 'B still has it as they meet');
  // C asks for everything, whatever its log says: a device that doesn't follow the rules.
  const asking = await c.values.open(log);
  asking.want([secret.range, other.range]);
  b.settles = 0;
  const off = b.runtime.__pipeReplicate(c.runtime);
  await until('C to have the other', () => asking.has(other.range));
  await pause(300);
  assert.equal(await asking.holdsAny(secret.range), false, 'C never got it');
  assert.equal(await (await b.values.open(log)).holdsAny(secret.range), false, 'and B erased it');
  assert.ok(b.settles >= 1);
  assert.equal(b.base.length, 3);
  await off();
  await b.close();
  assert.deepEqual(await filesHolding(secret.bytes, b.storage, c.storage), []);
});

test('nothing is lent while a device has not carried out what the log says', async (t) => {
  const root = await folderFor(t);
  const a = await device(t, root, 'a', null, {
    settled: async () => {
      throw new Error('the store can’t be written to');
    },
  });
  const log = await a.values.create('mine');
  const v = await put(log, [900]);
  await a.base.append(enc({ put: { log: log.key, ...v.range } }));
  const b = await device(t, root, 'b', a.base.key);
  const theirs = await b.values.open(log.key);
  theirs.want([v.range]);
  const off = a.runtime.__pipeReplicate(b.runtime);
  await until('B to have the log', async () => {
    await b.base.update();
    return b.base.length === 1;
  });
  await pause(500);
  assert.equal(await theirs.holdsAny(v.range), false);
  await off();
});

test('a block that arrives after it was cleared is cleared again', async (t) => {
  const root = await folderFor(t);
  const a = await device(t, root, 'a', null);
  const log = await a.values.create('mine');
  const v = await put(log, Array.from({ length: 200 }, () => 4000));
  const b = await device(t, root, 'b', a.base.key);
  const theirs = await b.values.open(log.key);
  // A slow device: what has reached it takes a moment to be taken in.
  const { core } = (theirs as unknown as { core: { core: { verify(...args: unknown[]): Promise<boolean> } } }).core;
  const verify = core.verify.bind(core);
  let onTheirWay = 0;
  core.verify = async (...args) => {
    if ((args[0] as { block: unknown }).block === null) return verify(...args);
    onTheirWay++;
    await pause(400);
    return verify(...args);
  };
  const off = a.runtime.__pipeReplicate(b.runtime);
  theirs.want([v.range]);
  await until('some to be on their way', () => onTheirWay > 0);
  theirs.want([]);
  await theirs.clear([v.range]);
  assert.equal(await theirs.holdsAny(v.range), false);
  await until('them to arrive', () => theirs.holdsAny(v.range), 2_000);
  await until('those on their way to be cleared too', async () => {
    await pause(200);
    return !(await theirs.holdsAny(v.range));
  });
  await off();
  await b.close();
  assert.deepEqual(await filesHolding(v.bytes, b.storage), []);
});

for (const step of ['noted', 'cleared', 'compacted', 'unfiled'] as const) {
  test(`stopped once it has ${step}, a device carries on with the clearing when it opens`, async (t) => {
    const root = await folderFor(t);
    const a = await device(t, root, 'a', null);
    const log = await a.values.create('mine');
    const kept = await put(log, [800]);
    const v = await put(log, [900, 4095]);
    await log.writeFolder([kept.range, v.range]);
    await a.close();
    const script = join(import.meta.dirname, 'helpers', 'stopped-clearing.ts');
    const signal = await new Promise<NodeJS.Signals | undefined>((resolve, reject) => {
      const child = execFile(
        process.execPath,
        ['--experimental-strip-types', '--no-warnings', script, a.storage, a.folder, a.base.key, log.key, String(v.range.first), String(v.range.count), step],
        (error, stdout, stderr) => (child.signalCode === null ? reject(new Error(`it wasn't stopped: ${stdout}${stderr}${error?.message ?? ''}`)) : resolve(child.signalCode)),
      );
    });
    assert.equal(signal, 'SIGKILL');
    if (step !== 'unfiled') assert.notDeepEqual(await filesHolding(v.bytes, a.storage, a.folder), [], 'some of it is still there to be cleared');
    // Opened again, and told nothing: the note in the store is enough.
    const again = await device(t, root, 'a', a.base.key);
    await again.close();
    assert.deepEqual(await filesHolding(v.bytes, a.storage, a.folder), []);
    assert.notDeepEqual(await filesHolding(kept.bytes, a.storage, a.folder), []);
  });
}

test('ranges that touch or overlap are one, and a block’s proof reaches the root over it', () => {
  assert.deepEqual(mergeRanges([{ first: 5, count: 2 }, { first: 0, count: 3 }, { first: 3, count: 1 }, { first: 6, count: 4 }, { first: 20, count: 0 }]), [{ first: 0, count: 4 }, { first: 5, count: 5 }]);
  assert.deepEqual([0, 3, 4, 5, 6].map((i) => proofDepth(i, 7)), [2, 2, 1, 1, 0]);
  assert.throws(() => proofDepth(7, 7));
});
