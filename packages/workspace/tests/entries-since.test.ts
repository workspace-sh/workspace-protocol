// Reading the log from where a reader left off (Workspace.entriesSince):
// only what it doesn't hold, and from lower where what it held was rewritten,
// so what a reader holds is always the log as `entries()` reads it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { didFromSeed, publicKeyFromDid, type BaseOptions, type ConnectionAuth, type CreateRuntimeOptions, type Did, type Log, type LogKey, type MultiLog, type P2PRuntime } from '@workspace.sh/p2p-runtime';

import { Workspace } from '../src/index.ts';
import { fakeBases, swapBlocks } from './fake-base.ts';
import { ROOT } from './signers.ts';

interface Backing {
  blocks: Uint8Array[];
  listeners: Set<() => void>;
}

/** In-memory runtimes sharing their logs (as manager-delivery.test.ts). */
function runtimes() {
  const store = new Map<string, Backing>();
  const gates = new Map<Did, ConnectionAuth>();
  let counter = 0;
  const viewOf = (key: string, writable: boolean): Log => {
    const backing = store.get(key)!;
    return {
      key: key as LogKey,
      writable,
      get length() {
        return backing.blocks.length;
      },
      async append(b: Uint8Array) {
        backing.blocks.push(b);
        for (const cb of backing.listeners) cb();
        return backing.blocks.length;
      },
      async get(i: number) {
        return backing.blocks[i]!;
      },
      on(_event: 'append', cb: () => void) {
        backing.listeners.add(cb);
        return () => backing.listeners.delete(cb);
      },
      async close() {},
    };
  };
  const createRuntime = async (opts: CreateRuntimeOptions): Promise<P2PRuntime> => {
    const self = didFromSeed(opts.identitySeed!);
    if (opts.auth) gates.set(self, opts.auth);
    return {
      ...fakeBases(self),
      async ready() {},
      did: () => self,
      async createLog(name?: string) {
        const key = name === undefined ? `log${counter++}`.padEnd(8, '0') : `named-${self}-${name}`;
        if (!store.has(key)) store.set(key, { blocks: [], listeners: new Set() });
        return viewOf(key, true);
      },
      async openLog(key: LogKey) {
        if (!store.has(key)) store.set(key, { blocks: [], listeners: new Set() });
        return viewOf(key, false);
      },
      async joinTopic() {},
      async leaveTopic() {},
      async close() {},
    } as P2PRuntime;
  };
  /** Whether `to`'s gate admits `from` now; `refused` gets what it sends `from` when it doesn't. */
  const meet = async (to: Did, from: Did, refused?: (why: Uint8Array[]) => void) => {
    const gate = gates.get(to)!;
    const ok = await gate.verify(publicKeyFromDid(from), await gates.get(from)!.present(publicKeyFromDid(to)));
    if (!ok) refused?.(gate.refusal?.(publicKeyFromDid(from)) ?? []);
    return ok;
  };
  return { createRuntime, gates, meet, keyLog: (key: string) => viewOf(key, true) };
}


const text = (s: string) => new TextEncoder().encode(s);
const words = (list: Uint8Array[]) => list.map((b) => new TextDecoder().decode(b));

/** A reader as an app keeps one: what it holds by block, its place, and the epoch to pass back. */
function reader(ws: Workspace) {
  const held: Array<Uint8Array | null> = [];
  let epoch: string | undefined;
  return {
    held,
    async read() {
      const r = await ws.entriesSince(held.length, epoch);
      held.length = r.from;
      for (let i = r.from; i < r.length; i++) held[i] = null;
      for (const e of r.entries) held[e.i] = e.bytes;
      epoch = r.epoch;
      return r;
    },
    /** What it holds, as entries() lists it: the entries it can open, in order. */
    get list() {
      return held.filter((b): b is Uint8Array => b !== null);
    },
    forgetEpoch() {
      epoch = undefined;
    },
  };
}

