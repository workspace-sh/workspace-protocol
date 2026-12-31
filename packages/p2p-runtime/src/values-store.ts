// The values store: what a workspace's log points to rather than holds, kept
// where it can be erased (docs/format/values.md).
//
// Each writer has a values log, a Hypercore, in a second Corestore inside the
// main one's folder. It is apart from the main store for three reasons: its
// compaction stays small, catching up on the main logs never touches it, and
// it can be opened on a connection later than they are.
//
// Erasing needs more than Hypercore's `clear`:
//
// - `clear` leaves the bytes in RocksDB's files until they are compacted, and
//   Hypercore's own `compact` compacts nothing (it gives RocksDB the same key
//   as the start and the end of the range), so this compacts the log's own
//   range itself.
// - RocksDB puts a value of 4,096 bytes or more in a file apart, which that
//   compaction doesn't clean. So no block here is that large.
// - Asking a peer for a cleared block never finishes. So blocks are asked for
//   by name, never "the whole log", and nothing waits for one.
// - A request already on its way can bring a block back. One that arrives and
//   isn't wanted is cleared again.
//
// Clearing is noted in the store before it starts and the note taken away
// when it is done, so a process stopped halfway carries on when it next opens.
//
// On a connection, the logs come first. Each side says how far its base has
// got; the other lends its values only once its own base has got that far and
// it has carried out what the log then says to clear. A device that was away
// while something was erased therefore erases it before it shares anything.

import { mkdir, open, readdir, readFile, rename, rm } from 'fs/promises';
import { join } from 'path';

import b4a from 'b4a';
import c from 'compact-encoding';
import Corestore from 'corestore';
import Protomux from 'protomux';
import { wire } from 'hypercore/lib/messages.js';
import { core as storageKeys } from 'hypercore-storage/lib/keys.js';

import type { BaseHead, LogKey, ValueRange, ValuesLog, ValuesOptions, ValuesStore } from './types.ts';

/** The largest block a values log takes: RocksDB keeps a larger one in a file of its own, which compaction doesn't clean. */
export const MAX_VALUE_BLOCK_BYTES = 4095;

/** Where a values log notes what it is clearing, until it has. */
const CLEARING = 'workspace/clearing';
const VALUES_PROTOCOL = 'workspace/values@1';
/** The longest list of heads read from a peer. */
const MAX_HEADS_BYTES = 256 * 1024;

/** Called as each step of clearing is done, for tests that stop the process there. */
export const clearingSteps: { reached(step: 'noted' | 'cleared' | 'compacted' | 'unfiled'): void } = { reached() {} };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Core = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Mux = any;

const hex = (b: Uint8Array): string => b4a.toString(b, 'hex');

/** Ranges in order, with those that touch or overlap made one. */
export function mergeRanges(ranges: readonly ValueRange[]): ValueRange[] {
  const out: { first: number; count: number }[] = [];
  for (const r of [...ranges].sort((a, b) => a.first - b.first)) {
    if (r.count <= 0) continue;
    const last = out[out.length - 1];
    if (last !== undefined && r.first <= last.first + last.count) last.count = Math.max(last.count, r.first + r.count - last.first);
    else out.push({ first: r.first, count: r.count });
  }
  return out;
}

/** Whether `index` is in one of `ranges`, which are merged and in order. */
function inRanges(ranges: readonly ValueRange[], index: number): boolean {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const r = ranges[mid]!;
    if (index < r.first) high = mid - 1;
    else if (index >= r.first + r.count) low = mid + 1;
    else return true;
  }
  return false;
}

/** How many levels up from block `index` the root of its part of a log of `length` blocks is: how much proof its file needs. */
export function proofDepth(index: number, length: number): number {
  let at = 0;
  for (let depth = Math.floor(Math.log2(length)); depth >= 0; depth--) {
    const size = 2 ** depth;
    if (Math.floor(length / size) % 2 === 0) continue;
    if (index < at + size) return depth;
    at += size;
  }
  throw new Error(`block ${index} is not in a log of ${length}`);
}

// ---------------------------------------------------------------------------
// The folder's form: one file a value, which can be deleted, and one each
// time the log is seen to have grown, which are kept.
// ---------------------------------------------------------------------------

