// Invites — what a `workspace://v1/<id>#invite=<code>` link carries, and the
// z-base-32 it is written in (docs/permissions/join-by-link.md § Claiming an
// invite; docs/permissions/roles-and-sharing.md § Grants).
//
// An invite is a UCAN 1.0 delegation to a key made for that one invite: the
// inviting admin delegates `/workspace/manage/members/invite` to it, its policy fixing
// the role whoever claims it gets, its `exp` the invite's expiry. The link
// carries that key's seed and the delegation's chain. Claiming is an invocation
// signed with the seed, naming the claiming device, and any admin checks it the
// way every invocation is checked: the chain to the workspace's root, the
// policy against the arguments, revocation, and replay. Taking an invite back
// is a `/ucan/revoke` of that delegation. How many times it may be claimed is
// the one thing UCAN does not express; each admin keeps that count, keyed by
// the delegation's CID.
//
// Possession of the seed is still the whole claim, which is what makes an
// invite a link rather than a conversation; the limits are its blast radius.
//
// z-base-32 because a person may read an invite aloud or retype it: Zooko's
// alphabet drops the characters that are confused by eye (0/O, 1/l/I) and
// orders the rest so the common ones are easiest to say. `@workspace.sh/core`
// validates the shape of a link's fragment against this alphabet.
//
// b4a rather than Buffer: this file runs in the Bare worklet on iOS and
// Android (#243).

import b4a from 'b4a';
import { containerDecode } from '@workspace.sh/ucan-boundary';

/** How many bytes an invite key's seed is. */
export const INVITE_SEED_BYTES = 32;

/** The command an invite delegates, and its claim invokes. Covered by `/workspace/manage` and `/workspace`. */
export const INVITE_COMMAND = '/workspace/manage/members/invite';

/** What a link's `#invite=` fragment holds: the invite key's seed, and the chain delegating to it (a UCAN container). */
export interface InviteToken {
  seed: Uint8Array;
  chain: Uint8Array;
}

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

/** An invite as it is written in a link's `#invite=` fragment: the seed, then the chain. */
export function encodeInvite(token: InviteToken): string {
  if (token.seed.length !== INVITE_SEED_BYTES) throw new Error(`an invite key's seed is ${INVITE_SEED_BYTES} bytes`);
  if (token.chain.length === 0) throw new Error('an invite carries the chain delegating to its key');
  return encodeZBase32(b4a.concat([token.seed, token.chain]));
}

/**
 * The seed and chain a link's `#invite=` fragment carries. Decoding checks
 * shape only; the chain is checked when the invite is claimed.
 *
 * @throws if the text is not z-base-32, or too short to hold a seed and a chain.
 */
export function decodeInvite(text: string): InviteToken {
  const bytes = decodeZBase32(text);
  // Exactly as it was written: a character added, dropped or changed is not the same invite.
  if (encodeZBase32(bytes) !== text) throw new Error('not an invite: it does not spell its bytes exactly');
  if (bytes.length <= INVITE_SEED_BYTES) throw new Error('an invite holds a key and the chain delegating to it');
  const chain = bytes.slice(INVITE_SEED_BYTES);
  // The chain is a UCAN container; anything else was never an invite.
  containerDecode(chain);
  return { seed: bytes.slice(0, INVITE_SEED_BYTES), chain };
}
