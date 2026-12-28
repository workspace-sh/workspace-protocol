// A form link in a web page: get the questions, and later add an answer
// (docs/network/live-share.md, "Forms").
//
//   const form = await openForm(location.hash);
//   render(form.questions);
//   await form.add(answer);
//
// Nothing stays connected in between. Someone may take ten minutes over a
// form, and a member serves a link to only a few visitors at a time.
//
// Anyone holding the link could wait at the relay as if serving it, so the
// device met proves it is a member of the link's workspace before anything the
// visitor wrote is sent to it.
//
// Browser-safe, as guest.ts is.

// First, before anything loads secret-stream: see sodium-browser.ts.
import './sodium-browser.ts';
import b4a from 'b4a';
import sodium from 'sodium-universal';
import Protomux from 'protomux';
import c from 'compact-encoding';
import { meetAt, type RelaySocketFactory } from '@workspace.sh/p2p-runtime/relay';
import { didFromPublicKey, keyPairFromSeed } from '@workspace.sh/p2p-runtime/did';
import { isPuzzleChallenge, puzzlePayload, solvePuzzle, type PuzzleChallenge } from '@workspace.sh/p2p-runtime/puzzle';
import type { Did } from '@workspace.sh/ucan-boundary';

import { ENTRY_ID, addRequest, asLink, asVisitor, formRequest, formRoot, helloOf, type FormAsker } from './form-grant.ts';
import { FORM_PROTOCOL, FORM_REASONS, MAX_CONNECTION_BYTES, MAX_FORM_BYTES, type FormReason } from './form-wire.ts';
import { decodeFormLink, type FormLink } from './link.ts';
import { frame, unframe, type Header } from './wire.ts';

export { decodeFormLink, isFormLink, ShareLinkError, type FormLink } from './link.ts';
export { MAX_FORM_BYTES } from './form-wire.ts';

/**
 * Why a form can't be opened or answered. `offline`: no member was there to
 * serve it. `unreadable`: not a form link. `checking`: this device hasn't
 * finished the proof of work, and is still at it: the next try waits for the
 * same one. The others are the member's word.
 */
export type FormUnavailableReason = FormReason | 'offline' | 'unreadable' | 'checking';

const WORDS: Record<FormUnavailableReason, string> = {
  offline: 'Nobody who can take this form’s answers is online. Try again in a while.',
  unreadable: 'This is not a form link.',
  expired: 'This link has expired.',
  revoked: 'This link was turned off.',
  closed: 'This form is closed.',
  clock: 'This device’s clock is wrong. Set it, then try again.',
  refused: 'This link does not allow that.',
  invalid: 'This answer doesn’t fit the form.',
  changed: 'The questions have changed. Open the form again.',
  unavailable: 'The form can’t be reached just now. Try again in a while.',
  puzzle: 'This answer couldn’t be checked. Send it again.',
  own: 'Only this device could take your answer just now, and it doesn’t take its own, so that nothing says who sent it. Try again when someone else who can edit is online.',
  busy: 'Lots of people are answering this form. Yours is waiting its turn.',
  extra: 'This form asks for one more check before it takes an answer.',
  checking: 'This device is still working on the form’s check against spam. Send your answer again once it’s done.',
};

/** A form that could not be opened or answered, with words for the person holding the link. */
export class FormUnavailable extends Error {
  readonly reason: FormUnavailableReason;
  constructor(reason: FormUnavailableReason, message: string = WORDS[reason]) {
    super(message);
    this.reason = reason;
  }
}

export interface OpenFormOptions {
  /** How long to look for a member to get the questions from. */
  timeoutMs?: number;
  /**
   * The visitor's own key, 32 random bytes, for a page that keeps it: what it
   * signs is the same visitor's from one time to the next. New each time
   * otherwise.
   */
  visitorSeed?: Uint8Array;
  /**
   * How a page solves a challenge it's given when sending (ALTCHA's widget,
   * in its workers, is quicker than solving here): the widget's payload, or
   * undefined to have it solved here after all.
   */
  solvePuzzle?: (challenge: PuzzleChallenge) => Promise<string | undefined>;
  /**
   * Told when a member is there and has as many visitors as it takes, and
   * again (false) once one lets this one in. Meanwhile it goes on trying.
   */
  onQueued?: (queued: boolean) => void;
  /** The longest to go on waiting for a turn, past `timeoutMs`: ten minutes unless said. */
  queueMs?: number;
  socket?: RelaySocketFactory;
  now?: () => number;
}

