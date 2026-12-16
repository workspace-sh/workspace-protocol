// How far someone given a folder alone reaches when it manages (base.ts
// `authorised`, `reachOf`, the `member` branch of `apply`): a Manager on
// Projects/ manages there, and nowhere else, whatever arguments it signs.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import b4a from 'b4a';
import { didFromSeed, keyPairFromSeed, type MultiLog } from '@workspace.sh/p2p-runtime';
import { decodeDelivery, encodeDelivery } from '@workspace.sh/portable-bootstrap';
import { containerEncode, delegate, principalFromSeed, readChains } from '@workspace.sh/ucan-boundary';

import { ROOT, ROOT_DID, asRoot, linked, member } from './signers.ts';
import { boxTo, keyId, ROOT_SCOPE } from '../src/keys.ts';

import {
  admitMember,
  appendKey,
  appendManaging,
  deliveredRoles,
  membership,
  removeMember,
  roleOf,
  setRole,
  signed,
  systemRecords,
  vouchForDevice,
  askToWrite,
  workspaceApply,
  MEMBERS_ADD,
  MEMBERS_REMOVE,
  MEMBERS_ROLE,
  SETTINGS_RELAYS,
  type Signer,
} from '../src/base.ts';
import { shareWithMember, type Actor } from '../src/access.ts';
import { changeGroup, groupWriteAllowed, GROUPS } from '../src/groups.ts';
import { fakeBases } from './fake-base.ts';

const K0 = new Uint8Array(32).fill(9);
const RESOURCE = 'workspace://v1/test';
const seedOf = (n: number) => new Uint8Array(32).fill(n);
const ED = seedOf(41);
const MAX = seedOf(42);
const BOB = seedOf(43);
const CAROL = seedOf(44);
const NOBODY = seedOf(45);
const ed = didFromSeed(ED);
const max = didFromSeed(MAX);
const bob = didFromSeed(BOB);
const carol = didFromSeed(CAROL);
let n = 500;
const random = (len: number) => {
  n++;
  return new Uint8Array(len).map((_, i) => (n * 13 + i * 3) % 256);
};

/**
 * The root's base; Ed, a Collaborator of the whole workspace given Manager on
 * Projects/; Max, admitted to Projects/ alone as its Manager; Bob, a Viewer of
 * the whole workspace.
 */
async function workspace() {
  let key = '';
  const admin = await fakeBases(`pr-admin${++n}`).createBase({ encryptionKey: K0, apply: workspaceApply(() => key, ROOT_DID) });
  key = admin.key;
  const open = async (name: string) => {
    const b = await fakeBases(`pr-${name}${n}`).openBase(key, { encryptionKey: K0, apply: workspaceApply(() => key, ROOT_DID) });
    await b.update();
    return b;
  };
  const root: Actor = { base: admin, signer: await asRoot(), rootDid: ROOT_DID, selves: [{ did: ROOT_DID, secretKey: keyPairFromSeed(ROOT).secretKey }], random };
  const rootKey = random(32);
  await appendKey(admin, root.signer, ROOT_DID, { scope: ROOT_SCOPE, epoch: 0, id: keyId(rootKey) }, [boxTo(rootKey, ROOT_DID)], true);
  const sharer = { k0: K0, resource: RESOURCE, issuer: await principalFromSeed(ROOT), membership: null };
  await admitMember(admin, root.signer, ROOT_DID, ed, 'editor');
  await shareWithMember(root, { path: 'Projects/', did: ed, role: 'manager', ...sharer });
  await admitMember(admin, root.signer, ROOT_DID, max, 'manager', undefined, { scoped: true, path: 'Projects/' });
  await shareWithMember(root, { path: 'Projects/', did: max, role: 'manager', ...sharer });
  await admitMember(admin, root.signer, ROOT_DID, bob, 'viewer');
  return { admin, open, root };
}

/** Signs with `seed`'s grant on a path, as the log holds it. */
async function pathSigner(base: MultiLog, seed: Uint8Array): Promise<Signer> {
  await base.update();
  const grants = membership(await systemRecords(base)).grants.filter((g) => g.to === didFromSeed(seed));
  return { principal: await principalFromSeed(seed), membership: decodeDelivery(b4a.from(grants.at(-1)!.envelope, 'base64'))!.ucan };
}

