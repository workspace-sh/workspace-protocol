// Small files kept whole: a workspace's manifest, attestation and envelopes, a
// device's records and its seeds. Each is read whole and means nothing cut
// short, and some can't be made again.
//
// So none is written where it is. It's written beside its place, flushed to
// the disk, and renamed over it: a reader finds the old one or the new one,
// and so does the next launch, wherever an app that was writing it ended.
//
// Not everywhere a file is kept allows that (a server's folder, a file let in
// by itself). There it's written where it is, with the old one kept until it's
// done (`keepOldIn`). Only what would cut it short there too refuses it: no
// room, or a failing disk.
//
// A person's own files are written by it as well, and one can have more to it
// than its content: other names, a link that leads to it, another owner,
// nobody allowed to write it. None of that is lost to a save (`theOneThere`).
//
// The builtins are imported unprefixed so this package's `imports` map can
// send them to Bare's.

import { closeSync, fchmodSync, fsyncSync, ftruncateSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from 'fs';
import { link, mkdir, open, readdir, rename, stat, unlink } from 'fs/promises';
import b4a from 'b4a';

export interface WholeOptions {
  /** Its permissions, where not those of the one it takes the place of: 0o600 for a secret, so it's never readable by others, not even while it's written. */
  mode?: number;
  /** Throw (EEXIST) rather than replace one that's there: a seed is made once. Needs a disk with hard links, which phones don't give an app. */
  fresh?: boolean;
  /** Make its folder where there is none. */
  folder?: boolean;
}

/**
 * What a file still being written is named, beside its place. Left behind only
 * by an app that ended there; nothing takes one for a file of its own, and none
 * is synced (packages/workspace/src/paths.ts).
 */
export const UNFINISHED_PREFIX = '.tmp-';

const beside = (path: string): string => {
  const at = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1;
  return `${path.slice(0, at)}${UNFINISHED_PREFIX}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
};
const bytesOf = (data: string | Uint8Array): Uint8Array => (typeof data === 'string' ? b4a.from(data, 'utf8') : data);

const turns = new Map<string, Promise<unknown>>();

/** Do `step` once every one before it for `path` has ended: a file read, changed and written again loses nothing to another doing the same. */
export function inTurnFor<T>(path: string, step: () => Promise<T>): Promise<T> {
  const done = (turns.get(path) ?? Promise.resolve()).then(step, step);
  const ended = done.then(
    () => undefined,
    () => undefined,
  );
  turns.set(path, ended);
  void ended.then(() => {
    if (turns.get(path) === ended) turns.delete(path);
  });
  return done;
}

/** How often a folder that keeps changing is listed. */
const LISTINGS = 5;

/**
 * Every name in the folder `dir`. One listing can leave out a file that is
 * there, where another takes its place as the folder is being listed: seen on
 * btrfs. So one counts only where the folder didn't change meanwhile, and of a
 * folder that goes on changing it's what any of a few listings had, and is
 * still there. Throws as `readdir` does.
 */
export async function namesIn(dir: string, host: { list(dir: string): Promise<string[]>; changedAt(path: string): Promise<number> } = { list: async (at) => (await readdir(at)) as string[], changedAt: async (at) => (await stat(at)).mtimeMs }): Promise<string[]> {
  const all = new Set<string>();
  let last: string[] = [];
  for (let n = 0; n < LISTINGS; n++) {
    const before = await host.changedAt(dir).catch(() => null);
    last = await host.list(dir);
    if (before !== null && (await host.changedAt(dir).catch(() => null)) === before) return last;
    for (const name of last) all.add(name);
  }
  const sure = new Set(last);
  const names: string[] = [];
  for (const name of all) if (sure.has(name) || (await host.changedAt(`${dir}/${name}`).then(() => true, () => false))) names.push(name);
  return names;
}

const writes = new Map<string, Promise<unknown>>();

/** Write `data` as the whole of the file at `path`. Writes of one file land in the order they were asked for. */
export function writeWhole(path: string, data: string | Uint8Array, options: WholeOptions = {}): Promise<void> {
  const bytes = bytesOf(data);
  const done = (writes.get(path) ?? Promise.resolve()).then(() => replace(path, bytes, options));
  const ended = done.catch(() => undefined);
  writes.set(path, ended);
  void ended.then(() => {
    if (writes.get(path) === ended) writes.delete(path);
  });
  return done;
}

/**
 * The file a write to `path` is for. `path` can be a link, which stays one:
 * what it leads to is written. `stays`: another can't take its place, as that
 * would part it from its other names, give it another owner, or write what
 * nobody may.
 */
function theOneThere(path: string): { at: string; mode: number | null; stays: boolean } {
  let at: string;
  try {
    at = realpathSync(path) as string;
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw error;
    return { at: path, mode: null, stays: isLink(path) };
  }
  const now = statSync(at);
  const me = (globalThis as { process?: { getuid?: () => number } }).process?.getuid?.();
  const stays = !now.isFile() || now.nlink > 1 || (me !== undefined && now.uid !== me) || (now.mode & 0o200) === 0;
  return { at, mode: now.mode & 0o777, stays };
}
/** One of an app's own, which says who may read it, is replaced whatever is there. */
const placeFor = (path: string, { mode, fresh }: WholeOptions): ReturnType<typeof theOneThere> => (fresh || mode !== undefined ? { at: path, mode: null, stays: false } : theOneThere(path));

async function replace(named: string, bytes: Uint8Array, options: WholeOptions): Promise<void> {
  const { mode, fresh = false, folder = false } = options;
  if (folder) await mkdir(named.slice(0, named.lastIndexOf('/')), { recursive: true });
  const { at: path, mode: now, stays } = placeFor(named, options);
  if (stays) return writeWhereItIs(path, bytes, undefined, named);
  const temporary = beside(path);
  try {
    const file = await open(temporary, 'wx', mode ?? 0o666);
    try {
      // A stick or a server that keeps no such thing has none to pass on.
      if (now !== null) await file.chmod(now).catch(() => {});
      for (let at = 0; at < bytes.byteLength; ) at += (await file.write(bytes, at, bytes.byteLength - at, at)).bytesWritten;
      await file.sync().catch(unlessNoFlush);
    } finally {
      await file.close();
    }
    if (!fresh) await rename(temporary, path);
    else await link(temporary, path).catch(() => claim(temporary, path, mode));
  } catch (error) {
    if (fresh || wouldCutShort(error)) throw error;
    writeWhereItIs(path, bytes, mode, named);
  } finally {
    await unlink(temporary).catch(() => {});
  }
  letGo(path);
}

/** The same, before it returns: for what is kept where nothing can wait. */
export function writeWholeSync(named: string, data: string | Uint8Array, options: Omit<WholeOptions, 'folder'> = {}): void {
  const { mode, fresh = false } = options;
  const bytes = bytesOf(data);
  const { at: path, mode: now, stays } = placeFor(named, options);
  if (stays) return writeWhereItIs(path, bytes, undefined, named);
  const temporary = beside(path);
  try {
    const file = openSync(temporary, 'wx', mode ?? 0o666);
    try {
      if (now !== null) quietly(() => fchmodSync(file, now));
      for (let at = 0; at < bytes.byteLength; ) at += writeSync(file, bytes, at, bytes.byteLength - at, at);
      flush(file);
    } finally {
      closeSync(file);
    }
    if (!fresh) renameSync(temporary, path);
    else
      try {
        linkSync(temporary, path);
      } catch {
        claim(temporary, path, mode);
      }
  } catch (error) {
    if (fresh || wouldCutShort(error)) throw error;
    writeWhereItIs(path, bytes, mode, named);
  } finally {
    quietly(() => unlinkSync(temporary));
  }
  letGo(path);
}

/** Its name taken first, by whoever makes it, then the finished one put there: `link`, for a disk that has none. Throws EEXIST where there's one already. */
function claim(finished: string, path: string, mode?: number): void {
  closeSync(openSync(path, 'wx', mode ?? 0o666));
  try {
    renameSync(finished, path);
  } catch (error) {
    quietly(() => unlinkSync(path));
    throw error;
  }
}

const quietly = (step: () => void): void => {
  try {
    step();
  } catch {
    // Not there, or not something this disk does.
  }
};
const isLink = (path: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};
const codeOf = (error: unknown): string => String((error as { code?: unknown } | null)?.code);

/** Whether what went wrong would cut short a file written where it is, too. */
export const wouldCutShort = (error: unknown): boolean => ['ENOSPC', 'EDQUOT', 'EFBIG', 'EIO'].includes(codeOf(error));

/** A disk that can't be asked to flush a file is one with nothing to wait for. Anything else is a write that may not be there. */
export function unlessNoFlush(error: unknown): void {
  if (!['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'ENOTTY'].includes(codeOf(error))) throw error;
}
function flush(file: number): void {
  try {
    fsyncSync(file);
  } catch (error) {
    unlessNoFlush(error);
  }
}

/**
 * Write `data` over the file at `path` without another taking its place: for
 * one that can't be replaced, or shouldn't be (its other names would keep the
 * old one). Its old content is put back if that fails, and at the next start if
 * the app ends part way (`keepOldIn`). It blocks, and is rarely needed.
 * `asked`: the name it was written by, where that's a link to it.
 */
export function writeWhereItIs(path: string, data: string | Uint8Array, mode?: number, asked = path): void {
  const now = bytesOf(data);
  let file: number;
  try {
    file = openSync(path, 'r+');
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw error;
    // None there: made, and not left part written. A link to none stays, and what it names is made.
    const link = isLink(path);
    file = openSync(path, link ? 'w' : 'wx', mode ?? 0o666);
    try {
      fill(file, now, new Uint8Array(0));
    } catch (failed) {
      quietly(() => unlinkSync(link ? (realpathSync(path) as string) : path));
      throw failed;
    }
    return;
  }
  let was: Uint8Array;
  let kept: boolean;
  try {
    // Cut short before, and not put back yet: what it was then is what's worth keeping.
    putBack(nameFor(path));
    was = new Uint8Array(readFileSync(path));
    kept = keep(path, asked, was, now);
  } catch (error) {
    closeSync(file);
    throw error;
  }
  try {
    fill(file, now, was);
  } catch (error) {
    if (!restore(path, was) && kept) throw error;
    letGo(path);
    throw error;
  }
  letGo(path);
}

/** All of `now`, on the disk, in a file that holds `was`: where it's longer, the end first, so that with no room for it nothing has been written over. Closes `file`. */
function fill(file: number, now: Uint8Array, was: Uint8Array): void {
  let open = true;
  const put = (from: number, to: number): void => {
    for (let at = from; at < to; ) at += writeSync(file, now, at, to - at, at);
  };
  try {
    const shared = Math.min(now.byteLength, was.byteLength);
    if (now.byteLength > shared) {
      put(shared, now.byteLength);
      if (shared > 0) flush(file);
    }
    put(0, shared);
    ftruncateSync(file, now.byteLength);
    flush(file);
    open = false;
    // A server says only now that it had no room.
    closeSync(file);
  } finally {
    if (open) quietly(() => closeSync(file));
  }
}

function restore(path: string, was: Uint8Array): boolean {
  try {
    const file = openSync(path, 'r+');
    try {
      ftruncateSync(file, was.byteLength);
    } catch (error) {
      closeSync(file);
      throw error;
    }
    // Often all there is to do: what ran out of room had only been put after its end.
    if (b4a.equals(readFileSync(path), was)) closeSync(file);
    else fill(file, was, was);
    return true;
  } catch {
    return false;
  }
}

let keptIn: string | null = null;
/** By this process now, where a start in another one leaves it be. */
const writing = new Set<string>();

/**
 * From now on, what a file held is kept in `folder` while it's written where it
 * is; and every one that was cut short there, by an app that ended, is put back.
 * Once, as an app starts, before it reads any.
 */
export function keepOldIn(folder: string): void {
  keptIn = folder;
  let names: string[] = [];
  quietly(() => (names = readdirSync(folder) as string[]));
  for (const name of new Set(names.map((n) => n.replace(/\.[a-z]+$/, '')))) quietly(() => putBack(name));
}

const nameFor = (path: string): string => {
  let hash = 0xcbf29ce484222325n;
  for (const byte of b4a.from(path, 'utf8')) hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return hash.toString(16);
};
/** A file's by its path: what it held, what is being written, and where it is, which is there only once the others are whole. */
const files = (name: string) => ({ was: `${keptIn}/${name}.was`, now: `${keptIn}/${name}.now`, part: `${keptIn}/${name}.part`, place: `${keptIn}/${name}.json` });
const processId = (): number => (globalThis as { process?: { pid?: number } }).process?.pid ?? 0;

/** Whether it could be. With no room for it here, it's still put back should the write itself fail. */
function keep(path: string, asked: string, was: Uint8Array, now: Uint8Array): boolean {
  if (keptIn === null) return false;
  const name = nameFor(path);
  const at = files(name);
  try {
    mkdirSync(keptIn, { recursive: true, mode: 0o700 });
    const place = bytesOf(JSON.stringify({ path, asked, by: processId() }));
    for (const [to, data] of [[at.was, was], [at.now, now], [at.part, place]] as const) fill(openSync(to, 'w', 0o600), data, new Uint8Array(0));
    writing.add(name);
    renameSync(at.part, at.place);
    return true;
  } catch {
    letGo(path);
    return false;
  }
}

function letGo(path: string): void {
  if (keptIn !== null) drop(nameFor(path));
}
function drop(name: string): void {
  writing.delete(name);
  const { place, part, now, was } = files(name);
  for (const file of [place, part, now, was]) quietly(() => unlinkSync(file));
}

function isRunning(id: number): boolean {
  const host = (globalThis as { process?: { kill?: (id: number, signal: number) => unknown } }).process;
  if (id === processId() || id === 0 || !host?.kill) return false;
  try {
    host.kill(id, 0);
    return true;
  } catch (error) {
    return codeOf(error) === 'EPERM';
  }
}

/** The file kept as `name` as it was, where a write of it was cut short. */
function putBack(name: string): void {
  if (keptIn === null || writing.has(name)) return;
  const at = files(name);
  let kept: { path: string; by: number };
  try {
    kept = JSON.parse(b4a.toString(readFileSync(at.place), 'utf8')) as typeof kept;
  } catch (error) {
    // Not wholly kept before the app ended, so its file wasn't begun.
    if (codeOf(error) === 'ENOENT') drop(name);
    return;
  }
  if (isRunning(kept.by)) return;
  let there: Uint8Array;
  try {
    there = readFileSync(kept.path);
  } catch (error) {
    // Deleted since; or its disk isn't here, and then it waits for the next start.
    if (codeOf(error) === 'ENOENT' && existing(kept.path.slice(0, kept.path.lastIndexOf('/')))) drop(name);
    return;
  }
  // Something in it was erased while it was away: only that it was cut short is known.
  if (!existing(at.was)) return;
  const was = readFileSync(at.was);
  // As it was, or all there. Or written since by something else, whose it is now.
  if (b4a.equals(there, was) || !isPart(there, readFileSync(at.now), was) || restore(kept.path, was)) drop(name);
}

/** A file that was cut short and isn't whole again: it isn't here (`away`), couldn't be put back (`torn`), or is being written now (`busy`). */
export interface StillKept {
  path: string;
  state: 'away' | 'torn' | 'busy';
}

function keptNow(): { name: string; path: string; asked: string; by: number }[] {
  if (keptIn === null) return [];
  let names: string[] = [];
  quietly(() => (names = readdirSync(keptIn!) as string[]));
  return names.flatMap((file) => {
    if (!file.endsWith('.json')) return [];
    try {
      return [{ name: file.slice(0, -5), ...(JSON.parse(b4a.toString(readFileSync(`${keptIn}/${file}`), 'utf8')) as { path: string; asked: string; by: number }) }];
    } catch {
      // Whole again since it was listed.
      return [];
    }
  });
}

/**
 * Something in `folder` was erased, so nothing kept may bring it back. A file
 * that is here is put back as it was, for what was erased to be taken out of
 * it, and nothing of it is kept. One in something named `…ending` that isn't
 * here, or can't be put back, loses what was kept of it, and only that it was
 * cut short stays known, until it's written whole or `settleKept`: those are
 * given.
 */
export function clearKept(folder: string, ending: string): StillKept[] {
  const left: StillKept[] = [];
  for (const { name, path, asked, by } of keptNow()) {
    const mine = [asked, path].find((p) => p === folder || p.startsWith(`${folder}/`));
    if (mine === undefined) continue;
    const held = mine.toLowerCase().split('/').some((part) => part.endsWith(ending));
    if (writing.has(name) || isRunning(by)) {
      if (held) left.push({ path: mine, state: 'busy' });
      continue;
    }
    quietly(() => putBack(name));
    const at = files(name);
    if (!held || !existing(at.place)) continue;
    for (const file of [at.was, at.now]) if (existing(file)) unlinkSync(file);
    left.push({ path: mine, state: existing(path) ? 'torn' : 'away' });
  }
  return left;
}

/** The file at `path`, which was cut short, is whole again by other means. */
export function settleKept(path: string): void {
  for (const kept of keptNow()) if ((kept.asked === path || kept.path === path) && !writing.has(kept.name) && !isRunning(kept.by)) drop(kept.name);
}

/** Whether `there` is what a write of `now` over `was`, cut short, leaves: each byte one's or the other's, or not written yet; and not all of it. */
function isPart(there: Uint8Array, now: Uint8Array, was: Uint8Array): boolean {
  if (b4a.equals(there, now) || there.byteLength < Math.min(now.byteLength, was.byteLength) || there.byteLength > Math.max(now.byteLength, was.byteLength)) return false;
  return there.every((byte, i) => byte === now[i] || byte === was[i] || (byte === 0 && i >= was.byteLength));
}

function existing(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}
