// Values: what the log points to rather than holds, so that it can be erased
// (docs/format/values.md; the store itself is p2p-runtime's values-store.ts).
//
// The log keeps the fact and a values log keeps the value. An entry's block
// names, in its open header, the values it brings and the ones it ends, so
// every device can follow them, whatever it can open: which values are wanted,
// which are gone, and whether everything wanted is here.
//
//   values    refs this entry brings. Only from the writer whose values log
//             they are in: nobody can take over, and then end, another's.
//   clears    refs that are erased, with whatever they were sealed again as.
//   replaces  refs sealed again under another key, and as what. The old one is
//             cleared once the new one is here, so that it is never lost with
//             the one device that had it.
//
// Ending a value takes an edit of every path it was brought on, which `apply`
// has already checked against the paths in the block's header.
//
// Nothing here waits for a value. Asking a peer for a cleared block never
// finishes, so a read says how a value stands and an event says when it comes.

import b4a from 'b4a';
import { open, publicKeyFromDid, seal, SEAL_OVERHEAD, unwrap, wrap, type Did, type LogKey, type MultiLog, type ValueRange, type ValuesLog, type ValuesStore } from '@workspace.sh/p2p-runtime';

import { unwrapData, type SystemRecord } from './base.ts';
import { isDid, MAX_BOXES, readBlock, readBoxes, type BlockHeader, type Keyring, type KeyRef } from './keys.ts';
import type { ValueRef, ValuesChange, ValueState } from './values-types.ts';

/** The largest value. More than that is several. */
export const MAX_VALUE_BYTES = 1024 * 1024;
/**
 * About how much a caller packs in one value when it writes many small things
 * at once, such as an import: 16 blocks. One value a row costs a table of
 * 100,000 rows four times the time to open, three times the disk, and a file
 * in the folder for each; packed, it opens as fast as if the log held it.
 */
export const PACK_BYTES = 60 * 1024;

/** A values log's block once sealed: under 4,096 bytes, whatever it holds. */
const BLOCK = 4095;
/** What of a value fits a block, under the seal every block has. */
const BODY = BLOCK - SEAL_OVERHEAD;
/** What a value of one block is padded to, sealed. */
const STEPS = [512, 1024, 2048, BLOCK];

const VALUE = 0xb2;
const isHex64 = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

/** The length a value is padded to: a size kept after it is erased says little of what it was. */
export function paddedLength(length: number): number {
  if (length <= BODY) return STEPS.find((s) => s - SEAL_OVERHEAD >= length)! - SEAL_OVERHEAD;
  const blocks = Math.ceil(length / BODY);
  // To the next eighth of a power of two: at most a quarter more.
  const step = Math.max(1, 2 ** (Math.ceil(Math.log2(blocks)) - 3));
  return Math.ceil(blocks / step) * step * BODY;
}

/**
 * A value as its blocks: a header naming its key (by id, or boxed to its
 * readers), the content sealed under it with its length and its padding, cut
 * into blocks, each sealed again under the workspace's own key.
 */
export function sealValue(content: Uint8Array, under: { ref: KeyRef; key: Uint8Array } | { to: readonly string[]; random: (n: number) => Uint8Array }, k0: Uint8Array): Uint8Array[] {
  if (content.byteLength > MAX_VALUE_BYTES) throw new Error(`a value is at most ${MAX_VALUE_BYTES} bytes, got ${content.byteLength}`);
  let key: Uint8Array;
  let head: Uint8Array;
  if ('ref' in under) {
    key = under.key;
    head = b4a.from(JSON.stringify({ key: under.ref.id }));
  } else {
    if (under.to.length === 0 || under.to.length > MAX_BOXES) throw new Error(`a value sealed to its readers needs between 1 and ${MAX_BOXES} of them`);
    if (!under.to.every(isDid)) throw new Error('a value is sealed to devices by their did:key');
    const made = under.random(32);
    key = made;
    head = b4a.from(JSON.stringify({ to: under.to.map((to) => ({ to, box: b4a.toString(wrap(made, publicKeyFromDid(to as Did)), 'base64') })) }));
  }
  const total = paddedLength(5 + head.byteLength + SEAL_OVERHEAD + 4 + content.byteLength);
  const inner = new Uint8Array(total - 5 - head.byteLength - SEAL_OVERHEAD);
  new DataView(inner.buffer).setUint32(0, content.byteLength);
  inner.set(content, 4);
  const whole = new Uint8Array(total);
  whole[0] = VALUE;
  new DataView(whole.buffer).setUint32(1, head.byteLength);
  whole.set(head, 5);
  whole.set(seal(inner, key), 5 + head.byteLength);
  const blocks: Uint8Array[] = [];
  for (let at = 0; at < total; at += BODY) blocks.push(seal(whole.subarray(at, at + BODY), k0));
  return blocks;
}

