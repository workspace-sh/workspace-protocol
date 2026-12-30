// A path's editors' key (src/editors.ts, and the `key` records in base.ts):
// who is given it, who may give it, and that whoever stops editing there opens
// nothing sealed after.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import b4a from 'b4a';
import { didFromSeed, keyPairFromSeed, type MultiLog } from '@workspace.sh/p2p-runtime';
import { decodeDelivery } from '@workspace.sh/portable-bootstrap';
import { principalFromSeed } from '@workspace.sh/ucan-boundary';

import { moveShared, shareWithMember, unshareWithMember, type Actor } from '../src/access.ts';
import { admitMember, appendKey, askToWrite, baseDataLog, keyRecords, membership, removeMember, setRole, systemRecords, unwrapData, vouchForDevice, workspaceApply, type Role, type Signer } from '../src/base.ts';
import { editorKeysToGive, editorsKey, editorsScope } from '../src/editors.ts';
import { boxTo, boxUnder, keyId, openBlock, openKeyring, ROOT_SCOPE, sealBlock, type KeyBox } from '../src/keys.ts';
import { asRoot, linked, member, ROOT, ROOT_DID } from './signers.ts';
import { fakeBases } from './fake-base.ts';

const K0 = new Uint8Array(32).fill(9);
const seedOf = (n: number) => new Uint8Array(32).fill(n);
const [BOB, CAROL, DAVE, ERIN] = [2, 4, 5, 6].map(seedOf) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
const FORM = 'Clients/Intake.table';
let n = 0;
const random = (len: number) => {
  n++;
  return new Uint8Array(len).map((_, i) => (n * 31 + i * 7) % 256);
};
const self = (seed: Uint8Array) => ({ did: didFromSeed(seed), secretKey: keyPairFromSeed(seed).secretKey });
const text = (s: string) => b4a.from(JSON.stringify({ s }));

async function workspace() {
  let key = '';
  const admin = await fakeBases(`admin${++n}`).createBase({ encryptionKey: K0, apply: workspaceApply(() => key, ROOT_DID) });
  key = admin.key;
  const root: Actor = { base: admin, signer: await asRoot(), rootDid: ROOT_DID, selves: [self(ROOT)], random };
  const rootKey = random(32);
  const rootRef = { scope: ROOT_SCOPE, epoch: 0, id: keyId(rootKey) };
  await appendKey(admin, root.signer, ROOT_DID, rootRef, [boxTo(rootKey, ROOT_DID)], true);
  /** A member of the whole workspace on a device of its own, writing where its role does. */
  const join = async (seed: Uint8Array, role: Role): Promise<Actor> => {
    await admitMember(admin, root.signer, ROOT_DID, didFromSeed(seed), role);
    await appendKey(admin, root.signer, ROOT_DID, rootRef, [boxTo(rootKey, didFromSeed(seed))], false);
    return device(seed, await member(seed, role));
  };
  const device = async (seed: Uint8Array, signer: Signer): Promise<Actor> => {
    const base = await fakeBases(`${didFromSeed(seed)}${n}`).openBase(key, { encryptionKey: K0, apply: workspaceApply(() => key, ROOT_DID) });
    await askToWrite(base, signer, ROOT_DID, undefined);
    return { base, signer, rootDid: ROOT_DID, selves: [self(seed)], random };
  };
  const sharer = { k0: K0, resource: 'workspace://v1/test', issuer: await principalFromSeed(ROOT), membership: null };
  return { admin, root, rootKey, rootRef, join, device, sharer };
}

async function hold(actor: Actor, s: string, path = FORM): Promise<void> {
  const { ref, key } = await editorsKey(actor, path);
  await baseDataLog(actor.base).append(sealBlock(text(s), ref, key, [path]));
}

const ringOf = async (base: MultiLog, seed: Uint8Array) => openKeyring(keyRecords(await systemRecords(base)), [self(seed)]);

async function reads(base: MultiLog, seed: Uint8Array): Promise<Array<string | null>> {
  await base.update();
  const ring = await ringOf(base, seed);
  const out: Array<string | null> = [];
  for (let i = 0; i < base.length; i++) {
    const opened = openBlock(unwrapData(await base.get(i)).bytes, ring);
    out.push(opened === null ? null : (JSON.parse(b4a.toString(opened)) as { s: string }).s);
  }
  return out;
}

