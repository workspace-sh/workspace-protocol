// The invites an admin knows of, and how many more times each may be claimed
// (docs/permissions/join-by-link.md § Claiming an invite).
//
// An invite is a UCAN delegation to a key made for it (portable-bootstrap
// invites.ts), so whether a claim is genuine, unexpired and unrevoked is the
// UCAN check's to say, on any admin. What UCAN does not express is a use
// count, so each admin keeps one here, keyed by the delegation's CID. An admin
// that did not mint an invite learns of it from its first claim, with the uses
// its delegation's meta names.
//
// Like ./requests.ts, this decides what happens when and nothing else: no
// network, no storage, no UI. Records in, a verdict out. The owner persists
// whatever `toJSON` returns and hands it back next time. It never holds an
// invite's seed: only the link does.
//
// This is device-local admin state and belongs in the data directory, never in
// the workspace folder. The folder is the thing people copy about.

import type { Role } from './base.ts';

/** What an admin knows about one invite. */
export interface InviteRecord {
  /** The CID of the invite's delegation. Never its seed. */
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
  readonly role?: Role;
  /** A folder (ending `/`) or file: whoever claims it is a member of that path alone. Absent: the whole workspace. */
  readonly path?: string;
  /**
   * The invite's chain, a UCAN container in base64, on the admin that minted
   * it: what taking it back revokes. Absent on an admin that learned of it
   * from a claim.
   */
  readonly chain?: string;
  /** The device that made it, for an invite read from the log. */
  readonly maker?: string;
  /** Set on an invite listed after it lapsed: kept in the list a while, so it can be told apart from one still live. */
  readonly expired?: boolean;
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
    role?: Role;
    path?: string;
    chain?: string;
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
      ...(args.role && args.role !== 'editor' ? { role: args.role } : {}),
      ...(args.path === undefined ? {} : { path: args.path }),
      ...(args.chain === undefined ? {} : { chain: args.chain }),
    };
    this.records.set(record.id, record);
    this.onChange();
    return { ...record };
  }

  /**
   * The record for an invite another admin minted, made on its first claim:
   * its delegation has already been checked, so its expiry, uses and role
   * are the delegation's. An invite this device knows already is left as it is.
   */
  adopt(args: { id: string; expiresAt: number; uses: number; role?: Role; path?: string; now?: number }): void {
    if (this.records.has(args.id)) return;
    this.create(args);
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

  /**
   * At most `left` more claims of this invite, as the log's record of whom it
   * admitted says: other devices' claims count against this device's own.
   */
  atMost(id: string, left: number): void {
    const record = this.records.get(id);
    if (record === undefined || record.usesLeft <= Math.max(0, left)) return;
    record.usesLeft = Math.max(0, left);
    this.onChange();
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
   * Its delegation is checked before this is asked; this is the use count.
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

  /** A use spent on a claim that let nobody in, given back. */
  giveBack(id: string): void {
    const record = this.records.get(id);
    if (record === undefined) return;
    record.usesLeft += 1;
    this.onChange();
  }

  /** One that couldn't be taken back after all. */
  reinstate(id: string): void {
    const record = this.records.get(id);
    if (record === undefined) return;
    record.revoked = false;
    this.onChange();
  }

  /** An invite that wasn't made after all: nobody was given it. */
  forget(id: string): void {
    if (this.records.delete(id)) this.onChange();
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
