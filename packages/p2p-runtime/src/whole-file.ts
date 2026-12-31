// Small files kept whole: a workspace's manifest, attestation and envelopes, a
// device's records and its seeds. Each is read whole and means nothing cut
// short, and some can't be made again.
//
// So none is written where it is. It's written beside its place, flushed to
// the disk, and renamed over it: a reader finds the old one or the new one,
// and so does the next launch, wherever an app that was writing it ended.
//
// The builtins are imported unprefixed so this package's `imports` map can
// send them to Bare's.

import { closeSync, fchmodSync, fsyncSync, linkSync, openSync, renameSync, statSync, unlinkSync, writeSync } from 'fs';
import { link, mkdir, open, rename, stat, unlink } from 'fs/promises';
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

async function replace(path: string, bytes: Uint8Array, { mode, fresh = false, folder = false }: WholeOptions): Promise<void> {
  const temporary = beside(path);
  if (folder) await mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true });
  try {
    const now = mode === undefined && !fresh ? await stat(path).catch(() => null) : null;
    const file = await open(temporary, 'wx', mode ?? 0o666);
    try {
      if (now?.isFile()) await file.chmod(now.mode & 0o777);
      for (let at = 0; at < bytes.byteLength; ) at += (await file.write(bytes, at, bytes.byteLength - at, at)).bytesWritten;
      await file.sync();
    } finally {
      await file.close();
    }
    if (!fresh) return await rename(temporary, path);
    await link(temporary, path);
    await unlink(temporary).catch(() => {});
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

/** Who may read the file there, or null where there is none. */
function modeNow(path: string): number | null {
  try {
    const now = statSync(path);
    return now.isFile() ? now.mode & 0o777 : null;
  } catch {
    return null;
  }
}

/** The same, before it returns: for what is kept where nothing can wait. */
export function writeWholeSync(path: string, data: string | Uint8Array, { mode, fresh = false }: Omit<WholeOptions, 'folder'> = {}): void {
  const bytes = bytesOf(data);
  const temporary = beside(path);
  try {
    const now = mode === undefined && !fresh ? modeNow(path) : null;
    const file = openSync(temporary, 'wx', mode ?? 0o666);
    try {
      if (now !== null) fchmodSync(file, now);
      for (let at = 0; at < bytes.byteLength; ) at += writeSync(file, bytes, at, bytes.byteLength - at, at);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    if (!fresh) return renameSync(temporary, path);
    linkSync(temporary, path);
    unlinkSync(temporary);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // Not made, or gone.
    }
    throw error;
  }
}
