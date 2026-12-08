// Grant records — how a device holding only `workspace://v1/<id>` finds the
// envelope an admin sealed for it (workspace-p2p-spike docs/permissions/join-by-link.md,
// Decide 2: one link for everyone).
//
// Two kinds of DHT record carry it:
//
//   - a GRANT: one envelope's UCAN and wrapped key, stored under the hash of
//     its bytes;
//   - the INDEX: `(tag, grant hash)` pairs, stored under the workspace's root
//     key and signed by it, so a record fetched at the id in a link is the
//     owner's.
//
// A device computes its own tag from the root key and its device key, looks it
// up in the index, fetches the grant by hash, and opens it with
// `consumeEnvelope` like any other envelope.
//
// Both fit one DHT record: a grant is about 510 bytes, and an index holds
// MAX_GRANTS entries in under 1,000 bytes. The public DHT carried records of
// up to 1,300 bytes when measured.
//
// b4a rather than Buffer or TextEncoder: this file runs in the Bare worklet on
// iOS and Android (#243).

import b4a from 'b4a';

import { open, publicKeyFromDid, seal, sha256, type Did } from '@workspace.sh/p2p-runtime';

import type { Envelope } from './index.ts';

const GRANT_VERSION = 1;
const INDEX_VERSION = 2;
const TAG_BYTES = 16;
const HASH_BYTES = 32;
const ENTRY_BYTES = TAG_BYTES + HASH_BYTES;

/** The most pending grants one index carries: 20 entries is 962 bytes. */
export const MAX_GRANTS = 20;

/** One index entry: whose grant, and where it is. */
export interface GrantEntry {
  /** `grantTag(rootDid, deviceDid)`. */
  tag: Uint8Array;
  /** The hash the grant record is stored under. */
  hash: Uint8Array;
}

/**
 * The key a grant record is encrypted under: SHA-256("workspace grant key\0" ‖
 * root key ‖ device key).
 *
 * Derived from the same pair as the tag, and for the same reason. A grant used
 * to be stored in the clear, and the UCAN inside it names the device it was
 * sealed for — so anyone holding a workspace id could read the index, fetch
 * every grant, and enumerate the workspace's devices
 * (workspace-sh/workspace#533).
 *
 * This does not hide a grant from someone who already knows whose it is: they
 * can compute this key exactly as they can compute the tag. It stops a
 * stranger who knows only the workspace from learning who is in it.
 */
function grantKey(rootDid: Did, deviceDid: Did): Uint8Array {
  return sha256(
    b4a.concat([
      b4a.from('workspace grant key\0'),
      publicKeyFromDid(rootDid),
      publicKeyFromDid(deviceDid),
    ]),
  );
}

/**
 * The tag a device's grant is listed under: the first 16 bytes of
 * SHA-256("workspace grant\0" ‖ root key ‖ device key).
 *
 * Knowing it needs both keys, so an index lists devices without naming them.
 */
export function grantTag(rootDid: Did, deviceDid: Did): Uint8Array {
  const input = b4a.concat([
    b4a.from('workspace grant\0'),
    publicKeyFromDid(rootDid),
    publicKeyFromDid(deviceDid),
  ]);
  return sha256(input).subarray(0, TAG_BYTES);
}

/**
 * The bytes of a grant record: the envelope's UCAN and wrapped key, encrypted
 * to the pair of keys that name it.
 *
 * `rootDid` and the envelope's recipient are what derive the key, so a reader
 * has to know both the workspace and the device before a record says anything
 * at all.
 */
export function encodeGrant(envelope: Envelope, rootDid: Did): Uint8Array {
  if (envelope.ucan.length > 0xffff || envelope.wrappedKey.length > 0xffff) {
    throw new Error('envelope too large for a grant record');
  }
  const plain = b4a.alloc(1 + 2 + envelope.ucan.length + 2 + envelope.wrappedKey.length);
  let at = 0;
  plain[at++] = GRANT_VERSION;
  at = writeBytes(plain, at, envelope.ucan);
  writeBytes(plain, at, envelope.wrappedKey);
  return seal(plain, grantKey(rootDid, envelope.recipient));
}

/**
 * The envelope a grant record carries, addressed to `recipient` for
 * `resource`. Opening it still goes through `consumeEnvelope`, which checks
 * the UCAN's audience and chain.
 */
export function decodeGrant(bytes: Uint8Array, recipient: Did, resource: string, rootDid: Did): Envelope {
  let plain: Uint8Array;
  try {
    plain = open(bytes, grantKey(rootDid, recipient));
  } catch {
    // Either not this device's grant, or not a grant. The two are deliberately
    // the same answer: distinguishing them would tell a stranger which records
    // belong to devices it has guessed at.
    throw new Error('not a grant record this device can read');
  }
  if (plain.length < 1 || plain[0] !== GRANT_VERSION) {
    throw new Error('not a grant record this version reads');
  }
  const ucan = readBytes(plain, 1);
  const wrappedKey = readBytes(plain, ucan.end);
  if (wrappedKey.end !== plain.length) throw new Error('grant record has trailing bytes');
  return { recipient, resource, ucan: ucan.value, wrappedKey: wrappedKey.value };
}

