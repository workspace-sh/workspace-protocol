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
//   moved     tables and folders that are somewhere else now: values brought on
//             the old path count as brought on the new one from then on, so
//             whoever edits there can end them.
//
// What a form asks, and a member's answer to it, are brought by their records
// in the system view instead (forms.ts): whoever wrote one needn't be a
// writer, and has no entry to say it in. What a form asks is over once a later
// record says so, with no entry to end it.
//
// Ending a value takes an edit of every path it was brought on, which `apply`
// has already checked against the paths in the block's header.
//
// Nothing here waits for a value. Asking a peer for a cleared block never
// finishes, so a read says how a value stands and an event says when it comes.

import b4a from 'b4a';
import { open, publicKeyFromDid, seal, SEAL_OVERHEAD, unwrap, wrap, type Did, type LogKey, type MultiLog, type ValueRange, type ValuesLog, type ValuesStore } from '@workspace.sh/p2p-runtime';

import { pathNow, tablesMovedIn, unwrapData, type SystemRecord } from './base.ts';
import { formKey } from './forms.ts';
import { isDid, isWorkspacePath, MAX_BOXES, pathUnder, readBlock, readBoxes, type BlockHeader, type Keyring, type KeyRef } from './keys.ts';
import { readRuns, runsOf } from './value-runs.ts';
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
 * readers, or saying it is for every member, who all hold the workspace's own),
 * the content sealed under it with its length and its padding, cut
 * into blocks, each sealed again under the workspace's own key.
 */
export function sealValue(content: Uint8Array, under: { ref: KeyRef; key: Uint8Array } | { to: readonly string[]; random: (n: number) => Uint8Array } | 'members', k0: Uint8Array): Uint8Array[] {
  if (content.byteLength > MAX_VALUE_BYTES) throw new Error(`a value is at most ${MAX_VALUE_BYTES} bytes, got ${content.byteLength}`);
  let key: Uint8Array;
  let head: Uint8Array;
  if (under === 'members') {
    key = k0;
    head = b4a.from(JSON.stringify({ members: true }));
  } else if ('ref' in under) {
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
    const head = JSON.parse(b4a.toString(whole.subarray(5, body))) as { key?: unknown; to?: unknown; members?: unknown };
    let key: Uint8Array | null = null;
    let sealed: Extract<ValueState, { state: 'here' }>['for'] = 'to';
    if (head.members === true) {
      key = k0;
      sealed = 'members';
    } else if (typeof head.key === 'string') {
      key = ring.named(head.key);
      const kind = ring.kindOf(head.key);
      sealed = kind === 'editors' || kind === 'group' ? kind : 'readers';
    } else {
      for (const b of readBoxes(head.to) ?? []) {
        const self = 'to' in b ? selves.find((s) => s.did === b.to) : undefined;
        if (self) key = unwrap(b4a.from(b.box, 'base64'), self.secretKey);
      }
    }
    if (key === null) return { state: 'locked' };
    const inner = open(whole.subarray(body), key);
    const length = new DataView(inner.buffer, inner.byteOffset, inner.byteLength).getUint32(0);
    if (4 + length > inner.byteLength) return { state: 'damaged' };
    return { state: 'here', bytes: inner.slice(4, 4 + length), for: sealed };
  } catch {
    return { state: 'damaged' };
  }
}

// ---------------------------------------------------------------------------
// In a block's header
// ---------------------------------------------------------------------------

/** What a block's header says of values. */
export interface EntryValues {
  values: readonly ValueRef[];
  clears: readonly ValueRef[];
  replaces: ReadonlyArray<{ from: ValueRef; to: ValueRef }>;
  /** Paths, a folder's ending `/`. */
  moved: ReadonlyArray<{ from: string; to: string }>;
}

export function valuesHeader(v: Partial<EntryValues>): Record<string, unknown> {
  return {
    ...(v.values?.length ? { values: runsOf(v.values) } : {}),
    ...(v.clears?.length ? { clears: runsOf(v.clears) } : {}),
    ...(v.replaces?.length ? { replaces: { from: runsOf(v.replaces.map((r) => r.from)), to: runsOf(v.replaces.map((r) => r.to)) } } : {}),
    ...(v.moved?.length ? { moved: v.moved.map(({ from, to }) => ({ from, to })) } : {}),
  };
}

