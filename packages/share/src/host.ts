// The sharing side of live share, as an application: it makes shares of a
// folder on this device, holds each one open at a relay for as long as it is
// on, and serves its files to the browser holding its link.
//
// It is built only from the libraries: the link format and the file service
// from @workspace.sh/workspace's share modules, the grant from
// ucan-boundary, and the relay client from p2p-runtime. A share is live only
// while this runs; nothing is copied anywhere else.
//
// The relay pairs two connections per meeting, so each share keeps a
// connection waiting there under the meeting key it shares with its guest,
// and opens the next as soon as one is taken, ends, or the relay lets a wait
// go. Its guest may have the link open in several windows at once, each
// served on its own (up to WINDOWS).

import b4a from 'b4a';
import sodium from 'sodium-universal';
import { hostedMeetKey, meetAt, turnMeetingOff, type RelaySocket, type RelaySocketFactory } from '@workspace.sh/p2p-runtime/relay';
import { didFromPublicKey, keyPairFromSeed, publicKeyFromDid } from '@workspace.sh/p2p-runtime/did';
import { EXTRA_MOST_LOAD, EXTRA_WORK, PUZZLE_LOAD, puzzles } from '@workspace.sh/p2p-runtime/puzzle';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';

const publicKeyOf = (did: Did) => publicKeyFromDid(did as Parameters<typeof publicKeyFromDid>[0]);
import { containerDecode, principalFromSeed, readDelegation, revoke, type Did, type IsRevoked } from '@workspace.sh/ucan-boundary';
import {
  ShareScope,
  MAX_CONNECTION_BYTES,
  SHARE_EDIT,
  SHARE_READ,
  encodeFormLink,
  encodeShareLink,
  formChecker,
  guestSeedFor,
  hostSeedFor,
  issueFormGrant,
  issueGuestGrant,
  memberProof,
  sayBusy,
  serveForm,
  serveShare,
  type Access,
  type FormHost,
  type FormLink,
  type FormTimings,
  type ServedForm,
  type ServedShare,
  type ShareFs,
  type ShareLink,
} from '@workspace.sh/workspace/share';

/** How many connections one link is served to at once from this device: its guest's windows. */
export const WINDOWS = 8;

export interface SharingOptions {
  /** This device's identity seed: 32 bytes. */
  seed: Uint8Array;
  /**
   * The workspace's root DID, and this device's membership from it (a UCAN
   * container): a guest's grant extends it. Absent, this device is the root of
   * what it shares, and delegates to each guest directly.
   */
  rootDid?: Did;
  membership?(): Uint8Array | Promise<Uint8Array>;
  /** Whether a delegation was revoked (`/ucan/revoke`), for the guests' requests. */
  isRevoked?: IsRevoked;
  /** The relay says a link is turned off, by whoever held its key: nothing here serves it from now on. */
  onLinkOff?(id: string): void;
  /** The relay shares are held open at, e.g. wss://relay.example */
  relay: string;
  /** The folder shares are made from. */
  fs: ShareFs;
  /**
   * How a guest's write is saved: as this device's own edit, made to
   * `basedOn`, so the workspace keeps both versions when another was saved in
   * between. Without it, the file is written to the folder as it is.
   */
  save?(path: string, bytes: Uint8Array, basedOn: Uint8Array | null): Promise<void>;
  /** How long one wait at the relay lasts before it is opened again. */
  waitMs?: number;
  /** How many of the workspace's devices are online now, this one included: told to each guest. */
  online?(): number;
  /** What answers for forms: the protocol doesn't read tables. Without it, form links aren't served here. */
  forms?: FormHost;
  /** How long a visitor to a form has for each step, for tests. */
  formTimings?: Partial<FormTimings>;
  /**
   * The proof of work asked of a public form's answers (workspace-protocol#181):
   * on by default, at p2p-runtime/puzzle's base work, rising with the answers
   * taken. `false` asks none (for tests that aren't about it).
   */
  formPuzzle?: false | { work?: { min: number; max: number }; load?: { windowS: number; step: number; most: number }; ttlS?: number };
  /** The second, harder puzzle's work, for tests. */
  formExtra?: { work: { min: number; max: number } };
  socket?: RelaySocketFactory;
  now?: () => number;
}

/**
 * How long this device waits at the relay for a visitor before asking again:
 * a little over the relay's own limit for a device serving a key, so the
 * relay ends the wait. A relay with a shorter limit ends it sooner, and it is
 * opened again.
 */
export const SERVE_WAIT_MS = 31 * 60_000;
/** How long a visitor the relay has paired has to finish the handshake. */
const HANDSHAKE_MS = 15_000;

