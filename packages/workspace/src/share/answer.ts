// Who an answer to a public form is from: nobody, by a key made for that one
// answer. The answer's id is made from the key's public half, so whoever holds
// the secret half, and nobody else, can show later that the answer is theirs:
// to see it, or to have it erased. It can still be shown after the answer has
// gone, from the id alone, and it needs nothing kept about the sender. It also
// stops anyone sending an answer under an id somebody else's has.
//
// The id is the first 130 bits of a hash of the key, in the 26 characters a
// row's id has (z-base-32), so it looks like any other row's.
//
// Browser-safe, as form.ts is.

import b4a from 'b4a';
import sodium from 'sodium-universal';
import { keyPairFromSeed } from '@workspace.sh/p2p-runtime/did';
import { sha256 } from '@workspace.sh/p2p-runtime/hash';

const ALPHABET = 'ybndrfg8ejkmcpqxot1uwisza345h769';
const ID_LENGTH = 26;
const CONTEXT = b4a.from('workspace.sh form answer id v1\0');

/** The id of the answer signed with this key. */
export function answerIdOf(publicKey: Uint8Array): string {
  const hash = sha256(b4a.concat([CONTEXT, publicKey]));
  let out = '';
  let value = 0;
  let bits = 0;
  for (let i = 0; out.length < ID_LENGTH; i++) {
    value = ((value & 0xff) << 8) | hash[i]!;
    bits += 8;
    while (bits >= 5 && out.length < ID_LENGTH) {
      out += ALPHABET[(value >> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out;
}

/** A new answer's key, 32 random bytes, and the id it gives the answer. Kept from the first try to the last: the same key is the same answer. */
export function newAnswer(): { seed: Uint8Array; entry: string } {
  const seed = b4a.alloc(32);
  sodium.randombytes_buf(seed);
  return { seed: new Uint8Array(seed), entry: answerIdOf(keyPairFromSeed(seed).publicKey) };
}
