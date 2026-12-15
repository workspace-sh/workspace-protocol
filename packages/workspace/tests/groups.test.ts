// Groups (src/groups.ts; docs/permissions/roles-and-sharing.md § Groups): who
// changes them, what a group's role gives its members, and the group's key.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { didFromSeed, keyPairFromSeed, type Did } from '@workspace.sh/p2p-runtime';

import { admitMember, appendKey, askToWrite, baseDataLog, keyRecords, membership, removeMember, roleOf, systemRecords, workspaceApply, type Role, type Signer } from '../src/base.ts';
import { changeGroup, groupScope, listGroups, type GroupOp } from '../src/groups.ts';
import { boxTo, keyId, openBlock, openKeyring, sealBlock, type KeyRef } from '../src/keys.ts';
import { fakeBases } from './fake-base.ts';
import { ROOT, ROOT_DID, asRoot, linked, member } from './signers.ts';

const K = new Uint8Array(32).fill(9);
const seed = (n: number) => new Uint8Array(32).fill(n);
const ADA = seed(20);
const MAX = seed(21);
const BOB = seed(22);
const EVE = seed(23);
const CAROL = seed(24);
const did = (s: Uint8Array): Did => didFromSeed(s);
const self = (s: Uint8Array) => ({ did: did(s), secretKey: keyPairFromSeed(s).secretKey });
const text = (s: string) => new TextEncoder().encode(s);

type Base = Awaited<ReturnType<ReturnType<typeof fakeBases>['createBase']>>;

