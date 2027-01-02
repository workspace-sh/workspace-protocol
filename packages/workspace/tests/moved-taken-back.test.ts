// Access that ends, or is made less, on a folder that was renamed: it stays so, whichever device finishes the move, and
// whatever it had heard by then.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import b4a from 'b4a';
import { didFromSeed, keyPairFromSeed, type Did, type MultiLog } from '@workspace.sh/p2p-runtime';
import { principalFromSeed } from '@workspace.sh/ucan-boundary';

import { holdersOf, keyForWrite, moveShared, pathsBefore, sharedPaths, shareWithMember, unshareWithMember, whereNow, type Actor } from '../src/access.ts';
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
    devices: () => [
      { did: ROOT_DID, actor: root, sharer },
      { did: max, actor: other, sharer: others },
    ],
    /** One device's turn at a move of `from` to `to`, done already or not, and at what's listed. */
    async settle(from: string, to: string, who: 'the Owner' | 'the other'): Promise<void> {
      const [as, its] = who === 'the Owner' ? [root, sharer] : [other, others];
      await moveShared(as, { from, to, ...its });
      for (const { path, movedTo } of await listed()) if (movedTo !== undefined) await moveShared(as, { from: path, to: movedTo, ...its });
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
    for (const path of places.slice(0, -1)) assert.match(`${await w.at(path, bob)} ${await w.at(path, dave)}`, /^nothing.* nothing/);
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

test('carried along by a Manager, and not the Owner: whoever had it has it, and opens what’s written there; cut short, it’s listed', async () => {
  const w = await workspace();
  await w.share('A/', bob, 'editor');
  await w.give('A/', 'viewer');
  const { actor, sharer } = w.devices()[1]!;
  await moveShared(actor, { from: 'A/', to: 'B/', ...sharer });
  await w.finish();
  assert.deepEqual([await w.at('B/', bob), await w.at('B/', dave), await w.reads('B/', BOB), await w.reads('B/', DAVE)], ['editor', 'viewer', true, true]);
  // Ended after each record it makes, and finished by the other device.
  for (let after = 1; after <= 3; after++) {
    const from = after === 1 ? 'B/' : `C${after - 1}/`;
    let left = after;
    const ending = new Proxy(w.base, {
      get: (of, prop) => {
        const value = Reflect.get(of, prop, of) as unknown;
        if (prop === 'append') return async (...args: Parameters<MultiLog['append']>) => (left-- > 0 ? of.append(...args) : Promise.reject(new Error('ended')));
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(of) : value;
      },
    });
    await moveShared({ ...actor, base: ending }, { from, to: `C${after}/`, ...sharer }).catch(() => {});
    await w.finish();
    assert.deepEqual([await w.at(`C${after}/`, bob), await w.at(`C${after}/`, dave), await w.reads(`C${after}/`, BOB), await w.reads(`C${after}/`, DAVE)], ['editor', 'viewer', true, true], `ended after ${after}`);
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

for (const change of ['taken back', 'lower'] as const) {
  for (const order of [['A/', 'B/'], ['B/', 'A/']]) {
    test(`renamed twice, and ${change} by the first name by a device that had heard of neither: it’s settled once, whoever begins (${order.join(' then ')})`, async () => {
      const { recordGrant, recordUngrant } = await import('../src/base.ts');
      const { recordGroupGrant, recordGroupUngrant } = await import('../src/groups.ts');
      const { pathGrantEnvelope } = await import('../src/access.ts');
      const w = await workspace();
      await w.share('A/', bob, 'editor');
      await w.give('A/', 'editor');
      await w.move('A/', 'B/');
      await recordUngrant(w.base, w.root.signer, ROOT_DID, { path: 'A/', did: bob });
      if (change === 'taken back') await recordGroupUngrant(w.base, w.root.signer, ROOT_DID, { path: 'A/', id: 'team' });
      else {
        await recordGrant(w.base, w.root.signer, ROOT_DID, { path: 'A/', did: bob, role: 'viewer' }, await pathGrantEnvelope({ ...w.sharer, rootDid: ROOT_DID, to: bob, path: 'A/', role: 'viewer' }));
        await recordGroupGrant(w.base, w.root.signer, ROOT_DID, { path: 'A/', id: 'team', role: 'viewer' });
      }
      await w.move('B/', 'C/');
      const before = (await systemRecords(w.base)).length;
      for (let i = 0; i < 6; i++) await w.settle(order[i % 2]!, 'C/', i % 2 === 0 ? 'the Owner' : 'the other');
      await w.finish();
      const want = change === 'lower' ? 'viewer' : 'nothing, not shown';
      assert.deepEqual([await w.at('C/', bob), await w.at('C/', dave)], [want, want]);
      const wrote = (await systemRecords(w.base)).length - before;
      assert.ok(wrote <= 8, `${wrote} records`);
    });
  }
}

/** The same numbers for the same seed (mulberry32). */
function numbers(seed: number): (below: number) => number {
  return (below) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

/** `base` as a device has it that has heard only some of what's in it: what it had, and what it writes. */
function heardBy(base: MultiLog) {
  let seen: number[] = [];
  const all = () => (seen = Array.from({ length: base.systemLength }, (_, i) => i));
  all();
  const view = new Proxy(base, {
    get: (of, prop) => {
      if (prop === 'systemLength') return seen.length;
      if (prop === 'getSystem') return (i: number) => of.getSystem(seen[i]!);
      if (prop === 'append')
        return async (...args: Parameters<MultiLog['append']>) => {
          const before = of.systemLength;
          await of.append(...args);
          await of.update();
          for (let i = before; i < of.systemLength; i++) seen.push(i);
        };
      const value = Reflect.get(of, prop, of) as unknown;
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(of) : value;
    },
  });
  return { view, hear: all };
}

/** How many histories: `HISTORIES=2000` for more, `FROM=` for the one a failure names. */
const HISTORIES = Number(process.env.HISTORIES ?? 15);
const FROM = Number(process.env.FROM ?? 1);

test('whatever two devices decide and move, each having heard only some of it: it ends, both agree, and what was decided last is so', async (t) => {
  let most = 0;
  for (let seed = FROM; seed < FROM + HISTORIES; seed++) {
    const pick = numbers(seed);
    const w = await workspace();
    const devices = w.devices().map((d) => {
      const { view, hear } = heardBy(w.base);
      return { ...d, actor: { ...d.actor, base: view }, hear };
    });
    type Device = (typeof devices)[number];
    const did = { bob, dave };
    /**
     * Each folder by its keys, and what was last decided of each holder. "…, or less" for a role given by a device that
     * hadn't heard everything: it may not count, and they can be given it again. What's taken back always holds. `?`
     * where such a device decided it of another folder than it thought.
     */
    const folders: Array<{ keys: Set<string>; decided: Map<string, string | null> }> = [];
    const keyAt = async (d: Device, path: string) => keyRecords(await systemRecords(d.actor.base)).filter((r) => r.scope.kind === 'path' && r.scope.path === path).sort((a, b) => a.epoch - b.epoch).at(-1)?.id;
    const folderAt = async (d: Device, path: string) => {
      const id = await keyAt(d, path);
      let folder = folders.find((f) => id !== undefined && f.keys.has(id));
      if (folder === undefined && id !== undefined) folders.push((folder = { keys: new Set([id]), decided: new Map() }));
      return folder;
    };
    /** Each path something is shared at now, as `d` has heard. */
    const places = async (d: Device) => {
      const records = await systemRecords(d.actor.base);
      return [...new Set(keyRecords(records).flatMap((r) => (r.scope.kind === 'path' ? [r.scope.path] : [])))].filter((p) => whereNow(records, p) === p);
    };
    const give = async (d: Device, path: string, who: 'bob' | 'team', role: 'viewer' | 'editor') => {
      if (who === 'team') await shareWithGroup(d.actor, { path, id: 'team', role });
      else await shareWithMember(d.actor, { path, did: did[who], role, ...d.sharer });
    };
    let n = 0;
    await give(devices[0]!, 'A/', 'bob', 'editor');
    (await folderAt(devices[0]!, 'A/'))!.decided.set('bob', 'editor');
    for (const d of devices) d.hear();
    const names = ['A/', 'B/', 'C/', 'D/'];
    for (let step = 0; step < 10; step++) {
      const d = devices[pick(2)]!;
      if (pick(2) === 0) d.hear();
      const here = await places(d);
      const path = here[pick(here.length)]!;
      const who = (['bob', 'team'] as const)[pick(2)]!;
      const real = { ...d, actor: { ...d.actor, base: w.base } };
      /** Ended by a folder's old name too, which is another's by now, as this device hasn't heard: theirs of that may end as well. */
      const endsOthers = async () => {
        const meant = await folderAt(d, path);
        for (const p of pathsBefore(await systemRecords(d.actor.base), path)) {
          const other = await folderAt(real, p);
          if (other !== meant && other!.decided.has(who)) other!.decided.set(who, '?');
        }
      };
      switch (pick(6)) {
        case 0:
        case 1: {
          const role = (['viewer', 'editor'] as const)[pick(2)]!;
          const meant = await folderAt(d, path);
          if (role === 'viewer') await endsOthers();
          // By this name there's another folder already, which it hasn't heard of.
          const isOther = (await folderAt(real, path)) !== meant;
          // The log refuses a group what it has already, which this device may not have heard.
          const hasHeard = d.actor.base.systemLength === w.base.systemLength;
          const isTaken = await give(d, path, who, role).then(() => true, () => false);
          assert.ok(isTaken || !hasHeard, `history ${seed}: a share refused, with nothing unheard`);
          meant!.decided.set(who, isOther || !isTaken ? '?' : hasHeard ? role : `${role}, or less`);
          if (isOther) (await folderAt(real, path))!.decided.set(who, '?');
          break;
        }
        case 2: {
          const meant = await folderAt(d, path);
          const other = await folderAt(real, path);
          // Nothing to take back, as far as it has heard.
          const heard = await systemRecords(d.actor.base);
          if (!holdersOf(membership(heard), `${path}a.md`, heard).some((h) => h.via !== 'workspace' && (who === 'team' ? h.group === 'team' : h.did === bob))) break;
          await endsOthers();
          if (other !== meant && other!.decided.has(who)) for (const f of [meant!, other!]) f.decided.set(who, '?');
          else meant!.decided.set(who, null);
          if (who === 'team') await unshareWithGroup(d.actor, { path, id: 'team' }).catch(() => meant!.decided.set(who, '?'));
          else await unshareWithMember(d.actor, { path, did: did[who] }).catch(() => meant!.decided.set(who, '?'));
          break;
        }
        case 3:
        case 4: {
          const free = names.filter((x) => !here.includes(x));
          const to = free[pick(free.length)];
          if (to === undefined) break;
          const meant = await folderAt(d, path);
          // Where it's going, there may be another by now.
          if (await places(real).then(async (all) => all.includes(to) && (await folderAt(real, to)) !== meant)) break;
          const hasHeard = d.actor.base.systemLength === w.base.systemLength;
          await moveShared(d.actor, { from: path, to, ...d.sharer });
          // It goes by what it had heard: a role given since may be undone, never one taken back be given.
          if (!hasHeard) for (const [x, role] of meant!.decided) if (role !== null && role !== '?' && !role.endsWith('less')) meant!.decided.set(x, `${role}, or less`);
          const key = await keyAt(d, to);
          if (key !== undefined) meant!.keys.add(key);
          break;
        }
        default: {
          // A new folder by a name one had, which everyone has heard moved.
          d.hear();
          const all = await places(d);
          const old = names.find((x) => !all.includes(x) && n < 1);
          if (old === undefined || (await keyAt(d, old)) === undefined) break;
          n++;
          await give(d, old, who, 'viewer');
          (await folderAt(d, old))!.decided.set(who, 'viewer');
        }
      }
    }
    const begun = w.base.systemLength;
    for (let turns = 0; ; turns++) {
      const d = devices[pick(2)]!;
      d.hear();
      const all = await systemRecords(w.base);
      const lists = devices.map((x) => sharedPaths(membership(all), all, openKeyring(keyRecords(all), x.actor.selves), x.did, ROOT_DID).map(({ path, movedTo }) => `${path} ${movedTo ?? ''}`).sort());
      assert.deepEqual(lists[0], lists[1], `history ${seed}: the two don’t agree`);
      const owed = lists[0]!.filter((x) => !x.endsWith(' ')).map((x) => x.split(' ')[0]!);
      if (owed.length === 0) break;
      assert.ok(turns < 6, `history ${seed}: it doesn’t end`);
      const one = owed[pick(owed.length)]!;
      await moveShared(d.actor, { from: one, to: one, ...d.sharer });
    }
    most = Math.max(most, w.base.systemLength - begun);
    for (const d of devices) d.hear();
    for (const path of await places(devices[0]!)) {
      const folder = (await folderAt(devices[0]!, path))!;
      for (const [who, role] of folder.decided) {
        if (role === '?') continue;
        const now = await w.at(path, who === 'team' ? dave : bob);
        const has = now.startsWith('nothing') || now.endsWith('not shown') ? null : now;
        if (role?.endsWith(', or less')) assert.ok(has === null || has === 'viewer' || role.startsWith(has), `history ${seed}: ${who} at ${path} (${now}), given ${role}`);
        else assert.equal(has, role, `history ${seed}: ${who} at ${path} (${now})`);
      }
    }
  }
  t.diagnostic(`at most ${most} records to settle`);
});
