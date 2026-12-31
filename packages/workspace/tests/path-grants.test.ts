// Folders and files shared with members (src/access.ts, the `grant` and path
// `key` records in src/base.ts; workspace-protocol#186 step 3): what a member
// given a path reads and writes, how far a path Manager reaches, taking access
// back on the next write, and a shared folder that moves.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import b4a from 'b4a';
import { didFromSeed, keyPairFromSeed, type MultiLog } from '@workspace.sh/p2p-runtime';
import { decodeDelivery } from '@workspace.sh/portable-bootstrap';

import { ROOT, ROOT_DID, asRoot, member } from './signers.ts';

import { admitMember, appendKey, askToWrite, baseDataLog, keyRecords, membership, recordGrant, removeMember, setRole, systemRecords, tableNow, unwrapData, workspaceApply, type Signer } from '../src/base.ts';
import { holdersOf, keyForWrite, linkedKeysToGive, moveShared, pathGrantEnvelope, shareWithMember, type Actor } from '../src/access.ts';
import { boxTo, keyId, openBlock, openKeyring, readBlock, ROOT_SCOPE, sealBlock } from '../src/keys.ts';
import { principalFromSeed } from '@workspace.sh/ucan-boundary';
import { fakeBases } from './fake-base.ts';

const K0 = new Uint8Array(32).fill(9);
const RESOURCE = 'workspace://v1/test';
const seedOf = (n: number) => new Uint8Array(32).fill(n);
const BOB = seedOf(2);
const CAROL = seedOf(4);
const DAVE = seedOf(5);
const ERIN = seedOf(6);
const bob = didFromSeed(BOB);
const carol = didFromSeed(CAROL);
const dave = didFromSeed(DAVE);
const erin = didFromSeed(ERIN);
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
  const open = async (name: string) => fakeBases(`${name}${n}`).openBase(key, { encryptionKey: K0, apply: workspaceApply(() => key, ROOT_DID) });
  const root: Actor = { base: admin, signer: await asRoot(), rootDid: ROOT_DID, selves: [self(ROOT)], random };
  // The root key, as the Owner's device mints it.
  const rootKey = random(32);
  await appendKey(admin, root.signer, ROOT_DID, { scope: ROOT_SCOPE, epoch: 0, id: keyId(rootKey) }, [boxTo(rootKey, ROOT_DID)], true);
  const sharer = { k0: K0, resource: RESOURCE, issuer: await principalFromSeed(ROOT), membership: null };
  /** A member of the whole workspace, with the root key. */
  const whole = async (seed: Uint8Array) => {
    await admitMember(admin, root.signer, ROOT_DID, didFromSeed(seed));
    await appendKey(admin, root.signer, ROOT_DID, { scope: ROOT_SCOPE, epoch: 0, id: keyId(rootKey) }, [boxTo(rootKey, didFromSeed(seed))], false);
  };
  /** A member admitted to `path` alone, at `role`. */
  const scoped = async (seed: Uint8Array, path: string, role: 'editor' | 'viewer' | 'manager') => {
    await admitMember(admin, root.signer, ROOT_DID, didFromSeed(seed), role, undefined, { scoped: true });
    await shareWithMember(root, { path, did: didFromSeed(seed), role, ...sharer });
  };
  return { admin, open, root, sharer, whole, scoped };
}

/** The signer a member admitted to paths signs with: the delegations its grants give it. */
async function grantSigner(base: MultiLog, seed: Uint8Array): Promise<Signer> {
  await base.update();
  const did = didFromSeed(seed);
  const grants = membership(await systemRecords(base)).grants.filter((g) => g.to === did);
  const ucan = decodeDelivery(b4a.from(grants.at(-1)!.envelope, 'base64'))!.ucan;
  return { principal: await principalFromSeed(seed), membership: ucan };
}