/** A value from its blocks: its content, or why not. */
export function openValue(blocks: readonly Uint8Array[], ring: Keyring, selves: ReadonlyArray<{ did: Did; secretKey: Uint8Array }>, k0: Uint8Array): Extract<ValueState, { state: 'here' | 'locked' | 'damaged' }> {
  try {
    const whole = b4a.concat(blocks.map((b) => open(b, k0))) as Uint8Array;
    const view = new DataView(whole.buffer, whole.byteOffset, whole.byteLength);
    if (whole[0] !== VALUE) return { state: 'damaged' };
    const body = 5 + view.getUint32(1);
    const head = JSON.parse(b4a.toString(whole.subarray(5, body))) as { key?: unknown; to?: unknown };
    let key: Uint8Array | null = null;
    if (typeof head.key === 'string') key = ring.named(head.key);
    else {
      for (const b of readBoxes(head.to) ?? []) {
        const self = 'to' in b ? selves.find((s) => s.did === b.to) : undefined;
        if (self) key = unwrap(b4a.from(b.box, 'base64'), self.secretKey);
      }
    }
    if (key === null) return { state: 'locked' };
    const inner = open(whole.subarray(body), key);
    const length = new DataView(inner.buffer, inner.byteOffset, inner.byteLength).getUint32(0);
    if (4 + length > inner.byteLength) return { state: 'damaged' };
    return { state: 'here', bytes: inner.slice(4, 4 + length) };
  } catch {
    return { state: 'damaged' };
  }
}

// ---------------------------------------------------------------------------
// In a block's header
// ---------------------------------------------------------------------------

/** Values one after another in a log, as a header names them: an import's hundreds take little room. */
interface Run {
  log: LogKey;
  first: number;
  counts: number[];
}

/** What a block's header says of values. */
export interface EntryValues {
  values: readonly ValueRef[];
  clears: readonly ValueRef[];
  replaces: ReadonlyArray<{ from: ValueRef; to: ValueRef }>;
}

function runsOf(refs: readonly ValueRef[]): Run[] {
  const out: Run[] = [];
  let next = -1;
  for (const r of refs) {
    const last = out[out.length - 1];
    if (last !== undefined && last.log === r.log && next === r.first) last.counts.push(r.count);
    else out.push({ log: r.log, first: r.first, counts: [r.count] });
    next = r.first + r.count;
  }
  return out;
}

function readRuns(v: unknown): ValueRef[] | null {
  if (v === undefined) return [];
  if (!Array.isArray(v)) return null;
  const out: ValueRef[] = [];
  for (const run of v as unknown[]) {
    if (typeof run !== 'object' || run === null) return null;
    const { log, first, counts } = run as Record<string, unknown>;
    if (!isHex64(log) || !Number.isSafeInteger(first) || (first as number) < 0 || !Array.isArray(counts)) return null;
    let at = first as number;
    for (const count of counts as unknown[]) {
      if (!Number.isSafeInteger(count) || (count as number) < 1 || (count as number) > 1024) return null;
      out.push({ log, first: at, count: count as number });
      at += count as number;
    }
  }
  return out;
}

export function valuesHeader(v: Partial<EntryValues>): Record<string, unknown> {
  return {
    ...(v.values?.length ? { values: runsOf(v.values) } : {}),
    ...(v.clears?.length ? { clears: runsOf(v.clears) } : {}),
    ...(v.replaces?.length ? { replaces: { from: runsOf(v.replaces.map((r) => r.from)), to: runsOf(v.replaces.map((r) => r.to)) } } : {}),
  };
}

