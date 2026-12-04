// The workspace's base rules (src/base.ts): who may write, checked in apply.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { didFromSeed, keyPairFromSeed, type Did } from '@workspace.sh/p2p-runtime';
import { createEnvelope, principalFromSeed, workspaceIdForRoot } from '@workspace.sh/portable-bootstrap';

import { admitMember, askToWrite, baseDataLog, bindPerson, cleanDeviceName, DEVICE_NAME_MAX, deviceNames, membership, authorship, nameDevice, people, removeMember, systemRecords, unbindPerson, unwrapData, vouchForDevice, workspaceApply } from '../src/base.ts';
import { fakeBases } from './fake-base.ts';

const K = new Uint8Array(32).fill(9);
const BOB = new Uint8Array(32).fill(2);
const EVE = new Uint8Array(32).fill(3);

async function admitted() {
  let key = '';
  const admin = await fakeBases('admin').createBase({ encryptionKey: K, apply: workspaceApply(() => key) });
  key = admin.key;
  const device = await fakeBases('device').openBase(key, { encryptionKey: K, apply: workspaceApply(() => key) });
  await admitMember(admin, didFromSeed(BOB));
  await device.update();
  return { admin, device };
}

test('a join signed by the member it names makes a writer', async () => {
  const { admin, device } = await admitted();
  assert.equal(await askToWrite(device, didFromSeed(BOB), keyPairFromSeed(BOB).secretKey, undefined), true);
  assert.equal(device.writable, true);
  const { writers } = membership(await systemRecords(admin));
  assert.deepEqual(writers.get(didFromSeed(BOB))?.map((w) => w.key), [device.localWriterKey]);
});

test('a join for an admitted member, signed by someone else, is refused', async () => {
  const { admin, device } = await admitted();
  // Eve names Bob, who was admitted, and signs with her own key.
  await askToWrite(device, didFromSeed(BOB), keyPairFromSeed(EVE).secretKey, undefined);
  assert.equal(device.writable, false);
  assert.equal(membership(await systemRecords(admin)).writers.size, 0);
});

test('only the admin admits', async () => {
  const { device } = await admitted();
  assert.equal(await askToWrite(device, didFromSeed(EVE), keyPairFromSeed(EVE).secretKey, undefined), false, 'not a member: nothing to ask');
  assert.equal(device.writable, false);
});

test('each data block is kept with the writer whose log it came from', async () => {
  const { admin, device } = await admitted();
  await askToWrite(device, didFromSeed(BOB), keyPairFromSeed(BOB).secretKey, undefined);
  await baseDataLog(admin).append(new TextEncoder().encode('{"from":"admin"}'));
  await device.update();
  await baseDataLog(device).append(new TextEncoder().encode('{"from":"bob"}'));
  await admin.update();

  const read = [await admin.get(0), await admin.get(1)].map(unwrapData);
  assert.deepEqual(read.map((r) => r.by), [admin.localWriterKey, device.localWriterKey]);
  assert.deepEqual(read.map((r) => new TextDecoder().decode(r.bytes)), ['{"from":"admin"}', '{"from":"bob"}']);
  // The Log the package reads gets the entry alone, as before.
  assert.equal(new TextDecoder().decode(await baseDataLog(admin).get(1)), '{"from":"bob"}');
});

test('a block kept before attribution reads as it was, unattributed', () => {
  const plain = new TextEncoder().encode('{"v":2}');
  assert.deepEqual(unwrapData(plain), { bytes: plain });
});

test('a device names the log it writes to, and no other', async () => {
  const { admin, device } = await admitted();
  await askToWrite(device, didFromSeed(BOB), keyPairFromSeed(BOB).secretKey, undefined);
  await device.update();
  await nameDevice(device, '  Bob’s   iPhone ');
  await nameDevice(admin, 'Studio Mac');
  await admin.update();
  const names = deviceNames(await systemRecords(admin));
  assert.equal(names.get(device.localWriterKey), 'Bob’s iPhone');
  assert.equal(names.get(admin.localWriterKey), 'Studio Mac');
  await nameDevice(device, '');
  await admin.update();
  assert.equal(deviceNames(await systemRecords(admin)).has(device.localWriterKey), false, 'cleared');
});

test('a device that is not a writer cannot name itself', async () => {
  const { admin, device } = await admitted();
  await device.append(new Uint8Array([1, ...new TextEncoder().encode('{"t":"name","name":"Eve"}')]), { optimistic: true });
  await admin.update();
  assert.equal(deviceNames(await systemRecords(admin)).size, 0);
});

test('a name is one line, at most 64 characters', () => {
  assert.equal(cleanDeviceName('a\nb\tc'), 'a b c');
  assert.equal([...cleanDeviceName('é'.repeat(80))].length, DEVICE_NAME_MAX);
  assert.equal(cleanDeviceName(42), '');
});

