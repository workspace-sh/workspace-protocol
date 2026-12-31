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
//
// A share of a document covers everything the document needs to be seen
// (resources.ts): its pictures folder, which an edit link can add to, and
// every picture, piece of media and embedded table it names, read only. That
// is worked out from the document as it is when each request comes, so it
// holds for as long as the link does. A guest's edit cannot add a name for
// anything else, or the link would reach whatever its guest wrote down.
//
// Of a `.table`, whichever way the share covers it, a guest is given only what
// draws it (tables.ts). The rest reads as not there, and isn't the guest's to
// change; its edits are added to the table's history without its being given.

import b4a from 'b4a';
import Protomux from 'protomux';
import c from 'compact-encoding';
import { replayStore as newReplayStore, type Did, type IsRevoked, type ReplayStore } from '@workspace.sh/ucan-boundary';

import { didFromPublicKey } from '@workspace.sh/p2p-runtime/did';
import { checkGuestRequest } from './grant.ts';

import { ShareScope, SharePathError, cleanPath, isPrivateName } from './paths.ts';
import { historyFileFor, historyFiles, historyOf, historyWith, isGiven, isListed, isTableFolder, savingOf, savingWith } from './tables.ts';
import { MAX_DOCUMENT_BYTES, assetsFolderOf, isMarkdownFile, isTextBundle, referencedPaths } from './resources.ts';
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
  /** This device's chain as a member (member.ts), for a guest that checks who answered it. */
  proof?: Uint8Array;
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
  /**
   * The guest's grant, and when the share ends (ms since epoch, or null):
   * sent, with what the share covers and its access, to a guest whose link
   * carries none of them (workspace-protocol#197), once the connection proves
   * it is that guest's key.
   */
  grant?: Uint8Array;
  expiresAt?: number | null;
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
  /**
   * How many of the workspace's devices are online now, this one included:
   * told to the guest when it's ready and whenever it changes, so the person
   * knows their edits will land. Just a number, never who.
   */
  online?(): number;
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

/** Whether `path` is one of `roots`, or under one. */
const within = (path: string, roots: readonly string[]) => roots.some((p) => path === p || path.startsWith(`${p}/`));

/** A `.table`: one file, kept as a folder. */
const isTable = (path: string) => /\.table$/i.test(path);

/** What adding to a table's history waits for: two guests' edits read and written at once would lose one's. */
const historyTurns = new WeakMap<ShareFs, Promise<unknown>>();

/**
 * Whether a name a document gives covers `path`: that file, or what is in an
 * embedded `.table`. A name that is some other folder covers nothing in it,
 * or a picture pointing at a folder would share all of it.
 */
