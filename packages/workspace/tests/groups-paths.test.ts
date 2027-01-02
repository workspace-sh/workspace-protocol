// A folder given to a group (src/groups.ts, on #190's path grants): its
// members write there and nowhere else, read it through the group's key, and
// lose it when they leave the group.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import b4a from 'b4a';
import { didFromSeed, keyPairFromSeed, type Did, type MultiLog } from '@workspace.sh/p2p-runtime';
import { principalFromSeed } from '@workspace.sh/ucan-boundary';

import { ROOT, ROOT_DID, asRoot, member } from './signers.ts';

import { admitMember, appendKey, askToWrite, baseDataLog, keyRecords, membership, removeMember, systemRecords, unwrapData, workspaceApply } from '../src/base.ts';
import { holdersOf, keyForWrite, moveShared, shareWithMember, sharedPaths, type Actor } from '../src/access.ts';
import { changeGroup, groupPathKeysToGive, groupScope, shareWithGroup } from '../src/groups.ts';
import { boxTo, keyId, openBlock, openKeyring, ROOT_SCOPE, sealBlock } from '../src/keys.ts';
import { fakeBases } from './fake-base.ts';

const K0 = new Uint8Array(32).fill(9);
const RESOURCE = 'workspace://v1/test';
const seedOf = (n: number) => new Uint8Array(32).fill(n);
const BOB = seedOf(2);
const DAVE = seedOf(5);
const MAX = seedOf(7);
const ERIN = seedOf(6);
const erin = didFromSeed(ERIN);
const bob = didFromSeed(BOB);
const dave = didFromSeed(DAVE);
const max = didFromSeed(MAX);
let n = 100;
const random = (len: number) => {
  n++;
  return new Uint8Array(len).map((_, i) => (n * 31 + i * 7) % 256);
};
const self = (seed: Uint8Array) => ({ did: didFromSeed(seed), secretKey: keyPairFromSeed(seed).secretKey });
const text = (s: string) => b4a.from(JSON.stringify({ s }));

/**
 * The root's base with its root key; Bob, a Viewer of the whole workspace
 * (with the root key); Dave, admitted to Elsewhere/ alone as a Viewer; Max, a
 * Manager; Erin, given Elsewhere/ alone, in no group. A group "team" with Bob and Dave, its first key minted by the root,
 * given Collaborator on Projects/.
 */
async function workspace() {
  let key = '';
  const admin = await fakeBases(`gp-admin${++n}`).createBase({ encryptionKey: K0, apply: workspaceApply(() => key, ROOT_DID) });
  key = admin.key;
  const open = async (name: string) => {
    const b = await fakeBases(`gp-${name}${n}`).openBase(key, { encryptionKey: K0, apply: workspaceApply(() => key, ROOT_DID) });
    await b.update();
    return b;
  };
  const rootSigner = await asRoot();
  const root: Actor = { base: admin, signer: rootSigner, rootDid: ROOT_DID, selves: [self(ROOT)], random };
  const rootKey = random(32);
  const rootRef = { scope: ROOT_SCOPE, epoch: 0, id: keyId(rootKey) };
  await appendKey(admin, rootSigner, ROOT_DID, rootRef, [boxTo(rootKey, ROOT_DID)], true);
  await admitMember(admin, rootSigner, ROOT_DID, bob, 'viewer');
  await admitMember(admin, rootSigner, ROOT_DID, max, 'manager');
  await appendKey(admin, rootSigner, ROOT_DID, rootRef, [boxTo(rootKey, bob), boxTo(rootKey, max)], false);
  await admitMember(admin, rootSigner, ROOT_DID, dave, 'viewer', undefined, { scoped: true });
  await shareWithMember(root, { path: 'Elsewhere/', did: dave, role: 'viewer', k0: K0, resource: RESOURCE, issuer: await principalFromSeed(ROOT), membership: null });
  await admitMember(admin, rootSigner, ROOT_DID, erin, 'viewer', undefined, { scoped: true });
  await shareWithMember(root, { path: 'Elsewhere/', did: erin, role: 'viewer', k0: K0, resource: RESOURCE, issuer: await principalFromSeed(ROOT), membership: null });

  await changeGroup(admin, rootSigner, ROOT_DID, { op: 'create', id: 'team', name: 'Team' });
  await changeGroup(admin, rootSigner, ROOT_DID, { op: 'add', id: 'team', did: bob });
  await changeGroup(admin, rootSigner, ROOT_DID, { op: 'add', id: 'team', did: dave });
  const groupKey = random(32);
  await appendKey(admin, rootSigner, ROOT_DID, { scope: groupScope('team'), epoch: 0, id: keyId(groupKey) }, [ROOT_DID, bob, dave].map((d) => boxTo(groupKey, d)), true);
  await shareWithGroup(root, { path: 'Projects/', id: 'team', role: 'editor' });
  return { admin, open, root, rootSigner };
}