// ---------------------------------------------------------------------------
// Linked devices: a member vouches for another device of the same person
// ---------------------------------------------------------------------------

const CAROL = new Uint8Array(32).fill(4);
const PERSON = new Uint8Array(32).fill(7);
const OTHER_PERSON = new Uint8Array(32).fill(8);

/** Bob is a writer; `second` is another device that has replicated the base. */
async function withSecondDevice() {
  const { admin, device } = await admitted();
  await askToWrite(device, didFromSeed(BOB), keyPairFromSeed(BOB).secretKey, undefined);
  const key = admin.key;
  const second = await fakeBases('second').openBase(key, { encryptionKey: K, apply: workspaceApply(() => key) });
  return { admin, device, second };
}

test('a member that writes vouches for another device, which joins with its own signature', async () => {
  const { admin, device, second } = await withSecondDevice();
  await vouchForDevice(device, didFromSeed(CAROL));
  await second.update();
  assert.equal(await askToWrite(second, didFromSeed(CAROL), keyPairFromSeed(CAROL).secretKey, undefined), true);
  assert.equal(second.writable, true);
  const state = membership(await systemRecords(admin));
  assert.equal(state.via.get(didFromSeed(CAROL)), didFromSeed(BOB));
  assert.deepEqual(state.writers.get(didFromSeed(CAROL))?.map((w) => w.key), [second.localWriterKey]);
});

test('removing the member removes the devices it vouched for', async () => {
  const { admin, device, second } = await withSecondDevice();
  await vouchForDevice(device, didFromSeed(CAROL));
  await askToWrite(second, didFromSeed(CAROL), keyPairFromSeed(CAROL).secretKey, undefined);
  await removeMember(admin, didFromSeed(BOB));
  await second.update();
  assert.equal(second.writable, false);
  assert.equal(device.writable, false);
  const state = membership(await systemRecords(admin));
  assert.equal(state.members.has(didFromSeed(CAROL)), false);
  assert.equal(state.writers.size, 0);
});

test('a device that was vouched for cannot vouch on', async () => {
  const { admin, device, second } = await withSecondDevice();
  await vouchForDevice(device, didFromSeed(CAROL));
  await askToWrite(second, didFromSeed(CAROL), keyPairFromSeed(CAROL).secretKey, undefined);
  await vouchForDevice(second, didFromSeed(EVE));
  assert.equal(membership(await systemRecords(admin)).members.has(didFromSeed(EVE)), false);
});

test('a device that does not write cannot vouch, and a removed device cannot be vouched for', async () => {
  const { admin, device, second } = await withSecondDevice();
  // Not a writer: its block is only ever optimistic.
  await second.append(new Uint8Array([1, ...new TextEncoder().encode(JSON.stringify({ t: 'device', did: didFromSeed(EVE) }))]), { optimistic: true });
  assert.equal(membership(await systemRecords(admin)).members.has(didFromSeed(EVE)), false);

  await admitMember(admin, didFromSeed(CAROL));
  await removeMember(admin, didFromSeed(CAROL));
  await vouchForDevice(device, didFromSeed(CAROL));
  const state = membership(await systemRecords(admin));
  assert.equal(state.via.has(didFromSeed(CAROL)), false);
  assert.equal(await askToWrite(second, didFromSeed(CAROL), keyPairFromSeed(CAROL).secretKey, undefined), false);
});

// ---------------------------------------------------------------------------
// Whose device a writer is
// ---------------------------------------------------------------------------

/** The person key's delegation to `device`, as that person's own workspace issues it. */
async function certificate(personSeed: Uint8Array, device: Did): Promise<string> {
  const person = didFromSeed(personSeed);
  const resource = `workspace://v1/${workspaceIdForRoot(person)}`;
  const envelope = await createEnvelope(
    { did: device, resource, key: K, capability: { can: 'workspace/read', with: resource } },
    await principalFromSeed(personSeed),
  );
  return Buffer.from(envelope.ucan).toString('base64');
}

test('a writer says whose device it is, with the person key’s certificate', async () => {
  const { admin, device } = await withSecondDevice();
  const person = didFromSeed(PERSON);
  const cert = await certificate(PERSON, didFromSeed(BOB));
  await bindPerson(device, didFromSeed(BOB), keyPairFromSeed(BOB).secretKey, person, cert, ' Bob  Marsh ');
  const first = people(await systemRecords(admin));
  assert.deepEqual(first.devices.get(device.localWriterKey), { did: didFromSeed(BOB), person });
  assert.equal(first.names.get(person), 'Bob Marsh');

  // Said again unchanged: nothing more is recorded. A new name is.
  const before = admin.systemLength;
  await bindPerson(device, didFromSeed(BOB), keyPairFromSeed(BOB).secretKey, person, cert, 'Bob Marsh');
  assert.equal(admin.systemLength, before);
  await bindPerson(device, didFromSeed(BOB), keyPairFromSeed(BOB).secretKey, person, cert, 'Robert');
  assert.equal(people(await systemRecords(admin)).names.get(person), 'Robert');
});