/** What a header says of values, or null when it says nothing, or nothing that reads. */
export function readValuesHeader(header: BlockHeader): EntryValues | null {
  if (header.values === undefined && header.clears === undefined && header.replaces === undefined) return null;
  const values = readRuns(header.values);
  const clears = readRuns(header.clears);
  const pairs = (header.replaces ?? {}) as { from?: unknown; to?: unknown };
  const from = readRuns(pairs.from);
  const to = readRuns(pairs.to);
  if (values === null || clears === null || from === null || to === null || from.length !== to.length) return null;
  return { values, clears, replaces: from.map((f, i) => ({ from: f, to: to[i]! })) };
}

// ---------------------------------------------------------------------------
// What the log says of every value
// ---------------------------------------------------------------------------

const nameOf = (r: ValueRef): string => `${r.log}/${r.first}+${r.count}`;

interface Known {
  ref: ValueRef;
  paths: readonly string[];
  /** The value it is a sealing of, first of all: erasing one erases them all. */
  root: Known;
  /** What it was sealed again as, when the log has that. */
  by: Known | null;
  erased: boolean;
}

/** Every value the log has brought, and what became of it: built from the data view's blocks, in order. */
export class ValueIndex {
  private readonly blocks: Array<{ by: LogKey; paths: readonly string[]; said: EntryValues } | null> = [];
  private known = new Map<string, Known>();
  private families = new Map<Known, Known[]>();
  private readonly ownerOf: (log: LogKey) => LogKey | undefined;

  /** `ownerOf`: the writer whose values log it is. */
  constructor(ownerOf: (log: LogKey) => LogKey | undefined) {
    this.ownerOf = ownerOf;
  }

  /** How many blocks of the view it has taken in. */
  get length(): number {
    return this.blocks.length;
  }

  /** The next block of the data view, as the view keeps it. */
  add(stored: Uint8Array): void {
    const { bytes, by } = unwrapData(stored);
    const header = by === undefined ? undefined : readBlock(bytes)?.header;
    const said = header === undefined ? null : readValuesHeader(header);
    const block = said === null ? null : { by: by!, paths: header!.paths, said };
    this.blocks.push(block);
    if (block !== null) this.fold(block);
  }

  /** The view was rewritten from block `to` on. */
  truncate(to: number): void {
    if (to >= this.blocks.length) return;
    const dropped = this.blocks.splice(to);
    if (dropped.every((b) => b === null)) return;
    this.known = new Map();
    this.families = new Map();
    for (const block of this.blocks) if (block !== null) this.fold(block);
  }

  private fold({ by, paths, said }: NonNullable<(typeof this.blocks)[number]>): void {
    const brought = new Set<string>();
    for (const ref of said.values) {
      const name = nameOf(ref);
      if (paths.length === 0 || this.known.has(name) || this.ownerOf(ref.log) !== by) continue;
      const made = { ref, paths, by: null, erased: false } as unknown as Known;
      made.root = made;
      this.known.set(name, made);
      this.families.set(made, [made]);
      brought.add(name);
    }
    const mayEnd = (k: Known | undefined): k is Known => k !== undefined && k.paths.every((p) => paths.includes(p));
    for (const { from: old, to } of said.replaces) {
      const from = this.known.get(nameOf(old));
      const into = this.known.get(nameOf(to));
      if (!mayEnd(from) || into === undefined || !brought.has(nameOf(to)) || into.root !== into || from === into) continue;
      this.families.delete(into);
      into.root = from.root;
      this.families.get(from.root)!.push(into);
      // Erased by someone this writer hadn't heard from: so is what it was sealed again as.
      into.erased = from.erased;
      // Two devices sealed it again at once: the first in the log's order counts, and the other's reads as that.
      if (from.by === null) from.by = into;
      else into.by = this.end(from);
    }
    for (const ref of said.clears) {
      const k = this.known.get(nameOf(ref));
      if (mayEnd(k)) for (const each of this.families.get(k.root)!) each.erased = true;
    }
  }

  private end(k: Known): Known {
    let at = k;
    while (at.by !== null) at = at.by;
    return at;
  }

  /** What `ref` reads as now: the ref it was last sealed as, `erased`, or null when the log hasn't brought it. */
  now(ref: ValueRef): ValueRef | 'erased' | null {
    const k = this.known.get(nameOf(ref));
    return k === undefined ? null : k.erased ? 'erased' : this.end(k).ref;
  }

