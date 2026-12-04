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
//   - It stops future connections: the gate refuses the DID.
//   - Rotating the workspace key after it makes future writes unreadable to
//     the revoked device.
//   - It does NOT recall what already replicated. Whatever reached that device
//     is on that device. No protocol takes that back, here or anywhere, and a
//     UI that implies otherwise is lying to the person using it.
//
// WHY THE ROOT SIGNS. The log is single-writer, and its key is named in the
// signed manifest, so in v1 anything in it already came from the creating
// device. The signature is what makes a revocation mean something once that
// stops being true — more than one admin, or a revocation copied between
// carriers the way envelopes already are. It costs one signature.
//
// b4a rather than Buffer: this file runs in the Bare worklet on iOS and
// Android (#243).

import b4a from 'b4a';

import { publicKeyFromDid, sign, verify, type Did, type Log } from '@workspace.sh/p2p-runtime';

/**
 * The record kind. Versioned like the delivery kind beside it, so a later
 * shape can be told apart rather than guessed at.
 */
const REVOCATION_KIND = 'workspace/revocation@1' as const;

/** Domain separation: a signature here can never be read as one from elsewhere. */
const SIGNING_CONTEXT = 'workspace revocation\0';

/** A device the workspace root has said is no longer a member. */
export interface Revocation {
  /** The DID that is no longer admitted. */
  subject: Did;
  /** When the root revoked it, whole seconds since epoch. */
  at: number;
  /** The root's signature over the canonical payload. */
  signature: Uint8Array;
}

interface SerialisedRevocation {
  kind: typeof REVOCATION_KIND;
  subject: Did;
  at: number;
  /** Hex, because a log block is JSON. */
  signature: string;
}

/**
 * The bytes the root signs:
 * "workspace revocation\0" ‖ root key ‖ subject key ‖ at.
 *
 * The root key is in it so a revocation cannot be lifted out of one workspace
 * and replayed into another that happens to hold the same device; `at` is in
 * it so the date cannot be edited after the fact.
 */
function payload(rootDid: Did, subject: Did, at: number): Uint8Array {
  const when = b4a.alloc(8);
  // Whole seconds, big-endian, as two 32-bit halves — a date stays exact well
  // past any range that matters without reaching for BigInt, which this file
  // would then have to carry through JSON into Bare.
  writeUint32BE(when, 0, Math.floor(at / 0x1_0000_0000));
  writeUint32BE(when, 4, at >>> 0);
  return b4a.concat([
    b4a.from(SIGNING_CONTEXT),
    publicKeyFromDid(rootDid),
    publicKeyFromDid(subject),
    when,
  ]);
}

/** Sign a revocation of `subject`. Only a holder of the root secret key can. */
export function createRevocation(args: {
  subject: Did;
  rootDid: Did;
  /** The root's 64-byte ed25519 secret key. */
  rootSecretKey: Uint8Array;
  /** Whole seconds since epoch. Defaults to now. */
  at?: number;
}): Revocation {
  const at = args.at ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(at) || at < 0) throw new Error('a revocation time is whole seconds since epoch');
  if (args.subject === args.rootDid) {
    // The root is the authority every proof chains to. A revocation of it
    // would have to be verified with the very key it claims to withdraw, so it
    // could never mean anything — refuse it here rather than write a block
    // that reads as valid and does nothing.
    throw new Error('a workspace root cannot revoke itself');
  }
  return {
    subject: args.subject,
    at,
    signature: sign(payload(args.rootDid, args.subject, at), args.rootSecretKey),
  };
}

/** Whether `revocation` really was signed by this workspace's root. */
export function revocationHolds(revocation: Revocation, rootDid: Did): boolean {
  try {
    return verify(
      payload(rootDid, revocation.subject, revocation.at),
      revocation.signature,
      publicKeyFromDid(rootDid),
    );
  } catch {
    // A subject that is not a did:key at all lands here. Not a member either.
    return false;
  }
}

/** Append a revocation to the key delivery log. Returns the log's new length. */
export async function publishRevocation(log: Log, revocation: Revocation): Promise<number> {
  if (!log.writable) throw new Error('key delivery log is not writable by this peer');
  const record: SerialisedRevocation = {
    kind: REVOCATION_KIND,
    subject: revocation.subject,
    at: revocation.at,
    signature: b4a.toString(revocation.signature, 'hex'),
  };
  return log.append(b4a.from(JSON.stringify(record)));
}

export interface ScanRevocationsResult {
  /** Every valid revocation found, in the order the log holds them. */
  revocations: Revocation[];
  /** Scan up to here; pass back as `fromCursor` so history is read once. */
  cursor: number;
}

export interface ScanRevocationsOptions {
  /** The workspace root, whose signature makes a revocation real. */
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
export async function scanRevocations(
  log: Log,
  opts: ScanRevocationsOptions,
): Promise<ScanRevocationsResult> {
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
    // includes bytes that are not a record at all. This scanner only speaks up
    // about blocks CLAIMING to be revocations — a block it cannot parse makes
    // no claim, and is equally not the delivery scanner's, so complaining here
    // would report the same block twice from two places.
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
      if (typeof record.subject !== 'string' || typeof record.at !== 'number' || typeof record.signature !== 'string') {
        throw new Error('a revocation block is missing a field');
      }
      const revocation: Revocation = {
        subject: record.subject as Did,
        at: record.at,
        signature: b4a.from(record.signature, 'hex'),
      };
      if (!revocationHolds(revocation, opts.rootDid)) {
        throw new Error('a revocation block is not signed by this workspace root');
      }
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

function writeUint32BE(out: Uint8Array, at: number, value: number): void {
  out[at] = (value >>> 24) & 0xff;
  out[at + 1] = (value >>> 16) & 0xff;
  out[at + 2] = (value >>> 8) & 0xff;
  out[at + 3] = value & 0xff;
}
