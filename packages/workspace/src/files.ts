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

import { mkdir, open, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from 'fs/promises';

import b4a from 'b4a';
import { sha256Stream } from '@workspace.sh/p2p-runtime';

import { CHUNK_BYTES, MAX_BLOB_BYTES, type BlobRef } from './blobs.ts';
import type { ConflictChoice, FileConflict, SyncFilesInput, SyncFilesResult, TrackedFile } from './files-types.ts';
import { actionFileOf, isReadableAction, namesAction } from './named-actions.ts';
import { isWatchablePath } from './paths.ts';

export type { ConflictChoice, FileConflict, SyncFilesInput, SyncFilesResult, TrackedFile };

/** What this device knows of its own folder, kept across restarts. */
interface FileState {
  /** The version of each file this device has had in place. */
  held: Record<string, string>;
  /** Versions this device has seen leave a path, so their return reads as a restore. */
  released: Record<string, string[]>;
  /** Which folder all this is about (`folderMark`): another made in its place starts with nothing held. */
  folder?: string;
  /** Changes held for the person to resolve, by action file. */
  conflicts?: Record<string, FileConflict>;
  /** What the person chose for each, until a pass has done it. */
  decisions?: Record<string, ConflictChoice>;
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
/** An action file is small: one larger than this isn't read to see whether it's broken. */
const ACTION_BYTES = 1024 * 1024;
const TEMPORARY_PREFIX = '.tmp-';

/** Whether this path could hold a shared file: content, not hidden, and not a `.table`. */
export function isSharedFilePath(path: string, textExtensions: readonly string[]): boolean {
  if (!isWatchablePath(path)) return false;
  const segments = path.split('/');
  if (segments.some(s => s === '..' || s === '.' || s === '' || s.startsWith('.'))) return false;
  const table = segments.findIndex(s => s.toLowerCase().endsWith('.table'));
  if (table !== -1 && !(segments[table + 1] === 'tables' && segments[table + 3] === 'attachments' && segments.length > table + 4)) {
    return false;
  }
  if (table !== -1) return true;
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
      names = await readdir(at === '' ? root : placeIn(root, scan.unpacked, at));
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
        state = { held: saved.held, released: saved.released ?? {}, conflicts: saved.conflicts ?? {}, decisions: saved.decisions ?? {} };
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
  const dir = memory.path.slice(0, memory.path.lastIndexOf('/'));
  await mkdir(dir, { recursive: true });
  const temporary = `${memory.path}.tmp`;
  await writeFile(temporary, JSON.stringify({ v: 1, ...state, hashes }));
  await rename(temporary, memory.path);
}

/** The document naming the action file at `path`, or null: any other file, no such document here, or one that doesn't name it. */
async function namingDocument(path: string, placeOf: (path: string) => string): Promise<string | null> {
  const action = actionFileOf(path);
  if (action === null) return null;
  let documents: string[];
  if (Array.isArray(action.documents)) documents = action.documents;
  else {
    const bundle = action.documents.textIn;
    const names = await readdir(placeOf(bundle)).catch(() => [] as string[]);
    documents = names.filter((name) => /^text\.[^.]+$/i.test(name)).map((name) => `${bundle}/${name}`);
  }
  for (const document of documents) {
    try {
      // Evicted to iCloud: what it says can't be known, so it is taken to name it.
      const st = await stat(placeOf(document));
      if (st.size > 0 && st.blocks === 0) return document;
      if (namesAction(await readFile(placeOf(document), 'utf8'), action.id)) return document;
    } catch (e) {
      // Not there names nothing; there and unreadable is left alone, as if it did.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return document;
    }
  }
  return null;
}

/** Whether `chunks`, an action file's content, can be read. Too large to look at counts as readable. */
async function readableChunks(chunks: AsyncIterable<Uint8Array>): Promise<boolean> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of chunks) {
    size += chunk.byteLength;
    if (size > ACTION_BYTES) return true;
    parts.push(b4a.from(chunk));
  }
  return isReadableAction(b4a.concat(parts));
}

/** The changes a workspace is holding for the person. */
export async function fileConflicts(folder: string, memory: FileMemory, hashes: FilesHost['hashes']): Promise<FileConflict[]> {
  const state = await loadState(memory, hashes, folder);
  return Object.values(state.conflicts ?? {}).sort((a, b) => a.path.localeCompare(b.path));
}

