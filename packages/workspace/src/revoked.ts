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

import { scanRevocations, type Revocation } from '@workspace.sh/portable-bootstrap';
import type { Did, Log } from '@workspace.sh/p2p-runtime';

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
    const log = this.log;
    if (log === null) return;
    const readable = log.contiguousLength ?? log.length;
    if (readable <= this.cursor) return;
    await this.refresh();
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
