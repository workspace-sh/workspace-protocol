// A change that takes away an action a document still names is held for the
// person: not shared, not undone, and resolved one way or the other.

import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';

import {sha256Hex} from '@workspace.sh/p2p-runtime';

import type {BlobRef} from '../src/blobs.ts';
import {fileConflicts, newFileMemory, resolveFileConflict, syncWorkingFiles} from '../src/files.ts';
import type {SyncFilesInput} from '../src/files-types.ts';
import {isReadableAction, namesAction} from '../src/named-actions.ts';

const bytes = (s: string) => new TextEncoder().encode(s);
const refOf = (s: string): BlobRef => ({v: 1, id: sha256Hex(bytes(s)), size: bytes(s).length, chunks: [0]});

const ACTION = 'Trip.assets/actions/tea.edn';
const GOOD = '{:id :tea\n :fn (fn [request env ctx] {:show "}"})} ; the end\n';
const BROKEN = '{:id :tea\n :fn (fn [request env ctx]';
const NOTE = 'Tea: <!--[kept tea]-->ready<!--[kept/end]-->\n';

/** A device: its folder, what it keeps of it, and the blobs it can read. */
function device(blobs = new Map<string, Uint8Array>(), statePath: string | null = null) {
  const folder = mkdtempSync(join(tmpdir(), 'conflicts-'));
  mkdirSync(join(folder, '.workspace'));
  const clock = {at: 1_000_000};
  const host = {
    folder,
    canWrite: true,
    now: () => clock.at,
    hashes: new Map(),
    memory: newFileMemory(statePath),
    writeChunks: async (source: AsyncIterable<Uint8Array>, expected: {id: string; size: number}) => {
      const parts: Uint8Array[] = [];
      for await (const c of source) parts.push(new Uint8Array(c));
      blobs.set(expected.id, new Uint8Array(Buffer.concat(parts)));
      return {v: 1 as const, id: expected.id, size: expected.size, chunks: [0]};
    },
    readChunks: async function* (r: BlobRef) {
      const b = blobs.get(r.id);
      if (!b) throw new Error('missing');
      yield b;
    },
  };
  const at = (path: string) => join(folder, path);
  return {
    host,
    folder,
    clock,
    blobs,
    put: (path: string, text: string) => {
      mkdirSync(dirname(at(path)), {recursive: true});
      writeFileSync(at(path), text);
    },
    remove: (path: string) => unlinkSync(at(path)),
    read: (path: string) => (existsSync(at(path)) ? readFileSync(at(path), 'utf8') : null),
    pass: (input: SyncFilesInput) => syncWorkingFiles(host, input),
    /** Two passes far enough apart for an absence to count. */
    async settle(input: SyncFilesInput) {
      await syncWorkingFiles(host, input);
      clock.at += 10_000;
      return syncWorkingFiles(host, input);
    },
    held: () => fileConflicts(folder, host.memory, host.hashes),
    resolve: (path: string, choice: 'put-back' | 'remove') => resolveFileConflict(folder, host.memory, host.hashes, path, choice),
  };
}

const TEXT = ['.md'];
/** The log as holding `text` at the action's path, after `before`. */
const holding = (text: string, ...before: string[]): SyncFilesInput => ({
  live: [{path: ACTION, ref: refOf(text)}],
  seen: {[ACTION]: [...before, text].map(s => refOf(s).id)},
  textExtensions: TEXT,
});
/** The log after the action's file was deleted. */
const dropped = (): SyncFilesInput => ({live: [], seen: {[ACTION]: [refOf(GOOD).id]}, textExtensions: TEXT});

/** A device with the note and its action in place, as the log has them. */
async function having(note = NOTE) {
  const d = device(new Map([[refOf(GOOD).id, bytes(GOOD)]]));
  d.put('Trip.md', note);
  await d.pass(holding(GOOD));
  assert.equal(d.read(ACTION), GOOD);
  return d;
}

test('a named action removed here is held: not deleted for anyone, and not written back', async () => {
  const d = await having();
  d.remove(ACTION);
  const r = await d.settle(holding(GOOD));
  assert.deepEqual(r.deleted, []);
  assert.deepEqual(r.conflicts, [{path: ACTION, document: 'Trip.md', kind: 'removed', from: 'here'}]);
  d.clock.at += 60_000;
  assert.deepEqual((await d.pass(holding(GOOD))).deleted, []);
  assert.equal(d.read(ACTION), null);
});

