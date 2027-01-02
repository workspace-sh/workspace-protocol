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

import { groupHolders, groupPathBoxes, recordGroupGrant } from './groups.ts';
import { appendKey, boxedTo, keyRecords, membership, pathGrantCommands, recordGrant, recordUngrant, systemRecords, type Membership, type Role, type Signer, type SystemRecord } from './base.ts';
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

/** The key of the nearest folder above `path` that this device holds one for, else the root's. */
export function parentKey(ring: Keyring, path: string, except: ReadonlySet<string> = new Set()): { ref: KeyRef; key: Uint8Array } | null {
  let best: { ref: KeyRef; key: Uint8Array } | null = null;
  for (const scope of ring.scopes()) {
    if (scope.kind !== 'path' || !scope.path.endsWith('/') || scope.path === path || !pathUnder(path, scope.path) || except.has(scopeName(scope))) continue;
    const current = ring.current(scope);
    if (current && (best === null || (best.ref.scope.kind === 'path' && scope.path.length > best.ref.scope.path.length))) best = current;
  }
  return best ?? ring.current(ROOT_SCOPE);
}

/** The members a path was shared with directly, still in the workspace: who a key of that path's own goes `to`. */
function directHolders(state: Membership, path: string): Did[] {
  const out = new Set<Did>();
  for (const g of state.grants) if (g.path === path && state.members.has(g.to) && !state.removed.has(g.to)) out.add(g.to);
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
    const above = parentKey(ring, scope.path);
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
    const parent = parentKey(ring, scope.path);
    if (parent === null) throw new Error('this device holds no key above that folder to seal its new key under');
    boxes.push(boxUnder(key, parent.ref, parent.key));
    for (const did of directHolders(state, scope.path)) boxes.push(boxTo(key, did));
    // Each group it was given to: under the group's key, or to its members' devices when this device lacks that.
    boxes.push(...groupPathBoxes(state, ring, scope.path, key));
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
export async function keyForWrite(actor: Actor, paths: readonly string[]): Promise<{ ref: KeyRef; key: Uint8Array } | null> {
  // What the view holds now: a write doesn't wait for, or announce, an update of its own.
  let { records, ring } = await stateOf(actor, false);
  const scope = narrowestScope(ring.scopes(), paths);
  if (needsNewEpoch(records, scope)) {
    await rotate(actor, scope);
    ({ records, ring } = await stateOf(actor));
  }
  return ring.current(scope);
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
  const envelope = await pathGrantEnvelope({ ...opts, rootDid: actor.rootDid, to: opts.did });
  await recordGrant(actor.base, actor.signer, actor.rootDid, { path: opts.path, did: opts.did, role: opts.role }, envelope);
  const { records, state, ring } = await stateOf(actor);
  if (!records.some((r) => r.t === 'grant' && r.to === opts.did && r.path === opts.path)) {
    throw new Error('the workspace didn’t take that share: this device may not share that path at that role');
  }
  const scope = pathScope(opts.path);
  const current = ring.current(scope);
  if (current !== null) {
    // Every key the path has had, not the newest alone: what was written there before someone was removed opens only with the earlier ones.
    for (const { ref, key } of ring.all(scope)) {
      const has = boxedTo(records, state, actor.rootDid, ref, actor.signer.principal.did()).has(opts.did);
      if (!has) await appendKey(actor.base, actor.signer, actor.rootDid, ref, [boxTo(key, opts.did)], false);
    }
    return;
  }
  if (epochOf(records, scope) >= 0) throw new Error('that path has a key this device doesn’t hold');
  const parent = parentKey(ring, opts.path);
  if (parent === null) throw new Error('this device holds no key to seal that path’s key under');
  const key = actor.random(32);
  const ref: KeyRef = { scope, epoch: 0, id: keyId(key) };
  await appendKey(actor.base, actor.signer, actor.rootDid, ref, [boxUnder(key, parent.ref, parent.key), boxTo(key, opts.did)], true);
  if (!opts.path.endsWith('/')) return;
  // Keys already minted beneath a newly keyed folder: sealed under it too.
  for (const below of ring.scopes()) {
    if (below.kind !== 'path' || below.path === opts.path || !pathUnder(below.path, opts.path)) continue;
    // Every key each has had: what was written there before it was renewed opens only with the earlier ones.
    for (const held of ring.all(below)) await appendKey(actor.base, actor.signer, actor.rootDid, held.ref, [boxUnder(held.key, ref, key)], false);
  }
}

/** A folder or file with a key of its own that someone holds alone, and when it's this device's turn to say there what they can't open. */
export interface SharedPath {
  path: string;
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
  for (const g of state.grants) if (state.members.has(g.to) && !state.removed.has(g.to)) given.add(g.path);
  for (const g of state.groups.values()) if (!g.deleted) for (const path of g.paths.keys()) given.add(path);
  const writes = (did: Did) => did === rootDid || (state.members.has(did) && !state.removed.has(state.via.get(did) ?? did) && !state.scoped.has(state.via.get(did) ?? did) && state.roles.get(state.via.get(did) ?? did) !== 'viewer');
  const whole = [rootDid, ...[...state.members].filter((d) => d !== rootDid).sort()].filter(writes);
  const out: SharedPath[] = [];
  for (const scope of ring.scopes()) {
    if (scope.kind !== 'path' || !given.has(scope.path)) continue;
    const first = records.find((r) => r.t === 'key' && scopeName(r.scope) === scopeName(scope)) as { by?: Did } | undefined;
    const place = whole.indexOf(me);
    if (first?.by === me) out.push({ path: scope.path, turn: 0 });
    else if (place >= 0) out.push({ path: scope.path, turn: place + 1 });
  }
  return out;
}

/** Take `path` back from the member `did`: its grants on exactly that path end, and the path's key is renewed at the next write under it. */
export async function unshareWithMember(actor: Actor, opts: { path: string; did: Did }): Promise<void> {
  await recordUngrant(actor.base, actor.signer, actor.rootDid, opts);
  const { state } = await stateOf(actor);
  if (state.grants.some((g) => g.to === opts.did && g.path === opts.path)) {
    throw new Error('the workspace didn’t take that back: this device may not, on that path');
  }
}

/** Who holds `path` and at what role: members of the whole workspace, and those given it or a folder above it. The highest counts. */
export function holdersOf(state: Membership, path: string): PathHolder[] {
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
    if (!state.members.has(g.to) || state.removed.has(g.to) || !pathUnder(path, g.path)) continue;
    offer({ did: g.to, role: g.role, via: g.path });
  }
  for (const h of groupHolders(state, path)) offer(h);
  return [...out.values()];
}

