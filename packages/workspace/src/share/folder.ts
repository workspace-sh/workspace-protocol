// A folder on this device as a share's files (ShareFs), for the sharing side.
//
// Paths arrive already checked by the share service against what the share
// covers. That check is on the path as written, so this adapter follows no
// symbolic links below the folder: a path through one is treated as missing,
// and listings leave them out. Otherwise a link inside a shared folder could
// lead a guest to files the share does not cover, inside the folder or out of
// it. Writes replace a file by writing beside it and renaming over it, so
// the workspace's watcher sees one finished change and saves it as this
// device's edit.

import { lstat, mkdir, open, readdir, realpath, rename, rm, stat, writeFile } from 'fs/promises';
import { dirname, join, sep } from 'path';

import type { ShareFs } from './serve.ts';

export function folderFs(folder: string): ShareFs {
  let base: Promise<string> | null = null;
  const root = () => (base ??= realpath(folder));

  /** The real path for `path`, or null when it is missing or reached through a symbolic link. */
  async function inside(path: string): Promise<string | null> {
    const top = await root();
    const full = path === '' ? top : join(top, path);
    let real: string;
    try {
      real = await realpath(full);
    } catch {
      return null;
    }
    return real === full && (real === top || real.startsWith(top + sep)) ? real : null;
  }

  /** Where a write to `path` goes: its folder must exist and be inside. */
  async function target(path: string): Promise<string> {
    const top = await root();
    const parent = await inside(dirname(path) === '.' ? '' : dirname(path));
    if (parent === null) throw new Error('no such folder');
    const full = join(parent, path.slice(path.lastIndexOf('/') + 1));
    try {
      if ((await lstat(full)).isSymbolicLink()) throw new Error('not a plain file');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (!(full === top || full.startsWith(top + sep))) throw new Error('outside the folder');
    return full;
  }

  return {
    async list(path) {
      const real = await inside(path);
      if (real === null) return null;
      try {
        const entries = await readdir(real, { withFileTypes: true });
        const out: { name: string; directory: boolean }[] = [];
        for (const e of entries) {
          if (e.isDirectory()) out.push({ name: e.name, directory: true });
          else if (e.isFile()) out.push({ name: e.name, directory: false });
        }
        return out;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return null;
        throw error;
      }
    },
    async size(path) {
      const real = await inside(path);
      if (real === null) return null;
      const s = await stat(real);
      return s.isFile() ? s.size : null;
    },
    async stamp(path) {
      const real = await inside(path);
      if (real === null) return null;
      // Nanoseconds where the host has them (Node); Bare's stat has milliseconds only.
      const s = await stat(real, { bigint: true });
      const time = (s as { mtimeNs?: bigint }).mtimeNs ?? s.mtimeMs;
      return s.isFile() ? `${s.size}:${time}:${s.ino}` : null;
    },
    async readRange(path, start, bytes) {
      const real = await inside(path);
      if (real === null) return null;
      const handle = await open(real, 'r');
      try {
        const s = await handle.stat();
        if (!s.isFile()) return null;
        const length = Math.max(0, Math.min(bytes, s.size - start));
        const buffer = new Uint8Array(length);
        let read = 0;
        while (read < length) {
          const { bytesRead } = await handle.read(buffer, read, length - read, start + read);
          if (bytesRead === 0) break;
          read += bytesRead;
        }
        return buffer.subarray(0, read);
      } finally {
        await handle.close();
      }
    },
    async writeBytes(path, bytes) {
      const full = await target(path);
      const staging = `${full}.share-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`;
      await writeFile(staging, bytes);
      await rename(staging, full);
    },
    async mkdir(path) {
      const top = await root();
      // Every existing part must be inside; the rest is made.
      const parts = path.split('/');
      let at = '';
      for (const part of parts) {
        at = at === '' ? part : `${at}/${part}`;
        const real = await inside(at);
        if (real === null) {
          await mkdir(join(top, at)).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'EEXIST') throw error;
          });
          if ((await inside(at)) === null) throw new Error('outside the folder');
        }
      }
    },
    async rename(from, to) {
      const source = await inside(from);
      if (source === null) throw new Error('no such file');
      await rename(source, await target(to));
    },
    async remove(path) {
      const full = await target(path);
      await rm(full, { recursive: true, force: true });
    },
  };
}