/** What a header says of values, or null when it says nothing, or nothing that reads. */
export function readValuesHeader(header: BlockHeader): EntryValues | null {
  if (header.values === undefined && header.clears === undefined && header.replaces === undefined && header.moved === undefined) return null;
  const values = readRuns(header.values);
  const clears = readRuns(header.clears);
  const pairs = (header.replaces ?? {}) as { from?: unknown; to?: unknown };
  const from = readRuns(pairs.from);
  const to = readRuns(pairs.to);
  const moved = (header.moved ?? []) as Array<{ from?: unknown; to?: unknown } | null>;
  if (values === null || clears === null || from === null || to === null || from.length !== to.length) return null;
  if (!Array.isArray(moved) || !moved.every((m) => isWorkspacePath(m?.from) && isWorkspacePath(m?.to))) return null;
  return { values, clears, replaces: from.map((f, i) => ({ from: f, to: to[i]! })), moved: moved as EntryValues['moved'] };
}

// ---------------------------------------------------------------------------
// What the log says of every value
// ---------------------------------------------------------------------------

const nameOf = (r: ValueRef): string => `${r.log}/${r.first}+${r.count}`;

interface Known {
  ref: ValueRef;
  /** Where it is now: what it takes to end it. */
  paths: readonly string[];
  /** The value it is a sealing of, first of all: erasing one erases them all. */
  root: Known;
  /** What it was sealed again as, when the log has that. */
  by: Known | null;
  erased: boolean;
}

/** Values a form's record brought: what it asks, or an answer to it. */
export interface FormValues {
  refs: readonly ValueRef[];
  path: string;
  /** Published again since, taken back, or its table erased whole. */
  over: boolean;
}

/** Every value the log has brought, and what became of it: built from the data view's blocks, in order. */
export class ValueIndex {
  private readonly blocks: Array<{ by: LogKey; paths: readonly string[]; said: EntryValues; made: boolean } | null> = [];
  /** Where tables went, as the blocks say: what one brings at an old path is on the path the table has now. */
  private tables: Array<Extract<SystemRecord, { t: 'table-moved' }>> = [];
  private known = new Map<string, Known>();
  private families = new Map<Known, Known[]>();
  private readonly owns: (writer: LogKey, log: LogKey) => boolean;
  /** What forms ask, and members' answers to them, as the system view has them, brought before any entry. */
  private forms: readonly FormValues[] = [];

  /** `owns`: whether a values log is the one of the device that writes to `writer`. */
  constructor(owns: (writer: LogKey, log: LogKey) => boolean) {
    this.owns = owns;
  }

  /** The values forms and members' answers brought, all of them as the log has them now. */
  setForms(forms: readonly FormValues[]): void {
    const same = (a: FormValues, b: FormValues | undefined) => b !== undefined && a.path === b.path && a.over === b.over && a.refs.length === b.refs.length && a.refs.every((r, i) => nameOf(r) === nameOf(b.refs[i]!));
    if (forms.length === this.forms.length && forms.every((f, i) => same(f, this.forms[i]))) return;
    this.forms = forms;
    // Entries already read may name one that had not been heard of.
    this.refold();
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
    const block = said === null ? null : { by: by!, paths: header!.paths, said, made: header!.made === true };
    this.blocks.push(block);
    if (block !== null) this.fold(block);
  }

  /** The view was rewritten from block `to` on. */
  truncate(to: number): void {
    if (to >= this.blocks.length) return;
    const dropped = this.blocks.splice(to);
    if (dropped.every((b) => b === null)) return;
    this.refold();
  }

  private refold(): void {
    this.known = new Map();
    this.families = new Map();
    this.tables = [];
    for (const { refs, path, over } of this.forms) {
      for (const ref of refs) if (this.bring(ref, [path]) && over) this.known.get(nameOf(ref))!.erased = true;
    }
    for (const block of this.blocks) if (block !== null) this.fold(block);
  }

  private bring(ref: ValueRef, paths: readonly string[]): boolean {
    const name = nameOf(ref);
    if (this.known.has(name)) return false;
    const made = { ref, paths, by: null, erased: false } as unknown as Known;
    made.root = made;
    this.known.set(name, made);
    this.families.set(made, [made]);
    return true;
  }

