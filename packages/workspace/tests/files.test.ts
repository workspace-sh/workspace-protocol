import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {sha256Hex} from '@workspace.sh/p2p-runtime';

import type {BlobRef} from '../src/blobs.ts';
import {CHUNK_BYTES, readBlobChunks, writeBlobChunks} from '../src/blobs.ts';
import {newFileMemory, syncWorkingFiles} from '../src/files.ts';

const TEXT = ['.md', '.json'];
const bytes = (s: string) => new TextEncoder().encode(s);
const refOf = (s: string): BlobRef => ({v: 1, id: sha256Hex(bytes(s)), size: s.length, chunks: [0]});

function host(blobs = new Map<string, Uint8Array>(), canWrite = true, statePath: string | null = null) {
  const folder = mkdtempSync(join(tmpdir(), 'files-'));
  mkdirSync(join(folder, '.workspace'));
  const clock = {at: 1_000_000};
  return {
    folder,
    canWrite,
    clock,
    now: () => clock.at,
    hashes: new Map(),
    memory: newFileMemory(statePath),
    writeChunks: async (source: AsyncIterable<Uint8Array>, expected: {id: string; size: number}) => {
      const parts: Uint8Array[] = [];
      for await (const c of source) parts.push(c);
      const all = new Uint8Array(Buffer.concat(parts));
      blobs.set(expected.id, all);
      return {v: 1 as const, id: expected.id, size: expected.size, chunks: [0]};
    },
    readChunks: async function* (r: BlobRef) {
      const b = blobs.get(r.id);
      if (!b) throw new Error('missing');
      yield b;
    },
  };
}

const CONFIRM_MS = 10_000;
/** Two passes far enough apart for an absence to count. */
async function settle(h: ReturnType<typeof host>, input: Parameters<typeof syncWorkingFiles>[1]) {
  await syncWorkingFiles(h, input);
  h.clock.at += CONFIRM_MS;
  return syncWorkingFiles(h, input);
}

test('a new image is taken in, and text, hidden files and tables are not', async () => {
  const h = host();
  mkdirSync(join(h.folder, 'a.textbundle/assets'), {recursive: true});
  writeFileSync(join(h.folder, 'a.textbundle/assets/p.jpg'), 'img');
  writeFileSync(join(h.folder, 'a.textbundle/text.md'), 'text');
  writeFileSync(join(h.folder, '.DS_Store'), 'x');
  writeFileSync(join(h.folder, 'm.table'), 'db');
  const r = await syncWorkingFiles(h, {live: [], seen: {}, textExtensions: TEXT});
  assert.deepEqual(r.added.map(f => f.path), ['a.textbundle/assets/p.jpg']);
});
test('of a table, its attachments are taken in and nothing else', async () => {
  const h = host();
  mkdirSync(join(h.folder, 'T.table/tables/tasks/attachments'), {recursive: true});
  writeFileSync(join(h.folder, 'T.table/tables/tasks/attachments/p.jpg'), 'img');
  writeFileSync(join(h.folder, 'T.table/index.sqlite'), 'cache');
  const r = await syncWorkingFiles(h, {live: [], seen: {}, textExtensions: TEXT});
  assert.deepEqual(r.added.map(f => f.path), ['T.table/tables/tasks/attachments/p.jpg']);
});
test('a file the log holds is fetched into place', async () => {
  const h = host(new Map([[refOf('img').id, bytes('img')]]));
  const r = await syncWorkingFiles(h, {live: [{path: 'x/p.jpg', ref: refOf('img')}], seen: {'x/p.jpg': [refOf('img').id]}, textExtensions: TEXT});
  assert.equal(r.fetched, 1);
  assert.equal(readFileSync(join(h.folder, 'x/p.jpg'), 'utf8'), 'img');
});
test('an older version on disk is replaced', async () => {
  const h = host(new Map([[refOf('new').id, bytes('new')]]));
  writeFileSync(join(h.folder, 'p.jpg'), 'old');
  const r = await syncWorkingFiles(h, {live: [{path: 'p.jpg', ref: refOf('new')}], seen: {'p.jpg': [refOf('old').id, refOf('new').id]}, textExtensions: TEXT});
  assert.equal(r.added.length, 0);
  assert.equal(readFileSync(join(h.folder, 'p.jpg'), 'utf8'), 'new');
});
test('a local edit the log has never held is kept and taken in', async () => {
  const h = host(new Map([[refOf('theirs').id, bytes('theirs')]]));
  writeFileSync(join(h.folder, 'p.jpg'), 'mine');
  const r = await syncWorkingFiles(h, {live: [{path: 'p.jpg', ref: refOf('theirs')}], seen: {'p.jpg': [refOf('theirs').id]}, textExtensions: TEXT});
  assert.equal(r.added[0]!.ref.id, refOf('mine').id);
  assert.equal(readFileSync(join(h.folder, 'p.jpg'), 'utf8'), 'mine');
});
test('a file deleted on another device goes, and an unrelated one stays', async () => {
  const h = host();
  writeFileSync(join(h.folder, 'gone.jpg'), 'old');
  const r = await syncWorkingFiles({...h, canWrite: false}, {live: [], seen: {'gone.jpg': [refOf('old').id]}, textExtensions: TEXT});
  assert.equal(r.removed, 1);
  assert.equal(existsSync(join(h.folder, 'gone.jpg')), false);
});
test('a file no peer can supply yet is pending, not an error', async () => {
  const h = host();
  const r = await syncWorkingFiles(h, {live: [{path: 'p.jpg', ref: refOf('img')}], seen: {'p.jpg': [refOf('img').id]}, textExtensions: TEXT});
  assert.equal(r.pending, 1);
});

