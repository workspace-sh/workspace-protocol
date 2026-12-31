// What a link gives of a `.table`: what it takes to draw it, and nothing it
// keeps for the people who edit it, over a real relay on this machine
// (docs/network/live-share.md, "What a link gives of a table").

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { startRelayServer } from '../../relay/src/node.ts';
import { connect, type Access, type SharedFiles } from '@workspace.sh/workspace/share';
import { folderFs } from '@workspace.sh/workspace/share/folder';

import { startSharing } from '../src/host.ts';

const relay = await startRelayServer({ limits: { waitMs: 3_000 }, maxPerAddress: 1000 });
after(() => relay.close());

const HISTORY = '{"op":"set","was":"KEPT"}\n';
const HELD = '{"id":"h1","row":{"name":"KEPT"}}\n';
const TABLE = 'notes/Sign ups.table';
const PEOPLE = `${TABLE}/tables/people`;

/** What it takes to draw the table. */
const SHOWN: Record<string, string> = {
  [`${TABLE}/meta.json`]: '{"title":"Sign ups"}\n',
  [`${PEOPLE}/schema.json`]: '{"fields":[{"id":"f-name","name":"name"},{"id":"f-email","name":"email"}]}\n',
  [`${PEOPLE}/views.json`]: '[]\n',
  [`${PEOPLE}/meta.json`]: '{}\n',
  [`${PEOPLE}/agreed.ndjson`]: '{"id":"w1","text":"Write to me."}\n',
  [`${PEOPLE}/rows/0001.ndjson`]: '{"id":"r1"}\n',
  [`${PEOPLE}/cells/0001.ndjson`]: '{"id":"r1","field":"n"}\n',
  [`${PEOPLE}/bodies/ada--r1.md`]: '# Ada\n',
  [`${PEOPLE}/attachments/photo.png`]: 'png',
  [`${TABLE}/tables/old/rows.ndjson`]: '{"id":"o1"}\n',
  [`${TABLE}/tables/old/schema.json`]: '{"fields":[]}\n',
};
/** What it keeps for the people who edit it, and files nobody has said a guest needs. */
const WITHHELD: Record<string, string> = {
  [`${PEOPLE}/history/0001.ndjson`]: '{"op":"set","was":"KEPT first"}\n',
  [`${PEOPLE}/history/0002.ndjson`]: HISTORY,
  [`${PEOPLE}/answers.ndjson`]: '{"id":"r1","received":"2026-10-01","form":"KEPT"}\n',
  [`${PEOPLE}/held.ndjson`]: HELD,
  [`${PEOPLE}/held.ndjson.tmp`]: HELD,
  [`${PEOPLE}/rows/0001.ndjson.orig`]: HELD,
  [`${PEOPLE}/something-new.json`]: HELD,
  [`${PEOPLE}/bodies/notes.txt`]: HELD,
  [`${TABLE}/index.sqlite`]: HELD,
  [`${TABLE}/index.sqlite-wal`]: HELD,
  [`${TABLE}/tables/.people/schema.json`]: HELD,
  [`${PEOPLE}/attachments/Inner.table/tables/t/held.ndjson`]: HELD,
};
/** What was erased: for whoever edits, and nobody else. */
const ERASED: Record<string, string> = {
  [`${PEOPLE}/erased.ndjson`]: '{"id":"e1","row":"gone","on":"2027-01-04","reason":"asked"}\n{"id":"e2","row":"r1","field":"f-email","on":"2027-01-04","reason":"chosen"}\n',
};
/** Tables kept as one file, and one being written: each holds all of a table. */
const PACKED = ['notes/Packed.table', 'notes/Packed.TABLE', 'notes/Export.table.zip', 'notes/Packed.table.tmp', 'notes/Packed.table.share-1-x.tmp'];

const everything = { ...SHOWN, ...WITHHELD, ...ERASED, 'notes/plan.md': 'See [people](Sign%20ups.table#table=people&embed=1)\n', 'notes/pry.md': `![a](<Sign ups.table/tables/people/held.ndjson>) ![b](Packed.table)\n` };