/** Write `entry` touching `paths` as `actor`, sealed under the key it chooses. */
async function write(actor: Actor, s: string, paths: string[]): Promise<void> {
  const key = await keyForWrite(actor, paths);
  assert.ok(key, `a key to write ${paths.join(', ')}`);
  await baseDataLog(actor.base).append(sealBlock(text(s), key.ref, key.key, paths));
}

/** What `seed`'s device reads in `base`: each kept block's text, or null where it holds no key. */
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

test('given Projects/, a member reads Projects/* and nothing else, and as a Collaborator writes only there', async () => {
  const w = await workspace();
  await w.scoped(BOB, 'Projects/', 'editor');
  await w.whole(CAROL);
  await write(w.root, 'plan', ['Projects/plan.md']);
  await write(w.root, 'notes', ['Notes/a.md']);

  const device = await w.open('bob');
  assert.deepEqual(await reads(device, BOB), ['plan', null]);
  assert.deepEqual(await reads(w.admin, CAROL), ['plan', 'notes'], 'a member of the whole workspace reads both');
  assert.deepEqual(holdersOf(membership(await systemRecords(w.admin)), 'Projects/plan.md').map((h) => [h.did, h.role, h.via]).sort(), [
    [bob, 'editor', 'Projects/'],
    [carol, 'editor', 'workspace'],
  ].sort());
  assert.deepEqual(holdersOf(membership(await systemRecords(w.admin)), 'Notes/a.md').map((h) => h.did), [carol]);

  // Its join names no path: its grant's join is open, and every block it writes is checked against its paths.
  const signer = await grantSigner(device, BOB);
  assert.equal(await askToWrite(device, signer, ROOT_DID, undefined), true);
  const bobActor: Actor = { base: device, signer, rootDid: ROOT_DID, selves: [self(BOB)], random };
  await write(bobActor, 'from bob', ['Projects/b.md']);
  assert.equal(await keyForWrite(bobActor, ['Notes/c.md']), null, 'it holds no key outside its folder');
  const projects = (await keyForWrite(bobActor, ['Projects/b.md']))!;
  await baseDataLog(device).append(sealBlock(text('outside'), projects.ref, projects.key, ['Notes/c.md']));
  await baseDataLog(device).append(sealBlock(text('a move out'), projects.ref, projects.key, ['Projects/b.md', 'Notes/b.md']));
  await w.admin.update();
  assert.deepEqual(await reads(w.admin, CAROL), ['plan', 'notes', 'from bob']);
});

test('a Manager given Projects/ shares and manages there alone', async () => {
  const w = await workspace();
  await w.scoped(BOB, 'Projects/', 'manager');
  await admitMember(w.admin, w.root.signer, ROOT_DID, dave, 'editor', undefined, { scoped: true });
  const device = await w.open('bob');
  const signer = await grantSigner(device, BOB);
  assert.equal(await askToWrite(device, signer, ROOT_DID, undefined), true);
  const bobActor: Actor = { base: device, signer, rootDid: ROOT_DID, selves: [self(BOB)], random };
  const sharer = { k0: K0, resource: RESOURCE, issuer: await principalFromSeed(BOB), membership: signer.membership };

  await shareWithMember(bobActor, { path: 'Projects/site/', did: dave, role: 'editor', ...sharer });
  await assert.rejects(shareWithMember(bobActor, { path: 'Notes/', did: dave, role: 'editor', ...sharer }));
  // Admitting someone to the workspace names no path, so its path-limited managing can't sign it, or the log refuses it.
  await admitMember(device, signer, ROOT_DID, erin).catch(() => {});
  await w.admin.update();
  const state = membership(await systemRecords(w.admin));
  assert.deepEqual(state.grants.map((g) => [g.to, g.path]), [
    [bob, 'Projects/'],
    [dave, 'Projects/site/'],
  ]);
  assert.equal(state.members.has(erin), false, 'its managing reaches no further than its path');
  // Dave reads under Projects/site/, through the key sealed to it, and nothing Bob was given above it.
  await write(w.root, 'site', ['Projects/site/index.md']);
  await write(w.root, 'top', ['Projects/top.md']);
  assert.deepEqual(await reads(w.admin, DAVE), ['site', null]);
});

