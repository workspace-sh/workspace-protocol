// Taking a path back, blobs under a path's key, and live links made by a
// member admitted to paths alone (workspace-protocol#186).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import b4a from 'b4a';
import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import { didFromPublicKey, didFromSeed, keyPairFromSeed, type CreateRuntimeOptions, type Did, type Log, type MultiLog } from '@workspace.sh/p2p-runtime';
import { containerEncode, delegate, principalFromSeed, replayStore } from '@workspace.sh/ucan-boundary';

import { ROOT, ROOT_DID, asRoot } from './signers.ts';

import { admitMember, appendKey, askToWrite, baseDataLog, keyRecords, membership, recordShare, recordUngrant, systemRecords, unwrapData, workspaceApply, type Signer } from '../src/base.ts';
import { formMeetOf } from '../src/share/link.ts';
import { keyForWrite, shareWithMember, unshareWithMember, type Actor } from '../src/access.ts';
import { boxTo, contentLog, keyId, openBlock, openKeyring, readBlock, ROOT_SCOPE, sealBlock } from '../src/keys.ts';
import { checkGuestRequest, guestRequest, issueGuestGrant } from '../src/share/grant.ts';
import { Workspace } from '../src/index.ts';
import { fakeBases } from './fake-base.ts';

const K0 = new Uint8Array(32).fill(9);
const RESOURCE = 'workspace://v1/test';
const seedOf = (n: number) => new Uint8Array(32).fill(n);
const BOB = seedOf(2);
const CAROL = seedOf(4);
const bob = didFromSeed(BOB);
let n = 100;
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
  const open = async (name: string) => fakeBases(`${name}${n}`).openBase(key, { encryptionKey: K0, apply: workspaceApply(() => key, ROOT_DID) });
  const root: Actor = { base: admin, signer: await asRoot(), rootDid: ROOT_DID, selves: [self(ROOT)], random };
  const rootKey = random(32);
  await appendKey(admin, root.signer, ROOT_DID, { scope: ROOT_SCOPE, epoch: 0, id: keyId(rootKey) }, [boxTo(rootKey, ROOT_DID)], true);
  const sharer = { k0: K0, resource: RESOURCE, issuer: await principalFromSeed(ROOT), membership: null };
  const scoped = async (seed: Uint8Array, path: string, role: 'editor' | 'viewer' | 'manager') => {
    if (!membership(await systemRecords(admin)).members.has(didFromSeed(seed))) await admitMember(admin, root.signer, ROOT_DID, didFromSeed(seed), role, undefined, { scoped: true });
    await shareWithMember(root, { path, did: didFromSeed(seed), role, ...sharer });
  };
  return { admin, open, root, sharer, scoped };
}

async function grantSigner(base: MultiLog, seed: Uint8Array): Promise<Signer> {
  await base.update();
  const { decodeDelivery } = await import('@workspace.sh/portable-bootstrap');
  const grants = membership(await systemRecords(base)).grants.filter((g) => g.to === didFromSeed(seed));
  return { principal: await principalFromSeed(seed), membership: decodeDelivery(b4a.from(grants.at(-1)!.envelope, 'base64'))!.ucan };
}

