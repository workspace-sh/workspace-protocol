// The key only a path's editors hold (docs/permissions/roles-and-sharing.md
// § Content keys): for what is on a path but not for its viewers, such as an
// answer waiting to be looked at, or a row someone deleted.
//
// It is a content key like the others (keys.ts), scope `{kind: 'editors',
// path}`, for exactly that path. It is boxed to each device that edits there
// and to the root, and never under another key: whoever holds a folder's key
// may only read, so sealing it under that would give it to them.
//
// The next write under it after an editor left, or became a viewer, mints a new
// one first, for the editors there are now. That needs no history to decide:
// it is so whenever the newest key is boxed to a device that no longer edits
// there. The key an editor was given opens what was written before, as with
// every key; nothing written after.

import type { Did } from '@workspace.sh/p2p-runtime';

import type { Actor } from './access.ts';
import { appendKey, keyRecords, membership, pathRank, RANK, systemRecords, type Membership, type SystemRecord } from './base.ts';
import { boxTo, isWorkspacePath, keyId, openKeyring, scopeName, type KeyBox, type KeyRecord, type KeyRef, type KeyScope, type Keyring } from './keys.ts';

export const editorsScope = (path: string): KeyScope => ({ kind: 'editors', path });

/** The devices that edit `path` now, and the root. */
function editorDevices(state: Membership, rootDid: Did, path: string): Did[] {
  return [rootDid, ...[...state.members].filter((did) => did !== rootDid && pathRank(state, rootDid, did, path) >= RANK.editor)];
}

/** Boxes for `key`, for everyone who edits `path` now, and for this device where it acts as the root. */
export function editorBoxes(actor: Pick<Actor, 'rootDid' | 'signer' | 'selves'>, state: Membership, path: string, key: Uint8Array): KeyBox[] {
  const to = new Set(editorDevices(state, actor.rootDid, path));
  if (actor.signer.principal.did() === actor.rootDid) for (const self of actor.selves) to.add(self.did);
  return [...to].map((did) => boxTo(key, did));
}

/** The records of a scope's keys at its newest epoch. */
function newestOf(records: readonly SystemRecord[], scope: KeyScope): KeyRecord[] {
  const name = scopeName(scope);
  const all = keyRecords(records).filter((r) => scopeName(r.scope) === name);
  const epoch = Math.max(-1, ...all.map((r) => r.epoch));
  return all.filter((r) => r.epoch === epoch);
}

/** The newest epoch of the editors' key of `path`, or -1 where there is none. */
export const editorsEpoch = (records: readonly SystemRecord[], path: string): number => newestOf(records, editorsScope(path))[0]?.epoch ?? -1;

/** Whether someone given the newest editors' key of `path` no longer edits there. */
export function editorLeft(records: readonly SystemRecord[], state: Membership, rootDid: Did, path: string): boolean {
  return newestOf(records, editorsScope(path)).some((r) =>
    r.sealedBy.some((b) => {
      if (!('to' in b) || b.to === rootDid) return false;
      // The Owner's own device is no member, so no rank is read for it; a device taken away is no member either.
      if (!state.members.has(b.to)) return state.removals.has(b.to);
      return pathRank(state, rootDid, b.to, path) < RANK.editor;
    }),
  );
}

/** The key to seal under for the editors of `path`: the newest, or a new one where there is none, or an editor has left. */
export async function editorsKey(actor: Actor, path: string): Promise<{ ref: KeyRef; key: Uint8Array }> {
  if (!isWorkspacePath(path)) throw new Error('that isn’t a path in a workspace');
  const scope = editorsScope(path);
  // Read again after minting: the log may not have taken the key, or someone may have left meanwhile.
  for (let attempt = 0; attempt < 3; attempt++) {
    await actor.base.update();
    const records = await systemRecords(actor.base);
    const state = membership(records);
    const newest = newestOf(records, scope);
    const left = editorLeft(records, state, actor.rootDid, path);
    const held = openKeyring(keyRecords(records), actor.selves).current(scope);
    const epoch = newest[0]?.epoch ?? -1;
    if (held !== null && held.ref.epoch === epoch && !left) return held;
    const self = actor.signer.principal.did();
    if (self !== actor.rootDid && pathRank(state, actor.rootDid, self, path) < RANK.editor) throw new Error('only someone who edits that path seals for its editors');
    const key = actor.random(32);
    // Another at the same epoch where this device only lacks the one there is: writers use the lowest id.
    const ref: KeyRef = { scope, epoch: left || epoch < 0 ? epoch + 1 : epoch, id: keyId(key) };
    await appendKey(actor.base, actor.signer, actor.rootDid, ref, editorBoxes(actor, state, path, key), true);
  }
  throw new Error('the workspace didn’t take the new key for that path’s editors: try again');
}

/** The boxes this device can add so that everyone who edits a path holds each of its editors' keys: someone made an editor since opens what was waiting. */
export function editorKeysToGive(state: Membership, records: readonly SystemRecord[], ring: Keyring, rootDid: Did): Array<{ ref: KeyRef; to: Did; box: () => KeyBox }> {
  const out: Array<{ ref: KeyRef; to: Did; box: () => KeyBox }> = [];
  for (const scope of ring.scopes()) {
    if (scope.kind !== 'editors') continue;
    const devices = editorDevices(state, rootDid, scope.path);
    for (const { ref, key } of ring.all(scope)) {
      const boxed = new Set<Did>();
      for (const r of keyRecords(records)) if (r.id === ref.id && scopeName(r.scope) === scopeName(scope)) for (const b of r.sealedBy) if ('to' in b) boxed.add(b.to);
      for (const to of devices) if (!boxed.has(to)) out.push({ ref, to, box: () => boxTo(key, to) });
    }
  }
  return out;
}
