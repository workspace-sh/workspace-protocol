// Invite secrets: the text a link carries, and what an admin stores instead
// of the secret.
//
// These are about what a bearer token has to refuse. An invite is authority in
// a string, so every way a string could be almost-right — a near-miss
// character, a spelling that decodes the same, the wrong length — has to be a
// refusal rather than a guess.

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import {
  INVITE_SECRET_BYTES,
  decodeInvite,
  decodeZBase32,
  encodeInvite,
  encodeZBase32,
  inviteIdFor,
} from '../src/invites.ts';

test('z-base-32 round-trips whatever length it is given', () => {
  for (const length of [0, 1, 2, 5, 16, 31, 32, 33, 64]) {
    const bytes = randomBytes(length);
    const text = encodeZBase32(bytes);
    assert.deepEqual([...decodeZBase32(text)], [...bytes], `length ${length}`);
  }
});

test('z-base-32 writes the alphabet it says it does', () => {
  // Worked by hand, so the encoder is checked against the spec rather than
  // against itself: 0x00 is five zero bits then three padded to zero, and
  // 0xff is five ones then three ones padded up to 11100.
  assert.equal(encodeZBase32(new Uint8Array([0x00])), 'yy');
  assert.equal(encodeZBase32(new Uint8Array([0xff])), '9h');
  assert.deepEqual([...decodeZBase32('9h')], [0xff]);

  // 32 bytes is 52 characters, which is the length an invite link carries.
  assert.equal(encodeZBase32(new Uint8Array(INVITE_SECRET_BYTES)).length, 52);
});

test('a spelling that is not the canonical one is refused', () => {
  // '99' decodes to the same 0xff as '9h', with padding bits that are not
  // zero. Allowing it would give one invite several spellings, and only the
  // spelling that was hashed would ever be recognised.
  assert.deepEqual([...decodeZBase32('9h')], [0xff]);
  assert.throws(() => decodeZBase32('99'), /padding/);
});

test('characters outside the alphabet are refused, including the confusable ones', () => {
  // The whole point of the alphabet: these four are the ones an eye slips on,
  // and none of them is in it.
  for (const character of ['0', 'l', 'v', '2']) {
    assert.throws(() => decodeZBase32(`yyyy${character}`), /not a z-base-32 character/);
  }
  assert.throws(() => decodeZBase32('YY'), /not a z-base-32 character/, 'upper case is a different string');
});

test('an invite is a fixed length, in both directions', () => {
  const secret = randomBytes(INVITE_SECRET_BYTES);
  const text = encodeInvite(secret);
  assert.deepEqual([...decodeInvite(text)], [...secret]);

  assert.throws(() => encodeInvite(randomBytes(31)), /32 bytes/);
  assert.throws(() => encodeInvite(randomBytes(33)), /32 bytes/);
  // Well-formed z-base-32 that is simply not an invite's length.
  assert.throws(() => decodeInvite(encodeZBase32(randomBytes(31))), /32 bytes/);
  assert.throws(() => decodeInvite(encodeZBase32(randomBytes(33))), /32 bytes/);
  // And a link that was copied short is refused rather than read as far as it
  // goes — the characters that are missing carried some of the secret.
  assert.throws(() => decodeInvite(text.slice(0, 51)));
  assert.throws(() => decodeInvite(''), /32 bytes/);
});

test('what the admin stores cannot be turned back into a link', () => {
  const secret = randomBytes(INVITE_SECRET_BYTES);
  const id = inviteIdFor(secret);

  assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(id, inviteIdFor(secret), 'the same secret must find the same record');
  assert.notEqual(id, inviteIdFor(randomBytes(INVITE_SECRET_BYTES)));
  // The stored id is a hash, so the secret is not sitting inside it.
  assert.equal(id.includes(encodeInvite(secret)), false);
  assert.throws(() => inviteIdFor(randomBytes(31)), /32 bytes/);
});