test('put it back: the file returns', async () => {
  const d = await having();
  d.remove(ACTION);
  await d.settle(holding(GOOD));
  await d.resolve(ACTION, 'put-back');
  const r = await d.pass(holding(GOOD));
  assert.equal(d.read(ACTION), GOOD);
  assert.deepEqual([r.deleted, r.added, r.conflicts], [[], [], []]);
  assert.deepEqual(await d.held(), []);
});

test('remove for everyone: the deletion is recorded at once, and isn’t held again', async () => {
  const d = await having();
  d.remove(ACTION);
  await d.settle(holding(GOOD));
  await d.resolve(ACTION, 'remove');
  assert.deepEqual((await d.pass(holding(GOOD))).deleted, [ACTION]);
  const after = await d.settle(dropped());
  assert.deepEqual([after.conflicts, d.read(ACTION)], [[], null]);
});

test('a named action left unreadable here isn’t shared', async () => {
  const d = await having();
  d.put(ACTION, BROKEN);
  const r = await d.pass(holding(GOOD));
  assert.deepEqual(r.added, []);
  assert.deepEqual(r.conflicts, [{path: ACTION, document: 'Trip.md', kind: 'unreadable', from: 'here'}]);
  assert.equal(d.read(ACTION), BROKEN, 'and isn’t undone');
});

test('an unreadable action: put back, or removed for everyone', async () => {
  const back = await having();
  back.put(ACTION, BROKEN);
  await back.pass(holding(GOOD));
  await back.resolve(ACTION, 'put-back');
  assert.deepEqual((await back.pass(holding(GOOD))).conflicts, []);
  assert.equal(back.read(ACTION), GOOD);

  const gone = await having();
  gone.put(ACTION, BROKEN);
  await gone.pass(holding(GOOD));
  await gone.resolve(ACTION, 'remove');
  assert.deepEqual((await gone.pass(holding(GOOD))).deleted, [ACTION]);
  assert.equal(gone.read(ACTION), null);
});

test('put right by hand, it is shared as any edit is', async () => {
  const d = await having();
  d.put(ACTION, BROKEN);
  await d.pass(holding(GOOD));
  const fixed = GOOD.replace('the end', 'fixed');
  d.put(ACTION, fixed);
  const r = await d.pass(holding(GOOD));
  assert.deepEqual([r.added.map(f => f.ref.id), r.conflicts], [[refOf(fixed).id], []]);
});

test('a removal from another device leaves the file here until the person says', async () => {
  const d = await having();
  const r = await d.pass(dropped());
  assert.deepEqual(r.conflicts, [{path: ACTION, document: 'Trip.md', kind: 'removed', from: 'elsewhere'}]);
  assert.equal(d.read(ACTION), GOOD);
  assert.ok(r.againInMs !== undefined, 'looked at again: the document’s own change may not be written yet');
});

test('put it back: it is recorded again for everyone', async () => {
  const d = await having();
  await d.pass(dropped());
  await d.resolve(ACTION, 'put-back');
  const r = await d.pass(dropped());
  assert.deepEqual([r.added.map(f => [f.path, f.ref.id]), r.conflicts], [[[ACTION, refOf(GOOD).id]], []]);
  assert.equal(d.read(ACTION), GOOD);
});

test('remove for everyone: the file goes here too', async () => {
  const d = await having();
  await d.pass(dropped());
  await d.resolve(ACTION, 'remove');
  const r = await d.pass(dropped());
  assert.deepEqual([r.removed, r.added, r.conflicts], [1, [], []]);
  assert.equal(d.read(ACTION), null);
});

test('an unreadable edit from another device doesn’t replace the file', async () => {
  const d = await having();
  d.blobs.set(refOf(BROKEN).id, bytes(BROKEN));
  const r = await d.pass(holding(BROKEN, GOOD));
  assert.deepEqual(r.conflicts, [{path: ACTION, document: 'Trip.md', kind: 'unreadable', from: 'elsewhere'}]);
  assert.equal(d.read(ACTION), GOOD);
  await d.resolve(ACTION, 'put-back');
  assert.deepEqual((await d.pass(holding(BROKEN, GOOD))).added.map(f => f.ref.id), [refOf(GOOD).id]);

  const gone = await having();
  gone.blobs.set(refOf(BROKEN).id, bytes(BROKEN));
  await gone.pass(holding(BROKEN, GOOD));
  await gone.resolve(ACTION, 'remove');
  assert.deepEqual((await gone.pass(holding(BROKEN, GOOD))).deleted, [ACTION]);
  assert.equal(gone.read(ACTION), null);
});

