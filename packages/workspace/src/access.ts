// Folders and files shared with members (workspace-protocol#186 step 3): path
// grants, their keys, which key a write uses, taking access back lazily, and
// moving what is shared.
//
// The rules are in `apply` (base.ts); this is what a device does to follow
// them. A grant on a path is recorded with the delegations it gives (base.ts
// `recordGrant`), and the path's content key reaches its holder in a box: a
// folder's key is sealed under the key of the nearest folder above it that has
// one (else the workspace root's), and `to` each member it is shared with
// directly. Whoever holds a folder's key opens everything keyed beneath it.
//
// Taking access back is lazy: a removal marks each scope the person held, and
// those beneath, as needing a new epoch. The next device to write under such a
// scope mints the next epoch first, sealed for those who remain, so nothing new
// is written under a key the removed person holds, and nobody has to be online
// at the moment of removal.

import type { Did, MultiLog } from '@workspace.sh/p2p-runtime';
import { wrap, publicKeyFromDid } from '@workspace.sh/p2p-runtime';
import type { Envelope } from '@workspace.sh/portable-bootstrap';
import { chainFor, containerEncode, delegate, readChains, type Principal } from '@workspace.sh/ucan-boundary';

import { groupHolders, groupPathBoxes, recordGroupGrant, recordGroupUngrant } from './groups.ts';
import { appendKey, boxedTo, keyRecords, membership, pathGrantCommands, RANK, recordGrant, recordUngrant, systemRecords, type Membership, type Role, type Signer, type SystemRecord } from './base.ts';
import {
  boxTo,
  boxUnder,
  isWorkspacePath,
  keyId,
  openKeyring,
  pathPolicy,
  pathScope,
  pathUnder,
  ROOT_SCOPE,
  scopeCovers,
  scopeName,
  type KeyBox,
  type KeyRef,
  type KeyScope,
  type Keyring,
} from './keys.ts';

/** Who a device opens boxes as. */
export type Selves = ReadonlyArray<{ did: Did; secretKey: Uint8Array }>;

/** What a device acts with: the base, how it signs, who it opens boxes as, and where its random bytes come from. */
export interface Actor {
  base: MultiLog;
  signer: Signer;
  rootDid: Did;
  selves: Selves;
  random: (n: number) => Uint8Array;
}

/** What a holder of a path has there, and through what: the workspace as a whole, or a grant on the path or a folder above it. */
export interface PathHolder {
  did: Did;
  role: Role;
  via: 'workspace' | string;
  /** The group that gave it, when a group did (groups.ts). */
  group?: string;
}

async function stateOf(actor: Actor, update = true): Promise<{ records: SystemRecord[]; state: Membership; ring: Keyring }> {
  if (update) await actor.base.update();
  const records = await systemRecords(actor.base);
  return { records, state: membership(records), ring: openKeyring(keyRecords(records), actor.selves) };
}

/**
 * The grant a path share gives `to`: the role's commands limited to `path`,
 * and connecting and joining with no limit (base.ts `pathGrantCommands`),
 * issued by `issuer` on its own chain (none for the root), with K0 wrapped to
 * `to` so its device can open the log.
 */
export async function pathGrantEnvelope(opts: {
  issuer: Principal;
  membership: Uint8Array | null;
  rootDid: Did;
  to: Did;
  path: string;
  role: Role;
  k0: Uint8Array;
  resource: string;
}): Promise<Envelope> {
  const { limited, open } = pathGrantCommands(opts.role);
  const policy = pathPolicy(opts.path);
  const held = opts.membership === null ? [] : await readChains(opts.membership);
  const proofs = new Set<Uint8Array>();
  const leaves: Uint8Array[] = [];
  for (const cmd of [...limited, ...open]) {
    if (opts.membership !== null) {
      const chain = chainFor(held, cmd);
      if (!chain) throw new Error(`this device may not share ${cmd} in this workspace`);
      for (const d of chain) proofs.add(d.bytes);
    }
    const d = await delegate({
      issuer: opts.issuer,
      audience: opts.to,
      subject: opts.rootDid,
      cmd,
      ...(limited.includes(cmd) ? { policy } : {}),
    });
    leaves.push(d.bytes);
  }
  return {
    recipient: opts.to,
    resource: opts.resource,
    ucan: containerEncode([...proofs, ...leaves], 'bytes'),
    wrappedKey: wrap(opts.k0, publicKeyFromDid(opts.to)),
  };
}

/** Somebody something is shared with: a person, by `did`, or a group, by `id`. */
export type Holder = { did: Did; id?: undefined } | { id: string; did?: undefined };
const nameOfHolder = (h: Holder): string => (h.did !== undefined ? `did ${h.did}` : `group ${h.id}`);

/** Something said of what a holder has of a shared folder: a role, or null where it was taken back. */
interface Said {
  path: string;
  role: Role | null;
  by: Did;
  /** How many times the folder had been renamed or moved by then. */
  moves: number;
}

/**
 * One folder, or file, that's shared, whatever it has been called. Renamed or
 * moved (`moveShared`), its key is recorded at the new path: that's how it's
 * known for the same. A new one by a name it had has a key of its own.
 */
interface SharedFolder {
  /** Every path it has been at, the first one first. */
  paths: string[];
  /** Where it is now. */
  now: string;
  /** How many times it has been renamed or moved, and whether ever back to its first path. */
  moves: number;
  back: boolean;
  /** What was said of each holder, in the log's order. Nobody removed from the workspace since, nor a group deleted. */
  said: Map<string, { holder: Holder; all: Said[] }>;
}