test('a removed holder reads nothing written after the next write', async () => {
  const w = await workspace();
  await w.scoped(BOB, 'Projects/', 'viewer');
  await w.whole(CAROL);
  await w.whole(ERIN);
  await write(w.root, 'before', ['Projects/a.md']);
  await removeMember(w.admin, w.root.signer, ROOT_DID, bob);
  await write(w.root, 'after', ['Projects/a.md']);
  assert.deepEqual(await reads(w.admin, BOB), ['before', null], 'a new epoch, sealed for those who remain');
  assert.deepEqual(await reads(w.admin, CAROL), ['before', 'after']);

  // A member of the whole workspace held every scope: its removal renews the root's key, and those beneath, as they're next written.
  await removeMember(w.admin, w.root.signer, ROOT_DID, carol);
  await write(w.root, 'later', ['Projects/a.md']);
  await write(w.root, 'elsewhere', ['Notes/a.md']);
  assert.deepEqual(await reads(w.admin, CAROL), ['before', 'after', null, null]);
  assert.deepEqual(await reads(w.admin, ERIN), ['before', 'after', 'later', 'elsewhere']);
  const epochs = keyRecords(await systemRecords(w.admin)).map((r) => `${r.scope.kind === 'path' ? r.scope.path : 'root'}@${r.epoch}`);
  assert.ok(epochs.includes('root@1') && epochs.includes('Projects/@2'), epochs.join(' '));
});

test('someone given a folder after a holder was removed reads what was written there before, and so do devices they link', async () => {
  const w = await workspace();
  await w.scoped(BOB, 'Projects/', 'viewer');
  await write(w.root, 'before', ['Projects/a.md']);
  await removeMember(w.admin, w.root.signer, ROOT_DID, bob);
  await write(w.root, 'after', ['Projects/a.md']);
  await write(w.root, 'elsewhere', ['Notes/a.md']);
  await w.scoped(DAVE, 'Projects/', 'editor');
  assert.deepEqual(await reads(w.admin, DAVE), ['before', 'after', null], 'all of the folder, and nothing outside it');
  assert.deepEqual(await reads(w.admin, BOB), ['before', null, null], 'the one removed reads no more than it did');

  const { records, state, ring } = await (async () => {
    const all = await systemRecords(w.admin);
    return { records: all, state: membership(all), ring: openKeyring(keyRecords(all), [self(DAVE)]) };
  })();
  state.members.add(erin);
  state.via.set(erin, dave);
  assert.equal(linkedKeysToGive(state, records, ring).length, 2, 'both of the folder’s keys, to the linked device');
});

test('a shared folder that moves keeps its holders reading, and its grants follow it', async () => {
  const w = await workspace();
  await w.scoped(BOB, 'Projects/', 'editor');
  await write(w.root, 'old place', ['Projects/a.md']);
  await moveShared(w.root, { from: 'Projects/', to: 'Archive/Projects/', ...w.sharer });
  await write(w.root, 'new place', ['Archive/Projects/a.md']);
  assert.deepEqual(await reads(w.admin, BOB), ['old place', 'new place']);
  const state = membership(await systemRecords(w.admin));
  assert.ok(state.grants.some((g) => g.to === bob && g.path === 'Archive/Projects/'));
  const header = readBlock(unwrapData(await w.admin.get(1)).bytes)!.header;
  assert.deepEqual((header.key as { scope: unknown }).scope, { kind: 'path', path: 'Archive/Projects/' });
});