const one = (path: string, c: string) => ({live: [{path, ref: refOf(c)}], seen: {[path]: [refOf(c).id]}, textExtensions: TEXT});

test('a file this device held and lost is a deletion, after a second look', async () => {
  const h = host();
  writeFileSync(join(h.folder, 'keep.jpg'), 'k');
  writeFileSync(join(h.folder, 'p.jpg'), 'img');
  const input = {live: [{path: 'p.jpg', ref: refOf('img')}, {path: 'keep.jpg', ref: refOf('k')}], seen: {'p.jpg': [refOf('img').id], 'keep.jpg': [refOf('k').id]}, textExtensions: TEXT};
  await syncWorkingFiles(h, input);
  rmSync(join(h.folder, 'p.jpg'));
  assert.deepEqual((await syncWorkingFiles(h, input)).deleted, [], 'one look is not enough');
  h.clock.at += CONFIRM_MS;
  assert.deepEqual((await syncWorkingFiles(h, input)).deleted, ['p.jpg']);
  assert.equal(existsSync(join(h.folder, 'p.jpg')), false);
});
test('a fresh join fetches everything and deletes nothing', async () => {
  const h = host(new Map([[refOf('img').id, bytes('img')]]));
  const r = await settle(h, one('a/p.jpg', 'img'));
  assert.deepEqual(r.deleted, []);
  assert.equal(readFileSync(join(h.folder, 'a/p.jpg'), 'utf8'), 'img');
});
test('joined again into a new folder, files still to arrive are not deletions; in the same folder they are', async () => {
  for (const again of [true, false]) {
    const state = join(mkdtempSync(join(tmpdir(), 'state-')), 'files.json');
    const h = host(new Map(), true, state);
    writeFileSync(join(h.folder, 'keep.jpg'), 'k');
    writeFileSync(join(h.folder, 'p.jpg'), 'img');
    const input = {live: [{path: 'p.jpg', ref: refOf('img')}, {path: 'keep.jpg', ref: refOf('k')}], seen: {'p.jpg': [refOf('img').id], 'keep.jpg': [refOf('k').id]}, textExtensions: TEXT};
    await syncWorkingFiles(h, input);
    // The app closed; its folder deleted and joined again, or only the one file deleted.
    const next = again ? host(new Map([[refOf('k').id, bytes('k')]]), true, state) : {...h, memory: newFileMemory(state), hashes: new Map()};
    if (!again) rmSync(join(h.folder, 'p.jpg'));
    const r = await settle(next, input);
    assert.deepEqual(r.deleted, again ? [] : ['p.jpg']);
    if (again) assert.equal(r.pending, 1, 'waiting for it');
  }
});
test('a fetch cut off leaves nothing recorded, so it is fetched again rather than deleted', async () => {
  const blobs = new Map<string, Uint8Array>();
  const h = host(blobs);
  const input = one('p.jpg', 'img');
  assert.equal((await settle(h, input)).pending, 1);
  blobs.set(refOf('img').id, bytes('img'));
  const r = await syncWorkingFiles(h, input);
  assert.equal(r.fetched, 1);
  assert.deepEqual(r.deleted, []);
});
test('what a device has held survives a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'files-state-'));
  const path = join(dir, 'files/w.json');
  const h = host(new Map(), true, path);
  writeFileSync(join(h.folder, 'keep.jpg'), 'k');
  writeFileSync(join(h.folder, 'p.jpg'), 'img');
  const input = {live: [{path: 'p.jpg', ref: refOf('img')}, {path: 'keep.jpg', ref: refOf('k')}], seen: {'p.jpg': [refOf('img').id], 'keep.jpg': [refOf('k').id]}, textExtensions: TEXT};
  await syncWorkingFiles(h, input);
  rmSync(join(h.folder, 'p.jpg'));
  const after = {...h, memory: newFileMemory(path), hashes: new Map()};
  await syncWorkingFiles(after, input);
  h.clock.at += CONFIRM_MS;
  assert.deepEqual((await syncWorkingFiles(after, input)).deleted, ['p.jpg']);
});
test('what is kept between sessions of a table’s attachment never says what it is called, and does as well', async () => {
  const blobs = new Map([[refOf('img').id, bytes('img')]]);
  const statePath = join(mkdtempSync(join(tmpdir(), 'files-state-')), 'held.json');
  const h = host(blobs, true, statePath);
  const path = 'T.table/tables/tasks/attachments/passport-of-ada.jpg';
  const other = 'T.table/tables/tasks/attachments/another.jpg';
  const live = [{path, ref: refOf('img')}, {path: other, ref: refOf('img')}];
  const seen = {[path]: [refOf('img').id], [other]: [refOf('img').id]};
  assert.equal((await syncWorkingFiles(h, {live, seen, textExtensions: TEXT})).fetched, 2);
  const kept = readFileSync(statePath, 'utf8');
  assert.doesNotMatch(kept, /passport|another/);
  assert.match(kept, new RegExp(refOf('img').id));

  // Opened again: read from what was kept, and gone from here is a deletion, not one to fetch.
  const again = {...h, hashes: new Map(), memory: newFileMemory(statePath)};
  rmSync(join(h.folder, path));
  const r = await settle(again, {live, seen, textExtensions: TEXT});
  assert.deepEqual([r.deleted, r.fetched], [[path], 0]);
  // Once the log has dropped them, nothing is kept of either.
  await settle(again, {live: [], seen, textExtensions: TEXT});
  assert.equal(readFileSync(statePath, 'utf8').includes(refOf('img').id), false);
});
test('after a restart, only the files that changed while closed are read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'files-state-'));
  const path = join(dir, 'files/w.json');
  const h = host(new Map(), true, path);
  writeFileSync(join(h.folder, 'same.jpg'), 'one');
  writeFileSync(join(h.folder, 'edited.jpg'), 'two');
  const at = 1_700_000_000;
  utimesSync(join(h.folder, 'same.jpg'), at, at);
  const input = {live: [{path: 'same.jpg', ref: refOf('one')}, {path: 'edited.jpg', ref: refOf('two')}], seen: {'same.jpg': [refOf('one').id], 'edited.jpg': [refOf('two').id]}, textExtensions: TEXT};
  assert.deepEqual((await syncWorkingFiles(h, input)).added, []);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(path, 'utf8')).hashes).sort(), ['edited.jpg', 'same.jpg']);
  // Rewritten with the same size and time, so only a read could tell: the saved fingerprint says unchanged, and nothing is read.
  writeFileSync(join(h.folder, 'same.jpg'), 'ONE');
  utimesSync(join(h.folder, 'same.jpg'), at, at);
  writeFileSync(join(h.folder, 'edited.jpg'), 'three');
  const after = {...h, memory: newFileMemory(path), hashes: new Map()};
  const r = await syncWorkingFiles(after, input);
  assert.deepEqual(r.added.map(f => f.path), ['edited.jpg']);
  assert.equal(after.hashes.get('same.jpg')?.id, refOf('one').id);
});
test('a fingerprint of a file gone from the folder is not kept', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'files-state-'));
  const path = join(dir, 'w.json');
  const h = host(new Map(), true, path);
  writeFileSync(join(h.folder, 'a.jpg'), 'a');
  writeFileSync(join(h.folder, 'b.jpg'), 'b');
  await syncWorkingFiles(h, {live: [], seen: {}, textExtensions: TEXT});
  rmSync(join(h.folder, 'b.jpg'));
  await syncWorkingFiles(h, {live: [{path: 'a.jpg', ref: refOf('a')}, {path: 'b.jpg', ref: refOf('b')}], seen: {}, textExtensions: TEXT});
  h.hashes.delete('b.jpg');
  await syncWorkingFiles(h, {live: [{path: 'a.jpg', ref: refOf('a')}], seen: {}, textExtensions: TEXT});
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(path, 'utf8')).hashes), ['a.jpg']);
});
test('a state file that cannot be read means fetching, not deleting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'files-state-'));
  const path = join(dir, 'w.json');
  writeFileSync(path, '{not json');
  const h = host(new Map([[refOf('img').id, bytes('img')]]), true, path);
  writeFileSync(join(h.folder, 'keep.jpg'), 'k');
  const r = await settle(h, one('p.jpg', 'img'));
  assert.deepEqual(r.deleted, []);
  assert.equal(existsSync(join(h.folder, 'p.jpg')), true);
});
test('a folder that has lost its .workspace, or lists empty, deletes nothing', async () => {
  const h = host();
  writeFileSync(join(h.folder, 'p.jpg'), 'img');
  const input = one('p.jpg', 'img');
  await syncWorkingFiles(h, input);
  rmSync(join(h.folder, 'p.jpg'));
  assert.deepEqual((await settle(h, input)).deleted, [], 'lists empty');
  writeFileSync(join(h.folder, 'p.jpg'), 'img');
  await syncWorkingFiles(h, input);
  rmSync(h.folder, {recursive: true});
  mkdirSync(h.folder);
  const r = await settle(h, input);
  assert.deepEqual(r.deleted, [], 'not a workspace now');
  assert.equal(r.pending, 1);
});
test('a file iCloud has evicted is neither deleted nor fetched over', async () => {
  const h = host(new Map([[refOf('img').id, bytes('img')]]));
  writeFileSync(join(h.folder, 'keep.jpg'), 'k');
  writeFileSync(join(h.folder, 'p.jpg'), 'img');
  const input = {live: [{path: 'p.jpg', ref: refOf('img')}, {path: 'keep.jpg', ref: refOf('k')}], seen: {'p.jpg': [refOf('img').id], 'keep.jpg': [refOf('k').id]}, textExtensions: TEXT};
  await syncWorkingFiles(h, input);
  renameSync(join(h.folder, 'p.jpg'), join(h.folder, '.p.jpg.icloud'));
  const r = await settle(h, input);
  assert.deepEqual(r.deleted, []);
  assert.equal(r.fetched, 0);
  assert.equal(existsSync(join(h.folder, 'p.jpg')), false);
});
test('a held file a peer has since edited is fetched, not deleted', async () => {
  const h = host(new Map([[refOf('new').id, bytes('new')]]));
  writeFileSync(join(h.folder, 'keep.jpg'), 'k');
  writeFileSync(join(h.folder, 'p.jpg'), 'old');
  const keep = {path: 'keep.jpg', ref: refOf('k')};
  await syncWorkingFiles(h, {live: [{path: 'p.jpg', ref: refOf('old')}, keep], seen: {'p.jpg': [refOf('old').id], 'keep.jpg': [keep.ref.id]}, textExtensions: TEXT});
  rmSync(join(h.folder, 'p.jpg'));
  const r = await settle(h, {live: [{path: 'p.jpg', ref: refOf('new')}, keep], seen: {'p.jpg': [refOf('old').id, refOf('new').id], 'keep.jpg': [keep.ref.id]}, textExtensions: TEXT});
  assert.deepEqual(r.deleted, []);
  assert.equal(readFileSync(join(h.folder, 'p.jpg'), 'utf8'), 'new');
});
test('a device that cannot write puts a deleted file back', async () => {
  const h = host(new Map([[refOf('img').id, bytes('img')]]), false);
  writeFileSync(join(h.folder, 'keep.jpg'), 'k');
  writeFileSync(join(h.folder, 'p.jpg'), 'img');
  const input = {live: [{path: 'p.jpg', ref: refOf('img')}, {path: 'keep.jpg', ref: refOf('k')}], seen: {'p.jpg': [refOf('img').id], 'keep.jpg': [refOf('k').id]}, textExtensions: TEXT};
  await syncWorkingFiles(h, input);
  rmSync(join(h.folder, 'p.jpg'));
  const r = await settle(h, input);
  assert.deepEqual(r.deleted, []);
  assert.equal(existsSync(join(h.folder, 'p.jpg')), true);
});
test('the same content at a new path is a move, with nothing stored again', async () => {
  const h = host();
  mkdirSync(join(h.folder, 'b'));
  writeFileSync(join(h.folder, 'p.jpg'), 'img');
  const input = one('p.jpg', 'img');
  await syncWorkingFiles(h, input);
  renameSync(join(h.folder, 'p.jpg'), join(h.folder, 'b/p.jpg'));
  const r = await syncWorkingFiles(h, input);
  assert.deepEqual(r.moved, [{from: 'p.jpg', to: 'b/p.jpg'}]);
  assert.deepEqual(r.added, []);
  assert.deepEqual(r.deleted, []);
});
test('a copy keeps its original and shares its blob', async () => {
  let writes = 0;
  const h = host();
  const writeChunks = h.writeChunks;
  h.writeChunks = async (s, e) => (writes++, writeChunks(s, e));
  writeFileSync(join(h.folder, 'p.jpg'), 'img');
  writeFileSync(join(h.folder, 'copy.jpg'), 'img');
  const r = await syncWorkingFiles(h, one('p.jpg', 'img'));
  assert.deepEqual(r.added.map(f => f.path), ['copy.jpg']);
  assert.deepEqual(r.moved, []);
  assert.equal(writes, 0);
});
test('a file moved in the log is renamed here rather than downloaded', async () => {
  const h = host();
  writeFileSync(join(h.folder, 'p.jpg'), 'img');
  await syncWorkingFiles(h, one('p.jpg', 'img'));
  const r = await syncWorkingFiles(h, {live: [{path: 'b/p.jpg', ref: refOf('img')}], seen: {'p.jpg': [refOf('img').id], 'b/p.jpg': [refOf('img').id]}, textExtensions: TEXT});
  assert.equal(r.fetched, 1);
  assert.equal(r.pending, 0, 'nothing needed from a peer');
  assert.equal(existsSync(join(h.folder, 'p.jpg')), false);
  assert.equal(readFileSync(join(h.folder, 'b/p.jpg'), 'utf8'), 'img');
});
test('a file the log dropped and someone restored is taken back in', async () => {
  const h = host();
  writeFileSync(join(h.folder, 'keep.jpg'), 'k');
  writeFileSync(join(h.folder, 'p.jpg'), 'img');
  const keep = {path: 'keep.jpg', ref: refOf('k')};
  const seen = {'p.jpg': [refOf('img').id], 'keep.jpg': [keep.ref.id]};
  await syncWorkingFiles(h, {live: [{path: 'p.jpg', ref: refOf('img')}, keep], seen, textExtensions: TEXT});
  rmSync(join(h.folder, 'p.jpg'));
  await syncWorkingFiles(h, {live: [keep], seen, textExtensions: TEXT});
  writeFileSync(join(h.folder, 'p.jpg'), 'img');
  const r = await syncWorkingFiles(h, {live: [keep], seen, textExtensions: TEXT});
  assert.deepEqual(r.added.map(f => f.path), ['p.jpg']);
  assert.equal(r.removed, 0);
  assert.equal(existsSync(join(h.folder, 'p.jpg')), true);
});
test('a corrupted fetch never reaches the path, and leaves no temporary file', async () => {
  const h = host();
  h.readChunks = async function* () {
    yield bytes('half');
    throw new Error('hash mismatch');
  };
  const r = await syncWorkingFiles(h, one('p.jpg', 'img'));
  assert.equal(r.pending, 1);
  assert.deepEqual(readdirSync(h.folder).filter(n => n !== '.workspace'), []);
});