interface Shares {
  /** The folder whose name each path is now: where it is, or was last. */
  at: Map<string, SharedFolder>;
  /** The folder each key is of. */
  ofKey: Map<string, SharedFolder>;
  /** What each holder has at each path as `apply` takes it, whichever folder that was given for. */
  live: Map<string, Map<string, Role | null>>;
}

const sharesSeen = new WeakMap<readonly SystemRecord[], Shares>();

function sharesOf(records: readonly SystemRecord[]): Shares {
  const seen = sharesSeen.get(records);
  if (seen !== undefined) return seen;
  const at = new Map<string, SharedFolder>();
  const ofKey = new Map<string, SharedFolder>();
  const live: Shares['live'] = new Map();
  /** Every folder that has been at each path, the last one last. */
  const were = new Map<string, SharedFolder[]>();
  /** Said of a path before anything there had a key: a share records its grant first. */
  const early = new Map<string, SharedFolder['said']>();
  const say = (said: SharedFolder['said'], holder: Holder, one: Said) => {
    const name = nameOfHolder(holder);
    const had = said.get(name);
    if (had === undefined) said.set(name, { holder, all: [one] });
    else had.all.push(one);
  };
  const known = new Set<string>();
  const all = new Set<SharedFolder>();
  for (const r of records) {
    if (r.t === 'key' && r.scope.kind === 'path') {
      const path = r.scope.path;
      const name = `${path}\0${r.epoch}\0${r.id}`;
      // Boxes added to one already recorded say nothing of where it is.
      if (known.has(name)) continue;
      known.add(name);
      const here = at.get(path);
      let folder = ofKey.get(r.id);
      if (folder === undefined) {
        // The next key of what's here, or the first of something new.
        if (here !== undefined && here.now === path) folder = here;
        else {
          folder = { paths: [], now: path, moves: 0, back: false, said: (here === undefined && early.get(path)) || new Map() };
          all.add(folder);
        }
        ofKey.set(r.id, folder);
      }
      early.delete(path);
      if (folder.now !== path) {
        folder.moves++;
        if (folder.paths[0] === path) folder.back = true;
      }
      folder.now = path;
      if (!folder.paths.includes(path)) folder.paths.push(path);
      if (here !== folder) were.set(path, [...(were.get(path) ?? []), folder]);
      at.set(path, folder);
    } else if (r.t === 'grant' || r.t === 'ungrant') {
      const holder: Holder | null = r.group !== undefined ? { id: r.group } : r.to !== undefined ? { did: r.to } : null;
      if (holder === null) continue;
      const role = r.t === 'grant' ? r.role : null;
      const name = nameOfHolder(holder);
      const there = live.get(r.path) ?? new Map<string, Role | null>();
      live.set(r.path, there);
      // A person's grants on a path add up until they're taken back; a group has the last it was given.
      const had = there.get(name) ?? null;
      there.set(name, role !== null && had !== null && holder.did !== undefined && RANK[had] > RANK[role] ? had : role);
      const one: Said = { path: r.path, role, by: r.by, moves: 0 };
      // Taken back where another folder is by now, and never given that: it's of the one they had.
      const folder = (role === null ? [...(were.get(r.path) ?? [])].reverse().find((f) => f.said.has(name)) : undefined) ?? at.get(r.path);
      if (folder !== undefined) say(folder.said, holder, { ...one, moves: folder.moves });
      else {
        const said = early.get(r.path) ?? new Map();
        early.set(r.path, said);
        say(said, holder, one);
      }
    } else if (r.t === 'remove' || (r.t === 'group' && r.op === 'delete')) {
      const name = nameOfHolder(r.t === 'remove' ? { did: r.did } : { id: r.id });
      for (const folder of all) folder.said.delete(name);
      for (const said of early.values()) said.delete(name);
    }
  }
  const out = { at, ofKey, live };
  sharesSeen.set(records, out);
  return out;
}

/** What `holder` has at `path` by the log, whichever folder there it was given for: null for nothing. */
const liveAt = (records: readonly SystemRecord[], path: string, holder: Holder): Role | null => sharesOf(records).live.get(path)?.get(nameOfHolder(holder)) ?? null;

/**
 * What `holder` is to have of `folder`: what somebody last decided. Not what
 * was last recorded, as a device that finishes a move records what it had
 * heard, and may not have heard of a decision since.
 *
 * A role given is a decision where the folder first was, before it had been
 * anywhere else: that's the name a device knows that hasn't heard of a move.
 * Of a folder that has moved it's marked as one (`give`): a person's is
 * recorded twice, and a group's straight after a take-back, as the log refuses
 * a group what it has. One alone is a move's. Taking back is always a
 * decision, but for a move's that gives a person a lower role straight after.
 * Once the folder has been moved back to where it first was, one alone there
 * may be either, and counts only if it's less.
 */
function decided(folder: SharedFolder, holder: Holder): Role | null {
  const all = folder.said.get(nameOfHolder(holder))?.all ?? [];
  const isPerson = holder.did !== undefined;
  /** Whether `all[i]` is `role`, by whoever said `one`, and as they said that. */
  const isWith = (one: Said, i: number, role: Role | null) => {
    const other = all[i];
    return other !== undefined && other.role === role && other.path === one.path && other.by === one.by && other.moves === one.moves;
  };
  let role: Role | null = null;
  all.forEach((one, i) => {
    const isFirst = one.path === folder.paths[0];
    const mayBeEither = isFirst && one.moves > 0 && folder.back;
    if (one.role !== null) {
      if ((isFirst && !mayBeEither) || isWith(one, i - 1, isPerson ? one.role : null)) role = one.role;
      else if (mayBeEither && role !== null && RANK[one.role] < RANK[role]) role = one.role;
      return;
    }
    const next = all[i + 1];
    const isLowered = isPerson && (!isFirst || mayBeEither) && next !== undefined && next.role !== null && isWith(one, i + 1, next.role) && !isWith(one, i + 2, next.role);
    if (!isLowered) role = null;
  });
  return role;
}

