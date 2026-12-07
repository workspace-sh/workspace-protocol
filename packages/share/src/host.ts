// The sharing side of live share, as an application: it makes shares of a
// folder on this device, holds each one open at a relay for as long as it is
// on, and serves its files to the browser holding its link.
//
// It is built only from the libraries: the link format and the file service
// from @workspace.sh/workspace's share modules, the grant from
// ucan-boundary, and the relay client from p2p-runtime. A share is live only
// while this runs; nothing is copied anywhere else.
//
// The relay pairs two connections per meeting, so each share keeps one
// connection waiting there under the meeting key it shares with its guest,
// and opens the next as soon as one ends or the relay lets a wait go.

import b4a from 'b4a';
import sodium from 'sodium-universal';
import { meet, type RelaySocket, type RelaySocketFactory } from '@workspace.sh/p2p-runtime/relay';
import { didFromPublicKey, keyPairFromSeed } from '@workspace.sh/p2p-runtime/did';
import { containerDecode, principalFromSeed, readDelegation, revoke, type Did, type IsRevoked } from '@workspace.sh/ucan-boundary';
import {
  ShareScope,
  encodeShareLink,
  issueGuestGrant,
  serveShare,
  type Access,
  type ServedShare,
  type ShareFs,
  type ShareLink,
} from '@workspace.sh/workspace/share';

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

export interface Share {
  readonly id: string;
  readonly link: ShareLink;
  /** The value that follows `#share=` in the web client's address. */
  readonly fragment: string;
  /** The guest's DID: whom the link was made for. */
  readonly guest: Did;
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
  const live = new Set<{ scope: ShareScope; served: ServedShare | null; stop(): void; done: Promise<void> }>();
  let closed = false;

  /** A file in the folder changed: every share covering it tells its guest. */
  function changed(path: string): void {
    for (const entry of live) entry.served?.changed(path);
  }

  function moved(from: string, to: string): void {
    for (const entry of live) {
      const next = entry.scope.moved(from, to);
      if (next === null) continue;
      // The next connection serves it where it is; the one open now follows it.
      entry.scope = next;
      entry.served?.moved(from, to);
    }
  }

  async function share(spec: NewShare): Promise<Share> {
    if (closed) throw new Error('sharing has stopped');
    const scope = new ShareScope(spec.paths);
    const id = b4a.toString(random(16), 'hex');
    const guestSeed = random(32);
    const guestKey = keyPairFromSeed(guestSeed).publicKey;
    const guest = didFromPublicKey(guestKey) as Did;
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
      served: null as ServedShare | null,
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
        const conn = await meet({
          url: opts.relay,
          keyPair,
          remotePublicKey: guestKey,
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
        });
        entry.served = served;
        await served.ended;
        entry.served = null;
      }
      live.delete(entry);
    })();
    live.add(entry);

    return {
      id,
      link,
      fragment: encodeShareLink(link),
      guest,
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
        entry.served?.end('revoked');
      },
    };
  }

  return {
    did,
    share,
    changed,
    moved,
    async close() {
      closed = true;
      const ending = [...live].map((entry) => {
        entry.stop();
        // To the guest, the sharer went offline.
        entry.served?.end('offline');
        return entry.done;
      });
      await Promise.all(ending);
    },
  };
}
