// Viewers and editors (src/base.ts): what a member may do, checked in apply.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import b4a from 'b4a';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
import sodiumModule from 'sodium-universal';
import { didFromSeed, keyPairFromSeed } from '@workspace.sh/p2p-runtime';

import { admitMember, askToWrite, baseDataLog, membership, roleOf, setRole, systemRecords, vouchForDevice, workspaceApply, type Role } from '../src/base.ts';
import { fakeBases } from './fake-base.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sodium = sodiumModule as any;

const K = new Uint8Array(32).fill(9);
const BOB = new Uint8Array(32).fill(2);
const CAROL = new Uint8Array(32).fill(4);
const bob = didFromSeed(BOB);
const carol = didFromSeed(CAROL);

async function admittedAs(role?: Role) {
  let key = '';
  const admin = await fakeBases('admin').createBase({ encryptionKey: K, apply: workspaceApply(() => key) });
  key = admin.key;
  const device = await fakeBases('device').openBase(key, { encryptionKey: K, apply: workspaceApply(() => key) });
  await admitMember(admin, bob, role);
  await device.update();
  return { admin, device, key };
}

const ask = (base: Parameters<typeof askToWrite>[0], seed: Uint8Array) =>
  askToWrite(base, didFromSeed(seed), keyPairFromSeed(seed).secretKey, undefined);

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
  const rogue = await fakeBases('rogue').openBase(key, { encryptionKey: K, apply: workspaceApply(() => key) });
  await rogue.update();
  // Signed by Bob's own key, exactly as a real join is: only the role refuses it.
  const sig = b4a.alloc(64);
  sodium.crypto_sign_detached(sig, b4a.from(`workspace-writer\n${key}\n${rogue.localWriterKey}\n`), b4a.from(keyPairFromSeed(BOB).secretKey));
  const join = { t: 'join', did: bob, sig: b4a.toString(sig, 'hex') };
  await rogue.append(new Uint8Array([1, ...new TextEncoder().encode(JSON.stringify(join))]), { optimistic: true });
  await admin.update();
  assert.equal(rogue.writable, false);
  assert.equal(membership(await systemRecords(admin)).writers.size, 0);
});

test('a viewer made an editor asks to write and writes', async () => {
  const { admin, device } = await admittedAs('viewer');
  await setRole(admin, bob, 'editor');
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

  await setRole(admin, bob, 'viewer');
  await device.update();
  assert.equal(device.writable, false);
  let state = membership(await systemRecords(admin));
  assert.equal(state.members.has(bob), true, 'still a member, so still reads');
  assert.equal(state.writers.has(bob), false);
  assert.equal(state.writers.size, 0);

  await setRole(admin, bob, 'editor');
  await device.update();
  assert.equal(await ask(device, BOB), true, 'asks again');
  assert.equal(device.writable, true);
  state = membership(await systemRecords(admin));
  assert.deepEqual(state.writers.get(bob)?.map((w) => w.key), [device.localWriterKey]);
});

test('a device a member vouched for has that member’s role, and follows it', async () => {
  const { admin, device, key } = await admittedAs();
  await ask(device, BOB);
  const second = await fakeBases('second').openBase(key, { encryptionKey: K, apply: workspaceApply(() => key) });
  await vouchForDevice(device, carol);
  await second.update();
  await ask(second, CAROL);
  assert.equal(second.writable, true);

  await setRole(admin, bob, 'viewer');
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
  await setRole(device, bob, 'viewer');
  await admin.update();
  assert.equal(roleOf(membership(await systemRecords(admin)), bob), 'editor');

  // A vouched device has no role of its own to set.
  const second = await fakeBases('second').openBase(key, { encryptionKey: K, apply: workspaceApply(() => key) });
  await vouchForDevice(device, carol);
  await second.update();
  await setRole(admin, carol, 'viewer');
  await admin.update();
  assert.equal(roleOf(membership(await systemRecords(admin)), carol), 'editor');
});