/** What has to be recorded where `folder` is now, for each holder to have what was decided. */
function unsettled(records: readonly SystemRecord[], state: Membership, folder: SharedFolder): Array<{ holder: Holder; role: Role | null }> {
  const out: Array<{ holder: Holder; role: Role | null }> = [];
  for (const { holder } of folder.said.values()) {
    if (holder.did !== undefined ? !state.members.has(holder.did) || state.removed.has(holder.did) : state.groups.get(holder.id)?.deleted !== false) continue;
    const role = decided(folder, holder);
    if (role !== liveAt(records, folder.now, holder)) out.push({ holder, role });
  }
  return out;
}

/** Who has what's at `path` now: never somebody left with a grant from a folder that had its name before. */
export function hasNow(records: readonly SystemRecord[], path: string, holder: Holder): boolean {
  const folder = sharesOf(records).at.get(path);
  // Nothing there has a key yet: a share being made.
  if (folder === undefined) return liveAt(records, path, holder) !== null;
  return folder.now === path && folder.said.has(nameOfHolder(holder)) && liveAt(records, path, holder) !== null;
}

/** Whether what was shared at `path` is somewhere else now, and nothing else has been shared by that name since. */
export function hasMovedOn(records: readonly SystemRecord[], path: string): boolean {
  const folder = sharesOf(records).at.get(path);
  return folder !== undefined && folder.now !== path;
}

/** The keys `ring` holds of what's at `scope` now, the oldest epoch first: none of a folder that had its name before. */
export function keysNow(records: readonly SystemRecord[], ring: Keyring, scope: KeyScope): Array<{ ref: KeyRef; key: Uint8Array }> {
  if (scope.kind !== 'path') return ring.all(scope);
  const { at, ofKey } = sharesOf(records);
  return ring.all(scope).filter(({ ref }) => ofKey.get(ref.id) === at.get(scope.path));
}

/** The key new writes under `scope` use: of what's there now, the lowest id at the highest epoch `ring` holds. Two folders that came to one name unheard of each other can have keys at the same epoch. */
export function currentKey(records: readonly SystemRecord[], ring: Keyring, scope: KeyScope): { ref: KeyRef; key: Uint8Array } | null {
  const held = keysNow(records, ring, scope);
  const epoch = Math.max(...held.map(({ ref }) => ref.epoch));
  return held.filter(({ ref }) => ref.epoch === epoch).sort((a, b) => (a.ref.id < b.ref.id ? -1 : 1))[0] ?? null;
}

/**
 * Where what was shared at `path` is now: there, unless it was renamed or
 * moved (`moveShared`).
 *
 * The grants on the old path stay, so that what somebody was writing there as
 * it moved is still taken. Nothing new is sealed for them: whoever holds a key
 * from above it uses that one (`liveScopes`).
 */
export const whereNow = (records: readonly SystemRecord[], path: string): string => sharesOf(records).at.get(path)?.now ?? path;

/** The paths that what's at `path` was shared at before, and that are no other folder's now. */
export function pathsBefore(records: readonly SystemRecord[], path: string): string[] {
  const folder = sharesOf(records).at.get(path);
  return folder === undefined || folder.now !== path ? [] : folder.paths.filter((p) => p !== path && sharesOf(records).at.get(p) === folder);
}

/** The scopes this device seals new writes under: never one that has moved on, unless it holds nothing from above it. */
export function liveScopes(records: readonly SystemRecord[], ring: Keyring): KeyScope[] {
  const all = ring.scopes();
  const live = all.filter((s) => s.kind !== 'path' || !hasMovedOn(records, s.path));
  if (live.length === all.length) return all;
  return all.filter((s) => s.kind !== 'path' || !hasMovedOn(records, s.path) || (ring.current(ROOT_SCOPE) === null && !live.some((l) => l.kind === 'path' && l.path.endsWith('/') && pathUnder(s.path, l.path))));
}

/** The narrowest scope among `scopes` whose key may seal what touches every one of `paths`; the root's when none. */
export function narrowestScope(scopes: readonly KeyScope[], paths: readonly string[]): KeyScope {
  if (paths.length === 0) return ROOT_SCOPE;
  let best: KeyScope = ROOT_SCOPE;
  for (const scope of scopes) {
    if (scope.kind !== 'path' || !paths.every((p) => scopeCovers(scope, p))) continue;
    // A file's own key over its folder's, a deeper folder's over a shallower one's.
    const rank = (s: KeyScope) => (s.kind !== 'path' ? -1 : s.path.endsWith('/') ? s.path.length : Number.MAX_SAFE_INTEGER);
    if (rank(scope) > rank(best)) best = scope;
  }
  return best;
}

