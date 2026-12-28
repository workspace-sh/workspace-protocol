// Who this device has let into a workspace, and how.
//
// A member is otherwise known only as a key — an envelope's recipient DID —
// and a screen for removing one that shows bare keys cannot answer the only
// question it exists for: which of these is the person the invite reached by
// mistake? So the moment someone is admitted, this records HOW, and a person
// is recognised by that rather than by a name.
//
// A name is recorded only where one was offered — the words typed when asking
// to join — and it stays the asker's CLAIM. It is never an identity: a
// stranger can call themselves anything, including the name of someone you
// trust. Whatever shows it must show it as theirs.
//
// Like ./invites.ts, this decides nothing about storage or the network: records
// in, a list out. It is device-local admin state, kept beside the invite
// store and never in the folder people copy.

import type { Did } from '@workspace.sh/p2p-runtime';

import type { Admission } from './types.ts';

export type { Admission } from './types.ts';

/** One admission, as recorded when it happened. */
export interface MemberRecord {
  readonly did: Did;
  /** When it was let in, epoch ms. */
  readonly at: number;
  readonly admission: Admission;
}

export class MemberStore {
  private readonly records = new Map<Did, MemberRecord>();
  private readonly onChange: () => void;

  constructor(records: readonly MemberRecord[] = [], onChange: () => void = () => {}) {
    for (const record of records) this.records.set(record.did, record);
    this.onChange = onChange;
  }

  /**
   * Record that `did` was let in, and how.
   *
   * The FIRST admission since any removal is the one kept. Sharing again with a device that is
   * already a member re-seals its envelope, but how that person got in is
   * still how they first got in — and that is what someone looking for the
   * wrong person needs to see.
   */
  record(did: Did, admission: Admission, now: number = Date.now()): void {
    if (this.records.has(did)) return;
    this.records.set(did, { did, at: now, admission });
    this.onChange();
  }

  /** Forget how `did` got in: it was removed, so letting it in again is a new admission. */
  forget(did: Did): void {
    if (this.records.delete(did)) this.onChange();
  }

  /** What is known about how `did` got in, or undefined if it predates the record. */
  of(did: Did): MemberRecord | undefined {
    return this.records.get(did);
  }

  /** Everything worth persisting. */
  toJSON(): MemberRecord[] {
    return [...this.records.values()];
  }
}
