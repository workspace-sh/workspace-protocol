// A small file is read whole by whoever reads it, whenever: while it's written, and after an app that was writing it ended.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { inTurnFor, UNFINISHED_PREFIX, writeWhole, writeWholeSync } from '../src/whole-file.ts';

function place(t: { after: (f: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'whole-file-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'record.json');
}
const record = (n: number) => JSON.stringify({ n, filler: 'x'.repeat(200_000) });

/** `code` in a process of its own, with this module as \`w\` and Node's fs as \`fs\`. */
function apart(code: string, env: Record<string, string>) {
  const source = `import * as w from ${JSON.stringify(new URL('../src/whole-file.ts', import.meta.url).href)}; import fs from 'node:fs'; ${code}`;
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', source], { env: { ...process.env, ...env }, stdio: 'inherit' });
  return { child, ended: new Promise<number | null>((resolve) => child.on('close', (status) => resolve(status))) };
}

test('read while another process writes it, it is one record or another, never part of one', async (t) => {
  const at = place(t);
  writeFileSync(at, record(0));
  const { ended } = apart(`for (let n = 1; n <= 150; n++) await w.writeWhole(process.env.AT, JSON.stringify({ n, filler: 'x'.repeat(200000) }));`, { AT: at });
  let done = false;
  void ended.then(() => (done = true));
  let reads = 0;
  const seen = new Set<number>();
  while (!done) {
    seen.add((JSON.parse(readFileSync(at, 'utf8')) as { n: number }).n);
    if (++reads % 20 === 0) await new Promise((r) => setImmediate(r));
  }
  assert.equal(await ended, 0);
  assert.ok(seen.size > 2, `it was read as it changed: ${seen.size}`);
  assert.equal((JSON.parse(readFileSync(at, 'utf8')) as { n: number }).n, 150);
  assert.equal(readdirSync(join(at, '..')).length, 1);
});

test('its writer ended at any step, the old one is there, or the new one', async (t) => {
  for (const sync of [false, true]) {
    for (const step of ['open', 'write', 'sync', 'close', 'rename']) {
      const at = place(t);
      writeFileSync(at, record(0));
      // The process ends as each step is begun: what was asked of the disk before it stands.
      const { ended } = apart(
        `const { step } = process.env;
         const end = () => process.kill(process.pid, 'SIGKILL');
         ${
           sync
             ? `const { syncBuiltinESMExports } = await import('node:module');
                fs[{ open: 'openSync', write: 'writeSync', sync: 'fsyncSync', close: 'closeSync', rename: 'renameSync' }[step]] = end; syncBuiltinESMExports();
                w.writeWholeSync(process.env.AT, JSON.stringify({ n: 1 }));`
             : `const { syncBuiltinESMExports } = await import('node:module');
                const { open } = fs.promises;
                if (step === 'open' || step === 'rename') fs.promises[step] = end;
                else fs.promises.open = async (...asked) => {
                  const file = await open(...asked);
                  const { write } = file;
                  // Half written, where it's the writing.
                  Object.defineProperty(file, step, { value: async (bytes, at, length, to) => (step === 'write' && (await write.call(file, bytes, at, length >> 1, to)), end()) });
                  return file;
                };
                syncBuiltinESMExports();
                await w.writeWhole(process.env.AT, JSON.stringify({ n: 1 }));`
         }`,
        { AT: at, step },
      );
      assert.equal(await ended, null, `${step} ended it`);
      assert.equal((JSON.parse(readFileSync(at, 'utf8')) as { n: number }).n, 0, step);
      for (const name of readdirSync(join(at, '..'))) assert.ok(name === 'record.json' || name.startsWith(UNFINISHED_PREFIX), name);
      // And the next one is written, whatever was left.
      await writeWhole(at, record(2));
      assert.equal((JSON.parse(readFileSync(at, 'utf8')) as { n: number }).n, 2);
    }
  }
});

test('written many times at once, the last asked for stands; read, changed and written in turn, every change does', async (t) => {
  const at = place(t);
  await Promise.all(Array.from({ length: 40 }, (_, n) => writeWhole(at, n % 2 ? record(n) : JSON.stringify({ n }))));
  assert.equal((JSON.parse(readFileSync(at, 'utf8')) as { n: number }).n, 39);
  await writeWhole(at, '[]');
  const add = (n: number) => inTurnFor(at, async () => writeWhole(at, JSON.stringify([...(JSON.parse(readFileSync(at, 'utf8')) as number[]), n])));
  await Promise.all([1, 2, 3, 4].map(add));
  assert.deepEqual(JSON.parse(readFileSync(at, 'utf8')), [1, 2, 3, 4]);
});

test('one that takes the place of another is read by whoever read that one', async (t) => {
  const at = place(t);
  writeFileSync(at, 'before');
  chmodSync(at, 0o640);
  await writeWhole(at, 'after');
  assert.equal(statSync(at).mode & 0o777, 0o640);
  chmodSync(at, 0o664);
  writeWholeSync(at, 'again');
  assert.deepEqual([statSync(at).mode & 0o777, readFileSync(at, 'utf8')], [0o664, 'again']);
});

test('a seed is made once, and for its owner alone', async (t) => {
  const at = place(t);
  writeWholeSync(at, new Uint8Array([1, 2]), { mode: 0o600, fresh: true });
  assert.equal(statSync(at).mode & 0o777, 0o600);
  assert.throws(() => writeWholeSync(at, new Uint8Array([3]), { fresh: true }), { code: 'EEXIST' });
  await assert.rejects(writeWhole(at, 'other', { fresh: true }), { code: 'EEXIST' });
  assert.deepEqual([...readFileSync(at)], [1, 2]);
  assert.equal(readdirSync(join(at, '..')).length, 1);
  await writeWhole(join(at, '..', 'in', 'a', 'folder.json'), '{}', { folder: true });
});
