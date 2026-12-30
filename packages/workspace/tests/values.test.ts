// Values as blocks, as a header names them, and what the log says of each
// (src/values.ts). On real stores: values-e2e.test.ts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import b4a from 'b4a';
import { didFromSeed, keyPairFromSeed, seal } from '@workspace.sh/p2p-runtime';

import { keyId, Keyring, readBlock, ROOT_SCOPE, sealBlock, type BlockHeader } from '../src/keys.ts';
import { MAX_VALUE_BYTES, openValue, paddedLength, readValuesHeader, sealValue, ValueIndex, valuesHeader, type EntryValues } from '../src/values.ts';
import type { ValueRef } from '../src/values-types.ts';
import { sealedEntry, TEST_CONTENT_KEY, TEST_KEY_REF } from './signers.ts';

const K0 = new Uint8Array(32).fill(9);
const KEY = new Uint8Array(32).fill(8);
const ref = { scope: ROOT_SCOPE, epoch: 0, id: keyId(KEY) };
const ringWith = (key: Uint8Array) => {
  const ring = new Keyring();
  ring.add({ scope: { kind: 'editors', path: 'elsewhere' }, epoch: 3, id: keyId(key) }, key);
  return ring;
};
const random = (n: number) => new Uint8Array(randomBytes(n));

test('a value reads back whole, whatever its length, from blocks under 4,096 bytes', () => {
  for (const length of [0, 1, 300, 3900, 3990, 4000, 4100, 8000, 60_000, MAX_VALUE_BYTES]) {
    const content = random(length);
    const blocks = sealValue(content, { ref, key: KEY }, K0);
    assert.ok(blocks.every((b) => b.byteLength < 4096), `${length}`);
    const opened = openValue(blocks, ringWith(KEY), [], K0);
    assert.equal(opened.state, 'here');
    assert.deepEqual(opened.state === 'here' && opened.bytes, content);
  }
  assert.throws(() => sealValue(new Uint8Array(MAX_VALUE_BYTES + 1), { ref, key: KEY }, K0), /at most/);
});

test('what a value’s size says of it is one of a few steps', () => {
  const sizes = new Set<string>();
  for (let length = 0; length < 60_000; length += 7) sizes.add(sealValue(new Uint8Array(length), { ref, key: KEY }, K0).map((b) => b.byteLength).join());
  assert.ok(sizes.size <= 16, `${sizes.size} sizes`);
  // An answer of three words and one of forty are the same.
  const [short, long] = [12, 240].map((n) => sealValue(new Uint8Array(n), { ref, key: KEY }, K0).map((b) => b.byteLength));
  assert.deepEqual(short, long);
  for (let n = 1; n < 2_000_000; n = Math.ceil(n * 1.13)) assert.ok(paddedLength(n) >= n && (n < 4055 || paddedLength(n) <= n * 1.25 + 4055), `${n}`);
});

test('a value opens with its key alone: another key, another workspace, or something else in its place, says so', () => {
  const content = b4a.from('a known answer');
  const blocks = sealValue(content, { ref, key: KEY }, K0);
  assert.deepEqual(openValue(blocks, ringWith(random(32)), [], K0), { state: 'locked' });
  assert.deepEqual(openValue(blocks, new Keyring(), [], K0), { state: 'locked' });
  assert.deepEqual(openValue(blocks, ringWith(KEY), [], random(32)), { state: 'damaged' });
  assert.deepEqual(openValue([seal(b4a.from('not a value'), K0)], ringWith(KEY), [], K0), { state: 'damaged' });
  assert.deepEqual(openValue([seal(new Uint8Array(0), K0)], ringWith(KEY), [], K0), { state: 'damaged' });
  // What names its key says which one, and nothing it seals.
  assert.ok(!Buffer.concat(blocks).includes('known answer'));
});

test('a value sealed to someone by their key opens for them and nobody else', () => {
  const [ann, ben] = [21, 22].map((n) => new Uint8Array(32).fill(n)) as [Uint8Array, Uint8Array];
  const self = (seed: Uint8Array) => [{ did: didFromSeed(seed), secretKey: keyPairFromSeed(seed).secretKey }];
  const blocks = sealValue(b4a.from('for Ann'), { to: [didFromSeed(ann)], random }, K0);
  const opened = openValue(blocks, ringWith(KEY), self(ann), K0);
  assert.equal(opened.state === 'here' && b4a.toString(opened.bytes), 'for Ann');
  assert.deepEqual(openValue(blocks, ringWith(KEY), self(ben), K0), { state: 'locked' });
  assert.throws(() => sealValue(b4a.from('x'), { to: ['nobody'], random }, K0), /did:key/);
  assert.throws(() => sealValue(b4a.from('x'), { to: [], random }, K0), /between 1 and/);
});