/** The key of the nearest folder above `path` that this device holds one for, else the root's. Never of one that has moved on. */
export function parentKey(records: readonly SystemRecord[], ring: Keyring, path: string, except: ReadonlySet<string> = new Set()): { ref: KeyRef; key: Uint8Array } | null {
  let best: { ref: KeyRef; key: Uint8Array } | null = null;
  for (const scope of liveScopes(records, ring)) {
    if (scope.kind !== 'path' || !scope.path.endsWith('/') || scope.path === path || !pathUnder(path, scope.path) || except.has(scopeName(scope))) continue;
    const current = currentKey(records, ring, scope);
    if (current && (best === null || (best.ref.scope.kind === 'path' && scope.path.length > best.ref.scope.path.length))) best = current;
  }
  return best ?? ring.current(ROOT_SCOPE);
}

/** The members a path was shared with directly, still in the workspace: who a key of that path's own goes `to`. */
function directHolders(records: readonly SystemRecord[], state: Membership, path: string): Did[] {
  const out = new Set<Did>();
  for (const g of state.grants) if (g.path === path && hasNow(records, path, { did: g.to }) && state.members.has(g.to) && !state.removed.has(g.to)) out.add(g.to);
  return [...out];
}

/**
 * What took a scope's key away from someone, read once per list of records
 * (folding them in one pass, rather than once per file a sync writes):
 * the last record after which every scope needs a new epoch (a member of the
 * whole workspace, or a device, removed), and each record after which the
 * scopes under a path do (a path taken back; a member given paths removed; a
 * group that held them left or deleted). And each scope's newest epoch, with
 * where it was first minted.
 */
interface Losses {
  whole: number;
  paths: Array<{ i: number; path: string }>;
  newest: Map<string, { epoch: number; at: number }>;
}

const lossesSeen = new WeakMap<readonly SystemRecord[], Losses>();

function lossesOf(records: readonly SystemRecord[]): Losses {
  const seen = lossesSeen.get(records);
  if (seen !== undefined) return seen;
  const out: Losses = { whole: -1, paths: [], newest: new Map() };
  const scoped = new Set<Did>();
  const via = new Map<Did, Did>();
  const grants: Array<{ to: Did; path: string }> = [];
  const groups = new Map<string, { members: Set<Did>; paths: Set<string> }>();
  for (let i = 0; i < records.length; i++) {
    const r = records[i]!;
    if (r.t === 'key') {
      const name = scopeName(r.scope);
      const was = out.newest.get(name);
      if (was === undefined || r.epoch > was.epoch) out.newest.set(name, { epoch: r.epoch, at: i });
    } else if (r.t === 'member') {
      if (r.via) via.set(r.did, r.via);
      else {
        via.delete(r.did);
        if (r.scoped) scoped.add(r.did);
        else scoped.delete(r.did);
      }
    } else if (r.t === 'grant') {
      if (r.group !== undefined) groups.get(r.group)?.paths.add(r.path);
      else if (r.to !== undefined) grants.push({ to: r.to, path: r.path });
    } else if (r.t === 'ungrant') {
      // A path taken back (from a member or a group): that scope, and those beneath it.
      out.paths.push({ i, path: r.path });
      if (r.to !== undefined) for (let j = grants.length - 1; j >= 0; j--) if (grants[j]!.to === r.to && grants[j]!.path === r.path) grants.splice(j, 1);
      if (r.group !== undefined) groups.get(r.group)?.paths.delete(r.path);
    } else if (r.t === 'group') {
      if (r.op === 'create') groups.set(r.id, { members: new Set(), paths: new Set() });
      else if (r.op === 'add') groups.get(r.id)?.members.add(r.did!);
      else if (r.op === 'remove' || r.op === 'delete') {
        // Someone left a group, or it went: what it held (groups.ts).
        for (const path of groups.get(r.id)?.paths ?? []) out.paths.push({ i, path });
        if (r.op === 'remove') groups.get(r.id)?.members.delete(r.did!);
        else groups.delete(r.id);
      }
    } else if (r.t === 'remove') {
      // Anyone but a member given paths alone held every scope; such a member, what it was given and what its groups hold.
      if (!scoped.has(r.did)) out.whole = i;
      else {
        for (const g of grants) if (g.to === r.did) out.paths.push({ i, path: g.path });
        for (const g of groups.values()) if (g.members.has(r.did)) for (const path of g.paths) out.paths.push({ i, path });
      }
      for (const [device, by] of [...via]) if (by === r.did) via.delete(device);
      via.delete(r.did);
      for (const g of groups.values()) g.members.delete(r.did);
    }
  }
  lossesSeen.set(records, out);
  return out;
}

/** The highest epoch any key of `scope` has in the log, or -1. */
function epochOf(records: readonly SystemRecord[], scope: KeyScope): number {
  return lossesOf(records).newest.get(scopeName(scope))?.epoch ?? -1;
}

/**
 * Whether `scope` needs a new epoch before anything more is written under it:
 * someone who held it, or a folder above it, was removed after its newest
 * epoch was minted. A member of the whole workspace held every scope.
 */
export function needsNewEpoch(records: readonly SystemRecord[], scope: KeyScope): boolean {
  const losses = lossesOf(records);
  const newest = losses.newest.get(scopeName(scope));
  if (newest === undefined) return false;
  if (losses.whole > newest.at) return true;
  if (scope.kind !== 'path') return false;
  for (const l of losses.paths) if (l.i > newest.at && (pathUnder(scope.path, l.path) || l.path === scope.path)) return true;
  return false;
}

/**
 * Mint the next epoch of `scope` for those who remain: sealed under the
 * current key of the folder above it (minted anew first if that needs it too)
 * and to each direct holder; for the root, to every member of the whole
 * workspace and to this device.
 */
