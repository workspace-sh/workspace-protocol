// Invite secrets: the text a link carries, and what an admin stores instead
// of the secret.
//
// These are about what a bearer token has to refuse. An invite is authority in
// a string, so every way a string could be almost-right — a near-miss
// character, a spelling that decodes the same, the wrong length — has to be a
// refusal rather than a guess.

import test from 'node:test';
import assert from 'node:assert/strict';
import { containerEncode } from '@workspace.sh/ucan-boundary';
import { randomBytes } from 'node:crypto';

import {
  INVITE_SEED_BYTES,
  decodeInvite,
  decodeZBase32,
  encodeInvite,
  encodeZBase32,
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
  assert.equal(encodeZBase32(new Uint8Array(INVITE_SEED_BYTES)).length, 52);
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

test('an invite carries its key and its chain, in both directions', () => {
  const seed = randomBytes(INVITE_SEED_BYTES);
  const chain = containerEncode([randomBytes(300)], 'bytes');
  const text = encodeInvite({ seed, chain });
  const back = decodeInvite(text);
  assert.deepEqual([...back.seed], [...seed]);
  assert.deepEqual([...back.chain], [...chain]);
  // A chain that is not a UCAN container was never an invite.
  assert.throws(() => decodeInvite(encodeInvite({ seed, chain: randomBytes(300) })));

  assert.throws(() => encodeInvite({ seed: randomBytes(31), chain }), /32 bytes/);
  assert.throws(() => encodeInvite({ seed, chain: new Uint8Array(0) }), /chain/);
  // A key with no chain is not an invite, nor is less than a key.
  assert.throws(() => decodeInvite(encodeZBase32(randomBytes(INVITE_SEED_BYTES))), /key and the chain/);
  assert.throws(() => decodeInvite(''), /key and the chain/);
});
