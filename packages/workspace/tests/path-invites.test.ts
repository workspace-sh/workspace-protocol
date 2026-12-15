// Invites to a folder or file alone, and the devices a member given a path
// links (src/index.ts createInvite; base.ts `invited`; access.ts
// `linkedKeysToGive`; docs/permissions/join-by-link.md § Invites to a path).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import b4a from 'b4a';
import { didFromSeed, keyPairFromSeed, type MultiLog } from '@workspace.sh/p2p-runtime';
import { decodeDelivery, INVITE_COMMAND } from '@workspace.sh/portable-bootstrap';
import { chainContainer, chainFor, delegate, principalFromSeed, readChains } from '@workspace.sh/ucan-boundary';

import { ROOT, ROOT_DID, asRoot, linked } from './signers.ts';

import { admitMember, appendKey, askToWrite, keyRecords, membership, recordInvite, systemRecords, unwrapData, vouchForDevice, workspaceApply, type Signer } from '../src/base.ts';
import { keyForWrite, linkedKeysToGive, shareWithMember, type Actor } from '../src/access.ts';
import { boxTo, keyId, openBlock, openKeyring, ROOT_SCOPE, sealBlock } from '../src/keys.ts';
import { baseDataLog } from '../src/base.ts';
import { fakeBases } from './fake-base.ts';

const K0 = new Uint8Array(32).fill(9);
const RESOURCE = 'workspace://v1/test';
const seedOf = (n: number) => new Uint8Array(32).fill(n);
const MAX = seedOf(31);
const BOB = seedOf(32);
const CAROL = seedOf(33);
const DAVE = seedOf(34);
const max = didFromSeed(MAX);
const bob = didFromSeed(BOB);
const carol = didFromSeed(CAROL);
const dave = didFromSeed(DAVE);
let n = 300;
const random = (len: number) => {
  n++;
  return new Uint8Array(len).map((_, i) => (n * 17 + i * 5) % 256);
};
const self = (seed: Uint8Array) => ({ did: didFromSeed(seed), secretKey: keyPairFromSeed(seed).secretKey });
const text = (s: string) => b4a.from(JSON.stringify({ s }));

async function workspace() {
  let key = '';
  const admin = await fakeBases(`pi-admin${++n}`).createBase({ encryptionKey: K0, apply: workspaceApply(() => key, ROOT_DID) });
  key = admin.key;
  const open = async (name: string) => {
    const b = await fakeBases(`pi-${name}${n}`).openBase(key, { encryptionKey: K0, apply: workspaceApply(() => key, ROOT_DID) });
    await b.update();
    return b;
  };
  const root: Actor = { base: admin, signer: await asRoot(), rootDid: ROOT_DID, selves: [self(ROOT)], random };
  const rootKey = random(32);
  await appendKey(admin, root.signer, ROOT_DID, { scope: ROOT_SCOPE, epoch: 0, id: keyId(rootKey) }, [boxTo(rootKey, ROOT_DID)], true);
  const sharer = { k0: K0, resource: RESOURCE, issuer: await principalFromSeed(ROOT), membership: null };
  const scoped = async (seed: Uint8Array, path: string, role: 'editor' | 'viewer' | 'manager') => {
    await admitMember(admin, root.signer, ROOT_DID, didFromSeed(seed), role, undefined, { scoped: true, path });
    await shareWithMember(root, { path, did: didFromSeed(seed), role, ...sharer });
  };
  return { admin, open, root, scoped };
}

async function grantSigner(base: MultiLog, seed: Uint8Array): Promise<Signer> {
  await base.update();
  const grants = membership(await systemRecords(base)).grants.filter((g) => g.to === didFromSeed(seed));
  return { principal: await principalFromSeed(seed), membership: decodeDelivery(b4a.from(grants.at(-1)!.envelope, 'base64'))!.ucan };
}

async function reads(base: MultiLog, seed: Uint8Array): Promise<Array<string | null>> {
  await base.update();
  const ring = openKeyring(keyRecords(await systemRecords(base)), [self(seed)]);
  const out: Array<string | null> = [];
  for (let i = 0; i < base.length; i++) {
    const opened = openBlock(unwrapData(await base.get(i)).bytes, ring);
    out.push(opened === null ? null : (JSON.parse(b4a.toString(opened)) as { s: string }).s);
  }
  return out;
}