async function rotate(actor: Actor, scope: KeyScope): Promise<void> {
  let { records, state, ring } = await stateOf(actor);
  if (scope.kind === 'path') {
    // The folders above first, root down, so the new key is sealed under keys the removed person lacks.
    const above = parentKey(records, ring, scope.path);
    if (above && needsNewEpoch(records, above.ref.scope)) {
      await rotate(actor, above.ref.scope);
      ({ records, state, ring } = await stateOf(actor));
    }
  }
  const key = actor.random(32);
  const ref: KeyRef = { scope, epoch: epochOf(records, scope) + 1, id: keyId(key) };
  const self = actor.signer.principal.did();
  const boxes: KeyBox[] = [];
  if (scope.kind === 'root') {
    const to = new Set<Did>([actor.rootDid, self, ...actor.selves.map((s) => s.did)]);
    for (const did of state.members) if (!state.removed.has(did) && !state.scoped.has(state.via.get(did) ?? did)) to.add(did);
    for (const did of to) boxes.push(boxTo(key, did));
  } else if (scope.kind === 'path') {
    const parent = parentKey(records, ring, scope.path);
    if (parent === null) throw new Error('this device holds no key above that folder to seal its new key under');
    boxes.push(boxUnder(key, parent.ref, parent.key));
    for (const did of directHolders(records, state, scope.path)) boxes.push(boxTo(key, did));
    // Each group it was given to: under the group's key, or to its members' devices when this device lacks that.
    boxes.push(...groupPathBoxes(records, state, ring, scope.path, key));
  } else {
    throw new Error('a group’s key is minted by its members (#186 step 4)');
  }
  await appendKey(actor.base, actor.signer, actor.rootDid, ref, boxes, true);
  await actor.base.update();
  // Nothing is written under the old key: a new one the log didn't take is an error, never a quiet fallback.
  const taken = keyRecords(await systemRecords(actor.base)).some((r) => r.id === ref.id && r.epoch === ref.epoch && scopeName(r.scope) === scopeName(scope));
  if (!taken) throw new Error('the workspace didn’t take the new key for that scope: this device may not mint one there');
}

/**
 * The key a write touching `paths` is sealed under: the narrowest scope this
 * device holds a key for that covers them all (a file's, a folder's, else the
 * root's), at a new epoch first when a removal calls for one.
 */
export async function keyForWrite(actor: Actor, paths: readonly string[], under?: string): Promise<{ ref: KeyRef; key: Uint8Array } | null> {
  // What the view holds now: a write doesn't wait for, or announce, an update of its own.
  let { records, ring } = await stateOf(actor, false);
  // For whoever has what's shared at `under`, though it has moved on: to say where to.
  if (under !== undefined) return currentKey(records, ring, pathScope(under));
  const scope = narrowestScope(liveScopes(records, ring), paths);
  // One that has moved on gets no key of its own again, or it would be taken for another folder: only who has nothing
  // else there writes under it, what they were writing as it moved.
  if (needsNewEpoch(records, scope) && !(scope.kind === 'path' && hasMovedOn(records, scope.path))) {
    await rotate(actor, scope);
    ({ records, ring } = await stateOf(actor));
  }
  return currentKey(records, ring, scope);
}

/**
 * Share `path` (a folder ends `/`) with the member `did` at `role`: the grant,
 * then the path's key: given to `did` when the path has one, else minted,
 * sealed under the nearest folder key above it and to `did`, and each key
 * already minted beneath it sealed under it too, so its holders open those.
 */
export async function shareWithMember(
  actor: Actor,
  opts: { path: string; did: Did; role: Role; k0: Uint8Array; resource: string; issuer: Principal; membership: Uint8Array | null },
): Promise<void> {
  if (!isWorkspacePath(opts.path)) throw new Error('that isn’t a path in a workspace');
  if (opts.role === 'admin') throw new Error('an Admin is given the whole workspace, never a path');
  let { records, state, ring } = await stateOf(actor);
  const scope = pathScope(opts.path);
  let isNew = false;
  if (hasMovedOn(records, opts.path)) {
    // What had this path's key has moved on with it, and what's here now is another folder, or file. Its key first, so
    // that no grant left here from that one is a grant on this.
    await mintFor(actor, records, ring, opts.path, null);
    ({ records, state, ring } = await stateOf(actor));
    isNew = true;
  }
  await give(actor, records, opts.path, { did: opts.did }, opts.role, opts);
  ({ records, state, ring } = await stateOf(actor));
  if (!records.some((r) => r.t === 'grant' && r.to === opts.did && r.path === opts.path)) {
    throw new Error('the workspace didn’t take that share: this device may not share that path at that role');
  }
  if (currentKey(records, ring, scope) !== null) {
    // Every key the path has had, not the newest alone: what was written there before someone was removed opens only with the earlier ones.
    for (const { ref, key } of keysNow(records, ring, scope)) {
      const has = boxedTo(records, state, actor.rootDid, ref, actor.signer.principal.did()).has(opts.did);
      if (!has) await appendKey(actor.base, actor.signer, actor.rootDid, ref, [boxTo(key, opts.did)], false);
    }
    return;
  }
  if (isNew || epochOf(records, scope) >= 0) throw new Error('that path has a key this device doesn’t hold');
  await mintFor(actor, records, ring, opts.path, opts.did);
}

