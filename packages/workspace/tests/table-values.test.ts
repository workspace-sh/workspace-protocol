// What a table brings to values that nothing else does: answers from members
// who may not write, attachments, and tables that move.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';

import type { SyncFilesResult } from '../src/files-types.ts';
import type { Workspace } from '../src/index.ts';
import { filesHolding, how, meet, meetLogOnly, team, text, until, type Device } from './helpers-values.ts';

const TABLE = 'People.table';
const FORM = { path: TABLE, form: 'signup', definition: { id: 'signup', title: 'Sign up', fields: [{ name: 'name', type: 'string' }] }, senders: { all: true } } as const;
const NAME = 'Grace Brewster Murray Hopper';
const answer = (id: string) => ({ id, form: 'signup', at: '2026-12-20T10:04:05Z', values: { name: NAME, town: 'Arlington' }, information: 'v1' });
const joined = async (d: Device, forms = 1) => until('the form to arrive', async () => (await d.ws.formsFor()).length === forms);

test('a viewer answers a form: the record says the day and where, editors open it, and it can be erased', async (t) => {
  const { owner, join: joinAs } = await team(t);
  const vera = await joinAs('vera', 'viewer');
  const vic = await joinAs('vic', 'viewer');
  const ed = await joinAs('ed', 'editor');
  for (const d of [vera, vic, ed]) meet(owner, d);
  await owner.ws.publishForm(FORM);
  await joined(vera);
  await vera.ws.sendFormEntry({ path: TABLE, form: 'signup', entry: answer('veras-answer-0000001') });

  await until('the editor to open it', async () => (await ed.ws.formEntries(TABLE)).length === 1);
  const [entry] = await ed.ws.formEntries(TABLE);
  assert.deepEqual(entry!.value, answer('veras-answer-0000001'));
  assert.equal(entry!.at % 86_400_000, 0, 'the day');
  assert.deepEqual(entry!.refs.map((r) => r.field), ['name', 'town', null]);
  // Another viewer has it, sealed: it opens nothing, and isn't told.
  const [name] = entry!.refs;
  await until('the other viewer to have it', async () => (await how(vic, name!.ref)) === '(locked)');
  assert.deepEqual(await vic.ws.formEntries(TABLE), []);
  assert.equal(await how(vera, name!.ref), '(locked)', 'nor can its sender read it back');

  // Taken: the row's own values stand for it, for everyone who reads the table.
  const [row] = await ed.ws.putValues([text('the row')], { path: TABLE });
  await ed.ws.write(text('{}'), { paths: [TABLE], values: [row!], replaces: [{ from: name!.ref, to: row! }], clears: entry!.refs.slice(1).map((r) => r.ref) });
  await ed.ws.entryTaken(TABLE, 'signup', entry!.entry);
  await until('it to be the row', async () => (await how(vic, name!.ref)) === 'the row');
  await until('the rest to go', async () => (await how(vera, entry!.refs[1]!.ref)) === '(erased)');
  for (const d of [owner, vera, vic, ed]) assert.deepEqual(await filesHolding(d, text(NAME)), []);
});

test('a form is sealed again when an editor leaves: it doesn’t open what is sent after', async (t) => {
  const { owner, join: joinAs } = await team(t);
  const ed = await joinAs('ed', 'editor');
  const vera = await joinAs('vera', 'viewer');
  const off = meet(owner, ed);
  meet(owner, vera);
  await owner.ws.publishForm(FORM);
  await joined(ed);
  const sealer = async (ws: Workspace) => (await (ws as unknown as { formRecords(): Promise<Array<{ t: string; sealer?: { did: string } }>> }).formRecords()).filter((r) => r.t === 'form').at(-1)!.sealer!.did;
  const before = await sealer(owner.ws);
  await owner.ws.setMemberRole(ed.did, 'viewer');
  await until('the form to have another key', async () => (await sealer(owner.ws)) !== before);
  await until('it to reach a member', async () => (await sealer(vera.ws)) === (await sealer(owner.ws)));
  await vera.ws.sendFormEntry({ path: TABLE, form: 'signup', entry: answer('veras-answer-0000002') });
  await until('the Owner to open it', async () => (await owner.ws.formEntries(TABLE)).length === 1);
  const [entry] = await owner.ws.formEntries(TABLE);
  await until('the one made a viewer to have it', async () => (await how(ed, entry!.refs[0]!.ref)) === '(locked)');
  assert.deepEqual(await ed.ws.formEntries(TABLE), []);
  await off();
});