async function write(actor: Actor, s: string, paths: string[]): Promise<void> {
  const key = await keyForWrite(actor, paths);
  assert.ok(key, `a key to write ${paths.join(', ')}`);
  await baseDataLog(actor.base).append(sealBlock(text(s), key.ref, key.key, paths));
}

async function reads(base: MultiLog, seed: Uint8Array): Promise<Array<string | null>> {
  await base.update();
  const ring = openKeyring(keyRecords(await systemRecords(base)), [self(seed)]);
  const out: Array<string | null> = [];
  for (let i = 0; i < base.length; i++) {
    const opened = openBlock(unwrapData(await base.get(i)).bytes, ring);
    out.push(opened === null ? null : (JSON.parse(b4a.toString(opened)) as { s: string }).s);
  }
  return out;
}

const devices = (state: ReturnType<typeof membership>, did: Did) => state.writers.get(did)?.length ?? 0;

test('Projects/ given to a group: the path key is sealed under the group’s key, and every member holds it there', async () => {
  const { admin } = await workspace();
  const records = await systemRecords(admin);
  const projects = keyRecords(records).filter((r) => r.scope.kind === 'path' && r.scope.path === 'Projects/');
  assert.equal(projects.length, 1);
  assert.deepEqual(
    projects[0]!.sealedBy.map((b) => ('under' in b ? b.under.scope.kind : 'to')),
    ['root', 'group'],
    'under the root key, and under the group’s, never to each member',
  );
  const holders = holdersOf(membership(records), 'Projects/a.md').map((h) => [h.did, h.role, h.group ?? null]);
  assert.deepEqual(
    holders.filter(([d]) => d === bob || d === dave).sort(),
    [
      [bob, 'editor', 'team'],
      [dave, 'editor', 'team'],
    ].sort(),
  );
});

test('a group given Collaborator on Projects/ writes there and nowhere else, and loses it on leaving the group', async () => {
  const { admin, open, root, rootSigner } = await workspace();
  const device = await open('bob');
  // Bob is a Viewer: its own grant can't sign a join, so its device asks on its own invocation, which the log takes for the group.
  const viewer = await member(BOB, 'viewer');
  assert.equal(await askToWrite(device, viewer, ROOT_DID, undefined), true);
  await admin.update();
  assert.equal(devices(membership(await systemRecords(admin)), bob), 1);
  await device.update();
  const bobActor: Actor = { base: device, signer: viewer, rootDid: ROOT_DID, selves: [self(BOB)], random };

  await write(bobActor, 'in projects', ['Projects/a.md']);
  await write(bobActor, 'in notes', ['Notes/a.md']);
  await write(bobActor, 'the workspace', []);
  await admin.update();
  assert.deepEqual(await reads(admin, ROOT), ['in projects'], 'kept only where the group gives it edit');
  assert.deepEqual(await reads(admin, DAVE), ['in projects'], 'Dave, in the group, reads it through the group’s key');

  await changeGroup(admin, rootSigner, ROOT_DID, { op: 'remove', id: 'team', did: bob });
  await device.update();
  assert.equal(device.writable, false);
  assert.equal(devices(membership(await systemRecords(admin)), bob), 0);
  await askToWrite(device, viewer, ROOT_DID, undefined);
  await admin.update();
  assert.equal(devices(membership(await systemRecords(admin)), bob), 0, 'asking again is refused');

  // Still a Viewer of the whole workspace, Bob reads on through the root key; what he lost is writing there.
  await write(root, 'after bob', ['Projects/b.md']);
  assert.deepEqual(await reads(admin, BOB), ['in projects', 'after bob']);
  assert.deepEqual(await reads(admin, DAVE), ['in projects', 'after bob']);
});

test('a non-member of the group reads nothing in Projects/, and a member reads it from a key it holds only through the group', async () => {
  const { admin, root, rootSigner } = await workspace();
  await write(root, 'plan', ['Projects/plan.md']);
  await write(root, 'elsewhere', ['Elsewhere/a.md']);
  assert.deepEqual(await reads(admin, DAVE), ['plan', 'elsewhere']);
  assert.deepEqual(await reads(admin, ERIN), [null, 'elsewhere'], 'Erin, given Elsewhere/ alone and in no group, holds no key that opens Projects/');
  // Dave leaves the group: what he could read stays so; nothing new in Projects/.
  await changeGroup(admin, rootSigner, ROOT_DID, { op: 'remove', id: 'team', did: dave });
  await write(root, 'later', ['Projects/plan.md']);
  assert.deepEqual(await reads(admin, DAVE), ['plan', 'elsewhere', null]);
});

