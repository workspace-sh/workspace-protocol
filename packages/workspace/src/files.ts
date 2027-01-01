// Images and other files that aren't text, kept the same on every device.
//
// The document log holds text. A file like an image goes in this device's blob
// log, and the log records a reference to it (`op: 'file'`). This runs in the
// process that owns the logs and reads and writes the folder itself, so a
// large image never crosses the app's bridge as text, and is only ever in
// memory a chunk at a time.
//
// A file on disk that differs from the log is either an older version or new
// work. The hashes the log has held at that path tell which: one it has held
// is old and is replaced (or removed, if the log has since dropped the path),
// and one it has never held is taken in. Of a `.table`, only its attachments
// are handled here: they are whole files, where the rest of the bundle is
// meant to merge per field. A `.table` kept as a single file holds its
// attachments inside it: the app says where it has it unpacked, they are read
// and written there under the same paths, and the app packs it again.
//
// ## A missing file: deleted here, or not arrived yet
//
// iOS has no folder watcher, so a file the log holds and the disk doesn't is
// all a pass can see, and it means opposite things: on a device that has never
// had the file it is one to fetch, and on a device that had it, someone removed
// it. So each device records what it has actually held, in its own storage
// rather than the folder, which is copied and may be synced by iCloud:
//
// - Never held: fetch it. A fresh join, or a fetch cut off by the app being
//   killed, since a file is only recorded once it is in place.
// - Held this version and now gone: deleted or moved here, and said so in the
//   log. Unless the same content is at a new path, which makes it a move.
// - Held an older version: a peer has edited it since. The edit is kept over a
//   deletion that never saw it, and the file is fetched.
//
// A deletion replicates and removes the file from every device, so anything
// short of certainty is left alone: a folder that can't be read or lists empty,
// a subfolder that can't be read, a file iCloud has evicted, and an absence
// seen only once. Losing track costs a file coming back, never a file gone.
//
// A file the log dropped and this device let go of can reappear with the same
// content: restored from Recently Deleted, or moved back. That is someone
// wanting it, where the same content on a device that hasn't yet applied the
// deletion is a leftover. The record of what was let go tells them apart.

import { tableOfAttachment } from './file-values.ts';
import { mkdir, open, readdir, readFile, rename, rmdir, stat, unlink } from 'fs/promises';

import b4a from 'b4a';
import { sha256Hex, sha256Stream } from '@workspace.sh/p2p-runtime';
import { namesIn, writeWhole } from '@workspace.sh/p2p-runtime/whole-file';

import { CHUNK_BYTES, MAX_BLOB_BYTES, type BlobRef } from './blobs.ts';
import type { SyncFilesInput, SyncFilesResult, TrackedFile } from './files-types.ts';
import { isWatchablePath } from './paths.ts';

export type { SyncFilesInput, SyncFilesResult, TrackedFile };

/** What this device knows of its own folder, kept across restarts. */
interface FileState {
  /** The version of each file this device has had in place. */
  held: Record<string, string>;
  /** Versions this device has seen leave a path, so their return reads as a restore. */
  released: Record<string, string[]>;
  /** Which folder all this is about (`folderMark`): another made in its place starts with nothing held. */
  folder?: string;
  /** What was kept of tables' attachments, by `quietKey`, until this session has met each file. */
  quiet?: Record<string, { held?: string; hash?: FileHash }>;
}

/**
 * What a table's attachment is known by between sessions: never what it is
 * called, which can say something of whoever a row is about, and would be
 * left here after the file is erased. Null for any other file.
 */
function quietKey(path: string): string | null {
  const table = tableOfAttachment(path);
  return table === null ? null : `${table}/${sha256Hex(b4a.from(path))}`;
}

/** Take up what was kept of these files between sessions. */
function meet(state: FileState, hashes: FilesHost['hashes'], paths: Iterable<string>): void {
  if (state.quiet === undefined) return;
  for (const path of paths) {
    const key = quietKey(path);
    const kept = key === null ? undefined : state.quiet[key];
    if (kept === undefined) continue;
    delete state.quiet[key!];
    if (kept.held !== undefined) state.held[path] = kept.held;
    if (kept.hash !== undefined && !hashes.has(path)) hashes.set(path, kept.hash);
  }
}

