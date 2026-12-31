// @workspace.sh/portable-bootstrap
//
// Bundles a Workspace as a portable folder (or archive of one) carrying:
//   - a manifest binding workspaceId + createdAt + rootDid + topicId + log keys
//   - a root attestation signed by the rootDid (defeats tampering + replay)
//   - per-recipient bootstrap envelopes ({ucan, wrappedKey, resource} sealed
//     to each recipient's DID)
//
// This is the **offline / first-contact** carrier for permissions delivery.
// Distinct from the live key-delivery Hypercore log (issue #9), which handles
// ongoing churn between connected peers. Both carriers exist; they share the
// envelope shape and the underlying crypto.
//
// See:
//   - docs/format/workspace-format.md      — the on-disk format spec
//   - docs/permissions/permissions-model.md     — the protocol
//   - docs/security/threat-model.md          — what the attestation does and doesn't do

import {
  wrap,
  unwrap,
  sha256Hex,
  signWorkspaceAttestation,
  verifyWorkspaceAttestation,
  publicKeyFromDid,
  type Did,
  type SignedAttestation,
  type AttestationPayload,
} from '@workspace.sh/p2p-runtime';
import {
  chainContainer,
  chainFor,
  checkChain,
  delegate,
  principalFromSeed,
  readChains,
  type Principal,
  type Delegated,
  type CapabilityDescriptor,
} from '@workspace.sh/ucan-boundary';

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

export interface Manifest {
  /** Version of the `.workspace/` format. `FORMAT_VERSION` for anything this code writes. */
  formatVersion: number;
  /**
   * The workspace's identifier: the root DID's multibase key, `rootDid`
   * without its `did:key:` prefix (`uri-scheme.md` § The workspace
   * identifier). It is what a `workspace://v1/<id>` link carries.
   */
  workspaceId: string;
  /** Creation time, whole-seconds-since-epoch. */
  createdAt: number;
  /** `did:key:z…` of the workspace's root. Subject of the attestation. */
  rootDid: Did;
  /**
   * The Hyperswarm topic peers meet on, hex. A new workspace's is SHA-256 of
   * the root's 32-byte public key, the topic `uri-scheme.md` derives from a
   * link. Peers join the topic the signed manifest names.
   */
  topicId: string;
  /**
   * Hypercore public keys (hex) for the workspace's well-known logs, so a
   * peer opening the bundle can find them without an out-of-band exchange.
   * Signed by the attestation along with every other field here.
   */
  logs?: {
    /** The workspace's primary data log. */
    data: string;
    /** The live key delivery log (#9). */
    keyDelivery: string;
    /** Binary content (#234). */
    blobs?: string;
    /** The creator's values log: what its entries point to, kept where it can be erased (docs/format/values.md). */
    values?: string;
  };
}

/**
 * The version of a workspace this code makes, signed into its manifest and
 * kept for as long as the workspace is. It says how every device in it reads
 * its log: `workspaceApply` must give the same views on all of them, so a
 * change to what that writes or refuses needs a new number here, and with it
 * new workspaces (docs/sync/multi-writer.md § The same views on every device).
 * One with a later number is refused before anything of it is read
 * (`refuseLater`); one with an earlier number by `Workspace.open`.
 *
 * 2: what a table holds is kept where it can be erased, and a table's move is
 * a record of its own.
 */
export const FORMAT_VERSION = 2;

/** Said of a workspace a later version made. Nothing of it is read past its number, and nothing is written. */
export const MADE_LATER = 'this workspace was made by a later version of Workspace, so this one cannot open it';

/** Throw `MADE_LATER` for a manifest a later version wrote: before the rest of it is read, whose shape this version can't know. */
export function refuseLater(manifest: unknown): void {
  const version = (manifest as { formatVersion?: unknown } | null | undefined)?.formatVersion;
  if (typeof version === 'number' && version > FORMAT_VERSION) throw new Error(MADE_LATER);
}

const DID_KEY_PREFIX = 'did:key:';

/**
 * The workspace id a root DID makes: its multibase key.
 *
 * Throws for anything but an ed25519 `did:key`, the only root this format has.
 */
export function workspaceIdForRoot(rootDid: Did): string {
  rootPublicKey(rootDid);
  return rootDid.slice(DID_KEY_PREFIX.length);
}

