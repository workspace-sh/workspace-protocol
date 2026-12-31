// How far an erasure has got: which of the devices that could read the table
// have said that they carried it out (erase.ts), and which are left.
//
// Every device that could read the table when it was erased from counts, and
// none let in since: those never had what was erased. One that has lost its
// access meanwhile keeps what had reached it, and hears of nothing: it isn't
// waited for, and it is said that there are such.

import { readFile } from 'fs/promises';

import { writeWhole } from '@workspace.sh/p2p-runtime/whole-file';

import type { Did } from '@workspace.sh/p2p-runtime';

import { membership, pathRank, RANK, type Membership, type SystemRecord } from './base.ts';
import type { EraseReason, ErasureRecord } from './erase.ts';
import type { FormsRecord } from './forms.ts';

/** A device an erasure is for. */
export interface ErasureDevice {
  did: Did;
  /** It has said that nothing of what was erased is left on it. */
  done: boolean;
  /** The one asking. */
  self?: true;
  /** The Owner's: it acts as the root, so its DID is the workspace's, and no name goes with that. */
  owner?: true;
  /** Which device of the Owner's it is, by its own DID, where the log says: what it is named by. */
  device?: Did;
  /** Connected to this one now; or when it last was, epoch ms. Absent where this device has never met it. */
  seen?: 'now' | number;
}

export interface ErasureProgress {
  /** The erasure's record, by its name. */
  cid: string;
  path: string;
  reason: EraseReason;
  /** The day, epoch ms. */
  at: number;
  whole: boolean;
  by: Did;
  /** Whether whoever asks manages the table: they may be told who is left. Otherwise it is theirs, being by them or of what they sent. */
  manages: boolean;
  devices: ErasureDevice[];
  /** How many could read the table and no longer may, and never said that they carried it out. */
  lost: number;
}

/** The devices that read `path`, by the log: members' own, and the Owner's, which is the root there. */
function readersOf(state: Membership, root: Did, path: string): Set<Did> {
  const out = new Set<Did>([root]);
  for (const did of state.members) if (!state.removed.has(did) && pathRank(state, root, did, path) >= RANK.viewer) out.add(did);
  return out;
}

/** Every erasure this device's member may ask about, oldest first. `seen`: when this device last met each other. */
export function erasureProgress(records: readonly SystemRecord[], given: { root: Did; self: Did; ownerDevice?: Did; seen: (did: Did) => ErasureDevice['seen'] }): ErasureProgress[] {
  const all = records as readonly (SystemRecord | ErasureRecord | FormsRecord)[];
  const { root, self } = given;
  const state = membership(records);
  const memberOf = (did: Did) => state.via.get(did) ?? did;
  const done = new Map<string, Set<Did>>();
  for (const r of all) if (r.t === 'erase-done') for (const cid of r.of) done.set(cid, (done.get(cid) ?? new Set()).add(r.by));
  const out: ErasureProgress[] = [];
  const now = new Map<string, Set<Did>>();
  all.forEach((r, i) => {
    if (r.t !== 'erase' || r.waits) return;
    const manages = self === root || pathRank(state, root, self, r.path) >= RANK.manager;
    if (!manages && memberOf(r.by) !== memberOf(self)) return;
    if (!now.has(r.path)) now.set(r.path, readersOf(state, root, r.path));
    const said = done.get(r.cid) ?? new Set<Did>();
    const devices: ErasureDevice[] = [];
    let lost = 0;
    const then = membership(records.slice(0, i));
    for (const did of readersOf(then, root, r.path)) {
      if (!now.get(r.path)!.has(did) && !said.has(did)) {
        lost++;
        continue;
      }
      const met = did === self ? undefined : given.seen(did === root ? (given.ownerDevice ?? did) : did);
      devices.push({ did, done: said.has(did), ...(did === self ? { self: true as const } : {}), ...(did === root ? { owner: true as const, ...(given.ownerDevice === undefined ? {} : { device: given.ownerDevice }) } : {}), ...(met === undefined ? {} : { seen: met }) });
    }
    // Removed before, and so never told: they kept what they had then.
    for (const did of then.removed) if (state.removed.has(did)) lost++;
    out.push({ cid: r.cid, path: r.path, reason: r.reason, at: r.at, whole: r.whole === true, by: r.by, manages, devices, lost });
  });
  return out;
}

/** When this device last met each other one, kept beside its store: no log says so. */
export class LastMet {
  private readonly path: string | null;
  private readonly times = new Map<string, number>();
  private now = new Set<string>();
  private readonly loaded: Promise<void>;
  private saving: Promise<void> = Promise.resolve();

  constructor(path: string | null) {
    this.path = path;
    this.loaded = this.load();
  }

  private async load(): Promise<void> {
    if (this.path === null) return;
    try {
      const kept = JSON.parse(await readFile(this.path, 'utf8')) as Record<string, unknown>;
      for (const [did, at] of Object.entries(kept)) if (typeof at === 'number' && !this.times.has(did)) this.times.set(did, at);
    } catch {
      // Nobody met yet, or it can't be read: they are met again.
    }
  }

  /** Who is connected now: those who have just come, and those who have just gone, were last met now. */
  connected(dids: readonly string[], at = Date.now()): void {
    const now = new Set(dids);
    const changed = [...now].filter((d) => !this.now.has(d)).concat([...this.now].filter((d) => !now.has(d)));
    this.now = now;
    if (changed.length === 0) return;
    for (const did of changed) this.times.set(did, at);
    this.save();
  }

  /** Kept as it is now, as the workspace closes. */
  async close(at = Date.now()): Promise<void> {
    for (const did of this.now) this.times.set(did, at);
    if (this.now.size > 0) this.save();
    this.now = new Set();
    await this.saving;
  }

  private save(): void {
    if (this.path === null) return;
    const path = this.path;
    this.saving = this.saving.then(async () => {
      await this.loaded;
      try {
        await writeWhole(path, JSON.stringify(Object.fromEntries(this.times)), { folder: true });
      } catch {
        // Known until the app quits, then.
      }
    });
  }

  async ready(): Promise<void> {
    await this.loaded;
  }

  seen = (did: string): 'now' | number | undefined => (this.now.has(did) ? 'now' : this.times.get(did));
}
