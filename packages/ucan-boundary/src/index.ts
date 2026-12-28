// @workspace.sh/ucan-boundary
//
// The one module that touches a UCAN library. Other packages import from here,
// never from `iso-ucan` or `iso-signatures`, so the library behind it can change
// without their import surface changing.
//
// Tokens are UCAN 1.0 delegations (https://github.com/ucan-wg/delegation),
// through `iso-ucan`. A capability this module is given as `{ can, with }`
// becomes, in the token:
//
//   cmd  `/${can}`                          e.g. `/workspace/read`
//   sub  the workspace root's DID           the authority the chain ends at
//   pol  [["==", ".resource", with]]        the resource, as the spec asks
//                                           external resources be expressed
//
// Public surface (all opaque to consumers):
//   - generatePrincipal / principalFromSeed — identity material
//   - didOf / didToPublicKey — DID encoding and decoding
//   - issueDelegation — sign a delegation, optionally on top of a parent chain
//   - validateDelegation — verify a chain back to the resource's root
//   - toBytes / fromBytes — transport-friendly serialisation
//   - chainHolders — every DID a chain passed through, the root first
//   - WHOLE_SECOND_FLOOR — UCAN times are whole seconds

import * as dagCbor from '@ipld/dag-cbor';
import { hashes as ed25519Hashes } from '@noble/ed25519';
import b4a from 'b4a';
import { base64 } from 'iso-base/rfc4648';
import { DIDKey } from 'iso-did/key';
import { EdDSASigner } from 'iso-signatures/signers/eddsa.js';
import { verify as verifyEd25519 } from 'iso-signatures/verifiers/eddsa.js';
import { Resolver } from 'iso-signatures/verifiers/resolver.js';
import { parse as parseDid } from 'iso-did';
import { Delegation } from 'iso-ucan/delegation';
import { decode as decodeEnvelope } from 'iso-ucan/envelope';
import { assertProofs, Invocation } from 'iso-ucan/invocation';
import { validate as policyAllows } from 'iso-ucan/policy';
import { KVReplayStore } from 'iso-ucan/replay';
import type { CID } from 'multiformats/cid';
import sodiumModule from 'sodium-universal';

const sodium = sodiumModule;

// Hashing and randomness come from sodium, never from the `crypto` global. This
// module packs into the mobile Bare worklet, which has no `crypto`; left alone,
// `@noble/ed25519` hashes with WebCrypto and `iso-ucan` draws nonces from it.
// The hook is the one `@noble/ed25519` provides for exactly this, and the
// instance set here is the one `iso-signatures` signs and verifies with.
function sha512(message: Uint8Array): Uint8Array<ArrayBuffer> {
  const digest = b4a.alloc(64);
  sodium.crypto_hash_sha512(digest, message);
  return digest;
}
ed25519Hashes.sha512 = sha512;
ed25519Hashes.sha512Async = async (message) => sha512(message);