function memoryLog() {
  const blocks: Uint8Array[] = [];
  return {
    key: 'k', writable: true,
    get length() { return blocks.length; },
    append: async (b: Uint8Array) => blocks.push(new Uint8Array(b)),
    get: async (i: number) => blocks[i]!,
    on: () => () => {},
    blocks,
  };
}
async function* pieces(content: Uint8Array) {
  for (let at = 0; at < content.length; at += CHUNK_BYTES) yield content.slice(at, at + CHUNK_BYTES);
}
test('a blob written and read in chunks round-trips, across chunk boundaries', async () => {
  for (const size of [0, 1, CHUNK_BYTES - 1, CHUNK_BYTES, CHUNK_BYTES + 1, CHUNK_BYTES * 3 + 7]) {
    const content = new Uint8Array(size).map((_, i) => i % 251);
    const log = memoryLog();
    const ref = await writeBlobChunks(log as never, pieces(content), {id: sha256Hex(content), size});
    assert.equal(ref.chunks.length, Math.ceil(size / CHUNK_BYTES));
    const out: Uint8Array[] = [];
    for await (const c of readBlobChunks(log as never, ref)) out.push(c);
    assert.deepEqual(new Uint8Array(Buffer.concat(out)), content);
  }
});
test('a file that changed while being stored is refused', async () => {
  const content = bytes('changed');
  await assert.rejects(writeBlobChunks(memoryLog() as never, pieces(content), {id: sha256Hex(bytes('original')), size: content.length}));
});
test('a chunk altered in the log fails the read at its end', async () => {
  const content = new Uint8Array(CHUNK_BYTES + 5).fill(7);
  const log = memoryLog();
  const ref = await writeBlobChunks(log as never, pieces(content), {id: sha256Hex(content), size: content.length});
  log.blocks[1]![0] = 8;
  await assert.rejects((async () => { for await (const _ of readBlobChunks(log as never, ref)); })());
});
test('a large file on disk goes in and comes back byte for byte', async () => {
  const blobs = new Map<string, Uint8Array>();
  const h = host(blobs);
  const content = new Uint8Array(CHUNK_BYTES * 5 + 123).map((_, i) => (i * 31) % 256);
  writeFileSync(join(h.folder, 'big.bin'), content);
  const r = await syncWorkingFiles(h, {live: [], seen: {}, textExtensions: TEXT});
  assert.equal(r.added[0]!.ref.id, sha256Hex(content));
  assert.deepEqual(blobs.get(sha256Hex(content)), content);
  const other = host(blobs);
  await syncWorkingFiles(other, {live: r.added, seen: {'big.bin': [sha256Hex(content)]}, textExtensions: TEXT});
  assert.equal(sha256Hex(new Uint8Array(readFileSync(join(other.folder, 'big.bin')))), sha256Hex(content));
});
test('content stored under one path’s key is reused only where a write would use the same key', async () => {
  let writes = 0;
  const h = host();
  const writeChunks = h.writeChunks;
  h.writeChunks = async (s, e) => (writes++, writeChunks(s, e));
  // Projects/ has a key of its own; Notes/ is under the root's.
  const keyOf = (path: string) => (path.startsWith('Projects/') ? 'path:Projects/@0:k1' : 'root@0:k0');
  const sealed = new Map<string, string>([[refOf('img').id, keyOf('Projects/p.jpg')]]);
  Object.assign(h, {
    sealedAs: async (ref: BlobRef) => sealed.get(ref.id) ?? null,
    sealsAs: async (path: string) => keyOf(path),
  });
  mkdirSync(join(h.folder, 'Projects'));
  mkdirSync(join(h.folder, 'Notes'));
  writeFileSync(join(h.folder, 'Projects/p.jpg'), 'img');
  writeFileSync(join(h.folder, 'Projects/copy.jpg'), 'img');
  writeFileSync(join(h.folder, 'Notes/copy.jpg'), 'img');
  const input = {live: [{path: 'Projects/p.jpg', ref: refOf('img')}], seen: {'Projects/p.jpg': [refOf('img').id]}, textExtensions: TEXT};
  const r = await syncWorkingFiles(h, input);
  assert.deepEqual(r.added.map(f => f.path).sort(), ['Notes/copy.jpg', 'Projects/copy.jpg']);
  assert.equal(writes, 1, 'stored again for Notes/ alone, sealed for its holders');

  // Moved out of Projects/: a new file where it went, never the blob sealed for Projects/.
  const m = host();
  const mWrite = m.writeChunks;
  let mWrites = 0;
  m.writeChunks = async (s, e) => (mWrites++, mWrite(s, e));
  Object.assign(m, {sealedAs: async () => keyOf('Projects/p.jpg'), sealsAs: async (path: string) => keyOf(path)});
  mkdirSync(join(m.folder, 'Projects'));
  mkdirSync(join(m.folder, 'Notes'));
  writeFileSync(join(m.folder, 'Projects/p.jpg'), 'img');
  await syncWorkingFiles(m, input);
  renameSync(join(m.folder, 'Projects/p.jpg'), join(m.folder, 'Notes/p.jpg'));
  const moved = await syncWorkingFiles(m, input);
  assert.deepEqual(moved.moved, []);
  assert.deepEqual(moved.added.map(f => f.path), ['Notes/p.jpg']);
  assert.equal(mWrites, 1);
});

