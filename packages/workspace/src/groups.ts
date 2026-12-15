// Groups: named sets of members, kept as records in the workspace's log
// (docs/permissions/roles-and-sharing.md § Groups).
//
// A group is changed by a Manager or above, by `group` records each carrying
// its invocation of `/workspace/manage/groups`. Changing who is in a group,
// what it is given, or deleting it needs reach over every role the group holds
// (Levels rule 3), so a group given Admin is changed only by Admins and the
// Owner.
//
// A group is a grantee the way a person is: a `role` op gives it a role, and a
// member's role is the highest of their own and their groups' (Levels rule 2).
// That is all a group grant is in the log; everything that follows a role
// follows from `roleOf`, unchanged: the grant each member's device holds is
// regranted on sight for the role the log now gives it, `apply` takes writer
// keys away from a member no longer given a writing role, and the gate and the
// path check read the same grants they always did.
//
// Each group has a key in the shared keyring (keys.ts), scope
// `{kind: 'group', id}`, boxed to each member's devices and to the root. It is
// not replaced when someone leaves: the group is marked as needing a new
// epoch, the next member to write for it mints one boxed to who remains, and
// `apply` keeps nothing written under the old epoch from then on.

import type { Did, LogKey } from '@workspace.sh/p2p-runtime';

import { RANK, appendManaging, isRole, rankNow, reachOf, signed, type Membership, type Role, type Signer, type SystemRecord } from './base.ts';
import type { KeyBox, KeyRef, KeyScope } from './keys.ts';

/** The command every group record invokes; a Manager's `/workspace/manage` covers it. */
export const GROUPS = '/workspace/manage/groups';

/** What a group record does. */
export type GroupOp = 'create' | 'rename' | 'add' | 'remove' | 'delete' | 'role';

/** A group record as the system view keeps it: the op, its group, what it names, who made it, and when (whole seconds, as its invocation says). */
export interface GroupRecord {
  t: 'group';
  op: GroupOp;
  id: string;
  name?: string;
  did?: Did;
  /** For `role`: the role given, or null when it is taken away. */
  role?: Role | null;
  by: Did;
  at?: number;
  cid: string;
}

/** A group as the log has it now. */
export interface Group {
  id: string;
  name: string;
  /** Members admitted themselves; their linked devices follow them. */
  members: Set<Did>;
  /** When each was added, and when each past member left, whole seconds. */
  joined: Map<Did, number>;
  left: Map<Did, number>;
  /** What the group is given on the workspace, if anything. Paths come with path grants. */
  role: Role | null;
  /** The highest epoch of its key minted so far; -1 before the first. */
  epoch: number;
  /** Someone left since that epoch was minted: nothing more is written under it. */
  needsEpoch: boolean;
  deleted: boolean;
}

export type Groups = Map<string, Group>;

const GROUP_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** The longest group name, in characters. */
export const GROUP_NAME_MAX = 100;

const member = (state: Membership, did: Did): Did => state.via.get(did) ?? did;

/** The groups `did` (or the member that linked it) is in now. */
export function groupsOf(state: Membership, did: Did): Group[] {
  const m = member(state, did);
  return [...state.groups.values()].filter((g) => !g.deleted && g.members.has(m));
}

/** The highest role `did`'s groups give it on the workspace, or null. */
export function groupRole(state: Membership, did: Did): Role | null {
  let best: Role | null = null;
  for (const g of groupsOf(state, did)) if (g.role !== null && (best === null || RANK[g.role] > RANK[best])) best = g.role;
  return best;
}

/** The highest rank any of a group's grants gives: what reach changing it needs. -1 for a group given nothing. */
const heldRank = (g: Group): number => (g.role === null ? -1 : RANK[g.role]);

/** A group's devices now: each member's, and each device a member linked. */
export function groupDevices(state: Membership, g: Group): Did[] {
  const out: Did[] = [];
  for (const did of state.members) {
    if (state.removed.has(did)) continue;
    if (g.members.has(member(state, did))) out.push(did);
  }
  return out;
}

/** Whether `did` is a device of a current member of group `id`. */
export function inGroup(state: Membership, id: string, did: Did): boolean {
  const g = state.groups.get(id);
  return g !== undefined && !g.deleted && g.members.has(member(state, did)) && state.members.has(did) && !state.removed.has(did);
}