async function write(actor: Actor, s: string, paths: string[]): Promise<void> {
  const key = await keyForWrite(actor, paths);
  assert.ok(key);
  await baseDataLog(actor.base).append(sealBlock(text(s), key.ref, key.key, paths));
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

test('a path taken back: its holder writes nothing more there, and reads nothing written after the next write', async () => {
  const w = await workspace();
  await w.scoped(BOB, 'Projects/', 'editor');
  const device = await w.open('bob');
  const signer = await grantSigner(device, BOB);
  assert.equal(await askToWrite(device, signer, ROOT_DID, undefined), true);
  const bobActor: Actor = { base: device, signer, rootDid: ROOT_DID, selves: [self(BOB)], random };
  await write(w.root, 'before', ['Projects/a.md']);

  await unshareWithMember(w.root, { path: 'Projects/', did: bob });
  assert.equal(membership(await systemRecords(w.admin)).grants.some((g) => g.to === bob), false);
  await write(w.root, 'after', ['Projects/a.md']);
  assert.deepEqual(await reads(w.admin, BOB), ['before', null]);
  // Its old key still seals, but the log no longer takes its writes there.
  const old = (await keyForWrite({ ...bobActor }, ['Projects/b.md']))!;
  await baseDataLog(device).append(sealBlock(text('from bob'), old.ref, old.key, ['Projects/b.md']));
  assert.deepEqual(await reads(w.admin, ROOT), ['before', 'after']);
  assert.equal(membership(await systemRecords(w.admin)).members.has(bob), true, 'still a member');
});

test('a path is taken back only by someone who could have given what is held there', async () => {
  const w = await workspace();
  await w.scoped(BOB, 'Projects/', 'manager');
  await w.scoped(CAROL, 'Projects/', 'editor');
  const signer = await grantSigner(w.admin, CAROL);
  const carolActor: Actor = { base: w.admin, signer, rootDid: ROOT_DID, selves: [self(CAROL)], random };
  await assert.rejects(unshareWithMember(carolActor, { path: 'Projects/', did: bob }), /didn’t take that back/);
  await assert.rejects(recordUngrant(w.admin, signer, ROOT_DID, { path: 'Notes/', did: bob }));
  assert.equal(membership(await systemRecords(w.admin)).grants.filter((g) => g.to === bob).length, 1);
});

test('a picture under a path is sealed under that path’s key: its holder opens it, a member outside the path doesn’t', async () => {
  const w = await workspace();
  await w.scoped(BOB, 'Projects/', 'editor');
  await w.scoped(CAROL, 'Notes/', 'editor');
  const stored: Uint8Array[] = [];
  const raw: Log = {
    key: 'blobs',
    writable: true,
    get length() {
      return stored.length;
    },
    append: async (b) => stored.push(b),
    get: async (i) => stored[i]!,
    on: () => () => {},
    close: async () => {},
  };
  const key = (await keyForWrite(w.root, ['Projects/p.png']))!;
  assert.deepEqual(key.ref.scope, { kind: 'path', path: 'Projects/' });
  await contentLog(raw, { seal: async (c) => sealBlock(c, key.ref, key.key, ['Projects/p.png']), open: async () => null }).append(b4a.from('pixels'));
  const records = keyRecords(await systemRecords(w.admin));
  assert.ok(b4a.equals(openBlock(stored[0]!, openKeyring(records, [self(BOB)]))!, b4a.from('pixels')));
  assert.equal(openBlock(stored[0]!, openKeyring(records, [self(CAROL)])), null);
});

test('the SDK seals a blob under the key of the path that uses it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ws-blob-path-'));
  try {
    const ws = await Workspace.create({ createRuntime: (o: CreateRuntimeOptions) => createRuntime({ ...o, storage: join(dir, 'store') }), folder: join(dir, 'w'), rootSeed: ROOT, bootstrap: [] });
    await ws.admitToPath(bob, 'Projects/', 'editor');
    const ref = await ws.writeBlob(b4a.from('pixels'), { paths: ['Projects/p.png'] });
    assert.ok(b4a.equals(await ws.readBlob(ref), b4a.from('pixels')));
    const store = (ws as unknown as { blobStore: Log }).blobStore;
    const header = readBlock(await store.get(store.length - 1))!.header;
    assert.deepEqual((header.key as { scope: unknown }).scope, { kind: 'path', path: 'Projects/' });
    assert.deepEqual((await ws.holdersOf('Projects/p.png')).map((h) => [h.did, h.via]), [[bob, 'Projects/']]);
    await ws.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a member admitted to Projects/ makes links only there, and its links answer only there', async () => {
  const w = await workspace();
  await w.scoped(BOB, 'Projects/', 'editor');
  const signer = await grantSigner(w.admin, BOB);
  const bobKey = await principalFromSeed(BOB);
  const guestSeed = seedOf(77);
  const guest = (await principalFromSeed(guestSeed)).did();
  const grant = (paths: string[]) =>
    issueGuestGrant({ member: bobKey, membership: signer.membership!, rootDid: ROOT_DID, guest, share: 's1', access: 'view', expiresAt: null, paths });
  await grant(['Projects/a.md']);
  await grant(['Projects/']);
  await assert.rejects(grant(['Notes/b.md']), /doesn’t reach/);

  // A link built by hand for a share outside its path: no member answers it.
  const toGuest = await delegate({ issuer: bobKey, audience: guest, subject: ROOT_DID, cmd: '/workspace/files/read', policy: [['==', '.share', 's1']] });
  const { readChains } = await import('@workspace.sh/ucan-boundary');
  const chains = await readChains(signer.membership!);
  const read = chains.find((c) => c.at(-1)!.cmd === '/workspace/files')!;
  const link = containerEncode([...read.map((d) => d.bytes), toGuest.bytes], 'bytes');
  const ask = async (path: string) =>
    checkGuestRequest(await guestRequest({ grant: link, guestSeed, share: 's1', op: 'read', path }).catch(() => new Uint8Array()), { rootDid: ROOT_DID, guest, share: 's1', op: 'read', path, replayStore: replayStore() });
  assert.equal((await ask('Projects/a.md')).ok, true);
  assert.equal((await ask('Notes/b.md')).ok, false);

  // Its record of a link is kept within its path, and refused outside it.
  // Each with a key of its own, as every link has.
  const share = (path: string) => {
    const host = keyPairFromSeed(seedOf(path.startsWith('Notes') ? 79 : 78));
    return { id: `id-${path}`, scope: { kind: 'file' as const, path }, access: 'view' as const, expiresAt: null, guest, updatedAt: 1, meet: Buffer.from(formMeetOf(host.publicKey)).toString('hex'), grant: 'AAAA', hostDid: didFromPublicKey(host.publicKey) as Did, hostBoxes: [{ to: guest, box: 'AAAA' }] };
  };
  await recordShare(w.admin, signer, ROOT_DID, share('Projects/a.md'));
  await recordShare(w.admin, signer, ROOT_DID, share('Notes/b.md')).catch(() => {});
  const shares = (await systemRecords(w.admin)).filter((r) => r.t === 'share').map((r) => (r as { scope: { path: string } }).scope.path);
  assert.deepEqual(shares, ['Projects/a.md']);
});
