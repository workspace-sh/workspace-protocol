// A base whose views can't be brought up to date with the blocks here alone:
// bringing it up to date ends, with nobody there, and the rest is applied when
// somebody is. A workspace meets others only once it has opened, and it opens
// by bringing its base up to date (workspace-protocol#333).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('helpers/cut-off.ts', import.meta.url));
const run = (...args: string[]) => {
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', script, ...args], { encoding: 'utf8', timeout: 30_000 });
  return { said: r.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as unknown), signal: r.signal, stderr: r.stderr };
};

for (const [name, how, applied] of [
  ['a device cut off as it caught up', undefined, 2],
  ['a device whose views have to be put right from a peer’s', 'mismatched', 2],
] as const) {
  test(`${name} is brought up to date as far as it can be, with nobody there`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'base-offline-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const made = run(dir, 'make', ...(how === undefined ? [] : [how]));
    assert.equal(made.signal, 'SIGKILL', made.stderr);
    const key = made.said[0] as string;
    for (const time of ['first', 'second']) {
      const { said, stderr } = run(dir, key);
      assert.deepEqual(said, [{ updated: true, again: true, length: applied }], `opened the ${time} time: ${stderr}`);
    }
    const { said, stderr } = run(dir, key, 'meets');
    const [first, second] = said[1] as [string[], string[]] | undefined ?? [[], []];
    assert.deepEqual([...second].sort(), ['after', 'before', 'mine-1', 'mine-2', 'mine-3'], `what it wrote is there, once somebody is: ${stderr}`);
    assert.deepEqual(second, first, 'in the same order on both');
  });
}
