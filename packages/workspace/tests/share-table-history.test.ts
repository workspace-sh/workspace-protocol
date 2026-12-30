// Which file of a table's history a guest's edits go in (src/share/tables.ts).
// Over a real relay: packages/share/tests/tables.test.ts.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { historyFileFor, historyFiles, historyOf } from '../src/share/tables.ts';

test('events go in the last history file, or the next once that has passed 25 MB', () => {
  assert.deepEqual(historyFiles(['0002.ndjson', 'notes.txt', '0001.ndjson', '0001m.ndjson', '0003.ndjson.tmp', '10000.ndjson']), ['0001.ndjson', '0001m.ndjson', '0002.ndjson', '10000.ndjson']);
  assert.equal(historyFileFor([], 0), '0001.ndjson');
  assert.equal(historyFileFor(['0001.ndjson', '0002.ndjson'], 24_999_999), '0002.ndjson');
  assert.equal(historyFileFor(['0001.ndjson', '0002m.ndjson'], 25_000_000), '0003.ndjson');
  assert.equal(historyFileFor(['9999.ndjson'], 25_000_000), '10000.ndjson');
});

test('a table’s history is what is in its history folder, and nothing else by that name', () => {
  const people = 'a/People.table/tables/people';
  assert.equal(historyOf(`${people}/history/0001.ndjson`, 'file'), people);
  assert.equal(historyOf(`${people}/history`, 'folder'), people);
  for (const path of [`${people}/history`, `${people}/history.ndjson`, `${people}/history/x.ndjson`, `${people}/history/0001.ndjson.tmp`, `${people}/attachments/history/0001.ndjson`, 'a/history/0001.ndjson', 'history/0001.ndjson']) {
    assert.equal(historyOf(path, 'file'), null, path);
  }
  assert.equal(historyOf('a/People.table/tables/.hidden/history', 'folder'), null);
});