/** What a device of `actor`'s does as it sees the log: give each editors' key it holds to those who lack it. */
async function give(actor: Actor): Promise<number> {
  await actor.base.update();
  const records = await systemRecords(actor.base);
  const due = editorKeysToGive(membership(records), records, openKeyring(keyRecords(records), actor.selves), ROOT_DID);
  for (const { ref, box } of due) await appendKey(actor.base, actor.signer, ROOT_DID, ref, [box()], false);
  return due.length;
}

test('what is sealed to a path’s editors opens for them and the Owner, and not for a viewer who reads all the rest', async () => {
  const w = await workspace();
  const bob = await w.join(BOB, 'editor');
  await w.join(CAROL, 'viewer');
  await w.join(DAVE, 'manager');
  await hold(bob, 'held');
  await baseDataLog(w.admin).append(sealBlock(text('row'), w.rootRef, w.rootKey, [FORM]));
  assert.deepEqual(await reads(w.admin, ROOT), ['held', 'row']);
  assert.deepEqual(await reads(w.admin, BOB), ['held', 'row']);
  assert.deepEqual(await reads(w.admin, DAVE), ['held', 'row']);
  assert.deepEqual(await reads(w.admin, CAROL), [null, 'row']);
  // The same key again while nobody has left.
  const epoch = (await editorsKey(w.root, FORM)).ref;
  assert.deepEqual((await editorsKey(bob, FORM)).ref, epoch);
  assert.equal(epoch.epoch, 0);
});

for (const [how, leave] of [
  ['is removed', (w: Awaited<ReturnType<typeof workspace>>, did: string) => removeMember(w.admin, w.root.signer, ROOT_DID, did as `did:key:${string}`)],
  ['becomes a viewer', (w: Awaited<ReturnType<typeof workspace>>, did: string) => setRole(w.admin, w.root.signer, ROOT_DID, did as `did:key:${string}`, 'viewer')],
] as const) {
  test(`once an editor ${how}, what is held after is under a key it was never given`, async () => {
    const w = await workspace();
    const bob = await w.join(BOB, 'editor');
    const dave = await w.join(DAVE, 'editor');
    await hold(bob, 'before');
    await leave(w, didFromSeed(BOB));
    await hold(dave, 'after');
    await hold(w.root, 'and after');
    assert.deepEqual(await reads(w.admin, BOB), ['before', null, null]);
    assert.deepEqual(await reads(w.admin, DAVE), ['before', 'after', 'and after']);
    assert.equal((await editorsKey(dave, FORM)).ref.epoch, 1, 'one new key, not one for each that is held');
    // Nor can it get one: it holds the first key still, and the log takes no box for it, nor one from it.
    await assert.rejects(editorsKey(bob, FORM));
    const { ref, key } = await editorsKey(dave, FORM);
    await appendKey(dave.base, dave.signer, ROOT_DID, ref, [boxTo(key, didFromSeed(BOB))], false);
    assert.deepEqual((await reads(w.admin, BOB)).slice(1), [null, null]);
    // It gives nobody the one it has: an editor who took a box from it for the key itself would never be given that.
    await w.join(ERIN, 'editor');
    const given = async () => keyRecords(await systemRecords(w.admin)).filter((r) => r.scope.kind === 'editors').length;
    const before = await given();
    const first = (await ringOf(w.admin, BOB)).all(editorsScope(FORM))[0]!;
    await appendKey(bob.base, bob.signer, ROOT_DID, first.ref, [boxTo(random(32), didFromSeed(ERIN))], false).catch(() => {});
    assert.equal(await given(), before);
  });
}

test('a device an editor linked holds the key, and stops with its editor', async () => {
  const w = await workspace();
  const bob = await w.join(BOB, 'editor');
  const phone = await linked(ERIN, bob.signer);
  await vouchForDevice(bob.base, didFromSeed(ERIN), phone.membership!);
  await hold(w.root, 'before');
  assert.deepEqual(await reads(w.admin, ERIN), ['before']);
  await removeMember(w.admin, w.root.signer, ROOT_DID, didFromSeed(BOB));
  await hold(w.root, 'after');
  assert.deepEqual(await reads(w.admin, ERIN), ['before', null]);
});