/** The state as it is kept: nothing in it names an attachment, or is of one that is gone. */
function asKept(state: FileState, hashes: Record<string, FileHash>): object {
  const quiet = { ...state.quiet };
  const named = <T,>(all: Record<string, T>, take: (kept: { held?: string; hash?: FileHash }, value: T) => void) =>
    Object.fromEntries(
      Object.entries(all).filter(([path, value]) => {
        const key = quietKey(path);
        if (key === null) return true;
        take((quiet[key] ??= {}), value);
        return false;
      }),
    );
  const held = named(state.held, (kept, id) => (kept.held = id));
  const files = named(hashes, (kept, hash) => (kept.hash = hash));
  return { ...state, held, released: Object.fromEntries(Object.entries(state.released).filter(([path]) => quietKey(path) === null)), quiet, hashes: files };
}

/**
 * What tells this workspace folder from another joined later, at the same path or not: its hidden folder, as the
 * file system knows it. Null where that can't be said.
 */
async function folderMark(folder: string): Promise<string | null> {
  try {
    const { ino, birthtimeMs } = await stat(`${folder}/.workspace`);
    return ino ? `${ino}:${Math.round(birthtimeMs || 0)}` : null;
  } catch {
    return null;
  }
}

/** What the pass keeps between runs for one open workspace. */
export interface FileMemory {
  /** Where the state is saved; null keeps it for this session only. */
  path: string | null;
  state: FileState | null;
  /** When each held file was first found missing. */
  absentSince: Map<string, number>;
  /** The file fingerprints as last saved, to save them only when they change. */
  savedHashes?: string;
}

export function newFileMemory(path: string | null): FileMemory {
  return { path, state: null, absentSince: new Map() };
}

interface FilesHost {
  folder: string;
  canWrite: boolean;
  /** `path` is the file's, in the folder: its key seals the chunks (#186). */
  writeChunks(source: AsyncIterable<Uint8Array>, expected: { id: string; size: number }, path?: string): Promise<BlobRef>;
  readChunks(ref: BlobRef, stallMs: number): AsyncIterable<Uint8Array>;
  /**
   * The key a stored blob is sealed under, and the key a write to `path`
   * would seal under now, each named (scope, epoch, id), or null when it
   * can't say. Content already stored is reused for a path (a copy, a move)
   * only when the two match: what was sealed under Projects/' key is never
   * reused where other people hold the path. A host without them has one key
   * for everything.
   */
  sealedAs?(ref: BlobRef): Promise<string | null>;
  /** Whether a blob's chunks are all on this device: those files are written first. Absent, they are taken in order. */
  holds?(ref: BlobRef): Promise<boolean>;
  sealsAs?(path: string): Promise<string | null>;
  /**
   * Whether to store a file again that is in the folder, its stored copy not on
   * this device: true for now, a number to look again after that many
   * milliseconds, false for no. Absent, never.
   */
  storeAgain?(ref: BlobRef, path: string): Promise<boolean | number>;
  /** What was hashed, so an unchanged file isn't read again. */
  hashes: Map<string, { size: number; mtimeMs: number; id: string }>;
  memory: FileMemory;
  now?: () => number;
}

/** How long one chunk may take to arrive before the file is left for a later pass. */
const CHUNK_STALL_MS = 20_000;
/** A file must stay missing this long, across two passes, before it counts as deleted. */
const ABSENCE_CONFIRM_MS = 10_000;
/** An interrupted fetch's temporary file older than this is removed. */
const STALE_TEMPORARY_MS = 60 * 60 * 1000;
const TEMPORARY_PREFIX = '.tmp-';

/** Whether this path could hold a shared file: content, not hidden, and not a `.table`. */
export function isSharedFilePath(path: string, textExtensions: readonly string[]): boolean {
  if (!isWatchablePath(path)) return false;
  const segments = path.split('/');
  if (segments.some(s => s === '..' || s === '.' || s === '' || s.startsWith('.'))) return false;
  if (segments.some(s => s.toLowerCase().endsWith('.table'))) return tableOfAttachment(path) !== null;
  const lower = path.toLowerCase();
  return !textExtensions.some(extension => lower.endsWith(extension));
}