async function shared(paths: string[], access: Access, use: (files: SharedFiles, folder: string, sharing: Awaited<ReturnType<typeof startSharing>>) => Promise<void>): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), 'share-tables-'));
  const write = async (path: string, text: string) => {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), text);
  };
  for (const [path, text] of Object.entries(everything)) await write(path, text);
  // One disk may hold both cases of a name as one file.
  for (const path of PACKED) await write(path, 'PK KEPT');
  const sharing = await startSharing({ seed: new Uint8Array(32).fill(7), relay: relay.url, fs: folderFs(folder), waitMs: 4_000 });
  try {
    const share = await sharing.share({ paths, access, expiresAt: null });
    const files = await connect(share.fragment, { timeoutMs: 8_000, reconnectMs: 2_000 });
    try {
      await use(files, folder, sharing);
    } finally {
      files.close();
    }
  } finally {
    await sharing.close();
    await rm(folder, { recursive: true, force: true });
  }
}

/** Everything a guest can list from `at` down. */
async function listed(files: SharedFiles, at = ''): Promise<string[]> {
  const out: string[] = [];
  for (const { name, directory } of (await files.fs.list(at)) ?? []) {
    const path = at === '' ? name : `${at}/${name}`;
    if (directory) out.push(...(await listed(files, path)));
    else out.push(path);
  }
  return out;
}

/** What each way of asking about a file says, refused counting as nothing. */
async function told(files: SharedFiles, path: string): Promise<unknown[]> {
  const asked = [files.fs.size(path), files.fs.stamp(path), files.fs.readBytes(path), files.fs.readRange(path, 0, 10), files.fs.readHead(path, 10), files.fs.list(path)];
  return Promise.all(asked.map((a) => Promise.resolve(a).catch(() => null)));
}
const NOTHING = [null, null, null, null, null, null];

for (const [what, paths] of [
  ['the table', [TABLE]],
  ['the folder it is in', ['notes']],
  ['a document that embeds it', ['notes/plan.md']],
] as const) {
  test(`a view link to ${what} gives what draws the table, and nothing it keeps for its editors`, async () => {
    await shared([...paths], 'view', async (files) => {
      for (const [path, text] of Object.entries(SHOWN)) assert.equal(await files.fs.readText(path), text, path);
      const seen = (await listed(files)).filter((p) => p.startsWith(`${TABLE}/`));
      assert.deepEqual(seen.sort(), Object.keys(SHOWN).sort());
      for (const path of Object.keys({ ...WITHHELD, ...ERASED })) assert.deepEqual(await told(files, path), NOTHING, path);
      // The same names, written as another file system might take them.
      for (const name of ['HISTORY/0001.ndjson', 'history.ndjson', 'history', 'Answers.ndjson', 'Held.NDJSON', 'held.ndjson.', 'held.ndjson ', './held.ndjson', 'rows/../held.ndjson', 'held.ndjson/', '/held.ndjson']) {
        assert.deepEqual(await told(files, `${PEOPLE}/${name}`), NOTHING, name);
      }
      assert.deepEqual(await told(files, `${TABLE.toUpperCase()}/tables/people/held.ndjson`), NOTHING);
    });
  });
}

test('a link made to a file inside a table gives it only if the table’s own link would', async () => {
  await shared([`${PEOPLE}/held.ndjson`, `${PEOPLE}/schema.json`], 'view', async (files) => {
    assert.deepEqual(await told(files, `${PEOPLE}/held.ndjson`), NOTHING);
    assert.equal(await files.fs.readText(`${PEOPLE}/schema.json`), SHOWN[`${PEOPLE}/schema.json`]);
  });
});

test('a document naming a table’s kept files as pictures gives none of them', async () => {
  await shared(['notes/pry.md'], 'view', async (files) => {
    assert.deepEqual(await told(files, `${PEOPLE}/held.ndjson`), NOTHING);
    assert.deepEqual(await told(files, 'notes/Packed.table'), NOTHING);
  });
});

