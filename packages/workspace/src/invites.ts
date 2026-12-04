// The invites an admin has minted, and what happens when one is presented
// (workspace-p2p-spike docs/permissions/join-by-link.md § Claiming an invite).
//
// Like ./requests.ts, this decides what happens when and nothing else: no
// network, no storage, no UI. Records in, a verdict out. The owner persists
// whatever `toJSON` returns and hands it back next time.
//
// It never sees a secret. The caller makes the randomness, keeps the secret
// for the link, and gives this only `inviteIdFor(secret)` — so a store that
// leaks (a backup, a synced data directory, a support bundle) cannot be turned
// back into a working invite. `RequestInbox` is handed `randomNonce` for the
// same reason: the part that must stay secret stays with the caller.
//
// This is device-local admin state and belongs in the data directory, never in
// the workspace folder. The folder is the thing people copy about.

/** What an admin knows about one invite it has minted. */
export interface InviteRecord {
  /** `inviteIdFor(secret)` — SHA-256 of the secret, hex. Never the secret. */
  readonly id: string;
  /** When it was minted, epoch ms. */
  readonly createdAt: number;
  /** When it stops being valid, epoch ms. */
  readonly expiresAt: number;
  /** How many more times it can be claimed. Zero is spent. */
  usesLeft: number;
  /** Whether an admin took it back. */
  revoked: boolean;
  /** Optional words from the admin, so a list of invites can be told apart. */
  readonly label?: string;
  /** What whoever claims it may do. Absent is an editor, as every invite was before roles. */
  readonly role?: 'editor' | 'viewer';
}

/**
 * What an admin's device says when an invite is presented.
 *
 * Unlike a declined request, which is told nothing at all, a refused invite
 * says which kind of no it is: the holder is usually the person who was meant
 * to have it, and "this invite has expired, ask for a new one" is the
 * difference between a person asking for another link and a person deciding
 * the app is broken (#494). It confirms only that a secret they already hold
 * was once real.
 */
export type ClaimVerdict = 'ok' | 'unknown' | 'expired' | 'used' | 'revoked';

/** The default life of an invite: long enough to be received, short enough to lapse. */
export const INVITE_LIFETIME_MS = 7 * 24 * 60 * 60_000;

/** How many times a new invite can be claimed unless asked for otherwise. */
export const DEFAULT_INVITE_USES = 1;

export class InviteStore {
  private readonly records = new Map<string, InviteRecord>();
  private readonly onChange: () => void;

  /**
   * @param records what `toJSON` returned last time, if anything.
   * @param onChange called whenever a record is added or altered, for an owner
   *   that persists. Never called for a read.
   */
  constructor(records: readonly InviteRecord[] = [], onChange: () => void = () => {}) {
    for (const record of records) this.records.set(record.id, { ...record });
    this.onChange = onChange;
  }

  /**
   * Record an invite the caller has just minted.
   *
   * Takes the id rather than the secret, so the secret reaches the link and
   * nothing else. Expired records are dropped at the same time: minting is the
   * only moment this grows, so it is the natural moment to let it shrink.
   */
  create(args: {
    id: string;
    expiresAt?: number;
    uses?: number;
    label?: string;
    role?: 'editor' | 'viewer';
    now?: number;
  }): InviteRecord {
    const now = args.now ?? Date.now();
    this.prune(now);
    if (this.records.has(args.id)) throw new Error('that invite has already been recorded');
    const record: InviteRecord = {
      id: args.id,
      createdAt: now,
      expiresAt: args.expiresAt ?? now + INVITE_LIFETIME_MS,
      usesLeft: args.uses ?? DEFAULT_INVITE_USES,
      revoked: false,
      ...(args.label === undefined ? {} : { label: args.label }),
      ...(args.role === 'viewer' ? { role: args.role } : {}),
    };
    this.records.set(record.id, record);
    this.onChange();
    return { ...record };
  }

  /** Every invite still worth showing, newest first. */
  list(now: number = Date.now()): InviteRecord[] {
    return [...this.records.values()]
      .filter((record) => record.expiresAt > now)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((record) => ({ ...record }));
  }

  /** The invite with this id, if this device made it. */
  get(id: string): InviteRecord | undefined {
    const record = this.records.get(id);
    return record === undefined ? undefined : { ...record };
  }

  /** Take one back. False if there was no such invite to take back. */
  revoke(id: string): boolean {
    const record = this.records.get(id);
    if (record === undefined || record.revoked) return false;
    record.revoked = true;
    this.onChange();
    return true;
  }

  /**
   * Answer an invite someone has presented, spending a use if it is good.
   *
   * The order of the checks is the order of the truth: revoked beats expired
   * beats spent, so an admin who took an invite back is told that, whatever
   * else has since become true of it.
   */
  claim(id: string, now: number = Date.now()): ClaimVerdict {
    const record = this.records.get(id);
    // A record kept past its expiry would say `expired`; one already dropped
    // says `unknown`. Both are no, and a person reads them the same way.
    if (record === undefined) return 'unknown';
    if (record.revoked) return 'revoked';
    if (record.expiresAt <= now) return 'expired';
    if (record.usesLeft <= 0) return 'used';
    record.usesLeft -= 1;
    this.onChange();
    return 'ok';
  }

  /**
   * Forget invites that have lapsed.
   *
   * A spent or revoked invite is KEPT until it expires, so the device can
   * still say which kind of no it is. Only expiry makes a record useless, and
   * by then `unknown` reads the same as `expired`.
   */
  prune(now: number = Date.now()): number {
    let dropped = 0;
    for (const [id, record] of this.records) {
      if (record.expiresAt <= now) {
        this.records.delete(id);
        dropped++;
      }
    }
    if (dropped > 0) this.onChange();
    return dropped;
  }

  /**
   * Whether any invite could still be ANSWERED, even to refuse it.
   *
   * Not the same question as `hasLive`, and this is the one the door asks. A
   * spent or revoked invite is kept until it expires precisely so its holder
   * can be told which no it is — and being told requires this device to be
   * reachable, so it stays where claims arrive for exactly as long as it has
   * something to say. Asking `hasLive` here would make every refusal arrive
   * as silence, which is the answer a person reads as "broken".
   */
  hasAnswerable(now: number = Date.now()): boolean {
    for (const record of this.records.values()) {
      if (record.expiresAt > now) return true;
    }
    return false;
  }

  /** Whether any invite could still admit someone. For a person deciding whether to mint one. */
  hasLive(now: number = Date.now()): boolean {
    for (const record of this.records.values()) {
      if (!record.revoked && record.usesLeft > 0 && record.expiresAt > now) return true;
    }
    return false;
  }

  /** Everything worth persisting. Hand it back to the constructor next time. */
  toJSON(): InviteRecord[] {
    return [...this.records.values()].map((record) => ({ ...record }));
  }
}
