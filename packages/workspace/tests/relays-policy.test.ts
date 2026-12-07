// Whether a workspace's devices may meet through relays (src/base.ts): the
// admin's record, checked in apply, which every member's device reads.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { didFromSeed } from '@workspace.sh/p2p-runtime';
import { chainFor, invocationContainer, invoke, readChains } from '@workspace.sh/ucan-boundary';

import { ROOT_DID, asRoot, linked, member } from './signers.ts';

import { admitMember, askToWrite, membership, setRelaysAllowed, systemRecords, workspaceApply } from '../src/base.ts';
import { fakeBases } from './fake-base.ts';

const K = new Uint8Array(32).fill(9);
const BOB = new Uint8Array(32).fill(2);
const bob = didFromSeed(BOB);

async function workspace() {
  let key = '';
  const admin = await fakeBases('admin').createBase({ encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  key = admin.key;
  const device = await fakeBases('device').openBase(key, { encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  await admitMember(admin, await asRoot(), ROOT_DID, bob);
  await device.update();
  await askToWrite(device, await member(BOB), ROOT_DID, undefined);
  await device.update();
  return { admin, device };
}

test('relays are allowed until the admin says otherwise', async () => {
  const { device } = await workspace();
  assert.equal(membership(await systemRecords(device)).relaysAllowed, true);
});

test("the admin's word reaches every member's device, and the latest counts", async () => {
  const { admin, device } = await workspace();
  await setRelaysAllowed(admin, await asRoot(), ROOT_DID, false);
  await device.update();
  assert.equal(membership(await systemRecords(device)).relaysAllowed, false);
  await setRelaysAllowed(admin, await asRoot(), ROOT_DID, true);
  await device.update();
  assert.equal(membership(await systemRecords(device)).relaysAllowed, true);
});

test('a writer that is not the admin cannot change it', async () => {
  const { admin, device } = await workspace();
  assert.equal(device.writable, true);
  // A Collaborator's delegations do not cover /workspace/manage/settings/relays: nothing to sign.
  await assert.rejects(setRelaysAllowed(device, await member(BOB), ROOT_DID, false));
  await admin.update();
  await device.update();
  assert.equal(membership(await systemRecords(admin)).relaysAllowed, true);
  assert.equal(membership(await systemRecords(device)).relaysAllowed, true);
});

const ORG = [
  { url: 'wss://relay-1.org.example', kind: 'server' as const, host: 'Own data centre', operator: 'Example Org' },
  { url: 'wss://relay-2.org.example', kind: 'serverless' as const, host: 'AWS', operator: 'Example Org' },
];

test('the admin can name the only relays to use, and every device reads the same list', async () => {
  const { admin, device } = await workspace();
  await setRelaysAllowed(admin, await asRoot(), ROOT_DID, true, ORG);
  await device.update();
  const state = membership(await systemRecords(device));
  assert.equal(state.relaysAllowed, true);
  assert.deepEqual(state.relaysOnly, ORG);
  // Back to any relay, and to none: the list goes with it.
  await setRelaysAllowed(admin, await asRoot(), ROOT_DID, true);
  await device.update();
  assert.equal(membership(await systemRecords(device)).relaysOnly, null);
  await setRelaysAllowed(admin, await asRoot(), ROOT_DID, true, ORG);
  await setRelaysAllowed(admin, await asRoot(), ROOT_DID, false, ORG);
  await device.update();
  const off = membership(await systemRecords(device));
  assert.equal(off.relaysAllowed, false);
  assert.equal(off.relaysOnly, null);
});

test('a list that is not one of relays is refused whole, and the rule stays as it was', async () => {
  const { admin, device } = await workspace();
  await setRelaysAllowed(admin, await asRoot(), ROOT_DID, true, ORG);
  const bad = [
    [],
    [{ ...ORG[0]!, url: 'https://not-a-relay.example' }],
    [{ ...ORG[0]!, kind: 'satellite' }],
    [{ ...ORG[0]!, host: '' }],
    Array.from({ length: 9 }, (_, i) => ({ ...ORG[0]!, url: `wss://r${i}.example` })),
  ];
  for (const only of bad) await setRelaysAllowed(admin, await asRoot(), ROOT_DID, true, only as never);
  await device.update();
  assert.deepEqual(membership(await systemRecords(device)).relaysOnly, ORG);
});

test('a writer that is not the admin cannot name relays', async () => {
  const { admin, device } = await workspace();
  await assert.rejects(setRelaysAllowed(device, await member(BOB), ROOT_DID, true, ORG));
  // Nor does a record claiming it with no invocation behind it.
  await device.append(new Uint8Array([1, ...new TextEncoder().encode(JSON.stringify({ t: 'relays', allow: true, only: ORG }))]));
  await admin.update();
  assert.equal(membership(await systemRecords(admin)).relaysOnly, null);
});