/** The Hyperswarm topic a root DID makes: SHA-256 of its 32-byte public key, hex. */
export function topicIdForRoot(rootDid: Did): string {
  return sha256Hex(rootPublicKey(rootDid));
}

function rootPublicKey(rootDid: Did): Uint8Array {
  // publicKeyFromDid rejects every other method and key type.
  const key = publicKeyFromDid(rootDid);
  if (key.length !== 32) {
    throw new Error(`a workspace root must be an ed25519 did:key, got ${rootDid}`);
  }
  return key;
}

// ---------------------------------------------------------------------------
// Envelope
// ---------------------------------------------------------------------------

export interface Envelope {
  /** Recipient DID this envelope is addressed to. */
  recipient: Did;
  /** Resource URI the contained capability and key apply to. */
  resource: string;
  /**
   * The recipient's membership: UCAN delegations from the workspace root to
   * the recipient, in a UCAN container (https://github.com/ucan-wg/container).
   */
  ucan: Uint8Array;
  /** Symmetric key wrapped to the recipient's ed25519 public key. */
  wrappedKey: Uint8Array;
}

// ---------------------------------------------------------------------------
// Bundle (in-memory representation)
// ---------------------------------------------------------------------------

export interface Bundle {
  manifest: Manifest;
  attestation: SignedAttestation;
  envelopes: Envelope[];
}

// ---------------------------------------------------------------------------
// Creating a bundle
// ---------------------------------------------------------------------------

export interface RecipientInput {
  /** Recipient's stable identity. */
  did: Did;
  /** What resource URI the wrapped key + UCAN apply to. */
  resource: string;
  /** Symmetric key being delivered (typically 32 bytes for K0_org / K_n). */
  key: Uint8Array;
  /** What the recipient may do: one delegation per command the role carries (ROLE_COMMANDS). An editor when not given. */
  role?: MemberRole;
  /** Optional explicit expiration (whole-second epoch). Defaults to one year. */
  expiration?: number;
}

export interface CreateBundleInput {
  /** Defaults to `Math.floor(Date.now() / 1000)`. */
  createdAt?: number;
  /** Root principal. Its DID is the workspace's identity: the id and topic come from it. */
  root: Principal;
  /** Root's 64-byte ed25519 secret key for signing the attestation. */
  rootSecretKey: Uint8Array;
  /** One envelope produced per recipient. */
  recipients: readonly RecipientInput[];
  /** Optional well-known log keys recorded in the manifest. */
  logs?: { data: string; keyDelivery: string; blobs?: string; values?: string };
}

const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;

/**
 * Default expiration: one year from now (whole-second epoch). Computed at
 * call time, not from a workspace's `createdAt` (which may be long ago for a
 * re-issued envelope delivering keys to a newly-joined peer).
 */
/**
 * A member's role, and the commands it carries (docs/permissions/roles-and-sharing.md
 * § Grants). Each command is one delegation from the workspace root; a command
 * covers those beneath it, so most roles are one delegation and a grant fits
 * one DHT record (grants.ts).
 */
export type MemberRole = 'admin' | 'manager' | 'editor' | 'viewer';

export const ROLE_COMMANDS: Record<MemberRole, readonly string[]> = {
  admin: ['/workspace'],
  manager: ['/workspace/manage', '/workspace/files'],
  editor: ['/workspace/files'],
  viewer: ['/workspace/files/read'],
};

function defaultExpiration(): number {
  return Math.floor(Date.now() / 1000) + ONE_YEAR_SECONDS;
}

/**
 * Pass a grant on to another device: `holder`'s own delegation (`held`, the
 * chain it was given) extended by one link to `input.did`, and the key
 * wrapped to that DID. What comes out is an envelope like any other, whose
 * chain reads root → holder → recipient.
 *
 * The capability must be one `held` covers, and the new link never outlives
 * the one it extends.
 */