// ---------------------------------------------------------------------------
// In a header, and folded over the log
// ---------------------------------------------------------------------------

const ANNS = 'a1'.repeat(32); // Ann's writer key, and her values log
const ANNS_LOG = 'a2'.repeat(32);
const BENS = 'b1'.repeat(32);
const BENS_LOG = 'b2'.repeat(32);
const at = (log: string, first: number, count = 1): ValueRef => ({ log, first, count });

test('an import’s five hundred values take little of a header, and come back in order', () => {
  const values = Array.from({ length: 500 }, (_, i) => at(ANNS_LOG, i * 16, 16));
  const more = valuesHeader({ values: [...values, at(BENS_LOG, 3, 2), at(ANNS_LOG, 1)], clears: [at(ANNS_LOG, 9_000)], replaces: [{ from: at(BENS_LOG, 7), to: at(ANNS_LOG, 0, 16) }] });
  assert.ok(JSON.stringify(more).length < 3_000);
  const { header } = readBlock(sealBlock(b4a.from('{}'), TEST_KEY_REF, TEST_CONTENT_KEY, ['People.table'], more))!;
  assert.deepEqual(readValuesHeader(header), {
    values: [...values, at(BENS_LOG, 3, 2), at(ANNS_LOG, 1)],
    clears: [at(ANNS_LOG, 9_000)],
    replaces: [{ from: at(BENS_LOG, 7), to: at(ANNS_LOG, 0, 16) }],
    moved: [],
  });
  assert.equal(readValuesHeader(readBlock(sealedEntry('{}', ['a.md']))!.header), null);
  // More than a header holds is refused when it's written, not left for every reader to drop.
  const scattered = Array.from({ length: 400 }, (_, i) => at(ANNS_LOG, i * 2));
  assert.throws(() => sealBlock(b4a.from('{}'), TEST_KEY_REF, TEST_CONTENT_KEY, ['a.table'], valuesHeader({ values: scattered })), /as several/);
});

test('a header that doesn’t read says nothing of values', () => {
  const said = (more: Record<string, unknown>) => readValuesHeader({ paths: ['a'], key: TEST_KEY_REF, ...more } as BlockHeader);
  for (const values of ['x', [1], [{ log: 'zz', first: 0, counts: [1] }], [{ log: ANNS_LOG, first: -1, counts: [1] }], [{ log: ANNS_LOG, first: 0, counts: [0] }], [{ log: ANNS_LOG, first: 0, counts: [1e9] }], [{ log: ANNS_LOG, first: 0 }]]) {
    assert.equal(said({ values }), null, JSON.stringify(values));
  }
  assert.equal(said({ replaces: { from: [{ log: ANNS_LOG, first: 0, counts: [1, 1] }], to: [{ log: ANNS_LOG, first: 5, counts: [1] }] } }), null);
});

/** An index, and a log to fold into it: each entry by a writer, on paths, with what it says of values. */
function log() {
  const index = new ValueIndex((writer, l) => ({ [ANNS_LOG]: ANNS, [BENS_LOG]: BENS })[l] === writer);
  const say = (by: string, paths: string[], said: Partial<EntryValues>) => {
    const block = sealBlock(b4a.from('{}'), TEST_KEY_REF, TEST_CONTENT_KEY, paths, valuesHeader(said));
    index.add(b4a.concat([b4a.from([0xa1]), b4a.from(by, 'hex'), block]));
  };
  return { index, say };
}

test('a value is brought only by the writer whose log it is in', () => {
  const { index, say } = log();
  say(BENS, ['a.table'], { values: [at(ANNS_LOG, 0)] });
  assert.deepEqual(index.live(), [], 'Ben can’t bring Ann’s, and so can’t end it on a path of his');
  say(ANNS, ['a.table'], { values: [at(ANNS_LOG, 0)] });
  assert.deepEqual(index.live(), [at(ANNS_LOG, 0)]);
  assert.equal(index.now(at(ANNS_LOG, 1)), null);
  say(ANNS, [], { values: [at(ANNS_LOG, 1)] });
  assert.equal(index.now(at(ANNS_LOG, 1)), null, 'nor without a path');
});

