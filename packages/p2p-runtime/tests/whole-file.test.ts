// A small file is read whole by whoever reads it, whenever: while it's written, and after an app that was writing it ended.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { clearKept, inTurnFor, keepOldIn, namesIn, settleKept, UNFINISHED_PREFIX, writeWhole, writeWholeSync } from '../src/whole-file.ts';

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

/** A file whose folder takes no other, as one let in by itself. */
function alone(t: Parameters<typeof place>[0]) {
  const root = mkdtempSync(join(tmpdir(), 'whole-file-'));
  const shut = join(root, 'shut');
  mkdirSync(shut);
  const at = join(shut, 'record.json');
  writeFileSync(at, record(0));
  chmodSync(shut, 0o555);
  t.after(() => {
    chmodSync(shut, 0o755);
    rmSync(root, { recursive: true, force: true });
  });
  return { at, shut, kept: join(root, 'kept') };
}

test('where nothing can be put beside it, it’s still saved, and nothing kept of the old one', async (t) => {
  const { at, shut, kept } = alone(t);
  keepOldIn(kept);
  await writeWhole(at, 'longer than '.repeat(40_000));
  assert.equal(readFileSync(at, 'utf8').length, 480_000);
  writeWholeSync(at, 'short');
  assert.equal(readFileSync(at, 'utf8'), 'short');
  assert.deepEqual([readdirSync(shut), readdirSync(kept)], [['record.json'], []]);
  chmodSync(at, 0o444);
  await assert.rejects(writeWhole(at, 'no'), { code: 'EACCES' });
  assert.equal(readFileSync(at, 'utf8'), 'short');
});

test('ended in the middle of that, over and over: whole again once it’s started again', async (t) => {
  const { at, kept } = alone(t);
  const isWhole = () => /^(?:\{"n":\d+,"filler":"x{200000}"\}|(.)\1*)$/.test(readFileSync(at, 'utf8'));
  let cut = 0;
  for (let i = 0; i < 15; i++) {
    const { child, ended } = apart(`w.keepOldIn(process.env.KEPT); for (let n = 0; ; n++) w.writeWholeSync(process.env.AT, String.fromCharCode(97 + n % 26).repeat(2_000_000 + n % 3 * 500_000));`, { AT: at, KEPT: kept });
    await new Promise((r) => setTimeout(r, 120 + i * 9));
    child.kill('SIGKILL');
    await ended;
    if (!isWhole()) cut++;
    keepOldIn(kept);
    assert.ok(isWhole(), `ended ${i}`);
    assert.deepEqual(existsSync(kept) ? readdirSync(kept) : [], []);
  }
  t.diagnostic(`${cut} of 15 were cut short until then`);
});

test('what was cut short is put back, and never what something else has written since', (t) => {
  const { at, kept } = alone(t);
  mkdirSync(kept);
  const cut = (there: string) => {
    for (const [end, text] of [['was', 'the old one'], ['now', 'THE NEW ONE, LONGER'], ['json', JSON.stringify({ path: at, by: 0 })]]) writeFileSync(join(kept, `a.${end}`), text!);
    writeFileSync(at, there);
    keepOldIn(kept);
    return [readFileSync(at, 'utf8'), readdirSync(kept).length];
  };
  assert.deepEqual(cut('THE NEW one, LON'), ['the old one', 0]);
  assert.deepEqual(cut('THE NEW ONE, LONGER'), ['THE NEW ONE, LONGER', 0]);
  assert.deepEqual(cut('their own words'), ['their own words', 0]);
});

test('something was erased in a folder: nothing kept of a table there can bring it back', (t) => {
  const root = join(place(t), '..');
  const [kept, folder] = [join(root, 'kept'), join(root, 'folder')];
  mkdirSync(kept);
  mkdirSync(join(folder, 'People.table'), { recursive: true });
  const [rows, doc] = [join(folder, 'People.table', 'rows.ndjson'), join(folder, 'Trip.md')];
  const cut = (name: string, at: string, by = 0) => {
    writeFileSync(at, 'THE NEW one');
    for (const [end, text] of [['was', 'the old one'], ['now', 'THE NEW ONE'], ['json', JSON.stringify({ path: at, asked: at, by })]]) writeFileSync(join(kept, `${name}.${end}`), text!);
  };
  keepOldIn(kept);
  cut('a', rows);
  assert.deepEqual([clearKept(join(root, 'fold'), '.table'), readdirSync(kept).length], [[], 3], 'another folder’s');
  assert.deepEqual([clearKept(folder, '.table'), readFileSync(rows, 'utf8'), readdirSync(kept)], [[], 'the old one', []], 'here: put back');
  // Another process that runs is writing it.
  cut('a', rows, process.ppid);
  assert.deepEqual([clearKept(folder, '.table'), readdirSync(kept).length], [[{ path: rows, state: 'busy' }], 3]);
  cut('a', rows);
  cut('b', doc);
  renameSync(folder, `${folder}-away`);
  assert.deepEqual(clearKept(folder, '.table'), [{ path: rows, state: 'away' }]);
  assert.deepEqual(readdirSync(kept).sort(), ['a.json', 'b.json', 'b.now', 'b.was'], 'the document’s waits as it was');
  renameSync(`${folder}-away`, folder);
  keepOldIn(kept);
  assert.deepEqual([readFileSync(rows, 'utf8'), readFileSync(doc, 'utf8')], ['THE NEW one', 'the old one']);
  assert.deepEqual(clearKept(folder, '.table'), [{ path: rows, state: 'torn' }]);
  // Written whole, or said to be.
  cut('a', rows);
  settleKept(rows);
  assert.deepEqual([clearKept(folder, '.table'), readdirSync(kept)], [[], []]);
});

