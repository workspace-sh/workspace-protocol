// A table's attachments, kept as values (values.ts) rather than in a blob log,
// so that one can be erased with the row it belongs to. The log never says
// what one is called either: whoever records it puts that in a value too.
//
// Every other file is a blob (blobs.ts), and stays as long as the log does.

import { sha256Stream } from '@workspace.sh/p2p-runtime';

import { BlobIntegrityError, BlobSizeError, MAX_BLOB_BYTES, type BlobRef } from './blobs.ts';
import type { ValueRef, ValueState } from './values-types.ts';

/** How much of a file one value holds: under the most a value may be, so a large file is read and sent in parts. */
const PART_BYTES = 960 * 1024;

/** The `.table` an attachment's path is in, or null for any other path. */
export function tableOfAttachment(path: string): string | null {
  const segments = path.split('/');
  const at = segments.findIndex((s) => s.toLowerCase().endsWith('.table'));
  const attachment = at !== -1 && segments[at + 1] === 'tables' && segments[at + 3] === 'attachments' && segments.length > at + 4;
  return attachment ? segments.slice(0, at + 1).join('/') : null;
}

async function* parts(source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  let held: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of source) {
    if (size + chunk.byteLength > PART_BYTES && size > 0) {
      yield joined(held, size);
      held = [];
      size = 0;
    }
    // A chunk may be reused by its reader once the next is asked for.
    held.push(chunk.slice());
    size += chunk.byteLength;
  }
  if (size > 0) yield joined(held, size);
}

function joined(chunks: readonly Uint8Array[], size: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** Keep a file as values. `forget` lets go of those put when it turns out not to be the file that was named. */
export async function writeFileValues(
  source: AsyncIterable<Uint8Array>,
  expected: { id: string; size: number },
  put: (part: Uint8Array) => Promise<ValueRef>,
  forget: (refs: readonly ValueRef[]) => Promise<void>,
): Promise<BlobRef> {
  if (expected.size > MAX_BLOB_BYTES) throw new BlobSizeError(expected.size);
  const hash = sha256Stream();
  const values: ValueRef[] = [];
  let size = 0;
  try {
    for await (const part of parts(source)) {
      size += part.byteLength;
      if (size > expected.size) throw new BlobIntegrityError(expected.id, 'content longer than declared size');
      hash.update(part);
      values.push(await put(part));
    }
    const actual = hash.digestHex();
    if (size !== expected.size || actual !== expected.id) throw new BlobIntegrityError(expected.id, actual);
  } catch (e) {
    await forget(values);
    throw e;
  }
  return { v: 1, id: expected.id, size, chunks: [], values };
}

/** Read a file kept as values, a part at a time. As `readBlobChunks`: its hash is checked last, and it isn't good until then. */
export async function* readFileValues(ref: BlobRef, read: (value: ValueRef) => Promise<ValueState>): AsyncGenerator<Uint8Array> {
  if (ref.size > MAX_BLOB_BYTES) throw new BlobSizeError(ref.size);
  const hash = sha256Stream();
  let size = 0;
  for (const value of ref.values ?? []) {
    const now = await read(value);
    if (now.state !== 'here') throw new Error(`the file’s content is ${now.state}`);
    size += now.bytes.byteLength;
    if (size > ref.size) throw new BlobIntegrityError(ref.id, 'content longer than declared size');
    hash.update(now.bytes);
    yield now.bytes;
  }
  const actual = hash.digestHex();
  if (size !== ref.size || actual !== ref.id) throw new BlobIntegrityError(ref.id, actual);
}