const state = async (base: MultiLog) => {
  await base.update();
  return membership(await systemRecords(base));
};

test('a Manager on Projects/ can’t manage the whole workspace by naming a path in what it signs', async () => {
  const w = await workspace();
  for (const seed of [ED, MAX]) {
    const signer = await pathSigner(w.admin, seed);
    const path = { path: 'Projects/x' };
    const id = `g${seed[0]}`;
    // A group, itself in it, given Manager on the whole workspace.
    for (const args of [{ op: 'create', id, name: 'Mine' }, { op: 'add', id, did: didFromSeed(seed) }, { op: 'role', id, role: 'manager' }]) {
      await appendManaging(w.admin, { t: 'group', ucan: await signed(signer, ROOT_DID, GROUPS, { ...args, ...path }) });
    }
    await appendManaging(w.admin, { t: 'role', ucan: await signed(signer, ROOT_DID, MEMBERS_ROLE, { did: bob, role: 'editor', ...path }) });
    await appendManaging(w.admin, { t: 'relays', ucan: await signed(signer, ROOT_DID, SETTINGS_RELAYS, { allow: false, ...path }) });
    await appendManaging(w.admin, { t: 'remove', ucan: await signed(signer, ROOT_DID, MEMBERS_REMOVE, { did: bob, ...path }) });
    // Nor admit anyone to the whole workspace.
    await appendManaging(w.admin, { t: 'member', ucan: await signed(signer, ROOT_DID, MEMBERS_ADD, { did: carol, role: 'viewer', ...path }) });
  }
  const s = await state(w.admin);
  assert.deepEqual([...s.groups.keys()], [], 'no group made');
  assert.deepEqual([roleOf(s, ed), roleOf(s, max), roleOf(s, bob)], ['editor', 'manager', 'viewer']);
  assert.equal(s.relaysAllowed, true);
  assert.equal(s.removed.has(bob), false);
  assert.equal(s.members.has(carol), false);
});

test('someone the log never admitted reaches nothing, whatever delegation it holds', async () => {
  const w = await workspace();
  // A Manager's grant from the root, to a key the log never admitted.
  const stranger = await member(NOBODY, 'manager');
  await admitMember(w.admin, stranger, ROOT_DID, carol, 'viewer');
  await changeGroup(w.admin, stranger, ROOT_DID, { op: 'create', id: 'x', name: 'X' });
  const s = await state(w.admin);
  assert.equal(s.members.has(carol), false);
  assert.equal(s.groups.size, 0);
});

test('a grant delivered from a Manager on Projects/ gives nobody the whole workspace', async () => {
  const w = await workspace();
  await setRole(w.admin, w.root.signer, ROOT_DID, bob, 'manager');
  const maxSigner = await pathSigner(w.admin, MAX);
  // Max passes on each command it holds, as a Manager's grant: limited ones included.
  const chains = await readChains(maxSigner.membership!);
  const passed: Uint8Array[] = [];
  for (const chain of chains) {
    for (const d of chain) passed.push(d.bytes);
    passed.push((await delegate({ issuer: maxSigner.principal, audience: bob, subject: ROOT_DID, cmd: chain.at(-1)!.cmd, policy: chain.at(-1)!.policy })).bytes);
  }
  const envelope = { recipient: bob, resource: RESOURCE, ucan: containerEncode([...new Set(passed)], 'bytes'), wrappedKey: new Uint8Array(80) };
  await appendManaging(w.admin, { t: 'deliver', envelope: b4a.toString(encodeDelivery(envelope), 'base64') });
  assert.equal(deliveredRoles(await systemRecords(w.admin)).get(bob), undefined);
});