test('files already here are written before waiting on one no device can supply', async () => {
  const blobs = new Map([[refOf('one').id, bytes('one')], [refOf('two').id, bytes('two')]]);
  const order: string[] = [];
  const h = host(blobs);
  const read = h.readChunks;
  const asked = {...h, holds: async (r: BlobRef) => blobs.has(r.id), readChunks: (r: BlobRef) => { order.push(r.id); return read(r); }};
  const live = [{path: 'lost.jpg', ref: refOf('lost')}, {path: '1.jpg', ref: refOf('one')}, {path: '2.jpg', ref: refOf('two')}];
  const r = await syncWorkingFiles(asked, {live, seen: {}, textExtensions: TEXT});
  assert.deepEqual([r.fetched, r.pending], [2, 1]);
  assert.deepEqual(order, [refOf('one').id, refOf('two').id, refOf('lost').id]);
});

/** A `.table` kept as a single file, and the folder the app has it unpacked into. */
function singleTable(h: ReturnType<typeof host>, attachments: Record<string, string>) {
  writeFileSync(join(h.folder, 'S.table'), 'zip');
  const dir = join(mkdtempSync(join(tmpdir(), 'unpacked-')), 'S.table');
  mkdirSync(join(dir, 'tables/tasks/attachments'), {recursive: true});
  writeFileSync(join(dir, 'tables/tasks/schema.json'), '{}');
  for (const [name, content] of Object.entries(attachments)) writeFileSync(join(dir, 'tables/tasks/attachments', name), content);
  return {dir, unpacked: {'S.table': dir}, at: (name: string) => join(dir, 'tables/tasks/attachments', name)};
}
const inS = (name: string) => `S.table/tables/tasks/attachments/${name}`;

