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

import b4a from 'b4a';
import type { Did, LogKey } from '@workspace.sh/p2p-runtime';
import { checkInvocation } from '@workspace.sh/ucan-boundary';

import { groupHasNow, groupWasGiven, keysNow, mintFor, movedOn, pathsBefore, type Actor } from './access.ts';
import { RANK, SHARE as SHARE_CMD, appendKey, appendManaging, isRole, keyRecords, membership, rankNow, reachOf, signed, systemRecords, type Membership, type Role, type Signer, type SystemRecord } from './base.ts';
import { boxTo, boxUnder, isDid, isWorkspacePath, keyId, openKeyring, pathUnder, type KeyBox, type KeyRef, type KeyScope, type Keyring } from './keys.ts';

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
  /** What the group is given on the workspace, if anything. */
  role: Role | null;
  /** What it is given on folders and files (`grant` records naming it), by path. */
  paths: Map<string, Role>;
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

/** The highest role `did`'s groups give it on the workspace, or null: none for someone admitted to paths alone. */
export function groupRole(state: Membership, did: Did): Role | null {
  if (state.scoped.has(member(state, did))) return null;
  let best: Role | null = null;
  for (const g of groupsOf(state, did)) if (g.role !== null && (best === null || RANK[g.role] > RANK[best])) best = g.role;
  return best;
}

/** The highest rank any of a group's grants gives, on the workspace or on any path: what reach changing it needs. -1 for a group given nothing. */
const heldRank = (g: Group): number => Math.max(g.role === null ? -1 : RANK[g.role], ...[...g.paths.values()].map((r) => RANK[r]));

/** The highest rank `did`'s groups give it on `path`, through a grant on it or a folder above it; -1 for none. */
export function groupPathRank(state: Membership, did: Did, path: string): number {
  let best = -1;
  for (const g of groupsOf(state, did)) for (const [on, role] of g.paths) if (pathUnder(path, on)) best = Math.max(best, RANK[role]);
  return best;
}

const writes = (role: Role | null): boolean => role !== null && role !== 'viewer';

/** Whether any group `did` is in gives it a role that writes, on the workspace or on a path. */
export function groupWrites(state: Membership, did: Did): boolean {
  return groupsOf(state, did).some((g) => writes(g.role) || [...g.paths.values()].some(writes));
}

/**
 * Whether the log lets `did` write somewhere: its own role, a grant on a path
 * given to its member, or a group's. What decides whether its writer keys stay.
 */
export function writesAnywhere(state: Membership, did: Did, roleOf: (state: Membership, did: Did) => Role): boolean {
  const m = member(state, did);
  return writes(roleOf(state, did)) || state.grants.some((g) => g.to === m && writes(g.role)) || groupWrites(state, did);
}

/**
 * Whether a writer's groups give it edit on everything a block names: every
 * path, or the workspace as a whole when it names none. Checked after its own
 * grants: what a group holds is in the log, not in the member's delegations.
 */
export function groupWriteAllowed(state: Membership, did: Did, paths: readonly string[]): boolean {
  if (paths.length === 0) return writes(groupRole(state, did));
  return paths.every((p) => groupPathRank(state, did, p) >= RANK.editor);
}

/** Whether a key box `under` a group's key may seal the key of `path`: the group holds that path (a grant on it exactly), and the group's key is in the log. */
export function groupHoldsUnder(state: Membership, under: KeyRef, path: string, known: (ref: KeyRef) => boolean): boolean {
  if (under.scope.kind !== 'group') return false;
  const g = state.groups.get(under.scope.id);
  // Only under the group's current key: one minted before someone left is held by them.
  return g !== undefined && !g.deleted && !g.needsEpoch && under.epoch === g.epoch && g.paths.has(path) && known(under);
}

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
    // Someone admitted to paths alone is never given the whole workspace, a group's way or any other.
    if (role !== null && [...g.members].some((m) => state.scoped.has(m))) return null;
    return { ...base, op, role };
  }
  const did = a.args.did as Did;
  if (!isDid(did) || did === rootDid) return null;
  if (op === 'add') {
    // A member admitted itself: a linked device is in its member's groups already.
    if (!state.members.has(did) || state.removed.has(did) || state.via.has(did) || g.members.has(did)) return null;
    if (g.role !== null && state.scoped.has(did)) return null;
    if (rankNow(state, rootDid, did) > reach) return null;
    return { ...base, op, did };
  }
  if (op === 'remove') {
    if (!g.members.has(did) || rankNow(state, rootDid, did) > reach) return null;
    return { ...base, op, did };
  }
  return null;
}