export async function delegateEnvelope(
  input: RecipientInput,
  holder: Principal,
  held: Uint8Array,
): Promise<Envelope> {
  const chains = await readChains(held);
  const wanted = input.expiration ?? defaultExpiration();
  // Each command this holder holds is passed on by one link; never more than it holds, never outliving it.
  const passed: Delegated[] = [];
  for (const chain of chains) {
    const leaf = chain.at(-1)!;
    if (leaf.audience !== holder.did()) {
      throw new Error(`cannot delegate a grant issued to ${leaf.audience} as ${holder.did()}`);
    }
    const expiration = leaf.expiration === null ? wanted : Math.min(wanted, leaf.expiration);
    // A powerline (no subject): a person's other device holds what the person holds, in each workspace its chain reaches.
    passed.push(...chain, await delegate({ issuer: holder, audience: input.did, subject: null, cmd: leaf.cmd, expiration }));
  }
  return {
    recipient: input.did,
    resource: input.resource,
    ucan: chainContainer(passed),
    wrappedKey: wrap(input.key, publicKeyFromDid(input.did)),
  };
}

/**
 * Build a single sealed envelope: a UCAN delegation (root → recipient on the
 * resource) plus the symmetric key wrapped to the recipient's DID.
 *
 * This is the atom both carriers share — the offline bundle
 * (`createBundle`) packs many of these into `.workspace/envelopes/`; the live
 * key delivery log (`publishDelivery`) appends them one at a time. Same
 * shape, same crypto, same validation on the other side.
 */
export async function createEnvelope(
  input: RecipientInput,
  issuer: Principal,
  /**
   * The issuer's own delegations from the root (a container), when the issuer
   * is an Admin or Manager rather than the root: each command is delegated on
   * from the issuer's chain that covers it.
   */
  issuerMembership?: Uint8Array,
): Promise<Envelope> {
  const expiration = input.expiration ?? defaultExpiration();
  const commands = ROLE_COMMANDS[input.role ?? 'editor'];
  const delegations: Delegated[] = [];
  if (issuerMembership === undefined) {
    for (const cmd of commands) delegations.push(await delegate({ issuer, audience: input.did, subject: issuer.did(), cmd, expiration }));
  } else {
    const chains = await readChains(issuerMembership);
    for (const cmd of commands) {
      const chain = chainFor(chains, cmd);
      if (!chain) throw new Error(`${issuer.did()} cannot give ${cmd}: its own delegations do not cover it`);
      const leaf = chain.at(-1)!;
      const until = leaf.expiration === null ? expiration : Math.min(expiration, leaf.expiration);
      delegations.push(...chain, await delegate({ issuer, audience: input.did, subject: chain[0]!.subject, cmd, expiration: until }));
    }
  }
  return {
    recipient: input.did,
    resource: input.resource,
    ucan: chainContainer(delegations),
    wrappedKey: wrap(input.key, publicKeyFromDid(input.did)),
  };
}

/**
 * Produce a bundle in memory. No disk I/O — caller is responsible for
 * serialising and writing to wherever (`.workspace/` directory, archive, etc.).
 */
export async function createBundle(input: CreateBundleInput): Promise<Bundle> {
  const createdAt = Math.floor(input.createdAt ?? Date.now() / 1000);
  const rootDid = input.root.did();

  if (input.rootSecretKey.length !== 64) {
    throw new Error(
      `rootSecretKey must be 64 bytes (sodium format), got ${input.rootSecretKey.length}`,
    );
  }

  const manifest: Manifest = {
    formatVersion: FORMAT_VERSION,
    workspaceId: workspaceIdForRoot(rootDid),
    createdAt,
    rootDid,
    topicId: topicIdForRoot(rootDid),
    ...(input.logs ? { logs: input.logs } : {}),
  };

  const attestationPayload: AttestationPayload = {
    workspaceId: manifest.workspaceId,
    createdAt,
    formatVersion: FORMAT_VERSION,
    topicId: manifest.topicId,
    ...(manifest.logs ? { logs: manifest.logs } : {}),
  };
  const attestation = signWorkspaceAttestation(attestationPayload, input.rootSecretKey);
  // The attestation names the key that signed it. Signed with a different
  // root's key, the bundle could never be opened.
  if (attestation.rootDid !== rootDid) {
    throw new Error('rootSecretKey is not the root principal\'s key');
  }

  // Each recipient gets one sealed envelope. Same atom the live key delivery
  // log appends one-at-a-time — see createEnvelope.
  const envelopes: Envelope[] = await Promise.all(
    input.recipients.map((r) => createEnvelope(r, input.root)),
  );

  return { manifest, attestation, envelopes };
}