/** Say what to do with a held change. The next file pass does it. */
export async function resolveFileConflict(
  folder: string,
  memory: FileMemory,
  hashes: FilesHost['hashes'],
  path: string,
  choice: ConflictChoice,
): Promise<void> {
  const state = await loadState(memory, hashes, folder);
  if (state.conflicts?.[path] === undefined) throw new Error(`nothing is held for ${path}`);
  if (choice !== 'put-back' && choice !== 'remove') throw new Error(`a conflict is resolved by put-back or remove, not ${String(choice)}`);
  state.decisions = { ...state.decisions, [path]: choice };
  await saveState(memory, state, hashesOf(hashes, Object.keys(state.held)));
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
  const result: SyncFilesResult = { added: [], storedAgain: [], moved: [], deleted: [], fetched: 0, removed: 0, pending: 0, tooLarge: [], packedTables: [], changedTables: [], conflicts: [] };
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

  // Changes held for the person, found afresh each pass: one the document no
  // longer names, or that was put right by hand, is simply no longer held.
  const wasHeld = state.conflicts ?? {};
  const decisions = { ...state.decisions };
  const conflicts: Record<string, FileConflict> = {};
  const hold = (path: string, document: string, kind: FileConflict['kind'], from: FileConflict['from']): void => {
    conflicts[path] = { path, document, kind, from };
    // Looked at once more: a document's own write may still be on its way to the folder.
    if (wasHeld[path] === undefined) result.againInMs = Math.min(result.againInMs ?? ABSENCE_CONFIRM_MS, ABSENCE_CONFIRM_MS);
  };
  for (const [path, held] of Object.entries(wasHeld)) if (isUnsure(path, unsure)) conflicts[path] = held;
  for (const [path, choice] of Object.entries(decisions)) {
    if (present.has(path) || wasHeld[path] === undefined) continue;
    // Put back: as one this device never had, so it is fetched. Removed: no need to see it missing twice.
    if (choice === 'put-back') delete state.held[path];
    else memory.absentSince.set(path, 0);
  }

  /** A change the person wants undone, or kept in the log for everyone: the file here, stored and recorded again. */
  const putIntoLog = async (path: string, id: string): Promise<void> => {
    const stored = await host.writeChunks(fileChunks(placeOf(path), false), { id, size: host.hashes.get(path)?.size ?? 0 }, path);
    result.added.push({ path, ref: stored });
    state.held[path] = id;
  };
  const removeHere = async (path: string, id: string): Promise<void> => {
    await unlink(placeOf(path)).catch(() => {});
    await removeEmptied(path, placeOf);
    host.hashes.delete(path);
    delete state.held[path];
    release(state, path, id);
    result.removed++;
  };

  // Files the log no longer has and this device no longer does either: done
  // with, and remembered as let go in case the same content comes back.
  for (const [path, id] of Object.entries(state.held)) {
    if (live.has(path) || present.has(path) || isUnsure(path, unsure)) continue;
    delete state.held[path];
    release(state, path, id);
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
      // An action its document still names hasn't moved, as far as the document can tell.
      if ((await namingDocument(path, placeOf)) !== null) continue;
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
        // An edit from elsewhere that would leave a named action unreadable doesn't replace it.
        const document = host.canWrite && state.held[path] === id ? await namingDocument(path, placeOf) : null;
        if (document !== null && !(await readableChunks(host.readChunks(ref, CHUNK_STALL_MS)).catch(() => true))) {
          const choice = decisions[path];
          if (choice === 'put-back') await putIntoLog(path, id).catch(() => hold(path, document, 'unreadable', 'elsewhere'));
          else if (choice === 'remove') {
            await removeHere(path, id);
            result.deleted.push(path);
          } else hold(path, document, 'unreadable', 'elsewhere');
          continue;
        }
        await fetchInto(path, ref);
        continue;
      }
      const wanted = state.released[path]?.includes(id) === true || [...missing.values()].includes(id);
      if (!wanted || !host.canWrite) {
        leftovers.set(path, id);
        continue;
      }
    }
    if (!host.canWrite) continue;

    // An edit made outside the app that leaves a named action unreadable isn't shared.
    if (ref !== undefined) {
      const document = await namingDocument(path, placeOf);
      if (document !== null && !(await readableChunks(fileChunks(placeOf(path), true)).catch(() => true))) {
        const choice = decisions[path];
        if (choice === 'put-back') await fetchInto(path, ref);
        else if (choice === 'remove') {
          await removeHere(path, id);
          result.deleted.push(path);
        } else hold(path, document, 'unreadable', 'here');
        continue;
      }
    }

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

  // A removal from elsewhere of an action a document here still names leaves the file, until the person says.
  for (const [path, id] of [...leftovers]) {
    if (!host.canWrite || live.has(path) || state.held[path] !== id) continue;
    const document = await namingDocument(path, placeOf);
    if (document === null) continue;
    const choice = decisions[path];
    if (choice === 'remove') continue;
    leftovers.delete(path);
    if (choice === 'put-back') await putIntoLog(path, id).catch(() => hold(path, document, 'removed', 'elsewhere'));
    else hold(path, document, 'removed', 'elsewhere');
  }

  for (const [path, ref] of live) {
    if (present.has(path) || isUnsure(path, unsure) || !isSharedFilePath(path, input.textExtensions)) continue;
    if (missing.has(path)) {
      // Seen missing twice, some time apart, before the whole group is told.
      const since = memory.absentSince.get(path);
      const document = decisions[path] === 'remove' ? null : await namingDocument(path, placeOf);
      // A named action already held stays held, across launches too.
      if (document !== null && wasHeld[path]?.from === 'here') hold(path, document, 'removed', 'here');
      else if (since === undefined) {
        memory.absentSince.set(path, now);
        if (document !== null) result.againInMs = Math.min(result.againInMs ?? ABSENCE_CONFIRM_MS, ABSENCE_CONFIRM_MS);
      } else if (now - since >= ABSENCE_CONFIRM_MS) {
        if (document !== null) hold(path, document, 'removed', 'here');
        else {
          result.deleted.push(path);
          memory.absentSince.delete(path);
        }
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
    await unlink(placeOf(path)).catch(() => {});
    await removeEmptied(path, placeOf);
    host.hashes.delete(path);
    delete state.held[path];
    release(state, path, id);
    changedAt(path);
    result.removed++;
  }

  state.conflicts = conflicts;
  result.conflicts = Object.values(conflicts);
  // Those chosen before this pass began are done with; one chosen while it ran waits for the next.
  for (const [path, choice] of Object.entries(decisions)) if (state.decisions?.[path] === choice) delete state.decisions[path];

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
