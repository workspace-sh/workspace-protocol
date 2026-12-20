// A fake multi-writer base for the fake runtimes in these tests.
//
// Every device's blocks go into one shared list, in the order they were
// appended, and every device replays that list through the real `apply` to
// build its views. That is a total order Autobase would also accept, which is
// all the workspace's rules (who may write, revocation) need to be tested
// against. Autobase's own ordering is tested in p2p-runtime (bases.test.ts).

import type { BaseHost, BaseNode, BaseOptions, BaseView, LogKey, MultiLog } from '@workspace.sh/p2p-runtime';
import { createHash } from 'node:crypto';

interface Shared {
  nodes: Array<{ from: LogKey; value: Uint8Array; optimistic: boolean; length: number }>;
  instances: Set<FakeBase>;
}

const shared = new Map<LogKey, Shared>();
let counter = 0;

class ListView implements BaseView {
  blocks: Uint8Array[] = [];
  get length() {
    return this.blocks.length;
  }
  async get(i: number) {
    return this.blocks[i]!;
  }
  async append(b: Uint8Array) {
    this.blocks.push(b);
  }
}

class FakeBase implements MultiLog {
  readonly key: LogKey;
  readonly localWriterKey: LogKey;
  private data = new ListView();
  private system = new ListView();
  private writers = new Set<LogKey>();
  private readonly updateListeners = new Set<() => void>();
  private readonly writableListeners = new Set<() => void>();
  private readonly truncateListeners = new Set<(to: number) => void>();
  private readonly s: Shared;
  private readonly opts: BaseOptions;

  readonly device: string;

  constructor(key: LogKey, local: LogKey, opts: BaseOptions, device = '') {
    this.device = device;
    this.opts = opts;
    this.key = key;
    this.localWriterKey = local;
    this.s = shared.get(key)!;
    this.s.instances.add(this);
  }

  get writable() {
    return this.writers.has(this.localWriterKey);
  }
  get length() {
    return this.data.length;
  }
  get(i: number) {
    return this.data.get(i);
  }
  get systemLength() {
    return this.system.length;
  }
  getSystem(i: number) {
    return this.system.get(i);
  }

  /** Replay every block from the start: a fresh, deterministic view. */
  async recompute(): Promise<void> {
    const wasWritable = this.writable;
    const data = new ListView();
    const system = new ListView();
    const writers = new Set<LogKey>([this.key]);
    // A device cut off sees only what was there when it was.
    const seen = cutOffAt.get(this.device)?.get(this.key) ?? this.s.nodes.length;
    for (const n of this.s.nodes.slice(0, seen)) {
      const isWriter = writers.has(n.from);
      if (!isWriter && !n.optimistic) continue;
      const host: BaseHost = {
        addWriter: async (k) => void writers.add(k),
        removeWriter: async (k) => void writers.delete(k),
        ackWriter: async () => {},
      };
      const node: BaseNode = { value: n.value, from: n.from, length: n.length, heads: [], optimistic: n.optimistic && !isWriter };
      await this.opts.apply([node], { data, system }, host);
    }
    // Where the replay differs from the view it replaces is a reorder, as Autobase reports one: the view truncated there.
    const before = this.data.blocks;
    let same = 0;
    while (same < before.length && same < data.blocks.length && Buffer.compare(before[same]!, data.blocks[same]!) === 0) same++;
    this.data = data;
    this.system = system;
    this.writers = writers;
    if (same < before.length) for (const cb of this.truncateListeners) cb(same);
    for (const cb of this.updateListeners) cb();
    if (wasWritable !== this.writable) for (const cb of this.writableListeners) cb();
  }

  async append(block: Uint8Array, opts: { optimistic?: boolean } = {}) {
    if (!this.writable && !opts.optimistic) throw new Error('not writable');
    const length = this.s.nodes.filter((n) => n.from === this.localWriterKey).length + 1;
    this.s.nodes.push({ from: this.localWriterKey, value: block, optimistic: opts.optimistic === true, length });
    for (const b of this.s.instances) await b.recompute();
  }

  async update() {
    await this.recompute();
  }

  on(event: 'update' | 'writable', cb: () => void): () => void;
  on(event: 'truncate', cb: (to: number) => void): () => void;
  on(event: 'update' | 'writable' | 'truncate', cb: (() => void) | ((to: number) => void)): () => void {
    if (event === 'truncate') {
      const listener = cb as (to: number) => void;
      this.truncateListeners.add(listener);
      return () => {
        this.truncateListeners.delete(listener);
      };
    }
    const set = event === 'update' ? this.updateListeners : this.writableListeners;
    const listener = cb as () => void;
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  async close() {
    this.s.instances.delete(this);
  }
}

/** A writer key as the runtime gives one: 32 bytes, hex. Derived from a label so tests stay deterministic. */
function hexKey(label: string): LogKey {
  return createHash('sha256').update(label).digest('hex');
}

/** The base methods for a fake runtime; `device` tells this runtime's writer key apart. */
export function fakeBases(device: string) {
  return {
    async createBase(opts: BaseOptions): Promise<MultiLog> {
      const key = hexKey(`base${counter++}`);
      shared.set(key, { nodes: [], instances: new Set() });
      creatorOf.set(key, device);
      const b = new FakeBase(key, key, opts, device);
      await b.recompute();
      return b;
    },
    async openBase(key: LogKey, opts: BaseOptions): Promise<MultiLog> {
      if (!shared.has(key)) shared.set(key, { nodes: [], instances: new Set() });
      // The creator reopening gets its own key back: it is the base's writer.
      const local = creatorOf.get(key) === device ? key : hexKey(`${key}@${device}`);
      const b = new FakeBase(key, local, opts, device);
      await b.recompute();
      return b;
    },
  };
}

/** Which device created each base, so reopening on that device writes as the creator. */
export const creatorOf = new Map<LogKey, string>();

/** For each device cut off, how many blocks of each base it had then. */
const cutOffAt = new Map<string, Map<LogKey, number>>();

/** Cut `device` off: its bases stop taking in what any other device appends, as a device nobody admits does. */
export function cutOff(device: string): void {
  const at = new Map<LogKey, number>();
  for (const [key, s] of shared) at.set(key, s.nodes.length);
  cutOffAt.set(device, at);
}

/** Connect `device` again: its bases take in everything they missed. */
export async function reconnect(device: string): Promise<void> {
  cutOffAt.delete(device);
  for (const s of shared.values()) for (const b of s.instances) if (b.device === device) await b.recompute();
}

/**
 * Reorder two blocks in every base, as Autobase does when it merges writers'
 * blocks that were made concurrently, and replay every device: views that held
 * them report the rewrite.
 */
export async function swapBlocks(a: number, b: number): Promise<void> {
  for (const s of shared.values()) {
    if (Math.max(a, b) >= s.nodes.length) continue;
    [s.nodes[a], s.nodes[b]] = [s.nodes[b]!, s.nodes[a]!];
    for (const base of s.instances) await base.recompute();
  }
}