test('a value is ended only by an entry on every path it was brought on', () => {
  const { index, say } = log();
  say(ANNS, ['a.table', 'b.table'], { values: [at(ANNS_LOG, 0)] });
  say(BENS, ['b.table'], { clears: [at(ANNS_LOG, 0)] });
  say(BENS, ['c.table'], { values: [at(BENS_LOG, 0)], replaces: [{ from: at(ANNS_LOG, 0), to: at(BENS_LOG, 0) }] });
  assert.deepEqual(index.now(at(ANNS_LOG, 0)), at(ANNS_LOG, 0));
  assert.deepEqual(index.ended(), []);
  say(BENS, ['b.table', 'a.table', 'c.table'], { clears: [at(ANNS_LOG, 0)] });
  assert.equal(index.now(at(ANNS_LOG, 0)), 'erased');
  assert.deepEqual(index.ended(), [{ ref: at(ANNS_LOG, 0), once: null }]);
});

test('sealed again, the old ref reads as the new one, and goes once that one is here', () => {
  const { index, say } = log();
  const [held, taken, deleted] = [at(ANNS_LOG, 0), at(BENS_LOG, 0), at(ANNS_LOG, 1)] as const;
  say(ANNS, ['a.table'], { values: [held] });
  say(BENS, ['a.table'], { values: [taken], replaces: [{ from: held, to: taken }] });
  say(ANNS, ['a.table'], { values: [deleted], replaces: [{ from: taken, to: deleted }] });
  for (const r of [held, taken, deleted]) assert.deepEqual(index.now(r), deleted);
  assert.deepEqual(index.live(), [deleted]);
  assert.deepEqual(index.ended(), [{ ref: held, once: deleted }, { ref: taken, once: deleted }]);
  assert.deepEqual(index.readingAs(deleted), [held, taken, deleted]);
  // Erased by any of its refs, all of it goes.
  say(BENS, ['a.table'], { clears: [taken] });
  assert.deepEqual(index.live(), []);
  assert.deepEqual(index.ended().map((e) => e.once), [null, null, null]);
});

test('two devices that seal one value again at once leave one, the first in the log', () => {
  const { index, say } = log();
  const [held, anns, bens] = [at(ANNS_LOG, 0), at(ANNS_LOG, 1), at(BENS_LOG, 0)] as const;
  say(ANNS, ['a.table'], { values: [held] });
  say(ANNS, ['a.table'], { values: [anns], replaces: [{ from: held, to: anns }] });
  say(BENS, ['a.table'], { values: [bens], replaces: [{ from: held, to: bens }] });
  assert.deepEqual(index.live(), [anns]);
  assert.deepEqual(index.now(bens), anns, 'what Ben’s device wrote of it still reads');
});

test('a value sealed again by someone who hadn’t heard it was erased is erased too', () => {
  const { index, say } = log();
  say(ANNS, ['a.table'], { values: [at(ANNS_LOG, 0)] });
  say(ANNS, ['a.table'], { clears: [at(ANNS_LOG, 0)] });
  say(BENS, ['a.table'], { values: [at(BENS_LOG, 0)], replaces: [{ from: at(ANNS_LOG, 0), to: at(BENS_LOG, 0) }] });
  assert.equal(index.now(at(BENS_LOG, 0)), 'erased');
  assert.deepEqual(index.live(), []);
});

test('an entry can’t end what it didn’t bring by calling it a replacement, nor make a ring of them', () => {
  const { index, say } = log();
  const [a, b] = [at(ANNS_LOG, 0), at(BENS_LOG, 0)] as const;
  say(ANNS, ['a.table'], { values: [a] });
  say(BENS, ['b.table'], { values: [b] });
  // Ben may edit both paths, and says his older value replaces Ann's.
  say(BENS, ['a.table', 'b.table'], { replaces: [{ from: a, to: b }] });
  assert.deepEqual(index.live(), [a, b]);
  const c = at(BENS_LOG, 1);
  say(BENS, ['a.table', 'b.table'], { values: [c], replaces: [{ from: a, to: c }, { from: c, to: c }] });
  assert.deepEqual(index.now(a), c);
});

test('the log rewritten from a block on says only what it says now', () => {
  const { index, say } = log();
  say(ANNS, ['a.table'], { values: [at(ANNS_LOG, 0), at(ANNS_LOG, 1)] });
  index.add(b4a.concat([b4a.from([0xa1]), b4a.from(ANNS, 'hex'), sealedEntry('{}', ['a.table'])]));
  say(ANNS, ['a.table'], { clears: [at(ANNS_LOG, 0)] });
  assert.equal(index.length, 3);
  index.truncate(2);
  assert.deepEqual(index.live(), [at(ANNS_LOG, 0), at(ANNS_LOG, 1)]);
  say(ANNS, ['a.table'], { clears: [at(ANNS_LOG, 1)] });
  assert.deepEqual(index.live(), [at(ANNS_LOG, 0)]);
});