/** A path invite's chain as `createInvite` makes it, from `signer`'s own chain. */
async function pathInvite(signer: Signer, role: string, path: string): Promise<Uint8Array> {
  const above = chainFor(await readChains(signer.membership!), INVITE_COMMAND)!;
  const key = await principalFromSeed(seedOf(99));
  const leaf = await delegate({
    issuer: signer.principal,
    audience: key.did(),
    subject: ROOT_DID,
    cmd: INVITE_COMMAND,
    policy: [['==', '.role', role], ['==', '.path', path]],
    expiration: Math.floor(Date.now() / 1000) + 3600,
    meta: { role, uses: 1, path },
  });
  return chainContainer([...above, leaf]);
}

test('a Manager given Projects/ makes invites to Projects/ alone, and admits to it alone', async () => {
  const w = await workspace();
  await w.scoped(MAX, 'Projects/', 'manager');
  const maxSigner = await grantSigner(w.admin, MAX);

  await recordInvite(w.admin, await pathInvite(maxSigner, 'viewer', 'Projects/'), Date.now());
  // Outside its path, the chain itself can't hold it: the log keeps none.
  await recordInvite(w.admin, await pathInvite(maxSigner, 'viewer', 'Notes/'), Date.now());
  const invites = [...membership(await systemRecords(w.admin)).invites.values()];
  assert.deepEqual(invites.map((i) => [i.maker, i.role, i.path]), [[max, 'viewer', 'Projects/']]);

  // It admits to its path alone, naming it; never to the whole workspace, nor another path.
  await admitMember(w.admin, maxSigner, ROOT_DID, bob, 'viewer', invites[0]!.id, { scoped: true, path: 'Projects/' });
  await admitMember(w.admin, maxSigner, ROOT_DID, carol, 'viewer', undefined, { scoped: true, path: 'Notes/' }).catch(() => {});
  await admitMember(w.admin, maxSigner, ROOT_DID, dave, 'viewer').catch(() => {});
  const state = membership(await systemRecords(w.admin));
  assert.deepEqual([state.members.has(bob), state.scoped.has(bob), state.members.has(carol), state.members.has(dave)], [true, true, false, false]);
  assert.deepEqual([...(state.inviteUses.get(invites[0]!.id) ?? [])], [bob]);
});

test('a member given a path links a device, and the device reads the same paths', async () => {
  const w = await workspace();
  await w.scoped(BOB, 'Projects/', 'editor');
  const phone = await w.open('bob');
  const bobSigner = await grantSigner(phone, BOB);
  assert.equal(await askToWrite(phone, bobSigner, ROOT_DID, undefined), true);
  const carolSigner = await linked(CAROL, bobSigner);
  await vouchForDevice(phone, carol, carolSigner.membership!);
  await w.admin.update();
  assert.equal(membership(await systemRecords(w.admin)).via.get(carol), bob);

  const write = async (s: string, paths: string[]) => {
    const key = (await keyForWrite(w.root, paths))!;
    await baseDataLog(w.admin).append(sealBlock(text(s), key.ref, key.key, paths));
  };
  await write('plan', ['Projects/plan.md']);
  await write('notes', ['Notes/a.md']);
  assert.deepEqual(await reads(w.admin, CAROL), [null, null], 'no box for the linked device yet');

  // Any device holding Projects/'s key gives it to the devices its holders linked.
  const give = async (base: MultiLog, actor: Actor) => {
    const records = await systemRecords(base);
    for (const { ref, box } of linkedKeysToGive(membership(records), records, openKeyring(keyRecords(records), actor.selves))) {
      await appendKey(base, actor.signer, ROOT_DID, ref, [box], false);
    }
  };
  await give(w.admin, w.root);
  assert.deepEqual(await reads(w.admin, CAROL), ['plan', null]);

  // And as Bob's own device would: from its path grant, for the key of an epoch minted later.
  const laptop = await w.open('carol');
  assert.equal(await askToWrite(laptop, carolSigner, ROOT_DID, undefined), true);
  await w.admin.update();
  await laptop.update();
  const key = (await keyForWrite({ base: laptop, signer: carolSigner, rootDid: ROOT_DID, selves: [self(CAROL)], random }, ['Projects/b.md']))!;
  await baseDataLog(laptop).append(sealBlock(text('from the laptop'), key.ref, key.key, ['Projects/b.md']));
  await w.admin.update();
  assert.deepEqual(await reads(w.admin, ROOT), ['plan', 'notes', 'from the laptop']);
  assert.deepEqual(await reads(w.admin, BOB), ['plan', null, 'from the laptop']);
});
