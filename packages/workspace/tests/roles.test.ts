// Viewers and editors (src/base.ts): what a member may do, checked in apply.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import b4a from 'b4a';
import { didFromSeed } from '@workspace.sh/p2p-runtime';
import { chainFor, invocationContainer, invoke, readChains } from '@workspace.sh/ucan-boundary';

import { ROOT_DID, asRoot, linked, member } from './signers.ts';

import { admitMember, askToWrite, baseDataLog, membership, roleOf, setRole, systemRecords, vouchForDevice, workspaceApply, JOIN, type Role } from '../src/base.ts';
import { fakeBases } from './fake-base.ts';


const K = new Uint8Array(32).fill(9);
const BOB = new Uint8Array(32).fill(2);
const CAROL = new Uint8Array(32).fill(4);
const bob = didFromSeed(BOB);
const carol = didFromSeed(CAROL);

async function admittedAs(role?: Role) {
  let key = '';
  const admin = await fakeBases('admin').createBase({ encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  key = admin.key;
  const device = await fakeBases('device').openBase(key, { encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  await admitMember(admin, await asRoot(), ROOT_DID, bob, role);
  await device.update();
  return { admin, device, key };
}

const carolSigner = async () => linked(CAROL, await member(BOB));
const ask = async (base: Parameters<typeof askToWrite>[0], seed: Uint8Array) =>
  askToWrite(base, seed === CAROL ? await carolSigner() : await member(seed), ROOT_DID, undefined);

test('a member admitted with no role is an editor, as before roles', async () => {
  const { admin, device } = await admittedAs();
  assert.equal(roleOf(membership(await systemRecords(admin)), bob), 'editor');
  assert.equal(await ask(device, BOB), true);
  assert.equal(device.writable, true);
});

test('a viewer does not ask to write, and a join it makes anyway is not applied', async () => {
  const { admin, device, key } = await admittedAs('viewer');
  assert.equal(roleOf(membership(await systemRecords(device)), bob), 'viewer');
  assert.equal(await ask(device, BOB), false, 'its own device knows not to ask');

  // A device that asks regardless, as a modified app would.
  const rogue = await fakeBases('rogue').openBase(key, { encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  await rogue.update();
  // Invoked by Bob's own key with delegations that cover joining, exactly as a real join is: only the role in the log refuses it.
  const editor = await member(BOB, 'editor');
  const proofs = chainFor(await readChains(editor.membership!), JOIN)!;
  const inv = await invoke({ issuer: editor.principal, subject: ROOT_DID, cmd: JOIN, args: { base: key, writerKey: rogue.localWriterKey }, proofs, expiration: null });
  const join = { t: 'join', ucan: b4a.toString(invocationContainer(inv), 'base64') };
  await rogue.append(new Uint8Array([1, ...new TextEncoder().encode(JSON.stringify(join))]), { optimistic: true });
  await admin.update();
  assert.equal(rogue.writable, false);
  assert.equal(membership(await systemRecords(admin)).writers.size, 0);
});

test('a viewer made an editor asks to write and writes', async () => {
  const { admin, device } = await admittedAs('viewer');
  await setRole(admin, await asRoot(), ROOT_DID, bob, 'editor');
  await device.update();
  assert.equal(await ask(device, BOB), true);
  assert.equal(device.writable, true);
  await baseDataLog(device).append(new TextEncoder().encode('{"from":"bob"}'));
  await admin.update();
  assert.equal(admin.length, 1);
});

test('an editor made a viewer stops writing, stays a member, and can be made an editor again', async () => {
  const { admin, device } = await admittedAs();
  await ask(device, BOB);
  assert.equal(device.writable, true);

  await setRole(admin, await asRoot(), ROOT_DID, bob, 'viewer');
  await device.update();
  assert.equal(device.writable, false);
  let state = membership(await systemRecords(admin));
  assert.equal(state.members.has(bob), true, 'still a member, so still reads');
  assert.equal(state.writers.has(bob), false);
  assert.equal(state.writers.size, 0);

  await setRole(admin, await asRoot(), ROOT_DID, bob, 'editor');
  await device.update();
  assert.equal(await ask(device, BOB), true, 'asks again');
  assert.equal(device.writable, true);
  state = membership(await systemRecords(admin));
  assert.deepEqual(state.writers.get(bob)?.map((w) => w.key), [device.localWriterKey]);
});

test('a device a member vouched for has that member’s role, and follows it', async () => {
  const { admin, device, key } = await admittedAs();
  await ask(device, BOB);
  const second = await fakeBases('second').openBase(key, { encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  await vouchForDevice(device, carol, (await carolSigner()).membership!);
  await second.update();
  await ask(second, CAROL);
  assert.equal(second.writable, true);

  await setRole(admin, await asRoot(), ROOT_DID, bob, 'viewer');
  await second.update();
  const state = membership(await systemRecords(admin));
  assert.equal(roleOf(state, carol), 'viewer');
  assert.equal(second.writable, false);
  assert.equal(state.members.has(carol), true);
});

test('only the admin sets a role, and only for a member it admitted itself', async () => {
  const { admin, device, key } = await admittedAs();
  await ask(device, BOB);
  // A writer that is not the admin cannot make anyone a viewer, itself included.
  await assert.rejects(setRole(device, await member(BOB), ROOT_DID, bob, 'viewer'));
  await admin.update();
  assert.equal(roleOf(membership(await systemRecords(admin)), bob), 'editor');

  // A vouched device has no role of its own to set.
  const second = await fakeBases('second').openBase(key, { encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  await vouchForDevice(device, carol, (await carolSigner()).membership!);
  await second.update();
  await setRole(admin, await asRoot(), ROOT_DID, carol, 'viewer');
  await admin.update();
  assert.equal(roleOf(membership(await systemRecords(admin)), carol), 'editor');
});
