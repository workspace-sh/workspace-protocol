// Access request messages and the code two people compare.
//
// Everything a request carries arrives from a device that has passed no gate,
// so the tests here are mostly about what happens when it lies: a name that is
// too long, a nonce that is the wrong size, a revealed nonce that is not the
// one committed to, and bytes that claim more than they hold.

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { didFromSeed } from '@workspace.sh/p2p-runtime';

import {
  JOIN_CODE_DIGITS,
  MAX_REQUEST_NAME,
  commitmentFor,
  commitmentHolds,
  decodeRequestMessage,
  encodeRequestMessage,
  envelopeFromGrantMessage,
  formatJoinCode,
  joinCode,
  requestTopicForRoot,
  type ClaimMessage,
} from '../src/requests.ts';

const ROOT = didFromSeed(new Uint8Array(32).fill(1));
const JOINER = didFromSeed(new Uint8Array(32).fill(2));
const ADMIN = didFromSeed(new Uint8Array(32).fill(3));
const nonce = (fill: number) => new Uint8Array(32).fill(fill);
const RESOURCE = `workspace://v1/${ROOT.slice('did:key:'.length)}`;

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/** Decoding hands back whatever the platform's byte type is; compare contents. */
const plain = (bytes: Uint8Array) => Array.from(bytes);

test('every message round-trips', () => {
  const commitment = commitmentFor(nonce(9));
  const ask = decodeRequestMessage(encodeRequestMessage({ kind: 'ask', name: 'Sam’s phone', commitment }));
  assert.equal(ask.kind, 'ask');
  assert.equal(ask.kind === 'ask' ? ask.name : null, 'Sam’s phone');
  assert.deepEqual(ask.kind === 'ask' ? plain(ask.commitment) : null, plain(commitment));

  const nonceMessage = decodeRequestMessage(encodeRequestMessage({ kind: 'nonce', nonce: nonce(4) }));
  assert.equal(nonceMessage.kind, 'nonce');
  assert.deepEqual(nonceMessage.kind === 'nonce' ? plain(nonceMessage.nonce) : null, plain(nonce(4)));

  const reveal = decodeRequestMessage(encodeRequestMessage({ kind: 'reveal', nonce: nonce(5) }));
  assert.equal(reveal.kind, 'reveal');
  assert.deepEqual(reveal.kind === 'reveal' ? plain(reveal.nonce) : null, plain(nonce(5)));

  const grant = decodeRequestMessage(
    encodeRequestMessage({ kind: 'grant', ucan: new Uint8Array([1, 2, 3]), wrappedKey: new Uint8Array([4, 5]) }),
  );
  assert.equal(grant.kind, 'grant');
  assert.deepEqual(grant.kind === 'grant' ? plain(grant.ucan) : null, [1, 2, 3]);
  assert.deepEqual(grant.kind === 'grant' ? plain(grant.wrappedKey) : null, [4, 5]);
});

test('a name is at most 64 characters, refused rather than truncated', () => {
  const commitment = commitmentFor(nonce(1));
  const longest = 'é'.repeat(MAX_REQUEST_NAME);
  const encoded = encodeRequestMessage({ kind: 'ask', name: longest, commitment });
  assert.equal((decodeRequestMessage(encoded) as { name: string }).name, longest);

  assert.throws(
    () => encodeRequestMessage({ kind: 'ask', name: 'x'.repeat(MAX_REQUEST_NAME + 1), commitment }),
    /at most 64 characters/,
  );
});

test('a message that claims more than it holds is refused', () => {
  const encoded = encodeRequestMessage({ kind: 'ask', name: 'Phone', commitment: commitmentFor(nonce(2)) });
  assert.throws(() => decodeRequestMessage(encoded.slice(0, encoded.length - 2)), /truncated/);
  assert.throws(() => decodeRequestMessage(new Uint8Array([1, 0])), /truncated/);
  // A version this build does not read, and a kind that does not exist.
  assert.throws(() => decodeRequestMessage(new Uint8Array([9, 0, 0])), /not a request message/);
  assert.throws(() => decodeRequestMessage(new Uint8Array([1, 99, 0])), /not a request message/);
  // Trailing bytes are a different message pretending to be this one.
  const grant = encodeRequestMessage({ kind: 'grant', ucan: new Uint8Array([1]), wrappedKey: new Uint8Array([2]) });
  assert.throws(() => decodeRequestMessage(new Uint8Array([...grant, 0])), /trailing bytes/);
});