test('a binding and a name say where in the log they took effect, and a device can end its own binding', async () => {
  const { admin, device } = await withSecondDevice();
  const person = didFromSeed(PERSON);
  const cert = await certificate(PERSON, didFromSeed(BOB));
  const bob = keyPairFromSeed(BOB).secretKey;
  await nameDevice(device, 'Old Phone');
  await baseDataLog(device).append(new TextEncoder().encode('before linking'));
  await bindPerson(device, didFromSeed(BOB), bob, person, cert, 'Bob');
  await baseDataLog(device).append(new TextEncoder().encode('while linked'));

  // Someone else cannot end Bob's binding, even signing as Bob over another log.
  await unbindPerson(admin, didFromSeed(BOB), bob);
  assert.equal(people(await systemRecords(admin)).devices.size, 1);

  await unbindPerson(device, didFromSeed(BOB), bob);
  await baseDataLog(device).append(new TextEncoder().encode('after unlinking'));
  const records = await systemRecords(admin);
  assert.equal(people(records).devices.size, 0);
  const { names, bindings } = authorship(records);
  assert.deepEqual(names, [{ key: device.localWriterKey, name: 'Old Phone', at: 0 }]);
  assert.deepEqual(bindings, [
    { key: device.localWriterKey, person, name: 'Bob', at: 1 },
    { key: device.localWriterKey, person: null, name: '', at: 2 },
  ]);
  // Ending a binding that has already ended records nothing.
  const before = admin.systemLength;
  await unbindPerson(device, didFromSeed(BOB), bob);
  assert.equal(admin.systemLength, before);
});

test('a name a device has already given records nothing, however often it is said', async () => {
  const { admin, device } = await withSecondDevice();
  await nameDevice(device, 'Pocket Phone');
  const once = admin.systemLength;
  for (let i = 0; i < 5; i++) await nameDevice(device, 'Pocket Phone');
  assert.equal(admin.systemLength, once);
  await nameDevice(device, 'iPhone');
  assert.equal(admin.systemLength, once + 1);
  assert.equal(deviceNames(await systemRecords(admin)).get(device.localWriterKey), 'iPhone');
});

test('the admin’s own device binds the same way', async () => {
  const { admin } = await admitted();
  const adminSeed = new Uint8Array(32).fill(5);
  const person = didFromSeed(PERSON);
  await bindPerson(admin, didFromSeed(adminSeed), keyPairFromSeed(adminSeed).secretKey, person, await certificate(PERSON, didFromSeed(adminSeed)), 'Ada');
  assert.deepEqual(people(await systemRecords(admin)).devices.get(admin.localWriterKey), { did: didFromSeed(adminSeed), person });
});

test('a certificate for another device, or from another person, binds nothing', async () => {
  const { admin, device } = await withSecondDevice();
  const person = didFromSeed(PERSON);
  // Issued to Carol, presented by Bob.
  await bindPerson(device, didFromSeed(BOB), keyPairFromSeed(BOB).secretKey, person, await certificate(PERSON, didFromSeed(CAROL)), 'Bob');
  // Issued by someone else's person key, claimed as this person.
  await bindPerson(device, didFromSeed(BOB), keyPairFromSeed(BOB).secretKey, person, await certificate(OTHER_PERSON, didFromSeed(BOB)), 'Bob');
  // Not a certificate at all.
  await bindPerson(device, didFromSeed(BOB), keyPairFromSeed(BOB).secretKey, person, 'bm9wZQ==', 'Bob');
  assert.equal(people(await systemRecords(admin)).devices.size, 0);
});

test('one writer cannot present another device’s certificate as its own', async () => {
  const { admin, device, second } = await withSecondDevice();
  await vouchForDevice(device, didFromSeed(CAROL));
  await askToWrite(second, didFromSeed(CAROL), keyPairFromSeed(CAROL).secretKey, undefined);
  const person = didFromSeed(PERSON);
  // Carol's device writes, and claims to be Bob's device: Bob's certificate, signed with her key.
  await bindPerson(second, didFromSeed(BOB), keyPairFromSeed(CAROL).secretKey, person, await certificate(PERSON, didFromSeed(BOB)), 'Bob');
  assert.equal(people(await systemRecords(admin)).devices.size, 0);
});

test('a device that does not write binds nothing', async () => {
  const { admin, second } = await withSecondDevice();
  await assert.rejects(
    bindPerson(second, didFromSeed(CAROL), keyPairFromSeed(CAROL).secretKey, didFromSeed(PERSON), await certificate(PERSON, didFromSeed(CAROL)), 'Carol'),
  );
  assert.equal(people(await systemRecords(admin)).devices.size, 0);
});