test('someone given only where a folder has moved to reads what was written before it moved, under each of its keys', async () => {
  const w = await workspace();
  await w.scoped(BOB, 'Projects/', 'viewer');
  await write(w.root, 'first key', ['Projects/a.md']);
  await removeMember(w.admin, w.root.signer, ROOT_DID, bob);
  await write(w.root, 'second key', ['Projects/a.md']);
  assert.equal(await moveShared(w.root, { from: 'Projects/', to: 'Archive/Projects/', ...w.sharer }), false);
  await write(w.root, 'moved', ['Archive/Projects/a.md']);
  await w.scoped(DAVE, 'Archive/Projects/', 'viewer');
  assert.deepEqual(await reads(w.admin, DAVE), ['first key', 'second key', 'moved']);
  assert.deepEqual(await reads(w.admin, BOB), ['first key', null, null]);
});

test('a move says when it goes where someone reads who can’t open what was written before', async () => {
  const w = await workspace();
  const move = (from: string, to: string) => moveShared(w.root, { from, to, ...w.sharer });
  assert.equal(await move('a.table', 'b.table'), false, 'read by everyone, before and after');
  await w.scoped(BOB, 'Shared/', 'viewer');
  assert.equal(await move('b.table', 'Shared/b.table'), true, 'into a folder shared with someone who doesn’t read the rest');
  assert.equal(await move('Shared/b.table', 'Shared/In/b.table'), false, 'within it');
  assert.equal(await move('Shared/In/b.table', 'b.table'), false, 'out of it, to those who read all of it');
  await w.scoped(BOB, 'Other/', 'viewer');
  assert.equal(await move('Shared/c.table', 'Other/c.table'), true, 'from one shared folder to another');
});

test('the log refuses a path grant that gives more than its maker holds, or more than it says', async () => {
  const w = await workspace();
  await w.scoped(BOB, 'Projects/', 'editor');
  await admitMember(w.admin, w.root.signer, ROOT_DID, dave, 'editor', undefined, { scoped: true });
  const device = await w.open('bob');
  const signer = await grantSigner(device, BOB);
  assert.equal(await askToWrite(device, signer, ROOT_DID, undefined), true);
  const bobActor: Actor = { base: device, signer, rootDid: ROOT_DID, selves: [self(BOB)], random };
  const sharer = { k0: K0, resource: RESOURCE, issuer: await principalFromSeed(BOB), membership: signer.membership };
  // A Collaborator shares at its own role or below, never as a Manager.
  await assert.rejects(shareWithMember(bobActor, { path: 'Projects/', did: dave, role: 'manager', ...sharer }));
  // Nor gives the root key to someone admitted to paths alone, even the root.
  const rootKeyRecord = keyRecords(await systemRecords(w.admin)).find((r) => r.scope.kind === 'root')!;
  const before = keyRecords(await systemRecords(w.admin)).length;
  await appendKey(w.admin, w.root.signer, ROOT_DID, rootKeyRecord, [boxTo(random(32), dave)], false);
  assert.equal(keyRecords(await systemRecords(w.admin)).length, before);
  // A grant whose delegations give more than the record says (an editor's, recorded as a viewer's) is refused.
  const editorGrant = await pathGrantEnvelope({ issuer: await principalFromSeed(ROOT), membership: null, rootDid: ROOT_DID, to: dave, path: 'Projects/', role: 'editor', k0: K0, resource: RESOURCE });
  await recordGrant(w.admin, w.root.signer, ROOT_DID, { path: 'Projects/', did: dave, role: 'viewer' }, editorGrant);
  assert.equal(membership(await systemRecords(w.admin)).grants.some((g) => g.to === dave), false);

  // A member the log has made a Viewer shares nothing, though the editor's grant it was given still signs.
  await w.whole(CAROL);
  await setRole(w.admin, w.root.signer, ROOT_DID, carol, 'viewer');
  const stale = await member(CAROL, 'editor');
  const carolActor: Actor = { base: w.admin, signer: stale, rootDid: ROOT_DID, selves: [self(CAROL)], random };
  const carolSharer = { k0: K0, resource: RESOURCE, issuer: stale.principal, membership: stale.membership };
  await assert.rejects(shareWithMember(carolActor, { path: 'Projects/', did: dave, role: 'viewer', ...carolSharer }), /didn’t take that share/);
});

