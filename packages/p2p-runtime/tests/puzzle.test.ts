// The proof of work for public endpoints (puzzle.ts): its challenges are
// ALTCHA v2's, both ways (checked against altcha-lib, the reference), and a
// solution is taken once, for its own purpose, before it expires.

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { createChallenge, solveChallenge, verifySolution } from 'altcha-lib';
import { deriveKey as altchaArgon2id } from 'altcha-lib/algorithms/argon2id';
import { deriveKey as altchaSha } from 'altcha-lib/algorithms/sha';
import { argon2id } from '@noble/hashes/argon2.js';

import { PUZZLE_KDF, deriveKey, isPuzzleChallenge, puzzlePayload, puzzles, solvePuzzle, type PuzzleChallenge, type PuzzleKdf } from '../src/puzzle.ts';

const key = new Uint8Array(32).fill(7);
const random = (n: number) => new Uint8Array(randomBytes(n));
const small = { min: 20, max: 40 };
// Argon2id with little memory, so the tests that aren't about the cost run quickly.
const light: PuzzleKdf = { algorithm: 'ARGON2ID', memoryCost: 64, cost: 1 };
const make = (over: Partial<Parameters<typeof puzzles>[0]> = {}) => puzzles({ key, purpose: 'form:abc', random, kdf: light, work: small, ...over });

// Node's own Argon2 (altcha-lib's) arrived in Node 24.7.
const nodeArgon2 = 'argon2' in (await import('node:crypto'));

const kinds = [
  { name: 'Argon2id, at the defaults', kdf: PUZZLE_KDF as PuzzleKdf, theirs: altchaArgon2id, work: { min: 3, max: 6 }, skip: !nodeArgon2 },
  { name: 'SHA-256', kdf: { algorithm: 'SHA-256' } as PuzzleKdf, theirs: altchaSha, work: { min: 200, max: 400 }, skip: false },
];

for (const kind of kinds) {
  const mk = (over: Partial<Parameters<typeof puzzles>[0]> = {}) => make({ kdf: kind.kdf, work: kind.work, ...over });

  test(`${kind.name}: a challenge issued here is solved by ALTCHA (the widget’s library) and the solution taken here`, { skip: kind.skip }, async () => {
    const p = mk();
    const challenge = await p.issue();
    assert.equal(challenge.parameters.algorithm, kind.kdf.algorithm);
    const solved = await solveChallenge({ challenge: challenge as never, deriveKey: kind.theirs });
    assert.ok(solved);
    assert.deepEqual(await p.check({ challenge, solution: solved }), { ok: true });
  });

  test(`${kind.name}: a solution found here is the one ALTCHA would find, and the work is the issuer’s counter`, { skip: kind.skip }, async () => {
    const challenge = await mk().issue();
    const mine = (await solvePuzzle(challenge))!;
    const theirs = await solveChallenge({ challenge: challenge as never, deriveKey: kind.theirs });
    assert.equal(mine.counter, theirs!.counter);
    assert.equal(mine.derivedKey, theirs!.derivedKey);
    assert.ok(mine.counter >= kind.work.min && mine.counter <= kind.work.max);
  });

  test(`${kind.name}: a challenge made by ALTCHA with the same secrets is checked the same way (the formats agree)`, { skip: kind.skip }, async () => {
    // Our secrets are derived per purpose; reproduce them to sign with altcha-lib.
    const { hmac } = await import('@noble/hashes/hmac.js');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
    const secret = (what: string) => hex(hmac(sha256, key, new TextEncoder().encode(`workspace-sh/puzzle/v1\n${what}\nform:abc`)));
    const counter = kind.work.max;
    const challenge = await createChallenge({
      algorithm: kind.kdf.algorithm,
      cost: kind.kdf.algorithm === 'ARGON2ID' ? kind.kdf.cost : 1,
      ...(kind.kdf.algorithm === 'ARGON2ID' ? { memoryCost: kind.kdf.memoryCost, parallelism: 1 } : {}),
      counter,
      deriveKey: kind.theirs,
      data: { purpose: 'form:abc' },
      expiresAt: Math.floor(Date.now() / 1000) + 600,
      hmacSignatureSecret: secret('challenge'),
      hmacKeySignatureSecret: secret('key'),
    });
    assert.ok(isPuzzleChallenge(challenge));
    const solved = (await solvePuzzle(challenge as unknown as PuzzleChallenge))!;
    assert.equal(solved.counter, counter);
    assert.deepEqual(await mk().check({ challenge, solution: solved }), { ok: true });
    // And ALTCHA takes what this module would take.
    const theirs = await verifySolution({ challenge, solution: solved, deriveKey: kind.theirs, hmacSignatureSecret: secret('challenge'), hmacKeySignatureSecret: secret('key') });
    assert.equal(theirs.verified, true);
  });
}

test('the defaults ask for Argon2id with 4 MiB and one pass, as the widget names them', async () => {
  const challenge = await puzzles({ key, purpose: 'form:abc', random, work: { min: 1, max: 1 } }).issue();
  assert.equal(challenge.parameters.algorithm, 'ARGON2ID');
  assert.equal(challenge.parameters.memoryCost, 4096);
  assert.equal(challenge.parameters.cost, 1);
  assert.equal(challenge.parameters.parallelism, 1);
});

