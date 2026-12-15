// Who this workspace has been told is no longer a member.
//
// The gate needs one question answered synchronously — "is this delegation
// revoked?", by CID — while the answer arrives asynchronously, in blocks of a replicated log
// that keeps growing. This holds the answer between those two facts: read what
// the log has, keep reading as it grows, and be a plain `has` to the gate.
//
// The gate consults this when a connection opens. A peer already connected
// when its revocation arrives is dropped by the gate's `watchAdmitted`, which
// hears `onChange` and ends every connection whose membership rests on a
// revoked CID. It meets the gate again on its next connection, and is refused.
//
// It also holds who the workspace's log has removed (a `remove` record, which
// any Admin or Manager may make, where a `/ucan/revoke` may only come from an
// issuer in the revoked chain): the gate refuses those too, by DID.

import { scanRevocations, type Revocation } from '@workspace.sh/portable-bootstrap';
import type { Did, Log } from '@workspace.sh/p2p-runtime';

/** A removal the log made, as the gate and status read it. */
export interface Removal {
  /** The CID of the invocation that removed them. */
  cid: string;
  /** That invocation, in a container: what a refusing gate sends as its reason. Absent for a record made before it was kept. */
  container?: Uint8Array;
  /** When, whole seconds since epoch, if the invocation says. */
  at?: number;
}

export class RevokedMembers {
  /** By the revoked delegation's CID. */
  private readonly revocations = new Map<string, Revocation>();
  private cursor = 0;
  private log: Log | null = null;
  private rootDid: Did | null = null;
  private unsubscribe: (() => void) | null = null;
  /** In flight, so a burst of appends reads the log once rather than per block. */
  private reading: Promise<void> | null = null;
  private again = false;
  private readonly listeners = new Set<() => void>();
  /**
   * Revoked, then let back in: the admin admitted them again after removing
   * them (the base's records say so, in order). A revocation stays in the log
   * for good, so this is what lets a device come back without new keys.
   */
  private readmitted = new Set<Did>();
  /** Who the log has removed, and the devices they vouched for, by DID: replaced whenever the log is read. */
  private removedInLog = new Map<Did, Removal>();
  /** Removals of this device another device told it of, before its own log says so. */
  private readonly heard = new Map<Did, Removal>();
  /** Reads the log's removals again when the gate asks, once a base exists. */
  private readRemovals: (() => Promise<void>) | null = null;

  /** The earliest revocation of a delegation to `did`, if one has been read. */
  of(did: Did): Revocation | undefined {
    if (this.readmitted.has(did)) return undefined;
    return [...this.revocations.values()].filter((r) => r.subject === did).sort((a, b) => a.at - b.at)[0];
  }

  /**
   * Who has been let back in since they were revoked. Replaces what was
   * known; told again whenever the base's membership changes.
   */
  readmit(dids: ReadonlySet<Did>): void {
    const same = dids.size === this.readmitted.size && [...dids].every((d) => this.readmitted.has(d));
    if (same) return;
    this.readmitted = new Set(dids);
    for (const cb of this.listeners) cb();
  }

  /**
   * Who the log has removed now, and the CID of every removal it holds
   * (applied or since undone). Replaces what was known; anyone new in it is a
   * change (the gate drops their connections), as is anyone let back in. A
   * removal heard from a peer stands until the log holds it: from then on the
   * log decides.
   */
  setRemovals(removals: ReadonlyMap<Did, Removal>, known: ReadonlySet<string>): void {
    let changed = removals.size !== this.removedInLog.size || [...removals].some(([did, r]) => this.removedInLog.get(did)?.cid !== r.cid);
    for (const [did, r] of this.heard) {
      if (!known.has(r.cid)) continue;
      this.heard.delete(did);
      changed = true;
    }
    if (!changed) return;
    this.removedInLog = new Map(removals);
    for (const cb of this.listeners) cb();
  }

  /** Whether the gate refuses `did` because the log removed it (or the member that vouched for it). */
  isRemoved(did: Did): boolean {
    return this.removedInLog.has(did);
  }

  /** The log's removal of `did`, if it is removed. */
  removal(did: Did): Removal | undefined {
    return this.removedInLog.get(did);
  }

  /** Everyone the log has removed now, with the removal. */
  removals(): ReadonlyMap<Did, Removal> {
    return this.removedInLog;
  }

  /** Take in a removal of `did` (this device) a peer sent as its reason, once it has been checked. */
  hear(did: Did, removal: Removal): void {
    if (this.heard.get(did)?.cid === removal.cid) return;
    this.heard.set(did, removal);
    for (const cb of this.listeners) cb();
  }

  /**
   * When `did` was removed from the log, whole seconds, if it is: as its own
   * log says, else as a peer that refused it said (until the log holds that
   * removal and says otherwise). `at` falls back to when it was learnt.
   */
  removedAt(did: Did): number | undefined {
    const r = this.removedInLog.get(did) ?? this.heard.get(did);
    return r === undefined ? undefined : r.at ?? this.learnt.get(r.cid) ?? this.note(r.cid);
  }

  private readonly learnt = new Map<string, number>();
  private note(cid: string): number {
    const now = Math.floor(Date.now() / 1000);
    this.learnt.set(cid, now);
    return now;
  }

  /** Checks a removal a peer sent as its reason, against this device's log; set once the workspace has a base. */
  private judge: ((container: Uint8Array) => Promise<void>) | null = null;

  /** How a removal a peer sends as its reason is checked, once the workspace has a base. */
  judgeRemovalsWith(judge: (container: Uint8Array) => Promise<void>): void {
    this.judge = judge;
  }