// ---------------------------------------------------------------------------
// Consuming a bundle
// ---------------------------------------------------------------------------

export interface ConsumedEnvelope {
  /** Resource URI this delivery applies to. */
  resource: string;
  /** The unwrapped symmetric key. */
  key: Uint8Array;
  /** The membership, checked: one chain from the root to this peer per command, each root first. */
  chains: Delegated[][];
  /**
   * The commands it grants on the whole workspace, e.g. `/workspace/files`.
   * A chain a policy limits (to a folder, say) grants its command only where
   * each invocation's arguments meet the policy, and isn't listed here.
   */
  commands: string[];
}

export interface ConsumedBundle {
  workspaceId: string;
  rootDid: Did;
  /** The unwrapped envelope addressed to this peer, if one exists. */
  mine: ConsumedEnvelope | null;
}

export interface ConsumeBundleOptions {
  /** Override "now" in whole seconds — for tests. */
  now?: number;
}

export interface ConsumeEnvelopeOptions {
  /** Override "now" in whole seconds — for tests. */
  now?: number;
}

/**
 * Check that `manifest` is the one its root signed: a valid attestation, every
 * field equal to the signed payload, and an id that is the root's own key.
 * Throws, saying which, rather than trusting any of it.
 */
export function verifyManifest(
  manifest: Manifest,
  attestation: SignedAttestation,
): void {
  // Without a valid attestation nothing in the manifest is trustworthy: any
  // field could have been changed after the root signed it.
  if (!verifyWorkspaceAttestation(attestation)) {
    throw new Error('bundle attestation verification failed — refusing to proceed');
  }
  // Every field the manifest carries must be the one the root signed.
  // Otherwise the attestation is for a different workspace, or the manifest
  // points somewhere the root never did.
  const signed = attestation.payload;
  if (
    signed.workspaceId !== manifest.workspaceId ||
    signed.createdAt !== manifest.createdAt ||
    signed.formatVersion !== manifest.formatVersion ||
    signed.topicId !== manifest.topicId ||
    !sameLogs(signed.logs, manifest.logs) ||
    attestation.rootDid !== manifest.rootDid
  ) {
    throw new Error(
      'bundle attestation payload does not match manifest — refusing to proceed',
    );
  }
  // The id is the root's own key, not a value the root chose.
  if (manifest.workspaceId !== workspaceIdForRoot(manifest.rootDid)) {
    throw new Error('the workspace id is not its root DID\'s key — refusing to proceed');
  }
}

/**
 * Validate and unwrap a single envelope from one peer's perspective. The atom
 * both carriers share on the receiving side — `consumeBundle` calls it for the
 * envelope it finds on disk; `scanDeliveries` calls it for each delivery block
 * addressed to this peer.
 *
 *   1. Decode the UCAN; check its audience is this peer
 *   2. Validate the delegation chain terminates at the workspace root
 *      (`rootDid` is the canIssue authority)
 *   3. Unwrap the symmetric key with this peer's secret key
 *
 * Throws on audience mismatch, UCAN validation failure, or unwrap failure —
 * a partial trust signal is worse than refusing to proceed.
 */
export async function consumeEnvelope(
  envelope: Envelope,
  selfDid: Did,
  selfSecretKey: Uint8Array,
  rootDid: Did,
  opts: ConsumeEnvelopeOptions = {},
): Promise<ConsumedEnvelope> {
  if (selfSecretKey.length !== 64) {
    throw new Error(
      `selfSecretKey must be 64 bytes (sodium format), got ${selfSecretKey.length}`,
    );
  }
  const chains = await readChains(envelope.ucan);
  for (const chain of chains) {
    const leaf = chain.at(-1)!;
    if (leaf.audience !== selfDid) {
      throw new Error(`envelope UCAN audience mismatch: expected ${selfDid}, got ${leaf.audience}`);
    }
    // Each policy limits what an invocation may name (a path, a role); a grant
    // received has no arguments to hold it to, so its chain is checked without
    // them, and each invocation it later makes is checked with its own.
    const validation = await checkChain(chain, {
      holder: selfDid,
      subject: rootDid,
      cmd: leaf.cmd,
      policies: false,
      ...(opts.now !== undefined ? { now: opts.now } : {}),
    });
    if (!validation.ok) {
      throw new Error(`envelope UCAN validation failed: ${validation.error}`);
    }
  }
  const key = unwrap(envelope.wrappedKey, selfSecretKey);
  return {
    resource: envelope.resource,
    key,
    chains,
    commands: chains.filter((c) => c.every((d) => d.policy.length === 0)).map((c) => c.at(-1)!.cmd),
  };
}

