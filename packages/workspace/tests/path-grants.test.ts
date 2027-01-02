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

import { admitMember, appendKey, askToWrite, baseDataLog, keyRecords, membership, recordGrant, removeMember, setRole, systemRecords, unwrapData, workspaceApply, type Signer } from '../src/base.ts';
import { holdersOf, keyForWrite, linkedKeysToGive, moveShared, pathGrantEnvelope, sharedPaths, shareWithMember, unshareWithMember, type Actor } from '../src/access.ts';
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

/** Who has `path`, as the Share screen says, and where. */
const shownAt = async (base: MultiLog, path: string) => {
  const records = await systemRecords(base);
  return holdersOf(membership(records), path, records).filter((h) => h.via !== 'workspace').map((h) => [h.did, h.role, h.via]);
};

test('a shared folder renamed: the old name is nobody’s, and nothing new there is sealed for who had it', async () => {
  const w = await workspace();
  await w.scoped(BOB, 'Projects/', 'editor');
  await w.whole(CAROL);
  await write(w.root, 'plan', ['Projects/a.md']);
  await moveShared(w.root, { from: 'Projects/', to: 'Plans/', ...w.sharer });
  assert.deepEqual([await shownAt(w.admin, 'Projects/a.md'), await shownAt(w.admin, 'Plans/a.md')], [[], [[bob, 'editor', 'Plans/']]]);
  await write(w.root, 'another by that name', ['Projects/a.md']);
  await write(w.root, 'plan, changed', ['Plans/a.md']);
  assert.deepEqual(await reads(w.admin, BOB), ['plan', null, 'plan, changed']);
  // What he was writing as it moved is still taken, and read by the others.
  const there = await w.open('bob');
  const his: Actor = { base: there, signer: await grantSigner(there, BOB), rootDid: ROOT_DID, selves: [self(BOB)], random };
  assert.equal(await askToWrite(there, his.signer, ROOT_DID, undefined), true);
  await w.admin.update();
  await write(his, 'as it moved', ['Projects/a.md']);
  assert.ok((await reads(w.admin, CAROL)).includes('as it moved'));

  // Shared anew, with a key of its own: he has that one no more than before.
  await w.scoped(DAVE, 'Projects/', 'viewer');
  await write(w.root, 'for Dave', ['Projects/a.md']);
  assert.ok(!(await reads(w.admin, BOB)).includes('for Dave'));
  const daves = await reads(w.admin, DAVE);
  assert.ok(daves.includes('for Dave') && !daves.includes('plan'));
  assert.deepEqual(await shownAt(w.admin, 'Projects/a.md'), [[dave, 'viewer', 'Projects/']]);
  assert.deepEqual(await shownAt(w.admin, 'Plans/a.md'), [[bob, 'editor', 'Plans/']]);
});

test('renamed again and again, and back: always with who had it; and taken back, it’s taken back everywhere it was', async () => {
  const w = await workspace();
  await w.scoped(BOB, 'A/', 'editor');
  await w.scoped(DAVE, 'A/Deep/', 'viewer');
  const places = ['A/', 'B/', 'C/', 'A/', 'Top/B/'];
  for (let i = 1; i < places.length; i++) {
    await moveShared(w.root, { from: places[i - 1]!, to: places[i]!, ...w.sharer });
    // And once more, as by another device, or one that ended midway: nothing is done twice.
    const records = (await systemRecords(w.admin)).length;
    await moveShared(w.root, { from: places[i - 1]!, to: places[i]!, ...w.sharer });
    assert.equal((await systemRecords(w.admin)).length, records);
    await write(w.root, `at ${places[i]}`, [`${places[i]}a.md`]);
    await write(w.root, `deep at ${places[i]}`, [`${places[i]}Deep/a.md`]);
    assert.ok((await reads(w.admin, BOB)).includes(`at ${places[i]}`) && (await reads(w.admin, BOB)).includes(`deep at ${places[i]}`));
    assert.ok((await reads(w.admin, DAVE)).includes(`deep at ${places[i]}`) && !(await reads(w.admin, DAVE)).includes(`at ${places[i]}`));
    for (const other of ['A/', 'B/', 'C/', 'Top/B/']) assert.equal((await shownAt(w.admin, `${other}a.md`)).length, other === places[i] ? 1 : 0, `${other} as it’s ${places[i]}`);
  }
  await unshareWithMember(w.root, { path: 'Top/B/', did: bob });
  assert.deepEqual(membership(await systemRecords(w.admin)).grants.filter((g) => g.to === bob), []);
  await write(w.root, 'after', ['Top/B/a.md']);
  assert.ok(!(await reads(w.admin, BOB)).includes('after'));
});

test('a move that ended midway is listed until everyone who had it has it there', async () => {
  const w = await workspace();
  await w.scoped(BOB, 'A/', 'editor');
  await w.scoped(DAVE, 'A/', 'viewer');
  const listed = async () => {
    const records = await systemRecords(w.admin);
    return sharedPaths(membership(records), records, openKeyring(keyRecords(records), [self(ROOT)]), ROOT_DID, ROOT_DID);
  };
  // It ends once the key is there, and one grant.
  let appends = 0;
  const ending = new Proxy(w.admin, {
    get: (base, prop) => {
      const value = Reflect.get(base, prop, base) as unknown;
      if (prop === 'append') return async (...args: unknown[]) => (++appends > 2 ? Promise.reject(new Error('ended')) : ((value as (...a: unknown[]) => unknown).apply(base, args) as Promise<unknown>));
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(base) : value;
    },
  });
  await assert.rejects(moveShared({ ...w.root, base: ending }, { from: 'A/', to: 'B/', ...w.sharer }), /ended/);
  assert.deepEqual(await listed(), [{ path: 'A/', turn: 0, movedTo: 'B/' }, { path: 'B/', turn: 0, before: ['A/'] }]);
  await moveShared(w.root, { from: 'A/', to: 'B/', ...w.sharer });
  assert.deepEqual(await listed(), [{ path: 'B/', turn: 0, before: ['A/'] }]);
  assert.deepEqual((await shownAt(w.admin, 'B/a.md')).map(([did]) => did).sort(), [bob, dave].sort());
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
