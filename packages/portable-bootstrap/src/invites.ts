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
import { sha256 } from '@workspace.sh/p2p-runtime';

/** How many bytes an invite key's seed is. */
export const INVITE_SEED_BYTES = 32;

/** The command an invite delegates, and its claim invokes. Covered by `/workspace/manage` and `/workspace`. */
export const INVITE_COMMAND = '/workspace/manage/members/invite';

/**
 * An invite as a joining device holds it: the invite key's seed, which is all
 * a link carries (workspace-protocol#197), and the chain delegating to that
 * key (a UCAN container) once the device has it, from the DHT or from the
 * device that answers its claim.
 */
export interface InviteToken {
  seed: Uint8Array;
  chain?: Uint8Array;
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

/** An invite as it is written in a link's `#invite=` fragment: its key's seed alone, 52 characters. */
export function encodeInvite(token: Pick<InviteToken, 'seed'>): string {
  if (token.seed.length !== INVITE_SEED_BYTES) throw new Error(`an invite key's seed is ${INVITE_SEED_BYTES} bytes`);
  return encodeZBase32(token.seed);
}

/**
 * The seed a link's `#invite=` fragment carries. The chain is found later:
 * on the DHT, or from the device that answers the claim.
 *
 * @throws if the text is not z-base-32, or isn't exactly a seed.
 */
export function decodeInvite(text: string): InviteToken {
  const bytes = decodeZBase32(text);
  // Exactly as it was written: a character added, dropped or changed is not the same invite.
  if (encodeZBase32(bytes) !== text) throw new Error('not an invite: it does not spell its bytes exactly');
  if (bytes.length !== INVITE_SEED_BYTES) throw new Error(`an invite is its key's ${INVITE_SEED_BYTES}-byte seed`);
  return { seed: bytes };
}

const CHAIN_KEY_CONTEXT = b4a.from('workspace invite chain\0');
const CHAIN_ASK_CONTEXT = b4a.from('workspace invite chain ask\0');

/** The key an invite's chain is sealed under on the DHT: only a holder of the link opens it. */
export function inviteChainKey(seed: Uint8Array): Uint8Array {
  return sha256(b4a.concat([CHAIN_KEY_CONTEXT, seed]));
}

/** What a joiner signs with the invite's key to be given its chain: bound to the joining device. */
export function chainAskMessage(claimer: string): Uint8Array {
  return b4a.concat([CHAIN_ASK_CONTEXT, b4a.from(claimer)]);
}