/** Mint the first key of what's at `path`: sealed under the folder above, to `did`, and with the keys already minted beneath it sealed under it. */
export async function mintFor(actor: Actor, records: readonly SystemRecord[], ring: Keyring, path: string, did: Did | null, more: (key: Uint8Array) => KeyBox[] = () => []): Promise<void> {
  const scope = pathScope(path);
  const parent = parentKey(records, ring, path);
  if (parent === null) throw new Error('this device holds no key to seal that path’s key under');
  const key = actor.random(32);
  const ref: KeyRef = { scope, epoch: epochOf(records, scope) + 1, id: keyId(key) };
  await appendKey(actor.base, actor.signer, actor.rootDid, ref, [boxUnder(key, parent.ref, parent.key), ...(did === null ? [] : [boxTo(key, did)]), ...more(key)], true);
  if (!path.endsWith('/')) return;
  for (const below of liveScopes(records, ring)) {
    if (below.kind !== 'path' || below.path === path || !pathUnder(below.path, path)) continue;
    // Every key each has had: what was written there before it was renewed opens only with the earlier ones.
    for (const held of keysNow(records, ring, below)) await appendKey(actor.base, actor.signer, actor.rootDid, held.ref, [boxUnder(held.key, ref, key)], false);
  }
}

/** Whether nothing was said of `holder` for what's at `path` now: what they have here was left from a folder that had this name before. */
const isLeftAt = (records: readonly SystemRecord[], path: string, holder: Holder): boolean => sharesOf(records).at.get(path)?.said.has(nameOfHolder(holder)) === false;

/** What a grant to a person is made with. */
type Sharer = { k0: Uint8Array; resource: string; issuer: Principal; membership: Uint8Array | null };

/** Record that `holder` has `role` at `path`, or null for nothing. A person's grants add up, so a lower one takes the higher back first. */
async function record(actor: Actor, records: readonly SystemRecord[], path: string, holder: Holder, role: Role | null, sharer: Sharer): Promise<void> {
  const { base, signer, rootDid } = actor;
  const had = liveAt(records, path, holder);
  const isLeft = had !== null && isLeftAt(records, path, holder);
  if (holder.id !== undefined) {
    const { id } = holder;
    if (role === null) return recordGroupUngrant(base, signer, rootDid, { path, id });
    // The log refuses a group the role it has: another first, or this folder wouldn't be given at all.
    if (isLeft && had === role) await recordGroupGrant(base, signer, rootDid, { path, id, role: role === 'viewer' ? 'editor' : 'viewer' });
    return recordGroupGrant(base, signer, rootDid, { path, id, role });
  }
  const { did } = holder;
  if (role === null) {
    await recordUngrant(base, signer, rootDid, { path, did });
    return;
  }
  const grant = async () => recordGrant(base, signer, rootDid, { path, did, role }, await pathGrantEnvelope({ ...sharer, rootDid, to: did, path, role }));
  if (had !== null && RANK[had] > RANK[role]) {
    // Given this folder first, or it would be the other one that's taken back.
    if (isLeft) await grant();
    await recordUngrant(base, signer, rootDid, { path, did });
  }
  await grant();
}

/** Record a decision (`decided`): that `holder` has `role` of what's at `path`. */
export async function give(actor: Actor, records: readonly SystemRecord[], path: string, holder: Holder, role: Role, sharer: Sharer): Promise<void> {
  const folder = sharesOf(records).at.get(path);
  const hasMoved = folder !== undefined && folder.now === path && folder.moves > 0;
  // By its old names they can still write, at the role they had.
  const had = liveAt(records, path, holder);
  if (had !== null && RANK[had] > RANK[role]) await endBefore(actor, records, path, holder);
  if (!hasMoved) return record(actor, records, path, holder, role, sharer);
  // Marked as a decision, and not what a device finishing a move records.
  if (holder.did !== undefined) {
    await record(actor, records, path, holder, role, sharer);
    await record(actor, [], path, holder, role, sharer);
    return;
  }
  if (had === null || isLeftAt(records, path, holder)) await record(actor, records, path, holder, role, sharer);
  await record(actor, [], path, holder, null, sharer);
  await record(actor, [], path, holder, role, sharer);
}

/** Record a decision (`decided`): that `holder` has nothing of what's at `path` any more, nor by its old names. */
export async function takeBack(actor: Actor, records: readonly SystemRecord[], path: string, holder: Holder): Promise<void> {
  const sharer: Sharer = { k0: new Uint8Array(32), resource: '', issuer: actor.signer.principal, membership: actor.signer.membership };
  const folder = sharesOf(records).at.get(path);
  const isEnded = await endBefore(actor, records, path, holder);
  if (liveAt(records, path, holder) === null && !isEnded && folder !== undefined && decided(folder, holder) !== null) {
    // Theirs, and not recorded here yet by a move that isn't finished: the log takes back only what it has given.
    await record(actor, records, path, holder, 'viewer', sharer);
  }
  await record(actor, records, path, holder, null, sharer);
}

/** Take back what `holder` was given of what's at `path` by its old names, and nothing they were given there of another folder. Whether there was anything. */
async function endBefore(actor: Actor, records: readonly SystemRecord[], path: string, holder: Holder): Promise<boolean> {
  const sharer: Sharer = { k0: new Uint8Array(32), resource: '', issuer: actor.signer.principal, membership: actor.signer.membership };
  const all = sharesOf(records).at.get(path)?.said.get(nameOfHolder(holder))?.all ?? [];
  const before = pathsBefore(records, path).filter((p) => liveAt(records, p, holder) !== null && all.some((one) => one.path === p));
  for (const p of before) await record(actor, records, p, holder, null, sharer);
  return before.length > 0;
}