test('the attachments in a single-file table are taken in from where it is unpacked, under its own path', async () => {
  const h = host();
  const {unpacked} = singleTable(h, {'p.jpg': 'img'});
  const r = await syncWorkingFiles(h, {live: [], seen: {}, textExtensions: TEXT, unpacked});
  assert.deepEqual(r.added.map(f => f.path), [inS('p.jpg')]);
  assert.deepEqual([r.packedTables, r.changedTables], [[], []]);
});
test('one added elsewhere is fetched into the unpacked folder, and one deleted elsewhere leaves it: the table is to be packed again', async () => {
  const h = host(new Map([[refOf('new').id, bytes('new')]]));
  const {unpacked, at} = singleTable(h, {'old.jpg': 'old'});
  const live = [{path: inS('new.jpg'), ref: refOf('new')}];
  const r = await syncWorkingFiles(h, {live, seen: {[inS('new.jpg')]: [refOf('new').id], [inS('old.jpg')]: [refOf('old').id]}, textExtensions: TEXT, unpacked});
  assert.equal(readFileSync(at('new.jpg'), 'utf8'), 'new');
  assert.equal(existsSync(at('old.jpg')), false);
  assert.deepEqual(r.changedTables, ['S.table']);
  assert.equal(readFileSync(join(h.folder, 'S.table'), 'utf8'), 'zip', 'the file itself is the app’s to write');
});
test('a single-file table nobody unpacked is named, and its attachments are neither fetched nor deleted', async () => {
  const h = host(new Map([[refOf('img').id, bytes('img')]]));
  const {unpacked} = singleTable(h, {'p.jpg': 'img'});
  const input = one(inS('p.jpg'), 'img');
  await syncWorkingFiles(h, {...input, unpacked});
  const r = await settle(h, input);
  assert.deepEqual([r.packedTables, r.fetched, r.pending, r.deleted], [['S.table'], 0, 0, []]);
});
test('a single-file table whose unpacked folder is not there just now loses nothing', async () => {
  const h = host();
  const {unpacked, dir} = singleTable(h, {'p.jpg': 'img'});
  const input = {...one(inS('p.jpg'), 'img'), unpacked};
  await syncWorkingFiles(h, input);
  rmSync(dir, {recursive: true});
  const r = await settle(h, input);
  assert.deepEqual([r.deleted, r.pending], [[], 0]);
});
test('a table turned from a folder into a single file keeps its attachments', async () => {
  const h = host();
  mkdirSync(join(h.folder, 'S.table/tables/tasks/attachments'), {recursive: true});
  writeFileSync(join(h.folder, inS('p.jpg')), 'img');
  const input = one(inS('p.jpg'), 'img');
  await syncWorkingFiles(h, input);
  rmSync(join(h.folder, 'S.table'), {recursive: true});
  const {unpacked, at} = singleTable(h, {'p.jpg': 'img'});
  const r = await settle(h, {...input, unpacked});
  assert.deepEqual([r.deleted, r.added, r.changedTables], [[], [], []]);
  assert.ok(existsSync(at('p.jpg')));
});
test('a picture still arriving is named as the .table library names files being written, so it is never packed', async () => {
  const h = host();
  const {unpacked, dir} = singleTable(h, {});
  let during: string[] = [];
  h.readChunks = async function* () {
    yield bytes('im');
    during = readdirSync(join(dir, 'tables/tasks/attachments'));
    yield bytes('g');
  };
  await syncWorkingFiles(h, {...one(inS('p.jpg'), 'img'), unpacked});
  assert.equal(during.length, 1);
  assert.ok(during[0]!.endsWith('.tmp'), during[0]);
});
test('a document’s action files travel as its pictures do, plain Markdown and bundle alike', async () => {
  const blobs = new Map<string, Uint8Array>();
  const paths = ['Trip.assets/actions/geo/place.edn', 'Trip.textbundle/assets/actions/trip/total.edn'];
  const one = host(blobs);
  for (const path of paths) {
    mkdirSync(join(one.folder, path, '..'), {recursive: true});
    writeFileSync(join(one.folder, path), `{:id :${path.endsWith('place.edn') ? 'geo/place' : 'trip/total'}}`);
  }
  const taken = await syncWorkingFiles(one, {live: [], seen: {}, textExtensions: TEXT});
  assert.deepEqual(taken.added.map(f => f.path).sort(), paths);
  const two = host(blobs);
  const seen = Object.fromEntries(taken.added.map(f => [f.path, [f.ref.id]]));
  await syncWorkingFiles(two, {live: taken.added, seen, textExtensions: TEXT});
  for (const path of paths) assert.equal(readFileSync(join(two.folder, path), 'utf8'), readFileSync(join(one.folder, path), 'utf8'));
});