/**
 * How many connections one form link is served to at once from this device. Enough that a single address, held
 * to the relay's connection limit, can't keep them all: a connection that says hello and then nothing is let go
 * after FORM_TIMINGS.requestMs, so it would take more than 150 a minute to hold this many.
 */
export const FORM_CONNECTIONS = 32;
/**
 * How many connections this device's form links share, beyond one that is
 * always each link's own: a flood on one takes these, and leaves the others theirs.
 */
export const FORM_POOL = 48;
/** New connections to one form link: this many at once, then FORM_RATE a second. */
export const FORM_BURST = 40;
export const FORM_RATE = 5;
/** Visitors met at one form link, a second, those told to wait among them: enough that a crowd hears at once that it's a queue. */
export const FORM_MET_RATE = 20;
/** Visitors met and not yet let in or told to wait, at once. */
const FORM_MEETING = 32;

/** A form link, as the workspace records it. */
export interface RecordedForm {
  id: string;
  /** The link's key. */
  guest: Did;
  /** The table, relative to the folder. */
  path: string;
  /** The form view's id. */
  view: string;
  expiresAt: number | null;
  meet: string;
  grant: Uint8Array;
  /**
   * The link's own host key's seed (64 hex characters, workspace-protocol#213): the root of its grant, the key
   * a member serves it with, and what the relay asks for before letting a device wait for its visitors. Kept in
   * the workspace's record, which only members read; never in the link.
   */
  host: string;
}

export interface MadeForm extends RecordedForm {
  readonly link: FormLink;
  /** The value that follows `#share=` in the web client's address. */
  readonly fragment: string;
}

/** A form link being served from here. */
export interface ServingForm {
  /** The table is at `path` now. */
  moved(path: string): void;
  /** It was turned off: visitors are told so, until it would have expired, or for a week. */
  revoked(): void;
  /** Stop serving it here: visitors look for another member. */
  stop(): void;
}

export interface NewShare {
  /** What it covers, relative to the folder: "" for all of it. */
  paths: string[];
  access: Access;
  /** When it ends, in milliseconds since epoch; null for never. */
  expiresAt: number | null;
}

/** A link another member made, as the workspace records it: served here too (workspace#1088). */
export interface RecordedShare {
  id: string;
  /** Whom it was made for. */
  guest: Did;
  /** What it covers, relative to the folder. */
  paths: string[];
  access: Access;
  expiresAt: number | null;
  /** Where its guest looks for a member at the relay: 64 hex characters. */
  meet: string;
  /**
   * The link's own key's seed (64 hex characters): what a member serves it with. Kept in the workspace's
   * record, sealed to those who may; never in the link.
   */
  host: string;
  /** The guest's grant, from the record: sent to a guest whose short link carries none (workspace-protocol#197). */
  grant?: Uint8Array;
}

export interface Share {
  readonly id: string;
  /** Where its guest looks for a member at the relay: 64 hex characters, kept in the workspace's record. */
  readonly meet: string;
  /** The link's own key's seed (64 hex characters), for the workspace's record. */
  readonly host: string;
  readonly link: ShareLink;
  /** The value that follows `#share=` in the web client's address. */
  readonly fragment: string;
  /** The guest's DID: whom the link was made for. */
  readonly guest: Did;
  /** The guest's grant (a UCAN container), for the workspace's record: with the guest's key, the link. */
  readonly grant: Uint8Array;
  /** Turn the share off: its guest is told and the link stops working. */
  revoke(): void;
  /**
   * The `/ucan/revoke` of each delegation this device made to the guest, as
   * UCAN containers: carried in the workspace's log, every member refuses the link.
   */
  revocations(): Promise<Uint8Array[]>;
  /** Whether it is still on. */
  readonly on: boolean;
}