test('a table kept as one file is listed, and its bytes are not given', async () => {
  await shared(['notes'], 'edit', async (files, folder) => {
    for (const path of PACKED) {
      assert.deepEqual(await told(files, path), NOTHING, path);
      // A `.tmp` never leaves the page that writes it.
      if (!path.endsWith('.tmp')) {
        await assert.rejects(files.fs.writeBytes(path, new Uint8Array([1])), /not part of this share/, path);
        await assert.rejects(files.fs.rename(path, 'notes/mine.bin'), /cannot be moved/, path);
      }
      assert.equal(await readFile(join(folder, path), 'utf8'), 'PK KEPT');
    }
    assert.ok((await files.fs.list('notes'))?.some((e) => e.name === 'Packed.table'));
  });
});

test('an edit link’s save changes the table and leaves what it keeps as it was', async () => {
  await shared([TABLE], 'edit', async (files, folder) => {
    const on = (path: string) => readFile(join(folder, path), 'utf8');
    // As the .table library writes: beside the file, then renamed over it.
    await files.fs.writeText(`${PEOPLE}/rows/0001.ndjson.tmp`, '{"id":"r2"}\n');
    await files.fs.rename(`${PEOPLE}/rows/0001.ndjson.tmp`, `${PEOPLE}/rows/0001.ndjson`);
    assert.equal(await on(`${PEOPLE}/rows/0001.ndjson`), '{"id":"r2"}\n');
    await files.fs.mkdir(`${TABLE}/tables/more/rows`);
    await files.fs.writeText(`${TABLE}/tables/more/schema.json`, '{}');
    await files.fs.writeBytes(`${PEOPLE}/attachments/new.png`, new Uint8Array([1]));
    await files.fs.remove(`${PEOPLE}/bodies/ada--r1.md`);

    for (const path of Object.keys(WITHHELD).filter((p) => !p.includes('/history/') && !p.endsWith('.tmp'))) {
      await assert.rejects(files.fs.writeText(path, 'mine'), /not part of this share/, path);
      await assert.rejects(files.fs.remove(path), /not part of this share/, path);
      await assert.rejects(files.fs.rename(path, `${PEOPLE}/attachments/out.txt`), /not part of this share/, path);
      await assert.rejects(files.fs.rename(`${PEOPLE}/schema.json`, path), /not part of this share/, path);
    }
    for (const path of [`${PEOPLE}/history/0001.ndjson`, `${PEOPLE}/history`, ...Object.keys(ERASED)]) {
      await assert.rejects(files.fs.remove(path), /not part of this share/, path);
      await assert.rejects(files.fs.rename(path, `${PEOPLE}/attachments/out.txt`), /not part of this share|cannot be moved/, path);
      await assert.rejects(files.fs.rename(`${PEOPLE}/schema.json`, path), /not part of this share/, path);
    }
    // A guest erases nothing, and takes back no erasure.
    await assert.rejects(files.fs.writeText(`${PEOPLE}/erased.ndjson`, ''), /not part of this share/);
    await assert.rejects(files.fs.mkdir(`${PEOPLE}/held.ndjson`), /not part of this share/);
    for (const [path, text] of Object.entries({ ...WITHHELD, ...ERASED })) assert.equal(await on(path), text, path);
  });
});

test('no folder of a table, nor the table, is moved by a guest to where its kept files would be given', async () => {
  await shared(['notes'], 'edit', async (files, folder) => {
    for (const [from, to] of [
      [TABLE, 'notes/plain'],
      [TABLE, 'notes/Other.table'],
      [`${TABLE}/tables`, 'notes/plain'],
      [PEOPLE, 'notes/plain'],
      [PEOPLE, `${TABLE}/tables/old/attachments/people`],
      [`${PEOPLE}/`, 'notes/plain'],
    ] as const) {
      await assert.rejects(files.fs.rename(from, to), /cannot be moved|not part of this share/, `${from} -> ${to}`);
    }
    assert.ok((await stat(join(folder, PEOPLE))).isDirectory());
    // A folder that isn't a table's moves as it did, and what is in it is what it was.
    await files.fs.mkdir('notes/sub');
    await files.fs.rename('notes/sub', 'notes/sub 2');
    assert.ok((await stat(join(folder, 'notes/sub 2'))).isDirectory());
  });
});

