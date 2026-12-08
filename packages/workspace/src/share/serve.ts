// The sharing device's side of one guest connection: checks the guest's
// grant, then answers file requests for what the share covers and nothing
// else, and tells the guest when a shared file changes.
//
// The connection is a share connection only. It is not handed to the
// workspace's gate or to replication, so a guest key never reaches the
// workspace's logs or keys: the only channel the sharing device opens on it is
// the share protocol, and a guest that opens any other gets no answer.
//
// Every request is checked again here, whatever the link says: the share is
// still on, the grant has not expired, the path is one the share covers, and
// a write comes from an edit grant.

import b4a from 'b4a';
import Protomux from 'protomux';
import c from 'compact-encoding';
import { replayStore as newReplayStore, type Did, type IsRevoked, type ReplayStore } from '@workspace.sh/ucan-boundary';

import { checkGuestRequest } from './grant.ts';

import { ShareScope, SharePathError, cleanPath, isPrivateName } from './paths.ts';
import { CHUNK, MAX_WRITE_BYTES, SHARE_PROTOCOL, frame, unframe, type Access, type ClosedReason, type Header } from './wire.ts';

/** What the sharing device's files must offer a share. Paths are relative to the shared folder. */
export interface ShareFs {
  list(path: string): Promise<{ name: string; directory: boolean }[] | null>;
  /** A file's size, or null when there is no such file (a folder is not one). */
  size(path: string): Promise<number | null>;
  stamp(path: string): Promise<string | null>;
  readRange(path: string, start: number, bytes: number): Promise<Uint8Array | null>;
  writeBytes(path: string, bytes: Uint8Array): Promise<void>;
  mkdir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
}

export interface ServeShareOptions {
  /** The guest's connection: a Noise stream to exactly the guest's key. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  connection: any;
  fs: ShareFs;
  /** The share's id; the grant must name it. */
  id: string;
  /** What the share covers. */
  paths: readonly string[];
  /** The most the share allows, whatever the grant says. */
  access: Access;
  /** The workspace's root DID: every request's chain must start there. */
  rootDid: Did;
  /** Invocations already accepted, kept until they expire. One per connection when not given. */
  replayStore?: ReplayStore;
  /** Whether a delegation in a request's chain was revoked (`/ucan/revoke`). */
  isRevoked?: IsRevoked;
  /** The guest's DID: the grant must be for it. */
  guest: Did;
  /** Whether the share is still on; asked on every request. */
  isOn(): boolean;
  /**
   * How a guest's write is saved: as an edit on this device, the way any
   * edit in its workspace is, with `basedOn`, what the guest's edit was made
   * to (null when it read nothing first). A version saved since is then kept
   * as it is between a member's devices. Without it, the file is written as
   * it is.
   */
  save?(path: string, bytes: Uint8Array, basedOn: Uint8Array | null): Promise<void>;
  /** A guest's write was saved: tell every guest of the change. */
  written?(path: string): void;
  /** How long the guest has to present its grant. */
  helloTimeoutMs?: number;
  now?: () => number;
}

export interface ServedShare {
  /** A file changed: tell the guest, when the share covers it. */
  changed(path: string): void;
  /**
   * What is at `from` moved to `to` on this device (renamed, moved, or made
   * a TextBundle): a share covering it covers it where it is now, and its
   * guest is told, to follow it.
   */
  moved(from: string, to: string): void;
  /** End the connection, telling the guest why. */
  end(reason: ClosedReason): void;
  /** Resolves when the connection has ended, with the reason the guest was given, if any. */
  readonly ended: Promise<ClosedReason | null>;
}

class Refusal extends Error {}