const HEAD_FILE = /^head-(\d+)$/;
const VALUE_FILE = /^(\d+)-(\d+)$/;
const pad = (n: number): string => String(n).padStart(8, '0');
const headFile = (length: number): string => `head-${pad(length)}`;
const valueFile = (r: ValueRange): string => `${pad(r.first)}-${r.count}`;

function rangeOf(name: string): ValueRange | null {
  const m = VALUE_FILE.exec(name);
  return m === null ? null : { first: Number(m[1]), count: Number(m[2]) };
}

async function names(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

/** Written whole and renamed into place, so nothing reads half a file. Not whole-file.ts's: one left unfinished is known by its value's own name, to be erased with it. */
async function writeWhole(dir: string, name: string, bytes: Uint8Array): Promise<void> {
  const staging = join(dir, `.tmp-${name}`);
  try {
    const file = await open(staging, 'w');
    try {
      for (let at = 0; at < bytes.byteLength; ) at += (await file.write(bytes, at, bytes.byteLength - at, at)).bytesWritten;
      // On the disk before it has its name: one empty after a power cut would read as a value this device holds.
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(staging, join(dir, name));
  } catch (error) {
    await rm(staging, { force: true }).catch(() => {});
    throw error;
  }
}

/** The replication messages in a file, each with its length ahead of it. */
function readMessages(bytes: Uint8Array): unknown[] {
  const state = { buffer: bytes, start: 0, end: bytes.byteLength };
  const out: unknown[] = [];
  while (state.start < state.end) out.push(c.decode(wire.data, c.uint8array.decode(state)));
  return out;
}

function messages(proofs: readonly unknown[]): Uint8Array {
  return b4a.concat(proofs.map((p) => c.encode(c.uint8array, c.encode(wire.data, p))));
}

const EMPTY = { request: 0, fork: 0, block: null, hash: null, seek: null, upgrade: null };

class NodeValuesLog implements ValuesLog {
  readonly core: Core;
  private readonly store: NodeValuesStore;
  private asked = new Map<string, { destroy(): void }>();
  private wanted: ValueRange[] | null = null;
  private readonly arrivals = new Set<(index: number) => void>();
  private readonly sentBlocks = new Set<number>();
  private readonly heldFrom: number;
  /** One change to what the store and the folder hold at a time. */
  private turn: Promise<unknown> = Promise.resolve();
  private unfiled = false;

  constructor(store: NodeValuesStore, core: Core) {
    this.store = store;
    this.core = core;
    this.heldFrom = core.length as number;
    core.on('upload', (index: number) => this.sentBlocks.add(index));
    core.on('download', (index: number) => {
      // Asked for before it was cleared, and here since.
      if (this.wanted !== null && !inRanges(this.wanted, index)) {
        this.clearLate(index);
        return;
      }
      for (const cb of this.arrivals) cb(index);
    });
  }

  get key(): LogKey {
    return hex(this.core.key);
  }
  get writable(): boolean {
    return Boolean(this.core.writable);
  }
  get length(): number {
    return this.core.length as number;
  }
  get clearing(): boolean {
    return this.unfiled;
  }
  get unshared(): number {
    let count = 0;
    for (let i = this.heldFrom; i < this.length; i++) if (!this.sentBlocks.has(i) && this.core.core.bitfield.get(i)) count++;
    return count;
  }

  async append(blocks: readonly Uint8Array[]): Promise<number> {
    for (const b of blocks) {
      if (b.byteLength > MAX_VALUE_BLOCK_BYTES) throw new Error(`a block of a value is at most ${MAX_VALUE_BLOCK_BYTES} bytes, got ${b.byteLength}`);
    }
    const { length } = (await this.core.append(blocks.map((b) => b4a.from(b)))) as { length: number };
    return length - blocks.length;
  }

  async get(index: number): Promise<Uint8Array | null> {
    const block = (await this.core.get(index, { wait: false })) as Uint8Array | null;
    return block === null ? null : new Uint8Array(block.buffer, block.byteOffset, block.byteLength);
  }

  has(range: ValueRange): Promise<boolean> {
    return this.core.has(range.first, range.first + range.count) as Promise<boolean>;
  }

  async holdsAny(range: ValueRange): Promise<boolean> {
    for (let i = range.first; i < range.first + range.count; i++) if (await this.core.has(i)) return true;
    return false;
  }

  want(ranges: readonly ValueRange[]): void {
    this.wanted = mergeRanges(ranges);
    const asked = new Map<string, { destroy(): void }>();
    for (const r of this.wanted) {
      const name = `${r.first}+${r.count}`;
      asked.set(name, this.asked.get(name) ?? this.core.download({ start: r.first, end: r.first + r.count }));
    }
    for (const [name, request] of this.asked) if (!asked.has(name)) request.destroy();
    this.asked = asked;
  }

  clear(ranges: readonly ValueRange[]): Promise<void> {
    return this.inTurn(async () => {
      const clearing = mergeRanges([...(await this.noted()), ...ranges]);
      if (clearing.length === 0) return;
      await this.core.setUserData(CLEARING, b4a.from(JSON.stringify(clearing.map((r) => [r.first, r.count]))));
      clearingSteps.reached('noted');
      for (const r of clearing) await this.core.clear(r.first, r.first + r.count);
      clearingSteps.reached('cleared');
      await this.store.compact(this.core);
      clearingSteps.reached('compacted');
      this.unfiled = !(await this.removeFiles(clearing));
      clearingSteps.reached('unfiled');
      // A folder that can't be written to keeps the note, for the next time it opens.
      if (!this.unfiled) await this.core.setUserData(CLEARING, b4a.from('[]'));
    });
  }

  private late: ValueRange[] = [];

  /** Several can be on their way at once: cleared together, as each clearing costs a compaction. */
  private clearLate(index: number): void {
    this.late.push({ first: index, count: 1 });
    if (this.late.length > 1) return;
    void this.inTurn(async () => {}).then(() => {
      const late = this.late;
      this.late = [];
      return this.clear(late);
    }).catch(() => {});
  }

  private async noted(): Promise<ValueRange[]> {
    const raw = (await this.core.getUserData(CLEARING)) as Uint8Array | null;
    if (raw === null) return [];
    return (JSON.parse(b4a.toString(raw)) as [number, number][]).map(([first, count]) => ({ first, count }));
  }

  private async removeFiles(ranges: readonly ValueRange[]): Promise<boolean> {
    const dir = this.dir;
    if (dir === null) return true;
    const cleared = mergeRanges(ranges);
    try {
      for (const name of await names(dir)) {
        // A file being written when the process stopped holds what it was to hold.
        const r = rangeOf(name.replace(/^\.tmp-/, ''));
        if (r !== null && cleared.some((x) => r.first < x.first + x.count && x.first < r.first + r.count)) await rm(join(dir, name), { force: true });
      }
      return true;
    } catch {
      return false;
    }
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.turn.then(work);
    this.turn = next.catch(() => {});
    return next;
  }

  private get dir(): string | null {
    return this.store.dir === null ? null : join(this.store.dir, this.key);
  }

  /** Learn from the folder how long the log is, and carry on with any clearing that was stopped. */
  async resume(): Promise<void> {
    await this.inTurn(async () => {
      const dir = this.dir;
      if (dir === null) return;
      for (const name of (await names(dir)).filter((n) => HEAD_FILE.test(n)).sort()) {
        if (Number(HEAD_FILE.exec(name)![1]) > this.length) await this.replay(join(dir, name));
      }
    });
    if ((await this.noted()).length > 0) await this.clear([]);
  }

  private async replay(path: string): Promise<boolean> {
    try {
      for (const proof of readMessages(await readFile(path))) if (!(await this.core.core.verify(proof))) return false;
      return true;
    } catch {
      // Torn or altered: skipped, as the logs' own files are, and a peer supplies it.
      return false;
    }
  }

  dropFiles(ranges: readonly ValueRange[]): Promise<boolean> {
    return ranges.length === 0 ? Promise.resolve(true) : this.inTurn(() => this.removeFiles(ranges));
  }

  readFolder(live: readonly ValueRange[]): Promise<number> {
    return this.inTurn(async () => {
      const dir = this.dir;
      if (dir === null) return 0;
      const there = new Set(await names(dir));
      let read = 0;
      for (const r of live) {
        if (!there.has(valueFile(r)) || (await this.has(r))) continue;
        if ((await this.replay(join(dir, valueFile(r)))) && (await this.has(r))) read++;
      }
      return read;
    });
  }

  writeFolder(live: readonly ValueRange[]): Promise<number> {
    return this.inTurn(async () => {
      const dir = this.dir;
      const length = this.length;
      if (dir === null || length === 0) return 0;
      await mkdir(dir, { recursive: true });
      const there = new Set(await names(dir));
      let written = 0;
      let from = 0;
      for (const name of there) from = Math.max(from, Number(HEAD_FILE.exec(name)?.[1] ?? 0));
      if (from < length) {
        // Values are proved up to a length the folder has: each growth is kept, with the ones before it.
        const proof = await this.core.proof({ upgrade: { start: from, length: length - from } });
        await writeWhole(dir, headFile(length), messages([{ ...EMPTY, upgrade: proof.upgrade, fork: proof.fork, manifest: this.core.core.header.manifest }]));
        written++;
      } else if (from > length) {
        return written;
      }
      for (const r of live) {
        if (there.has(valueFile(r)) || r.first + r.count > length || !(await this.has(r))) continue;
        const proofs: unknown[] = [];
        for (let index = r.first; index < r.first + r.count; index++) {
          const proof = await this.core.proof({ block: { index, nodes: proofDepth(index, length) } });
          proofs.push({ ...EMPTY, fork: proof.fork, block: proof.block });
        }
        await writeWhole(dir, valueFile(r), messages(proofs));
        written++;
      }
      return written;
    });
  }

  onArrived(cb: (index: number) => void): () => void {
    this.arrivals.add(cb);
    return () => {
      this.arrivals.delete(cb);
    };
  }

  attachTo(mux: Mux): void {
    if (!this.core.core.replicator.attached(mux)) this.core.core.replicator.attachTo(mux);
  }

  detachFrom(mux: Mux): void {
    const replicator = this.core.core.replicator;
    replicator.detachFrom(mux);
    for (const peer of [...replicator.peers]) if (peer.protomux === mux) peer.channel.close();
  }

  async close(): Promise<void> {
    for (const request of this.asked.values()) request.destroy();
    this.asked.clear();
    await this.turn;
    await this.core.close();
  }
}

/** The base a values store follows: how far it has got, and whether it has got as far as a peer's. */
export interface FollowedBase {
  heads(): BaseHead[];
  includes(heads: readonly BaseHead[]): Promise<boolean>;
  on(event: 'update', cb: () => void): () => void;
}

interface Meeting {
  /** How far the peer said its base has got; null until it says. */
  heads: BaseHead[] | null;
  lending: boolean;
  checking: boolean;
  again: boolean;
}

export class NodeValuesStore implements ValuesStore {
  readonly dir: string | null;
  private readonly corestore: Core;
  private readonly logs = new Map<LogKey, Promise<NodeValuesLog>>();
  private readonly opened = new Set<NodeValuesLog>();
  private readonly base: FollowedBase;
  private readonly settled: () => Promise<void>;
  private readonly id: Uint8Array | null;
  private readonly meetings = new Map<Mux, Meeting>();
  private readonly paired = new Set<Mux>();
  private readonly channels = new Set<{ close(): void }>();
  private readonly offBase: () => void;
  private closed = false;

  constructor(corestore: unknown, base: FollowedBase, id: Uint8Array | null, opts: ValuesOptions) {
    this.corestore = corestore;
    this.base = base;
    this.id = id;
    this.dir = opts.dir;
    this.settled = opts.settled;
    this.offBase = base.on('update', () => {
      for (const mux of this.meetings.keys()) this.check(mux);
    });
  }

  /** Carry on with whatever was being cleared when the process last stopped. */
  async ready(): Promise<void> {
    await this.corestore.ready();
    for await (const discoveryKey of this.corestore.list()) {
      const core = this.corestore.get({ discoveryKey });
      await core.ready();
      const key = hex(core.key);
      await core.close();
      await this.open(key);
    }
  }

  create(name: string): Promise<ValuesLog> {
    return this.take(this.corestore.get({ name }));
  }

  open(key: LogKey): Promise<ValuesLog> {
    return this.logs.get(key) ?? this.take(this.corestore.get({ key: b4a.from(key, 'hex') }));
  }

  private async take(core: Core): Promise<NodeValuesLog> {
    await core.ready();
    const key = hex(core.key);
    const had = this.logs.get(key);
    if (had !== undefined) {
      await core.close();
      return had;
    }
    const made = (async () => {
      const log = new NodeValuesLog(this, core);
      await log.resume();
      this.opened.add(log);
      for (const [mux, m] of this.meetings) if (m.lending) log.attachTo(mux);
      return log;
    })();
    this.logs.set(key, made);
    return made;
  }

  /** Rewrite the files holding this log's own part of the store, and no other's: what was cleared is gone from them. */
  async compact(core: Core): Promise<void> {
    const { dataPointer } = core.state.storage.core;
    await this.corestore.storage.db.compactRange(storageKeys.data(dataPointer), storageKeys.data(dataPointer + 1));
  }

  // -------------------------------------------------------------------------
  // On a connection: the logs, then what they say to clear, then the values
  // -------------------------------------------------------------------------

  /** A connection this workspace replicates over: agree when to lend values on it. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  meet(stream: any): void {
    const mux = stream.noiseStream?.userData ?? Protomux.from(stream);
    if (!this.paired.has(mux)) {
      this.paired.add(mux);
      // The other device may open its end later, or open the workspace again.
      mux.pair({ protocol: VALUES_PROTOCOL, id: this.id }, () => this.start(mux));
      mux.stream.once('close', () => {
        this.paired.delete(mux);
        this.meetings.delete(mux);
      });
    }
    this.start(mux);
  }

  private start(mux: Mux): void {
    if (this.closed || mux.stream.destroying) return;
    const meeting: Meeting = { heads: null, lending: false, checking: false, again: false };
    const channel = mux.createChannel({
      protocol: VALUES_PROTOCOL,
      id: this.id,
      onclose: () => {
        this.channels.delete(channel);
        if (this.meetings.get(mux) !== meeting) return;
        // Whoever opens it next is heard from first, as this one was.
        this.meetings.delete(mux);
        for (const log of this.opened) log.detachFrom(mux);
      },
    });
    if (channel === null) return;
    this.channels.add(channel);
    this.meetings.set(mux, meeting);
    const message = channel.addMessage({
      encoding: c.raw,
      onmessage: (bytes: Uint8Array) => {
        const heads = bytes.byteLength > MAX_HEADS_BYTES ? null : readHeads(bytes);
        if (heads === null || meeting.heads !== null) return;
        meeting.heads = heads;
        this.check(mux);
      },
    });
    channel.open();
    message.send(b4a.from(JSON.stringify(this.base.heads().map((h) => [h.key, h.length]))));
  }

  private check(mux: Mux): void {
    const meeting = this.meetings.get(mux);
    if (meeting === undefined || meeting.heads === null || meeting.lending) return;
    if (meeting.checking) {
      meeting.again = true;
      return;
    }
    meeting.checking = true;
    void (async () => {
      do {
        meeting.again = false;
        if (!(await this.base.includes(meeting.heads!))) continue;
        await this.settled();
        if (this.closed || this.meetings.get(mux) !== meeting) return;
        meeting.lending = true;
        for (const log of this.opened) log.attachTo(mux);
        return;
      } while (meeting.again && !this.closed);
    })()
      // Not lent: the next change to the base looks again.
      .catch(() => {})
      .finally(() => {
        meeting.checking = false;
      });
  }

  suspend(): Promise<void> {
    return this.corestore.suspend() as Promise<void>;
  }

  resume(): Promise<void> {
    return this.corestore.resume() as Promise<void>;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.offBase();
    for (const mux of this.paired) mux.unpair({ protocol: VALUES_PROTOCOL, id: this.id });
    for (const channel of this.channels) channel.close();
    for (const log of this.opened) await log.close().catch(() => {});
    await this.corestore.close();
  }
}

function readHeads(bytes: Uint8Array): BaseHead[] | null {
  try {
    const list = JSON.parse(b4a.toString(bytes)) as unknown;
    if (!Array.isArray(list)) return null;
    const out: BaseHead[] = [];
    for (const h of list as unknown[]) {
      const [key, length] = h as [unknown, unknown];
      if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key) || !Number.isSafeInteger(length)) return null;
      out.push({ key, length: length as number });
    }
    return out;
  } catch {
    return null;
  }
}

/** Open the store in `path`, with the same identity as the main one, so a writer's values log is the same each time. */
export async function openValuesStore(path: string, primaryKey: Uint8Array, base: FollowedBase, id: Uint8Array | null, opts: ValuesOptions): Promise<NodeValuesStore> {
  const store = new NodeValuesStore(new Corestore(path, { primaryKey: b4a.from(primaryKey), unsafe: true }), base, id, opts);
  await store.ready();
  return store;
}