test('a guest’s edits are added to the table’s last history file, which the guest is never given', async () => {
  await shared([TABLE], 'edit', async (files, folder) => {
    // As the `.table` library adds to a history it sees none of: a folder, and its first file.
    const path = `${PEOPLE}/history/0001.ndjson`;
    const on = (name = '0002.ndjson') => readFile(join(folder, PEOPLE, 'history', name), 'utf8');
    await files.fs.mkdir(`${PEOPLE}/history`);
    assert.equal(await files.fs.list(`${PEOPLE}/history`), null);
    assert.equal(await files.fs.readText(path), null);
    await files.fs.writeText(path, '{"op":"set","n":1}\n');
    assert.equal(await on(), `${HISTORY}{"op":"set","n":1}\n`);
    assert.equal(await on('0001.ndjson'), WITHHELD[path]);
    assert.equal(await files.fs.readText(path), null);
    // Sent again with the one after it, as from a page holding what it wrote: each is there once.
    await files.fs.writeText(path, '{"op":"set","n":1}\n{"op":"set","n":2}');
    assert.equal(await on(), `${HISTORY}{"op":"set","n":1}\n{"op":"set","n":2}\n`);
    await files.fs.writeText(path, '');
    await assert.rejects(files.fs.writeText(path, 'not a line of history\n'), /not a table’s history/);
    await assert.rejects(files.fs.writeText(`${PEOPLE}/history/notes.ndjson`, '{"n":1}\n'), /not part of this share/);
    await assert.rejects(files.fs.writeText(`${PEOPLE}/history.ndjson`, '{"n":1}\n'), /not part of this share/);
    assert.equal(await on(), `${HISTORY}{"op":"set","n":1}\n{"op":"set","n":2}\n`);
    // Two at once, one to a table with no history yet: both are kept.
    await Promise.all([files.fs.writeText(path, '{"n":3}\n'), files.fs.writeText(`${TABLE}/tables/old/history/0001.ndjson`, '{"n":4}\n')]);
    assert.ok((await on()).endsWith('{"n":3}\n'));
    assert.equal(await readFile(join(folder, TABLE, 'tables/old/history/0001.ndjson'), 'utf8'), '{"n":4}\n');
  });
  await shared([TABLE], 'view', async (files) => {
    await assert.rejects(files.fs.writeText(`${PEOPLE}/history/0001.ndjson`, '{"n":1}\n'), /can only view/);
  });
});

test('a guest who edits is given what was erased, so its save can keep to it, and hears when more is', async () => {
  const path = `${PEOPLE}/erased.ndjson`;
  for (const [what, paths] of [['the table', [TABLE]], ['its folder', ['notes']]] as const) {
    await shared([...paths], 'edit', async (files, _folder, sharing) => {
      assert.equal(await files.fs.readText(path), ERASED[path], what);
      assert.ok((await listed(files, PEOPLE)).includes(path));
      const heard: string[] = [];
      files.onChanged((p) => heard.push(p));
      sharing.changed(path);
      sharing.changed(`${PEOPLE}/answers.ndjson`);
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual(heard, [path]);
    });
  }
});

test('a guest who edits a document isn’t given what was erased from the tables it embeds', async () => {
  await shared(['notes/plan.md'], 'edit', async (files) => {
    assert.equal(await files.fs.readText(`${PEOPLE}/rows/0001.ndjson`), SHOWN[`${PEOPLE}/rows/0001.ndjson`]);
    assert.deepEqual(await told(files, `${PEOPLE}/erased.ndjson`), NOTHING);
  });
});