  pathsOf(ref: ValueRef): readonly string[] | null {
    return this.known.get(nameOf(ref))?.paths ?? null;
  }

  /** Every ref that reads as `ref`, itself among them. */
  readingAs(ref: ValueRef): ValueRef[] {
    const k = this.known.get(nameOf(ref));
    if (k === undefined) return [];
    return this.families.get(k.root)!.filter((each) => this.end(each) === k).map((each) => each.ref);
  }

  /** The values to have and keep. */
  live(): ValueRef[] {
    const out: ValueRef[] = [];
    for (const k of this.known.values()) if (!k.erased && k.by === null) out.push(k.ref);
    return out;
  }

  /** The values to clear, each with the one that has to be here first, if any. */
  ended(): Array<{ ref: ValueRef; once: ValueRef | null }> {
    const out: Array<{ ref: ValueRef; once: ValueRef | null }> = [];
    for (const k of this.known.values()) {
      if (k.erased) out.push({ ref: k.ref, once: null });
      else if (k.by !== null) out.push({ ref: k.ref, once: this.end(k).ref });
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Keeping this device's store and folder to what the log says
// ---------------------------------------------------------------------------

/** How long changes are gathered before they are told of: an import's come one after another. */
const TELL_AFTER_MS = 50;

export class Values {
  private readonly base: MultiLog;
  private readonly store: ValuesStore;
  private readonly k0: Uint8Array;
  private readonly creators: LogKey | undefined;
  /** This device's own. */
  readonly own: ValuesLog;

  private readonly index: ValueIndex;
  private readonly owners = new Map<LogKey, LogKey>();
  /** How much of the system view said who owns which log, and whether that was all of it. */
  private ownersRead: { length: number; rewrites: number; all: boolean } | null = null;
  private rewrites = 0;
  private replacementsCame = 0;
  /** The log as the last whole pass found it. */
  private passed = '';

  private readonly logs = new Map<LogKey, ValuesLog>();
  /** Blocks this device waits for, by log and index, each with its value. */
  private waiting = new Map<LogKey, Map<number, ValueRef>>();
  private waitingValues = new Set<string>();
  private readonly here = new Set<string>();
  private readonly cleared = new Set<string>();
  /** Values put and not yet in the log's view, which reading finds and nothing takes for left over. */
  private readonly unnamed = new Map<string, ValueRef>();
  private readonly ownAtOpen: number;
  private lookedForLeftOver = false;
  private foldersRead = new Set<LogKey>();

  private readonly listeners = new Set<(change: ValuesChange) => void>();
  private readonly waitListeners = new Set<() => void>();
  private telling: { arrived: Map<string, ValueRef>; gone: Map<string, ValueRef> } | null = null;
  private tellTimer: ReturnType<typeof setTimeout> | null = null;

  private running: Promise<void> = Promise.resolve();
  private queued: Promise<void> | null = null;
  private readonly offBase: Array<() => void>;
  private closed = false;

  private constructor(args: { base: MultiLog; store: ValuesStore; own: ValuesLog; k0: Uint8Array; creators: LogKey | undefined }) {
    this.base = args.base;
    this.store = args.store;
    this.own = args.own;
    this.ownAtOpen = args.own.length;
    this.k0 = args.k0;
    this.creators = args.creators;
    this.index = new ValueIndex((log) => this.owners.get(log));
    this.offBase = [
      this.base.on('truncate', (to) => {
        this.rewrites++;
        this.index.truncate(to);
      }),
      this.base.on('update', () => void this.follow().catch(() => {})),
    ];
  }

  /**
   * Open the values of the workspace whose base is `base`, with `folder` as
   * where its copy is kept. `creators` is the values log the manifest names:
   * its writer is the base's first.
   */
  static async open(args: {
    base: MultiLog;
    openValues: (opts: { dir: string | null; settled(): Promise<void> }) => Promise<ValuesStore>;
    folder: string;
    k0: Uint8Array;
    creators?: LogKey | undefined;
  }): Promise<Values> {
    let ready: (values: Values) => void;
    const opened = new Promise<Values>((resolve) => (ready = resolve));
    const store = await args.openValues({ dir: `${args.folder}/.workspace/values/v1`, settled: async () => (await opened).settled() });
    const own = await store.create(`values/${args.base.localWriterKey}`);
    const values = new Values({ base: args.base, store, own, k0: args.k0, creators: args.creators ?? (args.base.localWriterKey === args.base.key ? own.key : undefined), rootDid: args.rootDid });
    ready!(values);
    void values.follow().catch(() => {});
    return values;
  }

  // -------------------------------------------------------------------------
  // Following the log
  // -------------------------------------------------------------------------

  /** Bring the store level with the log as this device holds it now. One pass at a time; one asked for during another comes after it. */
  follow(): Promise<void> {
    if (this.queued !== null) return this.queued;
    this.queued = this.running.then(() => {
      this.queued = null;
      const pass = this.closed ? Promise.resolve() : this.pass();
      this.running = pass.catch(() => {});
      return pass;
    });
    return this.queued;
  }

  /** Level with the whole of the log, waiting for any of it that is still on its way. */
  private async settled(): Promise<void> {
    await this.follow();
    while (!this.closed && !this.level) {
      const { ownersRead } = this;
      if (ownersRead !== null && !ownersRead.all) await this.base.getSystem(ownersRead.length);
      else if (this.index.length < this.base.length) await this.base.get(this.index.length);
      await this.follow();
    }
    if (this.closed) throw new Error('the workspace closed');
  }

  /** Whether the whole of the log, as this device knows it, has been followed. */
  private get level(): boolean {
    return this.ownersRead?.all === true && this.index.length >= this.base.length;
  }

  private holds(view: 'data' | 'system', index: number): Promise<boolean> {
    return this.base.holds?.(view, index) ?? Promise.resolve(true);
  }

  private async pass(): Promise<void> {
    // Read before whose each log is, so that every entry up to it is judged by a system view at least as new.
    const { length } = this.base;
    // As it was at the end of the last pass: nothing to do, however many values there are.
    const now = `${length} ${this.base.systemLength} ${this.rewrites} ${this.replacementsCame} ${this.base.writable}`;
    if (now === this.passed) return;
    await this.readOwners();
    // What is held can be read without waiting for a peer; `settled` waits for the rest.
    while (this.ownersRead!.all && this.index.length < Math.min(length, this.base.length)) {
      const at = this.index.length;
      if (!(await this.holds('data', at))) break;
      const { rewrites } = this;
      const stored = await this.base.get(at);
      if (rewrites === this.rewrites && this.index.length === at) this.index.add(stored);
    }
    const live = byLog(this.index.live());
    const ended = byLog(this.index.ended().map((e) => ({ ...e.ref, once: e.once })));
    for (const log of new Set([...live.keys(), ...ended.keys()])) await this.logOf(log);
    for (const [key, log] of this.logs) {
      const wanted = live.get(key) ?? [];
      const over = ended.get(key) ?? [];
      // Nothing that is over is asked for from here on, so no request brings it back.
      log.want(wanted);
      if (!this.foldersRead.has(key)) {
        this.foldersRead.add(key);
        // A file that came back (a sync service's older copy, say) goes again before the others are read.
        await log.dropFiles(over.filter((r) => r.once === null));
        await log.readFolder(wanted);
      }
    }
    await this.note(live);
    for (const [key, over] of ended) {
      const log = this.logs.get(key)!;
      const now: ValueRef[] = [];
      for (const { once, ...ref } of over) {
        const name = nameOf(ref);
        if (this.cleared.has(name) || (once !== null && !(await this.has(once)))) continue;
        now.push(ref);
      }
      const held: ValueRef[] = [];
      for (const ref of now) if (await log.holdsAny(ref)) held.push(ref);
      if (held.length > 0) await log.clear(held);
      for (const ref of now) {
        this.cleared.add(nameOf(ref));
        this.here.delete(nameOf(ref));
        this.tell('gone', ref);
      }
    }
    await this.clearLeftOver();
    if (this.level) this.passed = now;
  }

  private async readOwners(): Promise<void> {
    const length = this.base.systemLength;
    const { rewrites } = this;
    if (this.ownersRead?.all && this.ownersRead.length === length && this.ownersRead.rewrites === rewrites) return;
    this.owners.clear();
    if (this.creators !== undefined) this.owners.set(this.creators, this.base.key);
    let at = 0;
    for (; at < length && (await this.holds('system', at)); at++) {
      const r = JSON.parse(b4a.toString(await this.base.getSystem(at))) as SystemRecord;
      // The first writer to name a log is whose it is: a later one naming it too gains nothing.
      if (r.t === 'writer' && r.values !== undefined && !this.owners.has(r.values)) this.owners.set(r.values, r.key);
    }
    this.ownersRead = { length: at, rewrites, all: at === length };
  }

  private async logOf(key: LogKey): Promise<ValuesLog> {
    let log = this.logs.get(key);
    if (log === undefined) {
      log = key === this.own.key ? this.own : await this.store.open(key);
      this.logs.set(key, log);
      log.onArrived((index) => void this.arrived(key, index).catch(() => {}));
    }
    return log;
  }

  /** Which live values are here, and which blocks of the others are waited for. */
  private async note(live: ReadonlyMap<LogKey, readonly ValueRef[]>): Promise<void> {
    const waiting = new Map<LogKey, Map<number, ValueRef>>();
    const names = new Set<string>();
    for (const [key, refs] of live) {
      const log = this.logs.get(key)!;
      const blocks = new Map<number, ValueRef>();
      for (const ref of refs) {
        const name = nameOf(ref);
        this.unnamed.delete(name);
        this.cleared.delete(name);
        if (this.here.has(name)) continue;
        if (await log.has(ref)) {
          this.came(ref);
          continue;
        }
        names.add(name);
        for (let i = 0; i < ref.count; i++) blocks.set(ref.first + i, ref);
      }
      if (blocks.size > 0) waiting.set(key, blocks);
    }
    const was = this.waitingValues.size;
    this.waiting = waiting;
    this.waitingValues = names;
    // One may have come while the others were looked for.
    for (const [key, blocks] of waiting) for (const ref of new Set(blocks.values())) if (await this.logs.get(key)!.has(ref)) this.came(ref);
    if ((was === 0) !== (this.waitingValues.size === 0)) this.waitChanged();
  }

  private came(ref: ValueRef): void {
    const name = nameOf(ref);
    this.here.add(name);
    this.waitingValues.delete(name);
    for (const each of this.index.readingAs(ref)) this.tell('arrived', each);
  }

  private async arrived(key: LogKey, index: number): Promise<void> {
    const ref = this.waiting.get(key)?.get(index);
    if (ref === undefined || this.here.has(nameOf(ref)) || !(await this.logs.get(key)!.has(ref)) || this.here.has(nameOf(ref))) return;
    this.came(ref);
    const replaced = this.index.readingAs(ref).length > 1;
    if (this.waitingValues.size === 0) this.waitChanged();
    // What it replaces can go now.
    if (!replaced) return;
    this.replacementsCame++;
    await this.follow();
  }

  /**
   * Values this device put in an earlier run that no entry names: the process
   * stopped between the two. Nobody knows of them, so nobody could ever erase
   * them. Only a writer's: another's entry may still be taken.
   */
  private async clearLeftOver(): Promise<void> {
    if (this.lookedForLeftOver || !this.base.writable || !this.level) return;
    this.lookedForLeftOver = true;
    const named = new Set<number>();
    for (const ref of [...this.index.live(), ...this.index.ended().map((e) => e.ref)]) {
      if (ref.log === this.own.key) for (let i = 0; i < ref.count; i++) named.add(ref.first + i);
    }
    const over: ValueRange[] = [];
    for (let i = 0; i < this.ownAtOpen; i++) if (!named.has(i) && (await this.own.has({ first: i, count: 1 }))) over.push({ first: i, count: 1 });
    if (over.length > 0) await this.own.clear(over);
  }

  // -------------------------------------------------------------------------
  // For the workspace
  // -------------------------------------------------------------------------

  /** Append values, sealed already, to this device's own log. */
  async put(sealed: ReadonlyArray<readonly Uint8Array[]>): Promise<ValueRef[]> {
    const first = await this.own.append(sealed.flat());
    let at = first;
    return sealed.map((blocks) => {
      const ref = { log: this.own.key, first: at, count: blocks.length };
      at += blocks.length;
      this.unnamed.set(nameOf(ref), ref);
      return ref;
    });
  }

  /** How `ref` stands now. Never waits for a peer. */
  async read(ref: ValueRef, ring: Keyring, selves: ReadonlyArray<{ did: Did; secretKey: Uint8Array }>): Promise<ValueState> {
    const now = this.index.now(ref) ?? this.unnamed.get(nameOf(ref)) ?? null;
    if (now === 'erased') return { state: 'erased' };
    if (now === null) return { state: 'waiting' };
    const log = now.log === this.own.key ? this.own : await this.logOf(now.log);
    const blocks = await Promise.all(Array.from({ length: now.count }, (_, i) => log.get(now.first + i)));
    if (blocks.some((b) => b === null)) return { state: 'waiting' };
    return openValue(blocks as Uint8Array[], ring, selves, this.k0);
  }

  /** The paths `ref` was brought on: what it takes to end it. Null when the log hasn't brought it. */
  pathsOf(ref: ValueRef): readonly string[] | null {
    return this.index.pathsOf(ref);
  }

  /** What `ref` was last sealed as, or null when it is erased or the log hasn't brought it. */
  latest(ref: ValueRef): ValueRef | null {
    const now = this.index.now(ref);
    return now === 'erased' ? null : now;
  }

  /** Whether each of these, as it was last sealed, is on this device. */
  async haveAll(refs: readonly ValueRef[]): Promise<boolean> {
    for (const ref of refs) {
      const now = this.latest(ref);
      if (now === null || !(await this.has(now))) return false;
    }
    return true;
  }

  private async has(ref: ValueRef): Promise<boolean> {
    return this.here.has(nameOf(ref)) || (await (await this.logOf(ref.log)).has(ref));
  }

  /** How many values the log wants that aren't here. */
  get missing(): number {
    return this.waitingValues.size;
  }

  /** Resolves once the whole log is read and every value it wants is here. */
  async caughtUp(): Promise<void> {
    await this.settled();
    while (this.waitingValues.size > 0 && !this.closed) await new Promise<void>((resolve) => {
      const off = this.onWaiting(() => {
        off();
        resolve();
      });
    });
  }

  /** Hear when `missing` becomes none, or stops being none. */
  onWaiting(cb: () => void): () => void {
    this.waitListeners.add(cb);
    return () => {
      this.waitListeners.delete(cb);
    };
  }

  private waitChanged(): void {
    for (const cb of [...this.waitListeners]) cb();
  }

  onChange(cb: (change: ValuesChange) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private tell(what: 'arrived' | 'gone', ref: ValueRef): void {
    if (this.listeners.size === 0) return;
    this.telling ??= { arrived: new Map(), gone: new Map() };
    this.telling[what].set(nameOf(ref), ref);
    this.tellTimer ??= setTimeout(() => {
      const { arrived, gone } = this.telling!;
      this.telling = null;
      this.tellTimer = null;
      for (const cb of this.listeners) cb({ arrived: [...arrived.values()], gone: [...gone.values()] });
    }, TELL_AFTER_MS);
  }

  /** Write the folder's copy: what is wanted and here, and nothing that is over. Returns how many files. */
  async writeFolder(): Promise<number> {
    await this.follow();
    const live = byLog(this.index.live());
    const ended = byLog(this.index.ended().map((e) => e.ref));
    let written = 0;
    for (const [key, log] of this.logs) {
      await log.dropFiles((ended.get(key) ?? []).filter((r) => this.cleared.has(nameOf(r))));
      written += await log.writeFolder(live.get(key) ?? []);
    }
    return written;
  }

  close(): void {
    this.closed = true;
    for (const off of this.offBase) off();
    if (this.tellTimer !== null) clearTimeout(this.tellTimer);
    this.tellTimer = null;
    this.listeners.clear();
    this.waitChanged();
  }
}

function byLog<T extends ValueRef>(refs: readonly T[]): Map<LogKey, T[]> {
  const out = new Map<LogKey, T[]>();
  for (const r of refs) {
    const list = out.get(r.log);
    if (list) list.push(r);
    else out.set(r.log, [r]);
  }
  return out;
}