  /** A reason a peer sent that is not a revocation: perhaps a removal, believed only as far as it checks. */
  async consider(container: Uint8Array): Promise<void> {
    await this.judge?.(container);
  }

  /** The newest grant delivered in the log to a DID whose chain still holds, as a delivery's bytes; set once the workspace has a base. */
  private offer: ((did: Did) => Uint8Array | undefined) | null = null;

  /** How the gate finds a fresh grant to send a device it refuses for a revoked or removed chain. */
  offerGrantsWith(offer: (did: Did) => Uint8Array | undefined): void {
    this.offer = offer;
  }

  /** A fresh grant for `did`, if the log holds one whose chain still holds. */
  freshGrant(did: Did): Uint8Array | undefined {
    return this.offer?.(did);
  }

  /** How the gate reads the log's removals again before it decides; set once the workspace has a base. */
  followRemovals(read: () => Promise<void>): void {
    this.readRemovals = read;
  }

  /** Hear when someone new is known to be revoked. Returns an unsubscribe. */
  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  /** Whether a delegation to `did` has been revoked (and it was not let back in since). */
  has(did: Did): boolean {
    return this.of(did) !== undefined;
  }

  /**
   * The gate's question: whether the delegation with this CID is revoked. A
   * revocation is never withdrawn, so this holds even for someone let back in:
   * they come back with a new delegation.
   */
  isRevoked(cid: string): boolean {
    return this.revocations.has(cid);
  }

  /**
   * Take in anything that has become READABLE since the last read, if
   * anything has. Called by the gate before it answers.
   *
   * This is what closes the hole the `append` subscription cannot. A scan
   * stops at the log's contiguous prefix, because reading past it waits for a
   * peer to supply the block and a gate that hangs is worse than one briefly
   * out of date — so a gap below a revocation block hides it. The subscription
   * does not recover from that on its own: `append` fires when the log's
   * LENGTH grows, and a gap filling in does not change the length, so the
   * revocation could stay unseen until some unrelated later append
   * (workspace-sh/workspace#545).
   *
   * `contiguousLength` grows in both cases — a block appended, and a gap
   * filled — so comparing it to the cursor catches both. In the steady state
   * that is an integer comparison and nothing else; a read only happens when
   * there is genuinely something new, and only ever reads blocks already held
   * locally.
   */
  async catchUp(): Promise<void> {
    await this.readRemovals?.();
    const log = this.log;
    if (log === null) return;
    const readable = log.contiguousLength ?? log.length;
    if (readable <= this.cursor) return;
    await this.refresh();
  }

  /** How many revocations have been read: a change in it is a change in which chains hold. */
  revokedCount(): number {
    return this.revocations.size;
  }

  /** The revocation of the delegation with this CID, if one has been read. */
  revocation(cid: string): Revocation | undefined {
    return this.revocations.get(cid);
  }

  /** Everyone revoked, oldest first — for an admin looking at who they removed. */
  list(): Revocation[] {
    const earliest = new Map<Did, Revocation>();
    for (const r of [...this.revocations.values()].sort((a, b) => a.at - b.at)) {
      if (!this.readmitted.has(r.subject) && !earliest.has(r.subject)) earliest.set(r.subject, r);
    }
    return [...earliest.values()];
  }

  /**
   * Read what the log already holds, then keep up with it.
   *
   * Awaiting this before a workspace is handed to a caller means an admin's
   * own device knows who it has revoked before it can be asked.
   */
  async follow(log: Log, rootDid: Did): Promise<void> {
    this.log = log;
    this.rootDid = rootDid;
    await this.refresh();
    // Downloaded, not just watched: a member's replica fetches no block until
    // asked, and the scan reads only what is local, so a member following
    // `append` alone never read a revocation at all — only the admin, whose
    // own log it is, ever did (#545).
    const refresh = () => void this.refresh();
    this.unsubscribe = log.keepDownloaded?.(refresh) ?? log.on('append', refresh);
  }

  /** Take in whatever has arrived since the last read. */
  async refresh(): Promise<void> {
    // A second call while one is running does not start a second scan; it asks
    // the running one to go round again, so nothing appended mid-scan is
    // missed and nothing is read twice.
    if (this.reading !== null) {
      this.again = true;
      return this.reading;
    }
    this.reading = this.read();
    try {
      await this.reading;
    } finally {
      this.reading = null;
    }
    if (this.again) {
      this.again = false;
      await this.refresh();
    }
  }

  private async read(): Promise<void> {
    const log = this.log;
    const rootDid = this.rootDid;
    if (log === null || rootDid === null) return;
    const { revocations, cursor } = await scanRevocations(log, {
      rootDid,
      fromCursor: this.cursor,
      onError: (index, error) => {
        // A block that claims to revoke someone and cannot prove it. Said on
        // stderr rather than thrown: the rest of the log still matters, and a
        // gate that gave up here would admit everyone it had not yet read.
        // eslint-disable-next-line no-console
        console.warn(`[workspace] ignored a revocation block at ${index}: ${error.message}`);
      },
    });
    // First one wins: a revocation is not undone by a later block, and the
    // earliest is the honest answer to "when did this stop".
    for (const revocation of revocations) this.keep(revocation);
    this.cursor = cursor;
  }

  /** Remember one this device has just published, without waiting for a read. */
  add(revocation: Revocation): void {
    this.keep(revocation);
  }

  private keep(revocation: Revocation): void {
    if (this.revocations.has(revocation.cid)) return;
    this.revocations.set(revocation.cid, revocation);
    for (const cb of this.listeners) cb();
  }

  /** Stop following. The set stays readable — closing is not un-revoking. */
  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.log = null;
  }
}
