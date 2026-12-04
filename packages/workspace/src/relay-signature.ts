// Whether a relay is Workspace's own: its description signed by the key in
// WORKSPACE_RELAY_SIGNER. Apart from relays.ts because it needs sodium.

import b4a from 'b4a';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- no types
import sodium from 'sodium-universal';
import { publicKeyFromDid, type Did } from '@workspace.sh/p2p-runtime';
import type { RelayDescription, SignedRelay } from './relays.ts';

/**
 * The key whose signature marks a relay as Workspace's own, as a did:key.
 * Its secret half is never in a repository: whoever holds it signs the list
 * in relays.ts with scripts/sign-relay.mts. Null until that key exists; until then
 * no relay is shown as Workspace's.
 */
export const WORKSPACE_RELAY_SIGNER: Did | null = null;

/** What is signed for a relay: every field a person relies on, so none can be changed after signing. */
export function relayMessage(r: RelayDescription): Uint8Array {
  return b4a.from(['workspace-relay-description/v1', r.url, r.kind, r.host, r.operator].join('\n'));
}

/** Whether `r` carries a valid signature from `signer`: only then is it shown as Workspace's. */
export function isWorkspaceRelay(r: SignedRelay, signer: Did | null = WORKSPACE_RELAY_SIGNER): boolean {
  if (signer === null || typeof r.signature !== 'string') return false;
  try {
    const sig = b4a.from(r.signature, 'hex');
    if (sig.length !== 64) return false;
    return sodium.crypto_sign_verify_detached(sig, relayMessage(r), b4a.from(publicKeyFromDid(signer))) === true;
  } catch {
    return false;
  }
}