  private fold({ by, paths, said, made }: NonNullable<(typeof this.blocks)[number]>): void {
    const brought = new Set<string>();
    const moves = tablesMovedIn({ paths, moved: said.moved, made }, this.tables);
    if (moves.length > 0) this.tables.push({ t: 'table-moved', moves });
    const at = this.tables.length === 0 ? paths : paths.map((p) => pathNow(this.tables, p));
    for (const ref of said.values) {
      if (paths.length > 0 && this.owns(by, ref.log) && this.bring(ref, at)) brought.add(nameOf(ref));
    }
    const mayEnd = (k: Known | undefined): k is Known => k !== undefined && k.paths.every((p) => paths.includes(p) || at.includes(p));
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
    // `apply` kept the entry, so its writer may edit every path it names (none: all of them). It moves nothing else.
    const names = (path: string) => paths.length === 0 || paths.some((p) => pathUnder(path, p));
    for (const { from, to } of said.moved) {
      if (!names(from) || !names(to) || from.endsWith('/') !== to.endsWith('/')) continue;
      for (const k of this.known.values()) {
        if (k.paths.some((p) => pathUnder(p, from))) k.paths = k.paths.map((p) => (pathUnder(p, from) ? to + p.slice(from.length) : p));
      }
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
  private readonly rootDid: Did;
  /** This device's own. */
  readonly own: ValuesLog;

  private readonly index: ValueIndex;
  /** The device each values log is, and the device that writes to each writer key. */
  private readonly owners = new Map<LogKey, Did>();
  private readonly writers = new Map<LogKey, Did>();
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

  private constructor(args: { base: MultiLog; store: ValuesStore; own: ValuesLog; k0: Uint8Array; creators: LogKey | undefined; rootDid: Did }) {
    this.base = args.base;
    this.store = args.store;
    this.own = args.own;
    this.ownAtOpen = args.own.length;
    this.k0 = args.k0;
    this.creators = args.creators;
    this.rootDid = args.rootDid;
    this.index = new ValueIndex((writer, log) => this.owners.has(log) && this.owners.get(log) === this.writers.get(writer));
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
    rootDid: Did;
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

  /** Clear everything the log says to; false where some of it is in a folder that can't be written to. */
  async clearedAll(): Promise<boolean> {
    await this.follow();
    return ![...this.logs.values()].some((log) => log.clearing);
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
    this.writers.clear();
    // The base's first writer is the Owner's device, which isn't a recorded member: it acts as the root.
    this.writers.set(this.base.key, this.rootDid);
    if (this.creators !== undefined) this.owners.set(this.creators, this.rootDid);
    const forms: FormValues[] = [];
    const asked = new Map<string, FormValues>();
    const end = (f: FormValues | undefined) => {
      if (f !== undefined) f.over = true;
    };
    let at = 0;
    for (; at < length && (await this.holds('system', at)); at++) {
      const r = JSON.parse(b4a.toString(await this.base.getSystem(at))) as SystemRecord;
      // The first device to name a log is whose it is: a later one naming it too gains nothing.
      if (r.t === 'writer') {
        this.writers.set(r.key, r.did);
        if (r.values !== undefined && !this.owners.has(r.values)) this.owners.set(r.values, r.did);
      } else if (r.t === 'form' || r.t === 'unform' || r.t === 'form-entry') {
        // Only what a form asks now is kept, and an answer until an entry ends it.
        if (r.t !== 'form-entry') end(asked.get(formKey(r.path, r.form)));
        const refs = (r.t === 'unform' ? null : readRuns(r.t === 'form' ? r.definition : r.values)) ?? [];
        const log = refs[0]?.log;
        if (log === undefined || r.t === 'unform') continue;
        const by = r.t === 'form' ? r.by : r.device;
        if (!this.owners.has(log)) this.owners.set(log, by);
        if (this.owners.get(log) !== by) continue;
        const made = { refs, path: r.path, over: false };
        forms.push(made);
        if (r.t === 'form') asked.set(formKey(r.path, r.form), made);
      } else if (r.t === 'erase' && r.whole === true) {
        for (const f of forms) if (f.path === r.path) end(f);
      }
    }
    this.index.setForms(forms);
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

  /** Let go of values put here that the log didn't take. */
  async forget(refs: readonly ValueRef[]): Promise<void> {
    for (const ref of refs) this.unnamed.delete(nameOf(ref));
    await this.own.clear(refs.filter((r) => this.index.now(r) === null));
  }

  /** How `ref` stands now. Never waits for a peer. */
  async read(ref: ValueRef, ring: Keyring, selves: ReadonlyArray<{ did: Did; secretKey: Uint8Array }>): Promise<ValueState> {
    const now = this.index.now(ref) ?? this.unnamed.get(nameOf(ref)) ?? null;
    if (now === 'erased') return { state: 'erased' };
    if (now === null) return { state: 'waiting' };
    const blocks = await this.blocksOf(now);
    if (blocks !== null) return openValue(blocks, ring, selves, this.k0);
    // Sealed again, and the new one is still on its way: what this device had is not cleared until then, and is read. Not
    // that it can't open what it had: the new one may be for it.
    for (const was of this.index.readingAs(now)) {
      const had = await this.blocksOf(was);
      const opened = had === null ? null : openValue(had, ring, selves, this.k0);
      if (opened?.state === 'here') return { ...opened, old: true };
    }
    return { state: 'waiting' };
  }

  private async blocksOf(ref: ValueRef): Promise<Uint8Array[] | null> {
    const log = await this.logOf(ref.log);
    const blocks = await Promise.all(Array.from({ length: ref.count }, (_, i) => log.get(ref.first + i)));
    return blocks.some((b) => b === null) ? null : (blocks as Uint8Array[]);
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