/**
 * A group record, as `apply` takes it from a checked invocation of GROUPS
 * (`a`), or null when the log refuses it: its issuer must manage (a Manager or
 * above), and reach every role the group holds and any it is given; a member
 * added or taken out must be one the issuer reaches (Levels rule 3).
 */
export function groupRecord(
  a: { issuer: Did; args: Record<string, unknown>; cid: string; held: string | null },
  rootDid: Did,
  state: Membership,
): GroupRecord | null {
  const { op, id } = a.args;
  if (typeof id !== 'string' || !GROUP_ID.test(id)) return null;
  const reach = reachOf(a, rootDid, state);
  if (reach < RANK.manager) return null;
  const g = state.groups.get(id);
  const at = typeof a.args.at === 'number' && Number.isSafeInteger(a.args.at) ? { at: a.args.at } : {};
  const base = { t: 'group' as const, id, by: a.issuer, cid: a.cid, ...at };
  const name = typeof a.args.name === 'string' ? a.args.name.trim() : '';
  const named = name.length > 0 && name.length <= GROUP_NAME_MAX;
  if (op === 'create') {
    if (g !== undefined || !named) return null;
    return { ...base, op, name };
  }
  if (g === undefined || g.deleted) return null;
  if (op === 'rename') return named && name !== g.name ? { ...base, op, name } : null;
  // Everything else changes what the group gives someone.
  if (heldRank(g) > reach) return null;
  if (op === 'delete') return { ...base, op };
  if (op === 'role') {
    const role = a.args.role === null ? null : isRole(a.args.role) ? a.args.role : undefined;
    if (role === undefined || role === g.role || (role !== null && RANK[role] > reach)) return null;
    return { ...base, op, role };
  }
  const did = a.args.did as Did;
  if (typeof did !== 'string' || !did.startsWith('did:key:z') || did === rootDid) return null;
  if (op === 'add') {
    // A member admitted itself: a linked device is in its member's groups already.
    if (!state.members.has(did) || state.removed.has(did) || state.via.has(did) || g.members.has(did)) return null;
    if (rankNow(state, rootDid, did) > reach) return null;
    return { ...base, op, did };
  }
  if (op === 'remove') {
    if (!g.members.has(did) || rankNow(state, rootDid, did) > reach) return null;
    return { ...base, op, did };
  }
  return null;
}

/**
 * Whether the log takes a `key` record for a group's key: from the root or a
 * member of the group (minting needs a member that writes), every box `to` a
 * device of a current member, or the root. A new key is minted at the next
 * epoch, or at the current one while nobody has left since (two members
 * minting at once both count; writers use the lowest id). Boxes for a key
 * already minted may be added by any member that holds it.
 */
export function groupKeyAllowed(
  state: Membership,
  rootDid: Did,
  ref: KeyRef,
  issuer: Did,
  boxes: readonly KeyBox[],
  mint: boolean,
  known: boolean,
  writes: (did: Did) => boolean,
): boolean {
  if (ref.scope.kind !== 'group') return false;
  const g = state.groups.get(ref.scope.id);
  if (g === undefined || g.deleted) return false;
  if (issuer !== rootDid && !inGroup(state, g.id, issuer)) return false;
  if (boxes.some((b) => !('to' in b) || (b.to !== rootDid && !inGroup(state, g.id, b.to)))) return false;
  // Boxes added to a key already minted.
  if (!mint || known) return known;
  if (issuer !== rootDid && !writes(issuer)) return false;
  return ref.epoch === g.epoch + 1 || (ref.epoch === g.epoch && !g.needsEpoch);
}

/**
 * Whether a block sealed under a group's key may be kept: under the group's
 * current epoch, with nobody having left since it was minted, from the root's
 * device or a current member of the group. Edit on the block's paths is
 * checked as for any block.
 */
export function groupBlockAllowed(state: Membership, ref: KeyRef, writer: Did | null): boolean {
  if (ref.scope.kind !== 'group') return false;
  const g = state.groups.get(ref.scope.id);
  if (g === undefined || g.deleted || g.needsEpoch || ref.epoch !== g.epoch) return false;
  return writer === null || inGroup(state, g.id, writer);
}

/**
 * Fold one record into the groups: group records themselves, a removal (whoever
 * leaves the workspace leaves its groups), and a group key minted. Writer keys
 * of members no longer given a writing role are dropped from `state.writers`;
 * `apply` takes them off the base.
 */
