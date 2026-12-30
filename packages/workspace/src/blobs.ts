// Binary content for a workspace.
//
// `workspace-format.md`: "Unknown file types are recorded as opaque blobs and
// sync to peers byte-for-byte." Until now the document log could carry only
// strings, so a canvas synced to a peer without its images and rendered the
// broken-image placeholder — which the renderer does faithfully (#234).
//
// ## Why blobs get their own log
//
// This was the open question in #234, and the code answers it. `entries()`
// fetches, decrypts and returns EVERY block in the data log, and the store
// calls it on every `change` event. Put a 10 MB image in that log and every
// refresh on every peer becomes 10 MB of fetch-and-decrypt, forever.
//
// So blob bytes go in a separate log named in `manifest.logs` — which is a
// map precisely so a workspace can name more than one — and the data log
// keeps only small references. Fetching a blob is then something the app
// chooses to do, rather than something every peer pays for on every change.
//
// ## Why not Hyperblobs
//
// It is the ecosystem's purpose-built answer and it was the first thing
// checked. It wants a raw Hypercore, whereas every log here is wrapped by
// `encryptedLog` — composition over the `Log` interface, which is what gives
// tier-gated content its encryption. Using Hyperblobs would mean handing it
// the unwrapped core and writing blob bytes in the clear, or reimplementing
// the sealing inside it. Chunking over the existing `Log` is both smaller
// than that and keeps encryption a property of the abstraction rather than
// something each caller remembers.
//
// ## Format
//
// A blob is split into fixed-size chunks, each appended as one block. The
// reference returned carries the chunk indices, so reading is direct — no
// scan, no index block, no lookup table. The reference is what the document
// log stores: about 5 bytes per chunk, so 19 KiB for a 256 MiB file.

import type { ValueRef } from './values-types.ts';
import { sha256Hex, sha256Stream } from '@workspace.sh/p2p-runtime';
import type { Log } from '@workspace.sh/p2p-runtime';

/**
 * 64 KiB. Small enough that a partial fetch is cheap and a chunk fits
 * comfortably in a Hypercore block after seal overhead; large enough that a
 * typical image is a handful of blocks rather than hundreds.
 */
export const CHUNK_BYTES = 64 * 1024;

/**
 * 256 MiB. Memory no longer sets this: a file moves through in chunks, and on
 * a Mac under Node the peak while storing stayed between 90 and 165 MiB above
 * the start for files from 64 MiB to 1 GiB. What a large file still costs is
 * proportional to its size and paid by every device: it is held twice (the log
 * and the folder's transport form, one file per chunk), every open replays
 * that transport form (2.2 to 3.1 s for 256 MiB on that Mac, 9.2 s for 1 GiB,
 * and a phone will be slower), and its reference, which lists each chunk, is
 * re-read on every pass (19 KiB at 256 MiB, 85 KiB at 1 GiB). Raise it when
 * replay no longer grows with the log, not by default.
 */
export const MAX_BLOB_BYTES = 256 * 1024 * 1024;

/**
 * A pointer to blob content, small enough to live in a document entry.
 *
 * `id` is the SHA-256 of the content, hex-encoded. Content addressing gives
 * integrity checking (verified on read) and makes deduplication possible
 * without a format change.
 */
export interface BlobRef {
  /** Format version for the reference itself. */
  v: 1;
  /** SHA-256 of the content, hex. */
  id: string;
  /** Byte length of the content. */
  size: number;
  /** Indices of this blob's chunks in the blob log, in order. */
  chunks: number[];
  /**
   * Media type, when the writer knows it. Advisory: it tells a viewer how to
   * render without sniffing, and is not trusted for anything security-bearing.
   */
  contentType?: string;
  /**
   * The blob log it is in, hex, when that isn't the manifest's: each writer
   * of a multi-writer workspace writes to its own.
   */
  log?: string;
  /** Where its content is when it isn't in a blob log at all: a table's attachment, whose parts can be erased (file-values.ts). */
  values?: ValueRef[];
}

export class BlobSizeError extends Error {
  constructor(size: number) {
    super(
      `file is ${formatBytes(size)}, which is over the ${formatBytes(MAX_BLOB_BYTES)} limit ` +
        `for workspace content — every peer downloads it in full, so large media ` +
        `should be linked rather than embedded`,
    );
    this.name = 'BlobSizeError';
  }
}

export class BlobIntegrityError extends Error {
  constructor(expected: string, actual: string) {
    super(`blob content does not match its hash (expected ${expected}, got ${actual})`);
    this.name = 'BlobIntegrityError';
  }
}

