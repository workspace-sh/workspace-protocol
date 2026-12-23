// Content keys (src/keys.ts, the `key` record in src/base.ts; workspace-protocol#186):
// minted and given in the log, opened on each device, and what a block sealed
// under one reads as to a device that holds it and to one that doesn't.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import b4a from 'b4a';
import { didFromSeed, keyPairFromSeed } from '@workspace.sh/p2p-runtime';

import { ROOT, ROOT_DID, asRoot, member } from './signers.ts';

import { admitMember, appendKey, boxedTo, keyRecords, membership, removeMember, setRole, systemRecords, workspaceApply } from '../src/base.ts';
import { keyForWrite } from '../src/access.ts';
import { boxTo, keyId, openBlock, openKeyring, ROOT_SCOPE, sealBlock, Keyring } from '../src/keys.ts';
import { fakeBases } from './fake-base.ts';

const K = new Uint8Array(32).fill(9);
const BOB = new Uint8Array(32).fill(2);
const CAROL = new Uint8Array(32).fill(4);
const bob = didFromSeed(BOB);
const carol = didFromSeed(CAROL);
const self = (seed: Uint8Array) => ({ did: didFromSeed(seed), secretKey: keyPairFromSeed(seed).secretKey });
const contentKey = (n: number) => new Uint8Array(32).fill(n);
const ref = (key: Uint8Array, epoch = 0) => ({ scope: ROOT_SCOPE, epoch, id: keyId(key) });

