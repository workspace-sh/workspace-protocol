// The key a link's guest holds, derived rather than random, so the device
// that made a link can make the same link again with nothing stored
// (docs/network/live-share.md, "Sending a link again").
//
// It is BLAKE2b-256 keyed with the making device's identity seed, over a
// label and the share's id. Only that device has the seed, so only it can
// derive the key; every other member sees the guest's public key in the
// record and can serve and turn off the link, but cannot open it.

import b4a from 'b4a';
import sodium from 'sodium-universal';
import { didFromPublicKey, keyPairFromSeed } from '@workspace.sh/p2p-runtime/did';

const LABEL = 'workspace share guest v1';

/** The guest's key seed for share `id`, made by the device whose identity seed is `seed`. */
export function guestSeedFor(seed: Uint8Array, id: string): Uint8Array {
  const out = b4a.alloc(32) as Uint8Array;
  sodium.crypto_generichash(out, b4a.from(`${LABEL}${id}`, 'utf8'), seed);
  return out;
}

/** The guest's DID for share `id`, as the device with `seed` derives it. */
export function guestDidFor(seed: Uint8Array, id: string): string {
  return didFromPublicKey(keyPairFromSeed(guestSeedFor(seed, id)).publicKey);
}

const HOST_LABEL = 'workspace share host v1';

/**
 * The seed of a link's own key: what the members who serve it hold. Derived as the guest's is, and
 * independent of it, so whoever holds the link learns nothing of this.
 */
export function hostSeedFor(seed: Uint8Array, id: string): Uint8Array {
  const out = b4a.alloc(32) as Uint8Array;
  sodium.crypto_generichash(out, b4a.from(`${HOST_LABEL}${id}`, 'utf8'), seed);
  return out;
}
