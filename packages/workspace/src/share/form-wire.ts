// The form protocol on the wire: one Protomux channel, one kind of message, in
// the share protocol's frames (wire.ts), and one request for each connection
// (docs/network/live-share.md, "Opening and answering").
//
//   visitor → member   { t: 'hello', entry? }   + the chain its key holds
//   member  → visitor  { t: 'member', now, puzzle? }
//   visitor → member   { t: 'form', inv }
//   member  → visitor  { t: 'form' }            + the questions
//   visitor → member   { t: 'add', inv, puzzle? } + the answer
//   member  → visitor  { t: 'added' }
//   visitor → member   { t: 'extra', entry }    in place of 'form' or 'add'
//   member  → visitor  { t: 'extra', puzzle }
//   member  → visitor  { t: 'no', reason }      then the connection ends
//
// `no` with `busy` may come first of all, before the visitor has said
// anything: the member is there, and has as many visitors as it takes. The
// visitor waits its turn by trying again.
//
// `entry`, from a visitor about to add one, lets a device refuse an answer it
// is itself sending (`own`) before anything is asked of the visitor.
//
// `now` is the member's clock, to the minute, which the visitor signs its request by: the
// visitor's own clock is never used, so it can be wrong, and says nothing of
// whose device it is.
//
// `puzzle` (workspace-protocol#181): a member that asks for a proof of work
// sends a challenge with every `member` (p2p-runtime/puzzle), and takes an
// answer only with a solution to a challenge it issued itself. A member that
// doesn't ask sends none, and a visitor that finds none sends none: pages and
// members from before both go on as they did.
//
// `extra`: a form can ask for a second, harder proof of work (the
// application says so, by answering `extra` to an answer without one). Its
// challenge is given on request, for one entry, so it can't be worked out
// ahead of being asked for. It's signed with a key every device that serves
// the link has, so any of them takes the solution, whichever set it. It's
// good for that one entry and no other, so there is nothing to gain by
// sending it twice. An answer carries it as `extra`, beside `puzzle`.

import type { Did } from '@workspace.sh/ucan-boundary';

export const FORM_PROTOCOL = 'workspace-form/v1';

/** The most bytes a form's questions, or one answer, may be. */
export const MAX_FORM_BYTES = 256 * 1024;

/** The most bytes either side takes on one connection: one such thing, the chains and the frames. */
export const MAX_CONNECTION_BYTES = 512 * 1024;

/** Everything a visitor can be told in place of what it asked for. */
export const FORM_REASONS = ['expired', 'revoked', 'closed', 'clock', 'refused', 'invalid', 'changed', 'unavailable', 'puzzle', 'own', 'busy', 'extra'] as const;
export type FormReason = (typeof FORM_REASONS)[number];

/** An answer, as the application is given it. */
export interface FormEntry {
  /** Names the answer: the same again when a visitor tries again. What is made from it must be named by it. */
  readonly id: string;
  /** What the visitor's page sent. It comes from a stranger. */
  readonly bytes: Uint8Array;
  /** The visitor who signed it. */
  readonly by: Did;
  /** Whether it came with the second, harder proof of work, checked. */
  readonly extra: boolean;
}

/**
 * What the application answers for a form: the protocol doesn't read tables.
 * Paths are from the workspace's folder. Anything thrown reaches the visitor as
 * `unavailable`, and nothing else of it does.
 */
export interface FormHost {
  /** The questions of form view `view` of the table at `path`; `closed` when it takes no answers; null when it can't say. */
  form(path: string, view: string): Promise<Uint8Array | 'closed' | null>;
  /**
   * Add an answer. `already`: this entry was added before, by the same
   * visitor. `invalid`: it doesn't fit the form, or the entry is another
   * visitor's. `changed`: the questions are different now. `extra`: the form
   * asks for the second proof of work, and this has none (`entry.extra`).
   */
  add(path: string, view: string, entry: FormEntry): Promise<FormAdded>;
  /**
   * Whether this very device is sending `entry` (a member answering an
   * anonymous form through its link). It then doesn't take it: whoever takes
   * an answer signs it into the log, which would put the sender's name to it.
   * The visitor tries again, for another device. Absent: none are its own.
   */
  own?(entry: string): Promise<boolean>;
}

export const FORM_ADDED = ['added', 'already', 'closed', 'invalid', 'changed', 'unavailable', 'extra'] as const;
export type FormAdded = (typeof FORM_ADDED)[number];