export function serveShare(opts: ServeShareOptions): ServedShare {
  const now = opts.now ?? Date.now;
  let scope = new ShareScope(opts.paths);
  const conn = opts.connection;
  const mux = Protomux.from(conn);
  let access: Access | null = null;
  let expiresAt: number | null = null;
  let finished = false;
  let endedWith: ClosedReason | null = null;
  let resolveEnded!: (reason: ClosedReason | null) => void;
  const ended = new Promise<ClosedReason | null>((resolve) => (resolveEnded = resolve));
  const staged = new Map<string, Uint8Array[]>();
  // What each write in progress was made to, sent ahead of it.
  const stagedBase = new Map<string, Uint8Array[]>();
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
  let helloTimer: ReturnType<typeof setTimeout> | null = null;

  const channel = mux.createChannel({ protocol: SHARE_PROTOCOL, onclose: () => done() });
  if (channel === null) {
    conn.destroy();
    return { changed() {}, moved() {}, end() {}, ended: Promise.resolve(null) };
  }
  const message = channel.addMessage({ encoding: c.raw, onmessage: (bytes: Uint8Array) => void receive(bytes) });
  const send = (header: Header, data?: Uint8Array | null) => {
    if (!finished) message.send(frame(header, data));
  };

  function done(): void {
    if (finished) return;
    finished = true;
    if (helloTimer) clearTimeout(helloTimer);
    if (expiryTimer) clearTimeout(expiryTimer);
    staged.clear();
    stagedBase.clear();
    try {
      conn.destroy();
    } catch {
      /* already gone */
    }
    resolveEnded(endedWith);
  }

  function end(reason: ClosedReason): void {
    if (finished) return;
    endedWith = reason;
    send({ t: 'closed', reason });
    // Let the frame leave before the connection goes.
    try {
      conn.end();
    } catch {
      /* already ending */
    }
    setTimeout(done, 200);
  }

  conn.on('close', done);
  conn.on('error', () => done());
  helloTimer = setTimeout(() => end('revoked'), opts.helloTimeoutMs ?? 15_000);
  channel.open();

  /** The reason the share can no longer be used, or null while it can. */
  function stopped(): ClosedReason | null {
    if (!opts.isOn()) return 'revoked';
    if (expiresAt !== null && now() >= expiresAt) return 'expired';
    return null;
  }

  const seen = opts.replayStore ?? newReplayStore();
  /** Check a request's invocation: `op` on `path`, under this share, by this guest. */
  const authorised = (invocation: Uint8Array, op: string, path: string) =>
    checkGuestRequest(invocation, {
      rootDid: opts.rootDid,
      guest: opts.guest,
      share: opts.id,
      op,
      path,
      replayStore: seen,
      ...(opts.isRevoked ? { isRevoked: opts.isRevoked } : {}),
      now: now(),
    });

  /** The guest says hello with an invocation to list the share: its grant, used once, proves the link. */
  async function hello(header: Header, invocation: Uint8Array): Promise<void> {
    if (helloTimer) clearTimeout(helloTimer);
    if (header.id !== opts.id) return end('revoked');
    const checked = await authorised(invocation, 'list', '');
    if (!checked.ok) return end(checked.expired ? 'expired' : 'revoked');
    // What a guest may do is each request's to prove; what it is told is the share's own record.
    access = opts.access;
    expiresAt = checked.expiresAt;
    const why = stopped();
    if (why) return end(why);
    if (expiresAt !== null) {
      const delay = expiresAt - now();
      if (delay < 2 ** 31) expiryTimer = setTimeout(() => end('expired'), delay);
    }
    send({ t: 'ready', access, expiresAt, paths: scope.paths });
  }

  async function receive(bytes: Uint8Array): Promise<void> {
    if (finished) return;
    let header: Header;
    let data: Uint8Array;
    try {
      ({ header, data } = unframe(bytes));
    } catch {
      return end('revoked');
    }
    if (access === null) {
      if (header.t === 'hello') return hello(header, data);
      return end('revoked');
    }
    if (header.t !== 'req' || typeof header.n !== 'number') return;
    const why = stopped();
    if (why) return end(why);
    // Every request is an invocation of its command, for this share and its path (row 14 of #141).
    const named = String(header.op === 'rename' ? header.from : header.path);
    const invocation = typeof header.inv === 'string' ? b4a.from(header.inv, 'base64') : null;
    const allowed = invocation === null ? null : await authorised(invocation, String(header.op), named);
    if (allowed === null || !allowed.ok) {
      if (allowed !== null && allowed.expired) return end('expired');
      send({ t: 'res', n: header.n, error: 'this link does not allow that' });
      return;
    }
    try {
      const { result, data: out } = await answer(header, data);
      send({ t: 'res', n: header.n, result: result ?? null }, out ?? null);
    } catch (error) {
      const text = error instanceof Refusal || error instanceof SharePathError ? error.message : 'the file could not be read or written';
      send({ t: 'res', n: header.n, error: text });
    }
  }

  const pathArg = (value: unknown): string => cleanPath(value as string);
  const shared = (value: unknown): string => {
    const path = pathArg(value);
    if (!scope.covers(path)) throw new Refusal(`not part of this share: ${path}`);
    return path;
  };
  const writable = (value: unknown): string => {
    if (access !== 'edit') throw new Refusal('this link can only view');
    return shared(value);
  };

  async function answer(req: Header, data: Uint8Array): Promise<{ result?: unknown; data?: Uint8Array | null }> {
    switch (req.op) {
      case 'list': {
        const path = pathArg(req.path);
        if (scope.covers(path)) {
          const entries = await opts.fs.list(path);
          return { result: entries === null ? null : entries.filter((e) => !isPrivateName(e.name)) };
        }
        const leads = scope.leadsTo(path);
        if (leads.length === 0) throw new Refusal(`not part of this share: ${path}`);
        const entries: { name: string; directory: boolean }[] = [];
        for (const { name, beyond } of leads) {
          const full = path === '' ? name : `${path}/${name}`;
          if (beyond) entries.push({ name, directory: true });
          else if ((await opts.fs.size(full)) !== null) entries.push({ name, directory: false });
          else if ((await opts.fs.list(full)) !== null) entries.push({ name, directory: true });
        }
        return { result: entries };
      }
      case 'size':
        return { result: await opts.fs.size(shared(req.path)) };
      case 'stamp':
        return { result: await opts.fs.stamp(shared(req.path)) };
      case 'read': {
        const path = shared(req.path);
        const start = Number(req.start);
        const want = Math.min(Number(req.bytes), CHUNK);
        if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(want) || want < 0) throw new Refusal('a bad range');
        const size = await opts.fs.size(path);
        if (size === null) return { result: null };
        const bytes = (await opts.fs.readRange(path, start, want)) ?? new Uint8Array(0);
        return { result: { size }, data: bytes };
      }
      case 'write': {
        const path = writable(req.path);
        // `base`: a piece of what the edit was made to, sent before the edit's own pieces.
        const base = req.part === 'base';
        const pieces = base ? stagedBase : staged;
        const offset = Number(req.offset);
        const parts = offset === 0 ? [] : pieces.get(path);
        const held = parts ? parts.reduce((n, p) => n + p.length, 0) : -1;
        if (!parts || held !== offset) throw new Refusal('a write arrived out of order');
        if (held + data.length > MAX_WRITE_BYTES) {
          pieces.delete(path);
          throw new Refusal('the file is too large to write through a share');
        }
        parts.push(b4a.from(data));
        if (base || req.last !== true) {
          pieces.set(path, parts);
          return {};
        }
        staged.delete(path);
        const basedOn = stagedBase.get(path);
        stagedBase.delete(path);
        const bytes = b4a.concat(parts) as Uint8Array;
        if (opts.save) await opts.save(path, bytes, basedOn ? (b4a.concat(basedOn) as Uint8Array) : null);
        else await opts.fs.writeBytes(path, bytes);
        opts.written?.(path);
        return {};
      }
      case 'mkdir':
        await opts.fs.mkdir(writable(req.path));
        return {};
      case 'rename': {
        const from = writable(req.from);
        const to = writable(req.to);
        if (scope.isShared(from)) throw new Refusal('what was shared cannot be moved');
        await opts.fs.rename(from, to);
        return {};
      }
      case 'remove': {
        const path = writable(req.path);
        if (scope.isShared(path)) throw new Refusal('what was shared cannot be removed');
        await opts.fs.remove(path);
        return {};
      }
      default:
        throw new Refusal(`unknown request: ${String(req.op)}`);
    }
  }

  return {
    changed(path: string) {
      if (access === null || finished) return;
      let clean: string;
      try {
        clean = cleanPath(path);
      } catch {
        return;
      }
      if (scope.covers(clean)) send({ t: 'changed', path: clean });
    },
    moved(from: string, to: string) {
      if (finished) return;
      let next: ShareScope | null;
      try {
        next = scope.moved(from, to);
      } catch {
        return;
      }
      if (next === null) return;
      scope = next;
      if (access !== null) send({ t: 'moved', from: cleanPath(from), to: cleanPath(to) });
    },
    end,
    ended,
  };
}