export interface OpenForm {
  /** The questions, as the application that holds the form made them. */
  readonly questions: Uint8Array;
  /** Who this visitor is to whoever reads the answers: the key their answer is signed with. */
  readonly visitor: Did;
  /** When the link stops working, in milliseconds since epoch, or null for never. */
  readonly expiresAt: number | null;
  /**
   * The proof of work the member who gave the questions asks for an answer
   * (workspace-protocol#181), for a page to solve while the form is filled in
   * (ALTCHA's widget takes it as it is); null when that member asks for none.
   */
  readonly puzzle: PuzzleChallenge | null;
  /**
   * Add an answer. Resolves once a member has saved it, trying again for
   * `timeoutMs` if the connection drops or nobody is there. To try again after
   * it gives up, pass the same `entry`, so an answer that was saved, and whose
   * reply was lost, isn't added twice.
   *
   * `puzzle` is the widget's payload for `this.puzzle`: sent when the answer
   * reaches the device that issued it. A member that issued another challenge
   * (another device serving the link, or the first one's expired) has its own
   * solved by the page's `solvePuzzle`, or here, which takes a few seconds;
   * with no payload at all, every challenge is solved that way.
   *
   * A challenge being solved when `timeoutMs` runs out goes on being solved,
   * and this gives up with `checking`: the next `add` waits for that one
   * rather than begin another. `puzzle` may be a promise of the payload, for
   * a page whose widget is still working on it.
   *
   * `extra` is the payload for `extraPuzzle(entry)`. Without it, a form that
   * asks for one has it solved here, unless `solveExtra` is false: then this
   * gives up with `extra`, for a page that asks the person first.
   */
  add(answer: Uint8Array, opts?: { entry?: string; timeoutMs?: number; puzzle?: string | Promise<string | undefined>; extra?: string; solveExtra?: boolean }): Promise<{ entry: string }>;
  /** The second, harder proof of work, for the answer `entry` alone: any member serving the link takes its solution. */
  extraPuzzle(entry: string, opts?: { timeoutMs?: number }): Promise<PuzzleChallenge>;
}

const random = (n: number): Uint8Array => {
  const out = b4a.alloc(n);
  sodium.randombytes_buf(out);
  return out as Uint8Array;
};

/** A new answer's id. */
export function newEntryId(): string {
  return b4a.toString(random(16), 'hex');
}

/** Reasons that may be gone in a moment, or on another member's device. */
const PASSING: readonly FormUnavailableReason[] = ['offline', 'unavailable', 'own', 'busy'];
/** How long a visitor told a member is busy waits before it tries again, at first and at most. */
const BUSY_PAUSE_MS = { first: 1_000, most: 5_000 };

