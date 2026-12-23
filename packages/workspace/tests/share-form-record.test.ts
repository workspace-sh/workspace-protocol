// A form link in the workspace's log: what the record holds, and what a later
// record may change (docs/network/live-share.md, "Forms").

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { didFromSeed, keyPairFromSeed } from '@workspace.sh/p2p-runtime';
import { principalFromSeed } from '@workspace.sh/portable-bootstrap';

import { boxTo } from '../src/keys.ts';
import { formMeetOf } from '../src/share/link.ts';
import { admitMember, askToWrite, recordShare, recordUnshare, systemRecords, workspaceApply, type Signer } from '../src/base.ts';
import { issueFormGrant } from '../src/share/form-grant.ts';
import { fakeBases } from './fake-base.ts';
import { asRoot, member, ROOT_DID } from './signers.ts';

const K = new Uint8Array(32).fill(9);
const ANN = new Uint8Array(32).fill(2);
const BEN = new Uint8Array(32).fill(3);
const LINK_KEY = didFromSeed(new Uint8Array(32).fill(5));
/** The link's own host key's seed (workspace-protocol#213), and another link's. */
const HOST = new Uint8Array(32).fill(6);
const OTHER_HOST = new Uint8Array(32).fill(7);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
/** The grant Ann makes, from the link's host key; its own checks are in share-form.test.ts. */
const grantFrom = async (seed: Uint8Array, host: Uint8Array = HOST) =>
  Buffer.from(
    await issueFormGrant({
      member: await principalFromSeed(seed),
      membership: (await member(seed)).membership!,
      rootDid: ROOT_DID,
      host: await principalFromSeed(host),
      guest: LINK_KEY,
      share: 'f1',
      expiresAt: null,
    }),
  ).toString('base64');
const FORM = {
  id: 'f1',
  scope: { kind: 'file' as const, path: 'Intake.table', view: 'view-1' },
  access: 'form' as const,
  expiresAt: null,
  guest: LINK_KEY,
  updatedAt: 1,
  meet: hex(formMeetOf(keyPairFromSeed(HOST).publicKey)),
  grant: await grantFrom(ANN),
  hostDid: didFromSeed(HOST),
  hostBoxes: [boxTo(HOST, didFromSeed(ANN))],
};

async function workspace() {
  let key = '';
  const admin = await fakeBases('admin').createBase({ encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  key = admin.key;
  const join = async (name: string, seed: Uint8Array): Promise<[typeof admin, Signer]> => {
    const base = await fakeBases(name).openBase(key, { encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
    await admitMember(admin, await asRoot(), ROOT_DID, didFromSeed(seed));
    await base.update();
    const signer = await member(seed);
    assert.equal(await askToWrite(base, signer, ROOT_DID, undefined), true);
    return [base, signer];
  };
  const [annBase, ann] = await join('ann', ANN);
  const [benBase, ben] = await join('ben', BEN);
  const now = async () => {
    const last = (await systemRecords(admin)).filter((r) => (r.t === 'share' || r.t === 'unshare') && r.id === 'f1').at(-1);
    return last?.t === 'share' ? { path: last.scope.path, view: last.scope.view, access: last.access, madeBy: last.madeBy, guest: last.guest } : (last?.t ?? null);
  };
  return { admin, annBase, ann, benBase, ben, now };
}

test('a form link is recorded with its table and view; any member moves it, and changes nothing else', async () => {
  const { annBase, ann, benBase, ben, now, admin } = await workspace();
  await recordShare(annBase, ann, ROOT_DID, FORM);
  const made = { path: 'Intake.table', view: 'view-1', access: 'form', madeBy: didFromSeed(ANN), guest: FORM.guest };
  assert.deepEqual(await now(), made);

  // Ben's device renamed the table. It is still Ann's link.
  await recordShare(benBase, ben, ROOT_DID, { ...FORM, scope: { ...FORM.scope, path: 'Archive/Intake.table' }, updatedAt: 2 });
  assert.deepEqual(await now(), { ...made, path: 'Archive/Intake.table' });

  const moved = { ...FORM, scope: { ...FORM.scope, path: 'Salaries.table' }, updatedAt: 3 };
  const count = (await systemRecords(admin)).length;
  for (const other of [
    { ...moved, scope: { ...moved.scope, view: 'view-2' } },
    { ...moved, guest: didFromSeed(BEN) },
    { ...moved, meet: 'cd'.repeat(32) },
    { ...moved, grant: await grantFrom(BEN, OTHER_HOST) },
    { ...moved, hostDid: didFromSeed(OTHER_HOST) },
    { ...moved, expiresAt: 5 },
    { ...moved, access: 'view' as const },
    { ...moved, access: 'edit' as const },
    { ...FORM, scope: { ...FORM.scope, path: 'Archive/Intake.table' }, updatedAt: 4 },
  ]) {
    await recordShare(benBase, ben, ROOT_DID, other);
  }
  assert.equal((await systemRecords(admin)).length, count, 'none of it is recorded');

  // Only who made it turns it off, though Ben moved it last. Then it stays off.
  await recordUnshare(benBase, ben, ROOT_DID, 'f1', 5);
  assert.deepEqual(await now(), { ...made, path: 'Archive/Intake.table' });
  await recordUnshare(annBase, ann, ROOT_DID, 'f1', 6);
  assert.equal(await now(), 'unshare');
  await recordShare(benBase, ben, ROOT_DID, moved);
  assert.equal(await now(), 'unshare');
});

test('a form record a member couldn’t serve, or that covers more than one table, is not one', async () => {
  const { annBase, ann, now } = await workspace();
  const { meet: _m, ...noMeet } = FORM;
  const { grant: _g, ...noGrant } = FORM;
  const { hostDid: _h, ...noHost } = FORM;
  const { hostBoxes: _b, ...noBoxes } = FORM;
  for (const bad of [
    noMeet,
    noGrant,
    { ...FORM, scope: { kind: 'file' as const, path: 'Intake.table' } },
    { ...FORM, scope: { ...FORM.scope, view: '' } },
    { ...FORM, scope: { ...FORM.scope, kind: 'folder' as const } },
    { ...FORM, scope: { ...FORM.scope, path: '' } },
    { ...FORM, scope: { ...FORM.scope, path: '../elsewhere.table' } },
    { ...FORM, scope: { ...FORM.scope, path: '.workspace/keys' } },
    { ...FORM, grant: await grantFrom(ANN, OTHER_HOST) }, // not from the link's own key
    noHost,
    noBoxes,
    { ...FORM, hostDid: 'not a key' as never },
    { ...FORM, hostBoxes: [{ under: { scope: { kind: 'root' as const }, epoch: 0, id: 'ab'.repeat(16) }, box: 'AAAA' }] }, // sealed to no device
    { ...FORM, grant: 'Q2hhaW4=' },
  ]) {
    await recordShare(annBase, ann, ROOT_DID, bad);
    assert.equal(await now(), null);
  }
});