/** A folder or file given to a group: #190's `grant` record, naming a group instead of a member, with no delegation of its own. */
export interface GroupGrant {
  t: 'grant';
  group: string;
  to?: undefined;
  envelope?: undefined;
  path: string;
  role: Role;
  by: Did;
  cid: string;
}

/**
 * A share of `path` with a group, as `apply` takes it from an invocation of
 * `/workspace/files/share {path, group, role}` (`a`): the group exists, and the
 * issuer shares only what it holds there, at its role or below (`reach`, its
 * rank on the path), as for a member. No Admin on a path.
 */
export function groupGrantRecord(a: { issuer: Did; args: Record<string, unknown>; cid: string }, state: Membership, reach: number): GroupGrant | null {
  const { group, path, role } = a.args;
  if (typeof group !== 'string' || typeof path !== 'string' || !isWorkspacePath(path) || !isRole(role) || role === 'admin') return null;
  const g = state.groups.get(group);
  if (g === undefined || g.deleted || g.paths.get(path) === role) return null;
  if (reach < RANK.editor || RANK[role] > reach) return null;
  // Changing what a group is given needs reach over every role it holds, as a group record does.
  if (heldRank(g) > reach) return null;
  return { t: 'grant', group, path, role, by: a.issuer, cid: a.cid };
}

/** A folder or file taken back from a group, as #191's `ungrant` takes one back from a member. */
export interface GroupUngrant {
  t: 'ungrant';
  group: string;
  to?: undefined;
  path: string;
  by: Did;
  cid: string;
}

/**
 * Taking `path` back from a group, as `apply` takes it from an invocation of
 * `/workspace/files/share {path, group, ungrant: true}`: the group holds that
 * exact path, and the issuer reaches the role it holds there (`reach`, its
 * rank on the path). The path's key is renewed at the next write under it,
 * sealed for those who remain; the group's own key is untouched.
 */
export function groupUngrantRecord(a: { issuer: Did; args: Record<string, unknown>; cid: string }, state: Membership, reach: number): GroupUngrant | null {
  const { group, path } = a.args;
  if (a.args.ungrant !== true || typeof group !== 'string' || typeof path !== 'string' || !isWorkspacePath(path)) return null;
  const g = state.groups.get(group);
  const held = g?.paths.get(path);
  if (g === undefined || held === undefined || reach < RANK.editor || RANK[held] > reach) return null;
  if (heldRank(g) > reach) return null;
  return { t: 'ungrant', group, path, by: a.issuer, cid: a.cid };
}

/** Append taking `path` back from group `id`. */
export async function recordGroupUngrant(base: Parameters<typeof appendManaging>[0], signer: Signer, rootDid: Did, opts: { path: string; id: string }): Promise<void> {
  const ucan = await signed(signer, rootDid, SHARE_CMD, { path: opts.path, group: opts.id, ungrant: true });
  await appendManaging(base, { t: 'ungrant', ucan });
}

/**
 * A device's own invocation (`self`, its DID): signed by it and about itself,
 * with no delegations, so it proves only who made it. The log takes one where
 * the authority is what the log itself says a group gives that device's
 * member: joining as a writer, minting or giving a key of a group or of a path
 * a group holds. Null when it doesn't check, or was applied before.
 */