function randomNonce(): Uint8Array {
  const nonce = b4a.alloc(12);
  sodium.randombytes_buf(nonce);
  return nonce;
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Stable peer identity. did:key:z6Mk… (ed25519). */
export type Did = `did:key:${string}`;

/**
 * Opaque handle to a signing principal. Consumers pass it to issueDelegation
 * but cannot inspect its internals.
 */
export interface Principal {
  did(): Did;
  /** Internal — do not access. */
  // eslint-disable-next-line @typescript-eslint/naming-convention
  readonly _signer: unknown;
}

/**
 * Opaque handle to a UCAN delegation and the chain beneath it. Construct via
 * issueDelegation or fromBytes; pass to validateDelegation or toBytes.
 */
export interface DelegationToken {
  /** Public-only metadata safe to inspect without breaking the boundary. */
  readonly meta: {
    readonly issuer: Did;
    readonly audience: Did;
    readonly capabilities: readonly CapabilityDescriptor[];
    readonly expiration?: number;
    readonly notBefore?: number;
  };
  /** Internal — do not access. */
  // eslint-disable-next-line @typescript-eslint/naming-convention
  readonly _delegation: unknown;
}

/** A capability the issuer is granting the audience. */
export interface CapabilityDescriptor {
  /** e.g. "workspace/read", "table/edit" */
  readonly can: string;
  /** Resource URI, e.g. "workspace://v1/<id>" */
  readonly with: string;
}

/** Result of validating a delegation chain. */
export type ValidationResult =
  | { ok: true; audience: Did; capability: CapabilityDescriptor }
  | { ok: false; error: string };

/**
 * The DID that is the root authority over a resource: the only principal whose
 * self-issued delegation can start a chain granting it. Return `null` when the
 * resource has no root this caller recognises, and every chain is refused.
 */
export type RootForResource = (resourceUri: string) => Did | null;

/** UCAN times are whole seconds; fractional values are floored. */
export const WHOLE_SECOND_FLOOR = true;

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/** Leaf first: the token's own delegation, then each parent up to the root. */
type Chain = readonly Delegation[];

const verifierResolver = new Resolver({ Ed25519: verifyEd25519 });

function wrap(signer: EdDSASigner): Principal {
  return {
    did: () => signer.toString() as Did,
    _signer: signer,
  };
}

function signerOf(principal: Principal): EdDSASigner {
  return principal._signer as EdDSASigner;
}

function chainOf(token: DelegationToken): Chain {
  return token._delegation as Chain;
}

function commandFor(can: string): string {
  return `/${can}`;
}

/** The resource a delegation's policy names, or undefined if it names none. */
function resourceOf(policy: unknown): string | undefined {
  if (!Array.isArray(policy)) return undefined;
  for (const statement of policy) {
    if (Array.isArray(statement) && statement[0] === '==' && statement[1] === '.resource' && typeof statement[2] === 'string') {
      return statement[2];
    }
  }
  return undefined;
}

/**
 * Whether a delegation for `parent` also grants `child`. Commands are
 * `/`-separated: `/workspace` grants `/workspace/read`, never `/workspacefoo`,
 * and `/` grants everything.
 */
function commandCovers(parent: string, child: string): boolean {
  return parent === '/' || child === parent || child.startsWith(`${parent}/`);
}

function tokenFromChain(chain: Chain): DelegationToken {
  const leaf = chain[0]!;
  const resource = resourceOf(leaf.pol) ?? '';
  return {
    meta: {
      issuer: leaf.iss.toString() as Did,
      audience: leaf.aud.toString() as Did,
      capabilities: [{ can: leaf.cmd.slice(1), with: resource }],
      ...(leaf.exp !== null && leaf.exp !== undefined ? { expiration: leaf.exp } : {}),
      ...(leaf.nbf !== undefined ? { notBefore: leaf.nbf } : {}),
    },
    _delegation: chain,
  };
}

// ---------------------------------------------------------------------------
// Principals
// ---------------------------------------------------------------------------

/** Generate a fresh ed25519 keypair principal, from sodium's randomness (no `crypto` global in the worklet). */
export async function generatePrincipal(): Promise<Principal> {
  const seed = b4a.alloc(32);
  sodium.randombytes_buf(seed);
  return wrap(await EdDSASigner.generate(seed));
}

/**
 * Derive a principal from a 32-byte ed25519 seed.
 *
 * Same seed as @workspace.sh/p2p-runtime's `didFromSeed` produces the same DID,
 * so a Hypercore peer and its UCAN identity coincide.
 */
export async function principalFromSeed(seed: Uint8Array): Promise<Principal> {
  if (seed.length !== 32) {
    throw new Error(`seed must be 32 bytes, got ${seed.length}`);
  }
  return wrap(await EdDSASigner.generate(seed));
}

/** Convenience: extract the DID from a principal. */
export function didOf(p: Principal): Did {
  return p.did();
}

/**
 * Decode a `did:key:z6Mk…` to its underlying 32-byte ed25519 public key.
 *
 * Inverse of @workspace.sh/p2p-runtime/did.ts's `didFromSeed`. Used by callers
 * who need the recipient's raw public key (e.g. to wrap a symmetric key with
 * the wrap.ts primitive).
 */
export function didToPublicKey(did: Did): Uint8Array {
  return DIDKey.fromString(did).publicKey;
}

// ---------------------------------------------------------------------------
// Issue a delegation
// ---------------------------------------------------------------------------

export interface IssueOptions {
  readonly issuer: Principal;
  readonly audience: Did;
  /** Exactly one: a UCAN 1.0 delegation carries one command. */
  readonly capabilities: readonly CapabilityDescriptor[];
  /** Seconds since epoch, floored. Omit for no expiry. */
  readonly expiration?: number;
  /** Optional not-before time, whole seconds since epoch. */
  readonly notBefore?: number;
  /**
   * The chain this delegation extends, for sub-delegation. The first token's
   * chain is used; its root's subject becomes this delegation's subject.
   */
  readonly proofs?: readonly DelegationToken[];
}

export async function issueDelegation(opts: IssueOptions): Promise<DelegationToken> {
  if (opts.capabilities.length !== 1) {
    throw new Error(`a delegation carries exactly one capability, got ${opts.capabilities.length}`);
  }
  const capability = opts.capabilities[0]!;
  const parent = opts.proofs?.[0] ? chainOf(opts.proofs[0]) : [];
  const root = parent.at(-1);

  const delegation = await Delegation.create({
    iss: signerOf(opts.issuer),
    aud: opts.audience,
    sub: root ? root.sub : opts.issuer.did(),
    cmd: commandFor(capability.can),
    pol: [['==', '.resource', capability.with]],
    nonce: randomNonce(),
    // Null is "no expiry"; left undefined, the library would apply its own.
    exp: opts.expiration === undefined ? null : Math.floor(opts.expiration),
    ...(opts.notBefore === undefined ? {} : { nbf: Math.floor(opts.notBefore) }),
    // Issuing is not validating: a delegation that is already expired can be
    // made, and validateDelegation is what refuses it.
    now: 0,
    // iso-ucan types DIDs and policy selectors as template literals; these
    // values are those shapes at runtime.
  } as unknown as Parameters<typeof Delegation.create>[0]);

  return tokenFromChain([delegation, ...parent]);
}

// ---------------------------------------------------------------------------
// Validate a delegation chain
// ---------------------------------------------------------------------------

export interface ValidateOptions {
  /** The root authority over the capability's resource. */
  readonly rootForResource: RootForResource;
  /** Override "now" in whole seconds since epoch. Defaults to the clock. */
  readonly now?: number;
}

/**
 * Validate a delegation chain for the capability its leaf grants.
 *
 * Every link, the root's included, must:
 *   - carry a valid signature from the key its issuer DID encodes;
 *   - be delegated by the link above it (its issuer is that link's audience);
 *   - share the root's subject;
 *   - have a command that covers the leaf's, at a segment boundary;
 *   - have a policy that admits the leaf's resource;
 *   - be inside its expiry and not-before window.
 * And the root link must be self-issued (issuer is the subject) by the DID
 * `rootForResource` names for the resource.
 */
export async function validateDelegation(
  token: DelegationToken,
  opts: ValidateOptions,
): Promise<ValidationResult> {
  const capability = token.meta.capabilities[0];
  if (!capability) {
    return { ok: false, error: 'delegation has no capabilities' };
  }

  const now = opts.now ?? Math.floor(Date.now() / 1000);
  if (token.meta.expiration !== undefined && token.meta.expiration <= now) {
    return { ok: false, error: 'delegation expired' };
  }
  if (token.meta.notBefore !== undefined && now < token.meta.notBefore) {
    return { ok: false, error: 'delegation not yet valid' };
  }

  const chain = chainOf(token);
  const root = chain.at(-1)!;
  const subject = root.sub as string | null;
  const rootIssuer = root.iss.toString();

  const expectedRoot = opts.rootForResource(capability.with);
  if (expectedRoot === null) {
    return { ok: false, error: `no root authority is known for ${capability.with}` };
  }
  if (rootIssuer !== expectedRoot || subject !== rootIssuer) {
    return {
      ok: false,
      error: `chain does not terminate at ${expectedRoot} for ${capability.with} (root issuer was ${rootIssuer})`,
    };
  }

  const leafCommand = chain[0]!.cmd;
  for (let i = 0; i < chain.length; i++) {
    const link = chain[i]!;
    const issuer = link.iss.toString();

    try {
      // Re-decoded from its own bytes with the signature checked; `now: 0`
      // leaves expiry to the checks below, which report it by depth.
      await Delegation.from({ bytes: link.bytes, verifierResolver, now: 0 });
    } catch {
      return { ok: false, error: `chain link at depth ${i} is not signed by its issuer ${issuer}` };
    }

    const parent = chain[i + 1];
    if (parent !== undefined && issuer !== parent.aud.toString()) {
      return {
        ok: false,
        error: `chain break at depth ${i}: ${issuer} not delegated by ${parent.aud.toString()}`,
      };
    }
    if ((link.sub as string | null) !== subject) {
      return { ok: false, error: `chain link at depth ${i} names a different subject` };
    }
    if (!commandCovers(link.cmd, leafCommand) || !policyAllows({ resource: capability.with }, link.pol)) {
      return { ok: false, error: `chain link at depth ${i} does not carry the claimed capability` };
    }
    if (link.exp !== null && link.exp !== undefined && link.exp <= now) {
      return { ok: false, error: `chain link at depth ${i} is expired` };
    }
    if (link.nbf !== undefined && now < link.nbf) {
      return { ok: false, error: `chain link at depth ${i} is not yet valid` };
    }
  }

  return {
    ok: true,
    audience: token.meta.audience,
    capability,
  };
}

/**
 * Every DID the chain passed through, in order: the root, each holder that
 * delegated on, and last the audience the token was issued to. A grant made
 * straight from the root is `[root, audience]`.
 */
export function chainHolders(token: DelegationToken): Did[] {
  const chain = chainOf(token);
  const root = chain.at(-1);
  if (!root) return [];
  return [root.iss as Did, ...[...chain].reverse().map((d) => d.aud as Did)];
}

// ---------------------------------------------------------------------------
// Serialisation
// ---------------------------------------------------------------------------

/**
 * Serialise a delegation for transport (e.g. inside a Hypercore block): a
 * DAG-CBOR array of its chain's envelopes, leaf first.
 */
export async function toBytes(token: DelegationToken): Promise<Uint8Array> {
  return dagCbor.encode(chainOf(token).map((d) => d.bytes));
}

/**
 * Restore a delegation from the bytes produced by `toBytes`. Decoding checks
 * shape only; validateDelegation is what checks signatures and times.
 */
export async function fromBytes(bytes: Uint8Array): Promise<DelegationToken> {
  let envelopes: unknown;
  try {
    envelopes = dagCbor.decode(bytes);
  } catch (error) {
    throw new Error(`failed to decode delegation: ${(error as Error).message}`);
  }
  if (!Array.isArray(envelopes) || envelopes.length === 0 || !envelopes.every((e) => e instanceof Uint8Array)) {
    throw new Error('failed to decode delegation: expected a non-empty array of envelopes');
  }
  const chain: Delegation[] = [];
  for (const envelope of envelopes as Uint8Array[]) {
    try {
      chain.push(await Delegation.fromString(base64.encode(envelope), { now: 0 }));
    } catch (error) {
      throw new Error(`failed to decode delegation: ${(error as Error).message}`);
    }
  }
  return tokenFromChain(chain);
}


// ===========================================================================
// UCAN 1.0 in full: delegations, invocations, revocations, containers
// ===========================================================================
//
// Every use of a capability is an invocation (https://github.com/ucan-wg/invocation)
// carrying the delegations that prove it, checked by `iso-ucan`'s `Invocation.from`:
// signatures, principal and subject alignment, command coverage at segment
// boundaries, each delegation's policy against the invocation's `args`, time
// bounds, revocation and replay. Tokens travel together in a UCAN Container
// (https://github.com/ucan-wg/container). A revocation is an invocation of
// `/ucan/revoke` (https://github.com/ucan-wg/revocation, 1.0.0-rc.1).

/** A UCAN policy: statements over an invocation's `args` (https://github.com/ucan-wg/delegation#policy). */
export type Policy = readonly unknown[];

/** A signed delegation, opaque but for what is safe to read. */
export interface Delegated {
  /** Its canonical CID, as a string: what a revocation names. */
  readonly cid: string;
  readonly issuer: Did;
  readonly audience: Did;
  /** The subject the chain is about; null for a powerline delegation (any subject the issuer holds). */
  readonly subject: Did | null;
  readonly cmd: string;
  readonly policy: Policy;
  /** Whole seconds since epoch; null for none. */
  readonly expiration: number | null;
  readonly notBefore?: number;
  readonly meta?: Record<string, unknown>;
  /** The signed envelope, as it travels. */
  readonly bytes: Uint8Array;
  /** Internal — do not access. */
  // eslint-disable-next-line @typescript-eslint/naming-convention
  readonly _delegation: unknown;
}

/** A signed invocation and the delegations that prove it, root first. */
export interface Invoked {
  readonly cid: string;
  readonly issuer: Did;
  /** The executor, when it isn't the subject. */
  readonly audience?: Did;
  readonly subject: Did;
  readonly cmd: string;
  readonly args: Record<string, unknown>;
  readonly expiration: number | null;
  readonly bytes: Uint8Array;
  readonly proofs: readonly Delegated[];
}

/** Remembers invocations already seen until they expire, so none is accepted twice. */
export interface ReplayStore {
  checkAndSet(key: string, expiration: number | null): Promise<boolean>;
}

/** An in-memory replay store. */
export function replayStore(): ReplayStore {
  return new KVReplayStore();
}

/** Whether a delegation, by CID, has been revoked. */
export type IsRevoked = (cid: string) => boolean | Promise<boolean>;

function delegated(d: Delegation): Delegated {
  return {
    cid: d.cid.toString(),
    issuer: d.iss.toString() as Did,
    audience: d.aud as Did,
    subject: (d.sub ?? null) as Did | null,
    cmd: d.cmd,
    policy: d.pol as Policy,
    expiration: d.exp,
    ...(d.nbf === undefined ? {} : { notBefore: d.nbf }),
    ...(d.meta === undefined ? {} : { meta: d.meta }),
    bytes: d.bytes,
    _delegation: d,
  };
}

function delegationOf(token: Delegated): Delegation {
  return token._delegation as Delegation;
}

function invoked(inv: Invocation, proofs: readonly Delegated[]): Invoked {
  const p = inv.payload as { iss: string; aud?: string; sub: string; cmd: string; args: Record<string, unknown>; exp: number | null };
  return {
    cid: inv.cid.toString(),
    issuer: p.iss as Did,
    ...(p.aud ? { audience: p.aud as Did } : {}),
    subject: p.sub as Did,
    cmd: p.cmd,
    args: p.args,
    expiration: p.exp,
    bytes: inv.bytes,
    proofs,
  };
}

export interface DelegateOptions {
  readonly issuer: Principal;
  readonly audience: Did;
  /** The subject; null for a powerline delegation. */
  readonly subject: Did | null;
  /** e.g. `/workspace`. */
  readonly cmd: string;
  /** Narrows what an invocation's `args` may be. None: anything the command allows. */
  readonly policy?: Policy;
  /** Whole seconds since epoch; omit or null for none. */
  readonly expiration?: number | null;
  readonly notBefore?: number;
  readonly meta?: Record<string, unknown>;
}

/** Sign a delegation (https://github.com/ucan-wg/delegation). */
export async function delegate(opts: DelegateOptions): Promise<Delegated> {
  const d = await Delegation.create({
    iss: signerOf(opts.issuer),
    aud: opts.audience,
    sub: opts.subject,
    cmd: opts.cmd,
    pol: opts.policy ?? [],
    nonce: randomNonce(),
    exp: opts.expiration === undefined || opts.expiration === null ? null : Math.floor(opts.expiration),
    ...(opts.notBefore === undefined ? {} : { nbf: Math.floor(opts.notBefore) }),
    ...(opts.meta === undefined ? {} : { meta: opts.meta }),
    // Issuing is not checking: an expired delegation can be made, and is refused where it's used.
    now: 0,
  } as unknown as Parameters<typeof Delegation.create>[0]);
  return delegated(d);
}

/** Read a delegation from its envelope: its shape only. Signatures and times are checked where it's used. */
export async function readDelegation(bytes: Uint8Array): Promise<Delegated> {
  return delegated(await Delegation.fromString(base64.encode(bytes), { now: 0 }));
}

/** Read and verify a delegation on its own: its signature, and that it isn't revoked. */
export async function verifyDelegation(token: Delegated, opts: { isRevoked?: IsRevoked; now?: number } = {}): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await delegationOf(token).validate({
      verifierResolver,
      now: opts.now ?? Math.floor(Date.now() / 1000),
      ...(opts.isRevoked ? { isRevoked: async (cid: CID) => !!(await opts.isRevoked!(cid.toString())) } : {}),
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

export interface InvokeOptions {
  readonly issuer: Principal;
  /** The executor. Left out when it is the subject. */
  readonly audience?: Did;
  readonly subject: Did;
  readonly cmd: string;
  readonly args?: Record<string, unknown>;
  /** The delegations that prove it, root first. None when the issuer is the subject. */
  readonly proofs?: readonly Delegated[];
  /** Whole seconds since epoch; null for none. Default: five minutes from now. */
  readonly expiration?: number | null;
  /** Instead of an expiration, seconds from now. */
  readonly ttl?: number;
  /** Override the nonce (a revocation's is empty). */
  readonly nonce?: Uint8Array;
  readonly meta?: Record<string, unknown>;
  /** Override "now" in whole seconds, for the proofs' check as it's made. */
  readonly now?: number;
}

/** Sign an invocation (https://github.com/ucan-wg/invocation), checking its proofs as it's made. */
export async function invoke(opts: InvokeOptions): Promise<Invoked> {
  const proofs = opts.proofs ?? [];
  const inv = await Invocation.create({
    iss: signerOf(opts.issuer),
    ...(opts.audience && opts.audience !== opts.subject ? { aud: opts.audience } : {}),
    sub: opts.subject,
    cmd: opts.cmd,
    args: opts.args ?? {},
    prf: proofs.map(delegationOf),
    nonce: opts.nonce ?? randomNonce(),
    ...(opts.expiration !== undefined ? { exp: opts.expiration === null ? null : Math.floor(opts.expiration) } : {}),
    ...(opts.ttl !== undefined ? { ttl: opts.ttl } : {}),
    ...(opts.meta && Object.keys(opts.meta).length > 0 ? { meta: opts.meta } : {}),
    verifierResolver,
    ...(opts.now === undefined ? {} : { now: opts.now }),
  } as unknown as Parameters<typeof Invocation.create>[0]);
  return invoked(inv, proofs);
}

// ---------------------------------------------------------------------------
// Containers (https://github.com/ucan-wg/container)
// ---------------------------------------------------------------------------

const CONTAINER_KEY = 'ctn-v1';
/** Header bytes: raw CBOR, and base64url without padding. */
const RAW = 0x40;
const BASE64URL = 0x43;

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}

/** Bundle tokens' bytes into a container: raw CBOR, or base64url text for a link. */
export function containerEncode(tokens: readonly Uint8Array[], as: 'bytes'): Uint8Array;
export function containerEncode(tokens: readonly Uint8Array[], as: 'text'): string;
export function containerEncode(tokens: readonly Uint8Array[], as: 'bytes' | 'text'): Uint8Array | string {
  const unique: Uint8Array[] = [];
  for (const t of [...tokens].sort(compareBytes)) if (!unique.length || compareBytes(unique.at(-1)!, t) !== 0) unique.push(t);
  const cbor = dagCbor.encode({ [CONTAINER_KEY]: unique });
  if (as === 'text') return String.fromCharCode(BASE64URL) + b4a.toString(b4a.from(cbor), 'base64url');
  const out = b4a.alloc(cbor.length + 1);
  out[0] = RAW;
  out.set(cbor, 1);
  return out;
}

/** Whether bytes say they are a container this module writes, by their first byte. Whether they hold one is for `containerDecode`. */
export function isContainer(bytes: Uint8Array): boolean {
  return bytes[0] === RAW;
}

/** The tokens in a container, as bytes. Compressed containers aren't read. */
export function containerDecode(container: Uint8Array | string): Uint8Array[] {
  let header: number;
  let cbor: Uint8Array;
  if (typeof container === 'string') {
    header = container.charCodeAt(0);
    const body = container.slice(1);
    if (header === BASE64URL) cbor = b4a.from(body, 'base64url');
    else if (header === 0x42) cbor = b4a.from(body, 'base64');
    else if (header === RAW) throw new Error('a raw container is bytes, not text');
    else throw new Error(`unsupported container header ${JSON.stringify(container[0] ?? '')}`);
  } else {
    header = container[0] ?? -1;
    if (header !== RAW) throw new Error(`unsupported container header 0x${header.toString(16)}`);
    cbor = container.subarray(1);
  }
  let decoded: unknown;
  try {
    decoded = dagCbor.decode(cbor);
  } catch (error) {
    throw new Error(`not a UCAN container: ${(error as Error).message}`);
  }
  const tokens = decoded && typeof decoded === 'object' ? (decoded as Record<string, unknown>)[CONTAINER_KEY] : undefined;
  if (!Array.isArray(tokens) || Object.keys(decoded as object).length !== 1 || !tokens.every((t) => t instanceof Uint8Array)) {
    throw new Error('not a UCAN container: expected a map with only ctn-v1, an array of tokens');
  }
  return tokens as Uint8Array[];
}

/** An invocation with its proofs, as one container. */
export function invocationContainer(inv: Invoked): Uint8Array {
  return containerEncode([inv.bytes, ...inv.proofs.map((p) => p.bytes)], 'bytes');
}

/** Which kind of token some bytes are: `dlg`, `inv`, or null when they aren't one. */
function kindOf(bytes: Uint8Array): 'dlg' | 'inv' | null {
  try {
    const spec = (decodeEnvelope({ envelope: bytes }) as { spec: string }).spec;
    return spec === 'dlg' || spec === 'inv' ? spec : null;
  } catch {
    return null;
  }
}

/** What a delegation says, as it travels: nothing about it has been checked yet, not its signature nor the shape of its policy. */
export interface DelegationClaims {
  readonly issuer: unknown;
  readonly audience: unknown;
  readonly subject: unknown;
  readonly cmd: unknown;
  readonly policy: unknown;
  readonly bytes: Uint8Array;
}

/**
 * Whether a caller could ever accept a delegation that says this. Asked of
 * every delegation in a container before any of them is checked or its policy
 * evaluated, so one that isn't a proof this caller knows costs nothing more.
 * It only refuses: a delegation let through is checked as it always is.
 */
export type AcceptDelegation = (claims: DelegationClaims) => boolean;

/** Throws unless `accept` takes every delegation among `tokens`. */
function screen(tokens: readonly Uint8Array[], accept: AcceptDelegation | undefined): void {
  if (accept === undefined) return;
  for (const bytes of tokens) {
    const { spec, payload } = decodeEnvelope({ envelope: bytes }) as unknown as { spec: string; payload: Record<string, unknown> };
    if (spec !== 'dlg') continue;
    if (!accept({ issuer: payload.iss, audience: payload.aud, subject: payload.sub ?? null, cmd: payload.cmd, policy: payload.pol, bytes })) {
      throw new Error('a delegation this caller does not accept');
    }
  }
}

/** The one invocation in a container, and its delegations by CID. */
async function unpack(
  container: Uint8Array | string,
  accept?: AcceptDelegation,
): Promise<{ invocation: Uint8Array; delegations: Map<string, Delegation> }> {
  const tokens = containerDecode(container);
  screen(tokens, accept);
  const invocations = tokens.filter((t) => kindOf(t) === 'inv');
  if (invocations.length !== 1) throw new Error(`a container must hold one invocation, it holds ${invocations.length}`);
  const delegations = new Map<string, Delegation>();
  for (const t of tokens) {
    if (kindOf(t) !== 'dlg') continue;
    const d = await Delegation.fromString(base64.encode(t), { now: 0 });
    delegations.set(d.cid.toString(), d);
  }
  return { invocation: invocations[0]!, delegations };
}

/**
 * The CIDs of the delegations an invocation's container carries, whether or
 * not it checks: what a revocation could name. Empty if it does not decode.
 */
export async function proofCids(container: Uint8Array | string): Promise<string[]> {
  try {
    return [...(await unpack(container)).delegations.keys()];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Checking an invocation
// ---------------------------------------------------------------------------

export interface CheckInvocationOptions {
  /** Who is checking it: the executor it must name (or, when it names none, the subject). */
  readonly audience: Did;
  /** The subject it must be about: the workspace's root. */
  readonly subject: Did;
  /** The command it must invoke, exactly. */
  readonly cmd: string;
  /** Whole seconds since epoch. Defaults to the clock. */
  readonly now?: number;
  /** Refuses an invocation seen before, until it expires. */
  readonly replayStore?: ReplayStore;
  /** Refuses a chain with a revoked delegation in it. */
  readonly isRevoked?: IsRevoked;
  /** It must expire within this many seconds. */
  readonly maxTtl?: number;
  /** Refuses a container holding a delegation this caller could never accept, before anything in it is checked. */
  readonly accept?: AcceptDelegation;
  /**
   * The command takes no arguments, so one that has any is refused. A
   * delegation narrowed by a policy on an argument (a live share's, on
   * `.share`) then can't be used for it: the argument that would satisfy the
   * policy isn't allowed, and without it the policy refuses.
   */
  readonly noArgs?: boolean;
}

export type InvocationCheck =
  | {
      ok: true;
      invocation: Invoked;
      /** Every DID the authority passed through: the root, each holder, then the invoker. */
      holders: Did[];
      /** The CID of every delegation in the chain, root first: what a later revocation would name. */
      proofs: string[];
    }
  | { ok: false; error: string };

/**
 * Why an invocation's proofs can't be a chain from the subject to its issuer for
 * the command, or null if they can: who issued each, to whom, about what. Asked
 * before the library evaluates a policy. It evaluates each as it walks, so a
 * chain from someone else's root would have its policies, which may be written
 * to be slow (a `like` with many `*`), run before it was refused. With this
 * asked first, and every signature checked before any policy, the only policies
 * run are ones signed by somebody the subject's own chain reached.
 */
function misaligned(invocation: Uint8Array, delegations: ReadonlyMap<string, Delegation>, opts: CheckInvocationOptions): string | null {
  const { subject, cmd } = opts;
  const { payload } = decodeEnvelope({ envelope: invocation }) as unknown as { payload: { iss: string; sub: string; cmd: string; args: object; prf: CID[] } };
  if (payload.sub !== subject) return `the invocation is about ${payload.sub}, not ${subject}`;
  if (payload.cmd !== cmd) return `the invocation is ${payload.cmd}, not ${cmd}`;
  if (opts.noArgs && Object.keys(payload.args).length > 0) return `${cmd} takes no arguments, and the invocation has ${Object.keys(payload.args).join(', ')}`;
  const issuer = parseDid(payload.iss).did;
  if (issuer === subject) return null;
  let holder: string = subject;
  for (const cid of payload.prf) {
    const d = delegations.get(cid.toString());
    if (d === undefined) return `proof ${cid.toString()} is not in the container`;
    if (parseDid(d.iss.toString()).did !== holder) return `proof ${cid.toString()} breaks the chain: it was not issued by ${holder}`;
    if ((d.sub ?? null) !== null && d.sub !== subject) return `proof ${cid.toString()} is about another subject`;
    if (!commandCovers(d.cmd, cmd)) return `proof ${cid.toString()} is for ${d.cmd}, which does not cover ${cmd}`;
    holder = parseDid(d.aud).did;
  }
  return holder === issuer ? null : `the proofs do not reach the issuer, ${issuer}`;
}

/**
 * Check a container holding one invocation and its proofs: everything UCAN
 * Invocation 1.0 asks (signatures, the chain's alignment, command coverage,
 * each policy against the args, time bounds, revocation, replay), then that it
 * is the command and subject this caller serves.
 */
export async function checkInvocation(container: Uint8Array | string, opts: CheckInvocationOptions): Promise<InvocationCheck> {
  try {
    const { invocation, delegations } = await unpack(container, opts.accept);
    const wrong = misaligned(invocation, delegations, opts);
    if (wrong !== null) return { ok: false, error: wrong };
    const now = opts.now ?? Math.floor(Date.now() / 1000);
    const inv = await Invocation.from({
      bytes: invocation,
      audience: parseDid(opts.audience),
      verifierResolver,
      now,
      resolveProof: async (cid: CID) => {
        const d = delegations.get(cid.toString());
        if (!d) throw new Error(`proof ${cid.toString()} is not in the container`);
        return d;
      },
      ...(opts.isRevoked ? { isRevoked: async (cid: CID) => !!(await opts.isRevoked!(cid.toString())) } : {}),
      ...(opts.replayStore ? { replayStore: opts.replayStore } : {}),
      ...(opts.maxTtl === undefined ? {} : { maxTtl: opts.maxTtl }),
    } as unknown as Parameters<typeof Invocation.from>[0]);
    const proofs = inv.delegations.map(delegated);
    const result = invoked(inv, proofs);
    // The library checks a powerline proof's subject against the invocation's; the root of a chain must be the subject itself.
    const holders = proofs.length === 0 ? [result.issuer] : [proofs[0]!.issuer, ...proofs.map((p) => p.audience)];
    return { ok: true, invocation: result, holders, proofs: proofs.map((p) => p.cid) };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

// ---------------------------------------------------------------------------
// Revocation (https://github.com/ucan-wg/revocation, 1.0.0-rc.1)
// ---------------------------------------------------------------------------
//
// An issuer in a delegation's chain revokes it with an invocation of
// `/ucan/revoke` about itself (it is its own authority over what it issued),
// naming the delegation by CID, with a path witness: the delegations from the
// one it issued down to the revoked one, carried in the same container. The
// nonce is empty, as the spec asks: revoking is idempotent.

export const REVOKE = '/ucan/revoke';

export interface RevokeOptions {
  /** An issuer in the revoked delegation's chain. */
  readonly issuer: Principal;
  /**
   * The delegations from the one the revoker issued down to the revoked one.
   * The revoked delegation alone, when the revoker issued it.
   */
  readonly path: readonly Delegated[];
  /** Said with it, and signed: a time, a reason. */
  readonly meta?: Record<string, unknown>;
  /**
   * The delegations above the path, carried in the container so a reader can
   * tell what the revoked chain was about when the path holds only powerlines.
   */
  readonly context?: readonly Delegated[];
}

/** Sign a revocation, as a container holding it and its path witness. */
export async function revoke(opts: RevokeOptions): Promise<Uint8Array> {
  const revoked = opts.path.at(-1);
  if (!revoked) throw new Error('a revocation names the delegation it revokes');
  if (opts.path[0]!.issuer !== opts.issuer.did()) throw new Error('the path must start at a delegation the revoker issued');
  const inv = await invoke({
    issuer: opts.issuer,
    subject: opts.issuer.did(),
    cmd: REVOKE,
    args: { revoke: revoked.cid, path: opts.path.map((d) => d.cid) },
    nonce: new Uint8Array(0),
    expiration: null,
    ...(opts.meta ? { meta: opts.meta } : {}),
  });
  return containerEncode([inv.bytes, ...(opts.context ?? []).map((d) => d.bytes), ...opts.path.map((d) => d.bytes)], 'bytes');
}

export type RevocationCheck =
  | {
      ok: true;
      /** The revoked delegation's CID. */
      revoked: string;
      revoker: Did;
      /** Who the revoked delegation was to. */
      audience: Did;
      /** The subject of the chain it was in: the workspace. */
      subject: Did | null;
      meta: Record<string, unknown>;
    }
  | { ok: false; error: string };

/**
 * Check a revocation: signed by its issuer, and its path witness a chain of
 * delegations, each signed, the first issued by the revoker and the last the
 * one revoked. It says nothing about who may hold the revoked delegation:
 * every chain through it is broken.
 */
export async function checkRevocation(container: Uint8Array | string): Promise<RevocationCheck> {
  try {
    const { invocation, delegations } = await unpack(container);
    const inv = await Invocation.from({
      bytes: invocation,
      verifierResolver,
      // Revocations last: their time doesn't run out.
      now: 0,
      resolveProof: async () => {
        throw new Error('a revocation is made on the revoker’s own authority');
      },
    } as unknown as Parameters<typeof Invocation.from>[0]);
    const p = inv.payload as { iss: string; sub: string; cmd: string; args: { revoke?: unknown; path?: unknown }; meta?: Record<string, unknown> };
    if (p.cmd !== REVOKE) return { ok: false, error: `not a revocation: ${p.cmd}` };
    if (parseDid(p.iss).did !== p.sub) return { ok: false, error: 'a revocation is about its own issuer' };
    const revokedCid = p.args.revoke;
    const path = p.args.path;
    if (typeof revokedCid !== 'string' || !Array.isArray(path) || path.length === 0 || !path.every((c) => typeof c === 'string')) {
      return { ok: false, error: 'a revocation names the delegation it revokes and its path' };
    }
    if (path.at(-1) !== revokedCid) return { ok: false, error: 'the path must end at the revoked delegation' };
    let expectedIssuer: string = p.sub;
    let subject: Did | null = null;
    let audience: Did | null = null;
    for (const cid of path as string[]) {
      const d = delegations.get(cid);
      if (!d) return { ok: false, error: `delegation ${cid} on the path is not in the container` };
      try {
        await d.validate({ verifierResolver, now: 0 });
      } catch (error) {
        return { ok: false, error: `delegation ${cid} on the path: ${(error as Error).message}` };
      }
      if (parseDid(d.iss.toString()).did !== expectedIssuer) return { ok: false, error: `delegation ${cid} on the path was not issued by ${expectedIssuer}` };
      if (subject === null) subject = (d.sub ?? null) as Did | null;
      audience = d.aud as Did;
      expectedIssuer = d.aud;
    }
    if (subject === null) {
      // A path of powerlines: the chain's root, carried as context, says what it was about.
      const first = delegations.get((path as string[])[0]!)!;
      let above = [...delegations.values()].find((d) => d.aud === first.iss.toString() && d !== first);
      while (above && (above.sub ?? null) === null) {
        const next: Delegation = above;
        above = [...delegations.values()].find((d) => d.aud === next.iss.toString() && d !== next);
      }
      subject = (above?.sub ?? null) as Did | null;
    }
    return { ok: true, revoked: revokedCid, revoker: p.sub as Did, audience: audience!, subject, meta: p.meta ?? {} };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

// ---------------------------------------------------------------------------
// Held chains
// ---------------------------------------------------------------------------
//
// What a member holds is a chain of delegations from the workspace's root to
// its own DID, carried as a container. It is checked as it arrives (an invite,
// a key delivery, a bundle) with the library's own proof checks, against the
// invocation its holder could make with it.

/** A chain of delegations, as a container. */
export function chainContainer(chain: readonly Delegated[]): Uint8Array {
  return containerEncode(chain.map((d) => d.bytes), 'bytes');
}

/**
 * The delegations in a container, ordered root first: the one whose issuer is
 * its subject, then each whose issuer is the audience before it. Throws unless
 * they make one unbroken chain.
 */
export async function readChain(container: Uint8Array | string): Promise<Delegated[]> {
  const all = await Promise.all(containerDecode(container).map(readDelegation));
  if (all.length === 0) throw new Error('an empty chain');
  const roots = all.filter((d) => d.subject !== null && parseDid(d.issuer).did === d.subject);
  if (roots.length !== 1) throw new Error(`a chain has one root, this has ${roots.length}`);
  const chain = [roots[0]!];
  const rest = all.filter((d) => d !== roots[0]);
  while (rest.length > 0) {
    const at = rest.findIndex((d) => parseDid(d.issuer).did === chain.at(-1)!.audience);
    if (at < 0) throw new Error('the delegations do not make one chain');
    chain.push(rest.splice(at, 1)[0]!);
  }
  return chain;
}

export interface CheckChainOptions {
  /** Who holds it: the last delegation's audience. */
  readonly holder: Did;
  /** The root it must start at. */
  readonly subject: Did;
  /** The command it must grant its holder. */
  readonly cmd: string;
  /** Arguments every policy on the way must admit. */
  readonly args?: Record<string, unknown>;
  /**
   * False to leave policies unchecked: for holding or handing on a grant,
   * whose policies bind each use of it (its invocations), not who holds it.
   * Signatures, times, revocation, the links and the commands are checked
   * all the same.
   */
  readonly policies?: false;
  /** Whole seconds since epoch; 0 checks no times. Defaults to the clock. */
  readonly now?: number;
  readonly isRevoked?: IsRevoked;
}

/** Whether a held chain, root first, lets its holder invoke `cmd` on `subject`: each link signed, valid and unrevoked, and aligned. */
export async function checkChain(chain: readonly Delegated[], opts: CheckChainOptions): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const now = opts.now ?? Math.floor(Date.now() / 1000);
    const proofs = chain.map(delegationOf);
    for (const d of proofs) {
      await d.validate({
        verifierResolver,
        now,
        ...(opts.isRevoked ? { isRevoked: async (cid: CID) => !!(await opts.isRevoked!(cid.toString())) } : {}),
      } as unknown as Parameters<Delegation['validate']>[0]);
    }
    if (proofs[0] && proofs[0].sub !== opts.subject) return { ok: false, error: `the chain is about ${proofs[0].sub ?? 'any subject'}, not ${opts.subject}` };
    if (opts.policies === false) {
      if (chain.length === 0) return { ok: false, error: 'an empty chain grants nothing' };
      if (chain[0]!.issuer !== opts.subject) return { ok: false, error: 'the chain does not start at its subject' };
      for (let i = 0; i < chain.length; i++) {
        const d = chain[i]!;
        // A powerline link (no subject) passes on whatever its issuer holds of this one.
        if (d.subject !== opts.subject && !(i > 0 && d.subject === null)) return { ok: false, error: `a link is about ${d.subject ?? 'any subject'}, not ${opts.subject}` };
        const next = chain[i + 1];
        if (next && next.issuer !== d.audience) return { ok: false, error: 'the chain is broken between two links' };
        if (next && !commandCovers(d.cmd, next.cmd)) return { ok: false, error: `${next.cmd} is not under ${d.cmd}` };
      }
      if (chain.at(-1)!.audience !== opts.holder) return { ok: false, error: `the chain ends at ${chain.at(-1)!.audience}, not ${opts.holder}` };
      if (!commandCovers(chain.at(-1)!.cmd, opts.cmd)) return { ok: false, error: `the chain does not grant ${opts.cmd}` };
      return { ok: true };
    }
    assertProofs({ iss: opts.holder, sub: opts.subject, cmd: opts.cmd, args: opts.args ?? {}, prf: proofs.map((d) => d.cid) } as unknown as Parameters<typeof assertProofs>[0], proofs);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

/**
 * Every chain in a container, each root first: one per delegation that ends at
 * the holder (the audience that delegates nothing on), walked up through the
 * delegation above it: the one to its issuer, about the same subject, whose
 * command covers its own. A member holds one chain per command its role carries.
 */
export async function readChains(container: Uint8Array | string, opts: { accept?: AcceptDelegation } = {}): Promise<Delegated[][]> {
  const tokens = containerDecode(container);
  screen(tokens, opts.accept);
  const all = await Promise.all(tokens.map(readDelegation));
  if (all.length === 0) throw new Error('an empty membership');
  const issuers = new Set<string>(all.map((d) => parseDid(d.issuer).did));
  const leaves = all.filter((d) => !issuers.has(d.audience) || parseDid(d.issuer).did === d.audience);
  const covers = (parent: string, child: string) => parent === '/' || child === parent || child.startsWith(`${parent}/`);
  const chains: Delegated[][] = [];
  for (const leaf of leaves) {
    const chain = [leaf];
    for (;;) {
      const head = chain[0]!;
      if (head.subject !== null && parseDid(head.issuer).did === head.subject) break;
      const above = all.filter(
        (d) => d !== head && d.audience === parseDid(head.issuer).did && (d.subject === head.subject || head.subject === null) && covers(d.cmd, head.cmd),
      );
      // Where more than one covers it (a command held both limited to a path and not), the one for
      // exactly its command, then one with no policy: what its holder delegated it from.
      const parent = above.find((d) => d.cmd === head.cmd && d.policy.length === 0) ?? above.find((d) => d.cmd === head.cmd) ?? above.find((d) => d.policy.length === 0) ?? above[0];
      if (!parent || chain.includes(parent)) throw new Error(`no delegation above ${head.cid} makes a chain to a root`);
      chain.unshift(parent);
    }
    chains.push(chain);
  }
  return chains;
}

/**
 * The chain among `chains` that grants `cmd`: its leaf's command covers it.
 * One with no policy on it comes first: a holder given a command both limited
 * (to a path, say) and not (connecting, joining) invokes it on the chain no
 * argument can fail, and a limited one only when that is all it holds.
 */
export function chainFor(chains: readonly (readonly Delegated[])[], cmd: string): readonly Delegated[] | undefined {
  const covers = (parent: string) => parent === '/' || cmd === parent || cmd.startsWith(`${parent}/`);
  const granting = chains.filter((c) => c.every((d) => covers(d.cmd)));
  return granting.find((c) => c.every((d) => d.policy.length === 0)) ?? granting[0];
}