test('what is written where a table was needs the right to edit it where it is now, until another table is made there', async () => {
  const w = await workspace();
  await w.scoped(BOB, 'Shared/', 'editor');
  await w.whole(CAROL);
  const seal = async (actor: Actor, s: string, paths: string[], more: Record<string, unknown> = {}) => {
    const key = (await keyForWrite(actor, paths))!;
    await baseDataLog(actor.base).append(sealBlock(text(s), key.ref, key.key, paths, more));
  };
  const as = async (name: string, seed: Uint8Array): Promise<Actor> => {
    const base = await w.open(name);
    const signer = seed === BOB ? await grantSigner(base, seed) : await member(seed);
    assert.equal(await askToWrite(base, signer, ROOT_DID, undefined), true);
    return { base, signer, rootDid: ROOT_DID, selves: [self(seed)], random };
  };
  const [b, c] = [await as('bob', BOB), await as('carol', CAROL)];
  const OLD = 'Shared/Guests.table';
  const NEW = 'Private/Guests.table';
  await w.admin.update();
  await seal(w.root, 'made', [OLD], { made: true });
  await b.base.update();
  await seal(b, 'Bob, before it is moved', [OLD]);
  await w.admin.update();
  await seal(w.root, 'moved', [OLD, NEW], { moved: [{ from: OLD, to: NEW }] });
  for (const d of [b, c]) await d.base.update();
  // Both at the old place: Carol may edit where it went, and Bob may not, though he says that he makes one there.
  await seal(c, 'Carol, who had not heard', [OLD]);
  await seal(b, 'Bob, after', [OLD]);
  await seal(b, 'Bob, its picture', [`${OLD}/tables/t/attachments/p.png`]);
  await seal(b, 'Bob, saying he makes one', [OLD], { made: true });
  await seal(b, 'Bob, another table', ['Shared/Other.table']);
  const kept = async () => (await reads(w.admin, CAROL)).filter((s) => s !== 'made' && s !== 'moved');
  assert.deepEqual((await kept()).sort(), ['Bob, another table', 'Bob, before it is moved', 'Carol, who had not heard']);

  // Moved again from there by somebody who hadn't heard: the first stands, and that place is the table's too.
  await seal(c, 'moved', [OLD, 'Shared/Theirs.table'], { moved: [{ from: OLD, to: 'Shared/Theirs.table' }] });
  await b.base.update();
  await seal(b, 'Bob, at the other', ['Shared/Theirs.table']);
  assert.ok(!(await kept()).includes('Bob, at the other'));
  assert.equal(tableNow(await systemRecords(w.admin), 'Shared/Theirs.table'), NEW);

  // Another made there, by somebody who may: it's the folder's, and Bob edits it as any.
  await seal(w.root, 'another', [OLD], { made: true });
  await b.base.update();
  await seal(b, 'Bob, in the new one', [OLD]);
  assert.deepEqual((await kept()).slice(-2), ['another', 'Bob, in the new one']);
  const records = await systemRecords(w.admin);
  assert.deepEqual([tableNow(records, OLD), tableNow(records, NEW)], [OLD, NEW]);
});

test('where a table is, after several moves, a swap, and one made where another was', () => {
  const at = (...moves: Array<Array<[string, string]>>) => moves.map((m) => ({ t: 'table-moved' as const, moves: m.map(([from, to]) => ({ from, to })) }));
  assert.equal(tableNow(at([['A.table', 'B.table']], [['B.table', 'C.table']]), 'A.table'), 'C.table');
  assert.equal(tableNow(at([['A.table', 'B.table'], ['B.table', 'A.table']]), 'A.table'), 'B.table');
  assert.equal(tableNow(at([['A.table', 'B.table']], [['A.table', 'A.table']]), 'A.table'), 'A.table');
  assert.equal(tableNow(at([['A.table', 'B.table']], [['A.table', 'A.table']], [['A.table', 'D.table']]), 'A.table'), 'D.table');
  assert.equal(tableNow([], 'A.table'), 'A.table');
});
