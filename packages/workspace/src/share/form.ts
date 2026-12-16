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
import type { Did } from '@workspace.sh/ucan-boundary';

import { ENTRY_ID, addRequest, asLink, asVisitor, formRequest, formRoot, helloOf, type FormAsker } from './form-grant.ts';
import { FORM_PROTOCOL, FORM_REASONS, MAX_CONNECTION_BYTES, MAX_FORM_BYTES, type FormReason } from './form-wire.ts';
import { SHARE_EDIT } from './grant.ts';
import { decodeFormLink, type FormLink } from './link.ts';
import { checkMember } from './member.ts';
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
   * Add an answer. Resolves once a member has saved it, trying again for
   * `timeoutMs` if the connection drops or nobody is there. To try again after
   * it gives up, pass the same `entry`, so an answer that was saved, and whose
   * reply was lost, isn't added twice.
   */
  add(answer: Uint8Array, opts?: { entry?: string; timeoutMs?: number }): Promise<{ entry: string }>;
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
    // The workspace the link names, never a member's word for it: a form link is public (workspace-protocol#197).
    rootDid = didFromPublicKey(link.root) as Did;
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
  async function ask(asker: () => Promise<FormAsker>, seed: Uint8Array, request: (asker: FormAsker) => Promise<{ header: Header; data?: Uint8Array }>, timeoutMs: number): Promise<Uint8Array> {
    const conn = await meetAt({
      url: link.relay,
      keyPair: keyPairFromSeed(seed),
      key: b4a.toString(link.meet, 'hex'),
      role: 'reach',
      timeoutMs,
      handshakeMs: Math.min(timeoutMs, 10_000),
      maxBytes: MAX_CONNECTION_BYTES,
      ...(opts.socket ? { socket: opts.socket } : {}),
    });
    if (!conn) throw new FormUnavailable('offline');
    return new Promise<Uint8Array>((resolve, reject) => {
      let asked: string | null = null;
      let met = false;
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
        if (header.t === 'member' && !met) {
          met = true;
          // `/workspace/files/edit`, and not adding: everybody holding the link can show a chain for that.
          const checked = await checkMember(new Uint8Array(data), {
            peer: didFromPublicKey(conn.remotePublicKey) as Did,
            rootDid,
            cmd: SHARE_EDIT,
            now: now(),
          });
          // Not a member: nothing is sent to it, and another connection may find one.
          if (!checked.ok) return fail('offline');
          const { header: req, data: body } = await request(made!);
          asked = req.t;
          message.send(frame(req, body ?? null));
          return;
        }
        if (asked === 'form' && header.t === 'form' && data.length <= MAX_FORM_BYTES) return finish(() => resolve(new Uint8Array(data)));
        if (asked === 'add' && header.t === 'added') return finish(() => resolve(new Uint8Array(0)));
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

  const questions = await trying(opts.timeoutMs ?? 30_000, async (left) =>
    ask(
      () => asLink(link.grant!, link.guestSeed),
      link.guestSeed,
      async (asker) => ({ header: { t: 'form', inv: b4a.toString(await formRequest(asker, link.id, now()), 'base64') } }),
      left,
    ),
  );

  return {
    questions,
    visitor,
    expiresAt: link.expiresAt ?? null,
    async add(answer, { entry = newEntryId(), timeoutMs = 60_000 } = {}) {
      if (answer.length > MAX_FORM_BYTES) throw new FormUnavailable('invalid', 'This answer is too large to send.');
      if (!ENTRY_ID.test(entry)) throw new Error('an entry’s id is 16 to 64 letters, digits, - or _');
      const bytes = new Uint8Array(answer);
      await trying(timeoutMs, async (left) => {
        const request = async (asker: FormAsker) => ({
          header: { t: 'add', inv: b4a.toString(await addRequest(asker, link.id, entry, bytes, now()), 'base64') },
          data: bytes,
        });
        return ask(() => asVisitor({ grant: link.grant!, guestSeed: link.guestSeed, visitorSeed, share: link.id, now: now() }), visitorSeed, request, left);
      });
      return { entry };
    },
  };
}