test('a joiner with an invite’s seed alone asks for its chain, and is sent it', () => {
  const ask = { kind: 'chain-ask' as const, key: new Uint8Array(32).fill(3), signature: new Uint8Array(64).fill(4) };
  const askBack = decodeRequestMessage(encodeRequestMessage(ask)) as typeof ask;
  assert.deepEqual([askBack.kind, plain(askBack.key), plain(askBack.signature)], ['chain-ask', plain(ask.key), plain(ask.signature)]);
  const chain = { kind: 'chain' as const, chain: new Uint8Array([5, 6, 7]) };
  const chainBack = decodeRequestMessage(encodeRequestMessage(chain)) as typeof chain;
  assert.deepEqual([chainBack.kind, plain(chainBack.chain)], ['chain', [5, 6, 7]]);
  assert.throws(() => encodeRequestMessage({ ...ask, key: new Uint8Array(31) }), /32-byte key/);
  assert.throws(() => decodeRequestMessage(new Uint8Array([...encodeRequestMessage(ask), 0])), /32-byte key/);
  assert.throws(() => encodeRequestMessage({ kind: 'chain', chain: new Uint8Array(0) }), /one chain/);
});

test('a nonce is 32 bytes on the way in and on the way out', () => {
  assert.throws(() => encodeRequestMessage({ kind: 'nonce', nonce: new Uint8Array(16) }), /32 bytes/);
  assert.throws(() => decodeRequestMessage(new Uint8Array([1, 1, ...new Uint8Array(16)])), /32 bytes/);
});

test('a grant message becomes an envelope addressed to this device', () => {
  const message = { kind: 'grant' as const, ucan: new Uint8Array([7]), wrappedKey: new Uint8Array([8]) };
  const envelope = envelopeFromGrantMessage(message, JOINER, RESOURCE);
  assert.equal(envelope.recipient, JOINER);
  assert.equal(envelope.resource, RESOURCE);
  assert.deepEqual(plain(envelope.ucan), [7]);
  assert.deepEqual(plain(envelope.wrappedKey), [8]);
});

// ---------------------------------------------------------------------------
// Commit, then reveal
// ---------------------------------------------------------------------------

test('only the nonce that was committed to is accepted', () => {
  const secret = randomBytes(32);
  const commitment = commitmentFor(secret);
  assert.equal(commitmentHolds(commitment, secret), true);
  assert.equal(commitmentHolds(commitment, randomBytes(32)), false);
  // A wrong-sized nonce is a false, not a throw: this arrives from a stranger.
  assert.equal(commitmentHolds(commitment, new Uint8Array(16)), false);
  assert.equal(commitmentHolds(new Uint8Array(16), secret), false);
});

// ---------------------------------------------------------------------------
// The code
// ---------------------------------------------------------------------------

test('both devices compute the same code, six digits, zeroes kept', () => {
  const args = {
    rootDid: ROOT,
    joinerDid: JOINER,
    adminDid: ADMIN,
    joinerNonce: nonce(11),
    adminNonce: nonce(12),
  };
  const code = joinCode(args);
  assert.equal(code, joinCode({ ...args }));
  assert.match(code, /^\d{6}$/);
  assert.equal(code.length, JOIN_CODE_DIGITS);
  assert.equal(formatJoinCode('004821'), '004 821');

  // A code that lost its leading zeroes would be read aloud wrong.
  const codes = new Set<string>();
  for (let i = 0; i < 400; i++) {
    codes.add(joinCode({ ...args, joinerNonce: randomBytes(32) }));
  }
  for (const c of codes) assert.match(c, /^\d{6}$/);
  // 400 draws from a million: repeats would mean far less entropy than six digits.
  assert.ok(codes.size > 395, `only ${codes.size} distinct codes in 400 draws`);
});