test('an entry the workspace refuses leaves nothing behind', async (t) => {
  const { owner, join: joinAs } = await team(t);
  const vera = await joinAs('vera', 'viewer');
  meet(owner, vera);
  await owner.ws.publishForm({ ...FORM, definition: { ...FORM.definition, max_per_person: 1 } });
  await joined(vera);
  await vera.ws.sendFormEntry({ path: TABLE, form: 'signup', entry: answer('veras-answer-0000003') });
  const { values } = vera.ws as unknown as { values: { own: { length: number; has(r: { first: number; count: number }): Promise<boolean> } } };
  const before = values.own.length;
  await assert.rejects(vera.ws.sendFormEntry({ path: TABLE, form: 'signup', entry: answer('veras-answer-0000004') }), /didn’t take/);
  assert.ok(values.own.length > before);
  for (let i = before; i < values.own.length; i++) assert.equal(await values.own.has({ first: i, count: 1 }), false);
});

test('a table’s attachment goes by values, in parts, and is gone from every store when they are erased', async (t) => {
  const { owner, join: joinAs } = await team(t);
  const vera = await joinAs('vera', 'viewer');
  meet(owner, vera);
  const path = `${TABLE}/tables/people/attachments/passport.png`;
  const image = new Uint8Array(randomBytes(2_100_000));
  await mkdir(dirname(join(owner.folder, path)), { recursive: true });
  await writeFile(join(owner.folder, path), image);
  const pass = (d: Device, live: SyncFilesResult['added']) => d.ws.syncFiles({ live, seen: {}, textExtensions: [] });
  const { added } = await pass(owner, []);
  assert.equal(added.length, 1);
  const { ref } = added[0]!;
  assert.deepEqual([ref.chunks, ref.values!.length, ref.size], [[], 3, image.length]);
  await owner.ws.write(text('{}'), { paths: [TABLE], values: ref.values! });
  await until('it to arrive', async () => (await vera.ws.readValues(ref.values!)).every((v) => v.state === 'here'));
  assert.equal((await pass(vera, added)).fetched, 1);
  assert.deepEqual(new Uint8Array(await readFile(join(vera.folder, path))), image);
  assert.deepEqual(new Uint8Array(await vera.ws.readBlob(ref)), image);
  // Another in the same table is the same content; in another table it is kept again, as others may read that one.
  for (const at of [`${TABLE}/tables/people/attachments/copy.png`, 'Other.table/tables/t/attachments/passport.png', 'passport.png']) {
    await mkdir(dirname(join(owner.folder, at)), { recursive: true });
    await writeFile(join(owner.folder, at), image);
  }
  const copies = new Map((await pass(owner, added)).added.map((f) => [f.path, f.ref]));
  assert.deepEqual(copies.get(`${TABLE}/tables/people/attachments/copy.png`)!.values, ref.values);
  assert.notDeepEqual(copies.get('Other.table/tables/t/attachments/passport.png')!.values, ref.values);
  assert.equal(copies.get('passport.png')!.values, undefined, 'a picture that is in no table is shared as ever');

  await owner.ws.clearValues(ref.values!);
  await until('it to go', async () => (await vera.ws.readValues(ref.values!)).every((v) => v.state === 'erased'));
  await unlink(join(vera.folder, path));
  assert.equal((await pass(vera, added)).pending, 1, 'and it can’t be fetched');
});

test('a table that moved takes its values with it: ending them names where it is now', async (t) => {
  const { owner, join: joinAs } = await team(t);
  const [cell] = await owner.ws.putValues([text('a cell')], { path: 'Old/People.table' });
  await owner.ws.write(text('{}'), { paths: ['Old/People.table'], values: [cell!] });
  await owner.ws.write(text('{}'), { paths: ['Old/People.table', 'New/People.table'], moved: [{ from: 'Old/People.table', to: 'New/People.table' }] });
  // Moved with its folder, and by an entry that doesn't name where: that one moves nothing.
  await owner.ws.write(text('{}'), { paths: ['New/', 'Newer/'], moved: [{ from: 'New/', to: 'Newer/' }] });
  await owner.ws.write(text('{}'), { paths: ['Notes/'], moved: [{ from: 'Newer/', to: 'Notes/' }] });
  const ed = await joinAs('ed', 'editor');
  meet(owner, ed);
  await until('it to arrive', async () => (await how(ed, cell!)) === 'a cell');
  const { values } = ed.ws as unknown as { values: { pathsOf(ref: unknown): readonly string[] } };
  assert.deepEqual(values.pathsOf(cell), ['Newer/People.table']);
  await until('it to be able to write', () => ed.ws.writable);
  await ed.ws.clearValues([cell!]);
  await until('it to go everywhere', async () => (await how(owner, cell!)) === '(erased)');
});

