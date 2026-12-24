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
 * serve it. `unreadable`: not a form link. The others are the member's word.
 */
export type FormUnavailableReason = FormReason | 'offline' | 'unreadable';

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
   */
  add(answer: Uint8Array, opts?: { entry?: string; timeoutMs?: number; puzzle?: string }): Promise<{ entry: string }>;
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
const PASSING: readonly FormUnavailableReason[] = ['offline', 'unavailable'];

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
  async function ask(
    asker: () => Promise<FormAsker>,
    seed: Uint8Array,
    request: (asker: FormAsker, met: Met) => Promise<{ header: Header; data?: Uint8Array }>,
    timeoutMs: number,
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
    if (!conn) throw new FormUnavailable(off ? 'revoked' : busy ? 'unavailable' : 'offline');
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
        message.send(frame({ t: 'hello' }, helloOf(made)));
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
          met = { puzzle };
          const { header: req, data: body } = await request(made!, met);
          asked = req.t;
          message.send(frame(req, body ?? null));
          return;
        }
        if (asked === 'form' && header.t === 'form' && data.length <= MAX_FORM_BYTES) return finish(() => resolve({ data: new Uint8Array(data), met: met! }));
        if (asked === 'add' && header.t === 'added') return finish(() => resolve({ data: new Uint8Array(0), met: met! }));
        // Anything else is not this protocol.
        fail('offline');
      }
      channel.open();
      if (link.grant === undefined) message.send(frame({ t: 'link?' }));
      else void hello().catch(() => fail('offline'));
    });
  }

  /** Try until it's done, the member says no, or `timeoutMs` has passed. */
  async function trying<T>(timeoutMs: number, once: (left: number) => Promise<T>): Promise<T> {
    const until = now() + timeoutMs;
    let pause = 500;
    for (;;) {
      if (link.expiresAt != null && now() >= link.expiresAt) throw new FormUnavailable('expired');
      try {
        return await once(Math.max(until - now(), 1));
      } catch (error) {
        const reason = error instanceof FormUnavailable ? error.reason : 'unavailable';
        if (!PASSING.includes(reason) || now() + pause >= until) throw error instanceof FormUnavailable ? error : new FormUnavailable(reason);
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
      async (asker) => ({ header: { t: 'form', inv: b4a.toString(await formRequest(asker, link.id, now()), 'base64') } }),
      left,
    ),
  );
  // What the challenge the page will solve is for. It names the device that set it, and its solution is sent to
  // that device alone: every member connects with the link's own key, so the key says nothing of which it is.
  const solvingFor = asked.met.puzzle?.parameters.data.purpose ?? null;

  const solve = async (challenge: PuzzleChallenge): Promise<string | undefined> => {
    const given = await opts.solvePuzzle?.(challenge).catch(() => undefined);
    if (given !== undefined) return given;
    // Bounded: no member's challenge keeps a page busy for long (the most a busy link asks is well under this).
    const solution = await solvePuzzle(challenge, MOST_PUZZLE_WORK[challenge.parameters.algorithm]);
    return solution === null ? undefined : puzzlePayload(challenge, solution);
  };

  return {
    questions: asked.data,
    visitor,
    expiresAt: link.expiresAt ?? null,
    puzzle: asked.met.puzzle,
    async add(answer, { entry = newEntryId(), timeoutMs = 60_000, puzzle } = {}) {
      if (answer.length > MAX_FORM_BYTES) throw new FormUnavailable('invalid', 'This answer is too large to send.');
      if (!ENTRY_ID.test(entry)) throw new Error('an entry’s id is 16 to 64 letters, digits, - or _');
      const bytes = new Uint8Array(answer);
      // Solutions by what their challenge is for: each worked out once, however long it takes, and kept for the
      // next connection to that member if this one is let go first.
      const solved = new Map<string, Promise<string | undefined>>();
      if (puzzle !== undefined && solvingFor !== null) solved.set(solvingFor, Promise.resolve(puzzle));
      let notTaken = 0;
      await trying(timeoutMs, async (left) => {
        const request = async (asker: FormAsker, met: Met) => {
          let proof: string | undefined;
          if (met.puzzle !== null) {
            const purpose = met.puzzle.parameters.data.purpose;
            let work = solved.get(purpose);
            if (work === undefined) solved.set(purpose, (work = solve(met.puzzle)));
            proof = await work;
            if (proof === undefined) solved.delete(purpose);
          }
          return {
            header: { t: 'add', inv: b4a.toString(await addRequest(asker, link.id, entry, bytes, now()), 'base64'), ...(proof === undefined ? {} : { puzzle: proof }) },
            data: bytes,
          };
        };
        try {
          return await ask(() => asVisitor({ grant: link.grant!, guestSeed: link.guestSeed, visitorSeed, share: link.id, now: now() }), visitorSeed, request, left);
        } catch (error) {
          // The solution wasn't taken: used already (its reply was lost), expired, or set by a member since
          // restarted. A new challenge is solved, twice at most.
          if (error instanceof FormUnavailable && error.reason === 'puzzle' && notTaken++ < 2) {
            solved.clear();
            throw new FormUnavailable('unavailable');
          }
          throw error;
        }
      });
      return { entry };
    },
  };
}

/**
 * The most key derivations a page spends on one challenge: the busiest
 * default with room to spare (4 × 140 Argon2id tries; 8 × 40 000 SHA-256 ones
 * from members before).
 */
const MOST_PUZZLE_WORK = { 'ARGON2ID': 2_000, 'SHA-256': 1_000_000 } as const;