interface FolderScan {
  /** False when the folder itself can't be read, or isn't a workspace right now. */
  readable: boolean;
  /** Whether the top of the folder lists anything but hidden entries. */
  hasEntries: boolean;
  files: string[];
  /** Paths and folders that may hold files this scan couldn't see. */
  unsure: Set<string>;
  temporaries: string[];
  /** Single-file tables read in the folder the app unpacked each into: the table's path, then that folder. */
  unpacked: Map<string, string>;
  /** Single-file tables the app gave no folder for: what they hold can't be seen here. */
  packed: string[];
}

/** The name iCloud gives the stand-in for an evicted file, or null. */
function evictedName(name: string): string | null {
  return name.startsWith('.') && name.endsWith('.icloud') && name.length > '..icloud'.length
    ? name.slice(1, -'.icloud'.length)
    : null;
}

/** Where the file at `path` is on this device: in the folder, or in the one its single-file table is unpacked into. */
function placeIn(root: string, unpacked: ReadonlyMap<string, string>, path: string): string {
  for (const [table, dir] of unpacked) if (path === table || path.startsWith(`${table}/`)) return `${dir}${path.slice(table.length)}`;
  return `${root}/${path}`;
}

async function scanFolder(root: string, unpacked: Readonly<Record<string, string>>): Promise<FolderScan> {
  const scan: FolderScan = { readable: true, hasEntries: false, files: [], unsure: new Set(), temporaries: [], unpacked: new Map(), packed: [] };
  try {
    if (!(await stat(`${root}/.workspace`)).isDirectory()) scan.readable = false;
  } catch {
    scan.readable = false;
  }
  if (!scan.readable) return scan;

  // A folder that lists is walked; one that doesn't (being made again) says nothing of what the table holds.
  const walkUnpacked = async (table: string): Promise<void> => {
    try {
      await readdir(`${scan.unpacked.get(table)!}/tables`);
    } catch {
      scan.unsure.add(table);
      return;
    }
    await walk(table);
  };
  const walk = async (at: string): Promise<void> => {
    let names: string[];
    try {
      names = await namesIn(at === '' ? root : placeIn(root, scan.unpacked, at));
    } catch {
      if (at === '') scan.readable = false;
      else scan.unsure.add(at);
      return;
    }
    for (const name of names) {
      const rel = at === '' ? name : `${at}/${name}`;
      if (name.startsWith('.')) {
        const evicted = evictedName(name);
        if (evicted !== null) {
          scan.unsure.add(at === '' ? evicted : `${at}/${evicted}`);
          if (at === '') scan.hasEntries = true;
        } else if (name.startsWith(TEMPORARY_PREFIX)) {
          scan.temporaries.push(rel);
        }
        continue;
      }
      if (at === '') scan.hasEntries = true;
      try {
        const st = await stat(placeIn(root, scan.unpacked, rel));
        if (st.isDirectory()) await walk(rel);
        else if (st.isFile() && name.toLowerCase().endsWith('.table')) {
          const dir = unpacked[rel];
          if (dir === undefined) {
            scan.packed.push(rel);
            scan.unsure.add(rel);
          } else {
            scan.unpacked.set(rel, dir);
            await walkUnpacked(rel);
          }
        } else if (st.isFile()) scan.files.push(rel);
      } catch {
        // Gone since it was listed, perhaps mid-move: the next pass will know.
        scan.unsure.add(rel);
      }
    }
  };
  await walk('');
  return scan;
}

function isUnsure(path: string, unsure: ReadonlySet<string>): boolean {
  if (unsure.size === 0) return false;
  if (unsure.has(path)) return true;
  for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) {
    if (unsure.has(path.slice(0, at))) return true;
  }
  return false;
}

/** A file's content, a chunk at a time. With `reuse`, each chunk is only good until the next. */
async function* fileChunks(abs: string, reuse: boolean): AsyncGenerator<Uint8Array> {
  const handle = await open(abs, 'r');
  try {
    let buffer: Uint8Array = b4a.alloc(CHUNK_BYTES);
    let filled = 0;
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, filled, CHUNK_BYTES - filled, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      filled += bytesRead;
      if (filled === CHUNK_BYTES) {
        yield buffer;
        if (!reuse) buffer = b4a.alloc(CHUNK_BYTES);
        filled = 0;
      }
    }
    if (filled > 0) yield buffer.subarray(0, filled);
  } finally {
    await handle.close();
  }
}

async function hashFile(abs: string): Promise<string> {
  const hash = sha256Stream();
  for await (const chunk of fileChunks(abs, true)) hash.update(chunk);
  return hash.digestHex();
}