/**
 * The most devices an index names as answering for the workspace.
 *
 * Who answers is a routing hint, not an authority (workspace-protocol#141,
 * row 12): a joining device meets these devices through a relay and asks them
 * to admit it, and what they hand back is a grant whose UCAN chain must end at
 * the workspace's root, checked when the grant is opened (`consumeEnvelope`).
 * A device named here that holds no members grant can admit nobody. The index
 * itself stays signed by the root key, as the DHT's mutable records require.
 */
export const MAX_ANSWERING = 4;
const DEVICE_KEY_BYTES = 32;

/**
 * The bytes of an index record: at most MAX_GRANTS entries, then the identity
 * keys of up to MAX_ANSWERING devices that answer for the workspace (the
 * admin's), which a joining device that cannot reach them directly meets
 * through a relay.
 */
export function encodeGrantIndex(entries: readonly GrantEntry[], answering: readonly Uint8Array[] = []): Uint8Array {
  if (entries.length > MAX_GRANTS) {
    throw new Error(`a grant index holds at most ${MAX_GRANTS} pending grants, got ${entries.length}`);
  }
  if (answering.length > MAX_ANSWERING) {
    throw new Error(`a grant index names at most ${MAX_ANSWERING} answering devices, got ${answering.length}`);
  }
  const out = b4a.alloc(2 + entries.length * ENTRY_BYTES + 1 + answering.length * DEVICE_KEY_BYTES);
  out[0] = INDEX_VERSION;
  out[1] = entries.length;
  entries.forEach((entry, i) => {
    if (entry.tag.length !== TAG_BYTES || entry.hash.length !== HASH_BYTES) {
      throw new Error('a grant entry is a 16-byte tag and a 32-byte hash');
    }
    out.set(entry.tag, 2 + i * ENTRY_BYTES);
    out.set(entry.hash, 2 + i * ENTRY_BYTES + TAG_BYTES);
  });
  let at = 2 + entries.length * ENTRY_BYTES;
  out[at++] = answering.length;
  for (const key of answering) {
    if (key.length !== DEVICE_KEY_BYTES) throw new Error('an answering device is a 32-byte identity key');
    out.set(key, at);
    at += DEVICE_KEY_BYTES;
  }
  return out;
}

/** An index record read: its grant entries and the devices answering for the workspace. */
export interface GrantIndex {
  entries: GrantEntry[];
  answering: Uint8Array[];
}

/** An index record, version 1 (entries only) or 2 (entries and answering devices). */
export function readGrantIndex(bytes: Uint8Array): GrantIndex {
  if (bytes.length < 2 || (bytes[0] !== 1 && bytes[0] !== INDEX_VERSION)) {
    throw new Error('not a grant index this version reads');
  }
  const count = bytes[1]!;
  const entriesEnd = 2 + count * ENTRY_BYTES;
  if (count > MAX_GRANTS || bytes.length < entriesEnd) throw new Error('grant index length does not match its count');
  const entries: GrantEntry[] = [];
  for (let i = 0; i < count; i++) {
    const start = 2 + i * ENTRY_BYTES;
    entries.push({
      tag: bytes.slice(start, start + TAG_BYTES),
      hash: bytes.slice(start + TAG_BYTES, start + ENTRY_BYTES),
    });
  }
  if (bytes[0] === 1) {
    if (bytes.length !== entriesEnd) throw new Error('grant index length does not match its count');
    return { entries, answering: [] };
  }
  const n = bytes[entriesEnd];
  if (n === undefined || n > MAX_ANSWERING || bytes.length !== entriesEnd + 1 + n * DEVICE_KEY_BYTES) {
    throw new Error('grant index length does not match its count');
  }
  const answering: Uint8Array[] = [];
  for (let i = 0; i < n; i++) {
    const start = entriesEnd + 1 + i * DEVICE_KEY_BYTES;
    answering.push(bytes.slice(start, start + DEVICE_KEY_BYTES));
  }
  return { entries, answering };
}

/** The entries of an index record. */
export function decodeGrantIndex(bytes: Uint8Array): GrantEntry[] {
  return readGrantIndex(bytes).entries;
}

/** The hash of this device's grant in `index`, or null when it has none. */
export function findGrant(index: readonly GrantEntry[], rootDid: Did, deviceDid: Did): Uint8Array | null {
  const tag = grantTag(rootDid, deviceDid);
  return index.find((entry) => b4a.equals(entry.tag, tag))?.hash ?? null;
}

function writeBytes(out: Uint8Array, at: number, bytes: Uint8Array): number {
  out[at] = bytes.length >> 8;
  out[at + 1] = bytes.length & 0xff;
  out.set(bytes, at + 2);
  return at + 2 + bytes.length;
}

function readBytes(bytes: Uint8Array, at: number): { value: Uint8Array; end: number } {
  if (at + 2 > bytes.length) throw new Error('grant record is truncated');
  const length = (bytes[at]! << 8) | bytes[at + 1]!;
  const end = at + 2 + length;
  if (end > bytes.length) throw new Error('grant record is truncated');
  return { value: bytes.slice(at + 2, end), end };
}
