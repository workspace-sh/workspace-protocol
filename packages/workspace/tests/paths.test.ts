// A document block's open header (src/keys.ts) and the path check in apply
// (src/base.ts; workspace-protocol#186 step 2): a writer's block is kept only
// when its grants give edit on every path it names, and its key covers them.
// A grant limited to a folder is #190's `grant` record, for a member
// admitted to paths alone; one delivered for the whole workspace has no policy.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import b4a from 'b4a';
import { didFromSeed, keyPairFromSeed, publicKeyFromDid, wrap, type Did } from '@workspace.sh/p2p-runtime';
import { containerEncode, delegate, principalFromSeed } from '@workspace.sh/ucan-boundary';

import { ROOT, ROOT_DID, asRoot, member } from './signers.ts';

import { admitMember, askToWrite, baseDataLog, deliverGrant, recordGrant, unwrapData, workspaceApply } from '../src/base.ts';
import { pathGrantEnvelope } from '../src/access.ts';
import { contentLog, keyId, Keyring, openBlock, readBlock, ROOT_SCOPE, sealBlock, sealBlockTo, type KeyRef } from '../src/keys.ts';
import { fakeBases } from './fake-base.ts';

const K = new Uint8Array(32).fill(9);
const BOB = new Uint8Array(32).fill(2);
const CAROL = new Uint8Array(32).fill(4);
const bob = didFromSeed(BOB);
const carol = didFromSeed(CAROL);
const contentKey = new Uint8Array(32).fill(51);
const rootRef: KeyRef = { scope: ROOT_SCOPE, epoch: 0, id: keyId(contentKey) };
const random = (n: number) => new Uint8Array(n).fill(7);

/** A grant from the root to `did`, for `cmd`, limited to paths like `like` when given, as the deliver record carries it. */
async function grantFor(did: Did, cmd: string, like?: string) {
  const d = await delegate({
    issuer: await principalFromSeed(ROOT),
    audience: did,
    subject: ROOT_DID,
    cmd,
    ...(like ? { policy: [['like', '.path', like]] } : {}),
  });
  return { recipient: did, resource: 'workspace://v1/test', ucan: containerEncode([d.bytes], 'bytes'), wrappedKey: wrap(K, publicKeyFromDid(did)) };
}

/**
 * A workspace where Bob writes: given the whole workspace, its grant
 * delivered in the log; or, with `folder`, admitted to that folder alone and
 * given it as a Collaborator.
 */