/**
 * Written beside its place and renamed, so a reader never sees half an image.
 * The source checks the hash as its last step, so content that fails it throws
 * here and never reaches the real path.
 */
async function put(abs: string, chunks: AsyncIterable<Uint8Array>, id: string): Promise<void> {
  const dir = abs.slice(0, abs.lastIndexOf('/'));
  await mkdir(dir, { recursive: true });
  // Ends as the .table library's own do, which it leaves out when it packs a table's folder into a single file.
  const temporary = `${dir}/${TEMPORARY_PREFIX}${id.slice(0, 16)}.tmp`;
  try {
    const handle = await open(temporary, 'w');
    try {
      let position = 0;
      for await (const chunk of chunks) {
        let written = 0;
        while (written < chunk.byteLength) {
          const { bytesWritten } = await handle.write(chunk, written, chunk.byteLength - written, position);
          written += bytesWritten;
          position += bytesWritten;
        }
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, abs);
  } catch (e) {
    await unlink(temporary).catch(() => {});
    throw e;
  }
}

async function loadState(memory: FileMemory, hashes: FilesHost['hashes'], folder: string): Promise<FileState> {
  if (memory.state !== null) return memory.state;
  const mark = await folderMark(folder);
  let state: FileState = { held: {}, released: {} };
  if (memory.path !== null) {
    try {
      const saved = JSON.parse(await readFile(memory.path, 'utf8')) as Partial<FileState> & { v?: number; hashes?: Record<string, FileHash> };
      // Kept for a folder since deleted, and the workspace joined again: what that one held hasn't arrived in this
      // one yet. Taken as held, every file still to arrive would be recorded deleted, for every member.
      const elsewhere = saved.folder !== undefined && mark !== null && saved.folder !== mark;
      if (saved.v === 1 && !elsewhere && typeof saved.held === 'object' && saved.held !== null) {
        state = { held: saved.held, released: saved.released ?? {}, ...(typeof saved.quiet === 'object' && saved.quiet !== null ? { quiet: saved.quiet } : {}) };
      }
      // What each file was the last time it was read, so a launch reads only the files that changed while closed.
      if (saved.v === 1 && typeof saved.hashes === 'object' && saved.hashes !== null) {
        for (const [path, h] of Object.entries(saved.hashes)) {
          if (!hashes.has(path) && isFileHash(h)) hashes.set(path, h);
        }
        memory.savedHashes = JSON.stringify(hashesOf(hashes, Object.keys(saved.hashes)));
      }
    } catch {
      // None yet, or unreadable. Knowing nothing means fetching, the safe way round.
    }
  }
  if (mark !== null) state.folder = mark;
  memory.state = state;
  return state;
}

type FileHash = { size: number; mtimeMs: number; id: string };

function isFileHash(h: unknown): h is FileHash {
  const o = h as Partial<FileHash> | null;
  return typeof o === 'object' && o !== null && typeof o.size === 'number' && typeof o.mtimeMs === 'number' && typeof o.id === 'string';
}

/** The fingerprints of files still in the folder, as they'll be saved. */
function hashesOf(hashes: FilesHost['hashes'], paths: Iterable<string>): Record<string, FileHash> {
  const out: Record<string, FileHash> = {};
  for (const path of [...new Set(paths)].sort()) {
    const h = hashes.get(path);
    if (h !== undefined) out[path] = h;
  }
  return out;
}

async function saveState(memory: FileMemory, state: FileState, hashes: Record<string, FileHash>): Promise<void> {
  if (memory.path === null) return;
  await writeWhole(memory.path, JSON.stringify({ v: 1, ...asKept(state, hashes) }), { folder: true });
}

/**
 * A file moved or removed here can leave its document's assets folder, or its
 * bundle, holding only empty folders: those go, up to that folder. Nothing that
 * holds anything else is touched, and no other folder.
 */
async function removeEmptied(path: string, placeOf: (path: string) => string): Promise<void> {
  const parts = path.split('/');
  const top = parts.findIndex((s) => /\.(assets|textbundle)$/i.test(s));
  if (top === -1) return;
  for (let end = parts.length - 1; end > top; end--) {
    const dir = placeOf(parts.slice(0, end).join('/'));
    try {
      const names = await readdir(dir);
      if (names.some((name) => name !== '.DS_Store')) return;
      if (names.length > 0) await unlink(`${dir}/.DS_Store`);
      await rmdir(dir);
    } catch {
      return;
    }
  }
}

function release(state: FileState, path: string, id: string): void {
  const ids = state.released[path] ?? [];
  if (!ids.includes(id)) state.released[path] = [...ids, id];
}

export async function syncWorkingFiles(host: FilesHost, input: SyncFilesInput): Promise<SyncFilesResult> {
  const result: SyncFilesResult = { added: [], storedAgain: [], moved: [], deleted: [], fetched: 0, removed: 0, pending: 0, tooLarge: [], packedTables: [], changedTables: [], ...(input.discards ? { toDiscard: [] } : {}) };
  const live = new Map(input.live.map(file => [file.path, file.ref]));
  const scan = await scanFolder(host.folder, input.unpacked ?? {});
  result.packedTables = scan.packed;
  const placeOf = (path: string): string => placeIn(host.folder, scan.unpacked, path);
  /** A file written or removed at `path`: the single-file table it's in, if any, needs packing again. */
  const changedAt = (path: string): void => {
    for (const table of scan.unpacked.keys()) {
      if (path.startsWith(`${table}/`) && !result.changedTables.includes(table)) result.changedTables.push(table);
    }
  };
  // Not there, or not readable: every tracked file would look deleted.
  if (!scan.readable) {
    result.pending = live.size;
    return result;
  }
  const now = (host.now ?? Date.now)();
  const memory = host.memory;
  const state = await loadState(memory, host.hashes, host.folder);
  meet(state, host.hashes, [...live.keys(), ...scan.files]);
  // Of a file in neither, it was let go of. One in a table that can't be looked into just now may be there yet.
  for (const key of Object.keys(state.quiet ?? {})) if (!isUnsure(key, scan.unsure)) delete state.quiet![key];
  const before = JSON.stringify(state);
  // Saved only when they change: a launch then stats each file and reads none it has read before.
  const hashesBefore = memory.savedHashes ?? '';

  // Interrupted fetches. Passes over a workspace run one at a time, and the age
  // spares one that another device is writing into a folder they both sync.
  for (const temporary of scan.temporaries) {
    try {
      const abs = placeOf(temporary);
      if (now - (await stat(abs)).mtimeMs > STALE_TEMPORARY_MS) await unlink(abs);
    } catch {
      /* gone already */
    }
  }

  // What's on disk, by content.
  const present = new Map<string, string>();
  const unsure = new Set(scan.unsure);
  for (const path of scan.files) {
    if (!isSharedFilePath(path, input.textExtensions)) continue;
    const abs = placeOf(path);
    try {
      const st = await stat(abs);
      if (st.size > MAX_BLOB_BYTES) {
        result.tooLarge.push(path);
        unsure.add(path);
        continue;
      }
      const known = host.hashes.get(path);
      if (known !== undefined && known.size === st.size && known.mtimeMs === st.mtimeMs) {
        present.set(path, known.id);
        continue;
      }
      // Evicted to iCloud: all there as far as anyone should conclude, and
      // reading it would wait on a download.
      if (st.size > 0 && st.blocks === 0) {
        unsure.add(path);
        continue;
      }
      const id = await hashFile(abs);
      const after = await stat(abs);
      // Still being written. The next pass sees it settled.
      if (after.size !== st.size || after.mtimeMs !== st.mtimeMs) {
        unsure.add(path);
        continue;
      }
      host.hashes.set(path, { size: st.size, mtimeMs: st.mtimeMs, id });
      present.set(path, id);
    } catch {
      unsure.add(path);
    }
  }

  // Files the log no longer has and this device no longer does either: done
  // with, and remembered as let go in case the same content comes back.
  for (const [path, id] of Object.entries(state.held)) {
    if (live.has(path) || present.has(path) || isUnsure(path, unsure)) continue;
    delete state.held[path];
    release(state, path, id);
    // Taken away by the app (`toDiscard`), say.
    if (input.discards) await removeEmptied(path, placeOf);
  }

  // Held, still in the log, and not here: gone from this device on purpose.
  const missing = new Map<string, string>();
  const toFetch: Array<[string, BlobRef]> = [];
  for (const [path, ref] of live) {
    if (present.has(path) || isUnsure(path, unsure) || !isSharedFilePath(path, input.textExtensions)) continue;
    if (!host.canWrite || !scan.hasEntries || state.held[path] !== ref.id) {
      memory.absentSince.delete(path);
      continue;
    }
    missing.set(path, ref.id);
  }
  for (const path of memory.absentSince.keys()) {
    if (!missing.has(path)) memory.absentSince.delete(path);
  }
  /** Whether the blob `ref` is sealed under the key a write to `path` would use now: then it may stand for `path` too. */
  const reusableFor = async (ref: BlobRef | undefined, path: string): Promise<boolean> => {
    if (ref === undefined) return false;
    // A host that seals no blob per key (no `sealsAs`) has one reader set for all of them.
    if (host.sealedAs === undefined || host.sealsAs === undefined) return true;
    const want = await host.sealsAs(path);
    return want !== null && want === (await host.sealedAs(ref));
  };
  const takeMissing = async (id: string, to: string): Promise<string | undefined> => {
    for (const [path, held] of missing) {
      if (held !== id) continue;
      // A move to where other people hold the path is a new file there, sealed for them.
      if (!(await reusableFor(live.get(path), to))) continue;
      missing.delete(path);
      memory.absentSince.delete(path);
      return path;
    }
    return undefined;
  };

  const fetchInto = async (path: string, ref: BlobRef): Promise<void> => {
    if (ref.size > MAX_BLOB_BYTES) {
      result.tooLarge.push(path);
      return;
    }
    try {
      await put(placeOf(path), host.readChunks(ref, CHUNK_STALL_MS), ref.id);
      const st = await stat(placeOf(path));
      host.hashes.set(path, { size: st.size, mtimeMs: st.mtimeMs, id: ref.id });
      state.held[path] = ref.id;
      delete state.released[path];
      result.fetched++;
      changedAt(path);
    } catch {
      result.pending++;
    }
  };

  // Every stored blob of each content, wherever it is: one sealed under the right key may be reused.
  const liveIds = new Map<string, BlobRef[]>();
  for (const ref of live.values()) liveIds.set(ref.id, [...(liveIds.get(ref.id) ?? []), ref]);
  /** Old content the log has dropped from its path, kept until a new path has had the chance to use it. */
  const leftovers = new Map<string, string>();

  /** Files here as the log has them: any whose stored copy is on no device online is stored again. */
  const unchanged: Array<[string, BlobRef]> = [];

  for (const [path, id] of present) {
    const ref = live.get(path);
    if (ref?.id === id) {
      state.held[path] = id;
      delete state.released[path];
      if (host.canWrite && host.storeAgain !== undefined) unchanged.push([path, ref]);
      continue;
    }
    if (input.seen[path]?.includes(id)) {
      if (ref !== undefined) {
        await fetchInto(path, ref);
        continue;
      }
      const wanted = state.released[path]?.includes(id) === true || [...missing.values()].includes(id);
      if (!wanted || !host.canWrite) {
        leftovers.set(path, id);
        continue;
      }
    }
    if (ref === undefined && state.held[path] === id && input.erasedIn?.some((table) => path.startsWith(`${table}/`))) {
      leftovers.set(path, id);
      continue;
    }
    const deleted = ref === undefined ? input.deletedIn?.find((table) => path.startsWith(`${table}/`)) : undefined;
    if (deleted !== undefined) {
      const inside = path.slice(deleted.length + 1).split('/').slice(0, 2).join('/');
      const table = await stat(placeOf(`${deleted}/${inside}/schema.json`)).then(() => true, () => false);
      if (!table && state.held[path] === id) leftovers.set(path, id);
      continue;
    }
    if (!host.canWrite) continue;

    // The same content, gone from where it was: a move, not a new file.
    if (ref === undefined) {
      const from = await takeMissing(id, path);
      if (from !== undefined) {
        result.moved.push({ from, to: path });
        state.held[path] = id;
        continue;
      }
    }
    try {
      const size = host.hashes.get(path)?.size ?? 0;
      let same: BlobRef | undefined;
      for (const ref of liveIds.get(id) ?? []) if (await reusableFor(ref, path)) {
        same = ref;
        break;
      }
      const stored = same ?? await host.writeChunks(fileChunks(placeOf(path), false), { id, size }, path);
      result.added.push({ path, ref: stored });
      state.held[path] = id;
    } catch {
      /* tried again on the next pass */
    }
  }

  for (const [path, ref] of live) {
    if (present.has(path) || isUnsure(path, unsure) || !isSharedFilePath(path, input.textExtensions)) continue;
    if (missing.has(path)) {
      // Seen missing twice, some time apart, before the whole group is told.
      const since = memory.absentSince.get(path);
      if (since === undefined) memory.absentSince.set(path, now);
      else if (now - since >= ABSENCE_CONFIRM_MS) {
        result.deleted.push(path);
        memory.absentSince.delete(path);
      }
      continue;
    }
    if (result.moved.some(m => m.from === path)) continue;
    // Moved in the log and still at its old path here: rename rather than download.
    const source = [...leftovers].find(([, id]) => id === ref.id)?.[0];
    if (source !== undefined) {
      try {
        const abs = placeOf(path);
        await mkdir(abs.slice(0, abs.lastIndexOf('/')), { recursive: true });
        await rename(placeOf(source), abs);
        await removeEmptied(source, placeOf);
        leftovers.delete(source);
        host.hashes.delete(source);
        const st = await stat(abs);
        host.hashes.set(path, { size: st.size, mtimeMs: st.mtimeMs, id: ref.id });
        delete state.held[source];
        release(state, source, ref.id);
        state.held[path] = ref.id;
        delete state.released[path];
        result.fetched++;
        changedAt(source);
        changedAt(path);
        continue;
      } catch {
        /* fetched instead */
      }
    }
    toFetch.push([path, ref]);
  }
  // What is here already first, looked for again after each wait: one file no
  // device online can supply holds up none of the others.
  while (toFetch.length > 0) {
    const waiting: Array<[string, BlobRef]> = [];
    for (const [path, ref] of toFetch.splice(0)) {
      if (host.holds === undefined || (await host.holds(ref).catch(() => false))) await fetchInto(path, ref);
      else waiting.push([path, ref]);
    }
    const next = waiting.shift();
    if (next !== undefined) await fetchInto(...next);
    toFetch.push(...waiting);
  }

  for (const [path, ref] of unchanged) {
    try {
      const now = await host.storeAgain!(ref, path);
      if (typeof now === 'number') result.againInMs = Math.min(result.againInMs ?? now, now);
      if (now !== true) continue;
      const stored = await host.writeChunks(fileChunks(placeOf(path), false), { id: ref.id, size: ref.size }, path);
      result.storedAgain.push({ path, ref: ref.contentType === undefined ? stored : { ...stored, contentType: ref.contentType } });
    } catch {
      /* changed while it was read, or no key yet: a later pass */
    }
  }

  // What the log has dropped, now that nothing wants its content.
  for (const [path, id] of leftovers) {
    // Changed here since it was read, while this waited for others: the next pass takes it as the edit it is.
    const known = host.hashes.get(path);
    const now = await stat(placeOf(path)).catch(() => null);
    if (now !== null && known !== undefined && (now.size !== known.size || now.mtimeMs !== known.mtimeMs)) continue;
    // Deleted, and not moved: this may be the last copy anyone has. It's the app's to take away, and until it has, each
    // pass says so. One that was erased goes for good. What a single-file table is unpacked to is no file of the person's.
    const erased = input.erasedIn?.some((table) => path.startsWith(`${table}/`));
    if (input.discards && !erased && !liveIds.has(id) && placeOf(path) === `${host.folder}/${path}`) {
      state.held[path] = id;
      result.toDiscard!.push(path);
      continue;
    }
    await unlink(placeOf(path)).catch(() => {});
    await removeEmptied(path, placeOf);
    host.hashes.delete(path);
    delete state.held[path];
    release(state, path, id);
    changedAt(path);
    result.removed++;
  }

  // Fingerprints of the files on disk now: what was fetched or renamed is on disk too.
  const onDisk = new Set(present.keys());
  for (const path of Object.keys(state.held)) onDisk.add(path);
  for (const path of leftovers.keys()) onDisk.delete(path);
  const hashes = hashesOf(host.hashes, onDisk);
  const hashesNow = JSON.stringify(hashes);
  if (JSON.stringify(state) !== before || hashesNow !== hashesBefore) {
    try {
      await saveState(memory, state, hashes);
      memory.savedHashes = hashesNow;
    } catch {
      /* in memory still, and saved by the next pass that changes anything */
    }
  }
  return result;
}