/**
 * A shared folder or file moved from `from` to `to` (folders end `/`): each
 * key of it, and of what is keyed beneath it, is recorded at its new path,
 * sealed under the key of the folder now above it and to its direct holders,
 * and each grant on it is given again on the new path. Its content isn't
 * sealed again: what was written stays under the old path's key, which its
 * holders keep.
 */
export async function moveShared(
  actor: Actor,
  opts: { from: string; to: string; k0: Uint8Array; resource: string; issuer: Principal; membership: Uint8Array | null },
): Promise<void> {
  if (!isWorkspacePath(opts.from) || !isWorkspacePath(opts.to) || opts.from.endsWith('/') !== opts.to.endsWith('/')) {
    throw new Error('a folder moves to a folder, a file to a file');
  }
  const { records, state, ring } = await stateOf(actor);
  const moved = (p: string) => p === opts.from || (opts.from.endsWith('/') && p.startsWith(opts.from));
  const renamed = (p: string) => opts.to + p.slice(opts.from.length);
  const movedScopes = ring.scopes().filter((s): s is Extract<KeyScope, { kind: 'path' }> => s.kind === 'path' && moved(s.path));
  // Shallowest first, so a folder's new key is in the ring before what is beneath it is sealed under it.
  movedScopes.sort((a, b) => a.path.length - b.path.length);
  const fresh = new Map<string, { ref: KeyRef; key: Uint8Array }>();
  const except = new Set(movedScopes.map(scopeName));
  for (const scope of movedScopes) {
    const current = ring.current(scope)!;
    const path = renamed(scope.path);
    // The same key, at the next epoch of its new path's scope (a path that had keys before keeps counting up).
    const ref: KeyRef = { scope: pathScope(path), epoch: epochOf(records, pathScope(path)) + 1, id: current.ref.id };
    let parent: { ref: KeyRef; key: Uint8Array } | null = null;
    for (const [p, k] of fresh) if (p !== path && p.endsWith('/') && pathUnder(path, p) && (parent === null || p.length > (parent.ref.scope as { path: string }).path.length)) parent = k;
    parent ??= parentKey(ring, path, except);
    if (parent === null) throw new Error('this device holds no key above the new place');
    const holders = new Set(directHolders(state, scope.path));
    await appendKey(actor.base, actor.signer, actor.rootDid, ref, [boxUnder(current.key, parent.ref, parent.key), ...[...holders].map((d) => boxTo(current.key, d))], true);
    fresh.set(path, { ref, key: current.key });
  }
  for (const g of state.grants) {
    if (!moved(g.path) || !state.members.has(g.to) || state.removed.has(g.to)) continue;
    const path = renamed(g.path);
    const envelope = await pathGrantEnvelope({ ...opts, rootDid: actor.rootDid, to: g.to, path, role: g.role });
    await recordGrant(actor.base, actor.signer, actor.rootDid, { path, did: g.to, role: g.role }, envelope);
  }
  // And each group's grant on it (groups.ts).
  for (const g of state.groups.values()) {
    if (g.deleted) continue;
    for (const [path, role] of g.paths) if (moved(path)) await recordGroupGrant(actor.base, actor.signer, actor.rootDid, { path: renamed(path), id: g.id, role });
  }
  await actor.base.update();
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