for (const [how, write] of [['writeWhole', writeWhole], ['writeWholeSync', async (path: string, data: string) => writeWholeSync(path, data)]] as const)
  test(`${how}: a file keeps its other names, a link stays one, and what nobody may write isn’t written`, async (t) => {
    const at = place(t);
    const dir = join(at, '..');
    const kept = join(dir, 'kept');
    keepOldIn(kept);
    writeFileSync(at, 'old', { mode: 0o640 });

    linkSync(at, join(dir, 'other name'));
    await write(at, 'new to both');
    assert.deepEqual([readFileSync(join(dir, 'other name'), 'utf8'), statSync(at).nlink, statSync(at).mode & 0o777], ['new to both', 2, 0o640]);
    rmSync(join(dir, 'other name'));

    // Through a link to a link, in another folder: written beside what it leads to, not beside the link.
    mkdirSync(join(dir, 'elsewhere'));
    symlinkSync('../record.json', join(dir, 'elsewhere', 'first'));
    symlinkSync('first', join(dir, 'elsewhere', 'second'));
    chmodSync(join(dir, 'elsewhere'), 0o555);
    await write(join(dir, 'elsewhere', 'second'), 'through it');
    chmodSync(join(dir, 'elsewhere'), 0o755);
    assert.deepEqual([readFileSync(at, 'utf8'), statSync(at).mode & 0o777, readlinkSync(join(dir, 'elsewhere', 'second'))], ['through it', 0o640, 'first']);

    // To nothing yet.
    symlinkSync('made.json', join(dir, 'to none'));
    await write(join(dir, 'to none'), 'made');
    assert.ok(lstatSync(join(dir, 'to none')).isSymbolicLink());
    assert.equal(readFileSync(join(dir, 'made.json'), 'utf8'), 'made');

    chmodSync(at, 0o440);
    await assert.rejects(write(at, 'no'), { code: 'EACCES' });
    assert.deepEqual([readFileSync(at, 'utf8'), statSync(at).mode & 0o777], ['through it', 0o440]);
    assert.deepEqual([readdirSync(dir).sort(), existsSync(kept) ? readdirSync(kept) : []], [['elsewhere', 'kept', 'made.json', 'record.json', 'to none'], []]);
  });

/** A folder whose listings are these, one after the other, and how often it has changed by each look. */
const listing = (lists: string[][], changed: number[], gone: string[] = []) => ({
  list: async () => lists.shift()!,
  changedAt: async (path: string) => {
    if (path === '/f') return changed.shift()!;
    if (gone.some((name) => path === `/f/${name}`)) throw new Error('ENOENT');
    return 0;
  },
});

test('a listing that left out a file as another took its place isn’t believed', async () => {
  assert.deepEqual(await namesIn('/f', listing([['a', 'b']], [1, 1])), ['a', 'b']);
  assert.deepEqual(await namesIn('/f', listing([['a'], ['a', 'b']], [1, 2, 2, 2])), ['a', 'b']);
  // One that was there and isn't any more isn't in it.
  assert.deepEqual(await namesIn('/f', listing([['a', 'b'], ['a']], [1, 2, 2, 2])), ['a']);
});

test('of a folder that goes on changing, all that any listing had is there, but what has gone since', async () => {
  const lists = [['a'], ['a', 'c'], ['b'], ['a'], ['a']];
  assert.deepEqual((await namesIn('/f', listing(lists, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], ['c']))).sort(), ['a', 'b']);
});

test('a folder that isn’t there can’t be listed', async () => {
  await assert.rejects(namesIn('/no/such/folder'), { code: 'ENOENT' });
});