export interface Sharing {
  readonly did: Did;
  share(opts: NewShare): Promise<Share>;
  /**
   * Serve a link another member made (workspace#1088): its guest's requests
   * are checked against the workspace's root, as any member can, and answered
   * from this device's folder. Returns a stop.
   */
  serve(recorded: RecordedShare): () => void;
  /**
   * The link to a share this device made, made again from its record and this
   * device's seed: the same link as before. Null when this device didn't make
   * it, or made it before guest keys were derived.
   */
  linkAgain(recorded: RecordedShare & { grant: Uint8Array }): string | null;
  /**
   * Make a link to a form: what to record, and what to send. It isn't served
   * until `serveForm`. Throws FormGrantError when this device's membership
   * can't give what the link needs (a Viewer's, or a Manager's).
   */
  makeForm(spec: { path: string; view: string; expiresAt: number | null }): Promise<MadeForm>;
  /**
   * Serve a form link on record, this device's or another member's. Null where
   * it can't be: nothing here answers for forms, or this device may not edit.
   */
  serveForm(recorded: RecordedForm): Promise<ServingForm | null>;
  /**
   * A form link that was turned off: tell the relay to meet nobody there again. True once it has. Any device
   * that may edit can say it, from the record, so it gets there whichever of them is online.
   */
  turnLinkOff(recorded: Pick<RecordedForm, 'host' | 'meet'>): Promise<boolean>;
  /** The value of a form link this device made, made again from its record: null when it didn't. */
  formAgain(recorded: RecordedForm): string | null;
  /** The `/ucan/revoke` of each delegation this device made in a form link's grant, as UCAN containers. */
  formRevocations(recorded: Pick<RecordedForm, 'guest' | 'grant' | 'host'>): Promise<Uint8Array[]>;
  /** A file in the folder changed; every share covering it tells its guest. */
  changed(path: string): void;
  /**
   * What was at `from` is at `to` now (renamed, moved, or made a TextBundle):
   * every share covering it covers it there from now on, and its guest is
   * told, to follow it. Paths are relative to the folder.
   */
  moved(from: string, to: string): void;
  /** Stop sharing everything: guests see the sharer go offline. */
  close(): Promise<void>;
}

const random = (n: number) => {
  const out = b4a.alloc(n);
  sodium.randombytes_buf(out);
  return out as Uint8Array;
};

/** Wait up to `ms`, less if `still` turns false first. */
async function rest(ms: number, still: () => boolean): Promise<void> {
  const until = Date.now() + ms;
  while (still() && Date.now() < until) await new Promise((r) => setTimeout(r, Math.min(1000, until - Date.now())));
}

/** How often a device without a link's files looks for them, and one waiting for a guest sees they're still there. */
const ABSENT_WAIT_MS = 2_000;
const ABSENT_CHECK_MS = 5_000;

/** How long a turned-off link is still answered, to say it was turned off. */
const TELL_REVOKED_MS = 7 * 24 * 60 * 60 * 1000;

