// Topic-layer authentication (#10) — the connect-time membership gate.
//
// Encryption keeps a departed or non-member peer from READING content. This
// is the second, distinct lever: keeping them from CONNECTING at all. An org
// peer rejects swarm connections from anyone who cannot present a current,
// valid UCAN proving workspace membership.
//
// The peer presents a UCAN invocation of `/workspace/files/read/connect`
// (https://github.com/ucan-wg/invocation), proven by its membership chain.
// Hyperswarm's Noise handshake authenticates each peer's static key, so the
// accepting side knows who is on the other end: the invocation must be signed
// by that key, name the accepting peer as its executor, expire within a
// minute, and never be seen twice. One sniffed off another connection names
// another issuer and another executor.
//
// This module is pure and transport-agnostic: it decides accept/reject given
// an authenticated key + a presented proof. The runtime wires it into the
// connection handler (sending/receiving proofs over the wire, calling
// presentMembership and verifyMembership, replicating only on a positive verdict). Keeping the
// decision logic here — independent of Hyperswarm — makes it fully testable
// without a network.
//
// See docs/permissions/permissions-model.md ("Lever 2 — Topic-layer") and
// docs/security/threat-model.md.

import {
  chainFor,
  checkInvocation,
  invocationContainer,
  invoke,
  readChains,
  type IsRevoked,
  type Principal,
  type ReplayStore,
} from '@workspace.sh/ucan-boundary';
import { didFromPublicKey, type Did } from '@workspace.sh/p2p-runtime';

/** The command a peer invokes to be let in to a workspace's swarm. */
export const CONNECT = '/workspace/files/read/connect';

/** How long a connect invocation lives, in seconds: long enough to cross a slow link, too short to be worth stealing. */
export const CONNECT_TTL = 60;

/**
 * What a connecting peer presents: a `/workspace/files/read/connect` invocation, signed
 * by its own key, naming the peer it is connecting to, with the chain that
 * makes it a member as its proofs, in one UCAN container.
 */
export async function presentMembership(input: {
  /** This peer. */
  self: Principal;
  /** Its membership: the chain from the workspace root to its own DID, as a container. */
  membership: Uint8Array;
  rootDid: Did;
  /** The remote peer's Noise key, authenticated by the handshake: the invocation names it. */
  remotePublicKey: Uint8Array;
  /** Whole seconds since epoch. */
  now?: number;
}): Promise<Uint8Array> {
  const proofs = input.self.did() === input.rootDid ? [] : chainFor(await readChains(input.membership), CONNECT);
  if (proofs === undefined) throw new Error('this membership does not let its holder connect');
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const inv = await invoke({
    issuer: input.self,
    audience: didFromPublicKey(input.remotePublicKey),
    subject: input.rootDid,
    cmd: CONNECT,
    proofs,
    expiration: now + CONNECT_TTL,
    now,
  });
  return invocationContainer(inv);
}

export interface VerifyMembershipInput {
  /** What the connecting peer presented: a connect invocation in a container. */
  proof: Uint8Array;
  /**
   * The remote peer's Noise static public key (32-byte ed25519), as
   * authenticated by the Hyperswarm handshake. This is the trust anchor —
   * the handshake proves the peer controls the matching secret key, and the
   * invocation must be signed by that key.
   */
  remotePublicKey: Uint8Array;
  /** The workspace root DID: the subject the chain must start at. */
  rootDid: Did;
  /** This peer: the executor the invocation must name. */
  self: Did;
  /** Remembers the invocations already accepted, so a copied one is refused. */
  replayStore: ReplayStore;
  /**
   * Whether a delegation, by CID, has been revoked (a `/ucan/revoke` on the
   * key delivery log). Any chain through a revoked delegation is refused.
   *
   * REQUIRED, and deliberately not defaulted. A caller with no revocations to
   * check passes `() => false`, which is a statement; leaving it out would be
   * an omission, and the two are indistinguishable once the compiler stops
   * asking. An optional field on this path fails open: a call site that forgot
   * it would admit revoked members and type-check perfectly
   * (workspace-sh/workspace#548, and #536 for the same shape elsewhere).
   */
  isRevoked: IsRevoked;
  /** Override "now" in whole seconds — for tests. */
  now?: number;
}

export interface MembershipVerdict {
  /** Whether the connection should be accepted. */
  ok: boolean;
  /** The verified member DID (derived from the authenticated key). Set iff ok. */
  did?: Did;
  /** Every DID the membership passed through: the root, each holder, the member. Set iff ok. */
  holders?: Did[];
  /** The CID of every delegation the membership rests on, root first. Set iff ok. */
  proofs?: string[];
  /** Human-readable rejection reason. Set iff !ok. */
  reason?: string;
}

/**
 * Decide whether to accept a connection from a peer presenting `proof`.
 *
 *   1. Derive the peer's DID from the authenticated Noise key.
 *   2. Check the invocation as UCAN Invocation 1.0 asks: signatures, the
 *      chain from this workspace's root, command coverage, times, revocation
 *      and replay, naming this peer as its executor (ucan-boundary's
 *      checkInvocation, on iso-ucan's Invocation.from).
 *   3. Require it to be signed by the peer on the other end of this
 *      connection: an invocation copied off another connection names its
 *      own issuer, which this one did not authenticate.
 *
 * Never throws on a bad proof — returns `{ ok: false, reason }`.
 */
export async function verifyMembership(input: VerifyMembershipInput): Promise<MembershipVerdict> {
  let peerDid: Did;
  try {
    peerDid = didFromPublicKey(input.remotePublicKey);
  } catch (err) {
    return { ok: false, reason: `bad remote key: ${(err as Error).message}` };
  }
  const checked = await checkInvocation(input.proof, {
    audience: input.self,
    subject: input.rootDid,
    cmd: CONNECT,
    // A view link's grant covers this command too, but only with the share's id as an argument.
    noArgs: true,
    maxTtl: CONNECT_TTL,
    replayStore: input.replayStore,
    isRevoked: input.isRevoked,
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
  if (!checked.ok) return { ok: false, reason: `UCAN invocation refused: ${checked.error}` };
  if (checked.invocation.issuer !== peerDid) {
    return { ok: false, reason: `the invocation was signed by ${checked.invocation.issuer}, not by this connection's ${peerDid}` };
  }
  return { ok: true, did: peerDid, holders: checked.holders, proofs: checked.proofs };
}