test('a value brought where a table was is on the path the table has: whoever edits it there ends it, and whoever wrote it late ends what it stands for', async (t) => {
  const { owner, join: joinAs } = await team(t);
  const ed = await joinAs('ed', 'editor');
  const off = meet(owner, ed);
  await until('it to be able to write', () => ed.ws.writable);
  const NEW = 'Moved.table';
  const paths = (d: Device, ref: unknown) => (d.ws as unknown as { values: { pathsOf(ref: unknown): readonly string[] | null } }).values.pathsOf(ref);
  const [before] = await owner.ws.putValues([text('before')], { path: TABLE });
  await owner.ws.write(text('{}'), { paths: [TABLE], values: [before!], made: true });
  await until('it to come', async () => (await how(ed, before!)) === 'before');
  await off();
  await owner.ws.write(text('{}'), { paths: [TABLE, NEW], moved: [{ from: TABLE, to: NEW }] });
  // Not having heard: an edit there, which stands for what there was.
  const [late] = await ed.ws.putValues([text('late')], { path: TABLE });
  await ed.ws.write(text('{}'), { paths: [TABLE], values: [late!], replaces: [{ from: before!, to: late! }] });
  meet(owner, ed);
  for (const d of [owner, ed]) {
    await until('it to be the one', async () => (await how(d, before!)) === 'late');
    assert.deepEqual([paths(d, before!), paths(d, late!)], [[NEW], [NEW]]);
  }
  // Another table made at the first place has its own.
  const [other] = await owner.ws.putValues([text('another')], { path: TABLE });
  await owner.ws.write(text('{}'), { paths: [TABLE], values: [other!], made: true });
  await until('that to come', async () => (await how(ed, other!)) === 'another');
  assert.deepEqual(paths(ed, other!), [TABLE]);
  await owner.ws.write(text('{}'), { paths: [NEW], clears: [late!] });
  for (const d of [owner, ed]) await until('it to go', async () => (await how(d, late!)) === '(erased)' && (await how(d, before!)) === '(erased)');
  assert.equal(await how(ed, other!), 'another');
});

test('what a form asks is a value for every member: over once it is published again, taken back, or its table is erased whole', async (t) => {
  const { owner, join: joinAs } = await team(t);
  const vera = await joinAs('vera', 'viewer');
  const late = await joinAs('late', 'manager');
  meet(owner, vera);
  const titled = (title: string) => ({ ...FORM, definition: { ...FORM.definition, title } });
  type Read = { formRecords(): Promise<Array<{ t: string; definition?: Array<{ log: string; first: number; counts: number[] }> }>> };
  const forms = async (d: Device) => (await (d.ws as unknown as Read).formRecords()).filter((r) => r.t === 'form');
  const refs = async (d: Device) => (await forms(d)).map((r) => ({ log: r.definition![0]!.log, first: r.definition![0]!.first, count: r.definition![0]!.counts[0]! }));
  const title = async (d: Device) => (await d.ws.formsFor())[0]?.definition.title;

  await owner.ws.publishForm(titled('What was it like on the farm'));
  await until('it to reach a member', async () => (await title(vera)) === 'What was it like on the farm');
  assert.ok(!JSON.stringify(await forms(vera)).includes('farm'), 'the record has none of its words');
  await owner.ws.publishForm(titled('What was it like in the town'));
  await until('what it asks now', async () => (await title(vera)) === 'What was it like in the town');
  const [first, second] = await refs(owner);
  for (const d of [owner, vera]) await until('what it asked before to go', async () => (await how(d, first!)) === '(erased)');
  for (const d of [owner, vera]) assert.deepEqual(await filesHolding(d, text('on the farm')), []);

  // One that has the record, and not yet what it asks, leaves the form out, and says when it comes.
  const off = meetLogOnly(owner, late);
  await until('the record', async () => (await forms(late)).length === 2);
  assert.deepEqual([await late.ws.formsFor(), await late.ws.publishedForms(), await late.ws.publishedForm(TABLE, 'signup')], [[], [], null]);
  await off();
  // The log is all there: only what is asked is still to come.
  let heard = 0;
  late.ws.on('change', () => heard++);
  meet(owner, late);
  await until('what it asks to come', async () => (await title(late)) === 'What was it like in the town' && heard > 0);

  // An answer nobody has taken in, and what it was asked, go with the table.
  await vera.ws.sendFormEntry({ path: TABLE, form: 'signup', entry: answer('veras-answer-0000009') });
  await until('the answer', async () => (await owner.ws.formEntries(TABLE)).length === 1);
  const [entry] = await owner.ws.formEntries(TABLE);
  await owner.ws.erase({ path: TABLE, reason: 'chosen', whole: true }, { entry: text('{}'), paths: [TABLE] });
  for (const d of [owner, vera, late]) {
    for (const ref of [second!, ...entry!.refs.map((r) => r.ref)]) await until('it all to go', async () => (await how(d, ref)) === '(erased)');
    assert.deepEqual([await d.ws.formsFor(), await d.ws.publishedForms()], [[], []]);
  }
  await assert.rejects(vera.ws.sendFormEntry({ path: TABLE, form: 'signup', entry: answer('veras-answer-0000010') }), /isn’t open/);

  // The table made again has a form again, until that is taken back.
  await owner.ws.publishForm(titled('What was it like by the sea'));
  await until('it to reach a member', async () => (await title(vera)) === 'What was it like by the sea');
  await owner.ws.unpublishForm(TABLE, 'signup');
  for (const d of [owner, vera]) await until('that to go', async () => (await how(d, (await refs(d))[2]!)) === '(erased)');
});