export async function startSharing(opts: SharingOptions): Promise<Sharing> {
  const now = opts.now ?? Date.now;
  const keyPair = keyPairFromSeed(opts.seed);
  const principal = await principalFromSeed(opts.seed);
  const did = principal.did();
  const rootDid = opts.rootDid ?? did;
  const live = new Set<{ scope: ShareScope; served: Set<ServedShare>; stop(): void; done: Promise<void> }>();
  let closed = false;

  /**
   * This device's chain as a member that may do what an `access` link gives:
   * what a guest checks to know who answered. Null when its membership doesn't
   * give it (a Viewer's, for an edit link), and then it doesn't answer the
   * link at all, as every guest would refuse it.
   */
  async function proofFor(access: Access): Promise<Uint8Array | null> {
    return memberProof({
      did,
      rootDid,
      cmd: access === 'edit' ? SHARE_EDIT : SHARE_READ,
      ...(opts.membership ? { membership: await opts.membership() } : {}),
    }).catch(() => null);
  }

  /**
   * Whether what a link covers is in this device's folder: its first path, the file or folder shared. A device
   * that hasn't it yet (still syncing, or without the folder) would show its guest nothing, so it doesn't wait
   * for them; another that has it does.
   */
  async function holds(scope: ShareScope): Promise<boolean> {
    const path = scope.paths[0]!;
    try {
      return (await opts.fs.size(path)) !== null || (await opts.fs.list(path)) !== null;
    } catch {
      return false;
    }
  }

  /** How long a device that can't answer a link waits before asking its membership again. */
  const UNPROVEN_WAIT_MS = 60_000;

  /** A file in the folder changed: every share covering it tells its guest. */
  function changed(path: string): void {
    for (const entry of live) for (const served of entry.served) served.changed(path);
  }

  function moved(from: string, to: string): void {
    for (const entry of live) {
      const next = entry.scope.moved(from, to);
      if (next === null) continue;
      // The next connection serves it where it is; the one open now follows it.
      entry.scope = next;
      for (const served of entry.served) served.moved(from, to);
    }
    for (const form of forms) form.follow(from, to);
  }

  async function share(spec: NewShare): Promise<Share> {
    if (closed) throw new Error('sharing has stopped');
    const scope = new ShareScope(spec.paths);
    const id = b4a.toString(random(16), 'hex');
    // Derived, so this device can send the same link again (docs/network/live-share.md).
    const guestSeed = guestSeedFor(opts.seed, id);
    const guestKey = keyPairFromSeed(guestSeed).publicKey;
    const guest = didFromPublicKey(guestKey) as Did;
    // The link's own key: whoever serves it connects with this, and the relay lets nobody else wait for its guest.
    const hostSeed = hostSeedFor(opts.seed, id);
    const hostKey = keyPairFromSeed(hostSeed);
    // Where any member waits for this guest at the relay (workspace#1088): a hosted meeting of that key.
    const meetKey = hostedMeetKey(hostKey.publicKey);
    const meet = b4a.from(meetKey, 'hex') as Uint8Array;
    const grant = await issueGuestGrant({
      member: principal,
      ...(opts.membership ? { membership: await opts.membership() } : {}),
      rootDid,
      guest,
      share: id,
      access: spec.access,
      expiresAt: spec.expiresAt,
      // Each path the link covers must be one this device may share (#186).
      paths: spec.paths,
    });
    const link: ShareLink = {
      relay: opts.relay,
      hostKey: hostKey.publicKey,
      guestSeed,
      grant,
      id,
      paths: [...scope.paths],
      access: spec.access,
      expiresAt: spec.expiresAt,
      meet,
    };

    let on = true;
    // Once turned off, the link is still answered, to say so, until it would
    // have expired (a week at most): to its holder that reads "turned off",
    // where silence would read "offline".
    let tellingUntil = 0;
    let waiting: RelaySocket | null = null;
    const expired = () => spec.expiresAt !== null && now() >= spec.expiresAt;
    const answered = () => !closed && !expired() && (on || now() < tellingUntil);
    const factory: RelaySocketFactory = (url) => {
      const make =
        opts.socket ??
        ((u: string) => new (globalThis as unknown as { WebSocket: new (u: string) => RelaySocket }).WebSocket(u));
      waiting = make(url);
      return waiting;
    };
    const entry = {
      scope,
      served: new Set<ServedShare>(),
      stop() {
        on = false;
        try {
          waiting?.close(1000);
        } catch {
          /* already closed */
        }
      },
      done: Promise.resolve(),
    };

    entry.done = (async () => {
      let backoff = 1000;
      while (answered()) {
        // A device that can't prove it may give what the link gives doesn't wait for its guest.
        const proof = await proofFor(spec.access);
        // Stopped while the proof was found: don't start a wait nobody will close.
        if (!answered()) break;
        if (proof === null) {
          await rest(UNPROVEN_WAIT_MS, answered);
          continue;
        }
        // Waited for only while the files are here; a link turned off is still answered, to say so.
        if (on && !(await holds(entry.scope))) {
          await rest(ABSENT_WAIT_MS, answered);
          continue;
        }
        const started = now();
        const gone = setInterval(() => void holds(entry.scope).then((here) => void (on && !here && waiting?.close(1000))), ABSENT_CHECK_MS);
        const conn = await meetAt({
          url: opts.relay,
          keyPair: hostKey,
          key: meetKey,
          role: 'host',
          expect: guestKey,
          timeoutMs: opts.waitMs ?? SERVE_WAIT_MS,
          handshakeMs: HANDSHAKE_MS,
          socket: factory,
          // Turned off at the relay, here or by another holder of the key: nothing more to wait for.
          onOff: () => {
            entry.stop();
            opts.onLinkOff?.(id);
          },
        }).finally(() => clearInterval(gone));
        waiting = null;
        if (conn && on && !(await holds(entry.scope))) {
          conn.destroy();
          continue;
        }
        if (!conn) {
          // A relay that turned the wait down at once is down or refusing:
          // wait a little longer each time before asking again.
          if (now() - started < 1000 && answered()) {
            await new Promise((r) => setTimeout(r, backoff));
            backoff = Math.min(backoff * 2, 30_000);
          }
          continue;
        }
        backoff = 1000;
        const served = serveShare({
          connection: conn,
          // The handshake with the link's key is the proof: nothing of this device or the workspace is shown.
          proof: new Uint8Array(0),
          fs: opts.fs,
          id,
          paths: entry.scope.paths,
          access: spec.access,
          rootDid,
          guest,
          // What a short link leaves out, sent to its guest once met (workspace-protocol#197).
          grant,
          expiresAt: spec.expiresAt,
          ...(opts.isRevoked ? { isRevoked: opts.isRevoked } : {}),
          isOn: () => on && !closed,
          ...(opts.save ? { save: opts.save } : {}),
          // Every guest of the file hears of a guest's save, the writer too.
          written: changed,
          ...(opts.online ? { online: opts.online } : {}),
        });
        await keepServing(entry.served, served);
      }
      await Promise.all([...entry.served].map((served) => served.ended));
      live.delete(entry);
    })();
    live.add(entry);

    return {
      id,
      meet: meetKey,
      host: b4a.toString(hostSeed, 'hex'),
      link,
      fragment: encodeShareLink(link),
      guest,
      grant,
      async revocations() {
        return revocationsOf(grant, guest);
      },
      get on() {
        return on && !closed && !expired();
      },
      revoke() {
        if (!on) return;
        on = false;
        tellingUntil = Math.min(spec.expiresAt ?? Infinity, now() + TELL_REVOKED_MS);
        // The guest is told, and the relay is asked to meet nobody there again. Until it has, the link keeps
        // waiting, to tell the next one itself.
        for (const served of entry.served) served.end('revoked');
        void turnLinkOff({ host: b4a.toString(hostSeed, 'hex'), meet: meetKey });
      },
    };
  }

  /** A link another member made, served from here as well, until stopped. */
  function serve(recorded: RecordedShare): () => void {
    let on = true;
    let waiting: RelaySocket | null = null;
    const guestKey = publicKeyOf(recorded.guest);
    const expired = () => recorded.expiresAt !== null && now() >= recorded.expiresAt;
    const answered = () => on && !closed && !expired();
    const factory: RelaySocketFactory = (url) => {
      const make =
        opts.socket ??
        ((u: string) => new (globalThis as unknown as { WebSocket: new (u: string) => RelaySocket }).WebSocket(u));
      waiting = make(url);
      return waiting;
    };
    const entry = {
      scope: new ShareScope(recorded.paths),
      served: new Set<ServedShare>(),
      stop() {
        on = false;
        try {
          waiting?.close(1000);
        } catch {
          /* already closed */
        }
        for (const served of entry.served) served.end('offline');
      },
      done: Promise.resolve(),
    };
    entry.done = (async () => {
      let backoff = 1000;
      while (answered()) {
        // A device that can't prove it may give what the link gives doesn't wait for its guest.
        const proof = await proofFor(recorded.access);
        // Stopped while the proof was found: don't start a wait nobody will close.
        if (!answered()) break;
        if (proof === null) {
          await rest(UNPROVEN_WAIT_MS, answered);
          continue;
        }
        if (!(await holds(entry.scope))) {
          await rest(ABSENT_WAIT_MS, answered);
          continue;
        }
        const started = now();
        const gone = setInterval(() => void holds(entry.scope).then((here) => void (!here && waiting?.close(1000))), ABSENT_CHECK_MS);
        const conn = await meetAt({
          url: opts.relay,
          keyPair: hostKeyOf(recorded),
          key: recorded.meet,
          role: 'host',
          expect: guestKey,
          timeoutMs: opts.waitMs ?? SERVE_WAIT_MS,
          handshakeMs: HANDSHAKE_MS,
          socket: factory,
          onOff: () => {
            entry.stop();
            opts.onLinkOff?.(recorded.id);
          },
        }).finally(() => clearInterval(gone));
        waiting = null;
        if (conn && !(await holds(entry.scope))) {
          conn.destroy();
          continue;
        }
        if (!conn) {
          if (now() - started < 1000 && answered()) {
            await new Promise((r) => setTimeout(r, backoff));
            backoff = Math.min(backoff * 2, 30_000);
          }
          continue;
        }
        backoff = 1000;
        const served = serveShare({
          connection: conn,
          proof: new Uint8Array(0),
          fs: opts.fs,
          id: recorded.id,
          paths: entry.scope.paths,
          access: recorded.access,
          rootDid,
          guest: recorded.guest,
          ...(recorded.grant ? { grant: recorded.grant } : {}),
          expiresAt: recorded.expiresAt,
          ...(opts.isRevoked ? { isRevoked: opts.isRevoked } : {}),
          isOn: () => on && !closed,
          ...(opts.save ? { save: opts.save } : {}),
          written: changed,
          ...(opts.online ? { online: opts.online } : {}),
        });
        await keepServing(entry.served, served);
      }
      await Promise.all([...entry.served].map((served) => served.ended));
      live.delete(entry);
    })();
    live.add(entry);
    return () => entry.stop();
  }

  function linkAgain(recorded: RecordedShare & { grant: Uint8Array }): string | null {
    const guestSeed = guestSeedFor(opts.seed, recorded.id);
    if (didFromPublicKey(keyPairFromSeed(guestSeed).publicKey) !== recorded.guest) return null;
    return encodeShareLink({ relay: opts.relay, hostKey: hostKeyOf(recorded).publicKey, guestSeed, id: recorded.id });
  }

  /** A link's own key, from the seed its record keeps. */
  const hostKeyOf = (recorded: Pick<RecordedForm, 'host'>) => keyPairFromSeed(b4a.from(recorded.host, 'hex') as Uint8Array);

  const formFragment = (recorded: RecordedForm, guestSeed: Uint8Array): { link: FormLink; fragment: string } => {
    const link: FormLink = {
      relay: opts.relay,
      host: hostKeyOf(recorded).publicKey,
      guestSeed,
      grant: recorded.grant,
      id: recorded.id,
      expiresAt: recorded.expiresAt,
      meet: b4a.from(recorded.meet, 'hex') as Uint8Array,
    };
    return { link, fragment: encodeFormLink(link) };
  };

  async function makeForm(spec: { path: string; view: string; expiresAt: number | null }): Promise<MadeForm> {
    if (closed) throw new Error('sharing has stopped');
    const id = b4a.toString(random(16), 'hex');
    const guestSeed = guestSeedFor(opts.seed, id);
    const guest = didFromPublicKey(keyPairFromSeed(guestSeed).publicKey) as Did;
    // The link's own key (workspace-protocol#213): made here for this one link, so nothing a stranger holding the
    // link is sent names the workspace or this device.
    const hostSeed = random(32);
    const grant = await issueFormGrant({
      member: principal,
      ...(opts.membership ? { membership: await opts.membership() } : {}),
      rootDid,
      host: await principalFromSeed(hostSeed),
      guest,
      share: id,
      expiresAt: spec.expiresAt,
    });
    const recorded: RecordedForm = {
      id,
      guest,
      path: new ShareScope([spec.path]).paths[0]!,
      view: spec.view,
      expiresAt: spec.expiresAt,
      // Where members serving it wait for visitors: a hosted meeting, committed to the link's own key, so only a
      // device holding that key's secret half can wait there (the relay asks it to prove it).
      meet: hostedMeetKey(keyPairFromSeed(hostSeed).publicKey),
      grant,
      host: b4a.toString(hostSeed, 'hex'),
    };
    return { ...recorded, ...formFragment(recorded, guestSeed) };
  }

  function turnLinkOff(recorded: Pick<RecordedForm, 'host' | 'meet'>): Promise<boolean> {
    return turnMeetingOff({ url: opts.relay, keyPair: hostKeyOf(recorded), key: recorded.meet, ...(opts.socket ? { socket: opts.socket } : {}) }).catch(() => false);
  }

  function formAgain(recorded: RecordedForm): string | null {
    const guestSeed = guestSeedFor(opts.seed, recorded.id);
    if (didFromPublicKey(keyPairFromSeed(guestSeed).publicKey) !== recorded.guest) return null;
    return formFragment(recorded, guestSeed).fragment;
  }

  /** The delegations `by` made to a link's key, each revoked by it: this device's, or a form link's own host key's. */
  async function revocationsOf(grant: Uint8Array, guest: Did, by = principal): Promise<Uint8Array[]> {
    const mine = (await Promise.all(containerDecode(grant).map(readDelegation))).filter((d) => d.audience === guest && d.issuer === by.did());
    return Promise.all(mine.map((d) => revoke({ issuer: by, path: [d] })));
  }

  const forms = new Set<ServingForm & { follow(from: string, to: string): void; done: Promise<void> }>();
  const pool = new FormPool();

  async function serveFormLink(recorded: RecordedForm): Promise<ServingForm | null> {
    const host = opts.forms;
    if (closed || !host) return null;
    // Only a device that may edit serves a form, but its membership is never shown: a visitor checks only that it
    // holds the link's own key, which the handshake proves (workspace-protocol#213).
    const mayEdit = async () => (await memberProof({ did, rootDid, cmd: SHARE_EDIT, ...(opts.membership ? { membership: await opts.membership() } : {}) })) !== null;
    if (!(await mayEdit())) return null;
    const hostKey = hostKeyOf(recorded);
    const hostDid = didFromPublicKey(hostKey.publicKey) as Did;
    // One for the link, so a request copied from one connection is refused on the next. Rooted in the link's key.
    const checker = await formChecker(
      { rootDid: hostDid, share: recorded.id, guest: recorded.guest, grant: recorded.grant, expiresAt: recorded.expiresAt },
      opts.isRevoked ? { isRevoked: opts.isRevoked } : {},
    );
    let path = new ShareScope([recorded.path]).paths[0]!;
    let on = true;
    let stopped = false;
    let tellingUntil = 0;
    const served = new Set<ServedForm>();
    const waits = new Set<RelaySocket>();
    const halt = new Halt();
    const answered = () => !stopped && !closed && (recorded.expiresAt === null || now() < recorded.expiresAt) && (on || now() < tellingUntil);

    const places = pool.link();
    const rate = new Rate(FORM_BURST, FORM_RATE);
    const met = new Rate(FORM_BURST, FORM_MET_RATE);
    // This device's own challenges for this link: named for both, so only this device takes their solutions
    // (each is taken once, and that is remembered here), and signed with a key derived from this device's seed,
    // which no other device or visitor holds. The device is named by a tag only it can make (from its seed and the
    // link), never its DID: a visitor learns nothing of who serves the link (workspace-protocol#213).
    const deviceTag = b4a.toString(hmac(sha256, opts.seed, new TextEncoder().encode(`workspace-sh/form-device/v1\0${recorded.id}`)), 'hex').slice(0, 16);
    const puzzle =
      opts.formPuzzle === false
        ? undefined
        : puzzles({
            key: hmac(sha256, opts.seed, new TextEncoder().encode('workspace-sh/puzzle-key/v1')),
            purpose: `form:${recorded.id}:${deviceTag}`,
            random,
            ...(opts.formPuzzle?.work ? { work: opts.formPuzzle.work } : {}),
            ...(opts.formPuzzle?.load ? { load: opts.formPuzzle.load } : {}),
            ...(opts.formPuzzle?.ttlS ? { ttlS: opts.formPuzzle.ttlS } : {}),
            now,
          });

    // The second, harder puzzle a form can ask for: for one entry, and signed with a key made from the link's own,
    // which every device serving it holds, so whichever takes the answer can check it. Nothing is remembered of the
    // ones taken: a solution is only ever good for the entry it names, which is added once.
    const extraKey = hmac(sha256, b4a.from(recorded.host, 'hex') as Uint8Array, new TextEncoder().encode('workspace-sh/form-extra/v1'));
    const extraOf = (entry: string) => {
      const work = opts.formExtra?.work ?? EXTRA_WORK;
      // It rises with the first one's, and by less.
      const most = PUZZLE_LOAD.most - 1;
      const by = 1 + (Math.min(most, (puzzle?.factor() ?? 1) - 1) / most) * (EXTRA_MOST_LOAD - 1);
      return puzzles({ key: extraKey, purpose: `form-extra:${recorded.id}:${entry}`, random, now, work: { min: Math.round(work.min * by), max: Math.round(work.max * by) } });
    };
    const extra = { issue: (entry: string) => extraOf(entry).issue(), check: (payload: unknown, entry: string) => extraOf(entry).check(payload) };

    // Meetings the relay has made whose visitor hasn't been let in, or told to wait, yet.
    const meeting = new Set<symbol>();
    let metOne: (() => void) | null = null;

    /**
     * Wait at the relay for one visitor. Resolves as soon as one is paired, so the next wait starts then. The
     * visitor is served if there's a place for it now, and otherwise told that this device is busy: it's here, and
     * the visitor's turn will come.
     */
    const next = (): Promise<'paired' | 'nobody'> =>
      new Promise((resolve) => {
        let socket: RelaySocket | null = null;
        const me = Symbol();
        let release: (() => void) | null = null;
        void meetAt({
          url: opts.relay,
          // As the link's own key, at its hosted meeting: the relay lets this device wait there only with proof of it.
          keyPair: hostKey,
          key: recorded.meet,
          role: 'host',
          timeoutMs: opts.waitMs ?? SERVE_WAIT_MS,
          // Turned off at the relay, by this device or another: nothing more to wait for.
          onOff: () => {
            serving.stop();
            opts.onLinkOff?.(recorded.id);
          },
          handshakeMs: 10_000,
          maxBytes: MAX_CONNECTION_BYTES,
          onPaired: () => {
            if (socket) waits.delete(socket);
            meeting.add(me);
            // Settled as it arrives: the ones after it find the place taken.
            if (rate.wait(now()) === 0) release = places.tryTake();
            if (release) rate.spend(now());
            resolve('paired');
          },
          socket: (url) => {
            socket = opts.socket ? opts.socket(url) : new (globalThis as unknown as { WebSocket: new (u: string) => RelaySocket }).WebSocket(url);
            waits.add(socket);
            return socket;
          },
        })
          .then(async (conn) => {
            if (!conn) return;
            if (stopped || closed || !(await mayEdit()) || stopped || closed) return void conn.destroy();
            if (release === null) return void (await sayBusy(conn));
            const one = serveForm({
              connection: conn,
              checker,
              at: () => ({ path, view: recorded.view }),
              // Nothing of this device or the workspace: the handshake with the link's key is the proof.
              proof: new Uint8Array(0),
              host,
              isOn: () => on,
              grant: recorded.grant,
              expiresAt: recorded.expiresAt,
              ...(opts.formTimings ? { timings: opts.formTimings } : {}),
              ...(puzzle ? { puzzle } : {}),
              extra,
              now,
            });
            served.add(one);
            meeting.delete(me);
            metOne?.();
            await one.ended;
            served.delete(one);
          })
          .catch(() => {})
          .finally(() => {
            if (socket) waits.delete(socket);
            release?.();
            meeting.delete(me);
            metOne?.();
            resolve('nobody');
          });
      });

    const serving = {
      moved(to: string) {
        path = new ShareScope([to]).paths[0]!;
      },
      follow(from: string, to: string) {
        path = new ShareScope([path]).moved(from, to)?.paths[0] ?? path;
      },
      revoked() {
        if (!on) return;
        on = false;
        tellingUntil = Math.min(recorded.expiresAt ?? Infinity, now() + TELL_REVOKED_MS);
        for (const one of served) one.end('revoked');
        // Off at the relay too, which then tells visitors so: nobody has to stay waiting to say it. A relay
        // that can't be told yet (offline, or from before) is answered at as before, and told later.
        void turnLinkOff(recorded).then((done) => {
          if (done) serving.stop();
        });
      },
      stop() {
        stopped = true;
        halt.now();
        metOne?.();
        for (const socket of waits) {
          try {
            socket.close(1000);
          } catch {
            /* already closed */
          }
        }
        for (const one of served) one.end('unavailable');
      },
      done: Promise.resolve(),
    };
    serving.done = (async () => {
      let backoff = 1000;
      while (answered()) {
        // Those with no place are told so, up to a rate of its own: that costs a handshake and a word, and no more.
        while (meeting.size >= FORM_MEETING && answered()) await new Promise<void>((r) => (metOne = r));
        await halt.sleep(met.wait(now()));
        if (!answered()) break;
        const started = now();
        if ((await next()) === 'paired') {
          met.spend(now());
          backoff = 1000;
        } else if (now() - started < 1000 && answered()) {
          // A relay that turned the wait down at once is down or refusing.
          await halt.sleep(backoff);
          backoff = Math.min(backoff * 2, 30_000);
        }
      }
      await Promise.all([...served].map((one) => one.ended));
      forms.delete(serving);
    })();
    forms.add(serving);
    return serving;
  }

  return {
    did,
    share,
    serve,
    linkAgain,
    makeForm,
    serveForm: serveFormLink,
    formAgain,
    turnLinkOff,
    formRevocations: async ({ guest, grant, host }) => revocationsOf(grant, guest, await principalFromSeed(b4a.from(host, 'hex') as Uint8Array)),
    changed,
    moved,
    async close() {
      closed = true;
      const ending = [...live].map((entry) => {
        entry.stop();
        // To the guest, the sharer went offline.
        for (const served of entry.served) served.end('offline');
        return entry.done;
      });
      for (const form of [...forms]) {
        form.stop();
        ending.push(form.done);
      }
      await Promise.all(ending);
    },
  };
}

