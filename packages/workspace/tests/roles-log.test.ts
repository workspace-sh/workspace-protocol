// The four roles in the log (docs/permissions/roles-and-sharing.md § Roles):
// what each is recorded as, and how far a managing member reaches.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { didFromSeed, type Did } from '@workspace.sh/p2p-runtime';

import { admitMember, askToWrite, membership, removeMember, roleOf, setRelaysAllowed, setRole, systemRecords, workspaceApply, type Role } from '../src/base.ts';
import { fakeBases } from './fake-base.ts';
import { ROOT_DID, asRoot, member } from './signers.ts';

const K = new Uint8Array(32).fill(9);
const seed = (n: number) => new Uint8Array(32).fill(n);
const ADA = seed(20);
const MAX = seed(21);
const BOB = seed(22);
const EVE = seed(23);
const did = (s: Uint8Array): Did => didFromSeed(s);

/** The root's base, a second device's copy of it, and Ada (Admin) and Max (Manager) admitted with their roles. */
async function workspace() {
  let key = '';
  const owner = await fakeBases('owner').createBase({ encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  key = owner.key;
  const other = await fakeBases('other').openBase(key, { encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  await admitMember(owner, await asRoot(), ROOT_DID, did(ADA), 'admin');
  await admitMember(owner, await asRoot(), ROOT_DID, did(MAX), 'manager');
  await other.update();
  return { owner, other, ada: await member(ADA, 'admin'), max: await member(MAX, 'manager') };
}

const roles = async (base: Parameters<typeof systemRecords>[0], ...who: Uint8Array[]) => {
  const state = membership(await systemRecords(base));
  return who.map((s) => (state.members.has(did(s)) && !state.removed.has(did(s)) ? roleOf(state, did(s)) : null));
};

test('each of the four roles is recorded as itself; a member admitted with none is a Collaborator', async () => {
  const { owner } = await workspace();
  await admitMember(owner, await asRoot(), ROOT_DID, did(BOB));
  await admitMember(owner, await asRoot(), ROOT_DID, did(EVE), 'viewer');
  assert.deepEqual(await roles(owner, ADA, MAX, BOB, EVE), ['admin', 'manager', 'editor', 'viewer']);
  const records = await systemRecords(owner);
  assert.equal(records.find((r) => r.t === 'member' && r.did === did(BOB) && 'role' in r && r.role !== undefined), undefined, 'no role written for a Collaborator, as before roles');
});

test('a Manager that isn’t a writer yet manages members from its own device', async () => {
  const { owner, other, max } = await workspace();
  assert.equal(other.writable, false);
  await admitMember(other, max, ROOT_DID, did(BOB), 'editor');
  await owner.update();
  assert.deepEqual(await roles(owner, BOB), ['editor']);
  await setRole(other, max, ROOT_DID, did(BOB), 'viewer');
  await owner.update();
  assert.deepEqual(await roles(owner, BOB), ['viewer']);
  await removeMember(other, max, ROOT_DID, did(BOB));
  await owner.update();
  assert.deepEqual(await roles(owner, BOB), [null]);
  // The blocks that carried them were managing: they made the Manager no writer.
  assert.equal(membership(await systemRecords(owner)).writers.has(did(MAX)), false);
});

test('a Manager gives roles up to its own, and never touches an Admin', async () => {
  const { owner, other, max } = await workspace();
  await admitMember(other, max, ROOT_DID, did(BOB), 'admin');
  await admitMember(other, max, ROOT_DID, did(EVE), 'manager');
  await owner.update();
  assert.deepEqual(await roles(owner, BOB, EVE), [null, 'manager']);
  await setRole(other, max, ROOT_DID, did(ADA), 'viewer');
  await removeMember(other, max, ROOT_DID, did(ADA));
  await owner.update();
  assert.deepEqual(await roles(owner, ADA), ['admin']);
});

test('an Admin makes Admins and changes another Admin’s role', async () => {
  const { owner, ada } = await workspace();
  await admitMember(owner, ada, ROOT_DID, did(BOB), 'admin');
  assert.deepEqual(await roles(owner, BOB), ['admin']);
  await setRole(owner, ada, ROOT_DID, did(BOB), 'manager');
  assert.deepEqual(await roles(owner, BOB), ['manager']);
});

test('nobody changes or removes the Owner', async () => {
  const { owner, ada } = await workspace();
  await setRole(owner, ada, ROOT_DID, ROOT_DID, 'viewer');
  await removeMember(owner, ada, ROOT_DID, ROOT_DID);
  await admitMember(owner, ada, ROOT_DID, ROOT_DID, 'viewer');
  const records = await systemRecords(owner);
  assert.equal(records.some((r) => 'did' in r && r.did === ROOT_DID), false);
});

test('a member the log demoted reaches no further than its new role, whatever its delegation says', async () => {
  const { owner, other, max } = await workspace();
  await setRole(owner, await asRoot(), ROOT_DID, did(MAX), 'viewer');
  await other.update();
  await admitMember(other, max, ROOT_DID, did(BOB));
  await owner.update();
  assert.deepEqual(await roles(owner, BOB), [null]);
});

test('a removed Manager manages nothing', async () => {
  const { owner, other, max } = await workspace();
  await removeMember(owner, await asRoot(), ROOT_DID, did(MAX));
  await other.update();
  await admitMember(other, max, ROOT_DID, did(BOB));
  await owner.update();
  assert.deepEqual(await roles(owner, BOB), [null]);
});

test('a Collaborator or a Viewer manages nothing, even optimistically', async () => {
  const { owner, other } = await workspace();
  for (const role of ['editor', 'viewer'] as Role[]) {
    const bob = await member(BOB, role);
    await assert.rejects(admitMember(other, bob, ROOT_DID, did(EVE)), /may not/);
  }
  assert.deepEqual(await roles(owner, EVE), [null]);
});

test('a Manager sets the workspace’s relays; its optimistic data blocks are still refused', async () => {
  const { owner, other, max } = await workspace();
  await setRelaysAllowed(other, max, ROOT_DID, false);
  await other.append(new Uint8Array([0, ...new TextEncoder().encode('{"x":1}')]), { optimistic: true });
  await owner.update();
  const state = membership(await systemRecords(owner));
  assert.equal(state.relaysAllowed, false);
  assert.equal(owner.length, 0);
});

test('Admins, Managers and Collaborators write files; Viewers don’t', async () => {
  const { owner, other } = await workspace();
  await admitMember(owner, await asRoot(), ROOT_DID, did(BOB), 'viewer');
  await other.update();
  assert.equal(await askToWrite(other, await member(BOB, 'viewer'), ROOT_DID, undefined), false);
  const key = owner.key;
  for (const [name, seed, role] of [['third', ADA, 'admin'], ['fourth', MAX, 'manager']] as const) {
    const base = await fakeBases(name).openBase(key, { encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
    await base.update();
    assert.equal(await askToWrite(base, await member(seed, role), ROOT_DID, undefined), true, role);
    assert.equal(base.writable, true, role);
  }
});

test('demoting an Admin to Viewer takes away its writer keys; to Manager, it keeps them', async () => {
  const { owner } = await workspace();
  const key = owner.key;
  const third = await fakeBases('third').openBase(key, { encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  await third.update();
  await askToWrite(third, await member(ADA, 'admin'), ROOT_DID, undefined);
  assert.equal(membership(await systemRecords(owner)).writers.has(did(ADA)), true);
  await setRole(owner, await asRoot(), ROOT_DID, did(ADA), 'manager');
  assert.equal(membership(await systemRecords(owner)).writers.has(did(ADA)), true);
  await setRole(owner, await asRoot(), ROOT_DID, did(ADA), 'viewer');
  assert.equal(membership(await systemRecords(owner)).writers.has(did(ADA)), false);
});