/**
 * Consume a bundle from the perspective of a single peer:
 *   1. Verify the root attestation defeats tampering + replay
 *   2. Find the envelope addressed to this peer's DID, if any
 *   3. Validate the UCAN inside, with the workspace's root as the canIssue authority
 *   4. Unwrap the symmetric key
 *
 * Throws on attestation failure (the manifest cannot be trusted). Returns
 * `mine: null` if no envelope is addressed to this peer (their existence in
 * the workspace is still possible — they may receive keys via the live
 * delivery log instead). Throws on envelope-level integrity failure (a
 * partial trust signal would be worse than refusing to proceed).
 */
export async function consumeBundle(
  bundle: Bundle,
  selfDid: Did,
  selfSecretKey: Uint8Array,
  opts: ConsumeBundleOptions = {},
): Promise<ConsumedBundle> {
  if (selfSecretKey.length !== 64) {
    throw new Error(
      `selfSecretKey must be 64 bytes (sodium format), got ${selfSecretKey.length}`,
    );
  }

  // Step 1: a version this one reads, and the manifest the root signed.
  refuseLater(bundle.manifest);
  verifyManifest(bundle.manifest, bundle.attestation);

  // Step 2: find envelope.
  const myEnvelope = (() => {
    // The newest grant for the workspace itself (one let back in after a revocation holds a fresh one), else the first addressed here.
    const own = bundle.envelopes.filter((e) => e.recipient === selfDid);
    const whole = `workspace://v1/${bundle.manifest.workspaceId}`;
    return own.filter((e) => e.resource === whole).at(-1) ?? own[0];
  })();
  if (!myEnvelope) {
    return {
      workspaceId: bundle.manifest.workspaceId,
      rootDid: bundle.manifest.rootDid,
      mine: null,
    };
  }

  // Steps 3–4: validate the UCAN against the workspace root and unwrap the
  // key. Shared with the live key delivery log via consumeEnvelope.
  const mine = await consumeEnvelope(
    myEnvelope,
    selfDid,
    selfSecretKey,
    bundle.manifest.rootDid,
    opts.now !== undefined ? { now: opts.now } : {},
  );

  return {
    workspaceId: bundle.manifest.workspaceId,
    rootDid: bundle.manifest.rootDid,
    mine,
  };
}

function sameLogs(a: Manifest['logs'], b: Manifest['logs']): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.data === b.data && a.keyDelivery === b.keyDelivery && a.blobs === b.blobs && a.values === b.values;
}

// ---------------------------------------------------------------------------
// Serialisation — JSON-friendly form for disk
// ---------------------------------------------------------------------------

/** Serialised form of a bundle, ready to JSON.stringify. */
export interface SerialisedBundle {
  manifest: Manifest;
  attestation: SerialisedAttestation;
  envelopes: SerialisedEnvelope[];
}

interface SerialisedAttestation {
  payload: AttestationPayload;
  payloadBytes: string; // base64
  signature: string; // base64
  rootDid: Did;
}

export interface SerialisedEnvelope {
  recipient: Did;
  resource: string;
  ucan: string; // base64
  wrappedKey: string; // base64
}

/** Serialise a single envelope to a plain JSON-able object. */
export function serialiseEnvelope(e: Envelope): SerialisedEnvelope {
  return {
    recipient: e.recipient,
    resource: e.resource,
    ucan: bytesToBase64(e.ucan),
    wrappedKey: bytesToBase64(e.wrappedKey),
  };
}

/** Restore a single envelope from its serialised form. */
export function deserialiseEnvelope(s: SerialisedEnvelope): Envelope {
  return {
    recipient: s.recipient,
    resource: s.resource,
    ucan: base64ToBytes(s.ucan),
    wrappedKey: base64ToBytes(s.wrappedKey),
  };
}

