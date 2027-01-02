// Access that ends, or is made less, on a folder that was renamed: it stays so, whichever device finishes the move, and
// whatever it had heard by then.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import b4a from 'b4a';
import { didFromSeed, keyPairFromSeed, type Did, type MultiLog } from '@workspace.sh/p2p-runtime';
import { principalFromSeed } from '@workspace.sh/ucan-boundary';

import { holdersOf, keyForWrite, moveShared, sharedPaths, shareWithMember, unshareWithMember, type Actor } from '../src/access.ts';
import { admitMember, appendKey, baseDataLog, keyRecords, membership, pathRank, removeMember, systemRecords, unwrapData, workspaceApply, type Role } from '../src/base.ts';
import { changeGroup, groupPathKeysToGive, groupScope, shareWithGroup, unshareWithGroup } from '../src/groups.ts';
import { boxTo, keyId, openBlock, openKeyring, ROOT_SCOPE, sealBlock } from '../src/keys.ts';
import { fakeBases } from './fake-base.ts';
import { asRoot, member, ROOT, ROOT_DID } from './signers.ts';

const K0 = new Uint8Array(32).fill(9);
const RESOURCE = 'workspace://v1/test';
const [BOB, DAVE, MAX] = [2, 5, 7].map((n) => new Uint8Array(32).fill(n)) as [Uint8Array, Uint8Array, Uint8Array];
const [bob, dave, max] = [BOB, DAVE, MAX].map((s) => didFromSeed(s)) as [Did, Did, Did];
let n = 200;
const random = (len: number) => (n++, new Uint8Array(len).map((_, i) => (n * 31 + i * 7) % 256));
const self = (seed: Uint8Array) => ({ did: didFromSeed(seed), secretKey: keyPairFromSeed(seed).secretKey });
const RANKS: Record<number, string> = { [-1]: 'nothing', 0: 'viewer', 1: 'editor', 2: 'manager', 3: 'admin' };

/** The Owner; Max, a Manager of the whole workspace, on another device; Bob and Dave, who have only what they're given; a group with Dave in it. */
async function workspace() {
  let key = '';
  const base = await fakeBases(`taken${++n}`).createBase({ encryptionKey: K0, apply: workspaceApply(() => key, ROOT_DID) });
  key = base.key;
  const root: Actor = { base, signer: await asRoot(), rootDid: ROOT_DID, selves: [self(ROOT)], random };
  const sharer = { k0: K0, resource: RESOURCE, issuer: await principalFromSeed(ROOT), membership: null };
  const rootKey = random(32);
  const ref = { scope: ROOT_SCOPE, epoch: 0, id: keyId(rootKey) };
  await appendKey(base, root.signer, ROOT_DID, ref, [boxTo(rootKey, ROOT_DID)], true);
  await admitMember(base, root.signer, ROOT_DID, max, 'manager');
  await appendKey(base, root.signer, ROOT_DID, ref, [boxTo(rootKey, max)], false);
  for (const did of [bob, dave]) await admitMember(base, root.signer, ROOT_DID, did, 'viewer', undefined, { scoped: true });
  await changeGroup(base, root.signer, ROOT_DID, { op: 'create', id: 'team', name: 'Team' });
  await changeGroup(base, root.signer, ROOT_DID, { op: 'add', id: 'team', did: dave });
  const groupKey = random(32);
  await appendKey(base, root.signer, ROOT_DID, { scope: groupScope('team'), epoch: 0, id: keyId(groupKey) }, [ROOT_DID, dave].map((d) => boxTo(groupKey, d)), true);
  const signer = await member(MAX, 'manager');
  const other: Actor = { base, signer, rootDid: ROOT_DID, selves: [self(MAX)], random };
  const others = { k0: K0, resource: RESOURCE, issuer: signer.principal, membership: signer.membership };

  const records = () => systemRecords(base);
  const listed = async () => {
    const all = await records();
    return sharedPaths(membership(all), all, openKeyring(keyRecords(all), [self(MAX)]), max, ROOT_DID);
  };
  return {
    base,
    root,
    sharer,
    share: (path: string, did: Did, role: Exclude<Role, 'admin'>, by: Actor = root) => shareWithMember(by, { path, did, role, ...(by === root ? sharer : others) }),
    give: (path: string, role: Exclude<Role, 'admin'>) => shareWithGroup(root, { path, id: 'team', role }),
    move: (from: string, to: string) => moveShared(root, { from, to, ...sharer }),
    /** What the other device does, in its turn, until there's nothing left to do; and as the log changes, each group's keys. */
    async finish(): Promise<void> {
      for (let i = 0; i < 10; i++) {
        const owed = (await listed()).filter((p) => p.movedTo !== undefined);
        for (const { path, movedTo } of owed) await moveShared(other, { from: path, to: movedTo!, ...others });
        const all = await records();
        for (const { ref: held, box } of groupPathKeysToGive(membership(all), all, openKeyring(keyRecords(all), [self(ROOT)]))) await appendKey(base, root.signer, ROOT_DID, held, [box], false);
        if (owed.length === 0) return;
      }
      assert.fail(`it never ends: ${JSON.stringify(await listed())}`);
    },
    /** What somebody may do at `path` by the log, and whether the Share screen says they're there. */
    async at(path: string, did: Did): Promise<string> {
      const all = await records();
      const state = membership(all);
      const shown = holdersOf(state, `${path}a.md`, all).some((h) => h.did === did && h.via !== 'workspace');
      return `${RANKS[pathRank(state, ROOT_DID, did, `${path}a.md`)]}${shown ? '' : ', not shown'}`;
    },
    /** Whether `seed`'s device opens something the Owner writes at `path` now. */
    async reads(path: string, seed: Uint8Array): Promise<boolean> {
      const held = (await keyForWrite(root, [`${path}a.md`]))!;
      await baseDataLog(base).append(sealBlock(b4a.from('{}'), held.ref, held.key, [`${path}a.md`]));
      await base.update();
      const all = await records();
      return openBlock(unwrapData(await base.get(base.length - 1)).bytes, openKeyring(keyRecords(all), [self(seed)])) !== null;
    },
  };
}