const shows = (path: string, names: readonly string[]) => names.some((p) => path === p || (isTable(p) && path.startsWith(`${p}/`)));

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

  // What each of the share's documents names, as of the version stamped.
  const named = new Map<string, { stamp: string; paths: string[] }>();
  // What the share's documents name, as last worked out.
  let needed: string[] = [];

  /** The pictures folder of each plain Markdown file the share was made with. */
  const assetsFolders = () => scope.paths.filter(isMarkdownFile).map(assetsFolderOf);

  /** Whether `path` is the text of a document the share was made with: the file, or a TextBundle's `text.*`. */
  const isDocumentText = (path: string) =>
    scope.paths.some((p) => (isMarkdownFile(p) && path === p) || (isTextBundle(p) && path.startsWith(`${p}/`) && /^text\.[^/]+$/i.test(path.slice(p.length + 1))));

  /** The text a document the share was made with is kept in, or null for a folder or another kind of file. */
  async function textOf(p: string): Promise<string | null> {
    if (isMarkdownFile(p)) return p;
    if (!isTextBundle(p)) return null;
    for (const name of ['text.md', 'text.markdown']) if ((await opts.fs.size(`${p}/${name}`)) !== null) return `${p}/${name}`;
    const text = (await opts.fs.list(p))?.find((e) => !e.directory && /^text\./i.test(e.name));
    return text ? `${p}/${text.name}` : null;
  }

  /** What the document text at `path` names now, read again only when it has changed. */
  async function namedBy(path: string): Promise<string[]> {
    const stamp = await opts.fs.stamp(path);
    if (stamp === null) return [];
    const kept = named.get(path);
    if (kept && kept.stamp === stamp) return kept.paths;
    const size = await opts.fs.size(path);
    const bytes = size === null || size > MAX_DOCUMENT_BYTES ? null : await opts.fs.readRange(path, 0, size);
    const paths = bytes ? referencedPaths(path, b4a.toString(bytes, 'utf8')) : [];
    named.set(path, { stamp, paths });
    return paths;
  }

  /** What the share's documents name now: the pictures, media and tables they show. */
  async function resources(): Promise<string[]> {
    const found = new Set<string>();
    for (const p of scope.paths) {
      const text = await textOf(p).catch(() => null);
      if (text === null) continue;
      for (const path of await namedBy(text).catch(() => [])) found.add(path);
    }
    needed = [...found];
    return needed;
  }

  let toldOnline = -1;
  let onlineTimer: ReturnType<typeof setInterval> | null = null;

  function done(): void {
    if (finished) return;
    finished = true;
    if (helloTimer) clearTimeout(helloTimer);
    if (expiryTimer) clearTimeout(expiryTimer);
    if (onlineTimer) clearInterval(onlineTimer);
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
    send({ t: 'ready', access, expiresAt, paths: scope.paths }, opts.proof);
    const tellOnline = () => {
      if (finished || !opts.online) return;
      const n = opts.online();
      if (n === toldOnline) return;
      toldOnline = n;
      send({ t: 'online', n });
    };
    tellOnline();
    if (opts.online) onlineTimer = setInterval(tellOnline, 5_000);
    void resources().catch(() => undefined);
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
      // A link holding no grant asks for it first: given only to the guest's own key, which the connection proved.
      if (header.t === 'link?') {
        if (opts.grant !== undefined && didFromPublicKey(conn.remotePublicKey) === opts.guest) {
          return send({ t: 'link', id: opts.id, paths: scope.paths, access: opts.access, expiresAt: opts.expiresAt ?? null }, opts.grant);
        }
        // Without the grant to give, or to another key: not this device's to answer. Not "turned off", which
        // would end the link for its guest; dropped, so the guest tries again and may reach a member that has it.
        return done();
      }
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
  /** A path the guest may read: what the share was made with, or anything its documents need. */
  const shared = async (value: unknown): Promise<string> => {
    const path = pathArg(value);
    if (scope.covers(path) || within(path, assetsFolders()) || shows(path, await resources())) return path;
    throw new Refusal(`not part of this share: ${path}`);
  };
  /** What this link lets its guest do at `path`: a table a document only embeds isn't its guest's to change. */
  const reach = (path: string): Access => (access === 'edit' && (scope.covers(path) || within(path, assetsFolders())) ? 'edit' : 'view');
  /** A file the guest may read, or null for one kept back: it reads as not there. */
  const givenFile = async (value: unknown): Promise<string | null> => {
    const path = await shared(value);
    return isGiven(path, 'file', reach(path)) ? path : null;
  };
  /** A path an edit link may change: what the share was made with, and its documents' pictures folders. */
  const writable = (value: unknown): string => {
    if (access !== 'edit') throw new Refusal('this link can only view');
    const path = pathArg(value);
    if (!scope.covers(path) && !within(path, assetsFolders())) throw new Refusal(`not part of this share: ${path}`);
    return path;
  };
  /** The same, for a file (or a folder) that is given: what is kept back isn't a guest's to change. */
  const writableOf = (value: unknown, kind: 'file' | 'folder'): string => {
    const path = writable(value);
    if (!isGiven(path, kind)) throw new Refusal(`not part of this share: ${path}`);
    return path;
  };
  const wholeFile = async (path: string): Promise<Uint8Array | null> => {
    const size = await opts.fs.size(path);
    return size === null ? null : opts.fs.readRange(path, 0, size);
  };
  const tableText = async (path: string): Promise<string | null> => {
    const bytes = await wholeFile(path);
    return bytes === null ? null : b4a.toString(bytes, 'utf8');
  };
  /** Add a guest's edits to the history of the table they were made to: in its last file, whichever the guest named, as it is given none. */
  function addHistory(table: string, bytes: Uint8Array): Promise<void> {
    const add = async () => {
      const names = historyFiles(((await opts.fs.list(`${table}/history`)) ?? []).filter((e) => !e.directory).map((e) => e.name));
      const last = names.at(-1);
      const name = historyFileFor(names, last === undefined ? 0 : ((await opts.fs.size(`${table}/history/${last}`)) ?? 0));
      const path = `${table}/history/${name}`;
      const kept = await wholeFile(path);
      let next: string | null;
      try {
        next = historyWith(kept ? b4a.toString(kept, 'utf8') : '', b4a.toString(bytes, 'utf8'), {
          erased: await tableText(`${table}/erased.ndjson`),
          schema: await tableText(`${table}/schema.json`),
        });
      } catch (error) {
        throw new Refusal((error as Error).message);
      }
      if (next === null) return;
      const whole = b4a.from(next, 'utf8') as Uint8Array;
      if (names.length === 0) await opts.fs.mkdir(`${table}/history`);
      if (opts.save) await opts.save(path, whole, kept);
      else await opts.fs.writeBytes(path, whole);
    };
    const done = (historyTurns.get(opts.fs) ?? Promise.resolve()).then(add, add);
    historyTurns.set(opts.fs, done);
    return done;
  }
  /** What this guest says it is saving to each table, by the table's folder: all it is given back of `saving.ndjson`. */
  const saying = new Map<string, string>();
  /**
   * A guest saying what it is about to save, or (`null`) that it has: beside the table, as anyone who writes to it
   * says, so that a save it is gone in the middle of is ended by whoever opens the table next.
   */
  function say(table: string, bytes: Uint8Array | null): Promise<void> {
    const write = async () => {
      const path = `${table}/saving.ndjson`;
      const kept = (await tableText(path)) ?? '';
      let next: { whole: string; mine: string };
      try {
        next = savingWith(kept, saying.get(table) ?? '', bytes === null ? '' : b4a.toString(bytes, 'utf8'), {
          erased: await tableText(`${table}/erased.ndjson`),
          schema: await tableText(`${table}/schema.json`),
        });
      } catch (error) {
        throw new Refusal((error as Error).message);
      }
      if (next.whole === '') {
        if (kept !== '') await opts.fs.remove(path);
      } else if (next.whole !== kept) await opts.fs.writeBytes(path, b4a.from(next.whole, 'utf8') as Uint8Array);
      if (next.mine === '') saying.delete(table);
      else saying.set(table, next.mine);
    };
    const done = (historyTurns.get(opts.fs) ?? Promise.resolve()).then(write, write);
    historyTurns.set(opts.fs, done);
    return done;
  }
  /** Whether `path` is what the share was made with, or a pictures folder it covers: neither is moved or removed by a guest. */
  const kept = (path: string) => scope.isShared(path) || assetsFolders().includes(path);

  /** Refuse a guest's new text for a document when it names something the share does not cover and the document did not name before. */
  async function checkNames(path: string, bytes: Uint8Array): Promise<void> {
    if (!isDocumentText(path) || bytes.length > MAX_DOCUMENT_BYTES) return;
    const before = new Set(await resources());
    const covered = (p: string) => scope.covers(p) || within(p, assetsFolders()) || before.has(p);
    const added = referencedPaths(path, b4a.toString(bytes, 'utf8')).filter((p) => !covered(p));
    if (added.length > 0) throw new Refusal(`a link cannot add what this share does not cover: ${added[0]}`);
  }

  async function answer(req: Header, data: Uint8Array): Promise<{ result?: unknown; data?: Uint8Array | null }> {
    switch (req.op) {
      case 'list': {
        const path = pathArg(req.path);
        const names = scope.covers(path) ? [] : await resources();
        if (scope.covers(path) || within(path, assetsFolders()) || within(path, names.filter(isTable))) {
          const entries = isGiven(path, 'folder') ? await opts.fs.list(path) : null;
          const at = path === '' ? '' : `${path}/`;
          return { result: entries === null ? null : entries.filter((e) => !isPrivateName(e.name) && isListed(at + e.name, e.directory, reach(at + e.name))) };
        }
        const leads = new ShareScope([...scope.paths, ...assetsFolders(), ...names]).leadsTo(path);
        if (leads.length === 0) throw new Refusal(`not part of this share: ${path}`);
        const entries: { name: string; directory: boolean }[] = [];
        for (const { name, beyond } of leads) {
          const full = path === '' ? name : `${path}/${name}`;
          if (beyond) entries.push({ name, directory: true });
          else if (!isListed(full, false, reach(full)) && !isListed(full, true)) continue;
          else if ((await opts.fs.size(full)) !== null) entries.push({ name, directory: false });
          else if ((await opts.fs.list(full)) !== null) entries.push({ name, directory: true });
        }
        return { result: entries };
      }
      case 'size': {
        const path = await givenFile(req.path);
        return { result: path === null ? null : await opts.fs.size(path) };
      }
      case 'stamp': {
        const path = await givenFile(req.path);
        return { result: path === null ? null : await opts.fs.stamp(path) };
      }
      case 'read': {
        const path = await givenFile(req.path);
        if (path === null) {
          const said = saying.get(savingOf(pathArg(req.path)) ?? '');
          if (said === undefined) return { result: null };
          const own = b4a.from(said, 'utf8') as Uint8Array;
          const from = Math.max(0, Number(req.start) || 0);
          return { result: { size: own.length }, data: own.subarray(from, from + CHUNK) };
        }
        const start = Number(req.start);
        const want = Math.min(Number(req.bytes), CHUNK);
        if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(want) || want < 0) throw new Refusal('a bad range');
        const size = await opts.fs.size(path);
        if (size === null) return { result: null };
        const bytes = (await opts.fs.readRange(path, start, want)) ?? new Uint8Array(0);
        return { result: { size }, data: bytes };
      }
      case 'write': {
        const history = historyOf(writable(req.path), 'file');
        const saving = savingOf(writable(req.path));
        const path = history !== null || saving !== null ? writable(req.path) : writableOf(req.path, 'file');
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
        if (history !== null) {
          await addHistory(history, bytes);
          return {};
        }
        if (saving !== null) {
          await say(saving, bytes);
          return {};
        }
        await checkNames(path, bytes);
        if (opts.save) await opts.save(path, bytes, basedOn ? (b4a.concat(basedOn) as Uint8Array) : null);
        else await opts.fs.writeBytes(path, bytes);
        opts.written?.(path);
        return {};
      }
      case 'mkdir':
        // A table's history folder is made with the first edit there is to put in it.
        if (historyOf(writable(req.path), 'folder') !== null) return {};
        await opts.fs.mkdir(writableOf(req.path, 'folder'));
        return {};
      case 'rename': {
        const from = writable(req.from);
        const to = writable(req.to);
        if (kept(from)) throw new Refusal('what was shared cannot be moved');
        const folder = (await opts.fs.list(from)) !== null;
        if (isTableFolder(from, folder) || isTableFolder(to, folder)) throw new Refusal('a table cannot be moved through a link');
        writableOf(req.from, folder ? 'folder' : 'file');
        writableOf(req.to, folder ? 'folder' : 'file');
        if (kept(to) || isDocumentText(to)) throw new Refusal('what was shared cannot be replaced');
        await opts.fs.rename(from, to);
        return {};
      }
      case 'remove': {
        const path = writable(req.path);
        const saving = savingOf(path);
        if (saving !== null) {
          await say(saving, null);
          return {};
        }
        if (kept(path)) throw new Refusal('what was shared cannot be removed');
        // A table, or one of its tables, can be deleted whole; a file kept back can't.
        if (!isGiven(path, 'folder') && !isGiven(path, 'file')) throw new Refusal(`not part of this share: ${path}`);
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
      // A file kept back isn't the guest's to hear of. A table by its own path is: it changed.
      if (!isGiven(clean, 'file', reach(clean)) && !isGiven(clean, 'folder')) return;
      if (isDocumentText(clean)) void resources().catch(() => undefined);
      if (scope.covers(clean) || within(clean, assetsFolders()) || shows(clean, needed)) send({ t: 'changed', path: clean });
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
