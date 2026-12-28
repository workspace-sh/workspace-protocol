// The serving member's side of one connection to a form link
// (docs/network/live-share.md, "Forms").
//
// The connection is a stranger's. The only channel opened on it is the form
// protocol, which has no way to ask for a file, and it takes one request. What
// the application knows about the table stays here: a visitor gets the
// questions, "added", or one reason from a fixed list.

import Protomux from 'protomux';
import c from 'compact-encoding';
import { didFromPublicKey } from '@workspace.sh/p2p-runtime/did';
import type { Did } from '@workspace.sh/ucan-boundary';

import { FORM_ADDED, FORM_PROTOCOL, MAX_FORM_BYTES, type FormHost, type FormReason } from './form-wire.ts';
import { ENTRY_ID, type FormChecker } from './form-grant.ts';
import { frame, unframe, type Header } from './wire.ts';
import b4a from 'b4a';

export interface FormTimings {
  /** Connected, and nothing said. */
  helloMs: number;
  /** Let in, and nothing asked. */
  requestMs: number;
  /** The application hasn't answered. */
  answerMs: number;
  /** Answered, and not gone. */
  leaveMs: number;
  /** The whole connection. */
  totalMs: number;
}

/**
 * A visitor's page says hello the moment the connection is made, so 3 s is ample on a slow phone, and a
 * connection that says nothing gives up its place quickly: a link takes only a few at once, and one that
 * stalls on purpose shouldn't hold one for long. Once let in, a page asks at once; 12 s leaves a slow one
 * time to solve a proof of work it didn't solve beforehand.
 */
export const FORM_TIMINGS: FormTimings = { helloMs: 3_000, requestMs: 12_000, answerMs: 30_000, leaveMs: 20_000, totalMs: 90_000 };

export interface ServeFormOptions {
  /** A Noise connection from p2p-runtime's meetAt, its other end's key proven. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  connection: any;
  checker: FormChecker;
  /** Where the form is now: from the workspace's folder, and never said to the visitor. */
  at(): { path: string; view: string };
  /** This device's chain, shown to the visitor (member.ts). */
  proof: Uint8Array;
  host: FormHost;
  /** Whether the link is still on here. */
  isOn(): boolean;
  /**
   * The link's grant, and when it stops working (ms since epoch, or null):
   * sent to a visitor whose link carries neither (workspace-protocol#197). A
   * form link is public, so the grant is too; the visitor checks it leads
   * back to the root its link names.
   */
  grant?: Uint8Array;
  expiresAt?: number | null;
  /**
   * A proof of work for answers (workspace-protocol#181): a challenge goes out
   * with every `member`, and an answer is taken only with a solution to one
   * issued here. Absent, nothing is asked, as before.
   */
  puzzle?: {
    issue(): Promise<unknown>;
    check(payload: unknown): Promise<{ ok: boolean }>;
  };
  /** The second, harder proof of work, for one entry: asked for by a visitor, and checked on its answer. Absent, none is given. */
  extra?: {
    issue(entry: string): Promise<unknown>;
    check(payload: unknown, entry: string): Promise<{ ok: boolean }>;
  };
  timings?: Partial<FormTimings>;
  now?: () => number;
}

