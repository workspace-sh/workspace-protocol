// A device's or a person's key for one workspace, derived from their own seed
// (workspace-protocol#208): someone who joins a workspace with a separate
// identity is known there by keys that link to none of their others, and that
// come back from the same seed, so a recovery from seeds restores them.
//
// Pure computation with no native code (HKDF-SHA256 from @noble/hashes), so
// any app process can derive a seed before it hands it to the workspace
// child, on every platform alike: the same seed and workspace give the same
// bytes everywhere.

import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';

/** Whose key it is: the device's in that workspace, or the person's identity there. */
export type DerivedFor = 'device' | 'person';

const INFO = { device: 'workspace-sh/device/v1', person: 'workspace-sh/identity/v1' } as const;
const encoder = new TextEncoder();

/**
 * The 32-byte seed `seed` stands for in the workspace whose root is `rootDid`:
 * HKDF-SHA256 with the seed as input key material, no salt, and as info the
 * purpose and the root DID. Without `seed`, two derived seeds, or a derived
 * seed and `seed` itself, have nothing in common that can be found.
 */
export function workspaceSeed(seed: Uint8Array, rootDid: string, purpose: DerivedFor): Uint8Array {
  if (seed.length !== 32) throw new Error(`seed must be 32 bytes, got ${seed.length}`);
  if (!rootDid.startsWith('did:key:')) throw new Error('a workspace is named by its root’s did:key');
  return hkdf(sha256, seed, undefined, encoder.encode(`${INFO[purpose]}\n${rootDid}`), 32);
}