/**
 * One more connection to a link, served alongside the others: wait again at
 * once, unless WINDOWS are open, then until one of them ends.
 */
async function keepServing(open: Set<ServedShare>, served: ServedShare): Promise<void> {
  open.add(served);
  void served.ended.finally(() => open.delete(served));
  if (open.size >= WINDOWS) await Promise.race([...open].map((s) => s.ended));
}

/** The places this device's form links are served in: one that is each link's own, and FORM_POOL shared between them. */
class FormPool {
  private shared = 0;

  /** A link's places: one of them, to be given back, or null when there's none now. */
  link(): { tryTake(): (() => void) | null } {
    let own = false;
    let open = 0;
    const tryTake = (): (() => void) | null => {
      const mine = !own;
      if (open >= FORM_CONNECTIONS || (!mine && this.shared >= FORM_POOL)) return null;
      open++;
      if (mine) own = true;
      else this.shared++;
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        open--;
        if (mine) own = false;
        else this.shared--;
      };
    };
    return { tryTake };
  }
}

/** A token bucket: `burst` at once, then `rate` a second. */
class Rate {
  private tokens: number;
  private at: number | null = null;
  private readonly burst: number;
  private readonly rate: number;
  constructor(burst: number, rate: number) {
    this.burst = burst;
    this.rate = rate;
    this.tokens = burst;
  }
  private fill(now: number): void {
    if (this.at !== null) this.tokens = Math.min(this.burst, this.tokens + (Math.max(0, now - this.at) / 1000) * this.rate);
    this.at = now;
  }
  /** How long until there is one to spend, in milliseconds. */
  wait(now: number): number {
    this.fill(now);
    return this.tokens >= 1 ? 0 : Math.ceil(((1 - this.tokens) / this.rate) * 1000);
  }
  spend(now: number): void {
    this.fill(now);
    this.tokens--;
  }
}

/** Sleeps that all end when told to. */
class Halt {
  private halted = false;
  private readonly wakes = new Set<() => void>();
  sleep(ms: number): Promise<void> {
    if (ms <= 0 || this.halted) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.wakes.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.wakes.add(wake);
    });
  }
  now(): void {
    this.halted = true;
    for (const wake of [...this.wakes]) wake();
  }
}