test('a Manager on Projects/ admits to Projects/ only people who aren’t members yet', async () => {
  const w = await workspace();
  const maxSigner = await pathSigner(w.admin, MAX);
  // Bob, a Viewer of the whole workspace: not made a member of Projects/ alone.
  await admitMember(w.admin, maxSigner, ROOT_DID, bob, 'viewer', undefined, { scoped: true, path: 'Projects/' });
  // Nor a device Ed linked.
  const phone = await w.open('ed');
  const edSigner = await member(ED, 'editor');
  assert.equal(await askToWrite(phone, edSigner, ROOT_DID, undefined), true);
  const carolSigner = await linked(CAROL, edSigner);
  await vouchForDevice(phone, carol, carolSigner.membership!);
  await w.admin.update();
  assert.equal((await state(w.admin)).via.get(carol), ed);
  await admitMember(w.admin, maxSigner, ROOT_DID, carol, 'viewer', undefined, { scoped: true, path: 'Projects/' });
  const s = await state(w.admin);
  assert.equal(s.scoped.has(bob), false, 'Bob keeps the whole workspace');
  assert.equal(s.via.get(carol), ed, 'the device stays Ed’s');
  // Someone new, it does admit.
  await admitMember(w.admin, maxSigner, ROOT_DID, didFromSeed(NOBODY), 'viewer', undefined, { scoped: true, path: 'Projects/' });
  assert.equal((await state(w.admin)).scoped.has(didFromSeed(NOBODY)), true);
  // The root, which reaches anyone, may still narrow a member to a path.
  await admitMember(w.admin, w.root.signer, ROOT_DID, bob, 'viewer', undefined, { scoped: true, path: 'Projects/' });
  assert.equal((await state(w.admin)).scoped.has(bob), true);
});

test('nobody in a group given a role on the whole workspace is admitted to a path alone, and a group gives one there nothing workspace-wide', async () => {
  const w = await workspace();
  await changeGroup(w.admin, w.root.signer, ROOT_DID, { op: 'create', id: 'all', name: 'Everyone' });
  await changeGroup(w.admin, w.root.signer, ROOT_DID, { op: 'add', id: 'all', did: bob });
  await changeGroup(w.admin, w.root.signer, ROOT_DID, { op: 'role', id: 'all', role: 'editor' });
  assert.equal(roleOf(await state(w.admin), bob), 'editor');
  await admitMember(w.admin, w.root.signer, ROOT_DID, bob, 'viewer', undefined, { scoped: true, path: 'Projects/' });
  await admitMember(w.admin, w.root.signer, ROOT_DID, bob, 'viewer', undefined, { scoped: true });
  assert.equal((await state(w.admin)).scoped.has(bob), false);

  // However one came to be both (a log from before this rule), a group gives one admitted to a path alone nothing workspace-wide.
  const s = await state(w.admin);
  s.scoped.add(bob);
  assert.equal(roleOf(s, bob), 'viewer');
  assert.equal(groupWriteAllowed(s, bob, []), false);
});

test('a Manager on Projects/ removes no one, not even someone not admitted yet (#192 review, 1)', async () => {
  const w = await workspace();
  const maxSigner = await pathSigner(w.admin, MAX);
  const stranger = didFromSeed(NOBODY);
  await appendManaging(w.admin, { t: 'remove', ucan: await signed(maxSigner, ROOT_DID, MEMBERS_REMOVE, { did: stranger, path: 'Projects/x' }) });
  assert.equal((await state(w.admin)).removed.has(stranger), false);
});

test('removing a linked device makes its member’s groups take a new key before anything more is written (#192 review, 3)', async () => {
  const w = await workspace();
  await changeGroup(w.admin, w.root.signer, ROOT_DID, { op: 'create', id: 'team', name: 'Team' });
  await changeGroup(w.admin, w.root.signer, ROOT_DID, { op: 'add', id: 'team', did: ed });
  const groupKey = random(32);
  await appendKey(w.admin, w.root.signer, ROOT_DID, { scope: { kind: 'group', id: 'team' }, epoch: 0, id: keyId(groupKey) }, [boxTo(groupKey, ROOT_DID), boxTo(groupKey, ed)], true);
  const phone = await w.open('ed3');
  const edSigner = await member(ED, 'editor');
  assert.equal(await askToWrite(phone, edSigner, ROOT_DID, undefined), true);
  await vouchForDevice(phone, carol, (await linked(CAROL, edSigner)).membership!);
  await w.admin.update();
  assert.equal((await state(w.admin)).groups.get('team')!.needsEpoch, false);
  await removeMember(w.admin, w.root.signer, ROOT_DID, carol);
  const s = await state(w.admin);
  assert.equal(s.groups.get('team')!.needsEpoch, true, 'the device held the group’s key');
  assert.equal(s.groups.get('team')!.members.has(ed), true, 'its member stays in the group');
});