for (const places of [['A/', 'B/'], ['A/', 'B/', 'C/']]) {
  const to = places.at(-1)!;
  const how = `renamed ${places.length === 2 ? 'once' : 'twice'}`;
  const renamed = async (w: Awaited<ReturnType<typeof workspace>>) => {
    for (let i = 1; i < places.length; i++) await w.move(places[i - 1]!, places[i]!);
  };

  test(`${how}, and taken back from a group: it stays taken back`, async () => {
    const w = await workspace();
    await w.give('A/', 'editor');
    await renamed(w);
    await w.finish();
    assert.deepEqual([await w.at(to, dave), await w.reads(to, DAVE)], ['editor', true]);
    await unshareWithGroup(w.root, { path: to, id: 'team' });
    await w.finish();
    assert.deepEqual([await w.at(to, dave), await w.reads(to, DAVE)], ['nothing, not shown', false]);
    for (const path of places) assert.match(await w.at(path, dave), /^nothing/);
  });

  test(`${how}, and taken back from a person: it stays taken back`, async () => {
    const w = await workspace();
    await w.share('A/', bob, 'editor');
    await renamed(w);
    await unshareWithMember(w.root, { path: to, did: bob });
    await w.finish();
    assert.deepEqual([await w.at(to, bob), await w.reads(to, BOB)], ['nothing, not shown', false]);
  });

  test(`${how}, and given at a lower role, to a person and to a group: it isn’t raised again`, async () => {
    const w = await workspace();
    await w.share('A/', bob, 'editor');
    await w.give('A/', 'editor');
    await renamed(w);
    await w.share(to, bob, 'viewer');
    await w.give(to, 'viewer');
    await w.finish();
    assert.deepEqual([await w.at(to, bob), await w.at(to, dave)], ['viewer', 'viewer']);
    // Nor by the old name.
    for (const path of places) assert.match(`${await w.at(path, bob)} ${await w.at(path, dave)}`, /^viewer.* viewer/);
    // And raised, it’s raised.
    await w.share(to, bob, 'editor');
    await w.finish();
    assert.equal(await w.at(to, bob), 'editor');
  });

  test(`${how}, somebody leaves the group, the group is deleted, or they’re removed from the workspace: none has it again`, async () => {
    const left = await workspace();
    await left.give('A/', 'editor');
    await renamed(left);
    await changeGroup(left.base, left.root.signer, ROOT_DID, { op: 'remove', id: 'team', did: dave });
    await left.finish();
    assert.deepEqual([await left.at(to, dave), await left.reads(to, DAVE)], ['nothing, not shown', false]);

    const deleted = await workspace();
    await deleted.give('A/', 'editor');
    await renamed(deleted);
    await changeGroup(deleted.base, deleted.root.signer, ROOT_DID, { op: 'delete', id: 'team' });
    await deleted.finish();
    assert.deepEqual([await deleted.at(to, dave), await deleted.reads(to, DAVE)], ['nothing, not shown', false]);

    const removed = await workspace();
    await removed.share('A/', bob, 'editor');
    await removed.move('A/', 'B/');
    await removeMember(removed.base, removed.root.signer, ROOT_DID, bob);
    if (places.length > 2) await removed.move('B/', 'C/');
    await removed.finish();
    assert.deepEqual([await removed.at(to, bob), await removed.reads(to, BOB)], ['nothing, not shown', false]);
    // Back in the workspace, for something else: a move finished now doesn’t give them this.
    await admitMember(removed.base, removed.root.signer, ROOT_DID, bob, 'viewer', undefined, { scoped: true });
    await removed.move(to, 'D/');
    await removed.finish();
    assert.deepEqual([await removed.at('D/', bob), await removed.reads('D/', BOB)], ['nothing, not shown', false]);
  });
}