test('a moved or removed file takes the folders it emptied in an assets folder with it', async () => {
  const h = host(new Map([[refOf('a').id, bytes('a')]]));
  const at = (path: string) => join(h.folder, path);
  for (const [path, content] of [['Old.assets/actions/geo/place.edn', 'a'], ['Gone.textbundle/assets/actions/t.edn', 'b'], ['Kept.assets/actions/t.edn', 'c'], ['Kept.assets/photo.jpg', 'p'], ['Folder/x.jpg', 'x']] as const) {
    mkdirSync(join(at(path), '..'), {recursive: true});
    writeFileSync(at(path), content);
  }
  const seen = {
    'Old.assets/actions/geo/place.edn': [refOf('a').id],
    'Gone.textbundle/assets/actions/t.edn': [refOf('b').id],
    'Kept.assets/actions/t.edn': [refOf('c').id],
    'Kept.assets/photo.jpg': [refOf('p').id],
    'Folder/x.jpg': [refOf('x').id],
  };
  // The log moved the first, keeps the photograph and dropped the rest.
  await syncWorkingFiles(h, {
    live: [{path: 'New.assets/actions/geo/place.edn', ref: refOf('a')}, {path: 'Kept.assets/photo.jpg', ref: refOf('p')}],
    seen: {...seen, 'New.assets/actions/geo/place.edn': [refOf('a').id]},
    textExtensions: TEXT,
  });
  assert.equal(readFileSync(at('New.assets/actions/geo/place.edn'), 'utf8'), 'a');
  assert.deepEqual([existsSync(at('Old.assets')), existsSync(at('Gone.textbundle'))], [false, false]);
  assert.deepEqual([existsSync(at('Kept.assets/actions')), existsSync(at('Kept.assets/photo.jpg')), existsSync(at('Folder'))], [false, true, true]);
});

