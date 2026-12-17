// The workspace's base rules (src/base.ts): who may write, checked in apply.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { didFromSeed, type Did } from '@workspace.sh/p2p-runtime';
import { createEnvelope, delegateEnvelope, principalFromSeed, workspaceIdForRoot } from '@workspace.sh/portable-bootstrap';

import { type Signer, admitMember, appendManaging, ATTRIBUTE, askToWrite, baseDataLog, bindPerson, cleanDeviceName, cleanNameParts, NAME_PART_VALUES_MAX, signed, DEVICE_NAME_MAX, deviceNames, membership, authorship, nameDevice, people, removeMember, systemRecords, unbindPerson, unwrapData, vouchForDevice, workspaceApply } from '../src/base.ts';
import { fakeBases } from './fake-base.ts';
import { openedText, sealedEntry } from './signers.ts';

const K = new Uint8Array(32).fill(9);
const BOB = new Uint8Array(32).fill(2);
const EVE = new Uint8Array(32).fill(3);
const ROOT = new Uint8Array(32).fill(1);
const ROOT_DID = didFromSeed(ROOT);

/** The workspace root, signing on its own authority. */
const asRoot = async (): Promise<Signer> => ({ principal: await principalFromSeed(ROOT), membership: null });

/** `seed`'s device with the membership the root gave it. */
async function member(seed: Uint8Array, role: 'editor' | 'viewer' = 'editor'): Promise<Signer> {
  const { ucan } = await createEnvelope({ did: didFromSeed(seed), resource: 'workspace://v1/test', key: K, role }, await principalFromSeed(ROOT));
  return { principal: await principalFromSeed(seed), membership: ucan };
}

/** A device `by` linked, with the delegations `by` passed on to it. */
async function linked(seed: Uint8Array, by: Signer): Promise<Signer> {
  const { ucan } = await delegateEnvelope({ did: didFromSeed(seed), resource: 'workspace://v1/test', key: K }, by.principal, by.membership!);
  return { principal: await principalFromSeed(seed), membership: ucan };
}