test('a group given a path takes no Admin there, and a Manager shares only what it holds', async () => {
  const { admin, rootSigner } = await workspace();
  const maxSigner = await member(MAX, 'manager');
  const maxActor: Actor = { base: admin, signer: maxSigner, rootDid: ROOT_DID, selves: [self(MAX)], random };
  await assert.rejects(shareWithGroup(maxActor, { path: 'Docs/', id: 'team', role: 'admin' }), /never a path/);
  await shareWithGroup(maxActor, { path: 'Docs/', id: 'team', role: 'manager' });
  const team = membership(await systemRecords(admin)).groups.get('team')!;
  assert.deepEqual([...team.paths], [
    ['Projects/', 'editor'],
    ['Docs/', 'manager'],
  ]);
  // Someone admitted to paths alone is never given the whole workspace through a group.
  await changeGroup(admin, rootSigner, ROOT_DID, { op: 'role', id: 'team', role: 'viewer' });
  assert.equal(membership(await systemRecords(admin)).groups.get('team')!.role, null);
});

test('someone admitted to Elsewhere/ alone as a Viewer writes in Projects/ through the group, and still not in Elsewhere/', async () => {
  const { admin, open } = await workspace();
  const device = await open('dave');
  // Dave signs as itself: its grant on Elsewhere/ joins nothing.
  const daveSigner = { principal: await principalFromSeed(DAVE), membership: null };
  assert.equal(await askToWrite(device, daveSigner, ROOT_DID, undefined), true);
  await admin.update();
  await device.update();
  const daveActor: Actor = { base: device, signer: daveSigner, rootDid: ROOT_DID, selves: [self(DAVE)], random };
  await write(daveActor, 'dave in projects', ['Projects/d.md']);
  await write(daveActor, 'dave elsewhere', ['Elsewhere/d.md']);
  await admin.update();
  assert.deepEqual(await reads(admin, ROOT), ['dave in projects']);
});

test('Projects/ taken back from a group: its members stop writing there, its key is renewed for who remains, and the group’s own key stays', async () => {
  const { admin, open, root } = await workspace();
  const device = await open('bob');
  assert.equal(await askToWrite(device, await member(BOB, 'viewer'), ROOT_DID, undefined), true);
  await admin.update();
  await write(root, 'before', ['Projects/a.md']);
  const groupKeys = () => systemRecords(admin).then((rs) => keyRecords(rs).filter((r) => r.scope.kind === 'group').map((r) => `${r.epoch}:${r.id}`));
  const keysBefore = await groupKeys();

  const { recordGroupUngrant } = await import('../src/groups.ts');
  await recordGroupUngrant(admin, await asRoot(), ROOT_DID, { path: 'Projects/', id: 'team' });
  const state = membership(await systemRecords(admin));
  assert.deepEqual([...state.groups.get('team')!.paths], []);
  assert.equal(devices(state, bob), 0, 'nothing left that it writes');

  await write(root, 'after', ['Projects/a.md']);
  assert.deepEqual(await reads(admin, DAVE), ['before', null], 'Dave, in the group but no longer given Projects/, reads nothing new');
  assert.deepEqual(await groupKeys(), keysBefore, 'the group’s own key is untouched');
  const projects = keyRecords(await systemRecords(admin)).filter((r) => r.scope.kind === 'path' && r.scope.path === 'Projects/');
  assert.deepEqual(projects.map((r) => r.epoch), [0, 1]);
  assert.equal(projects[1]!.sealedBy.some((b) => 'under' in b && b.under.scope.kind === 'group'), false);
});

test('only someone who reaches what a group holds on a path takes it back', async () => {
  const { admin } = await workspace();
  const { recordGroupUngrant } = await import('../src/groups.ts');
  // A Viewer of the whole workspace, still signing with a Collaborator's grant: the log counts its role, not the grant.
  await admitMember(admin, await asRoot(), ROOT_DID, didFromSeed(seedOf(8)), 'viewer');
  await recordGroupUngrant(admin, await member(seedOf(8), 'editor'), ROOT_DID, { path: 'Projects/', id: 'team' });
  assert.deepEqual([...membership(await systemRecords(admin)).groups.get('team')!.paths], [['Projects/', 'editor']], 'a Viewer reaches no Collaborator');
});