export function foldGroups(state: Membership, r: SystemRecord, writesFiles: (role: Role) => boolean, roleOf: (state: Membership, did: Did) => Role): void {
  if (r.t === 'group') {
    const before = writing(state, r, writesFiles, roleOf);
    const g = state.groups.get(r.id);
    if (r.op === 'create') {
      state.groups.set(r.id, { id: r.id, name: r.name!, members: new Set(), joined: new Map(), left: new Map(), role: null, epoch: -1, needsEpoch: false, deleted: false });
      return;
    }
    if (g === undefined) return;
    if (r.op === 'rename') g.name = r.name!;
    else if (r.op === 'delete') g.deleted = true;
    else if (r.op === 'role') g.role = r.role ?? null;
    else if (r.op === 'add') {
      g.members.add(r.did!);
      g.joined.set(r.did!, r.at ?? 0);
      g.left.delete(r.did!);
    } else if (r.op === 'remove') {
      leave(g, r.did!, r.at);
    }
    for (const did of before) if (!writesFiles(roleOf(state, did))) state.writers.delete(did);
  } else if (r.t === 'remove') {
    for (const g of state.groups.values()) if (g.members.has(r.did)) leave(g, r.did, r.at);
  } else if (r.t === 'key' && r.scope.kind === 'group') {
    const g = state.groups.get(r.scope.id);
    if (g !== undefined && r.epoch > g.epoch) {
      g.epoch = r.epoch;
      g.needsEpoch = false;
    }
  }
}

function leave(g: Group, did: Did, at?: number): void {
  g.members.delete(did);
  g.left.set(did, at ?? 0);
  // Its key is replaced by the next member to write for it.
  if (g.epoch >= 0) g.needsEpoch = true;
}

/** The devices that write now and whose role a group record may change: everyone in the group's reach. */
function writing(state: Membership, r: GroupRecord, writesFiles: (role: Role) => boolean, roleOf: (state: Membership, did: Did) => Role): Did[] {
  const g = state.groups.get(r.id);
  if (g === undefined) return [];
  const affected = r.op === 'add' || r.op === 'remove' ? [r.did!] : [...g.members];
  return [...state.writers.keys()].filter((did) => affected.includes(member(state, did)) && writesFiles(roleOf(state, did)));
}

/** The writer keys a group record took away: those in `before` that `after` no longer has. */
export function writersDropped(
  before: ReadonlyMap<Did, ReadonlyArray<{ key: LogKey }>>,
  after: ReadonlyMap<Did, unknown>,
): LogKey[] {
  const out: LogKey[] = [];
  for (const [did, keys] of before) if (!after.has(did)) for (const w of keys) out.push(w.key);
  return out;
}

/** A group as the SDK lists it. */
export interface GroupInfo {
  id: string;
  name: string;
  role: Role | null;
  members: Did[];
  /** The epoch of its key new writes use, -1 before one is minted; whether someone has left since. */
  epoch: number;
  needsEpoch: boolean;
}

export function listGroups(state: Membership): GroupInfo[] {
  return [...state.groups.values()]
    .filter((g) => !g.deleted)
    .map((g) => ({ id: g.id, name: g.name, role: g.role, members: [...g.members], epoch: g.epoch, needsEpoch: g.needsEpoch }));
}

// ---------------------------------------------------------------------------
// For the SDK: writing group records, and who still needs a group's key.
// ---------------------------------------------------------------------------

/** Append a group record: an invocation of GROUPS, signed by `signer`, with when (whole seconds). */
export async function changeGroup(
  base: Parameters<typeof appendManaging>[0],
  signer: Signer,
  rootDid: Did,
  args: { op: GroupOp; id: string; name?: string; did?: Did; role?: Role | null },
): Promise<void> {
  const ucan = await signed(signer, rootDid, GROUPS, { ...args, at: Math.floor(Date.now() / 1000) });
  await appendManaging(base, { t: 'group', ucan });
}

export const groupScope = (id: string): KeyScope => ({ kind: 'group', id });

/** The devices of a group's members, and the root, that hold no box for the key `id` yet. */
export function lackingGroupKey(state: Membership, rootDid: Did, g: Group, id: string, records: readonly SystemRecord[]): Did[] {
  const boxed = new Set<Did>();
  for (const r of records) if (r.t === 'key' && r.id === id) for (const b of r.sealedBy) if ('to' in b) boxed.add(b.to);
  return [...groupDevices(state, g), rootDid].filter((did) => !boxed.has(did));
}
