// A record of an admin's device, waited for: what is asked to be saved is saved, whatever is being written already.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { AdminRecord, disk } from '../src/admin-records.ts';

test('whoever waits has what it was when they asked on the disk, and a failure is tried again', async (t) => {
  const write = disk.write;
  t.after(() => void (disk.write = write));
  const quiet = console.warn;
  t.after(() => void (console.warn = quiet));
  console.warn = () => {};

  let holds = 0;
  let there = -1;
  let writes = 0;
  let let_go: () => void = () => {};
  disk.write = async (_path, text) => {
    writes++;
    await new Promise<void>((r) => (let_go = r));
    there = JSON.parse(text) as number;
  };
  const record = new AdminRecord('/x', () => holds, 'it');
  await record.saved();
  assert.equal(writes, 0, 'nothing has changed');

  const change = (to: number) => ((holds = to), record.changed(), record.saved());
  const first = change(1);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(writes, 1);
  // Changed while that is written: not what is being written.
  const second = change(2);
  let_go();
  while (writes < 2) await Promise.resolve();
  let_go();
  await Promise.all([first, second]);
  assert.deepEqual([there, writes], [2, 2]);

  // And just as one ends.
  const third = change(3).then(() => change(4));
  for (const n of [3, 4]) {
    while (writes < n) await Promise.resolve();
    let_go();
  }
  await third;
  assert.deepEqual([there, writes], [4, 4]);

  disk.write = async () => Promise.reject(new Error('no room'));
  await assert.rejects(change(5), /no room/);
  await assert.rejects(record.saved(), /no room/);
  disk.write = async (_path, text) => void (there = JSON.parse(text) as number);
  await record.saved();
  assert.equal(there, 5);

  disk.write = async () => assert.fail('no storage of its own');
  await new AdminRecord(null, () => 1, 'none').saved();
});
