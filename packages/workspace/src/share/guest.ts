// The guest's side of a share: open a share link and read, or edit, what it
// covers, through the relay, on the sharing device itself.
//
// This is what the web client's `connect(share)` returns: the files behind
// the .table library's TableFs interface, the access the link gives, and
// events for a file changing and for the share ending. Nothing is kept here:
// every read goes to the sharing device, so a share is open only while that
// device is online. A dropped connection is tried again once before the share
// counts as offline.
//
// Browser-safe: no host builtins, and nothing from the workspace's
// replication stack, only the relay client and the share protocol. A
// browser bundle maps sodium-native to sodium-javascript (sodium-universal's
// own browser field does) and needs the `events` package.

// First, before anything loads secret-stream: see sodium-browser.ts.
import './sodium-browser.ts';
import b4a from 'b4a';
import Protomux from 'protomux';
import c from 'compact-encoding';
import { meet, meetAt, type RelaySocketFactory } from '@workspace.sh/p2p-runtime/relay';
import { didFromPublicKey, keyPairFromSeed } from '@workspace.sh/p2p-runtime/did';
import type { Did } from '@workspace.sh/ucan-boundary';

import { SHARE_EDIT, SHARE_READ, guestRequest, readGuestGrant } from './grant.ts';
import { decodeShareLink, type ShareLink } from './link.ts';
import { checkMember } from './member.ts';
import { CHUNK, SHARE_PROTOCOL, frame, unframe, type Access, type ClosedReason, type Header } from './wire.ts';