test('someone made an editor is given every key there has been, by an editor who holds them, and a viewer gives nobody any', async () => {
  const w = await workspace();
  const bob = await w.join(BOB, 'editor');
  const carol = await w.join(CAROL, 'viewer');
  await hold(bob, 'one');
  await w.join(ERIN, 'editor');
  assert.equal(await give(bob), 1);
  await removeMember(w.admin, w.root.signer, ROOT_DID, didFromSeed(ERIN));
  await hold(bob, 'two');
  assert.equal(await give(bob), 0, 'nobody lacks one');
  assert.deepEqual(await reads(w.admin, CAROL), [null, null]);
  await setRole(w.admin, w.root.signer, ROOT_DID, didFromSeed(CAROL), 'editor');
  assert.equal(await give(carol), 0, 'it has none to give');
  assert.equal(await give(bob), 2);
  assert.deepEqual(await reads(w.admin, CAROL), ['one', 'two']);
});

test('the log takes an editors’ key only from someone who edits there, for those who do, and never under another key', async () => {
  const w = await workspace();
  const bob = await w.join(BOB, 'editor');
  const carol = await w.join(CAROL, 'viewer');
  const tries = async (by: Actor, boxes: (key: Uint8Array) => KeyBox[]) => {
    const key = random(32);
    await appendKey(by.base, by.signer, ROOT_DID, { scope: editorsScope(FORM), epoch: 0, id: keyId(key) }, boxes(key), true).catch(() => {});
    await w.admin.update();
    return keyRecords(await systemRecords(w.admin)).some((r) => r.id === keyId(key));
  };
  assert.equal(await tries(bob, (k) => [boxTo(k, didFromSeed(BOB)), boxTo(k, didFromSeed(CAROL))]), false, 'boxed to a viewer');
  assert.equal(await tries(bob, (k) => [boxUnder(k, w.rootRef, w.rootKey)]), false, 'under the key every reader holds');
  assert.equal(await tries(carol, (k) => [boxTo(k, ROOT_DID)]), false, 'from a viewer');
  assert.equal(await tries(bob, (k) => [boxTo(k, didFromSeed(BOB)), boxTo(k, ROOT_DID)]), true);
});

test('an editor of one folder holds the editors’ keys there and no others', async () => {
  const w = await workspace();
  await admitMember(w.admin, w.root.signer, ROOT_DID, didFromSeed(BOB), 'editor', undefined, { scoped: true });
  await shareWithMember(w.root, { path: 'Clients/', did: didFromSeed(BOB), role: 'editor', ...w.sharer });
  const grant = membership(await systemRecords(w.admin)).grants.at(-1)!;
  const bob = await w.device(BOB, { principal: await principalFromSeed(BOB), membership: decodeDelivery(b4a.from(grant.envelope, 'base64'))!.ucan });
  await hold(w.root, 'theirs');
  await hold(w.root, 'not theirs', 'Staff.table');
  await hold(bob, 'from them');
  assert.deepEqual(await reads(w.admin, BOB), ['theirs', null, 'from them']);
  await assert.rejects(editorsKey(bob, 'Staff.table'), /only someone who edits/);
  // Taken back, it opens nothing held after.
  await unshareWithMember(w.root, { path: 'Clients/', did: didFromSeed(BOB) });
  await hold(w.root, 'later');
  assert.equal((await reads(w.admin, BOB)).at(-1), null);
});

test('a shared folder that moves takes its editors’ keys with it', async () => {
  const w = await workspace();
  await w.join(DAVE, 'viewer');
  await shareWithMember(w.root, { path: 'Clients/', did: didFromSeed(DAVE), role: 'editor', ...w.sharer });
  await hold(w.root, 'waiting');
  const { ref } = await editorsKey(w.root, FORM);
  await moveShared(w.root, { from: 'Clients/', to: 'Archive/Clients/', ...w.sharer });
  const moved = (await ringOf(w.admin, DAVE)).current(editorsScope('Archive/Clients/Intake.table'));
  assert.equal(moved?.ref.id, ref.id);
});