async function bobWrites(folder?: string) {
  let key = '';
  const admin = await fakeBases('admin').createBase({ encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  key = admin.key;
  const device = await fakeBases('bob').openBase(key, { encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  if (folder === undefined) {
    await admitMember(admin, await asRoot(), ROOT_DID, bob);
    await deliverGrant(admin, await grantFor(bob, '/workspace/files'));
  } else {
    await admitMember(admin, await asRoot(), ROOT_DID, bob, 'editor', undefined, { scoped: true });
    const grant = { path: folder, did: bob, role: 'editor' as const };
    const envelope = await pathGrantEnvelope({ issuer: await principalFromSeed(ROOT), membership: null, rootDid: ROOT_DID, to: bob, path: folder, role: 'editor', k0: K, resource: 'workspace://v1/test' });
    await recordGrant(admin, await asRoot(), ROOT_DID, grant, envelope);
  }
  await device.update();
  assert.equal(await askToWrite(device, await member(BOB), ROOT_DID, undefined), true);
  await admin.update();
  return { admin, device };
}

/** What each base kept, as the paths each block named. */
async function kept(base: Parameters<typeof baseDataLog>[0]): Promise<string[][]> {
  await base.update();
  const out: string[][] = [];
  for (let i = 0; i < base.length; i++) out.push(readBlock(unwrapData(await base.get(i)).bytes)!.header.paths);
  return out;
}

const entry = (s: string) => b4a.from(JSON.stringify({ s }));

test('a header keeps what it doesn’t know, and an unsealed or damaged block is dropped', async () => {
  const sealed = sealBlock(entry('a'), rootRef, contentKey, ['Projects/a.md']);
  const header = readBlock(sealed)!.header;
  assert.deepEqual(header.paths, ['Projects/a.md']);
  // A later step's header field, kept on reading.
  const json = JSON.stringify({ ...header, rows: ['r1'] });
  const later = new Uint8Array(5 + json.length + 4);
  later[0] = 0xb1;
  new DataView(later.buffer).setUint32(1, json.length);
  later.set(b4a.from(json), 5);
  assert.deepEqual(readBlock(later)!.header.rows, ['r1']);
  // Paths that aren't a workspace's.
  for (const bad of ['../x', '/abs', 'a//b', '.workspace/keys', 'a\\b']) {
    const block = sealBlock(entry('x'), rootRef, contentKey, [bad]);
    assert.equal(readBlock(block), null, bad);
  }

  const { admin, device } = await bobWrites();
  const log = baseDataLog(device);
  await log.append(entry('not sealed'));
  await log.append(sealed.subarray(0, 9));
  await log.append(sealed);
  assert.deepEqual(await kept(admin), [['Projects/a.md']]);
  assert.deepEqual(await kept(device), [['Projects/a.md']]);
});

test('a member given a folder writes only in it, and a move needs both ends; every device agrees', async () => {
  const { admin, device } = await bobWrites('Projects/');
  const log = baseDataLog(device);
  await log.append(sealBlock(entry('in'), rootRef, contentKey, ['Projects/a.md']));
  await log.append(sealBlock(entry('out'), rootRef, contentKey, ['Notes/b.md']));
  await log.append(sealBlock(entry('whole'), rootRef, contentKey, []));
  await log.append(sealBlock(entry('move out'), rootRef, contentKey, ['Projects/a.md', 'Notes/a.md']));
  await log.append(sealBlock(entry('move in'), rootRef, contentKey, ['Projects/a.md', 'Projects/old/a.md']));
  const expected = [['Projects/a.md'], ['Projects/a.md', 'Projects/old/a.md']];
  assert.deepEqual(await kept(admin), expected);
  assert.deepEqual(await kept(device), expected);
});

test('a member given the whole workspace writes anywhere, and nothing is sealed under a key narrower than its paths', async () => {
  const { admin, device } = await bobWrites();
  const log = baseDataLog(device);
  const folderRef: KeyRef = { scope: { kind: 'path', path: 'Projects/' }, epoch: 0, id: keyId(contentKey) };
  await log.append(sealBlock(entry('anywhere'), rootRef, contentKey, ['Notes/b.md']));
  await log.append(sealBlock(entry('whole'), rootRef, contentKey, []));
  await log.append(sealBlock(entry('under its folder'), folderRef, contentKey, ['Projects/a.md']));
  await log.append(sealBlock(entry('folder key, other path'), folderRef, contentKey, ['Notes/b.md']));
  await log.append(sealBlock(entry('folder key, whole'), folderRef, contentKey, []));
  assert.deepEqual(await kept(admin), [['Notes/b.md'], [], ['Projects/a.md']]);
});

test('an entry sealed to its readers is opened by them alone, and its writer needs only to add on its paths', async () => {
  const { admin, device } = await bobWrites('Forms/');
  const answer = entry('an answer');
  const block = sealBlockTo(answer, [ROOT_DID, carol], ['Forms/signups.table'], random);
  const selves = (seed: Uint8Array) => [{ did: didFromSeed(seed), secretKey: keyPairFromSeed(seed).secretKey }];
  assert.ok(b4a.equals(openBlock(block, new Keyring(), selves(ROOT))!, answer));
  assert.ok(b4a.equals(openBlock(block, new Keyring(), selves(CAROL))!, answer));
  assert.equal(openBlock(block, new Keyring(), selves(BOB)), null, 'not its writer');
  const log = baseDataLog(device);
  await log.append(block);
  await log.append(sealBlockTo(answer, [ROOT_DID], ['Elsewhere/t.table'], random));
  assert.deepEqual(await kept(admin), [['Forms/signups.table']]);
});

test('blob chunks are sealed under the content key, and a device without it can’t read them', async () => {
  const held = new Keyring();
  held.add(rootRef, contentKey);
  const stored: Uint8Array[] = [];
  const raw = {
    key: 'k',
    writable: true,
    get length() {
      return stored.length;
    },
    async append(b: Uint8Array) {
      stored.push(b);
      return stored.length;
    },
    async get(i: number) {
      return stored[i]!;
    },
    on: () => () => {},
    close: async () => {},
  };
  const keys = (ring: Keyring) => ({ seal: async (b: Uint8Array) => sealBlock(b, rootRef, contentKey), open: async (b: Uint8Array) => openBlock(b, ring) });
  const chunk = b4a.from('picture bytes, secret');
  await contentLog(raw, keys(held)).append(chunk);
  assert.equal(b4a.indexOf(stored[0]!, b4a.from('secret')), -1);
  assert.ok(b4a.equals(await contentLog(raw, keys(held)).get(0), chunk));
  await assert.rejects(contentLog(raw, keys(new Keyring())).get(0), /no key/);
});

// Folders in the record (workspace-protocol#201): an empty folder is an entry
// naming the folder's own path, ending `/`, and is checked as any write is.

test('a folder entry is kept from a writer of the whole workspace, at the top and nested', async () => {
  const { admin, device } = await bobWrites();
  const log = baseDataLog(device);
  await log.append(sealBlock(entry('folder'), rootRef, contentKey, ['Engineering/']));
  await log.append(sealBlock(entry('folder'), rootRef, contentKey, ['Engineering/Specs/']));
  // Removing or renaming one names both ends, as a move of a file does.
  await log.append(sealBlock(entry('move'), rootRef, contentKey, ['Engineering/Specs/', 'Engineering/Plans/']));
  const expected = [['Engineering/'], ['Engineering/Specs/'], ['Engineering/Specs/', 'Engineering/Plans/']];
  assert.deepEqual(await kept(admin), expected);
  assert.deepEqual(await kept(device), expected);
});

test('a member given a folder makes folders in it, the folder itself included, and none outside it', async () => {
  const { admin, device } = await bobWrites('HR/');
  const log = baseDataLog(device);
  await log.append(sealBlock(entry('itself'), rootRef, contentKey, ['HR/']));
  await log.append(sealBlock(entry('in it'), rootRef, contentKey, ['HR/Payroll/']));
  await log.append(sealBlock(entry('beside it'), rootRef, contentKey, ['Engineering/']));
  await log.append(sealBlock(entry('out of it'), rootRef, contentKey, ['HR/Payroll/', 'Finance/']));
  const expected = [['HR/'], ['HR/Payroll/']];
  assert.deepEqual(await kept(admin), expected);
  assert.deepEqual(await kept(device), expected);
});

test('a folder entry is sealed under a key that covers it, and none of its name reads without that key', async () => {
  const { admin, device } = await bobWrites();
  const hrKey = new Uint8Array(32).fill(77);
  const hrRef: KeyRef = { scope: { kind: 'path', path: 'HR/' }, epoch: 0, id: keyId(hrKey) };
  const log = baseDataLog(device);
  await log.append(sealBlock(entry('HR/Payroll/'), hrRef, hrKey, ['HR/Payroll/']));
  await log.append(sealBlock(entry('HR/'), hrRef, hrKey, ['HR/']));
  // A folder's key covers nothing beside it.
  await log.append(sealBlock(entry('Engineering/'), hrRef, hrKey, ['Engineering/']));
  assert.deepEqual(await kept(admin), [['HR/Payroll/'], ['HR/']]);
  const block = sealBlock(entry('HR/Payroll/'), hrRef, hrKey, ['HR/Payroll/']);
  assert.equal(openBlock(block, new Keyring()), null, 'without the key, nothing opens');
  const holder = new Keyring();
  holder.add(hrRef, hrKey);
  assert.equal(b4a.toString(openBlock(block, holder)!), JSON.stringify({ s: 'HR/Payroll/' }));
});
