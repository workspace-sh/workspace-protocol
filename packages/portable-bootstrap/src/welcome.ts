// The welcome — what a member sends a peer it has just admitted at the gate:
// the workspace's manifest and attestation.
//
// A device that joins from a workspace:// link holds a grant (its UCAN and the
// workspace key) and nothing else: no manifest, so no log keys, and no
// attestation. The member it connects to sends both once the device's proof
// has verified, and the device checks them against the root key its link
// named before trusting a field (docs/permissions/join-by-link.md, Decide 2).
//
// b4a rather than TextEncoder/TextDecoder: this file runs in the Bare worklet
// on iOS and Android (#243).

import b4a from 'b4a';

import type { Did, SignedAttestation } from '@workspace.sh/p2p-runtime';

import { deserialiseBundle, refuseLater, serialiseBundle, verifyManifest, type Bundle, type Manifest } from './index.ts';

const WELCOME_KIND = 'workspace/welcome@1';

/** The largest welcome a peer accepts. A manifest and attestation are about 2 KB. */
export const MAX_WELCOME_BYTES = 16 * 1024;

export interface Welcome {
  manifest: Manifest;
  attestation: SignedAttestation;
}

/** The bytes a member sends an admitted peer. */
export function encodeWelcome(welcome: Welcome): Uint8Array {
  const { manifest, attestation } = serialiseBundle({ ...welcome, envelopes: [] } satisfies Bundle);
  return b4a.from(JSON.stringify({ kind: WELCOME_KIND, manifest, attestation }));
}

/**
 * The manifest and attestation a welcome carries, once checked: they must be
 * for the workspace whose root is `rootDid`, and the manifest must be the one
 * that root signed (`verifyManifest`). Throws, saying why, otherwise.
 */
export function decodeWelcome(bytes: Uint8Array, rootDid: Did): Welcome {
  if (bytes.length > MAX_WELCOME_BYTES) throw new Error('a welcome is larger than any manifest');
  let parsed: unknown;
  try {
    parsed = JSON.parse(b4a.toString(bytes, 'utf8'));
  } catch {
    throw new Error('a welcome is not JSON');
  }
  const record = parsed as { kind?: unknown; manifest?: unknown; attestation?: unknown };
  if (record === null || typeof record !== 'object' || record.kind !== WELCOME_KIND) {
    throw new Error('not a welcome this version reads');
  }
  refuseLater(record.manifest);
  let welcome: Welcome;
  try {
    const restored = deserialiseBundle({
      manifest: record.manifest,
      attestation: record.attestation,
      envelopes: [],
    } as Parameters<typeof deserialiseBundle>[0]);
    welcome = { manifest: restored.manifest, attestation: restored.attestation };
  } catch {
    throw new Error('a welcome is malformed');
  }
  if (welcome.manifest?.rootDid !== rootDid) {
    throw new Error(`a welcome for another workspace (root ${String(welcome.manifest?.rootDid)})`);
  }
  verifyManifest(welcome.manifest, welcome.attestation);
  return welcome;
}
