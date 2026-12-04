// Invite secrets — the bearer token a `workspace://v1/<id>#invite=<code>`
// link carries, and the z-base-32 it is written in (workspace-p2p-spike
// docs/permissions/join-by-link.md § Claiming an invite).
//
// A bearer invite is possession, not identity: holding the secret is the whole
// claim. That is what makes an invite link a link rather than a conversation,
// and it is why everything else about an invite is a limit — single use, an
// expiry, revocable — rather than a check on who is presenting it.
//
// The admin's device stores `inviteIdFor(secret)` and never the secret, so
// what it keeps cannot mint a working link. The secret exists in exactly two
// places: the link, and the moment a joiner presents it.
//
// z-base-32 because a person may read an invite aloud or retype it: Zooko's
// alphabet drops the characters that are confused by eye (0/O, 1/l/I) and
// orders the rest so the common ones are easiest to say. `@workspace.sh/core`
// already validates the shape of a link's fragment against this alphabet; this
// is the codec behind it.
//
// b4a rather than Buffer: this file runs in the Bare worklet on iOS and
// Android (#243).

import b4a from 'b4a';

import { sha256 } from '@workspace.sh/p2p-runtime';

/** How many bytes of randomness an invite is. */
export const INVITE_SECRET_BYTES = 32;

/** z-base-32, Zooko's alphabet: no 0, no l, no v, no 2. */
const ALPHABET = 'ybndrfg8ejkmcpqxot1uwisza345h769';

/**
 * `bytes` in z-base-32.
 *
 * Five bits per character, most significant first, with the final character
 * holding whatever is left over padded with zeroes — so 32 bytes is 52
 * characters.
 */
export function encodeZBase32(bytes: Uint8Array): string {
  let out = '';
  let value = 0;
  let bits = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(value >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/**
 * The bytes `text` encodes.
 *
 * Strict in both directions a bearer token needs it to be: a character outside
 * the alphabet is refused, and so is a trailing group whose padding bits are
 * not zero. Without the second check one invite would have several spellings,
 * and only the spelling that was hashed would ever be recognised.
 */
export function decodeZBase32(text: string): Uint8Array {
  const out = new Uint8Array(Math.floor((text.length * 5) / 8));
  let value = 0;
  let bits = 0;
  let at = 0;
  for (const character of text) {
    const index = ALPHABET.indexOf(character);
    if (index === -1) throw new Error(`'${character}' is not a z-base-32 character`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[at++] = (value >>> bits) & 0xff;
    }
  }
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) {
    throw new Error('z-base-32 has non-zero padding bits');
  }
  return out;
}

/** An invite secret as it is written in a link's `#invite=` fragment. */
export function encodeInvite(secret: Uint8Array): string {
  if (secret.length !== INVITE_SECRET_BYTES) {
    throw new Error(`an invite secret is ${INVITE_SECRET_BYTES} bytes`);
  }
  return encodeZBase32(secret);
}

/**
 * The secret a link's `#invite=` fragment carries.
 *
 * @throws if the text is not z-base-32, or not an invite's length.
 */
export function decodeInvite(text: string): Uint8Array {
  const secret = decodeZBase32(text);
  if (secret.length !== INVITE_SECRET_BYTES) {
    throw new Error(`an invite secret is ${INVITE_SECRET_BYTES} bytes`);
  }
  return secret;
}

/**
 * What an admin's device stores for an invite: SHA-256 of the secret, hex.
 *
 * Stored rather than the secret so that a copy of the store — a backup, a
 * synced data directory — cannot be turned back into a working link.
 *
 * Recognising a claim is a lookup of this id, not a comparison against each
 * stored one, so there is no secret-dependent comparison to time. A timing
 * signal would have to be inverted through SHA-256 before it named a secret
 * that works, which is not a shortcut anyone takes.
 */
export function inviteIdFor(secret: Uint8Array): string {
  if (secret.length !== INVITE_SECRET_BYTES) {
    throw new Error(`an invite secret is ${INVITE_SECRET_BYTES} bytes`);
  }
  return b4a.toString(sha256(secret), 'hex');
}
