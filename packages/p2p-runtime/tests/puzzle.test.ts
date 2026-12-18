// The proof of work for public endpoints (puzzle.ts): its challenges are
// ALTCHA v2's, both ways (checked against altcha-lib, the reference), and a
// solution is taken once, for its own purpose, before it expires.

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { createChallenge, solveChallenge, verifySolution } from 'altcha-lib';
import { deriveKey as altchaSha } from 'altcha-lib/algorithms/sha';

import { puzzlePayload, puzzles, solvePuzzle, type PuzzleChallenge } from '../src/puzzle.ts';

const key = new Uint8Array(32).fill(7);
const random = (n: number) => new Uint8Array(randomBytes(n));
const small = { min: 200, max: 400 };
const make = (over: Partial<Parameters<typeof puzzles>[0]> = {}) => puzzles({ key, purpose: 'form:abc', random, work: small, ...over });

test('a challenge issued here is solved by ALTCHA (the widget’s library) and the solution taken here', async () => {
  const p = make();
  const challenge = await p.issue();
  const solved = await solveChallenge({ challenge: challenge as never, deriveKey: altchaSha });
  assert.ok(solved);
  assert.deepEqual(await p.check({ challenge, solution: solved }), { ok: true });
});

test('a solution found here is the one ALTCHA would find, and the work is the issuer’s counter', async () => {
  const p = make();
  const challenge = await p.issue();
  const mine = solvePuzzle(challenge)!;
  const theirs = await solveChallenge({ challenge: challenge as never, deriveKey: altchaSha });
  assert.equal(mine.counter, theirs!.counter);
  assert.equal(mine.derivedKey, theirs!.derivedKey);
  assert.ok(mine.counter >= small.min && mine.counter <= small.max);
});

test('a challenge made by ALTCHA with the same secrets is checked the same way (the formats agree)', async () => {
  // Our secrets are derived per purpose; reproduce them to sign with altcha-lib.
  const { hmac } = await import('@noble/hashes/hmac.js');
  const { sha256 } = await import('@noble/hashes/sha2.js');
  const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
  const secret = (what: string) => hex(hmac(sha256, key, new TextEncoder().encode(`workspace-sh/puzzle/v1\n${what}\nform:abc`)));
  const challenge = await createChallenge({
    algorithm: 'SHA-256',
    cost: 1,
    counter: 300,
    deriveKey: altchaSha,
    data: { purpose: 'form:abc' },
    expiresAt: Math.floor(Date.now() / 1000) + 600,
    hmacSignatureSecret: secret('challenge'),
    hmacKeySignatureSecret: secret('key'),
  });
  const solved = solvePuzzle(challenge as unknown as PuzzleChallenge)!;
  assert.equal(solved.counter, 300);
  assert.deepEqual(await make().check({ challenge, solution: solved }), { ok: true });
  // And ALTCHA takes what this module would take.
  const theirs = await verifySolution({ challenge, solution: solved, deriveKey: altchaSha, hmacSignatureSecret: secret('challenge'), hmacKeySignatureSecret: secret('key') });
  assert.equal(theirs.verified, true);
});

test('the widget’s base64 payload is taken as well as an object', async () => {
  const p = make();
  const challenge = await p.issue();
  assert.deepEqual(await p.check(puzzlePayload(challenge, solvePuzzle(challenge)!)), { ok: true });
});

test('no solution is refused as missing', async () => {
  const p = make();
  for (const none of [undefined, null, '']) assert.deepEqual(await p.check(none), { ok: false, reason: 'missing' });
});

test('a solution is taken once', async () => {
  const p = make();
  const challenge = await p.issue();
  const payload = { challenge, solution: solvePuzzle(challenge)! };
  assert.deepEqual(await p.check(payload), { ok: true });
  assert.deepEqual(await p.check(payload), { ok: false, reason: 'reused' });
});

test('an expired challenge is refused', async () => {
  let t = Date.now();
  const p = make({ now: () => t, ttlS: 60 });
  const challenge = await p.issue();
  const solution = solvePuzzle(challenge)!;
  t += 61_000;
  assert.deepEqual(await p.check({ challenge, solution }), { ok: false, reason: 'expired' });
});

test('a wrong key, a changed challenge, or another purpose’s challenge is refused', async () => {
  const p = make();
  const challenge = await p.issue();
  const solution = solvePuzzle(challenge)!;
  const wrong = { ...solution, derivedKey: '00'.repeat(32) };
  assert.deepEqual(await p.check({ challenge, solution: wrong }), { ok: false, reason: 'invalid' });
  // Easier work asked for, by the solver: the signature no longer matches.
  const eased = { ...challenge, parameters: { ...challenge.parameters, keyPrefix: '0' } };
  assert.deepEqual(await p.check({ challenge: eased, solution }), { ok: false, reason: 'invalid' });
  const other = make({ purpose: 'join:xyz' });
  const theirs = await other.issue();
  assert.deepEqual(await p.check({ challenge: theirs, solution: solvePuzzle(theirs)! }), { ok: false, reason: 'other-purpose' });
  // Signed with another key altogether.
  const stranger = puzzles({ key: new Uint8Array(32).fill(9), purpose: 'form:abc', random, work: small });
  const forged = await stranger.issue();
  assert.deepEqual(await p.check({ challenge: forged, solution: solvePuzzle(forged)! }), { ok: false, reason: 'invalid' });
});

test('the work rises with the solutions taken recently, up to a limit, and eases back', async () => {
  let t = Date.now();
  const p = make({ now: () => t, load: { windowS: 60, step: 2, most: 3 } });
  assert.equal(p.factor(), 1);
  for (let i = 0; i < 4; i++) {
    const c = await p.issue();
    assert.equal((await p.check({ challenge: c, solution: solvePuzzle(c)! })).ok, true);
  }
  assert.equal(p.factor(), 3);
  const busy = await p.issue();
  assert.ok(solvePuzzle(busy)!.counter >= small.min * 3);
  for (let i = 0; i < 4; i++) {
    const c = await p.issue();
    await p.check({ challenge: c, solution: solvePuzzle(c)! });
  }
  assert.equal(p.factor(), 3, 'never more than `most` times the base');
  t += 61_000;
  assert.equal(p.factor(), 1);
});

test('a challenge issued by one device is refused by another serving the same endpoint (one solution, one request)', async () => {
  const mine = make({ purpose: 'form:abc:did:key:member-a' });
  const theirs = make({ purpose: 'form:abc:did:key:member-b' });
  const c = await mine.issue();
  const payload = { challenge: c, solution: solvePuzzle(c)! };
  assert.equal((await theirs.check(payload)).ok, false);
  assert.deepEqual(await mine.check(payload), { ok: true });
});

test('anything that isn’t a payload is refused, never thrown', async () => {
  const p = make();
  for (const junk of ['not base64 json', 42, {}, { challenge: {}, solution: {} }, { challenge: { parameters: {} }, solution: {} }]) {
    const r = await p.check(junk);
    assert.equal(r.ok, false);
  }
});