test('taken back, or made lower, by a device that hadn’t heard of the rename, or not of all of it: it holds', async () => {
  for (const order of ['before', 'after'] as const) {
    for (const change of ['taken back', 'lower'] as const) {
      const w = await workspace();
      await w.share('A/', bob, 'editor');
      await w.give('A/', 'editor');
      const { recordGrant, recordUngrant } = await import('../src/base.ts');
      const { recordGroupGrant, recordGroupUngrant } = await import('../src/groups.ts');
      const { pathGrantEnvelope } = await import('../src/access.ts');
      // By the only name that device knows, in either order in the log: each records what it would have alone.
      const records: Array<() => Promise<void>> = [];
      if (change === 'taken back') {
        records.push(() => recordUngrant(w.base, w.root.signer, ROOT_DID, { path: 'A/', did: bob }), () => recordGroupUngrant(w.base, w.root.signer, ROOT_DID, { path: 'A/', id: 'team' }));
      } else {
        records.push(
          () => recordUngrant(w.base, w.root.signer, ROOT_DID, { path: 'A/', did: bob }),
          async () => recordGrant(w.base, w.root.signer, ROOT_DID, { path: 'A/', did: bob, role: 'viewer' }, await pathGrantEnvelope({ ...w.sharer, rootDid: ROOT_DID, to: bob, path: 'A/', role: 'viewer' })),
          () => recordGroupGrant(w.base, w.root.signer, ROOT_DID, { path: 'A/', id: 'team', role: 'viewer' }),
        );
      }
      if (order === 'after') await w.move('A/', 'B/');
      for (const record of records) await record();
      if (order === 'before') {
        // The move, made by one that had heard of none of that.
        await w.move('A/', 'B/');
        await recordGrant(w.base, w.root.signer, ROOT_DID, { path: 'B/', did: bob, role: 'editor' }, await pathGrantEnvelope({ ...w.sharer, rootDid: ROOT_DID, to: bob, path: 'B/', role: 'editor' }));
        await recordGroupGrant(w.base, w.root.signer, ROOT_DID, { path: 'B/', id: 'team', role: 'editor' });
      }
      await w.finish();
      const want = change === 'lower' ? 'viewer' : 'nothing, not shown';
      assert.deepEqual([await w.at('B/', bob), await w.at('B/', dave)], [want, want], `${change}, ${order} it in the log`);
    }
  }
});

test('given again on purpose, by the new name: it stays given', async () => {
  const w = await workspace();
  await w.share('A/', bob, 'editor');
  await w.give('A/', 'editor');
  await unshareWithMember(w.root, { path: 'A/', did: bob });
  await unshareWithGroup(w.root, { path: 'A/', id: 'team' });
  await w.share('A/', dave, 'viewer');
  await w.move('A/', 'B/');
  await w.share('B/', bob, 'editor');
  await w.give('B/', 'editor');
  await w.finish();
  assert.deepEqual([await w.at('B/', bob), await w.at('B/', dave), await w.reads('B/', BOB)], ['editor', 'editor', true]);
});

test('a new folder by the old name, shared with two people one after the other: neither is given a key of the one that moved', async () => {
  const w = await workspace();
  await w.share('A/', bob, 'editor');
  await w.move('A/', 'B/');
  await w.share('A/', dave, 'viewer');
  await w.share('A/', max, 'viewer');
  const all = await systemRecords(w.base);
  const ring = openKeyring(keyRecords(all), [self(DAVE)]);
  assert.deepEqual(ring.scopes().flatMap((s) => (s.kind === 'path' ? ring.all(s).map((k) => `${s.path}@${k.ref.epoch}`) : [])), ['A/@1']);
  // Whoever had the old one has the new folder no more for that, though their grant is still in the log.
  assert.deepEqual([await w.at('A/', bob), await w.reads('A/', BOB), await w.at('B/', bob)], ['editor, not shown', false, 'editor']);
  // Nor after its key is renewed.
  await unshareWithMember(w.root, { path: 'A/', did: dave });
  assert.deepEqual([await w.reads('A/', BOB), await w.reads('A/', DAVE)], [false, false]);
  await w.finish();
  assert.equal(await w.at('B/', bob), 'editor');
});
