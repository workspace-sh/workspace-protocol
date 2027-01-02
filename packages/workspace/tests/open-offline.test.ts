// A workspace on a device that lost its connection as it caught up opens with
// nobody there, each time, and says what it always has; what the device wrote
// is in the log once it meets somebody. It waited for a peer before it joined
// the network, so it never opened again (workspace-protocol#333).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('helpers/cut-off-device.ts', import.meta.url));
const run = (...args: string[]) => {
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', script, ...args], { encoding: 'utf8', timeout: 60_000 });
  return { said: r.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as unknown), signal: r.signal, stderr: r.stderr };
};

test('a device cut off as it caught up opens its workspace with nobody there, every time', { timeout: 180_000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'open-offline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const made = run(dir, 'make');
  assert.equal(made.signal, 'SIGKILL', made.stderr);
  for (const time of ['first', 'second']) {
    const { said, stderr } = run(dir, 'open', 'device');
    assert.deepEqual(said, [{ opened: true, writable: true, behind: true, closed: true }], `the ${time} time: ${stderr}`);
  }
  const { said, stderr } = run(dir, 'meet');
  const [owner, device] = (said[0] as [string[], string[]] | undefined) ?? [[], []];
  assert.deepEqual([...device].sort(), ['after', 'before', 'mine-1', 'mine-2', 'mine-3'], `what it wrote is there, once somebody is: ${stderr}`);
  assert.deepEqual(device, owner);
});