test('one deleted elsewhere is the app’s to take away, where it does that; one moved or replaced isn’t', async () => {
  const h = host(new Map([[refOf('new').id, bytes('new')]]));
  const at = (path: string) => join(h.folder, path);
  mkdirSync(at('A.assets'));
  for (const [path, content] of [['A.assets/gone.jpg', 'gone'], ['old.jpg', 'moved'], ['twice.jpg', 'kept'], ['kept.jpg', 'kept'], ['replaced.jpg', 'old']] as const) writeFileSync(at(path), content);
  const seen = {'A.assets/gone.jpg': [refOf('gone').id], 'old.jpg': [refOf('moved').id], 'new.jpg': [refOf('moved').id], 'twice.jpg': [refOf('kept').id], 'kept.jpg': [refOf('kept').id], 'replaced.jpg': [refOf('old').id, refOf('new').id]};
  const input = {live: [{path: 'new.jpg', ref: refOf('moved')}, {path: 'kept.jpg', ref: refOf('kept')}, {path: 'replaced.jpg', ref: refOf('new')}], seen, textExtensions: TEXT, discards: true};
  for (const turn of ['once', 'and again, until it is']) {
    const r = await settle(h, input);
    assert.deepEqual([r.toDiscard, r.added, r.deleted], [['A.assets/gone.jpg'], [], []], turn);
    assert.equal(readFileSync(at('A.assets/gone.jpg'), 'utf8'), 'gone');
  }
  assert.deepEqual([existsSync(at('old.jpg')), readFileSync(at('new.jpg'), 'utf8'), existsSync(at('twice.jpg')), readFileSync(at('replaced.jpg'), 'utf8')], [false, 'moved', false, 'new']);
  // Taken to the Trash, it's done with, and the folder it left empty goes.
  const trashed = join(mkdtempSync(join(tmpdir(), 'trash-')), 'gone.jpg');
  renameSync(at('A.assets/gone.jpg'), trashed);
  assert.deepEqual((await settle(h, input)).toDiscard, []);
  assert.equal(existsSync(at('A.assets')), false);
  // Put back by the person, it's theirs, and shared again.
  mkdirSync(at('A.assets'));
  renameSync(trashed, at('A.assets/gone.jpg'));
  const back = await syncWorkingFiles(h, input);
  assert.deepEqual([back.toDiscard, back.added.map(f => f.path)], [[], ['A.assets/gone.jpg']]);
});