/** A folder or file with a key of its own that someone holds alone, and when it's this device's turn to say there what they can't open. */
export interface SharedPath {
  path: string;
  /** Where it was shared before, for one renamed or moved since. */
  before?: string[];
  /** Its own path, when what was decided of somebody isn't so there yet: given, taken back, or at another role. `moveShared` from it to itself sees to that. */
  movedTo?: string;
  /** 0 for the device that shared it first. The others come after it, one by one, in case it's away. */
  turn: number;
}

/**
 * The paths shared on their own, where this device may write. What was written
 * in one before it had its key is sealed under the key above it, which whoever
 * has the path alone doesn't hold: a device that does writes there what it
 * says now. One is enough, so each has its turn.
 */
export function sharedPaths(state: Membership, records: readonly SystemRecord[], ring: Keyring, me: Did, rootDid: Did): SharedPath[] {
  const given = new Set<string>();
  for (const g of state.grants) if (state.members.has(g.to) && !state.removed.has(g.to) && hasNow(records, g.path, { did: g.to })) given.add(g.path);
  for (const g of state.groups.values()) if (!g.deleted) for (const path of g.paths.keys()) if (hasNow(records, path, { id: g.id })) given.add(path);
  // And one with something still to settle, though nobody may have it there.
  const owed = new Set<string>();
  for (const [path, folder] of sharesOf(records).at) if (folder.now === path && isUnfinished(records, state, path)) owed.add(path);
  const writes = (did: Did) => did === rootDid || (state.members.has(did) && !state.removed.has(state.via.get(did) ?? did) && !state.scoped.has(state.via.get(did) ?? did) && state.roles.get(state.via.get(did) ?? did) !== 'viewer');
  const whole = [rootDid, ...[...state.members].filter((d) => d !== rootDid).sort()].filter(writes);
  const out: SharedPath[] = [];
  for (const scope of ring.scopes()) {
    if (scope.kind !== 'path' || !(given.has(scope.path) || owed.has(scope.path))) continue;
    const before = pathsBefore(records, scope.path);
    const more = { ...(before.length > 0 ? { before } : {}), ...(owed.has(scope.path) ? { movedTo: scope.path } : {}) };
    const first = records.find((r) => r.t === 'key' && scopeName(r.scope) === scopeName(scope)) as { by?: Did } | undefined;
    const place = whole.indexOf(me);
    if (first?.by === me) out.push({ path: scope.path, turn: 0, ...more });
    else if (place >= 0) out.push({ path: scope.path, turn: place + 1, ...more });
  }
  return out;
}

/** Take `path` back from the member `did`: its grants on exactly that path, and where it was before, end, and the path's key is renewed at the next write under it. */
export async function unshareWithMember(actor: Actor, opts: { path: string; did: Did }): Promise<void> {
  const { records } = await stateOf(actor);
  await takeBack(actor, records, opts.path, { did: opts.did });
  const { state } = await stateOf(actor);
  if (state.grants.some((g) => g.to === opts.did && g.path === opts.path)) {
    throw new Error('the workspace didn’t take that back: this device may not, on that path');
  }
}

/** Who holds `path` and at what role: members of the whole workspace, and those given it or a folder above it. The highest counts. */
export function holdersOf(state: Membership, path: string, records: readonly SystemRecord[] = []): PathHolder[] {
  // A grant left where what it was on has moved on, or where another folder is now, gives nothing that's there.
  const isOfNow = (at: string, holder: Holder) => records.length === 0 || hasNow(records, at, holder);
  const out = new Map<Did, PathHolder>();
  const rank: Record<Role, number> = { viewer: 0, editor: 1, manager: 2, admin: 3 };
  const offer = (h: PathHolder) => {
    const had = out.get(h.did);
    if (!had || rank[h.role] > rank[had.role]) out.set(h.did, h);
  };
  for (const did of state.members) {
    if (state.removed.has(did) || state.via.has(did) || state.scoped.has(did)) continue;
    offer({ did, role: state.roles.get(did) ?? 'editor', via: 'workspace' });
  }
  for (const g of state.grants) {
    if (!state.members.has(g.to) || state.removed.has(g.to) || !pathUnder(path, g.path) || !isOfNow(g.path, { did: g.to })) continue;
    offer({ did: g.to, role: g.role, via: g.path });
  }
  for (const h of groupHolders(state, path)) if (isOfNow(h.via, { id: h.group })) offer(h);
  return [...out.values()];
}

/**
 * A shared folder or file moved from `from` to `to` (folders end `/`): each
 * key of it, and of what is keyed beneath it, is recorded at its new path,
 * sealed under the key of the folder now above it and to its direct holders,
 * and what was last said there of each person and group (given at a role, or
 * taken back) is made so on the new path. Its content isn't
 * sealed again: what was written stays under the old path's key, which its
 * holders keep. Safe to run again: what's done already is left as it is, so one
 * that ended midway is finished by another.
 */