export async function selfInvoked(
  block: { ucan?: unknown; self?: unknown },
  cmd: string,
  rootDid: Did,
): Promise<{ issuer: Did; args: Record<string, unknown>; cid: string; holders: Did[]; held: null } | null> {
  if (typeof block.ucan !== 'string' || !isDid(block.self)) return null;
  const self = block.self as Did;
  const checked = await checkInvocation(b4a.from(block.ucan, 'base64'), { audience: self, subject: self, cmd, now: 0 });
  if (!checked.ok || checked.invocation.issuer !== self || checked.invocation.args.root !== rootDid) return null;
  return { issuer: self, args: checked.invocation.args, cid: checked.invocation.cid, holders: [self], held: null };
}

/** Whether what a group gives `did` is authority enough for a self-invoked key record on `scope`: a group it is in, or a path its groups give it `need` on. */
export function groupKeyAuthority(state: Membership, did: Did, scope: KeyScope, need: number): boolean {
  if (scope.kind === 'group') return inGroup(state, scope.id, did);
  if (scope.kind === 'path') return groupPathRank(state, did, scope.path) >= need;
  return false;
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
  // The next epoch only when one is needed (the first key, or someone left since); else another key at this
  // epoch, as two members minting at once make (writers use the lowest id).
  if (ref.epoch === g.epoch + 1) return g.epoch < 0 || g.needsEpoch;
  return ref.epoch === g.epoch && !g.needsEpoch;
}

/**
 * Whether a block sealed under a group's key may be kept: under the group's
 * current epoch, with nobody having left since it was minted, from the root's
 * device or a current member of the group. Edit on the block's paths is
 * checked as for any block.
 */
export function groupBlockAllowed(state: Membership, ref: KeyRef, writer: Did | null, known: (ref: KeyRef) => boolean): boolean {
  if (ref.scope.kind !== 'group') return false;
  const g = state.groups.get(ref.scope.id);
  if (g === undefined || g.deleted || g.needsEpoch || ref.epoch !== g.epoch || !known(ref)) return false;
  return writer === null || inGroup(state, g.id, writer);
}

/**
 * Fold one record into the groups: group records themselves, a removal (whoever
 * leaves the workspace leaves its groups), and a group key minted. Writer keys
 * of members no longer given a writing role are dropped from `state.writers`;
 * `apply` takes them off the base.
 */