/** Serialise a bundle to a plain JSON-able object. */
export function serialiseBundle(bundle: Bundle): SerialisedBundle {
  return {
    manifest: bundle.manifest,
    attestation: {
      payload: bundle.attestation.payload,
      payloadBytes: bytesToBase64(bundle.attestation.payloadBytes),
      signature: bytesToBase64(bundle.attestation.signature),
      rootDid: bundle.attestation.rootDid,
    },
    envelopes: bundle.envelopes.map(serialiseEnvelope),
  };
}

/** Restore a bundle from its serialised form. */
export function deserialiseBundle(s: SerialisedBundle): Bundle {
  return {
    manifest: s.manifest,
    attestation: {
      payload: s.attestation.payload,
      payloadBytes: base64ToBytes(s.attestation.payloadBytes),
      signature: base64ToBytes(s.attestation.signature),
      rootDid: s.attestation.rootDid,
    },
    envelopes: s.envelopes.map(deserialiseEnvelope),
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function base64ToBytes(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

// Convenience re-exports so callers don't need to import basic types from
// @workspace.sh/ucan-boundary directly when starting a bundle workflow.
export { principalFromSeed };
export type { CapabilityDescriptor, Delegated, Principal } from '@workspace.sh/ucan-boundary';

// Filesystem pack/unpack — write a bundle to a `.workspace/` folder layout
// per docs/format/workspace-format.md and read it back.
export { writeBundleFolder, readBundleFolder, updateBundleFolder } from './folder.ts';

// Live key delivery log (#9) — the second carrier. Publishes envelopes to a
// replicated Hypercore log and scans it for deliveries addressed to a peer.
export { decodeDelivery, encodeDelivery, publishDelivery, scanDeliveries } from './key-delivery.ts';
export type { Delivery, ScanResult, ScanDeliveriesOptions } from './key-delivery.ts';

// Revocation — the other kind of record the key delivery log carries, saying
// a device is no longer a member. Forward-only: it stops future connections
// and never recalls what already replicated.
export { createRevocations, publishRevocation, revocationHolds, scanRevocations } from './revocations.ts';
export type { Revocation, ScanRevocationsOptions, ScanRevocationsResult } from './revocations.ts';

// Grant records — how a device holding only a workspace:// link finds the
// envelope sealed for it, through DHT records.
export {
  MAX_ANSWERING,
  MAX_GRANTS,
  decodeGrant,
  decodeGrantIndex,
  readGrantIndex,
  encodeGrant,
  encodeGrantIndex,
  findGrant,
  grantTag,
} from './grants.ts';
export type { GrantEntry, GrantIndex } from './grants.ts';

// The welcome — the manifest and attestation a member sends a peer it has
// admitted, for a device that joined from a link.
export {
  JOIN_CODE_DIGITS,
  MAX_REQUEST_NAME,
  commitmentFor,
  commitmentHolds,
  decodeRequestMessage,
  encodeRequestMessage,
  envelopeFromGrantMessage,
  formatJoinCode,
  joinCode,
  requestTopicForRoot,
} from './requests.ts';
export type {
  AskMessage,
  ClaimMessage,
  ChainAskMessage,
  ChainMessage,
  ClaimRefusal,
  RefuseMessage,
  GrantMessage,
  NonceMessage,
  RequestMessage,
  RevealMessage,
} from './requests.ts';

// Invites — a delegation to a key made for one invite, carried with that key's
// seed in a link, and the z-base-32 it is written in.
export {
  INVITE_COMMAND,
  INVITE_SEED_BYTES,
  chainAskMessage,
  decodeInvite,
  decodeZBase32,
  encodeInvite,
  encodeZBase32,
  inviteChainKey,
} from './invites.ts';
export type { InviteToken } from './invites.ts';
export { MAX_WELCOME_BYTES, decodeWelcome, encodeWelcome } from './welcome.ts';
export type { Welcome } from './welcome.ts';

// Topic-layer auth (#10) — the connect-time membership gate. Decides whether
// to accept a swarm connection from a peer presenting a UCAN membership proof.
export { CONNECT, CONNECT_TTL, presentMembership, verifyMembership } from './membership.ts';
export type {
  VerifyMembershipInput,
  MembershipVerdict,
} from './membership.ts';

export {
  assertWorkspaceInvariants,
  checkWorkspaceInvariants,
  type CheckOptions,
  type Violation,
} from './conformance/invariants.ts';
