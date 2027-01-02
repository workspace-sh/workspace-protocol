// A device killed as a block is written to the disk: reopened, it has that
// block once, or not at all (workspace-protocol's whole-commits.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('helpers/killed-writer.ts', import.meta.url));
const run = (...args: string[]) =>
  spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', script, ...args], { encoding: 'utf8', timeout: 30_000 });

test('a device killed as a block is written has it once when it opens again', t => {
  const store = mkdtempSync(join(tmpdir(), 'whole-commits-'));
  t.after(() => rmSync(store, { recursive: true, force: true }));
  const killed = run(store, 'write');
  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
  const again = run(store, killed.stdout);
  assert.equal(again.stdout, 'a,b,c,d', again.stderr);
});