test('an action no document names is deleted and shared as any file is', async () => {
  for (const note of ['nothing here\n', 'Write `<!--[kept tea]-->` like so.\n', '```\n<!--[kept tea]-->\n```\n', `${NOTE}<!--action\n{:id :tea :fn (fn [r e c] {})}\n-->\n`]) {
    const d = await having(note);
    d.remove(ACTION);
    const r = await d.settle(holding(GOOD));
    assert.deepEqual([r.deleted, r.conflicts], [[ACTION], []], note);
  }
});

test('once the document no longer names it, what was held goes through', async () => {
  const d = await having();
  await d.pass(dropped());
  d.put('Trip.md', 'no tea after all\n');
  const r = await d.pass(dropped());
  assert.deepEqual([r.conflicts, r.removed, d.read(ACTION)], [[], 1, null]);
});

test('a folder joined afresh holds nothing back: a file not here yet is still to arrive (#264)', async () => {
  const state = join(mkdtempSync(join(tmpdir(), 'conflicts-state-')), 'files.json');
  const blobs = new Map([[refOf(GOOD).id, bytes(GOOD)]]);
  const first = device(blobs, state);
  first.put('Trip.md', NOTE);
  await first.pass(holding(GOOD));
  const again = device(blobs, state);
  again.put('Trip.md', NOTE);
  const r = await again.settle(holding(GOOD));
  assert.deepEqual([r.conflicts, r.deleted, again.read(ACTION)], [[], [], GOOD]);
});

test('what is held is still held after a restart', async () => {
  const state = join(mkdtempSync(join(tmpdir(), 'conflicts-state-')), 'files.json');
  const d = device(new Map([[refOf(GOOD).id, bytes(GOOD)]]), state);
  d.put('Trip.md', NOTE);
  await d.pass(holding(GOOD));
  d.remove(ACTION);
  await d.settle(holding(GOOD));
  d.host.memory = newFileMemory(state);
  assert.equal((await d.held()).length, 1);
  assert.equal((await d.pass(holding(GOOD))).conflicts.length, 1);
});

test('a document renamed with its folder is a move, not a conflict', async () => {
  const d = await having();
  renameSync(join(d.folder, 'Trip.md'), join(d.folder, 'Tour.md'));
  renameSync(join(d.folder, 'Trip.assets'), join(d.folder, 'Tour.assets'));
  const r = await d.settle(holding(GOOD));
  assert.deepEqual([r.moved, r.conflicts], [[{from: ACTION, to: 'Tour.assets/actions/tea.edn'}], []]);
});

test('a TextBundle’s action is held for its text', async () => {
  const path = 'Box.textbundle/assets/actions/geo/place.edn';
  const d = device(new Map([[refOf(GOOD).id, bytes(GOOD)]]));
  d.put('Box.textbundle/text.md', '53.3<!--[kept/end geo/place]-->\n');
  const input: SyncFilesInput = {live: [{path, ref: refOf(GOOD)}], seen: {[path]: [refOf(GOOD).id]}, textExtensions: TEXT};
  await d.pass(input);
  d.remove(path);
  assert.deepEqual((await d.settle(input)).conflicts.map(c => c.document), ['Box.textbundle/text.md']);
  rmSync(join(d.folder, 'Box.textbundle'), {recursive: true});
  assert.deepEqual((await d.settle(input)).conflicts, [], 'the whole document gone is not a conflict');
});

test('only a held change can be resolved', async () => {
  const d = await having();
  await assert.rejects(d.resolve(ACTION, 'remove'), /nothing is held/);
});

test('what names an action, and what can be read', () => {
  assert.equal(namesAction(NOTE, 'tea'), true);
  assert.equal(namesAction(NOTE, 'te'), false);
  assert.equal(namesAction('<!--[kept geo/place {:q "Dublin"}]-->x', 'geo/place'), true);
  assert.equal(isReadableAction(bytes(GOOD)), true);
  for (const bad of ['', BROKEN, 'not an action', '{:id :tea} {:id :two}', '{:s "open}', '{:a [1 2}']) assert.equal(isReadableAction(bytes(bad)), false, bad);
  assert.equal(isReadableAction(new Uint8Array([0x7b, 0xff, 0x7d])), false);
});