test('a group given a folder whose key was renewed reads what was written there before', async () => {
  const { admin, root, rootSigner } = await workspace();
  // Elsewhere/ is Erin's and Dave's. She is removed, and its next write renews its key.
  await write(root, 'before', ['Elsewhere/a.md']);
  await removeMember(admin, rootSigner, ROOT_DID, erin);
  await write(root, 'after', ['Elsewhere/a.md']);
  await shareWithGroup(root, { path: 'Elsewhere/', id: 'team', role: 'viewer' });
  const team = async () => {
    const records = await systemRecords(admin);
    const state = membership(records);
    const ring = openKeyring(keyRecords(records), [self(ROOT)]);
    const under = ring.current(groupScope('team'))!;
    return { toGive: groupPathKeysToGive(state, records, ring), given: keyRecords(records).filter((r) => r.scope.kind === 'path' && r.scope.path === 'Elsewhere/' && r.sealedBy.some((b) => 'under' in b && b.under.id === under.ref.id)).map((r) => r.epoch) };
  };
  assert.deepEqual(await team(), { toGive: [], given: [0, 1] }, 'both keys, under the group’s');
});

test('a folder above one whose key was renewed: whoever has it reads all of both', async () => {
  const { admin, root, rootSigner } = await workspace();
  await shareWithMember(root, { path: 'Top/Deep/', did: erin, role: 'viewer', k0: K0, resource: RESOURCE, issuer: await principalFromSeed(ROOT), membership: null });
  await write(root, 'before', ['Top/Deep/a.md']);
  await removeMember(admin, rootSigner, ROOT_DID, erin);
  await write(root, 'after', ['Top/Deep/a.md']);
  await shareWithMember(root, { path: 'Top/', did: dave, role: 'viewer', k0: K0, resource: RESOURCE, issuer: await principalFromSeed(ROOT), membership: null });
  assert.deepEqual(await reads(admin, DAVE), ['before', 'after']);
  await shareWithGroup(root, { path: 'Top/', id: 'team', role: 'viewer' });
});

test('the paths shared on their own, and whose turn it is to write there what they can’t open', async () => {
  const { admin } = await workspace();
  const records = await systemRecords(admin);
  const turns = (seed: Uint8Array) => sharedPaths(membership(records), records, openKeyring(keyRecords(records), [self(seed)]), didFromSeed(seed), ROOT_DID);
  assert.deepEqual(turns(ROOT), [{ path: 'Elsewhere/', turn: 0 }, { path: 'Projects/', turn: 0 }], 'the device that shared them, at once');
  assert.deepEqual(turns(MAX).map((p) => [p.path, p.turn > 0]), [['Elsewhere/', true], ['Projects/', true]], 'another that has it all, after it');
  assert.deepEqual(turns(BOB), [], 'never a Viewer');
  assert.deepEqual(turns(DAVE), [], 'nor someone who has the folder alone, and has no more of it to say');
});

test('a folder shared with a group, renamed: the group has it by its new name, and not a new one by the old', async () => {
  const { admin, root, rootSigner } = await workspace();
  await moveShared(root, { from: 'Projects/', to: 'Plans/', k0: K0, resource: RESOURCE, issuer: await principalFromSeed(ROOT), membership: null });
  // As the Owner's engine does as the log changes: the folder's key, under the group's.
  const records = await systemRecords(admin);
  for (const { ref, box } of groupPathKeysToGive(membership(records), records, openKeyring(keyRecords(records), [self(ROOT)]))) await appendKey(admin, rootSigner, ROOT_DID, ref, [box], false);
  await write(root, 'plan', ['Plans/a.md']);
  await write(root, 'another', ['Projects/a.md']);
  assert.deepEqual(await reads(admin, DAVE), ['plan', null]);
  const now = await systemRecords(admin);
  const shown = (path: string) => holdersOf(membership(now), path, now).filter((h) => h.group !== undefined).map((h) => h.did).sort();
  assert.deepEqual([shown('Plans/a.md'), shown('Projects/a.md')], [[bob, dave].sort(), []]);
  // Given the new one by that name, they have that as well, with a key of its own.
  await shareWithGroup(root, { path: 'Projects/', id: 'team', role: 'viewer' });
  await write(root, 'and this', ['Projects/a.md']);
  assert.deepEqual(await reads(admin, DAVE), ['plan', null, 'and this']);
});