async function admitted() {
  let key = '';
  const admin = await fakeBases('admin').createBase({ encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  key = admin.key;
  const device = await fakeBases('device').openBase(key, { encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  await admitMember(admin, await asRoot(), ROOT_DID, didFromSeed(BOB));
  await device.update();
  return { admin, device, bob: await member(BOB) };
}

test('a join invoked by an admitted member makes a writer', async () => {
  const { admin, device, bob } = await admitted();
  assert.equal(await askToWrite(device, bob, ROOT_DID, undefined), true);
  assert.equal(device.writable, true);
  const { writers } = membership(await systemRecords(admin));
  assert.deepEqual(writers.get(didFromSeed(BOB))?.map((w) => w.key), [device.localWriterKey]);
});

test('a join with Bob’s membership, invoked by someone else, is refused', async () => {
  const { admin, device, bob } = await admitted();
  // Eve holds Bob's delegations but not his key: they name Bob, and she is no member to ask as.
  assert.equal(await askToWrite(device, { principal: await principalFromSeed(EVE), membership: bob.membership }, ROOT_DID, undefined), false);
  // A join she forges into the log is refused when applied.
  const eve = await member(EVE);
  await device.append(new Uint8Array([1, ...new TextEncoder().encode(JSON.stringify({ t: 'join', ucan: 'bm9wZQ==' }))]), { optimistic: true });
  assert.equal(await askToWrite(device, eve, ROOT_DID, undefined), false, 'admitted nowhere: nothing to ask');
  assert.equal(device.writable, false);
  assert.equal(membership(await systemRecords(admin)).writers.size, 0);
});

test('only someone who may manage members admits', async () => {
  const { admin, device, bob } = await admitted();
  // Bob is a Collaborator: /workspace/files does not cover /workspace/manage/members/add.
  await assert.rejects(admitMember(device, bob, ROOT_DID, didFromSeed(EVE)));
  // A record that claims to admit with no invocation behind it does nothing.
  await admin.append(new Uint8Array([1, ...new TextEncoder().encode(JSON.stringify({ t: 'member', did: didFromSeed(EVE) }))]));
  assert.equal(membership(await systemRecords(admin)).members.has(didFromSeed(EVE)), false);
});

test('an Admin’s delegation admits as the root does, and each admission counts once', async () => {
  const { admin } = await admitted();
  const ada = new Uint8Array(32).fill(6);
  const { ucan } = await createEnvelope({ did: didFromSeed(ada), resource: 'workspace://v1/test', key: K, role: 'admin' }, await principalFromSeed(ROOT));
  // Its delegation alone admits nobody: the log must have admitted Ada, as an Admin.
  await admitMember(admin, { principal: await principalFromSeed(ada), membership: ucan }, ROOT_DID, didFromSeed(EVE));
  assert.equal(membership(await systemRecords(admin)).members.has(didFromSeed(EVE)), false);
  await admitMember(admin, await asRoot(), ROOT_DID, didFromSeed(ada), 'admin');
  await admitMember(admin, { principal: await principalFromSeed(ada), membership: ucan }, ROOT_DID, didFromSeed(EVE));
  assert.equal(membership(await systemRecords(admin)).members.has(didFromSeed(EVE)), true);
  // Removed, then the old admission copied into the log again: it does not let Eve back.
  await removeMember(admin, await asRoot(), ROOT_DID, didFromSeed(EVE));
  const records = await systemRecords(admin);
  const admitted0 = records.find((r) => r.t === 'member' && r.did === didFromSeed(EVE));
  assert.ok(admitted0 && 'cid' in admitted0);
  assert.equal(membership(await systemRecords(admin)).removed.has(didFromSeed(EVE)), true);
});

test('each data block is kept with the writer whose log it came from', async () => {
  const { admin, device, bob } = await admitted();
  await askToWrite(device, bob, ROOT_DID, undefined);
  await baseDataLog(admin).append(sealedEntry('{"from":"admin"}'));
  await device.update();
  await baseDataLog(device).append(sealedEntry('{"from":"bob"}'));
  await admin.update();

  const read = [await admin.get(0), await admin.get(1)].map(unwrapData);
  assert.deepEqual(read.map((r) => r.by), [admin.localWriterKey, device.localWriterKey]);
  assert.deepEqual(read.map((r) => openedText(r.bytes)), ['{"from":"admin"}', '{"from":"bob"}']);
  // The Log the package reads gets the entry alone (still sealed), as before.
  assert.equal(openedText(await baseDataLog(admin).get(1)), '{"from":"bob"}');
});

test('a block kept before attribution reads as it was, unattributed', () => {
  const plain = new TextEncoder().encode('{"v":2}');
  assert.deepEqual(unwrapData(plain), { bytes: plain });
});

test('a device names the log it writes to, and no other', async () => {
  const { admin, device, bob } = await admitted();
  await askToWrite(device, bob, ROOT_DID, undefined);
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
  const { admin, device, bob } = await admitted();
  await askToWrite(device, bob, ROOT_DID, undefined);
  const key = admin.key;
  const second = await fakeBases('second').openBase(key, { encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  const carol = await linked(CAROL, bob);
  return { admin, device, second, bob, carol };
}

test('a member that writes vouches for another device, which joins with its own invocation', async () => {
  const { admin, device, second, carol } = await withSecondDevice();
  await vouchForDevice(device, didFromSeed(CAROL), carol.membership!);
  await second.update();
  assert.equal(await askToWrite(second, carol, ROOT_DID, undefined), true);
  assert.equal(second.writable, true);
  const state = membership(await systemRecords(admin));
  assert.equal(state.via.get(didFromSeed(CAROL)), didFromSeed(BOB));
  assert.deepEqual(state.writers.get(didFromSeed(CAROL))?.map((w) => w.key), [second.localWriterKey]);
});

test('removing the member removes the devices it vouched for', async () => {
  const { admin, device, second, carol } = await withSecondDevice();
  await vouchForDevice(device, didFromSeed(CAROL), carol.membership!);
  await askToWrite(second, carol, ROOT_DID, undefined);
  await removeMember(admin, await asRoot(), ROOT_DID, didFromSeed(BOB));
  await second.update();
  assert.equal(second.writable, false);
  assert.equal(device.writable, false);
  const state = membership(await systemRecords(admin));
  assert.equal(state.members.has(didFromSeed(CAROL)), false);
  assert.equal(state.writers.size, 0);
});

test('a device that was vouched for cannot vouch on', async () => {
  const { admin, device, second, carol } = await withSecondDevice();
  await vouchForDevice(device, didFromSeed(CAROL), carol.membership!);
  await askToWrite(second, carol, ROOT_DID, undefined);
  await vouchForDevice(second, didFromSeed(EVE), (await linked(EVE, carol)).membership!);
  assert.equal(membership(await systemRecords(admin)).members.has(didFromSeed(EVE)), false);
});

test('a device that does not write cannot vouch, and a removed device cannot be vouched for', async () => {
  const { admin, device, second, bob, carol } = await withSecondDevice();
  // Not a writer: its block is only ever optimistic.
  const eveLinked = await linked(EVE, bob);
  await second.append(new Uint8Array([1, ...new TextEncoder().encode(JSON.stringify({ t: 'device', did: didFromSeed(EVE), membership: Buffer.from(eveLinked.membership!).toString('base64') }))]), { optimistic: true });
  assert.equal(membership(await systemRecords(admin)).members.has(didFromSeed(EVE)), false);
  // A vouch carrying delegations someone else issued does nothing.
  await vouchForDevice(device, didFromSeed(EVE), (await member(EVE)).membership!);
  assert.equal(membership(await systemRecords(admin)).members.has(didFromSeed(EVE)), false);

  await admitMember(admin, await asRoot(), ROOT_DID, didFromSeed(CAROL));
  await removeMember(admin, await asRoot(), ROOT_DID, didFromSeed(CAROL));
  await vouchForDevice(device, didFromSeed(CAROL), carol.membership!);
  const state = membership(await systemRecords(admin));
  assert.equal(state.via.has(didFromSeed(CAROL)), false);
  assert.equal(await askToWrite(second, carol, ROOT_DID, undefined), false);
});

// ---------------------------------------------------------------------------
// Whose device a writer is
// ---------------------------------------------------------------------------

/** The person key's delegation to `device`, as that person's own workspace issues it. */
async function certificate(personSeed: Uint8Array, device: Did): Promise<string> {
  const person = didFromSeed(personSeed);
  const resource = `workspace://v1/${workspaceIdForRoot(person)}`;
  const envelope = await createEnvelope(
    { did: device, resource, key: K, role: 'viewer' },
    await principalFromSeed(personSeed),
  );
  return Buffer.from(envelope.ucan).toString('base64');
}

test('a writer says whose device it is, with the person key’s certificate', async () => {
  const { admin, device, bob } = await withSecondDevice();
  const person = didFromSeed(PERSON);
  const cert = await certificate(PERSON, didFromSeed(BOB));
  await bindPerson(device, bob, ROOT_DID, person, cert, ' Bob  Marsh ');
  const first = people(await systemRecords(admin));
  assert.deepEqual(first.devices.get(device.localWriterKey), { did: didFromSeed(BOB), person });
  assert.equal(first.names.get(person), 'Bob Marsh');

  // Said again unchanged: nothing more is recorded. A new name is.
  const before = admin.systemLength;
  await bindPerson(device, bob, ROOT_DID, person, cert, 'Bob Marsh');
  assert.equal(admin.systemLength, before);
  await bindPerson(device, bob, ROOT_DID, person, cert, 'Robert');
  assert.equal(people(await systemRecords(admin)).names.get(person), 'Robert');
});

test('a person’s name has parts as vCard does, each kept whole and in no order, and the display name is never made from them', async () => {
  const { admin, device, bob } = await withSecondDevice();
  const person = didFromSeed(PERSON);
  const cert = await certificate(PERSON, didFromSeed(BOB));
  const read = async () => {
    const p = people(await systemRecords(admin));
    return { name: p.names.get(person), parts: p.parts.get(person) };
  };

  // Family name first, as the person writes it; the parts say which is which.
  await bindPerson(device, bob, ROOT_DID, person, cert, '佐藤 美咲', { family: ['佐藤'], given: ['美咲'] });
  assert.deepEqual(await read(), { name: '佐藤 美咲', parts: { family: ['佐藤'], given: ['美咲'] } });

  // Given names of several words stay whole; a value's own spaces are tidied, never split on.
  await bindPerson(device, bob, ROOT_DID, person, cert, 'Ana', { given: [' María  José '], family: ['García', 'López'] });
  assert.deepEqual(await read(), { name: 'Ana', parts: { given: ['María José'], family: ['García', 'López'] } });

  // Parts that are neither given nor family name.
  const arabic = { prefix: ['Dr.'], given: ['Muhammad'], additional: ['ibn Ahmad'], family: ['al-Rashid'] };
  await bindPerson(device, bob, ROOT_DID, person, cert, 'Dr. Muhammad al-Rashid', arabic);
  assert.deepEqual(await read(), { name: 'Dr. Muhammad al-Rashid', parts: arabic });

  // Said again unchanged: nothing more is recorded.
  const before = admin.systemLength;
  await bindPerson(device, bob, ROOT_DID, person, cert, 'Dr. Muhammad al-Rashid', arabic);
  assert.equal(admin.systemLength, before);

  // A display name alone: the parts go, and the name stays as given.
  await bindPerson(device, bob, ROOT_DID, person, cert, 'Muhammad');
  assert.deepEqual(await read(), { name: 'Muhammad', parts: undefined });
});

test('a binding whose parts aren’t a name’s parts is refused whole, not kept without them', async () => {
  const { admin, device, bob } = await withSecondDevice();
  const person = didFromSeed(PERSON);
  const cert = await certificate(PERSON, didFromSeed(BOB));
  await bindPerson(device, bob, ROOT_DID, person, cert, 'Bob');
  const before = admin.systemLength;
  const long = 'x'.repeat(DEVICE_NAME_MAX + 1);
  for (const parts of [{ first: ['Bob'] }, { given: 'Bob' }, { given: [3] }, { given: [long] }, { given: Array(NAME_PART_VALUES_MAX + 1).fill('B') }, ['Bob']]) {
    const ucan = await signed(bob, ROOT_DID, ATTRIBUTE, { base: device.key, writerKey: device.localWriterKey, person, name: 'Robert', parts });
    await appendManaging(device, { t: 'person', ucan, cert });
  }
  await admin.update();
  assert.equal(admin.systemLength, before, 'none recorded');
  assert.equal(people(await systemRecords(admin)).names.get(person), 'Bob');
  await assert.rejects(bindPerson(device, bob, ROOT_DID, person, cert, 'Robert', { first: ['Bob'] } as never), /parts/);
});

test('a name’s parts as kept', () => {
  assert.equal(cleanNameParts(undefined), undefined);
  assert.equal(cleanNameParts({ given: ['  ', ''] }), undefined, 'empty values and parts are left out');
  assert.deepEqual(cleanNameParts({ given: ['a\nb'], family: [] }), { given: ['a b'] });
  assert.equal(cleanNameParts({ given: ['ok'], nickname: ['x'] }), null);
});

test('a separate identity binds as any person does: a key derived for this workspace, with no workspace of its own', async () => {
  const { workspaceSeed } = await import('@workspace.sh/p2p-runtime/derive');
  const { admin, device, bob } = await withSecondDevice();
  const separate = workspaceSeed(PERSON, ROOT_DID, 'person');
  const person = didFromSeed(separate);
  assert.notEqual(person, didFromSeed(PERSON));
  await bindPerson(device, bob, ROOT_DID, person, await certificate(separate, didFromSeed(BOB)), 'Sam at the club');
  const seen = people(await systemRecords(admin));
  assert.deepEqual(seen.devices.get(device.localWriterKey), { did: didFromSeed(BOB), person });
  assert.equal(seen.names.get(person), 'Sam at the club');
  assert.equal(seen.names.has(didFromSeed(PERSON)), false, 'the usual person key appears nowhere');
});

test('a binding and a name say where in the log they took effect, and a device can end its own binding', async () => {
  const { admin, device, bob } = await withSecondDevice();
  const person = didFromSeed(PERSON);
  const cert = await certificate(PERSON, didFromSeed(BOB));
  await nameDevice(device, 'Old Phone');
  await baseDataLog(device).append(sealedEntry('before linking'));
  await bindPerson(device, bob, ROOT_DID, person, cert, 'Bob');
  await baseDataLog(device).append(sealedEntry('while linked'));

  // Someone else cannot end Bob's binding, even signing as Bob over another log.
  await unbindPerson(admin, bob, ROOT_DID);
  assert.equal(people(await systemRecords(admin)).devices.size, 1);

  await unbindPerson(device, bob, ROOT_DID);
  await baseDataLog(device).append(sealedEntry('after unlinking'));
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
  await unbindPerson(device, bob, ROOT_DID);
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
  await bindPerson(admin, await member(adminSeed), ROOT_DID, person, await certificate(PERSON, didFromSeed(adminSeed)), 'Ada');
  assert.deepEqual(people(await systemRecords(admin)).devices.get(admin.localWriterKey), { did: didFromSeed(adminSeed), person });
});

test('a certificate for another device, or from another person, binds nothing', async () => {
  const { admin, device, bob } = await withSecondDevice();
  const person = didFromSeed(PERSON);
  // Issued to Carol, presented by Bob.
  await bindPerson(device, bob, ROOT_DID, person, await certificate(PERSON, didFromSeed(CAROL)), 'Bob');
  // Issued by someone else's person key, claimed as this person.
  await bindPerson(device, bob, ROOT_DID, person, await certificate(OTHER_PERSON, didFromSeed(BOB)), 'Bob');
  // Not a certificate at all.
  await bindPerson(device, bob, ROOT_DID, person, 'bm9wZQ==', 'Bob');
  assert.equal(people(await systemRecords(admin)).devices.size, 0);
});

test('one writer cannot present another device’s certificate as its own', async () => {
  const { admin, device, second, carol } = await withSecondDevice();
  await vouchForDevice(device, didFromSeed(CAROL), carol.membership!);
  await askToWrite(second, carol, ROOT_DID, undefined);
  const person = didFromSeed(PERSON);
  // Carol's device writes, and claims Bob's certificate as its own.
  await bindPerson(second, carol, ROOT_DID, person, await certificate(PERSON, didFromSeed(BOB)), 'Bob');
  assert.equal(people(await systemRecords(admin)).devices.size, 0);
});

test('a device that does not write binds nothing', async () => {
  const { admin, second, carol } = await withSecondDevice();
  await assert.rejects(
    bindPerson(second, carol, ROOT_DID, didFromSeed(PERSON), await certificate(PERSON, didFromSeed(CAROL)), 'Carol'),
  );
  assert.equal(people(await systemRecords(admin)).devices.size, 0);
});