test('what a guest hadn’t heard was erased isn’t brought back by the history it sends', async () => {
  await shared([TABLE], 'edit', async (files, folder) => {
    const lines = [
      { op: 'set', row: 'gone', field: 'name', to: 'KEPT' },
      { op: 'delete', row: 'gone', values: { id: 'gone', name: 'KEPT' } },
      { op: 'set', row: 'r1', field: 'email', to: 'KEPT@example.org' },
      { op: 'set', row: 'r1', field: 'mail', to: 'KEPT@example.org' },
      { op: 'later', row: 'r1', what: 'KEPT' },
      { op: 'delete', row: 'r1', values: { id: 'r1', name: 'Ada', email: 'KEPT@example.org' }, cells: { email: { expr: 'KEPT' }, name: { expr: '(x)' } } },
      { op: 'set', row: 'r1', field: 'email', to: 'new@example.org', 'erased.after': ['e2'] },
      { op: 'set', row: 'r1', field: 'name', to: 'Ada' },
      { op: 'page', row: 'r1', to: 'Text' },
      { op: 'set', row: 'r2', field: 'email', to: 'other@example.org' },
    ];
    await files.fs.writeText(`${PEOPLE}/history/0001.ndjson`, lines.map((l) => JSON.stringify(l)).join('\n'));
    const added = (await readFile(join(folder, PEOPLE, 'history/0002.ndjson'), 'utf8')).slice(HISTORY.length);
    assert.ok(!added.includes('KEPT'));
    assert.deepEqual(added.trim().split('\n').map((l) => JSON.parse(l) as unknown), [
      { op: 'delete', row: 'r1', values: { id: 'r1', name: 'Ada' }, cells: { name: { expr: '(x)' } } },
      ...lines.slice(6),
    ]);
  });
});

test('a guest says what it is saving beside whoever else is, is given back only its own, and takes out only that', async () => {
  const path = `${PEOPLE}/saving.ndjson`;
  const line = (id: string, row: string, to: string) => JSON.stringify({ id, op: 'set', row, field: 'name', to });
  await shared([TABLE], 'edit', async (files, folder) => {
    const there = () => readFile(join(folder, path), 'utf8').then((text) => text.trim().split('\n'), () => null);
    const say = async (...lines: string[]) => {
      await files.fs.writeText(`${path}.tmp`, lines.map((l) => `${l}\n`).join(''));
      await files.fs.rename(`${path}.tmp`, path);
    };
    await writeFile(join(folder, path), `${line('theirs', 'r1', 'KEPT')}\n`);
    assert.equal(await files.fs.readText(path), null, 'another’s isn’t the guest’s to read');
    await say(line('m1', 'r1', 'Ada'), line('m2', 'gone', 'KEPT, and erased since'));
    assert.deepEqual(await there(), [line('theirs', 'r1', 'KEPT'), line('m1', 'r1', 'Ada')]);
    assert.equal(await files.fs.readText(path), `${line('m1', 'r1', 'Ada')}\n`);
    // What it says next is in place of what it said before.
    await say(line('m3', 'r1', 'Bo'));
    assert.deepEqual(await there(), [line('theirs', 'r1', 'KEPT'), line('m3', 'r1', 'Bo')]);
    await files.fs.remove(path);
    assert.deepEqual(await there(), [line('theirs', 'r1', 'KEPT')]);
    assert.equal(await files.fs.readText(path), null);
    assert.ok(!(await listed(files, PEOPLE)).includes(path));
    await assert.rejects(say('not an event'), /not what is being saved/);
    // With nobody else's in it, the file goes with the guest's.
    await rm(join(folder, path));
    await say(line('m4', 'r1', 'Cy'));
    await files.fs.remove(path);
    assert.equal(await there(), null);
  });
  await shared([TABLE], 'view', async (files) => {
    await assert.rejects(files.fs.writeText(path, `${line('m1', 'r1', 'Ada')}\n`), /can only view/);
  });
});

test('a guest isn’t told when a file it isn’t given changes', async () => {
  await shared(['notes'], 'view', async (files, _folder, sharing) => {
    const heard: string[] = [];
    files.onChanged((p) => heard.push(p));
    for (const path of Object.keys({ ...WITHHELD, ...ERASED })) sharing.changed(path);
    sharing.changed(TABLE);
    sharing.changed(`${PEOPLE}/schema.json`);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(heard, [TABLE, `${PEOPLE}/schema.json`]);
  });
});