/** The root's base with Ada (Admin), Max (Manager), Bob (Viewer) and Eve (Collaborator) admitted. */
async function workspace() {
  let key = '';
  const owner = await fakeBases('owner').createBase({ encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  key = owner.key;
  const open = async (name: string) => {
    const b = await fakeBases(name).openBase(key, { encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
    await b.update();
    return b;
  };
  const root = await asRoot();
  await admitMember(owner, root, ROOT_DID, did(ADA), 'admin');
  await admitMember(owner, root, ROOT_DID, did(MAX), 'manager');
  await admitMember(owner, root, ROOT_DID, did(BOB), 'viewer');
  await admitMember(owner, root, ROOT_DID, did(EVE));
  return { owner, open, root, ada: await member(ADA, 'admin'), max: await member(MAX, 'manager') };
}

const group = (base: Base, signer: Signer, op: GroupOp, id: string, more: { name?: string; did?: Did; role?: Role | null } = {}) =>
  changeGroup(base, signer, ROOT_DID, { op, id, ...more });

const groups = async (base: Base) => listGroups(membership(await systemRecords(base)));
const roleNow = async (base: Base, who: Did) => roleOf(membership(await systemRecords(base)), who);

test('a Manager makes a group and fills it; a group given Admin is changed only by Admins and the Owner', async () => {
  const { owner, ada, max } = await workspace();
  await group(owner, max, 'create', 'team', { name: 'Team' });
  await group(owner, max, 'add', 'team', { did: did(BOB) });
  await group(owner, max, 'rename', 'team', { name: 'The team' });
  assert.deepEqual(await groups(owner), [{ id: 'team', name: 'The team', role: null, paths: [], members: [did(BOB)], epoch: -1, needsEpoch: false }]);

  // A Manager gives no more than it has, and never touches a group holding Admin.
  await group(owner, max, 'role', 'team', { role: 'admin' });
  assert.equal((await groups(owner))[0]!.role, null);
  await group(owner, ada, 'role', 'team', { role: 'admin' });
  assert.equal((await groups(owner))[0]!.role, 'admin');
  await group(owner, max, 'add', 'team', { did: did(EVE) });
  await group(owner, max, 'remove', 'team', { did: did(BOB) });
  await group(owner, max, 'delete', 'team');
  await group(owner, max, 'role', 'team', { role: null });
  assert.deepEqual((await groups(owner))[0]!.members, [did(BOB)], 'nothing the Manager tried took');
  // A rename gives nobody anything: a Manager still may.
  await group(owner, max, 'rename', 'team', { name: 'Leads' });
  assert.equal((await groups(owner))[0]!.name, 'Leads');

  await group(owner, ada, 'add', 'team', { did: did(EVE) });
  await group(owner, await asRoot(), 'remove', 'team', { did: did(BOB) });
  assert.deepEqual((await groups(owner))[0]!.members, [did(EVE)]);
  await group(owner, ada, 'delete', 'team');
  assert.deepEqual(await groups(owner), []);
});

test('a Manager neither puts an Admin in a group nor takes one out; a Collaborator changes no group', async () => {
  const { owner, root, max } = await workspace();
  await group(owner, root, 'create', 'g', { name: 'G' });
  await group(owner, max, 'add', 'g', { did: did(ADA) });
  assert.deepEqual((await groups(owner))[0]!.members, []);
  await group(owner, root, 'add', 'g', { did: did(ADA) });
  await group(owner, max, 'remove', 'g', { did: did(ADA) });
  assert.deepEqual((await groups(owner))[0]!.members, [did(ADA)]);
  await assert.rejects(group(owner, await member(EVE), 'rename', 'g', { name: 'Mine' }), /may not/);
});

test('a group given Collaborator lets a Viewer in it write; taken out, it stops writing on every device', async () => {
  const { owner, open, root, max } = await workspace();
  const phone = await open('bob-phone');
  const laptop = await open('bob-laptop');
  // The grant regrant-on-sight delivers once a group gives Bob Collaborator: the log's role decides, as for any grant.
  const bob = await member(BOB, 'editor');
  const carol = await linked(CAROL, bob);

  await group(owner, max, 'create', 'writers', { name: 'Writers' });
  await group(owner, max, 'role', 'writers', { role: 'editor' });
  await group(owner, max, 'add', 'writers', { did: did(BOB) });
  assert.equal(await roleNow(owner, did(BOB)), 'editor', 'the highest of its own and its groups’');

  // Bob's second device, linked by Bob: a vouched device follows its member.
  const { vouchForDevice } = await import('../src/base.ts');
  await phone.update();
  assert.equal(await askToWrite(phone, bob, ROOT_DID, undefined), true);
  await vouchForDevice(phone, did(CAROL), carol.membership!);
  await laptop.update();
  assert.equal(await askToWrite(laptop, carol, ROOT_DID, undefined), true);
  assert.equal(phone.writable && laptop.writable, true);

  const key = new Uint8Array(32).fill(70);
  const ref: KeyRef = { scope: { kind: 'root' }, epoch: 0, id: keyId(key) };
  await appendKey(owner, root, ROOT_DID, ref, [boxTo(key, ROOT_DID)], true);
  await phone.update();
  await baseDataLog(phone).append(sealBlock(text('from the phone'), ref, key));
  await owner.update();
  assert.equal(owner.length, 1);

  await group(owner, max, 'remove', 'writers', { did: did(BOB) });
  await phone.update();
  await laptop.update();
  assert.equal(await roleNow(owner, did(BOB)), 'viewer');
  assert.equal(phone.writable, false);
  assert.equal(laptop.writable, false);
  const state = membership(await systemRecords(owner));
  assert.equal(state.writers.has(did(BOB)) || state.writers.has(did(CAROL)), false);
  assert.equal(state.members.has(did(BOB)), true, 'still a member: it still reads');
});

test('deleting a group, or taking its role away, takes back what it gave', async () => {
  const { owner, open, max } = await workspace();
  const phone = await open('bob-phone');
  const bob = await member(BOB, 'editor');
  for (const end of ['delete', 'role'] as const) {
    await group(owner, max, 'create', end, { name: end });
    await group(owner, max, 'role', end, { role: 'editor' });
    await group(owner, max, 'add', end, { did: did(BOB) });
    await phone.update();
    assert.equal(await askToWrite(phone, bob, ROOT_DID, undefined), true, end);
    await group(owner, max, end, end, end === 'role' ? { role: null } : {});
    await phone.update();
    assert.equal(phone.writable, false, end);
    assert.equal(await roleNow(owner, did(BOB)), 'viewer', end);
    // Its Collaborator grant still in hand, asking again is refused in the log.
    await askToWrite(phone, bob, ROOT_DID, undefined);
    await owner.update();
    assert.equal(membership(await systemRecords(owner)).writers.has(did(BOB)), false, end);
  }
});

test('removing a member from the workspace takes it out of its groups', async () => {
  const { owner, root } = await workspace();
  await group(owner, root, 'create', 'g', { name: 'G' });
  await group(owner, root, 'add', 'g', { did: did(EVE) });
  await removeMember(owner, root, ROOT_DID, did(EVE));
  assert.deepEqual((await groups(owner))[0]!.members, []);
});

/** A group with Eve and Bob in it, Eve a writer, and the group's first key minted by Eve, boxed to them both and the root. */
async function keyedGroup() {
  const w = await workspace();
  const { owner, open, root } = w;
  const eveBase = await open('eve');
  const eve = await member(EVE);
  await group(owner, root, 'create', 'g', { name: 'G' });
  await group(owner, root, 'add', 'g', { did: did(EVE) });
  await group(owner, root, 'add', 'g', { did: did(BOB) });
  await eveBase.update();
  assert.equal(await askToWrite(eveBase, eve, ROOT_DID, undefined), true);
  const k0 = new Uint8Array(32).fill(80);
  const ref0: KeyRef = { scope: groupScope('g'), epoch: 0, id: keyId(k0) };
  await appendKey(eveBase, eve, ROOT_DID, ref0, [did(EVE), did(BOB), ROOT_DID].map((d) => boxTo(k0, d)), true);
  await baseDataLog(eveBase).append(sealBlock(text('for the group'), ref0, k0));
  await owner.update();
  return { ...w, eveBase, eve, k0, ref0 };
}

const ringOf = async (base: Base, s: Uint8Array) => openKeyring(keyRecords(await systemRecords(base)), [self(s)]);
const readAll = async (base: Base, s: Uint8Array) => {
  const ring = await ringOf(base, s);
  const out: Array<string | null> = [];
  for (let i = 0; i < base.length; i++) {
    const e = openBlock(await baseDataLog(base).get(i), ring);
    out.push(e === null ? null : new TextDecoder().decode(e));
  }
  return out;
};

test('a member reads a block sealed under its group’s key; a member outside the group can’t', async () => {
  const { owner } = await keyedGroup();
  assert.equal(owner.length, 1);
  assert.deepEqual(await readAll(owner, BOB), ['for the group']);
  assert.deepEqual(await readAll(owner, ROOT), ['for the group'], 'the root holds every key');
  assert.deepEqual(await readAll(owner, MAX), [null]);
});

test('the log keeps a group key only for its members, and a group block only from one', async () => {
  const { owner, open, root, eveBase, ref0, k0 } = await keyedGroup();
  // A box for someone outside the group.
  const k1 = new Uint8Array(32).fill(81);
  await appendKey(eveBase, await member(EVE), ROOT_DID, { scope: groupScope('g'), epoch: 1, id: keyId(k1) }, [boxTo(k1, did(MAX))], true);
  await owner.update();
  assert.equal(keyRecords(await systemRecords(owner)).filter((r) => r.scope.kind === 'group').length, 1);
  // Ada writes, but isn't in the group: her block under its key is dropped.
  const adaBase = await open('ada');
  assert.equal(await askToWrite(adaBase, await member(ADA, 'admin'), ROOT_DID, undefined), true);
  await baseDataLog(adaBase).append(sealBlock(text('not hers to write'), ref0, k0));
  await owner.update();
  assert.equal(owner.length, 1);
  void root;
});

test('after a removal the next writer mints epoch+1, and the removed member reads nothing written after', async () => {
  const { owner, root, eveBase, eve, ref0, k0 } = await keyedGroup();
  await group(owner, root, 'remove', 'g', { did: did(BOB) });
  await eveBase.update();
  let g = (await groups(owner))[0]!;
  assert.equal(g.needsEpoch, true);

  // Nothing is written under the old epoch from now on.
  await baseDataLog(eveBase).append(sealBlock(text('old key, after'), ref0, k0));
  await owner.update();
  assert.equal(owner.length, 1);

  // A new key boxed to Bob as well is refused: he left.
  const k1 = new Uint8Array(32).fill(82);
  const ref1: KeyRef = { scope: groupScope('g'), epoch: 1, id: keyId(k1) };
  await appendKey(eveBase, eve, ROOT_DID, ref1, [did(EVE), did(BOB), ROOT_DID].map((d) => boxTo(k1, d)), true);
  await owner.update();
  assert.equal((await groups(owner))[0]!.epoch, 0);

  await appendKey(eveBase, eve, ROOT_DID, ref1, [did(EVE), ROOT_DID].map((d) => boxTo(k1, d)), true);
  await baseDataLog(eveBase).append(sealBlock(text('new key'), ref1, k1));
  await owner.update();
  g = (await groups(owner))[0]!;
  assert.deepEqual([g.epoch, g.needsEpoch], [1, false]);
  assert.deepEqual(await readAll(owner, EVE), ['for the group', 'new key']);
  assert.deepEqual(await readAll(owner, BOB), ['for the group', null], 'what was his to read stays so; nothing after');
  assert.equal((await ringOf(owner, EVE)).current(groupScope('g'))!.ref.epoch, 1);
});

test('two members minting the next epoch at once converge on the lowest id, and both keys read', async () => {
  const { owner, open, root, eveBase, eve } = await keyedGroup();
  // Ada joins the group and writes; Bob leaves; Eve and Ada each mint epoch 1 before seeing the other's.
  const adaBase = await open('ada');
  const ada = await member(ADA, 'admin');
  await group(owner, root, 'add', 'g', { did: did(ADA) });
  await group(owner, root, 'remove', 'g', { did: did(BOB) });
  await adaBase.update();
  await eveBase.update();
  assert.equal(await askToWrite(adaBase, ada, ROOT_DID, undefined), true);
  const ka = new Uint8Array(32).fill(90);
  const ke = new Uint8Array(32).fill(91);
  const refA: KeyRef = { scope: groupScope('g'), epoch: 1, id: keyId(ka) };
  const refE: KeyRef = { scope: groupScope('g'), epoch: 1, id: keyId(ke) };
  const to = [did(EVE), did(ADA), ROOT_DID];
  await appendKey(adaBase, ada, ROOT_DID, refA, to.map((d) => boxTo(ka, d)), true);
  await appendKey(eveBase, eve, ROOT_DID, refE, to.map((d) => boxTo(ke, d)), true);
  await baseDataLog(adaBase).append(sealBlock(text('ada, epoch 1'), refA, ka));
  await baseDataLog(eveBase).append(sealBlock(text('eve, epoch 1'), refE, ke));
  await owner.update();
  await adaBase.update();
  await eveBase.update();
  const lowest = [refA.id, refE.id].sort()[0];
  for (const [base, s] of [[owner, ROOT], [adaBase, ADA], [eveBase, EVE]] as const) {
    assert.equal((await ringOf(base, s)).current(groupScope('g'))!.ref.id, lowest);
    assert.deepEqual((await readAll(base, s)).slice(1).sort(), ['ada, epoch 1', 'eve, epoch 1']);
  }
});

test('a Manager that isn’t a writer changes groups from its own device', async () => {
  const { owner, open, max } = await workspace();
  const maxBase = await open('max');
  assert.equal(maxBase.writable, false);
  await group(maxBase, max, 'create', 'g', { name: 'G' });
  await group(maxBase, max, 'add', 'g', { did: did(BOB) });
  await owner.update();
  assert.deepEqual((await groups(owner))[0]!.members, [did(BOB)]);
  assert.equal(membership(await systemRecords(owner)).writers.has(did(MAX)), false, 'managing blocks made it no writer');
});