test('one deleted elsewhere and changed here while the pass waited for another stays, and is taken in', async () => {
  const changedMeanwhile = () => writeFileSync(join(h.folder, 'gone.jpg'), 'changed here');
  const base = host(new Map([[refOf('slow').id, bytes('slow')]]));
  const h = {...base, readChunks: async function* (r: BlobRef) { changedMeanwhile(); yield* base.readChunks(r); }};
  writeFileSync(join(h.folder, 'gone.jpg'), 'gone');
  const input = {live: [{path: 'slow.jpg', ref: refOf('slow')}], seen: {'gone.jpg': [refOf('gone').id], 'slow.jpg': [refOf('slow').id]}, textExtensions: TEXT};
  for (const discards of [true, false]) {
    rmSync(join(h.folder, 'slow.jpg'), {force: true});
    h.memory = newFileMemory(null);
    h.hashes.clear();
    writeFileSync(join(h.folder, 'gone.jpg'), 'gone');
    const r = await syncWorkingFiles({...h, canWrite: false}, {...input, discards});
    assert.deepEqual([r.fetched, r.toDiscard ?? [], r.removed], [1, [], 0]);
    assert.equal(readFileSync(join(h.folder, 'gone.jpg'), 'utf8'), 'changed here');
  }
  assert.deepEqual((await syncWorkingFiles(h, {...input, discards: true})).added.map(f => f.path), ['gone.jpg']);
});