async function inFolder(fn: (folder: string) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), 'ws-since-'));
  try {
    await fn(join(base, 'Acme.workspace'));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test('a reader is given only what it doesn’t hold, and holds the log as entries() reads it', async () => {
  await inFolder(async (folder) => {
    const net = runtimes();
    const owner = await Workspace.create({ createRuntime: net.createRuntime, folder, rootSeed: ROOT });
    const r = reader(owner);
    await owner.write(text('{"v":"one"}'));
    await owner.write(text('{"v":"two"}'));
    const first = await r.read();
    assert.equal(first.from, 0);
    assert.deepEqual(words(r.list), words(await owner.entries()));
    const place = first.length;

    await owner.write(text('{"v":"three"}'));
    const next = await r.read();
    assert.equal(next.from, place, 'read from where it left off');
    assert.deepEqual(words(next.entries.map((e) => e.bytes)), ['{"v":"three"}']);
    assert.deepEqual(words(r.list), words(await owner.entries()));

    const again = await r.read();
    assert.equal(again.entries.length, 0, 'nothing new, nothing sent');
    assert.equal(again.writerKey, (await owner.authoredEntries()).writerKey, 'and whose device this is');
    await owner.close();
  });
});

test('a reorder below a reader’s place sends it from the first block rewritten, and it holds the log as reordered', async () => {
  await inFolder(async (folder) => {
    const net = runtimes();
    const owner = await Workspace.create({ createRuntime: net.createRuntime, folder, rootSeed: ROOT });
    for (const v of ['a', 'b', 'c', 'd']) await owner.write(text(`{"v":"${v}"}`));
    const r = reader(owner);
    await r.read();
    const before = words(r.list);
    const total = r.held.length;
    // The last two blocks change places, as concurrent writers' blocks do when merged.
    await swapBlocks(total - 2, total - 1);
    const after = await r.read();
    assert.ok(after.from <= total - 2, `read again from the rewrite (from ${after.from})`);
    assert.deepEqual(words(r.list), words(await owner.entries()));
    // The same entries in a new order: what it held was replaced, not kept.
    assert.notDeepEqual(words(r.list), before, 'the order it holds changed with the log');
    assert.deepEqual([...words(r.list)].sort(), [...before].sort());
    await owner.close();
  });
});

test('a log rewritten while it is being read is read as it is after', async () => {
  await inFolder(async (folder) => {
    const net = runtimes();
    const made = await Workspace.create({ createRuntime: net.createRuntime, folder, rootSeed: ROOT });
    const written = ['a', 'b', 'c', 'd', 'e', 'f'].map((v) => `{"v":"${v}"}`);
    for (const w of written) await made.write(text(w));
    await made.close();
    const ws = await Workspace.open({ createRuntime: net.createRuntime, folder, identitySeed: ROOT });
    const { base } = ws as unknown as { base: { length: number; get(i: number): Promise<Uint8Array> } };
    const last = base.length - 1;
    const get = base.get.bind(base);
    // As the last block is read, two long since read change places.
    base.get = async (i) => {
      if (i === last) {
        base.get = get;
        await swapBlocks(last - 3, last - 2);
      }
      return get(i);
    };
    const read = words(await ws.entries());
    await ws.close();
    const again = await Workspace.open({ createRuntime: net.createRuntime, folder, identitySeed: ROOT });
    assert.deepEqual(read, words(await again.entries()), 'as it reads when opened now');
    assert.notDeepEqual(read, written, 'and that is in another order');
    await again.close();
  });
});

test('a log rewritten in the instant a block comes is read as it is after', async () => {
  await inFolder(async (folder) => {
    const net = runtimes();
    const ws = await Workspace.create({ createRuntime: net.createRuntime, folder, rootSeed: ROOT });
    const written = ['a', 'b', 'c', 'd', 'e'].map((v) => `{"v":"${v}"}`);
    for (const w of written) await ws.write(text(w));
    const { base } = ws as unknown as { base: { length: number; get(i: number): Promise<Uint8Array>; truncateListeners: Set<(to: number) => void> } };
    const last = base.length - 1;
    const get = base.get.bind(base);
    // The last block is already in the reader's hand as the two before it change places.
    base.get = (i) =>
      i < last
        ? get(i)
        : new Promise((resolve) =>
            void get(i).then((block) => {
              base.get = (j) => get(j === last - 1 ? last - 2 : j === last - 2 ? last - 1 : j);
              resolve(block);
              base.truncateListeners.forEach((cb) => cb(last - 2));
            }),
          );
    assert.deepEqual(words(await ws.entries()), ['a', 'b', 'd', 'c', 'e'].map((v) => `{"v":"${v}"}`));
    await ws.close();
  });
});

test('a log that gets shorter while its last block is read is read to where it ends', async () => {
  await inFolder(async (folder) => {
    const net = runtimes();
    const ws = await Workspace.create({ createRuntime: net.createRuntime, folder, rootSeed: ROOT });
    await ws.write(text('{"v":"one"}'));
    await ws.write(text('{"v":"two"}'));
    const { base } = ws as unknown as { base: { length: number; get(i: number): Promise<Uint8Array>; truncateListeners: Set<(to: number) => void> } };
    const last = base.length - 1;
    // The block read last isn't there any more once it's asked for: an entry that was in the log twice is in it once.
    const get = base.get.bind(base);
    base.get = (i) => {
      if (i < last) return get(i);
      Object.defineProperty(base, 'length', { value: last });
      setTimeout(() => base.truncateListeners.forEach((cb) => cb(last)), 10);
      return new Promise(() => {});
    };
    const read = await Promise.race([ws.entries(), new Promise<null>((r) => setTimeout(() => r(null), 1_000))]);
    assert.ok(read !== null, 'the read ends');
    assert.deepEqual(words(read), ['{"v":"one"}']);
    await ws.close();
  });
});

test('a reader from before this engine started is trusted only up to what can’t have changed', async () => {
  await inFolder(async (folder) => {
    const net = runtimes();
    const owner = await Workspace.create({ createRuntime: net.createRuntime, folder, rootSeed: ROOT });
    for (const v of ['a', 'b', 'c']) await owner.write(text(`{"v":"${v}"}`));
    const r = reader(owner);
    const first = await r.read();
    // Kept across a restart: an epoch of another run, or none at all.
    r.forgetEpoch();
    const cold = await r.read();
    assert.ok(cold.from <= first.final, `from (${cold.from}) is within what was final (${first.final})`);
    assert.deepEqual(words(r.list), words(await owner.entries()));
    const other = await owner.entriesSince(first.length, 'another-run:0');
    assert.ok(other.from <= first.final);
    await owner.close();
  });
});

test('the first read after opening gives what is held, without waiting for what was missed', async () => {
  await inFolder(async (folder) => {
    const net = runtimes();
    const made = await Workspace.create({ createRuntime: net.createRuntime, folder, rootSeed: ROOT });
    await made.write(text('{"v":"one"}'));
    await made.close();
    const ws = await Workspace.open({ createRuntime: net.createRuntime, folder, identitySeed: ROOT });
    // A peer is sending what was missed: Autobase's update ends once it has all arrived.
    const { base } = ws as unknown as { base: { update(): Promise<void> } };
    const update = base.update.bind(base);
    let arrived = () => {};
    const arriving = new Promise<void>((r) => (arrived = r));
    base.update = () => arriving.then(update);

    const first = await Promise.race([ws.entriesSince(0), new Promise<null>((r) => setTimeout(() => r(null), 1_000))]);
    assert.ok(first !== null, 'the first read does not wait');
    assert.deepEqual(words(first.entries.map((e) => e.bytes)), ['{"v":"one"}']);

    let read = false;
    const next = ws.entriesSince(0).then(() => (read = true));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(read, false, 'a later one takes in what has arrived first');
    arrived();
    await next;
    await ws.close();
  });
});

/** The Owner's device, opening with its base as `as` makes it, and how many blocks opening wrote. */
async function ownerOpens(folder: string, as: (base: MultiLog) => object): Promise<{ opened: boolean; wrote: number }> {
  const net = runtimes();
  const made = await Workspace.create({ createRuntime: net.createRuntime, folder, rootSeed: ROOT });
  await made.close();
  let wrote = 0;
  const createRuntime = async (o: CreateRuntimeOptions): Promise<P2PRuntime> => {
    const r = await net.createRuntime(o);
    return {
      ...r,
      async openBase(key: LogKey, opts: BaseOptions) {
        const base = await r.openBase!(key, opts);
        const append = base.append.bind(base);
        base.append = (...a) => (wrote++, append(...a));
        Object.defineProperties(base, Object.getOwnPropertyDescriptors(as(base)));
        return base;
      },
    };
  };
  const ws = await Promise.race([Workspace.open({ createRuntime, folder, identitySeed: ROOT, rootSeed: ROOT }), new Promise<null>((r) => setTimeout(() => r(null), 1_000))]);
  await new Promise((r) => setTimeout(r, 50));
  await ws?.close();
  return { opened: ws !== null, wrote };
}

test('an Owner’s device opens with records it has heard of and doesn’t hold yet', async () => {
  await inFolder(async (folder) => {
    const closing: Array<(why: Error) => void> = [];
    const { opened } = await ownerOpens(folder, (base) => {
      const [held, get] = [base.systemLength - 1, base.getSystem.bind(base)];
      return {
        systemHeld: held,
        getSystem: (i: number) => (i < held ? get(i) : new Promise((_, no) => closing.push(no))),
        stopWaiting: () => closing.forEach((no) => no(new Error('closing'))),
      };
    });
    assert.ok(opened, 'it opens');
  });
});

test('an Owner’s device that can’t bring its log up to date yet doesn’t take the workspace to have no key', async () => {
  await inFolder(async (folder) => {
    const behind = { systemLength: 0, systemHeld: 0 };
    assert.deepEqual(await ownerOpens(folder, () => ({ ...behind, waiting: true })), { opened: true, wrote: 0 });
  });
});