test('the code changes when anything it binds changes', () => {
  const base = {
    rootDid: ROOT,
    joinerDid: JOINER,
    adminDid: ADMIN,
    joinerNonce: nonce(11),
    adminNonce: nonce(12),
  };
  const code = joinCode(base);
  const other = didFromSeed(new Uint8Array(32).fill(4));
  // Each of these is a different pair of people, or a different exchange.
  assert.notEqual(joinCode({ ...base, joinerDid: other }), code);
  assert.notEqual(joinCode({ ...base, adminDid: other }), code);
  assert.notEqual(joinCode({ ...base, rootDid: other }), code);
  assert.notEqual(joinCode({ ...base, joinerNonce: nonce(13) }), code);
  assert.notEqual(joinCode({ ...base, adminNonce: nonce(13) }), code);
  // Swapping the two devices is a different code: the code is for a direction.
  assert.notEqual(joinCode({ ...base, joinerDid: ADMIN, adminDid: JOINER }), code);
  assert.throws(() => joinCode({ ...base, adminNonce: new Uint8Array(16) }), /32 bytes/);
});

// ---------------------------------------------------------------------------
// The topic
// ---------------------------------------------------------------------------

test('the request topic is its own, derived from the root key', () => {
  const topic = requestTopicForRoot(ROOT);
  assert.match(topic, /^[0-9a-f]{64}$/);
  assert.equal(topic, requestTopicForRoot(ROOT));
  assert.notEqual(topic, requestTopicForRoot(didFromSeed(new Uint8Array(32).fill(5))));
  // Not the workspace's own topic: members that are not admins never join it.
  assert.notEqual(topic, ROOT.slice('did:key:'.length));
});

// ---------------------------------------------------------------------------
// Claiming an invite
// ---------------------------------------------------------------------------

test('a claim carries the invitation and a name, and round-trips', () => {
  const invitation = randomBytes(700);
  const decoded = decodeRequestMessage(encodeRequestMessage({ kind: 'claim', name: 'a phone', invitation }));
  assert.equal(decoded.kind, 'claim');
  assert.equal((decoded as ClaimMessage).name, 'a phone');
  assert.deepEqual([...(decoded as ClaimMessage).invitation], [...invitation]);
});

test('a claim that is the wrong shape is refused rather than half-read', () => {
  const invitation = randomBytes(700);
  assert.throws(() => encodeRequestMessage({ kind: 'claim', name: 'x'.repeat(MAX_REQUEST_NAME + 1), invitation }), /at most/);
  assert.throws(() => encodeRequestMessage({ kind: 'claim', name: 'a phone', invitation: new Uint8Array(0) }), /one invitation/);

  const bytes = encodeRequestMessage({ kind: 'claim', name: 'a phone', invitation });
  assert.throws(() => decodeRequestMessage(bytes.slice(0, 10)), /truncated/);
  const extra = new Uint8Array(bytes.length + 1);
  extra.set(bytes);
  assert.throws(() => decodeRequestMessage(extra), /trailing bytes/);
});

test('an empty name is carried as given — a claim is answered, not judged', () => {
  const invitation = randomBytes(700);
  const decoded = decodeRequestMessage(encodeRequestMessage({ kind: 'claim', name: '', invitation }));
  assert.equal((decoded as ClaimMessage).name, '');
});

test('the kind tags on the wire never move', () => {
  // The index in KINDS is the tag a peer reads. Appending is safe; reordering
  // renames every message an older build sends, silently, in the field.
  const invitation = randomBytes(700);
  const nonce32 = randomBytes(32);
  const tagOf = (m: Parameters<typeof encodeRequestMessage>[0]) => encodeRequestMessage(m)[1];
  assert.equal(tagOf({ kind: 'ask', name: 'a', commitment: commitmentFor(nonce32) }), 0);
  assert.equal(tagOf({ kind: 'nonce', nonce: nonce32 }), 1);
  assert.equal(tagOf({ kind: 'reveal', nonce: nonce32 }), 2);
  assert.equal(tagOf({ kind: 'grant', ucan: new Uint8Array([1]), wrappedKey: new Uint8Array([2]) }), 3);
  assert.equal(tagOf({ kind: 'claim', name: 'a', invitation }), 4);
});
