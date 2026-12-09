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
import { meetAt, type RelaySocket, type RelaySocketFactory } from '@workspace.sh/p2p-runtime/relay';
import { didFromPublicKey, keyPairFromSeed, publicKeyFromDid } from '@workspace.sh/p2p-runtime/did';

const publicKeyOf = (did: Did) => publicKeyFromDid(did as Parameters<typeof publicKeyFromDid>[0]);
import { containerDecode, principalFromSeed, readDelegation, revoke, type Did, type IsRevoked } from '@workspace.sh/ucan-boundary';
import {
  ShareScope,
  encodeShareLink,
  guestSeedFor,
  issueGuestGrant,
  serveShare,
  type Access,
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
  socket?: RelaySocketFactory;
  now?: () => number;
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
}

export interface Share {
  readonly id: string;
  /** Where its guest looks for a member at the relay: 64 hex characters, kept in the workspace's record. */
  readonly meet: string;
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
  }

  async function share(spec: NewShare): Promise<Share> {
    if (closed) throw new Error('sharing has stopped');
    const scope = new ShareScope(spec.paths);
    const id = b4a.toString(random(16), 'hex');
    // Derived, so this device can send the same link again (docs/network/live-share.md).
    const guestSeed = guestSeedFor(opts.seed, id);
    const guestKey = keyPairFromSeed(guestSeed).publicKey;
    const guest = didFromPublicKey(guestKey) as Did;
    // Where any member waits for this guest at the relay (workspace#1088).
    const meet = random(32);
    const meetKey = b4a.toString(meet, 'hex');
    const grant = await issueGuestGrant({
      member: principal,
      ...(opts.membership ? { membership: await opts.membership() } : {}),
      rootDid,
      guest,
      share: id,
      access: spec.access,
      expiresAt: spec.expiresAt,
    });
    const link: ShareLink = {
      relay: opts.relay,
      sharer: keyPair.publicKey,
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
        const started = now();
        const conn = await meetAt({
          url: opts.relay,
          keyPair,
          key: meetKey,
          role: 'serve',
          expect: guestKey,
          timeoutMs: opts.waitMs ?? 70_000,
          socket: factory,
        });
        waiting = null;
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
          fs: opts.fs,
          id,
          paths: entry.scope.paths,
          access: spec.access,
          rootDid,
          guest,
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
      link,
      fragment: encodeShareLink(link),
      guest,
      grant,
      async revocations() {
        const mine = (await Promise.all(containerDecode(grant).map(readDelegation))).filter(
          (d) => d.audience === guest && d.issuer === did,
        );
        return Promise.all(mine.map((d) => revoke({ issuer: principal, path: [d] })));
      },
      get on() {
        return on && !closed && !expired();
      },
      revoke() {
        if (!on) return;
        on = false;
        tellingUntil = Math.min(spec.expiresAt ?? Infinity, now() + TELL_REVOKED_MS);
        // The guest is told; the link keeps waiting, to tell the next one.
        for (const served of entry.served) served.end('revoked');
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
        const started = now();
        const conn = await meetAt({
          url: opts.relay,
          keyPair,
          key: recorded.meet,
          role: 'serve',
          expect: guestKey,
          timeoutMs: opts.waitMs ?? 70_000,
          socket: factory,
        });
        waiting = null;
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
          fs: opts.fs,
          id: recorded.id,
          paths: entry.scope.paths,
          access: recorded.access,
          rootDid,
          guest: recorded.guest,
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
    return encodeShareLink({
      relay: opts.relay,
      sharer: keyPair.publicKey,
      guestSeed,
      grant: recorded.grant,
      id: recorded.id,
      paths: [...new ShareScope(recorded.paths).paths],
      access: recorded.access,
      expiresAt: recorded.expiresAt,
      meet: b4a.from(recorded.meet, 'hex') as Uint8Array,
    });
  }

  return {
    did,
    share,
    serve,
    linkAgain,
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
