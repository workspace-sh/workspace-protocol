// Looking for a known value in every byte a store or a folder keeps.

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

async function files(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true }).catch(() => []);
  return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

/** The files under `dirs` holding any 24 bytes in a row of `value`, looked for at every 200th byte of it. */
export async function filesHolding(value: Uint8Array, ...dirs: string[]): Promise<string[]> {
  const needles: Buffer[] = [];
  for (let at = 0; at + 24 <= value.byteLength; at += 200) needles.push(Buffer.from(value.subarray(at, at + 24)));
  const out: string[] = [];
  let looked = 0;
  for (const dir of dirs) {
    for (const file of await files(dir)) {
      // RocksDB may be deleting a file it has just replaced.
      const bytes = await readFile(file).catch(() => null);
      if (bytes === null) continue;
      looked++;
      if (needles.some((n) => bytes.includes(n))) out.push(file);
    }
  }
  if (looked === 0) throw new Error('there was nothing to look through');
  return out;
}