/** The files a share holds, in the shape of the .table library's TableFs. */
export interface SharedFs {
  readText(path: string): Promise<string | null>;
  writeText(path: string, content: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  list(path: string): Promise<{ name: string; directory: boolean }[] | null>;
  remove(path: string): Promise<void>;
  readBytes(path: string): Promise<Uint8Array | null>;
  writeBytes(path: string, bytes: Uint8Array): Promise<void>;
  size(path: string): Promise<number | null>;
  readHead(path: string, bytes: number): Promise<Uint8Array | null>;
  readRange(path: string, start: number, bytes: number): Promise<Uint8Array | null>;
  stamp(path: string): Promise<string | null>;
}

/** A share as the web client reads it (its FilesHost). */
export interface SharedFiles {
  fs: SharedFs;
  /** Everything shared is under this folder: "" for the share itself. */
  root: string;
  access: Access;
  onChanged(listener: (path: string) => void): () => void;
  /**
   * What was shared at `from` is at `to` now (renamed, moved, or made a
   * TextBundle on the sharer's device): the share covers it there instead.
   */
  onMoved(listener: (from: string, to: string) => void): () => void;
  onClosed(listener: (reason: ClosedReason) => void): () => void;
  /** Try to come back now, if the connection is down: the page has just come back to the front, say. */
  reconnectNow(): void;
  /** Hear when the connection drops and is being tried again (`false`), and when it is back (`true`). Returns a stop. */
  onConnected(listener: (connected: boolean) => void): () => void;
  /** Hear how many of the workspace's devices are online now (told by the one serving this page). Returns a stop. */
  onOnline(listener: (n: number) => void): () => void;
  /** Leave the share. */
  close(): void;
}

/** A share that could not be opened, and why, in words for the person holding the link. */
export class ShareUnavailable extends Error {
  readonly reason: ClosedReason | 'unreadable' | 'in-use';
  constructor(reason: ClosedReason | 'unreadable' | 'in-use', message: string) {
    super(message);
    this.reason = reason;
  }
}

export interface ConnectOptions {
  /** How long to wait for the sharing device at the relay. */
  timeoutMs?: number;
  /** How long to look for it again after the connection drops. */
  reconnectMs?: number;
  /**
   * Only take a device that proves it is a member of the link's workspace
   * (member.ts); on unless set to false. Without it, whoever knows the link's
   * meeting key, the relay's operator say, can answer in a member's place,
   * show the guest files of its own making and take what it writes
   * (docs/network/live-share.md, "Who answers").
   */
  requireMember?: boolean;
  socket?: RelaySocketFactory;
  now?: () => number;
}

interface Session {
  send(header: Header, data?: Uint8Array | null): void;
  pending: Map<number, { resolve: (v: { result: unknown; data: Uint8Array }) => void; reject: (e: Error) => void }>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  conn: any;
}

const WORDS: Record<ClosedReason, string> = {
  offline: 'The person sharing this is offline.',
  expired: 'This link has expired.',
  revoked: 'This link was turned off.',
};

/** A link lets one person in, and someone already is. */
const IN_USE = 'This link is already open somewhere else. A link opens for one person at a time: close it there, or ask for a link of your own.';

/** A file written only to be renamed over another: the .table library's `name.tmp`. */
function isStaging(path: string): boolean {
  return path.endsWith('.tmp');
}

/** Open a share link: the value after `#share=`, or a URL holding one. */
export async function connect(share: string | ShareLink, opts: ConnectOptions = {}): Promise<SharedFiles> {
  let link: ShareLink;
  try {
    link = typeof share === 'string' ? decodeShareLink(share) : share;
  } catch (error) {
    throw new ShareUnavailable('unreadable', (error as Error).message);
  }
  const now = opts.now ?? Date.now;
  const ends = () => link.expiresAt ?? null;
  const endsBy = ends();
  if (endsBy !== null && now() >= endsBy) throw new ShareUnavailable('expired', WORDS.expired);
  const keyPair = keyPairFromSeed(link.guestSeed);

  const changedListeners = new Set<(path: string) => void>();
  const movedListeners = new Set<(from: string, to: string) => void>();
  const closedListeners = new Set<(reason: ClosedReason) => void>();
  const connectedListeners = new Set<(connected: boolean) => void>();
  const onlineListeners = new Set<(n: number) => void>();
  let online: number | null = null;
  let closedWith: ClosedReason | null = null;
  let leaving = false;
  let counter = 0;
  // Until the sharing device says, from a short link (workspace-protocol#197): the least a link gives.
  let access: Access = link.access ?? 'view';
  // What this page last read or wrote of each file, whole: a write says it
  // was made to that, so the sharing device saves it as an edit made to that
  // version, and keeps both when another was saved in between.
  const seen = new Map<string, Uint8Array>();

  /** Whether the device on the other end proved it is a member that may do what this link gives. */
  async function isMember(key: Uint8Array, proof: Uint8Array): Promise<boolean> {
    try {
      if (link.grant === undefined) return false;
      const { rootDid, access: given } = await readGuestGrant(link.grant, link.guestSeed);
      const cmd = given === 'edit' ? SHARE_EDIT : SHARE_READ;
      return (await checkMember(proof, { peer: didFromPublicKey(key) as Did, rootDid, cmd, now: now() })).ok;
    } catch {
      return false;
    }
  }

  /** Meet the sharing device and present the grant; resolves once it is ready. */
  async function open(timeoutMs: number): Promise<Session> {
    let full = false;
    // A link with a meeting key is served by any member that holds it (workspace#1088):
    // the guest reaches whichever is there. Without one, only the sharing device.
    const conn = link.meet
      ? await meetAt({
          url: link.relay,
          keyPair,
          key: b4a.toString(link.meet, 'hex'),
          role: 'reach',
          timeoutMs,
          ...(opts.socket ? { socket: opts.socket } : {}),
        })
      : await meet({
          url: link.relay,
          keyPair,
          remotePublicKey: link.sharer,
          timeoutMs,
          onFull: () => (full = true),
          ...(opts.socket ? { socket: opts.socket } : {}),
        });
    if (!conn) throw full ? new ShareUnavailable('in-use', IN_USE) : new ShareUnavailable('offline', WORDS.offline);
    return new Promise<Session>((resolve, reject) => {
      let ready = false;
      let told: ClosedReason | null = null;
      const mux = Protomux.from(conn);
      const channel = mux.createChannel({ protocol: SHARE_PROTOCOL, onclose: () => conn.destroy() });
      if (!channel) {
        conn.destroy();
        return reject(new ShareUnavailable('offline', WORDS.offline));
      }
      const session: Session = {
        conn,
        pending: new Map(),
        send: (header, data) => message.send(frame(header, data)),
      };
      // What arrives while the device's proof is being checked waits for it.
      let held: Uint8Array[] | null = null;
      const receive = (bytes: Uint8Array) => {
        if (held) return void held.push(b4a.from(bytes));
        let header: Header;
        let data: Uint8Array;
        try {
          ({ header, data } = unframe(bytes));
        } catch {
          return conn.destroy();
        }
        // What a short link leaves out, sent by the device serving it to this guest's key: the grant must be this link's.
        if (header.t === 'link' && !ready && link.grant === undefined) {
          const grant = new Uint8Array(data);
          void readGuestGrant(grant, link.guestSeed).then(
            ({ access: given }) => {
              link.grant = grant;
              if (Array.isArray(header.paths) && header.paths.every((p) => typeof p === 'string')) link.paths = header.paths as string[];
              link.access = given;
              access = given;
              link.expiresAt = typeof header.expiresAt === 'number' ? header.expiresAt : null;
              hello();
            },
            () => conn.destroy(),
          );
          return;
        }
        if (header.t === 'ready' && !ready) {
          const begin = () => {
            ready = true;
            if (header.access === 'view' || header.access === 'edit') access = header.access;
            resolve(session);
          };
          // A link with no meeting key is met under the sharing device's own, which proves it.
          if (opts.requireMember === false || !link.meet) return begin();
          const since: Uint8Array[] = (held = []);
          void isMember(conn.remotePublicKey, new Uint8Array(data)).then((ok) => {
            held = null;
            if (!ok) return conn.destroy();
            begin();
            for (const later of since) receive(later);
          });
          return;
        }
        // Nothing but a refusal comes before `ready`, and a device that hasn't proved itself isn't believed on files.
        if (!ready && header.t !== 'closed') return;
        if (header.t === 'closed') {
          told = (['offline', 'expired', 'revoked'] as const).find((r) => r === header.reason) ?? 'revoked';
          return;
        }
        if (header.t === 'online' && typeof header.n === 'number') {
          online = header.n;
          for (const listener of onlineListeners) listener(header.n);
          return;
        }
        if (header.t === 'changed' && typeof header.path === 'string') {
          for (const listener of changedListeners) listener(header.path);
          return;
        }
        if (header.t === 'moved' && typeof header.from === 'string' && typeof header.to === 'string') {
          for (const listener of movedListeners) listener(header.from, header.to);
          return;
        }
        if (header.t === 'res' && typeof header.n === 'number') {
          const waiting = session.pending.get(header.n);
          if (!waiting) return;
          session.pending.delete(header.n);
          if (typeof header.error === 'string') waiting.reject(new Error(header.error));
          else waiting.resolve({ result: header.result, data: new Uint8Array(data) });
        }
      };
      const message = channel.addMessage({ encoding: c.raw, onmessage: receive });
      conn.once('close', () => {
        for (const waiting of session.pending.values()) waiting.reject(new Error(WORDS[told ?? 'offline']));
        session.pending.clear();
        if (!ready) return reject(new ShareUnavailable(told ?? 'offline', WORDS[told ?? 'offline']));
        void dropped(told);
      });
      conn.on('error', () => {});
      // Met, but not made ready in time: whoever answered isn't serving this link (a device that never sends
      // its details, or a stranger at the meeting place). Let it go; the guest tries again as when offline.
      const notReady = setTimeout(() => {
        if (!ready) conn.destroy();
      }, timeoutMs);
      conn.once('close', () => clearTimeout(notReady));
      channel.open();
      // Hello is the grant used once: an invocation to list the share.
      function hello(): void {
        void guestRequest({ grant: link.grant!, guestSeed: link.guestSeed, share: link.id, op: 'list', path: '' }).then(
          (invocation) => message.send(frame({ t: 'hello', id: link.id }, invocation)),
          // A grant that isn't this link's own still says hello, with nothing, so
          // the sharing device answers it as it answers any grant it refuses.
          () => message.send(frame({ t: 'hello', id: link.id }, new Uint8Array(0))),
        );
      }
      // A short link holds no grant: ask the device it met for it first.
      if (link.grant === undefined) message.send(frame({ t: 'link?', id: link.id }));
      else hello();
    });
  }

  let current: Promise<Session> = open(opts.timeoutMs ?? 30_000);
  // A failure to open at all is the caller's: connect rejects with it.
  await current;

  function finish(reason: ClosedReason): void {
    if (closedWith) return;
    closedWith = reason;
    clearTimeout(expiryTimer);
    current = Promise.reject(new ShareUnavailable(reason, WORDS[reason]));
    current.catch(() => {});
    for (const listener of closedListeners) listener(reason);
  }

  // Waiting between tries to come back; `reconnectNow` cuts it short.
  let wake: (() => void) | null = null;
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        wake = null;
        resolve();
      }
      wake = done;
    });

  /**
   * The connection dropped. A page left in the background, a phone that
   * slept or a moment without signal all end a connection, and none of them
   * ends the share: it is tried again for as long as the page is open, sooner
   * at first, then every half a minute, until the sharer says the link is
   * over (turned off, expired, revoked) or it expires here. Requests made
   * meanwhile wait for it rather than fail. Once back, everything this page
   * read is told as changed, since anything could have changed while it was
   * away.
   */
  async function dropped(told: ClosedReason | null): Promise<void> {
    if (closedWith || leaving) return;
    if (told) return finish(told);
    let settle!: (session: Session) => void;
    const back = new Promise<Session>((resolve) => (settle = resolve));
    current = back;
    for (const listener of connectedListeners) listener(false);
    let delay = 1_000;
    for (;;) {
      if (closedWith || leaving) return;
      const until = ends();
      if (until !== null && now() >= until) return finish('expired');
      try {
        const session = await open(opts.reconnectMs ?? 20_000);
        if (closedWith || leaving) return void session.conn.destroy();
        current = Promise.resolve(session);
        settle(session);
        for (const listener of connectedListeners) listener(true);
        for (const path of [...seen.keys()]) for (const listener of changedListeners) listener(path);
        return;
      } catch (error) {
        const reason = error instanceof ShareUnavailable ? error.reason : 'offline';
        // Only the sharer's own word ends it; not being reachable just now does not.
        if (reason !== 'offline' && reason !== 'unreadable' && reason !== 'in-use') return finish(reason);
      }
      await pause(delay);
      delay = Math.min(delay * 2, 30_000);
    }
  }

  const untilExpiry = ends() === null ? null : ends()! - now();
  const expiryTimer = setTimeout(
    () => {
      finish('expired');
      void current.then((s) => s.conn.destroy(), () => {});
    },
    untilExpiry !== null && untilExpiry < 2 ** 31 ? untilExpiry : 2 ** 31 - 1,
  );
  if (untilExpiry === null || untilExpiry >= 2 ** 31) clearTimeout(expiryTimer);

  async function ask(op: string, args: Record<string, unknown>, data?: Uint8Array): Promise<{ result: unknown; data: Uint8Array }> {
    if (closedWith) throw new ShareUnavailable(closedWith, WORDS[closedWith]);
    const session = await current;
    const n = ++counter;
    // Each request is an invocation of its command for the path it names, signed by this guest's key.
    const named = String(op === 'rename' ? args.from : args.path);
    const invocation = await guestRequest({ grant: link.grant!, guestSeed: link.guestSeed, share: link.id, op, path: named });
    const inv = b4a.toString(invocation, 'base64');
    return new Promise((resolve, reject) => {
      session.pending.set(n, { resolve, reject });
      try {
        session.send({ t: 'req', n, op, ...args, inv }, data ?? null);
      } catch (error) {
        session.pending.delete(n);
        reject(error as Error);
      }
    });
  }

  async function readRange(path: string, start: number, bytes: number): Promise<Uint8Array | null> {
    const parts: Uint8Array[] = [];
    let at = start;
    let left = bytes;
    for (;;) {
      const { result, data } = await ask('read', { path, start: at, bytes: Math.min(left, CHUNK) });
      if (result === null) return null;
      parts.push(data);
      at += data.length;
      left -= data.length;
      const size = (result as { size: number }).size;
      if (left <= 0 || data.length === 0 || at >= size) break;
    }
    return parts.length === 1 ? parts[0]! : new Uint8Array(b4a.concat(parts));
  }

  async function readBytes(path: string): Promise<Uint8Array | null> {
    const first = await ask('read', { path, start: 0, bytes: CHUNK });
    if (first.result === null) {
      seen.delete(path);
      return null;
    }
    const size = (first.result as { size: number }).size;
    let whole: Uint8Array;
    if (first.data.length >= size) whole = first.data;
    else {
      const rest = await readRange(path, first.data.length, size - first.data.length);
      whole = new Uint8Array(b4a.concat([first.data, rest ?? new Uint8Array(0)]));
    }
    seen.set(path, whole);
    return whole;
  }

  /** Send `bytes` in pieces: what the edit was made to (`base`), or the edit itself. */
  async function sendPieces(path: string, bytes: Uint8Array, part: 'base' | 'edit'): Promise<void> {
    let offset = 0;
    do {
      const piece = bytes.subarray(offset, offset + CHUNK);
      const last = offset + piece.length >= bytes.length;
      // A base piece is never `last`, so a sharing device that doesn't know
      // bases holds it and starts over with the edit, never saving it.
      await ask('write', part === 'base' ? { path, offset, last: false, part } : { path, offset, last }, piece);
      offset += piece.length;
    } while (offset < bytes.length);
  }

  async function writeBytes(path: string, bytes: Uint8Array): Promise<void> {
    if (isStaging(path)) return void staging.set(path, bytes);
    const basedOn = seen.get(path);
    if (basedOn) await sendPieces(path, basedOn, 'base');
    await sendPieces(path, bytes, 'edit');
    seen.set(path, bytes);
  }

  // A staging file (`name.tmp`, as the .table library writes before renaming
  // it over `name`) stays here: what reaches the sharing device is the save
  // of the file it is renamed to, made to what this page saw of that file,
  // so the sharer keeps it as an edit like any other.
  const staging = new Map<string, Uint8Array>();

  const fs: SharedFs = {
    async readText(path) {
      const bytes = staging.get(path) ?? (await readBytes(path));
      return bytes === null ? null : new TextDecoder().decode(bytes);
    },
    writeText: (path, content) => writeBytes(path, new TextEncoder().encode(content)),
    async rename(from, to) {
      const staged = staging.get(from);
      if (staged) {
        await writeBytes(to, staged);
        staging.delete(from);
        return;
      }
      await ask('rename', { from, to });
      const was = seen.get(from);
      seen.delete(from);
      if (was) seen.set(to, was);
    },
    async mkdir(path) {
      await ask('mkdir', { path });
    },
    async list(path) {
      return (await ask('list', { path })).result as { name: string; directory: boolean }[] | null;
    },
    async remove(path) {
      if (staging.delete(path) || isStaging(path)) return;
      await ask('remove', { path });
      seen.delete(path);
    },
    readBytes: async (path) => staging.get(path) ?? readBytes(path),
    writeBytes,
    async size(path) {
      const staged = staging.get(path);
      if (staged) return staged.length;
      return (await ask('size', { path })).result as number | null;
    },
    readHead: (path, bytes) => readRange(path, 0, bytes),
    readRange,
    async stamp(path) {
      return (await ask('stamp', { path })).result as string | null;
    },
  };

  return {
    fs,
    root: '',
    get access() {
      return access;
    },
    reconnectNow() {
      wake?.();
    },
    onConnected(listener) {
      connectedListeners.add(listener);
      return () => connectedListeners.delete(listener);
    },
    onOnline(listener) {
      onlineListeners.add(listener);
      if (online !== null) listener(online);
      return () => onlineListeners.delete(listener);
    },
    onChanged(listener) {
      changedListeners.add(listener);
      return () => changedListeners.delete(listener);
    },
    onMoved(listener) {
      movedListeners.add(listener);
      return () => movedListeners.delete(listener);
    },
    onClosed(listener) {
      closedListeners.add(listener);
      return () => closedListeners.delete(listener);
    },
    close() {
      leaving = true;
      clearTimeout(expiryTimer);
      void current.then((s) => s.conn.destroy(), () => {});
    },
  };
}