export function foldGroups(state: Membership, r: SystemRecord, roleOf: (state: Membership, did: Did) => Role): void {
  if (r.t === 'grant' && r.group !== undefined) {
    state.groups.get(r.group)?.paths.set(r.path, r.role);
    return;
  }
  if (r.t === 'ungrant' && r.group !== undefined) {
    const g = state.groups.get(r.group);
    if (g === undefined) return;
    const member = (did: Did) => state.via.get(did) ?? did;
    const before = [...state.writers.keys()].filter((did) => g.members.has(member(did)) && writesAnywhere(state, did, roleOf));
    g.paths.delete(r.path);
    for (const did of before) if (!writesAnywhere(state, did, roleOf)) state.writers.delete(did);
    return;
  }
  if (r.t === 'group') {
    const before = writing(state, r, roleOf);
    const g = state.groups.get(r.id);
    if (r.op === 'create') {
      state.groups.set(r.id, { id: r.id, name: r.name!, members: new Set(), joined: new Map(), left: new Map(), role: null, paths: new Map(), epoch: -1, needsEpoch: false, deleted: false });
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
    for (const did of before) if (!writesAnywhere(state, did, roleOf)) state.writers.delete(did);
  } else if (r.t === 'remove') {
    const owner = state.via.get(r.did);
    if (owner !== undefined) {
      // A linked device removed: its member stays in its groups, but the device held their keys, so
      // nothing more is written under them until the next member to write mints a new one.
      for (const g of state.groups.values()) if (!g.deleted && g.members.has(owner) && g.epoch >= 0) g.needsEpoch = true;
    } else {
      for (const g of state.groups.values()) if (g.members.has(r.did)) leave(g, r.did, r.at);
    }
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
function writing(state: Membership, r: GroupRecord, roleOf: (state: Membership, did: Did) => Role): Did[] {
  const g = state.groups.get(r.id);
  if (g === undefined) return [];
  const affected = r.op === 'add' || r.op === 'remove' ? [r.did!] : [...g.members];
  return [...state.writers.keys()].filter((did) => affected.includes(member(state, did)) && writesAnywhere(state, did, roleOf));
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
  /** What it is given on folders and files. */
  paths: Array<{ path: string; role: Role }>;
  members: Did[];
  /** The epoch of its key new writes use, -1 before one is minted; whether someone has left since. */
  epoch: number;
  needsEpoch: boolean;
}

export function listGroups(state: Membership): GroupInfo[] {
  return [...state.groups.values()]
    .filter((g) => !g.deleted)
    .map((g) => ({ id: g.id, name: g.name, role: g.role, paths: [...g.paths].map(([path, role]) => ({ path, role })), members: [...g.members], epoch: g.epoch, needsEpoch: g.needsEpoch }));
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

// ---------------------------------------------------------------------------
// Folders and files given to a group (#190's path grants, with a group as grantee).
// ---------------------------------------------------------------------------


/**
 * The boxes a new key of `path` gets for the groups the path was given to:
 * under each group's current key when this device holds it, else to each of
 * the group's devices (the group's members then add the box under the
 * group's key, `groupPathKeysToGive`).
 */
export function groupPathBoxes(records: readonly SystemRecord[], state: Membership, ring: Keyring, path: string, key: Uint8Array): KeyBox[] {
  const out: KeyBox[] = [];
  for (const g of state.groups.values()) {
    if (g.deleted || !g.paths.has(path) || !groupHasNow(records, path, g.id)) continue;
    const held = ring.current(groupScope(g.id));
    if (held !== null && held.ref.epoch === g.epoch && !g.needsEpoch) out.push(boxUnder(key, held.ref, held.key));
    else for (const did of groupDevices(state, g)) out.push(boxTo(key, did));
  }
  return out;
}

/** Who holds `path` through a group, at what role, and through which grant. */
export function groupHolders(state: Membership, path: string): Array<{ did: Did; role: Role; via: string; group: string }> {
  const out: Array<{ did: Did; role: Role; via: string; group: string }> = [];
  for (const g of state.groups.values()) {
    if (g.deleted) continue;
    for (const [on, role] of g.paths) {
      if (!pathUnder(path, on)) continue;
      for (const did of g.members) if (state.members.has(did) && !state.removed.has(did)) out.push({ did, role, via: on, group: g.id });
    }
  }
  return out;
}

/**
 * The boxes this device can add so that a group's key opens each path the
 * group holds: for each key that path has had, one under the group's current
 * key, where the log has none yet.
 */
export function groupPathKeysToGive(state: Membership, records: readonly SystemRecord[], ring: Keyring): Array<{ ref: KeyRef; box: KeyBox }> {
  const out: Array<{ ref: KeyRef; box: KeyBox }> = [];
  for (const g of state.groups.values()) {
    if (g.deleted || g.needsEpoch) continue;
    const group = ring.current(groupScope(g.id));
    if (group === null || group.ref.epoch !== g.epoch) continue;
    for (const path of g.paths.keys()) {
      if (!groupHasNow(records, path, g.id)) continue;
      for (const held of keysNow(records, ring, { kind: 'path', path })) {
        // At this path: one that moved has the same key at each place it's been.
        const boxed = records.some((r) => r.t === 'key' && r.id === held.ref.id && r.scope.kind === 'path' && r.scope.path === path && r.sealedBy.some((b) => 'under' in b && b.under.id === group.ref.id));
        if (!boxed) out.push({ ref: held.ref, box: boxUnder(held.key, group.ref, group.key) });
      }
    }
  }
  return out;
}

/** Append a share of `path` with group `id` at `role`: #190's `grant` record, naming the group, with no delegation. */
export async function recordGroupGrant(base: Parameters<typeof appendManaging>[0], signer: Signer, rootDid: Did, opts: { path: string; id: string; role: Role }): Promise<void> {
  const ucan = await signed(signer, rootDid, SHARE_CMD, { path: opts.path, group: opts.id, role: opts.role });
  await appendManaging(base, { t: 'grant', ucan });
}

/** Take `path` back from group `id`, and where it was before: its members lose what it gave them there, and the path's key is renewed at the next write under it. */
export async function unshareWithGroup(actor: Actor, opts: { path: string; id: string }): Promise<void> {
  const records = await systemRecords(actor.base);
  for (const path of pathsBefore(records, opts.path)) if (groupWasGiven(records, path, opts.id)) await recordGroupUngrant(actor.base, actor.signer, actor.rootDid, { path, id: opts.id });
  await recordGroupUngrant(actor.base, actor.signer, actor.rootDid, opts);
  await actor.base.update();
  if (membership(await systemRecords(actor.base)).groups.get(opts.id)?.paths.has(opts.path)) {
    throw new Error('the workspace didn’t take that back: this device may not, on that path');
  }
}

/**
 * Give `path` (a folder ends `/`) to group `id` at `role`: the grant, then the
 * path's key: its current one, or a new one sealed under the folder above,
 * boxed for the group (`groupPathBoxes`). The issuer shares only what it holds
 * there, at its role or below.
 */
export async function shareWithGroup(
  actor: { base: Parameters<typeof appendManaging>[0]; signer: Signer; rootDid: Did; selves: ReadonlyArray<{ did: Did; secretKey: Uint8Array }>; random: (n: number) => Uint8Array },
  opts: { path: string; id: string; role: Role },
): Promise<void> {
  if (!isWorkspacePath(opts.path)) throw new Error('that isn’t a path in a workspace');
  if (opts.role === 'admin') throw new Error('an Admin is given the whole workspace, never a path');
  let records = await systemRecords(actor.base);
  let ring = openKeyring(keyRecords(records), actor.selves);
  const scope: KeyScope = { kind: 'path', path: opts.path };
  const read = async () => {
    await actor.base.update();
    records = await systemRecords(actor.base);
    ring = openKeyring(keyRecords(records), actor.selves);
  };
  if (movedOn(records).has(opts.path)) {
    // What's here now is another folder, or file, than what had this path's key: as for a member (access.ts).
    await mintFor(actor, records, ring, opts.path, null);
    await read();
  }
  for (const path of pathsBefore(records, opts.path)) {
    if (groupWasGiven(records, path, opts.id)) await recordGroupGrant(actor.base, actor.signer, actor.rootDid, { ...opts, path });
  }
  await recordGroupGrant(actor.base, actor.signer, actor.rootDid, opts);
  await read();
  if (!records.some((r) => r.t === 'grant' && r.group === opts.id && r.path === opts.path && r.role === opts.role)) {
    throw new Error('the workspace didn’t take that share: this device may not share that path at that role');
  }
  const state = membership(records);
  if (ring.current(scope) !== null) {
    // Every key the path has had: what was written there before it was renewed opens only with the earlier ones.
    for (const { ref, key } of keysNow(records, ring, scope)) {
      const boxes = groupPathBoxes(records, state, ring, opts.path, key);
      if (boxes.length > 0) await appendKey(actor.base, actor.signer, actor.rootDid, ref, boxes, false);
    }
    return;
  }
  if (records.some((r) => r.t === 'key' && r.scope.kind === 'path' && r.scope.path === opts.path)) throw new Error('that path has a key this device doesn’t hold');
  await mintFor(actor, records, ring, opts.path, null, (key) => groupPathBoxes(records, state, ring, opts.path, key));
}