test('libsodium’s Argon2id (Bare, Node) and @noble/hashes’ (a browser) derive the same keys', async () => {
  const challenge = await make({ kdf: PUZZLE_KDF }).issue();
  for (const counter of [0, 1, 77]) {
    const password = new Uint8Array(20);
    password.set(Buffer.from(challenge.parameters.nonce, 'hex'), 0);
    new DataView(password.buffer).setUint32(16, counter, false);
    const js = argon2id(password, Buffer.from(challenge.parameters.salt, 'hex'), { t: 1, m: 4096, p: 1, dkLen: 32 });
    assert.equal(await deriveKey(challenge, counter), Buffer.from(js).toString('hex'));
  }
});

test('a challenge asking for more than this module solves is not solved', async () => {
  const challenge = await make().issue();
  const greedy = { ...challenge, parameters: { ...challenge.parameters, memoryCost: 1 << 20 } };
  assert.equal(isPuzzleChallenge(greedy), false);
  assert.equal(await solvePuzzle(greedy as PuzzleChallenge), null);
  const unknown = { ...challenge, parameters: { ...challenge.parameters, algorithm: 'SCRYPT' } };
  assert.equal(isPuzzleChallenge(unknown), false);
  assert.throws(() => puzzles({ key, purpose: 'x', random, kdf: { algorithm: 'ARGON2ID', memoryCost: 1 << 20, cost: 1 } }));
});

test('challenges asked for at once are issued one at a time, each with its own key', async () => {
  const p = make({ kdf: PUZZLE_KDF, work: { min: 2, max: 2 } });
  const many = await Promise.all(Array.from({ length: 8 }, () => p.issue()));
  assert.equal(new Set(many.map((c) => c.parameters.nonce)).size, 8);
  for (const c of many) assert.deepEqual(await p.check({ challenge: c, solution: (await solvePuzzle(c))! }), { ok: true });
});

test('the widget’s base64 payload is taken as well as an object', async () => {
  const p = make();
  const challenge = await p.issue();
  assert.deepEqual(await p.check(puzzlePayload(challenge, (await solvePuzzle(challenge))!)), { ok: true });
});

test('no solution is refused as missing', async () => {
  const p = make();
  for (const none of [undefined, null, '']) assert.deepEqual(await p.check(none), { ok: false, reason: 'missing' });
});

test('a solution is taken once', async () => {
  const p = make();
  const challenge = await p.issue();
  const payload = { challenge, solution: (await solvePuzzle(challenge))! };
  assert.deepEqual(await p.check(payload), { ok: true });
  assert.deepEqual(await p.check(payload), { ok: false, reason: 'reused' });
});

test('an expired challenge is refused', async () => {
  let t = Date.now();
  const p = make({ now: () => t, ttlS: 60 });
  const challenge = await p.issue();
  const solution = (await solvePuzzle(challenge))!;
  t += 61_000;
  assert.deepEqual(await p.check({ challenge, solution }), { ok: false, reason: 'expired' });
});

test('a wrong key, a changed challenge, or another purpose’s challenge is refused', async () => {
  const p = make();
  const challenge = await p.issue();
  const solution = (await solvePuzzle(challenge))!;
  const wrong = { ...solution, derivedKey: '00'.repeat(32) };
  assert.deepEqual(await p.check({ challenge, solution: wrong }), { ok: false, reason: 'invalid' });
  // Easier work asked for, by the solver: the signature no longer matches.
  const eased = { ...challenge, parameters: { ...challenge.parameters, keyPrefix: '0' } };
  assert.deepEqual(await p.check({ challenge: eased, solution }), { ok: false, reason: 'invalid' });
  const other = make({ purpose: 'join:xyz' });
  const theirs = await other.issue();
  assert.deepEqual(await p.check({ challenge: theirs, solution: (await solvePuzzle(theirs))! }), { ok: false, reason: 'other-purpose' });
  // Signed with another key altogether.
  const stranger = puzzles({ key: new Uint8Array(32).fill(9), purpose: 'form:abc', random, work: small });
  const forged = await stranger.issue();
  assert.deepEqual(await p.check({ challenge: forged, solution: (await solvePuzzle(forged))! }), { ok: false, reason: 'invalid' });
});

test('the work rises with the solutions taken recently, up to a limit, and eases back', async () => {
  let t = Date.now();
  const p = make({ now: () => t, load: { windowS: 60, step: 2, most: 3 } });
  assert.equal(p.factor(), 1);
  for (let i = 0; i < 4; i++) {
    const c = await p.issue();
    assert.equal((await p.check({ challenge: c, solution: (await solvePuzzle(c))! })).ok, true);
  }
  assert.equal(p.factor(), 3);
  const busy = await p.issue();
  assert.ok((await solvePuzzle(busy))!.counter >= small.min * 3);
  for (let i = 0; i < 4; i++) {
    const c = await p.issue();
    await p.check({ challenge: c, solution: (await solvePuzzle(c))! });
  }
  assert.equal(p.factor(), 3, 'never more than `most` times the base');
  t += 61_000;
  assert.equal(p.factor(), 1);
});

test('a challenge issued by one device is refused by another serving the same endpoint (one solution, one request)', async () => {
  const mine = make({ purpose: 'form:abc:did:key:member-a' });
  const theirs = make({ purpose: 'form:abc:did:key:member-b' });
  const c = await mine.issue();
  const payload = { challenge: c, solution: (await solvePuzzle(c))! };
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