/** Open a form link: the value after `#share=`, or a URL holding one. */
export async function openForm(share: string | FormLink, opts: OpenFormOptions = {}): Promise<OpenForm> {
  let link: FormLink;
  let rootDid: Did;
  try {
    link = typeof share === 'string' ? decodeFormLink(share) : share;
    // The link's own key, never a member's word for it: a form link is public (workspace-protocol#197, #213).
    rootDid = didFromPublicKey(link.host) as Did;
    if (link.grant !== undefined && (await formRoot(link.grant, link.guestSeed)) !== rootDid) throw new Error('a grant for another workspace');
  } catch {
    throw new FormUnavailable('unreadable');
  }
  const now = opts.now ?? Date.now;
  const visitorSeed = opts.visitorSeed ?? random(32);
  const visitor = didFromPublicKey(keyPairFromSeed(visitorSeed).publicKey) as Did;

  /** One connection, one request. */
  /**
   * One connection, one request. A short link holds no grant: the member met is asked for it first, and it
   * must lead back to the root the link names, before `asker` (which needs it) says hello.
   */
  /** What a connection's member said with its chain: the challenge it set, if any. */
  interface Met {
    puzzle: PuzzleChallenge | null;
  }
  /** How far the last member met is ahead of this device's clock, in milliseconds: null before one is. */
  let ahead: number | null = null;
  /** The time by the member's clock: what's signed is dated by it, never by this device's. */
  const theirs = (): number => now() + (ahead ?? 0);
  async function ask(
    asker: () => Promise<FormAsker>,
    seed: Uint8Array,
    request: (asker: FormAsker, met: Met) => Promise<{ header: Header; data?: Uint8Array }>,
    timeoutMs: number,
    entry?: string,
  ): Promise<{ data: Uint8Array; met: Met }> {
    // Turned off at the relay: nothing there will ever answer it again.
    let off = false;
    let busy = false;
    const conn = await meetAt({
      url: link.relay,
      onOff: () => (off = true),
      onBusy: () => (busy = true),
      keyPair: keyPairFromSeed(seed),
      key: b4a.toString(link.meet, 'hex'),
      // A hosted meeting: only a device holding the link's key can wait there for visitors.
      role: 'visit',
      timeoutMs,
      handshakeMs: Math.min(timeoutMs, 10_000),
      maxBytes: MAX_CONNECTION_BYTES,
      ...(opts.socket ? { socket: opts.socket } : {}),
    });
    if (!conn) throw new FormUnavailable(off ? 'revoked' : busy ? 'busy' : 'offline');
    return new Promise<{ data: Uint8Array; met: Met }>((resolve, reject) => {
      let asked: string | null = null;
      let met: Met | null = null;
      const finish = (end: () => void) => {
        clearTimeout(timer);
        end();
        conn.destroy();
      };
      const fail = (reason: FormUnavailableReason) => finish(() => reject(new FormUnavailable(reason)));
      const timer = setTimeout(() => fail('offline'), 60_000);
      const channel = Protomux.from(conn).createChannel({ protocol: FORM_PROTOCOL, onclose: () => fail('offline') });
      conn.once('close', () => fail('offline'));
      conn.on('error', () => {});
      if (!channel) return fail('offline');
      const message = channel.addMessage({
        encoding: c.raw,
        onmessage: (bytes: Uint8Array) => {
          receive(bytes).catch(() => fail('offline'));
        },
      });
      let made: FormAsker | null = null;
      async function hello(): Promise<void> {
        made = await asker();
        message.send(frame(entry === undefined ? { t: 'hello' } : { t: 'hello', entry }, helloOf(made)));
      }
      async function receive(bytes: Uint8Array): Promise<void> {
        const { header, data } = unframe(bytes);
        if (header.t === 'no') return fail(FORM_REASONS.find((r) => r === header.reason) ?? 'unavailable');
        if (header.t === 'link' && link.grant === undefined) {
          const grant = new Uint8Array(data);
          if ((await formRoot(grant, link.guestSeed).catch(() => null)) !== rootDid) return fail('offline');
          link.grant = grant;
          link.expiresAt = typeof header.expiresAt === 'number' ? header.expiresAt : null;
          return hello();
        }
        if (header.t === 'member' && met === null) {
          const puzzle = isPuzzleChallenge(header.puzzle) ? header.puzzle : null;
          // Who it is: the link's own host key, proved by the handshake, which only members hold. Nothing else of
          // the member, or the workspace, is asked for or shown.
          // Not the link's key: nothing is sent to it, and another connection may find one.
          if (!b4a.equals(conn.remotePublicKey, link.host)) return fail('offline');
          if (typeof header.now === 'number' && Number.isSafeInteger(header.now)) ahead = header.now - now();
          met = { puzzle };
          queued(false);
          const { header: req, data: body } = await request(made!, met);
          asked = req.t;
          message.send(frame(req, body ?? null));
          return;
        }
        if (asked === 'form' && header.t === 'form' && data.length <= MAX_FORM_BYTES) return finish(() => resolve({ data: new Uint8Array(data), met: met! }));
        if (asked === 'extra' && header.t === 'extra' && isPuzzleChallenge(header.puzzle)) {
          const { puzzle } = header;
          return finish(() => resolve({ data: new Uint8Array(0), met: { puzzle } }));
        }
        if (asked === 'add' && header.t === 'added') return finish(() => resolve({ data: new Uint8Array(0), met: met! }));
        // Anything else is not this protocol.
        fail('offline');
      }
      channel.open();
      if (link.grant === undefined) message.send(frame({ t: 'link?' }));
      else void hello().catch(() => fail('offline'));
    });
  }

  let waitingTurn = false;
  const queued = (is: boolean): void => {
    if (is === waitingTurn) return;
    waitingTurn = is;
    opts.onQueued?.(is);
  };

  /**
   * Try until it's done, the member says no, or `timeoutMs` has passed since
   * the last sign of one: a member that says it's busy is there, so its
   * visitors go on waiting their turn, for `queueMs` in all.
   */
  async function trying<T>(timeoutMs: number, once: (left: number) => Promise<T>): Promise<T> {
    let until = now() + timeoutMs;
    const last = until + (opts.queueMs ?? 10 * 60_000);
    let pause = 500;
    let busyPause = BUSY_PAUSE_MS.first;
    for (;;) {
      // By a member's clock, once one has been met: this device's may be wrong.
      if (ahead !== null && link.expiresAt != null && theirs() >= link.expiresAt) throw new FormUnavailable('expired');
      try {
        return await once(Math.max(until - now(), 1));
      } catch (error) {
        const reason = error instanceof FormUnavailable ? error.reason : 'unavailable';
        if (reason === 'busy' && now() < last) {
          queued(true);
          await new Promise((r) => setTimeout(r, busyPause * (0.5 + Math.random())));
          until = now() + timeoutMs;
          busyPause = Math.min(busyPause * 1.5, BUSY_PAUSE_MS.most);
          continue;
        }
        if (!PASSING.includes(reason) || now() + pause >= until) {
          queued(false);
          // Nobody to ask, and the link's end has passed by the only clock there is: the likelier reason.
          if (reason === 'offline' && ahead === null && link.expiresAt != null && now() >= link.expiresAt) throw new FormUnavailable('expired');
          throw error instanceof FormUnavailable ? error : new FormUnavailable(reason);
        }
      }
      // Not all at once, when many visitors lost the same member.
      await new Promise((r) => setTimeout(r, pause * (0.5 + Math.random() / 2)));
      pause = Math.min(pause * 2, 8_000);
    }
  }

  const asked = await trying(opts.timeoutMs ?? 30_000, async (left) =>
    ask(
      () => asLink(link.grant!, link.guestSeed),
      link.guestSeed,
      async (asker) => ({ header: { t: 'form', inv: b4a.toString(await formRequest(asker, link.id, theirs()), 'base64') } }),
      left,
    ),
  );
  const solve = async (challenge: PuzzleChallenge): Promise<string | undefined> => {
    const given = await opts.solvePuzzle?.(challenge).catch(() => undefined);
    if (given !== undefined) return given;
    // Bounded: no member's challenge keeps a page busy for long (the most a busy link asks is well under this).
    const solution = await solvePuzzle(challenge, MOST_PUZZLE_WORK[challenge.parameters.algorithm]);
    return solution === null ? undefined : puzzlePayload(challenge, solution);
  };

  /** A solution, worked out or being worked out. */
  interface Work {
    proof: Promise<string | undefined>;
    done: boolean;
    /** When its challenge stops being taken, in milliseconds since epoch. */
    until: number;
  }
  // By what their challenge is for (one device, one link). Kept for as long as the form is open: each is worked
  // out once, however long it takes and however many tries it outlasts, and is dropped when it's been taken.
  const works = new Map<string, Work>();
  const begin = (challenge: PuzzleChallenge, proof: Promise<string | undefined>): Work => {
    const work: Work = { proof: proof.catch(() => undefined), done: false, until: challenge.parameters.expiresAt * 1000 };
    void work.proof.then((found) => {
      work.done = true;
      const purpose = challenge.parameters.data.purpose;
      if (found === undefined && works.get(purpose) === work) works.delete(purpose);
    });
    works.set(challenge.parameters.data.purpose, work);
    return work;
  };
  /** The work that will answer a member's challenge: what's there already for that device, or begun now. */
  const workFor = (challenge: PuzzleChallenge): Work => {
    const there = works.get(challenge.parameters.data.purpose);
    return there !== undefined && theirs() < there.until ? there : begin(challenge, solve(challenge));
  };

  // The second proof of each answer that needed one, kept while the form is open: a try made again sends the same.
  const extras = new Map<string, Work>();
  const extraFor = async (entry: string, timeoutMs: number): Promise<PuzzleChallenge> =>
    (
      await trying(timeoutMs, (left) =>
        ask(
          () => asLink(link.grant!, link.guestSeed),
          link.guestSeed,
          () => Promise.resolve({ header: { t: 'extra', entry } }),
          left,
        ),
      )
    ).met.puzzle!;

  return {
    questions: asked.data,
    visitor,
    expiresAt: link.expiresAt ?? null,
    puzzle: asked.met.puzzle,
    extraPuzzle: (entry, { timeoutMs = 30_000 } = {}) => extraFor(entry, timeoutMs),
    async add(answer, { entry = newEntryId(), timeoutMs = 60_000, puzzle, extra, solveExtra = true } = {}) {
      if (answer.length > MAX_FORM_BYTES) throw new FormUnavailable('invalid', 'This answer is too large to send.');
      if (!ENTRY_ID.test(entry)) throw new Error('an entry’s id is 16 to 64 letters, digits, - or _');
      const bytes = new Uint8Array(answer);
      if (puzzle !== undefined && asked.met.puzzle !== null) begin(asked.met.puzzle, Promise.resolve(puzzle));
      if (extra !== undefined) extras.set(entry, { proof: Promise.resolve(extra), done: true, until: Infinity });
      let notTaken = 0;
      /** The work the last connection waited for. */
      let waitingFor = null as Work | null;
      await trying(timeoutMs, async (left) => {
        // Let go while it was still being worked out: wait for it here, holding no member's connection.
        if (waitingFor !== null && !waitingFor.done) {
          const from = now();
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([waitingFor.proof, new Promise((r) => (timer = setTimeout(r, left)))]);
          clearTimeout(timer);
          if (!waitingFor.done) throw new FormUnavailable('checking');
          left = Math.max(left - (now() - from), 1);
        }
        waitingFor = null;
        const more = await extras.get(entry)?.proof;
        let sentFor: string | null = null;
        const request = async (asker: FormAsker, met: Met) => {
          let proof: string | undefined;
          if (met.puzzle !== null) {
            const work = (waitingFor = workFor(met.puzzle));
            proof = await work.proof;
            sentFor = met.puzzle.parameters.data.purpose;
          }
          return {
            header: { t: 'add', inv: b4a.toString(await addRequest(asker, link.id, entry, bytes, theirs()), 'base64'), ...(proof === undefined ? {} : { puzzle: proof }), ...(more === undefined ? {} : { extra: more }) },
            data: bytes,
          };
        };
        try {
          await ask(() => asVisitor({ grant: link.grant!, guestSeed: link.guestSeed, visitorSeed, share: link.id }), visitorSeed, request, left, entry);
          // Taken, and taken once: another answer has another challenge.
          if (sentFor !== null) works.delete(sentFor);
        } catch (error) {
          // The solution wasn't taken: used already (its reply was lost), expired, or set by a member since
          // restarted. A new challenge is solved, twice at most.
          if (error instanceof FormUnavailable && error.reason === 'puzzle') {
            if (sentFor !== null) works.delete(sentFor);
            if (notTaken++ < 2) throw new FormUnavailable('unavailable');
          }
          // One more is asked for: its own challenge is worked out as any other, and the answer sent again with it.
          if (error instanceof FormUnavailable && error.reason === 'extra') {
            if (sentFor !== null) works.delete(sentFor);
            // One was sent, and wasn't taken: it ran out, or was for another answer.
            const again = extras.delete(entry);
            if (solveExtra && !(again && notTaken++ >= 2)) {
              const work = workFor(await extraFor(entry, left));
              extras.set(entry, work);
              waitingFor = work;
              throw new FormUnavailable('unavailable');
            }
          }
          throw error;
        }
      }).catch((error: unknown) => {
        // Out of time with the work still going: said as it is, not as a form that can't be reached.
        const working = waitingFor !== null && !waitingFor.done;
        throw working && error instanceof FormUnavailable && PASSING.includes(error.reason) ? new FormUnavailable('checking') : error;
      });
      return { entry };
    },
  };
}

/**
 * The most key derivations a page spends on one challenge: the busiest
 * default with room to spare (4 × 140 Argon2id tries; 8 × 40 000 SHA-256 ones
 * from members before), and the most a second, harder one asks (EXTRA_WORK).
 */
const MOST_PUZZLE_WORK = { 'ARGON2ID': 2_000, 'SHA-256': 1_000_000 } as const;
