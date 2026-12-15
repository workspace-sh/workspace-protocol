// Groups' review fixes (#192): which group key a path's key may be sealed under, who may give a group a
// path, and which group keys the log takes and keeps blocks under. Read from the log as `membership` folds it.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { didFromSeed, type Did } from '@workspace.sh/p2p-runtime';

import { membership, RANK, type SystemRecord } from '../src/base.ts';
import { groupBlockAllowed, groupGrantRecord, groupHoldsUnder, groupKeyAllowed, groupUngrantRecord } from '../src/groups.ts';
import type { KeyRef } from '../src/keys.ts';

const ROOT = didFromSeed(new Uint8Array(32).fill(1));
const ann = didFromSeed(new Uint8Array(32).fill(61));
const ben = didFromSeed(new Uint8Array(32).fill(62));
const scope = { kind: 'group' as const, id: 'team' };
let c = 0;
const cid = () => `c${++c}`;

/** A group with Ann and Ben, its key at epoch 0, given Projects/ to edit, and the workspace role `role`. */
function log(role: 'admin' | 'viewer' | null = null): SystemRecord[] {
  const r: unknown[] = [
    { t: 'member', did: ann, role: 'editor', cid: cid() },
    { t: 'member', did: ben, role: 'editor', cid: cid() },
    { t: 'group', op: 'create', id: 'team', name: 'Team', by: ROOT, cid: cid() },
    { t: 'group', op: 'add', id: 'team', did: ann, by: ROOT, cid: cid() },
    { t: 'group', op: 'add', id: 'team', did: ben, by: ROOT, cid: cid() },
    { t: 'key', scope, epoch: 0, id: 'k0', by: ROOT, sealedBy: [], cid: cid() },
    { t: 'grant', group: 'team', path: 'Projects/', role: 'editor', by: ROOT, cid: cid() },
  ];
  if (role !== null) r.push({ t: 'group', op: 'role', id: 'team', role, by: ROOT, cid: cid() });
  return r as SystemRecord[];
}
const leave = (records: SystemRecord[]) => [...records, { t: 'group', op: 'remove', id: 'team', did: ben, by: ROOT, cid: cid() } as unknown as SystemRecord];
const known = (ids: string[]) => (ref: KeyRef) => ids.includes(ref.id);

test('a path’s key is sealed under a group’s current key only, never one minted before someone left (4)', () => {
  const k0: KeyRef = { scope, epoch: 0, id: 'k0' };
  assert.equal(groupHoldsUnder(membership(log()), k0, 'Projects/', known(['k0'])), true);
  assert.equal(groupHoldsUnder(membership(leave(log())), k0, 'Projects/', known(['k0'])), false, 'Ben left: k0 is his too');
  const later = [...leave(log()), { t: 'key', scope, epoch: 1, id: 'k1', by: ann, sealedBy: [], cid: cid() } as unknown as SystemRecord];
  assert.equal(groupHoldsUnder(membership(later), k0, 'Projects/', known(['k0', 'k1'])), false, 'an epoch behind');
  assert.equal(groupHoldsUnder(membership(later), { scope, epoch: 1, id: 'k1' }, 'Projects/', known(['k0', 'k1'])), true);
});

test('giving a group a path, or taking it back, needs reach over every role the group holds (7)', () => {
  const s = membership(log('admin'));
  const give = { issuer: ann, cid: cid(), args: { group: 'team', path: 'Notes/', role: 'viewer' } };
  assert.equal(groupGrantRecord(give, s, RANK.manager), null, 'a Manager doesn’t reach a group of Admins');
  assert.notEqual(groupGrantRecord(give, s, RANK.admin), null);
  const back = { issuer: ann, cid: cid(), args: { group: 'team', path: 'Projects/', ungrant: true } };
  assert.equal(groupUngrantRecord(back, s, RANK.manager), null);
  assert.notEqual(groupUngrantRecord(back, s, RANK.admin), null);
  assert.notEqual(groupUngrantRecord(back, membership(log('viewer')), RANK.manager), null);
});

test('a group’s next epoch only when one is needed, and blocks kept only under a key the log has (8)', () => {
  const s = membership(log());
  const writes = () => true;
  const next: KeyRef = { scope, epoch: 1, id: 'k1' };
  assert.equal(groupKeyAllowed(s, ROOT, next, ann, [], true, false, writes), false, 'nobody left: no epoch 1');
  assert.equal(groupKeyAllowed(s, ROOT, { scope, epoch: 0, id: 'k0b' }, ann, [], true, false, writes), true, 'another key at epoch 0');
  assert.equal(groupKeyAllowed(membership(leave(log())), ROOT, next, ann, [], true, false, writes), true, 'Ben left: epoch 1');
  assert.equal(groupBlockAllowed(s, { scope, epoch: 0, id: 'k0' }, ann, known(['k0'])), true);
  assert.equal(groupBlockAllowed(s, { scope, epoch: 0, id: 'nope' }, ann, known(['k0'])), false, 'a key the log doesn’t have');
});

// Ann and Ben as plain DIDs, for the type of `membership`'s members.
void (ann satisfies Did);