export async function moveShared(
  actor: Actor,
  opts: { from: string; to: string; k0: Uint8Array; resource: string; issuer: Principal; membership: Uint8Array | null },
): Promise<void> {
  if (!isWorkspacePath(opts.from) || !isWorkspacePath(opts.to) || opts.from.endsWith('/') !== opts.to.endsWith('/')) {
    throw new Error('a folder moves to a folder, a file to a file');
  }
  // Where it is already: only who has it is left to see to.
  if (opts.from === opts.to) {
    await settle(actor, opts.to, opts);
    await actor.base.update();
    return;
  }
  const { records, state, ring } = await stateOf(actor);
  const moved = (p: string) => p === opts.from || (opts.from.endsWith('/') && p.startsWith(opts.from));
  const renamed = (p: string) => opts.to + p.slice(opts.from.length);
  // One that has moved on from in here has gone elsewhere, or has gone there already.
  const movedScopes = ring.scopes().filter((s): s is Extract<KeyScope, { kind: 'path' }> => s.kind === 'path' && moved(s.path) && whereNow(records, s.path) === s.path);
  // Shallowest first, so a folder's new key is in the ring before what is beneath it is sealed under it.
  movedScopes.sort((a, b) => a.path.length - b.path.length);
  const fresh = new Map<string, { ref: KeyRef; key: Uint8Array }>();
  const except = new Set(movedScopes.map(scopeName));
  for (const scope of movedScopes) {
    const current = currentKey(records, ring, scope)!;
    const path = renamed(scope.path);
    // The same key, at the next epoch of its new path's scope (a path that had keys before keeps counting up).
    const ref: KeyRef = { scope: pathScope(path), epoch: epochOf(records, pathScope(path)) + 1, id: current.ref.id };
    let parent: { ref: KeyRef; key: Uint8Array } | null = null;
    for (const [p, k] of fresh) if (p !== path && p.endsWith('/') && pathUnder(path, p) && (parent === null || p.length > (parent.ref.scope as { path: string }).path.length)) parent = k;
    parent ??= parentKey(records, ring, path, except);
    if (parent === null) throw new Error('this device holds no key above the new place');
    // Sealed to nobody yet: the log takes a key to somebody only once they're given the path (`settle`).
    await appendKey(actor.base, actor.signer, actor.rootDid, ref, [boxUnder(current.key, parent.ref, parent.key)], true);
    fresh.set(path, { ref, key: current.key });
  }
  // Then who has each: of every one that's there now, this device's doing or another's.
  const places = new Set([...movedScopes.map((s) => renamed(s.path)), ...ring.scopes().flatMap((s) => (s.kind === 'path' && moved(s.path) && whereNow(records, s.path) === renamed(s.path) ? [renamed(s.path)] : []))]);
  for (const path of places) await settle(actor, path, opts);
  await actor.base.update();
}


/** Make what was decided of each holder so for what's at `path` (`unsettled`). */
async function settle(actor: Actor, path: string, sharer: Sharer): Promise<void> {
  const { records, state } = await stateOf(actor);
  const folder = sharesOf(records).at.get(path);
  if (folder === undefined || folder.now !== path) return;
  for (const { holder, role } of unsettled(records, state, folder)) await record(actor, records, path, holder, role, sharer);
  // And its keys, to each person who has it. A group's go under the group's (groups.ts `groupPathKeysToGive`).
  const now = await stateOf(actor);
  for (const { ref, key } of keysNow(now.records, now.ring, pathScope(path))) {
    const to = unboxed(now.records, now.state, path, ref);
    if (to.length > 0) await appendKey(actor.base, actor.signer, actor.rootDid, ref, to.map((did) => boxTo(key, did)), false);
  }
}

/** The people who have what's at `path`, and haven't been sealed its key `ref` there. */
function unboxed(records: readonly SystemRecord[], state: Membership, path: string, ref: KeyRef): Did[] {
  const boxed = new Set<Did>();
  for (const r of records) if (r.t === 'key' && r.id === ref.id && r.epoch === ref.epoch && scopeName(r.scope) === scopeName(ref.scope)) for (const b of r.sealedBy) if ('to' in b) boxed.add(b.to);
  return directHolders(records, state, path).filter((did) => !boxed.has(did));
}

/** Whether what's at `path`, moved there, isn't everybody's yet that it was decided for. */
function isUnfinished(records: readonly SystemRecord[], state: Membership, path: string): boolean {
  const folder = sharesOf(records).at.get(path);
  if (folder === undefined || folder.now !== path) return false;
  if (unsettled(records, state, folder).length > 0) return true;
  if (folder.moves === 0) return false;
  const { ofKey } = sharesOf(records);
  const newest = records.reduce<Extract<SystemRecord, { t: 'key' }> | null>((had, r) => (r.t === 'key' && r.scope.kind === 'path' && r.scope.path === path && ofKey.get(r.id) === folder && (had === null || r.epoch > had.epoch) ? r : had), null);
  return newest !== null && unboxed(records, state, path, newest).length > 0;
}

/**
 * The boxes this device can add so that a member's linked devices hold the
 * path keys the member holds: for each path key it holds at its current
 * epoch, one to each device linked to a member boxed directly for it, where
 * the log has none yet. Run as the log grows, so a key minted later (a new
 * share, the next epoch) reaches them too.
 */
export function linkedKeysToGive(state: Membership, records: readonly SystemRecord[], ring: Keyring): Array<{ ref: KeyRef; box: KeyBox }> {
  const out: Array<{ ref: KeyRef; box: KeyBox }> = [];
  if (state.via.size === 0) return out;
  for (const scope of ring.scopes()) {
    if (scope.kind !== 'path') continue;
    for (const { ref, key } of ring.all(scope)) {
      const boxed = new Set<Did>();
      for (const r of records) if (r.t === 'key' && r.id === ref.id && scopeName(r.scope) === scopeName(scope)) for (const b of r.sealedBy) if ('to' in b) boxed.add(b.to);
      for (const [device, member] of state.via) {
        if (state.removed.has(member) || !state.members.has(device) || boxed.has(device) || !boxed.has(member)) continue;
        out.push({ ref, box: boxTo(key, device) });
      }
    }
  }
  return out;
}