/** Human-readable byte size, for messages a user will read. */
function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${Math.round((n / (1024 * 1024)) * 10) / 10} MB`;
}

/**
 * Append `content` to `log` as chunks and return a reference to it.
 *
 * `seen` is an optional content-hash → reference cache. Passing one
 * deduplicates repeat writes of identical content — the same image dropped
 * into three canvases costs one copy. It is per-instance and therefore
 * per-session; durable deduplication needs an index of what the log already
 * holds, which is a separate piece of work and needs no format change,
 * because the hash is already in the reference.
 */
export async function writeBlob(
  log: Log,
  content: Uint8Array,
  options: {contentType?: string; seen?: Map<string, BlobRef>} = {},
): Promise<BlobRef> {
  if (content.byteLength > MAX_BLOB_BYTES) throw new BlobSizeError(content.byteLength);

  const id = sha256Hex(content);
  const cached = options.seen?.get(id);
  if (cached) return cached;

  const chunks: number[] = [];
  // A zero-length blob writes no chunks; `chunks: []` round-trips correctly
  // and costs nothing, which beats special-casing empty files at every reader.
  for (let offset = 0; offset < content.byteLength; offset += CHUNK_BYTES) {
    const end = Math.min(offset + CHUNK_BYTES, content.byteLength);
    // `subarray` shares memory rather than copying; the log serialises the
    // bytes on append, so no copy is needed here.
    chunks.push(await log.append(content.subarray(offset, end)) - 1);
  }

  const ref: BlobRef = {
    v: 1,
    id,
    size: content.byteLength,
    chunks,
    ...(options.contentType === undefined ? {} : {contentType: options.contentType}),
  };
  options.seen?.set(id, ref);
  return ref;
}

/**
 * Read the content a reference points at.
 *
 * Verifies the content against the reference's hash and throws on a mismatch.
 * The bytes arrive from a peer, so "these are the bytes that were written" is
 * a claim worth checking rather than assuming — and content addressing makes
 * the check free.
 */
export async function readBlob(log: Log, ref: BlobRef): Promise<Uint8Array> {
  const out = new Uint8Array(ref.size);
  let offset = 0;
  for (const index of ref.chunks) {
    const chunk = await log.get(index);
    if (offset + chunk.byteLength > ref.size) {
      // A chunk longer than the reference claims means the reference and the
      // log disagree; truncating silently would hand back plausible garbage.
      throw new BlobIntegrityError(ref.id, 'content longer than declared size');
    }
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (offset !== ref.size) {
    throw new BlobIntegrityError(ref.id, `content shorter than declared size (${offset}/${ref.size})`);
  }

  const actual = sha256Hex(out);
  if (actual !== ref.id) throw new BlobIntegrityError(ref.id, actual);
  return out;
}

/**
 * Append content that arrives a chunk at a time, for a file too large to hold.
 *
 * The caller hashed the file first, so identical content costs nothing. It is
 * hashed again as it is appended: a file that changed in between has written
 * chunks no reference will ever name, which wastes them and harms nothing, and
 * this throws rather than return a reference to content that never existed.
 * `source` must yield `CHUNK_BYTES` at a time, and fresh memory each time.
 */
export async function writeBlobChunks(
  log: Log,
  source: AsyncIterable<Uint8Array>,
  expected: {id: string; size: number},
  options: {contentType?: string; seen?: Map<string, BlobRef>} = {},
): Promise<BlobRef> {
  if (expected.size > MAX_BLOB_BYTES) throw new BlobSizeError(expected.size);
  const cached = options.seen?.get(expected.id);
  if (cached) return cached;

  const hash = sha256Stream();
  const chunks: number[] = [];
  let size = 0;
  for await (const chunk of source) {
    size += chunk.byteLength;
    if (size > expected.size) throw new BlobIntegrityError(expected.id, 'content longer than declared size');
    hash.update(chunk);
    chunks.push(await log.append(chunk) - 1);
  }
  if (size !== expected.size) {
    throw new BlobIntegrityError(expected.id, `content shorter than declared size (${size}/${expected.size})`);
  }
  const actual = hash.digestHex();
  if (actual !== expected.id) throw new BlobIntegrityError(expected.id, actual);

  const ref: BlobRef = {
    v: 1,
    id: expected.id,
    size,
    chunks,
    ...(options.contentType === undefined ? {} : {contentType: options.contentType}),
  };
  options.seen?.set(expected.id, ref);
  return ref;
}

/**
 * Read a blob a chunk at a time. The last step checks the hash and throws on a
 * mismatch, so a caller must not treat the content as good until the iteration
 * has finished. `stallMs` limits the wait for any one chunk rather than the
 * whole read, as a large file on a slow connection is not a stuck one.
 */
export async function* readBlobChunks(
  log: Log,
  ref: BlobRef,
  options: {stallMs?: number} = {},
): AsyncGenerator<Uint8Array> {
  if (ref.size > MAX_BLOB_BYTES) throw new BlobSizeError(ref.size);
  const hash = sha256Stream();
  let offset = 0;
  for (const index of ref.chunks) {
    const chunk = await withinStall(log.get(index), options.stallMs);
    offset += chunk.byteLength;
    if (offset > ref.size) throw new BlobIntegrityError(ref.id, 'content longer than declared size');
    hash.update(chunk);
    yield chunk;
  }
  if (offset !== ref.size) {
    throw new BlobIntegrityError(ref.id, `content shorter than declared size (${offset}/${ref.size})`);
  }
  const actual = hash.digestHex();
  if (actual !== ref.id) throw new BlobIntegrityError(ref.id, actual);
}

function withinStall<T>(work: Promise<T>, ms: number | undefined): Promise<T> {
  if (ms === undefined) return work;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no peer has it yet')), ms);
    work.then(
      value => (clearTimeout(timer), resolve(value)),
      error => (clearTimeout(timer), reject(error)),
    );
  });
}

/** Whether `value` is a well-formed blob reference. */
export function isBlobRef(value: unknown): value is BlobRef {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    r.v === 1 &&
    typeof r.id === 'string' &&
    r.id.length > 0 &&
    typeof r.size === 'number' &&
    Number.isFinite(r.size) &&
    r.size >= 0 &&
    Array.isArray(r.chunks) &&
    r.chunks.every(c => typeof c === 'number' && Number.isInteger(c) && c >= 0)
  );
}