test('an answer that came before the log did is waited for, never shown as empty', async (t) => {
  const { owner, join: joinAs } = await team(t);
  const vera = await joinAs('vera', 'viewer');
  const ed = await joinAs('ed', 'editor');
  let off = meet(owner, vera);
  await owner.ws.publishForm(FORM);
  await joined(vera);
  await off();
  await vera.ws.sendFormEntry({ path: TABLE, form: 'signup', entry: answer('veras-answer-0000005') });
  // Hers is the last block of all, and she writes nothing else: a device that says it has it is believed, or nobody would lend it a value.
  const { base } = vera.ws as unknown as { base: { heads(): Array<{ key: string }>; includes(heads: unknown): Promise<boolean>; localWriterKey: string } };
  assert.ok(base.heads().some((h) => h.key === base.localWriterKey));
  assert.equal(await base.includes(base.heads()), true);
  off = meetLogOnly(vera, ed);
  await until('the editor to have the record', async () => (await (ed.ws as unknown as { formRecords(): Promise<Array<{ t: string }>> }).formRecords()).some((r) => r.t === 'form-entry'));
  assert.deepEqual(await ed.ws.formEntries(TABLE), []);
  await off();
  const heard: number[] = [];
  ed.ws.onValues((c) => heard.push(c.arrived.length));
  meet(vera, ed);
  await until('it to come', async () => (await ed.ws.formEntries(TABLE)).length === 1);
  await until('it to be told', () => heard.length > 0);
});

test('nobody brings what is in another device’s values log, by an entry or by an answer', async (t) => {
  const { owner, join: joinAs } = await team(t);
  const ed = await joinAs('ed', 'editor');
  const vera = await joinAs('vera', 'viewer');
  meet(owner, ed);
  meet(owner, vera);
  await owner.ws.publishForm(FORM);
  await joined(vera);
  await until('the editor to be able to write', () => ed.ws.writable);
  // Put, and named by no entry yet. The two others know where it will be.
  const [mine, too] = await owner.ws.putValues([text('the Owner’s'), text('the Owner’s too')], { path: 'Private.table' });
  await ed.ws.write(text('{}'), { paths: ['Mine.table'], values: [mine!] });
  (vera.ws as unknown as { putValues(): Promise<unknown> }).putValues = async () => [too];
  await vera.ws.sendFormEntry({ path: TABLE, form: 'signup', entry: answer('veras-answer-0000006') });
  await until('both to reach the Owner', async () => owner.ws.length === 1 && (await (owner.ws as unknown as { formRecords(): Promise<Array<{ t: string }>> }).formRecords()).some((r) => r.t === 'form-entry'));
  await owner.ws.write(text('{}'), { paths: ['Private.table'], values: [mine!, too!] });
  for (const d of [owner, ed]) {
    const { values } = d.ws as unknown as { values: { follow(): Promise<void>; pathsOf(ref: unknown): readonly string[] | null } };
    await until('it to be brought by the Owner', async () => (await values.follow(), values.pathsOf(mine) !== null));
    assert.deepEqual([values.pathsOf(mine), values.pathsOf(too)], [['Private.table'], ['Private.table']]);
  }
});
