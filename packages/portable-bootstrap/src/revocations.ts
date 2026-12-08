// Revocation blocks — how a workspace says a device is no longer a member
// (docs/permissions/permissions-model.md § revocation, docs/security/threat-model.md § forward-only
// revocation).
//
// These ride in the key delivery log, the same replicated log deliveries use.
// That log has always been tagged per record so it could hold more than one
// kind, and a scanner skips what it does not recognise: an older build meeting
// a revocation block ignores it rather than choking, and simply keeps
// admitting the device until its delegation expires.
//
// WHAT REVOCATION CAN AND CANNOT DO. It is forward-only, and saying so plainly
// matters more than the code does:
//
//   - It stops future connections: the gate refuses any chain through a
//     revoked delegation.
//   - Rotating the workspace key after it makes future writes unreadable to
//     the revoked device.
//   - It does NOT recall what already replicated. Whatever reached that device
//     is on that device. No protocol takes that back, here or anywhere, and a
//     UI that implies otherwise is lying to the person using it.
//
// WHAT A REVOCATION IS. A UCAN Revocation (1.0.0-rc.1): an invocation of
// `/ucan/revoke` naming a delegation by CID, signed by an issuer in that
// delegation's chain, with the path from a delegation it issued down to the
// revoked one as its witness, in a UCAN container. Revoking a member revokes
// each delegation the root gave it; any device that member vouched for falls
// with it, its chain passing through the revoked one. A revocation is never
// withdrawn: letting someone back in is a new delegation.
// https://github.com/ucan-wg/revocation
//
// b4a rather than Buffer: this file runs in the Bare worklet on iOS and
// Android (#243).

import b4a from 'b4a';

import { checkRevocation, readChains, revoke, type Principal } from '@workspace.sh/ucan-boundary';
import type { Did, Log } from '@workspace.sh/p2p-runtime';

/** The record kind, versioned so a later shape can be told apart rather than guessed at. */
const REVOCATION_KIND = 'workspace/revocation@2' as const;

/** A delegation this workspace has revoked. */
export interface Revocation {
  /** The revoked delegation's CID: every chain through it is refused. */
  cid: string;
  /** Who it was to: the member, or device, no longer admitted through it. */
  subject: Did;
  /** Who revoked it. */
  revoker: Did;
  /** When, whole seconds since epoch, as the revoker signed it. */
  at: number;
  /** The revocation as it travels: a UCAN container. */
  container: Uint8Array;
}

interface SerialisedRevocation {
  kind: typeof REVOCATION_KIND;
  /** The container, base64. */
  revocation: string;
}

/**
 * Revoke the delegations `memberships` (each a held chain, as a container) give
 * to their holders. `revoker` must have issued a delegation on each chain: the
 * root, for a membership it gave.
 */
export async function createRevocations(args: {
  revoker: Principal;
  /** The chains to cut, each ending at the delegation to revoke. */
  memberships: readonly Uint8Array[];
  rootDid: Did;
  /** Whole seconds since epoch. Defaults to now. */
  at?: number;
}): Promise<Revocation[]> {
  const at = args.at ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(at) || at < 0) throw new Error('a revocation time is whole seconds since epoch');
  const out: Revocation[] = [];
  for (const membership of args.memberships) {
    // One chain per command the membership carries: each is cut where it reaches its holder.
    for (const chain of await readChains(membership)) {
      const leaf = chain.at(-1)!;
      if (leaf.audience === args.rootDid) {
        // The root is the authority every chain starts at: revoking a delegation to it means nothing.
        throw new Error('a workspace root cannot revoke itself');
      }
      const from = chain.findIndex((d) => d.issuer === args.revoker.did());
      if (from < 0) throw new Error(`${args.revoker.did()} issued nothing on this chain, so cannot revoke it`);
      const container = await revoke({ issuer: args.revoker, path: chain.slice(from), context: chain.slice(0, from), meta: { at } });
      out.push({ cid: leaf.cid, subject: leaf.audience, revoker: args.revoker.did(), at, container });
    }
  }
  return out;
}

/** Check a revocation is real and about this workspace. */
export async function revocationHolds(container: Uint8Array, rootDid: Did): Promise<Revocation | null> {
  const checked = await checkRevocation(container);
  if (!checked.ok || checked.subject !== rootDid) return null;
  const at = checked.meta.at;
  return {
    cid: checked.revoked,
    subject: checked.audience,
    revoker: checked.revoker,
    at: typeof at === 'number' && Number.isSafeInteger(at) ? at : 0,
    container,
  };
}

/** Append a revocation to the key delivery log. Returns the log's new length. */
export async function publishRevocation(log: Log, revocation: Revocation): Promise<number> {
  if (!log.writable) throw new Error('key delivery log is not writable by this peer');
  const record: SerialisedRevocation = { kind: REVOCATION_KIND, revocation: b4a.toString(revocation.container, 'base64') };
  return log.append(b4a.from(JSON.stringify(record)));
}

export interface ScanRevocationsResult {
  /** Every valid revocation found, in the order the log holds them. */
  revocations: Revocation[];
  /** Scan up to here; pass back as `fromCursor` so history is read once. */
  cursor: number;
}

export interface ScanRevocationsOptions {
  /** The workspace root: the subject a revoked chain must be about. */
  rootDid: Did;
  /** Resume from this block index (default 0). */
  fromCursor?: number;
  /** Told about a block that claims to be a revocation and is not a valid one. */
  onError?: (index: number, error: Error) => void;
}

/**
 * Read revocations out of the key delivery log.
 *
 * Blocks of any other kind are skipped in silence — the log is shared with
 * deliveries by design. A block that CLAIMS to be a revocation and fails to
 * verify is skipped too, but reported: it is either a corrupt block or someone
 * trying to evict a member they have no authority over, and neither should be
 * silent.
 *
 * Reads only the contiguous prefix. Past it a `get` waits for a peer to supply
 * the block, which for an offline log is forever — and a gate that hangs is
 * worse than one that has not yet heard about a revocation.
 */
export async function scanRevocations(log: Log, opts: ScanRevocationsOptions): Promise<ScanRevocationsResult> {
  const from = opts.fromCursor ?? 0;
  const to = log.contiguousLength ?? log.length;
  const revocations: Revocation[] = [];

  for (let index = from; index < to; index++) {
    let block: Uint8Array;
    try {
      block = await log.get(index);
    } catch (error) {
      // A block that cannot be read at all is worth saying out loud: it is the
      // difference between "nobody has been revoked" and "we could not tell".
      opts.onError?.(index, asError(error));
      continue;
    }
    // Anything that is not a revocation record is skipped in silence, and that
    // includes bytes that are not a record at all.
    let parsed: unknown;
    try {
      parsed = JSON.parse(b4a.toString(block, 'utf8'));
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== 'object') continue;
    const record = parsed as Partial<SerialisedRevocation>;
    if (record.kind !== REVOCATION_KIND) continue;
    try {
      if (typeof record.revocation !== 'string') throw new Error('a revocation block has no revocation');
      const revocation = await revocationHolds(b4a.from(record.revocation, 'base64'), opts.rootDid);
      if (revocation === null) throw new Error('a revocation block is not a valid revocation in this workspace');
      revocations.push(revocation);
    } catch (error) {
      opts.onError?.(index, asError(error));
    }
  }

  return { revocations, cursor: to };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