async function workspaceWithBob(role: 'editor' | 'viewer' = 'editor') {
  let key = '';
  const admin = await fakeBases('admin').createBase({ encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  key = admin.key;
  const device = await fakeBases('bob').openBase(key, { encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  await admitMember(admin, await asRoot(), ROOT_DID, bob, role);
  return { admin, device };
}

test('the root key is minted in the log, and every device builds the same keyring from it', async () => {
  const { admin, device } = await workspaceWithBob();
  const key = contentKey(11);
  await appendKey(admin, await asRoot(), ROOT_DID, ref(key), [boxTo(key, ROOT_DID), boxTo(key, bob)], true);
  await device.update();

  const there = keyRecords(await systemRecords(admin));
  const here = keyRecords(await systemRecords(device));
  assert.equal(there.length, 1);
  assert.deepEqual(here, there, 'the same records on both devices');

  const rootRing = openKeyring(there, [self(ROOT)]);
  const bobRing = openKeyring(here, [self(BOB)]);
  assert.deepEqual(rootRing.current(ROOT_SCOPE), bobRing.current(ROOT_SCOPE));
  assert.ok(b4a.equals(bobRing.current(ROOT_SCOPE)!.key, key));
  // A device with no box opens nothing.
  assert.equal(openKeyring(here, [self(CAROL)]).size, 0);
});

test('a key given later reaches a member admitted after it was minted', async () => {
  const { admin, device } = await workspaceWithBob();
  const key = contentKey(12);
  await appendKey(admin, await asRoot(), ROOT_DID, ref(key), [boxTo(key, ROOT_DID)], true);
  await admitMember(admin, await asRoot(), ROOT_DID, carol);
  await appendKey(admin, await asRoot(), ROOT_DID, ref(key), [boxTo(key, carol)], false);
  await device.update();
  const ring = openKeyring(keyRecords(await systemRecords(device)), [self(CAROL)]);
  assert.ok(b4a.equals(ring.current(ROOT_SCOPE)!.key, key));

  // Giving a key nobody minted records nothing, and a member's box for someone who isn't a member neither.
  const before = keyRecords(await systemRecords(admin)).length;
  const stray = contentKey(13);
  await appendKey(admin, await asRoot(), ROOT_DID, ref(stray), [boxTo(stray, carol)], false);
  await appendKey(device, await member(BOB), ROOT_DID, ref(key), [boxTo(key, didFromSeed(new Uint8Array(32).fill(99)))], false);
  await admin.update();
  assert.equal(keyRecords(await systemRecords(admin)).length, before);
  // A box from a member, for a member, is taken; one its giver already gave is not kept twice (#192 review, 10).
  await appendKey(device, await member(BOB), ROOT_DID, ref(key), [boxTo(key, didFromSeed(BOB))], false);
  await admin.update();
  assert.equal(keyRecords(await systemRecords(admin)).length, before + 1);
  await appendKey(device, await member(BOB), ROOT_DID, ref(key), [boxTo(key, didFromSeed(BOB))], false);
  await appendKey(admin, await asRoot(), ROOT_DID, ref(key), [boxTo(key, carol)], false);
  await admin.update();
  assert.equal(keyRecords(await systemRecords(admin)).length, before + 1);
});

test('a Viewer mints no key: its grant cannot sign one, and a demoted editor’s still can, but the log refuses it', async () => {
  const { admin, device } = await workspaceWithBob('viewer');
  const key = contentKey(14);
  await assert.rejects(appendKey(device, await member(BOB, 'viewer'), ROOT_DID, ref(key), [boxTo(key, bob)], true), /may not/);

  // An editor's grant covers minting; once the log makes it a Viewer, its key record is refused everywhere.
  const editor = await workspaceWithBob('editor');
  await setRole(editor.admin, await asRoot(), ROOT_DID, bob, 'viewer');
  await editor.device.update();
  await appendKey(editor.device, await member(BOB, 'editor'), ROOT_DID, ref(key), [boxTo(key, bob)], true);
  await editor.admin.update();
  await editor.device.update();
  assert.equal(keyRecords(await systemRecords(editor.admin)).length, 0);
  assert.equal(keyRecords(await systemRecords(editor.device)).length, 0);
  assert.equal(keyRecords(await systemRecords(admin)).length, 0);
});

test('two keys minted at the same epoch: every device seals under the same one, and reads both', async () => {
  const { admin, device } = await workspaceWithBob();
  const a = contentKey(21);
  const b = contentKey(22);
  await appendKey(admin, await asRoot(), ROOT_DID, ref(a), [boxTo(a, ROOT_DID), boxTo(a, bob)], true);
  await appendKey(admin, await asRoot(), ROOT_DID, ref(b), [boxTo(b, ROOT_DID), boxTo(b, bob)], true);
  await device.update();
  const rootRing = openKeyring(keyRecords(await systemRecords(admin)), [self(ROOT)]);
  const bobRing = openKeyring(keyRecords(await systemRecords(device)), [self(BOB)]);
  const lowest = [keyId(a), keyId(b)].sort()[0];
  assert.equal(rootRing.current(ROOT_SCOPE)!.ref.id, lowest);
  assert.equal(bobRing.current(ROOT_SCOPE)!.ref.id, lowest);
  // Either key's blocks still open.
  for (const k of [a, b]) {
    const entry = b4a.from(`{"under":"${keyId(k)}"}`);
    assert.ok(b4a.equals(openBlock(sealBlock(entry, ref(k), k), bobRing)!, entry));
  }
  // A later epoch is used over a lower id.
  const c = contentKey(23);
  await appendKey(admin, await asRoot(), ROOT_DID, ref(c, 1), [boxTo(c, bob)], true);
  await device.update();
  assert.equal(openKeyring(keyRecords(await systemRecords(device)), [self(BOB)]).current(ROOT_SCOPE)!.ref.epoch, 1);
});

test('a block sealed under a key this device lacks reads as unreadable, never as its bytes', () => {
  const key = contentKey(31);
  const entry = b4a.from('{"path":"notes/plan.md","text":"secret"}');
  const block = sealBlock(entry, ref(key), key);
  assert.equal(b4a.indexOf(block, b4a.from('secret')), -1, 'nothing of the entry is in the clear');
  const holder = new Keyring();
  holder.add(ref(key), key);
  assert.ok(b4a.equals(openBlock(block, holder)!, entry));
  assert.equal(openBlock(block, new Keyring()), null);
  // A key with the right id but other bytes can't be planted: the ring checks the id when it opens a box.
  const forged = [{ ...ref(key), by: ROOT_DID, cid: 'x', sealedBy: [boxTo(contentKey(32), bob)] }];
  assert.equal(openKeyring(forged, [self(BOB)]).size, 0);
  // Not a sealed block at all: an entry from before content keys, or a damaged one.
  assert.equal(openBlock(entry, holder), null);
  assert.equal(openBlock(block.subarray(0, 8), holder), null);
});

test('a key is minted only at the next epoch for its scope, or at the newest one when two devices mint at once', async () => {
  const { admin, device } = await workspaceWithBob();
  const bobSigns = await member(BOB, 'editor');
  const first = contentKey(41);
  await appendKey(admin, await asRoot(), ROOT_DID, ref(first), [boxTo(first, ROOT_DID), boxTo(first, bob)], true);
  await device.update();
  // Further ahead than the next epoch: refused, however far.
  for (const epoch of [2, Number.MAX_SAFE_INTEGER]) {
    const ahead = contentKey(42);
    await appendKey(device, bobSigns, ROOT_DID, ref(ahead, epoch), [boxTo(ahead, bob)], true);
  }
  // The next epoch, then another key at it as a second device minting at once makes: both taken.
  const next = contentKey(43);
  const alongside = contentKey(44);
  await appendKey(device, bobSigns, ROOT_DID, ref(next, 1), [boxTo(next, ROOT_DID), boxTo(next, bob)], true);
  await appendKey(admin, await asRoot(), ROOT_DID, ref(alongside, 1), [boxTo(alongside, ROOT_DID), boxTo(alongside, bob)], true);
  await admin.update();
  await device.update();
  for (const base of [admin, device]) {
    assert.deepEqual(keyRecords(await systemRecords(base)).map((r) => r.epoch).sort(), [0, 1, 1]);
  }
  const lowest = [keyId(next), keyId(alongside)].sort()[0];
  assert.equal(openKeyring(keyRecords(await systemRecords(admin)), [self(ROOT)]).current(ROOT_SCOPE)!.ref.id, lowest);
  assert.equal(openKeyring(keyRecords(await systemRecords(device)), [self(BOB)]).current(ROOT_SCOPE)!.ref.id, lowest);
});

test('a rotation whose new key the log refuses fails, rather than writing on under the old key', async () => {
  const { admin, device } = await workspaceWithBob();
  const key = contentKey(51);
  await admitMember(admin, await asRoot(), ROOT_DID, carol, 'editor');
  await appendKey(admin, await asRoot(), ROOT_DID, ref(key), [boxTo(key, ROOT_DID), boxTo(key, bob), boxTo(key, carol)], true);
  // Carol leaves, so the next write needs a new epoch; Bob, made a Viewer, may no longer mint it, though his grant still signs.
  await removeMember(admin, await asRoot(), ROOT_DID, carol);
  await setRole(admin, await asRoot(), ROOT_DID, bob, 'viewer');
  await device.update();
  let n = 60;
  const actor = { base: device, signer: await member(BOB, 'editor'), rootDid: ROOT_DID, selves: [self(BOB)], random: () => contentKey(n++) };
  await assert.rejects(keyForWrite(actor, []), /didn’t take the new key/);
  // The Owner's own rotation takes.
  const owner = { base: admin, signer: await asRoot(), rootDid: ROOT_DID, selves: [self(ROOT)], random: () => contentKey(n++) };
  assert.equal((await keyForWrite(owner, []))!.ref.epoch, 1);
});

test('a box that opens to another key never shuts out one that opens, and each giver adds one box per recipient', async () => {
  const { admin, device: viewer } = await workspaceWithBob('viewer');
  const key = contentKey(71);
  await appendKey(admin, await asRoot(), ROOT_DID, ref(key), [boxTo(key, ROOT_DID), boxTo(key, bob)], true);
  await viewer.update();
  await admitMember(admin, await asRoot(), ROOT_DID, carol, 'editor');
  await viewer.update();
  // The Viewer gives Carol a box first, and it opens to another key.
  const bobSigns = await member(BOB, 'viewer');
  await appendKey(viewer, bobSigns, ROOT_DID, ref(key), [boxTo(contentKey(72), carol)], false);
  await admin.update();
  let records = await systemRecords(admin);
  // The Owner doesn't count it as given; the Viewer, giving no more itself, does.
  assert.equal(boxedTo(records, membership(records), ROOT_DID, ref(key), ROOT_DID).has(carol), false);
  assert.equal(boxedTo(records, membership(records), ROOT_DID, ref(key), bob).has(carol), true);
  // The Owner's box is kept, and Carol opens the key.
  await appendKey(admin, await asRoot(), ROOT_DID, ref(key), [boxTo(key, carol)], false);
  // The same giver again, for the same recipient, adds nothing.
  await appendKey(viewer, bobSigns, ROOT_DID, ref(key), [boxTo(contentKey(73), carol)], false);
  await viewer.update();
  await admin.update();
  for (const base of [admin, viewer]) {
    records = await systemRecords(base);
    assert.equal(keyRecords(records).length, 3, 'the mint, the Viewer’s box, the Owner’s box');
    const ring = openKeyring(keyRecords(records), [self(CAROL)]);
    assert.ok(b4a.equals(ring.current(ROOT_SCOPE)!.key, key));
  }
});