/**
 * Tell a visitor this device is here and has as many as it takes: said as
 * the channel opens, before anything is asked of either side.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function sayBusy(conn: any): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      conn.destroy();
      resolve();
    };
    const timer = setTimeout(done, 3_000);
    conn.on('close', done);
    conn.on('error', () => {});
    const channel = Protomux.from(conn).createChannel({
      protocol: FORM_PROTOCOL,
      onopen: () => {
        message.send(frame({ t: 'no', reason: 'busy' satisfies FormReason }));
        conn.end();
      },
      onclose: done,
    })!;
    const message = channel.addMessage({ encoding: c.raw, onmessage: () => {} });
    channel.open();
  });
}

export interface ServedForm {
  end(reason: FormReason): void;
  readonly ended: Promise<void>;
}

export function serveForm(opts: ServeFormOptions): ServedForm {
  const conn = opts.connection;
  const now = opts.now ?? Date.now;
  const timings = { ...FORM_TIMINGS, ...opts.timings };
  const peer = didFromPublicKey(conn.remotePublicKey) as Did;
  let state: 'hello' | 'request' | 'answering' | 'answered' = 'hello';
  let allowed: 'form' | 'add' | null = null;
  let finished = false;
  let resolveEnded!: () => void;
  const ended = new Promise<void>((resolve) => (resolveEnded = resolve));

  let timer: ReturnType<typeof setTimeout>;
  const within = (ms: number, then: () => void) => {
    clearTimeout(timer);
    timer = setTimeout(then, ms);
  };
  const total = setTimeout(() => done(), timings.totalMs);

  function done(): void {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    clearTimeout(total);
    try {
      conn.destroy();
    } catch {
      /* already gone */
    }
    resolveEnded();
  }

  const channel = Protomux.from(conn).createChannel({ protocol: FORM_PROTOCOL, onclose: done })!;
  const message = channel.addMessage({
    encoding: c.raw,
    onmessage: (bytes: Uint8Array) => {
      receive(bytes).catch(() => end('unavailable'));
    },
  });
  const send = (header: Header, data?: Uint8Array) => {
    if (!finished) message.send(frame(header, data));
  };

  function end(reason: FormReason): void {
    if (finished || state === 'answered') return;
    state = 'answered';
    send({ t: 'no', reason });
    // Let the frame leave before the connection goes.
    try {
      conn.end();
    } catch {
      /* already ending */
    }
    within(200, done);
  }

  /** Answered: the visitor leaves, or is let go. */
  function answer(header: Header, data?: Uint8Array): void {
    if (finished || state === 'answered') return;
    state = 'answered';
    send(header, data);
    within(timings.leaveMs, done);
  }

  const over = async (): Promise<FormReason | null> => (opts.isOn() ? opts.checker.over(now()) : 'revoked');

  async function receive(bytes: Uint8Array): Promise<void> {
    if (finished || state === 'answered') return;
    let header: Header;
    let data: Uint8Array;
    try {
      ({ header, data } = unframe(bytes));
    } catch {
      return end('refused');
    }
    if (state === 'hello' && allowed === null && header.t === 'link?' && opts.grant !== undefined) {
      return send({ t: 'link', expiresAt: opts.expiresAt ?? null }, opts.grant);
    }
    if (state === 'hello' && allowed === null && header.t === 'hello') {
      // Set before anything is awaited: a second hello, or a request sent with it, finds the state moved on.
      state = 'answering';
      const why = await over();
      if (why) return end(why);
      const checked = await opts.checker.hello(b4a.from(data), peer, now());
      if (!checked.ok) return end(checked.reason);
      // Its own answer: refused before a proof of work is asked for, and the visitor looks for another device.
      if (checked.op === 'add' && typeof header.entry === 'string' && ENTRY_ID.test(header.entry) && opts.host.own) {
        const { entry } = header;
        if ((await answerOf(() => opts.host.own!(entry as string))) === true) return end('own');
      }
      allowed = checked.op;
      // Issued with the reply to hello, on every connection: the questions' visitor solves it while filling the form in.
      const puzzle = opts.puzzle ? await opts.puzzle.issue() : undefined;
      state = 'request';
      // Too slow isn't refused: the page tries again, with what it has solved by then.
      within(timings.requestMs, () => end('unavailable'));
      return send({ t: 'member', now: Math.floor(now() / 60_000) * 60_000, ...(puzzle === undefined ? {} : { puzzle }) }, opts.proof);
    }
    if (state === 'request' && header.t === 'extra' && opts.extra && typeof header.entry === 'string' && ENTRY_ID.test(header.entry)) {
      state = 'answering';
      const puzzle = await opts.extra.issue(header.entry);
      return answer({ t: 'extra', puzzle });
    }
    if (state !== 'request' || header.t !== allowed || typeof header.inv !== 'string') return end('refused');
    state = 'answering';
    clearTimeout(timer);
    const why = await over();
    if (why) return end(why);
    const invocation = b4a.from(header.inv, 'base64') as Uint8Array;
    if (allowed === 'form') {
      const checked = await opts.checker.form(invocation, peer, now());
      if (!checked.ok) return end(checked.reason);
      const { path, view } = opts.at();
      const questions = await answerOf(() => opts.host.form(path, view));
      const since = await over();
      if (since) return end(since);
      if (questions === 'closed') return end('closed');
      if (!(questions instanceof Uint8Array) || questions.length > MAX_FORM_BYTES) return end('unavailable');
      return answer({ t: 'form' }, questions);
    }
    if (data.length > MAX_FORM_BYTES) return end('invalid');
    // Before anything else is checked: the cheapest refusal for a flood.
    if (opts.puzzle && !(await opts.puzzle.check(header.puzzle)).ok) return end('puzzle');
    const entry = new Uint8Array(data);
    const checked = await opts.checker.add(invocation, peer, entry, now());
    if (!checked.ok) return end(checked.reason);
    const { path, view } = opts.at();
    const extra = opts.extra !== undefined && header.extra !== undefined && (await opts.extra.check(header.extra, checked.entry)).ok;
    const added = await answerOf(() => opts.host.add(path, view, { id: checked.entry, bytes: entry, by: peer, extra }));
    // Added now or before: the same to the visitor.
    if (added === 'added' || added === 'already') return answer({ t: 'added' });
    return end(FORM_ADDED.find((r) => r === added) === undefined ? 'unavailable' : (added as FormReason));
  }

  /** What the application answers, or null if it fails or takes too long: why is not the visitor's to know. */
  function answerOf<T>(ask: () => Promise<T>): Promise<T | null> {
    return new Promise((resolve) => {
      const late = setTimeout(() => resolve(null), timings.answerMs);
      Promise.resolve()
        .then(ask)
        .catch(() => null)
        .then((value) => {
          clearTimeout(late);
          resolve(value);
        });
    });
  }

  conn.on('close', done);
  conn.on('error', done);
  within(timings.helloMs, () => end('unavailable'));
  channel.open();
  return { end, ended };
}
